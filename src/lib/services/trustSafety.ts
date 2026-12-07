// Trust & Safety: automated image scanning, account strikes, temporary
// restrictions, account standing and appeals.
//
//   Upload scanning (StorageService.upload → scanUploadedImage):
//     PhotoDNA match (CSAM)  → upload blocked, incident logged, account banned
//                              (staff accounts: logged as a test, never banned)
//     scam-image hash match  → upload blocked, 24h chat restriction + 1 strike
//   MAX_STRIKES active strikes suspend the account. A suspended account can
//   still sign in, sees only its Account Standing, and can appeal.
//
// Pure rules: src/lib/safety/*. Storage: drizzle/manual_trust_safety.sql
// (also ensured at boot). Routes: src/lib/api/trustSafety.ts.
//
// CSAM images are never stored: the upload is rejected before it reaches B2.
// Incidents keep only metadata (sha256, PhotoDNA tracking id, match details,
// uploader + IP) for the staff review queue and an NCMEC report.
import { createHash } from 'node:crypto';
import { and, desc, eq, gt, ilike, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import sharp from 'sharp';
import { db, schema } from '@/lib/db/postgres';
import { cache } from '@/lib/db';
import { normalizeId } from '@/lib/db/normalizeId';
import { User } from '@/lib/models';
import { decodeHtmlEntities } from '@/lib/chat/messages';
import { decryptRow, decryptRows, encryptField, encryptRow, type FieldSpec } from '@/lib/security/fieldEncryption';
import { MAX_SCAN_PIXELS, photoDnaConfigured, photoDnaMatch } from '@/lib/services/photoDnaClient';
import {
  DEFAULT_MATCH_DISTANCE,
  DHASH_HEIGHT,
  DHASH_WIDTH,
  dHashFromGrayscale,
  findClosestHash,
  isScannableImage,
} from '@/lib/safety/imageHash';
import {
  MAX_STRIKES,
  SCAM_CHAT_RESTRICTION_HOURS,
  STRIKE_EXPIRY_DAYS,
  computeStandingLevel,
  isRestrictionActive,
  isStrikeActive,
  strikeExpiry,
  type RestrictionType,
  type StandingLevel,
  type StrikeCategory,
} from '@/lib/safety/standing';
import {
  SERIKACORD_CATEGORY_RULES,
  SERIKACORD_PRODUCT_ID,
  accountsBanReason,
  accountsSuspends,
  factsForReport,
  isWithinAppealWindow,
  appealDeadline,
  normalizeBanSource,
  normalizeFacts,
  parseStandingView,
  resolveRuleId,
  restrictionRef,
  ruleLabel,
  strikeRef,
  suspensionRef,
  DEFAULT_STANDING_URL,
} from '@/lib/safety/accountsStanding';

/** Stored text is HTML-escaped (sanitizeInput); accounts gets it as plain text. */
const plainText = (value: string | null | undefined): string => (value ? decodeHtmlEntities(value) : '');

/** Accounts standing client, loaded lazily (keeps this module's import graph light). */
const standingClient = () => import('@/lib/services/accountsStanding');

// ─── Boot-time schema ensure ──────────────────────────────────────────────────

const g = globalThis as unknown as { __trustSafetySchema?: Promise<void> | null };

/** Mirrors drizzle/manual_trust_safety.sql. Additive + idempotent, short lock timeout, retried. */
export function ensureTrustSafetySchema(): Promise<void> {
  if (g.__trustSafetySchema) return g.__trustSafetySchema;
  g.__trustSafetySchema = (async () => {
    for (let attempt = 1; attempt <= 10; attempt++) {
      try {
        await db.transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL lock_timeout = '3s'`);
          await tx.execute(sql`CREATE TABLE IF NOT EXISTS account_strikes (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL, category text NOT NULL DEFAULT 'other',
            reason text NOT NULL, source text NOT NULL DEFAULT 'staff', issued_by uuid, incident_id uuid,
            created_at timestamp NOT NULL DEFAULT now(), expires_at timestamp, revoked_at timestamp, revoked_by uuid, revoke_reason text)`);
          await tx.execute(sql`CREATE INDEX IF NOT EXISTS account_strikes_user_id_idx ON account_strikes (user_id)`);
          await tx.execute(sql`CREATE TABLE IF NOT EXISTS account_restrictions (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL, type text NOT NULL DEFAULT 'chat',
            reason text NOT NULL, source text NOT NULL DEFAULT 'staff', issued_by uuid, incident_id uuid,
            created_at timestamp NOT NULL DEFAULT now(), until timestamp NOT NULL, lifted_at timestamp, lifted_by uuid)`);
          await tx.execute(sql`CREATE INDEX IF NOT EXISTS account_restrictions_user_id_idx ON account_restrictions (user_id)`);
          await tx.execute(sql`CREATE TABLE IF NOT EXISTS safety_incidents (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL, kind text NOT NULL, status text NOT NULL DEFAULT 'open',
            is_test boolean NOT NULL DEFAULT false, details jsonb NOT NULL DEFAULT '{}'::jsonb, file_name text, content_type text,
            file_size integer, sha256 text, upload_category text, channel_id uuid, ip text, hash_id uuid, action_taken text, notes text,
            reviewed_by uuid, reviewed_at timestamp, ncmec_reported_at timestamp, ncmec_report_id text, created_at timestamp NOT NULL DEFAULT now())`);
          await tx.execute(sql`CREATE INDEX IF NOT EXISTS safety_incidents_user_id_idx ON safety_incidents (user_id)`);
          await tx.execute(sql`CREATE INDEX IF NOT EXISTS safety_incidents_status_idx ON safety_incidents (status, created_at)`);
          await tx.execute(sql`CREATE TABLE IF NOT EXISTS account_appeals (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL, target_type text NOT NULL, target_id uuid,
            message text NOT NULL, status text NOT NULL DEFAULT 'open', staff_note text, reviewed_by uuid, reviewed_at timestamp,
            created_at timestamp NOT NULL DEFAULT now())`);
          await tx.execute(sql`CREATE INDEX IF NOT EXISTS account_appeals_user_id_idx ON account_appeals (user_id)`);
          await tx.execute(sql`CREATE INDEX IF NOT EXISTS account_appeals_status_idx ON account_appeals (status, created_at)`);
          await tx.execute(sql`CREATE TABLE IF NOT EXISTS scam_image_hashes (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(), hash text NOT NULL, label text NOT NULL, max_distance integer NOT NULL DEFAULT 6,
            added_by uuid, match_count integer NOT NULL DEFAULT 0, last_matched_at timestamp, created_at timestamp NOT NULL DEFAULT now())`);
          await tx.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS scam_image_hashes_hash_unique ON scam_image_hashes (hash)`);
          // Serika-wide account standing (drizzle/manual_account_standing.sql):
          // rule + facts per action, and the outbox of reports to accounts.
          await tx.execute(sql`ALTER TABLE account_strikes ADD COLUMN IF NOT EXISTS rule_id text`);
          await tx.execute(sql`ALTER TABLE account_strikes ADD COLUMN IF NOT EXISTS facts text`);
          await tx.execute(sql`ALTER TABLE account_restrictions ADD COLUMN IF NOT EXISTS rule_id text`);
          await tx.execute(sql`ALTER TABLE account_restrictions ADD COLUMN IF NOT EXISTS facts text`);
          await tx.execute(sql`CREATE TABLE IF NOT EXISTS account_standing_outbox (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL, accounts_user_id text NOT NULL, op text NOT NULL,
            product_ref text NOT NULL, payload jsonb NOT NULL DEFAULT '{}'::jsonb, status text NOT NULL DEFAULT 'pending',
            attempts integer NOT NULL DEFAULT 0, next_attempt_at timestamp NOT NULL DEFAULT now(), last_error text,
            accounts_action_id text, created_at timestamp NOT NULL DEFAULT now(), sent_at timestamp)`);
          await tx.execute(sql`CREATE INDEX IF NOT EXISTS account_standing_outbox_due_idx ON account_standing_outbox (status, next_attempt_at)`);
          await tx.execute(sql`CREATE INDEX IF NOT EXISTS account_standing_outbox_ref_idx ON account_standing_outbox (product_ref)`);
          await tx.execute(sql`CREATE INDEX IF NOT EXISTS account_standing_outbox_user_idx ON account_standing_outbox (user_id)`);
        });
        // The message report queue's table (its own ensure; never throws).
        void import('@/lib/services/messageReports').then((m) => m.ensureMessageReportsSchema()).catch(() => {});
        return;
      } catch (err) {
        console.error(`[trust-safety] Ensuring schema failed (attempt ${attempt}):`, (err as Error)?.message ?? err);
        await new Promise((r) => setTimeout(r, Math.min(30_000, 2_000 * attempt)));
      }
    }
    g.__trustSafetySchema = null;
  })();
  return g.__trustSafetySchema;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

