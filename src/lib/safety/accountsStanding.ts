// Serika-wide account standing, as pure rules. Serika Accounts keeps one
// standing per person for every Serika product; SerikaCord reports its
// account-level actions (strikes, restrictions, suspensions, appeal states)
// and reads the standing back (webhook + verify). Contract:
// serika-accounts docs/STANDING_API.md. Service: src/lib/services/accountsStanding.ts.
//
// No db / redis / fetch / node:crypto here: shared by the server, the staff UI
// and unit tests (tests/accounts-standing.test.ts).
import type { RestrictionType, StrikeCategory } from '@/lib/safety/standing';

export const SERIKACORD_PRODUCT_ID = 'serikacord';
export const DEFAULT_STANDING_URL = 'https://accounts.serika.dev/standing';
/** DSA Art. 20(1): appeals stay open for six months after the decision. */
export const APPEAL_WINDOW_MONTHS = 6;
export const FACTS_MIN = 10;
export const FACTS_MAX = 4000;

/** Accounts' rule catalogue (GET /internal/standing/rules), ids and English labels. */
export const STANDING_RULES = [
  { id: 'law_csam', ground: 'law', label: 'Child sexual abuse material' },
  { id: 'law_ncii', ground: 'law', label: 'Non-consensual intimate imagery, including sexual deepfakes' },
  { id: 'law_copyright', ground: 'law', label: 'Copyright or related-rights infringement' },
  { id: 'law_terrorism', ground: 'law', label: 'Terrorist content' },
  { id: 'law_hate', ground: 'law', label: 'Illegal hate speech or incitement to violence' },
  { id: 'law_privacy', ground: 'law', label: 'Unlawful publication of personal data (doxxing)' },
  { id: 'law_fraud', ground: 'law', label: 'Fraud, scams or phishing' },
  { id: 'law_impersonation', ground: 'law', label: 'Unlawful impersonation or identity fraud' },
  { id: 'law_other', ground: 'law', label: 'Other illegal content (the law is named in the facts)' },
  { id: 'terms_minors', ground: 'terms', label: 'Sexual content involving minors or characters presented as minors' },
  { id: 'terms_real_people', ground: 'terms', label: 'Sexual or deceptive content of a real person without consent' },
  { id: 'terms_impersonation', ground: 'terms', label: 'Impersonating a person, an organisation or Serika' },
  { id: 'terms_hate_harassment', ground: 'terms', label: 'Hate, harassment, threats or doxxing' },
  { id: 'terms_self_harm', ground: 'terms', label: 'Encouraging self-harm, or instructions for seriously dangerous acts' },
  { id: 'terms_spam', ground: 'terms', label: 'Scams, spam, fake engagement or unapproved advertising' },
  { id: 'terms_labelling', ground: 'terms', label: 'Missing NSFW label, or a misleading title, avatar or description' },
  { id: 'terms_ai_marks', ground: 'terms', label: 'Removing AI marks, or passing off AI media as real' },
  { id: 'terms_rights', ground: 'terms', label: "Using other people's work, 3D models or voices without permission" },
  { id: 'terms_circumvention', ground: 'terms', label: 'Getting around age gates, limits, safety systems or a ban' },
  { id: 'terms_referral_abuse', ground: 'terms', label: 'Referral abuse: self-referrals, fake accounts or misleading promotion' },
  { id: 'terms_unfounded_notices', ground: 'terms', label: 'Often sending clearly unfounded notices' },
  { id: 'terms_payment_abuse', ground: 'terms', label: 'Chargebacks, payment fraud or abuse of paid features' },
  { id: 'terms_other', ground: 'terms', label: 'Other breach of the Terms or Community Guidelines' },
] as const;

export type StandingRuleId = (typeof STANDING_RULES)[number]['id'];

/** SerikaCord strike category → default rule (accounts rules.ts SERIKACORD_CATEGORY_RULES). */
export const SERIKACORD_CATEGORY_RULES: Record<StrikeCategory, StandingRuleId> = {
  scam: 'law_fraud',
  csam: 'law_csam',
  spam: 'terms_spam',
  harassment: 'terms_hate_harassment',
  hate: 'terms_hate_harassment',
  impersonation: 'terms_impersonation',
  nsfw: 'terms_labelling',
  other: 'terms_other',
};

/** SerikaCord restriction type → accounts restriction type. */
export const ACCOUNTS_RESTRICTION_TYPE: Record<RestrictionType, 'chat'> = { chat: 'chat' };

const RULE_IDS = new Set<string>(STANDING_RULES.map((r) => r.id));

