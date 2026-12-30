import { customizationWithTag, resolveCustomization, resolveServerTags } from '@/lib/services/serverTags';
import { Elysia, t } from 'elysia';
import { and, eq, sql } from 'drizzle-orm';
import { chatRestrictionDenial } from '@/lib/services/trustSafety';
import { Channel, Message, User, ServerMember, ServerSticker, type IUserSettings, type IMessage } from '@/lib/models';
import { ChannelReadState } from '@/lib/models/ChannelReadState';
import { db, schema } from '@/lib/db/postgres';
import { canStartDm, dmPairKey, dmPrivacy, isDmBlocked, isDmListedFor, pickDmChannel } from '@/lib/chat/dmAccess';
import { dmSharedServers } from '@/lib/services/dmPrivacy';
import { typingIndicatorsEnabled } from '@/lib/settings/privacy';
import { authenticateRequest } from '@/lib/services/auth';
import { parseCustomEmojis, batchParseCustomEmojis, normalizeEmojiFormat, getReactionEmoji, checkReactionEmoji, customEmojiPayload, referencedCustomEmojis, authorCustomEmojis } from '@/lib/services/emoji';
import { resolveEffectiveStatus } from '@/lib/services/presence';
import { checkRateLimit, getClientIP, sanitizeInput, validateMessageContent, encryptForStorage, decryptFromStorage, rejectInvalidObjectIdParams, isValidObjectId } from '@/lib/security';
import { isSystemUser } from '@/lib/services/systemUsers';
import { dmSendDenyReason } from '@/lib/chat/dmPolicy';
import { maxAttachmentsFor, validateMessageAttachments } from '@/lib/chat/attachmentPolicy';
import { resolveAttachmentMetadata } from '@/lib/uploads/attachmentRecords';
import { matchReactionEmoji, addReaction, removeReaction, MAX_REACTION_EMOJIS_ERROR, type StoredReaction } from '@/lib/chat/reactionMutations';
import { clampInt } from '@/lib/utils/clampInt';
import { decodeHtmlEntities } from '@/lib/chat/messages';
import { referenceMentions } from '@/lib/chat/mentionResolver';
import { cache, getPublisher } from '@/lib/db';
import { processShared, PROCESS_INSTANCE_ID } from '@/lib/realtime/processShared';
import { config } from '@/lib/config';
import { normalizeId } from '@/lib/db/normalizeId';
import { callPreviewText, parseCallData } from '@/lib/voice/callMessage';
import { groupEventPreview, isGroupDmEventType, type GroupDmEventType } from '@/lib/chat/groupDm';
import { loadMessageExtras, type MessageExtras } from '@/lib/services/messageExtras';
import { parsePollResult, parseStoredPoll, pollPreviewText } from '@/lib/chat/polls';
import { isHiddenRequest, isPendingRequest } from '@/lib/chat/messageRequests';
import { openRequestsFor, recordDmSend, resolveRequest } from '@/lib/services/messageRequests';
import { MESSAGE_FLAGS, isSilentMessage, parseSilentPrefix, sendFlags, withReplyMention } from '@/lib/chat/messageFlags';
import { normalizeVoiceMessage } from '@/lib/chat/voiceMessage';
import { extractUserMentionIds } from '@/lib/services/messageSignals';
import {
  ENCRYPTED_PREVIEW,
  archiveReplacedEnvelope,
  checkE2eeChannelSend,
  checkE2eeKeysFresh,
  conversationE2eeFlags,
  pageKeySet,
  devicesOf,
  senderDeviceLookup,
  initialConversationE2ee,
  isE2eeNotice,
  e2eeNoticeKind,
  offNoticeRecord,
  parseEncryptedBody,
  storedEnvelope,
} from '@/lib/services/e2ee';
import { backupRecipientId, envelopeForRecipients, type Envelope } from '@/lib/e2ee';
import { appInviteDtoFields } from '@/lib/social/appInvite';
import { withoutServerTag } from '@/lib/servers/serverProfile';

function compareIds(id1: string, id2: string): boolean {
  return normalizeId(id1) === normalizeId(id2);
}

const PRESERVED_MESSAGE_TOKEN_REGEX = /<@!?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}>|<@&[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}>|<#(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})>|<a?:[A-Za-z0-9_-]{1,32}:(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|\d{15,21})>|<t:-?\d{1,13}(?::[tTdDfFRC](?:\[[^\]]*\])?)?>|<t:-?\d{1,13}>/g;

export function sanitizeMessageContent(content: string): string {
  const preservedTokens = new Map<string, string>();
  let tokenIndex = 0;
  const placeholderPrefix = '__SERIKACORD_TOKEN__';
  const withPlaceholders = content.replace(PRESERVED_MESSAGE_TOKEN_REGEX, (token) => {
    const key = `${placeholderPrefix}${tokenIndex++}__`;
    preservedTokens.set(key, token);
    return key;
  });
  // Escape stray '<' characters that aren't part of preserved tokens.
  // The xss library (stripIgnoreTag) treats "< CPU" as a malformed tag and
  // strips it entirely. Escaping to &lt; here preserves the literal character;
  // decodeHtmlEntities() at the end restores it back to '<'.
  const escaped = withPlaceholders.replace(/</g, '&lt;');

  let sanitized = sanitizeInput(escaped);
  for (const [placeholder, token] of preservedTokens) {
    sanitized = sanitized.split(placeholder).join(token);
  }
  return decodeHtmlEntities(sanitized);
}

// Normalize message text for duplicate-spam detection. Mirrors the channel
// send guard: trivial variations (whitespace, punctuation, an extra character,
// repeated letters) collapse to the same fingerprint.
function normalizeForSpamCheck(content: string): string {
  return content
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]/g, '')
    .replace(/(.)\1+/g, '$1')
    .trim();
}

// How many identical (post-normalization) messages in a row before a send is
// blocked as spam.
const DUPLICATE_SPAM_THRESHOLD = 4;

export function getPublicPresenceStatus(user: { status?: string | null; presenceLastHeartbeatAt?: Date | string | number | null; isSystem?: boolean | null }) {
  return resolveEffectiveStatus({
    status: user.status,
    presenceLastHeartbeatAt: user.presenceLastHeartbeatAt ?? null,
    isSystem: user.isSystem,
  });
}

// Helper function for auth
async function getAuth(headers: Record<string, string | undefined>, cookie: Record<string, { value?: unknown }>) {
  const authHeader = headers.authorization ?? null;
  const authToken = cookie.auth_token?.value;
  const cookies: Record<string, string> = {};
  if (typeof authToken === 'string') {
    cookies.auth_token = authToken;
  }
  return authenticateRequest(authHeader, cookies);
}

// Store active SSE connections
// Process-wide (see processShared): streams register from server.ts's module
// copy while messages publish from Next's copy.
const activeConnections = processShared(
  'dmConnections',
  () => new Map<string, Set<ReadableStreamDefaultController>>(),
);
const activeDmListConnections = processShared(
  'dmListConnections',
  () => new Map<string, Set<ReadableStreamDefaultController>>(),
);
// Who owns each DM stream, for streams that must close when the viewer loses
// access (a member removed from / leaving a group DM). Keyed by the stream's
// controller; 1:1 DM streams don't register here.
const dmStreamOwners = processShared(
  'dmStreamOwners',
  () => new WeakMap<object, { userId: string; close: () => void }>(),
);

function revokeLocalDmStreams(channelId: string, userId: string) {
  const connections = activeConnections.get(channelId);
  if (!connections) return;
  for (const controller of [...connections]) {
    const owner = dmStreamOwners.get(controller);
    if (!owner || owner.userId !== userId) continue;
    connections.delete(controller);
    try { owner.close(); } catch { /* already closed */ }
  }
  if (connections.size === 0) activeConnections.delete(channelId);
}

/**
 * Close every open message stream `userId` has on a DM channel, on every
 * instance (a member was removed from or left a group DM).
 */
export function revokeDmStreams(channelId: string, userId: string) {
  revokeLocalDmStreams(channelId, userId);
  const pub = getPublisher();
  if (pub) {
    pub
      .publish(SSE_DM_BUS, JSON.stringify({ originId: INSTANCE_ID, control: 'revoke', channelId, userId }))
      .catch(() => {});
  }
}

// Shared codecs — instantiating TextEncoder/TextDecoder per event (and per
// recipient) showed up as avoidable allocation churn on the message fan-out
// hot path.
const sseEncoder = new TextEncoder();
const sseDecoder = new TextDecoder();

// Cross-instance realtime: see channels.ts for the rationale. DMs use two Redis
// buses — one keyed by DM channel (message events) and one keyed by user id (DM
// list updates). `originId` prevents the publishing instance double-delivering.
const INSTANCE_ID = PROCESS_INSTANCE_ID;
const SSE_DM_BUS = 'sse:dm';
const SSE_DMLIST_BUS = 'sse:dmlist';

function deliverToLocalDmList(userIds: string[], payload: Record<string, unknown>) {
  const data = sseEncoder.encode(`data: ${JSON.stringify(payload)}\n\n`);
  userIds.forEach((userId) => {
    const streams = activeDmListConnections.get(userId);
    if (!streams) return;
    streams.forEach((controller) => {
      try {
        controller.enqueue(data);
      } catch {
        streams.delete(controller);
      }
    });
    if (streams.size === 0) {
      activeDmListConnections.delete(userId);
    }
  });
}

export function emitDmListUpdate(userIds: string[], payload: Record<string, unknown>) {
  deliverToLocalDmList(userIds, payload);
  const pub = getPublisher();
  if (pub) {
    pub
      .publish(SSE_DMLIST_BUS, JSON.stringify({ originId: INSTANCE_ID, userIds, payload }))
      .catch(() => {});
  }
}

function deliverToLocalDm(channelId: string, data: object) {
  const connections = activeConnections.get(channelId);
  if (connections) {
    // Encode once, deliver the same bytes to every connection.
    const encoded = sseEncoder.encode(`data: ${JSON.stringify(data)}\n\n`);
    connections.forEach((controller) => {
      try {
        controller.enqueue(encoded);
      } catch {
        connections.delete(controller);
      }
    });
    if (connections.size === 0) activeConnections.delete(channelId);
  }
}

// Register a raw SSE write callback into the DM's active connection set.
// Used by server.ts to bypass Next.js response buffering.
export function registerRawDmSSEConnection(
  channelId: string,
  write: (data: string) => void,
  owner?: { userId: string; close: () => void },
): () => void {
  const controller = {
    enqueue: (data: Uint8Array) => { try { write(sseDecoder.decode(data)); } catch { /* closed */ } },
  } as unknown as ReadableStreamDefaultController;
  if (owner) dmStreamOwners.set(controller, owner);

  if (!activeConnections.has(channelId)) {
    activeConnections.set(channelId, new Set());
  }
  activeConnections.get(channelId)!.add(controller);

  return () => {
    const set = activeConnections.get(channelId);
    if (!set) return;
    set.delete(controller);
    // Drop the DM channel's entry once its last stream closes — otherwise the
    // map keeps one empty Set per DM ever streamed, forever.
    if (set.size === 0) activeConnections.delete(channelId);
  };
}

// Publish a DM event: local + cross-instance fan-out over Redis.
export function publishToDm(channelId: string, data: object) {
  deliverToLocalDm(channelId, data);
  const pub = getPublisher();
  if (pub) {
    pub
      .publish(SSE_DM_BUS, JSON.stringify({ originId: INSTANCE_ID, channelId, data }))
      .catch(() => {});
  }
}

