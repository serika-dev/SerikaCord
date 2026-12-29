// Tells Toka (toka.serika.dev) about a direct message for people who have its app
// on their phone and not ours. Toka shows SerikaCord's DMs; it passes the
// notification on and keeps nothing. Who and when: pushNotifications.ts.
import { config } from '@/lib/config';
import { normalizeId } from '@/lib/db/normalizeId';
import { BoundedMap } from '@/lib/utils/boundedMap';

export interface TokaMessage {
  kind: 'message' | 'request';
  to: string[];
  from: { id: string; name: string; avatar: string | null };
  channelId: string;
  group: { name: string; avatar: string | null } | null;
  text?: string;
}

const TIMEOUT_MS = 8_000;
/** How long Toka's "no phone for them" counts, so it isn't asked at every message. */
const WITHOUT_MS = 5 * 60_000;
const without = new BoundedMap<string, number>(20_000);

/** The key has to be our own: with the public default anybody could send these. */
export const tokaTakesMessages = (env: Record<string, string | undefined> = process.env) =>
  Boolean(config.TOKA_URL && (env.AUTH_INTERNAL_KEY || env.AUTH_SERVICE_INTERNAL_KEY));

/** The recipients, without the author and whom Toka just said it has no phone for. */
export function withTokaPhone(recipientIds: string[], authorId: string, now = Date.now()): string[] {
  const author = normalizeId(authorId);
  return [...new Set(recipientIds.filter(Boolean).map((id) => normalizeId(id)))].filter((id) => id !== author && (without.get(id) ?? 0) < now);
}

export async function sendMessageToToka(message: TokaMessage, fetchImpl: typeof fetch = fetch, now = Date.now()): Promise<void> {
  try {
    const res = await fetchImpl(`${config.TOKA_URL}/api/internal/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'SerikaCord', 'x-service-key': config.ACCOUNTS_SERVICE_KEY },
      body: JSON.stringify(message),
      // The key goes to Toka and nowhere else.
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return console.error('[toka] did not take a message notification:', res.status);
    const body = (await res.json().catch(() => null)) as { without?: unknown } | null;
    if (Array.isArray(body?.without)) for (const id of body.without) if (typeof id === 'string') without.set(normalizeId(id), now + WITHOUT_MS);
  } catch (error) {
    console.error('[toka] unreachable:', (error as Error)?.message ?? error);
  }
}
