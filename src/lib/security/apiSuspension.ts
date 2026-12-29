/**
 * What happens to an API caller that ignores rate limits (pure rules, the
 * store is src/lib/services/apiAccess.ts).
 *
 * A 429 says how long to wait. Hitting a limit costs nothing; sending more to
 * the same bucket during that wait does, once the answer had time to arrive.
 * Too many of those and API access is suspended until support gives it back.
 * The SerikaCord account itself is never touched.
 */
import { BoundedMap } from '@/lib/utils/boundedMap';

export const SUPPORT_EMAIL = 'support@serika.dev';

export const API_IGNORED_LIMITS = {
  // Requests sent during a wait before API access is suspended.
  apiIgnored: { points: 200, duration: 600 },
  // The warning by direct message, at most once a day.
  apiIgnoredWarning: { points: 1, duration: 86_400 },
} as const;

/** The owner is warned at this many ignored waits. */
export const API_WARN_AT = 50;
/** Requests already on their way when the 429 was sent don't count. */
export const API_GRACE_MS = 500;

/** Who loses access: a developer's account (all their apps), one user's token of an app, or a webhook made in a channel. */
export type ApiSubject = `user:${string}` | `grant:${string}` | `webhook:${string}`;

export function isApiSubject(v: unknown): v is ApiSubject {
  return typeof v === 'string' && /^(?:(?:user|webhook):[0-9a-f-]{36}|grant:[0-9a-f-]{36}:[0-9a-f-]{36})$/i.test(v);
}

/** Remembers which waits were handed out, to tell who ignores them. */
export class WaitBook {
  private readonly waits = new BoundedMap<string, { told: number; until: number }>(20_000);

  /** Call for each refused request. True when the caller was already told to wait. */
  refused(key: string, retryAfterMs: number, now = Date.now()): boolean {
    const wait = this.waits.get(key);
    if (wait && now < wait.until) return now - wait.told > API_GRACE_MS;
    this.waits.set(key, { told: now, until: now + Math.max(0, retryAfterMs) });
    return false;
  }
}

export const ignoredMessage = (count: number) =>
  `You are being rate limited. Requests sent before retry_after has passed count towards a suspension of your API access (${count} of ${API_IGNORED_LIMITS.apiIgnored.points}).`;

/** Every request of a suspended caller gets this, with status 403. */
export const SUSPENDED_BODY = {
  code: 0,
  message: `Your API access is suspended because rate limits were ignored. Your SerikaCord account still works. Contact ${SUPPORT_EMAIL} to get API access back.`,
  api_suspended: true,
} as const;
