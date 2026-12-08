// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { int, type Db, type Row } from './db';

import { HandlerError, UNAVAILABLE_MESSAGE } from './errors';

/**
 * The rw_schema_version this code needs: migrations/0005_daily_quiz.sql writes 5 (the study columns are read on every
 * sign-in, the daily spin reads rw_spins.spin_no, the quiz writes rw_quiz_rounds). 0001 writes 1, 0002 writes 2, 0003
 * (the birthday and profession columns) writes 3 and 0004 (rw_deleted_welcome_devices, read at every checkout) writes 4;
 * they run first.
 */
export const REQUIRED_SCHEMA_VERSION = 5;

/** Set once this isolate has seen a good schema; a missing one is checked again on the next request. */
let confirmed = false;

/** Postgres errors that mean "the rewards tables are not there for this role": undefined table, permission denied. */
const MISSING = new Set(['42P01', '42501']);

/**
 * The highest rw_schema_version row, or null when the table is missing or unreadable (wrong owner: the migration ran
 * as postgres instead of cheeseoclock_web). Other errors (the database is down) are thrown as they are.
 */
export async function schemaVersion(db: Db): Promise<number | null> {
  try {
    const rows = await db.query<{ v: unknown }>('SELECT max(version) AS v FROM rw_schema_version');
    const v = rows[0]?.v;
    return v === null || v === undefined ? null : int(v);
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && MISSING.has(code)) return null;
    throw e;
  }
}

/** True when the rewards tables are installed at the version this code needs (cached per isolate once true). */
export async function schemaReady(db: Db): Promise<boolean> {
  if (confirmed) return true;
  const version = await schemaVersion(db);
  if (version !== null && version >= REQUIRED_SCHEMA_VERSION) confirmed = true;
  return confirmed;
}

/** Fails closed with 503 'unavailable' until the migration has run (D12: only the app API answers 503). */
export async function requireSchema(db: Db, onMissing?: (found: number | null) => void): Promise<void> {
  if (await schemaReady(db)) return;
  onMissing?.(await schemaVersion(db).catch(() => null));
  throw new HandlerError('unavailable', UNAVAILABLE_MESSAGE);
}

/**
 * The same database, checked on its first use: the first query (or transaction) of a request waits for
 * requireSchema, so an endpoint that never touches the database (GET config) never needs the tables.
 */
export function gatedDb(db: Db, onMissing?: (found: number | null) => void): Db {
  let gate: Promise<void> | null = null;
  const ready = () => (gate ??= requireSchema(db, onMissing));
  return {
    async query<T extends Row>(sql: string, values?: readonly unknown[]) {
      await ready();
      return db.query<T>(sql, values);
    },
    async tx<T>(fn: (tx: Db) => Promise<T>) {
      await ready();
      return db.tx(fn);
    },
  };

}

/** Tests only: forget that this isolate saw a good schema. */
export function forgetSchemaCheck(): void {
  confirmed = false;
}
