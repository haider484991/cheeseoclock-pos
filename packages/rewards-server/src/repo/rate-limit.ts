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
  const hashed: { bucket: string; hash: string }[] = [];
  for (const { bucket, key, limit } of checks) {
    if (key === null) continue;
    const hash = await limitKey(secret, bucket, key);
    const since = new Date(now.getTime() - limit.minutes * MINUTE_MS);
    if ((await countRecent(db, bucket, hash, since)) >= limit.max) {
      fail('rate_limited', 'Too many tries. Wait a few minutes and try again.');
    }
    hashed.push({ bucket, hash });
  }
  for (const { bucket, hash } of hashed) await recordEvent(db, bucket, hash, now);
}
