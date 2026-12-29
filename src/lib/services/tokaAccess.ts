// Toka access of applications (table toka_api_access) and the calls to Toka
// that approved bots make through the bot API. Rules: src/lib/toka/access.ts.
// Toka is told who the bot is and trusts it because of the shared service key;
// it never gets the bot's token.
import { sql } from 'drizzle-orm';
import { config } from '@/lib/config';
import { db } from '@/lib/db/postgres';
import { ensureSchema } from '@/lib/db/schemaGuard';
import { BoundedMap } from '@/lib/utils/boundedMap';
import { showsVerified } from '@/lib/appDirectory/listing';
import { tokaAccessOf, type TokaAccess, type TokaStatus, type TokaTarget } from '@/lib/toka/access';

const g = globalThis as unknown as { __tokaAccessSchema?: Promise<void> | null };

/** Creates the table when it's missing. Only the Toka routes need it, so they wait for it, not the boot. */
export function ensureTokaAccessSchema(): Promise<void> {
  g.__tokaAccessSchema ??= ensureSchema(
    'toka-access',
    { tables: { toka_api_access: ['application_id', 'status', 'purpose', 'requested_by', 'requested_at', 'reviewed_by', 'reviewed_at', 'note', 'blocked'] } },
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
          note text,
          blocked boolean NOT NULL DEFAULT false
        )`);
      await db.execute(sql`ALTER TABLE toka_api_access ADD COLUMN IF NOT EXISTS blocked boolean NOT NULL DEFAULT false`);
      await db.execute(sql`UPDATE toka_api_access SET blocked = true WHERE status = 'revoked' AND NOT blocked`);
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
  requestedAt: date(r.requested_at),
  reviewedAt: date(r.reviewed_at),
  note: (r.note as string | null) ?? null,
  blocked: r.blocked === true,
  automatic: false,
});

type App = { id: string; verified?: boolean | null; official?: boolean | null };

/** The stored request or decision, whatever the app's verification says. */
async function storedAccess(appId: string): Promise<TokaAccess | null> {
  await ensureTokaAccessSchema();
  const [row] = rowsOf(await db.execute(sql`SELECT * FROM toka_api_access WHERE application_id = ${appId}`));
  return row ? toAccess(row) : null;
}

export async function getTokaAccess(app: App): Promise<TokaAccess | null> {
  return tokaAccessOf(await storedAccess(app.id), showsVerified(app));
}

// Every bot request asks; a revoked bot is out within this long on the other instance too.
const APPROVED_TTL_MS = 30_000;
const approved = new BoundedMap<string, { yes: boolean; until: number }>(5_000);
// Verifying an app, or taking that back, counts at once.
const cacheKey = (app: App) => `${app.id}:${showsVerified(app)}`;
const forget = (appId: string) => { approved.delete(`${appId}:true`); approved.delete(`${appId}:false`); bots = null; };

export async function hasTokaAccess(app: App): Promise<boolean> {
  const key = cacheKey(app), hit = approved.get(key);
  if (hit && hit.until > Date.now()) return hit.yes;
  const yes = (await getTokaAccess(app))?.status === 'approved';
  approved.set(key, { yes, until: Date.now() + (yes ? APPROVED_TTL_MS : 5_000) });
  return yes;
}

// tokaAccessOf() for lists.
const AUTOMATIC = sql`(a.bot_id IS NOT NULL AND (a.verified IS TRUE OR a.official IS TRUE) AND t.blocked IS NOT TRUE AND t.status IS DISTINCT FROM 'approved')`;
const FROM_APPS = sql`FROM applications a LEFT JOIN toka_api_access t ON t.application_id = a.id`;

let bots: { ids: string[]; until: number } | null = null;
/** Bot users of every application with access, for events. */
export async function approvedTokaBots(): Promise<string[]> {
  if (bots && bots.until > Date.now()) return bots.ids;
  await ensureTokaAccessSchema();
  const rows = rowsOf(await db.execute(sql`
    SELECT a.bot_id::text AS id ${FROM_APPS}
    WHERE a.bot_id IS NOT NULL AND (t.status = 'approved' OR ${AUTOMATIC}) LIMIT 1000`));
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
  forget(appId);
  return rows.length > 0;
}

/**
 * Stores a decision, unless someone else changed it since it was read. Taking
 * access away blocks the app until staff approve it again, verified or not.
 */
export async function decideTokaAccess(app: App & { ownerId: string }, seen: TokaAccess, to: TokaStatus, staffId: string, note: string | null): Promise<boolean> {
  await ensureTokaAccessSchema();
  const blocked = to === 'revoked' ? sql`true` : to === 'approved' ? sql`false` : sql`toka_api_access.blocked`;
  const rows = rowsOf(await db.execute(seen.automatic
    // A verified app may never have asked, so there may be no row yet.
    ? sql`
      INSERT INTO toka_api_access (application_id, status, purpose, requested_by, reviewed_by, reviewed_at, note, blocked)
      VALUES (${app.id}, ${to}, ${seen.purpose}, ${app.ownerId}, ${staffId}, now(), ${note}, ${to === 'revoked'})
      ON CONFLICT (application_id) DO UPDATE
        SET status = EXCLUDED.status, reviewed_by = EXCLUDED.reviewed_by, reviewed_at = now(), note = EXCLUDED.note, blocked = EXCLUDED.blocked
        WHERE toka_api_access.status IN ('pending', 'rejected') AND NOT toka_api_access.blocked
      RETURNING application_id`
    : sql`
      UPDATE toka_api_access SET status = ${to}, reviewed_by = ${staffId}, reviewed_at = now(), note = ${note}, blocked = ${blocked}
      WHERE application_id = ${app.id} AND status = ${seen.status} RETURNING application_id`));
  forget(app.id);
  return rows.length > 0;
}

export async function listTokaAccess(status: TokaStatus): Promise<Array<TokaAccess & { appId: string }>> {
  await ensureTokaAccessSchema();
  // Deleted applications keep their row; there is nothing left to decide.
  const rows = rowsOf(await db.execute(sql`
    SELECT a.id AS app_id, ${AUTOMATIC} AS automatic, t.* ${FROM_APPS}
    WHERE ${status === 'approved' ? sql`(t.status = 'approved' OR ${AUTOMATIC})` : sql`(t.status = ${status} AND NOT ${AUTOMATIC})`}
    ORDER BY ${status === 'pending' ? sql`t.requested_at ASC` : sql`t.reviewed_at DESC NULLS LAST, a.name`} LIMIT 100`));
  return rows.map((r) => ({ ...tokaAccessOf(r.status ? toAccess(r) : null, r.automatic === true)!, appId: String(r.app_id) }));
}

export async function countTokaRequests(): Promise<number> {
  await ensureTokaAccessSchema();
  const [row] = rowsOf(await db.execute(sql`SELECT count(*)::int AS n ${FROM_APPS} WHERE t.status = 'pending' AND NOT ${AUTOMATIC}`));
  return Number(row?.n ?? 0);
}

// ─── Calls to Toka ───────────────────────────────────────────────────────────

const TIMEOUT_MS = 20_000;

export interface TokaBot { id: string; username: string; displayName?: string | null; avatar?: string | null; bio?: string | null; banner?: string | null; /** The application's description. */ about?: string | null }

/** What Toka shows of a bot. Bio and banner are always there, empty when it has none, so taking them off counts too. */
export function tokaBotProfile(bot: TokaBot) {
  const https = (url?: string | null) => (url && /^https:\/\//.test(url) ? url : '');
  return {
    id: bot.id,
    username: bot.username,
    name: bot.displayName || bot.username,
    ...(https(bot.avatar) ? { avatar: https(bot.avatar) } : {}),
    // A bot is described on its application, unless it has a bio of its own. Toka cuts long ones.
    bio: (bot.bio?.trim() || bot.about?.trim() || '').slice(0, 1_000),
    banner: https(bot.banner),
  };
}

/** The profiles of every bot with access. Toka asks every few minutes, so a change here shows there by itself. */
export async function tokaBotProfiles() {
  await ensureTokaAccessSchema();
  const about = new Map(rowsOf(await db.execute(sql`
    SELECT a.bot_id::text AS id, a.description ${FROM_APPS}
    WHERE a.bot_id IS NOT NULL AND (t.status = 'approved' OR ${AUTOMATIC}) LIMIT 1000`))
    .map((r) => [String(r.id).toLowerCase(), (r.description as string | null) ?? '']));
  if (!about.size) return [];
  const { User } = await import('@/lib/models/User');
  const found = await User.find({ id: { in: [...about.keys()] }, isBot: true });
  return found.filter((u) => !u.isBanned).map((u) => tokaBotProfile({ ...(u as TokaBot), about: about.get(u.id.toLowerCase()) }));
}

/** Sends one request to Toka as this bot. Null when Toka can't be reached. */
export async function callToka(
  bot: TokaBot,
  target: TokaTarget,
  body: Record<string, unknown> | FormData | null,
  fetchImpl: typeof fetch = fetch,
): Promise<{ status: number; body: unknown } | null> {
  if (!config.TOKA_URL || !process.env.AUTH_INTERNAL_KEY && !process.env.AUTH_SERVICE_INTERNAL_KEY) return null;
  const who = tokaBotProfile(bot);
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
