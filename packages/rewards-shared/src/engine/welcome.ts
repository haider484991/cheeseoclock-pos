// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { addDays, karachiTime } from '../time';
import type { RewardSettings } from '../settings';
import type { NewLedgerEntry } from './wallet';

/** Who would get the welcome: a verified phone, the device, and the delivery address (normalised keys). */
export interface WelcomeIdentity {
  phone: string;
  deviceId: string | null;
  addressKey: string | null;
}

/** Phones, devices and addresses that already received a welcome. */
export interface UsedWelcomeKeys {
  phones: ReadonlySet<string>;
  devices: ReadonlySet<string>;
  addresses: ReadonlySet<string>;
}

export type WelcomeDecision =
  | { decision: 'allow' }
  | { decision: 'block'; reason: 'rewards_off' | 'welcome_off' | 'invite_only' | 'phone_used' }
  | { decision: 'hold'; reasons: ('device_used' | 'address_used')[] };

export function launchAt(settings: RewardSettings): Date {
  const [y, m, d] = settings.launchDate.split('-').map(Number) as [number, number, number];
  return karachiTime(y, m, d);
}

/** For `welcomeOpenDays` after launch anyone can get the welcome; after that only through a friend's link. */
export function welcomeOpenToAll(now: Date, settings: RewardSettings): boolean {
  return now.getTime() < addDays(launchAt(settings), settings.welcomeOpenDays).getTime();
}

/**
 * One welcome per verified phone, device and delivery address.
 * OWNER-CHECK: a used phone is a firm no; a used device or address is held for the owner (families and flats share
 * them; the canvas shows "Same address as a welcome paid on 18 Nov" waiting for the owner's OK).
 */
export function welcomeEligibility(args: {
  who: WelcomeIdentity;
  viaReferral: boolean;
  used: UsedWelcomeKeys;
  now: Date;
  settings: RewardSettings;
}): WelcomeDecision {
  const { who, used, settings } = args;
  if (!settings.rewardsEnabled) return { decision: 'block', reason: 'rewards_off' };
  if (!settings.welcomeEnabled) return { decision: 'block', reason: 'welcome_off' };
  if (!args.viaReferral && !welcomeOpenToAll(args.now, settings)) return { decision: 'block', reason: 'invite_only' };
  if (used.phones.has(who.phone)) return { decision: 'block', reason: 'phone_used' };
  const reasons: ('device_used' | 'address_used')[] = [];
  if (who.deviceId !== null && used.devices.has(who.deviceId)) reasons.push('device_used');
  if (who.addressKey !== null && used.addresses.has(who.addressKey)) reasons.push('address_used');
  return reasons.length > 0 ? { decision: 'hold', reasons } : { decision: 'allow' };
}

/**
 * The first delivered app order earns the welcome when it had enough food (today's rule; while the launch offer runs
 * the welcome comes through a launch item instead: welcomeEarned in launch.ts).
 * OWNER-CHECK: "Rs 1,000+ food" is counted as eligible food (Buy 1 Get 1 does not count).
 */
export function welcomeQualifies(args: { isFirstAppOrder: boolean; eligibleFoodCents: number; settings: RewardSettings }): boolean {
  return args.isFirstAppOrder && args.eligibleFoodCents >= args.settings.welcomeQualifyingFoodCents;
}

/**
 * The welcome credit row: spendable at once, ends `welcomeValidDays` later. `amountCents`: `welcomeCreditCents`, or a
 * launch line's cashback (welcomeEarned), or what the owner's queue held.
 */
export function welcomeGrant(
  deliveredAt: Date,
  settings: RewardSettings,
  refs: NewLedgerEntry['refs'] = {},
  amountCents: number = settings.welcomeCreditCents,
): NewLedgerEntry {
  return {
    kind: 'grant',
    bucket: 'welcome',
    amountCents,
    lotId: null,
    createdAt: deliveredAt,
    availableAt: deliveredAt,
    expiresAt: addDays(deliveredAt, settings.welcomeValidDays),
    refs: { ...refs, reason: 'welcome' },
  };
}
