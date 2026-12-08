-- Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
-- Cheese O'Clock rewards app, phase 2 (APP CREDIT): Cheese Cash on the till's bill. Two columns on the shop's own
-- tables, nothing else:
--   web_orders.app_credit_cents  the Cheese Cash an app order spent, taken off after tax (total_cents is what is left
--                                to pay); 0 on every other order. The till bills it as its own "Cheese Cash (app)" line.
--   store_status.app_credit      the till that last beat announced 'app_credit' (it bills that line); the rewards
--                                server lets customers spend only while it is true.
-- Schema version 2 (rw_schema_version). Safe to run twice (IF NOT EXISTS / ON CONFLICT). The website also adds both
-- columns on demand (lib/web-order-columns.ts, lib/store-status.ts) as a safety net; run this FIRST anyway.
--
-- HOW TO RUN (live: only after the user's OK, outside shop hours 1 PM to 1 AM PKT; BEFORE the website deploy):
--   node apps/web/scripts/run-sql-file.mjs --db-url-file <file> packages/rewards-server/migrations/0002_app_credit.sql
--   It must say it connected as cheeseoclock_web. Never through the SQL editor or apply_migration (they run as postgres).
--   The test copy: node for-schema.mjs 0002_app_credit.sql --role cheeseoclock_cftest --schema cftest > out.sql
-- * Each ADD COLUMN with a constant default is a catalog change, but its CHECK reads web_orders once under an ACCESS
--   EXCLUSIVE lock (the table is small): lock_timeout gives up after 3 s instead of queueing behind the till's claim.
-- * Rollback: none needed (old code ignores both columns). NEVER drop app_credit_cents while a website that reads it is
--   live: the till's order pull would fail and no order would reach the kitchen. 0002_app_credit.down.sql only before.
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
    RAISE EXCEPTION 'Run 0002_app_credit.sql as cheeseoclock_web (the owner of the shop''s tables), not %', current_user
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$guard$;

ALTER TABLE web_orders ADD COLUMN IF NOT EXISTS app_credit_cents INT NOT NULL DEFAULT 0 CHECK (app_credit_cents >= 0);
ALTER TABLE store_status ADD COLUMN IF NOT EXISTS app_credit BOOLEAN NOT NULL DEFAULT false;

-- Last, so the version exists only when everything above did (the whole file is one transaction anyway).
INSERT INTO rw_schema_version (version) VALUES (2) ON CONFLICT (version) DO NOTHING;

COMMIT;
