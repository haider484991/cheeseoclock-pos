// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { floorToRupee } from '../money';
import { addDays, HOUR_MS, monthKey } from '../time';
import type { RewardSettings } from '../settings';
import type { LedgerEntry, NewLedgerEntry } from './wallet';

/** Everything known about one side of an invite (normalised keys). */
export interface ReferralParty {
  phone: string;
  deviceIds: readonly string[];
  addressKeys: readonly string[];
  networkKeys: readonly string[];
}

export type ReferralBlockReason = 'same_phone' | 'same_device' | 'same_address';
export type ReferralHoldReason = 'same_network' | 'invite_burst';

export type ReferralDecision =
  | { decision: 'allow' }
  | { decision: 'block'; reasons: ReferralBlockReason[] }
  | { decision: 'hold'; reasons: ReferralHoldReason[] };

function overlaps(a: readonly string[], b: readonly string[]): boolean {
  const set = new Set(a);
  return b.some((k) => set.has(k));
}

/**
 * Same phone, device or address as the inviter: blocked. A shared network, or the inviter's `referralBurstInvites`th
 * invite within 24 hours (and every one after it): held for the owner.
 */
export function referralDecision(args: {
  inviter: ReferralParty;
  friend: ReferralParty;
  /** Invites this inviter made in the 24 hours before this one. */
  invitesLast24h: number;
  settings: RewardSettings;
}): ReferralDecision {
  const { inviter, friend } = args;
  const block: ReferralBlockReason[] = [];
  if (inviter.phone === friend.phone) block.push('same_phone');
  if (overlaps(inviter.deviceIds, friend.deviceIds)) block.push('same_device');
  if (overlaps(inviter.addressKeys, friend.addressKeys)) block.push('same_address');
  if (block.length > 0) return { decision: 'block', reasons: block };
  const hold: ReferralHoldReason[] = [];
  if (overlaps(inviter.networkKeys, friend.networkKeys)) hold.push('same_network');
  if (args.invitesLast24h + 1 >= args.settings.referralBurstInvites) hold.push('invite_burst');
  return hold.length > 0 ? { decision: 'hold', reasons: hold } : { decision: 'allow' };
}

/** A friend's phone claim holds this long for a first delivered order. */
export function claimEndsAt(claimedAt: Date, settings: RewardSettings): Date {
  return addDays(claimedAt, settings.referralClaimDays);
}

export function isClaimOpen(claimedAt: Date, now: Date, settings: RewardSettings): boolean {
  return now.getTime() < claimEndsAt(claimedAt, settings).getTime();
}

/** The inviter earns a share of the friend's orders until this moment. */
export function shareEndsAt(firstDeliveredAt: Date, settings: RewardSettings): Date {
  return addDays(firstDeliveredAt, settings.referralShareDays);
}

/**
 * OWNER-CHECK: the first delivered order pays the Rs 150 only; the share is on the friend's later orders delivered
 * within 90 days of the first (the canvas: Sara Rs 188 = Rs 150 + 3% of one later order).
 */
export function isShareActive(firstDeliveredAt: Date | null, deliveredAt: Date, settings: RewardSettings): boolean {
  if (firstDeliveredAt === null) return false;
  const t = deliveredAt.getTime();
  return t > firstDeliveredAt.getTime() && t < shareEndsAt(firstDeliveredAt, settings).getTime();
}

/**
 * Referral earnings counted toward the monthly cap: every referral credit created in that Karachi month ("YYYY-MM"),
 * less reversals and corrections of it. Spending or expiry does not give cap back.
 */
export function referralEarnedInMonth(entries: readonly LedgerEntry[], month: string): number {
  const lots = new Map<string, number>();
  for (const e of entries) {
    if (e.bucket === 'referral' && e.lotId === null && (e.kind === 'grant' || e.kind === 'earn_pending') && monthKey(e.createdAt) === month) {
      lots.set(e.id, e.amountCents);
    }
  }
  for (const e of entries) {
    if (e.lotId !== null && lots.has(e.lotId) && (e.kind === 'reversal' || e.kind === 'correction')) {
      lots.set(e.lotId, (lots.get(e.lotId) ?? 0) + e.amountCents);
    }
  }
  let total = 0;
  for (const v of lots.values()) total += Math.max(0, v);
  return total;
}

export function referralCapRemaining(monthEarnedCents: number, settings: RewardSettings): number {
  return Math.max(0, settings.referralMonthlyCapCents - monthEarnedCents);
}

/**
 * The inviter's award when a friend's first order is delivered: Rs 150, spendable 3 days later, inside the monthly cap.
 * Null when nothing is left of the cap, referrals are off, or the first order was too small.
 * OWNER-CHECK: the first order must have the welcome's qualifying food (Rs 1,000+ eligible), the same order that
 * earns the friend's welcome, so a Rs 250 drink never pays out Rs 150.
 */
export function inviterAward(args: {
  firstDeliveredAt: Date;
  /** Eligible food (regular + Value Deals) on the friend's first delivered order. */
  firstOrderEligibleFoodCents: number;
  monthEarnedCents: number;
  settings: RewardSettings;
  refs?: NewLedgerEntry['refs'];
}): NewLedgerEntry | null {
  const { settings } = args;
  if (!settings.rewardsEnabled || !settings.referEnabled) return null;
  if (args.firstOrderEligibleFoodCents < settings.welcomeQualifyingFoodCents) return null;
  const amount = floorToRupee(Math.min(settings.referralInviterCents, referralCapRemaining(args.monthEarnedCents, settings)));
  if (amount <= 0) return null;
  return {
    kind: 'grant',
    bucket: 'referral',
    amountCents: amount,
    lotId: null,
    createdAt: args.firstDeliveredAt,
    availableAt: addDays(args.firstDeliveredAt, settings.referralHoldDays),
    expiresAt: null,
    refs: { ...args.refs, reason: 'friend_first_order' },
  };
}

/** The inviter's share of a friend's delivered order (from `orderRewards(...).inviterShareCents`): spendable at once. */
export function inviterShareGrant(amountCents: number, deliveredAt: Date, refs: NewLedgerEntry['refs']): NewLedgerEntry | null {
  if (amountCents <= 0) return null;
  // OWNER-CHECK: the share is spendable when the friend's order is delivered (no 3-day hold like the Rs 150).
  return {
    kind: 'grant',
    bucket: 'referral',
    amountCents,
    lotId: null,
    createdAt: deliveredAt,
    availableAt: deliveredAt,
    expiresAt: null,
    refs: { ...refs, reason: 'friend_order' },
  };
}

/** How many invites fall in the 24 hours before `now`. */
export function invitesInLastDay(inviteTimes: readonly Date[], now: Date): number {
  const from = now.getTime() - 24 * HOUR_MS;
  return inviteTimes.filter((t) => t.getTime() > from && t.getTime() <= now.getTime()).length;
}

