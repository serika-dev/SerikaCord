/**
 * Crash-safe persistence for the last visited channel per server.
 *
 * A renderer / WebView crash (e.g. WebKitWebProcess SIGABRT on Linux) dies
 * without firing `pagehide`, `beforeunload`, or React effect cleanups. If we
 * write `sc:last_channel:<serverId>` immediately on navigation, reopening the
 * server jumps straight back into the crashing channel and hardlocks the user
 * in a crash loop.
 *
 * Instead:
 * 1. Opening a channel records a short-lived in-flight attempt key
 *    (`sc:channel_attempt:<serverId>`).
 * 2. Only once the channel stays alive for `CHANNEL_SETTLE_MS` do we clear the
 *    attempt and persist `sc:last_channel:<serverId>`. Clean navigation or tab
 *    close also clears the attempt so normal quick switches never false-trigger.
 * 3. If the renderer crashed before settling, the next visit to the server
 *    sees the unsettled attempt, purges a matching `sc:last_channel:<serverId>`,
 *    and falls back to another navigable channel in the server.
 */

export const LAST_CHANNEL_PREFIX = "sc:last_channel:";
export const CHANNEL_ATTEMPT_PREFIX = "sc:channel_attempt:";

/** How long a channel must stay alive before it is trusted as the reopen target. */
export const CHANNEL_SETTLE_MS = 4_000;

/** Ignore stale attempt markers older than 24 hours. */
export const CRASH_ATTEMPT_TTL_MS = 24 * 60 * 60 * 1000;

export type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

interface StoredAttempt {
  channelId: string;
  ts: number;
}

function getDefaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function lastKey(serverId: string): string {
  return `${LAST_CHANNEL_PREFIX}${serverId}`;
}

function attemptKey(serverId: string): string {
  return `${CHANNEL_ATTEMPT_PREFIX}${serverId}`;
}

/** Record that the client is currently trying to open `channelId`. */
export function markChannelAttempt(
  serverId: string,
  channelId: string,
  storage: StorageLike | null = getDefaultStorage(),
  now: number = Date.now(),
): void {
  if (!storage || !serverId || !channelId) return;
  try {
    const payload: StoredAttempt = { channelId, ts: now };
    storage.setItem(attemptKey(serverId), JSON.stringify(payload));
  } catch {
    /* storage unavailable or full */
  }
}

/**
 * Clear an in-flight channel attempt (called once the channel settles or on
 * clean exit). When `channelId` is given, only clears if it matches the stored
 * attempt so another tab's attempt isn't clobbered.
 */
export function clearChannelAttempt(
  serverId: string,
  channelId?: string,
  storage: StorageLike | null = getDefaultStorage(),
): void {
  if (!storage || !serverId) return;
  const key = attemptKey(serverId);
  try {
    if (!channelId) {
      storage.removeItem(key);
      return;
    }
    const raw = storage.getItem(key);
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as Partial<StoredAttempt>;
      if (!parsed || typeof parsed.channelId !== "string" || parsed.channelId === channelId) {
        storage.removeItem(key);
      }
    } catch {
      storage.removeItem(key);
    }
  } catch {
    /* storage unavailable */
  }
}

/**
 * Return the channel ID that failed to settle before a previous crash, if any.
 * Expired or malformed markers are cleaned up and treated as `null`.
 */
export function getCrashedChannelId(
  serverId: string,
  storage: StorageLike | null = getDefaultStorage(),
  now: number = Date.now(),
): string | null {
  if (!storage || !serverId) return null;
  const key = attemptKey(serverId);
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredAttempt>;
    if (
      !parsed ||
      typeof parsed.channelId !== "string" ||
      !parsed.channelId ||
      typeof parsed.ts !== "number" ||
      !Number.isFinite(parsed.ts)
    ) {
      storage.removeItem(key);
      return null;
    }
    const age = now - parsed.ts;
    if (age > CRASH_ATTEMPT_TTL_MS || age < -60_000) {
      storage.removeItem(key);
      return null;
    }
    return parsed.channelId;
  } catch {
    try {
      storage.removeItem(key);
    } catch {
      /* ignore */
    }
    return null;
  }
}

/** Persist a settled channel as the last visited channel for `serverId`. */
export function saveLastChannel(
  serverId: string,
  channelId: string,
  storage: StorageLike | null = getDefaultStorage(),
): void {
  if (!storage || !serverId || !channelId) return;
  try {
    storage.setItem(lastKey(serverId), channelId);
  } catch {
    /* storage unavailable or full */
  }
}

/**
 * Return the remembered channel for `serverId`, unless it matches an unsettled
 * crash attempt (in which case the poisoned entry is removed and `null` is
 * returned so the caller falls back to a safe channel).
 */
export function getSafeLastChannelId(
  serverId: string,
  storage: StorageLike | null = getDefaultStorage(),
  now: number = Date.now(),
): string | null {
  if (!storage || !serverId) return null;
  try {
    const last = storage.getItem(lastKey(serverId));
    if (!last) return null;
    const crashed = getCrashedChannelId(serverId, storage, now);
    if (crashed && last === crashed) {
      storage.removeItem(lastKey(serverId));
      return null;
    }
    return last;
  } catch {
    return null;
  }
}

export interface ChannelCandidate {
  id?: string;
  type?: string;
}

function isNavigableChannel(c: ChannelCandidate): boolean {
  return Boolean(c.id) && (c.type === "text" || c.type === "announcement");
}

/**
 * Pick the initial channel to open when landing on `/channels/<serverId>`.
 * Prefers the last healthy channel, skips any channel that crashed before
 * settling, and returns `channel: null` if the only navigable channel just
 * crashed (breaking single-channel crash loops too).
 */
export function pickInitialChannel<T extends ChannelCandidate>(
  serverId: string,
  channels: readonly T[],
  storage: StorageLike | null = getDefaultStorage(),
  now: number = Date.now(),
): { channel: T | null; skippedCrashedId: string | null } {
  const crashedId = getCrashedChannelId(serverId, storage, now);
  const safeLastId = getSafeLastChannelId(serverId, storage, now);

  if (safeLastId) {
    const remembered = channels.find((c) => c.id === safeLastId && isNavigableChannel(c));
    if (remembered) {
      return { channel: remembered, skippedCrashedId: null };
    }
  }

  const safeText = channels.find((c) => Boolean(c.id) && c.type === "text" && c.id !== crashedId);
  if (safeText) {
    return { channel: safeText, skippedCrashedId: crashedId };
  }

  const safeAnnouncement = channels.find(
    (c) => Boolean(c.id) && c.type === "announcement" && c.id !== crashedId,
  );
  if (safeAnnouncement) {
    return { channel: safeAnnouncement, skippedCrashedId: crashedId };
  }

  return { channel: null, skippedCrashedId: crashedId };
}
