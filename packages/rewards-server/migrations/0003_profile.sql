-- Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
-- Cheese O'Clock rewards app: ABOUT YOU and the BIRTHDAY GIFT (docs/ONBOARDING-PROFILE-SPEC.md 4.2). Four columns on
-- rw_customers and one more ledger reason, nothing else:
--   rw_customers.birth_day, birth_month  the birthday, day and month only (never a year: no age is kept). 29 Feb is
--                                        allowed (paid on 28 Feb in a common year).
--   rw_customers.birthday_set_at         when the date was saved: the gift needs it saved 7+ days before the birthday,
--                                        and a changed date starts that wait again.
--   rw_customers.profession              "What do you do?": only counted on the owner's dashboard.
--   rw_ledger.reason 'birthday'          the nightly job's birthday grant (one per phone in any 365 days).
-- Schema version 3 (rw_schema_version): the app API answers 503 until this has run. Safe to run twice (IF NOT EXISTS,
-- the constraints checked by name, DROP ... IF EXISTS, ON CONFLICT).
--
-- HOW TO RUN (live: only after the user's OK, outside shop hours 1 PM to 1 AM PKT; after 0002, BEFORE the website deploy):
--   node apps/web/scripts/run-sql-file.mjs --db-url-file <file> packages/rewards-server/migrations/0003_profile.sql
--   It must say it connected as cheeseoclock_web. Never through the SQL editor or apply_migration (they run as postgres).
--   The test copy: node for-schema.mjs 0003_profile.sql --role cheeseoclock_cftest --schema cftest > out.sql
-- * The ADD COLUMNs (nullable, no default) only change the catalog. The two rw_customers CHECKs read the table once, and
--   the ledger's new reason CHECK reads rw_ledger once; each holds an ACCESS EXCLUSIVE lock on its table until COMMIT
--   (sign-ins and orders wait for that moment). Both tables are small: well under a second. lock_timeout gives up after
--   3 s instead of queueing behind a busy row. (NOT VALID + VALIDATE in the same transaction would save nothing.)
-- * Rollback: none needed (older code never reads these columns, and no birthday grant exists until the owner switches
--   the gift on). 0003_profile.down.sql refuses once any birthday gift has been paid.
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
    RAISE EXCEPTION 'Run 0003_profile.sql as cheeseoclock_web (the owner of the shop''s tables), not %', current_user
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$guard$;

ALTER TABLE rw_customers
  ADD COLUMN IF NOT EXISTS birth_day       SMALLINT,
  ADD COLUMN IF NOT EXISTS birth_month     SMALLINT,
  ADD COLUMN IF NOT EXISTS birthday_set_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS profession      TEXT;

-- By name, so a second run skips them (ADD CONSTRAINT has no IF NOT EXISTS). A birthday is all three columns or none,
-- on a day its month can have; the profession is one of the app's six choices (shared PROFESSIONS). The IS NOT NULLs
-- matter: a CHECK passes when it comes out NULL, so without them a day with no month (or the reverse) would get in.
DO $c$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'rw_customers_birthday_check'
                  AND conrelid = 'rw_customers'::regclass) THEN
    ALTER TABLE rw_customers ADD CONSTRAINT rw_customers_birthday_check CHECK (
      (birth_day IS NULL AND birth_month IS NULL AND birthday_set_at IS NULL)
      OR (birth_day IS NOT NULL AND birth_month IS NOT NULL AND birthday_set_at IS NOT NULL
          AND birth_month BETWEEN 1 AND 12 AND birth_day BETWEEN 1 AND
          CASE birth_month WHEN 2 THEN 29 WHEN 4 THEN 30 WHEN 6 THEN 30 WHEN 9 THEN 30 WHEN 11 THEN 30 ELSE 31 END));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'rw_customers_profession_check'
                  AND conrelid = 'rw_customers'::regclass) THEN
    ALTER TABLE rw_customers ADD CONSTRAINT rw_customers_profession_check CHECK (
      profession IS NULL OR profession IN ('student', 'job', 'business', 'freelance', 'homemaker', 'other'));
  END IF;
END
$c$;

-- The ledger learns the birthday reason (0001 made it a column CHECK, auto-named rw_ledger_reason_check). Dropped and
-- added again, so a second run ends with the same list.
ALTER TABLE rw_ledger DROP CONSTRAINT IF EXISTS rw_ledger_reason_check;
ALTER TABLE rw_ledger ADD CONSTRAINT rw_ledger_reason_check CHECK (reason IN ('order', 'late_apology', 'welcome',
  'friend_first_order', 'friend_order', 'daily_spin', 'order_spin', 'streak_reward', 'owner', 'birthday'));

-- Last, so the version exists only when everything above did (the whole file is one transaction anyway).
INSERT INTO rw_schema_version (version) VALUES (3) ON CONFLICT (version) DO NOTHING;

COMMIT;