type Strike = typeof schema.accountStrikes.$inferSelect;
type Restriction = typeof schema.accountRestrictions.$inferSelect;
type Incident = typeof schema.safetyIncidents.$inferSelect;
type Appeal = typeof schema.accountAppeals.$inferSelect;

// Encrypted at rest (fieldEncryption): the uploader IP and staff notes on
// incidents, the appeal text and the staff reply on appeals. Every reader
// below decrypts; rows written before this are plaintext and pass through.
const INCIDENT_FIELDS: FieldSpec = { text: ['ip', 'notes'] };
const APPEAL_FIELDS: FieldSpec = { text: ['message', 'staffNote'] };
type ScamHash = typeof schema.scamImageHashes.$inferSelect;

const restrictionKey = (userId: string) => `safety:restrict:${normalizeId(userId)}`;
const HASHES_KEY = 'safety:scam-hashes';

/**
 * Staff accounts are never auto-banned or auto-struck by the scanners: their
 * matches are logged as tests so the team can verify the pipeline safely.
 */
export async function isStaffAccount(userId: string): Promise<boolean> {
  const user = await User.findById(userId).catch(() => null);
  if (!user) return false;
  const { isStaffUser } = await import('@/lib/services/staffAuth');
  return isStaffUser(user).catch(() => false);
}

/** Only a super admin may put strikes / restrictions on another staff account. */
export async function canActOnStaffTarget(actorId: string, targetId: string): Promise<boolean> {
  if (!(await isStaffAccount(targetId))) return true;
  const actor = await User.findById(actorId).catch(() => null);
  if (!actor) return false;
  const { getUserStaffAccess } = await import('@/lib/services/staffAuth');
  return Boolean((await getUserStaffAccess(actor).catch(() => null))?.isSuperAdmin);
}

async function dropUserCache(userId: string) {
  await cache.del(`user:${userId}`).catch(() => {});
  await cache.del(`user:${normalizeId(userId)}`).catch(() => {});
}

// ─── Strikes, restrictions, suspension ────────────────────────────────────────

export async function listStrikes(userId: string): Promise<Strike[]> {
  return db.select().from(schema.accountStrikes)
    .where(eq(schema.accountStrikes.userId, normalizeId(userId)))
    .orderBy(desc(schema.accountStrikes.createdAt));
}

export async function listRestrictions(userId: string): Promise<Restriction[]> {
  return db.select().from(schema.accountRestrictions)
    .where(eq(schema.accountRestrictions.userId, normalizeId(userId)))
    .orderBy(desc(schema.accountRestrictions.createdAt));
}

/** Rule + facts staff give for an action (DSA statement of reasons). */
export interface ActionGrounds {
  /** Serika Accounts rule id; unknown / missing → the category's default rule. */
  ruleId?: string | null;
  /** What happened, shown to the user. Missing → the reason is used. */
  facts?: string | null;
}

export interface SuspendOptions extends ActionGrounds {
  notify?: boolean;
  /** Staff member who suspended; null/undefined = automatic. */
  issuedBy?: string | null;
  source?: 'staff' | 'automatic';
  /** Strike category the rule defaults from (e.g. csam). */
  category?: StrikeCategory;
}

/** Bans the account (keeps memberships and data), signs it out everywhere and tells the user. Reported to accounts. */
export async function suspendAccount(userId: string, reason: string, opts: SuspendOptions = {}): Promise<void> {
  const now = new Date();
  const ruleId = resolveRuleId(opts.ruleId, opts.category ?? null);
  const facts = normalizeFacts(opts.facts);
  await User.updateById(userId, { isBanned: true, banReason: reason, banSource: 'serikacord' });
  await dropUserCache(userId);
  if (opts.notify !== false) {
    const { notifySuspension } = await import('@/lib/services/systemNotify');
    await notifySuspension(userId, reason, { rule: ruleLabel(ruleId), facts }).catch(() => {});
  }
  const { revokeAllUserSessions } = await import('@/lib/services/auth');
  await revokeAllUserSessions(userId).catch(() => 0);
  const source = opts.source ?? (opts.issuedBy ? 'staff' : 'automatic');
  const client = await standingClient();
  await client.reportStandingAction(userId, suspensionRef(normalizeId(userId), now), {
    kind: 'suspension',
    scope: SERIKACORD_PRODUCT_ID,
    ruleId,
    reason: plainText(reason).slice(0, 500),
    facts: factsForReport((facts ? plainText(facts) : null), plainText(reason), 'suspension'),
    source,
    issuedBy: source === 'staff' ? client.issuerRef(opts.issuedBy) : undefined,
    automatedDetection: source === 'automatic',
    automatedDecision: source === 'automatic',
    caseUrl: client.standingCaseUrl(),
    createdAt: now.toISOString(),
    expiresAt: null,
    notifiedAt: now.toISOString(),
  }).catch(() => {});
}

/**
 * Lifts a SerikaCord suspension and revokes it at accounts. When accounts
 * still suspends the person Serika-wide, the account stays banned, now as an
 * accounts ban (they appeal that at accounts). Returns whether it stays banned.
 */
