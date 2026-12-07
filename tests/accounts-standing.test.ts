import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import {
  DEFAULT_STANDING_URL,
  FACTS_MIN,
  SERIKACORD_CATEGORY_RULES,
  STANDING_RULES,
  accountsBanReason,
  accountsSuspends,
  appealDeadline,
  banChangeFromAccounts,
  factsForReport,
  isRetryableStatus,
  isRetryableResponse,
  isStandingRuleId,
  isWithinAppealWindow,
  legacyBanChange,
  normalizeBanSource,
  normalizeFacts,
  parseStandingView,
  resolveRuleId,
  retryDelayMs,
  ruleLabel,
  shouldApplyVersion,
  strikeRef,
  suspensionRef,
  suspensionRefPrefix,
} from "@/lib/safety/accountsStanding";
import { signStandingPayload, verifyStandingSignature } from "@/lib/safety/standingSignature";
import { STRIKE_CATEGORIES } from "@/lib/safety/standing";

const NOW = Date.parse("2026-12-07T12:00:00Z");

describe("appeal window (DSA Art. 20: six months)", () => {
  test("open until six calendar months after the decision", () => {
    const decided = new Date("2026-06-07T12:00:00Z");
    expect(appealDeadline(decided).toISOString()).toBe("2026-12-07T12:00:00.000Z");
    expect(isWithinAppealWindow(decided, NOW)).toBe(true);
    expect(isWithinAppealWindow(decided, NOW + 1)).toBe(false);
    expect(isWithinAppealWindow(new Date("2026-11-01T00:00:00Z"), NOW)).toBe(true);
    expect(isWithinAppealWindow(new Date("2025-01-01T00:00:00Z"), NOW)).toBe(false);
  });

  test("an unknown start (legacy ban) never shuts the person out", () => {
    expect(isWithinAppealWindow(null, NOW)).toBe(true);
    expect(isWithinAppealWindow(undefined, NOW)).toBe(true);
    expect(isWithinAppealWindow("not a date", NOW)).toBe(true);
  });
});

describe("rule mapping", () => {
  test("every strike category maps to a catalogue rule, as accounts maps them", () => {
    for (const c of STRIKE_CATEGORIES) expect(isStandingRuleId(SERIKACORD_CATEGORY_RULES[c])).toBe(true);
    expect(SERIKACORD_CATEGORY_RULES).toEqual({
      scam: "law_fraud",
      csam: "law_csam",
      spam: "terms_spam",
      harassment: "terms_hate_harassment",
      hate: "terms_hate_harassment",
      impersonation: "terms_impersonation",
      nsfw: "terms_labelling",
      other: "terms_other",
    });
  });

  test("staff's rule wins; unknown ids fall back to the category, then terms_other", () => {
    expect(resolveRuleId("terms_spam", "csam")).toBe("terms_spam");
    expect(resolveRuleId("made_up", "csam")).toBe("law_csam");
    expect(resolveRuleId(undefined, "scam")).toBe("law_fraud");
    expect(resolveRuleId(null, null)).toBe("terms_other");
    expect(resolveRuleId("", "toString")).toBe("terms_other");
  });

  test("labels and catalogue", () => {
    expect(new Set(STANDING_RULES.map((r) => r.id)).size).toBe(STANDING_RULES.length);
    expect(ruleLabel("law_csam")).toBe("Child sexual abuse material");
    expect(ruleLabel("nope")).toBeNull();
    expect(ruleLabel(null)).toBeNull();
  });

  test("facts sent to accounts are always long enough", () => {
    expect(factsForReport("Posted the same invite link 40 times", "Spam", "strike")).toBe("Posted the same invite link 40 times");
    expect(factsForReport(null, "Sending phishing links in DMs", "strike")).toBe("Sending phishing links in DMs");
    const padded = factsForReport("", "Spam", "restriction");
    expect(padded.length).toBeGreaterThanOrEqual(FACTS_MIN);
    expect(padded).toContain("Spam");
    expect(normalizeFacts("  a\r\n\n\n\nb  ")).toBe("a\n\nb");
    expect(normalizeFacts("   ")).toBeNull();
    expect(normalizeFacts(42)).toBeNull();
  });

  test("product refs are stable", () => {
    expect(strikeRef("ABC")).toBe("strike:abc");
    const at = new Date(1_700_000_000_000);
    expect(suspensionRef("U-1", at)).toBe("suspension:u-1:1700000000000");
    expect(suspensionRef("U-1", at).startsWith(suspensionRefPrefix("U-1"))).toBe(true);
  });
});

describe("webhook signature", () => {
  const key = "serikacord-test-key-0123456789";
  const body = JSON.stringify({ type: "standing.changed", accountsUserId: "6620f0c2a1b2c3d4e5f60718", version: 8 });
  const t = Math.floor(NOW / 1000);

  test("accepts accounts' format (HMAC-SHA256 over \"<t>.<raw body>\")", () => {
    const mac = createHmac("sha256", key).update(`${t}.${body}`).digest("hex");
    expect(verifyStandingSignature(key, body, `t=${t},v1=${mac}`, NOW)).toBe(true);
    expect(verifyStandingSignature(key, body, signStandingPayload(key, body, t), NOW)).toBe(true);
  });

  test("rejects a changed body, another key, a bad header or an old timestamp", () => {
    const header = signStandingPayload(key, body, t);
    expect(verifyStandingSignature(key, body + " ", header, NOW)).toBe(false);
    expect(verifyStandingSignature("another-key-0123456789", body, header, NOW)).toBe(false);
    expect(verifyStandingSignature(key, body, null, NOW)).toBe(false);
    expect(verifyStandingSignature(key, body, "garbage", NOW)).toBe(false);
    expect(verifyStandingSignature(key, body, `t=${t},v1=zz`, NOW)).toBe(false);
    expect(verifyStandingSignature("", body, header, NOW)).toBe(false);
    expect(verifyStandingSignature(key, body, signStandingPayload(key, body, t - 301), NOW)).toBe(false);
    expect(verifyStandingSignature(key, body, signStandingPayload(key, body, t + 301), NOW)).toBe(false);
    expect(verifyStandingSignature(key, body, signStandingPayload(key, body, t - 299), NOW)).toBe(true);
  });
});

