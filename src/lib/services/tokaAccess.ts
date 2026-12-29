// Toka access of applications (table toka_api_access) and the calls to Toka
// that approved bots make through the bot API. Rules: src/lib/toka/access.ts.
// Toka is told who the bot is and trusts it because of the shared service key;
// it never gets the bot's token.
import { sql } from 'drizzle-orm';
import { config } from '@/lib/config';
import { db } from '@/lib/db/postgres';
import { ensureSchema } from '@/lib/db/schemaGuard';
import { BoundedMap } from '@/lib/utils/boundedMap';
import type { TokaAccess, TokaStatus, TokaTarget } from '@/lib/toka/access';

const g = globalThis as unknown as { __tokaAccessSchema?: Promise<void> | null };

/** Creates the table when it's missing. Only the Toka routes need it, so they wait for it, not the boot. */
export function ensureTokaAccessSchema(): Promise<void> {
  g.__tokaAccessSchema ??= ensureSchema(
    'toka-access',
    { tables: { toka_api_access: ['application_id', 'status', 'purpose', 'requested_by', 'requested_at', 'reviewed_by', 'reviewed_at', 'note'] } },
    async () => {
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS toka_api_access (
          application_id uuid PRIMARY KEY,
          status text NOT NULL DEFAULT 'pending',
          purpose text NOT NULL,
          requested_by uuid NOT NULL,
          requested_at timestamp NOT NULL DEFAULT now(),
          reviewed_by uuid,
          reviewed_at timestamp,
          note text
        )`);
      await db.execute(sql`CREATE INDEX IF NOT EXISTS toka_api_access_status_idx ON toka_api_access (status, requested_at)`);
    },
    { attempts: 3 },
  ).catch((error) => {
    g.__tokaAccessSchema = null;
    throw error;
  });
  return g.__tokaAccessSchema;
}

type Row = Record<string, unknown>;
const rowsOf = (r: unknown): Row[] => (r as { rows?: Row[] })?.rows ?? (Array.isArray(r) ? (r as Row[]) : []);
const date = (v: unknown) => (v ? new Date(v as string | Date) : null);

const toAccess = (r: Row): TokaAccess => ({
  status: String(r.status) as TokaStatus,
  purpose: String(r.purpose),
  requestedAt: date(r.requested_at)!,
  reviewedAt: date(r.reviewed_at),
  note: (r.note as string | null) ?? null,
});

export async function getTokaAccess(appId: string): Promise<TokaAccess | null> {
  await ensureTokaAccessSchema();
  const [row] = rowsOf(await db.execute(sql`SELECT * FROM toka_api_access WHERE application_id = ${appId}`));
  return row ? toAccess(row) : null;
}

// Every bot request asks; a revoked bot is out within this long on the other instance too.
const APPROVED_TTL_MS = 30_000;
const approved = new BoundedMap<string, { yes: boolean; until: number }>(5_000);

export async function hasTokaAccess(appId: string): Promise<boolean> {
  const hit = approved.get(appId);
  if (hit && hit.until > Date.now()) return hit.yes;
  const yes = (await getTokaAccess(appId))?.status === 'approved';
  approved.set(appId, { yes, until: Date.now() + (yes ? APPROVED_TTL_MS : 5_000) });
  return yes;
}

let bots: { ids: string[]; until: number } | null = null;
/** Bot users of every approved application, for events. */
export async function approvedTokaBots(): Promise<string[]> {
  if (bots && bots.until > Date.now()) return bots.ids;
  await ensureTokaAccessSchema();
  const rows = rowsOf(await db.execute(sql`
    SELECT a.bot_id::text AS id FROM toka_api_access t JOIN applications a ON a.id = t.application_id
    WHERE t.status = 'approved' AND a.bot_id IS NOT NULL LIMIT 1000`));
  bots = { ids: rows.map((r) => String(r.id).toLowerCase()), until: Date.now() + 15_000 };
  return bots.ids;
}

/** Stores a request. False when another one got there first. */
export async function requestTokaAccess(appId: string, userId: string, purpose: string): Promise<boolean> {
  await ensureTokaAccessSchema();
  const rows = rowsOf(await db.execute(sql`
    INSERT INTO toka_api_access (application_id, status, purpose, requested_by)
    VALUES (${appId}, 'pending', ${purpose}, ${userId})
    ON CONFLICT (application_id) DO UPDATE
      SET status = 'pending', purpose = EXCLUDED.purpose, requested_by = EXCLUDED.requested_by, requested_at = now(),
          reviewed_by = NULL, reviewed_at = NULL, note = NULL
      WHERE toka_api_access.status IN ('rejected', 'revoked')
    RETURNING application_id`));
  approved.delete(appId);
  bots = null;
  return rows.length > 0;
}

/** Stores a decision, unless someone else changed it since it was read. */
export async function decideTokaAccess(appId: string, from: TokaStatus, to: TokaStatus, staffId: string, note: string | null): Promise<boolean> {
  await ensureTokaAccessSchema();
  const rows = rowsOf(await db.execute(sql`
    UPDATE toka_api_access SET status = ${to}, reviewed_by = ${staffId}, reviewed_at = now(), note = ${note}
    WHERE application_id = ${appId} AND status = ${from} RETURNING application_id`));
  approved.delete(appId);
  bots = null;
  return rows.length > 0;
}

export async function listTokaAccess(status: TokaStatus): Promise<Array<TokaAccess & { appId: string }>> {
  await ensureTokaAccessSchema();
  const rows = rowsOf(await db.execute(sql`
    SELECT * FROM toka_api_access WHERE status = ${status}
    ORDER BY ${status === 'pending' ? sql`requested_at ASC` : sql`reviewed_at DESC NULLS LAST`} LIMIT 100`));
  return rows.map((r) => ({ ...toAccess(r), appId: String(r.application_id) }));
}

export async function countTokaRequests(): Promise<number> {
  await ensureTokaAccessSchema();
  const [row] = rowsOf(await db.execute(sql`SELECT count(*)::int AS n FROM toka_api_access WHERE status = 'pending'`));
  return Number(row?.n ?? 0);
}

// ─── Calls to Toka ───────────────────────────────────────────────────────────

const TIMEOUT_MS = 20_000;

export interface TokaBot { id: string; username: string; displayName?: string | null; avatar?: string | null }

/** Sends one request to Toka as this bot. Null when Toka can't be reached. */
export async function callToka(
  bot: TokaBot,
  target: TokaTarget,
  body: Record<string, unknown> | FormData | null,
  fetchImpl: typeof fetch = fetch,
): Promise<{ status: number; body: unknown } | null> {
  if (!config.TOKA_URL || !process.env.AUTH_INTERNAL_KEY && !process.env.AUTH_SERVICE_INTERNAL_KEY) return null;
  const who = {
    id: bot.id,
    username: bot.username,
    name: bot.displayName || bot.username,
    ...(bot.avatar && /^https:\/\//.test(bot.avatar) ? { avatar: bot.avatar } : {}),
  };
  const headers: Record<string, string> = {
    accept: 'application/json',
    'user-agent': 'SerikaCord-BotAPI',
    'x-service-key': config.ACCOUNTS_SERVICE_KEY,
    'x-serika-bot': Buffer.from(JSON.stringify(who)).toString('base64url'),
  };
  if (target.body === 'json' || target.body === 'profile') headers['content-type'] = 'application/json';
  try {
    const res = await fetchImpl(`${config.TOKA_URL}${target.path}${target.query}`, {
      method: target.method,
      headers,
      body: target.body === 'json' || target.body === 'profile' ? JSON.stringify(body ?? {}) : target.body === 'file' ? (body as FormData) : undefined,
      // The key goes to Toka and nowhere else.
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  } catch (error) {
    console.error('[toka] unreachable:', (error as Error)?.message ?? error);
    return null;
  }
}