export async function unsuspendAccount(
  userId: string,
  opts: { by?: string | null; reason?: string | null; cause?: 'appeal_approved' | 'staff' } = {},
): Promise<{ stillSuspendedByAccounts: boolean }> {
  const user = await User.findById(userId).catch(() => null);
  const view = parseStandingView(user?.standingCache ?? null);
  const keep = Boolean(view?.suspended.global && accountsSuspends(view));
  if (keep) {
    await User.updateById(userId, { isBanned: true, banReason: accountsBanReason(view), banSource: 'accounts' });
  } else {
    await User.updateById(userId, { isBanned: false, banReason: null, banSource: null });
  }
  await dropUserCache(userId);
  const client = await standingClient();
  await client.revokeLatestSuspension(userId, {
    reason: opts.reason?.slice(0, 500) || (opts.cause === 'appeal_approved' ? 'Appeal approved' : 'Lifted by SerikaCord Trust & Safety'),
    cause: opts.cause ?? 'staff',
    revokedBy: client.issuerRef(opts.by),
  }).catch(() => {});
  return { stillSuspendedByAccounts: keep };
}

export class StaffTargetError extends Error {
  readonly status = 403;
}

/**
 * Staff restore of a suspended account (unsuspend, approved ban appeal): needs
 * only safety.review, but restoring a staff account needs a super admin
 * (same rule as StaffRole.unban).
 */
export async function restoreSuspendedAccount(actorId: string, userId: string, opts: { reason?: string | null; cause?: 'appeal_approved' | 'staff' } = {}) {
  if (!(await canActOnStaffTarget(actorId, userId))) {
    throw new StaffTargetError('Only a super administrator can restore a staff account');
  }
  return unsuspendAccount(userId, { by: actorId, reason: opts.reason, cause: opts.cause });
}

export interface IssueStrikeInput extends ActionGrounds {
  userId: string;
  category: StrikeCategory;
  reason: string;
  source: 'automatic' | 'staff';
  issuedBy?: string | null;
  incidentId?: string | null;
  /** Days until it stops counting; null = never expires. */
  expiresInDays?: number | null;
}

/** Adds a strike (reported to accounts); suspends the account when it reaches MAX_STRIKES active strikes. */
export async function issueStrike(input: IssueStrikeInput): Promise<{ strike: Strike; activeStrikes: number; suspended: boolean }> {
  const now = new Date();
  const days = input.expiresInDays === undefined ? STRIKE_EXPIRY_DAYS : input.expiresInDays;
  const ruleId = resolveRuleId(input.ruleId, input.category);
  const facts = normalizeFacts(input.facts);
  const reason = input.reason.slice(0, 500);
  const [strike] = await db.insert(schema.accountStrikes).values({
    userId: normalizeId(input.userId),
    category: input.category,
    reason,
    source: input.source,
    issuedBy: input.issuedBy ? normalizeId(input.issuedBy) : null,
    incidentId: input.incidentId ?? null,
    createdAt: now,
    expiresAt: days === null ? null : strikeExpiry(now, days),
    ruleId,
    facts,
  }).returning();
  const client = await standingClient();
  await client.reportStandingAction(input.userId, strikeRef(strike.id), {
    kind: 'strike',
    scope: SERIKACORD_PRODUCT_ID,
    ruleId,
    reason: plainText(reason),
    facts: factsForReport((facts ? plainText(facts) : null), plainText(reason), 'strike'),
    source: input.source,
    issuedBy: input.source === 'staff' ? client.issuerRef(input.issuedBy) : undefined,
    automatedDetection: input.source === 'automatic',
    automatedDecision: input.source === 'automatic',
    caseUrl: client.standingCaseUrl(),
    createdAt: now.toISOString(),
    expiresAt: strike.expiresAt ? strike.expiresAt.toISOString() : null,
    notifiedAt: now.toISOString(),
  }).catch(() => {});
  const activeStrikes = (await listStrikes(input.userId)).filter((s) => isStrikeActive(s)).length;
  let suspended = false;
  // Kept locally as the safety net; accounts also escalates at MAX_STRIKES
  // (counting every product's strikes) with a Serika-wide suspension.
  if (activeStrikes >= MAX_STRIKES && !(await isStaffAccount(input.userId))) {
    const user = await User.findById(input.userId).catch(() => null);
    if (user && !user.isBanned) {
      await suspendAccount(input.userId, `Reached ${MAX_STRIKES} account strikes`, {
        source: 'automatic',
        ruleId: 'terms_other',
        facts: `The account reached ${MAX_STRIKES} active strikes on SerikaCord, which suspends it automatically.`,
      });
      suspended = true;
    }
  }
  return { strike, activeStrikes, suspended };
}

export async function revokeStrike(strikeId: string, by: string, reason: string | null, cause: 'appeal_approved' | 'staff' = 'staff'): Promise<Strike | null> {
  const [row] = await db.update(schema.accountStrikes)
    .set({ revokedAt: new Date(), revokedBy: normalizeId(by), revokeReason: reason?.slice(0, 500) ?? null })
    .where(and(eq(schema.accountStrikes.id, normalizeId(strikeId)), isNull(schema.accountStrikes.revokedAt)))
    .returning();
  if (row) {
    const client = await standingClient();
    await client.revokeStandingAction(row.userId, strikeRef(row.id), {
      reason: reason?.slice(0, 500) || 'Removed by SerikaCord Trust & Safety',
      cause,
      revokedBy: client.issuerRef(by),
    }).catch(() => {});
  }
  return row ?? null;
}

export async function addRestriction(input: ActionGrounds & {
  userId: string;
  type: RestrictionType;
  reason: string;
  hours: number;
  source: 'automatic' | 'staff';
  issuedBy?: string | null;
  incidentId?: string | null;
}): Promise<Restriction> {
  const now = new Date();
  const ruleId = resolveRuleId(input.ruleId, null);
  const facts = normalizeFacts(input.facts);
  const reason = input.reason.slice(0, 500);
  const [row] = await db.insert(schema.accountRestrictions).values({
    userId: normalizeId(input.userId),
    type: input.type,
    reason,
    source: input.source,
    issuedBy: input.issuedBy ? normalizeId(input.issuedBy) : null,
    incidentId: input.incidentId ?? null,
    createdAt: now,
    until: new Date(now.getTime() + Math.max(1, input.hours) * 3600_000),
    ruleId,
    facts,
  }).returning();
  await cache.del(restrictionKey(input.userId)).catch(() => {});
  const client = await standingClient();
  await client.reportStandingAction(input.userId, restrictionRef(row.id), {
    kind: 'restriction',
    scope: SERIKACORD_PRODUCT_ID,
    restrictionType: input.type,
    ruleId,
    reason: plainText(reason),
    facts: factsForReport((facts ? plainText(facts) : null), plainText(reason), 'restriction'),
    source: input.source,
    issuedBy: input.source === 'staff' ? client.issuerRef(input.issuedBy) : undefined,
    automatedDetection: input.source === 'automatic',
    automatedDecision: input.source === 'automatic',
    caseUrl: client.standingCaseUrl(),
    createdAt: now.toISOString(),
    expiresAt: row.until.toISOString(),
    notifiedAt: now.toISOString(),
  }).catch(() => {});
  return row;
}

