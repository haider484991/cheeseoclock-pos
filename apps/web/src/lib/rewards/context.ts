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
 * How long one transaction's work may take, from BEGIN answered to COMMIT, before it fails (TX_DEADLINE) and its client
 * is destroyed (Postgres rolls back what it had). Rewards transactions take milliseconds; this is for a statement that
 * never answers, or work inside the transaction waiting on something else, either of which would otherwise hold the
 * request until the Worker is killed. A COMMIT the deadline interrupts may still have been kept; every rewards write is
 * idempotent, so the retry is safe. Opening the connection is bounded on its own (TX_CONNECT_MS).
 */
export const TX_DEADLINE_MS = 15_000;

/**
 * Opening a transaction's connection with its BEGIN answered (begun). Milliseconds as a rule; this is for a connection
 * that comes up slowly (a cold isolate) or never (postgres.js reconnects for ever when the server closes it during
 * startup). Past TX_CONNECT_MS a second client is opened BESIDE the first, which is kept: whichever BEGIN answers first
 * runs the transaction, and the other client is destroyed with nothing but BEGIN sent on it, so it can never commit
 * anything. TX_CONNECT only when neither has answered by TX_CONNECT_ATTEMPTS × TX_CONNECT_MS (10 s). Kept apart from
 * TX_DEADLINE_MS, so a slow connection takes nothing from the work's own time (the TEST Worker, 7 Dec 2026: POST orders
 * hit TX_DEADLINE on 3 of 7 cold-isolate calls).
 *
 * These bounds cover the transaction only: at most 10 s to open + 15 s of work = 25 s. Reads through the request's
 * pool come on top (POST orders reads the shop's menu and heartbeat, up to 10 s, before its transaction opens). So an
 * app call can time out in the app while the server still commits: any endpoint the app gives 15 s (app/src/api/http.ts),
 * and even placing an order (30 s) when every bound runs out. That is safe: every rewards write is idempotent, so the
 * app's retry gets what was kept.
 */
export const TX_CONNECT_MS = 5_000;
/** Clients one transaction may open, at most two at once (with the request pool's two, four of a Worker request's six). */
export const TX_CONNECT_ATTEMPTS = 2;

/** The transaction client's idle timeout (seconds) for a deadline: always longer (lib/db.ts pgTransactionClient). */
export function txIdleSeconds(deadlineMs: number): number {
  return Math.ceil(deadlineMs / 1000) + 1;
}

/**
 * postgres.js's client as the rewards server's PostgresJsLike, every value sent as text (as sql() sends them). A
 * transaction runs on a client of its own (inTransaction), never on the pool's `reserve()` or postgres.js's `begin`
 * (lib/db.ts pgTransactionClient says why).
 */
function asPostgresJsLike(client: Unsafe, openTx: OpenTx | null, limits: TxLimits): PostgresJsLike {
  return {
    unsafe: (text, params = []) => client.unsafe(text, params.map(asPgText)),
    begin: <T>(fn: (inner: PostgresJsLike) => Promise<T>): PromiseLike<T> => {
      // The rewards server joins a nested transaction to the outer one and never begins inside one.
      if (openTx === null) return Promise.reject(new Error('rewards: no transaction inside a transaction'));
      return inTransaction(openTx, limits, (send) => fn(asPostgresJsLike({ unsafe: send } as unknown as Unsafe, null, limits)));
    },
  };
}

/** A transaction's two bounds: opening its connection with BEGIN (TX_CONNECT_MS), then its work (TX_DEADLINE_MS). */
type TxLimits = { connectMs: number; deadlineMs: number };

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
 * unsent: after ROLLBACK it would run on its own and be kept.
 *
 * Two bounds, after which the client is destroyed (failing the statement in flight) and nothing more can be sent:
 * - opening the connection with BEGIN (begun): a second client beside a first still opening after `limits.connectMs`,
 *   TX_CONNECT when neither BEGIN has answered by twice that;
 * - the work, from BEGIN answered: past `limits.deadlineMs` the transaction fails at once with TX_DEADLINE, whatever
 *   `fn` is waiting on, saying whether a statement was unanswered or `fn` was waiting on something else.
 */
