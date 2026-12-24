// Runs panel: the run record (results waiting for their caller counted), one run's hand-off chain with where its result went,
// its result (verdict, cancel), and "New task" (= delegate: a target or auto, further hops, whether the result comes back).
import { createElement as h, useState } from 'react';
import { AUTO, PLANNER, DIFFICULTIES, isPseudo, HANDOFF_KINDS, classification, runLine, type Difficulty, type OpIO, type RunRow, type Target, type TaskKind } from '@agent-spaghetti/sdk/web';
import type { Bridge } from './bridge.ts';
import { useAct, useOp } from './hooks.ts';

type DelegateIn = OpIO['delegate']['in'];
/** The New task form → the delegate op's input (the same fields MCP clients send). Empty optionals are left out. */
export function delegateInput(f: Record<string, string>): DelegateIn {
  const opt = (k: 'kind' | 'difficulty' | 'reason' | 'model' | 'cwd') => (f[k]?.trim() ? { [k]: f[k].trim() } : {});
  const then = (f.then ?? '').split(',').map(x => x.trim()).filter(Boolean);
  return { target: f.target ?? '', task: (f.task ?? '').trim(), ...opt('kind'), ...opt('difficulty'), ...opt('reason'), ...opt('model'), ...opt('cwd'), ...(then.length ? { then } : {}),
    ...(f.returnTo === 'none' ? { returnTo: 'none' } : {}), source: 'tray', waitMs: 0 } as DelegateIn;
}
export interface RunsProps {
  runs: RunRow[]; chain: RunRow[] | null; result?: string; selected: number | null; targets: Target[]; target: string;
  then: string[]; onThen(steps: string[]): void;                 // next steps picked so far (target, target:model or auto)
  busy: string | null; error: string | null; waitingOnly?: boolean; onWaitingOnly?(on: boolean): void;
  onSelect(id: number | null): void; onVerdict(id: number, v: 'up' | 'down' | 'redo'): void; onLabel(id: number, l: { kind?: TaskKind; difficulty?: Difficulty }): void; onCancel(id: number): void; onDismiss?(id: number): void;
  onTarget(id: string): void; onSend(f: Record<string, string>): void;
}

