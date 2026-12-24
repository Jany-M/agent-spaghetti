// The dispatcher (ADR 0010 §6): Agent Spaghetti's own fallback and observer. It picks a target for hops that name `auto` (or,
// when it is on, one that is not available) from the ranking for the task (sdk route: the task's kind and difficulty, the
// `routing.*` settings, past runs, queues; no tool preferred), hands a run without progress for `dispatcher.stuckMin` to the next
// target, once per chain, and names the next target when a chosen one fails (runner escalation). With `dispatcher.model` set it
// also asks that model to pick among the ranked targets, through the runner itself (its runs are recorded like any other).
import type { Classification, Difficulty, Disposable, LiveState, Ranked, RunRequest, Target } from '@agent-spaghetti/sdk';
import { AUTO, DIFFICULTIES, EDIT_KINDS, JEV_DEFAULTS, PLANNER, classify, classifyRequest, limitText, mayEdit, needsFolder, parseHop, pickModel, route, summarizeRuns, targetLine } from '@agent-spaghetti/sdk';
import type { Bus } from './bus.ts';
import type { Ledger } from './ledger.ts';
import type { Settings } from './settings.ts';
import type { Runner } from './runner.ts';

export const SELF = 'agent-spaghetti';
const WATCH_MS = 30_000;
const WEB_KINDS: readonly string[] = JEV_DEFAULTS.route.webKinds;
const STATS_RUNS = 2000;                                    // the latest runs the ranking learns from (older ones weigh little anyway)

/** The question the dispatcher model answers: one target id for the task. */
export const routePrompt = (task: string, options: Target[]) => ['Pick the one tool that should do the task below. Answer with its id only'
  + ' (or id:model to choose one of its models), nothing else.', '', 'Tools:',
  ...options.map(targetLine), '', 'Task:', task.slice(0, 4000)].join('\n');
