// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { z } from 'zod';
import { parseDayKey } from './time';

/**
 * Every reward number lives here. All of them are PROPOSALS the owner has not approved.
 * Rates are basis points (500 = 5%), amounts are cents (Rs 1 = 100). Screens never hard-code a rate.
 */

export const LEVELS = ['cheddar', 'gouda', 'parmesan'] as const;
export type Level = (typeof LEVELS)[number];

/**
 * What customers and the owner see for each level: three real Cheese O'Clock menu items, so the levels teach the
 * menu (owner's request 2026-12-07). The keys stay cheddar / gouda / parmesan in the database and the API.
 * Menu names stay in Latin letters in Urdu, as on the menu. OWNER-CHECK: new names 2026-12-07.
 */
export const LEVEL_NAMES: Record<Level, string> = {
  cheddar: 'Crispy Signature',
  gouda: 'Cheesy Star',
  parmesan: 'Crown Crust',
};

/**
 * Regular food, Value Deals, Buy 1 Get 1, and the app launch offer's items (the till category LAUNCH_CATEGORY): a launch
 * line is never eligible food, is never paid with credit and earns nothing; its own cashback is the welcome gift.
 */
export const FOOD_CLASSES = ['regular', 'value', 'b1g1', 'launch'] as const;
export type FoodClass = (typeof FOOD_CLASSES)[number];

export const SPIN_PRIZE_KINDS = ['free_dip', 'off_150', 'free_fries'] as const;
export type SpinPrizeKind = (typeof SPIN_PRIZE_KINDS)[number];

export const SPIN_DROPS = ['lunch', 'dinner'] as const;
export type SpinDrop = (typeof SPIN_DROPS)[number];

export const BUDGET_KEYS = ['cashback', 'welcome', 'referral', 'spin'] as const;
export type BudgetKey = (typeof BUDGET_KEYS)[number];

const MAX_RATE_BPS = 1500;
const MAX_DAYS = 3650;

const cents = z.int().min(0).max(100_000_000);
const rateBps = z.int().min(0).max(MAX_RATE_BPS);
const shareBps = z.int().min(0).max(10_000);
const days = z.int().min(1).max(MAX_DAYS);
const count = z.int().min(0).max(10_000);

const prizeCounts = z.strictObject({ free_dip: count, off_150: count, free_fries: count });

/** A real Karachi calendar day, "YYYY-MM-DD". */
const realDayKey = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(
    (key) => {
      try {
        parseDayKey(key);
        return true;
      } catch {
        return false;
      }
    },
    { message: 'No such day' },
  );

