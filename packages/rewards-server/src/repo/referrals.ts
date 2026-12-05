// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import type { ReferralParty } from '@cheeseoclock/rewards-shared';

import { date, dateOrNull, int, json, text, textOrNull, type Db, type Row } from '../db';
import type { Customer } from './customers';

export type ReferralStatus = 'active' | 'held' | 'blocked';

export interface Referral {
  id: string;
  code: string;
  inviterId: string;
  friendId: string;
  claimedAt: Date;
  status: ReferralStatus;
  holdReasons: string[];
  /** Invites the inviter made in the 24 hours before this claim. */
  invitesLastDay: number;
  firstOrderId: string | null;
  firstDeliveredAt: Date | null;
}

const COLUMNS = `r.id, r.code, r.inviter_id, r.friend_id, r.claimed_at, r.status, r.hold_reasons, r.invites_last_day,
  r.first_order_id, r.first_delivered_at`;

function statusOf(value: unknown): ReferralStatus {
  return value === 'held' ? 'held' : value === 'blocked' ? 'blocked' : 'active';
}

function referralOf(row: Row): Referral {
  const reasons = json(row.hold_reasons);
  return {
    id: text(row.id),
    code: text(row.code),
    inviterId: text(row.inviter_id),
    friendId: text(row.friend_id),
    claimedAt: date(row.claimed_at),
    status: statusOf(row.status),
    holdReasons: Array.isArray(reasons) ? reasons.filter((r): r is string => typeof r === 'string') : [],
    invitesLastDay: int(row.invites_last_day),
    firstOrderId: textOrNull(row.first_order_id),
    firstDeliveredAt: dateOrNull(row.first_delivered_at),
  };
}

/** The link this customer joined through, if any. */
export async function referralOfFriend(db: Db, friendId: string, lock = false): Promise<Referral | null> {
  const rows = await db.query(`SELECT ${COLUMNS} FROM rw_referrals r WHERE r.friend_id = $1${lock ? ' FOR UPDATE' : ''}`, [friendId]);
  return rows[0] ? referralOf(rows[0]) : null;
}

export async function referralById(db: Db, id: string, lock = false): Promise<Referral | null> {
  const rows = await db.query(`SELECT ${COLUMNS} FROM rw_referrals r WHERE r.id = $1${lock ? ' FOR UPDATE' : ''}`, [id]);
  return rows[0] ? referralOf(rows[0]) : null;
}

/** Everyone who joined through this inviter's link, newest first, with the name they gave (null once deleted). */
export async function referralsOfInviter(db: Db, inviterId: string): Promise<(Referral & { friendName: string | null })[]> {
  const rows = await db.query(
    `SELECT ${COLUMNS}, c.name AS friend_name FROM rw_referrals r JOIN rw_customers c ON c.id = r.friend_id
      WHERE r.inviter_id = $1 ORDER BY r.claimed_at DESC, r.id`,
    [inviterId],
  );
  return rows.map((row) => ({ ...referralOf(row), friendName: textOrNull(row.friend_name) }));
}

/** Claims of this inviter's link in the 24 hours before `now`. */
export async function invitesSince(db: Db, inviterId: string, since: Date, now: Date): Promise<number> {
  const rows = await db.query<{ n: unknown }>(
    'SELECT count(*)::int AS n FROM rw_referrals WHERE inviter_id = $1 AND claimed_at > $2 AND claimed_at <= $3',
    [inviterId, since, now],
  );
  return int(rows[0]?.n ?? 0);
}

async function hashes(db: Db, sql: string, customerId: string): Promise<string[]> {
  const rows = await db.query<{ h: unknown }>(sql, [customerId]);
  return [...new Set(rows.map((r) => textOrNull(r.h)).filter((h): h is string => h !== null))];
}

/**
 * One side of an invite as the fraud rules see it, all salted hashes: the phone, every device the customer signed in
 * on or ordered from, every address saved or delivered to, every network signed in from.
 */
export async function partyOf(db: Db, customer: Customer): Promise<ReferralParty> {
  return {
    phone: customer.phoneHash,
    deviceIds: await hashes(
      db,
      `SELECT device_hash AS h FROM rw_devices WHERE customer_id = $1
       UNION SELECT device_hash FROM rw_app_orders WHERE customer_id = $1`,
      customer.id,
    ),
    addressKeys: await hashes(
      db,
      `SELECT address_key AS h FROM rw_addresses WHERE customer_id = $1
       UNION SELECT address_key FROM rw_app_orders WHERE customer_id = $1`,
      customer.id,
    ),
    networkKeys: await hashes(db, 'SELECT ip_hash AS h FROM rw_sessions WHERE customer_id = $1', customer.id),
  };
}
