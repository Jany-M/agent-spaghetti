// Delegation: run decisions, ledger (run record), the runner pipeline, the OpenAI engine queue, claude-cli parsing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDecision, type Detection, type Grant, type Integration, type Manifest, type RunEvent, type Snapshot } from '@agent-spaghetti/sdk';
import { fakeEnv } from '@agent-spaghetti/sdk/testing';
import { BUILTINS } from '@agent-spaghetti/integrations';
import { Store } from '../../../packages/core/src/store.ts';
import { Bus } from '../../../packages/core/src/bus.ts';
import { Consent } from '../../../packages/core/src/consent.ts';
import { Settings } from '../../../packages/core/src/settings.ts';
import { Ledger } from '../../../packages/core/src/ledger.ts';
import { Runner, contextFor, targets } from '../../../packages/core/src/runner.ts';
import { openaiRun } from '../../../packages/core/src/engine/openai.ts';
import { claudeArgs, toEvents } from '../../../integrations/claude-cli/index.ts';

const g = (o: Partial<Grant>): Grant => ({ subject: 'cursor', action: 'run', resource: 'claude-cli', mode: 'allow', by: 'user', ts: 0, ...o });
test('runDecision: deny wins, job-bound grants only for their job, budgets turn into a question, defaults by cost', () => {
  const spent = (n: number) => ({ spentUsd: () => n });
  assert.equal(runDecision([], 'cursor', 'lmstudio', 'free', spent(0)).mode, 'allow');
  assert.equal(runDecision([], 'cursor', 'claude-cli', 'metered', spent(0)).mode, 'ask');
  assert.equal(runDecision([g({ mode: 'deny' })], 'cursor', 'claude-cli', 'free', spent(0)).mode, 'deny');
  assert.equal(runDecision([g({ jobId: 'j1' })], 'cursor', 'claude-cli', 'metered', { jobId: 'j2', ...spent(0) }).mode, 'ask');
  assert.equal(runDecision([g({ jobId: 'j1' })], 'cursor', 'claude-cli', 'metered', { jobId: 'j1', ...spent(0) }).mode, 'allow');
  assert.equal(runDecision([g({ budgetUsd: 1 })], 'cursor', 'claude-cli', 'metered', spent(0.4)).mode, 'allow');
  const over = runDecision([g({ budgetUsd: 1 })], 'cursor', 'claude-cli', 'metered', spent(1.2));
  assert.deepEqual([over.mode, over.why], ['ask', 'budget used: $1.20 of $1.00']);
  assert.equal(runDecision([g({ resource: '*' })], 'cursor', 'anything', 'metered', spent(0)).mode, 'allow');
});

test('ledger: chain from any run, spent under a grant, no task text stored', () => {
  const store = new Store(':memory:'), l = new Ledger(store);
  const base = { ts: 10, source: 'cursor', target: 'lmstudio', kind: 'other' as const, taskHash: 'h', outcome: 'done' as const };
  const a = l.record(base), b = l.record({ ...base, parentRunId: a, target: 'claude-cli', costUsd: 0.5 }), c = l.record({ ...base, parentRunId: b, costUsd: 0.25, target: 'claude-cli' });
  assert.deepEqual(l.chain(b).map(r => r.id), [a, b, c]);
  assert.deepEqual(l.chain(c).map(r => r.id), [a, b, c]);
  assert.equal(l.spentUsd(g({ ts: 0 })), 0.75);
  assert.equal(l.spentUsd(g({ ts: 11 })), 0);
  l.update(b, { verdict: 'redo' });
  assert.equal(l.get(b)!.verdict, 'redo');
  assert.equal(l.list({ limit: 2 }).map(r => r.id).join(), `${c},${b}`);
});

const lms = BUILTINS.find(i => i.manifest.id === 'lmstudio')!;
const agentEvents: RunEvent[] = [{ type: 'tool', name: 'Read', summary: '{}' }, { type: 'text', text: 'partial ' }, { type: 'usage', inputTokens: 5, outputTokens: 7, costUsd: 0.25 }, { type: 'done', result: 'final answer' }];
const agent: Integration = { source: 'builtin', manifest: { manifest: 1, id: 'paid-agent', name: 'Paid Agent', roles: ['agent'], cost: 'metered' } as Manifest,
  module: { async *run(_e, _d, req, ctx) { if (req.task === 'boom') throw new Error('kaput'); if (req.task === 'slow') { await new Promise((_, rej) => ctx.signal.addEventListener('abort', () => rej(new Error('stop')))); } yield* agentEvents; } } };