const settingsShape = {
  /** Master switch: pauses earning and spending for everyone. */
  rewardsEnabled: z.boolean(),
  /**
   * Spending Cheese Cash on an order (launch decision D2). OFF at launch: the till reads web_orders.discount_cents only
   * as a whole percent, so a rupee credit cannot reach the receipt. Even when on, the server spends only while the till
   * that listens bills app credit (ShopPolicy storeStatus().appCreditBilled, a later till release).
   */
  spendEnabled: z.boolean(),
  welcomeEnabled: z.boolean(),
  referEnabled: z.boolean(),
  /**
   * The owner accepted Spin & Win on 8 Dec 2026 without a lawyer's opinion (launch decision D4): the server unlocks
   * this switch only with `spinCleared`, and customers see Spin only while Cheese Cash can be spent (flagsOf). Whether
   * it needs an 18+ line, and in what words, is still open for the owner.
   */
  spinEnabled: z.boolean(),
  /**
   * The daily quiz (docs/QUIZ-SPEC.md, owner request 8 Dec 2026): passing a round earns one more spin that day, up to
   * `quizSpinsPerDay`. Customers see it only while Spin & Win is on for them (flagsOf). Default OFF.
   */
  quizEnabled: z.boolean(),
  /** Phase 2. */
  levelsEnabled: z.boolean(),
  lateApologyEnabled: z.boolean(),
  /** Cheese Cash on the customer's birthday (cashback bucket, its own end date). Needs Spend on (D2). */
  birthdayEnabled: z.boolean(),
  /**
   * The app launch offer (docs/LAUNCH-OFFER-SPEC.md, owner 8 Dec 2026): one launch burger or pizza on the first app
   * order, its price back as Cheese Cash after delivery. While it runs, that cashback IS the welcome gift (it replaces
   * `welcomeCreditCents` on a `welcomeQualifyingFoodCents` first order). Default OFF. Needs Spend on (D2).
   */
  launchOfferEnabled: z.boolean(),
  /** The last day the launch offer runs, inclusive, Karachi time (its shop night, to 1 AM); null = no end date. */
  launchOfferEndsOn: realDayKey.nullable(),
  /** The most one launch cashback pays: a guard against a mis-set till price. */
  launchCashbackMaxCents: cents,

  /** Karachi calendar date the app launches: the welcome is open to everyone for `welcomeOpenDays` after it. */
  launchDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),

  /** Regular food when levels are off, and the "base" part of a level rate for Profit Guard trimming. */
  baseCashbackBps: rateBps,
  levelCashbackBps: z.strictObject({ cheddar: rateBps, gouda: rateBps, parmesan: rateBps }),
  valueDealCashbackBps: rateBps,
  b1g1CashbackBps: rateBps,

  /** Earned Cheese Cash needs this much eligible food (regular + Value Deals) on the order. */
  spendMinEligibleCents: cents,
  /** All credit used on one order (welcome included) is at most this share of eligible food. */
  spendCapBps: z.int().min(0).max(5000),

  /** Cashback and referral earnings end this many days after the latest delivered order. */
  earnedExpiryDays: days,
  expiryReminderDays: z.array(days).max(5),

  welcomeCreditCents: cents,
  /** Eligible food on the first app order that earns the welcome. */
  welcomeQualifyingFoodCents: cents,
  /** Eligible food needed on the order that spends the welcome. */
  welcomeMinFoodCents: cents,
  welcomeValidDays: days,
  welcomeOpenDays: z.int().min(0).max(MAX_DAYS),

  referralInviterCents: cents,
  referralHoldDays: z.int().min(0).max(MAX_DAYS),
  referralShareBps: z.strictObject({ regular: rateBps, value: rateBps, b1g1: rateBps }),
  referralShareDays: days,
  referralMonthlyCapCents: cents,
  referralClaimDays: days,
  /** An inviter's invite that is this many (or more) within 24 hours is held for the owner: 5 = the 5th and later. */
  referralBurstInvites: z.int().min(2).max(1000),

  levelThresholds: z.strictObject({ gouda: z.int().min(1).max(1000), parmesan: z.int().min(1).max(1000) }),
  levelWindowDays: days,

  /** Published odds of each prize slice; the streak slice gets the rest. */
  spinOddsBps: z.strictObject({ free_dip: shareBps, off_150: shareBps, free_fries: shareBps }),
  /** What each prize is worth (food prizes at their menu price). */
  spinPrizeValueCents: z.strictObject({ free_dip: cents, off_150: cents, free_fries: cents }),
  /** Prizes in each drop of one spin day. A day never pays more than this. */
  spinPool: z.strictObject({ lunch: prizeCounts, dinner: prizeCounts }),
  spinStreakTarget: z.int().min(1).max(100),
  spinStreakRewardCents: cents,
  spinStreakRewardValidDays: days,
  spinBigPrizeCents: cents,
  spinBigPrizeCooldownDays: days,
  /** Order spin after a delivered order: worth at most this share of that order's food paid. */
  orderSpinCapBps: z.int().min(0).max(1000),
  orderSpinPrizeValidDays: days,

  /** Profit Guard: rewards an order creates never push its margin below this. */
  marginFloorBps: z.int().min(2000).max(8000),
  /** Food cost of an item the owner has not costed. */
  defaultFoodCostBps: z.int().min(0).max(10_000),

  /** Monthly budget as shares of this month's app food sales (9% = 4 + 2.5 + 1.5 + 1). */
  budgetBps: z.strictObject({ cashback: shareBps, welcome: shareBps, referral: shareBps, spin: shareBps }),
  /** Alert when outstanding Cheese Cash is above this share of last month's app food sales. */
  liabilityAlertBps: shareBps,

  lateApologyCents: cents,
  lateApologyMinutes: z.int().min(1).max(600),

  /** The birthday gift. Paid by the nightly job on the birthday; usable under the normal spend rules. */
  birthdayCreditCents: cents,
  /** Shop nights the birthday gift lasts; the birthday is the first. */
  birthdayValidDays: z.int().min(1).max(31),

  /** The daily quiz (docs/QUIZ-SPEC.md). Questions in one round. */
  quizQuestionsPerRound: z.int().min(3).max(10),
  /** Right answers a round needs to pass (at most `quizQuestionsPerRound`). */
  quizPassCorrect: z.int().min(1).max(10),
  /** Seconds to answer one question; the server counts a later answer as timed out. */
  quizSecondsPerQuestion: z.int().min(10).max(90),
  /** Rounds a customer may start in one spin day, passed or not. */
  quizRoundsPerDay: z.int().min(1).max(10),
  /** Extra spins the quiz can earn in one spin day (each passed round earns one, up to this). 0: the quiz earns none. */
  quizSpinsPerDay: z.int().min(0).max(5),
};

