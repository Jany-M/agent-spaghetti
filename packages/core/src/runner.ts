// The one delegation pipeline: permission check (`run` grant, ADR 0005) → question if needed → run on the target's engine
// → events + run record + result file; then the next hop of the chain, and at the end the result goes back (ADR 0010).
// MCP, CLI, tray and client hooks all use it.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentInfo, ConsentScope, Delivery, Detection, Environment, Integration, Limit, RunEvent, RunOutcome, RunRequest, RunRow, Snapshot, Target } from '@agent-spaghetti/sdk';
import { AUTO, PLANNER, accountName, agentOn, classifyRequest, envPath, freeModel, isPseudo, limitFor, limitKeys, limitOf, limitText, parseHop, pickModel, programOf, runDecision, splitTask, withGrants } from '@agent-spaghetti/sdk';
import type { Bus } from './bus.ts';
import type { Consent } from './consent.ts';
import type { Ledger } from './ledger.ts';
import type { Settings } from './settings.ts';
import { openaiHeaders, openaiRun, type OpenAiTarget } from './engine/openai.ts';
import { chatTask } from './engine/chat.ts';
import { deliver } from './returns.ts';

export interface RunnerDeps {
  bus: Bus; consent: Consent; ledger: Ledger; settings: Settings; resultsDir: string;
  host(): Environment | null; snapshot(): Snapshot | null; integrations(): Integration[];
  /** A target for a hop that names `auto` or an unavailable one, never one in `without` (core/dispatcher.ts); without it such hops are refused. */
  route?(source: string, req: RunRequest, without?: string[], free?: boolean): Promise<RunRequest>;
  /** An agent's run in the environment where it was found (core/dispatch.ts runOnEnv). */
  runOn(envId: string, id: string, req: RunRequest, o: { signal: AbortSignal; runId: number }): AsyncIterable<RunEvent>;
}
/** A model's context for a request of `need` tokens: the next power of two with room for the answer, at least 8192 (without a number: 16384), at most 131072. */
export const contextFor = (need = 0) => Math.min(131072, Math.max(need ? 8192 : 16384, 2 ** Math.ceil(Math.log2(Math.max(1, need * 1.5)))));
/** The user is not asked again about the same server within this time (every gateway request would ask). */
const OFFER_AGAIN_MS = 10 * 60_000;
export interface StartOpts { preapproved?: boolean; engine?(signal: AbortSignal): AsyncIterable<RunEvent>; asked?: string; note?: string }   // asked: the request as shown and kept (gateway: the user's last message); note: another target than the named one does it, and why (notesOf)
/** What the runner keeps about a hand-off chain while it runs: who asked and where the result goes. */
export interface Chain { id: number; source: string; returnTo: 'caller' | 'none'; returnSession?: string; parentRunId?: number; watchedAt?: number }
/** What `delegate` can use right now on this machine (from the last scan). Models: servers the host reaches. Agents: tools that speak
 *  ACP, have a run hook or take tasks in their chat, in a running environment where their own program was found (the host first); `models` lists their agents. */
export function targets(d: Pick<RunnerDeps, 'host' | 'snapshot' | 'integrations'> & { settings?: Settings }): Target[] {
  const snap = d.snapshot(), hostId = d.host()?.id;
  if (!snap || !hostId) return [];
  const byId = new Map(d.integrations().map(i => [i.manifest.id, i]));
  const running = new Set(snap.envs.filter(e => e.state === 'running').map(e => e.id));
  const out: Target[] = [];
  for (const det of [...snap.detections].sort((a, b) => Number(b.envId === hostId) - Number(a.envId === hostId))) {
    const i = byId.get(det.integration);
    if (!i || det.unready || out.some(t => t.id === det.integration)) continue;
    const models = snap.backends.filter(b => b.integration === det.integration && b.reachableFrom.includes(hostId)).map(b => b.model);
    const extra = { ...(i.manifest.abilities?.includes('web') ? { web: true as const } : {}), ...(det.connected ? { connected: true as const } : {}), ...(det.loads ? { loads: det.loads } : {}), ...(det.fallbacks ? { fallbacks: det.fallbacks } : {}) };
    const sp = i.manifest.speaks, engine = sp?.acp ? 'acp' : i.module?.run ? 'module' : sp?.chat ? 'chat' : null;   // a tool's best engine (ADR 0010 §2)
    if (sp?.openai && models.length) out.push({ id: det.integration, name: det.name, kind: 'model', cost: det.cost, envId: hostId, models, engine: 'openai', resumable: false });
    else if (engine && running.has(det.envId) && programOf(det, (sp?.acp ?? (engine === 'chat' ? sp?.chat : undefined))?.command[0] ?? i.manifest.detect?.bin?.[0]))
      out.push({ id: det.integration, name: det.name, kind: 'agent', cost: det.cost, envId: det.envId, engine, resumable: engine === 'acp' || (engine === 'module' && !!i.module?.resumes), ...extra,
        ...agentsOf(det, snap.agents.filter(a => a.integration === det.integration && a.envId === det.envId && agentOn(a, d.settings?.get('agents.use')))) });
  }
  // one local model server at a time (two loaded models ran the owner's machine out of memory): the first by its manifest's
  // `models.order` among the free ones with a model loaded; a paid (remote) model server is not held back
  const order = (t: Target) => byId.get(t.id)?.manifest.models?.order ?? 99, local = out.filter(t => t.kind === 'model' && t.cost === 'free').sort((a, b) => order(a) - order(b));
  return out.filter(t => t.kind !== 'model' || t.cost !== 'free' || t === local[0]);
}

