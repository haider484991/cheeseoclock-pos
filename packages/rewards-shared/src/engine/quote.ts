// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { bpsOf, ceilToRupee, floorToRupee } from '../money';
import type { Level, RewardSettings } from '../settings';
import { eligibleOf, foodByClass, grossFoodCents, netFoodCents, sumClasses, type FoodLine } from './food';
import { launchCashbackCents } from './launch';
import { guardBudgetCents, orderRewards, type InviterShareContext, type OrderRewards } from './rewards';
import { lotStates, spendOrder, type LedgerEntry, type LotState, type SpendDraw } from './wallet';

export interface QuoteInput {
  /** The food as the shop priced it: menu prices with choices, each line with its share of the shop's offer. */
  lines: readonly FoodLine[];
  /** The tax the shop adds on the bill (its own pricing; tax already inside a tax-included price is not added). */
  taxCents: number;
  /** The zone's delivery charge as the shop priced it (0 for pick-up). Credit never pays it. */
  deliveryFeeCents: number;
  wallet: readonly LedgerEntry[];
  /** 90 days after the customer's last delivered order (see activityExpiresAt), or null. */
  activityExpiresAt: Date | null;
  useCheeseCash: boolean;
  level: Level;
  inviter: InviterShareContext | null;
  now: Date;
  settings: RewardSettings;
}

export interface Quote {
  /** The food at menu prices (with choices), before the shop's offer. */
  foodSubtotalCents: number;
  /** The shop's own offer on the food (the website's %), as the shop priced it. */
  shopDiscountCents: number;
  /** Food after the shop's offer (tax inside tax-included prices kept), before added tax and delivery. */
  foodAfterOfferCents: number;
  /** What the rewards count (D3): food after the shop's offer, before tax, without delivery. */
  rewardBaseCents: number;
  /** Regular food + Value Deals of the reward base. */
  eligibleFoodCents: number;
  /** All Cheese Cash the customer can spend somewhere (every bucket). */
  creditAvailableCents: number;
  /** What this order can take: minimums, the 20% cap and the guard applied. */
  creditUsableCents: number;
  /** What it takes when "Use Cheese Cash" is on. */
  creditAppliedCents: number;
  /** More eligible food needed before earned credit can be used at all (0 when none is waiting). */
  creditShortfallCents: number;
  welcomeAvailableCents: number;
  welcomeUsableCents: number;
  /** More eligible food needed so the whole welcome can be used ("Add Rs 100 to use all Rs 250"); null = cannot. */
  welcomeShortfallCents: number | null;
  deliveryFeeCents: number;
  taxCents: number;
  /** food - shop offer + tax + delivery - Cheese Cash used: the shop's own total less the credit. */
  totalCents: number;
  /** Cashback this order would leave pending, after the guard. */
  earnPreviewCents: number;
  /** The launch line's price that comes back as Cheese Cash after delivery (the welcome gift); 0 without one. */
  launchCashbackCents: number;
  /** The lots `creditAppliedCents` draws, soonest-ending first. */
  draws: SpendDraw[];
  /** Full breakdown. Server only: it carries guard figures built from food costs. */
  rewards: OrderRewards;
}

interface Plan {
  draws: SpendDraw[];
  welcomeCents: number;
  totalCents: number;
}

function planCredit(lots: readonly LotState[], lines: readonly FoodLine[], settings: RewardSettings): Plan {
  const eligible = eligibleOf(foodByClass(lines));
  const plan: Plan = { draws: [], welcomeCents: 0, totalCents: 0 };
  // Earn-only (D2): with spending off nothing is ever planned, so nothing is applied or drawn.
  if (!spendOn(settings)) return plan;
  const earnedOk = eligible >= settings.spendMinEligibleCents;
  const welcomeOk = eligible >= settings.welcomeMinFoodCents;
  if (!earnedOk && !welcomeOk) return plan;
  // OWNER-CHECK: one cap for all credit on an order (welcome included): 20% of eligible food, in whole rupees.
  let capLeft = floorToRupee(bpsOf(eligible, settings.spendCapBps));
  // The welcome is also limited by the Profit Guard budget.
  let welcomeLeft = floorToRupee(guardBudgetCents(lines, settings));
  for (const lot of lots) {
    if (capLeft === 0) break;
    const isWelcome = lot.bucket === 'welcome';
    if (isWelcome ? !welcomeOk : !earnedOk) continue;
    const take = Math.min(lot.remainingCents, capLeft, isWelcome ? welcomeLeft : Number.MAX_SAFE_INTEGER);
    if (take <= 0) continue;
    plan.draws.push({ lotId: lot.lotId, bucket: lot.bucket, amountCents: take });
    plan.totalCents += take;
    capLeft -= take;
    if (isWelcome) {
      welcomeLeft -= take;
      plan.welcomeCents += take;
    }
  }
  return plan;
}