const det = (integration: string, cost: 'free' | 'metered', envId = 'windows', installs: Detection['installs'] = [{ path: '/b/x', via: 'bin' }]) =>
  ({ integration, name: integration, envId, installs, levels: [], cost, connectable: 'yes' as const, why: '' });
const snap: Snapshot = { ts: 1, envs: [{ id: 'windows', state: 'running' }], agents: [], rejected: [], detections: [det('lmstudio', 'free'), det('paid-agent', 'metered')],
  backends: [{ id: 'b', integration: 'lmstudio', model: 'm', envId: 'windows', endpoint: 'http://127.0.0.1:1234', reachableFrom: ['windows'] }] };
function setup(sn: Snapshot = snap) {
  const store = new Store(':memory:'), bus = new Bus(store), consent = new Consent(bus), settings = new Settings(store), ledger = new Ledger(store);
  const host = fakeEnv({ lines: { 'POST http://127.0.0.1:1234/v1/chat/completions': ['data: {"choices":[{"delta":{"content":"He"}}]}', 'data: {"choices":[{"delta":{"content":"llo"}}]}', 'data: [DONE]'] } });
  const resultsDir = mkdtempSync(join(tmpdir(), 'as-res-'));
  const runner = new Runner({ bus, consent, ledger, settings, resultsDir, host: () => host, snapshot: () => sn, integrations: () => [lms, agent],
    runOn: (envId, id, req, o) => agent.module!.run!(host, det(id, 'metered', envId), req, { ...o, inventory: { installed: [], processes: [], listening: [], env: {}, partial: [] } }) });
  return { store, bus, consent, settings, ledger, runner, resultsDir, host };
}
const firstQuestion = async (c: Consent) => { for (let i = 0; i < 50 && !c.pending().length; i++) await new Promise(r => setTimeout(r, 5)); return c.pending()[0]; };
const answerNext = async (c: Consent, allow: boolean, scope?: 'once' | 'job' | 'always') => { c.respond((await firstQuestion(c)).id, allow, scope); };

