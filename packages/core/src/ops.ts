// Handlers for the operations declared once in sdk/ops.ts. Per-environment work goes through Services.onEnvs (core/dispatch).
import type { EnvResult, Grant, LiveState, OpId, OpIO, RunView, SettingsOut, Snapshot, StoredEvent, Target, TraceData } from '@agent-spaghetti/sdk';
import { AUTO, DIFFICULTIES, EDIT_KINDS, HANDOFF_KINDS, OPS, declaredActions, rankTargets, savings, targetLimits, withCosts, levelsOf, renderConfigReport, toolRows, withGrants, withoutGrants } from '@agent-spaghetti/sdk';
import type { Store } from './store.ts';
import type { Bus } from './bus.ts';
import type { Loaded } from './registry.ts';
import type { Route } from './serve.ts';
import type { Settings } from './settings.ts';
import type { Consent } from './consent.ts';
import type { EnvCommand, EnvResults } from './actions.ts';
import type { Ledger } from './ledger.ts';
import { connectedWhy } from './engine/inspect.ts';
import type { Runner } from './runner.ts';
import type { Gateway } from './gateway.ts';
import type { Dispatcher } from './dispatcher.ts';
import { ENGINES } from './engine/inspect.ts';

export interface Services {
  store: Store; bus: Bus; settings: Settings; consent: Consent; ledger: Ledger; runner: Runner; gateway: Gateway; dispatcher: Dispatcher;
  shutdown(): void;
  host(): import('@agent-spaghetti/sdk').Environment | null;
  /** How to run agent-spaghetti in an environment (clients start its MCP bridge with it). */
  cli(envId: string): import('@agent-spaghetti/sdk').Cli | null;
  /** scan(): one full scan at a time (shared by concurrent callers); saves the snapshot. */
  loaded(): Loaded; scan(): Promise<Snapshot>; live(): LiveState;
  /** Run a command in the given (default: every running) environment(s); failures are per env. */
  onEnvs<C extends EnvCommand>(cmd: C, args: string[], envIds?: string[]): Promise<Array<EnvResult<EnvResults[C]>>>;
  /** Connected tools that take the gateway by themselves get it set up (once: those without a key; `again`: all, e.g. a new port). */
  gatewayClients(again?: boolean): Promise<void>;
}
type Handlers = { [K in OpId]: (input: OpIO[K]['in'], s: Services) => Promise<OpIO[K]['out']> | OpIO[K]['out'] };
const num = (v: unknown, d: number) => (Number.isFinite(Number(v)) && v !== '' && v !== undefined ? Number(v) : d);
const snapshot = (s: Services) => withCosts(s.store.loadSnapshot<Snapshot>('scan'), s.settings.get('tools.cost'));
const need = (v: unknown, what: string) => { if (typeof v !== 'string' || !v) throw new Error(`missing ${what}`); return v; };
function userSubject(s: Services, id: string) {
  const i = s.loaded().integrations.find(i => i.manifest.id === id && i.source === 'user');
  if (!i) throw new Error(`${id} is not a third-party integration (built-ins need no grants)`);
  return i;
}
const toggle = (s: Services, id: string, off: boolean) => {
  need(id, 'integration id');
  const cur = s.settings.get('disabled').filter(x => x !== id);
  s.settings.set('disabled', off ? [...cur, id] : cur);
  return { disabled: s.settings.get('disabled') };
};

/** A run's question and answer after a restart (live traces are memory only): its task and result from their files, as the traces
 *  they were (ids below zero, unique per run: never stored, never counted). */
