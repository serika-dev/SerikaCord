import { describe, expect, test } from "bun:test";
import {
  CHANNEL_ATTEMPT_PREFIX,
  CRASH_ATTEMPT_TTL_MS,
  LAST_CHANNEL_PREFIX,
  clearChannelAttempt,
  getCrashedChannelId,
  getSafeLastChannelId,
  markChannelAttempt,
  pickInitialChannel,
  saveLastChannel,
  type StorageLike,
} from "@/lib/chat/lastChannel";

function createMemoryStorage(initial: Record<string, string> = {}): StorageLike & {
  dump(): Record<string, string>;
} {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
    removeItem(key: string) {
      map.delete(key);
    },
    dump() {
      return Object.fromEntries(map.entries());
    },
  };
}

describe("crash-safe last channel persistence", () => {
  const serverId = "srv-1";
  const now = 1_700_000_000_000;
  const channels = [
    { id: "ch-cat", type: "category" },
    { id: "ch-general", type: "text" },
    { id: "ch-offtopic", type: "text" },
    { id: "ch-news", type: "announcement" },
  ];

  test("returns the last settled channel when no crash occurred", () => {
    const storage = createMemoryStorage();
    markChannelAttempt(serverId, "ch-offtopic", storage, now);
    clearChannelAttempt(serverId, "ch-offtopic", storage);
    saveLastChannel(serverId, "ch-offtopic", storage);

    expect(getCrashedChannelId(serverId, storage, now)).toBeNull();
    expect(getSafeLastChannelId(serverId, storage, now)).toBe("ch-offtopic");
    expect(pickInitialChannel(serverId, channels, storage, now)).toEqual({
      channel: channels[2],
      skippedCrashedId: null,
    });
  });

  test("preserves the previous healthy channel when a new channel crashes before settling", () => {
    const storage = createMemoryStorage();
    saveLastChannel(serverId, "ch-general", storage);

    // User opens #off-topic; renderer crashes before timer or pagehide runs.
    markChannelAttempt(serverId, "ch-offtopic", storage, now);

    expect(getCrashedChannelId(serverId, storage, now + 5_000)).toBe("ch-offtopic");
    expect(getSafeLastChannelId(serverId, storage, now + 5_000)).toBe("ch-general");
    expect(pickInitialChannel(serverId, channels, storage, now + 5_000)).toEqual({
      channel: channels[1],
      skippedCrashedId: null,
    });
  });

  test("breaks a crash loop when the remembered last channel itself crashed", () => {
    // Simulates a user who was already stuck with sc:last_channel pointing at #off-topic.
    const storage = createMemoryStorage({
      [`${LAST_CHANNEL_PREFIX}${serverId}`]: "ch-offtopic",
    });

    markChannelAttempt(serverId, "ch-offtopic", storage, now);

    // ServerSidebar calls getSafeLastChannelId: purges the poisoned last_channel and returns null.
    expect(getSafeLastChannelId(serverId, storage, now + 3_000)).toBeNull();
    expect(storage.getItem(`${LAST_CHANNEL_PREFIX}${serverId}`)).toBeNull();

    // ServerPage falls back to #general instead of looping back into #off-topic.
    expect(pickInitialChannel(serverId, channels, storage, now + 3_000)).toEqual({
      channel: channels[1],
      skippedCrashedId: "ch-offtopic",
    });
  });

  test("skips the first text channel if that is the channel that crashed", () => {
    const storage = createMemoryStorage({
      [`${LAST_CHANNEL_PREFIX}${serverId}`]: "ch-general",
    });
    markChannelAttempt(serverId, "ch-general", storage, now);

    expect(pickInitialChannel(serverId, channels, storage, now + 2_000)).toEqual({
      channel: channels[2],
      skippedCrashedId: "ch-general",
    });
  });

  test("falls back to an announcement channel when the only text channel crashed", () => {
    const storage = createMemoryStorage();
    markChannelAttempt(serverId, "ch-general", storage, now);
    const smallServer = [
      { id: "ch-general", type: "text" },
      { id: "ch-news", type: "announcement" },
    ];

    expect(pickInitialChannel(serverId, smallServer, storage, now + 1_000)).toEqual({
      channel: smallServer[1],
      skippedCrashedId: "ch-general",
    });
  });

  test("does not auto-redirect into the sole navigable channel after it crashes", () => {
    const storage = createMemoryStorage({
      [`${LAST_CHANNEL_PREFIX}${serverId}`]: "ch-only",
    });
    markChannelAttempt(serverId, "ch-only", storage, now);
    const singleChannelServer = [{ id: "ch-only", type: "text" }];

    expect(pickInitialChannel(serverId, singleChannelServer, storage, now + 1_000)).toEqual({
      channel: null,
      skippedCrashedId: "ch-only",
    });
  });

  test("clearChannelAttempt only removes matching channel attempts", () => {
    const storage = createMemoryStorage();
    markChannelAttempt(serverId, "ch-offtopic", storage, now);

    clearChannelAttempt(serverId, "ch-general", storage);
    expect(getCrashedChannelId(serverId, storage, now + 1_000)).toBe("ch-offtopic");

    clearChannelAttempt(serverId, "ch-offtopic", storage);
    expect(getCrashedChannelId(serverId, storage, now + 1_000)).toBeNull();
  });

  test("cleans up expired and malformed attempt entries", () => {
    const storage = createMemoryStorage({
      [`${CHANNEL_ATTEMPT_PREFIX}${serverId}`]: "{not-json",
    });
    expect(getCrashedChannelId(serverId, storage, now)).toBeNull();
    expect(storage.getItem(`${CHANNEL_ATTEMPT_PREFIX}${serverId}`)).toBeNull();

    markChannelAttempt(serverId, "ch-offtopic", storage, now);
    expect(
      getCrashedChannelId(serverId, storage, now + CRASH_ATTEMPT_TTL_MS + 1),
    ).toBeNull();
    expect(storage.getItem(`${CHANNEL_ATTEMPT_PREFIX}${serverId}`)).toBeNull();
  });
});