test('targets: loaded models the host reaches; agents with run() where their program was found, in a running env (host first), listing their agents', () => {
  const s = setup();
  const t = (sn: Snapshot) => targets({ host: () => s.host, snapshot: () => sn, integrations: () => [lms, agent] }).map(x => [x.id, x.kind, x.cost, x.envId, x.models.join()]);
  assert.deepEqual(t(snap), [['lmstudio', 'model', 'free', 'windows', 'm'], ['paid-agent', 'agent', 'metered', 'windows', '']]);
  const wsl: Snapshot = { ...snap, envs: [...snap.envs, { id: 'wsl:T', state: 'running' }],
    detections: [det('lmstudio', 'free'), det('paid-agent', 'metered', 'windows', [{ path: 'C:/Apps/Agent', via: 'installed' }]), det('paid-agent', 'metered', 'wsl:T')],
    agents: [{ id: 'paid-agent:main', integration: 'paid-agent', name: 'Main', envId: 'wsl:T' }, { id: 'paid-agent:other', integration: 'paid-agent', name: 'O', envId: 'windows' }] };
  assert.deepEqual(t(wsl), [['lmstudio', 'model', 'free', 'windows', 'm'], ['paid-agent', 'agent', 'metered', 'wsl:T', 'main']], 'an app without its program cannot run tasks');
  assert.deepEqual(t({ ...wsl, envs: snap.envs }), [['lmstudio', 'model', 'free', 'windows', 'm']], 'stopped env: no target');
  assert.deepEqual(t({ ...snap, detections: snap.detections.map(d => (d.integration === 'paid-agent' ? { ...d, unready: 'its model server is down' } : d)) }).map(x => x[0]), ['lmstudio'], 'not ready: no target');
  const llama = BUILTINS.find(i => i.manifest.id === 'llamacpp')!, two: Snapshot = { ...snap, detections: [det('llamacpp', 'free'), det('lmstudio', 'free')],
    backends: [{ ...snap.backends[0], id: 'c', integration: 'llamacpp', model: 'g' }, snap.backends[0]] };
  const local = (ints: Integration[], sn: Snapshot) => targets({ host: () => s.host, snapshot: () => sn, integrations: () => ints }).map(x => x.id);
  assert.deepEqual(local([llama, lms], two), ['lmstudio'], 'two local model servers with a model loaded: one is used (models.order: LM Studio first)');
  assert.deepEqual(local([llama, lms], { ...two, backends: [two.backends[0]] }), ['llamacpp'], 'the next one when the first has no model loaded');
  // a tool's own agents: one marked off (paid provider, own local model) is left out unless the owner turns it on; its cost travels
  const own: Snapshot = { ...wsl, detections: [det('paid-agent', 'free', 'wsl:T')], agents: [{ id: 'paid-agent:main', integration: 'paid-agent', name: 'Main', envId: 'wsl:T' },
    { id: 'paid-agent:pro', integration: 'paid-agent', name: 'Pro', envId: 'wsl:T', cost: 'metered', off: 'a paid provider' }] };
  const of = (use: string) => { s.settings.setText('agents.use', use); return targets({ host: () => s.host, snapshot: () => own, integrations: () => [agent], settings: s.settings }).map(x => [x.models.join(), JSON.stringify(x.costs ?? {})]); };
  assert.deepEqual(of(''), [['main', '{}']]);
  assert.deepEqual(of('paid-agent:pro=on, paid-agent:main=off'), [['pro', '{"pro":"metered"}']], 'the owner\'s say-so both ways');
});
test('runner: one agent of a free tool on a paid provider asks first, like a paid tool', async () => {
  const s = setup({ ...snap, detections: [det('paid-agent', 'free')], agents: [{ id: 'paid-agent:pro', integration: 'paid-agent', name: 'Pro', envId: 'windows', cost: 'metered' }] });
  const { done } = s.runner.start('cursor', { target: 'paid-agent', task: 'x', model: 'pro' });
  assert.equal((await firstQuestion(s.consent)).cost, 'metered');
  await answerNext(s.consent, false);
  assert.equal((await done).outcome, 'denied');
  assert.equal((await s.runner.start('cursor', { target: 'paid-agent', task: 'y' }).done).outcome, 'done', 'the tool itself: free, no question');
});
test('runner: a tool with no model set in its config is given its free default; a named or owner-set model wins', async () => {
  const s = setup({ ...snap, detections: [{ ...det('paid-agent', 'free'), fallbacks: ['v/free'] }] });
  const model = (req: object) => s.runner.start('cursor', { target: 'paid-agent', task: 'y', ...req }).done.then(r => r.model);
  assert.equal(await model({}), 'v/free');
  assert.equal(await model({ model: 'mine' }), 'mine');
  s.settings.setText('delegate.models', 'paid-agent=owner');
  assert.equal(await model({}), 'owner');
});
test('runner: a tool whose own default would load a local model of its own gives the task to its first free agent', async () => {
  const s = setup({ ...snap, detections: [{ ...det('paid-agent', 'free'), loads: 'its own local model' }],
    agents: [{ id: 'paid-agent:pro', integration: 'paid-agent', name: 'Pro', envId: 'windows', cost: 'metered' }, { id: 'paid-agent:lite', integration: 'paid-agent', name: 'Lite', envId: 'windows' }] });
  s.settings.setText('agents.use', 'paid-agent:pro=on');
  assert.equal((await s.runner.start('cursor', { target: 'paid-agent', task: 'y' }).done).model, 'lite');
});
test('runner: free model runs at once; result file + sha; the prompt never reaches the database', async () => {
  const s = setup();
  const { done } = s.runner.start('cursor', { target: 'lmstudio', task: 'SECRET-TASK say hello', kind: 'summarize', reason: 'r' });
  const row = await done;
  assert.deepEqual([row.outcome, row.model, row.kind, row.reason], ['done', 'm', 'summarize', 'r']);
  assert.equal(readFileSync(row.resultPath!, 'utf8'), 'Hello');
  assert.equal(row.resultSha256!.length, 64);
  assert.ok(!JSON.stringify(s.store.db.prepare('SELECT * FROM runs').all()).includes('SECRET-TASK'));
  assert.ok(!JSON.stringify(s.store.eventsSince(0)).includes('SECRET-TASK'));
});
test('runner: paid target asks; once / job / always; deny and expiry are recorded, nothing runs', async () => {
  const s = setup();
  let r = s.runner.start('cursor', { target: 'paid-agent', task: 'do it', reason: 'needs Claude' });
  await answerNext(s.consent, true, 'once');
  let row = await r.done;
  assert.deepEqual([row.outcome, row.costUsd, row.inputTokens], ['done', 0.25, 5]);
  assert.equal(readFileSync(row.resultPath!, 'utf8'), 'final answer');
  assert.equal(s.runner.taskText(row.id), 'do it', 'the task kept beside its result (the live pane shows it again after a restart)');
  const { routesFor } = await import('../../../packages/core/src/ops.ts');
  const events = routesFor({ store: s.store, bus: new Bus(s.store), ledger: s.ledger, runner: s.runner } as never).find(o => o.path === '/v1/events')!;
  const back = (await events.handle({ traces: true }, null as never) as Array<{ id: number; type: string; data: { stage: string; text: string; runId: number } }>).filter(e => e.type === 'trace.detail');
  assert.deepEqual(back.map(e => [e.data.stage, e.data.text, e.data.runId, e.id < 0]), [['request', 'do it', row.id, true], ['output', 'final answer', row.id, true]], 'a new bus (a restart): question and answer come back from the files');
  const runsOp = routesFor({ store: s.store, bus: s.bus, ledger: s.ledger, runner: s.runner } as never).find(o => o.path === '/v1/runs')!;
  await runsOp.handle({ id: row.id, grade: 'poor', source: 'cursor' }, null as never);
  assert.equal(s.ledger.get(row.id)!.verdict, 'down', 'the caller grades a poor result: the ranking learns from it');
  await assert.rejects(async () => runsOp.handle({ id: row.id, grade: 'good', source: 'someone-else' }, null as never), /only the caller of run/);
  assert.equal(s.settings.grants().length, 0, 'once leaves no grant');
  assert.ok(s.store.eventsSince(0).some(e => e.type === 'run.event' && e.data.tool === 'Read'));
  r = s.runner.start('cursor', { target: 'paid-agent', task: 'x', jobId: 'j1' });
  assert.deepEqual((await firstQuestion(s.consent)).scopes, ['once', 'job', 'always']);
  await answerNext(s.consent, true, 'job'); await r.done;
  assert.equal(s.settings.grants()[0].jobId, 'j1');
  assert.equal((await s.runner.start('cursor', { target: 'paid-agent', task: 'x', jobId: 'j1' }).done).outcome, 'done', 'same job: no question');
  r = s.runner.start('cursor', { target: 'paid-agent', task: 'x' });
  await answerNext(s.consent, false);
  row = await r.done;
  assert.deepEqual([row.outcome, row.error], ['denied', 'denied by the user']);
  s.settings.set('consent.timeoutSec', 0.02 as never);
  row = await s.runner.start('cursor', { target: 'paid-agent', task: 'x' }).done;
  assert.deepEqual([row.outcome, row.error], ['expired', 'no answer in time (questions wait in the Agent Spaghetti tray)']);
  s.settings.setGrants([g({ subject: 'cursor', resource: 'paid-agent', mode: 'deny' })]);
  assert.equal((await s.runner.start('cursor', { target: 'paid-agent', task: 'x' }).done).outcome, 'denied');
});
test('runner: errors and cancellation end the run cleanly; nested delegations link to the running parent; unknown target and model are refused up front', async () => {
  const s = setup();
  s.settings.setGrants([g({ resource: 'paid-agent' })]);
  const boom = await s.runner.start('cursor', { target: 'paid-agent', task: 'boom' }).done;
  assert.deepEqual([boom.outcome, boom.error], ['error', 'kaput']);
  const slow = s.runner.start('cursor', { target: 'paid-agent', task: 'slow' });
  await new Promise(r => setTimeout(r, 20));
  const nested = await s.runner.start('paid-agent', { target: 'lmstudio', task: 'sub-task' }).done;
  assert.equal(nested.parentRunId, slow.id, 'a delegation from a running agent belongs to its task');
  assert.equal(s.runner.cancel(slow.id), true);
  assert.equal((await slow.done).outcome, 'cancelled');
  assert.throws(() => s.runner.start('cursor', { target: 'nope', task: 'x' }), /unknown or unavailable target nope/);
  assert.throws(() => s.runner.start('cursor', { target: 'lmstudio', task: 'x', model: 'other' }), /no loaded model other/);
});

