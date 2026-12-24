// The dispatcher: auto routing (ranking, or the dispatcher model's pick), the watchdog, never acting on its own runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Detection, Integration, Manifest, Snapshot, Target } from '@agent-spaghetti/sdk';
import { fakeEnv } from '@agent-spaghetti/sdk/testing';
import { Store } from '../../../packages/core/src/store.ts';
import { Bus } from '../../../packages/core/src/bus.ts';
import { Consent } from '../../../packages/core/src/consent.ts';
import { Settings } from '../../../packages/core/src/settings.ts';
import { Ledger } from '../../../packages/core/src/ledger.ts';
import { Runner } from '../../../packages/core/src/runner.ts';
import { Dispatcher, parseRoute, routePrompt } from '../../../packages/core/src/dispatcher.ts';

let answer = 'coder';
const agent = (id: string, cost: 'free' | 'metered'): Integration => ({ source: 'builtin', manifest: { manifest: 1, id, name: id, roles: ['agent'], cost } as Manifest,
  module: { async *run(_e, _d, req, ctx) {
    if (id === 'brain') { yield { type: 'done', result: answer }; return; }
    if (req.task.startsWith('fail')) { yield id === 'coder' ? { type: 'error', message: 'boom' } : { type: 'done', result: '' }; return; }
    if (req.task.startsWith('hang')) await new Promise((_, rej) => ctx.signal.addEventListener('abort', () => rej(ctx.signal.reason)));
    yield { type: 'done', result: `${id} did it` };
  } } });
const agents = [agent('paid', 'metered'), agent('coder', 'free'), agent('brain', 'free'), agent('helper', 'free')];
const det = (i: Integration): Detection => ({ integration: i.manifest.id, name: i.manifest.id, envId: 'windows', installs: [{ path: '/b/x', via: 'bin' }], levels: [], cost: i.manifest.cost!, connectable: 'yes', why: '' });
const snap: Snapshot = { ts: 1, envs: [{ id: 'windows', state: 'running' }], agents: [], rejected: [], backends: [], detections: agents.map(det) };
function setup(queues: Record<string, { waiting: number; running: number }> = {}) {
  const store = new Store(':memory:'), bus = new Bus(store), consent = new Consent(bus), settings = new Settings(store), ledger = new Ledger(store), host = fakeEnv({});
  let dispatcher!: Dispatcher;
  const runner = new Runner({ bus, consent, ledger, settings, resultsDir: mkdtempSync(join(tmpdir(), 'as-disp-')), host: () => host, snapshot: () => snap, integrations: () => agents,
    route: (s, r, w, f) => dispatcher.route(s, r, w, f),
    runOn: (_e, id, req, o) => agents.find(a => a.manifest.id === id)!.module!.run!(host, det(agents.find(a => a.manifest.id === id)!), req, { ...o, inventory: { installed: [], processes: [], listening: [], env: {}, partial: [] } }) });
  dispatcher = new Dispatcher({ runner, settings, bus, ledger, live: () => ({ queues }) as never });
  const actions = () => store.eventsSince(0).filter(e => e.type === 'dispatcher.action').map(e => e.data);
  return { store, settings, ledger, runner, dispatcher, actions, consent };
}
const T = (id: string, models: string[] = []): Target => ({ id, name: id, kind: 'agent', cost: 'free', envId: 'w', models, engine: 'module', resumable: false });

