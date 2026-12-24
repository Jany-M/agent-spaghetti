// The model gateway end to end: a fake upstream server, real HTTP on both sides, the runner's permission check and record.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Integration, Manifest, Snapshot, Target } from '@agent-spaghetti/sdk';
import { fakeEnv } from '@agent-spaghetti/sdk/testing';
import { Store } from '../../packages/core/src/store.ts';
import { Bus } from '../../packages/core/src/bus.ts';
import { Consent } from '../../packages/core/src/consent.ts';
import { Settings } from '../../packages/core/src/settings.ts';
import { Ledger } from '../../packages/core/src/ledger.ts';
import { Runner } from '../../packages/core/src/runner.ts';
import { Gateway, KEY_PREFIX, cwdOf, lastUserText, resolveRoute, talkSoFar } from '../../packages/core/src/gateway.ts';

const T = (id: string, cost: Target['cost'], models: string[]): Target => ({ id, name: id, kind: 'model', cost, envId: 'w', models, engine: 'openai', resumable: false });
test('resolveRoute: target:model, a loaded model id, the tool\'s route, auto = best-ranked; clear errors', () => {
  const ts = [T('paid', 'metered', ['big']), T('lms', 'free', ['g:4b', 'q']), { ...T('agent', 'free', ['x']), kind: 'agent' as const }];
  assert.deepEqual(resolveRoute([], 'vscode', 'paid:big', ts), { target: 'paid', model: 'big' });
  assert.deepEqual(resolveRoute([], 'vscode', 'q', ts), { target: 'lms', model: 'q' });
  assert.deepEqual(resolveRoute([], 'vscode', 'auto', ts), { target: 'lms', model: 'g:4b' }, 'free first, no tool preferred by name');
  assert.deepEqual(resolveRoute(['vscode=paid:big'], 'vscode', 'gpt-whatever', ts), { target: 'paid', model: 'big' });
  assert.deepEqual(resolveRoute(['cline=paid'], 'vscode', 'x', ts), { target: 'lms', model: 'g:4b' }, 'another tool\'s route does not apply; agents are no models');
  assert.match((resolveRoute(['vscode=paid:gone'], 'vscode', 'auto', ts) as { error: string }).error, /vscode's model paid:gone is not available now/);
  assert.match((resolveRoute([], 'vscode', 'auto', []) as { error: string }).error, /no model is loaded/);
  assert.deepEqual(resolveRoute([], 'vscode', 'auto', ts, ts[0]), { target: 'paid', model: 'big' }, 'auto: the model routing picked for the request');
  assert.equal(lastUserText({ messages: [{ role: 'user', content: 'old' }, { role: 'assistant', content: 'a' }, { role: 'user', content: [{ type: 'text', text: 'Summarize this' }] }] }), 'Summarize this');
  assert.equal(lastUserText({ prompt: 'p' }), 'p');
});

/** An upstream that streams two words, then usage only because it was asked; or answers JSON. */
async function upstream() {
  const seen: Array<{ url: string; body: any; auth?: string }> = [];
  const s = createServer(async (req: IncomingMessage, res) => {
    let raw = ''; for await (const c of req) raw += c;
    const body = JSON.parse(raw); seen.push({ url: req.url!, body, auth: req.headers.authorization });
    if (body.fail) { res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"error":{"message":"bad model"}}'); return; }
    if (body.streamFail) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(`data: ${JSON.stringify({ error: { message: 'exceeds the available context size' } })}\n\n`); return; }
    if (!body.stream) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 2, completion_tokens: 1 } })); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const w of ['He', 'llo']) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: w } }] })}\n\n`);
    if (body.stream_options?.include_usage) res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>(r => s.listen(0, '127.0.0.1', () => r()));
  return { url: `http://127.0.0.1:${(s.address() as { port: number }).port}`, seen, close: () => new Promise<void>(r => s.close(() => r())) };
}
const integ = (id: string, cost: 'free' | 'metered', headers?: Record<string, string>): Integration => ({ source: 'builtin',
  manifest: { manifest: 1, id, name: id, roles: ['backend'], cost, detect: { env: ['K'] }, models: { list: 'data', id: 'id' }, speaks: { openai: { base: '/v1', ...(headers ? { headers } : {}) } } } as Manifest });

