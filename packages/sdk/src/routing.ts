// Routing (ADR 0010): JEV's classification of a task, the plain target ranking (free before unknown before metered, then the least
// queued) and the ranking for one task (route). No tool is preferred by name: among equals the input order (the scan's) stays.
import type { AgentInfo, Classification, Cost, Detection, Difficulty, RunRequest, RunRow, Target, TaskKind } from './types.ts';
import { DIFFICULTIES, TASK_KINDS } from './types.ts';
import { limitFor, limitOf, limitText, type Limit, type Limits } from './limits.ts';
import JEV from './jev-defaults.json' with { type: 'json' };
/** The shipped defaults (word lists, thresholds, routing data), shown read-only in the Routing panel. */
export const JEV_DEFAULTS = JEV;

/** `target[:model]` (target ids never contain ':'; models may): one hop of a hand-off. */
export const parseHop = (hop: string): { target: string; model?: string } => {
  const i = hop.indexOf(':');
  return i < 0 ? { target: hop } : { target: hop.slice(0, i), model: hop.slice(i + 1) || undefined };
};
/** What a chat message holds: the tool wraps what its user typed in blocks of its own (`<attachments>…</attachments>`, editor state, …).
 *  A block named like the request (`userRequest`, `request`, `task`, `prompt`) is the text, else the text outside the blocks. A block that lists files
 *  (list items that are absolute paths) gives `files`; a block that only says the time is dropped; the rest is `context`. */
export function splitMessage(raw: string): { text: string; context: string; files: string[] } {
  const blocks = [...raw.matchAll(/<([A-Za-z][\w-]*)>([\s\S]*?)<\/\1>/g)], named = blocks.find(b => /^(user_?request|request|task|prompt|query)$/i.test(b[1]));
  const outside = raw.replace(/<([A-Za-z][\w-]*)>[\s\S]*?<\/\1>/g, ''), files: string[] = [], rest: string[] = [];
  for (const b of blocks.filter(x => x !== named)) {
    const paths = [...b[2].matchAll(/^\s*[*-]\s+((?:[A-Za-z]:[\\/]|\/)\S.*?)(?:\s+\(\d+ lines?\))?\s*$/gm)].map(m => m[1]);
    if (paths.length) files.push(...paths); else if (!/(date|time)/i.test(b[1])) rest.push(b[0]);
  }
  return { text: (named ? named[2] : outside).trim(), context: rest.join('\n').trim(), files };
}
/** A message that names tools: `<tool>[:agent] <task>`, then `then <tool>[:agent] <its task>` for each next hop (each gets the previous result, and its own
 *  instruction when it has one, else the first task again). A tool is named by its id or the first word of its name. Null when the message does not start with one. */
export function parseDirective(text: string, tools: Array<{ id: string; name: string }>): { target: string; model?: string; task: string; then: string[]; thenTasks: string[] } | null {
  const find = (word: string) => { const w = parseHop(word.toLowerCase().replace(/[,;.]+$/, '')); const t = tools.find(x => x.id === w.target || x.name.toLowerCase().split(/\s+/)[0] === w.target);
    return t ? { target: t.id, ...(w.model ? { model: parseHop(word.replace(/[,;.]+$/, '')).model } : {}) } : null; };
  const head = /^\s*([^\s,:;]+(?::[^\s,;]+)?)[,:;]?\s+([\s\S]+)$/.exec(text), first = head && find(head[1]);
  if (!head || !first) return null;
  const rest = head[2], hops = [...rest.matchAll(/\s+then\s+([^\s,;]+)/gi)].flatMap(m => { const t = find(m[1]); return t ? [{ at: m.index!, end: m.index! + m[0].length, hop: t.model ? `${t.target}:${t.model}` : t.target }] : []; });
  const task = rest.slice(0, hops[0]?.at ?? rest.length).trim();
  return task ? { ...first, task, then: hops.map(h => h.hop), thenTasks: hops.map((h, i) => rest.slice(h.end, hops[i + 1]?.at ?? rest.length).replace(/^[\s,;:]+|[\s,;:]+$/g, '')) } : null;
}
const COST_RANK: Record<Cost, number> = { free: 0, unknown: 1, metered: 2 };
export interface RankInfo { queued?(id: string): number }   // requests waiting at the target (its model server's queue)
export function rankTargets<T extends { id: string; cost: Cost }>(items: T[], info: RankInfo = {}): T[] {
  const key = (t: T) => [COST_RANK[t.cost], info.queued?.(t.id) ?? 0];
  return items.map((t, i) => ({ t, i, k: key(t) }))
    .sort((a, b) => a.k[0] - b.k[0] || a.k[1] - b.k[1] || a.i - b.i).map(x => x.t);
}

