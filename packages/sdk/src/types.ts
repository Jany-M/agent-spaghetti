// Shared types. One definition for every package, the env bundle and third-party integrations.
import type { Pending } from './permissions.ts';

/** The one version number (env bundle, MCP server info, client plugin). */
export const VERSION = '0.3.0';
export type Role = 'agent' | 'backend' | 'client' | 'memory' | 'tool';   // memory = keeps what agents learn (e.g. MemPalace); tool = other services to agents (e.g. an MCP server)
export type Cost = 'free' | 'metered' | 'unknown';
export type Level = 'detect' | 'observe' | 'drive' | 'client';
export type EnvKind = 'windows' | 'wsl' | 'linux' | 'macos';
export type Platform = 'windows' | 'linux' | 'macos';

export interface ExecResult { code: number; stdout: string; stderr: string }   // code 127 = not found, 124 = timeout
export interface ExecOpts { timeoutMs?: number; input?: string | Buffer }
export interface StreamOpts { input?: string | AsyncIterable<string>; cwd?: string; env?: Record<string, string>; signal?: AbortSignal }   // iterable input: lines written as they come (a conversation, e.g. ACP)
export interface HttpRequest { method?: 'GET' | 'POST'; url: string; headers?: Record<string, string>; body?: string; timeoutMs?: number; signal?: AbortSignal }
export interface HttpResult { status: number; body: string }

/** What the OS itself reports (ADR 0008). Collected once per environment per scan. */
export interface Inventory {
  installed: Array<{ name: string; version?: string; location?: string; source: 'uninstall' | 'msix' | 'desktop' | 'bundle' }>;
  processes: Array<{ name: string; pid: number; path?: string }>;   // name without extension
  listening: Array<{ port: number; address: string; pid?: number }>;
  env: Record<string, string>;                                     // ONLY the names manifests list in detect.env
  partial: string[];                                               // sources that could not be read
}

export interface Environment {
  id: string;                                            // 'windows' | 'linux' | 'wsl:<distro>'
  kind: EnvKind;
  exec(cmd: string, args: string[], opts?: ExecOpts): Promise<ExecResult>;   // never throws
  http(req: HttpRequest): Promise<HttpResult | null>;                         // null = unreachable / timeout
  // Streaming (runs): one item per output line; the iteration throws when the process exits non-zero / HTTP is not 2xx.
  execLines(cmd: string, args: string[], opts?: StreamOpts): AsyncIterable<string>;
  httpLines(req: HttpRequest): AsyncIterable<string>;
  readFile(path: string): Promise<string | null>;
  writeFile(path: string, content: string): Promise<void>;   // creates folders; `connect` only (a `write` grant for third parties)
  remove(path: string): Promise<void>;                       // file or folder, recursive; missing is fine; `connect` only (`write`)
  which(bin: string): Promise<string | null>;            // absolute path on PATH
  glob(pattern: string): Promise<string | null>;         // first match; expands ~, %VAR% (windows), $VAR; '*' inside one segment
  globAll(pattern: string): Promise<string[]>;           // every match, same rules
  hostCandidates(): Promise<string[]>;                   // where this env may reach local servers; re-resolved per call
  inventory(envNames: string[]): Promise<Inventory>;
}

