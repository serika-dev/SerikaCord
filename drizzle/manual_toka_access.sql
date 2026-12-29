-- Which applications may use Toka through the bot API (/api/v10/toka/*).
-- Additive + idempotent. Also applied automatically at boot by
-- ensureTokaAccessSchema() (src/lib/services/tokaAccess.ts).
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
);
-- Access taken away by staff stays away, also from verified apps.
ALTER TABLE toka_api_access ADD COLUMN IF NOT EXISTS blocked boolean NOT NULL DEFAULT false;
UPDATE toka_api_access SET blocked = true WHERE status = 'revoked' AND NOT blocked;
CREATE INDEX IF NOT EXISTS toka_api_access_status_idx ON toka_api_access (status, requested_at);