describe("ban_source", () => {
  test("accounts bans an unbanned user and lifts only its own bans", () => {
    expect(banChangeFromAccounts({ isBanned: false, banSource: null }, true)).toBe("ban");
    expect(banChangeFromAccounts({ isBanned: true, banSource: "serikacord" }, true)).toBe("none");
    expect(banChangeFromAccounts({ isBanned: true, banSource: "accounts" }, false)).toBe("lift");
    expect(banChangeFromAccounts({ isBanned: true, banSource: "serikacord" }, false)).toBe("none");
    expect(banChangeFromAccounts({ isBanned: true, banSource: null }, false)).toBe("none");
    expect(banChangeFromAccounts({ isBanned: false, banSource: null }, false)).toBe("none");
  });

  test("legacy isBanned: omitted changes nothing, false never clears a SerikaCord ban", () => {
    expect(legacyBanChange({ isBanned: true, banSource: "serikacord" }, undefined, null)).toBeNull();
    expect(legacyBanChange({ isBanned: true, banSource: null }, false, null)).toBeNull();
    expect(legacyBanChange({ isBanned: true, banSource: "serikacord" }, false, null)).toBeNull();
    expect(legacyBanChange({ isBanned: true, banSource: "accounts" }, false, null)).toEqual({ isBanned: false, banReason: null, banSource: null });
    expect(legacyBanChange(null, true, " Chargeback ")).toEqual({ isBanned: true, banReason: "Chargeback", banSource: "accounts" });
    expect(legacyBanChange({ isBanned: false, banSource: null }, true, null)?.banSource).toBe("accounts");
  });

  test("normalizes unknown sources to legacy (null)", () => {
    expect(normalizeBanSource("accounts")).toBe("accounts");
    expect(normalizeBanSource("serikacord")).toBe("serikacord");
    expect(normalizeBanSource("other")).toBeNull();
    expect(normalizeBanSource(undefined)).toBeNull();
  });
});

describe("standing from accounts", () => {
  const view = {
    level: "suspended",
    version: 7,
    activeStrikes: 5,
    maxStrikes: 5,
    suspended: { global: true, thisProduct: false, reason: "Reached 5 strikes", until: null, caseUrl: null },
    restrictions: [{ type: "chat", scope: "serika-dev", until: "2026-12-08T12:00:00.000Z" }],
    standingUrl: "https://accounts.serika.dev/standing",
  };

  test("parses the view and falls back safely", () => {
    const parsed = parseStandingView(view)!;
    expect(parsed.version).toBe(7);
    expect(parsed.suspended.global).toBe(true);
    expect(parsed.restrictions).toHaveLength(1);
    expect(parseStandingView(null)).toBeNull();
    const odd = parseStandingView({ level: "weird", standingUrl: "javascript:alert(1)", suspended: { global: "yes" } })!;
    expect(odd.level).toBe("all_good");
    expect(odd.standingUrl).toBe(DEFAULT_STANDING_URL);
    expect(odd.suspended.global).toBe(false);
  });

  test("suspension state honours `until`", () => {
    const parsed = parseStandingView(view)!;
    expect(accountsSuspends(parsed, NOW)).toBe(true);
    expect(accountsSuspends({ suspended: { ...parsed.suspended, until: "2026-12-01T00:00:00Z" } }, NOW)).toBe(false);
    expect(accountsSuspends({ suspended: { ...parsed.suspended, global: false, thisProduct: true, until: "2027-01-01T00:00:00Z" } }, NOW)).toBe(true);
    expect(accountsSuspends({ suspended: { ...parsed.suspended, global: false } }, NOW)).toBe(false);
    expect(accountsSuspends(null, NOW)).toBe(false);
    expect(accountsBanReason(parsed)).toBe("Reached 5 strikes");
    expect(accountsBanReason({ suspended: { ...parsed.suspended, reason: null } })).toBe("Your Serika account is suspended");
  });

  test("older versions are ignored", () => {
    expect(shouldApplyVersion(null, 1)).toBe(true);
    expect(shouldApplyVersion(5, 5)).toBe(true);
    expect(shouldApplyVersion(5, 6)).toBe(true);
    expect(shouldApplyVersion(5, 4)).toBe(false);
  });

  test("outbox retries transient failures with backoff", () => {
    expect(isRetryableStatus(0)).toBe(true);
    expect(isRetryableStatus(503)).toBe(true);
    expect(isRetryableStatus(429)).toBe(true);
    expect(isRetryableStatus(400)).toBe(false);
    expect(isRetryableStatus(403)).toBe(false);
    expect(retryDelayMs(1)).toBe(30_000);
    expect(retryDelayMs(2)).toBe(60_000);
    expect(retryDelayMs(30)).toBe(6 * 3600_000);
  });

  test("a key accounts doesn't know yet, or a build without the routes, is retried", () => {
    expect(isRetryableResponse(401)).toBe(true);
    expect(isRetryableResponse(404)).toBe(true);
    expect(isRetryableResponse(404, "user_not_found")).toBe(false);
    expect(isRetryableResponse(404, "not_found")).toBe(false);
    expect(isRetryableResponse(400, "invalid_action")).toBe(false);
    expect(isRetryableResponse(403, "forbidden")).toBe(false);
  });
});
