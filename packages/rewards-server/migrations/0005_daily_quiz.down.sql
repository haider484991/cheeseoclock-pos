-- Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
-- Cheese O'Clock rewards app: undo 0005_daily_quiz.sql. Drops rw_quiz_rounds (every round: the quiz's history) and
-- rw_quiz_questions (the questions: load them again with scripts/quiz-bank-sql.mjs after re-running 0005), the
-- study columns of rw_customers, and rw_spins' spin_no and quiz_round_id, and puts back one spin per customer a day
-- (UNIQUE (customer_id, spin_day), as 0001 made it).
--
-- !! ONLY before any extra spin has been spun (it refuses otherwise: those spins are in the ledger, which is
-- !! append-only, and one spin a day could not hold them), and only while NO website that reads these columns is live
-- !! (it reads the study columns on every sign-in). It deletes every customer's study answer and every quiz round.
-- !! After launch, roll back by switching the daily quiz off in Dashboard -> Rewards instead. Only with the user's OK.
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
    RAISE EXCEPTION 'Run 0005_daily_quiz.down.sql as cheeseoclock_web (the owner of the shop''s tables), not %', current_user
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$guard$;

-- Refuses once an extra spin exists: its prize is customers' Cheese Cash, and one spin a day would not hold it.
DO $extra$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema()
              AND table_name = 'rw_spins' AND column_name = 'spin_no') THEN
    IF EXISTS (SELECT 1 FROM rw_spins WHERE spin_no > 1) THEN
      RAISE EXCEPTION 'rw_spins has extra spins from the daily quiz: switch the quiz off instead of undoing 0005';
    END IF;
  END IF;
END
$extra$;

-- One spin per customer a day again, under the name 0001's UNIQUE (customer_id, spin_day) got.
ALTER TABLE rw_spins DROP CONSTRAINT IF EXISTS rw_spins_customer_day_no_key;
DO $u$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'rw_spins_customer_id_spin_day_key'
                  AND conrelid = 'rw_spins'::regclass) THEN
    ALTER TABLE rw_spins ADD CONSTRAINT rw_spins_customer_id_spin_day_key UNIQUE (customer_id, spin_day);
  END IF;
END
$u$;
ALTER TABLE rw_spins
  DROP COLUMN IF EXISTS quiz_round_id,
  DROP COLUMN IF EXISTS spin_no;

DROP TABLE IF EXISTS rw_quiz_rounds;
DROP TABLE IF EXISTS rw_quiz_questions;

ALTER TABLE rw_customers DROP CONSTRAINT IF EXISTS rw_customers_study_check;
ALTER TABLE rw_customers
  DROP COLUMN IF EXISTS study_level,
  DROP COLUMN IF EXISTS study_group;
DELETE FROM rw_schema_version WHERE version = 5;

COMMIT;