/** A tool's agents as its target lists them (the owner's agents.use already applied): names, those that cost other than the tool, whose quota they use. */
const agentsOf = (det: Pick<Detection, 'integration' | 'accounts'>, list: AgentInfo[]) => { const name = (a: AgentInfo) => a.id.slice(det.integration.length + 1);
  const accounts = { ...det.accounts, ...Object.fromEntries(list.filter(a => a.provider).map(a => [name(a), accountName(a.provider!, freeModel(a.model))])) };
  const costs = Object.fromEntries(list.filter(a => a.cost).map(a => [name(a), a.cost!]));
  return { models: list.map(name), ...(Object.keys(costs).length ? { costs } : {}), ...(Object.keys(accounts).length ? { accounts } : {}) }; };
const SCOPES = (jobId?: string): ConsentScope[] => (jobId ? ['once', 'job', 'always'] : ['once', 'always']);
/** The task with what travels with it: the previous step's result and the files meant. */
const withContext = (req: RunRequest) => [req.task, req.context && `## Context from the previous step\n${req.context}`,
  req.files?.length && `## Files\n${req.files.map(f => `- ${f}`).join('\n')}`].filter(Boolean).join('\n\n');
const INLINE_MAX = 200_000;                                          // file text a model gets, all files together
const isAbs = (p: string) => /^([a-zA-Z]:|[\\/])/.test(p);
const under = (dir: string, p: string) => { const d = dir.replace(/[\\/]+$/, '').replaceAll('\\', '/'), f = p.replaceAll('\\', '/');
  return f.toLowerCase().startsWith(`${d.toLowerCase()}/`) ? f.slice(d.length + 1) : p; };
const INLINE_MS = 5000;   // a caller that polled this recently is still waiting for the result

export class Runner {
  private d: RunnerDeps;
  private offered = new Map<string, number>();   // server → when the user was last asked to load a model there
  private running = new Map<number, { ac: AbortController; done: Promise<RunRow>; target: string; source: string; chainId: number; parent?: number; at: number }>();
  private retries = new Map<number, string>();                                               // stuck hop → the target that takes it over
  private escalated = new Set<number>();                                                     // chains that already escalated once
  private notes = new Map<number, string[]>();                                               // chain → notesOf
  private limited = new Map<number, string[]>();                                             // chain → the targets that stopped at a usage limit in it
  private chains = new Map<number, Chain & { done: Promise<RunRow>; resolve(r: RunRow): void }>();
  private reports = new Map<number, (r: { result: string; failed: boolean }) => void>();   // chat runs waiting for `report`
  constructor(d: RunnerDeps) { this.d = d; }

