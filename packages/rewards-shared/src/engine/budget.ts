// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { bpsOf, ratioBps } from '../money';
import { BUDGET_KEYS, totalBudgetBps, type BudgetKey, type RewardSettings } from '../settings';

export interface BudgetLine {
  key: BudgetKey;
  limitBps: number;
  limitCents: number;
  usedCents: number;
  /** Used as a share of this month's app food sales. */
  usedBps: number;
}

export interface MonthlyBudget {
  salesCents: number;
  limitBps: number;
  limitCents: number;
  usedCents: number;
  usedBps: number;
  overLimit: boolean;
  lines: BudgetLine[];
}

/** 9% of this month's app food sales, split cashback 4 / welcome 2.5 / referral 1.5 / spin 1, against what was given. */
export function monthlyBudget(args: {
  appFoodSalesCents: number;
  used: Record<BudgetKey, number>;
  settings: RewardSettings;
}): MonthlyBudget {
  const { appFoodSalesCents: sales, used, settings } = args;
  const lines = BUDGET_KEYS.map((key) => ({
    key,
    limitBps: settings.budgetBps[key],
    limitCents: bpsOf(sales, settings.budgetBps[key]),
    usedCents: used[key],
    usedBps: ratioBps(used[key], sales),
  }));
  const limitBps = totalBudgetBps(settings);
  const limitCents = bpsOf(sales, limitBps);
  const usedCents = lines.reduce((sum, l) => sum + l.usedCents, 0);
  return {
    salesCents: sales,
    limitBps,
    limitCents,
    usedCents,
    usedBps: ratioBps(usedCents, sales),
    overLimit: usedCents > limitCents,
    lines,
  };
}

export interface LiabilityAlert {
  outstandingCents: number;
  lastMonthSalesCents: number;
  ratioBps: number;
  alertBps: number;
  alert: boolean;
}

/** Money owed: outstanding Cheese Cash against last month's app food sales; alert above 15%. */
export function liabilityAlert(args: {
  outstandingCents: number;
  lastMonthSalesCents: number;
  settings: RewardSettings;
}): LiabilityAlert {
  const { outstandingCents, lastMonthSalesCents, settings } = args;
  const ratio = ratioBps(outstandingCents, lastMonthSalesCents);
  const alertBps = settings.liabilityAlertBps;
  const alert = lastMonthSalesCents > 0 ? outstandingCents * 10_000 > alertBps * lastMonthSalesCents : outstandingCents > 0;
  return { outstandingCents, lastMonthSalesCents, ratioBps: ratio, alertBps, alert };
}
