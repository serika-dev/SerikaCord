// Serika-wide account standing: SerikaCord's side of Serika Accounts'
// standing API (serika-accounts docs/STANDING_API.md).
//
//   Outbound  Trust & Safety actions (strikes, restrictions, suspensions, their
//             revocations and appeal states) are written to
//             account_standing_outbox and sent to accounts at once; failures
//             are retried by startAccountsStandingOutbox() with backoff.
//             Reporting never blocks or fails a local action: local enforcement
//             is the safety net when accounts is down.
//   Inbound   applyAccountsStanding() stores the standing accounts sends
//             (webhook /api/internal/standing-changed, verify, report replies)
//             on users.standing_cache / standing_version, and mirrors an
//             accounts suspension onto users.is_banned with ban_source
//             'accounts'. Accounts only ever lifts a ban it set.
//
// Keys: SERIKACORD_SERVICE_KEY (per-product key; also signs the webhooks),
// else the shared accounts key with `x-serika-product: serikacord`.
// Accounts ids: a SerikaCord user's id is their accounts ObjectId padded into a
// UUID (accountsIdFromUserId); users without one (local legacy rows, bots) are
// never reported.
import { and, desc, eq, inArray, like, lte, or, sql } from 'drizzle-orm';
import { config } from '@/lib/config';
import { db, schema } from '@/lib/db/postgres';
import { cache } from '@/lib/db';
import { normalizeId } from '@/lib/db/normalizeId';
import { accountsIdFromUserId } from '@/lib/serikaWishlist';
import {
  OUTBOX_MAX_ATTEMPTS,
  SERIKACORD_PRODUCT_ID,
  accountsBanReason,
  accountsSuspends,
  banChangeFromAccounts,
  isRetryableResponse,
  legacyBanChange,
  parseStandingView,
  retryDelayMs,
  shouldApplyVersion,
  suspensionRefPrefix,
  type CachedStanding,
} from '@/lib/safety/accountsStanding';

const T = schema.accountStandingOutbox;
type OutboxRow = typeof T.$inferSelect;

const REQUEST_TIMEOUT_MS = 5_000;
const SHARED_KEY_DEFAULT = 'serika-internal-auth-key-change-in-production';
/** A row being sent is hidden from other workers for this long. */
const CLAIM_MS = 2 * 60_000;
const POLL_MS = 30_000;
const BATCH = 25;

// ─── Keys and ids ─────────────────────────────────────────────────────────────

/** SerikaCord's own accounts key (calls + webhook signatures), or null. */
export function productServiceKey(): string | null {
  const key = process.env.SERIKACORD_SERVICE_KEY?.trim();
  return key && key.length >= 16 ? key : null;
}

function callKey(): string | null {
  const own = productServiceKey();
  if (own) return own;
  const shared = config.ACCOUNTS_SERVICE_KEY;
  return shared && shared !== SHARED_KEY_DEFAULT ? shared : null;
}

/** The Serika Accounts id of a local user, or null when it has none. */
export function accountsIdForUser(userId: string | null | undefined): string | null {
  if (!userId) return null;
  return accountsIdFromUserId(normalizeId(userId));
}

/** `issuedBy` for a staff member: their accounts id, else a SerikaCord-local marker. */
export function issuerRef(staffId: string | null | undefined): string | undefined {
  if (!staffId) return undefined;
  return accountsIdForUser(staffId) ?? `serikacord:${normalizeId(staffId)}`;
}

/** Where the person reads the decision and appeals it on SerikaCord. */
export function standingCaseUrl(): string {
  const base = (config.FRONTEND_URL || 'https://serika.chat').replace(/\/$/, '');
  return `${base}/channels/@me?settings=account-standing`;
}

// ─── HTTP ─────────────────────────────────────────────────────────────────────

interface StandingResponse {
  status: number; // 0 = network error / timeout
  data: Record<string, unknown>;
}