// JEV step 2, the shipped defaults (jev-defaults.json): the kind whose word list scores highest (a phrase scores its word count,
// times `lead.weight` when it starts within the first `lead.words` words), ties to the more specific kind; difficulty from what can be counted. The caller's own kind/difficulty, when valid, win.
const words = (t: string) => t.match(/[\p{L}\p{N}]+/gu)?.length ?? 0;
const phrase = (p: string) => new RegExp(`(?<![\\p{L}\\p{N}])${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'giu');
const LISTS = Object.entries(JEV.kinds).map(([kind, list]) => ({ kind: kind as TaskKind,
  res: list.map(p => ({ re: phrase(p), w: words(p) })).sort((a, b) => b.w - a.w) }));   // longest first: "unit tests" is not also "tests"
const HEAVY = JEV.heavyWords.map(phrase);
const longestCodeBlock = (t: string) => Math.max(0, ...[...t.matchAll(/```[^\n]*\n([\s\S]*?)```/g)].map(m => m[1].split('\n').length - 1));
/** `text`: what the target will read (task plus the previous step's result); `files`: how many files go with it. */
export function classify(text: string, files = 0, given: { kind?: string; difficulty?: string } = {}): Classification {
  const lead = (i: number) => words(text.slice(0, i)) < JEV.lead.words ? JEV.lead.weight : 1;   // the action is usually said first ("Summarize … why unit tests matter")
  const score = LISTS.map(l => {
    let rest = text, n = 0;                                   // each part of the text counts once per kind: matched parts are blanked
    for (const r of l.res) for (const x of [...rest.matchAll(r.re)]) { n += r.w * lead(x.index); rest = rest.slice(0, x.index) + ' '.repeat(x[0].length) + rest.slice(x.index + x[0].length); }
    return { kind: l.kind, n };
  })
    .sort((a, b) => b.n - a.n || JEV.tieOrder.indexOf(a.kind) - JEV.tieOrder.indexOf(b.kind));
  const [top, second] = score, caller = (TASK_KINDS as readonly string[]).includes(given.kind ?? '');
  const kind = caller ? given.kind as TaskKind : top.n ? top.kind : 'other';
  const n = words(text), h = JEV.heavy, l = JEV.light;
  const difficulty: Difficulty = (DIFFICULTIES as readonly string[]).includes(given.difficulty ?? '') ? given.difficulty as Difficulty
    : n > h.words || files > h.files || HEAVY.some(re => re.test(text)) || (h.editKinds.includes(kind) && files > h.editFiles) ? 'heavy'
    : n <= l.words && files <= l.files && longestCodeBlock(text) <= l.codeLines && l.kinds.includes(kind) ? 'light' : 'medium';
  return { kind, difficulty, by: caller ? 'caller' : 'rules', confidence: caller ? 1 : top.n ? Math.round(((top.n - (second?.n ?? 0)) / top.n) * 100) / 100 : 0 };
}

/** A request's classification: the one it carries (a chain's later hops), else classify() over what the target will read. */
export const classifyRequest = (req: Pick<RunRequest, 'task' | 'context' | 'files' | 'kind' | 'difficulty' | 'classification'>): Classification =>
  req.classification ?? classify([req.task, req.context].filter(Boolean).join('\n\n'), req.files?.length ?? 0, req);

/** A short request with nothing attached, sent from an open folder, is about that folder ("The login button stopped working"): an agent can look there,
 *  a model only sees what it is sent. Shorter ones ("ok thanks") are talk, longer ones bring their own text. */
export const needsFolder = (req: Pick<RunRequest, 'task' | 'cwd' | 'files'>): boolean => {
  const n = words(req.task);
  return !!req.cwd && !req.files?.length && n >= JEV.folder.minWords && n <= JEV.folder.maxWords;
};

// I2 (finish-line plan, Part I): what a target can handle (its tier), what past runs say about it, and the ranking for one task.
const R = JEV.route;
const level = (d: Difficulty) => DIFFICULTIES.indexOf(d);
/** A model's size in billions from its name ("7b", "e4b", "30B-A3B" → 30: a mixture of experts does as well as its whole size, its active part says
 *  how fast it is; SWE-bench Verified: Qwen3.6-35B-A3B 73.4, dense Qwen3.5-27B 75.0, checked 2026-12-24); null when the name says none. */
export function modelSize(name: string): number | null {
  const m = [...name.matchAll(/(?<![\p{L}\p{N}.])([ae]?)(\d+(?:\.\d+)?)b(?![\p{L}\p{N}])/giu)];
  const pick = m.findLast(x => x[1].toLowerCase() !== 'a') ?? m.at(-1);
  return pick ? Number(pick[2]) : null;
}
/** The hardest task a target takes: the owner's `routing.tiers` entry (`<target>[:model]=<tier>`), else paid → heavy, an agent → medium,
 *  a model by its size (unknown → medium). */
export function tierOf(t: Pick<Target, 'id' | 'kind' | 'cost' | 'models'>, tiers: string[] = [], model = t.models[0]): Difficulty {
  const own = (key: string) => tiers.find(x => x.startsWith(`${key}=`))?.slice(key.length + 1);
  const set = (model && own(`${t.id}:${model}`)) || own(t.id);
  if ((DIFFICULTIES as readonly string[]).includes(set ?? '')) return set as Difficulty;
  if (t.cost === 'metered') return 'heavy';                  // hosted APIs and agents on their own paid plan
  if (t.kind === 'agent') return 'medium';                   // runs a configured model, not known here
  const b = model ? modelSize(model) : null;
  return b === null ? 'medium' : b <= R.lightMaxB ? 'light' : b <= R.mediumMaxB ? 'medium' : 'heavy';
}
/** A model id that names a provider's free variant: OpenRouter's `:free` suffix (openrouter.ai/docs, model variants), a `/free` route or `-free` name
 *  such as an agent's `<vendor>-auto/free` or OpenRouter's `openrouter/free` router (checked 2026-11-18). */
export const freeModel = (id = '') => /(:|\/|-)free$/i.test(id);
/** One of a tool's agents is used when the owner's setting agents.use says so (`<agent id>=on|off`, e.g. `<tool>:<agent>=on`), else
 *  unless its tool marks it off. */
export const agentOn = (a: Pick<AgentInfo, 'id' | 'off'>, use: string[] = []) => {
  const set = use.find(x => x.startsWith(`${a.id}=`))?.slice(a.id.length + 1);
  return set ? set === 'on' : !a.off;
};
/** The owner's model for an agent target (`delegate.models`, `<target>[:<kind>|:<difficulty>]=<model>`): the most specific entry,
 *  kind before difficulty before the plain one (e.g. `<agent>:research=<its researcher>`, `<agent>:heavy=<its strongest model>`). */
export function ownModel(list: string[], target: string, kind?: string, difficulty?: string): string | undefined {
  for (const key of [kind && `${target}:${kind}`, difficulty && `${target}:${difficulty}`, target].filter(Boolean)) {
    const hit = list.find(x => x.startsWith(`${key}=`));
    if (hit) return hit.slice(key!.length + 1);
  }
}
/** The model (or agent) a task that names none uses on a target: the owner's (`models`: delegate.models); for a tool whose default would load a
 *  local model of its own (`loads`) its unpaid agents; its free options; its own default (undefined). The first one not at its limit; `limit` when all are. */
export function pickModel(t: Target, o: { models?: string[]; limits?: Limits; kind?: string; difficulty?: string } = {}): { model?: string; limit?: Limit } {
  const own = t.kind === 'agent' ? ownModel(o.models ?? [], t.id, o.kind, o.difficulty) : undefined;
  const agents = t.kind === 'agent' && t.loads ? t.models.filter(m => (t.costs?.[m] ?? t.cost) !== 'metered') : [];
  const list = [...(own && (!t.models.length || t.models.includes(own)) ? [own] : []), ...agents, ...(t.fallbacks ?? (agents.length ? [] : ['']))];   // own: one of its agents that is off is not used
  const free = list.find(m => !limitFor(o.limits ?? {}, t, m));
  return free === undefined ? { model: list[0] || undefined, limit: limitFor(o.limits ?? {}, t, list[0]) } : { model: free || undefined };
}
/** A target's past runs of one kind: `rate` = share that went well, recency-weighted (half-life `route.halfLifeDays`). */
export interface RunStats { runs: number; rate: number; bad: number; medianMs?: number }
export const statKey = (kind: string, target: string) => `${kind} ${target}`;
/** Per kind and target, from the run record (computed on read). Failed = error, or graded Bad or Redo; denied, expired and cancelled
 *  runs, and those stopped by a usage limit, say nothing about how well the target works and are left out. Ungraded finished runs count as fine. */
export function summarizeRuns(rows: RunRow[], now = Date.now()): Record<string, RunStats> {
  const cells: Record<string, { w: number; ok: number; n: number; bad: number; ms: number[] }> = {};
  for (const r of rows) {
    if ((r.outcome !== 'done' && r.outcome !== 'error') || (r.outcome === 'error' && limitOf(r.error ?? ''))) continue;
    const c = cells[statKey(r.kind, r.target)] ??= { w: 0, ok: 0, n: 0, bad: 0, ms: [] }, w = 0.5 ** ((now - r.ts) / (R.halfLifeDays * 864e5));
    const graded = r.verdict === 'down' || r.verdict === 'redo';
    c.w += w; c.n++; if (graded) c.bad++;
    if (r.outcome === 'done' && !graded) c.ok += w;
    if (r.outcome === 'done' && r.durationMs) c.ms.push(r.durationMs);
  }
  return Object.fromEntries(Object.entries(cells).map(([k, c]) => [k, { runs: c.n, rate: c.w ? c.ok / c.w : 0, bad: c.bad,
    ...(c.ms.length ? { medianMs: c.ms.sort((a, b) => a - b)[Math.floor(c.ms.length / 2)] } : {}) }]));
}
/** How to rank (settings `routing.*`, the run record, live queues). `source`: the caller, never its own target. */
export interface RouteOpts { source?: string; web?: boolean; folder?: boolean;   // web: the task needs to look things up online (a webKind without its own sources); folder: needsFolder
  stats?: Record<string, RunStats>; learn?: boolean; models?: string[]; limits?: Limits;   // models: setting delegate.models
  stretch?: boolean; prefer?: string[]; never?: string[]; tiers?: string[]; queued?(id: string): number;
  busy?(id: string): boolean }                              // an agent working on another task now
/** One target for one task: its tier, why it sits where it does, its history; `skip` when it may not take the task. */
export interface Ranked { target: Target; tier: Difficulty; why: string; stats?: RunStats; preferred?: true; skip?: string }
const forKind = (list: string[] | undefined, kind: string) => (list ?? []).filter(x => x.startsWith(`${kind}=`)).map(x => x.slice(kind.length + 1));
const pct = (s: RunStats) => `${s.runs} ${s.runs === 1 ? 'run' : 'runs'}, ${Math.round(s.rate * 100)}% ok${s.runs < R.minRuns ? ' (too few to count yet)' : ''}`;
/** The ranking for a task (no tool preferred by name, ADR 0010): the owner's pick for the kind first; then targets whose tier fits
 *  the difficulty, a free one a tier below when `stretch` (escalation covers a failure; never for a frontier kind such as plan), the rest last
 *  (biggest first); a task that needs the web goes to unpaid targets that have it, then unpaid ones without, then paid ones; within those cheapest first,
 *  then better history for this kind (with `learn`, from `route.minRuns` runs), then the shortest queue, then the scan's order.
 *  Targets that may not take it (the caller, `never` for the kind, a model when the task edits files: permissions mayEdit, an agent that
 *  would load its own local model beside one already loaded, one at its usage limit) come last with `skip`. */
const BUSY_RANK = (COST_RANK.unknown + COST_RANK.metered) / 2;   // a busy free agent: after every idle free or unknown one, before paid
export function route(c: { kind: TaskKind; difficulty: Difficulty; edits?: boolean }, targets: Target[], o: RouteOpts = {}): Ranked[] {
  // a frontier kind asks for the strongest target whatever its size (its own difficulty still picks the agent's model: delegate.models)
  const frontier = R.frontierKinds.includes(c.kind), difficulty = frontier ? 'heavy' : c.difficulty;
  const need = level(difficulty), prefer = forKind(o.prefer, c.kind), never = forKind(o.never, c.kind);
  const stretch = o.stretch && !frontier, loaded = targets.find(t => t.kind === 'model');
  return targets.map((t, i) => {
    // a free agent busy with another task does one thing at a time: it goes after the idle ones of its class (just before the paid
    // ones), so nothing waits on it; paid agents (a provider's servers) take tasks side by side
    const tier = tierOf(t, o.tiers), s = o.stats?.[statKey(c.kind, t.id)], busy = t.kind === 'agent' && t.cost !== 'metered' && !!o.busy?.(t.id);
    const preferred = prefer.includes(t.id) && !busy, pick = pickModel(t, { models: o.models, limits: o.limits, kind: c.kind, difficulty: c.difficulty });
    const skip = t.id === o.source ? 'the caller itself' : never.includes(t.id) ? `never for ${c.kind} (your choice)`
      : c.edits && t.kind !== 'agent' ? 'edits files: needs an agent'
      : pick.limit ? limitText(pick.limit)
      : t.loads && loaded && !preferred && !pick.model ? `would load ${t.loads} while ${loaded.name} has a model loaded (name it as the target to do that)` : undefined;
    const fit = level(tier) >= need ? 0 : stretch && t.cost === 'free' && level(tier) === need - 1 ? 1 : 2;
    const offline = !!o.web && !t.web, blind = !!o.folder && t.kind === 'model', paid = t.cost === 'metered';
    const history = o.learn && s && s.runs >= R.minRuns ? s.rate : 0.5;      // unknown sits between a good and a bad record
    const why = skip ?? [preferred && `your pick for ${c.kind}`, busy && 'busy with another task', t.cost, `${tier} tier${fit === 1 ? ` (stretch: tries a ${difficulty} task, escalates if it fails)` : fit === 2 ? ` (below ${difficulty})` : ''}`,
      offline && 'no web access (answers from what its model knows)', blind && 'cannot open the project folder', s && `${c.kind}: ${pct(s)}`].filter(Boolean).join(', ');
    return { r: { target: t, tier, why, ...(s ? { stats: s } : {}), ...(preferred ? { preferred: true as const } : {}), ...(skip ? { skip } : {}) },
      k: [skip ? 1 : 0, preferred ? 0 : 1, fit === 2 ? 1 : 0, fit === 2 ? -level(tier) : 0, (o.web || o.folder) && paid ? 1 : 0, Number(offline) + Number(blind), busy ? BUSY_RANK : COST_RANK[t.cost], fit, -history, o.queued?.(t.id) ?? 0, i] };
  }).sort((a, b) => { for (let j = 0; j < a.k.length; j++) if (a.k[j] !== b.k[j]) return a.k[j] - b.k[j]; return 0; }).map(x => x.r);
}

/** A target in one line, for whoever has to pick one: what it is, what it costs, what it can do. */
export const targetLine = (t: Target): string => `- ${t.id}: ${t.name}, ${t.kind}, ${t.cost}, ${t.kind === 'agent' ? `opens and changes files${t.web ? ', searches the web' : ''}` : 'answers from the text it is sent'}${
  t.models.length ? `, ${t.kind === 'agent' ? 'agents' : 'models'}: ${t.models.join(', ')}` : ''}`;
/** What the planner gets (a request with `split`): the task, and how to hand its steps out. `task`: with its context and files. */
export const splitTask = (task: string, cwd: string | undefined, targets: Target[]): string => [
  'You are the planner for the task below. Other tools on this machine do the steps; most are free, your own usage is not. Hand steps out with the',
  '`delegate` tool of the MCP server `agent-spaghetti`, and keep for yourself what needs judgement: splitting, checking, joining.', '',
  '1. Look at only as much as you need to split the task. Make as few steps as you can, each one complete on its own: the other tool knows nothing but what you write.',
  `2. Call \`delegate\` for each: target \`auto\`, or one from the list when only that one can do it; \`kind\`; \`difficulty\` light or medium${cwd ? `; \`cwd\` ${cwd}` : ''}.`,
  '   Ask for a short answer (what was done, which files, what is open), never for file contents. A step too hard for the others is yours.',
  '3. A step that builds on an earlier one gets that run\'s id in `from`: its result goes along without you copying it.',
  '4. If `delegate` says a run is still running, call `run_status` with its id until it ends. If a result is wrong, grade it `poor` and hand the step out once more with',
  '   better instructions, or do it yourself. Two steps that change the same files go one after the other.',
  '5. When all steps are done, check the whole and answer the user: the result, and anything that did not work.', '',
  'Tools now:', ...targets.map(targetLine), '', '## Task', task].join('\n');

// I3: what connected tools are told to hand off on their own, and what that saved.
/** The standing instruction for a connected tool (MCP server instructions and the delegate tool's description): the kinds of the
 *  setting `routing.offload`; none = only when the user asks. */
export const offloadText = (kinds: string[]): string => (kinds.length ? `Without being asked, hand these kinds of task to \`delegate\` with target \`auto\` `
  + `instead of doing them yourself: ${kinds.join(', ')}. Agent Spaghetti runs them on a free tool or model and returns the result, which saves the user's paid usage. `
  + 'Do it when the work is bigger than the hand-off (several files to read, a long answer, searching): a small task costs more to hand off than to do. '
  + 'Keep planning, decisions and anything that needs this conversation. Set `kind`, write the task so it stands alone, and if the result is missing or poor, do the task yourself and grade it poor (`run_status` with its id and `grade`), so it goes elsewhere next time.' : '');
