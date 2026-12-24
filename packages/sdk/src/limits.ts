// Usage limits (a free tier's daily quota, a plan's window, a provider's rate limit): read from a failed run's own message, kept
// until they reset (core/settings.ts), so a used-up tool or account is not tried again before that and its tasks go elsewhere.
// Facts, checked 2026-12-24: OpenRouter counts free-model requests per account, all its keys together, and resets them at 00:00 UTC
// (openrouter.ai/docs/api/reference/limits); its errors may carry X-RateLimit-Reset in milliseconds.
import type { Target } from './types.ts';

/** Used up until `until` (ms); `why`: the provider's own words. */
export interface Limit { until: number; why: string }
/** What is used up, by key (accountOf, or `<target>:<model>`). */
export type Limits = Record<string, Limit>;

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const LIMIT = /rate.?limit|usage limit|quota|too many requests|\b429\b|free-models-per|out of credits|insufficient credits|credits? (?:used up|exhausted)/i;
const SPAN = /(?:try again|retry|retry.?after|resets?|available)(?: again)?\s*(?:in|after|:)?\s*((?:\d+(?:\.\d+)?\s*(?:d|h|m|s)[a-z]*[\s,]*)+)/i;
const UNIT: Record<string, number> = { d: DAY, h: HOUR, m: MIN, s: 1000 };

/** A tool's failure in a line: the `message` of each JSON error line it printed (its CLIs do), else the text itself. */
export function errorText(error: string): string {
  return (messagesOf(error)?.join('; ') ?? error).slice(0, 600);
}
const messagesOf = (error: string): string[] | null => {
  const msgs = [...error.matchAll(/"message"\s*:\s*"((?:[^"\\]|\\.)*)"/g)].map(m => { try { return JSON.parse(`"${m[1]}"`) as string; } catch { return m[1]; } });
  return msgs.length ? [...new Set(msgs)] : null;
};
/** The usage limit a failure message reports, or null when it failed for another reason. When it resets: the message's own time, else
 *  the end of the period it names (UTC day, week from Monday, month), else a short pause. `account`: the period belongs to the whole
 *  account (a day or longer), not to one busy model. */
export function limitOf(error: string, now = Date.now()): (Limit & { account: boolean }) | null {
  const said = (messagesOf(error) ?? error.split('\n')).find(m => LIMIT.test(m));
  if (!said) return null;
  const d = new Date(now), utc = (days: number, month = 0) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + month, month ? 1 : d.getUTCDate() + days);
  const period = /per.?day|daily/i.test(said) ? utc(1) : /per.?week|weekly/i.test(said) ? utc((8 - (d.getUTCDay() || 7))) : /per.?month|monthly|credits (?:used|exhausted)|(?:out of|insufficient) credits/i.test(said) ? utc(0, 1) : 0;
  const stamp = Number(/x-ratelimit-reset\W+(\d{10,13})/i.exec(error)?.[1] ?? 0), at = stamp && stamp < 1e12 ? stamp * 1000 : stamp;
  const span = [...(SPAN.exec(said)?.[1] ?? '').matchAll(/(\d+(?:\.\d+)?)\s*([dhms])/gi)].reduce((n, m) => n + Number(m[1]) * UNIT[m[2].toLowerCase()], 0);
  const until = at > now ? at : span ? now + span : period || now + (/per.?min/i.test(said) ? MIN : /usage limit|quota/i.test(said) ? HOUR : 5 * MIN);
  return { until: Math.max(until, now + MIN), why: said.split(/(?<=[a-z\d])[.;:]?\s+(?=Add |See |Visit |https?:)/)[0].slice(0, 160), account: !!period };
}
/** Whose quota a model uses: `<provider>`, its free models apart (`<provider>:free`). */
export const accountName = (provider: string, free: boolean) => `${provider.toLowerCase()}${free ? ':free' : ''}`;
/** The account a target's task spends with this model ('' = its own default): known from its config, else the tool itself. */
export const accountOf = (t: Pick<Target, 'id' | 'accounts'>, model = '') => t.accounts?.[model] ?? (model && t.accounts ? `${t.id}:${model}` : t.id);
/** The keys that stop a target with this model: its account's, and the model's own. */
export const limitKeys = (t: Pick<Target, 'id' | 'accounts'>, model = '') => [accountOf(t, model), `${t.id}:${model}`];
/** Every key that can stop a target: of its default, its agents and its free options. */
export const targetLimits = (t: Pick<Target, 'id' | 'accounts' | 'models'>) => [...new Set(['', ...t.models, ...Object.keys(t.accounts ?? {})].flatMap(m => limitKeys(t, m)))];
export const limitFor = (limits: Limits, t: Pick<Target, 'id' | 'accounts'>, model = '', now = Date.now()): Limit | undefined =>
  limitKeys(t, model).map(k => limits[k]).find(l => l && l.until > now);
/** When a limit resets, as people read it (local time; the day when it is not today). */
export function untilText(until: number, now = Date.now()): string {
  const d = new Date(until), time = d.toTimeString().slice(0, 5);
  return d.toDateString() === new Date(now).toDateString() ? time : `${d.toDateString().slice(0, 10)} ${time}`;
}
export const limitText = (l: Limit) => `at its limit until ${untilText(l.until)} (${l.why})`;