  /** Starts a hand-off and returns its id at once; `done` settles with the chain's last run record.
   *  `preapproved`: a result going back to its caller (no new question, still recorded). `engine`: the caller does the work itself
   *  once allowed (the model gateway passing a client's own request); such a run stands alone (no parent, no chain after it). */
  start(source: string, req: RunRequest, o: StartOpts = {}): { id: number; done: Promise<RunRow> } {
    const t = this.targets().find(x => x.id === req.target);
    if (!t) throw new Error(`unknown or unavailable target ${req.target} (see: targets)`);
    for (const hop of req.then ?? []) if (!isPseudo(parseHop(hop).target) && !this.targets().some(x => x.id === parseHop(hop).target)) throw new Error(`unknown or unavailable target ${parseHop(hop).target} in then (see: targets)`);
    // JEV (finish-line plan, Part I): the caller's kind and difficulty when valid, else the default rules; a chain's later hops keep it.
    const c = classifyRequest(req);
    const kind = c.kind;
    if (!req.model) req = { ...req, model: this.pick(t, kind, c.difficulty).model };
    if (req.model && t.models.length && !t.models.includes(req.model))
      throw new Error(`${t.name} has no ${t.kind === 'model' ? 'loaded model' : 'agent'} ${req.model} (${t.kind === 'model' ? 'loaded' : 'agents'}: ${t.models.join(', ')})`);
    // An agent that delegates while it runs a delegated task works on that task (one such run: it is the parent).
    const busy = [...this.running].filter(([, r]) => r.target === source);
    req = { ...req, kind, difficulty: c.difficulty, classification: c, parentRunId: req.parentRunId ?? (busy.length === 1 && !o.engine ? busy[0][0] : undefined) };
    const max = this.d.settings.get('delegate.maxHops');
    if (!o.preapproved && this.d.ledger.depth(req.parentRunId) + 1 > max) throw new Error(`hop budget reached: ${max} hand-offs in one chain (setting delegate.maxHops)`);
    const id = this.d.ledger.record({ ts: Date.now(), source, target: t.id, kind, difficulty: c.difficulty, classifiedBy: c.by, confidence: c.confidence, reason: req.reason, parentRunId: req.parentRunId, jobId: req.jobId,
      taskHash: createHash('sha256').update(req.task).digest('hex'), outcome: 'running', chainId: req.chainId, returnTo: req.returnTo ?? 'caller' });
    const chainId = req.chainId ?? id;
    if (!req.chainId) {
      let resolve!: (r: RunRow) => void;
      const done = new Promise<RunRow>(r => { resolve = r; });
      this.chains.set(chainId, { id: chainId, source, returnTo: req.returnTo ?? 'caller', returnSession: req.returnSession, parentRunId: req.parentRunId, done, resolve });
    }
    if (o.note) this.note(chainId, o.note);
    req = { ...req, chainId, jobId: req.jobId ?? `chain-${chainId}` };      // "Allow for this job" covers the whole chain
    const ac = new AbortController();
    ac.signal.addEventListener('abort', () => { for (const r of this.running.values()) if (r.parent === id) r.ac.abort(new Error('cancelled')); });   // its steps stop with it
    this.emit('run.started', id, { source, target: t.id, kind, difficulty: c.difficulty, classifiedBy: c.by, confidence: c.confidence, reason: req.reason ?? null, parentRunId: req.parentRunId ?? null, chainId, next: req.then?.[0] ?? null });
    const hop = this.run(id, source, t, req, ac, o).finally(() => this.running.delete(id));
    this.running.set(id, { ac, done: hop, target: t.id, source, chainId, parent: req.parentRunId, at: Date.now() });
    void hop.then(r => this.next(r, req));
    return { id, done: this.chains.get(chainId)!.done };
  }
  /** A chat run's result, sent by the agent that did it (only the run's target may report it). */
  report(id: number, source: string, result: string, failed = false): void {
    const run = this.d.ledger.get(id), done = this.reports.get(id);
    if (!run || !done) throw new Error(`run ${id} is not waiting for a report`);
    if (run.target !== source) throw new Error(`only ${run.target} can report run ${id}`);
    done({ result, failed });
  }
  targets(): Target[] { return targets(this.d); }
  /** Where another target than the one named did a chain's work: which, and why (its caller is told with the result). */
  notesOf(chainId: number): string[] { return this.notes.get(chainId) ?? []; }
  private note(chainId: number, text: string) { this.notes.set(chainId, [...this.notesOf(chainId), text]); }
  /** The model a task that names none uses there now (sdk pickModel with the owner's settings and the limits in force). */
  private pick(t: Target, kind?: string, difficulty?: string) { return pickModel(t, { models: this.d.settings.get('delegate.models'), limits: this.d.settings.limits(), kind, difficulty }); }
  /** The request on the next target when the named one cannot take it now (busy, at its limit), and the note that says so. */
  private async instead(source: string, req: RunRequest, t: Target, why: string, o: { without: string[]; free: boolean }): Promise<{ req: RunRequest; note: string }> {
    const next = await this.d.route!(source, { ...req, target: AUTO, model: undefined, session: undefined }, o.without, o.free);
    const note = `${t.name} is ${why}: ${this.targets().find(x => x.id === next.target)?.name ?? next.target} did this instead`;
    return { req: { ...next, reason: note }, note };
  }
  /** start(), after the dispatcher picked a target when the request names `auto` or one that is not available. */
  async begin(source: string, req: RunRequest, o: StartOpts = {}) {
    const named = this.targets().find(t => t.id === req.target);
    // a free agent busy with another task does one at a time: the next one in line takes this one, even when it was named
    const busy = named?.kind === 'agent' && named.cost !== 'metered' && [...this.running.values()].some(r => r.target === named.id);
    const c = classifyRequest(req), limit: Limit | undefined = named && (req.model ? limitFor(this.d.settings.limits(), named, req.model) : this.pick(named, c.kind, c.difficulty).limit);
    if (limit && this.d.route) {                            // at its usage limit: not tried again before it resets
      const x = await this.instead(source, req, named!, limitText(limit), { without: [named!.id], free: named!.cost !== 'metered' }).catch(e => { throw new Error(`${named!.name} is ${limitText(limit)}; ${(e as Error).message}`); });
      return this.start(source, x.req, { ...o, note: x.note });
    }
    if (busy && this.d.route) {
      const x = await this.instead(source, req, named!, 'busy with another task', { without: [named!.id], free: false }).catch(() => null);
      return x ? this.start(source, x.req, { ...o, note: x.note }) : this.start(source, req, o);
    }
    if (!named && req.target !== PLANNER) this.offerLoad(source, { need: Math.round(req.task.length / 4) });
    return this.start(source, named || !this.d.route ? req : await this.d.route(source, req), o);
  }
  /** A local model server needs a model: up with nothing loaded (`o.reload` absent), or one loaded with too little room for a request of `o.need` tokens
   *  (`o.reload`: that model, unloaded and loaded again with a bigger context where the server keeps both). Asks the user first (it uses GPU memory) and
   *  never waits: the caller carries on (another tool, or an error saying a question is waiting) and the next scan finds the model. */
  offerLoad(source: string, o: { need?: number; reload?: { target: string; model: string } } = {}): { name: string; model: string; context: number } | null {
    const snap = this.d.snapshot(), host = this.d.host(), all = this.d.integrations(), local = (id: string) => all.find(x => x.manifest.id === id)?.manifest.models?.order;
    if (!snap || !host || (!o.reload && snap.backends.some(b => local(b.integration)))) return null;   // a local server has a model loaded
    const i = o.reload ? all.find(x => x.manifest.id === o.reload!.target && x.manifest.models?.load)
      : all.filter(x => x.manifest.models?.load && snap.detections.some(d => d.integration === x.manifest.id && d.endpoint)).sort((a, b) => local(a.manifest.id)! - local(b.manifest.id)!)[0];
    const last = o.reload?.model ?? (i && this.d.ledger.list({ target: i.manifest.id, limit: 30 }).find(r => r.model)?.model?.replace(/:\d+$/, ''));   // `:2` = a second instance of the same model
    const det = i && snap.detections.find(d => d.integration === i.manifest.id && d.endpoint);
    if (!i || !last || !det) return null;
    const context = contextFor(o.need), key = `${i.manifest.id}:${o.reload ? context : 'load'}`;
    if (Date.now() - (this.offered.get(key) ?? 0) >= OFFER_AGAIN_MS) {
      this.offered.set(key, Date.now());
      const { load, unload } = i.manifest.models!, fill = (body: Record<string, unknown>) => JSON.stringify(body, (_, v) => (v === '{context}' ? context : typeof v === 'string' ? v.replaceAll('{model}', last) : v));
      const post = (m: { path: string; body: Record<string, unknown> }) => host.http({ method: 'POST', url: det.endpoint! + m.path, headers: { 'content-type': 'application/json' }, timeoutMs: 300_000, body: fill(m.body) });
      void this.d.consent.request({ subject: source, action: 'config', resource: `${o.reload ? 'reload' : 'load'} ${last} in ${i.manifest.name}`, scopes: ['once'], timeoutMs: this.d.settings.get('consent.timeoutSec') * 1000,
        labels: { title: o.reload ? `Reload ${last} with room for ${context} tokens?` : `Load ${last} in ${i.manifest.name}?`, once: o.reload ? 'Reload it' : 'Load it', deny: 'Not now' },
        why: o.reload ? `${source}'s request needs about ${o.need} tokens and ${last} is loaded with less. Reloading it with room for ${context} tokens takes a few seconds and uses more GPU memory.`
          : `${i.manifest.name} is running with no model loaded, so ${source}'s request has no model to use. ${last} was the last one used here; loading it (room for ${context} tokens) uses your GPU memory.` })
        .then(async a => { if (a.answer !== 'granted') return; if (o.reload && unload) await post(unload); await post(load!); });
    }
    return { name: i.manifest.name, model: last, context };
  }
  /** What a finished run answered. */
  result(row: RunRow): string | undefined { return this.d.ledger.result(row); }
  /** Stops a run, or the hop its chain is on now (`id`: the chain's, as its caller knows it). */
  cancel(id: number, why = 'cancelled'): boolean { const r = this.running.get(id) ?? [...this.running.values()].find(x => x.chainId === id); r?.ac.abort(new Error(why)); return !!r; }
  /** Runs in progress and when each last showed progress (the dispatcher's watchdog). */
  active() { return [...this.running].map(([id, r]) => ({ id, target: r.target, source: r.source, chainId: r.chainId, at: r.at })); }
  /** A stuck hop goes to another target: cancelled here, started again there in the same chain. */
  handOver(id: number, target: string): boolean { if (!this.running.has(id)) return false; this.retries.set(id, target); return this.cancel(id, `no progress: handed to ${target}`); }
  /** The caller is polling this chain: it gets the result inline when the chain ends. */
  watch(chainId: number): void { const c = this.chains.get(chainId); if (c) c.watchedAt = Date.now(); }
  wait(chainId: number): Promise<RunRow> | null { return this.chains.get(chainId)?.done ?? null; }

