-- Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
-- Cheese O'Clock rewards app: the app's own tables, beside the shop's (web_orders, site_menu, store_status ...).
-- Every table is prefixed rw_. Ids are uuid (gen_random_uuid()), times timestamptz, money INT paisa ("cents",
-- Rs 1 = 100) with CHECKs. Every foreign key has an index. Safe to run twice (IF NOT EXISTS / OR REPLACE / ON CONFLICT).
-- Nothing here is reachable by Supabase's anon or authenticated roles (end of file): only the server talks to it.
-- Schema version 1 (rw_schema_version): the server answers 503 'unavailable' until this row exists.
--
-- HOW TO RUN (live: only after the user's OK, outside shop hours 1 PM to 1 AM PKT; see launch decision D12):
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f 0001_rewards.sql   (as postgres or cheeseoclock_web; NOT the SQL editor's
--   own wrapping transaction). One short transaction: everything or nothing.
-- * It runs as cheeseoclock_web, the role that owns every shop table. The site reaches its tables only as their owner
--   (RLS is on with no policies), so tables created by postgres would be unreadable to it. SET ROLE needs the session
--   user to be a member of cheeseoclock_web (postgres is); the guard below stops the run under any other role.
-- * rw_app_orders' foreign key to web_orders takes a brief SHARE ROW EXCLUSIVE lock on web_orders (it pauses website
--   orders and the till's claim for that moment): lock_timeout gives up after 3 s instead of queueing behind them.
-- * Rollback: 0001_rewards.down.sql (export the data first). After launch, roll back by switching rewards off.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';
-- The schema every name below resolves in. The test copy runs this file in its own schema: for-schema.mjs rewrites
-- this line and the role (and nothing else), so both copies are built from the same text.
SET LOCAL search_path = public, pg_temp;
SET LOCAL ROLE cheeseoclock_web;
DO $guard$
BEGIN
  IF current_user <> 'cheeseoclock_web' THEN
    RAISE EXCEPTION 'Run 0001_rewards.sql as cheeseoclock_web (the owner of the shop''s tables), not %', current_user
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$guard$;

-- Customers, keyed by verified phone (E.164). `phone_hash` (HMAC of the phone) stays after an account is deleted,
-- so a deleted-and-recreated phone never gets a second welcome.
CREATE TABLE IF NOT EXISTS rw_customers (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  phone            TEXT CHECK (phone ~ '^\+923[0-9]{9}$'),
  phone_hash       TEXT NOT NULL CHECK (char_length(phone_hash) = 64),
  name             TEXT CHECK (char_length(name) BETWEEN 1 AND 80),
  level            TEXT NOT NULL DEFAULT 'cheddar' CHECK (level IN ('cheddar', 'gouda', 'parmesan')),
  level_checked_on DATE,
  -- The Karachi day the nightly job last went through this customer (so a run cut short resumes where it stopped).
  nightly_on       DATE,
  is_staff         BOOLEAN NOT NULL DEFAULT false,
  referral_code    TEXT CHECK (referral_code ~ '^[A-Z0-9]{4,16}$'),
  branch_id        TEXT NOT NULL DEFAULT 'dha6',
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at       TIMESTAMPTZ,
  CHECK ((deleted_at IS NULL) = (phone IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS rw_customers_phone_key ON rw_customers(phone) WHERE phone IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS rw_customers_referral_code_key ON rw_customers(referral_code) WHERE referral_code IS NOT NULL;
CREATE INDEX IF NOT EXISTS rw_customers_phone_hash_idx ON rw_customers(phone_hash);

-- Devices a customer signed in on (salted hash of the app's device id): one welcome per device, referral checks.
CREATE TABLE IF NOT EXISTS rw_devices (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id   UUID NOT NULL REFERENCES rw_customers(id),
  device_hash   TEXT NOT NULL CHECK (char_length(device_hash) = 64),
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (customer_id, device_hash)
);
CREATE INDEX IF NOT EXISTS rw_devices_device_hash_idx ON rw_devices(device_hash);

-- Saved delivery addresses. `address_key` is a salted hash of the normalised address (one welcome per address);
-- the readable line is removed with the account. Every address is in one of the shop's delivery zones (D6): `zone_id`
-- is the zone's own id ("dha-6"), `area` keeps its name. The server re-checks the zone at quote and order time.
CREATE TABLE IF NOT EXISTS rw_addresses (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id UUID NOT NULL REFERENCES rw_customers(id),
  label       TEXT NOT NULL CHECK (char_length(label) BETWEEN 1 AND 40),
  line        TEXT NOT NULL CHECK (char_length(line) BETWEEN 5 AND 200),
  area        TEXT NOT NULL DEFAULT '' CHECK (char_length(area) <= 80),
  zone_id     TEXT NOT NULL CHECK (char_length(zone_id) BETWEEN 1 AND 64),
  address_key TEXT NOT NULL CHECK (char_length(address_key) = 64),
  is_default  BOOLEAN NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS rw_addresses_customer_idx ON rw_addresses(customer_id, created_at);
CREATE INDEX IF NOT EXISTS rw_addresses_key_idx ON rw_addresses(address_key);

-- Sign-in sessions. Only the SHA-256 of the bearer token is stored. The owner role is given only to phones on the
-- server's owner allowlist (configuration, never the database; empty in production, where the owner works in the
-- website's dashboard). Expired or signed-out sessions are deleted 30 days later by the nightly job.
CREATE TABLE IF NOT EXISTS rw_sessions (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash  TEXT NOT NULL UNIQUE CHECK (char_length(token_hash) = 64),
  customer_id UUID NOT NULL REFERENCES rw_customers(id),
  role        TEXT NOT NULL CHECK (role IN ('customer', 'owner')),
  device_hash TEXT CHECK (char_length(device_hash) = 64),
  ip_hash     TEXT CHECK (char_length(ip_hash) = 64),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at  TIMESTAMPTZ NOT NULL,
  revoked_at  TIMESTAMPTZ,
  CHECK (expires_at > created_at)
);
CREATE INDEX IF NOT EXISTS rw_sessions_customer_idx ON rw_sessions(customer_id);

-- Sign-in challenges: the WhatsApp "reverse OTP" (CHEESE 4821, sent by the customer) and the SMS backup.
-- Codes are stored as salted hashes only. Valid 5 minutes.
CREATE TABLE IF NOT EXISTS rw_login_challenges (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  channel        TEXT NOT NULL CHECK (channel IN ('whatsapp', 'sms')),
  code_hash      TEXT NOT NULL CHECK (char_length(code_hash) = 64),
  phone          TEXT NOT NULL CHECK (phone ~ '^\+923[0-9]{9}$'),
  nonce          TEXT NOT NULL CHECK (char_length(nonce) BETWEEN 16 AND 64),
  status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'verified', 'expired')),
  attempts       INT NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 100),
  device_hash    TEXT CHECK (char_length(device_hash) = 64),
  ip_hash        TEXT CHECK (char_length(ip_hash) = 64),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at     TIMESTAMPTZ NOT NULL,
  verified_phone TEXT CHECK (verified_phone ~ '^\+923[0-9]{9}$'),
  verified_at    TIMESTAMPTZ,
  session_id     UUID REFERENCES rw_sessions(id),
  CHECK (expires_at > created_at),
  CHECK ((status = 'verified') = (session_id IS NOT NULL AND verified_at IS NOT NULL AND verified_phone IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS rw_login_challenges_open_idx ON rw_login_challenges(channel, status, code_hash, expires_at);
CREATE INDEX IF NOT EXISTS rw_login_challenges_session_idx ON rw_login_challenges(session_id);
CREATE INDEX IF NOT EXISTS rw_login_challenges_created_idx ON rw_login_challenges(channel, created_at);
-- A WhatsApp code is unique among ONE phone's open challenges (a message is matched by its sender's phone).
CREATE UNIQUE INDEX IF NOT EXISTS rw_login_challenges_open_code_uq ON rw_login_challenges(phone, code_hash)
  WHERE channel = 'whatsapp' AND status = 'pending';

-- An app order: a row in the shop's web_orders (the till imports it like any website order) plus this row with the
-- customer, the Cheese Cash used and the rewards snapshot (server only: it carries Profit Guard figures).
CREATE TABLE IF NOT EXISTS rw_app_orders (
  order_id            UUID PRIMARY KEY REFERENCES web_orders(id),
  customer_id         UUID NOT NULL REFERENCES rw_customers(id),
  idempotency_key     TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 8 AND 128),
  request_hash        TEXT NOT NULL CHECK (char_length(request_hash) = 64),
  branch_id           TEXT NOT NULL DEFAULT 'dha6',
  fulfilment          TEXT NOT NULL CHECK (fulfilment IN ('delivery', 'pickup')),
  address_id          UUID REFERENCES rw_addresses(id) ON DELETE SET NULL,
  address_key         TEXT CHECK (char_length(address_key) = 64),
  device_hash         TEXT CHECK (char_length(device_hash) = 64),
  inviter_id          UUID REFERENCES rw_customers(id),
  food_subtotal_cents INT NOT NULL CHECK (food_subtotal_cents >= 0),
  eligible_food_cents INT NOT NULL CHECK (eligible_food_cents BETWEEN 0 AND food_subtotal_cents),
  shop_discount_cents INT NOT NULL DEFAULT 0 CHECK (shop_discount_cents >= 0),
  tax_cents           INT NOT NULL DEFAULT 0 CHECK (tax_cents >= 0),
  credit_used_cents   INT NOT NULL CHECK (credit_used_cents BETWEEN 0 AND eligible_food_cents),
  welcome_used_cents  INT NOT NULL CHECK (welcome_used_cents BETWEEN 0 AND credit_used_cents),
  delivery_fee_cents  INT NOT NULL CHECK (delivery_fee_cents >= 0),
  total_cents         INT NOT NULL CHECK (total_cents >= 0),
  cashback_cents      INT NOT NULL CHECK (cashback_cents >= 0),
  trimmed             BOOLEAN NOT NULL DEFAULT false,
  lines               JSONB NOT NULL,
  rewards             JSONB NOT NULL,
  placed_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  eta_at              TIMESTAMPTZ NOT NULL,
  delivered_at        TIMESTAMPTZ,
  cancelled_at        TIMESTAMPTZ,
  UNIQUE (customer_id, idempotency_key),
  CHECK (eta_at >= placed_at)
);
COMMENT ON COLUMN rw_app_orders.food_subtotal_cents IS 'Food after the shop''s offer, before tax, without delivery (D3 cashback base)';
COMMENT ON COLUMN rw_app_orders.shop_discount_cents IS 'The shop''s own offer on the order (web_orders.discount_cents)';
COMMENT ON COLUMN rw_app_orders.tax_cents IS 'Tax the shop''s bill adds (web_orders.tax_cents)';
COMMENT ON COLUMN rw_app_orders.device_hash IS 'Nulled when the customer deletes the account';
COMMENT ON COLUMN rw_app_orders.address_key IS 'Nulled when the customer deletes the account';
CREATE INDEX IF NOT EXISTS rw_app_orders_customer_idx ON rw_app_orders(customer_id, placed_at);
CREATE INDEX IF NOT EXISTS rw_app_orders_address_idx ON rw_app_orders(address_id);
CREATE INDEX IF NOT EXISTS rw_app_orders_inviter_idx ON rw_app_orders(inviter_id);
CREATE INDEX IF NOT EXISTS rw_app_orders_delivered_idx ON rw_app_orders(branch_id, delivered_at);
CREATE INDEX IF NOT EXISTS rw_app_orders_placed_idx ON rw_app_orders(branch_id, placed_at);
-- Nightly reconciliation: app orders the till finished whose rewards are not settled yet.
CREATE INDEX IF NOT EXISTS rw_app_orders_open_idx ON rw_app_orders(placed_at) WHERE cancelled_at IS NULL;

-- The Cheese Cash ledger: append-only (see the triggers below). A lot is an earn_pending or grant row (lot_id NULL,
-- amount > 0); every other row points at its lot. SUM(amount_cents) over a lot is what is left of it, never < 0.
CREATE TABLE IF NOT EXISTS rw_ledger (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id     UUID NOT NULL REFERENCES rw_customers(id),
  bucket          TEXT NOT NULL CHECK (bucket IN ('cashback', 'welcome', 'prize', 'referral')),
  kind            TEXT NOT NULL CHECK (kind IN ('earn_pending', 'release', 'spend', 'grant', 'lapse', 'reversal', 'correction')),
  amount_cents    INT NOT NULL CHECK (amount_cents BETWEEN -10000000 AND 10000000),
  lot_id          UUID REFERENCES rw_ledger(id),
  available_at    TIMESTAMPTZ,
  expires_at      TIMESTAMPTZ,
  order_id        UUID REFERENCES rw_app_orders(order_id),
  reason          TEXT CHECK (reason IN ('order', 'late_apology', 'welcome', 'friend_first_order', 'friend_order',
                                         'daily_spin', 'order_spin', 'streak_reward', 'owner')),
  refs            JSONB NOT NULL DEFAULT '{}'::jsonb,
  note            TEXT CHECK (char_length(note) <= 200),
  idempotency_key TEXT NOT NULL UNIQUE CHECK (char_length(idempotency_key) BETWEEN 3 AND 200),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (
    (kind IN ('earn_pending', 'grant') AND lot_id IS NULL AND amount_cents > 0)
    OR (kind = 'release' AND lot_id IS NOT NULL AND amount_cents = 0)
    OR (kind IN ('spend', 'lapse') AND lot_id IS NOT NULL AND amount_cents < 0)
    OR (kind IN ('reversal', 'correction') AND lot_id IS NOT NULL AND amount_cents <> 0)
  )
);
CREATE INDEX IF NOT EXISTS rw_ledger_customer_idx ON rw_ledger(customer_id, created_at);
CREATE INDEX IF NOT EXISTS rw_ledger_lot_idx ON rw_ledger(lot_id);
CREATE INDEX IF NOT EXISTS rw_ledger_order_idx ON rw_ledger(order_id);

-- Both functions keep the search_path the migration ran with (SET ... FROM CURRENT): fixed against hijacking, and
-- right in whichever schema the file was run (public live, cftest on the test copy).
CREATE OR REPLACE FUNCTION rw_ledger_append_only() RETURNS trigger LANGUAGE plpgsql
  SET search_path FROM CURRENT AS $$
BEGIN
  RAISE EXCEPTION 'rw_ledger is append-only: % is not allowed', TG_OP USING ERRCODE = 'restrict_violation';
END
$$;

-- A row pointing at a lot must be the same customer's and bucket's, and may never take the lot below zero.
-- The lot row is locked first, so two transactions writing to one lot are checked one after the other (each sum then
-- sees the other's committed row) and can never both pass against the same old balance.
CREATE OR REPLACE FUNCTION rw_ledger_check_lot() RETURNS trigger LANGUAGE plpgsql
  SET search_path FROM CURRENT AS $$
DECLARE
  lot rw_ledger%ROWTYPE;
  left_cents BIGINT;
BEGIN
  IF NEW.lot_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT * INTO lot FROM rw_ledger WHERE id = NEW.lot_id FOR UPDATE;
  IF lot.lot_id IS NOT NULL OR lot.kind NOT IN ('earn_pending', 'grant') THEN
    RAISE EXCEPTION 'rw_ledger: % does not point at a lot', NEW.id USING ERRCODE = 'check_violation';
  END IF;
  IF lot.customer_id <> NEW.customer_id OR lot.bucket <> NEW.bucket THEN
    RAISE EXCEPTION 'rw_ledger: % belongs to another customer or bucket', NEW.id USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.kind = 'release' AND lot.kind <> 'earn_pending' THEN
    RAISE EXCEPTION 'rw_ledger: only pending earnings are released' USING ERRCODE = 'check_violation';
  END IF;
  SELECT COALESCE(SUM(amount_cents), 0) INTO left_cents FROM rw_ledger WHERE id = NEW.lot_id OR lot_id = NEW.lot_id;
  IF left_cents < 0 THEN
    RAISE EXCEPTION 'rw_ledger: lot % would go below zero', NEW.lot_id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

REVOKE ALL ON FUNCTION rw_ledger_append_only() FROM PUBLIC;
REVOKE ALL ON FUNCTION rw_ledger_check_lot() FROM PUBLIC;

DROP TRIGGER IF EXISTS rw_ledger_no_update ON rw_ledger;
CREATE TRIGGER rw_ledger_no_update BEFORE UPDATE OR DELETE ON rw_ledger
  FOR EACH ROW EXECUTE FUNCTION rw_ledger_append_only();
DROP TRIGGER IF EXISTS rw_ledger_no_truncate ON rw_ledger;
CREATE TRIGGER rw_ledger_no_truncate BEFORE TRUNCATE ON rw_ledger
  FOR EACH STATEMENT EXECUTE FUNCTION rw_ledger_append_only();
DROP TRIGGER IF EXISTS rw_ledger_lot_rules ON rw_ledger;
CREATE TRIGGER rw_ledger_lot_rules AFTER INSERT ON rw_ledger
  FOR EACH ROW EXECUTE FUNCTION rw_ledger_check_lot();

-- A friend who claimed an inviter's link. One inviter per friend; a claim with no delivered order lapses after
-- referralClaimDays and may then be claimed again. status: active (allowed or approved), held (owner), blocked.
CREATE TABLE IF NOT EXISTS rw_referrals (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code               TEXT NOT NULL CHECK (code ~ '^[A-Z0-9]{4,16}$'),
  inviter_id         UUID NOT NULL REFERENCES rw_customers(id),
  friend_id          UUID NOT NULL UNIQUE REFERENCES rw_customers(id),
  claimed_at         TIMESTAMPTZ NOT NULL,
  status             TEXT NOT NULL CHECK (status IN ('active', 'held', 'blocked')),
  hold_reasons       JSONB NOT NULL DEFAULT '[]'::jsonb,
  invites_last_day   INT NOT NULL DEFAULT 0 CHECK (invites_last_day >= 0),
  first_order_id     UUID REFERENCES rw_app_orders(order_id),
  first_delivered_at TIMESTAMPTZ,
  CHECK (inviter_id <> friend_id)
);
CREATE INDEX IF NOT EXISTS rw_referrals_inviter_idx ON rw_referrals(inviter_id, claimed_at);
CREATE INDEX IF NOT EXISTS rw_referrals_first_order_idx ON rw_referrals(first_order_id);

-- Daily spins: one per customer per spin day (1 PM to 1 AM), and a retried request returns the same spin.
CREATE TABLE IF NOT EXISTS rw_spins (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id       UUID NOT NULL REFERENCES rw_customers(id),
  branch_id         TEXT NOT NULL DEFAULT 'dha6',
  spin_day          DATE NOT NULL,
  drop_name         TEXT NOT NULL CHECK (drop_name IN ('lunch', 'dinner')),
  landed            TEXT NOT NULL CHECK (landed IN ('free_dip', 'off_150', 'free_fries', 'streak')),
  prize_value_cents INT NOT NULL DEFAULT 0 CHECK (prize_value_cents >= 0),
  streak            INT NOT NULL CHECK (streak >= 0),
  result            JSONB NOT NULL,
  idempotency_key   TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 8 AND 128),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (customer_id, spin_day),
  UNIQUE (customer_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS rw_spins_customer_idx ON rw_spins(customer_id, created_at);

-- What is left of each drop's prize pool for one spin day (a day never pays more than its pool).
CREATE TABLE IF NOT EXISTS rw_spin_pools (
  branch_id  TEXT NOT NULL DEFAULT 'dha6',
  day        DATE NOT NULL,
  drop_name  TEXT NOT NULL CHECK (drop_name IN ('lunch', 'dinner')),
  remaining  JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (branch_id, day, drop_name)
);

-- Who made a change: 'dash:<dashboard login id>' (the website's admin, D8), 'app:<customer id>' (an owner session in
-- the app, never in production) or 'system:<what>' (this migration, the server itself). Plain text, no foreign key:
-- dashboard logins live in the shop's own tables, and the record must outlive a deleted account.

-- The owner's reward settings (every rate and amount is a proposal until the owner approves it), and their history.
-- Seeded below with every switch OFF (D4, fail closed); the server reads the row over its own safe fallback.
CREATE TABLE IF NOT EXISTS rw_settings (
  branch_id  TEXT PRIMARY KEY DEFAULT 'dha6',
  settings   JSONB NOT NULL,
  actor      TEXT NOT NULL CHECK (actor ~ '^(dash|app|system):[A-Za-z0-9._:-]{1,100}$'),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS rw_settings_history (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  branch_id  TEXT NOT NULL DEFAULT 'dha6',
  patch      JSONB NOT NULL,
  previous   JSONB NOT NULL,
  settings   JSONB NOT NULL,
  actor      TEXT NOT NULL CHECK (actor ~ '^(dash|app|system):[A-Za-z0-9._:-]{1,100}$'),
  reason     TEXT NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 200),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS rw_settings_history_branch_idx ON rw_settings_history(branch_id, created_at);

-- Food cost per till menu item, entered by the owner (Profit Guard). Never sent to the app.
CREATE TABLE IF NOT EXISTS rw_item_costs (
  branch_id  TEXT NOT NULL DEFAULT 'dha6',
  item_id    TEXT NOT NULL CHECK (char_length(item_id) BETWEEN 1 AND 64),
  cost_cents INT NOT NULL CHECK (cost_cents BETWEEN 0 AND 100000000),
  actor      TEXT NOT NULL CHECK (actor ~ '^(dash|app|system):[A-Za-z0-9._:-]{1,100}$'),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (branch_id, item_id)
);

-- Welcomes and referrals held for the owner (shared device, address or network, a burst of invites).
-- decision_seq counts the owner's decisions, so an approve after an undo pays again under a new key.
CREATE TABLE IF NOT EXISTS rw_owner_queue (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  branch_id     TEXT NOT NULL DEFAULT 'dha6',
  kind          TEXT NOT NULL CHECK (kind IN ('referral', 'welcome')),
  customer_id   UUID NOT NULL REFERENCES rw_customers(id),
  referral_id   UUID REFERENCES rw_referrals(id),
  order_id      UUID REFERENCES rw_app_orders(order_id),
  reasons       JSONB NOT NULL DEFAULT '[]'::jsonb,
  detail        TEXT NOT NULL CHECK (char_length(detail) BETWEEN 1 AND 200),
  holding_cents INT NOT NULL CHECK (holding_cents >= 0),
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'blocked')),
  decision_seq  INT NOT NULL DEFAULT 0 CHECK (decision_seq >= 0),
  decided_by    TEXT CHECK (decided_by ~ '^(dash|app|system):[A-Za-z0-9._:-]{1,100}$'),
  decided_at    TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((kind = 'referral') = (referral_id IS NOT NULL)),
  CHECK ((status = 'pending') = (decided_at IS NULL)),
  CHECK ((status = 'pending') = (decided_by IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS rw_owner_queue_referral_key ON rw_owner_queue(referral_id) WHERE kind = 'referral';
CREATE UNIQUE INDEX IF NOT EXISTS rw_owner_queue_welcome_key ON rw_owner_queue(customer_id) WHERE kind = 'welcome';
CREATE INDEX IF NOT EXISTS rw_owner_queue_customer_idx ON rw_owner_queue(customer_id);
CREATE INDEX IF NOT EXISTS rw_owner_queue_order_idx ON rw_owner_queue(order_id);
CREATE INDEX IF NOT EXISTS rw_owner_queue_status_idx ON rw_owner_queue(branch_id, status, created_at);

-- Rate-limit events (sign-in starts, SMS codes, wrong codes), keyed by a salted hash only, as the shop's
-- order_rate_events. Pruned nightly.
CREATE TABLE IF NOT EXISTS rw_rate_limits (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  bucket     TEXT NOT NULL CHECK (char_length(bucket) BETWEEN 1 AND 40),
  key_hash   TEXT NOT NULL CHECK (char_length(key_hash) = 64),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS rw_rate_limits_key_idx ON rw_rate_limits(bucket, key_hash, created_at);

-- What the owner did in the website admin (D8), beside the settings history: queue decisions, staff flags, account
-- deletions, food costs. Append-only by use. No phone numbers or names: customers by id only.
CREATE TABLE IF NOT EXISTS rw_admin_log (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  branch_id   TEXT NOT NULL DEFAULT 'dha6',
  actor       TEXT NOT NULL CHECK (actor ~ '^(dash|app|system):[A-Za-z0-9._:-]{1,100}$'),
  action      TEXT NOT NULL CHECK (action IN ('queue_approve', 'queue_block', 'queue_undo', 'staff_on', 'staff_off',
                                              'customer_delete', 'item_cost_set', 'item_cost_clear')),
  customer_id UUID REFERENCES rw_customers(id),
  target      TEXT CHECK (char_length(target) BETWEEN 1 AND 100),
  detail      JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS rw_admin_log_branch_idx ON rw_admin_log(branch_id, created_at);
CREATE INDEX IF NOT EXISTS rw_admin_log_customer_idx ON rw_admin_log(customer_id);

-- The schema version the server checks on its first query (it answers 503 'unavailable' without it).
CREATE TABLE IF NOT EXISTS rw_schema_version (
  version    INT PRIMARY KEY CHECK (version > 0),
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- D4, fail closed: the branch starts with every reward switch OFF. Only the switches are stored; the rest is read
-- from the server's safe fallback until the owner saves settings in the website admin. Never overwrites a saved row.
INSERT INTO rw_settings (branch_id, settings, actor)
VALUES ('dha6', '{"rewardsEnabled": false, "spendEnabled": false, "welcomeEnabled": false, "referEnabled": false,
                  "spinEnabled": false, "levelsEnabled": false, "lateApologyEnabled": false}'::jsonb, 'system:0001_rewards')
ON CONFLICT (branch_id) DO NOTHING;

-- Only the server reaches these tables: Supabase's API roles get nothing, and row-level security with no policy
-- refuses them even if a grant slips back in. The roles do not exist in plain Postgres or PGlite: checked first.
DO $$
DECLARE
  t TEXT;
  api_role TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['rw_customers', 'rw_devices', 'rw_addresses', 'rw_sessions', 'rw_login_challenges',
                           'rw_app_orders', 'rw_ledger', 'rw_referrals', 'rw_spins', 'rw_spin_pools', 'rw_settings',
                           'rw_settings_history', 'rw_item_costs', 'rw_owner_queue', 'rw_rate_limits', 'rw_admin_log',
                           'rw_schema_version'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = api_role) THEN
        EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', t, api_role);
      END IF;
    END LOOP;
  END LOOP;
  FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = api_role) THEN
      EXECUTE format('REVOKE ALL ON FUNCTION rw_ledger_append_only() FROM %I', api_role);
      EXECUTE format('REVOKE ALL ON FUNCTION rw_ledger_check_lot() FROM %I', api_role);
    END IF;
  END LOOP;
END
$$;

-- Last, so the version exists only when everything above did (the whole file is one transaction anyway).
INSERT INTO rw_schema_version (version) VALUES (1) ON CONFLICT (version) DO NOTHING;

COMMIT;