export async function liftRestriction(restrictionId: string, by: string, cause: 'appeal_approved' | 'staff' = 'staff'): Promise<Restriction | null> {
  const [row] = await db.update(schema.accountRestrictions)
    .set({ liftedAt: new Date(), liftedBy: normalizeId(by) })
    .where(and(eq(schema.accountRestrictions.id, normalizeId(restrictionId)), isNull(schema.accountRestrictions.liftedAt)))
    .returning();
  if (row) {
    await cache.del(restrictionKey(row.userId)).catch(() => {});
    const client = await standingClient();
    await client.revokeStandingAction(row.userId, restrictionRef(row.id), {
      reason: cause === 'appeal_approved' ? 'Appeal approved' : 'Lifted by SerikaCord Trust & Safety',
      cause,
      revokedBy: client.issuerRef(by),
    }).catch(() => {});
  }
  return row ?? null;
}

// ─── Statement-of-reasons DMs ─────────────────────────────────────────────────

function groundsLines(ruleId: string | null | undefined, facts: string | null | undefined): string[] {
  const label = ruleLabel(ruleId);
  return [
    ...(label ? [`**Rule:** ${label}`] : []),
    ...(facts ? [`**What happened:** ${facts}`] : []),
  ];
}

/** Tells the user about a staff strike (reason, rule, facts, how to appeal). */
export async function notifyStrike(userId: string, strike: { reason: string; ruleId?: string | null; facts?: string | null }, activeStrikes?: number): Promise<void> {
  const { sendSystemDM } = await import('@/lib/services/systemNotify');
  await sendSystemDM(userId, [
    '**⚠️ Your account received a strike**',
    '',
    `**Reason:** ${strike.reason}`,
    ...groundsLines(strike.ruleId, strike.facts),
    ...(activeStrikes ? ['', `**Active strikes:** ${activeStrikes} of ${MAX_STRIKES}. Reaching ${MAX_STRIKES} suspends your account.`] : []),
    '',
    'You can review this and appeal in **User Settings → Account Standing** within 6 months.',
  ].join('\n'), { kind: 'safety' });
}

/** Tells the user about a staff chat restriction (until when, why, how to appeal). */
export async function notifyRestriction(userId: string, restriction: { reason: string; until: Date; ruleId?: string | null; facts?: string | null }): Promise<void> {
  const { sendSystemDM } = await import('@/lib/services/systemNotify');
  await sendSystemDM(userId, [
    '**⚠️ Your account is restricted from chatting**',
    '',
    `You can't send messages until **${restriction.until.toUTCString()}**.`,
    '',
    `**Reason:** ${restriction.reason}`,
    ...groundsLines(restriction.ruleId, restriction.facts),
    '',
    'You can review this and appeal in **User Settings → Account Standing** within 6 months.',
  ].join('\n'), { kind: 'safety' });
}

export interface ChatRestriction {
  until: string;
  reason: string;
}

/** The user's active chat restriction (cached 30s), or null. Never throws. */
export async function getActiveChatRestriction(userId: string): Promise<ChatRestriction | null> {
  const key = restrictionKey(userId);
  const cached = await cache.get<{ r: ChatRestriction | null }>(key).catch(() => null);
  if (cached) return cached.r && new Date(cached.r.until).getTime() > Date.now() ? cached.r : null;
  let r: ChatRestriction | null = null;
  try {
    const [row] = await db.select().from(schema.accountRestrictions)
      .where(and(
        eq(schema.accountRestrictions.userId, normalizeId(userId)),
        eq(schema.accountRestrictions.type, 'chat'),
        isNull(schema.accountRestrictions.liftedAt),
        gt(schema.accountRestrictions.until, new Date()),
      ))
      .orderBy(desc(schema.accountRestrictions.until))
      .limit(1);
    if (row) r = { until: row.until.toISOString(), reason: row.reason };
  } catch {
    return null; // table not there yet
  }
  await cache.set(key, { r }, 30).catch(() => {});
  return r;
}

/** 403 body when the user is under a platform chat restriction, else null. */
export async function chatRestrictionDenial(userId: string): Promise<{ status: number; body: Record<string, unknown> } | null> {
  const r = await getActiveChatRestriction(userId);
  if (!r) return null;
  return {
    status: 403,
    body: {
      error: 'Your account is temporarily restricted from chatting. Check your Account Standing for details.',
      code: 'account_restricted',
      restrictedUntil: r.until,
    },
  };
}

// ─── Scam image hash list ─────────────────────────────────────────────────────

/** 64-bit dHash of an image (16 hex chars), or null when it can't be decoded. */
export async function computeImageHash(buffer: Buffer, page = 0): Promise<string | null> {
  try {
    const pixels = await sharp(buffer, { page, pages: 1, failOn: 'none', limitInputPixels: MAX_SCAN_PIXELS, sequentialRead: true })
      .flatten({ background: '#ffffff' })
      .grayscale()
      .resize(DHASH_WIDTH, DHASH_HEIGHT, { fit: 'fill', kernel: 'lanczos3' })
      .raw()
      .toBuffer();
    return dHashFromGrayscale(pixels);
  } catch {
    return null;
  }
}

export async function listScamHashes(): Promise<ScamHash[]> {
  const cached = await cache.get<ScamHash[]>(HASHES_KEY).catch(() => null);
  if (cached) return cached;
  try {
    const rows = await db.select().from(schema.scamImageHashes).orderBy(desc(schema.scamImageHashes.createdAt));
    await cache.set(HASHES_KEY, rows, 60).catch(() => {});
    return rows;
  } catch {
    return [];
  }
}

export async function addScamHash(input: { hash: string; label: string; maxDistance?: number; addedBy: string }): Promise<ScamHash | null> {
  const [row] = await db.insert(schema.scamImageHashes).values({
    hash: input.hash,
    label: input.label.slice(0, 200),
    maxDistance: Math.max(0, Math.min(16, Math.round(input.maxDistance ?? DEFAULT_MATCH_DISTANCE))),
    addedBy: normalizeId(input.addedBy),
  }).onConflictDoNothing().returning();
  await cache.del(HASHES_KEY).catch(() => {});
  return row ?? null;
}

export async function updateScamHash(id: string, patch: { label?: string; maxDistance?: number }): Promise<ScamHash | null> {
  const set: Partial<typeof schema.scamImageHashes.$inferInsert> = {};
  if (patch.label !== undefined) set.label = patch.label.slice(0, 200);
  if (patch.maxDistance !== undefined) set.maxDistance = Math.max(0, Math.min(16, Math.round(patch.maxDistance)));
  if (Object.keys(set).length === 0) {
    const [row] = await db.select().from(schema.scamImageHashes).where(eq(schema.scamImageHashes.id, normalizeId(id))).limit(1);
    return row ?? null;
  }
  const [row] = await db.update(schema.scamImageHashes).set(set).where(eq(schema.scamImageHashes.id, normalizeId(id))).returning();
  await cache.del(HASHES_KEY).catch(() => {});
  return row ?? null;
}

export async function deleteScamHash(id: string): Promise<boolean> {
  const rows = await db.delete(schema.scamImageHashes).where(eq(schema.scamImageHashes.id, normalizeId(id))).returning({ id: schema.scamImageHashes.id });
  await cache.del(HASHES_KEY).catch(() => {});
  return rows.length > 0;
}