test('OpenAI engine: one request at a time per server; queue reported; usage parsed', async () => {
  const env = fakeEnv({ lines: { 'POST http://h/v1/chat/completions': ['data: {"choices":[{"delta":{"content":"a"}}]}', 'data: {"choices":[],"usage":{"prompt_tokens":2,"completion_tokens":1}}', 'data: [DONE]'] } });
  const queue: string[] = [];
  const run = async () => { const out: RunEvent[] = []; for await (const e of openaiRun(env, { endpoint: 'http://h', base: '/v1', model: 'm', concurrency: 1 }, { target: 't', task: 'x' },
    { signal: new AbortController().signal, onQueue: (w, r) => queue.push(`${w}/${r}`) })) out.push(e); return out; };
  const [a] = await Promise.all([run(), run()]);
  assert.deepEqual(a, [{ type: 'text', text: 'a' }, { type: 'usage', inputTokens: 2, outputTokens: 1, costUsd: 0 }, { type: 'done', result: 'a' }]);
  assert.ok(queue.includes('1/1'), `second request waited: ${queue}`);
  assert.equal(queue.at(-1), '0/0');
  assert.match(env.inputs['POST http://h/v1/chat/completions'], /"stream":true,"stream_options":\{"include_usage":true\}/);
});
test('claude-cli: read-only unless a folder and an editing kind; stream-json → events (subagents skipped); sessions resume', () => {
  assert.deepEqual(claudeArgs({ target: 'claude-cli', task: 'x' }).slice(4, 6), ['--permission-mode', 'dontAsk']);
  assert.deepEqual(claudeArgs({ target: 'claude-cli', task: 'x', kind: 'code-edit', cwd: '/w' }).slice(4, 6), ['--permission-mode', 'acceptEdits']);
  assert.deepEqual(claudeArgs({ target: 'claude-cli', task: 'x', kind: 'review', cwd: '/w', model: 'opus' }).slice(4), ['--permission-mode', 'dontAsk', '--permission-prompts', 'none', '--model', 'opus']);
  assert.deepEqual(claudeArgs({ target: 'claude-cli', task: 'x', split: true }).slice(-2), ['--allowedTools', 'mcp__agent-spaghetti'], 'the planner may hand steps out');
  assert.deepEqual(toEvents('{"type":"assistant","parent_tool_use_id":null,"message":{"content":[{"type":"text","text":"hi"},{"type":"tool_use","name":"Read","input":{"file":"a"}}]}}'),
    [{ type: 'text', text: 'hi' }, { type: 'tool', name: 'Read', summary: '{"file":"a"}' }]);
  assert.deepEqual(toEvents('{"type":"assistant","parent_tool_use_id":"t1","message":{"content":[{"type":"text","text":"sub"}]}}'), []);
  assert.deepEqual(toEvents('{"type":"result","is_error":false,"result":"done!","total_cost_usd":0.01,"usage":{"input_tokens":3,"output_tokens":4}}'),
    [{ type: 'usage', inputTokens: 3, outputTokens: 4, costUsd: 0.01 }, { type: 'done', result: 'done!' }]);
  assert.deepEqual(toEvents('{"type":"result","is_error":true,"result":"Not logged in"}').at(-1), { type: 'error', message: 'Not logged in' });
  assert.deepEqual(toEvents('not json'), []);
  assert.deepEqual(toEvents('{"type":"system","subtype":"init","session_id":"s-1"}'), [{ type: 'session', id: 's-1' }]);
  assert.deepEqual(claudeArgs({ target: 'claude-cli', task: 'x', session: 's-1' }).slice(-2), ['--resume', 's-1']);
});
test('codex: read-only unless a folder and an editing kind; resume; JSONL → events', async () => {
  const { codexArgs, codexEvents } = await import('../../../integrations/codex/index.ts');
  assert.deepEqual(codexArgs({ target: 'codex', task: 'x' }), ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'read-only', '-']);
  assert.deepEqual(codexArgs({ target: 'codex', task: 'x', kind: 'tests', cwd: '/w', model: 'm', session: 't1' }).slice(4),
    ['workspace-write', '--model', 'm', 'resume', 't1', '-']);
  assert.deepEqual(['{"type":"thread.started","thread_id":"t1"}', '{"type":"item.completed","item":{"id":"i","type":"command_execution","command":"ls","status":"completed"}}',
    '{"type":"item.completed","item":{"id":"r","type":"reasoning","text":"hmm"}}', '{"type":"item.completed","item":{"id":"m","type":"agent_message","text":"hi"}}',
    '{"type":"turn.completed","usage":{"input_tokens":3,"output_tokens":4}}', '{"type":"turn.failed","error":{"message":"quota"}}', 'noise'].flatMap(codexEvents),
  [{ type: 'session', id: 't1' }, { type: 'tool', name: 'command_execution', summary: 'ls' }, { type: 'text', text: 'hi' }, { type: 'usage', inputTokens: 3, outputTokens: 4 }, { type: 'error', message: 'quota' }]);
});