  /** After a hop: the next one (previous result as context, same chain), or the chain ends and its result goes back. */
  private async next(row: RunRow, req: RunRequest) {
    const over = this.retries.get(row.id);
    if (over) {
      this.retries.delete(row.id);
      try { this.start(row.source, { ...req, target: over, model: undefined, session: undefined, chosen: true, split: undefined }); return; }
      catch (e) { this.d.ledger.update(row.id, { error: `${row.error}; not handed over: ${(e as Error).message}` }); }
    }
    // A usage limit (sdk/limits.ts, noted by run()): the same tool's next free option, else the next target; a free tool the user named is
    // followed by free ones only. Each limit is in force from now on, so nothing is tried twice; maxHops bounds it all the same.
    // Not for a result going back into its caller's session, nor for the dispatcher's own question.
    const t = this.targets().find(x => x.id === row.target), own = row.kind === 'report' || row.source === 'agent-spaghetti';
    const limit = row.outcome === 'error' && t?.kind === 'agent' && !own ? limitOf(row.error ?? '') : null, stopped = [...(this.limited.get(req.chainId!) ?? []), row.target];
    if (t && limit && this.d.route && stopped.length <= this.d.settings.get('delegate.maxHops')) {
      this.limited.set(req.chainId!, stopped);
      try {
        const spare = !this.pick(t, req.kind, req.difficulty).limit && stopped.filter(x => x === t.id).length < 3;
        if (spare) { this.start(row.source, { ...req, model: undefined, session: undefined }); return; }
        const x = await this.instead(row.source, req, t, limitText(limit), { without: stopped, free: !req.chosen && t.cost !== 'metered' });
        this.start(row.source, x.req, { note: x.note }); return;
      } catch (e) { this.d.ledger.update(row.id, { error: `${row.error}; not handed on: ${(e as Error).message}` }); }
    }
    // Escalation (routing.escalate): a target Agent Spaghetti chose failed or answered nothing → the next in the ranking, once per chain.
    // One that costs money and was turned down (or got no answer): the task goes on, on free tools only.
    const empty = row.outcome === 'done' && !this.d.ledger.result(row)?.trim(), refused = t?.cost !== 'free' && (row.outcome === 'denied' || row.outcome === 'expired');
    if (!limit && req.chosen && (row.outcome === 'error' || empty || refused) && this.d.route && this.d.settings.get('routing.escalate') && !this.escalated.has(req.chainId!)) {
      this.escalated.add(req.chainId!);
      try {
        const x = await this.d.route(row.source, { ...req, target: AUTO, model: undefined, session: undefined }, [row.target], refused);
        this.start(row.source, x, refused ? { note: `${t?.name ?? row.target} was not allowed: ${this.targets().find(y => y.id === x.target)?.name ?? x.target} did this instead` } : {}); return;
      }
      catch (e) { this.d.ledger.update(row.id, { error: `${row.error ?? 'no answer'}; not escalated: ${(e as Error).message}` }); }
    }
    const [hop, ...rest] = req.then ?? [];
    if (row.outcome === 'done' && hop) {
      try {
        await this.begin(row.target, { ...req, ...parseHop(hop), session: undefined, chosen: undefined, split: undefined, context: this.d.ledger.result(row), then: rest, task: req.thenTasks?.[0] || req.task, thenTasks: req.thenTasks?.slice(1), parentRunId: row.id }); return;
      } catch (e) { this.d.ledger.update(row.id, { error: `next hop not started: ${(e as Error).message}` }); }
    }
    const c = this.chains.get(req.chainId!);
    if (!c) return;
    this.chains.delete(c.id); this.escalated.delete(c.id); this.limited.delete(c.id);
    const last = this.d.ledger.get(row.id)!;
    c.resolve(last);
    if (c.returnTo === 'none') return;
    if (c.watchedAt && Date.now() - c.watchedAt < INLINE_MS) return this.setDelivered(c, 'inline');
    try { this.setDelivered(c, deliver(c, last, this.targets().find(t => t.id === c.source), this.d.ledger, this)); }
    catch (e) { this.d.ledger.update(c.id, { error: `result not delivered: ${(e as Error).message}` }); }
  }
  /** Where the chain's result went (on the chain's first row, the one its caller knows). */
  setDelivered(c: Pick<Chain, 'id' | 'source'>, how: Delivery) {
    this.delivered(c.id, how, c.source);
    const last = this.d.ledger.hops(c.id).at(-1);                 // the chain's result, as its caller gets it (the live pane)
    if (last) this.d.bus.trace('runner', { stage: 'return', text: this.d.ledger.result(last) ?? last.error ?? '', target: c.source, how, runId: c.id, chainId: c.id });
  }

