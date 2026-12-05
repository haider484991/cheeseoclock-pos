-- Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
-- Cheese O'Clock rewards app: undo 0001_rewards.sql. Drops every rw_ table and the two ledger functions.
--
-- !! EXPORT THE DATA FIRST. This deletes every customer's Cheese Cash ledger (shop credit customers hold), their
-- !! sign-ins, referrals and the owner's settings history. Take the nightly R2 copy (exportRewardsTables) or a pg_dump
-- !! of the rw_ tables before running it, and only with the user's OK.
-- After launch, a rollback is NOT this file: switch rewards off (rewardsEnabled false in the website admin) and hide
-- app ordering. Use this only before launch, or to remove a failed install.
--
-- Same header as the up migration: one short transaction as cheeseoclock_web, outside shop hours (dropping
-- rw_app_orders' foreign key briefly locks web_orders; lock_timeout gives up after 3 s). No CASCADE: if anything
-- outside the rewards app depends on these tables, this stops instead of dropping it.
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
    RAISE EXCEPTION 'Run 0001_rewards.down.sql as cheeseoclock_web (the owner of the shop''s tables), not %', current_user
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$guard$;

-- Dependency order: every table before the tables it points at.
DROP TABLE IF EXISTS rw_admin_log;
DROP TABLE IF EXISTS rw_ledger;
DROP TABLE IF EXISTS rw_owner_queue;
DROP TABLE IF EXISTS rw_spins;
DROP TABLE IF EXISTS rw_referrals;
DROP TABLE IF EXISTS rw_app_orders;
DROP TABLE IF EXISTS rw_settings_history;
DROP TABLE IF EXISTS rw_settings;
DROP TABLE IF EXISTS rw_item_costs;
DROP TABLE IF EXISTS rw_spin_pools;
DROP TABLE IF EXISTS rw_login_challenges;
DROP TABLE IF EXISTS rw_sessions;
DROP TABLE IF EXISTS rw_addresses;
DROP TABLE IF EXISTS rw_devices;
DROP TABLE IF EXISTS rw_rate_limits;
DROP TABLE IF EXISTS rw_customers;
DROP TABLE IF EXISTS rw_schema_version;

DROP FUNCTION IF EXISTS rw_ledger_check_lot();
DROP FUNCTION IF EXISTS rw_ledger_append_only();

COMMIT;
