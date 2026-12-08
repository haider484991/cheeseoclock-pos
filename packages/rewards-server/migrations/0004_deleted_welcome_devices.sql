-- Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
-- Cheese O'Clock rewards app: the WELCOME'S DEVICE EVIDENCE after an account is deleted (owner decision, 8 Dec 2026;
-- docs/LAUNCH-DECISIONS.md D10). One new table, nothing else:
--   rw_deleted_welcome_devices  for each device a welcome was paid for on an account since deleted: the device's keyed
--                               hash (the same HMAC rw_app_orders.device_hash holds, never the install id) and the
--                               Karachi day the welcome was paid. No customer, order, name, phone or address column
--                               (the day could still be matched to the deleted account's kept ledger rows). Written by
--                               Delete account (rewards/deletion.ts) just before the account's app orders lose their
--                               device hash; read by the welcome and launch-offer checks
--                               (rewards/welcome.ts welcomesMatching), so a new account on the same phone is treated as
--                               if the old one still existed (launch item refused at checkout, classic welcome held).
--                               The phone number's keyed hash already stays on the deleted rw_customers row (0001),
--                               which still links to that account's order records (kept for sales and tax).
--                               Kept while the rewards programme runs (the privacy page says so); no nightly expiry.
--                               When the rewards end for good: D10 says what to do (this file's down, the user's OK).
-- Schema version 4 (rw_schema_version): the app API answers 503 until this has run. Safe to run twice (IF NOT EXISTS,
-- ON CONFLICT).
--
-- HOW TO RUN (live: only after the user's OK, outside shop hours 1 PM to 1 AM PKT; after 0003, BEFORE the website deploy):
--   node apps/web/scripts/run-sql-file.mjs --db-url-file <file> packages/rewards-server/migrations/0004_deleted_welcome_devices.sql
--   It must say it connected as cheeseoclock_web. Never through the SQL editor or apply_migration (they run as postgres).
--   It stops, keeping nothing, unless 0003 has run (rw_schema_version has 3).
--   The test copy: node for-schema.mjs 0004_deleted_welcome_devices.sql --role cheeseoclock_cftest --schema cftest > out.sql
-- * A new, empty table: no lock on any table customers use. Well under a second.
-- * Rollback: none needed (older code never reads this table, and version 4 still satisfies code that needs 3).
--   0004_deleted_welcome_devices.down.sql drops it, and with it the evidence: only with the user's OK. To remove the
--   whole rewards install, run that file before 0001_rewards.down.sql (which drops only 0001's tables).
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
    RAISE EXCEPTION 'Run 0004_deleted_welcome_devices.sql as cheeseoclock_web (the owner of the shop''s tables), not %', current_user
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- 0003 first (it writes version 3): the code that needs 4 also reads 0003's columns. Two IFs, because one condition
  -- naming a missing table fails before it is evaluated.
  IF to_regclass('rw_schema_version') IS NULL THEN
    RAISE EXCEPTION 'Run 0003_profile.sql before 0004 (no rw_schema_version here: 0001 has not run either)'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM rw_schema_version WHERE version = 3) THEN
    RAISE EXCEPTION 'Run 0003_profile.sql before 0004 (rw_schema_version has no version 3)'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END
$guard$;

CREATE TABLE IF NOT EXISTS rw_deleted_welcome_devices (
  device_hash TEXT NOT NULL CHECK (char_length(device_hash) = 64),
  paid_on     DATE NOT NULL,
  PRIMARY KEY (device_hash, paid_on)
);
COMMENT ON TABLE rw_deleted_welcome_devices IS
  'Keyed hashes of devices paid a welcome on a since-deleted account, with the day: one welcome per device. No customer or order column.';

-- As 0001 does for every rw_ table: only the server reaches it. Supabase's API roles get nothing, and row-level
-- security with no policy refuses them even if a grant slips back in. The roles do not exist in plain Postgres or
-- PGlite: checked first.
ALTER TABLE rw_deleted_welcome_devices ENABLE ROW LEVEL SECURITY;
DO $api$
DECLARE
  api_role TEXT;
BEGIN
  FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = api_role) THEN
      EXECUTE format('REVOKE ALL ON TABLE rw_deleted_welcome_devices FROM %I', api_role);
    END IF;
  END LOOP;
END
$api$;

-- Last, so the version exists only when everything above did (the whole file is one transaction anyway).
INSERT INTO rw_schema_version (version) VALUES (4) ON CONFLICT (version) DO NOTHING;

COMMIT;