const SettingsObjectSchema = z.strictObject(settingsShape);

export const RewardSettingsSchema = SettingsObjectSchema.superRefine((s, ctx) => {
  if (s.levelThresholds.parmesan <= s.levelThresholds.gouda) {
    ctx.addIssue({ code: 'custom', path: ['levelThresholds', 'parmesan'], message: `${LEVEL_NAMES.parmesan} needs more orders than ${LEVEL_NAMES.gouda}` });
  }
  const odds = s.spinOddsBps.free_dip + s.spinOddsBps.off_150 + s.spinOddsBps.free_fries;
  if (odds > 10_000) ctx.addIssue({ code: 'custom', path: ['spinOddsBps'], message: 'Prize odds add up to more than 100%' });
  const budget = s.budgetBps.cashback + s.budgetBps.welcome + s.budgetBps.referral + s.budgetBps.spin;
  if (budget > 10_000) ctx.addIssue({ code: 'custom', path: ['budgetBps'], message: 'Budget adds up to more than 100%' });
  if (s.expiryReminderDays.some((d) => d >= s.earnedExpiryDays)) {
    ctx.addIssue({ code: 'custom', path: ['expiryReminderDays'], message: 'A reminder must come before the expiry' });
  }
  if (s.quizPassCorrect > s.quizQuestionsPerRound) {
    ctx.addIssue({ code: 'custom', path: ['quizPassCorrect'], message: 'A round cannot need more right answers than it has questions' });
  }
  if (s.marginFloorBps + s.defaultFoodCostBps > 10_000) {
    ctx.addIssue({ code: 'custom', path: ['defaultFoodCostBps'], message: 'Food cost plus margin floor is over 100%' });
  }
});

export type RewardSettings = z.infer<typeof SettingsObjectSchema>;

/** PATCH owner/settings: any subset of top-level settings; nested groups are replaced whole. */
export const SettingsPatchSchema = SettingsObjectSchema.partial();
export type SettingsPatch = z.infer<typeof SettingsPatchSchema>;

/**
 * The plan's proposed numbers with the main switches on: the admin form's starting point ("proposed") and what the
 * tests run with. NEVER what a live branch runs with by itself: the server reads a branch's stored row over
 * SAFE_FALLBACK_SETTINGS, and runs SAFE_FALLBACK_SETTINGS when there is no row (launch decision D4, fail closed).
 */
