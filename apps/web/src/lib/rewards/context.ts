import {
  HandlerError,
  NullSmsProvider,
  postgresJsDb,
  serverConfig,
  UNAVAILABLE_MESSAGE,
  type AdminContext,
  type Db,
  type HandlerContext,
  type PostgresJsLike,
  type ServerConfig,
  type ServerLogEvent,
} from '@cheeseoclock/rewards-server';
import type postgres from 'postgres';
import { pgClient, pgTransactionClient } from '@/lib/db';
import type { DashUser } from '@/lib/dashboard/session';
import { siteShopPolicy } from './shop-policy';

/**
 * The rewards app's server (packages/rewards-server) wired to this website: its configuration from the Worker's
 * secrets, its database through the website's own per-request postgres.js pool (lib/db.ts pgClient), the website's
 * ordering rules as its ShopPolicy (./shop-policy.ts), and no SMS (launch decision D7).
 *
 * Nothing here runs at module load: a missing or malformed secret makes only the app API answer 503 'unavailable'
 * (D12); every website page and route goes on as before.
 */

/** Launch decision D9: the www host, so Android App Links verify without the apex's redirect. */
export const DEFAULT_REFERRAL_BASE = 'https://www.cheeseoclock.net/r/';

/** A comma-separated secret as a list ("+923001234567, +923007654321"); empty or absent is an empty list. */
function phoneList(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
}

let cached: { key: string; config: ServerConfig } | null = null;
let refusedKey: string | null = null;

/**
 * The rewards server's configuration from the Worker's environment, made on first use and kept until a value changes:
 * - REWARDS_HASH_SECRET (secret, required): 32+ characters; keys every hash and session. Never rotated after launch.
 * - REWARDS_OWNER_PHONES (secret, may be empty): E.164 Pakistani mobiles, comma-separated. Empty in production (D8:
 *   the owner works in the website's dashboard).
 * - REWARDS_REVIEW_PHONES (secret, may be empty): the Play review phones (D7), comma-separated, never an owner phone.
 * - REWARDS_REFERRAL_BASE (plain var, optional): defaults to https://www.cheeseoclock.net/r/.
 * - REWARDS_SPIN_CLEARED (plain var, optional): exactly "true" lets the owner switch Spin & Win on in the dashboard
 *   (D4). Set 7 Dec 2026: the owner OK'd going live with Spin & Win and accepts the PPC 294-B risk without a lawyer.
 *   Anything else keeps Spin locked; switching it off always works.
 * SMS sign-in is off and is never switched on from here (D7).
 *
 * Throws HandlerError 'unavailable' (the app API's 503) while a value is missing or malformed, and logs why once,
 * never the values.
 */
/** REWARDS_SPIN_CLEARED: Spin & Win may be switched on (D4). Only the exact word "true" counts. */
export function spinCleared(): boolean {
  return process.env['REWARDS_SPIN_CLEARED']?.trim() === 'true';
}

export function rewardsConfig(): ServerConfig {
  const hashSecret = process.env['REWARDS_HASH_SECRET'] ?? '';
  const owners = process.env['REWARDS_OWNER_PHONES'];
  const reviewers = process.env['REWARDS_REVIEW_PHONES'];
  const referralBase = process.env['REWARDS_REFERRAL_BASE']?.trim() || DEFAULT_REFERRAL_BASE;
  const spin = spinCleared();
  const key = JSON.stringify([hashSecret, owners ?? '', reviewers ?? '', referralBase, spin]);
  if (cached !== null && cached.key === key) return cached.config;
  try {
    const config = serverConfig({
      hashSecret,
      ownerPhones: phoneList(owners),
      reviewPhones: phoneList(reviewers),
      referralBase,
      smsSignIn: false,
      spinCleared: spin,
    });
    cached = { key, config };
    refusedKey = null;
    return config;
  } catch (e) {
    if (refusedKey !== key) {
      refusedKey = key;
      // serverConfig's messages name the setting and a count, never a value.
      console.error(
        'rewards app API off (503):',
        hashSecret === '' ? 'REWARDS_HASH_SECRET is not set' : e instanceof Error ? e.message : 'configuration refused',
      );
    }
    throw new HandlerError('unavailable', UNAVAILABLE_MESSAGE);
  }
}