export interface Manifest {
  $schema?: string;
  manifest: 1; id: string; name: string; color?: string; roles: Role[]; cost?: Cost; platforms?: Platform[];
  abilities?: Array<'web'>;                              // what its agent can do beyond answering (routing: research goes to `web` first)
  detect?: {
    installed?: string[];
    process?: string[]; processNotIn?: string[];   // path fragments of copies bundled in other tools
    bin?: string[];
    env?: string[];
    paths?: string[] | Partial<Record<Platform, string[]>>;
    version?: { from: 'installed' } | { args: string[]; regex?: string } | { file: string; json: string } | { json: string };
    http?: { port?: number; path: string; url?: string };   // url: a hosted API (probed once its env vars are set; not by the live poll)
  };
  uses?: { config: string; model: string; provider?: string; free?: string; keyed?: { file: string; key: string; free: string } };   // the model the tool is set to use: its config file (JSON/JSONC), dotted paths
                                                   // (`{key}` = that key's value at the file's root); free: what a task passes when none is set; keyed: ...unless a key is stored in `file` at `key` (only that it exists is checked), then this free model on that account
  models?: { path?: string; list: string; id: string; filter?: Array<{ field: string; in: Array<string | boolean> }>; context?: string[];
    order?: number;       // which local model server is used when several have a model loaded (lowest first; one at a time)
    load?: { path: string; body: Record<string, unknown> };     // POST that loads a model (`{model}` in a string is filled in, a value that is exactly `{context}` becomes the token count): offered, with a question first, when the server is up and nothing is loaded
    unload?: { path: string; body: Record<string, unknown> } }; // POST that unloads one, needed before a reload with a bigger context where the server keeps both
  speaks?: {
    openai?: { base: string; headers?: Record<string, string> };   // headers: {env:NAME} read at request time
    openaiClient?: {                                                 // takes a custom OpenAI endpoint (the gateway): steps with {url} {key}; the tool asks for model `auto`
      setup: string;
      cwd?: string;                                                  // regex (one group) finding the tool's working folder in its system message: where a task handed on from its chat runs
      // connect sets it up by itself: our entry (by `name`; {url} {key} filled in) in the tool's JSON list of model providers,
      // and settings it needs switched on in a JSON settings file (added only where the user has not set them)
      auto?: { config: string; entry: Record<string, unknown> & { name: string }; settings?: { file: string; values: Record<string, unknown> } };
    };
    mcpServer?: { command: string[] };
    acp?: { command: string[] };
    chat?: { command: string[] };   // its chat takes a task: <command…> <prompt> - (task on stdin); the result comes back through `report`
    mcpClient?: { config: string; key: string; entry?: Record<string, unknown>; commandArray?: boolean };   // entry: extra fields our server entry needs (e.g. type); commandArray: command and args as one array
    mcpCli?: { add: string[]; remove: string[]; config?: string };   // the tool's CLI: <bin> <add…> agent-spaghetti -- <command…> (e.g. `claude mcp add`); config: the file it writes (connected = it names our server)
    agentPlugins?: { dir: string; variant?: 'agent-plugins' | 'cursor' };
    mcpClientNames?: string[];   // the name it gives as an MCP client (clientInfo.name), so a server it starts from another tool's config still knows it
    promptHook?: { config: string; event: string };
    agentModel?: string;  // the agent file's `model` line in the tool's own syntax: the agent's preferred model (the gateway's, set up by connect)
    agentTools?: string;  // the agent file's `tools` line in the tool's own syntax (VS Code: ['agent-spaghetti/*']): it only hands off
    agentFile?: string;   // where its custom agents live: connect writes the `agent-spaghetti` agent there (a pick in its agent list)   // its prompt hook (`>>` shortcut): a JSON settings file with hooks.<event>[] = { hooks: [{ type: 'command', command, args }] }
  };
}

export interface Install { path?: string; version?: string; via: 'installed' | 'process' | 'bin' | 'path'; pid?: number }
export interface Detection {
  integration: string; name: string; envId: string; version?: string; endpoint?: string;
  installs: Install[];
  levels: Level[]; cost: Cost; connectable: 'yes' | 'needs-setup' | 'no'; why: string;
  connected?: boolean;   // clients only: agent-spaghetti's MCP server is in the tool (undefined = cannot connect here)
  unready?: string;      // agents: why it cannot take tasks now (e.g. the model server it uses is down); not a target until a scan finds it ready
  uses?: string;         // agents: the model it is set to use (`<provider> · <model>`), read from its own config (manifest `uses`)
  fallbacks?: string[];  // agents: the models a task passes, in order (the next when one is at its limit; '' = the tool's own setting): manifest `uses` free options
  accounts?: Record<string, string>;   // agents: whose quota each of those models uses (sdk/limits.ts accountName): one account can stand behind several tools
  loads?: string;        // agents: a task would load this local model of its own, not loaded now (routing: never beside another loaded model)
}
export interface AgentInfo { id: string; integration: string; name: string; envId: string; provider?: string; model?: string; endpoint?: string; isDefault?: boolean;
  cost?: Cost;           // what a task given this agent costs, when it differs from its tool's (e.g. one agent on a paid provider)
  off?: string }         // why it is not used unless the owner turns it on (setting agents.use): a paid provider, a local model it would load
export interface BackendInfo { id: string; integration: string; model: string; envId: string; endpoint: string; contextLength?: number; reachableFrom: string[] }
export interface Inspection { detection: Detection; agents: AgentInfo[]; backends: BackendInfo[] }
export interface EnvStatus { id: string; state: 'running' | 'stopped' | 'error'; why?: string; partial?: string[] }
export interface Snapshot { ts: number; envs: EnvStatus[]; detections: Detection[]; agents: AgentInfo[]; backends: BackendInfo[]; rejected: Array<{ id: string; why: string }>;
  pending?: Pending[] }   // permission asks from third-party integrations