// ─── Upload scanning ──────────────────────────────────────────────────────────

export interface ScanContext {
  userId?: string | null;
  fileName?: string | null;
  category?: string | null;
  channelId?: string | null;
  ip?: string | null;
}

export type BlockKind = 'csam' | 'scam' | 'unreadable';

export type ScanVerdict =
  | { blocked: false }
  | { blocked: true; kind: BlockKind; message: string; incidentId: string | null };

/** Thrown by StorageService.upload when the scanners reject an image. */
export class ContentBlockedError extends Error {
  readonly kind: BlockKind;
  readonly status = 403;
  constructor(kind: BlockKind, message: string) {
    super(message);
    this.name = 'ContentBlockedError';
    this.kind = kind;
  }
}

async function recordIncident(values: typeof schema.safetyIncidents.$inferInsert): Promise<Incident | null> {
  try {
    const [row] = await db.insert(schema.safetyIncidents).values(await encryptRow(INCIDENT_FIELDS, values)).returning();
    return decryptRow(INCIDENT_FIELDS, row ?? null);
  } catch (err) {
    console.error('[trust-safety] Could not record incident:', (err as Error)?.message ?? err);
    return null;
  }
}

/**
 * Scans an image upload before it is stored. Fails open when a scanner is
 * unavailable (logged), so an outage never blocks every upload.
 */
export async function scanUploadedImage(buffer: Buffer, contentType: string, ctx: ScanContext): Promise<ScanVerdict> {
  if (!ctx.userId || !isScannableImage(contentType)) return { blocked: false };
  const userId = ctx.userId;
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  const base = {
    userId: normalizeId(userId),
    fileName: ctx.fileName?.slice(0, 255) ?? null,
    contentType: contentType.slice(0, 100),
    fileSize: buffer.byteLength,
    sha256,
    uploadCategory: ctx.category ?? null,
    channelId: ctx.channelId && /^[0-9a-f-]{36}$/i.test(ctx.channelId) ? ctx.channelId : null,
    ip: ctx.ip?.slice(0, 64) ?? null,
  };

  // Which frames to look at: animated GIF/WebP/APNG hide content past frame 1.
  let pages = 1;
  try {
    const meta = await sharp(buffer, { failOn: 'none', limitInputPixels: false }).metadata();
    const w = meta.width ?? 0;
    const h = meta.pageHeight ?? meta.height ?? 0;
    pages = Math.max(1, meta.pages ?? 1);
    // Too big to decode safely (memory) → never stored unscanned.
    if (!w || !h || w * h > MAX_SCAN_PIXELS) {
      return { blocked: true, kind: 'unreadable', message: 'This image is too large to upload. Try a smaller one.', incidentId: null };
    }
  } catch {
    return { blocked: true, kind: 'unreadable', message: "This image couldn't be processed, so it wasn't uploaded. Try PNG or JPEG.", incidentId: null };
  }
  const frames = [...new Set([0, Math.floor(pages / 2), pages - 1])].slice(0, 3);

  const [frameResults, hashes] = await Promise.all([
    withScanSlot(() => Promise.all(frames.map(async (page) => ({
      pdna: photoDnaConfigured() ? await photoDnaMatch(buffer, contentType, page) : null,
      dhash: await computeImageHash(buffer, page),
    })))),
    listScamHashes(),
  ]);
  const pdnaMatch = frameResults.map((f) => f.pdna).find((r) => r?.status === 'match') ?? null;
  const dhashes = frameResults.map((f) => f.dhash).filter((h): h is string => Boolean(h));

  // Neither scanner could read it: don't store what nobody checked. (PhotoDNA
  // being down or out of quota still fails open below.)
  const pdnaUnreadable = frameResults.every((f) => !f.pdna || (f.pdna.status === 'error' && f.pdna.code === 3206));
  if (dhashes.length === 0 && pdnaUnreadable) {
    return { blocked: true, kind: 'unreadable', message: "This image couldn't be processed, so it wasn't uploaded. Try PNG or JPEG.", incidentId: null };
  }

  // CSAM first: it outranks everything else.
  if (pdnaMatch && pdnaMatch.status === 'match') {
    const staff = await isStaffAccount(userId);
    // Microsoft's sample images match the "Test" source: logged as tests, not
    // reported. A real match is always queued for review / NCMEC, even from
    // staff; staff accounts are just never auto-banned (so the team can test).
    const test = pdnaMatch.isTestSource;
    const punish = !staff;
    const incident = await recordIncident({
      ...base,
      kind: 'csam',
      status: test ? 'test' : 'open',
      isTest: test,
      details: { trackingId: pdnaMatch.trackingId, flags: pdnaMatch.flags, testSource: test, staffAccount: staff, frames: pages },
      actionTaken: punish ? 'blocked_upload_banned' : 'blocked_upload_staff_exempt',
    });
    if (punish) {
      // Reported to accounts as a law_csam strike: accounts adds a Serika-wide
      // suspension by itself. The local suspension below stays the immediate
      // safety net.
      const facts = 'An image you uploaded matched known child sexual abuse material (PhotoDNA). The upload was blocked and the match is reviewed by our team.';
      await issueStrike({ userId, category: 'csam', ruleId: 'law_csam', facts, reason: 'Child safety policy violation', source: 'automatic', incidentId: incident?.id ?? null, expiresInDays: null }).catch(() => null);
      const user = await User.findById(userId).catch(() => null);
      // Also when accounts' escalation already banned them (ban_source
      // 'accounts'): the local CSAM suspension must not depend on it.
      if (user && (!user.isBanned || normalizeBanSource(user.banSource) !== 'serikacord')) {
        await suspendAccount(userId, 'Child safety policy violation', { source: 'automatic', ruleId: 'law_csam', facts });
      }
    }
    console.warn(`[trust-safety] PhotoDNA match on upload by ${userId} (incident ${incident?.id ?? 'unrecorded'}${test ? ', test source' : ''}${staff ? ', staff account' : ''})`);
    return { blocked: true, kind: 'csam', message: 'This image violates our policies and was not uploaded.', incidentId: incident?.id ?? null };
  }
  const pdnaError = frameResults.map((f) => f.pdna).find((r) => r?.status === 'error');
  if (pdnaError && pdnaError.status === 'error' && !/not configured/.test(pdnaError.description) && pdnaError.code !== 3206) {
    console.warn(`[trust-safety] PhotoDNA unavailable (${pdnaError.code ?? '-'}: ${pdnaError.description}); upload allowed`);
  }

  if (dhashes.length > 0 && hashes.length > 0) {
    let match: { entry: ScamHash; distance: number; hash: string } | null = null;
    for (const h of dhashes) {
      for (const entry of hashes) {
        const m = findClosestHash(h, [entry], entry.maxDistance ?? DEFAULT_MATCH_DISTANCE);
        if (m && (!match || m.distance < match.distance)) match = { ...m, hash: h };
      }
    }
    if (match) {
      const staff = await isStaffAccount(userId);
      const incident = await recordIncident({
        ...base,
        kind: 'scam_image',
        status: staff ? 'test' : 'actioned',
        isTest: staff,
        hashId: match.entry.id,
        details: { hash: match.hash, matchedHash: match.entry.hash, label: match.entry.label, distance: match.distance },
        actionTaken: staff ? 'blocked_upload_staff_test' : 'blocked_upload_restricted_strike',
      });
      void db.update(schema.scamImageHashes)
        .set({ matchCount: sql`${schema.scamImageHashes.matchCount} + 1`, lastMatchedAt: new Date() })
        .where(eq(schema.scamImageHashes.id, match.entry.id))
        .catch(() => {});
      if (!staff) await penalizeScam(userId, incident?.id ?? null, match.entry.label);
      return { blocked: true, kind: 'scam', message: 'This image matches known scam content and was not uploaded.', incidentId: incident?.id ?? null };
    }
  }
  return { blocked: false };
}

