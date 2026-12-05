// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import {
  floorToRupee,
  inviterAward,
  inviterShareGrant,
  isClaimOpen,
  isShareActive,
  monthKey,
  referralCapRemaining,
  referralDecision,
  referralEarnedInMonth,
  shareEndsAt,
  type InviterShareContext,
  type RewardSettings,
} from '@cheeseoclock/rewards-shared';

import type { Db } from '../db';
import { customerById, lockCustomerRow, type Customer } from '../repo/customers';
import { appendLedger, loadLedger } from '../repo/ledger';
import { appOrderById, type AppOrder } from '../repo/orders';
import { partyOf, referralOfFriend, type Referral } from '../repo/referrals';
import { enqueue, referralHoldDetail } from './queue';

/** What is left of an inviter's referral cap this Karachi month. */
async function capRemaining(db: Db, inviterId: string, now: Date, settings: RewardSettings): Promise<number> {
  return referralCapRemaining(referralEarnedInMonth(await loadLedger(db, inviterId), monthKey(now)), settings);
}

/** Staff earn nothing, and a deleted account earns nothing more. */
function canEarn(inviter: Customer | null): inviter is Customer {
  return inviter !== null && !inviter.isStaff && inviter.deletedAt === null;
}

/**
 * The inviter's share context for a friend's order being placed now: an active invite inside its share window.
 * Null otherwise (no invite, held, blocked, before the first delivered order, after the window).
 */
export async function inviterShareContext(
  db: Db,
  friendId: string,
  now: Date,
  settings: RewardSettings,
): Promise<{ inviterId: string; context: InviterShareContext } | null> {
  const referral = await referralOfFriend(db, friendId);
  if (referral === null || referral.status !== 'active' || referral.firstDeliveredAt === null) return null;
  if (now.getTime() >= shareEndsAt(referral.firstDeliveredAt, settings).getTime()) return null;
  return { inviterId: referral.inviterId, context: { capRemainingCents: await capRemaining(db, referral.inviterId, now, settings) } };
}

/**
 * The Rs 150 the inviter would get now for this friend's first delivered order: null when that order was too small or
 * cancelled, the friend is staff, the cap is used up or referrals are off. `inviterId` must already be locked.
 */
async function awardFor(db: Db, referral: Referral, inviterId: string, settings: RewardSettings, now: Date) {
  if (referral.firstOrderId === null) return null;
  const first = await appOrderById(db, referral.firstOrderId);
  const friend = await customerById(db, referral.friendId);
  if (first === null || first.cancelledAt !== null || friend === null || friend.isStaff) return null;
  return inviterAward({
    firstDeliveredAt: now,
    firstOrderEligibleFoodCents: first.eligibleFoodCents,
    monthEarnedCents: referralEarnedInMonth(await loadLedger(db, inviterId), monthKey(now)),
    settings,
    refs: { friendId: referral.friendId, orderId: referral.firstOrderId },
  });
}

/** The Rs 150 for a friend's first delivered order (inside the monthly cap), spendable after the hold. */
export async function payInviterAward(
  db: Db,
  args: { referral: Referral; settings: RewardSettings; now: Date; key: string },
): Promise<number> {
  const { referral, settings, now } = args;
  const inviter = await lockCustomerRow(db, referral.inviterId);
  if (!canEarn(inviter)) return 0;
  const grant = await awardFor(db, referral, inviter.id, settings, now);
  if (grant === null) return 0;
  const written = await appendLedger(db, inviter.id, [{ key: args.key, entry: grant }]);
  return written.size > 0 ? grant.amountCents : 0;
}

/**
 * A friend's order was delivered. The first one decides the invite (allowed, held for the owner, or blocked) and pays
 * the inviter's Rs 150; later ones inside the share window pay the inviter's share, inside the monthly cap.
 */
export async function settleReferral(
  db: Db,
  args: { order: AppOrder; friend: Customer; settings: RewardSettings; now: Date },
): Promise<void> {
  const { order, friend, settings, now } = args;
  const referral = await referralOfFriend(db, friend.id, true);
  if (referral === null || referral.status === 'blocked') return;

  if (referral.firstOrderId === null) {
    if (!isClaimOpen(referral.claimedAt, now, settings)) return;
    const inviter = await lockCustomerRow(db, referral.inviterId);
    if (inviter === null) return;
    const decision = referralDecision({
      inviter: await partyOf(db, inviter),
      friend: await partyOf(db, friend),
      invitesLast24h: referral.invitesLastDay,
      settings,
    });
    const status = decision.decision === 'allow' ? 'active' : decision.decision === 'hold' ? 'held' : 'blocked';
    const reasons = decision.decision === 'allow' ? [] : decision.reasons;
    await db.query(
      `UPDATE rw_referrals SET first_order_id = $2, first_delivered_at = $3, status = $4, hold_reasons = $5::jsonb WHERE id = $1`,
      [referral.id, order.orderId, now, status, JSON.stringify(reasons)],
    );
    const decided: Referral = { ...referral, firstOrderId: order.orderId, firstDeliveredAt: now, status };
    if (decision.decision === 'allow') {
      await payInviterAward(db, { referral: decided, settings, now, key: `referral:${referral.id}:award` });
    } else if (decision.decision === 'hold') {
      await enqueue(db, {
        branchId: order.branchId,
        kind: 'referral',
        customerId: inviter.id,
        referralId: referral.id,
        orderId: order.orderId,
        reasons: decision.reasons,
        detail: referralHoldDetail(decision.reasons, referral.invitesLastDay + 1),
        holdingCents: canEarn(inviter) ? ((await awardFor(db, decided, inviter.id, settings, now))?.amountCents ?? 0) : 0,
        now,
      });
    }
    return;
  }

  if (!settings.rewardsEnabled || !settings.referEnabled) return;
  if (referral.status !== 'active' || order.inviterShareCents <= 0) return;
  if (!isShareActive(referral.firstDeliveredAt, now, settings)) return;
  const inviter = await lockCustomerRow(db, referral.inviterId);
  if (!canEarn(inviter)) return;
  const amount = floorToRupee(Math.min(order.inviterShareCents, await capRemaining(db, inviter.id, now, settings)));
  const grant = inviterShareGrant(amount, now, {
    orderId: order.orderId,
    friendId: friend.id,
    shareBps: settings.referralShareBps.regular,
  });
  if (grant !== null) await appendLedger(db, inviter.id, [{ key: `referral:${referral.id}:share:${order.orderId}`, entry: grant }]);
}