test('hermes: stream-json args and events', async () => {
  const { hermesArgs, hermesEvents } = await import('../../../integrations/hermes/index.ts');
  assert.deepEqual(hermesArgs({ target: 'hermes', task: 'x' }), ['chat', '--query-file', '-', '-Q', '--format', 'stream-json']);
  assert.deepEqual(hermesArgs({ target: 'hermes', task: 'x', model: 'm', session: 's1' }).slice(6), ['--model', 'm', '--resume', 's1']);
  assert.deepEqual(['Session: local-1', '{"type":"system","subtype":"init"}', '{"type":"text","text":"pong"}',
    '{"type":"result","session_id":"local-1","exit_code":0,"text":"pong","tokens":{"input":3,"output":4}}'].flatMap(hermesEvents),
  [{ type: 'text', text: 'pong' }, { type: 'session', id: 'local-1' }, { type: 'usage', inputTokens: 3, outputTokens: 4 }, { type: 'done', result: 'pong' }]);
  assert.deepEqual(hermesEvents('{"type":"result","exit_code":1,"error":"quota"}').at(-1), { type: 'error', message: 'quota' });
});
test('kilo: run --format json; model, session, --auto only for edits with a folder; JSON events → run events, one usage total', async () => {
  const { kiloArgs, kiloModule } = await import('../../../integrations/kilo/index.ts');
  assert.deepEqual(kiloArgs({ target: 'kilo', task: 'x' }), ['run', '--format', 'json']);
  assert.deepEqual(kiloArgs({ target: 'kilo', task: 'x', model: 'kilo/kilo-auto/free', session: 's1', cwd: '/p', kind: 'code-edit' }).slice(3), ['-m', 'kilo/kilo-auto/free', '-s', 's1', '--auto']);
  const ev = (type: string, part: object) => JSON.stringify({ type, sessionID: 'ses_1', part });
  const env = fakeEnv({ lines: { 'C:/k/kilo.exe run --format json': ['noise', ev('step_start', {}), ev('tool_use', { tool: 'glob', state: { title: 'src' } }),
    ev('step_finish', { tokens: { input: 5, output: 1 }, cost: 0 }), ev('text', { text: 'done it' }), ev('step_finish', { tokens: { input: 2, output: 3 }, cost: 0 })] } });
  const det = { integration: 'kilo', name: 'Kilo', envId: 'windows', installs: [{ path: 'C:/k/kilo.exe', via: 'path' as const }], levels: [], cost: 'unknown' as const, connectable: 'yes' as const, why: '' };
  const out = []; for await (const e of kiloModule.run!(env, det, { target: 'kilo', task: 'hi' }, { signal: new AbortController().signal } as never)) out.push(e);
  assert.deepEqual(out, [{ type: 'session', id: 'ses_1' }, { type: 'tool', name: 'glob', summary: 'src' }, { type: 'text', text: 'done it' },
    { type: 'usage', inputTokens: 7, outputTokens: 4, costUsd: 0 }, { type: 'done', result: 'done it' }]);
  assert.equal(env.inputs['C:/k/kilo.exe run --format json'], 'hi', 'the task on stdin');
});
test('cline: JSON mode, plan mode unless edits with a folder, the task as the prompt argument; JSON lines → events', async () => {
  const { clineArgs, clineEvents } = await import('../../../integrations/cline/index.ts');
  assert.deepEqual(clineArgs({ target: 'cline', task: '-x task' }), ['--json', '--plan', '--', '-x task']);
  assert.deepEqual(clineArgs({ target: 'cline', task: 't', cwd: '/p', kind: 'code-edit', model: 'm' }), ['--json', '--cwd', '/p', '--model', 'm', '--', 't']);
  assert.deepEqual(clineArgs({ target: 'cline', task: 't', model: 'openrouter/free' }), ['--json', '--plan', '-P', 'openrouter', '--model', 'openrouter/free', '--', 't'], 'the router id names its provider');
  const ag = (event: object) => JSON.stringify({ type: 'agent_event', event });
  assert.deepEqual(['noise', ag({ type: 'content_start', contentType: 'reasoning', text: 'hmm' }), ag({ type: 'content_start', contentType: 'text', text: 'Hi' }),
    JSON.stringify({ type: 'run_result', finishReason: 'completed', text: 'Hi', usage: { inputTokens: 5, outputTokens: 1, totalCost: 0 } })].flatMap(clineEvents),
  [{ type: 'text', text: 'Hi' }, { type: 'usage', inputTokens: 5, outputTokens: 1, costUsd: 0 }, { type: 'done', result: 'Hi' }]);
  assert.deepEqual(clineEvents(JSON.stringify({ type: 'run_result', finishReason: 'max_retries', usage: {} })).at(-1), { type: 'error', message: 'Cline stopped: max_retries' });
  assert.deepEqual(clineEvents('{"type":"error","message":"no key"}'), [{ type: 'error', message: 'no key' }]);
});

