import { describe, expect, test } from "bun:test";
import { API_GRACE_MS, API_IGNORED_LIMITS, API_WARN_AT, isApiSubject, SUSPENDED_BODY, SUPPORT_EMAIL, WaitBook } from "@/lib/security/apiSuspension";

describe("ignoring rate limits", () => {
  test("being refused once costs nothing, and neither does what was already on its way", () => {
    const book = new WaitBook();
    expect(book.refused("a", 5_000, 0)).toBe(false);
    expect(book.refused("a", 4_900, 100)).toBe(false);
    expect(book.refused("a", 4_500, API_GRACE_MS)).toBe(false);
  });

  test("sending more during the wait counts, until the wait is over", () => {
    const book = new WaitBook();
    book.refused("a", 5_000, 0);
    expect(book.refused("a", 4_000, 1_000)).toBe(true);
    expect(book.refused("a", 10, 4_990)).toBe(true);
    // Waited, went over the limit again: a new wait starts.
    expect(book.refused("a", 5_000, 5_000)).toBe(false);
    expect(book.refused("a", 4_000, 6_000)).toBe(true);
  });

  test("a bot that waits every time is never counted", () => {
    const book = new WaitBook();
    for (let t = 0; t < 600_000; t += 5_000) expect(book.refused("a", 5_000, t)).toBe(false);
  });

  test("each bucket has its own wait", () => {
    const book = new WaitBook();
    book.refused("a", 5_000, 0);
    expect(book.refused("b", 5_000, 2_000)).toBe(false);
  });

  test("the warning comes well before the suspension, which names support", () => {
    expect(API_WARN_AT).toBeLessThan(API_IGNORED_LIMITS.apiIgnored.points / 2);
    expect(SUSPENDED_BODY.message).toContain(SUPPORT_EMAIL);
  });

  test("subjects from staff requests are checked", () => {
    const id = "11111111-1111-4111-8111-111111111111";
    for (const ok of [`user:${id}`, `webhook:${id}`, `grant:${id}:${id}`]) expect(isApiSubject(ok)).toBe(true);
    for (const bad of [id, `user:${id}:${id}`, `grant:${id}`, "user:", null, 3]) expect(isApiSubject(bad)).toBe(false);
  });
});
