-- Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
-- Cheese O'Clock rewards app: undo 0004_deleted_welcome_devices.sql. Drops rw_deleted_welcome_devices.
--
-- !! It forgets which phones were paid a welcome on an account since deleted: a new account on such a phone could then
-- !! get a second welcome (or the launch price again). Only while NO website that reads the table is live (the welcome
-- !! and launch-offer checks read it at every checkout), and only with the user's OK. An older website needs no undo:
-- !! version 4 still satisfies code that needs 3. Run it before 0001_rewards.down.sql if both are ever undone.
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
    RAISE EXCEPTION 'Run 0004_deleted_welcome_devices.down.sql as cheeseoclock_web (the owner of the shop''s tables), not %', current_user
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$guard$;

DROP TABLE IF EXISTS rw_deleted_welcome_devices;
DELETE FROM rw_schema_version WHERE version = 4;

COMMIT;
