// Tools panel (ADR 0009): every found tool, grouped by type in collapsible blocks; connect/disconnect, preference,
// test, skip in scans, its model through the gateway and its key; "More" shows its switches and, for third-party tools, what it may do.
import { createElement as h, useState, type ReactNode } from 'react';
import { ACTION_LABEL, AUTO, ENGINE_LABEL, TOOL_GROUPS, partLabel, testLines, type DeclaredAction, type Grant, type Mode, type Cost, type Switch, type TestResult, type ToolRow } from '@agent-spaghetti/sdk/web';
import type { Bridge } from './bridge.ts';
import { useAct, useOp } from './hooks.ts';

export type Preference = NonNullable<ToolRow['preference']>;
const COST_LABEL: Record<Cost, string> = { free: 'free', metered: 'paid', unknown: 'unknown' };
/** A `<id>=<value>` list setting (tools.cost, agents.use) with one entry set, or cleared (''). */
export const costList = (list: string[], id: string, value: string) => [...list.filter(x => !x.startsWith(`${id}=`)), ...(value ? [`${id}=${value}`] : [])];
const PREF_LABEL: Record<Preference, string> = { ask: 'Ask at start', always: 'Always connect', never: "Don't connect" };
export interface Output { ok: boolean | null; lines: string[] }
/** Per-environment results (test, setup) as one output block. */
export const envOutput = (title: string, r: Array<{ envId: string; result?: TestResult; error?: string }>): Output => ({
  ok: r.length > 0 && r.every(x => x.result?.ok), lines: r.flatMap(x => [`${title} in ${x.envId}`, ...(x.result ? testLines(x.result) : [`FAIL  ${x.error}`])]) });
export interface ToolDetails { switches?: Switch[]; declared?: DeclaredAction[]; grants?: Grant[] }
export interface ToolsProps {
  rows: ToolRow[]; busy: string | null; error: string | null; closed: Set<string>;
  gatewayUrl: string | null; models: string[];             // the gateway's address (null = off); `target:model` choices
  output: Record<string, Output>; details: Record<string, ToolDetails>;   // output: the last test / setup / key result, shown under the row
  onToggleGroup(group: string, open: boolean): void; onExpand(id: string): void;
  onConnect(id: string, on: boolean): void; onPreference(id: string, p: Preference): void; onTest(id: string): void; onSkip(id: string, skip: boolean): void;
  onSetup(id: string, o: { check?: boolean; dryRun?: boolean }): void;
  onSwitch(s: Switch, on: boolean): void; onGrant(id: string, a: DeclaredAction, mode: Mode | null): void;
  onModel(id: string, model: string): void; onKey(id: string, create: boolean): void; onGatewayTest(id: string): void; onCost(id: string, cost: Cost | ''): void;
  onLift(id: string): void;                            // use it again before its usage limit resets
  onAgent(id: string, on: boolean): void;              // one of a tool's own agents used or not (agents.use)
}

