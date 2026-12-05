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
import { pgClient } from '@/lib/db';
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
 * SMS sign-in and Spin & Win are off and are never switched on from here (D4, D7).
 *
 * Throws HandlerError 'unavailable' (the app API's 503) while a value is missing or malformed, and logs why once,
 * never the values.
 */
export function rewardsConfig(): ServerConfig {
  const hashSecret = process.env['REWARDS_HASH_SECRET'] ?? '';
  const owners = process.env['REWARDS_OWNER_PHONES'];
  const reviewers = process.env['REWARDS_REVIEW_PHONES'];
  const referralBase = process.env['REWARDS_REFERRAL_BASE']?.trim() || DEFAULT_REFERRAL_BASE;
  const key = JSON.stringify([hashSecret, owners ?? '', reviewers ?? '', referralBase]);
  if (cached !== null && cached.key === key) return cached.config;
  try {
    const config = serverConfig({
      hashSecret,
      ownerPhones: phoneList(owners),
      reviewPhones: phoneList(reviewers),
      referralBase,
      smsSignIn: false,
      spinCleared: false,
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

type Unsafe = Pick<postgres.Sql, 'unsafe'> | Pick<postgres.TransactionSql, 'unsafe'>;

/** postgres.js's client as the rewards server's PostgresJsLike, every value sent as text (as sql() sends them). */
function asPostgresJsLike(client: Unsafe, begin: postgres.Sql['begin'] | null): PostgresJsLike {
  return {
    unsafe: (text, params = []) => client.unsafe(text, params.map(asPgText)),
    begin: <T>(fn: (inner: PostgresJsLike) => Promise<T>) => {
      // The rewards server joins a nested transaction to the outer one and never begins inside one.
      if (begin === null) return Promise.reject(new Error('rewards: no transaction inside a transaction'));
      return begin((tx) => fn(asPostgresJsLike(tx, null))) as unknown as PromiseLike<T>;
    },
  };
}

/**
 * The rewards tables' database: the website's own postgres.js pool for this request (lib/db.ts pgClient: prepare false,
 * one statement at a time, 2 connections on Workers), taken on first use. No TCP database (the Neon HTTP driver, or no
 * DATABASE_URL) answers 'unavailable': the rewards server needs transactions.
 */
export function rewardsDb(): Db {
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
    db = postgresJsDb(asPostgresJsLike(client, client.begin.bind(client) as postgres.Sql['begin']));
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