test('routePrompt and parseRoute: one id from the list (optionally :model); anything else is no pick', () => {
  assert.match(routePrompt('do x', [T('a', ['m1'])]), /- a: a, agent, free, opens and changes files, agents: m1\n\nTask:\ndo x$/);
  assert.deepEqual(parseRoute(' `a:m1`.\nbecause', [T('a', ['m1'])]), { target: 'a', model: 'm1' });
  assert.deepEqual(parseRoute('a:zz', [T('a', ['m1'])]), { target: 'a' });
  assert.equal(parseRoute('I would pick b', [T('a')]), null);
});
test('auto without a dispatcher model: the best-ranked target other than the caller; unknown targets stay errors', async () => {
  const s = setup();
  const r = await s.runner.begin('coder', { target: 'auto', task: 't' });
  assert.equal(s.ledger.get(r.id)!.target, 'brain', 'free first, scan order, never the caller');
  await assert.rejects(s.runner.begin('cli', { target: 'nope', task: 't' }), /unknown or unavailable target nope/);
  assert.equal(s.actions()[0].why, 'free, medium tier', 'why: from the ranking');
});
test('with a dispatcher model: its pick (recorded as its own run), unknown targets routed too; a bad answer falls back to the ranking', async () => {
  const s = setup(); s.settings.set('dispatcher.model', 'brain');
  answer = 'helper';
  const r = await s.runner.begin('cli', { target: 'nope', task: 'fix the tests' });
  assert.equal(s.ledger.get(r.id)!.target, 'helper');
  assert.ok(s.ledger.list({}).some(x => x.source === 'agent-spaghetti' && x.target === 'brain' && x.returnTo === 'none'));
  answer = 'no idea';
  assert.equal(s.ledger.get((await s.runner.begin('cli', { target: 'auto', task: 'x' })).id)!.target, 'coder');
  assert.match(String(s.actions().at(-1)!.why), /not a target/);
});
test('auto hops in then are routed when they start', async () => {
  const s = setup();
  const { id, done } = await s.runner.begin('cli', { target: 'coder', task: 't', then: ['auto'] });
  await done;
  assert.deepEqual(s.ledger.hops(id).map(h => h.target), ['coder', 'brain']);
});
test('watchdog: off without a model; a stuck run goes to the next target once per chain, then is reported once; its own runs are left alone', async () => {
  const s = setup();
  s.settings.setGrants([{ subject: 'cli', action: 'run', resource: '*', mode: 'allow', by: 'user', ts: 0 }]);
  const later = () => Date.now() + 3600_000, tick = () => new Promise(res => setTimeout(res, 20));
  const r = s.runner.start('cli', { target: 'paid', task: 'hang on' });
  const own = s.runner.start('agent-spaghetti', { target: 'helper', task: 'hang mine' });
  await tick();
  s.dispatcher.check(later());
  assert.equal(s.actions().length, 0, 'off');
  s.settings.set('dispatcher.model', 'brain');
  s.dispatcher.check(later()); await tick();
  const hops = s.ledger.hops(r.id);
  assert.deepEqual(hops.map(h => [h.target, h.outcome]), [['paid', 'error'], ['coder', 'running']]);
  assert.equal(hops[0].error, 'no progress: handed to coder');
  s.dispatcher.check(later()); s.dispatcher.check(later());
  assert.deepEqual(s.actions().map(a => a.what), ['handed-over', 'stuck'], 'second time: reported once, left to its deadline');
  assert.equal(s.ledger.get(own.id)!.outcome, 'running');
  s.runner.active().forEach(a => s.runner.cancel(a.id));
  await r.done; await own.done;
});
test('auto: among equally cheap targets the one with the shortest queue', async () => {
  const { dispatcher } = setup({ coder: { waiting: 2, running: 1 } });
  assert.equal((await dispatcher.route('cli', { target: 'auto', task: 't' })).target, 'brain', 'coder is busy: the next free one');
});
test('escalation: a target Agent Spaghetti chose fails or answers nothing → the next in the ranking, once per chain; a named target never escalates', async () => {
  const s = setup();
  const r = await s.runner.begin('cli', { target: 'auto', task: 'fail: summarize this' });
  const hops = s.ledger.hops((await r.done).chainId);
  assert.deepEqual(hops.map(h => [h.target, h.outcome]), [['coder', 'error'], ['brain', 'done']], 'brain answered nothing: once per chain, so the chain ends there');
  assert.deepEqual(s.actions().filter(a => a.what === 'escalated').map(a => [a.from, a.to]), [['coder', 'brain']]);
  const named = await s.runner.begin('cli', { target: 'coder', task: 'fail again' });
  assert.equal(s.ledger.hops((await named.done).chainId).length, 1);
  s.settings.set('routing.escalate', false);
  assert.equal(s.ledger.hops((await (await s.runner.begin('cli', { target: 'auto', task: 'fail once more' })).done).chainId).length, 1);
});
test('routing settings shape the pick: your pick per kind first, never for a kind skipped, the kind that needs an agent', async () => {
  const s = setup();
  s.settings.setText('routing.prefer', 'summarize=helper'); s.settings.setText('routing.never', 'summarize=coder');
  const r = s.dispatcher.ranking({ kind: 'summarize', difficulty: 'light' }, 'cli');
  assert.deepEqual(r.map(x => [x.target.id, x.skip ?? '']), [['helper', ''], ['brain', ''], ['paid', ''], ['coder', 'never for summarize (your choice)']]);
  assert.equal((await s.runner.begin('cli', { target: 'auto', task: 'summarize the notes' })).id > 0, true);
  assert.equal(s.actions().at(-1)!.to, 'helper');
  assert.match(String(s.actions().at(-1)!.why), /^your pick for summarize, free/);
});
test('delegate.models: an agent target without a model in the task uses the owner\'s default for it', async () => {
  const s = setup(); s.settings.setText('delegate.models', 'coder=fast');
  const r = s.runner.start('cli', { target: 'coder', task: 'summarize x' });
  assert.equal((await r.done).model, 'fast');
  assert.equal((await s.runner.start('cli', { target: 'coder', task: 'summarize y', model: 'other' }).done).model, 'other', 'the task\'s own model wins');
  s.settings.setText('delegate.models', 'coder=fast, coder:plan=deep, coder:heavy=strong');
  assert.equal((await s.runner.start('cli', { target: 'coder', task: 'plan the move', kind: 'plan' }).done).model, 'deep', 'one for the kind');
  assert.equal((await s.runner.start('cli', { target: 'coder', task: 'fix it', kind: 'code-edit', difficulty: 'heavy' }).done).model, 'strong', 'one for the difficulty');
});
test('model(): the loaded model routing picks for a gateway request; agents are no models', () => {
  const s = setup();
  assert.equal(s.dispatcher.model('ide', 'Summarize this'), undefined, 'only agents here');
});
test('a named free agent busy with another task: the next one in line takes the new one; a busy paid one is not passed over', async () => {
  const s = setup();
  const first = s.runner.start('cursor', { target: 'coder', task: 'hang here', kind: 'summarize' });
  for (let i = 0; i < 50 && !s.runner.active().length; i++) await new Promise(r => setTimeout(r, 5));
  const second = await s.runner.begin('vscode', { target: 'coder', task: 'summarize this', kind: 'summarize' });
  const row = await second.done;
  assert.notEqual(row.target, 'coder', 'coder is busy: not waited on');
  assert.ok(['helper', 'brain'].includes(row.target));
  s.runner.cancel(first.id); await first.done;
  assert.equal((await (await s.runner.begin('vscode', { target: 'coder', task: 'summarize that', kind: 'summarize' })).done).target, 'coder', 'free again: named, it takes it');
});
test('usage limits: a named free tool at its limit goes to the next free one (never a paid one), is not tried again until it resets, and shares its account; the caller is told', async () => {
  let calls: string[] = [];
  const quota = 'Rate limit exceeded: free-models-per-day';
  const tool = (id: string, cost: 'free' | 'metered', empty: string[]): Integration => ({ source: 'builtin', manifest: { manifest: 1, id, name: id.toUpperCase(), roles: ['agent'], cost } as Manifest,
    module: { async *run(_e, _d, req) { calls.push(`${id}:${req.model ?? ''}`); if (empty.includes(req.model ?? '')) { yield { type: 'error', message: quota }; throw new Error(`${id} exited with 1`); } yield { type: 'done', result: `${id} did it` }; } } });
  const all = [tool('paid', 'metered', []), tool('one', 'free', ['r/free']), tool('two', 'free', ['r/free']), tool('three', 'free', [])];
  const acc = { 'r/free': 'r:free' }, dets = all.map(i => ({ ...det(i), name: i.manifest.name, ...(['one', 'two'].includes(i.manifest.id) ? { fallbacks: ['r/free'], accounts: acc } : {}) }));
  const store = new Store(':memory:'), bus = new Bus(store), settings = new Settings(store), ledger = new Ledger(store), host = fakeEnv({});
  let dispatcher!: Dispatcher, found = dets;
  const runner = new Runner({ bus, consent: new Consent(bus), ledger, settings, resultsDir: mkdtempSync(join(tmpdir(), 'as-lim-')), host: () => host, snapshot: () => ({ ...snap, detections: found }), integrations: () => all,
    route: (s, r, w, f) => dispatcher.route(s, r, w, f), runOn: (_e, id, req, o) => all.find(a => a.manifest.id === id)!.module!.run!(host, dets[0], req, { ...o, inventory: { installed: [], processes: [], listening: [], env: {}, partial: [] } }) });
  dispatcher = new Dispatcher({ runner, settings, bus, ledger });
  const ask = async (target: string) => { calls = []; const { id, done } = await runner.begin('cli', { target, task: 't' }); const row = await done; return [row.target, ledger.result(row), runner.notesOf(id).length, calls.join(' ')]; };

  assert.deepEqual(await ask('one'), ['three', 'three did it', 1, 'one:r/free three:'], 'two is on the same account: skipped');
  assert.deepEqual(await ask('one'), ['three', 'three did it', 1, 'three:'], 'not tried again');
  assert.deepEqual(await ask('two'), ['three', 'three did it', 1, 'three:']);
  assert.match(runner.notesOf(ledger.list({ limit: 1 })[0].chainId)[0], /^TWO is at its limit until .* \(Rate limit exceeded: free-models-per-day\): THREE did this instead$/);
  assert.deepEqual(store.recentEvents(9, 'target.limited').map(e => [e.data.target, e.data.account]), [['one', 'r:free']]);
  found = dets.filter(d => d.integration !== 'three');
  await assert.rejects(runner.begin('cli', { target: 'one', task: 't' }), /ONE is at its limit until .*no other free tool can take this/);
  assert.equal(new Settings(store).limits()['r:free'].why, quota, 'kept across a restart');
  found = dets.map(d => (d.integration === 'two' ? { ...d, fallbacks: ['r/free', 'own/free'], accounts: { ...acc, 'own/free': 'own:free' } } : d));
  settings.setLimits({});
  assert.deepEqual(await ask('two'), ['two', 'two did it', 0, 'two:r/free two:own/free'], 'its own next free option first');
});