/** The one list of event types. Later phases append here, nowhere else. */
export const EVENT_TYPES = [
  'scan.completed', 'scan.integration_error', 'env.status', 'backend.detected', 'agent.detected',
  'session.started', 'session.updated', 'session.ended', 'backend.changed', 'tool.changed', 'switch.changed', 'permission.pending',
  'consent.requested', 'consent.answered', 'consent.expired', 'tool.checked',
  'run.started', 'run.event', 'run.finished', 'run.delivered', 'dispatcher.action', 'target.limited', 'backend.queue', 'client.hook', 'client.connected',
  'debug.capture',                         // setting `debug` on: what a request looked like (redacted, stored; for finding out how a tool talks to us)
  'trace.detail',                          // the live detail channel: redacted, streamed live, never stored (ADR 0007)
] as const;
export type EventType = (typeof EVENT_TYPES)[number];
export interface HubEvent { ts: number; type: EventType; envId: string; source: string; data: Record<string, unknown> }
export type StoredEvent = HubEvent & { id: number };

/** One detail event on the live trace channel: one type, stage-differentiated (never five). */
export type TraceStage = 'route-prompt' | 'route-answer' | 'request' | 'relay' | 'output' | 'return';   // request: the caller's task (first hop); relay: a later hop's; return: the result going back
export interface TraceData { runId?: number; chainId?: number; stage: TraceStage; text: string; source?: string; target?: string; model?: string; how?: Delivery }
/** A live-only event (trace.detail): delivered but never stored, so it has a negative id. Panels and the tray badge ignore it. */
export const isTrace = (e: { id: number }) => e.id < 0;
export type Emit = (e: Pick<HubEvent, 'type' | 'data'> & Partial<HubEvent>) => void;

export interface Disposable { dispose(): void }

/** Delegation (ADR 0007): the one list of task kinds, and the run record. */
export const TASK_KINDS = ['code-edit', 'tests', 'review', 'research', 'summarize', 'refactor', 'docs', 'plan', 'other', 'report'] as const;   // report: a result handed back, no reply expected
export type TaskKind = (typeof TASK_KINDS)[number];
/** The kinds a caller picks (report is the runner's own). */
export const HANDOFF_KINDS = TASK_KINDS.filter(k => k !== 'report');
/** How much a task asks of its target (JEV, finish-line plan Part I): routing matches it against what a target can handle. */
export const DIFFICULTIES = ['light', 'medium', 'heavy'] as const;
export type Difficulty = (typeof DIFFICULTIES)[number];
/** A task's kind and difficulty as JEV set them: `by` says who set the kind (the caller, the default rules, or you afterwards), `confidence` 0–1. */
export interface Classification { kind: TaskKind; difficulty: Difficulty; by: 'caller' | 'rules' | 'user'; confidence: number }   // user: corrected in Runs (`label`)
/** The target that means "let Agent Spaghetti choose" (core/dispatcher.ts). */
export const AUTO = 'auto';
/** The target that means "the tool set as planner (setting `planner`) splits this task and hands the steps out". */
export const PLANNER = 'planner';
/** Not a tool: Agent Spaghetti picks who does it. */
export const isPseudo = (target: string) => target === AUTO || target === PLANNER;
/** One hand-off (ADR 0010 envelope). `then` = the next hops (`target[:model]`), each getting the previous result as `context`;
 *  the last result goes back to the caller (`returnTo`, default 'caller'), into `returnSession` when the caller knows its session. */
export interface RunRequest {
  target: string; task: string; kind?: TaskKind; difficulty?: Difficulty; reason?: string; model?: string;
  cwd?: string; resultDir?: string; jobId?: string; parentRunId?: number; deadlineMs?: number;
  context?: string; then?: string[]; thenTasks?: string[];   // thenTasks: each next hop's own instruction (else the first task again)
  returnTo?: 'caller' | 'none'; returnSession?: string;
  files?: string[];                                         // what the user meant (attached, referenced, named): listed for agents, inlined for models
  session?: string;                                         // a session of the target to continue (engines that can resume)
  chainId?: number;                                         // set by the runner for hops after the first
  classification?: Classification;                          // set by the runner on the first hop; the chain's later hops keep it
  chosen?: boolean;                                         // Agent Spaghetti chose the target (routing): a failure may escalate to the next one
  split?: boolean;                                          // the target is the planner: it hands the steps out through `delegate` (sdk splitTask)
}
export type RunEvent =
  | { type: 'text'; text: string } | { type: 'tool'; name: string; summary: string }
  | { type: 'usage'; inputTokens?: number; outputTokens?: number; costUsd?: number }
  | { type: 'done'; result: string } | { type: 'error'; message: string }
  | { type: 'session'; id: string };                        // the target's session, so a result can be resumed into it later