/** The model's answer as a hop, if it names one of the options. */
export function parseRoute(answer: string, options: Target[]): { target: string; model?: string } | null {
  const word = answer.trim().split(/\s+/)[0]?.replace(/^[`'"*]+|[`'".,*]+$/g, '') ?? '';
  const hop = parseHop(word), t = options.find(o => o.id === hop.target);
  return t ? { target: t.id, ...(hop.model && t.models.includes(hop.model) ? { model: hop.model } : {}) } : null;
}

export class Dispatcher {
  private d: { runner: Runner; settings: Settings; bus: Bus; ledger: Ledger; live?(): LiveState };
  private handed = new Set<number>();                       // chains handed over once
  private reported = new Set<number>();                     // runs reported stuck
  constructor(d: Dispatcher['d']) { this.d = d; }
  on(): boolean { return !!this.d.settings.get('dispatcher.model'); }
  /** Every available target for a task, best first (skipped ones last, with why); `source` and `without` never take it; `among` narrows them. */
  ranking(c: Pick<Classification, 'kind' | 'difficulty'> & { edits?: boolean; sources?: boolean; folder?: boolean }, source?: string, without: string[] = [], among: (t: Target) => boolean = () => true): Ranked[] {
    const s = this.d.settings, live = this.d.live?.(), q = live?.queues ?? {}, learn = s.get('routing.learn'), working = new Set(Object.values(live?.runs ?? {}).map(r => r.target));
    return route(c, this.d.runner.targets().filter(t => !without.includes(t.id) && among(t)), { source, learn, stretch: s.get('routing.stretch'),
      folder: c.folder, web: WEB_KINDS.includes(c.kind) && !c.sources,          // a task that brings its files or a previous result needs no lookup
      prefer: s.get('routing.prefer'), never: s.get('routing.never'), tiers: s.get('routing.tiers'), models: s.get('delegate.models'), limits: s.limits(),
      stats: summarizeRuns(this.d.ledger.list({ since: 0, limit: STATS_RUNS })), queued: id => (q[id]?.waiting ?? 0) + (q[id]?.running ?? 0), busy: id => working.has(id) });
  }

  /** The loaded model routing picks for what a tool's user said (the model gateway's `auto`). */
  model(source: string, text: string): Target | undefined {
    return this.ranking(classify(text), source, [], t => t.kind === 'model' && t.models.length > 0).find(r => !r.skip)?.target;
  }
  /** Whether a chat message that names no tool goes to one (`auto`), not to the loaded model: that one stays when it is as good for it, since it
   *  answers at once and in place. */
  handsOff(source: string, req: RunRequest): boolean {
    const c = classifyRequest(req), model = this.model(source, req.task);
    if (!model || req.files?.length || this.planner(source, req, c)) return true;   // files: the hand-off sends their text along, the chat only names them
    const ranked = this.rank(source, req, c), own = ranked.find(r => r.target.id === model.id)!, best = ranked[0], level = (d: Difficulty) => DIFFICULTIES.indexOf(d);
    if (own.skip) return !best.skip;                        // it changes files: only an agent can
    return best.target.kind === 'agent' && best.target.cost !== 'metered'
      && (needsFolder(req) || (WEB_KINDS.includes(c.kind) && !req.context) || level(own.tier) < Math.min(level(c.difficulty), level(best.tier)));
  }
  /** The ranking for a request: what it needs (to change files, to look into the folder, to look things up) read from it. */
  private rank(source: string, req: RunRequest, c: Classification, without: string[] = [], free = false): Ranked[] {
    return this.ranking({ ...c, edits: mayEdit({ ...req, kind: c.kind }), sources: !!(req.files?.length || req.context), folder: needsFolder(req) }, source, without, t => !free || t.cost === 'free');
  }
  /** The planner (setting `planner`) for a task that names it, or an `auto` one that is heavy. Never for a step of another run: one planner per task. */
  private planner(source: string, req: RunRequest, c: Classification, without: string[] = []): Pick<RunRequest, 'target' | 'model'> | null {
    const named = req.target === PLANNER, hop = parseHop(this.d.settings.get('planner'));
    if (!named && (req.target !== AUTO || c.difficulty !== 'heavy' || !hop.target || without.includes(hop.target))) return null;
    const t = this.d.runner.targets().find(x => x.id === hop.target), limit = t && pickModel(t, { models: this.d.settings.get('delegate.models'), limits: this.d.settings.limits(), kind: c.kind, difficulty: c.difficulty }).limit;
    const no = !hop.target ? 'none is set (Settings → planner)' : req.parentRunId !== undefined || source === hop.target ? 'this is already one of its steps: hand it to `auto` or a tool'
      : !t ? `${hop.target} takes no tasks now` : !t.connected ? `${t.name} is not connected, so it cannot hand steps out (Tools)` : limit ? `${t.name} is ${limitText(limit)}` : null;
    if (no && named) throw new Error(`planner: ${no}`);
    return no ? null : hop;
  }

  /** The request with a target chosen: the model's pick when on, else the ranking's first; never the caller nor `without`; `free`: only free ones
   *  (a free tool the user named is at its limit: the next free one takes over, never a paid one). */
  async route(source: string, req: RunRequest, without: string[] = [], free = false): Promise<RunRequest> {
    const c = classifyRequest(req), planner = this.planner(source, req, c, without);
    if (planner) {
      this.act('routed', { asked: req.target, to: planner.target, why: req.target === AUTO ? 'a heavy task: the planner splits it' : 'the planner', kind: c.kind, difficulty: c.difficulty });
      return { ...req, ...planner, classification: c, chosen: req.target === AUTO, split: true };
    }
    if (req.target !== AUTO && !this.on()) return req;      // an unknown target stays an error when the dispatcher is off
    const ranked = this.rank(source, req, c, without, free), options = ranked.filter(r => !r.skip).map(r => r.target);
    if (!options.length) throw new Error(`no ${free ? 'other free tool' : 'target'} can take this ${c.kind} task now${ranked.length ? ` (${ranked.map(r => `${r.target.id}: ${r.why}`).join('; ')})` : ''} (see: targets)`);
    let pick: { target: string; model?: string } = { target: options[0].id }, why = ranked[0].why;
    if (this.on()) {
      const prompt = routePrompt(req.task, options);
      this.d.bus.trace(SELF, { stage: 'route-prompt', text: prompt });
      const answer = await this.think(prompt).catch(e => { why = `dispatcher model failed (${(e as Error).message}): best-ranked target`; return ''; });
      const p = parseRoute(answer, options);
      this.d.bus.trace(SELF, { stage: 'route-answer', text: p ? `picked ${p.model ? `${p.target}:${p.model}` : p.target}` : `no target in the answer: ${answer || '(empty)'}` });
      if (p) { pick = p; why = 'chosen by the dispatcher model'; } else if (answer) why = 'dispatcher answer not a target: best-ranked target';
    }
    this.act(without.length ? 'escalated' : 'routed', { asked: req.target, to: pick.target, why, kind: c.kind, difficulty: c.difficulty, ...(without.length ? { from: without.join(', '), id: req.chainId } : {}) });
    return { ...req, ...pick, classification: c, chosen: true, split: undefined };
  }
  /** Every WATCH_MS: runs without progress for `dispatcher.stuckMin` go to the next-ranked target (once per chain), else are reported once. */
  watch(): Disposable {
    const timer = setInterval(() => this.check(), WATCH_MS);
    timer.unref?.();
    return { dispose: () => clearInterval(timer) };
  }
  check(now = Date.now()): void {
    if (!this.on()) return;
    const limit = this.d.settings.get('dispatcher.stuckMin') * 60_000;
    for (const r of this.d.runner.active()) {
      if (r.source === SELF || now - r.at < limit) continue;  // never acts on its own runs
      const row = this.d.ledger.get(r.id);
      const next = row && this.ranking({ kind: row.kind, difficulty: row.difficulty ?? 'medium', edits: EDIT_KINDS.has(row.kind) }, r.source, [r.target]).find(x => !x.skip)?.target;   // the folder is not recorded: an edit kind stays with agents
      if (this.handed.has(r.chainId) || !next) { if (!this.reported.has(r.id)) { this.reported.add(r.id); this.act('stuck', { id: r.id, target: r.target }); } continue; }   // the deadline ends it
      this.handed.add(r.chainId);
      if (this.d.runner.handOver(r.id, next.id)) this.act('handed-over', { id: r.id, from: r.target, to: next.id });
    }
  }
  private async think(prompt: string): Promise<string> {
    const { target, model } = parseHop(this.d.settings.get('dispatcher.model'));
    const { done } = this.d.runner.start(SELF, { target, model, task: prompt, kind: 'other', reason: 'routing a hand-off', returnTo: 'none' });
    const row = await done;
    if (row.outcome !== 'done') throw new Error(row.error ?? row.outcome);
    return this.d.ledger.result(row) ?? '';
  }
  private act(what: string, data: Record<string, unknown>) { this.d.bus.emit({ ts: Date.now(), type: 'dispatcher.action', envId: 'hub', source: SELF, data: { what, ...data } }); }
}