// Subscribe this process to the DM SSE buses. Call once at startup with a
// dedicated ioredis connection.
export async function startDmSSEBridge(): Promise<() => void> {
  const Redis = (await import('ioredis')).default;
  const sub = new Redis(config.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: null });
  sub.on('error', (err: Error) => console.error('DM SSE bridge Redis error:', err.message));
  await sub.connect().catch((err: Error) => console.error('DM SSE bridge connect failed:', err.message));
  await sub.subscribe(SSE_DM_BUS, SSE_DMLIST_BUS);
  sub.on('message', (ch: string, payload: string) => {
    try {
      const parsed = JSON.parse(payload);
      if (parsed.originId === INSTANCE_ID) return;
      if (ch === SSE_DM_BUS && parsed.control === 'revoke') {
        if (parsed.channelId && parsed.userId) revokeLocalDmStreams(parsed.channelId, parsed.userId);
        return;
      }
      if (ch === SSE_DM_BUS) {
        deliverToLocalDm(parsed.channelId, parsed.data);
      } else if (ch === SSE_DMLIST_BUS) {
        deliverToLocalDmList(parsed.userIds, parsed.payload);
      }
    } catch (err) {
      console.error('DM SSE bridge: bad payload', err);
    }
  });
  console.log(`✅ DM SSE bridge subscribed to ${SSE_DM_BUS}, ${SSE_DMLIST_BUS}`);
  return () => { void sub.quit().catch(() => {}); };
}

// Read-only lookup of THE 1:1 DM channel between two users. Uses the indexed
// `recipient_ids @>` filter instead of scanning every DM the user has, and
// resolves already-duplicated pairs to the oldest row so every route agrees.
export async function findDMChannel(userId: string, recipientId: string) {
  const channels = await Channel.find({ type: 'dm', recipientIds: [userId, recipientId] });
  return pickDmChannel(channels, userId, recipientId);
}

