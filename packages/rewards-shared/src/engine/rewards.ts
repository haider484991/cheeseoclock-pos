// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { BPS_WHOLE, bpsOf, floorToRupee, rewardOf } from '../money';
import type { Level, RewardSettings } from '../settings';
import { eligibleOf, foodByClass, foodCostCents, foodPaidByClass, sumClasses, type ClassAmounts, type FoodLine } from './food';

export type GuardPart = 'spin' | 'level_bonus' | 'inviter_share' | 'base_cashback';

export interface GuardTrim {
  part: GuardPart;
  cents: number;
}

export interface GuardResult {
  /** food subtotal x (1 - margin floor) - food cost, never below 0. */
  budgetCents: number;
  /** Welcome credit used on this order draws on the budget first. */
  welcomeDrawCents: number;
  /** What the order's new rewards may add up to (whole rupees). */
  roomCents: number;
  trims: GuardTrim[];
}

/** The customer's active inviter share (friend joined through a link, within the share window). */
export interface InviterShareContext {
  /** What is left of the inviter's referral cap this Karachi month. */
  capRemainingCents: number;
}

export interface OrderRewardsInput {
  lines: readonly FoodLine[];
  /** All Cheese Cash used on the order, welcome included. */
  creditUsedCents: number;
  /** The part of `creditUsedCents` taken from the welcome credit. */
  welcomeUsedCents: number;
  level: Level;
  inviter: InviterShareContext | null;
  settings: RewardSettings;
}

export interface OrderRewards {
  food: ClassAmounts;
  foodSubtotalCents: number;
  eligibleFoodCents: number;
  foodPaid: ClassAmounts;
  foodPaidCents: number;
  /** The customer's cashback (base + level bonus), after the guard. */
  cashbackCents: number;
  baseCashbackCents: number;
  levelBonusCents: number;
  inviterShareCents: number;
  /** The most the order spin may pay (0 when spin is off). */
  orderSpinCapCents: number;
  /** Everything above, together. */
  totalCents: number;
  /** Before the guard, for the owner's "trimmed" count. */
  untrimmed: { baseCashbackCents: number; levelBonusCents: number; inviterShareCents: number; orderSpinCapCents: number };
  guard: GuardResult;
}

/** Profit Guard budget: food subtotal x (1 - margin floor) - food cost, never below 0. */
export function guardBudgetCents(lines: readonly FoodLine[], settings: RewardSettings): number {
  const subtotal = sumClasses(foodByClass(lines));
  return Math.max(0, bpsOf(subtotal, BPS_WHOLE - settings.marginFloorBps) - foodCostCents(lines, settings));
}

/** The regular-food rate: the level's when levels are on, the base rate otherwise. */
export function regularRateBps(level: Level, settings: RewardSettings): number {
  return settings.levelsEnabled ? settings.levelCashbackBps[level] : settings.baseCashbackBps;
}

function cashbackParts(paid: ClassAmounts, level: Level, settings: RewardSettings): { base: number; bonus: number } {
  const rate = regularRateBps(level, settings);
  const bonusRate = Math.max(0, rate - settings.baseCashbackBps);
  const other = bpsOf(paid.value, settings.valueDealCashbackBps) + bpsOf(paid.b1g1, settings.b1g1CashbackBps);
  const total = floorToRupee(bpsOf(paid.regular, rate) + other);
  const base = Math.min(total, floorToRupee(bpsOf(paid.regular, rate - bonusRate) + other));
  return { base, bonus: total - base };
}

function inviterShare(paid: ClassAmounts, inviter: InviterShareContext | null, settings: RewardSettings): number {
  if (inviter === null || !settings.referEnabled) return 0;
  const s = settings.referralShareBps;
  const raw = floorToRupee(bpsOf(paid.regular, s.regular) + bpsOf(paid.value, s.value) + bpsOf(paid.b1g1, s.b1g1));
  return Math.min(raw, floorToRupee(Math.max(0, inviter.capRemainingCents)));
}

/**
 * Rewards one order creates: cashback per food class on food actually paid, the inviter's share, and the order-spin
 * cap, then Profit Guard trims them in this order: spin, level bonus, inviter share, base cashback.
 */
export function orderRewards(input: OrderRewardsInput): OrderRewards {
  const { lines, settings } = input;
  const food = foodByClass(lines);
  const subtotal = sumClasses(food);
  const eligible = eligibleOf(food);
  const paid = foodPaidByClass(food, input.creditUsedCents);
  const paidTotal = sumClasses(paid);
  const budget = guardBudgetCents(lines, settings);
  const welcomeDraw = Math.min(Math.max(0, input.welcomeUsedCents), budget);
  const room = floorToRupee(budget - welcomeDraw);

  const on = settings.rewardsEnabled;
  const parts = on ? cashbackParts(paid, input.level, settings) : { base: 0, bonus: 0 };
  const share = on ? inviterShare(paid, input.inviter, settings) : 0;
  // OWNER-CHECK: "up to 2% of that order's food" is read as 2% of the food actually paid. A launch line earns nothing
  // (its own cashback is the welcome gift), so it is left out here too.
  const spinCap = on && settings.spinEnabled ? rewardOf(paidTotal - paid.launch, settings.orderSpinCapBps) : 0;

  const amounts: Record<GuardPart, number> = {
    spin: spinCap,
    level_bonus: parts.bonus,
    inviter_share: share,
    base_cashback: parts.base,
  };
  let excess = amounts.spin + amounts.level_bonus + amounts.inviter_share + amounts.base_cashback - room;
  const trims: GuardTrim[] = [];
  for (const part of ['spin', 'level_bonus', 'inviter_share', 'base_cashback'] as const) {
    if (excess <= 0) break;
    const cut = Math.min(excess, amounts[part]);
    if (cut > 0) {
      amounts[part] -= cut;
      excess -= cut;
      trims.push({ part, cents: cut });
    }
  }

  return {
    food,
    foodSubtotalCents: subtotal,
    eligibleFoodCents: eligible,
    foodPaid: paid,
    foodPaidCents: paidTotal,
    cashbackCents: amounts.base_cashback + amounts.level_bonus,
    baseCashbackCents: amounts.base_cashback,
    levelBonusCents: amounts.level_bonus,
    inviterShareCents: amounts.inviter_share,
    orderSpinCapCents: amounts.spin,
    totalCents: amounts.base_cashback + amounts.level_bonus + amounts.inviter_share + amounts.spin,
    untrimmed: {
      baseCashbackCents: parts.base,
      levelBonusCents: parts.bonus,
      inviterShareCents: share,
      orderSpinCapCents: spinCap,
    },
    guard: { budgetCents: budget, welcomeDrawCents: welcomeDraw, roomCents: room, trims },
  };
}