async function inTransaction<T>(
  openTx: OpenTx,
  limits: TxLimits,
  fn: (send: (text: string, params?: unknown[]) => Promise<TxRows>) => Promise<T>,
): Promise<T> {
  const { tx, others } = await begun(openTx, limits.connectMs);
  let finished = false;
  const deadline = setTimeout(
    () => tx.fail('TX_DEADLINE', `the transaction ran past its ${limits.deadlineMs} ms deadline`),
    limits.deadlineMs,
  );
  const send = (text: string, params: unknown[] = []): Promise<TxRows> =>
    finished
      ? Promise.reject(new Error('rewards: a statement sent after its transaction ended (never run on its own)'))
      : tx.run(text, params);
  try {
    let result: T;
    try {
      result = await tx.bounded(fn(send));
    } catch (e) {
      finished = true;
      await tx.bounded(tx.run('ROLLBACK')).catch(() => undefined);
      throw e;
    }
    finished = true;
    const done = await tx.bounded(tx.run('COMMIT'));
    if (done.command !== 'COMMIT') throw new Error(`rewards: the transaction was not committed (${done.command ?? 'no answer'})`);
    return result;
  } finally {
    clearTimeout(deadline);
    await Promise.all([tx.end(), others]);
  }
}

/**
 * A client (openTx) inside BEGIN, with a second beside it when the first is slow (TX_CONNECT_MS says why): the client
 * whose BEGIN answered first, and `others`, the ending of every other client it opened (awaited before the request
 * opens more connections). Nothing but BEGIN ever goes out on another client: it is destroyed the moment one BEGIN
 * answers, so its own BEGIN, answered or not, can never be followed by anything (Postgres rolls back an empty
 * transaction whose connection is gone).
 * - a client is opened at once; a second after `connectMs` if no BEGIN has answered, the first kept;
 * - a BEGIN that fails at the connection (failedAtConnection: ECONNRESET, CONNECTION_CLOSED) opens the second at once;
 * - a BEGIN that fails otherwise (Postgres refused it) fails the whole at once, unless the other client is still opening;
 * - past TX_CONNECT_ATTEMPTS × `connectMs` with no BEGIN answered, every client still opening is destroyed: TX_CONNECT.
 * When both clients failed, the last failure is the error.
 */
async function begun(openTx: OpenTx, connectMs: number): Promise<{ tx: TxSession; others: Promise<void> }> {
  const limitMs = TX_CONNECT_ATTEMPTS * connectMs;
  const opening = new Set<TxSession>();
  const endings: Array<Promise<void>> = [];
  let tried = 0;
  let gaveUp = false;
  let decided = false;
  let decide!: { won: (tx: TxSession) => void; lost: (e: unknown) => void };
  const first = new Promise<TxSession>((won, lost) => (decide = { won, lost }));
  const failed = (error: unknown) => {
    decided = true;
    decide.lost(error);
  };
  const open = (why: string | null): void => {
    if (decided || gaveUp || tried >= TX_CONNECT_ATTEMPTS) return;
    tried += 1;
    // In the Worker's log, so a slow or broken connection shows even when the second client saves the request.
    if (why !== null) console.warn(`rewards: ${why}; opening a second client`);
    let tx: TxSession;
    try {
      tx = txSession(openTx);
    } catch (e) {
      // No client at all (no TCP database): not the connection, so no second try; the first may still open.
      if (opening.size === 0) failed(e);
      return;
    }
    opening.add(tx);
    tx.bounded(tx.run('BEGIN')).then(
      () => {
        opening.delete(tx);
        if (decided) return; // the other BEGIN answered first: this client was destroyed then
        decided = true;
        for (const other of opening) endings.push(other.destroy());
        opening.clear();
        decide.won(tx);
      },
      (error: unknown) => {
        opening.delete(tx);
        if (decided) return; // destroyed as the loser when the other's BEGIN answered
        endings.push(tx.end());
        if (failedAtConnection(error) && !gaveUp && tried < TX_CONNECT_ATTEMPTS) {
          open(`a transaction's connection failed before BEGIN answered (${codeOf(error)})`);
        } else if (opening.size === 0) {
          failed(error);
        }
      },
    );
  };
  open(null);
  const hedge = setTimeout(() => open(`a transaction's connection did not open within ${connectMs} ms`), connectMs);
  const giveUp = setTimeout(() => {
    gaveUp = true;
    for (const tx of [...opening]) {
      tx.fail('TX_CONNECT', `the transaction's connection did not open within ${limitMs} ms (${tried} clients tried)`);
    }
  }, limitMs);
  try {
    const tx = await first;
    return { tx, others: Promise.all(endings).then(() => undefined) };
  } catch (e) {
    await Promise.all(endings);
    throw e;
  } finally {
    clearTimeout(hedge);
    clearTimeout(giveUp);
  }
}

