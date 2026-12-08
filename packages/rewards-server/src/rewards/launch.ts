// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import {
  isClaimOpen,
  launchEligibility,
  launchOfferLive,
  launchOfferState,
  type LaunchDecision,
  type LaunchFacts,
  type LaunchOfferState,
  type RewardSettings,
} from '@cheeseoclock/rewards-shared';

import type { Db } from '../db';
import type { Customer } from '../repo/customers';
import { hasDeliveredAppOrder, hasOpenLaunchOrder, phoneHadLaunchOrder } from '../repo/orders';
import { referralOfFriend } from '../repo/referrals';
import { welcomeSettled, welcomesMatching } from './welcome';

/**
 * What launchEligibility needs to know about a customer, from the database. `deviceHash` is the session's device (the
 * one the order is placed from). One query at a time: inside a transaction the connection is shared.
 */
export async function launchFactsOf(
  db: Db,
  args: { customer: Customer; deviceHash: string | null; now: Date; settings: RewardSettings },
): Promise<LaunchFacts> {
  const { customer, deviceHash } = args;
  const settled = await welcomeSettled(db, customer.id);
  const delivered = await hasDeliveredAppOrder(db, customer.id);
  const open = await hasOpenLaunchOrder(db, customer.id);
  const matches = await welcomesMatching(db, { customerId: customer.id, phoneHash: customer.phoneHash, deviceHash, addressKey: null });
  // An account deleted before its launch order arrived is never paid a welcome: its number counts by that order.
  const phoneLaunch = await phoneHadLaunchOrder(db, { customerId: customer.id, phoneHash: customer.phoneHash });
  const referral = await referralOfFriend(db, customer.id);
  return {
    isStaff: customer.isStaff,
    welcomeSettled: settled,
    hasDeliveredOrder: delivered,
    hasOpenLaunchOrder: open,
    phoneUsed: phoneLaunch || matches.some((m) => m.phoneHash === customer.phoneHash),
    deviceUsed: deviceHash !== null && matches.some((m) => m.deviceHash === deviceHash),
    // An invite counts while allowed or approved and, before the friend's first delivered order, while its claim holds.
    viaReferral:
      referral !== null &&
      referral.status === 'active' &&
      (referral.firstOrderId !== null || isClaimOpen(referral.claimedAt, args.now, args.settings)),
  };
}

/**
 * Can this customer have the launch price now (checkout and GET me ask the same). While the offer does not run nothing
 * is read from the database. `spendAvailable`: the shop's side bills Cheese Cash (ShopStatus.appCreditBilled).
 */
export async function launchDecisionFor(
  db: Db,
  args: { customer: Customer; deviceHash: string | null; settings: RewardSettings; spendAvailable: boolean; now: Date },
): Promise<LaunchDecision> {
  const { settings, now } = args;
  if (!launchOfferLive(settings, now)) return { decision: 'block', reason: 'offer_off' };
  const facts = await launchFactsOf(db, args);
  return launchEligibility({ facts, spendAvailable: args.spendAvailable, now, settings });
}

/** GET me `launchOffer`: null while the offer does not run. */
export async function launchOfferStateFor(
  db: Db,
  args: { customer: Customer; deviceHash: string | null; settings: RewardSettings; spendAvailable: boolean; now: Date },
): Promise<LaunchOfferState | null> {
  return launchOfferState(await launchDecisionFor(db, args), args.settings);
}