// Get or create the DM channel. Callers that may create MUST already have
// checked that the recipient exists and that blocks/privacy allow the DM. The
// create path is serialized per user pair with a transaction-scoped advisory
// lock so two concurrent first messages can't insert two channels (no UNIQUE
// index on purpose: pre-existing duplicate rows would make it fail at boot).
export async function getOrCreateDMChannel(userId: string, recipientId: string) {
  const existing = await findDMChannel(userId, recipientId);
  if (existing) return existing;
  // New DMs are end-to-end encrypted when both people have keys (and neither
  // is a bot / system account); see lib/services/e2ee.
  const members = await User.find({ id: { in: [userId, recipientId] } }).catch(() => []);
  const e2ee = members.length === 2 ? await initialConversationE2ee(members) : false;

  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`dm:${dmPairKey(userId, recipientId)}`}))`);
    const rows = await tx.select().from(schema.channels).where(and(
      eq(schema.channels.type, 'dm'),
      sql`${schema.channels.recipientIds} @> ARRAY[${normalizeId(userId)}, ${normalizeId(recipientId)}]::uuid[]`,
    ));
    const found = pickDmChannel(rows, userId, recipientId);
    if (found) return found;
    const [created] = await tx.insert(schema.channels).values({
      type: 'dm',
      name: 'Direct Message',
      recipientIds: [userId, recipientId],
      position: 0,
      e2ee,
    }).returning();
    return created;
  });
}

type DmChannelRow = Awaited<ReturnType<typeof getOrCreateDMChannel>>;
type DmOpenResult =
  | { channel: DmChannelRow; status?: undefined; error?: undefined }
  | { channel: null; status: number; error: string };

/**
 * Resolve the DM channel for a realtime route (the DM message stream). An
 * existing channel is reused as-is; a missing one is only created after the
 * same recipient-exists, block and privacy checks POST messages applies, so a
 * stranger can't plant channel rows just by opening streams.
 */
export async function openDMChannelForViewer(
  user: { id: string; friends?: string[] | null; blockedUsers?: string[] | null },
  recipientId: string,
): Promise<DmOpenResult> {
  const existing = await findDMChannel(user.id, recipientId);
  if (existing) return { channel: existing };
  const recipient = await User.findById(recipientId);
  if (!recipient) return { channel: null, status: 404, error: 'User not found' };
  const recipientIsSystem = Boolean(recipient.isSystem) || isSystemUser(recipient.id);
  if (!canStartDm(user, recipient, recipientIsSystem, await dmSharedServers(user, recipient))) {
    return { channel: null, status: 403, error: 'You cannot message this user' };
  }
  return { channel: await getOrCreateDMChannel(user.id, recipientId) };
}

// ─── Shared DM message helpers ────────────────────────────────────────────────
// Used by the 1:1 routes below (channel resolved from a recipient id) and the
// group DM routes in groupDms.ts (channel resolved from its id + membership),
// so both kinds of conversation behave exactly the same once the channel is
// known.

type AuthUser = NonNullable<Awaited<ReturnType<typeof authenticateRequest>>['user']>;
type DmChannelRef = { id: string; type?: string | null; recipientIds?: string[] | null; lastMessageId?: string | null; e2ee?: boolean | null };

/** A route reply: the HTTP status plus the JSON body. */
export type DmReply = { status: number; body: Record<string, unknown> };

/**
 * Start a read now and await it later, or never (a send refused by an earlier
 * check): a rejection is only raised where the promise is awaited, never as an
 * unhandled rejection. The send routes start every independent read up front
 * and apply the verdicts in their usual order, so responses don't change.
 */
export function startEarly<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => {});
  return promise;
}

/**
 * Whether sanitized content may hold a custom-emoji token (a superset of the
 * emoji parser's pattern). Without one the parser needs no server list.
 */
export function mayContainCustomEmoji(content: string): boolean {
  return /<?a?:[A-Za-z0-9_-]{1,32}:[0-9a-f]{8}-[0-9a-f]{4}-/i.test(content);
}

/** A user id as stored (normalized, lowercase like Postgres prints uuids). */
const canonicalUserId = (id: string) => normalizeId(id).toLowerCase();

/** Same member set (ids compared canonical, order and duplicates ignored). */
function sameMemberSet(a: readonly string[] | null | undefined, b: readonly string[]): boolean {
  const left = new Set((a ?? []).map(canonicalUserId));
  const right = new Set(b.map(canonicalUserId));
  return left.size === right.size && [...left].every((id) => right.has(id));
}

const ok = (body: Record<string, unknown> = { success: true }): DmReply => ({ status: 200, body });
const fail = (status: number, error: string, extra: Record<string, unknown> = {}): DmReply => ({ status, body: { error, ...extra } });

type PublicAuthor = {
  id: string;
  username: string;
  displayName: string | null;
  avatar: string | null;
  isBot?: boolean | null;
  isVerified?: boolean | null;
};

function referenceAuthor(a: PublicAuthor | null | undefined) {
  return a ? {
    id: a.id,
    username: a.username,
    displayName: a.displayName || a.username,
    avatar: a.avatar ?? undefined,
    isBot: Boolean(a.isBot),
    isVerified: Boolean(a.isVerified),
  } : undefined;
}

/**
 * One page of a DM conversation (1:1 or group), oldest first, decrypted and
 * shaped for the client. `cursorMsg` is the message `before`/`after`/`around`
 * points at (already looked up by the caller, usually in parallel).
 */
export async function loadDmMessagesPage(
  channelId: string,
  query: { limit?: unknown; before?: unknown; after?: unknown; around?: unknown },
  cursorMsg: Awaited<ReturnType<typeof Message.findById>> | null,
  viewerId?: string | null,
) {
  const limit = Math.min(parseInt(query.limit as string) || 50, 100);
  const before = query.before as string | undefined;
  const after = query.after as string | undefined;

  // Build cursor-based DB query
  const msgFilter: Record<string, unknown> = {
    channelId,
    isDeleted: false,
    _limit: limit,
  };

  if (cursorMsg && cursorMsg.channelId === channelId) {
    if (before) {
      msgFilter.createdAtBefore = cursorMsg.createdAt;
    } else if (after) {
      // Delta fetch: only messages newer than the client's newest cached one,
      // so re-opening a DM ships a tiny payload instead of the full last page.
      msgFilter.createdAtAfter = cursorMsg.createdAt;
      // Oldest-first so the page starts right after the cursor (DESC + LIMIT
      // would return the newest page and skip everything in between).
      msgFilter._orderAsc = true;
    } else {
      // `around`: load a window ending at (and including) the target message
      // so the client can scroll to a pinned/searched message not in the tail.
      msgFilter.createdAtBefore = new Date(new Date(cursorMsg.createdAt as string | number | Date).getTime() + 1);
    }
  }

  const msgs = await Message.find(msgFilter);
  if (!msgFilter._orderAsc) msgs.reverse(); // oldest first for display

  // Authors (plus the people group system rows talk about) and referenced
  // messages are independent batch lookups.
  const eventTargetIds = msgs
    .filter((m) => isGroupDmEventType(m.type))
    .map((m) => (m.mentionedUserIds || [])[0])
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
  const authorIds = [...new Set([...msgs.map(m => m.authorId).filter(Boolean), ...eventTargetIds])];
  const refIds = [...new Set(msgs.map(m => m.referencedMessageId).filter((id): id is string => typeof id === 'string' && id.length > 0))];
  const [authors, refMsgs] = await Promise.all([
    authorIds.length > 0 ? User.find({ id: { in: authorIds } }) : Promise.resolve([] as Awaited<ReturnType<typeof User.find>>),
    refIds.length > 0 ? Message.find({ id: { in: refIds }, channelId, isDeleted: false }) : Promise.resolve([] as Awaited<ReturnType<typeof Message.find>>),
  ]);
  const authorMap = new Map(authors.map(a => [a.id, a]));
  const refMap = new Map(refMsgs.map((m) => [m.id, m]));
  // Users the replied-to messages mention, for the reply preview
  // (referencedMessage.mentions); usually already loaded as authors.
  const refMentionIds = [...new Set(refMsgs.flatMap((m) => (m.mentionedUserIds || []) as string[]))]
    .filter((id) => isValidObjectId(id) && !authorMap.has(id))
    .slice(0, 200);
  if (refMentionIds.length > 0) {
    for (const u of await User.find({ id: { in: refMentionIds } }).catch(() => [])) {
      if (!authorMap.has(u.id)) authorMap.set(u.id, u);
    }
  }
  // Chosen server tags next to author names (CORD-53).
  const serverTags = await resolveServerTags(authors);

  // Decrypt main and referenced contents together, then batch emoji parse.
  const refDecryptEntries = msgs
    .filter((msg) => msg.referencedMessageId && refMap.get(msg.referencedMessageId))
    .map((msg) => {
      const refMsg = refMap.get(msg.referencedMessageId as string)!;
      return { refId: msg.referencedMessageId as string, content: refMsg.content || '' };
    });
  const [decryptedContents, refDecrypted, extrasMap] = await Promise.all([
    Promise.all(msgs.map((msg) => decryptFromStorage(msg.content || ''))),
    Promise.all(refDecryptEntries.map((entry) => decryptFromStorage(entry.content))),
    // Polls (tallies + the viewer's votes), poll result rows and forwards.
    loadMessageExtras(msgs, viewerId ?? null).catch(() => new Map<string, MessageExtras>()),
  ]);
  const [emojiResults, refEmojiResults] = await Promise.all([
    batchParseCustomEmojis(decryptedContents),
    batchParseCustomEmojis(refDecrypted),
  ]);
  const refContentMap = new Map<string, string>();
  const refEmojiMap = new Map<string, ReturnType<typeof customEmojiPayload>>();
  refDecryptEntries.forEach((entry, i) => {
    refContentMap.set(entry.refId, refDecrypted[i]);
    const list = customEmojiPayload(refEmojiResults[i]);
    if (list.length) refEmojiMap.set(entry.refId, list);
  });

  return msgs.map((msg, idx: number) => {
    const author = authorMap.get(msg.authorId);
    const decryptedContent = decryptedContents[idx];
    const customEmojis = emojiResults[idx].emojis.map(e => ({
      id: e.id,
      name: e.name,
      animated: e.animated,
      url: e.url,
    }));

    let referencedMessage: { id: string; content: string; author?: ReturnType<typeof referenceAuthor>; createdAt?: string; encrypted?: boolean; mentions?: ReturnType<typeof referenceMentions>; customEmojis?: ReturnType<typeof customEmojiPayload> } | undefined;
    const refRaw = msg.referencedMessageId;
    if (refRaw && typeof refRaw === 'string') {
      const refMsg = refMap.get(refRaw);
      if (refMsg) {
        const refAuthor = refMsg.authorId ? authorMap.get(refMsg.authorId) : null;
        referencedMessage = {
          id: refMsg.id,
          content: refContentMap.get(refRaw) || '',
          author: referenceAuthor(refAuthor),
          createdAt: refMsg.createdAt instanceof Date ? refMsg.createdAt.toISOString() : (refMsg.createdAt ?? undefined),
          mentions: referenceMentions(refContentMap.get(refRaw), (id) => authorMap.get(id)),
          customEmojis: refEmojiMap.get(refRaw),
          ...(storedEnvelope(refMsg.e2ee) ? { encrypted: true } : {}),
        };
      }
    }

    const groupEvent = isGroupDmEventType(msg.type)
      ? groupEventPayload(msg.type, decryptedContent, authorMap.get((msg.mentionedUserIds || [])[0] ?? ''))
      : null;

    return {
      id: msg.id,
      content: groupEvent ? '' : decryptedContent,
      authorId: msg.authorId,
      author: author ? {
        id: author.id,
        username: author.username,
        displayName: author.displayName,
        avatar: author.avatar,
        status: getPublicPresenceStatus(author),
        customStatus: author.customStatus,
        isPremium: author.isPremium,
        badges: author.badges || [],
        isSystem: author.isSystem || false,
        isBot: Boolean(author.isBot),
        isVerified: Boolean(author.isVerified),
        customization: customizationWithTag(serverTags, author.id, author.customization || null),
      } : null,
      channelId: msg.channelId,
      attachments: msg.attachments,
      createdAt: msg.createdAt,
      updatedAt: msg.updatedAt,
      customEmojis: customEmojis.length > 0 ? customEmojis : undefined,
      edited: msg.edited,
      pinned: msg.pinned,
      reactions: msg.reactions || [],
      referencedMessageId: typeof msg.referencedMessageId === 'string' ? msg.referencedMessageId : undefined,
      referencedMessage,
      sticker: msg.sticker || undefined,
      interaction: (msg as { interaction?: unknown }).interaction ?? undefined,
      suppressEmbeds: Boolean((msg as { suppressEmbeds?: boolean }).suppressEmbeds),
      flags: (msg as { flags?: number | null }).flags ?? 0,
      ...(!isGroupDmEventType(msg.type) && msg.mentionedUserIds?.length ? { mentionedUserIds: msg.mentionedUserIds } : {}),
      // DM call log row ("started a call", "missed call").
      ...(msg.type === 'call' ? { type: 'call' as const, call: parseCallData(msg.call) } : {}),
      // Group DM system row ("X added Y to the group.").
      ...(groupEvent ? { type: msg.type, groupEvent } : {}),
      ...extrasMap.get(msg.id),
      // End-to-end encrypted: the envelope (content is ''), or the
      // "turned on encryption" notice row.
      ...e2eeDtoFields(msg),
      // "X invited you to SerikaTrack" row (lib/social/appInvite).
      ...appInviteDtoFields(msg),
    };
  });
}

/** `e2ee` envelope / notice fields of a message DTO. */
export function e2eeDtoFields(msg: { type?: string | null; e2ee?: unknown }) {
  if (msg.type === 'system' && isE2eeNotice(msg.e2ee)) return { type: 'e2ee_enabled' as const, content: '' };
  // "Turned off encryption": clients verify the member-signed record it carries.
  if (msg.type === 'system' && e2eeNoticeKind(msg.e2ee) === 'disabled') {
    return { type: 'e2ee_disabled' as const, content: '', e2eeRecord: offNoticeRecord(msg.e2ee) };
  }
  const envelope = storedEnvelope(msg.e2ee);
  return envelope ? { e2ee: envelope } : {};
}

/** The client payload of a group DM system row. */
export function groupEventPayload(
  type: string | null | undefined,
  content: string,
  target: { id: string; username: string; displayName?: string | null; avatar?: string | null } | null | undefined,
) {
  return {
    kind: type as GroupDmEventType,
    ...(target ? { target: { id: target.id, username: target.username, displayName: target.displayName || target.username, avatar: target.avatar ?? null } } : {}),
    ...(type === 'channel_name_change' ? { name: content } : {}),
  };
}

export type DmSendBody = {
  content?: string;
  sticker?: { id: string; name: string; imageUrl: string; serverId?: string; serverName?: string };
  attachments?: Array<{ id: string; url: string; filename: string; contentType: string; size?: number; spoiler?: boolean; durationSecs?: number; waveform?: string }>;
  replyTo?: string;
  /** false = reply without pinging the replied-to author ("@OFF"). */
  mentionRepliedUser?: boolean;
  /** Discord message flags (SUPPRESS_NOTIFICATIONS for "@silent"). */
  flags?: number;
  /** End-to-end encrypted envelope (lib/e2ee); content/sticker must then be empty. */
  e2ee?: unknown;
};

type StickerData = { id: string; name: string; imageUrl: string; serverId?: string; serverName?: string };

export type PreparedDmSend = {
  sanitizedContent: string;
  stickerData?: StickerData;
  attachments: NonNullable<DmSendBody['attachments']>;
  replyTo?: string;
  mentionRepliedUser?: boolean;
  /** Stored message flags ("@silent" sets SUPPRESS_NOTIFICATIONS). */
  flags: number;
  silent: boolean;
  /** Set for end-to-end encrypted sends (sanitizedContent is then ''). */
  e2ee?: Envelope;
};

/** Validate and sanitize a DM send body (content, attachments, sticker, reply id). */
export async function prepareDmSend(user: AuthUser, body: DmSendBody): Promise<{ error: DmReply } | { prepared: PreparedDmSend }> {
  const { sticker, replyTo } = body;
  let attachments = body.attachments;
  // End-to-end encrypted: only the opaque envelope + encrypted blobs; the
  // conversation / device checks run once the channel is known
  // (checkE2eeChannelSend).
  if (body.e2ee !== undefined) {
    const parsed = parseEncryptedBody(user.id, body);
    if (!parsed.ok) return { error: fail(parsed.status, parsed.error) };
    if (parsed.attachments.length > maxAttachmentsFor(user)) return { error: fail(400, 'Too many attachments') };
    const e2eeAttachments = await resolveAttachmentMetadata(parsed.attachments, { uploaderId: user.id });
    if (replyTo && !isValidObjectId(replyTo)) return { error: fail(400, 'Referenced message not found') };
    // Voice messages are sent as ordinary encrypted files (voice metadata
    // lives in the envelope); only @silent is honoured.
    const flags = sendFlags(body.flags, false) & MESSAGE_FLAGS.SUPPRESS_NOTIFICATIONS;
    return {
      prepared: {
        sanitizedContent: '',
        attachments: e2eeAttachments,
        replyTo,
        mentionRepliedUser: body.mentionRepliedUser,
        flags,
        silent: isSilentMessage(flags),
        e2ee: parsed.envelope,
      },
    };
  }
  // "@silent hello" sends "hello" without notifying anyone (Discord).
  const silentPrefix = parseSilentPrefix(body.content);
  const content = silentPrefix.content;
  const flags = sendFlags(body.flags, silentPrefix.silent);
  let sanitizedContent = content ? sanitizeMessageContent(content) : '';

  // Attachments must be our own uploads by this user (see attachmentPolicy),
  // within the sender's cap; name / type / size come from what was stored.
  const attachmentError = validateMessageAttachments(attachments, { cdnUrl: config.CDN_URL, userId: user.id, maxAttachments: maxAttachmentsFor(user) });
  if (attachmentError) return { error: fail(400, attachmentError) };
  attachments = await resolveAttachmentMetadata(attachments, { uploaderId: user.id });
  // A malformed reply id would otherwise make the uuid lookup throw (500).
  if (replyTo && !isValidObjectId(replyTo)) return { error: fail(400, 'Referenced message not found') };

  // Validate sticker if provided
  let stickerData: StickerData | undefined;
  if (sticker?.id) {
    const stickerDoc = await ServerSticker.findById(sticker.id);
    if (!stickerDoc || !stickerDoc.available) return { error: fail(400, 'Sticker not found') };
    // Only stickers of servers the sender is in (the picker's rule; a DM has
    // no "current server" exception).
    if (stickerDoc.serverId) {
      const stickerMember = await ServerMember.findOne({ serverId: stickerDoc.serverId, userId: user.id });
      if (!stickerMember) return { error: fail(403, 'You can only use stickers from servers you are in') };
    }
    let stickerServerName: string | undefined;
    if (stickerDoc.serverId) {
      const cacheKey = `server:name:${stickerDoc.serverId}`;
      const cached = await cache.get<string>(cacheKey);
      if (cached) {
        stickerServerName = cached;
      } else {
        const { Server } = await import('@/lib/models/Server');
        const stickerServer = await Server.findById(stickerDoc.serverId);
        stickerServerName = stickerServer?.name;
        if (stickerServerName) await cache.set(cacheKey, stickerServerName, 3600);
      }
    }
    stickerData = {
      id: stickerDoc.id,
      name: stickerDoc.name,
      imageUrl: stickerDoc.imageUrl,
      serverId: stickerDoc.serverId ?? undefined,
      serverName: stickerServerName,
    };
  }

  // Any text is validated (length, spam patterns), also next to a sticker or
  // attachments; whitespace-only text counts as none.
  if (sanitizedContent.trim()) {
    const validation = validateMessageContent(sanitizedContent);
    if (!validation.valid) return { error: fail(400, validation.error || 'Invalid message') };
  } else {
    sanitizedContent = '';
    if (!stickerData && (!attachments || attachments.length === 0)) {
      return { error: fail(400, 'Message content cannot be empty') };
    }
  }
  // Voice messages (IS_VOICE_MESSAGE): one audio file with duration + waveform.
  const voice = normalizeVoiceMessage({ requestedFlags: body.flags, content, hasSticker: !!stickerData, attachments: attachments || [] });
  if ('error' in voice) return { error: fail(400, voice.error) };

  // Normalize emoji format
  sanitizedContent = normalizeEmojiFormat(sanitizedContent);
  return {
    prepared: {
      sanitizedContent,
      stickerData,
      attachments: voice.attachments,
      replyTo,
      mentionRepliedUser: body.mentionRepliedUser,
      flags: flags | voice.flag,
      silent: isSilentMessage(flags),
    },
  };
}

/**
 * Duplicate-spam guard: block sending the same text many times in a row. Only
 * applies to plain text sends (attachments/stickers are exempt).
 */
export async function checkDmDuplicateSpam(channelId: string, userId: string, prepared: PreparedDmSend): Promise<DmReply | null> {
  const spamFingerprint = normalizeForSpamCheck(prepared.sanitizedContent);
  if (!spamFingerprint || prepared.attachments.length > 0 || prepared.stickerData) return null;
  const recent = await Message.find({
    channelId,
    authorId: userId,
    isDeleted: false,
    _limit: DUPLICATE_SPAM_THRESHOLD,
  });
  if (recent.length < DUPLICATE_SPAM_THRESHOLD) return null;
  const recentContents = await Promise.all(
    recent.map((m) => (m.content ? decryptFromStorage(m.content) : Promise.resolve('')))
  );
  const { isDuplicateSpam } = await import('@/lib/chat/duplicateSpam');
  const allDuplicate = isDuplicateSpam(
    spamFingerprint,
    recent.map((m, i) => ({ fingerprint: normalizeForSpamCheck(recentContents[i]), createdAt: m.createdAt })),
    DUPLICATE_SPAM_THRESHOLD,
  );
  return allDuplicate ? fail(429, 'Please stop sending the same message repeatedly.') : null;
}

/**
 * Store a validated DM message, bump the channel and return the client
 * payload. The caller publishes it and sends the unread signals.
 */
export async function persistDmMessage(
  user: AuthUser,
  channel: DmChannelRef,
  prepared: PreparedDmSend,
  encryptedContent: string,
  userServerIds: string[],
  /** A fixed id, for messages that must never be stored twice (serikaDm.ts). */
  messageId?: string,
) {
  const { sanitizedContent, stickerData, attachments, replyTo } = prepared;
  // The author's customization (server tag) only shapes the payload: it runs
  // alongside everything up to and including the insert (never rejects).
  const authorCustomizationPromise = resolveCustomization(user);
  // Parse custom emojis and look up the reply target concurrently — they're
  // independent, and each can cost a DB round-trip. Both are needed before the
  // insert (the reply id is only stored when its target exists).
  const [emojiResult, replyMsg] = await Promise.all([
    parseCustomEmojis(sanitizedContent, undefined, userServerIds),
    replyTo ? Message.findOne({ id: replyTo, channelId: channel.id, isDeleted: false }) : Promise.resolve(null),
  ]);

  // Store parsed emoji data for the message response
  const customEmojis = emojiResult.emojis.map(e => ({
    id: e.id,
    name: e.name,
    animated: e.animated,
    url: e.url,
  }));

  // Validate reply target if provided. The quoted message shown with the reply
  // (author, decrypted text, its emojis) is built alongside the insert; a
  // failed lookup leaves that part out instead of failing a stored message.
  const replyRef: string | undefined = replyTo && replyMsg ? replyTo : undefined;
  type ReferencedMessage = { id: string; content: string; author?: ReturnType<typeof referenceAuthor>; createdAt?: string; encrypted?: boolean; customEmojis?: ReturnType<typeof customEmojiPayload> };
  const referencedMessagePromise: Promise<ReferencedMessage | undefined> = replyRef && replyMsg
    ? (async () => {
      const [refAuthor, refDecrypted] = await Promise.all([
        replyMsg.authorId ? User.findById(replyMsg.authorId).catch(() => null) : Promise.resolve(null),
        replyMsg.content ? decryptFromStorage(replyMsg.content).catch(() => '') : Promise.resolve(''),
      ]);
      return {
        id: replyMsg.id,
        content: refDecrypted,
        customEmojis: await referencedCustomEmojis(refDecrypted).catch(() => undefined),
        author: referenceAuthor(refAuthor),
        createdAt: replyMsg.createdAt instanceof Date ? replyMsg.createdAt.toISOString() : (replyMsg.createdAt ?? undefined),
        ...(storedEnvelope(replyMsg.e2ee) ? { encrypted: true } : {}),
      };
    })()
    : Promise.resolve(undefined);

  // Mentioned users (highlight + Inbox), plus the replied-to author unless the
  // sender switched the reply ping off.
  const mentionedUserIds = withReplyMention(extractUserMentionIds(sanitizedContent), {
    repliedAuthorId: replyMsg?.authorId ?? null,
    senderId: user.id,
    mentionRepliedUser: prepared.mentionRepliedUser,
  }).filter((id) => isValidObjectId(id));

  const [message, referencedMessage, authorCustomization] = await Promise.all([
    Message.create({
      ...(messageId ? { id: messageId } : {}),
      channelId: channel.id,
      authorId: user.id,
      content: prepared.e2ee ? '' : encryptedContent,
      type: replyRef ? 'reply' : 'default',
      referencedMessageId: replyRef,
      sticker: stickerData,
      attachments,
      mentionedUserIds,
      flags: prepared.flags,
      ...(prepared.e2ee ? { e2ee: prepared.e2ee } : {}),
    }),
    referencedMessagePromise,
    authorCustomizationPromise,
  ]);

  // Update channel's last message — fire-and-forget so the sender's response
  // (and thus their optimistic-confirm) isn't blocked on this bookkeeping
  // write. Mirrors the server-channel send path.
  void Channel.updateById(channel.id, { lastMessageId: message.id, updatedAt: new Date() })
    .catch(() => { /* best-effort; next message retries the bump */ });

  const messageData = {
    id: message.id,
    content: sanitizedContent,
    authorId: user.id,
    author: {
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      avatar: user.avatar,
      status: getPublicPresenceStatus(user),
      customStatus: user.customStatus,
      isPremium: user.isPremium,
      badges: user.badges || [],
      isSystem: user.isSystem || false,
      isBot: Boolean(user.isBot),
      isVerified: Boolean(user.isVerified),
      customization: authorCustomization ?? null,
    },
    channelId: channel.id,
    createdAt: message.createdAt,
    attachments: message.attachments || undefined,
    customEmojis: customEmojis.length > 0 ? customEmojis : undefined,
    sticker: message.sticker || undefined,
    referencedMessageId: replyRef,
    referencedMessage,
    mentionedUserIds,
    flags: prepared.flags,
    ...(prepared.e2ee ? { e2ee: prepared.e2ee } : {}),
  };
  // MESSAGE_CREATE for the DM's bot recipients (none in an all-human DM).
  // Encrypted messages are serialized without their payload.
  void import('@/lib/services/gatewayEvents')
    .then(({ emitMessageCreate }) => emitMessageCreate({ id: message.id, channelId: channel.id, serverId: null }))
    .catch(() => {});
  return { message, messageData };
}

// Off the response path: DM lists, the sender's read marker and the
// recipient's unread signal.
// Realtime unread signal: fan out a dm_activity event through the activity
// stream (always connected via /api/users/@me/activity) so the recipient
// gets an instant unread badge even when they're viewing a server, not the
// DM list. The DM SSE stream only fires while the DM list is open — without
// this, DM unread badges don't appear until the user navigates to the DM list.
export function announceDmSend(send: {
  user: AuthUser;
  recipientId: string;
  channel: DmChannelRef;
  message: IMessage;
  prepared: PreparedDmSend;
  isMessageRequest: Promise<boolean> | boolean;
}): void {
  const { user, recipientId, channel, message, prepared } = send;
  void (async () => {
    try {
      const isMessageRequest = await send.isMessageRequest;

      // A message request doesn't bump the recipient's DM list (it lives in
      // Message Requests until accepted).
      emitDmListUpdate(
        isMessageRequest ? [user.id] : [user.id, recipientId],
        {
          type: 'dm:list:update',
          channelId: channel.id,
          recipientId: recipientId,
          message: {
            id: message.id,
            content: prepared.e2ee ? ENCRYPTED_PREVIEW : prepared.sanitizedContent.slice(0, 180),
            authorId: user.id,
            createdAt: message.createdAt,
            // Encrypted: the envelope, so DM lists can decrypt the preview on the device.
            ...(prepared.e2ee ? { encrypted: true, e2ee: prepared.e2ee } : {}),
          },
        }
      );

      const { fanoutToUsers, ackOwnMessage } = await import('@/lib/api/activity');
      const createdAtIso = message.createdAt instanceof Date ? message.createdAt.toISOString() : new Date(message.createdAt ?? Date.now()).toISOString();
      // Sending reads the DM up to your message, on all your devices.
      ackOwnMessage(user.id, channel.id, message.id, createdAtIso);
      if (isMessageRequest) {
        // No badge, sound or push for a request: just refresh the
        // recipient's Message Requests count.
        fanoutToUsers({ userIds: [recipientId] }, {
          type: 'message_request',
          channelId: channel.id,
          authorId: user.id,
          authorName: user.displayName || user.username,
          createdAt: createdAtIso,
        });
        return;
      }
      const { lookupMentionNames } = await import('@/lib/services/mentionNames');
      const mentionNames = await lookupMentionNames([prepared.sanitizedContent.slice(0, 120)]);
      fanoutToUsers(
        { userIds: [recipientId] },
        {
          type: 'dm_activity',
          channelId: channel.id,
          messageId: message.id,
          authorId: user.id,
          authorName: user.displayName || user.username,
          authorAvatar: user.avatar ?? null,
          // Short plaintext preview for the recipient's notification
          // (none for end-to-end encrypted messages: their envelope instead,
          // decrypted on the recipient's devices for the notification).
          preview: prepared.sanitizedContent.slice(0, 120),
          mentionNames,
          ...(prepared.e2ee ? { encrypted: true, e2ee: prepared.e2ee } : {}),
          hasAttachments: prepared.attachments.length > 0,
          hasSticker: Boolean(prepared.stickerData),
          createdAt: createdAtIso,
          ...(prepared.silent ? { silent: true } : {}),
        },
      );
    } catch { /* best-effort */ }
  })();
}

/**
 * Blocks + DM privacy for writes into an existing 1:1 DM (edits, reactions):
 * the same rule as a send (dmSendDenyReason) and as the generic
 * /channels/:dmChannelId routes (checkCanPostInChannel), so a block can't be
 * sidestepped by editing old messages or reacting. Group DMs have no
 * per-pair rule (members are managed by the group).
 */
async function dmWriteDenial(channel: DmChannelRef, user: AuthUser): Promise<DmReply | null> {
  if (channel.type !== 'dm') return null;
  const otherId = (channel.recipientIds || []).find((r) => !compareIds(r, user.id));
  if (!otherId) return null;
  const recipient = await User.findById(otherId);
  if (!recipient) return null;
  const reason = dmSendDenyReason(user, recipient, {
    recipientIsSystem: isSystemUser(recipient.id),
    sharedServerIds: await dmSharedServers(user, recipient),
  });
  return reason ? fail(403, reason) : null;
}

async function findLiveMessage(channelId: string, messageId: string) {
  return Message.findOne({ id: messageId, channelId, isDeleted: false });
}

/** Edit your own message in a DM conversation. */
export async function editDmMessage(channel: DmChannelRef, user: AuthUser, messageId: string, content: string, e2ee?: unknown): Promise<DmReply> {
  // Shared per-user bucket with the server-channel edit route.
  const editLimit = await checkRateLimit('messageEdit', user.id);
  if (!editLimit.success) return fail(429, 'You are editing too fast', { retryAfter: editLimit.retryAfter });
  const message = await findLiveMessage(channel.id, messageId);
  if (!message) return fail(404, 'Message not found');
  if (message.authorId !== user.id) return fail(403, 'You can only edit your own messages');
  if (message.type && message.type !== 'default' && message.type !== 'reply') return fail(400, 'This message cannot be edited');
  // A chat restriction covers edits too (post "hi", edit a scam link in).
  const restricted = await chatRestrictionDenial(user.id);
  if (restricted) return fail(403, String(restricted.body.error));
  // In a 1:1 DM, a block (or DM privacy) also stops rewriting old messages.
  const blocked = await dmWriteDenial(channel, user);
  if (blocked) return blocked;

  // End-to-end encrypted conversation: an edit is a whole new envelope.
  let envelope: Envelope | null = null;
  if (e2ee !== undefined) {
    const parsed = parseEncryptedBody(user.id, { e2ee, content });
    if (!parsed.ok) return fail(parsed.status, parsed.error);
    envelope = parsed.envelope;
  }
  const gate = await checkE2eeChannelSend(user.id, channel, envelope);
  if (gate) return fail(gate.status, gate.error);
  // Encryption was turned off since: an encrypted message can't get a plaintext edit
  // (clients would keep showing the encrypted version).
  if (!envelope && storedEnvelope(message.e2ee)) return fail(400, "Encrypted messages can't be edited while encryption is off");
  if (envelope) {
    const editedTimestamp = new Date();
    // Keep the replaced envelope: a report can still prove the version it saw.
    await archiveReplacedEnvelope(message.id, message.e2ee);
    await Message.updateById(message.id, { content: '', e2ee: envelope, edited: true, editedTimestamp });
    publishToDm(channel.id, { type: 'edit', messageId, content: '', e2ee: envelope, editedTimestamp });
    void import('@/lib/services/gatewayEvents').then(({ emitMessageUpdate }) => emitMessageUpdate({ id: message.id, channelId: channel.id, serverId: null })).catch(() => {});
    return ok();
  }

  let sanitizedEditContent = '';
  let editCustomEmojis: Awaited<ReturnType<typeof authorCustomEmojis>> | undefined;
  if (content) {
    const validation = validateMessageContent(content);
    if (!validation.valid) return fail(400, validation.error || 'Invalid message');
    sanitizedEditContent = normalizeEmojiFormat(sanitizeMessageContent(content));
    // Resolved like a send, so an emoji added by the edit renders right away.
    editCustomEmojis = await authorCustomEmojis(sanitizedEditContent, user.id).catch(() => []);
    message.content = await encryptForStorage(sanitizedEditContent);
    message.edited = true;
    message.editedTimestamp = new Date();
  }

  await Message.updateById(message.id, {
    content: message.content,
    edited: message.edited,
    editedTimestamp: message.editedTimestamp,
  });

  publishToDm(channel.id, {
    type: 'edit',
    messageId,
    content: sanitizedEditContent,
    ...(editCustomEmojis ? { customEmojis: editCustomEmojis } : {}),
    editedTimestamp: message.editedTimestamp,
  });
  void import('@/lib/services/gatewayEvents').then(({ emitMessageUpdate }) => emitMessageUpdate({ id: message.id, channelId: channel.id, serverId: null })).catch(() => {});
  return ok();
}

/** Hide link previews on your own message. */
export async function suppressDmEmbeds(channel: DmChannelRef, user: AuthUser, messageId: string): Promise<DmReply> {
  const message = await findLiveMessage(channel.id, messageId);
  if (!message) return fail(404, 'Message not found');
  if (message.authorId !== user.id) return fail(403, 'You can only suppress embeds on your own messages');
  await Message.updateById(message.id, { suppressEmbeds: true });
  publishToDm(channel.id, { type: 'suppress_embeds', messageId });
  void import('@/lib/services/gatewayEvents').then(({ emitMessageUpdate }) => emitMessageUpdate({ id: message.id, channelId: channel.id, serverId: null })).catch(() => {});
  return ok();
}

/** Delete your own message (soft delete) and fix up previews / unread state. */
export async function deleteDmMessage(channel: DmChannelRef, user: AuthUser, messageId: string): Promise<DmReply> {
  const message = await findLiveMessage(channel.id, messageId);
  if (!message) return fail(404, 'Message not found');
  if (message.authorId !== user.id) return fail(403, 'You can only delete your own messages');
  await softDeleteDmMessage(channel, message, user.id);
  return ok();
}

/**
 * Soft-deletes a DM / group DM message (encrypted or not) and sends the live
 * events: the delete, the DM-list preview pointer and the unread reset. The
 * caller has checked permission (author, or Trust & Safety staff acting on a
 * report via src/lib/services/messageReports.ts).
 */
export async function softDeleteDmMessage(
  channel: DmChannelRef,
  message: { id: string; createdAt?: Date | string | null },
  actorId: string,
): Promise<void> {
  const messageId = message.id;
  await Message.updateById(message.id, { isDeleted: true, deletedAt: new Date() });
  publishToDm(channel.id, { type: 'delete', messageId });
  void import('@/lib/services/gatewayEvents')
    .then(({ emitMessageDelete }) => emitMessageDelete({ id: messageId, channelId: channel.id, guildId: null }))
    .catch(() => {});

  // Newest remaining message: moves the DM-list preview pointer off the
  // deleted message (so its text never shows as the preview) and drives the
  // unread reset below.
  const [latest] = await Message.find({ channelId: channel.id, isDeleted: false, _limit: 1 });
  if (channel.lastMessageId && compareIds(channel.lastMessageId, message.id)) {
    // Conditional on the pointer still being the deleted message so a send
    // racing this delete isn't clobbered; updatedAt is left alone so the DM
    // doesn't jump to the top of the list.
    await db.update(schema.channels)
      .set({ lastMessageId: latest?.id ?? null })
      .where(and(eq(schema.channels.id, channel.id), eq(schema.channels.lastMessageId, message.id)))
      .catch((err) => console.error('Failed to move DM lastMessageId after delete:', err));
  }

  // Clear stale unread on the recipients' other devices if the deleted
  // message was the one that left this DM unread: broadcast the newest
  // remaining message time to every participant. Fire-and-forget.
  void (async () => {
    const lastMessageAt = latest?.createdAt
      ? (latest.createdAt instanceof Date ? latest.createdAt.toISOString() : String(latest.createdAt))
      : null;
    const { notifyUnreadReset } = await import('@/lib/api/activity');
    notifyUnreadReset({ userIds: channel.recipientIds?.length ? channel.recipientIds : [actorId] }, channel.id, lastMessageAt, [
      { id: message.id, at: message.createdAt ? new Date(message.createdAt).toISOString() : null },
    ]);
  })().catch(() => { /* best-effort */ });
}

/** Add your reaction to a message. */
export async function addDmReaction(channel: DmChannelRef, user: AuthUser, messageId: string, emoji: string): Promise<DmReply> {
  // Shared per-user bucket with the server-channel reaction route.
  const reactLimit = await checkRateLimit('reactionAdd', user.id);
  if (!reactLimit.success) return fail(429, 'You are reacting too fast', { retryAfter: reactLimit.retryAfter });
  if (!emoji) return fail(400, 'Missing emoji parameter');
  // One real emoji only. Starting a new custom-emoji reaction needs a server
  // the reactor is in; joining an existing one doesn't (Discord).
  const [message, checked] = await Promise.all([
    findLiveMessage(channel.id, messageId),
    checkReactionEmoji(emoji),
  ]);
  if (!message) return fail(404, 'Message not found');
  if (!checked.ok) return fail(checked.status, checked.error);
  const emojiData = checked.emoji;
  if (emojiData.id && !((message.reactions || []) as StoredReaction[]).some(matchReactionEmoji(emojiData))) {
    const own = await checkReactionEmoji(emoji, { userId: user.id });
    if (!own.ok) return fail(own.status, own.error);
  }
  // A chat restriction, a block or the recipient's DM privacy stop reactions
  // too (same as the /channels/:dmChannelId route).
  const restricted = await chatRestrictionDenial(user.id);
  if (restricted) return restricted;
  const blocked = await dmWriteDenial(channel, user);
  if (blocked) return blocked;

  // Row-locked so concurrent reactions can't overwrite each other. A new
  // distinct emoji past MAX_REACTION_EMOJIS is refused (no write).
  let alreadyReacted = false;
  let limitReached = false;
  const stored = await Message.mutateReactions<StoredReaction>(message.id, (current) => {
    alreadyReacted = current.find(matchReactionEmoji(emojiData))?.userIds?.some((id) => compareIds(id, user.id)) ?? false;
    const result = addReaction(
      current,
      matchReactionEmoji(emojiData),
      { name: emojiData.name, id: emojiData.id, animated: emojiData.animated, url: emojiData.url },
      user.id,
      compareIds,
    );
    limitReached = result.limitReached;
    return result.limitReached ? null : result.reactions;
  });
  if (!stored) return fail(404, 'Message not found');
  if (limitReached) return fail(400, MAX_REACTION_EMOJIS_ERROR);

  publishToDm(channel.id, { type: 'reaction_add', messageId, emoji, userId: user.id });
  if (!alreadyReacted) {
    void import('@/lib/services/gatewayEvents')
      .then(({ emitReactionAdd }) => emitReactionAdd({ channelId: channel.id, guildId: null, messageId: message.id, messageAuthorId: message.authorId, userId: user.id, emoji: emojiData }))
      .catch(() => {});
  }
  return ok();
}

/** Remove your reaction from a message. */
export async function removeDmReaction(channel: DmChannelRef, user: AuthUser, messageId: string, emoji: string): Promise<DmReply> {
  const message = await findLiveMessage(channel.id, messageId);
  if (!message) return fail(404, 'Message not found');
  if (!emoji) return fail(400, 'Missing emoji parameter');
  const emojiData = await getReactionEmoji(emoji);

  // Row-locked so concurrent reaction changes can't overwrite each other.
  const removeMatch = matchReactionEmoji({ name: emojiData?.name || emoji, id: emojiData?.id });
  let removed = false;
  await Message.mutateReactions<StoredReaction>(message.id, (current) => {
    const result = removeReaction(current, removeMatch, user.id, compareIds);
    removed = result.changed;
    return result.changed ? result.reactions : null;
  });

  publishToDm(channel.id, { type: 'reaction_remove', messageId, emoji, userId: user.id });
  if (removed) {
    void import('@/lib/services/gatewayEvents')
      .then(({ emitReactionRemove }) => emitReactionRemove({ channelId: channel.id, guildId: null, messageId: message.id, userId: user.id, emoji: emojiData ?? { name: emoji } }))
      .catch(() => {});
  }
  return ok();
}

/** The pinned messages of a DM conversation, newest first. */
export async function listDmPins(channelId: string) {
  const pinnedMsgs = await Message.find({ channelId, pinned: true, isDeleted: false, _limit: 50 });

  // Batch fetch authors
  const authorIds = [...new Set(pinnedMsgs.map(m => m.authorId).filter(Boolean))];
  const authors = authorIds.length > 0 ? await User.find({ id: { in: authorIds } }) : [];
  const authorMap = new Map(authors.map(a => [a.id, a]));

  // Batch-decrypt all pinned messages in parallel
  const decryptedContents = await Promise.all(
    pinnedMsgs.map((msg) => msg.content ? decryptFromStorage(msg.content) : Promise.resolve(''))
  );

  return pinnedMsgs.map((msg, idx: number) => {
    const author = msg.authorId ? authorMap.get(msg.authorId) : null;
    return {
      id: msg.id,
      content: decryptedContents[idx],
      authorId: msg.authorId,
      author: author ? {
        id: author.id,
        username: author.username,
        displayName: author.displayName || author.username,
        avatar: author.avatar,
      } : null,
      channelId: msg.channelId,
      createdAt: msg.createdAt,
      updatedAt: msg.updatedAt,
      pinned: true,
      attachments: msg.attachments || [],
      ...e2eeDtoFields(msg),
    };
  });
}

/**
 * Pin or unpin a message (anyone in the conversation may, like Discord).
 * With `user`: rate limited (dmPin), and in a 1:1 DM a block or the other
 * person's DM privacy stops it like a send (the pin shows up in their chat).
 */
export async function setDmPinned(channel: DmChannelRef, messageId: string, pinned: boolean, user?: AuthUser): Promise<DmReply> {
  if (user) {
    const limit = await checkRateLimit('dmPin', user.id);
    if (!limit.success) return fail(429, 'You are pinning too fast', { retryAfter: limit.retryAfter });
    const blocked = await dmWriteDenial(channel, user);
    if (blocked) return blocked;
  }
  const message = await findLiveMessage(channel.id, messageId);
  if (!message) return fail(404, 'Message not found');
  await Message.updateById(message.id, { pinned, pinnedAt: pinned ? new Date() : null });
  publishToDm(channel.id, { type: 'pin_update', messageId, pinned });
  void import('@/lib/services/botMessages').then((m) => m.notifyPinsChanged({ id: channel.id, serverId: null })).catch(() => {});
  return ok();
}

/** Open a DM message stream through Elysia (the raw fast path in server.ts is preferred). */
export function dmStreamResponse(channelKey: string, owner?: { userId: string }): Response {
  let controllerRef: ReadableStreamDefaultController | null = null;
  let pingInterval: NodeJS.Timeout | null = null;

  const stream = new ReadableStream({
    start(controller) {
      controllerRef = controller;
      if (owner) {
        dmStreamOwners.set(controller, {
          userId: owner.userId,
          close: () => {
            if (pingInterval) clearInterval(pingInterval);
            try { controller.close(); } catch { /* already closed */ }
          },
        });
      }
      if (!activeConnections.has(channelKey)) {
        activeConnections.set(channelKey, new Set());
      }
      activeConnections.get(channelKey)!.add(controller);

      // Send initial ping
      controller.enqueue(sseEncoder.encode('data: {"type":"connected"}\n\n'));

      // Keep-alive ping every 15 seconds
      pingInterval = setInterval(() => {
        try {
          controller.enqueue(sseEncoder.encode('data: {"type":"ping"}\n\n'));
        } catch {
          if (pingInterval) clearInterval(pingInterval);
          activeConnections.get(channelKey)?.delete(controller);
        }
      }, 15000);
    },
    cancel() {
      if (pingInterval) clearInterval(pingInterval);
      if (controllerRef) {
        const set = activeConnections.get(channelKey);
        if (set) {
          set.delete(controllerRef);
          if (set.size === 0) activeConnections.delete(channelKey);
        }
      }
    },
  });

  return new Response(stream, { headers: DM_SSE_HEADERS });
}

/** A one-event SSE response carrying an error (EventSource can't read bodies of failed requests). */
export function dmStreamError(error: string): Response {
  const errorStream = new ReadableStream({
    start(controller) {
      controller.enqueue(sseEncoder.encode(`data: ${JSON.stringify({ type: 'error', error })}\n\n`));
      controller.close();
    },
  });
  return new Response(errorStream, { headers: DM_SSE_HEADERS });
}

const DM_SSE_HEADERS = {
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-cache, no-store, must-revalidate',
  'Connection': 'keep-alive',
  'X-Accel-Buffering': 'no',
};

export const DM_SEND_BODY = t.Object({
  // May be '' (end-to-end encrypted messages carry their text in `e2ee`);
  // empty plaintext sends are rejected by prepareDmSend.
  content: t.Optional(t.String({ maxLength: 4000 })),
  sticker: t.Optional(t.Object({
    id: t.String(),
    name: t.String(),
    imageUrl: t.String(),
    serverId: t.Optional(t.String()),
    serverName: t.Optional(t.String()),
  })),
  attachments: t.Optional(t.Array(t.Object({
    id: t.String(),
    url: t.String(),
    filename: t.String(),
    contentType: t.String(),
    size: t.Optional(t.Number()),
    spoiler: t.Optional(t.Boolean()),
    // Voice messages (flags & IS_VOICE_MESSAGE): length + base64 waveform.
    durationSecs: t.Optional(t.Number()),
    waveform: t.Optional(t.String({ maxLength: 400 })),
  }))),
  replyTo: t.Optional(t.String()),
  mentionRepliedUser: t.Optional(t.Boolean()),
  flags: t.Optional(t.Number()),
  // End-to-end encrypted envelope (validated by lib/e2ee validateEnvelope).
  e2ee: t.Optional(t.Unknown()),
  // The key-set version the envelope was encrypted for (stale → 409, see checkE2eeKeysFresh).
  e2eeKeys: t.Optional(t.String({ maxLength: 64 })),
});

export const dmRoutes = new Elysia({ prefix: '/dms' })
  .onBeforeHandle(rejectInvalidObjectIdParams)
  // Get all DM channels for user
  .get('/', async ({ headers, cookie, set }) => {
    const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
    if (!user) {
      set.status = 401;
      return { error: authError || 'Unauthorized' };
    }

    // Fetch DM and group_dm channels (and the viewer's open message requests) in parallel
    const [dmChannels, groupDmChannels, openRequests] = await Promise.all([
      Channel.find({ type: 'dm', recipientId: user.id }),
      Channel.find({ type: 'group_dm', recipientId: user.id }),
      openRequestsFor(user.id),
    ]);
    // Message Requests (pending) and ignored requests live outside the DM list
    // until accepted — unless the two have become friends since.
    const requestByChannel = new Map(openRequests.map((r) => [normalizeId(r.channelId), r]));
    const friendSet = new Set(((user.friends || []) as string[]).map((f) => normalizeId(f)));
    const isHiddenForViewer = (c: { id: string; recipientIds?: string[] | null }) => {
      const req = requestByChannel.get(normalizeId(c.id));
      if (!req) return false;
      return isHiddenRequest(req.status, friendSet.has(normalizeId(req.requesterId)));
    };
    const messageRequestCount = openRequests.filter((r) => isPendingRequest(r.status, friendSet.has(normalizeId(r.requesterId)))).length;
    // Resolve duplicated 1:1 rows to the same channel the DM routes use, and
    // hide empty DMs from everyone but the user who opened them.
    const dmGroups = new Map<string, typeof dmChannels>();
    for (const c of dmChannels) {
      const r = c.recipientIds || [];
      const key = r.length === 2 ? dmPairKey(r[0], r[1]) : `solo:${c.id}`;
      const group = dmGroups.get(key);
      if (group) group.push(c); else dmGroups.set(key, [c]);
    }
    const canonicalDms = [...dmGroups.values()].map((group) => {
      const r = group[0].recipientIds || [];
      return r.length === 2 ? (pickDmChannel(group, r[0], r[1]) ?? group[0]) : group[0];
    });
    const channels = [...canonicalDms, ...groupDmChannels]
      .filter((c) => isDmListedFor(c, user.id) && !isHiddenForViewer(c))
      .sort((a, b) => new Date(b.updatedAt ?? 0).getTime() - new Date(a.updatedAt ?? 0).getTime());

    const allRecipientIds = [...new Set(
      channels.flatMap(c => (c.recipientIds || []).filter((id: string) => id !== user.id))
    )];
    const allLastMessageIds = channels.map(c => c.lastMessageId).filter(Boolean) as string[];

    // Recipients, last-message previews (+ decrypt) and unread counts depend
    // only on `channels`, so run the three chains concurrently. Deleted
    // messages are never used as a preview.
    const [allRecipients, lastMessageData, unreadCounts, ownWrapIds] = await Promise.all([
      allRecipientIds.length > 0 ? User.find({ id: { in: allRecipientIds } }) : Promise.resolve([] as Awaited<ReturnType<typeof User.find>>),
      (async () => {
        const msgs = allLastMessageIds.length > 0
          ? await Message.find({ id: { in: allLastMessageIds }, isDeleted: false })
          : [];
        const dec = await Promise.all(msgs.map(m => decryptFromStorage(m.content || '')));
        return {
          lastMessageMap: new Map(msgs.map(m => [m.id, m])),
          lastContentMap: new Map(msgs.map((m, i) => [m.id, dec[i]])),
        };
      })(),
      // Per-DM unread counts from the user's read markers in one grouped query.
      (async () => {
        const readRows = await ChannelReadState.findByUser(user.id).catch(() => []);
        const readMarkers = new Map<string, Date | null>(
          readRows.map((r: { channelId: string; lastReadAt: Date | string | null }) => [
            r.channelId,
            r.lastReadAt ? new Date(r.lastReadAt) : null,
          ]),
        );
        return Message.unreadCounts(
          channels.map((c) => ({ channelId: c.id, after: readMarkers.get(c.id) ?? null })),
          user.id,
        ).catch(() => ({} as Record<string, number>));
      })(),
      // Encrypted conversations: the viewer's own wrap entries (all their
      // devices, revoked ones included, + their backup key). Previews carry
      // only those, and the viewer's device decrypts them.
      channels.some((c) => c.e2ee === true)
        ? devicesOf([user.id], { includeRevoked: true })
          .then((rows) => new Set([backupRecipientId(user.id), ...rows.map((d) => d.id)]))
          .catch(() => new Set([backupRecipientId(user.id)]))
        : Promise.resolve(new Set<string>()),
    ]);
    const recipientMap = new Map(allRecipients.map(r => [r.id, r]));
    const { lastMessageMap, lastContentMap } = lastMessageData;

    // Populate recipient info, deduplicating by recipient to avoid showing same user twice
    const seenRecipientIds = new Set<string>();
    const channelsWithRecipients = (
      channels.map((channel) => {
          const recipientIds = (channel.recipientIds || []).filter(
            (id: string) => id !== user.id
          );
          const recipients = recipientIds.map((id: string) => recipientMap.get(id)).filter(Boolean) as typeof allRecipients;

          let lastMessage = null;
          if (channel.lastMessageId) {
            try {
              const msg = lastMessageMap.get(channel.lastMessageId);
              if (msg) {
                const decryptedContent = lastContentMap.get(msg.id) || '';
                let displayContent = decryptedContent;
                if (msg.e2ee) {
                  // End-to-end encrypted (or the "encryption on" notice): the
                  // server can't preview it.
                  const notice = e2eeNoticeKind(msg.e2ee);
                  displayContent = notice === 'enabled'
                    ? 'End-to-end encryption turned on'
                    : notice === 'disabled' ? 'End-to-end encryption turned off' : ENCRYPTED_PREVIEW;
                } else if (msg.type === 'call') {
                  displayContent = callPreviewText(parseCallData(msg.call), user.id);
                } else if (isGroupDmEventType(msg.type)) {
                  const nameOf = (id: string | null | undefined) => {
                    if (!id) return null;
                    if (compareIds(id, user.id)) return user.displayName || user.username;
                    const u = recipientMap.get(id);
                    return u ? (u.displayName || u.username) : null;
                  };
                  displayContent = groupEventPreview(
                    msg.type,
                    nameOf(msg.authorId) || 'Someone',
                    nameOf((msg.mentionedUserIds || [])[0]),
                    decryptedContent,
                  );
                } else if (msg.type === 'poll_result') {
                  const result = parsePollResult(msg.poll);
                  displayContent = result ? `Poll ended: ${result.question}` : 'Poll ended';
                } else if (!displayContent && msg.poll) {
                  const poll = parseStoredPoll(msg.poll);
                  displayContent = poll ? pollPreviewText(poll.question) : 'Sent a poll';
                } else if (!displayContent && msg.messageSnapshot) {
                  displayContent = 'Forwarded a message';
                } else if (!displayContent) {
                  if (msg.attachments && (msg.attachments as unknown[]).length > 0) {
                    displayContent = 'Sent an attachment';
                  } else if (msg.sticker) {
                    displayContent = 'Sent a sticker';
                  }
                }
                const envelope = storedEnvelope(msg.e2ee);
                const previewEnvelope = envelope ? envelopeForRecipients(envelope, ownWrapIds) : null;
                lastMessage = {
                  id: msg.id,
                  content: displayContent,
                  authorId: msg.authorId,
                  createdAt: msg.createdAt,
                  ...(msg.type === 'call' ? { type: 'call' as const } : {}),
                  ...(envelope ? { encrypted: true } : {}),
                  ...(previewEnvelope ? { e2ee: previewEnvelope } : {}),
                };
              }
            } catch (err) {
              console.error('Failed to populate lastMessage:', err);
            }
          }

          return {
            id: channel.id,
            type: channel.type,
            ...(channel.type === 'group_dm'
              ? {
                  name: channel.name || null,
                  icon: (channel as { icon?: string | null }).icon ?? null,
                  ownerId: channel.ownerId || (channel.recipientIds || [])[0] || null,
                }
              : {}),
            recipients: recipients.map((r) => ({
              id: r.id,
              username: r.username,
              displayName: r.displayName,
              avatar: r.avatar,
              status: getPublicPresenceStatus(r),
              customStatus: r.customStatus,
              isPremium: r.isPremium,
              isSystem: r.isSystem || false,
              isBot: Boolean(r.isBot),
              isVerified: Boolean(r.isVerified),
              customization: withoutServerTag(r.customization || null),
            })),
            lastMessageId: channel.lastMessageId,
            lastMessage,
            updatedAt: channel.updatedAt,
            unreadCount: unreadCounts[channel.id] || 0,
            ...conversationE2eeFlags(channel),
            _recipientKey: recipientIds.sort().join(','),
          };
        })
    ).filter((ch) => {
      // For DMs: deduplicate by the other participant's ID (keep the first/most-recent)
      if (ch.type === 'dm') {
        if (seenRecipientIds.has(ch._recipientKey)) return false;
        seenRecipientIds.add(ch._recipientKey);
      }
      return true;
    }).map(({ _recipientKey: _rk, ...rest }) => rest);

    // Names for mention markup in the last-message previews.
    const { lookupMentionNames } = await import('@/lib/services/mentionNames');
    const mentionNames = await lookupMentionNames(channelsWithRecipients.map((c) => c.lastMessage?.content ?? null), { viewerId: user.id });

    return { channels: channelsWithRecipients, mentionNames, messageRequestCount };
  })
  // Message Requests: DMs from people you aren't friends with, held out of the
  // DM list (no badge, no notification) until you accept or reply.
  .get('/requests', async ({ headers, cookie, set }) => {
    const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
    if (!user) {
      set.status = 401;
      return { error: authError || 'Unauthorized' };
    }
    const friendSet = new Set(((user.friends || []) as string[]).map((f) => normalizeId(f)));
    const blocked = new Set(((user.blockedUsers || []) as string[]).map((b) => normalizeId(b)));
    const rows = (await openRequestsFor(user.id)).filter(
      (r) => isPendingRequest(r.status, friendSet.has(normalizeId(r.requesterId))) && !blocked.has(normalizeId(r.requesterId)),
    );
    if (rows.length === 0) return { requests: [] };
    const channels = await Channel.find({ id: { in: rows.map((r) => r.channelId) } });
    const channelMap = new Map(channels.map((c) => [normalizeId(c.id), c]));
    const requesters = await User.find({ id: { in: [...new Set(rows.map((r) => r.requesterId))] } });
    const requesterMap = new Map(requesters.map((u) => [normalizeId(u.id), u]));
    const lastIds = channels.map((c) => c.lastMessageId).filter(Boolean) as string[];
    const lastMsgs = lastIds.length > 0 ? await Message.find({ id: { in: lastIds }, isDeleted: false }) : [];
    const lastMap = new Map(lastMsgs.map((m) => [m.id, m]));
    const requests = (await Promise.all(rows.map(async (r) => {
      const channel = channelMap.get(normalizeId(r.channelId));
      const u = requesterMap.get(normalizeId(r.requesterId));
      if (!channel || !u) return null;
      const last = channel.lastMessageId ? lastMap.get(channel.lastMessageId) : undefined;
      let preview = '';
      if (last) {
        preview = last.e2ee ? ENCRYPTED_PREVIEW : ((await decryptFromStorage(last.content || '')) || '');
        if (!preview && Array.isArray(last.attachments) && (last.attachments as unknown[]).length > 0) preview = 'Sent an attachment';
      }
      return {
        channelId: channel.id,
        createdAt: r.createdAt,
        updatedAt: channel.updatedAt ?? r.updatedAt,
        user: {
          id: u.id,
          username: u.username,
          displayName: u.displayName,
          avatar: u.avatar,
          status: getPublicPresenceStatus(u),
          customization: withoutServerTag(u.customization || null),
        },
        lastMessage: last ? { id: last.id, content: preview.slice(0, 180), authorId: last.authorId, createdAt: last.createdAt } : null,
      };
    }))).filter(Boolean);
    requests.sort((a, b) => new Date(b!.updatedAt ?? 0).getTime() - new Date(a!.updatedAt ?? 0).getTime());
    return { requests };
  })
  .post('/requests/:channelId/:action', async ({ headers, cookie, params, set }) => {
    const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
    if (!user) {
      set.status = 401;
      return { error: authError || 'Unauthorized' };
    }
    if (!isValidObjectId(params.channelId)) {
      set.status = 400;
      return { error: 'Invalid channel ID' };
    }
    const rl = await checkRateLimit('messageRequest', user.id);
    if (!rl.success) {
      set.status = 429;
      return { error: 'Too many requests', retryAfter: rl.retryAfter };
    }
    const status = params.action === 'accept' ? 'accepted' : 'ignored';
    const ok = await resolveRequest(user.id, params.channelId, status);
    if (!ok) {
      set.status = 404;
      return { error: 'Message request not found' };
    }
    // Every open session refreshes its requests count; accepting also makes
    // the DM appear in the list.
    const { fanoutToUsers } = await import('@/lib/api/activity');
    void fanoutToUsers({ userIds: [user.id] }, { type: 'message_request', channelId: params.channelId, resolved: status });
    if (status === 'accepted') emitDmListUpdate([user.id], { type: 'dm:list:update', channelId: params.channelId });
    return { success: true, status };
  }, {
    params: t.Object({
      channelId: t.String(),
      action: t.Union([t.Literal('accept'), t.Literal('ignore')]),
    }),
  })
  // SSE stream for DM list updates
  .get('/stream', async ({ headers, cookie }) => {
    const sseHeaders = {
      'Content-Type': 'text/event-stream',
      // no-transform: proxies/CDNs must not compress or buffer the stream.
      'Cache-Control': 'no-cache, no-store, must-revalidate, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    };

    const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
    if (!user) {
      const errorStream = new ReadableStream({
        start(controller) {
          controller.enqueue(sseEncoder.encode(`data: ${JSON.stringify({ type: 'error', error: authError || 'Unauthorized' })}\n\n`));
          controller.close();
        },
      });
      return new Response(errorStream, { headers: sseHeaders });
    }

    let controllerRef: ReadableStreamDefaultController | null = null;
    let pingInterval: NodeJS.Timeout | null = null;
    const userKey = user.id;

    const stream = new ReadableStream({
      start(controller) {
        controllerRef = controller;
        if (!activeDmListConnections.has(userKey)) {
          activeDmListConnections.set(userKey, new Set());
        }
        activeDmListConnections.get(userKey)!.add(controller);
        controller.enqueue(sseEncoder.encode('data: {"type":"connected"}\n\n'));
        pingInterval = setInterval(() => {
          try {
            controller.enqueue(sseEncoder.encode('data: {"type":"ping"}\n\n'));
          } catch {
            if (pingInterval) clearInterval(pingInterval);
            const set = activeDmListConnections.get(userKey);
            if (set) {
              set.delete(controller);
              if (set.size === 0) activeDmListConnections.delete(userKey);
            }
          }
          // 15s like the other streams: clients treat ~45s of silence as a
          // dead stream (mobile resume, NAT timeout) and reconnect.
        }, 15000);
      },
      cancel() {
        if (pingInterval) clearInterval(pingInterval);
        if (controllerRef) {
          const set = activeDmListConnections.get(userKey);
          if (set) {
            set.delete(controllerRef);
            // Drop the user's entry entirely once their last DM-list stream
            // closes — otherwise the map keeps one empty Set per user forever.
            if (set.size === 0) activeDmListConnections.delete(userKey);
          }
        }
      },
    });

    return new Response(stream, { headers: sseHeaders });
  })
  // Get messages for a DM with specific recipient
  .get('/:recipientId/messages', async ({ headers, cookie, params, query, set }) => {
    const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
    if (!user) {
      set.status = 401;
      return { error: authError || 'Unauthorized' };
    }

    if (!params.recipientId) {
      set.status = 400;
      return { error: 'Invalid recipient ID' };
    }

    const cursorId = (query.before || query.after || query.around) as string | undefined;

    // Recipient, existing channel and the cursor message are independent
    // lookups (the cursor only depends on query params) — run them together.
    const [recipient, existingChannel, cursorMsg] = await Promise.all([
      User.findById(params.recipientId),
      findDMChannel(user.id, params.recipientId),
      cursorId && isValidObjectId(cursorId) ? Message.findById(cursorId) : Promise.resolve(null),
    ]);
    if (!recipient) {
      set.status = 404;
      return { error: 'User not found' };
    }

    // An existing channel (e.g. created by the broadcast system or before a
    // privacy change) can always be read. A new one is only created when the
    // sender would be allowed to start the DM (no block, privacy allows).
    let channel = existingChannel;
    if (!channel) {
      const recipientIsSystem = Boolean(recipient.isSystem) || isSystemUser(recipient.id);
      if (!canStartDm(user, recipient, recipientIsSystem, await dmSharedServers(user, recipient))) {
        set.status = 403;
        return { error: 'You cannot message this user' };
      }
      channel = await getOrCreateDMChannel(user.id, params.recipientId);
    }

    const [messages, e2eeKeys] = await Promise.all([
      loadDmMessagesPage(channel.id, query, cursorMsg, user.id),
      pageKeySet(channel, user.id, query),
    ]);
    return {
      messages,
      channelId: channel.id,
      ...conversationE2eeFlags(channel),
      ...(e2eeKeys ? { e2eeKeys } : {}),
    };
  }, {
    params: t.Object({
      recipientId: t.String(),
    }),
  })
  // Send message in DM
  .post('/:recipientId/messages', async ({ headers, cookie, params, body, request, set }) => {
    const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
    if (!user) {
      set.status = 401;
      return { error: authError || 'Unauthorized' };
    }

    if (!params.recipientId) {
      set.status = 400;
      return { error: 'Invalid recipient ID' };
    }

    // Every read the send needs before its insert is independent of the
    // others: start them all now (one concurrent round instead of six
    // sequential ones) and apply the verdicts below in their usual order, so
    // the responses don't change. Nothing is written before the checks pass.
    // Encrypted sends need two of them: the sender's device and the key-set
    // version of the two members (cached, see memberKeysVersion).
    const recipientId = params.recipientId;
    const ip = getClientIP(request);
    const preparedPromise = startEarly(prepareDmSend(user, body));
    const preparedSend = (r: Awaited<typeof preparedPromise>) => ('prepared' in r ? r.prepared : null);
    const recipientPromise = startEarly(User.findById(recipientId));
    const sharedServersPromise = startEarly(recipientPromise.then((r) => (r ? dmSharedServers(user, r) : undefined)));
    // The existing DM only (read-only); a first message creates it once every check passed.
    const existingChannelPromise = startEarly(findDMChannel(user.id, recipientId));
    const senderDevicePromise = startEarly(preparedPromise.then((r) => senderDeviceLookup(user.id, preparedSend(r)?.e2ee)));
    const pairMembers = [user.id, recipientId].map(canonicalUserId);
    const pairKeysGatePromise = startEarly(preparedPromise.then((r) => (
      preparedSend(r)?.e2ee ? checkE2eeKeysFresh({ recipientIds: pairMembers }, body.e2eeKeys) : null
    )));
    const spamInExistingPromise = startEarly(Promise.all([existingChannelPromise, preparedPromise]).then(([ch, r]) => {
      const p = preparedSend(r);
      return ch && p ? checkDmDuplicateSpam(ch.id, user.id, p) : null;
    }));
    // The user's servers for emoji validation, only when the message has a
    // custom-emoji token (most don't).
    const membershipsPromise = startEarly(preparedPromise.then((r) => {
      const p = preparedSend(r);
      return p && mayContainCustomEmoji(p.sanitizedContent)
        ? ServerMember.find({ userId: user.id })
        : ([] as Array<{ serverId: string }>);
    }));

    // Rate limit, Trust & Safety chat restriction (e.g. after a scam-image
    // strike) and the recipient lookup.
    const [rateLimit, restricted, recipient] = await Promise.all([
      checkRateLimit('message', `${user.id}:${ip}`),
      chatRestrictionDenial(user.id),
      recipientPromise,
    ]);
    if (!rateLimit.success) {
      set.status = 429;
      return { error: 'Too many messages', retryAfter: rateLimit.retryAfter };
    }
    if (restricted) {
      set.status = restricted.status;
      return restricted.body;
    }

    // Check if recipient exists
    if (!recipient) {
      set.status = 404;
      return { error: 'User not found' };
    }

    // Blocks + DM privacy (skipped for system users). Shared with the generic
    // /channels/:dmChannelId routes so neither path can bypass it.
    const dmDenied = dmSendDenyReason(user, recipient, {
      recipientIsSystem: isSystemUser(recipient.id),
      sharedServerIds: await sharedServersPromise,
    });
    if (dmDenied) {
      set.status = 403;
      return { error: dmDenied };
    }

    const preparedResult = await preparedPromise;
    if ('error' in preparedResult) {
      set.status = preparedResult.error.status;
      return preparedResult.error.body;
    }
    const prepared = preparedResult.prepared;
    const { sanitizedContent, stickerData, attachments } = prepared;

    const [userServerMemberships, existingChannel, encryptedContent] = await Promise.all([
      membershipsPromise,
      existingChannelPromise,
      encryptForStorage(sanitizedContent),
    ]);
    const channel = existingChannel ?? await getOrCreateDMChannel(user.id, recipientId);
    const userServerIds = userServerMemberships.map((m) => m.serverId);

    // End-to-end encryption: plaintext into an encrypted DM (or an envelope
    // into a plain one) is refused; envelopes must come from a live device and
    // name the members' current key set. Verdicts applied in this order. The
    // early key-set check is used when the DM's members are the pair it
    // checked (a 1:1 DM always is).
    const [e2eeGate, keysGate, spam] = await Promise.all([
      checkE2eeChannelSend(user.id, channel, prepared.e2ee, senderDevicePromise),
      prepared.e2ee
        ? (sameMemberSet(channel.recipientIds, pairMembers) ? pairKeysGatePromise : checkE2eeKeysFresh(channel, body.e2eeKeys))
        : Promise.resolve(null),
      existingChannel ? spamInExistingPromise : checkDmDuplicateSpam(channel.id, user.id, prepared),
    ]);
    if (e2eeGate) {
      set.status = e2eeGate.status;
      return { error: e2eeGate.error, ...(e2eeGate.code ? { code: e2eeGate.code } : {}) };
    }
    if (keysGate) {
      set.status = keysGate.status;
      return { error: keysGate.error, code: keysGate.code };
    }

    if (spam) {
      set.status = spam.status;
      return spam.body;
    }

    // Bot (application) slash command in a DM with a bot: dispatch the interaction
    // to that bot and DON'T persist the raw "/command" text. The bot's response
    // (or an ephemeral reply) arrives over the DM SSE stream. Only plain-text
    // sends can be commands (no attachments/sticker).
    const { content } = body;
    if (
      recipient.isBot &&
      !prepared.e2ee &&
      content && content.trim().startsWith('/') &&
      attachments.length === 0 && !stickerData
    ) {
      const { dispatchSlashCommand } = await import('@/lib/services/interactions');
      const consumed = await dispatchSlashCommand({
        content: content.trim(),
        channelId: channel.id,
        serverId: null,
        author: { id: user.id, username: user.username ?? undefined, displayName: user.displayName ?? undefined },
        restrictToBotId: recipient.id,
      }).catch(() => false);
      if (consumed) {
        // Signals the client to drop its optimistic message without rendering it.
        return { interaction: true };
      }
    }

    // Message Requests: decided alongside the write (it doesn't depend on it)
    // and off the response path: only the DM-list bump and the recipient's
    // signals below need it (recordDmSend handles its own errors; the catch
    // only keeps a rejection from going unhandled).
    const isMessageRequestPromise = recordDmSend(channel.id, user, recipient).catch(() => false);
    const { message, messageData } = await persistDmMessage(user, channel, prepared, encryptedContent, userServerIds);

    // Deliver everywhere: local SSE + cross-instance Redis fan-out (non-blocking).
    publishToDm(channel.id, { type: 'message', message: messageData });

    announceDmSend({ user, recipientId: params.recipientId, channel, message, prepared, isMessageRequest: isMessageRequestPromise });

    return messageData;
  }, {
    params: t.Object({
      recipientId: t.String(),
    }),
    body: DM_SEND_BODY,
  })
  // SSE stream for real-time messages
  .get('/:recipientId/stream', async ({ headers, cookie, params }) => {
    const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
    if (!user) return dmStreamError(authError || 'Unauthorized');
    if (!params.recipientId) return dmStreamError('Invalid recipient ID');

    // Reuse the DM channel; only create one when the user may start the DM.
    const opened = await openDMChannelForViewer(user, params.recipientId);
    if (!opened.channel) return dmStreamError(opened.error);
    return dmStreamResponse(opened.channel.id);
  }, {
    params: t.Object({
      recipientId: t.String(),
    }),
  })
  // Typing indicator
  .post('/:recipientId/typing', async ({ headers, cookie, params, set }) => {
    const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
    if (!user) {
      set.status = 401;
      return { error: authError || 'Unauthorized' };
    }

    if (!params.recipientId) {
      set.status = 400;
      return { error: 'Invalid recipient ID' };
    }

    // Typing never creates a channel and is dropped silently when there is no
    // conversation yet, either side has blocked the other, or it's spammed.
    const typingLimit = await checkRateLimit('typing', user.id);
    if (!typingLimit.success) return { success: true };
    const [channel, recipient] = await Promise.all([
      findDMChannel(user.id, params.recipientId),
      User.findById(params.recipientId),
    ]);
    if (!channel || !recipient || isDmBlocked(user, recipient)) {
      return { success: true };
    }
    // "Show when I'm typing" off: accepted, but nobody is told.
    if (!typingIndicatorsEnabled(user.settings)) return { success: true };

    // Set typing in Redis
    void cache.setTyping(channel.id, user.id).catch(() => {});

    // Publish typing event (local + cross-instance).
    publishToDm(channel.id, {
      type: 'typing',
      userId: user.id,
      username: user.username,
    });

    emitDmListUpdate(
      [user.id, params.recipientId],
      {
        type: 'typing',
        channelId: channel.id,
        userId: user.id,
        username: user.username,
      }
    );
    // TYPING_START for a bot on the other end (DIRECT_MESSAGE_TYPING).
    void import('@/lib/services/gatewayEvents')
      .then(({ emitTypingStart }) => emitTypingStart({ channelId: channel.id, guildId: null, userId: user.id }))
      .catch(() => {});

    return { success: true };
  }, {
    params: t.Object({
      recipientId: t.String(),
    }),
  })
  // Edit DM message
  .patch('/:recipientId/messages/:messageId', async ({ headers, cookie, params, body, set }) => {
    const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
    if (!user) {
      set.status = 401;
      return { error: authError || 'Unauthorized' };
    }
    const channel = await findDMChannel(user.id, params.recipientId);
    if (!channel) {
      set.status = 404;
      return { error: 'Message not found' };
    }
    const reply = await editDmMessage(channel, user, params.messageId, body.content, body.e2ee);
    set.status = reply.status;
    return reply.body;
  }, {
    params: t.Object({
      recipientId: t.String(),
      messageId: t.String(),
    }),
    body: t.Object({
      content: t.String({ maxLength: 4000 }),
      // End-to-end encrypted edit (content must then be '').
      e2ee: t.Optional(t.Unknown()),
    }),
  })
  // Suppress embeds on DM message
  .post('/:recipientId/messages/:messageId/suppress-embeds', async ({ headers, cookie, params, set }) => {
    const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
    if (!user) {
      set.status = 401;
      return { error: authError || 'Unauthorized' };
    }
    const channel = await findDMChannel(user.id, params.recipientId);
    if (!channel) {
      set.status = 404;
      return { error: 'Message not found' };
    }
    const reply = await suppressDmEmbeds(channel, user, params.messageId);
    set.status = reply.status;
    return reply.body;
  }, {
    params: t.Object({
      recipientId: t.String(),
      messageId: t.String(),
    }),
  })
  // Delete DM message
  .delete('/:recipientId/messages/:messageId', async ({ headers, cookie, params, set }) => {
    const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
    if (!user) {
      set.status = 401;
      return { error: authError || 'Unauthorized' };
    }
    const channel = await findDMChannel(user.id, params.recipientId);
    if (!channel) {
      set.status = 404;
      return { error: 'Message not found' };
    }
    const reply = await deleteDmMessage(channel, user, params.messageId);
    set.status = reply.status;
    return reply.body;
  }, {
    params: t.Object({
      recipientId: t.String(),
      messageId: t.String(),
    }),
  })
  // Add reaction to DM message
  .put('/:recipientId/messages/:messageId/reactions', async ({ headers, cookie, params, query, set }) => {
    const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
    if (!user) {
      set.status = 401;
      return { error: authError || 'Unauthorized' };
    }
    const channel = await findDMChannel(user.id, params.recipientId);
    if (!channel) {
      set.status = 404;
      return { error: 'Message not found' };
    }
    const reply = await addDmReaction(channel, user, params.messageId, typeof query.emoji === 'string' ? query.emoji : '');
    set.status = reply.status;
    return reply.body;
  }, {
    params: t.Object({
      recipientId: t.String(),
      messageId: t.String(),
    }),
    query: t.Object({
      emoji: t.String(),
    }),
  })
  // Remove reaction from DM message
  .delete('/:recipientId/messages/:messageId/reactions', async ({ headers, cookie, params, query, set }) => {
    const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
    if (!user) {
      set.status = 401;
      return { error: authError || 'Unauthorized' };
    }
    const channel = await findDMChannel(user.id, params.recipientId);
    if (!channel) {
      set.status = 404;
      return { error: 'Message not found' };
    }
    const reply = await removeDmReaction(channel, user, params.messageId, typeof query.emoji === 'string' ? query.emoji : '');
    set.status = reply.status;
    return reply.body;
  }, {
    params: t.Object({
      recipientId: t.String(),
      messageId: t.String(),
    }),
    query: t.Object({
      emoji: t.String(),
    }),
  })
  // Get pinned DM messages
  .get('/:recipientId/pins', async ({ headers, cookie, params, set }) => {
    const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
    if (!user) {
      set.status = 401;
      return { error: authError || 'Unauthorized' };
    }
    const channel = await findDMChannel(user.id, params.recipientId);
    if (!channel) return { messages: [] };
    return { messages: await listDmPins(channel.id) };
  }, {
    params: t.Object({
      recipientId: t.String(),
    }),
  })
  // Pin a DM message
  .put('/:recipientId/messages/:messageId/pin', async ({ headers, cookie, params, set }) => {
    const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
    if (!user) {
      set.status = 401;
      return { error: authError || 'Unauthorized' };
    }
    const channel = await findDMChannel(user.id, params.recipientId);
    if (!channel) {
      set.status = 404;
      return { error: 'Message not found' };
    }
    const reply = await setDmPinned(channel, params.messageId, true, user);
    set.status = reply.status;
    return reply.body;
  }, {
    params: t.Object({
      recipientId: t.String(),
      messageId: t.String(),
    }),
  })
  // Unpin a DM message
  .delete('/:recipientId/messages/:messageId/pin', async ({ headers, cookie, params, set }) => {
    const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
    if (!user) {
      set.status = 401;
      return { error: authError || 'Unauthorized' };
    }
    const channel = await findDMChannel(user.id, params.recipientId);
    if (!channel) {
      set.status = 404;
      return { error: 'Message not found' };
    }
    const reply = await setDmPinned(channel, params.messageId, false, user);
    set.status = reply.status;
    return reply.body;
  }, {
    params: t.Object({
      recipientId: t.String(),
      messageId: t.String(),
    }),
  });
