// Usage limits: what a failure message says about them, whose quota it is, and what stops or takes over then.
import test from 'node:test';
import assert from 'node:assert/strict';
import { accountName, limitFor, limitOf, limitText, pickModel, route, summarizeRuns, type RunRow, type Target } from '@agent-spaghetti/sdk';

const now = Date.UTC(2026, 11, 24, 16, 0);                    // a Thursday
const at = (e: string) => { const l = limitOf(e, now); return l && [new Date(l.until).toISOString().slice(0, 16), l.account]; };
test('limitOf: when a limit resets (the message\'s own time, the end of the period it names, else a short pause); other failures are none', () => {
  const daily = 'x.cmd exited with 1: {"type":"error","message":"hook failed"}\n{"type":"error","message":"Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day: https://x.test/c"}';
  assert.deepEqual(at(daily), ['2026-12-25T00:00', true]);
  assert.equal(limitOf(daily, now)!.why, 'Rate limit exceeded: free-models-per-day');
  assert.deepEqual(at('Rate limit exceeded: free-models-per-min.'), ['2026-12-24T16:01', false]);
  assert.deepEqual(at(`429 {"X-RateLimit-Reset":"${now + 7200_000}"}`), ['2026-12-24T18:00', false]);
  assert.deepEqual(at('Usage limit reached, try again in 3h 20m'), ['2026-12-24T19:20', false]);
  assert.deepEqual(at('weekly usage limit reached'), ['2026-12-28T00:00', true]);
  assert.deepEqual(at('You are out of credits'), ['2027-01-01T00:00', true]);
  assert.deepEqual(at('Too many requests'), ['2026-12-24T16:05', false]);
  for (const e of ['context limit exceeded: 9000 tokens', 'boom', 'exited with 127', 'no answer in time']) assert.equal(at(e), null, e);
});
const T = (o: Partial<Target>): Target => ({ id: 'a', name: 'A', kind: 'agent', cost: 'free', envId: 'w', models: [], engine: 'module', resumable: false, ...o });
test('pickModel and route: a used-up account stops every tool on it; a spare free option takes over; the rest is skipped with why', () => {
  const free = accountName('Router', true), limits = { [free]: { until: Date.now() + 3600_000, why: 'per day' } };
  const alone = T({ id: 'c', fallbacks: ['r/free'], accounts: { 'r/free': free } }), spare = T({ id: 'k', fallbacks: ['r/free', 'own/free'], accounts: { 'r/free': free, 'own/free': 'own:free' } });
  const team = T({ id: 'h', loads: 'its own', models: ['x', 'y'], costs: { y: 'metered' }, accounts: { x: free } });
  assert.equal(pickModel(alone).model, 'r/free');
  assert.equal(pickModel(alone, { limits }).limit!.why, 'per day');
  assert.deepEqual(pickModel(spare, { limits }), { model: 'own/free' });
  assert.ok(pickModel(team, { limits }).limit, 'its free agent is used up: its own local model is not woken for that');
  assert.deepEqual(pickModel(team, { limits, models: ['h:review=y'], kind: 'review' }), { model: 'y' });
  assert.equal(limitFor({ [free]: { until: 1, why: '' } }, alone, 'r/free'), undefined, 'reset: used again');
  const r = route({ kind: 'summarize', difficulty: 'light' }, [alone, spare], { limits });
  assert.deepEqual(r.map(x => [x.target.id, !!x.skip]), [['k', false], ['c', true]]);
  assert.equal(r[1].skip, limitText(limits[free]));
});
test('summarizeRuns: a run stopped by a usage limit does not count against its target', () => {
  const row = (o: Partial<RunRow>) => ({ id: 1, ts: Date.now(), source: 's', target: 't', kind: 'other', taskHash: '', outcome: 'done', chainId: 1, ...o }) as RunRow;
  assert.equal(Object.values(summarizeRuns([row({}), row({ outcome: 'error', error: 'Rate limit exceeded: free-models-per-day' })]))[0].rate, 1);
});
