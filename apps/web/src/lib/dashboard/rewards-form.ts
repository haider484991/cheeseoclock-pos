import type { RewardSettings } from '@cheeseoclock/rewards-shared';
import { money } from './format';

/**
 * The Rewards settings form's words and numbers (dashboard /dashboard/rewards/settings), with no React and no
 * server code, so the form (a client component), the history page and the tests share them.
 *
 * Every setting of the rewards app's settings schema (packages/rewards-shared settings.ts) is one field here, in
 * plain words with its unit: rupees (the settings keep paisa), percent (they keep basis points, 500 = 5%), days,
 * orders, minutes. Text is turned into whole paisa and whole basis points with string arithmetic, never a float.
 * Only plain data crosses to the rewards server (it checks the whole object with its own schema).
 *
 * Spin & Win is locked unless REWARDS_SPIN_CLEARED is set on the Worker: the owner accepted it on 8 Dec 2026 without a
 * lawyer's opinion (launch decision D4), and the live Worker has it set. A locked switch that is somehow on can still
 * be turned off. Spending Cheese Cash, the welcome gift, Refer & Earn, the sorry credit and the birthday gift are the
 * owner's to switch (phase 2, APP CREDIT): the rewards server still lets customers spend only while the till bills
 * Cheese Cash on its own line, and refuses the credit switches while Spend is off, so the form greys them out then
 * (spendWaits). The page says which (spendNote).
 * Spin & Win prizes are Cheese Cash too: the wheel runs only while customers can spend them (spinNote).
 * The birthday gift is paid only by the nightly job, so its group says when that last ran (nightlyNote).
 * The app launch offer (owner, 8 Dec 2026) is a credit switch too: while it is on, the welcome gift is the launch
 * item's price back, so the welcome amount and its first-order rule say they wait (launchWelcomeNote,
 * launchQualifyingNote). Its last day may be left empty: no end date ('optionalDate').
 * The daily quiz (owner, 8 Dec 2026; the rewards app's docs/QUIZ-SPEC.md) sits next to Spin & Win: its prize is an
 * extra spin, so customers see it only while the wheel runs for them, and its switch says so while Spin is off in the
 * form (quizNote). It is not locked: it pays nothing by itself.
 *
 * The levels carry the shop's menu names, so customers learn the menu: Crispy Signature, Cheesy Star, Crown Crust
 * (LEVEL_WORD). The keys stay cheddar, gouda and parmesan everywhere in code, the database and the API.
 */

/** 'optionalDate': a day, or an empty box for none (null), as the app launch offer's last day. */
export type FieldKind = 'switch' | 'percent' | 'rupees' | 'days' | 'count' | 'minutes' | 'date' | 'optionalDate' | 'dayList';

export type SettingKey = keyof RewardSettings;
/** A setting's place: its top-level key, then the keys inside a group ("levelCashbackBps", "gouda"). */
export type SettingPath = readonly [SettingKey, ...string[]];

export interface SettingField {
  path: SettingPath;
  label: string;
  kind: FieldKind;
  /** A few words under the field: what it counts, or "of the food". */
  help?: string;
  /** Help worked out from other settings as the owner types, so a typed number in it can never go stale. */
  liveHelp?: (settings: RewardSettings) => string;
}

export interface SettingGroup {
  id: string;
  title: string;
  /** Why the group can't be changed here (shown, and every field disabled). */
  locked?: string;
  fields: SettingField[];
}

export const SPIN_LOCKED = 'Spin & Win is locked on this server.';
/** Under the Spend switch: whether the till that last beat bills Cheese Cash (APP CREDIT, phase 2). */
export const SPEND_TILL_READY = 'The till puts Cheese Cash on the bill: customers can spend it while this is on.';
export const SPEND_TILL_WAITING = 'Waiting for the till update: customers can spend it only once the till puts it on the bill.';
/**
 * Under the Spin switch while customers can't spend Cheese Cash: a spin prize is Cheese Cash for that night, so the
 * rewards server runs the wheel only while Spend is on AND the till bills it (flagsOf).
 */
