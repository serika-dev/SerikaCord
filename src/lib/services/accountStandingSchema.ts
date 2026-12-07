// Boot-time schema ensure for the Serika-wide account standing columns on
// users (ban_source, standing_cache, standing_version). Mirrors the users part
// of drizzle/manual_account_standing.sql. Additive + idempotent; nullable
// columns without a default are a metadata-only change on PostgreSQL. They are
// named in every Drizzle select on users (src/lib/db/schema.ts), so this runs
// in initializeAPI() before anything reads a user row, and boot fails when it
// can't be completed (lib/db/schemaGuard), leaving the old instance serving.
// The strike / restriction columns and the outbox table are ensured with the
// rest of Trust & Safety (ensureTrustSafetySchema).
import { sql } from 'drizzle-orm';
import { ensureSchema, withLockTimeout } from '@/lib/db/schemaGuard';

const g = globalThis as unknown as { __accountStandingUserSchema?: Promise<void> | null };

export function ensureAccountStandingUserSchema(): Promise<void> {
  if (g.__accountStandingUserSchema) return g.__accountStandingUserSchema;
  g.__accountStandingUserSchema = ensureSchema('account-standing', { tables: { users: ['ban_source', 'standing_cache', 'standing_version'] } }, () => withLockTimeout([
    sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS "ban_source" text`,
    sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS "standing_cache" jsonb`,
    sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS "standing_version" integer`,
  ]), { backoffMs: (a) => Math.min(5_000, 500 * a) }).catch((err) => {
    g.__accountStandingUserSchema = null;
    throw err;
  });
  return g.__accountStandingUserSchema;
}