  /** The caller collected a result that was waiting for it (by id, or with its unread ones). */
  read(chainId: number) { this.delivered(chainId, 'read', this.d.ledger.get(chainId)?.source); }
  private delivered(id: number, how: Delivery, to?: string) {
    this.d.ledger.update(id, { delivered: how });
    this.d.bus.emit({ ts: Date.now(), type: 'run.delivered', envId: 'hub', source: 'runner', data: { id, how, to } });
  }

  private async run(id: number, source: string, t: Target, req: RunRequest, ac: AbortController, o: StartOpts): Promise<RunRow> {
    const t0 = Date.now();
    const finish = (outcome: RunOutcome, patch: Partial<RunRow> = {}) => {
      this.d.ledger.update(id, { outcome, durationMs: Date.now() - t0, ...patch });
      this.emit('run.finished', id, { outcome, target: t.id, error: patch.error ?? null, chainId: req.chainId });
      return this.d.ledger.get(id)!;
    };
    const s = this.d.settings, cost = (req.model && t.costs?.[req.model]) || t.cost;   // one of its agents on a paid provider asks first
    const decision = o.preapproved ? { mode: 'allow' as const, why: 'a result going back to its caller' }
      : runDecision(s.grants(), source, t.id, cost, { jobId: req.jobId, spentUsd: g => this.d.ledger.spentUsd(g) });
    if (decision.mode === 'deny') return finish('denied', { error: decision.why });
    if (decision.mode === 'ask') {
      const a = await this.d.consent.request({ subject: source, action: 'run', resource: t.id, task: withContext(req), cost, scopes: SCOPES(req.jobId),
        why: `${req.reason ?? 'no reason given'} (${decision.why})`, billing: cost === 'free' ? undefined : `uses your ${t.name} account or plan`,
        timeoutMs: s.get('consent.timeoutSec') * 1000, signal: ac.signal });
      if (ac.signal.aborted) return finish('cancelled', { error: 'cancelled' });
      if (a.answer !== 'granted') return finish(a.answer, { error: a.answer === 'denied' ? 'denied by the user' : 'no answer in time (questions wait in the Agent Spaghetti tray)' });
      if (a.scope !== 'once') s.setGrants(withGrants(s.grants(), [{ subject: source, action: 'run', resource: t.id, mode: 'allow', by: 'user', ts: Date.now(),
        ...(a.scope === 'job' ? { jobId: req.jobId } : {}) }]));
    }
    const deadline = setTimeout(() => ac.abort(new Error('deadline reached')), req.deadlineMs ?? s.get('delegate.deadlineSec') * 1000);
    const OUTPUT_FLUSH_MS = 1500;
    let result = '', usage: Extract<RunEvent, { type: 'usage' }> | undefined, error: string | undefined, model = req.model, pending = '', lastFlush = 0;
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    const flushOutput = () => { if (flushTimer) { clearTimeout(flushTimer); flushTimer = undefined; } if (pending) { this.d.bus.trace('runner', { stage: 'output', text: pending, target: t.id, runId: id, chainId: req.chainId, model }); pending = ''; lastFlush = Date.now(); } };
    const noteOutput = (text: string) => { pending += text; if (flushTimer) return; if (Date.now() - lastFlush >= OUTPUT_FLUSH_MS) flushOutput(); else { flushTimer = setTimeout(flushOutput, OUTPUT_FLUSH_MS); } };
    try {
      const resolved = o.engine ? req : await this.forTarget(t, req);
      const asked = o.asked ?? resolved.task;                  // a gateway request: what the user wrote, not the whole conversation sent
      this.d.bus.trace('runner', { stage: id === req.chainId ? 'request' : 'relay', text: asked, source, target: t.id, runId: id, chainId: req.chainId, model: req.model });
      this.saveFile(`${id}.task.md`, asked);                   // beside its result: the question comes back after a restart
      for await (const e of o.engine ? o.engine(ac.signal) : this.engine(id, t, resolved, ac.signal, m => { model = m; })) {
        const r = this.running.get(id); if (r) r.at = Date.now();
        if (e.type === 'text') { result += e.text; noteOutput(e.text); }
        else if (e.type === 'tool') this.emit('run.event', id, { tool: e.name, summary: e.summary });
        else if (e.type === 'usage') usage = e;
        else if (e.type === 'session') this.d.ledger.update(id, { session: e.id });
        else if (e.type === 'done') result = e.result || result;
        else error = e.message;
      }
    } catch (err) {                                          // cancel and deadline say why; a program's exit comes after what it reported itself
      const said = error, thrown = ((ac.signal.aborted ? ac.signal.reason : err) as Error).message;
      error = said && !ac.signal.aborted && !thrown.includes(said) ? `${said}\n(${thrown})` : thrown;
    }
    finally { clearTimeout(deadline); flushOutput(); }
    const file = this.writeResult(id, req, result, error);
    if (error && !ac.signal.aborted && t.kind === 'agent') this.noteLimit(t, req.model, error);
    const outcome: RunOutcome = !error ? 'done' : error === 'cancelled' ? 'cancelled' : 'error';
    return finish(outcome, { model, error, inputTokens: usage?.inputTokens, outputTokens: usage?.outputTokens, costUsd: usage?.costUsd, ...file });
  }
  /** A failure that was a usage limit is kept until it resets: for the whole account (several tools can share one) when the period is a day or more. */
  private noteLimit(t: Target, model: string | undefined, error: string) {
    const l = limitOf(error);
    if (!l) return;
    const [account, own] = limitKeys(t, model), key = l.account ? account : own;
    this.d.settings.setLimits({ ...this.d.settings.limits(), [key]: { until: l.until, why: l.why } });
    this.d.bus.emit({ ts: Date.now(), type: 'target.limited', envId: 'hub', source: 'runner', data: { target: t.id, account: key, until: l.until, why: l.why } });
  }
  private engine(id: number, t: Target, req: RunRequest, signal: AbortSignal, onModel: (m: string) => void): AsyncIterable<RunEvent> {
    if (t.kind === 'model') {
      const s = this.server(t, req.model);
      onModel(s.target.model);
      return openaiRun(s.host, s.target, req, { signal, onQueue: s.onQueue });
    }
    return t.engine === 'chat' ? this.chatRun(id, t, req, signal) : this.d.runOn(t.envId, t.id, req, { signal, runId: id });
  }
  /** The request as the target gets it: folder and files (absolute) in its environment's spelling (Windows ↔ WSL); agents get the
   *  files listed in the task (relative to the folder when inside it), models get their text (small text files, INLINE_MAX in all). */
  private async forTarget(t: Target, req: RunRequest): Promise<RunRequest> {
    const host = this.d.host(), kind = (t.kind === 'model' ? host?.kind === 'windows' : t.envId === 'windows') ? 'windows' : 'posix';
    const cwd = req.cwd && envPath(req.cwd, kind);
    const files = req.files?.map(f => envPath(isAbs(f) || !req.cwd ? f : `${req.cwd.replace(/[\\/]+$/, '')}/${f}`, kind));
    if (t.kind !== 'model') {
      const task = withContext({ ...req, files: files?.map(f => (cwd ? under(cwd, f) : f)) });   // listed relative, kept absolute
      return { ...req, cwd, files, task: req.split ? splitTask(task, cwd, this.targets().filter(x => x.id !== t.id)) : task };
    }
    let left = INLINE_MAX;
    const parts: string[] = [];
    for (const f of files ?? []) {
      const text = await host?.readFile(f).catch(() => null) ?? null;
      const skip = text === null ? 'not readable' : text.includes('\0') ? 'not text' : text.length > left ? 'too large' : null;
      if (skip) { parts.push(`- ${f} (not included: ${skip})`); continue; }
      left -= text!.length;
      parts.push(`### ${f}\n\`\`\`\n${text}\n\`\`\``);
    }
    return { ...req, cwd, files, task: [withContext({ ...req, files: undefined }), parts.length && `## Files\n${parts.join('\n\n')}`].filter(Boolean).join('\n\n') };
  }
  /** A model target's server as the OpenAI engine needs it (the run engine and the gateway's pass-through), and its queue reports. */
  /** How many tokens a loaded model has room for, as its server reported it (unknown: undefined). */
  contextOf(target: string, model: string): number | undefined { return this.d.snapshot()?.backends.find(b => b.integration === target && b.model === model)?.contextLength; }
  server(t: Target, model = t.models[0]) {
    const host = this.d.host(), i = this.d.integrations().find(x => x.manifest.id === t.id);
    const b = this.d.snapshot()?.backends.find(x => x.integration === t.id && x.model === model);
    if (!host || !i || !b) throw new Error(`${t.id}${model ? `:${model}` : ''} is not available`);
    const target: OpenAiTarget = { endpoint: b.endpoint, base: i.manifest.speaks!.openai!.base, model, concurrency: this.d.settings.get('backend.concurrency'), headers: openaiHeaders(i.manifest) };
    const onQueue = (waiting: number, running: number) => this.d.bus.emit({ ts: Date.now(), type: 'backend.queue', envId: host.id, source: t.id, data: { endpoint: b.endpoint, waiting, running } });
    return { host, target, onQueue };
  }
  /** Opens the task in the tool's chat, then waits for its `report` (a report run, a result handed back, waits for nothing). */
  private async *chatRun(id: number, t: Target, req: RunRequest, signal: AbortSignal): AsyncIterable<RunEvent> {
    const waiting = req.kind === 'report' ? null : new Promise<{ result: string; failed: boolean }>((res, rej) => {
      this.reports.set(id, res); signal.addEventListener('abort', () => rej(signal.reason), { once: true });
    });
    waiting?.catch(() => { /* awaited below; a failed launch never gets there */ });
    try {
      yield* this.d.runOn(t.envId, t.id, { ...req, task: chatTask(req, id) }, { signal, runId: id });
      const r = await waiting;
      yield r?.failed ? { type: 'error', message: r.result || 'the agent reported a failure' } : { type: 'done', result: r?.result ?? '' };
    } finally { this.reports.delete(id); }
  }
  /** The task a run was given, as sent (`<data>/results/<run>.task.md`; none for gateway requests). */
  taskText(id: number): string | undefined { try { return readFileSync(join(this.d.resultsDir, `${id}.task.md`), 'utf8'); } catch { return undefined; } }
  private saveFile(name: string, text: string) { mkdirSync(this.d.resultsDir, { recursive: true }); writeFileSync(join(this.d.resultsDir, name), text); }
  /** `<data>/results/<run>.md`, plus `<chain>.md` in the caller's folder when asked (e.g. the workspace of a `>>` prompt): each hop
   *  overwrites it, so it ends with the chain's result. */
  private writeResult(id: number, req: RunRequest, result: string, error?: string): Partial<RunRow> {
    const text = error ? `${result}\n\n**Failed:** ${error}\n` : result;
    if (!text.trim()) return {};
    this.saveFile(`${id}.md`, text);
    if (req.resultDir) {
      const dir = envPath(req.resultDir, this.d.host()?.kind === 'windows' ? 'windows' : 'posix');
      mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, `${req.chainId ?? id}.md`), text);
    }
    return { resultPath: join(this.d.resultsDir, `${id}.md`), resultSha256: createHash('sha256').update(text).digest('hex') };
  }
  private emit(type: 'run.started' | 'run.event' | 'run.finished', id: number, data: Record<string, unknown>) {
    this.d.bus.emit({ ts: Date.now(), type, envId: 'hub', source: 'runner', data: { id, ...data } });
  }
}
