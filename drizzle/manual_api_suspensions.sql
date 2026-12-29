-- API access suspended for ignoring rate limits (src/lib/services/apiAccess.ts).
-- Additive + idempotent. Also applied by ensureApiSuspensionSchema() at first use.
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
);
CREATE INDEX IF NOT EXISTS api_suspensions_active_idx ON api_suspensions (suspended_at) WHERE lifted_at IS NULL;