/** A value as the website's own sql() sends it: Postgres text, NULL for null (lib/db.ts asText; dates as ISO). */
function asPgText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

type Unsafe = Pick<postgres.Sql, 'unsafe'>;

/**
 * What a transaction is given (lib/db.ts pgTransactionClient): a client of its own with one connection, whose idle
 * timeout outlasts the transaction's deadline.
 */
type TxClient = Pick<postgres.Sql, 'unsafe' | 'end'>;
type OpenTx = (onclose: () => void) => TxClient;

/** A statement inside a transaction: the rows, with the command Postgres answered (COMMIT may answer ROLLBACK). */
type TxRows = readonly object[] & { command?: string };

/**
 * How long one transaction may take, from opening its connection to COMMIT, before it fails (TX_DEADLINE) and its
 * client is destroyed (Postgres rolls back what it had). Rewards transactions take milliseconds; this is for a
 * connection that never comes up (postgres.js reconnects for ever when the server closes it during startup), a
 * statement that never answers, or work inside the transaction waiting on something else (the shop's menu read
 * through the request's pool), any of which would otherwise hold the request until the Worker is killed. A COMMIT
 * the deadline interrupts may still have been kept; every rewards write is idempotent, so the retry is safe.
 */
export const TX_DEADLINE_MS = 15_000;

/** The transaction client's idle timeout (seconds) for a deadline: always longer (lib/db.ts pgTransactionClient). */
export function txIdleSeconds(deadlineMs: number): number {
  return Math.ceil(deadlineMs / 1000) + 1;
}

/**
 * postgres.js's client as the rewards server's PostgresJsLike, every value sent as text (as sql() sends them). A
 * transaction runs on a client of its own (inTransaction), never on the pool's `reserve()` or postgres.js's `begin`
 * (lib/db.ts pgTransactionClient says why).
 */
function asPostgresJsLike(client: Unsafe, openTx: OpenTx | null, deadlineMs: number): PostgresJsLike {
  return {
    unsafe: (text, params = []) => client.unsafe(text, params.map(asPgText)),
    begin: <T>(fn: (inner: PostgresJsLike) => Promise<T>): PromiseLike<T> => {
      // The rewards server joins a nested transaction to the outer one and never begins inside one.
      if (openTx === null) return Promise.reject(new Error('rewards: no transaction inside a transaction'));
      return inTransaction(openTx, deadlineMs, (send) =>
        fn(asPostgresJsLike({ unsafe: send } as unknown as Unsafe, null, deadlineMs)),
      );
    },
  };
}

/**
 * Runs `fn` between BEGIN and COMMIT on a client of its own with one connection (lib/db.ts pgTransactionClient), then
 * ends that client. ROLLBACK when `fn` throws; COMMIT that Postgres answers with ROLLBACK (an error caught inside `fn`)
 * throws, never passes for kept.
 *
 * A statement must never run outside its transaction. When a connection closes, postgres.js opens a new one for the
 * next statement it routes, which would run there on its own (autocommit) and be kept; a COMMIT would even answer
 * COMMIT there, for a transaction Postgres had rolled back. So once the connection has closed or failed (Postgres then
 * rolls the transaction back), every statement, ROLLBACK and COMMIT included, fails with CONNECTION_CLOSED unsent:
 * - the check runs inside postgres.js's own routing of the statement (guardRouting): postgres.js routes it a
 *   microtask after execute(), and a close can arrive in between (found in review, 6 Dec 2026);
 * - statements go one at a time, the next only after the one before answered, so none ever waits in postgres.js's
 *   queue, from which a closing connection starts a new one on its own;
 * - an error postgres.js raised itself (no `severity`: the connection broke) counts as closed, even without the close.
 *
 * Once `fn` has finished (ROLLBACK or COMMIT queued), a statement it still sends (a branch it did not wait for) fails
 * unsent: after ROLLBACK it would run on its own and be kept. Past `deadlineMs` the transaction fails at once with
 * TX_DEADLINE, whatever `fn` is waiting on, and the client is destroyed, which fails the statement in flight; `fn`,
 * if it goes on, can send nothing more (TX_DEADLINE_MS says why).
 */