export function RunsView(p: RunsProps) {
  const t = p.target && isPseudo(p.target) ? null : p.targets.find(x => x.id === p.target) ?? p.targets[0];
  const steps = [...p.targets.flatMap(x => [{ value: x.id, label: `${x.name} (${x.cost})` }, ...x.models.map(m => ({ value: `${x.id}:${m}`, label: `${x.name}: ${m}` }))]),
    { value: AUTO, label: 'Let Agent Spaghetti choose' }];
  const stepLabel = (v: string) => steps.find(s => s.value === v)?.label ?? v;
  const unread = p.runs.filter(r => r.delivered === 'unread').length, shown = p.waitingOnly ? p.runs.filter(r => r.delivered === 'unread') : p.runs;
  const first = p.chain?.[0];                                   // the chain's first run: who asked, where the result went
  const sel = p.chain?.find(r => r.id === p.selected);
  const form = h('form', { className: 'card form', onSubmit: (e: { preventDefault(): void; currentTarget: unknown }) => {
      e.preventDefault(); p.onSend(Object.fromEntries(new FormData(e.currentTarget as HTMLFormElement) as unknown as Iterable<[string, string]>));
    } },
    h('h2', null, 'New task'),
    p.targets.length ? null : h('div', { className: 'empty' }, 'Nothing to hand tasks to yet: start a model server or install an agent, then rescan.'),
    h('div', { className: 'grid' },
      h('label', null, 'To', h('select', { name: 'target', value: t?.id ?? (p.target || AUTO), onChange: (e: { target: { value: string } }) => p.onTarget(e.target.value) },
        ...p.targets.map(x => h('option', { key: x.id, value: x.id }, `${x.name} (${x.cost})`)), h('option', { key: AUTO, value: AUTO }, 'Let Agent Spaghetti choose'), h('option', { key: PLANNER, value: PLANNER }, 'Your planner: splits it into steps'))),
      t?.models.length ? h('label', null, t.kind === 'model' ? 'Model' : 'Agent', h('select', { name: 'model', key: t.id }, ...t.models.map(m => h('option', { key: m, value: m }, m)))) : null,
      h('label', null, 'Kind', h('select', { name: 'kind', defaultValue: '' }, h('option', { value: '' }, 'Agent Spaghetti decides'), ...HANDOFF_KINDS.map(k => h('option', { key: k, value: k }, k)))),
      h('label', null, 'Difficulty', h('select', { name: 'difficulty', defaultValue: '' }, h('option', { value: '' }, 'Agent Spaghetti decides'), ...DIFFICULTIES.map(k => h('option', { key: k, value: k }, k)))),
      h('label', null, 'Why', h('input', { name: 'reason', placeholder: 'one line, kept in the record' })),
      t?.kind !== 'model' ? h('label', null, 'Folder', h('input', { name: 'cwd', placeholder: 'project folder, for agents that edit files' })) : null,
      h('label', null, 'Then hand the result to', h('select', { 'aria-label': 'Add a next step', value: '', onChange: (e: { target: { value: string } }) => { if (e.target.value) p.onThen([...p.then, e.target.value]); } },
        h('option', { value: '' }, p.then.length ? 'add another step…' : 'nobody (one step)'), ...steps.map(s => h('option', { key: s.value, value: s.value }, s.label)))),
      h('label', null, 'When done', h('select', { name: 'returnTo', defaultValue: 'caller' }, h('option', { value: 'caller' }, 'tell me'), h('option', { value: 'none' }, 'just record it')))),
    p.then.length ? h('div', { className: 'steps' }, h('span', { className: 'meta' }, 'then:'), ...p.then.map((s, i) => h('span', { key: i, className: 'step' }, stepLabel(s),
      h('button', { type: 'button', 'aria-label': `Remove step ${i + 1}`, onClick: () => p.onThen(p.then.filter((_, j) => j !== i)) }, '×'))),
      h('input', { type: 'hidden', name: 'then', value: p.then.join(',') })) : null,
    h('textarea', { name: 'task', rows: 4, required: true, placeholder: 'The whole task: the target sees nothing else.' }),
    h('div', { className: 'row' }, h('button', { className: 'allow', type: 'submit', disabled: !!p.busy || !p.targets.length }, p.busy === 'send' ? 'Sending…' : 'Send')));
  const tone = (r: RunRow) => `tone-${r.outcome === 'running' ? 'run' : r.outcome === 'done' ? 'ok' : r.outcome === 'cancelled' ? 'info' : 'fail'}`;
  /** The open run, under its own row: its chain, kind, result, and what can be done (grade, cancel, dismiss) without scrolling. */
  const detail = (s: RunRow) => h('div', { className: 'detail' },
    p.chain!.length > 1 ? h('div', { className: 'list' }, ...p.chain!.map(r => h('div', { key: r.id, className: r.id === s.id ? 'me' : '' }, runLine(r)))) : null,
    h('div', { className: 'row why' }, classification(s), ' · wrong? ',
      h('select', { 'aria-label': 'What kind of task it was', value: s.kind, disabled: !!p.busy, onChange: (e: { target: { value: string } }) => p.onLabel(s.id, { kind: e.target.value as TaskKind }) },
        ...[...new Set([...HANDOFF_KINDS, s.kind])].map(k => h('option', { key: k, value: k }, k))),
      h('select', { 'aria-label': 'How hard it was', value: s.difficulty ?? '', disabled: !!p.busy, onChange: (e: { target: { value: string } }) => p.onLabel(s.id, { difficulty: e.target.value as Difficulty }) },
        ...(s.difficulty ? [] : [h('option', { key: '', value: '' }, 'difficulty')]), ...DIFFICULTIES.map(d => h('option', { key: d, value: d }, d)))),
    s.error ? h('div', { className: 'card error' }, s.error) : null,
    p.result !== undefined ? h('pre', null, p.result) : null,
    first?.delivered === 'unread' ? h('div', { className: 'why' }, `The result is waiting for ${first.source} to collect it (it asks with run_status). Dismiss it if nobody will.`) : null,
    h('div', { className: 'row' },
      ...(['up', 'down', 'redo'] as const).map(v => h('button', { key: v, 'aria-pressed': s.verdict === v, className: s.verdict === v ? 'allow' : '', disabled: !!p.busy,
        title: v === 'up' ? 'It did the job' : v === 'down' ? 'It did not' : 'Do it again', onClick: () => p.onVerdict(s.id, v) }, v === 'up' ? 'Good' : v === 'down' ? 'Bad' : 'Redo')),
      s.outcome === 'running' ? h('button', { disabled: !!p.busy, onClick: () => p.onCancel(s.id) }, 'Cancel') : null,
      first?.delivered === 'unread' ? h('button', { disabled: !!p.busy, onClick: () => p.onDismiss?.(first.id) }, 'Dismiss') : null));
  return h('div', { className: 'panel' },
    p.error ? h('div', { className: 'card error', role: 'alert' }, p.error) : null,
    form,
    h('section', null, h('h2', null, 'Runs', unread || p.waitingOnly ? h('button', { className: 'badge', 'aria-pressed': !!p.waitingOnly,
        title: p.waitingOnly ? 'Show every run' : 'Results their caller has not collected yet: show only these', onClick: () => p.onWaitingOnly?.(!p.waitingOnly) },
        p.waitingOnly ? `${unread} waiting ×` : `${unread} waiting`) : null), shown.length
      ? h('div', { className: 'card list runs' }, ...shown.map(r => h('div', { key: r.id, className: r.id === p.selected ? 'open' : '' },
        h('button', { className: `line ${tone(r)}`, 'aria-expanded': r.id === p.selected, title: r.id === p.selected ? 'Close' : 'Open: result, grade, cancel',
          onClick: () => p.onSelect(r.id === p.selected ? null : r.id) }, runLine(r)),
        r.id === p.selected && sel ? detail(sel) : null)))
      : h('div', { className: 'empty' }, p.waitingOnly ? 'No results waiting.' : 'No runs yet.')));
}