export function isStandingRuleId(value: unknown): value is StandingRuleId {
  return typeof value === 'string' && RULE_IDS.has(value);
}

/** The rule staff picked when it is in the catalogue, else the category's default, else terms_other. */
export function resolveRuleId(ruleId: unknown, category?: string | null): StandingRuleId {
  if (isStandingRuleId(ruleId)) return ruleId;
  if (category && Object.prototype.hasOwnProperty.call(SERIKACORD_CATEGORY_RULES, category)) {
    return SERIKACORD_CATEGORY_RULES[category as StrikeCategory];
  }
  return 'terms_other';
}

/** English label of a rule (system DMs), or null for an unknown id. */
export function ruleLabel(ruleId: string | null | undefined): string | null {
  if (!ruleId) return null;
  return STANDING_RULES.find((r) => r.id === ruleId)?.label ?? null;
}

/** Staff-entered facts: trimmed, blank lines collapsed, capped; null when empty. */
export function normalizeFacts(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, FACTS_MAX);
  return text.length > 0 ? text : null;
}

/**
 * The facts sent to accounts (DSA Art. 17(3)(b), at least FACTS_MIN chars):
 * what staff wrote, else the reason, padded with where it was decided when
 * that is still too short.
 */
export function factsForReport(facts: string | null | undefined, reason: string, kind: 'strike' | 'restriction' | 'suspension'): string {
  const base = (facts && facts.trim()) || reason.trim();
  if (base.length >= FACTS_MIN) return base.slice(0, FACTS_MAX);
  const what = kind === 'strike' ? 'Strike' : kind === 'restriction' ? 'Chat restriction' : 'Suspension';
  return `${what} on SerikaCord${base ? `: ${base}` : ''}. Decided by SerikaCord Trust & Safety.`.slice(0, FACTS_MAX);
}

// ─── Appeal window ────────────────────────────────────────────────────────────

/** Last moment an appeal can be filed for a decision taken at `from` (same calendar rule as accounts). */
export function appealDeadline(from: Date | string): Date {
  const d = new Date(from);
  d.setMonth(d.getMonth() + APPEAL_WINDOW_MONTHS);
  return d;
}

export function isWithinAppealWindow(from: Date | string | null | undefined, now = Date.now()): boolean {
  if (!from) return true; // unknown start (legacy ban without a date): never shut someone out
  const deadline = appealDeadline(from).getTime();
  return Number.isFinite(deadline) ? now <= deadline : true;
}

// ─── Product references (idempotency keys) ────────────────────────────────────

export const strikeRef = (strikeId: string) => `strike:${strikeId.toLowerCase()}`;
export const restrictionRef = (restrictionId: string) => `restriction:${restrictionId.toLowerCase()}`;
export const suspensionRef = (userId: string, at: Date) => `suspension:${userId.toLowerCase()}:${at.getTime()}`;
export const suspensionRefPrefix = (userId: string) => `suspension:${userId.toLowerCase()}:`;

// ─── Standing read back from accounts ─────────────────────────────────────────

export interface CachedStanding {
  level: 'all_good' | 'limited' | 'very_limited' | 'at_risk' | 'suspended';
  version: number;
  activeStrikes: number;
  maxStrikes: number;
  suspended: { global: boolean; thisProduct: boolean; reason: string | null; until: string | null; caseUrl: string | null };
  restrictions: Array<{ type: string; scope: string; until: string | null }>;
  standingUrl: string;
}

const LEVELS = new Set(['all_good', 'limited', 'very_limited', 'at_risk', 'suspended']);

const str = (v: unknown, max = 1000): string | null => (typeof v === 'string' && v ? v.slice(0, max) : null);
const num = (v: unknown, fallback: number): number => (typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : fallback);

/** Validates the `standing` view accounts sends (verify, get-user, webhook); null when unusable. */
export function parseStandingView(value: unknown): CachedStanding | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  const s = (v.suspended && typeof v.suspended === 'object' ? v.suspended : {}) as Record<string, unknown>;
  const url = str(v.standingUrl, 500);
  return {
    level: typeof v.level === 'string' && LEVELS.has(v.level) ? (v.level as CachedStanding['level']) : 'all_good',
    version: num(v.version, 0),
    activeStrikes: Math.max(0, num(v.activeStrikes, 0)),
    maxStrikes: Math.max(1, num(v.maxStrikes, 5)),
    suspended: {
      global: s.global === true,
      thisProduct: s.thisProduct === true,
      reason: str(s.reason, 500),
      until: str(s.until, 64),
      caseUrl: str(s.caseUrl, 500),
    },
    restrictions: Array.isArray(v.restrictions)
      ? v.restrictions.slice(0, 20).flatMap((r) => {
        if (!r || typeof r !== 'object') return [];
        const x = r as Record<string, unknown>;
        const type = str(x.type, 40);
        return type ? [{ type, scope: str(x.scope, 40) ?? 'global', until: str(x.until, 64) }] : [];
      })
      : [],
    standingUrl: url && /^https:\/\//.test(url) ? url : DEFAULT_STANDING_URL,
  };
}

