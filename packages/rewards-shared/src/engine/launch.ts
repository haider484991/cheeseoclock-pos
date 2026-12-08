// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { floorToRupee } from '../money';
import type { RewardSettings } from '../settings';
import { dayKey, spinDayKey } from '../time';
import type { FoodLine } from './food';
import { welcomeOpenToAll, welcomeQualifies } from './welcome';

/**
 * The app launch offer (docs/LAUNCH-OFFER-SPEC.md, owner 8 Dec 2026): on the first app order only, one launch burger
 * (Rs 350) or one regular pizza (Rs 450), and after delivery that price comes back as Cheese Cash. While the offer
 * runs, that cashback is the welcome gift.
 */

/**
 * The till category of the launch items ("Launch Burger", "Launch Pizza — Medium 9""). App only: never on the
 * website, Google or the WhatsApp catalog. Matched trimmed and case-insensitive (isLaunchCategory).
 */
export const LAUNCH_CATEGORY = 'App Launch Deals';

export function isLaunchCategory(name: string): boolean {
  return name.trim().toLowerCase() === LAUNCH_CATEGORY.toLowerCase();
}

/**
 * The launch offer runs at `at`: switched on, and not past `launchOfferEndsOn`. The end date is Karachi time, its last
 * day inclusive, with that day's shop night (to 1 AM) counted as the day, as the spin day and the birthday nights are.
 * OWNER-CHECK: an order at 12:30 AM after the last day still gets it.
 */
export function launchOfferLive(settings: RewardSettings, at: Date): boolean {
  if (!settings.launchOfferEnabled) return false;
  if (settings.launchOfferEndsOn === null) return true;
  return (spinDayKey(at) ?? dayKey(at)) <= settings.launchOfferEndsOn;
}

/** The add-ons in a line's unit price: its choices priced above Rs 0 (extra cheese). A Rs 0 choice is the item itself. */
export function addOnCentsOf(choices: readonly { priceDeltaCents: number }[] | undefined): number {
  return (choices ?? []).reduce((sum, c) => sum + Math.max(0, c.priceDeltaCents), 0);
}

/**
 * What one launch line pays back as Cheese Cash after delivery: its unit price without add-ons, at most
 * `launchCashbackMaxCents` (a guard against a mis-set till price), in whole rupees. Add-ons are not paid back.
 */
export function launchCashbackOfLine(line: { unitPriceCents: number; addOnCents?: number }, settings: RewardSettings): number {
  const base = Math.max(0, line.unitPriceCents - (line.addOnCents ?? 0));
  return floorToRupee(Math.min(base, settings.launchCashbackMaxCents));
}

/**
 * The cashback a cart's launch line brings after delivery ("Rs 350 comes back as Cheese Cash"); 0 without one.
 * Checkout allows one launch line with a quantity of 1; with more, only the first counts. The switches are not read
 * here: checkout refuses a launch line that launchEligibility does not allow.
 */
export function launchCashbackCents(lines: readonly FoodLine[], settings: RewardSettings): number {
  const launch = lines.find((l) => l.foodClass === 'launch');
  return launch === undefined ? 0 : launchCashbackOfLine(launch, settings);
}

/**
 * Why a customer cannot have the launch price now: the app's `launchOffer.reason`, and the checkout's refusal.
 * - offer_off: switched off, or past its last day.
 * - rewards_off: the owner's master switch is off.
 * - welcome_off: the welcome gift is off, or Cheese Cash cannot be spent yet (D2: the app never offers credit that
 *   cannot be used, as flagsOf's welcomeEnabled).
 * - staff: staff phones earn nothing, so they get no welcome.
 * - welcome_taken: this customer already has a welcome, granted or held for the owner.
 * - ordered_before: a delivered app order (the offer is the first app order only).
 * - order_open: another app order with a launch item that is not delivered or cancelled yet.
 * - phone_used: this phone number was already paid a welcome, or had a launch order that was not cancelled (another
 *   account, a deleted one included).
 * - device_used: this device was already paid a welcome.
 * - invite_only: the open weeks after launch are over and there is no friend's invite.
 * A delivery address that already had a welcome does not stop checkout: the cashback is held for the owner then.
 */
export const LAUNCH_BLOCK_REASONS = [
  'offer_off',
  'rewards_off',
  'welcome_off',
  'staff',
  'welcome_taken',
  'ordered_before',
  'order_open',
  'phone_used',
  'device_used',
  'invite_only',
] as const;
export type LaunchBlockReason = (typeof LAUNCH_BLOCK_REASONS)[number];

export type LaunchDecision = { decision: 'allow' } | { decision: 'block'; reason: LaunchBlockReason };

/** What the server knows about the customer, for launchEligibility. */
export interface LaunchFacts {
  isStaff: boolean;
  /** A welcome was granted to this customer, or is (or was) on the owner's queue. */
  welcomeSettled: boolean;
  /** A delivered (not cancelled) app order. */
  hasDeliveredOrder: boolean;
  /** Another app order with a launch line, not delivered and not cancelled. */
  hasOpenLaunchOrder: boolean;
  /**
   * Another account on this phone number (a deleted one included) was paid a welcome, or has a launch order that is not
   * cancelled.
   */
  phoneUsed: boolean;
  /** A welcome was paid on an order from this device (another account's). */
  deviceUsed: boolean;
  /** Joined through a friend's invite that still counts (allowed or approved, and not lapsed). */
  viaReferral: boolean;
}