// At most a few image scans decode at once (each can take tens of MB).
const SCAN_SLOTS = 3;
let scansRunning = 0;
const scanQueue: Array<() => void> = [];

async function withScanSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (scansRunning >= SCAN_SLOTS) await new Promise<void>((resolve) => scanQueue.push(resolve));
  scansRunning++;
  try {
    return await fn();
  } finally {
    scansRunning--;
    scanQueue.shift()?.();
  }
}

const SCAM_STRIKE_WINDOW_MS = 60 * 60 * 1000;

/** Scam image: 24h chat restriction + a strike, and tell the user why. */
async function penalizeScam(userId: string, incidentId: string | null, label: string) {
  const reason = 'Posting a known scam image';
  const facts = `An image you tried to upload matches known scam content${label ? ` (${label})` : ''}, so it was blocked.`;
  await addRestriction({ userId, type: 'chat', reason, hours: SCAM_CHAT_RESTRICTION_HOURS, source: 'automatic', incidentId, ruleId: SERIKACORD_CATEGORY_RULES.scam, facts }).catch(() => null);
  // One burst (several scam images in one message, re-uploads) is one strike,
  // not a fast track to suspension.
  const recent = await listStrikes(userId).catch(() => [] as Strike[]);
  if (recent.some((s) => s.category === 'scam' && s.source === 'automatic' && Date.now() - new Date(s.createdAt).getTime() < SCAM_STRIKE_WINDOW_MS)) return;
  const result = await issueStrike({ userId, category: 'scam', reason, source: 'automatic', incidentId, facts }).catch(() => null);
  if (result && !result.suspended) {
    const { sendSystemDM } = await import('@/lib/services/systemNotify');
    void sendSystemDM(userId, [
      '**⚠️ Your account received a strike**',
      '',
      facts,
      `You can't send messages for the next ${SCAM_CHAT_RESTRICTION_HOURS} hours.`,
      '',
      `**Rule:** ${ruleLabel(SERIKACORD_CATEGORY_RULES.scam)}`,
      `**Active strikes:** ${result.activeStrikes} of ${MAX_STRIKES}. Reaching ${MAX_STRIKES} suspends your account.`,
      'You can review this and appeal in **User Settings → Account Standing** within 6 months.',
    ].join('\n'), { kind: 'safety' }).catch(() => {});
  }
}

// ─── Standing (what the user sees) ────────────────────────────────────────────

/** The Serika-wide part of the standing (from accounts, cached on the user). */
export interface SerikaWideStanding {
  level: StandingLevel;
  activeStrikes: number;
  maxStrikes: number;
  suspendedGlobal: boolean;
  standingUrl: string;
}

export interface StandingView {
  level: StandingLevel;
  banned: boolean;
  banReason: string | null;
  /** Who suspended the account: 'accounts' means it's appealed at Serika Accounts. */
  banSource: 'serikacord' | 'accounts' | null;
  maxStrikes: number;
  activeStrikes: number;
  strikes: Array<{
    id: string;
    category: string;
    reason: string;
    source: string;
    ruleId: string | null;
    facts: string | null;
    createdAt: string;
    expiresAt: string | null;
    active: boolean;
    revoked: boolean;
    /** Still inside the 6-month appeal window. */
    appealOpen: boolean;
    appeal: { id: string; status: string; staffNote: string | null } | null;
  }>;
  restrictions: Array<{ id: string; type: string; reason: string; ruleId: string | null; facts: string | null; until: string; active: boolean; appealOpen: boolean; createdAt: string }>;
  appeals: Array<{ id: string; targetType: string; targetId: string | null; status: string; staffNote: string | null; createdAt: string; message: string }>;
  banAppeal: { id: string; status: string; staffNote: string | null } | null;
  banAppealOpen: boolean;
  /** Serika-wide standing from accounts, when it has sent one. */
  serika: SerikaWideStanding | null;
  standingUrl: string;
}

/** When the user's current SerikaCord suspension started, from its report ref; null when unknown. */
async function suspensionStartedAt(userId: string): Promise<Date | null> {
  const ref = await (await standingClient()).latestSuspensionRef(userId).catch(() => null);
  const ms = ref ? Number(ref.slice(ref.lastIndexOf(':') + 1)) : NaN;
  return Number.isFinite(ms) ? new Date(ms) : null;
}

export async function getStanding(userId: string): Promise<StandingView> {
  const [user, strikes, restrictions, appeals] = await Promise.all([
    User.findById(userId),
    listStrikes(userId).catch(() => [] as Strike[]),
    listRestrictions(userId).catch(() => [] as Restriction[]),
    listAppealsForUser(userId).catch(() => [] as Appeal[]),
  ]);
  const now = Date.now();
  const appealFor = (type: string, id: string | null) => {
    const a = appeals.find((x) => x.targetType === type && (id === null ? !x.targetId : x.targetId === id));
    return a ? { id: a.id, status: a.status, staffNote: a.staffNote } : null;
  };
  const activeStrikes = strikes.filter((s) => isStrikeActive(s, now)).length;
  const activeRestrictions = restrictions.filter((r) => isRestrictionActive(r, now)).length;
  const banned = Boolean(user?.isBanned);
  const banSource = banned ? normalizeBanSource(user?.banSource) : null;
  const cached = parseStandingView(user?.standingCache ?? null);
  const standingUrl = cached?.standingUrl ?? DEFAULT_STANDING_URL;
  const banStart = banned && banSource !== 'accounts' ? await suspensionStartedAt(userId) : null;
  return {
    level: computeStandingLevel({ banned, activeStrikes, activeRestrictions }),
    banned,
    banReason: banned ? user?.banReason ?? null : null,
    banSource,
    maxStrikes: MAX_STRIKES,
    activeStrikes,
    strikes: strikes.map((s) => ({
      id: s.id,
      category: s.category,
      reason: s.reason,
      source: s.source,
      ruleId: s.ruleId ?? null,
      facts: s.facts ?? null,
      createdAt: s.createdAt.toISOString(),
      expiresAt: s.expiresAt ? s.expiresAt.toISOString() : null,
      active: isStrikeActive(s, now),
      revoked: Boolean(s.revokedAt),
      appealOpen: isWithinAppealWindow(s.createdAt, now),
      appeal: appealFor('strike', s.id),
    })),
    restrictions: restrictions.slice(0, 20).map((r) => ({
      id: r.id,
      type: r.type,
      reason: r.reason,
      ruleId: r.ruleId ?? null,
      facts: r.facts ?? null,
      until: r.until.toISOString(),
      active: isRestrictionActive(r, now),
      appealOpen: isWithinAppealWindow(r.createdAt, now),
      createdAt: r.createdAt.toISOString(),
    })),
    appeals: appeals.map((a) => ({ id: a.id, targetType: a.targetType, targetId: a.targetId, status: a.status, staffNote: a.staffNote, createdAt: a.createdAt.toISOString(), message: a.message })),
    banAppeal: banned ? appealFor('ban', null) : null,
    banAppealOpen: banned && banSource !== 'accounts' && isWithinAppealWindow(banStart, now),
    serika: cached
      ? { level: cached.level, activeStrikes: cached.activeStrikes, maxStrikes: cached.maxStrikes, suspendedGlobal: accountsSuspends({ suspended: { ...cached.suspended, thisProduct: false } }, now), standingUrl }
      : null,
    standingUrl,
  };
}

