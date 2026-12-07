-- Serika-wide account standing (Serika Accounts owns one standing per person;
-- SerikaCord reports its actions and reads the standing back). Additive +
-- idempotent. Also applied automatically at boot: the users columns by
-- ensureAccountStandingUserSchema() (src/lib/services/accountStandingSchema.ts,
-- awaited in initializeAPI because every users select names them), the rest by
-- ensureTrustSafetySchema() (src/lib/services/trustSafety.ts).

-- Who set is_banned ('serikacord' | 'accounts' | null = legacy), and the
-- standing accounts last sent with its version.
ALTER TABLE users ADD COLUMN IF NOT EXISTS ban_source text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS standing_cache jsonb;
ALTER TABLE users ADD COLUMN IF NOT EXISTS standing_version integer;

-- Rule (accounts catalogue id) and facts (statement of reasons) per action.
ALTER TABLE account_strikes ADD COLUMN IF NOT EXISTS rule_id text;
ALTER TABLE account_strikes ADD COLUMN IF NOT EXISTS facts text;
ALTER TABLE account_restrictions ADD COLUMN IF NOT EXISTS rule_id text;
ALTER TABLE account_restrictions ADD COLUMN IF NOT EXISTS facts text;

-- Reports to accounts waiting to be sent (and sent report rows, which keep the
-- accounts action id).
CREATE TABLE IF NOT EXISTS account_standing_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  accounts_user_id text NOT NULL,
  op text NOT NULL,
  product_ref text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamp NOT NULL DEFAULT now(),
  last_error text,
  accounts_action_id text,
  created_at timestamp NOT NULL DEFAULT now(),
  sent_at timestamp
);
CREATE INDEX IF NOT EXISTS account_standing_outbox_due_idx ON account_standing_outbox (status, next_attempt_at);
CREATE INDEX IF NOT EXISTS account_standing_outbox_ref_idx ON account_standing_outbox (product_ref);
CREATE INDEX IF NOT EXISTS account_standing_outbox_user_idx ON account_standing_outbox (user_id);
