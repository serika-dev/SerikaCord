// Rate limits and suspensions of API callers (table api_suspensions).
// Rules: src/lib/security/apiSuspension.ts and botRateLimit.ts. Used by the
// bot API, /api/v1, webhooks, interaction replies and the gateway.
//
// When the database or Redis can't be reached nobody is suspended.
import { sql } from 'drizzle-orm';
import { db } from '@/lib/db/postgres';
import { ensureSchema } from '@/lib/db/schemaGuard';
import { checkRateLimit, getRateLimiter } from '@/lib/security';
import {
  API_IGNORED_LIMITS, API_WARN_AT, ignoredMessage, SUPPORT_EMAIL, SUSPENDED_BODY, WaitBook, type ApiSubject,
} from '@/lib/security/apiSuspension';
import { rateLimitedResponse, rateLimitHeaders, type BotBucket } from '@/lib/security/botRateLimit';
import { BoundedMap } from '@/lib/utils/boundedMap';

const g = globalThis as unknown as { __apiSuspensionSchema?: Promise<void> | null };

export function ensureApiSuspensionSchema(): Promise<void> {
  g.__apiSuspensionSchema ??= ensureSchema(
    'api-suspensions',
    { tables: { api_suspensions: ['subject', 'application_id', 'user_id', 'reason', 'times', 'suspended_at', 'lifted_at', 'lifted_by', 'note'] } },
    async () => {
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS api_suspensions (
          subject text PRIMARY KEY,
          application_id uuid,
          user_id uuid,
          reason text NOT NULL,
          times integer NOT NULL DEFAULT 1,
          suspended_at timestamptz NOT NULL DEFAULT now(),
          lifted_at timestamptz,
          lifted_by uuid,
          note text
        )`);
      await db.execute(sql`CREATE INDEX IF NOT EXISTS api_suspensions_active_idx ON api_suspensions (suspended_at) WHERE lifted_at IS NULL`);
    },
    { attempts: 3 },
  ).catch((error) => {
    g.__apiSuspensionSchema = null;
    throw error;
  });
  return g.__apiSuspensionSchema;
}

type Row = Record<string, unknown>;
const rowsOf = (r: unknown): Row[] => (r as { rows?: Row[] })?.rows ?? (Array.isArray(r) ? (r as Row[]) : []);

export interface ApiSuspension {
  subject: ApiSubject;
  applicationId: string | null;
  userId: string | null;
  reason: string;
  times: number;
  suspendedAt: Date;
}
const toSuspension = (r: Row): ApiSuspension => ({
  subject: String(r.subject) as ApiSubject,
  applicationId: (r.application_id as string | null) ?? null,
  userId: (r.user_id as string | null) ?? null,
  reason: String(r.reason),
  times: Number(r.times),
  suspendedAt: new Date(r.suspended_at as string | Date),
});

// Every API request asks. The other instance follows within this long.
const TTL_MS = 15_000;
const known = new BoundedMap<string, { value: ApiSuspension | null; until: number }>(20_000);

export async function getApiSuspension(subject: ApiSubject): Promise<ApiSuspension | null> {
  const hit = known.get(subject);
  if (hit && hit.until > Date.now()) return hit.value;
  let value: ApiSuspension | null = null;
  try {
    await ensureApiSuspensionSchema();
    const [row] = rowsOf(await db.execute(sql`SELECT * FROM api_suspensions WHERE subject = ${subject} AND lifted_at IS NULL`));
    value = row ? toSuspension(row) : null;
  } catch (error) {
    console.error('[api-access] lookup failed:', (error as Error)?.message ?? error);
    value = hit?.value ?? null;
  }
  known.set(subject, { value, until: Date.now() + TTL_MS });
  return value;
}

/** Who a request belongs to. `userId` gets the messages about it. */
export interface ApiCaller { subject: ApiSubject; userId: string; applicationId: string | null; name: string }

type OwnedApp = { id: string; ownerId: string; name: string };
export const appCaller = (app: OwnedApp): ApiCaller =>
  ({ subject: `user:${app.ownerId.toLowerCase()}`, userId: app.ownerId, applicationId: app.id, name: app.name });

/** The caller behind an application id, for routes that carry no bot token. */
export async function callerOfApp(appId: string): Promise<ApiCaller | null> {
  const { Application } = await import('@/lib/models');
  const app = await Application.findById(appId);
  return app ? appCaller(app as OwnedApp) : null;
}

/** Suspends once; a second call while suspended changes nothing. */
export async function suspendApiAccess(who: ApiCaller, reason: string): Promise<boolean> {
  await ensureApiSuspensionSchema();
  const rows = rowsOf(await db.execute(sql`
    INSERT INTO api_suspensions (subject, application_id, user_id, reason)
    VALUES (${who.subject}, ${who.applicationId}, ${who.userId}, ${reason})
    ON CONFLICT (subject) DO UPDATE
      SET application_id = EXCLUDED.application_id, user_id = EXCLUDED.user_id, reason = EXCLUDED.reason,
          times = api_suspensions.times + 1, suspended_at = now(), lifted_at = NULL, lifted_by = NULL, note = NULL
      WHERE api_suspensions.lifted_at IS NOT NULL
    RETURNING subject`));
  known.delete(who.subject);
  if (rows.length === 0) return false;
  console.warn(`[api-access] suspended ${who.subject}: ${reason}`);
  void tell(who, [
    '**🚫 Your API access is suspended**', '', ...what(who, 'kept sending requests after being told to wait'), '',
    who.subject.startsWith('user:')
      ? 'None of your applications can use the API or the gateway until this is lifted. Your SerikaCord account is not affected.'
      : 'Your SerikaCord account is not affected.',
    '', `Fix the cause first, then contact **${SUPPORT_EMAIL}** to get it back.`,
  ]);
  return true;
}

export async function restoreApiAccess(subject: ApiSubject, staffId: string, note: string | null): Promise<ApiSuspension | null> {
  await ensureApiSuspensionSchema();
  const [row] = rowsOf(await db.execute(sql`
    UPDATE api_suspensions SET lifted_at = now(), lifted_by = ${staffId}, note = ${note}
    WHERE subject = ${subject} AND lifted_at IS NULL RETURNING *`));
  known.delete(subject);
  if (!row) return null;
  // Start counting from zero, or the next mistake suspends them again.
  await getRateLimiter('apiIgnored', API_IGNORED_LIMITS.apiIgnored).delete(subject).catch(() => {});
  const s = toSuspension(row);
  if (s.userId) void tell({ userId: s.userId }, ['**✅ Your API access is back**', '', 'Please wait for `retry_after` after every 429, or it will be suspended again.']);
  return s;
}

export async function listApiSuspensions(): Promise<ApiSuspension[]> {
  await ensureApiSuspensionSchema();
  return rowsOf(await db.execute(sql`SELECT * FROM api_suspensions WHERE lifted_at IS NULL ORDER BY suspended_at DESC LIMIT 200`)).map(toSuspension);
}

const what = (who: ApiCaller, did: string) => [who.subject.startsWith('webhook:')
  ? `The webhook **${who.name}** ${did}.`
  : who.subject.startsWith('grant:') ? `Requests made for you by the app **${who.name}** ${did}.` : `Your application **${who.name}** ${did}.`];

async function tell(who: { userId: string }, lines: string[]): Promise<void> {
  try {
    const { sendSystemDM } = await import('./systemNotify');
    await sendSystemDM(who.userId, lines.join('\n'), { kind: 'system' });
  } catch (error) {
    console.error('[api-access] message failed:', (error as Error)?.message ?? error);
  }
}

const waits = new WaitBook();

/**
 * Call when a request was refused by a limit. Counts it when the caller had
 * been told to wait, warns the owner, and suspends at the limit. Returns how
 * many waits were ignored so far, or 0 when this one wasn't.
 */
export async function noteRefusal(who: ApiCaller, bucket: string, retryAfterMs: number): Promise<number> {
  if (!waits.refused(`${who.subject}|${bucket}`, retryAfterMs)) return 0;
  const max = API_IGNORED_LIMITS.apiIgnored.points;
  const r = await checkRateLimit('apiIgnored', who.subject);
  const count = r.success ? max - (r.remaining ?? max) : max;
  try {
    if (count >= max) await suspendApiAccess(who, `Ignored ${max} rate limit waits within 10 minutes`);
    else if (count === API_WARN_AT && (await checkRateLimit('apiIgnoredWarning', who.subject)).success) {
      void tell(who, [
        '**⚠️ Your API access is about to be suspended**', '', ...what(who, 'keeps sending requests after being told to wait'), '',
        `Wait for \`retry_after\` after every 429. At ${max} ignored waits within 10 minutes, API access is suspended and only support can give it back.`,
        '', 'How it works: https://serika.chat/developers/docs/topics/rate-limits',
      ]);
    }
  } catch (error) {
    console.error('[api-access] suspending failed:', (error as Error)?.message ?? error);
  }
  return count;
}