export type RunOutcome = 'running' | 'done' | 'error' | 'denied' | 'expired' | 'cancelled';
export interface RunRow {
  id: number; ts: number; source: string; target: string; model?: string; parentRunId?: number; jobId?: string;
  kind: TaskKind; difficulty?: Difficulty; classifiedBy?: Classification['by']; confidence?: number; reason?: string; taskHash: string; durationMs?: number;
  inputTokens?: number; outputTokens?: number; costUsd?: number; outcome: RunOutcome; error?: string;
  resultPath?: string; resultSha256?: string; verdict?: 'up' | 'down' | 'redo';
  chainId: number; session?: string; returnTo?: 'caller' | 'none'; delivered?: Delivery;
}
/** Where a chain's result went (ADR 0010): the waiting call, a resumed session, the caller's chat, or its unread results. */
export type Delivery = 'inline' | 'resumed' | 'injected' | 'unread' | 'read';
/** Something `delegate` can hand a task to: a local model server (OpenAI API) or an agent with a run hook.
 *  `engine`: how its runs are made; `resumable`: a run can continue one of its sessions (results can go back into it). */
export interface Target { id: string; name: string; kind: 'model' | 'agent'; cost: Cost; envId: string; models: string[]; engine: 'openai' | 'acp' | 'module' | 'chat'; resumable: boolean;
  costs?: Record<string, Cost>;   // agents (in models) whose cost is not the tool's
  web?: true;            // it can look things up online (manifest `abilities`)
  connected?: true;      // it has the agent-spaghetti tools, so it can hand steps on (what a planner needs)
  fallbacks?: string[];  // Detection.fallbacks
  accounts?: Record<string, string>;   // Detection.accounts, and its agents' (by name)
  loads?: string }       // Detection.loads
export interface Ctx { signal: AbortSignal; inventory: Inventory; pollMs?: number; runId?: number }   // runId: set for run(), so nested delegations link to it
export interface Switch { id: string; label: string; on: boolean; envId: string; integration: string }
export interface TestStep { name: string; ok: boolean; detail: string; ms: number }
export interface TestResult { ok: boolean; steps: TestStep[] }

/** Optional code for what a manifest cannot express (ADR 0004 tier 2). */
export interface IntegrationModule {
  inspect?(env: Environment, base: Inspection, ctx: Ctx): Promise<Inspection>;
  // The hooks below receive the detection the engine already made, so a module never re-implements finding its tool.
  observe?(env: Environment, det: Detection, emit: Emit, ctx: Ctx): Disposable;
  switches?(env: Environment, det: Detection, ctx: Ctx): Promise<Switch[]>;
  setSwitch?(env: Environment, det: Detection, id: string, on: boolean, ctx: Ctx): Promise<void>;
  test?(env: Environment, det: Detection, ctx: Ctx): Promise<TestStep[]>;
  run?(env: Environment, det: Detection, req: RunRequest, ctx: Ctx): AsyncIterable<RunEvent>;
  /** `run` emits `session` events and continues `req.session` (ADR 0010 resumed returns). */
  resumes?: boolean;
  /** Add (on) or remove agent-spaghetti's MCP server where the tool's own CLI is the documented way (else core/connect.ts does it). */
  connect?(env: Environment, det: Detection, cli: Cli, on: boolean, dryRun: boolean): Promise<Connected>;
  /** Tool-side setup (e.g. a workflow pack): check reports, apply changes the tool (Tools → Set up, `agent-spaghetti setup`). */
  setup?(env: Environment, det: Detection, o: SetupOpts): Promise<TestStep[]>;
  /** The tool's own commands for people and agents in its environment: `agent-spaghetti-env.mjs tool <id> <args…>`. Returns the exit code. */
  cli?(env: Environment, det: Detection, args: string[], say: (line: string) => void): Promise<number>;
  /** The tool's own settings (shown in Settings as `<id>.<key>`; its hooks get them as `options`). */
  settings?: Record<string, SettingDef>;
}
export interface SettingDef { default: string | number | boolean | string[]; help: string; choices?: SettingChoices }
/** Where a setting's values come from, so the GUI offers a pick list: found tools, connectable clients, loaded models, agents that can plan, task kinds; `extra` first. */
export interface SettingChoices { from: 'tools' | 'clients' | 'models' | 'planners' | 'kinds'; extra?: readonly string[] }
/** A loaded model of a local OpenAI-compatible server, as an agent's config needs it. */
export interface LocalModel { integration: string; base: string; model: string; contextLength?: number }
export interface SetupOpts {
  action: 'check' | 'apply'; dryRun: boolean; cli: Cli;
  options: Record<string, string>;                         // this tool's settings without the prefix (<id>.model → model)
  localModels(): Promise<LocalModel[]>;                    // the engine's scan of this environment, best first (rankTargets)
}
/** How to run agent-spaghetti in an environment (`[...args, 'mcp', '--as', id]` starts the MCP bridge). */
export interface Cli { command: string; args: string[] }
export interface Connected { description: string; changes: string[]; applied: boolean }
export interface Integration { manifest: Manifest; module?: IntegrationModule; source: 'builtin' | 'user'; hash?: string }