async function standingFetch(method: 'GET' | 'POST', path: string, body?: unknown): Promise<StandingResponse> {
  const key = callKey();
  if (!key) return { status: 0, data: { error: 'No accounts service key configured' } };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(`${config.ACCOUNTS_API_URL}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'x-service-key': key,
        // Attributes calls made with the shared key; harmless with our own key.
        'x-serika-product': SERIKACORD_PRODUCT_ID,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: res.status, data: data && typeof data === 'object' ? data : {} };
  } catch {
    return { status: 0, data: { error: 'Accounts unreachable' } };
  } finally {
    clearTimeout(timer);
  }
}

// ─── Outbox ───────────────────────────────────────────────────────────────────

export interface ReportPayload {
  kind: 'warning' | 'strike' | 'restriction' | 'suspension';
  scope: string;
  restrictionType?: string;
  ruleId: string;
  reason: string;
  facts: string;
  source: 'staff' | 'automatic' | 'notice' | 'legacy';
  issuedBy?: string;
  automatedDetection?: boolean;
  automatedDecision?: boolean;
  caseUrl?: string;
  appealHost?: string;
  createdAt?: string;
  /** undefined = accounts' default; null = permanent / until lifted. */
  expiresAt?: string | null;
  notifiedAt?: string;
}

export interface RevokePayload {
  reason: string;
  cause?: 'appeal_approved' | 'staff' | 'superseded';
  revokedBy?: string;
}

async function enqueue(row: { userId: string; accountsUserId: string; op: 'report' | 'revoke' | 'appeal'; productRef: string; payload: object }): Promise<OutboxRow | null> {
  try {
    const [inserted] = await db.insert(T).values({
      userId: normalizeId(row.userId),
      accountsUserId: row.accountsUserId,
      op: row.op,
      productRef: row.productRef,
      payload: row.payload,
      // Claimed by this process for the immediate attempt below.
      nextAttemptAt: new Date(Date.now() + CLAIM_MS),
    }).returning();
    return inserted ?? null;
  } catch (err) {
    console.error('[standing] Could not queue a report for accounts:', (err as Error)?.message ?? err);
    return null;
  }
}

function sendSoon(row: OutboxRow | null) {
  // Disabled: rows stay queued and go out once reporting is turned back on.
  if (!row || process.env.ACCOUNTS_STANDING_DISABLED === '1') return;
  void processRow(row).catch((err) => console.error('[standing] Report failed:', (err as Error)?.message ?? err));
}

/** Records an action at accounts (idempotent on productRef). Never throws, never blocks. */
export async function reportStandingAction(localUserId: string, productRef: string, payload: ReportPayload): Promise<void> {
  const accountsUserId = accountsIdForUser(localUserId);
  if (!accountsUserId) return;
  try {
    const [existing] = await db.select({ id: T.id }).from(T)
      .where(and(eq(T.op, 'report'), eq(T.productRef, productRef))).limit(1);
    if (existing) return;
  } catch {
    // Table not there yet: enqueue below fails and logs.
  }
  sendSoon(await enqueue({ userId: localUserId, accountsUserId, op: 'report', productRef, payload }));
}

/** Lifts an action at accounts by our productRef. Never throws, never blocks. */
export async function revokeStandingAction(localUserId: string, productRef: string, payload: RevokePayload): Promise<void> {
  const accountsUserId = accountsIdForUser(localUserId);
  if (!accountsUserId) return;
  sendSoon(await enqueue({ userId: localUserId, accountsUserId, op: 'revoke', productRef, payload }));
}

/** Mirrors the state of an appeal SerikaCord hosts. Never throws, never blocks. */
export async function mirrorAppealStatus(localUserId: string, productRef: string, status: 'open' | 'deciding' | 'approved' | 'denied'): Promise<void> {
  const accountsUserId = accountsIdForUser(localUserId);
  if (!accountsUserId) return;
  sendSoon(await enqueue({ userId: localUserId, accountsUserId, op: 'appeal', productRef, payload: { status } }));
}

/** The productRef of the user's latest reported SerikaCord suspension, or null. */
export async function latestSuspensionRef(localUserId: string): Promise<string | null> {
  try {
    const [row] = await db.select({ ref: T.productRef }).from(T)
      .where(and(eq(T.op, 'report'), eq(T.userId, normalizeId(localUserId)), like(T.productRef, `${suspensionRefPrefix(normalizeId(localUserId))}%`)))
      .orderBy(desc(T.createdAt))
      .limit(1);
    return row?.ref ?? null;
  } catch {
    return null;
  }
}

/** Revokes the user's latest reported SerikaCord suspension (unsuspend / approved ban appeal). */
export async function revokeLatestSuspension(localUserId: string, payload: RevokePayload): Promise<void> {
  // A suspension from before account standing has no report here; the accounts
  // backfill (serika-accounts scripts/backfill-standing.ts) imported it as
  // `legacy-suspension:<user id>`. accounts answers 404 when there is none.
  const ref = (await latestSuspensionRef(localUserId)) ?? `legacy-suspension:${normalizeId(localUserId)}`;
  await revokeStandingAction(localUserId, ref, payload);
}

/** Whether a revoke of one of the user's suspensions is still waiting to reach accounts. */
async function hasPendingSuspensionRevoke(localUserId: string): Promise<boolean> {
  try {
    const [row] = await db.select({ id: T.id }).from(T)
      .where(and(eq(T.op, 'revoke'), eq(T.status, 'pending'), eq(T.userId, normalizeId(localUserId)), or(
        like(T.productRef, `${suspensionRefPrefix(normalizeId(localUserId))}%`),
        eq(T.productRef, `legacy-suspension:${normalizeId(localUserId)}`),
      )))
      .limit(1);
    return Boolean(row);
  } catch {
    return false;
  }
}

async function markSent(row: OutboxRow, accountsActionId?: string | null) {
  await db.update(T).set({ status: 'sent', sentAt: new Date(), lastError: null, attempts: row.attempts + 1, ...(accountsActionId ? { accountsActionId } : {}) })
    .where(eq(T.id, row.id)).catch(() => {});
}

async function markFailed(row: OutboxRow, error: string) {
  console.warn(`[standing] Gave up on ${row.op} ${row.productRef}: ${error}`);
  await db.update(T).set({ status: 'failed', lastError: error.slice(0, 500), attempts: row.attempts + 1 }).where(eq(T.id, row.id)).catch(() => {});
}

async function markRetry(row: OutboxRow, error: string) {
  const attempts = row.attempts + 1;
  if (attempts >= OUTBOX_MAX_ATTEMPTS) return markFailed(row, error);
  await db.update(T).set({ attempts, lastError: error.slice(0, 500), nextAttemptAt: new Date(Date.now() + retryDelayMs(attempts)) })
    .where(eq(T.id, row.id)).catch(() => {});
}

/** Try again later without counting an attempt (waiting on the report it depends on). */
async function defer(row: OutboxRow) {
  await db.update(T).set({ nextAttemptAt: new Date(Date.now() + POLL_MS) }).where(eq(T.id, row.id)).catch(() => {});
}

const errorText = (res: StandingResponse) =>
  `${res.status || 'network'} ${typeof res.data.error === 'string' ? res.data.error : ''} ${typeof res.data.message === 'string' ? res.data.message : ''}`.trim();

async function processRow(row: OutboxRow): Promise<void> {
  let report: OutboxRow | undefined;
  if (row.op !== 'report') {
    // Revokes and appeal states follow the report they are about.
    [report] = await db.select().from(T).where(and(eq(T.op, 'report'), eq(T.productRef, row.productRef))).limit(1);
    if (report?.status === 'pending') return defer(row);
    if (row.op === 'appeal' && (!report || !report.accountsActionId)) return markFailed(row, 'The action was never recorded at accounts');
  }
  const payload = (row.payload ?? {}) as Record<string, unknown>;
  let res: StandingResponse;
  if (row.op === 'report') {
    res = await standingFetch('POST', '/internal/standing/actions', { accountsUserId: row.accountsUserId, productRef: row.productRef, ...payload });
  } else if (row.op === 'revoke') {
    res = await standingFetch('POST', '/internal/standing/actions/by-ref/revoke', { productRef: row.productRef, ...payload });
  } else {
    res = await standingFetch('POST', `/internal/standing/actions/${encodeURIComponent(report!.accountsActionId!)}/appeal`, payload);
  }

  if (res.status >= 200 && res.status < 300) {
    const action = res.data.action as { id?: unknown } | undefined;
    await markSent(row, row.op === 'report' && typeof action?.id === 'string' ? action.id : null);
    if (res.data.standing) await applyAccountsStanding(row.userId, res.data.standing).catch(() => {});
    return;
  }
  // A revoke of something accounts never recorded has nothing to lift.
  if (row.op === 'revoke' && res.status === 404 && res.data.code === 'not_found' && !report) return markFailed(row, 'Nothing to revoke at accounts');
  if (isRetryableResponse(res.status, res.data.code)) return markRetry(row, errorText(res));
  return markFailed(row, errorText(res));
}

const g = globalThis as unknown as { __standingOutboxStarted?: boolean; __standingOutboxRunning?: boolean };

/** One pass: claims due rows (SKIP LOCKED, safe across instances) and sends them in order. Never throws. */
export async function drainStandingOutbox(): Promise<number> {
  if (g.__standingOutboxRunning) return 0;
  g.__standingOutboxRunning = true;
  try {
    const now = new Date();
    const due = db.select({ id: T.id }).from(T)
      .where(and(eq(T.status, 'pending'), lte(T.nextAttemptAt, now)))
      .orderBy(T.createdAt)
      .limit(BATCH)
      .for('update', { skipLocked: true });
    const rows = await db.update(T).set({ nextAttemptAt: new Date(now.getTime() + CLAIM_MS) })
      .where(inArray(T.id, due))
      .returning();
    rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    for (const row of rows) {
      await processRow(row).catch((err) => console.error('[standing] Outbox row failed:', (err as Error)?.message ?? err));
    }
    return rows.length;
  } catch (err) {
    // Table missing (schema not ensured yet) or the database is down: next tick.
    const msg = (err as Error)?.message ?? String(err);
    if (!/does not exist/.test(msg)) console.error('[standing] Outbox pass failed:', msg);
    return 0;
  } finally {
    g.__standingOutboxRunning = false;
  }
}

/** Called once from server.ts. Off with ACCOUNTS_STANDING_DISABLED=1, or when no accounts key is set. */
export function startAccountsStandingOutbox(): void {
  if (g.__standingOutboxStarted) return;
  g.__standingOutboxStarted = true;
  if (process.env.ACCOUNTS_STANDING_DISABLED === '1') {
    console.log('[standing] Reporting to Serika Accounts is off (ACCOUNTS_STANDING_DISABLED=1).');
    return;
  }
  if (!callKey()) {
    console.warn('[standing] No accounts service key: standing reports stay queued.');
    return;
  }
  const first = setTimeout(() => {
    void drainStandingOutbox();
    const timer = setInterval(() => { void drainStandingOutbox(); }, POLL_MS);
    (timer as { unref?: () => void }).unref?.();
  }, 15_000 + Math.floor(Math.random() * 15_000));
  (first as { unref?: () => void }).unref?.();
}

// ─── Inbound: standing from accounts ──────────────────────────────────────────

async function dropUserCache(userId: string) {
  await cache.del(`user:${userId}`).catch(() => {});
  await cache.del(`user:${normalizeId(userId)}`).catch(() => {});
}

export type ApplyResult = 'applied' | 'banned' | 'lifted' | 'stale' | 'unknown_user' | 'invalid';

/**
 * Stores the standing accounts sent for a local user (ignoring versions older
 * than the stored one) and mirrors an accounts suspension onto is_banned:
 * banned with ban_source 'accounts' (sessions revoked, no DM: accounts tells
 * the person), and lifted only when accounts had set it.
 */
export async function applyAccountsStanding(localUserId: string, rawView: unknown): Promise<ApplyResult> {
  const view = parseStandingView(rawView);
  if (!view) return 'invalid';
  const id = normalizeId(localUserId);
  const [user] = await db.select({
    id: schema.users.id,
    isBanned: schema.users.isBanned,
    banSource: schema.users.banSource,
    standingVersion: schema.users.standingVersion,
  }).from(schema.users).where(eq(schema.users.id, id)).limit(1);
  if (!user) return 'unknown_user';
  if (!shouldApplyVersion(user.standingVersion, view.version)) return 'stale';

  let suspended = accountsSuspends(view);
  // A SerikaCord-only suspension accounts still shows because our revoke
  // hasn't reached it yet: don't re-ban someone staff just restored.
  if (suspended && !view.suspended.global && !user.isBanned && await hasPendingSuspensionRevoke(id)) suspended = false;
  const change = banChangeFromAccounts(user, suspended);

  const set: Partial<typeof schema.users.$inferInsert> = { standingCache: view, standingVersion: view.version };
  if (change === 'ban') Object.assign(set, { isBanned: true, banReason: accountsBanReason(view), banSource: 'accounts' });
  if (change === 'lift') Object.assign(set, { isBanned: false, banReason: null, banSource: null });
  // Conditional on the version so two deliveries can't apply out of order.
  const updated = await db.update(schema.users).set(set).where(and(
    eq(schema.users.id, id),
    sql`(${schema.users.standingVersion} IS NULL OR ${schema.users.standingVersion} <= ${view.version})`,
  )).returning({ id: schema.users.id });
  if (updated.length === 0) return 'stale';

  if (change === 'ban') {
    await dropUserCache(id);
    const { revokeAllUserSessions } = await import('@/lib/services/auth');
    await revokeAllUserSessions(id).catch(() => 0);
    return 'banned';
  }
  // The cached user row carries the standing too (and its version, which
  // authenticateRequest compares against verify's).
  await dropUserCache(id);
  return change === 'lift' ? 'lifted' : 'applied';
}

/**
 * Applies a legacy accounts `isBanned` to a local user: a ban revokes their
 * sessions (no DM: accounts tells them); a lift only clears an accounts ban.
 * `undefined` (accounts omitted it) changes nothing.
 */
export async function applyLegacyAccountsBan(localUserId: string, isBanned: unknown, reason: unknown): Promise<'banned' | 'lifted' | 'none'> {
  if (typeof isBanned !== 'boolean') return 'none';
  const id = normalizeId(localUserId);
  const [user] = await db.select({ isBanned: schema.users.isBanned, banSource: schema.users.banSource })
    .from(schema.users).where(eq(schema.users.id, id)).limit(1);
  if (!user) return 'none';
  const set = legacyBanChange(user, isBanned, reason);
  if (!set) return 'none';
  await db.update(schema.users).set({ ...set, updatedAt: new Date() }).where(eq(schema.users.id, id));
  await dropUserCache(id);
  if (set.isBanned) {
    const { revokeAllUserSessions } = await import('@/lib/services/auth');
    await revokeAllUserSessions(id).catch(() => 0);
    return 'banned';
  }
  return 'lifted';
}

/**
 * Accounts refused a token with ACCOUNT_BANNED / PRODUCT_SUSPENDED for a known
 * SerikaCord user: mark them banned (ban_source 'accounts') so they reach the
 * standing page and appeals instead of a bare 401. Returns false for unknown users.
 */
export async function markBannedByAccounts(localUserId: string, refusal: { standing?: unknown; banInfo?: { reason?: unknown } | null }): Promise<boolean> {
  const id = normalizeId(localUserId);
  const view = parseStandingView(refusal.standing);
  if (view) {
    const result = await applyAccountsStanding(id, view).catch(() => 'invalid' as const);
    if (result === 'unknown_user') return false;
  }
  const [user] = await db.select({ isBanned: schema.users.isBanned, banSource: schema.users.banSource })
    .from(schema.users).where(eq(schema.users.id, id)).limit(1);
  if (!user) return false;
  // (The token is refused either way: authenticateRequest only lets it reach
  // allowBanned routes. A restore whose revoke is still on its way stays local.)
  if (!user.isBanned && !(!view?.suspended.global && await hasPendingSuspensionRevoke(id))) {
    const reason = typeof refusal.banInfo?.reason === 'string' ? refusal.banInfo.reason : null;
    await db.update(schema.users)
      .set({ isBanned: true, banReason: (reason?.trim() || accountsBanReason(view)).slice(0, 500), banSource: 'accounts' })
      .where(eq(schema.users.id, id));
    await dropUserCache(id);
  }
  return true;
}

/** The cached Serika-wide standing for the standing page, or null. */
export function cachedStandingOf(user: { standingCache?: unknown } | null | undefined): CachedStanding | null {
  return parseStandingView(user?.standingCache ?? null);
}
