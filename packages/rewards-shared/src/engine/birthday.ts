// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
/**
 * The birthday gift: Cheese Cash paid by the nightly job on the customer's birthday (day and month only, never a year).
 * Pure rules: the server and the app's mock pass in what they read from the database.
 */

import type { BirthdayGift } from '../contract/me';
import type { RewardSettings } from '../settings';
import { addDays, dayKey, karachiDaysBetween, karachiParts, karachiTime, parseDayKey } from '../time';
import type { LotState, NewLedgerEntry } from './wallet';

// OWNER-CHECK: rules (2026-12-08). Constants, not settings: fewer owner knobs.
/** The birthday must be saved this many days before the window starts (a change restarts the wait). */
export const BIRTHDAY_NOTICE_DAYS = 7;
/** Delivered, not-cancelled app orders needed before the birthday. */
export const BIRTHDAY_MIN_ORDERS = 1;
/** One gift per phone in any 365 days, counted between window start dates. */
export const BIRTHDAY_GAP_DAYS = 365;
/** The most days each month can have: 29 Feb is a real birthday (paid on 28 Feb in a common year). */
export const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

export interface Birthday {
  day: number;
  /** 1-12 */
  month: number;
}

/** A day the month can have (29 Feb allowed). */
export function isValidBirthday(b: Birthday): boolean {
  if (!Number.isInteger(b.day) || !Number.isInteger(b.month) || b.month < 1 || b.month > 12) return false;
  return b.day >= 1 && b.day <= (DAYS_IN_MONTH[b.month - 1] ?? 0);
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** The Karachi date (YYYY-MM-DD) the birthday falls on in `year` (29 Feb -> 28 Feb in a common year). */
export function birthdayIn(b: Birthday, year: number): string {
  const day = b.month === 2 && b.day === 29 && !isLeapYear(year) ? 28 : b.day;
  return dayKey(karachiTime(year, b.month, day));
}

export interface BirthdayWindow {
  /** The birthday's Karachi date: the gift's key ("birthday:<phone_hash>:<startsOn>") and `refs.birthdayOn`. */
  startsOn: string;
  /** Karachi midnight starting the birthday. */
  startsAt: Date;
  /** 03:00 after the last night, so orders from the last night (the shop closes at 1 AM) are covered. */
  expiresAt: Date;
}

interface OpenWindow extends BirthdayWindow {
  /** Midnight after the last day: from here the gift is no longer paid (a catch-up would be gone before the shop opens). */
  closesAt: Date;
}

function windowIn(b: Birthday, year: number, validDays: number): OpenWindow {
  const startsOn = birthdayIn(b, year);
  const { month, day } = parseDayKey(startsOn);
  return {
    startsOn,
    startsAt: karachiTime(year, month, day),
    expiresAt: karachiTime(year, month, day + validDays, 3),
    closesAt: karachiTime(year, month, day + validDays),
  };
}

function holds(w: OpenWindow, now: Date): boolean {
  return w.startsAt.getTime() <= now.getTime() && now.getTime() < w.closesAt.getTime();
}

function publicWindow(w: OpenWindow): BirthdayWindow {
  return { startsOn: w.startsOn, startsAt: w.startsAt, expiresAt: w.expiresAt };
}

/**
 * The window holding `now`: this year's, or last year's in early January. A window is paid on its days 1 to
 * `validDays` (Karachi dates; a night the job missed is caught up later in the window), so the 02:00 run on day
 * `validDays + 1` finds none. Null when outside every window.
 */
export function birthdayWindow(b: Birthday, now: Date, validDays: number): BirthdayWindow | null {
  const year = karachiParts(now).year;
  for (const y of [year, year - 1]) {
    const w = windowIn(b, y, validDays);
    if (holds(w, now)) return publicWindow(w);
  }
  return null;
}

export type BirthdayCheck =
  | { give: true; window: BirthdayWindow }
  | { give: false; reason: 'off' | 'none' | 'staff' | 'outside' | 'too_new' | 'too_soon' | 'no_order' };

/** True when the birthday was saved too late for the window (less than BIRTHDAY_NOTICE_DAYS before it starts). */
function savedTooLate(setAt: Date, w: BirthdayWindow): boolean {
  return setAt.getTime() > addDays(w.startsAt, -BIRTHDAY_NOTICE_DAYS).getTime();
}

/** True when a gift on this phone started less than BIRTHDAY_GAP_DAYS before the window (deleted accounts included). */
function giftTooRecent(lastGiftOn: string | null, w: BirthdayWindow): boolean {
  return lastGiftOn !== null && karachiDaysBetween(lastGiftOn, w.startsOn) < BIRTHDAY_GAP_DAYS;
}

/**
 * Whether tonight's nightly job pays this customer's birthday gift. `lastGiftOn` is the newest `refs.birthdayOn` of a
 * birthday grant on any account with this phone. `deliveredOrdersBefore` is asked last, and only when everything else
 * holds, so most customers cost no order query.
 */
export async function birthdayGiftCheck(a: {
  birthday: Birthday | null;
  setAt: Date | null;
  lastGiftOn: string | null;
  isStaff: boolean;
  deliveredOrdersBefore: (startsAt: Date) => Promise<number> | number;
  now: Date;
  settings: RewardSettings;
}): Promise<BirthdayCheck> {
  const s = a.settings;
  // A gift of nothing is off too: it would only write an empty row. So is a gift while Spend is off: it could not be
  // spent before it ends. A night caught up once Spend is back on pays the same window, with the same end date.
  if (!s.rewardsEnabled || !s.spendEnabled || !s.birthdayEnabled || s.birthdayCreditCents <= 0) {
    return { give: false, reason: 'off' };
  }
  if (a.birthday === null || a.setAt === null || !isValidBirthday(a.birthday)) return { give: false, reason: 'none' };
  if (a.isStaff) return { give: false, reason: 'staff' };
  const window = birthdayWindow(a.birthday, a.now, s.birthdayValidDays);
  if (window === null) return { give: false, reason: 'outside' };
  if (savedTooLate(a.setAt, window)) return { give: false, reason: 'too_new' };
  if (giftTooRecent(a.lastGiftOn, window)) return { give: false, reason: 'too_soon' };
  if ((await a.deliveredOrdersBefore(window.startsAt)) < BIRTHDAY_MIN_ORDERS) return { give: false, reason: 'no_order' };
  return { give: true, window };
}

/** The gift row: cashback bucket, spendable at once, ending at the window's own `expiresAt` (not the 90-day activity end). */
export function birthdayGrant(w: BirthdayWindow, now: Date, settings: RewardSettings): NewLedgerEntry {
  return {
    kind: 'grant',
    bucket: 'cashback',
    amountCents: settings.birthdayCreditCents,
    lotId: null,
    createdAt: now,
    availableAt: now,
    expiresAt: w.expiresAt,
    refs: { reason: 'birthday', birthdayOn: w.startsOn },
  };
}

/**
 * GET me's `birthdayGift`: the newest birthday lot still available with something left, or null. One helper so the
 * server and the app's mock show the same gift.
 */
export function birthdayGiftOf(lots: readonly LotState[]): BirthdayGift | null {
  let newest: LotState | null = null;
  for (const l of lots) {
    if (l.refs.reason !== 'birthday' || l.status !== 'available' || l.remainingCents <= 0 || l.expiresAt === null) continue;
    if (newest === null || l.createdAt.getTime() > newest.createdAt.getTime()) newest = l;
  }
  if (newest === null || newest.expiresAt === null) return null;
  return {
    // Every gift row carries it; the night it was paid is the same date unless it was a catch-up.
    startsOn: newest.refs.birthdayOn ?? dayKey(newest.createdAt),
    remainingCents: newest.remainingCents,
    expiresAt: newest.expiresAt.toISOString(),
  };
}

/**
 * Start date (YYYY-MM-DD) of the next window this birthday can still be paid for: not ended, saved
 * BIRTHDAY_NOTICE_DAYS+ before it, BIRTHDAY_GAP_DAYS+ after `lastGiftOn`. Orders are not checked (the app shows that
 * separately). The window holding `now` counts when it is still open. The app passes `setAt: now` for a date being
 * picked, so a birthday 7 or fewer days away shows next year's date.
 */
export function nextGiftOn(b: Birthday, a: { setAt: Date; lastGiftOn: string | null; now: Date; validDays: number }): string {
  const from = karachiParts(a.now).year - 1;
  // `last` is 2+ years after now, setAt and lastGiftOn, so its window meets every rule: the loop always returns.
  const last = Math.max(from + 1, karachiParts(a.setAt).year, a.lastGiftOn === null ? from : parseDayKey(a.lastGiftOn).year) + 2;
  for (let y = from; y <= last; y += 1) {
    const w = windowIn(b, y, a.validDays);
    if (w.closesAt.getTime() <= a.now.getTime()) continue;
    if (savedTooLate(a.setAt, w) || giftTooRecent(a.lastGiftOn, w)) continue;
    return w.startsOn;
  }
  throw new RangeError('No birthday window found');
}