// ─── Appeals ──────────────────────────────────────────────────────────────────

export async function listAppealsForUser(userId: string): Promise<Appeal[]> {
  const rows = await db.select().from(schema.accountAppeals)
    .where(eq(schema.accountAppeals.userId, normalizeId(userId)))
    .orderBy(desc(schema.accountAppeals.createdAt));
  return decryptRows(APPEAL_FIELDS, rows);
}

/** The accounts productRef an appeal is about (the reported strike / restriction / suspension). */
async function refForAppeal(appeal: Pick<Appeal, 'userId' | 'targetType' | 'targetId'>): Promise<string | null> {
  if (appeal.targetType === 'strike' && appeal.targetId) return strikeRef(appeal.targetId);
  if (appeal.targetType === 'restriction' && appeal.targetId) return restrictionRef(appeal.targetId);
  if (appeal.targetType === 'ban') return (await standingClient()).latestSuspensionRef(appeal.userId).catch(() => null);
  return null;
}

/**
 * Files an appeal for one of the user's own strikes / restrictions, or their
 * ban. One appeal per target; a denied one can't be re-filed. Appeals close
 * six months after the decision (DSA Art. 20(1)). A suspension that comes from
 * Serika Accounts is appealed there.
 */
export async function createAppeal(userId: string, targetType: 'strike' | 'restriction' | 'ban', targetId: string | null, message: string): Promise<{ appeal: Appeal } | { error: string; status: number; code?: string }> {
  const uid = normalizeId(userId);
  let decidedAt: Date | null;
  if (targetType === 'ban') {
    const user = await User.findById(userId);
    if (!user?.isBanned) return { error: 'Your account is not suspended', status: 400 };
    if (normalizeBanSource(user.banSource) === 'accounts') {
      return { error: 'This suspension applies to your whole Serika account. Appeal it on your Serika account standing page.', status: 409, code: 'appeal_at_accounts' };
    }
    targetId = null;
    decidedAt = await suspensionStartedAt(userId);
  } else {
    if (!targetId) return { error: 'Pick what you are appealing', status: 400 };
    const table = targetType === 'strike' ? schema.accountStrikes : schema.accountRestrictions;
    const [row] = await db.select({ id: table.id, userId: table.userId, createdAt: table.createdAt }).from(table).where(eq(table.id, normalizeId(targetId))).limit(1);
    if (!row || normalizeId(row.userId) !== uid) return { error: 'Not found', status: 404 };
    decidedAt = row.createdAt;
  }
  if (!isWithinAppealWindow(decidedAt)) {
    return { error: `The time to appeal this has passed. Appeals are open for 6 months, until ${appealDeadline(decidedAt!).toISOString().slice(0, 10)}.`, status: 403, code: 'appeal_window_closed' };
  }
  const existing = (await listAppealsForUser(userId)).find((a) => a.targetType === targetType && (targetId ? a.targetId === normalizeId(targetId) : !a.targetId));
  if (existing && existing.status === 'open') return { error: 'You already have an open appeal for this', status: 409 };
  if (existing && existing.status === 'denied') return { error: 'This appeal was already reviewed', status: 409 };
  const [appeal] = await db.insert(schema.accountAppeals).values({
    userId: uid,
    targetType,
    targetId: targetId ? normalizeId(targetId) : null,
    message: await encryptField(message),
  }).returning();
  const ref = await refForAppeal(appeal);
  if (ref) await (await standingClient()).mirrorAppealStatus(uid, ref, 'open').catch(() => {});
  return { appeal: await decryptRow(APPEAL_FIELDS, appeal) };
}

export class AppealDecisionError extends Error {
  constructor(message: string, readonly status = 403) {
    super(message);
  }
}

export async function getAppeal(appealId: string): Promise<Appeal | null> {
  const [appeal] = await db.select().from(schema.accountAppeals).where(eq(schema.accountAppeals.id, normalizeId(appealId))).limit(1);
  return decryptRow(APPEAL_FIELDS, appeal ?? null);
}

/**
 * Staff decision (safety.review). Approving lifts what was appealed (revokes
 * the strike, lifts the restriction, unsuspends) here and at accounts; the
 * appeal state is mirrored to accounts either way.
 */
export async function decideAppeal(appealId: string, approve: boolean, staffId: string, note: string | null): Promise<Appeal | null> {
  const appeal = await getAppeal(appealId);
  if (!appeal || appeal.status !== 'open') return null;
  // Claim it first so two reviewers can't both act on it.
  const [claimed] = await db.update(schema.accountAppeals)
    .set({ status: 'deciding', reviewedBy: normalizeId(staffId) })
    .where(and(eq(schema.accountAppeals.id, appeal.id), eq(schema.accountAppeals.status, 'open')))
    .returning();
  if (!claimed) return null;
  // Only a super admin may restore a staff account (as StaffRole.unban).
  if (approve && appeal.targetType === 'ban' && !(await canActOnStaffTarget(staffId, appeal.userId))) {
    await db.update(schema.accountAppeals).set({ status: 'open', reviewedBy: null }).where(eq(schema.accountAppeals.id, appeal.id));
    throw new AppealDecisionError('Only a super administrator can restore a staff account', 403);
  }
  const ref = await refForAppeal(appeal);
  if (ref) await (await standingClient()).mirrorAppealStatus(appeal.userId, ref, approve ? 'approved' : 'denied').catch(() => {});
  let stillSuspendedByAccounts = false;
  if (approve) {
    if (appeal.targetType === 'strike' && appeal.targetId) await revokeStrike(appeal.targetId, staffId, 'Appeal approved', 'appeal_approved');
    if (appeal.targetType === 'restriction' && appeal.targetId) await liftRestriction(appeal.targetId, staffId, 'appeal_approved');
    if (appeal.targetType === 'ban') {
      ({ stillSuspendedByAccounts } = await unsuspendAccount(appeal.userId, { by: staffId, cause: 'appeal_approved' }));
      // Strikes that led to an automatic suspension stop counting too, or the
      // next strike would suspend again immediately.
      const active = (await listStrikes(appeal.userId)).filter((s) => isStrikeActive(s));
      for (const s of active) await revokeStrike(s.id, staffId, 'Suspension appeal approved', 'appeal_approved');
    }
  }
  const [row] = await db.update(schema.accountAppeals)
    .set({ status: approve ? 'approved' : 'denied', staffNote: await encryptField(note?.slice(0, 1000) ?? null), reviewedBy: normalizeId(staffId), reviewedAt: new Date() })
    .where(eq(schema.accountAppeals.id, appeal.id))
    .returning();
  const { sendSystemDM } = await import('@/lib/services/systemNotify');
  void sendSystemDM(appeal.userId, [
    approve ? '**✅ Your appeal was approved**' : '**Your appeal was reviewed**',
    '',
    approve
      ? (appeal.targetType === 'ban'
        ? (stillSuspendedByAccounts
          ? 'Your SerikaCord suspension was lifted, but your Serika account is still suspended. You can appeal that on your Serika account standing page.'
          : 'Your account has been restored. Welcome back!')
        : 'The action on your account has been removed.')
      : 'After review, the action on your account stays in place.',
    ...(note ? ['', `**Note from the Trust & Safety team:** ${note}`] : []),
  ].join('\n'), { kind: 'safety' }).catch(() => {});
  return decryptRow(APPEAL_FIELDS, row ?? null);
}