export function RunsPanel({ bridge }: { bridge: Bridge }) {
  const [selected, setSelected] = useState<number | null>(null);
  const [target, setTarget] = useState('');
  const [then, setThen] = useState<string[]>([]);
  const [waitingOnly, setWaitingOnly] = useState(false);
  const list = useOp(bridge, 'runs', { limit: 50 });
  const one = useOp(bridge, 'runs', selected === null ? { limit: 0 } : { id: selected, watch: true, source: 'tray' });   // a tray hand-off being looked at: its caller has it
  const targets = useOp(bridge, 'targets');
  const { busy, error, act } = useAct(list.reload);
  return h(RunsView, {
    runs: list.data?.runs ?? [], chain: selected === null ? null : one.data?.runs ?? null, result: selected === null ? undefined : one.data?.result,
    selected, targets: targets.data ?? [], target, then, onThen: setThen, busy, error: error ?? list.error, waitingOnly, onWaitingOnly: setWaitingOnly,
    onDismiss: id => act('dismiss', () => bridge.call('dismiss', { id }).then(one.reload)),
    onSelect: setSelected, onTarget: setTarget,
    onVerdict: (id, v) => act('verdict', () => bridge.call('verdict', { id, value: v }).then(one.reload)),
    onLabel: (id, l) => act('label', () => bridge.call('label', { id, ...l }).then(one.reload)),
    onCancel: id => act('cancel', () => bridge.call('cancel', { id })),
    onSend: f => act('send', async () => { const v = await bridge.call('delegate', delegateInput(f)); setThen([]); setSelected(v.id); }),
  });
}
