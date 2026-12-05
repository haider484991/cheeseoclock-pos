// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { MINUTE_MS } from '@cheeseoclock/rewards-shared';

import { keyedHash } from '../crypto';
import { int, type Db } from '../db';
import { fail } from '../errors';

export interface Limit {
  max: number;
  minutes: number;
}

/** The stored key of a rate-limit subject (a phone, device id or IP): a salted hash, never the raw value. */
export function limitKey(secret: string, bucket: string, key: string): Promise<string> {
  return keyedHash(secret, `limit:${bucket}`, key);
}

/**
 * The network a limit counts: an IPv4 address as it is, an IPv6 address by its /64 (one home or phone line gets a whole
 * /64, so counting single addresses would give one person 2^64 fresh allowances). Null (no address) stays null.
 */
export function networkLimitKey(ip: string | null): string | null {
  if (ip === null || !ip.includes(':')) return ip;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped?.[1]) return mapped[1];
  const [addr = ''] = ip.toLowerCase().split('%');
  const [head = '', tail] = addr.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const gap = tail === undefined ? [] : Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0');
  const groups = [...left, ...gap, ...right].slice(0, 4).map((g) => (Number.parseInt(g, 16) || 0).toString(16));
  while (groups.length < 4) groups.push('0');
  return `${groups.join(':')}::/64`;
}

/** Events of one kind for one key after `since` (or from `since` on, when `inclusive`). */
export async function countRecent(db: Db, bucket: string, keyHash: string, since: Date, inclusive = false): Promise<number> {
  const rows = await db.query<{ n: unknown }>(
    `SELECT count(*)::int AS n FROM rw_rate_limits WHERE bucket = $1 AND key_hash = $2 AND created_at ${inclusive ? '>=' : '>'} $3`,
    [bucket, keyHash, since],
  );
  return int(rows[0]?.n ?? 0);
}

export async function recordEvent(db: Db, bucket: string, keyHash: string, now: Date): Promise<void> {
  await db.query('INSERT INTO rw_rate_limits (bucket, key_hash, created_at) VALUES ($1, $2, $3)', [bucket, keyHash, now]);
}

/**
 * Counts one more event for each key, or refuses with `rate_limited` when any key is already at its limit.
 * Keys are hashed under the server secret: no raw phone, device id or IP is stored. A null key is not limited.
 */
export async function takeOrRefuse(
  db: Db,
  secret: string,
  now: Date,
  checks: readonly { bucket: string; key: string | null; limit: Limit }[],
): Promise<void> {
  const hashed: { bucket: string; hash: string; limit: Limit }[] = [];
  for (const { bucket, key, limit } of checks) {
    if (key !== null) hashed.push({ bucket, hash: await limitKey(secret, bucket, key), limit });
  }
  // One request at a time per key until this transaction ends: two requests counting at once would both pass.
  // Locks are taken in one fixed order, so two requests never wait on each other.
  const order = [...hashed].sort((a, b) => `${a.bucket}:${a.hash}`.localeCompare(`${b.bucket}:${b.hash}`));
  for (const { bucket, hash } of order) {
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`rw-limit:${bucket}:${hash}`]);
  }
  for (const { bucket, hash, limit } of hashed) {
    const since = new Date(now.getTime() - limit.minutes * MINUTE_MS);
    if ((await countRecent(db, bucket, hash, since)) >= limit.max) {
      fail('rate_limited', 'Too many tries. Wait a few minutes and try again.');
    }
  }
  for (const { bucket, hash } of hashed) await recordEvent(db, bucket, hash, now);
}