/**
 * Can this customer have the launch price now? One answer for the checkout (refuses otherwise) and for the app's
 * per-customer state (shows the Welcome gift only when allowed), so the two never disagree. The same people as could
 * get the welcome: anyone during `welcomeOpenDays` after launch, then only through a friend's invite.
 * `spendAvailable`: the shop's side bills Cheese Cash (ShopStatus.appCreditBilled).
 */
export function launchEligibility(args: { facts: LaunchFacts; spendAvailable: boolean; now: Date; settings: RewardSettings }): LaunchDecision {
  const { facts, settings, now } = args;
  const block = (reason: LaunchBlockReason): LaunchDecision => ({ decision: 'block', reason });
  if (!launchOfferLive(settings, now)) return block('offer_off');
  if (!settings.rewardsEnabled) return block('rewards_off');
  if (!settings.welcomeEnabled || !settings.spendEnabled || !args.spendAvailable) return block('welcome_off');
  if (facts.isStaff) return block('staff');
  if (facts.welcomeSettled) return block('welcome_taken');
  if (facts.hasDeliveredOrder) return block('ordered_before');
  if (facts.hasOpenLaunchOrder) return block('order_open');
  if (facts.phoneUsed) return block('phone_used');
  if (facts.deviceUsed) return block('device_used');
  if (!facts.viaReferral && !welcomeOpenToAll(now, settings)) return block('invite_only');
  return { decision: 'allow' };
}

/**
 * The app's per-customer launch state (GET me `launchOffer`): null while the offer does not run, else whether this
 * customer can have it, why not, and its last day.
 */
export function launchOfferState(
  decision: LaunchDecision,
  settings: RewardSettings,
): { eligible: boolean; reason: LaunchBlockReason | null; endsOn: string | null } | null {
  if (decision.decision === 'block' && decision.reason === 'offer_off') return null;
  return {
    eligible: decision.decision === 'allow',
    reason: decision.decision === 'allow' ? null : decision.reason,
    endsOn: settings.launchOfferEndsOn,
  };
}

/** A delivered app order, as the welcome reads it. */
export interface WelcomeOrder {
  placedAt: Date;
  deliveredAt: Date;
  /** Regular food + Value Deals (launch lines are never eligible food). */
  eligibleFoodCents: number;
  /** Its launch line (unit price, add-ons), or null when it has none. */
  launchLine: { unitPriceCents: number; addOnCents?: number } | null;
  /**
   * The launch offer ran when it was placed (launchOfferLive at checkout, kept with the order): then its welcome comes
   * only through a launch line. Null or absent: placed before the server kept it, when the offer could not run.
   */
  launchOfferLive?: boolean | null;
  /** The launch cashback its quote promised (QuoteResponse.launchCashbackCents), kept with the order; null: not kept. */
  launchCashbackCents?: number | null;
}

export interface WelcomeEarned<T extends WelcomeOrder> {
  /** launch: the launch line's price back; classic: today's welcome on a Rs 1,000+ first order. */
  via: 'launch' | 'classic';
  /** The order it is paid for (the ledger row's order). */
  order: T;
  amountCents: number;
}

/**
 * The welcome the customer's first app order earns, before the one-per-phone, device and address checks. Null: none.
 * - The first app order had a launch line (`launch`: the earliest delivered order with one, placed before any other
 *   order was delivered): the launch cashback its quote promised (worked out from the line when not kept), ledger
 *   reason 'welcome', even if the offer has stopped or its cap changed since (checkout promised it).
 * - Otherwise, if the offer ran when the first delivered order was PLACED (kept with the order, never today's switch):
 *   none. The welcome came only through a launch item then; `welcomeCreditCents` and `welcomeQualifyingFoodCents` do
 *   not decide it.
 * - Otherwise today's rule, unchanged: `welcomeCreditCents` on a first order with `welcomeQualifyingFoodCents` of
 *   eligible food. Switching the offer on later never takes it away from an order placed before.
 * The inviter's share keeps its own rule (inviterAward: the friend's first order needs `welcomeQualifyingFoodCents`).
 */
export function welcomeEarned<T extends WelcomeOrder>(args: { first: T; launch: T | null; settings: RewardSettings }): WelcomeEarned<T> | null {
  const { first, launch, settings } = args;
  if (launch !== null && launch.launchLine !== null && launch.placedAt.getTime() <= first.deliveredAt.getTime()) {
    const amountCents = launch.launchCashbackCents ?? launchCashbackOfLine(launch.launchLine, settings);
    return amountCents > 0 ? { via: 'launch', order: launch, amountCents } : null;
  }
  if (first.launchOfferLive === true) return null;
  if (!welcomeQualifies({ isFirstAppOrder: true, eligibleFoodCents: first.eligibleFoodCents, settings })) return null;
  return settings.welcomeCreditCents > 0 ? { via: 'classic', order: first, amountCents: settings.welcomeCreditCents } : null;
}
