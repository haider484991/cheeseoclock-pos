-- Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
-- Cheese O'Clock rewards app: undo 0003_profile.sql. Drops the birthday and profession columns of rw_customers and the
-- ledger's 'birthday' reason.
--
-- !! ONLY before any birthday gift has been paid (it refuses otherwise: the ledger is append-only, so those rows can
-- !! never go, and the old reason list would not hold them), and only while NO website that reads these columns is
-- !! live (it reads them on every sign-in). It deletes every customer's saved birthday and work answer.
-- !! After launch, roll back by switching the birthday gift off in Dashboard -> Rewards instead. Only with the user's OK.
-- Same header as the up migration: one short transaction as cheeseoclock_web, outside shop hours.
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
    RAISE EXCEPTION 'Run 0003_profile.down.sql as cheeseoclock_web (the owner of the shop''s tables), not %', current_user
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$guard$;

-- Refuses once a birthday gift exists: it is customers' Cheese Cash, and the old reason CHECK would not accept it.
DO $gifts$
BEGIN
  IF EXISTS (SELECT 1 FROM rw_ledger WHERE reason = 'birthday') THEN
    RAISE EXCEPTION 'rw_ledger has birthday gifts: switch the birthday gift off instead of undoing 0003';
  END IF;
END
$gifts$;

-- The reason list as 0001 made it.
ALTER TABLE rw_ledger DROP CONSTRAINT IF EXISTS rw_ledger_reason_check;
ALTER TABLE rw_ledger ADD CONSTRAINT rw_ledger_reason_check CHECK (reason IN ('order', 'late_apology', 'welcome',
  'friend_first_order', 'friend_order', 'daily_spin', 'order_spin', 'streak_reward', 'owner'));

ALTER TABLE rw_customers DROP CONSTRAINT IF EXISTS rw_customers_birthday_check;
ALTER TABLE rw_customers DROP CONSTRAINT IF EXISTS rw_customers_profession_check;
ALTER TABLE rw_customers
  DROP COLUMN IF EXISTS birth_day,
  DROP COLUMN IF EXISTS birth_month,
  DROP COLUMN IF EXISTS birthday_set_at,
  DROP COLUMN IF EXISTS profession;
DELETE FROM rw_schema_version WHERE version = 3;

COMMIT;
