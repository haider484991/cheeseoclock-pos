// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { welcomeEarned, welcomeEligibility, welcomeGrant, type RewardSettings, type WelcomeOrder } from '@cheeseoclock/rewards-shared';

import { date, textOrNull, type Db } from '../db';
import type { Customer } from '../repo/customers';
import { appendLedger } from '../repo/ledger';
import { firstDeliveredLaunchOrder, firstDeliveredOrder, hasOpenLaunchOrder, launchLineOf, type AppOrder } from '../repo/orders';
import { referralOfFriend } from '../repo/referrals';
import { enqueue, welcomeHoldDetail } from './queue';

export type WelcomeOutcome = 'granted' | 'held' | 'none';

/** A welcome was already given to this customer, or is waiting on the owner (or was decided there). */
export async function welcomeSettled(db: Db, customerId: string): Promise<boolean> {
  const rows = await db.query(
    `SELECT 1 FROM rw_ledger WHERE customer_id = $1 AND kind = 'grant' AND reason = 'welcome'
     UNION ALL SELECT 1 FROM rw_owner_queue WHERE customer_id = $1 AND kind = 'welcome' LIMIT 1`,
    [customerId],
  );
  return rows.length > 0;
}

/** Welcomes already paid to this phone, device or address (another customer's), oldest first. */
export async function welcomesMatching(
  db: Db,
  args: { customerId: string; phoneHash: string; deviceHash: string | null; addressKey: string | null },
): Promise<{ phoneHash: string | null; deviceHash: string | null; addressKey: string | null; paidAt: Date }[]> {
  const rows = await db.query(
    `SELECT c.phone_hash, o.device_hash, o.address_key, l.created_at
       FROM rw_ledger l
       JOIN rw_customers c ON c.id = l.customer_id
       LEFT JOIN rw_app_orders o ON o.order_id = l.order_id
      WHERE l.kind = 'grant' AND l.reason = 'welcome' AND l.customer_id <> $1
        AND (c.phone_hash = $2 OR o.device_hash = $3 OR o.address_key = $4)
      ORDER BY l.created_at`,
    [args.customerId, args.phoneHash, args.deviceHash, args.addressKey],
  );
  return rows.map((r) => ({
    phoneHash: textOrNull(r.phone_hash),
    deviceHash: textOrNull(r.device_hash),
    addressKey: textOrNull(r.address_key),
    paidAt: date(r.created_at),
  }));
}

/** A delivered app order as the shared welcome rules read it. */
function welcomeOrderOf(order: AppOrder): AppOrder & WelcomeOrder {
  return { ...order, deliveredAt: order.deliveredAt ?? order.placedAt, launchLine: launchLineOf(order) };
}

/**
 * The welcome for a customer's first delivered app order (welcomeEarned): granted, held for the owner (a device or
 * address that already had one), or nothing (a phone that had one, invite-only and no active invite, switched off).
 * For a first order placed while the launch offer ran it comes only through a launch line, and is the cashback its
 * quote promised (the line's price, add-ons left out, at most launchCashbackMaxCents then); otherwise today's rule.
 * Decided by what held when the order was placed, never by today's switch. A held welcome holds the real amount.
 * Safe to run again: on every delivery and when the owner approves the invite it came through.
 */
export async function settleWelcome(
  db: Db,
  args: { customer: Customer; settings: RewardSettings; branchId: string; now: Date; key: string },
): Promise<WelcomeOutcome> {
  const { customer, settings, now } = args;
  if (customer.isStaff || customer.deletedAt !== null) return 'none';
  if (await welcomeSettled(db, customer.id)) return 'none';
  const first = await firstDeliveredOrder(db, customer.id);
  if (first === null) return 'none';
  const launch = await firstDeliveredLaunchOrder(db, customer.id);
  const earned = welcomeEarned({ first: welcomeOrderOf(first), launch: launch === null ? null : welcomeOrderOf(launch), settings });
  if (earned === null) return 'none';
  // Today's welcome waits while a launch order is on its way: delivered, its cashback is the welcome (checkout promised
  // it); cancelled, the cancel settles this again (order-status.ts).
  if (earned.via === 'classic' && (await hasOpenLaunchOrder(db, customer.id))) return 'none';
  const order = earned.order;

  const referral = await referralOfFriend(db, customer.id);
  const matches = await welcomesMatching(db, {
    customerId: customer.id,
    phoneHash: customer.phoneHash,
    deviceHash: order.deviceHash,
    addressKey: order.addressKey,
  });
  const keys = (pick: (m: (typeof matches)[number]) => string | null) =>
    new Set(matches.map(pick).filter((k): k is string => k !== null));
  const decision = welcomeEligibility({
    who: { phone: customer.phoneHash, deviceId: order.deviceHash, addressKey: order.addressKey },
    viaReferral: referral?.status === 'active',
    used: { phones: keys((m) => m.phoneHash), devices: keys((m) => m.deviceHash), addresses: keys((m) => m.addressKey) },
    // The launch price was allowed at checkout: the open weeks are read as of then, so a launch order placed on their
    // last night still gets its cashback when it arrives after them.
    now: earned.via === 'launch' ? order.placedAt : now,
    settings,
  });
  if (decision.decision === 'allow') {
    await appendLedger(db, customer.id, [{ key: args.key, entry: welcomeGrant(now, settings, { orderId: order.orderId }, earned.amountCents) }]);
    return 'granted';
  }
  if (decision.decision === 'hold') {
    const paidOn =
      matches.find(
        (m) =>
          (decision.reasons.includes('device_used') && m.deviceHash === order.deviceHash) ||
          (decision.reasons.includes('address_used') && m.addressKey === order.addressKey),
      )?.paidAt ?? null;
    await enqueue(db, {
      branchId: args.branchId,
      kind: 'welcome',
      customerId: customer.id,
      referralId: null,
      orderId: order.orderId,
      reasons: decision.reasons,
      detail: welcomeHoldDetail(decision.reasons, paidOn),
      // "Holding Rs X": what approving pays (actOnQueueFor), Rs 350 or Rs 450 for a launch item.
      holdingCents: earned.amountCents,
      now,
    });
    return 'held';
  }
  return 'none';
}