function Row({ r, p }: { r: ToolRow; p: ToolsProps }) {
  const d = p.details[r.id], busy = !!p.busy;
  const more: ReactNode[] = [
    ...(d?.switches?.length ? [h('div', { key: 'sw', className: 'sub' }, h('h3', null, 'Switches'), ...d.switches.map(s =>
      h('label', { key: s.id + s.envId, className: 'check' }, h('input', { type: 'checkbox', checked: s.on, disabled: busy, onChange: () => p.onSwitch(s, !s.on) }), ` ${s.label} (${s.envId})`)))] : []),
    ...(d?.declared?.length ? [h('div', { key: 'pm', className: 'sub' }, h('h3', null, 'May it…'), ...d.declared.map(a => {
      const mode = d.grants?.find(g => g.action === a.action && g.resource === a.resource)?.mode;
      return h('div', { key: a.action + a.resource, className: 'perm' }, h('div', null, `${ACTION_LABEL[a.action]} `, h('code', null, a.resource), h('span', { className: 'why' }, ` ${a.why}`)),
        h('div', { className: 'row' }, ...(['allow', 'deny'] as const).map(m => h('button', { key: m, disabled: busy || mode === m, className: m === 'allow' ? 'allow' : '', onClick: () => p.onGrant(r.id, a, m) }, m === 'allow' ? 'Allow' : 'Deny')),
          mode ? h('button', { disabled: busy, onClick: () => p.onGrant(r.id, a, null) }, 'Ask again') : null));
    }))] : []),
  ];
  const out = p.output[r.id];
  const g = r.gateway && r.state !== 'not found' ? r.gateway : null;
  return h('div', { className: `card tool${r.asks ? ' asking' : ''}` },
    h('div', { className: 'top' }, h('span', { className: 'name' }, r.name), r.version ? h('span', { className: 'meta' }, ` ${r.version}`) : null,
      h('span', { className: `state ${r.state.replace(' ', '-')}` }, r.state),
      r.connection ? h('span', { className: `state ${r.connection === 'connected' ? 'ready' : 'installed'}`, title: r.connection === 'connected'
        ? 'Agent Spaghetti is set up in it: while it is open, it can hand tasks off' : 'Connect it to hand tasks off from it' }, r.connection) : null,
      r.connection && r.open !== undefined ? h('span', { className: `state ${r.open ? 'running' : 'stopped'}` }, r.open ? 'open' : 'not open') : null,
      r.receives ? h('span', { className: 'state ready', title: 'Tasks can be handed to it now' }, `takes tasks (${ENGINE_LABEL[r.receives]})`) : null),
    r.parts ? h('div', { className: 'parts' }, ...r.parts.map(x => h('span', { key: x.path, className: `part${r.uses === x.kind ? ' used' : ''}`, title: `${x.path}${r.uses === x.kind
      ? (x.kind === 'cli' ? '\nAgent Spaghetti runs tasks through this program' : '\nAgent Spaghetti works with this program') : ''}${x.inApp ? '\nIt comes with the app: uninstalling the app removes it' : ''}` }, partLabel(x, r.uses)))) : null,
    h('div', { className: 'why' }, [r.why, r.envs.join(', ')].filter(Boolean).join(' · ')),
    r.limit ? h('div', { className: 'row' }, h('span', { className: 'state stopped', title: 'Its tasks go to the next free tool until then' }, r.limit),
      h('button', { disabled: busy, title: 'Use it again now, e.g. after buying credits', onClick: () => p.onLift(r.id) }, 'Try again now')) : null,
    r.agents ? h('div', { className: 'sub' }, h('h3', null, 'Its agents'), ...r.agents.map(a =>
      h('label', { key: a.id, className: 'check', title: a.off ? `Off unless you turn it on: ${a.off}` : 'Used for tasks' },
        h('input', { type: 'checkbox', checked: a.on, disabled: busy, onChange: () => p.onAgent(a.id, !a.on) }),
        ` ${a.name}${a.model ? ` · ${a.model}` : ''}${a.cost ? ` · ${COST_LABEL[a.cost]}` : ''}${a.off && !a.on ? ` (${a.off})` : ''}`))) : null,
    h('div', { className: 'row' },
      r.connection ? h('button', { className: r.connection === 'connected' ? '' : 'allow', disabled: busy, onClick: () => p.onConnect(r.id, r.connection !== 'connected') },
        r.connection === 'connected' ? 'Disconnect' : 'Connect') : null,
      r.preference ? h('select', { 'aria-label': `When ${r.name} is found`, value: r.preference, disabled: busy, onChange: (e: { target: { value: string } }) => p.onPreference(r.id, e.target.value as Preference) },
        ...(Object.keys(PREF_LABEL) as Preference[]).map(k => h('option', { key: k, value: k }, PREF_LABEL[k]))) : null,
      r.cost ? h('label', { title: 'Free tools run at once; paid and unknown ones ask you first. Set it when the scan gets it wrong (e.g. a tool that runs a local model).' }, 'Cost ',
        h('select', { 'aria-label': `What ${r.name} costs`, value: r.cost.set ? r.cost.is : '', disabled: busy, onChange: (e: { target: { value: string } }) => p.onCost(r.id, e.target.value as Cost | '') },
          h('option', { value: '' }, r.cost.set ? 'as found by the scan' : `${COST_LABEL[r.cost.is]} (found by the scan)`), ...(Object.keys(COST_LABEL) as Cost[]).map(c => h('option', { key: c, value: c }, COST_LABEL[c])))) : null,
      h('button', { disabled: busy, onClick: () => p.onTest(r.id) }, p.busy === `test ${r.id}` ? 'Testing…' : 'Test'),
      ...(r.setup && r.state !== 'not found' ? [
        h('button', { key: 'su', disabled: busy, title: 'Install the agent-spaghetti workflow in this tool (backup first)', onClick: () => p.onSetup(r.id, {}) }, p.busy === `setup ${r.id}` ? 'Setting up…' : 'Set up'),
        h('button', { key: 'sd', disabled: busy, title: 'Validate the setup without changing anything', onClick: () => p.onSetup(r.id, { dryRun: true }) }, 'Dry run'),
        h('button', { key: 'sc', disabled: busy, onClick: () => p.onSetup(r.id, { check: true }) }, 'Check')] : []),
      h('button', { disabled: busy, onClick: () => p.onSkip(r.id, r.state !== 'skipped') }, r.state === 'skipped' ? 'Scan again' : 'Skip in scans')),
    g ? h('div', { className: 'row' },
      h('span', { className: `state ${g.ready ? 'ready' : 'installed'}`, title: g.ready ? `${r.name} can use your models through Agent Spaghetti's gateway`
        : !p.gatewayUrl ? 'The model gateway is off' : g.auto ? `Connect ${r.name} and it is set up by itself` : `Use the gateway: a key and the steps for ${r.name}` }, g.ready ? 'gateway ready' : 'gateway not set up'),
      h('label', null, 'Model ', h('select', { 'aria-label': `${r.name}'s model through the gateway`, value: g.model, disabled: busy, onChange: (e: { target: { value: string } }) => p.onModel(r.id, e.target.value) },
        ...[...new Set([AUTO, ...p.models, g.model])].map(m => h('option', { key: m, value: m }, m === AUTO ? 'auto (best free first)' : m)))),
      !p.gatewayUrl ? h('span', { className: 'why' }, 'Model gateway off (Settings → gateway.port)')
        : g.auto ? h('button', { disabled: busy, title: `Write the gateway (a new key) into ${r.name}'s model list again`, onClick: () => p.onConnect(r.id, true) }, g.ready ? 'Set up again' : 'Set up gateway')
        : h('button', { disabled: busy, title: 'A key for this tool, shown once with the steps to use the gateway', onClick: () => p.onKey(r.id, true) }, g.key ? 'New gateway key' : 'Use the gateway'),
      p.gatewayUrl ? h('button', { disabled: busy, title: `A short request through the gateway as ${r.name}`, onClick: () => p.onGatewayTest(r.id) }, p.busy === `gateway ${r.id}` ? 'Testing…' : 'Test gateway') : null,
      g.key && !g.auto ? h('button', { disabled: busy, onClick: () => p.onKey(r.id, false) }, 'Revoke key') : null) : null,
    out ? h('div', { className: `out ${out.ok === null ? '' : out.ok ? 'pass' : 'fail'}`, role: 'status' }, h('pre', null, out.lines.join('\n'))) : null,
    h('details', { onToggle: (e: { currentTarget: { open: boolean } }) => { if (e.currentTarget.open) p.onExpand(r.id); } }, h('summary', null, 'More'),
      ...(more.length ? more : [h('div', { key: 'none', className: 'empty' }, d ? 'No switches or permissions.' : 'Loading…')])));
}