export const DEFAULT_SETTINGS: RewardSettings = {

  rewardsEnabled: true,
  // Launch is earn-only (D2): the quote never applies credit until the till can bill it.
  spendEnabled: false,
  welcomeEnabled: true,
  referEnabled: true,
  spinEnabled: false,
  // The daily quiz starts OFF: the owner switches it on after approving its words and numbers (docs/QUIZ-SPEC.md).
  quizEnabled: false,
  levelsEnabled: false,
  lateApologyEnabled: false,
  // Off here too, like the sorry credit: the owner switches it on once the checklist is done; tests turn it on.
  birthdayEnabled: false,
  // The launch offer starts OFF; the owner switches it on after the till items are imported (spec "Deploy order").
  launchOfferEnabled: false,
  launchOfferEndsOn: null,
  // Rs 450: the Launch Pizza's price, the larger of the two launch items.
  launchCashbackMaxCents: 45_000,

  // OWNER-CHECK: launch date not set yet; a placeholder the owner replaces.
  launchDate: '2027-01-01',

  baseCashbackBps: 500,
  levelCashbackBps: { cheddar: 500, gouda: 600, parmesan: 700 },
  valueDealCashbackBps: 200,
  b1g1CashbackBps: 0,

  spendMinEligibleCents: 100_000,
  spendCapBps: 2000,

  earnedExpiryDays: 90,
  expiryReminderDays: [14, 3],

  welcomeCreditCents: 25_000,
  welcomeQualifyingFoodCents: 100_000,
  welcomeMinFoodCents: 150_000,
  welcomeValidDays: 14,
  welcomeOpenDays: 60,

  referralInviterCents: 15_000,
  referralHoldDays: 3,
  referralShareBps: { regular: 300, value: 100, b1g1: 0 },
  referralShareDays: 90,
  referralMonthlyCapCents: 300_000,
  referralClaimDays: 30,
  // OWNER-CHECK: "a burst of invites" is not defined in the plan; 5 in 24 hours is a guess.
  referralBurstInvites: 5,

  levelThresholds: { gouda: 4, parmesan: 10 },
  levelWindowDays: 90,

  // OWNER-CHECK: odds and pool sizes are not in the plan. Odds match the canvas wheel (20/10/5, streak 65).
  spinOddsBps: { free_dip: 2000, off_150: 1000, free_fries: 500 },
  // OWNER-CHECK: a dip is Rs 100 and regular fries Rs 300 on the live menu.
  spinPrizeValueCents: { free_dip: 10_000, off_150: 15_000, free_fries: 30_000 },
  // OWNER-CHECK: at most Rs 900 of prizes a day at menu prices (Rs 6,000 a month was the plan's estimate at cost).
  spinPool: {
    lunch: { free_dip: 1, off_150: 1, free_fries: 0 },
    dinner: { free_dip: 2, off_150: 1, free_fries: 1 },
  },
  spinStreakTarget: 7,
  spinStreakRewardCents: 15_000,
  // OWNER-CHECK: the streak's Rs 150 off has no stated expiry; 7 days.
  spinStreakRewardValidDays: 7,
  spinBigPrizeCents: 50_000,
  spinBigPrizeCooldownDays: 30,
  orderSpinCapBps: 200,
  // OWNER-CHECK: the canvas shows a 1 Dec spin prize ending 31 Dec, so order-spin prizes last 30 days.
  orderSpinPrizeValidDays: 30,

  marginFloorBps: 4000,
  // OWNER-CHECK: 35% for items without an owner-entered cost.
  defaultFoodCostBps: 3500,

  budgetBps: { cashback: 400, welcome: 250, referral: 150, spin: 100 },
  liabilityAlertBps: 1500,

  lateApologyCents: 10_000,
  lateApologyMinutes: 20,

  // OWNER-CHECK: Rs 200 = 20% of the Rs 1,000 minimum, so one minimum order can use all of it (2026-12-08).
  birthdayCreditCents: 20_000,
  // OWNER-CHECK: 7 shop nights from the birthday (2026-12-08).
  birthdayValidDays: 7,

  // OWNER-CHECK: 5 questions, 4 right to pass, 30 seconds each, 3 tries a day, up to 2 extra spins a day (2026-12-08).
  quizQuestionsPerRound: 5,
  quizPassCorrect: 4,
  quizSecondsPerQuestion: 30,
  quizRoundsPerDay: 3,
  quizSpinsPerDay: 2,
};

/** Every on/off switch in the settings. Each one is OFF in SAFE_FALLBACK_SETTINGS and in the migration's seed row. */
export const REWARD_SWITCHES = [
  'rewardsEnabled',
  'spendEnabled',
  'welcomeEnabled',
  'referEnabled',
  'spinEnabled',
  'quizEnabled',
  'levelsEnabled',
  'lateApologyEnabled',
  'birthdayEnabled',
  'launchOfferEnabled',
] as const satisfies readonly (keyof RewardSettings)[];
export type RewardSwitch = (typeof REWARD_SWITCHES)[number];

/**
 * Fail closed (launch decision D4): what the server runs with when a branch has no settings row (a fresh database),
 * and what a stored row is read over (a setting added in code later starts here, so a new switch starts OFF).
 * Every switch is OFF: no cashback, no welcome, no referral pay, no spending, no Spin & Win, no birthday gift, until the
 * owner approves the rates and switches rewards on in the website admin. The numbers are the plan's proposals, inert
 * while off.
 */
export const SAFE_FALLBACK_SETTINGS: RewardSettings = {
  ...DEFAULT_SETTINGS,
  rewardsEnabled: false,
  spendEnabled: false,
  welcomeEnabled: false,
  referEnabled: false,
  spinEnabled: false,
  quizEnabled: false,
  levelsEnabled: false,
  lateApologyEnabled: false,
  birthdayEnabled: false,
  launchOfferEnabled: false,
};

/** Merge a patch and re-check the whole object (cross-field rules included). Throws a ZodError when invalid. */

export function applySettingsPatch(current: RewardSettings, patch: SettingsPatch): RewardSettings {
  return RewardSettingsSchema.parse({ ...current, ...SettingsPatchSchema.parse(patch) });
}

/** Total monthly budget share (900 = 9%). */
export function totalBudgetBps(settings: RewardSettings): number {
  const b = settings.budgetBps;
  return b.cashback + b.welcome + b.referral + b.spin;
}