/** Webhook / verify payloads older than what we stored are ignored. */
export function shouldApplyVersion(stored: number | null | undefined, incoming: number): boolean {
  return stored === null || stored === undefined || incoming >= stored;
}

/** Whether accounts says the person may not use SerikaCord right now. */
export function accountsSuspends(view: Pick<CachedStanding, 'suspended'> | null | undefined, now = Date.now()): boolean {
  if (!view) return false;
  const { global, thisProduct, until } = view.suspended;
  if (!global && !thisProduct) return false;
  if (!until) return true;
  const t = new Date(until).getTime();
  return !Number.isFinite(t) || t > now;
}

/** Who set users.is_banned: SerikaCord's own Trust & Safety, Serika Accounts, or a legacy writer (null). */
export type BanSource = 'serikacord' | 'accounts' | null;

export function normalizeBanSource(value: unknown): BanSource {
  return value === 'serikacord' || value === 'accounts' ? value : null;
}

/**
 * What an accounts suspension state does to the local flag. Accounts only ever
 * lifts a ban it set itself: a SerikaCord or legacy ban stays until staff here
 * lift it.
 */
export function banChangeFromAccounts(
  user: { isBanned: boolean | null | undefined; banSource: string | null | undefined },
  accountsSuspended: boolean,
): 'ban' | 'lift' | 'none' {
  const banned = Boolean(user.isBanned);
  if (accountsSuspended) return banned ? 'none' : 'ban';
  if (banned && normalizeBanSource(user.banSource) === 'accounts') return 'lift';
  return 'none';
}

/**
 * A legacy accounts `isBanned` (/internal/sync-user, /internal/update-profile):
 * true is a Serika-wide suspension, false lifts only an accounts ban, anything
 * else (omitted) changes nothing. Returns the users fields to write, or null.
 */
export function legacyBanChange(
  user: { isBanned: boolean | null | undefined; banSource: string | null | undefined } | null,
  isBanned: unknown,
  reason: unknown,
): { isBanned: boolean; banReason: string | null; banSource: BanSource } | null {
  if (typeof isBanned !== 'boolean') return null;
  const change = banChangeFromAccounts(user ?? { isBanned: false, banSource: null }, isBanned);
  if (change === 'ban') {
    const text = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 500) : 'Your Serika account is suspended';
    return { isBanned: true, banReason: text, banSource: 'accounts' };
  }
  if (change === 'lift') return { isBanned: false, banReason: null, banSource: null };
  return null;
}

/** The banner text for an accounts-set ban. */
export function accountsBanReason(view: Pick<CachedStanding, 'suspended'> | null | undefined): string {
  const reason = view?.suspended.reason?.trim();
  if (reason) return reason.slice(0, 500);
  return view?.suspended.global ? 'Your Serika account is suspended' : 'Your account is suspended on SerikaCord';
}

// ─── Outbox retry ─────────────────────────────────────────────────────────────

/** Statuses worth retrying: accounts down, rate limited, timeouts (0 = network error). */
export function isRetryableStatus(status: number): boolean {
  return status === 0 || status === 408 || status === 429 || status >= 500;
}

/**
 * Whether a failed call to accounts is worth retrying. Besides network and server errors:
 * 401 (accounts doesn't know our key yet, e.g. SERIKACORD_SERVICE_KEY set before accounts
 * lists it), and a 404 that isn't accounts saying "no such user/action" (an accounts build
 * without the standing routes answers a bare 404).
 */
export function isRetryableResponse(status: number, code?: unknown): boolean {
  if (isRetryableStatus(status) || status === 401) return true;
  return status === 404 && code !== 'user_not_found' && code !== 'not_found';
}

/** Backoff for the n-th failed attempt (1-based): 30s, 1m, 2m … capped at 6h. */
export function retryDelayMs(attempt: number): number {
  return Math.min(6 * 3600_000, 30_000 * 2 ** Math.max(0, attempt - 1));
}

/** Give up after this many attempts (~3 days at the cap). */
export const OUTBOX_MAX_ATTEMPTS = 25;