export function ToolsView(p: ToolsProps) {
  const found = p.rows.filter(r => r.state !== 'not found');
  const missing = p.rows.filter(r => r.state === 'not found');
  return h('div', { className: 'panel' },
    p.error ? h('div', { className: 'card error', role: 'alert' }, p.error) : null,
    ...TOOL_GROUPS.map(g => {
      const rows = found.filter(r => r.group === g.id);
      if (!rows.length) return null;
      const used = rows.filter(r => r.connection === 'connected' || r.state === 'ready').length;
      return h('details', { key: g.id, className: 'group', open: !p.closed.has(g.id) || rows.some(r => r.asks),
        onToggle: (e: { currentTarget: { open: boolean } }) => p.onToggleGroup(g.id, e.currentTarget.open) },
        h('summary', null, h('h2', null, `${g.label} · ${rows.length}`), used ? h('span', { className: 'meta' }, ` ${used} in use`) : null),
        ...rows.map(r => h(Row, { key: r.id, r, p })));
    }),
    missing.length ? h('details', { className: 'group' }, h('summary', null, h('h2', null, `Not found on this machine · ${missing.length}`)),
      h('div', { className: 'card list' }, ...missing.map(r => h('div', { key: r.id }, r.name)))) : null);
}

const CLOSED = 'agent-spaghetti.tools.closed';
const loadClosed = () => { try { return new Set<string>(JSON.parse(localStorage.getItem(CLOSED) ?? '[]')); } catch { return new Set<string>(); } };
/** Preference lists after choosing `p` for `id` (one tool is in at most one list). */
export function preferenceLists(auto: string[], never: string[], id: string, p: Preference) {
  const strip = (l: string[]) => l.filter(x => x !== id);
  return { 'connect.auto': [...strip(auto), ...(p === 'always' ? [id] : [])], 'connect.never': [...strip(never), ...(p === 'never' ? [id] : [])] };
}