test('gateway: keys name the tool; models listed; streams pass through with only model rewritten; usage recorded; denial is a readable 403', async () => {
  const up = await upstream();
  process.env.K = 'test-key';
  const store = new Store(':memory:'), bus = new Bus(store), consent = new Consent(bus), settings = new Settings(store), ledger = new Ledger(store);
  const ints = [integ('lms', 'free'), integ('paid', 'metered', { Authorization: 'Bearer {env:K}' })];
  const snap: Snapshot = { ts: 1, envs: [{ id: 'windows', state: 'running' }], agents: [], rejected: [],
    detections: ints.map(i => ({ integration: i.manifest.id, name: i.manifest.id, envId: 'windows', installs: [], levels: [], cost: i.manifest.cost!, connectable: 'yes' as const, why: '' })),
    backends: [{ id: 'lms:m1', integration: 'lms', model: 'm1', envId: 'windows', endpoint: up.url, reachableFrom: ['windows'] },
      { id: 'paid:big', integration: 'paid', model: 'big', envId: 'windows', endpoint: up.url, reachableFrom: ['windows'] }] };
  const runner = new Runner({ bus, consent, ledger, settings, resultsDir: mkdtempSync(join(tmpdir(), 'as-gw-')), host: () => fakeEnv({}), snapshot: () => snap, integrations: () => ints,
    runOn: () => { throw new Error('no agents'); } });
  const gw = new Gateway({ settings, store, bus, runner });
  assert.equal(settings.get('gateway.port'), 4141, 'on by default (a fixed port: the tools set up with it keep working)');
  settings.set('gateway.port', 0); await gw.sync();
  assert.equal(gw.status().port, 0, 'off when set to 0');
  const probe = createServer(); await new Promise<void>(r => probe.listen(0, '127.0.0.1', () => r()));
  const port = (probe.address() as { port: number }).port; await new Promise<void>(r => probe.close(() => r()));
  settings.set('gateway.port', port); await gw.sync();
  const key = gw.key('vscode', true)!;
  assert.ok(key.startsWith(KEY_PREFIX)); assert.ok(!JSON.stringify(store.getKv('gateway.keys')).includes(key), 'only the hash is kept');
  const call = (path: string, body?: object, k = key) => fetch(`http://127.0.0.1:${port}${path}`, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  try {
    snap.backends[0].contextLength = 64;                       // a model loaded with a tiny context: a clear 400 before the server's own
    const big = await call('/v1/chat/completions', { model: 'auto', messages: [{ role: 'user', content: 'x'.repeat(400) }] });
    assert.equal(big.status, 400); assert.match((await big.json()).error.message, /m1 is loaded with room for 64 tokens; this request needs about \d+\. Load it with a larger context/);
    delete snap.backends[0].contextLength;
    const viaHeader = await fetch(`http://127.0.0.1:${port}/v1/models`, { headers: { authorization: 'Bearer stale-key-from-a-secret-store', 'x-agent-spaghetti-key': key } });
    assert.equal(viaHeader.status, 200, 'X-Agent-Spaghetti-Key wins over a bearer token');
    const bad = await call('/v1/models', undefined, 'nope');
    assert.deepEqual([bad.status, (await bad.json()).error.type], [401, 'invalid_api_key']);
    assert.deepEqual((await (await call('/v1/models')).json()).data.map((m: any) => m.id), ['auto', 'lms:m1', 'paid:big']);

    const s = await call('/v1/chat/completions', { model: 'auto', stream: true, messages: [{ role: 'user', content: 'SECRET-PROMPT' }], tools: [{ type: 'function' }] });
    const text = await s.text();
    assert.equal(s.headers.get('content-type'), 'text/event-stream');
    assert.ok(text.includes('"He"') && text.includes('"llo"') && text.includes('[DONE]'));
    assert.ok(!text.includes('usage'), 'the usage chunk we asked for stays with us');
    assert.deepEqual([up.seen[0].url, up.seen[0].body.model, up.seen[0].body.tools, up.seen[0].body.stream_options], ['/v1/chat/completions', 'm1', [{ type: 'function' }], { include_usage: true }]);
    const row = ledger.list({})[0];
    assert.deepEqual([row.source, row.target, row.model, row.outcome, row.inputTokens, row.outputTokens, row.returnTo], ['vscode', 'lms', 'm1', 'done', 5, 2, 'none']);
    assert.ok(!JSON.stringify(store.db.prepare('SELECT * FROM runs').all()).includes('SECRET-PROMPT'));
    assert.deepEqual([runner.taskText(row.id), ledger.result(row)], ['SECRET-PROMPT', 'Hello'], 'kept as files like any run: what the user wrote, and the answer (streamed)');

    const j = await call('/v1/chat/completions', { model: 'lms:m1', messages: [] });
    assert.deepEqual((await j.json()).choices[0].message.content, 'ok');
    const upErr = await call('/v1/chat/completions', { model: 'lms:m1', messages: [], fail: true });
    assert.deepEqual([upErr.status, await upErr.text()], [400, '{"error":{"message":"bad model"}}'], 'the server\'s own error passes through');
    assert.match(ledger.list({})[0].error!, /HTTP 400/);
    await (await call('/v1/chat/completions', { model: 'lms:m1', stream: true, messages: [], streamFail: true })).text();
    assert.deepEqual([ledger.list({})[0].outcome, ledger.list({})[0].error], ['error', 'exceeds the available context size'], 'an error inside a 200 stream fails the run');

    const paid = call('/v1/chat/completions', { model: 'paid:big', messages: [] });
    for (let i = 0; i < 100 && !consent.pending().length; i++) await new Promise(r => setTimeout(r, 5));
    assert.deepEqual([consent.pending()[0].subject, consent.pending()[0].resource], ['vscode', 'paid'], 'a paid model asks first');
    consent.respond(consent.pending()[0].id, false);
    const denied = await paid;
    assert.deepEqual([denied.status, (await denied.json()).error], [403, { message: 'Agent Spaghetti: denied by the user', type: 'permission_denied' }]);

    const allowed = call('/v1/chat/completions', { model: 'paid:big', messages: [] });
    for (let i = 0; i < 100 && !consent.pending().length; i++) await new Promise(r => setTimeout(r, 5));
    consent.respond(consent.pending()[0].id, true, 'once');
    assert.equal((await allowed).status, 200);
    assert.equal(up.seen.at(-1)!.auth, 'Bearer test-key', 'the key variable is read at request time');

    const missing = await call('/v1/chat/completions', { model: 'nope:x', messages: [] });
    assert.equal(missing.status, 200, 'an unknown name follows the tool\'s route (auto)');
    const tried = await gw.test('vscode');                    // Tools → Test gateway: a real request as the tool, its key never shown
    assert.equal(tried.ok, true); assert.match(tried.lines[0], /^The gateway at http:\/\/127\.0\.0\.1:\d+\/v1 works: .+ answered in \d+ ms \("ok"\)$/);
    assert.equal(tried.lines[1], 'vscode has its key');
    assert.deepEqual([(await gw.test('cursor')).ok, (await gw.test('cursor')).lines[1]], [false, 'cursor has no key yet: Connect it (or Set up gateway) first']);
    gw.key('vscode', false);
    assert.equal((await call('/v1/models')).status, 401, 'revoked');
  } finally { await gw.close(); await up.close(); delete process.env.K; }
  assert.deepEqual(await gw.test('vscode'), { ok: false, lines: ['The model gateway is off (Settings → gateway.port).'] });
});
test('gatewayClient op: a tool\'s model (route) and a key shown once with its setup steps filled in', async () => {
  const { routesFor } = await import('../../packages/core/src/ops.ts');
  const { BUILTINS } = await import('@agent-spaghetti/integrations');
  const store = new Store(':memory:'), settings = new Settings(store);
  const gateway = new Gateway({ settings, store, bus: new Bus(store), runner: { targets: () => [] } as unknown as Runner });
  const s = { settings, store, gateway, loaded: () => ({ integrations: BUILTINS, rejected: [] }) } as never;
  const op = routesFor(s).find(r => r.path === '/v1/gateway/client')!;
  assert.deepEqual(await op.handle({ integration: 'vscode', model: 'lms:m1' }, null as never), { model: 'lms:m1' });
  assert.deepEqual(settings.get('gateway.routes'), ['vscode=lms:m1']);
  const k = await op.handle({ integration: 'vscode', key: 'create' }, null as never) as { key: string; setup: string };
  assert.ok(k.setup.includes(`API key ${k.key}`) && k.setup.includes('"url": "http://127.0.0.1:4141/v1/chat/completions"'), 'the address it will have (on by default)');
  assert.deepEqual(await op.handle({ integration: 'vscode', model: 'auto' }, null as never), { model: 'auto' });
  assert.deepEqual(settings.get('gateway.routes'), []);
  await assert.rejects(async () => op.handle({ integration: 'lmstudio', key: 'create' }, null as never), /cannot use a custom model endpoint/);
});
test('connect op: a tool that takes the gateway by itself gets a new key with the address; disconnect revokes it; a new port sets it up again', async () => {
  const { routesFor } = await import('../../packages/core/src/ops.ts');
  const { BUILTINS } = await import('@agent-spaghetti/integrations');
  const store = new Store(':memory:'), settings = new Settings(store), bus = new Bus(store);
  const gateway = new Gateway({ settings, store, bus: new Bus(store), runner: { targets: () => [] } as unknown as Runner });
  const probe = createServer(); await new Promise<void>(r => probe.listen(0, '127.0.0.1', () => r()));
  const port = (probe.address() as { port: number }).port; await new Promise<void>(r => probe.close(() => r()));
  settings.set('gateway.port', port); await gateway.sync();
  const det = (integration: string) => ({ integration, name: integration, envId: 'windows', installs: [], levels: [], cost: 'free' as const, connectable: 'yes' as const, why: '', connected: false });
  store.saveSnapshot('scan', { ts: 1, envs: [], agents: [], backends: [], rejected: [], detections: [det('vscode'), det('cursor')] });
  const calls: string[][] = [];
  let again = 0;
  const s = { settings, store, gateway, bus, runner: { targets: () => [] }, loaded: () => ({ integrations: BUILTINS, rejected: [] }), cli: () => ({ command: 'node', args: ['/x/cli.ts'] }), gatewayClients: async (a?: boolean) => { if (a) again++; },
    onEnvs: async (_c: string, args: string[], envIds: string[]) => { calls.push(args); return [{ envId: envIds[0], result: { integration: args[0], envId: envIds[0], description: 'd', changes: [], applied: args[3] !== 'dry-run' } }]; } } as never;
  const op = (path: string) => routesFor(s).find(r => r.path === path)!;
  try {
    await op('/v1/connect').handle({ integration: 'vscode' }, null as never);
    const gw = JSON.parse(calls[0][4]);
    assert.deepEqual([gw.url, gw.key.startsWith(KEY_PREFIX), gateway.status().clients.map(c => c.id)], [`http://127.0.0.1:${port}/v1`, true, ['vscode']]);
    await op('/v1/connect').handle({ integration: 'cursor' }, null as never);
    assert.equal(calls[1][4], '', 'a tool that cannot take it (Cursor calls its endpoint from its own servers) gets nothing');
    await op('/v1/connect').handle({ integration: 'vscode', on: false }, null as never);
    assert.deepEqual([calls[2][4], gateway.status().clients], ['', []], 'disconnect: its key goes');
    await op('/v1/setting').handle({ key: 'gateway.port', value: String(port) }, null as never);
    assert.equal(again, 1, 'a port change sets the tools up again');
  } finally { await gateway.close(); }
});
test('a chat message that names a tool goes to that tool (and `then` hops), and its answer is the model\'s reply; setting debug records what came in', async () => {
  const store = new Store(':memory:'), settings = new Settings(store), bus = new Bus(store);
  bus.debug = () => settings.get('debug');
  const started: Array<Record<string, unknown>> = [], notes: string[] = [];
  const tool = { id: 'alpha', name: 'Alpha Agent', kind: 'agent', cost: 'free', envId: 'w', models: [], engine: 'acp', resumable: false } as Target;
  const runner = { targets: () => [tool], begin: async (who: string, req: Record<string, unknown>) => { started.push({ who, ...req }); if (req.task === 'nobody') throw new Error('Alpha is at its limit; no other free tool can take it'); return { id: 7, done: Promise.resolve(req.task === 'break' ? { id: 7, target: 'alpha', outcome: 'error', error: 'alpha.cmd exited with 1: {"type":"error","message":"hook failed"}\n{"type":"error","message":"Rate limit exceeded: today"}' }
    : { id: 7, target: 'alpha', outcome: 'done', inputTokens: 3, outputTokens: 4 }) }; },
    result: () => 'It says hello.', notesOf: () => notes, cancel: () => true } as unknown as Runner;
  const gateway = new Gateway({ settings, store, bus, runner, integrations: () => [{ source: 'builtin', manifest: { id: 'vscode', speaks: { openaiClient: { setup: '', cwd: 'Current working directory: (.+)' } } } } as unknown as Integration] });
  const probe = createServer(); await new Promise<void>(r => probe.listen(0, '127.0.0.1', () => r()));
  const port = (probe.address() as { port: number }).port; await new Promise<void>(r => probe.close(() => r()));
  settings.set('gateway.port', port); await gateway.sync();
  const key = gateway.key('vscode', true)!;
  const call = (body: object) => fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const msg = (content: string) => [{ role: 'system', content: 'Environment:\n* Current working directory: /work/dir\n* x' }, { role: 'user', content }];
  try {
    const r = await (await call({ model: 'auto', messages: msg('<notes>keep it short</notes>\n<tagged_files>\n* /home/u/README.md (3 lines)\n</tagged_files>\n<userRequest>alpha What does this file say? then alpha:other check</userRequest>') })).json();
    assert.deepEqual([r.choices[0].message.content, r.choices[0].finish_reason, r.model, r.usage.total_tokens], ['It says hello.', 'stop', 'agent-spaghetti:alpha', 7]);
    assert.deepEqual([started[0].who, started[0].target, started[0].task, started[0].context, started[0].files, started[0].then, started[0].thenTasks, started[0].cwd, started[0].returnTo], ['vscode', 'alpha', 'What does this file say?', '<notes>keep it short</notes>', ['/home/u/README.md'], ['alpha:other'], ['check'], '/work/dir', 'none']);
    const bad = await call({ model: 'auto', messages: msg('alpha break') });
    assert.equal(bad.status, 200, 'a failure is a reply, not an HTTP error the tool would send again');
    assert.equal((await bad.json()).choices[0].message.content, 'alpha did not answer: hook failed; Rate limit exceeded: today');
    assert.equal((await (await call({ model: 'auto', messages: msg('alpha nobody') })).json()).choices[0].message.content, 'alpha did not answer: Alpha is at its limit; no other free tool can take it', 'one that cannot start is a reply too');
    notes.push('Alpha is at its limit: Beta did this instead');
    assert.equal((await (await call({ model: 'auto', messages: msg('alpha hi') })).json()).choices[0].message.content, '*Alpha is at its limit: Beta did this instead.*\n\nIt says hello.');
    notes.pop();
    const s = await (await call({ model: 'auto', stream: true, messages: msg('alpha hi') })).text();
    assert.ok(s.includes('"content":"It says hello."') && s.includes('"finish_reason":"stop"') && s.trim().endsWith('[DONE]'));
    assert.equal(store.eventsSince(0).filter(e => e.type === 'debug.capture').length, 0, 'off: nothing is recorded');
    settings.set('debug', true);
    await call({ model: 'auto', messages: msg('alpha again') });
    const cap = store.eventsSince(0).filter(e => e.type === 'debug.capture');
    assert.deepEqual(cap.map(e => e.data.what), ['request', 'read']);
    assert.deepEqual([cap[0].data.lastUser, (cap[1].data.directive as { target: string }).target], ['alpha again', 'alpha']);
  } finally { await gateway.close(); }
});

test('a chat message that names no tool: routed to one when routing says so, with the conversation; steps show while it works; titles and tool turns stay with the model', async () => {
  const store = new Store(':memory:'), settings = new Settings(store), bus = new Bus(store), started: Array<Record<string, any>> = [], asked: string[] = [];
  let handsOff = true;
  const started1 = (data: object) => bus.emit({ ts: 1, type: 'run.started', envId: 'hub', source: 'runner', data: data as Record<string, unknown> });
  const runner = { targets: () => [], begin: async (_who: string, req: Record<string, any>) => { started.push(req); return { id: 7, done: new Promise(r => setTimeout(() => {
      started1({ id: 8, target: 'alpha', reason: 'write the page', parentRunId: 7, chainId: 8 }); started1({ id: 9, target: 'other', kind: 'docs', parentRunId: null, chainId: 9 });
      r({ id: 7, target: 'boss', outcome: 'done' }); }, 10)) }; },
    result: () => 'Done.', notesOf: () => [], cancel: () => true, offerLoad: () => null } as unknown as Runner;
  const chatTool = (id: string, cwd?: string) => ({ source: 'builtin', manifest: { id, speaks: { openaiClient: { setup: '', cwd } } } } as unknown as Integration);
  const gateway = new Gateway({ settings, store, bus, runner, integrations: () => [chatTool('vscode', 'Folder: (.+)'), chatTool('coder')], handsOff: (_s, req) => { asked.push(req.task); return handsOff; } });
  const probe = createServer(); await new Promise<void>(r => probe.listen(0, '127.0.0.1', () => r()));
  const port = (probe.address() as { port: number }).port; await new Promise<void>(r => probe.close(() => r()));
  settings.set('gateway.port', port); await gateway.sync();
  const key = gateway.key('vscode', true)!, coder = gateway.key('coder', true)!, tools = [{ type: 'function' }];
  const call = (body: object, k = key) => fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'auto', ...body }) });
  const chat = [{ role: 'user', content: 'Build a page' }, { role: 'assistant', content: 'Built.' }, { role: 'user', content: 'Now make the button blue' }];
  try {
    const s = await (await call({ stream: true, tools, messages: chat })).text();
    assert.deepEqual([started[0].target, started[0].task, started[0].context], ['auto', 'Now make the button blue', 'The conversation so far:\nUser: Build a page\n\nAssistant: Built.']);
    const said = s.split('\n').filter(l => l.startsWith('data: {')).map(l => JSON.parse(l.slice(6)).choices[0].delta.content ?? '').join('');
    assert.equal(said, '*→ alpha: write the page*\n\nDone.', 'its steps, not another chain\'s');
    const noModel = async (body: object) => (await call(body)).status;
    assert.deepEqual([await noModel({ messages: chat }), await noModel({ tools, messages: [...chat, { role: 'assistant', content: '' }, { role: 'tool', content: 'x' }] })], [404, 404], 'to the model (none loaded here)');
    assert.equal((await call({ tools, messages: chat }, coder)).status, 404, 'an agent that uses the gateway as its LLM gets a model, never another tool');
    settings.set('gateway.routes', ['vscode=lms:m1']);
    assert.equal(await noModel({ tools, messages: chat }), 404, 'a model set for the tool is kept');
    settings.set('gateway.routes', []); handsOff = false;
    assert.equal(await noModel({ tools, messages: chat }), 404);
    assert.deepEqual([asked.length, started.length], [2, 1]);
    settings.set('planner', 'boss');
    await (await call({ messages: [{ role: 'user', content: 'planner rebuild the site' }] })).text();
    assert.deepEqual([started[1].target, started[1].task, started[1].context], ['planner', 'rebuild the site', undefined]);
  } finally { await gateway.close(); }
  assert.equal(talkSoFar([{ role: 'user', content: 'a' }, { role: 'user', content: 'b' }]), '', 'a first message has none');
});

test('cwdOf: the folder attached files share', () => {
  assert.deepEqual([cwdOf([]), cwdOf(['e:\\p\\a\\x.md']), cwdOf(['e:\\p\\a\\x.md', 'E:\\p\\b\\y.md']), cwdOf(['/home/u/a/x', '/home/u/a/b/y']), cwdOf(['/x.md'])], [undefined, 'e:\\p\\a', 'e:\\p', '/home/u/a', '/']);
});