function replay(s: Services, e: StoredEvent): StoredEvent[] {
  const id = Number(e.data.id), row = s.ledger.get(id), task = s.runner.taskText(id), result = row ? s.ledger.result(row) : undefined;
  const trace = (n: number, ts: number, data: TraceData): StoredEvent => ({ id: -(id * 4 + n), ts, type: 'trace.detail', envId: 'hub', source: 'runner', data: data as never });
  return [...(task !== undefined ? [trace(1, e.ts, { stage: row?.parentRunId ? 'relay' : 'request', text: task, source: row?.source, target: row?.target, runId: id, chainId: row?.chainId ?? id })] : []),
    ...(row && result !== undefined ? [trace(2, Math.max(e.ts, row.ts + (row.durationMs ?? 0)), { stage: 'output', text: result, target: row.target, runId: id, chainId: row.chainId ?? id })] : [])];
}
const SAVED_RUNS = 5000;                                    // the latest runs the savings count looks at
export const handlers: Handlers = {
  status: (_i, s) => {
    const snap = snapshot(s), rows = s.ledger.list({ since: 0, limit: SAVED_RUNS });
    const free = (id: string) => !!snap?.detections.some(d => d.integration === id && d.cost === 'free');
    return { snapshot: snap, live: s.live(), consents: s.consent.pending(), saved: { week: savings(rows, free, Date.now() - 7 * 864e5), all: savings(rows, free) } };
  },
  scan: async (_i, s) => ({ snapshot: await s.scan() }),
  events: (i, s) => {
    const stored = i.last || i.type ? s.store.recentEvents(num(i.last, 100), typeof i.type === 'string' ? i.type : undefined) : s.store.eventsSince(num(i.since, 0), num(i.limit, 500));
    if (!i.traces) return stored;
    const live = s.bus.recentTraces().filter(t => t.ts >= (stored[0]?.ts ?? 0)), seen = new Set(live.map(t => t.data.runId));
    return [...stored, ...live, ...stored.flatMap(e => (e.type === 'run.started' && !seen.has(Number(e.data.id)) ? replay(s, e) : []))].sort((a, b) => a.ts - b.ts);
  },
  integrations: (_i, s) => {
    const l = s.loaded(), off = s.settings.get('disabled');
    return { rows: toolRows({ snapshot: snapshot(s), live: s.live(), targets: handlers.targets({}, s) as Target[], consents: s.consent.pending(),
      prefs: { auto: s.settings.get('connect.auto'), never: s.settings.get('connect.never') },
      loaded: l.integrations.map(i => ({ id: i.manifest.id, name: i.manifest.name, ...(i.manifest.color ? { color: i.manifest.color } : {}), source: i.source, roles: i.manifest.roles, levels: levelsOf(i, ENGINES), disabled: off.includes(i.manifest.id), setup: !!i.module?.setup,
        ...(i.manifest.detect?.http?.url ? { needsEnv: i.manifest.detect.env ?? [] } : {}), ...(i.manifest.speaks?.openaiClient ? { gatewayClient: i.manifest.speaks.openaiClient.auto ? 'auto' as const : 'manual' as const } : {}) })),
      costs: s.settings.get('tools.cost'), use: s.settings.get('agents.use'), limits: s.settings.limits(), gateway: { on: !!s.gateway.status().url, routes: s.settings.get('gateway.routes'), keyed: s.gateway.status().clients.map(c => c.id) } }),
      rejected: l.rejected };
  },
  switches: async (_i, s) => {
    const r = await s.onEnvs('switches', []);
    return { switches: r.flatMap(x => x.result ?? []), errors: r.filter(x => x.error).map(x => ({ envId: x.envId, error: x.error! })) };
  },
  switch: async (i, s) => {
    const id = need(i.id, 'switch id');
    let envId = i.envId;
    if (!envId) {
      const where = (await handlers.switches({}, s) as OpIO['switches']['out']).switches.filter(x => x.id === id).map(x => x.envId);
      if (where.length !== 1) throw new Error(where.length ? `switch ${id} exists in ${where.join(', ')}; pick one with --env` : `unknown switch ${id}`);
      envId = where[0];
    }
    const [r] = await s.onEnvs('switch', [id, i.on ? 'on' : 'off'], [envId]);
    if (!r?.result) throw new Error(r?.error ?? `environment ${envId} is not running`);
    s.bus.emit({ ts: Date.now(), type: 'switch.changed', envId, source: r.result.integration, data: { id, on: r.result.on } });
    return r.result;
  },
  test: async (i, s) => {
    const id = need(i.integration, 'integration id');
    if (!s.loaded().integrations.some(x => x.manifest.id === id)) throw new Error(`unknown integration ${id}`);
    const found = [...new Set(snapshot(s)?.detections.filter(d => d.integration === id).map(d => d.envId) ?? [])];
    return checked(s, id, 'test', await s.onEnvs('test', [id], i.envId ? [i.envId] : found.length ? found : undefined));
  },
  permissions: (_i, s) => ({
    subjects: s.loaded().integrations.filter(i => i.source === 'user').map(i => ({ subject: i.manifest.id, declared: declaredActions(i.manifest) })),
    grants: s.settings.grants(), pending: snapshot(s)?.pending ?? [],
  }),
  grant: (i, s) => {
    const m = userSubject(s, need(i.subject, 'subject')).manifest;
    if (i.mode !== 'allow' && i.mode !== 'deny') throw new Error('mode must be allow or deny');
    if ((i.action === undefined) !== (i.resource === undefined)) throw new Error('give both action and resource, or neither');
    const targets = i.action ? [{ action: i.action, resource: i.resource! }] : declaredActions(m);
    const add: Grant[] = targets.map(t => ({ subject: m.id, action: t.action, resource: t.resource, mode: i.mode, by: 'user', ts: Date.now() }));
    s.settings.setGrants(withGrants(s.settings.grants(), add));
    return { grants: s.settings.grants().filter(g => g.subject === m.id) };
  },
  revoke: (i, s) => {
    const subject = need(i.subject, 'subject');
    s.settings.setGrants(withoutGrants(s.settings.grants(), subject, i.action, i.resource));
    return { grants: s.settings.grants().filter(g => g.subject === subject) };
  },
  settings: (_i, s) => settingsView(s),
  setting: async (i, s) => {
    s.settings.setText(need(i.key, 'key'), String(i.value ?? ''));
    if (String(i.key).startsWith('gateway.')) await s.gateway.sync();
    if (i.key === 'gateway.port') await s.gatewayClients(true);   // a new address: the tools that set it up by themselves get it
    return settingsView(s);
  },
  disable: (i, s) => toggle(s, i.id, true),
  enable: (i, s) => toggle(s, i.id, false),
  lift: (i, s) => {   // the account's limit goes too, so the other tools on it are used again as well
    const t = s.runner.targets().find(x => x.id === need(i.integration, 'integration'));
    if (!t) throw new Error(`${i.integration} takes no tasks now (see: targets)`);
    const keys = targetLimits(t), now = s.settings.limits(), lifted = Object.keys(now).filter(k => keys.includes(k));
    s.settings.setLimits(Object.fromEntries(Object.entries(now).filter(([k]) => !keys.includes(k))));
    return { lifted };
  },
  report: (_i, s) => {
    const snap = snapshot(s);
    if (!snap) throw new Error('no scan yet; run: agent-spaghetti scan');
    return { markdown: renderConfigReport(snap, s.live()) };
  },
  consent: (i, s) => {
    if (!s.consent.respond(need(i.id, 'request id'), i.allow === true, i.scope)) throw new Error(`no open question ${i.id} with that scope (already answered or expired?)`);
    return { ok: true };
  },
  shutdown: (_i, s) => { setImmediate(() => s.shutdown()); return { stopping: true }; },   // answer first, then stop
  delegate: async (i, s) => {
    const { source, waitMs, from, ...req } = i;
    need(req.task, 'task'); req.target ||= AUTO;                // no target: Agent Spaghetti picks
    if (from?.length) req.context = [req.context, ...from.map(Number).map(id => {   // earlier results go along by run id, so the caller need not repeat them
      const v = chainView(s, id);
      if (!v.result) throw new Error(`run ${id} has no result to pass on (${v.run.outcome})`);
      return `### Result of run ${id} (${v.run.target})\n${v.result}`;
    })].filter(Boolean).join('\n\n');
    const { id, done } = await s.runner.begin(source || 'cli', { ...req, parentRunId: req.parentRunId ? Number(req.parentRunId) : undefined, chainId: undefined });
    s.runner.watch(id);                                       // the caller waits or polls next: a quick result is returned to it
    if (Number(waitMs) > 0) { await Promise.race([done, new Promise(r => setTimeout(r, Number(waitMs)))]); s.runner.watch(id); }
    return chainView(s, id);
  },
  targets: (_i, s) => s.runner.targets(),
  runs: (i, s) => {
    if (i.unread) {                                           // results waiting for their caller: given once, then read
      const rows = s.ledger.unread(need(i.source, 'source'));
      for (const r of rows) s.runner.read(r.id);
      return { runs: [], unread: rows.map(r => chainView(s, r.id)) };
    }
    if (i.id === undefined || i.id === null || String(i.id) === '') return { runs: s.ledger.list({ since: num(i.since, 0), limit: num(i.limit, 50) }) };
    const run = s.ledger.get(num(i.id, 0));
    if (!run) throw new Error(`no run ${i.id}`);
    if (i.grade) {                                             // the chain's caller grades what it got: the run that made the result
      if (i.source !== s.ledger.get(run.chainId)?.source) throw new Error(`only the caller of run ${run.chainId} can grade it`);
      const last = s.ledger.chain(run.id).at(-1)!;
      s.ledger.update(last.id, { verdict: i.grade === 'good' ? 'up' : 'down' });
    }
    const caller = i.watch && i.source === s.ledger.get(run.chainId)?.source;   // the chain's caller is polling: it gets the result inline
    if (caller) s.runner.watch(run.chainId);
    const final = chainView(s, run.chainId);
    if (caller && final.run.outcome !== 'running' && final.run.delivered === 'unread') s.runner.read(run.chainId);   // collected by id
    return { runs: s.ledger.chain(run.id), result: s.ledger.result(run), final };
  },
  gateway: (_i, s) => s.gateway.status(),
  gatewayClient: async (i, s) => {
    const id = need(i.integration, 'integration'), m = s.loaded().integrations.find(x => x.manifest.id === id)?.manifest;
    if (!m?.speaks?.openaiClient) throw new Error(`${id} cannot use a custom model endpoint (no gateway setup known)`);
    const routes = s.settings.get('gateway.routes').filter(r => !r.startsWith(`${id}=`));
    if (i.model !== undefined) s.settings.set('gateway.routes', i.model && i.model !== AUTO ? [...routes, `${id}=${i.model}`] : routes);
    const model = s.settings.get('gateway.routes').find(r => r.startsWith(`${id}=`))?.slice(id.length + 1) ?? AUTO;
    if (i.test) return { model, test: await s.gateway.test(id) };
    if (!i.key) return { model };
    const key = s.gateway.key(id, i.key === 'create');
    if (!key) return { model };
    const url = s.gateway.status().url ?? `http://127.0.0.1:${s.settings.get('gateway.port') || '<gateway.port>'}/v1`;
    return { model, key, setup: m.speaks.openaiClient.setup.replaceAll('{url}', url).replaceAll('{key}', key) };
  },
  handback: (i, s) => { s.runner.report(num(i.run_id, 0), need(i.source, 'source'), String(i.result ?? ''), i.status === 'failed'); return { ok: true }; },
  routing: (i, s) => {
    const difficulty = i.difficulty || 'medium';                // no difficulty asked (an empty query value): medium
    if (!DIFFICULTIES.includes(difficulty)) throw new Error(`difficulty must be one of ${DIFFICULTIES.join(', ')}`);
    // edit kinds as they usually come: with the caller's folder
    return { difficulty, kinds: HANDOFF_KINDS.map(kind => ({ kind, ranked: s.dispatcher.ranking({ kind, difficulty, edits: EDIT_KINDS.has(kind) }) })) };
  },
  cancel: (i, s) => ({ cancelled: s.runner.cancel(num(i.id, 0)) }),
  label: (i, s) => {
    if (i.kind !== undefined && !HANDOFF_KINDS.includes(i.kind as never)) throw new Error(`kind must be one of ${HANDOFF_KINDS.join(', ')}`);
    if (i.difficulty !== undefined && !DIFFICULTIES.includes(i.difficulty)) throw new Error(`difficulty must be one of ${DIFFICULTIES.join(', ')}`);
    if (!s.ledger.get(num(i.id, 0))) throw new Error(`no run ${i.id}`);
    s.ledger.update(num(i.id, 0), { ...(i.kind ? { kind: i.kind } : {}), ...(i.difficulty ? { difficulty: i.difficulty } : {}), classifiedBy: 'user', confidence: 1 }); return { ok: true };
  },
  verdict: (i, s) => {
    if (!['up', 'down', 'redo'].includes(i.value)) throw new Error('verdict must be up, down or redo');
    if (!s.ledger.get(num(i.id, 0))) throw new Error(`no run ${i.id}`);
    s.ledger.update(num(i.id, 0), { verdict: i.value }); return { ok: true };
  },
  dismiss: (i, s) => {
    const run = s.ledger.get(num(i.id, 0)), chainId = run?.chainId ?? 0;
    if (s.ledger.get(chainId)?.delivered !== 'unread') throw new Error(`run ${i.id} has no result waiting for its caller`);
    s.runner.read(chainId); return { ok: true };
  },
  connect: async (i, s) => {   // where the last scan found it as a client (else every env it was found in), until one works
    const id = need(i.integration, 'integration'), on = i.on !== false;
    const found = snapshot(s)?.detections.filter(d => d.integration === id && (!i.envId || d.envId === i.envId)) ?? [];
    const envIds = [...new Set([...found.filter(d => d.connected !== undefined), ...found].map(d => d.envId))];
    if (!envIds.length) throw new Error(`${id} was not found by the last scan`);
    const errors: string[] = [], m = s.loaded().integrations.find(x => x.manifest.id === id)?.manifest;
    // a tool that takes the gateway by itself (openaiClient.auto) gets a new key with the address; off: its key goes
    const url = s.gateway.status().url, auto = !!m?.speaks?.openaiClient?.auto;
    const gw = on && auto && url ? JSON.stringify({ url, key: i.dryRun ? '<new key>' : s.gateway.key(id, true) }) : '';
    for (const envId of envIds) {
      const cli = s.cli(envId);
      const [r] = cli ? await s.onEnvs('connect', [id, JSON.stringify(cli), on ? 'on' : 'off', i.dryRun ? 'dry-run' : '', gw], [envId]) : [{ envId, error: 'agent-spaghetti cannot run there (see: status)' }];
      if (r?.result) {
        if (r.result.applied) {   // the panel updates at once: patch the saved scan, tell everyone
          const snap = snapshot(s);
          if (snap) s.store.saveSnapshot('scan', { ...snap, detections: snap.detections.map(d => d.integration === id && d.envId === envId ? { ...d, connected: on, why: connectedWhy(on) } : d) });
          s.bus.emit({ ts: Date.now(), type: 'client.connected', envId, source: id, data: { integration: id, on } });
          if (!on && auto) s.gateway.key(id, false);
        }
        return r.result;
      }
      errors.push(`${envId}: ${r?.error ?? 'not running'}`);
    }
    throw new Error(errors.join('; '));
  },
  setup: async (i, s) => {   // where the tool's own program was found (not, say, a companion app without it)
    const id = need(i.integration, 'integration');
    if (!s.loaded().integrations.find(x => x.manifest.id === id)?.module?.setup) throw new Error(`${id} has nothing to set up`);
    const envIds = [...new Set(snapshot(s)?.detections.filter(d => d.integration === id && (!i.envId || d.envId === i.envId)
      && d.installs.some(x => x.via === 'bin' || x.via === 'path')).map(d => d.envId))];
    if (!envIds.length) throw new Error(`${id} was not found by the last scan`);
    return checked(s, id, i.check ? 'check' : i.dryRun ? 'dry run' : 'set up', await Promise.all(envIds.map(async envId => {
      const cli = s.cli(envId);
      if (!cli) return { envId, error: 'agent-spaghetti cannot run there (see: status)' };
      const [r] = await s.onEnvs('setup', [id, JSON.stringify(cli), i.check ? 'check' : 'apply', i.dryRun ? 'dry-run' : '', JSON.stringify(s.settings.optionsOf(id))], [envId]);
      return r ?? { envId, error: 'not running' };
    })));
  },
  whoami: (i, s) => {   // a client can start a server set up for another tool (e.g. MCP discovery of other tools' configs): its own name decides
    const name = need(i.name, 'name').toLowerCase(), as = need(i.as, 'as');
    const id = s.loaded().integrations.find(x => x.manifest.speaks?.mcpClientNames?.some(n => n.toLowerCase() === name))?.manifest.id ?? as;
    s.bus.emit({ ts: Date.now(), type: 'client.hook', envId: s.host()?.id ?? 'hub', source: id, data: { event: 'mcp', name: i.name, as } });
    return { id };
  },
  hook: (i, s) => {   // metadata only: the hook command already dropped prompts, responses and file contents
    const d = i.data ?? {};
    const keep = Object.fromEntries(['conversation_id', 'session_id', 'generation_id', 'tool_name', 'mcp_server_name', 'status', 'model'].filter(k => typeof d[k] === 'string').map(k => [k, d[k]]));
    s.bus.emit({ ts: Date.now(), type: 'client.hook', envId: s.host()?.id ?? 'hub', source: need(i.client, 'client'), data: { event: need(i.event, 'event'), ...keep } });
    return { ok: true };
  },
};
/** A tool's test or setup result, also recorded as an event (Activity shows it). */
function checked<R extends Array<{ envId: string; result?: { ok: boolean }; error?: string }>>(s: Services, id: string, action: string, r: R): R {
  const ok = r.length > 0 && r.every(x => x.result?.ok);
  s.bus.emit({ ts: Date.now(), type: 'tool.checked', envId: s.host()?.id ?? 'hub', source: id, data: { action, ok, envs: r.map(x => x.envId).join(',') } });
  return r;
}
/** Settings plus the choices the GUI offers: the dispatcher thinks with a loaded model (free first). */
function settingsView(s: Services): SettingsOut {
  const tools = s.loaded().integrations.map(i => ({ value: i.manifest.id, label: i.manifest.name })).sort((a, b) => a.label.localeCompare(b.label));
  const from = {
    tools: () => tools,
    clients: () => tools.filter(t => snapshot(s)?.detections.some(d => d.integration === t.value && d.connected !== undefined)),   // found and connectable here
    kinds: () => HANDOFF_KINDS.map(k => ({ value: k, label: k })),
    planners: () => s.runner.targets().filter(t => t.kind === 'agent' && t.connected).map(t => ({ value: t.id, label: `${t.name} (${t.cost})` })),
    models: () => rankTargets(s.runner.targets().filter(t => t.kind === 'model')).flatMap(t => t.models.map(m => ({ value: `${t.id}:${m}`, label: `${t.name}: ${m}` }))),
  };
  return Object.fromEntries(Object.entries(s.settings.all()).map(([k, { choices, ...v }]) => [k, choices
    ? { ...v, choices: [...(choices.extra ?? []).map(x => ({ value: x, label: x || 'off' })), ...from[choices.from]()] } : v]));
}
/** A hand-off chain as its caller sees it: the last hop's record and result, still `running` until the chain has ended. */
function chainView(s: Services, chainId: number): RunView {
  const hops = s.ledger.hops(chainId), first = hops[0];
  if (!first) throw new Error(`no run ${chainId}`);
  const last = hops[hops.length - 1];
  const run = { ...last, delivered: first.delivered, ...(s.runner.wait(chainId) ? { outcome: 'running' as const } : {}) };
  const notes = s.runner.notesOf(chainId);
  return { id: chainId, run, ...(notes.length ? { notes } : {}), result: run.outcome === 'running' ? undefined : s.ledger.result(last) };
}
export const routesFor = (s: Services): Route[] => (Object.keys(OPS) as OpId[]).map(id => ({
  method: OPS[id].method, path: OPS[id].path, handle: (input: Record<string, unknown>) => (handlers[id] as (i: unknown, s: Services) => unknown)(input, s) }));