/**
 * A BEGIN that failed at the connection, not refused by Postgres: an error postgres.js raised itself (no `severity`:
 * ECONNRESET, CONNECTION_CLOSED) or the refusal of a client whose connection had closed. Only BEGIN went out, so a
 * second client may be tried. Not a postgres.js that cannot be guarded (TX_UNGUARDED): a second one would be the same.
 */
function failedAtConnection(e: unknown): boolean {
  return !answeredByPostgres(e) && codeOf(e) !== 'TX_UNGUARDED';
}

/** An error's `code`, for the log and the checks above ('no code' when it has none). */
function codeOf(e: unknown): string {
  const code = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? code : 'no code';
}

/** One transaction's client with its guards (inTransaction says which). */
interface TxSession {
  /** The statement, after the one before it answered; refused unsent once the connection closed. */
  run(text: string, params?: unknown[]): Promise<TxRows>;
  /** `work`, or the failure `fail` raised, whichever comes first. */
  bounded<X>(work: Promise<X>): Promise<X>;
  /** Fails the transaction at once (error `code`), destroys the client, and nothing more is sent. */
  fail(code: 'TX_CONNECT' | 'TX_DEADLINE', what: string): void;
  /** Ends the client: its socket closed before the next transaction opens one (a Worker request may hold only six). */
  end(): Promise<void>;
  /** Destroys the client at once (failing what is in flight): nothing more is ever sent on it. */
  destroy(): Promise<void>;
}

function txSession(openTx: OpenTx): TxSession {
  let closed = false;
  let answered = 0;
  let inFlight = false;
  const isClosed = () => closed;
  const client = openTx(() => {
    closed = true;
  });
  let raise!: (e: Error) => void;
  const failed = new Promise<never>((_, reject) => (raise = reject));
  failed.catch(() => undefined); // only ever waited on in a race with the work
  let previous: Promise<unknown> = Promise.resolve();
  return {
    run(text, params = []) {
      const turn = previous.then((): PromiseLike<TxRows> => {
        if (closed) throw connectionClosed();
        const query = client.unsafe(text, params as postgres.ParameterOrJSON<never>[]);
        guardRouting(query, isClosed);
        query.execute();
        inFlight = true;
        return query as unknown as PromiseLike<TxRows>;
      });
      previous = turn.then(
        () => {
          inFlight = false;
          answered += 1;
        },
        (e: unknown) => {
          inFlight = false;
          if (!answeredByPostgres(e)) closed = true;
        },
      );
      return turn;
    },
    bounded: <X>(work: Promise<X>): Promise<X> => Promise.race([work, failed]),
    fail(code, what) {
      // What it was waiting on, for the log: a statement the database never answered, or something else.
      const state = inFlight ? 'a statement unanswered' : 'no statement in flight';
      closed = true;
      raise(Object.assign(new Error(`rewards: ${what} (statements answered: ${answered}; ${state})`), { code }));
      client.end({ timeout: 0 }).catch(() => undefined);
    },
    // A connection that already closed or failed has nothing to wait for.
    end: () => client.end({ timeout: closed ? 0 : 1 }).catch(() => undefined),
    destroy() {
      closed = true;
      return client.end({ timeout: 0 }).catch(() => undefined);
    },
  };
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
    throw Object.assign(
      new Error('rewards: postgres.js no longer routes a query through query.handler; refusing to run the transaction unguarded'),
      { code: 'TX_UNGUARDED' },
    );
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
 * rewards server needs transactions. `txDeadlineMs` and `txConnectMs` replace TX_DEADLINE_MS and TX_CONNECT_MS (the
 * nightly export lengthens the first, the tests shorten both).
 */
export function rewardsDb(options: { txDeadlineMs?: number; txConnectMs?: number } = {}): Db {
  const limits: TxLimits = { connectMs: options.txConnectMs ?? TX_CONNECT_MS, deadlineMs: options.txDeadlineMs ?? TX_DEADLINE_MS };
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
    db = postgresJsDb(asPostgresJsLike(client, (onclose) => pgTransactionClient(onclose, txIdleSeconds(limits.deadlineMs)), limits));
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