const HEAVY = 'Migrate the whole app to the new architecture';
const planning = (connected = true) => { const d = snap.detections.find(x => x.integration === 'paid')!; d.connected = connected; return () => { delete d.connected; }; };
const asked = async (s: ReturnType<typeof setup>) => { for (let i = 0; i < 200 && !s.consent.pending().length; i++) await new Promise(r => setTimeout(r, 5)); return s.consent.pending()[0]; };
test('planner: off by default; set, it gets heavy tasks and those that name it, with the steps to hand out; its own steps never go back to it', async () => {
  const s = setup(), restore = planning();
  try {
    await assert.rejects(s.runner.begin('cli', { target: 'planner', task: 'x' }), /planner: none is set/);
    assert.notEqual(s.ledger.get((await s.runner.begin('cli', { target: 'auto', task: 'x', difficulty: 'light' })).id)!.target, 'paid');
    s.settings.set('planner', 'paid');
    const r = await s.runner.begin('cli', { target: 'auto', task: HEAVY });
    const q = await asked(s);
    assert.deepEqual([q.resource, s.ledger.get(r.id)!.target], ['paid', 'paid'], 'a paid planner asks first');
    s.consent.respond(q.id, true, 'once');
    assert.equal((await r.done).outcome, 'done');
    assert.match(s.runner.taskText(r.id)!, /^You are the planner[\s\S]*## Task\nMigrate the whole app/);
    const step = await s.runner.begin('paid', { target: 'auto', task: HEAVY, parentRunId: r.id });
    assert.notEqual(s.ledger.get(step.id)!.target, 'paid', 'a step is not planned again');
    await assert.rejects(s.runner.begin('coder', { target: 'planner', task: 'x', parentRunId: r.id }), /already one of its steps/);
    assert.equal(s.ledger.get((await s.runner.begin('cli', { target: 'auto', task: 'fix a typo', difficulty: 'light' })).id)!.target, 'coder', 'an easy task goes straight to a free tool');
  } finally { restore(); }
  const off = planning(false);
  try { await assert.rejects(s.runner.begin('cli', { target: 'planner', task: 'x' }), /paid is not connected/); } finally { off(); }
});
test('planner: turned down, the task goes on with a free tool and the caller is told', async () => {
  const s = setup(), restore = planning(); s.settings.set('planner', 'paid');
  try {
    const r = await s.runner.begin('cli', { target: 'auto', task: HEAVY });
    s.consent.respond((await asked(s)).id, false);
    const last = await r.done;
    assert.deepEqual([last.target, last.outcome, s.runner.notesOf(r.id)], ['coder', 'done', ['paid was not allowed: coder did this instead']]);
    assert.equal(s.runner.taskText(last.id), HEAVY, 'the plain task, not the planner\'s');
    const named = await s.runner.begin('cli', { target: 'planner', task: 'x' });
    s.consent.respond((await asked(s)).id, false);
    assert.equal((await named.done).outcome, 'denied', 'named by the user: no means no');
  } finally { restore(); }
});
test('stopping a run stops the steps it handed out', async () => {
  const s = setup();
  const r = await s.runner.begin('cli', { target: 'coder', task: 'hang a' }), step = await s.runner.begin('coder', { target: 'helper', task: 'hang b', parentRunId: r.id });
  await new Promise(x => setTimeout(x, 20));
  s.runner.cancel(r.id);
  assert.deepEqual([(await r.done).outcome, (await step.done).outcome], ['cancelled', 'cancelled']);
});
test('handsOff: a chat message goes to a tool for work in the folder, web research or a job above the loaded model; talk stays with the model', () => {
  const s = setup();
  const ask = (task: string, o = {}) => s.dispatcher.handsOff('ide', { target: 'auto', task, cwd: '/w', ...o });
  assert.equal(ask('ok thanks'), true, 'no model loaded: a tool');
  const real = s.runner.targets.bind(s.runner);
  s.runner.targets = () => [{ ...T('lms', ['small-7b']), kind: 'model', engine: 'openai' }, ...real()];
  assert.deepEqual([ask('ok thanks'), ask('The login button stopped working'), ask('Add a dark mode'), ask('What does this say?', { files: ['/w/a.md'] }), ask('Correct the spelling please', { cwd: undefined })], [false, true, true, true, false]);
});