export interface ApiAnswer { status: number; body: unknown; headers: Record<string, string> }
export const suspendedAnswer = (): ApiAnswer => ({ status: 403, body: SUSPENDED_BODY, headers: {} });

/** The 429 for a refused request, after counting it. */
export async function refusedAnswer(who: ApiCaller, bucket: string, retryAfterSeconds: number, global = false): Promise<ApiAnswer> {
  const ignored = await noteRefusal(who, bucket, retryAfterSeconds * 1000);
  const limited = rateLimitedResponse({ retryAfterSeconds, global });
  return { status: 429, body: ignored ? { ...limited.body, message: ignoredMessage(ignored) } : limited.body, headers: limited.headers };
}

/** Suspension and limits of one request: an answer to send right away, or the headers for the real one. */
export async function guardApiRequest(who: ApiCaller, buckets: BotBucket[]): Promise<{ answer: ApiAnswer } | { headers: Record<string, string> }> {
  if (await getApiSuspension(who.subject)) return { answer: suspendedAnswer() };
  let headers: Record<string, string> | null = null;
  for (const b of buckets) {
    const r = await checkRateLimit(b.limiter, b.key);
    const resetAfterSeconds = (r.resetAfterMs ?? (r.retryAfter ?? 1) * 1000) / 1000;
    if (!r.success) {
      const answer = await refusedAnswer(who, `${b.limiter}:${b.key}`, resetAfterSeconds, b.global);
      // The route keeps its own bucket id, whichever limit refused it: libraries file routes by it.
      return { answer: { ...answer, headers: { ...rateLimitHeaders({ limit: b.limit, remaining: 0, resetAfterSeconds, bucket: buckets[0].bucket }), ...answer.headers } } };
    }
    headers ??= rateLimitHeaders({ limit: b.limit, remaining: r.remaining ?? 0, resetAfterSeconds, bucket: b.bucket });
  }
  return { headers: headers ?? {} };
}

/** The API caller of a request (bot token or OAuth2 token) and the key its limits count under. Null for anyone else. */
export async function callerOfRequest(authorization: string | undefined): Promise<{ who: ApiCaller; key: string } | null> {
  if (!authorization) return null;
  const { parseBearer } = await import('@/lib/oauth/scopes');
  const bearer = parseBearer(authorization);
  if (bearer) {
    const { resolveBearerToken } = await import('./oauth2Tokens');
    const grant = await resolveBearerToken(bearer);
    const app = grant && await callerOfApp(grant.applicationId);
    if (!grant || !app) return null;
    // client_credentials acts as the owner. Any other token may be in the
    // user's own hands, so it can't get the whole application suspended.
    const who: ApiCaller = grant.grantType === 'client_credentials'
      ? app
      : { ...app, subject: `grant:${grant.applicationId.toLowerCase()}:${grant.userId.toLowerCase()}`, userId: grant.userId };
    return { who, key: `oauth:${grant.applicationId}:${grant.userId}` };
  }
  const { resolveBotToken } = await import('./botTokens');
  const app = await resolveBotToken(authorization.replace(/^Bot\s+/i, '').trim());
  return app?.botId ? { who: appCaller(app as OwnedApp), key: app.botId } : null;
}
