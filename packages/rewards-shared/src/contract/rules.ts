// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { z } from 'zod';
import { BIRTHDAY_NOTICE_DAYS } from '../engine/birthday';
import type { RewardSettings } from '../settings';
import { BpsSchema, CentsSchema, CountSchema } from './common';

/** The switches every screen needs. */
export const FlagsSchema = z.object({
  rewardsEnabled: z.boolean(),
  /**
   * Cheese Cash can be spent on an order (launch decision D2: false at launch, earn-only). While false the app hides
   * "Use Cheese Cash" and the server never takes any off.
   */
  spendEnabled: z.boolean(),
  welcomeEnabled: z.boolean(),
  referEnabled: z.boolean(),
  spinEnabled: z.boolean(),
  levelsEnabled: z.boolean(),
  /** The birthday gift: the app asks for a birthday only while this is on. False from a server that predates it. */
  birthdayEnabled: z.boolean().default(false),
});
export type Flags = z.infer<typeof FlagsSchema>;

/** The reward numbers customers may see (Rules sheet, welcome line, Refer). Never food costs, the guard or budgets. */
export const PublicRulesSchema = z.object({
  baseCashbackBps: BpsSchema,
  levelCashbackBps: z.object({ cheddar: BpsSchema, gouda: BpsSchema, parmesan: BpsSchema }),
  valueDealCashbackBps: BpsSchema,
  b1g1CashbackBps: BpsSchema,
  spendMinEligibleCents: CentsSchema,
  spendCapBps: BpsSchema,
  earnedExpiryDays: CountSchema,
  welcomeCreditCents: CentsSchema,
  welcomeQualifyingFoodCents: CentsSchema,
  welcomeMinFoodCents: CentsSchema,
  welcomeValidDays: CountSchema,
  referralInviterCents: CentsSchema,
  referralHoldDays: CountSchema,
  referralShareBps: z.object({ regular: BpsSchema, value: BpsSchema, b1g1: BpsSchema }),
  referralShareDays: CountSchema,
  spinStreakTarget: CountSchema,
  spinStreakRewardCents: CentsSchema,
  // Defaults: a server that predates the birthday gift sends none of these (and its birthdayEnabled flag is false).
  birthdayCreditCents: CentsSchema.default(0),
  /** Shop nights the gift lasts, the birthday the first. */
  birthdayValidDays: CountSchema.default(0),
  /** Days before the birthday it must be saved (BIRTHDAY_NOTICE_DAYS). */
  birthdayNoticeDays: CountSchema.default(0),
});
export type PublicRules = z.infer<typeof PublicRulesSchema>;

/**
 * The flags customers see. `spendAvailable` is whether the shop's side can bill Cheese Cash (the till's app-credit
 * release, ShopPolicy storeStatus().appCreditBilled); spending shows only when both it and the owner's switch are on.
 */
export function flagsOf(s: RewardSettings, spendAvailable = false): Flags {
  const spendEnabled = s.rewardsEnabled && s.spendEnabled && spendAvailable;
  return {
    rewardsEnabled: s.rewardsEnabled,
    spendEnabled,
    // The welcome gift and Refer & Earn give credit for the next order: the app offers them only once that credit can
    // be spent (launch decision D2), so it never promises money a customer cannot use.
    welcomeEnabled: s.welcomeEnabled && spendEnabled,
    referEnabled: s.referEnabled && spendEnabled,
    // A spin prize is Cheese Cash ending that night: the wheel runs only while it can be spent, never a dead prize.
    spinEnabled: s.spinEnabled && spendEnabled,
    levelsEnabled: s.levelsEnabled,
    // Like the welcome gift: credit for the next order, so it is offered only while that credit can be spent.
    birthdayEnabled: s.birthdayEnabled && spendEnabled,
  };
}

export function publicRules(s: RewardSettings): PublicRules {
  return {
    baseCashbackBps: s.baseCashbackBps,
    levelCashbackBps: { ...s.levelCashbackBps },
    valueDealCashbackBps: s.valueDealCashbackBps,
    b1g1CashbackBps: s.b1g1CashbackBps,
    spendMinEligibleCents: s.spendMinEligibleCents,
    spendCapBps: s.spendCapBps,
    earnedExpiryDays: s.earnedExpiryDays,
    welcomeCreditCents: s.welcomeCreditCents,
    welcomeQualifyingFoodCents: s.welcomeQualifyingFoodCents,
    welcomeMinFoodCents: s.welcomeMinFoodCents,
    welcomeValidDays: s.welcomeValidDays,
    referralInviterCents: s.referralInviterCents,
    referralHoldDays: s.referralHoldDays,
    referralShareBps: { ...s.referralShareBps },
    referralShareDays: s.referralShareDays,
    spinStreakTarget: s.spinStreakTarget,
    spinStreakRewardCents: s.spinStreakRewardCents,
    birthdayCreditCents: s.birthdayCreditCents,
    birthdayValidDays: s.birthdayValidDays,
    birthdayNoticeDays: BIRTHDAY_NOTICE_DAYS,
  };
}
