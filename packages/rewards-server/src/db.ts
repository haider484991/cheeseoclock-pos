// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
/**
 * The one database seam: plain SQL with $1... parameters, and transactions. Two adapters:
 * PGlite (tests) and any postgres.js client (the shop site's Worker; typed structurally, so it is not a dependency).
 *
 * Values cross the seam as Postgres text would (the shop's postgres.js client sends every value as text): a Date
 * goes in as its ISO string, JSON as a string with an explicit `::jsonb` cast. Every row value read back goes through
 * the helpers below (postgres.js gives int8 as a string, PGlite as a number).
 */

export type Row = Record<string, unknown>;

export interface Db {
  query<T extends Row = Row>(sql: string, values?: readonly unknown[]): Promise<T[]>;
  /** Runs `fn` in one transaction; nested calls join the outer transaction. */
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T>;
}

function params(values: readonly unknown[]): unknown[] {
  return values.map((v) => (v instanceof Date ? v.toISOString() : v));
}

/** What the PGlite adapter needs of a PGlite instance or one of its transactions. */
interface PgliteQueryable {
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}
interface PgliteLike extends PgliteQueryable {
  transaction<T>(fn: (tx: PgliteQueryable) => Promise<T>): Promise<T>;
}

function pgliteTx(tx: PgliteQueryable): Db {
  const db: Db = {
    async query<T extends Row>(sql: string, values: readonly unknown[] = []) {
      return (await tx.query<T>(sql, params(values))).rows;
    },
    tx: (fn) => fn(db),
  };
  return db;
}

export function pgliteDb(pg: PgliteLike): Db {
  return {
    async query<T extends Row>(sql: string, values: readonly unknown[] = []) {
      return (await pg.query<T>(sql, params(values))).rows;
    },
    tx: (fn) => pg.transaction((tx) => fn(pgliteTx(tx))),
  };
}

/**
 * The slice of a postgres.js `Sql` client used here: `unsafe(text, params)` and `begin(fn)`. Use it with the shop
 * site's client options (prepare: false, max_pipeline: 0 behind Supabase's pooler).
 */
export interface PostgresJsLike {
  unsafe(sql: string, params?: unknown[]): PromiseLike<readonly object[]>;
  begin<T>(fn: (sql: PostgresJsLike) => Promise<T>): PromiseLike<T>;
}

function postgresJsTx(sql: PostgresJsLike): Db {
  const db: Db = {
    async query<T extends Row>(text: string, values: readonly unknown[] = []) {
      return [...(await sql.unsafe(text, params(values)))] as T[];
    },
    tx: (fn) => fn(db),
  };
  return db;
}

export function postgresJsDb(sql: PostgresJsLike): Db {
  return {
    async query<T extends Row>(text: string, values: readonly unknown[] = []) {
      return [...(await sql.unsafe(text, params(values)))] as T[];
    },
    tx: (fn) => Promise.resolve(sql.begin((inner) => fn(postgresJsTx(inner)))),
  };
}

/** An integer column (int4, int8 as string or bigint). Throws on anything else: money is never a float. */
export function int(value: unknown): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' || typeof value === 'bigint' ? Number(value) : NaN;
  if (!Number.isSafeInteger(n)) throw new TypeError(`Expected an integer from the database, got ${String(value)}`);
  return n;
}

export function date(value: unknown): Date {
  const d = value instanceof Date ? value : typeof value === 'string' ? new Date(value) : null;
  if (d === null || Number.isNaN(d.getTime())) throw new TypeError(`Expected a timestamp from the database, got ${String(value)}`);
  return d;
}

export function dateOrNull(value: unknown): Date | null {
  return value === null || value === undefined ? null : date(value);
}

export function text(value: unknown): string {
  if (typeof value !== 'string') throw new TypeError(`Expected text from the database, got ${typeof value}`);
  return value;
}

export function textOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : text(value);
}

/** A jsonb column: parsed by PGlite and by the shop's postgres.js types, a string from a plain client. */
export function json(value: unknown): unknown {
  return typeof value === 'string' ? (JSON.parse(value) as unknown) : value;
}

/** A Postgres DATE as "YYYY-MM-DD" (drivers hand back a Date at UTC midnight or the text). */
export function dayText(value: unknown): string {
  if (typeof value === 'string') return value.slice(0, 10);
  return date(value).toISOString().slice(0, 10);
}