test('offerLoad: a local server up with nothing loaded asks first, loads the last model on a yes, and does not ask again soon', async () => {
  const none: Snapshot = { ...snap, backends: [], detections: [{ ...det('lmstudio', 'free'), endpoint: 'http://127.0.0.1:1234' }] };
  const s = setup(none);
  assert.equal(s.runner.offerLoad('vscode'), null, 'no history: nothing to offer');
  s.ledger.record({ ts: 1, source: 'vscode', target: 'lmstudio', model: 'gemma:2', kind: 'other', taskHash: 'h', outcome: 'done' });
  assert.deepEqual(s.runner.offerLoad('vscode'), { name: 'LM Studio', model: 'gemma', context: 16384 }, 'the second instance suffix is dropped');
  const q = await firstQuestion(s.consent);
  assert.equal(q.labels?.title, 'Load gemma in LM Studio?');
  assert.deepEqual(s.host.calls, [], 'nothing is loaded before the answer');
  assert.deepEqual(s.runner.offerLoad('vscode'), { name: 'LM Studio', model: 'gemma', context: 16384 });
  s.consent.respond(q.id, true, 'once');
  for (let i = 0; i < 50 && !s.host.calls.length; i++) await new Promise(r => setTimeout(r, 5));
  assert.deepEqual(s.host.calls, ['POST http://127.0.0.1:1234/api/v1/models/load']);
  assert.equal(s.host.inputs['POST http://127.0.0.1:1234/api/v1/models/load'], '{"model":"gemma","context_length":16384}');
  assert.equal(s.consent.pending().length, 0, 'asked once within the time');
  assert.equal(setup().runner.offerLoad('vscode'), null, 'a model is loaded: no offer');
});