async function inTransaction<T>(
  openTx: OpenTx,
  deadlineMs: number,
  fn: (send: (text: string, params?: unknown[]) => Promise<TxRows>) => Promise<T>,
): Promise<T> {
  let closed = false;
  let finished = false;
  const isClosed = () => closed;
  const client = openTx(() => {
    closed = true;
  });
  let expire!: (e: Error) => void;
  const expired = new Promise<never>((_, reject) => (expire = reject));
  expired.catch(() => undefined); // only ever waited on in a race with the work
  const deadline = setTimeout(() => {
    closed = true;
    expire(Object.assign(new Error(`rewards: the transaction ran past its ${deadlineMs} ms deadline`), { code: 'TX_DEADLINE' }));
    client.end({ timeout: 0 }).catch(() => undefined);
  }, deadlineMs);
  const bounded = <X>(work: Promise<X>): Promise<X> => Promise.race([work, expired]);
  let previous: Promise<unknown> = Promise.resolve();
  const run = (text: string, params: unknown[] = []): Promise<TxRows> => {
    const turn = previous.then((): PromiseLike<TxRows> => {
      if (closed) throw connectionClosed();
      const query = client.unsafe(text, params as postgres.ParameterOrJSON<never>[]);
      guardRouting(query, isClosed);
      query.execute();
      return query as unknown as PromiseLike<TxRows>;
    });
    previous = turn.catch((e: unknown) => {
      if (!answeredByPostgres(e)) closed = true;
    });
    return turn;
  };
  const send = (text: string, params: unknown[] = []): Promise<TxRows> =>
    finished
      ? Promise.reject(new Error('rewards: a statement sent after its transaction ended (never run on its own)'))
      : run(text, params);
  try {
    await bounded(run('BEGIN'));
    let result: T;
    try {
      result = await bounded(fn(send));
    } catch (e) {
      finished = true;
      await bounded(run('ROLLBACK')).catch(() => undefined);
      throw e;
    }
    finished = true;
    const done = await bounded(run('COMMIT'));
    if (done.command !== 'COMMIT') throw new Error(`rewards: the transaction was not committed (${done.command ?? 'no answer'})`);
    return result;
  } finally {
    clearTimeout(deadline);
    // Its socket closed before the next transaction opens one (a Worker request may hold only six at once); a
    // connection that already closed or failed has nothing to wait for.
    await client.end({ timeout: closed ? 0 : 1 }).catch(() => undefined);
  }
}

/** As postgres.js's own error for a connection that closed: no `severity`, since Postgres did not send it. */
function connectionClosed(): Error {
  return Object.assign(new Error('rewards: the database connection closed during the transaction'), { code: 'CONNECTION_CLOSED' });
}

/** postgres.js 3.4.9's Query: `handler` routes it to a connection, `reject` fails it (src/query.js, cf/src/query.js). */
type Routable = { handler?: ((query: Routable) => unknown) & { debug?: unknown }; reject?: (e: unknown) => void };

/**
 * Makes postgres.js's routing of `query` refuse it once the transaction's connection has closed. postgres.js calls
 * `query.handler(query)` a microtask after execute() (Query.handle: `await 1`); the check has to run there, in the
 * same step as the routing. Without that hook (another postgres.js) no transaction runs at all, rather than unguarded.
 */
function guardRouting(query: unknown, isClosed: () => boolean): void {
  const q = query as Routable;
  const route = q.handler;
  const reject = q.reject;
  if (typeof route !== 'function' || typeof reject !== 'function') {
    throw new Error('rewards: postgres.js no longer routes a query through query.handler; refusing to run the transaction unguarded');
  }
  // Refused, it is this query that fails (its own reject), whatever the router was handed.
  const guarded = Object.assign((x: Routable) => (isClosed() ? reject(connectionClosed()) : route(x)), { debug: route.debug });
  q.handler = guarded;
}

/**
 * An error Postgres sent (postgres.js PostgresError carries the server's severity), as against the connection breaking
 * (postgres.js's own CONNECTION_* errors carry none). Not by class name: the Worker's bundle may rename classes.
 */
