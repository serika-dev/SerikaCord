// Toka's events on the bot gateway. Toka sends them to POST /api/internal/toka-events;
// they go out as normal dispatches (op 0) to bots that are approved for Toka and
// identified with the intent. Pure, tested in tests/toka-access.test.ts.
import { fromToka } from './access';

const TOKA_ACTIVITY = 1 << 26;
const TOKA_POSTS = 1 << 27;

/** Which intent each event needs. Anything else Toka sends is ignored. */
export const TOKA_EVENTS: Record<string, number> = {
  // About the bot itself: only ever sent to that bot.
  TOKA_MENTION_CREATE: TOKA_ACTIVITY,
  TOKA_REPLY_CREATE: TOKA_ACTIVITY,
  TOKA_QUOTE_CREATE: TOKA_ACTIVITY,
  TOKA_LIKE_ADD: TOKA_ACTIVITY,
  TOKA_REPOST_ADD: TOKA_ACTIVITY,
  TOKA_FOLLOW_ADD: TOKA_ACTIVITY,
  // Every public post and reply.
  TOKA_POST_CREATE: TOKA_POSTS,
  TOKA_POST_UPDATE: TOKA_POSTS,
  TOKA_POST_DELETE: TOKA_POSTS,
};

export interface TokaEvent { t: string; intent: number; to: string | null; d: unknown }

const MAX = 100;

export function readTokaEvents(body: unknown): TokaEvent[] {
  const list = (body as { events?: unknown } | null)?.events;
  if (!Array.isArray(list)) return [];
  const out: TokaEvent[] = [];
  for (const raw of list.slice(0, MAX)) {
    const e = (raw && typeof raw === 'object' ? raw : {}) as { t?: unknown; to?: unknown; d?: unknown };
    const intent = typeof e.t === 'string' && Object.hasOwn(TOKA_EVENTS, e.t) ? TOKA_EVENTS[e.t] : 0;
    if (!intent || !e.d || typeof e.d !== 'object') continue;
    const to = typeof e.to === 'string' ? e.to.toLowerCase() : null;
    // What's about one bot is never sent to all of them.
    if (intent === TOKA_ACTIVITY && !to) continue;
    out.push({ t: e.t as string, intent, to, d: fromToka(e.d) });
  }
  return out;
}