test('contextFor: room for the request and its answer, in steps, within limits', () => {
  assert.deepEqual([contextFor(), contextFor(100), contextFor(5000), contextFor(16080), contextFor(900000)], [16384, 8192, 8192, 32768, 131072]);
});
test('offerLoad: a model loaded with too little room is unloaded and loaded again with a bigger context, after the user says yes', async () => {
  const s = setup({ ...snap, detections: [{ ...det('lmstudio', 'free'), endpoint: 'http://127.0.0.1:1234' }] });
  assert.deepEqual(s.runner.offerLoad('vscode', { need: 16080, reload: { target: 'lmstudio', model: 'm' } }), { name: 'LM Studio', model: 'm', context: 32768 });
  const q = await firstQuestion(s.consent);
  assert.equal(q.labels?.title, 'Reload m with room for 32768 tokens?');
  s.consent.respond(q.id, true, 'once');
  for (let i = 0; i < 50 && s.host.calls.length < 2; i++) await new Promise(r => setTimeout(r, 5));
  assert.deepEqual(s.host.calls, ['POST http://127.0.0.1:1234/api/v1/models/unload', 'POST http://127.0.0.1:1234/api/v1/models/load']);
  assert.equal(s.host.inputs['POST http://127.0.0.1:1234/api/v1/models/load'], '{"model":"m","context_length":32768}');
});
