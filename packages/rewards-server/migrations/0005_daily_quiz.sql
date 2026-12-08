-- Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
-- Cheese O'Clock rewards app: the DAILY QUIZ (docs/QUIZ-SPEC.md 2.6, owner request 8 Dec 2026). Passing a round earns
-- one more spin that spin day. Two columns on rw_customers, one new table, two columns on rw_spins:
--   rw_customers.study_level, study_group  "What do you study?" (students only): picks the quiz's subjects. Both set or
--                                          both null; the level one of matric, inter, university; the group one of
--                                          that level's (shared quiz.ts STUDY_GROUPS).
--   rw_quiz_rounds                         one row per round: the questions picked (ids from the server's bank, each
--                                          one's option order, when it was served and answered, the tap, right or
--                                          not, timed out or not), the rules it started with (pass mark, seconds per
--                                          question), the score, passed, and whether it earned a spin. At most one
--                                          open round per customer and spin day; a start request's Idempotency-Key is
--                                          unique per customer. Delete account deletes the customer's rounds.
--   rw_quiz_questions                      the questions with their answers (never in the website's public repo).
--                                          Empty here: the rewards app repo fills it (scripts/quiz-bank-sql.mjs).
--   rw_spins.spin_no                      1 = the daily spin, 2 to 6 = the quiz's extra spins that spin day. Existing
--                                          rows (and inserts by older code) get 1.
--   rw_spins.quiz_round_id                 the passed round an extra spin used (a round pays one spin); NULL for the
--                                          daily spin, and after Delete account (ON DELETE SET NULL).
--   UNIQUE (customer_id, spin_day) on rw_spins becomes UNIQUE (customer_id, spin_day, spin_no): still one daily spin a
--   day, plus the extra spins. The old constraint is found by its columns, not by a guessed name.
-- Schema version 5 (rw_schema_version): the app API answers 503 until this has run. Safe to run twice (IF NOT EXISTS,
-- the constraints checked by name or by columns, ON CONFLICT).
--
-- HOW TO RUN (live: only after the user's OK, outside shop hours 1 PM to 1 AM PKT; after 0004, BEFORE the website
-- deploy: the new code needs version 5. Older code keeps working on version 5: its spins get spin_no 1 by default, so
-- it still gives one daily spin a day, and it never reads the new columns):
--   node apps/web/scripts/run-sql-file.mjs --db-url-file <file> packages/rewards-server/migrations/0005_daily_quiz.sql
--   It must say it connected as cheeseoclock_web. Never through the SQL editor or apply_migration (they run as postgres).
--   It stops, keeping nothing, unless 0004 has run (rw_schema_version has 4).
--   The test copy: node for-schema.mjs 0005_daily_quiz.sql --role cheeseoclock_cftest --schema cftest > out.sql
-- * The ADD COLUMNs only change the catalog (spin_no's default is a constant). The rw_customers CHECK reads that table
--   once; the new rw_spins UNIQUE builds its index from rw_spins (one row per spin: small). Each holds an ACCESS
--   EXCLUSIVE lock on its table until COMMIT (sign-ins and spins wait for that moment): well under a second.
--   lock_timeout gives up after 3 s instead of queueing behind a busy row.
-- * Rollback: none needed (older code never reads the new columns or table; the quiz switch starts OFF, so no extra
--   spin exists until the owner turns the quiz on). 0005_daily_quiz.down.sql refuses once any extra spin was spun.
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
    RAISE EXCEPTION 'Run 0005_daily_quiz.sql as cheeseoclock_web (the owner of the shop''s tables), not %', current_user
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- 0004 first (it writes version 4): the code that needs 5 also reads 0003's columns and 0004's table. Two IFs,
  -- because one condition naming a missing table fails before it is evaluated.
  IF to_regclass('rw_schema_version') IS NULL THEN
    RAISE EXCEPTION 'Run 0004_deleted_welcome_devices.sql before 0005 (no rw_schema_version here: 0001 has not run either)'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM rw_schema_version WHERE version = 4) THEN
    RAISE EXCEPTION 'Run 0004_deleted_welcome_devices.sql before 0005 (rw_schema_version has no version 4)'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END
$guard$;

ALTER TABLE rw_customers
  ADD COLUMN IF NOT EXISTS study_level TEXT,
  ADD COLUMN IF NOT EXISTS study_group TEXT;

-- By name, so a second run skips it (ADD CONSTRAINT has no IF NOT EXISTS). Both or neither; the group one of its
-- level's. The IS NOT NULLs matter: a CHECK passes when it comes out NULL.
DO $c$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'rw_customers_study_check'
                  AND conrelid = 'rw_customers'::regclass) THEN
    ALTER TABLE rw_customers ADD CONSTRAINT rw_customers_study_check CHECK (
      (study_level IS NULL AND study_group IS NULL)
      OR (study_level IS NOT NULL AND study_group IS NOT NULL AND (
        (study_level = 'matric' AND study_group IN ('science_bio', 'science_computer', 'arts'))
        OR (study_level = 'inter' AND study_group IN ('pre_medical', 'pre_engineering', 'ics', 'icom', 'fa'))
        OR (study_level = 'university' AND study_group IN ('medical', 'engineering', 'computing', 'business',
                                                            'social_sciences', 'other')))));
  END IF;
END
$c$;