// ─── Staff queries ────────────────────────────────────────────────────────────

export async function listIncidents(filter: { status?: string; kind?: string; userId?: string; limit?: number }): Promise<Incident[]> {
  const conds: SQL[] = [];
  if (filter.status && filter.status !== 'all') conds.push(eq(schema.safetyIncidents.status, filter.status));
  if (filter.kind && filter.kind !== 'all') conds.push(eq(schema.safetyIncidents.kind, filter.kind));
  if (filter.userId) conds.push(eq(schema.safetyIncidents.userId, normalizeId(filter.userId)));
  let q = db.select().from(schema.safetyIncidents).$dynamic();
  if (conds.length) q = q.where(and(...conds));
  return decryptRows(INCIDENT_FIELDS, await q.orderBy(desc(schema.safetyIncidents.createdAt)).limit(Math.min(200, filter.limit ?? 100)));
}

export async function updateIncident(id: string, staffId: string, patch: { status?: string; notes?: string | null; ncmecReportId?: string | null }): Promise<Incident | null> {
  const set: Partial<typeof schema.safetyIncidents.$inferInsert> = { reviewedBy: normalizeId(staffId), reviewedAt: new Date() };
  if (patch.status) set.status = patch.status;
  if (patch.notes !== undefined) set.notes = await encryptField(patch.notes?.slice(0, 2000) ?? null);
  if (patch.ncmecReportId !== undefined) {
    set.ncmecReportId = patch.ncmecReportId?.slice(0, 100) ?? null;
    set.ncmecReportedAt = patch.ncmecReportId ? new Date() : null;
  }
  const [row] = await db.update(schema.safetyIncidents).set(set).where(eq(schema.safetyIncidents.id, normalizeId(id))).returning();
  return decryptRow(INCIDENT_FIELDS, row ?? null);
}

export async function listAppeals(status: string, limit = 100): Promise<Appeal[]> {
  let q = db.select().from(schema.accountAppeals).$dynamic();
  if (status && status !== 'all') q = q.where(eq(schema.accountAppeals.status, status));
  return decryptRows(APPEAL_FIELDS, await q.orderBy(desc(schema.accountAppeals.createdAt)).limit(Math.min(200, limit)));
}

export async function trustSafetyStats(): Promise<Record<string, number>> {
  const since = new Date(Date.now() - 30 * 24 * 3600_000);
  const count = async (q: Promise<Array<{ n: number }>>) => Number((await q.catch(() => [{ n: 0 }]))[0]?.n ?? 0);
  const [openIncidents, csam30d, scam30d, openAppeals, activeRestrictions, activeStrikes, hashes, suspended] = await Promise.all([
    count(db.select({ n: sql<number>`count(*)::int` }).from(schema.safetyIncidents).where(eq(schema.safetyIncidents.status, 'open'))),
    count(db.select({ n: sql<number>`count(*)::int` }).from(schema.safetyIncidents).where(and(eq(schema.safetyIncidents.kind, 'csam'), gt(schema.safetyIncidents.createdAt, since)))),
    count(db.select({ n: sql<number>`count(*)::int` }).from(schema.safetyIncidents).where(and(eq(schema.safetyIncidents.kind, 'scam_image'), gt(schema.safetyIncidents.createdAt, since)))),
    count(db.select({ n: sql<number>`count(*)::int` }).from(schema.accountAppeals).where(eq(schema.accountAppeals.status, 'open'))),
    count(db.select({ n: sql<number>`count(*)::int` }).from(schema.accountRestrictions).where(and(isNull(schema.accountRestrictions.liftedAt), gt(schema.accountRestrictions.until, new Date())))),
    count(db.select({ n: sql<number>`count(*)::int` }).from(schema.accountStrikes).where(and(isNull(schema.accountStrikes.revokedAt), or(isNull(schema.accountStrikes.expiresAt), gt(schema.accountStrikes.expiresAt, new Date()))!))),
    count(db.select({ n: sql<number>`count(*)::int` }).from(schema.scamImageHashes)),
    count(db.select({ n: sql<number>`count(*)::int` }).from(schema.users).where(eq(schema.users.isBanned, true))),
  ]);
  return { openIncidents, csam30d, scam30d, openAppeals, activeRestrictions, activeStrikes, hashes, suspended, photoDnaEnabled: photoDnaConfigured() ? 1 : 0 };
}

/** Basic user cards for staff lists. */
export async function userCards(ids: string[]): Promise<Map<string, { id: string; username: string; displayName: string | null; avatar: string | null; isBanned: boolean }>> {
  const unique = [...new Set(ids.filter(Boolean).map((i) => normalizeId(i)))];
  if (unique.length === 0) return new Map();
  const rows = await db.select({ id: schema.users.id, username: schema.users.username, displayName: schema.users.displayName, avatar: schema.users.avatar, isBanned: schema.users.isBanned })
    .from(schema.users).where(inArray(schema.users.id, unique));
  return new Map(rows.map((r) => [normalizeId(r.id), { ...r, displayName: r.displayName ?? null, avatar: r.avatar ?? null, isBanned: Boolean(r.isBanned) }]));
}

/** Owner of a strike / restriction (for the "not on your own record" checks). */
export async function recordOwner(kind: 'strike' | 'restriction', id: string): Promise<string | null> {
  const table = kind === 'strike' ? schema.accountStrikes : schema.accountRestrictions;
  const [row] = await db.select({ userId: table.userId }).from(table).where(eq(table.id, normalizeId(id))).limit(1);
  return row?.userId ?? null;
}

/** Staff search by username / display name prefix; minimal columns. */
export async function searchUsersForStaff(q: string) {
  const like = `${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  return db.select({ id: schema.users.id, username: schema.users.username, displayName: schema.users.displayName, avatar: schema.users.avatar, isBanned: schema.users.isBanned })
    .from(schema.users)
    .where(or(ilike(schema.users.username, like), ilike(schema.users.displayName, like)))
    .limit(20);
}
