-- Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
-- Cheese O'Clock rewards app: undo 0002_app_credit.sql. Drops web_orders.app_credit_cents and store_status.app_credit.
--
-- !! ONLY before any app order has spent Cheese Cash, and only while NO website that reads these columns is live: the
-- !! till's order pull selects app_credit_cents, so dropping it stops every order reaching the kitchen. After launch,
-- !! roll back by switching Spend off in Dashboard -> Rewards instead. Only with the user's OK.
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
    RAISE EXCEPTION 'Run 0002_app_credit.down.sql as cheeseoclock_web (the owner of the shop''s tables), not %', current_user
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$guard$;

-- Refuses while any order carries credit: that Cheese Cash would vanish from the till's bill.
DO $credit$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = current_schema() AND table_name = 'web_orders' AND column_name = 'app_credit_cents') THEN
    IF EXISTS (SELECT 1 FROM web_orders WHERE app_credit_cents <> 0) THEN
      RAISE EXCEPTION 'web_orders has orders with Cheese Cash: switch Spend off instead of dropping the column';
    END IF;
  END IF;
END
$credit$;

ALTER TABLE web_orders DROP COLUMN IF EXISTS app_credit_cents;
ALTER TABLE store_status DROP COLUMN IF EXISTS app_credit;
DELETE FROM rw_schema_version WHERE version = 2;

COMMIT;