export function ToolsPanel({ bridge }: { bridge: Bridge }) {
  const tools = useOp(bridge, 'integrations');
  const gateway = useOp(bridge, 'gateway');
  const targets = useOp(bridge, 'targets');
  const settings = useOp(bridge, 'settings');
  const { busy, error, act } = useAct(tools.reload);
  const [closed, setClosed] = useState(loadClosed);
  const [output, setOutput] = useState<Record<string, Output>>({});
  const show = (id: string, o: Output) => setOutput(x => ({ ...x, [id]: o }));
  const [details, setDetails] = useState<Record<string, ToolDetails>>({});
  const rows = tools.data?.rows ?? [];
  const expand = (id: string) => void Promise.all([
    bridge.call('switches').then(r => r.switches.filter(s => s.integration === id)).catch(() => []),
    rows.find(r => r.id === id)?.source === 'user' ? bridge.call('permissions') : Promise.resolve(null),
  ]).then(([switches, perm]) => setDetails(d => ({ ...d, [id]: { switches, declared: perm?.subjects.find(s => s.subject === id)?.declared, grants: perm?.grants.filter(g => g.subject === id) } })));
  return h(ToolsView, {
    rows, busy, error: error ?? tools.error, closed, output, details, gatewayUrl: gateway.data?.url ?? null,
    models: (targets.data ?? []).filter(t => t.kind === 'model').flatMap(t => t.models.map(m => `${t.id}:${m}`)),
    onCost: (id, cost) => act(`cost ${id}`, async () => { await bridge.call('setting', { key: 'tools.cost', value: costList((settings.data?.['tools.cost']?.value as string[]) ?? [], id, cost).join(',') }); await settings.reload(); }),
    onLift: id => act(`lift ${id}`, () => bridge.call('lift', { integration: id })),
    onAgent: (id, on) => act(`agent ${id}`, async () => { await bridge.call('setting', { key: 'agents.use', value: costList((settings.data?.['agents.use']?.value as string[]) ?? [], id, on ? 'on' : 'off').join(',') }); await Promise.all([settings.reload(), tools.reload()]); }),
    onModel: (id, model) => act(`model ${id}`, () => bridge.call('gatewayClient', { integration: id, model })),
    onGatewayTest: id => act(`gateway ${id}`, async () => { const r = (await bridge.call('gatewayClient', { integration: id, test: true })).test!; show(id, { ok: r.ok, lines: r.lines }); }),
    onKey: (id, create) => act(`key ${id}`, async () => {
      const r = await bridge.call('gatewayClient', { integration: id, key: create ? 'create' : 'revoke' });
      show(id, { ok: null, lines: [r.setup ? `Key for ${id} (shown only now):\n\n${r.setup}` : 'Key revoked: the tool can no longer use the gateway.'] });
      await gateway.reload();
    }),
    onToggleGroup: (g, open) => setClosed(c => { const n = new Set(c); if (open) n.delete(g); else n.add(g); try { localStorage.setItem(CLOSED, JSON.stringify([...n])); } catch { /* convenience only */ } return n; }),
    onExpand: expand,
    onConnect: (id, on) => act(`connect ${id}`, () => bridge.call('connect', { integration: id, on })),
    onPreference: (id, p) => act(`pref ${id}`, async () => {
      const lists = preferenceLists((settings.data?.['connect.auto']?.value as string[]) ?? [], (settings.data?.['connect.never']?.value as string[]) ?? [], id, p);
      for (const [key, v] of Object.entries(lists)) await bridge.call('setting', { key, value: v.join(',') });
      const row = rows.find(r => r.id === id);
      const on = row?.connection === 'connected';
      if ((p === 'always' && !on) || (p === 'never' && on)) await bridge.call('connect', { integration: id, on: !on });   // the choice applies now
      await settings.reload();
    }),
    onTest: id => act(`test ${id}`, async () => show(id, envOutput('test', await bridge.call('test', { integration: id })))),
    onSkip: (id, skip) => act(`skip ${id}`, () => bridge.call(skip ? 'disable' : 'enable', { id })),
    onSetup: (id, o) => act(`setup ${id}`, async () => show(id, envOutput(o.check ? 'check' : o.dryRun ? 'dry run' : 'set up', await bridge.call('setup', { integration: id, ...o })))),
    onSwitch: (s, on) => act(`switch ${s.id}`, () => bridge.call('switch', { id: s.id, on, envId: s.envId }).then(() => expand(s.integration))),
    onGrant: (id, a, mode) => act(`grant ${id}`, () => (mode ? bridge.call('grant', { subject: id, mode, action: a.action, resource: a.resource })
      : bridge.call('revoke', { subject: id, action: a.action, resource: a.resource })).then(() => expand(id))),
  });
}