/** For one prompt, as a tool's prompt hook adds it (stated as a fact about the user's setup, not an order): the hand-off hint when
 *  the prompt is one of the offload kinds and long enough to be worth it; else null. */
export function offloadHint(prompt: string, kinds: string[]): string | null {
  const c = classify(prompt);
  return kinds.includes(c.kind) && c.by === 'rules' && c.confidence > 0 && words(prompt) >= JEV.offloadMinWords
    ? `Agent Spaghetti: this request reads as a ${c.kind} task. On this machine the user has ${c.kind} tasks done through the agent-spaghetti \`delegate\` tool `
      + `(target \`auto\`, kind \`${c.kind}\`): a free tool does the work and the result comes back here, which saves paid usage. `
      + 'If the task is small or needs this conversation, or the hand-off fails, it is done here as usual.' : null;
}
/** What free targets did for other tools: finished runs there, and the tokens they reported. */
export interface Saved { tasks: number; tokens: number }
export function savings(rows: RunRow[], free: (target: string) => boolean, since = 0): Saved {
  const done = rows.filter(r => r.outcome === 'done' && r.ts >= since && r.source !== 'agent-spaghetti' && free(r.target));
  return { tasks: done.length, tokens: done.reduce((n, r) => n + (r.inputTokens ?? 0) + (r.outputTokens ?? 0), 0) };
}

/** A scan with the owner's own word on what each tool costs (setting `tools.cost`, `<tool>=free|metered|unknown`): detection can be
 *  wrong or go stale, so every reader of a tool's cost (targets, questions before paid use, savings, Tools) reads it through here. */
export function withCosts<S extends { detections: Detection[] }>(snap: S | null, list: string[]): S | null {
  const set = new Map(list.map(x => { const i = x.lastIndexOf('='); return [x.slice(0, i), x.slice(i + 1)] as const; }).filter(([, c]) => COST_RANK[c as Cost] !== undefined));
  return snap && set.size ? { ...snap, detections: snap.detections.map(d => (set.has(d.integration) ? { ...d, cost: set.get(d.integration) as Cost } : d)) } : snap;
}