function withExtraFood(lines: readonly FoodLine[], extraCents: number): FoodLine[] {
  if (extraCents === 0) return [...lines];
  return [...lines, { itemId: '__extra__', foodClass: 'regular', unitPriceCents: extraCents, qty: 1, unitCostCents: null }];
}

/** Smallest whole-rupee amount of extra regular food (at the default food cost) that lets all the welcome be used. */
function welcomeShortfall(lots: readonly LotState[], lines: readonly FoodLine[], welcomeCents: number, settings: RewardSettings): number | null {
  const fits = (extra: number) => planCredit(lots, withExtraFood(lines, extra), settings).welcomeCents >= welcomeCents;
  if (fits(0)) return 0;
  if (!spendOn(settings)) return null;
  const margin = 10_000 - settings.marginFloorBps - settings.defaultFoodCostBps;
  if (margin <= 0) return null;
  const eligible = eligibleOf(foodByClass(lines));
  let lo = ceilToRupee(Math.max(0, settings.welcomeMinFoodCents - eligible));
  // Enough food for the cap and the guard to cover every lot that could be drawn first, plus the welcome.
  const credit = lots.reduce((sum, l) => sum + l.remainingCents, 0);
  let hi = ceilToRupee(
    lo + Math.ceil((credit * 10_000) / Math.max(1, settings.spendCapBps)) + Math.ceil((welcomeCents * 10_000) / margin) + 200,
  );
  if (!fits(hi)) return null;
  if (fits(lo)) return lo;
  // Binary search in whole rupees: lo never fits, hi always fits.
  while (hi - lo > 100) {
    const mid = floorToRupee(lo + Math.floor((hi - lo) / 2));
    if (fits(mid)) hi = mid;
    else lo = mid;
  }
  return hi;
}

/** Spending Cheese Cash is on: the master switch and the spend switch (D2: off at launch). */
export function spendOn(settings: RewardSettings): boolean {
  return settings.rewardsEnabled && settings.spendEnabled;
}

/** Everything the checkout shows. Pure: `now` is a parameter. */
export function quoteOrder(input: QuoteInput): Quote {
  const { lines, settings } = input;
  if (!Number.isSafeInteger(input.deliveryFeeCents) || input.deliveryFeeCents < 0) throw new RangeError('Bad delivery fee');
  if (!Number.isSafeInteger(input.taxCents) || input.taxCents < 0) throw new RangeError('Bad tax');
  const food = foodByClass(lines);
  const gross = grossFoodCents(lines);
  const net = netFoodCents(lines);
  const base = sumClasses(food);
  const eligible = eligibleOf(food);
  const lots = spendOrder(lotStates(input.wallet, input.now, input.activityExpiresAt));
  const available = lots.reduce((sum, l) => sum + l.remainingCents, 0);
  const welcomeAvailable = lots.filter((l) => l.bucket === 'welcome').reduce((sum, l) => sum + l.remainingCents, 0);
  const earnedAvailable = available - welcomeAvailable;

  const plan = planCredit(lots, lines, settings);
  const applied = input.useCheeseCash ? plan : { draws: [], welcomeCents: 0, totalCents: 0 };
  const rewards = orderRewards({
    lines,
    creditUsedCents: applied.totalCents,
    welcomeUsedCents: applied.welcomeCents,
    level: input.level,
    inviter: input.inviter,
    settings,
  });

  return {
    foodSubtotalCents: gross,
    shopDiscountCents: gross - net,
    foodAfterOfferCents: net,
    rewardBaseCents: base,
    eligibleFoodCents: eligible,
    creditAvailableCents: available,
    creditUsableCents: plan.totalCents,
    creditAppliedCents: applied.totalCents,
    creditShortfallCents: spendOn(settings) && earnedAvailable > 0 ? Math.max(0, settings.spendMinEligibleCents - eligible) : 0,
    welcomeAvailableCents: welcomeAvailable,
    welcomeUsableCents: plan.welcomeCents,
    welcomeShortfallCents: welcomeAvailable > 0 ? welcomeShortfall(lots, lines, welcomeAvailable, settings) : 0,
    deliveryFeeCents: input.deliveryFeeCents,
    taxCents: input.taxCents,
    totalCents: net + input.taxCents + input.deliveryFeeCents - applied.totalCents,
    earnPreviewCents: rewards.cashbackCents,
    launchCashbackCents: launchCashbackCents(lines, settings),
    draws: applied.draws,
    rewards,
  };
}