function answeredByPostgres(e: unknown): boolean {
  return typeof e === 'object' && e !== null && typeof (e as { severity?: unknown }).severity === 'string';
}

/**
 * The rewards tables' database: the website's own postgres.js pool for this request (lib/db.ts pgClient: prepare false,
 * one statement at a time, 2 connections on Workers), taken on first use, and a client of its own for each transaction
 * (lib/db.ts pgTransactionClient). No TCP database (the Neon HTTP driver, or no DATABASE_URL) answers 'unavailable': the
 * rewards server needs transactions. `txDeadlineMs` replaces TX_DEADLINE_MS (the tests shorten it).
 */
export function rewardsDb(options: { txDeadlineMs?: number } = {}): Db {
  const deadlineMs = options.txDeadlineMs ?? TX_DEADLINE_MS;
  let db: Db | null = null;
  const real = (): Db => {
    if (db !== null) return db;
    let client: postgres.Sql;
    try {
      client = pgClient();
    } catch (e) {
      console.error('rewards database unavailable (503):', e instanceof Error ? e.message : 'no client');
      throw new HandlerError('unavailable', UNAVAILABLE_MESSAGE);
    }
    db = postgresJsDb(asPostgresJsLike(client, (onclose) => pgTransactionClient(onclose, txIdleSeconds(deadlineMs)), deadlineMs));
    return db;
  };
  return {
    query: async (text, values) => real().query(text, values),
    tx: async (fn) => real().tx(fn),
  };
}

/** The `Authorization: Bearer <token>` token, or null. */
export function bearerToken(req: Request): string | null {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization')?.trim() ?? '');
  return m?.[1] ?? null;
}

/**
 * The caller's address for the per-network sign-in limits: Cloudflare's cf-connecting-ip (Cloudflare sets it; a client
 * cannot), else x-real-ip (off Cloudflare), else 'unknown' (one shared bucket). Never x-forwarded-for, which a client
 * can write itself.
 */
export function clientIp(req: Request): string {
  return req.headers.get('cf-connecting-ip')?.trim() || req.headers.get('x-real-ip')?.trim() || 'unknown';
}

/** A short id tying one request's log lines together (Cloudflare's ray id when there is one). */
function requestId(req: Request | null): string {
  return req?.headers.get('cf-ray')?.trim() || crypto.randomUUID().slice(0, 8);
}

/** The server's sanitized events (never a phone, token or code) to the Worker's log. */
function logTo(id: string): (event: ServerLogEvent) => void {
  return (event) => console.error(`rewards [${id}]`, JSON.stringify(event));
}

/**
 * Everything one app API request's handler may use. Throws HandlerError 'unavailable' while the configuration is
 * missing or malformed (the route answers 503).
 */
export function appContext(req: Request, now: Date = new Date()): HandlerContext {
  const config = rewardsConfig();
  return {
    db: rewardsDb(),
    now,
    shop: siteShopPolicy(),
    auth: { token: bearerToken(req), ip: clientIp(req) },
    config,
    sms: new NullSmsProvider(),
    log: logTo(requestId(req)),
  };
}

/**
 * The rewards admin functions' context for a dashboard login (launch decision D8): the OWNER role only; a manager
 * gets HandlerError 'forbidden'. The caller has already checked the session (requireUser / userFromRequest).
 */
export function dashboardOwnerContext(
  user: Pick<DashUser, 'loginId' | 'displayName' | 'role'>,
  now: Date = new Date(),
): AdminContext {
  if (user.role !== 'owner') throw new HandlerError('forbidden', 'Owner only');
  return {
    db: rewardsDb(),
    now,
    config: rewardsConfig(),
    owner: { kind: 'dashboard', dashLoginId: user.loginId, name: user.displayName.trim().slice(0, 120) || 'Owner' },
  };
}

/** A context for the Worker's own jobs (the nightly cron, the till status hook): the database and a log, no request. */
export function jobLog(job: string): (event: ServerLogEvent) => void {
  return logTo(`${job}-${crypto.randomUUID().slice(0, 8)}`);
}