-- One daily-quiz round. `questions` is a JSON array, one object per question: { id, order, servedAt, answeredAt,
-- chosen, correct, timedOut } (server quiz/engine.ts StoredQuestion). A round started on an earlier spin day and never
-- finished counts as finished, failed, no spin.
CREATE TABLE IF NOT EXISTS rw_quiz_rounds (
  id                   UUID PRIMARY KEY,
  customer_id          UUID NOT NULL REFERENCES rw_customers(id),
  branch_id            TEXT NOT NULL DEFAULT 'dha6',
  spin_day             DATE NOT NULL,
  subject              TEXT NOT NULL CHECK (subject ~ '^[a-z]+\.[a-z_]+$'),
  questions            JSONB NOT NULL CHECK (jsonb_typeof(questions) = 'array'),
  pass_mark            SMALLINT NOT NULL CHECK (pass_mark BETWEEN 1 AND 20),
  seconds_per_question SMALLINT NOT NULL CHECK (seconds_per_question BETWEEN 1 AND 600),
  correct_count        SMALLINT NOT NULL DEFAULT 0 CHECK (correct_count >= 0),
  status               TEXT NOT NULL CHECK (status IN ('open', 'finished')),
  passed               BOOLEAN,
  spin_earned          BOOLEAN NOT NULL DEFAULT false,
  idempotency_key      TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 8 AND 128),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at          TIMESTAMPTZ,
  UNIQUE (customer_id, idempotency_key),
  -- Open: no result yet. Finished: passed or not, and when.
  CHECK ((status = 'open' AND passed IS NULL AND finished_at IS NULL)
         OR (status = 'finished' AND passed IS NOT NULL AND finished_at IS NOT NULL)),
  -- Only a pass earns a spin.
  CHECK (NOT spin_earned OR passed)
);
CREATE INDEX IF NOT EXISTS rw_quiz_rounds_customer_day_idx ON rw_quiz_rounds (customer_id, spin_day);
-- At most one open round per customer and spin day (a second start answers with the open one).
CREATE UNIQUE INDEX IF NOT EXISTS rw_quiz_rounds_one_open_idx ON rw_quiz_rounds (customer_id, spin_day) WHERE status = 'open';

-- The quiz's extra spins. IF NOT EXISTS skips each whole column (its CHECK, UNIQUE and REFERENCES too) on a second run.
ALTER TABLE rw_spins
  ADD COLUMN IF NOT EXISTS spin_no SMALLINT NOT NULL DEFAULT 1 CHECK (spin_no BETWEEN 1 AND 6),
  ADD COLUMN IF NOT EXISTS quiz_round_id UUID UNIQUE REFERENCES rw_quiz_rounds(id) ON DELETE SET NULL;

-- One daily spin a day becomes one per spin number a day. 0001 made UNIQUE (customer_id, spin_day) without a name: it
-- is dropped by its columns (any such UNIQUE), and the new one added by name, so a second run changes nothing.
DO $u$
DECLARE
  old_name TEXT;
BEGIN
  FOR old_name IN
    SELECT con.conname FROM pg_constraint con
     WHERE con.conrelid = 'rw_spins'::regclass AND con.contype = 'u'
       AND (SELECT array_agg(a.attname::text ORDER BY a.attname) FROM unnest(con.conkey) AS k(attnum)
              JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum) = ARRAY['customer_id', 'spin_day']::text[]
  LOOP
    EXECUTE format('ALTER TABLE rw_spins DROP CONSTRAINT %I', old_name);
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'rw_spins_customer_day_no_key'
                  AND conrelid = 'rw_spins'::regclass) THEN
    ALTER TABLE rw_spins ADD CONSTRAINT rw_spins_customer_day_no_key UNIQUE (customer_id, spin_day, spin_no);
  END IF;
END
$u$;

-- The quiz's questions, with their answers. In the database and never in the website's code: the website's repository
-- is public, and a bank in it would hand every answer to a script. The rewards app's repository (private) holds them and
-- fills this table: scripts/quiz-bank-sql.mjs writes an upsert file, run like a migration (run-sql-file.mjs, as
-- cheeseoclock_web). An id is never reused or deleted once live: a round keeps the ids it asked. `wrong` holds the
-- three wrong options in the bank's order (the server shuffles all four per round).
CREATE TABLE IF NOT EXISTS rw_quiz_questions (
  id          TEXT PRIMARY KEY CHECK (id ~ '^[a-z]+\.[a-z_]+\.[0-9]{3}$'),
  subject     TEXT NOT NULL CHECK (subject ~ '^[a-z]+\.[a-z_]+$'),
  prompt      TEXT NOT NULL CHECK (char_length(prompt) BETWEEN 1 AND 400),
  correct     TEXT NOT NULL CHECK (char_length(correct) BETWEEN 1 AND 200),
  wrong       JSONB NOT NULL CHECK (jsonb_typeof(wrong) = 'array' AND jsonb_array_length(wrong) = 3),
  explanation TEXT NOT NULL CHECK (char_length(explanation) <= 300),
  level       SMALLINT NOT NULL CHECK (level BETWEEN 1 AND 3),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (starts_with(id, subject || '.'))
);

-- As 0001 does for every rw_ table: only the server reaches it. Supabase's API roles get nothing, and row-level
-- security with no policy refuses them even if a grant slips back in. The roles do not exist in plain Postgres or
-- PGlite: checked first.
ALTER TABLE rw_quiz_rounds ENABLE ROW LEVEL SECURITY;
ALTER TABLE rw_quiz_questions ENABLE ROW LEVEL SECURITY;
DO $api$
DECLARE
  api_role TEXT;
BEGIN
  FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = api_role) THEN
      EXECUTE format('REVOKE ALL ON TABLE rw_quiz_rounds FROM %I', api_role);
      EXECUTE format('REVOKE ALL ON TABLE rw_quiz_questions FROM %I', api_role);
    END IF;
  END LOOP;
END
$api$;

-- Last, so the version exists only when everything above did (the whole file is one transaction anyway).
INSERT INTO rw_schema_version (version) VALUES (5) ON CONFLICT (version) DO NOTHING;

COMMIT;
