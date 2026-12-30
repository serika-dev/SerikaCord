// A direct message from Serika, the official account, that another Serika service
// asks for: Toka's welcome at somebody's first visit (Toka: src/lib/server/welcome.ts).
// An ordinary DM otherwise, with the usual badge and notification. It's never a
// message request, since Serika is a system account.
import { createHash } from 'node:crypto';
import { announceDmSend, getOrCreateDMChannel, persistDmMessage, prepareDmSend, publishToDm } from '@/lib/api/dms';
import { isDmBlocked } from '@/lib/chat/dmAccess';
import { Message, User } from '@/lib/models';
import { encryptForStorage } from '@/lib/security';
import { userIdFromAccountsId } from '@/lib/social/friendGraphSync';
import { getBroadcastUser } from '@/lib/services/systemUsers';

export interface SerikaDm {
  /** SerikaCord id of who gets it. */
  to: string;
  /** What it's about, e.g. "toka-welcome". Everybody gets one message per key, ever. */
  key: string;
  text: string;
}

export type SerikaDmResult = 'sent' | 'already' | 'blocked' | 'unknown' | 'refused';

export function readSerikaDm(body: unknown): SerikaDm | null {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const to = typeof b.accountsUserId === 'string' ? userIdFromAccountsId(b.accountsUserId) : null;
  const text = typeof b.text === 'string' ? b.text.trim() : '';
  if (!to || !text || text.length > 2000 || typeof b.key !== 'string' || !/^[a-z0-9-]{3,60}$/.test(b.key)) return null;
  return { to, key: b.key, text };
}

/** The same id every time for the same person and key: the database refuses a second one. */
export function serikaDmId(key: string, to: string): string {
  const h = createHash('sha256').update(`serika-dm:${key}:${to.toLowerCase()}`).digest('hex');
  const variant = ((parseInt(h[16], 16) & 3) | 8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const isDuplicate = (error: unknown): boolean => {
  const e = error as { code?: unknown; cause?: { code?: unknown } } | null;
  return e?.code === '23505' || e?.cause?.code === '23505';
};

export async function sendSerikaDm({ to, key, text }: SerikaDm): Promise<SerikaDmResult> {
  const id = serikaDmId(key, to);
  const [serika, person, before] = await Promise.all([getBroadcastUser(), User.findById(to), Message.findOne({ id })]);
  if (before) return 'already';
  if (!serika || !person || person.isBot || person.isSystem) return 'unknown';
  if (isDmBlocked(serika, person)) return 'blocked';
  const result = await prepareDmSend(serika, { content: text });
  if ('error' in result) {
    console.error('[serika-dm] not a valid message:', key, result.error.status);
    return 'refused';
  }
  const channel = await getOrCreateDMChannel(serika.id, person.id);
  try {
    const { message, messageData } = await persistDmMessage(serika, channel, result.prepared, await encryptForStorage(result.prepared.sanitizedContent), [], id);
    publishToDm(channel.id, { type: 'message', message: messageData });
    announceDmSend({ user: serika, recipientId: person.id, channel, message, prepared: result.prepared, isMessageRequest: false });
    return 'sent';
  } catch (error) {
    if (isDuplicate(error)) return 'already';
    throw error;
  }
}
