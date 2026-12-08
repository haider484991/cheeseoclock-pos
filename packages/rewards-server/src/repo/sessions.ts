// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { addDays } from '@cheeseoclock/rewards-shared';

import { SIGN_IN, type ServerConfig } from '../config';
import { derivedToken, keyedHash, sha256Hex } from '../crypto';
import { text, textOrNull, type Db } from '../db';
import { fail } from '../errors';
import { checkedDashboardOwner } from '../actor';
import type { HandlerContext, OwnerActor } from '../context';

import { customerOf, type Customer } from './customers';

export type Role = 'customer' | 'owner';

export interface Session {
  id: string;
  role: Role;
  deviceHash: string | null;
  ipHash: string | null;
  customer: Customer & { phone: string };
}

/** The session token a challenge hands out: derived from the server secret, so only its hash is ever stored. */
export function challengeToken(secret: string, challengeId: string, nonce: string): Promise<string> {
  return derivedToken(secret, 'session', `${challengeId}:${nonce}`);
}

export function isOwnerPhone(config: ServerConfig, phone: string): boolean {
  return config.ownerPhones.includes(phone);
}

export function networkHash(config: ServerConfig, ip: string | null): Promise<string | null> {
  return ip === null || ip.trim() === '' ? Promise.resolve(null) : keyedHash(config.hashSecret, 'network', ip.trim());
}

export function deviceHash(config: ServerConfig, deviceId: string | null | undefined): Promise<string | null> {
  return deviceId ? keyedHash(config.hashSecret, 'device', deviceId) : Promise.resolve(null);
}

/** A new session for a verified phone; the owner role only for a phone on the configured allowlist. */
export async function createSession(
  db: Db,
  config: ServerConfig,
  args: { token: string; customer: Customer; phone: string; deviceHash: string | null; ipHash: string | null; now: Date },
): Promise<string> {
  const role: Role = isOwnerPhone(config, args.phone) ? 'owner' : 'customer';
  const rows = await db.query<{ id: unknown }>(
    `INSERT INTO rw_sessions (token_hash, customer_id, role, device_hash, ip_hash, created_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [await sha256Hex(args.token), args.customer.id, role, args.deviceHash, args.ipHash, args.now, addDays(args.now, SIGN_IN.sessionDays)],
  );
  if (args.deviceHash !== null) {
    await db.query(
      `INSERT INTO rw_devices (customer_id, device_hash, first_seen_at, last_seen_at) VALUES ($1, $2, $3, $3)
       ON CONFLICT (customer_id, device_hash) DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at`,
      [args.customer.id, args.deviceHash, args.now],
    );
  }
  return text(rows[0]?.id);
}

/** The signed-in customer, or `unauthorized`: no token, unknown, signed out, expired, or the account deleted. */
export async function requireSession(ctx: HandlerContext): Promise<Session> {
  const token = ctx.auth.token;
  if (token === null || token.length < 16 || token.length > 512) fail('unauthorized', 'Sign in again');
  const rows = await ctx.db.query(
    `SELECT s.id AS session_id, s.role, s.device_hash, s.ip_hash, c.id, c.phone, c.phone_hash, c.name, c.level,
            c.level_checked_on::text AS level_checked_on, c.is_staff, c.referral_code, c.created_at, c.deleted_at,
            c.birth_day, c.birth_month, c.birthday_set_at, c.profession, c.study_level, c.study_group
       FROM rw_sessions s JOIN rw_customers c ON c.id = s.customer_id
      WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > $2 AND c.deleted_at IS NULL`,
    [await sha256Hex(token), ctx.now],
  );
  const row = rows[0];
  if (!row) fail('unauthorized', 'Sign in again');
  const customer = customerOf(row);
  if (customer.phone === null) fail('unauthorized', 'Sign in again');
  return {
    id: text(row.session_id),
    role: row.role === 'owner' ? 'owner' : 'customer',
    deviceHash: textOrNull(row.device_hash),
    ipHash: textOrNull(row.ip_hash),
    customer: { ...customer, phone: customer.phone },
  };
}

/**
 * The owner acting (D8): the website dashboard's owner when the site set `ctx.owner` (it checked the owner role first),
 * otherwise an app owner session: created for a phone on the allowlist, and that phone still on it (taking a phone
 * off the list ends its owner access at once). The allowlist is empty in production: no app session is ever owner.
 */
export async function requireOwner(ctx: HandlerContext): Promise<OwnerActor> {
  if (ctx.owner?.kind === 'dashboard') return checkedDashboardOwner(ctx.owner);
  const session = await requireSession(ctx);
  if (session.role !== 'owner' || !isOwnerPhone(ctx.config, session.customer.phone)) fail('forbidden', 'Owner only');
  return { kind: 'app', customerId: session.customer.id };
}


export async function revokeSession(db: Db, sessionId: string, now: Date): Promise<void> {
  await db.query('UPDATE rw_sessions SET revoked_at = $2 WHERE id = $1 AND revoked_at IS NULL', [sessionId, now]);
}