export const SPIN_TILL_WAITING = 'Spin & Win starts once the till puts Cheese Cash on the bill.';
export const SPIN_NEEDS_SPEND = 'Its prizes are Cheese Cash: needs Spend on.';
/** Under the switches whose credit is only any use on an order (the rewards server refuses them while Spend is off). */
export const NEEDS_SPEND = 'Gives Cheese Cash for orders: needs Spend on.';
// Owner approved 2026-12-08 (daily quiz, via the user)
export const QUIZ_HELP = 'A short quiz in the app: passing a round wins one more spin that day.';
// Owner approved 2026-12-08 (daily quiz, via the user)
export const QUIZ_NEEDS_SPIN = 'Its prize is an extra spin: needs Spin & Win on.';

/** Switches that stay off here: the reason shown beside each. */
export const LOCKED_SWITCHES: Partial<Record<SettingKey, string>> = {
  spinEnabled: SPIN_LOCKED,
};

/**
 * The switches whose credit is only any use on an order: the rewards server refuses to turn them on while Spend is
 * off (CREDIT_SWITCHES in its handlers/owner.ts), so the form greys them out then instead of failing on Save.
 */
export const CREDIT_SWITCHES: readonly SettingKey[] = ['welcomeEnabled', 'referEnabled', 'lateApologyEnabled', 'birthdayEnabled', 'launchOfferEnabled'];

/**
 * True while this switch can't go on because the form's Spend switch is off. It only greys out a switch that is off:
 * one already on can still be turned off, and the server has the last word on Save.
 */
export function spendWaits(field: SettingField, spendOn: boolean): boolean {
  return field.kind === 'switch' && !spendOn && CREDIT_SWITCHES.includes(field.path[0]);
}

/**
 * Under the birthday gift amount: the most of it one smallest spending order can use, from the Spend settings (the
 * same sum as the rewards server's quote: the cap's share of the food, rounded down to whole rupees). With the proposed
 * Spend settings that equals the proposed gift, so a bigger gift can't be used in full on one smallest order. (No amount
 * is written out here: site-copy.test.ts refuses hand-typed rupee amounts in the site's source.)
 */
export function birthdayUseNote(settings: Pick<RewardSettings, 'spendMinEligibleCents' | 'spendCapBps'>): string {
  const capCents = Math.floor((settings.spendMinEligibleCents * settings.spendCapBps) / 10_000);
  const usable = capCents - (capCents % 100);
  // OWNER-CHECK: new 2026-12-08
  return `A ${money(settings.spendMinEligibleCents)} order can use up to ${money(usable)} of it`;
}

/**
 * Under the welcome gift amount while the app launch offer is on: the welcome is then the launch item's price back
 * (rewards-shared welcomeEarned), not this amount. Nothing while it is off.
 */
export function launchWelcomeNote(settings: Pick<RewardSettings, 'launchOfferEnabled'>): string {
  // OWNER-CHECK: new 2026-12-08 (app launch offer)
  return settings.launchOfferEnabled ? 'Not used while the app launch offer is on: the launch item’s price comes back instead' : '';
}

/**
 * Under the first order's smallest food while the app launch offer is on: it then decides only the inviter's share of
 * Refer & Earn (the friend's first order), not the welcome. Nothing while it is off.
 */
export function launchQualifyingNote(settings: Pick<RewardSettings, 'launchOfferEnabled'>): string {
  // OWNER-CHECK: new 2026-12-08 (app launch offer)
  return settings.launchOfferEnabled ? 'While the app launch offer is on, this decides only the inviter’s Refer & Earn' : '';
}

/** Pakistan keeps UTC+5 all year (no daylight saving), as the rewards server's time.ts does. */
const KARACHI_OFFSET_MS = 5 * 60 * 60 * 1000;

/** The Karachi date of a moment, "2026-12-09". Kept here so the form (a client component) needs no rewards package. */
function karachiDayKey(at: Date): string {
  return new Date(at.getTime() + KARACHI_OFFSET_MS).toISOString().slice(0, 10);
}

/** A "YYYY-MM-DD" day as "9 Dec", or "9 Dec 2027" with the year. */
export function dayKeyWords(key: string, withYear = false): string {
  const d = new Date(`${key}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return key;
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', ...(withYear ? { year: 'numeric' } : {}), timeZone: 'UTC' }).format(d);
}

/**
 * The status line in the Birthday gift group. The nightly job (02:00 PKT) is the only thing that pays the gift and
 * stamps each customer with that day (rw_customers.nightly_on), so `lastOn` is the newest stamp. Red once it is older
 * than yesterday in Karachi, or when it has never run (null).
 */
export function nightlyNote(lastOn: string | null, now: Date): { text: string; stale: boolean } {
  const yesterday = karachiDayKey(new Date(now.getTime() - 24 * 60 * 60 * 1000));
  // OWNER-CHECK: new 2026-12-08
  if (lastOn === null) return { text: 'Birthday gifts are paid by the nightly job. It has not run yet.', stale: true };
  if (lastOn < yesterday) {
    // OWNER-CHECK: new 2026-12-08
    return { text: `Birthday gifts are paid by the nightly job. It has not run since ${dayKeyWords(lastOn)}.`, stale: true };
  }
  // OWNER-CHECK: new 2026-12-08
  return { text: `Nightly job last ran: ${dayKeyWords(lastOn)}`, stale: false };
}

/** The line under the Spend switch: what the till that last beat can bill. */
export function spendNote(tillBillsCredit: boolean): string {
  return tillBillsCredit ? SPEND_TILL_READY : SPEND_TILL_WAITING;
}

/** Under the Daily quiz switch, from the form's Spin switch as it is now: its prize is a spin, so it needs the wheel. */
export function quizNote(settings: Pick<RewardSettings, 'spinEnabled'>): string {
  return settings.spinEnabled ? QUIZ_HELP : QUIZ_NEEDS_SPIN;
}

/** Under Right answers to pass: out of how many (the rewards server refuses more than the questions in a round). */
export function quizPassNote(settings: Pick<RewardSettings, 'quizQuestionsPerRound'>): string {
  const n = settings.quizQuestionsPerRound;
  // Owner approved 2026-12-08 (daily quiz, via the user)
  return `out of ${n} question${n === 1 ? '' : 's'}`;
}

/** The line under the Spin switch, or null once customers can spend its prizes (the till bills them and Spend is on). */
export function spinNote(tillBillsCredit: boolean, spendOn: boolean): string | null {
  if (!tillBillsCredit) return SPIN_TILL_WAITING;
  return spendOn ? null : SPIN_NEEDS_SPEND;
}

export const SETTING_GROUPS: readonly SettingGroup[] = [
  {
    id: 'switches',
    title: 'Switches',
    fields: [
      {
        path: ['rewardsEnabled'],
        label: 'Rewards',
        kind: 'switch',
        help: 'The main switch. Off: nobody earns anything. On: customers collect Cheese Cash, and spend it while Spend is on.',
      },
      { path: ['welcomeEnabled'], label: 'Welcome gift', kind: 'switch', help: NEEDS_SPEND },
      // OWNER-CHECK: new 2026-12-08 (app launch offer)
      { path: ['launchOfferEnabled'], label: 'App launch offer', kind: 'switch', help: NEEDS_SPEND },
      { path: ['referEnabled'], label: 'Refer & Earn', kind: 'switch', help: NEEDS_SPEND },
      { path: ['levelsEnabled'], label: 'Levels (Cheesy Star and Crown Crust)', kind: 'switch' },
      { path: ['lateApologyEnabled'], label: 'Sorry credit for a late delivery', kind: 'switch', help: NEEDS_SPEND },
      // OWNER-CHECK: new 2026-12-08
      { path: ['birthdayEnabled'], label: 'Birthday gift', kind: 'switch', help: NEEDS_SPEND },
      { path: ['spendEnabled'], label: 'Spend Cheese Cash on an order', kind: 'switch' },
      { path: ['spinEnabled'], label: 'Spin & Win', kind: 'switch' },
      // Owner approved 2026-12-08 (daily quiz, via the user)
      { path: ['quizEnabled'], label: 'Daily quiz', kind: 'switch', liveHelp: quizNote },
    ],
  },
  {
    id: 'cashback',
    title: 'Cashback',
    fields: [
      { path: ['baseCashbackBps'], label: 'Cashback on regular food', kind: 'percent', help: 'of the food, while levels are off' },
      { path: ['valueDealCashbackBps'], label: 'Cashback on Value Deals', kind: 'percent', help: 'of the food' },
      { path: ['b1g1CashbackBps'], label: 'Cashback on Buy 1 Get 1', kind: 'percent', help: 'of the food' },
      { path: ['levelCashbackBps', 'cheddar'], label: 'Crispy Signature level cashback', kind: 'percent', help: 'of regular food' },
      { path: ['levelCashbackBps', 'gouda'], label: 'Cheesy Star level cashback', kind: 'percent', help: 'of regular food' },
      { path: ['levelCashbackBps', 'parmesan'], label: 'Crown Crust level cashback', kind: 'percent', help: 'of regular food' },
      { path: ['earnedExpiryDays'], label: 'Cheese Cash ends after no order for', kind: 'days' },
      { path: ['expiryReminderDays'], label: 'Reminders before it ends', kind: 'dayList', help: 'days before, like 14, 3' },
    ],
  },
  {
    id: 'spending',
    title: 'Spending Cheese Cash',
    fields: [
      { path: ['spendMinEligibleCents'], label: 'Smallest order to spend it on', kind: 'rupees', help: 'food on the order' },
      { path: ['spendCapBps'], label: 'Most Cheese Cash on one order', kind: 'percent', help: 'of the food' },
    ],
  },
  {
    id: 'welcome',
    title: 'Welcome gift',
    fields: [
      { path: ['launchDate'], label: 'Launch day', kind: 'date' },
      { path: ['welcomeOpenDays'], label: 'Open to everyone after launch for', kind: 'days', help: 'then only through a friend’s link' },
      { path: ['welcomeCreditCents'], label: 'Welcome gift', kind: 'rupees', liveHelp: launchWelcomeNote },
      { path: ['welcomeQualifyingFoodCents'], label: 'First order needs food of at least', kind: 'rupees', liveHelp: launchQualifyingNote },
      { path: ['welcomeMinFoodCents'], label: 'Order that spends it needs food of at least', kind: 'rupees' },
      { path: ['welcomeValidDays'], label: 'Welcome gift lasts', kind: 'days' },
    ],
  },
  {
    // OWNER-CHECK: new 2026-12-08 (app launch offer: one launch burger or pizza on the first app order, its price back
    // as Cheese Cash after delivery; the welcome gift while it is on)
    id: 'launch',
    title: 'App launch offer',
    fields: [
      {
        path: ['launchOfferEndsOn'],
        label: 'Launch offer’s last day',
        kind: 'optionalDate',
        // That day's shop night counts too (rewards-shared launchOfferLive); no hour typed here (shop-facts.test).
        help: 'Karachi day, its shop night included. Empty: no end date',
      },
      {
        path: ['launchCashbackMaxCents'],
        label: 'Most one launch item pays back',
        kind: 'rupees',
        help: 'as Cheese Cash after delivery; a guard against a wrong till price',
      },
    ],
  },
  {
    id: 'refer',
    title: 'Refer & Earn',
    fields: [
      { path: ['referralInviterCents'], label: 'Inviter gets, after the friend’s first order', kind: 'rupees' },
      { path: ['referralHoldDays'], label: 'Held after that order for', kind: 'days' },
      { path: ['referralShareBps', 'regular'], label: 'Inviter’s share of the friend’s regular food', kind: 'percent' },
      { path: ['referralShareBps', 'value'], label: 'Inviter’s share of the friend’s Value Deals', kind: 'percent' },
      { path: ['referralShareBps', 'b1g1'], label: 'Inviter’s share of the friend’s Buy 1 Get 1', kind: 'percent' },
      { path: ['referralShareDays'], label: 'Share lasts', kind: 'days' },
      { path: ['referralMonthlyCapCents'], label: 'Most one inviter earns in a month', kind: 'rupees' },
      { path: ['referralClaimDays'], label: 'Friend must order within', kind: 'days' },
      { path: ['referralBurstInvites'], label: 'Hold invites for you from this many in 24 hours', kind: 'count' },
    ],
  },
  {
    id: 'levels',
    title: 'Levels',
    fields: [
      { path: ['levelThresholds', 'gouda'], label: 'Orders for Cheesy Star', kind: 'count' },
      { path: ['levelThresholds', 'parmesan'], label: 'Orders for Crown Crust', kind: 'count' },
      { path: ['levelWindowDays'], label: 'Orders counted over the last', kind: 'days' },
    ],
  },
  {
    id: 'guard',
    title: 'Profit Guard and budget',
    fields: [
      { path: ['marginFloorBps'], label: 'Lowest margin an order keeps', kind: 'percent', help: 'rewards are trimmed to keep it' },
      { path: ['defaultFoodCostBps'], label: 'Food cost of an item without one', kind: 'percent', help: 'of its price' },
      { path: ['budgetBps', 'cashback'], label: 'Monthly budget: cashback', kind: 'percent', help: 'of the month’s app food sales' },
      { path: ['budgetBps', 'welcome'], label: 'Monthly budget: welcome gifts', kind: 'percent', help: 'of the month’s app food sales' },
      { path: ['budgetBps', 'referral'], label: 'Monthly budget: Refer & Earn', kind: 'percent', help: 'of the month’s app food sales' },
      { path: ['budgetBps', 'spin'], label: 'Monthly budget: Spin & Win', kind: 'percent', help: 'of the month’s app food sales' },
      { path: ['liabilityAlertBps'], label: 'Warn when Cheese Cash held is over', kind: 'percent', help: 'of last month’s app food sales' },
    ],
  },
  {
    id: 'late',
    title: 'Late deliveries',
    fields: [
      { path: ['lateApologyCents'], label: 'Sorry credit', kind: 'rupees' },
      { path: ['lateApologyMinutes'], label: 'Late when this long past the promised time', kind: 'minutes' },
    ],
  },
  {
    // OWNER-CHECK: new 2026-12-08 (the amount's help line comes from the Spend settings: birthdayUseNote)
    id: 'birthday',
    title: 'Birthday gift',
    fields: [
      { path: ['birthdayCreditCents'], label: 'Birthday gift', kind: 'rupees', liveHelp: birthdayUseNote },
      { path: ['birthdayValidDays'], label: 'Birthday gift lasts', kind: 'days', help: 'shop nights, from the birthday' },
    ],
  },
  {
    id: 'spin',
    title: 'Spin & Win',
    locked: SPIN_LOCKED,
    fields: [
      { path: ['spinOddsBps', 'free_dip'], label: 'Chance of a free dip', kind: 'percent' },
      { path: ['spinOddsBps', 'off_150'], label: 'Chance of money off', kind: 'percent' },
      { path: ['spinOddsBps', 'free_fries'], label: 'Chance of free fries', kind: 'percent' },
      { path: ['spinPrizeValueCents', 'free_dip'], label: 'A free dip is worth', kind: 'rupees' },
      { path: ['spinPrizeValueCents', 'off_150'], label: 'Money off is worth', kind: 'rupees' },
      { path: ['spinPrizeValueCents', 'free_fries'], label: 'Free fries are worth', kind: 'rupees' },
      { path: ['spinPool', 'lunch', 'free_dip'], label: 'Lunch: free dips', kind: 'count' },
      { path: ['spinPool', 'lunch', 'off_150'], label: 'Lunch: money-off prizes', kind: 'count' },
      { path: ['spinPool', 'lunch', 'free_fries'], label: 'Lunch: free fries', kind: 'count' },
      { path: ['spinPool', 'dinner', 'free_dip'], label: 'Dinner: free dips', kind: 'count' },
      { path: ['spinPool', 'dinner', 'off_150'], label: 'Dinner: money-off prizes', kind: 'count' },
      { path: ['spinPool', 'dinner', 'free_fries'], label: 'Dinner: free fries', kind: 'count' },
      { path: ['spinStreakTarget'], label: 'Spins in a row for the streak prize', kind: 'count' },
      { path: ['spinStreakRewardCents'], label: 'Streak prize', kind: 'rupees' },
      { path: ['spinStreakRewardValidDays'], label: 'Streak prize lasts', kind: 'days' },
      { path: ['spinBigPrizeCents'], label: 'A big prize is worth at least', kind: 'rupees' },
      { path: ['spinBigPrizeCooldownDays'], label: 'One big prize per customer every', kind: 'days' },
      { path: ['orderSpinCapBps'], label: 'Spin after an order: worth at most', kind: 'percent', help: 'of that order’s food' },
      { path: ['orderSpinPrizeValidDays'], label: 'Spin-after-order prize lasts', kind: 'days' },
    ],
  },
  {
    // OWNER-CHECK: new 2026-12-08 (daily quiz: the numbers are the plan's proposals, for the owner to approve)
    id: 'quiz',
    title: 'Daily quiz',
    fields: [
      { path: ['quizQuestionsPerRound'], label: 'Questions in a round', kind: 'count', help: '3 to 10' },
      { path: ['quizPassCorrect'], label: 'Right answers to pass', kind: 'count', liveHelp: quizPassNote },
      { path: ['quizSecondsPerQuestion'], label: 'Seconds per question', kind: 'count', help: '10 to 90' },
      { path: ['quizRoundsPerDay'], label: 'Tries a day', kind: 'count', help: 'rounds one customer can start in a spin day' },
      { path: ['quizSpinsPerDay'], label: 'Extra spins a day', kind: 'count', help: 'each passed round wins one, up to this; 0: none' },
    ],
  },
];

export const ALL_FIELDS: readonly SettingField[] = SETTING_GROUPS.flatMap((g) => g.fields);

/** Fields that can't be changed here: the Spin & Win group and the locked switches. */
/**
 * Why a field can't be changed here, or null. `spinCleared` (REWARDS_SPIN_CLEARED on the Worker) lifts the Spin & Win
 * lock: the rewards server checks the same gate again on save.
 */
export function lockedReason(field: SettingField, spinCleared = false): string | null {
  const group = SETTING_GROUPS.find((g) => g.fields.includes(field));
  const reason = group?.locked ?? LOCKED_SWITCHES[field.path[0]] ?? null;
  if (reason === SPIN_LOCKED && spinCleared) return null;
  return reason;
}

export const pathKey = (path: SettingPath): string => path.join('.');

// ---------------------------------------------------------------------------
// Reading and writing a setting by its place
// ---------------------------------------------------------------------------

type Plain = Record<string, unknown>;

function isPlain(v: unknown): v is Plain {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The value at `path` in a settings object (or a history row's value of its top-level key, with `from = 1`). */
export function valueAt(root: unknown, path: readonly string[], from = 0): unknown {
  let at: unknown = root;
  for (let i = from; i < path.length; i += 1) {
    if (!isPlain(at)) return undefined;
    at = at[path[i]!];
  }
  return at;
}

/** A copy of `settings` with `value` at `path` (the groups along the way copied, never changed in place). */
export function withValueAt(settings: RewardSettings, path: SettingPath, value: unknown): RewardSettings {
  const put = (node: unknown, i: number): unknown => {
    if (i === path.length) return value;
    const base: Plain = isPlain(node) ? { ...node } : {};
    base[path[i]!] = put(base[path[i]!], i + 1);
    return base;
  };
  return put(settings, 0) as RewardSettings;
}

// ---------------------------------------------------------------------------
// Text to whole numbers (no floats) and back
// ---------------------------------------------------------------------------

/** "1500", "1,500" or "1500.50", with or without a leading "Rs" → paisa (150050); null when it is not an amount. */
export function rupeesToCents(text: string): number | null {
  const t = text.replace(/^\s*rs\.?\s*/i, '').replace(/[,\s]/g, '');
  const m = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(t);
  if (!m) return null;
  const cents = Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
  return Number.isSafeInteger(cents) ? cents : null;
}

/** Paisa as the form shows them: 25000 → "250", 25050 → "250.50". */
export function centsToRupeesText(cents: number): string {
  const whole = Math.trunc(cents / 100);
  const paisa = Math.abs(cents % 100);
  return paisa === 0 ? String(whole) : `${whole}.${String(paisa).padStart(2, '0')}`;
}

/** "5", "5.25", "0.5%" → basis points (500, 525, 50); null when it is not a percent with at most 2 decimals. */
export function percentToBps(text: string): number | null {
  const m = /^(\d{1,5})(?:\.(\d{1,2}))?$/.exec(text.trim().replace(/\s*%$/, ''));
  if (!m) return null;
  return Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
}

/** Basis points as the form shows them: 500 → "5", 525 → "5.25", 50 → "0.5". */
export function bpsToPercentText(bps: number): string {
  const whole = Math.trunc(bps / 100);
  const rest = Math.abs(bps % 100);
  if (rest === 0) return String(whole);
  return `${whole}.${String(rest).padStart(2, '0').replace(/0$/, '')}`;
}

function wholeNumber(text: string): number | null {
  const t = text.trim().replace(/,/g, '');
  return /^\d{1,6}$/.test(t) ? Number(t) : null;
}

function dayList(text: string): number[] | null {
  const parts = text.split(/[,\s]+/).filter((p) => p.length > 0);
  if (parts.length > 5) return null;
  const days = parts.map(wholeNumber);
  return days.every((d): d is number => d !== null) ? days : null;
}

function isoDate(text: string): string | null {
  const t = text.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t)) return null;
  const d = new Date(`${t}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === t ? t : null;
}

/** A field's value as the text in its box (a switch is not a box: '' for it). */
export function fieldText(field: SettingField, value: unknown): string {
  switch (field.kind) {
    case 'percent':
      return typeof value === 'number' ? bpsToPercentText(value) : '';
    case 'rupees':
      return typeof value === 'number' ? centsToRupeesText(value) : '';
    case 'days':
    case 'count':
    case 'minutes':
      return typeof value === 'number' ? String(value) : '';
    case 'date':
    case 'optionalDate':
      return typeof value === 'string' ? value : '';
    case 'dayList':
      return Array.isArray(value) ? value.join(', ') : '';
    case 'switch':
      return '';
  }
}

/** The value a field's text stands for, or an error in plain words. */
export function parseField(field: SettingField, text: string): { value: unknown } | { error: string } {
  switch (field.kind) {
    case 'percent': {
      const v = percentToBps(text);
      return v === null ? { error: 'Type a percent, like 5 or 2.5' } : { value: v };
    }
    case 'rupees': {
      const v = rupeesToCents(text);
      return v === null ? { error: 'Type an amount in rupees, like 250' } : { value: v };
    }
    case 'days':
    case 'count':
    case 'minutes': {
      const v = wholeNumber(text);
      return v === null ? { error: 'Type a whole number' } : { value: v };
    }
    case 'date': {
      const v = isoDate(text);
      return v === null ? { error: 'Pick a day' } : { value: v };
    }
    case 'optionalDate': {
      // An empty box: none (null), as the rewards server keeps it.
      if (text.trim() === '') return { value: null };
      const v = isoDate(text);
      return v === null ? { error: 'Pick a day, or leave it empty' } : { value: v };
    }
    case 'dayList': {
      const v = dayList(text);
      return v === null ? { error: 'Type up to 5 numbers, like 14, 3' } : { value: v };
    }
    case 'switch':
      return { value: text === 'on' };
  }
}

/** A value as words (the history, the "plan" hint): "5%", an amount in rupees, "90 days", "On". */
export function formatValue(field: SettingField, value: unknown): string {
  // OWNER-CHECK: new 2026-12-08 (the app launch offer's last day, left empty)
  if (field.kind === 'optionalDate' && value === null) return 'No end date';
  if (value === undefined || value === null) return '–';
  switch (field.kind) {
    case 'switch':
      return value === true ? 'On' : 'Off';
    case 'percent':
      return typeof value === 'number' ? `${bpsToPercentText(value)}%` : '–';
    case 'rupees':
      return typeof value === 'number' ? money(value) : '–';
    case 'days':
      return typeof value === 'number' ? `${value} day${value === 1 ? '' : 's'}` : '–';
    case 'minutes':
      return typeof value === 'number' ? `${value} min` : '–';
    case 'count':
      return typeof value === 'number' ? String(value) : '–';
    case 'date':
    case 'optionalDate':
      return typeof value === 'string' ? value : '–';
    case 'dayList':
      return Array.isArray(value) ? (value.length === 0 ? 'none' : `${value.join(', ')} days before`) : '–';
  }
}

// ---------------------------------------------------------------------------
// What a save sends, and what the history shows
// ---------------------------------------------------------------------------

/**
 * The top-level settings that differ between `before` and `after` (a group is sent whole, as the server's patch
 * takes it). Plain data only.
 */
export function settingsPatch(before: RewardSettings, after: RewardSettings): Partial<RewardSettings> {
  const patch: Record<string, unknown> = {};
  for (const key of Object.keys(after) as SettingKey[]) {
    if (JSON.stringify(after[key]) !== JSON.stringify(before[key])) patch[key] = after[key];
  }
  return patch as Partial<RewardSettings>;
}

/** True when this patch switches rewards on (the form asks first). */
export function turnsRewardsOn(before: RewardSettings, patch: Partial<RewardSettings>): boolean {
  return before.rewardsEnabled === false && patch.rewardsEnabled === true;
}

/** One saved change of a top-level setting as lines of words: "Cheesy Star level cashback: 6% → 7%". */
export function describeChange(key: string, from: unknown, to: unknown): string[] {
  const fields = ALL_FIELDS.filter((f) => f.path[0] === key);
  if (fields.length === 0) return [`${key}: ${JSON.stringify(from ?? null)} → ${JSON.stringify(to ?? null)}`];
  const lines: string[] = [];
  for (const f of fields) {
    const a = valueAt(from, f.path, 1);
    const b = valueAt(to, f.path, 1);
    if (JSON.stringify(a) === JSON.stringify(b)) continue;
    lines.push(`${f.label}: ${formatValue(f, a)} → ${formatValue(f, b)}`);
  }
  return lines;
}

// ---------------------------------------------------------------------------
// Other words
// ---------------------------------------------------------------------------

/**
 * The levels in words: the shop's menu names, so customers learn the menu (owner, Dec 2026). Keys stay cheddar, gouda
 * and parmesan in code, the database and the API; only the words change. Drawn at view time, so old history lines
 * show the new names too.
 */
export const LEVEL_WORD: Record<string, string> = { cheddar: 'Crispy Signature', gouda: 'Cheesy Star', parmesan: 'Crown Crust' };

/** The rewards server's sentences that still name the old levels (rewards-shared settings.ts), in the menu's words. */
const OLD_LEVEL_SENTENCES: ReadonlyArray<readonly [string, string]> = [
  ['Parmesan needs more orders than Gouda', 'Crown Crust needs more orders than Cheesy Star'],
];

/** A rewards server message for the owner, with the levels in the menu's words (LEVEL_WORD). */
export function levelWords(message: string): string {
  let out = message;
  for (const [old, now] of OLD_LEVEL_SENTENCES) out = out.split(old).join(now);
  return out;
}

/** What the owner did in the admin (rw_admin_log actions). */
export const ACTION_WORD: Record<string, string> = {
  queue_approve: 'Approved a held reward',
  queue_block: 'Blocked a held reward',
  queue_undo: 'Undid a decision on a held reward',
  staff_on: 'Marked a customer as staff',
  staff_off: 'Took the staff mark off a customer',
  customer_delete: 'Deleted a customer',
  item_cost_set: 'Set a food cost',
  item_cost_clear: 'Cleared a food cost',
};

/**
 * Who made a change, in words: a dashboard login's name ('dash:<login id>'), the setup of the rewards tables
 * ('system:0001_rewards'), the app's own owner screen ('app:<customer id>'), or the server itself.
 */
export function actorWord(actor: string | null, names: ReadonlyMap<string, string>): string {
  if (actor === null) return 'Nobody yet';
  if (actor.startsWith('dash:')) return names.get(actor.slice(5).toLowerCase()) ?? 'A removed dashboard login';
  if (actor === 'system:0001_rewards') return 'Setup (every reward off)';
  if (actor.startsWith('app:')) return 'The app’s owner screen';
  return 'The rewards server';
}
