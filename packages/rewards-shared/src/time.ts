// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
/**
 * Asia/Karachi time: UTC+5 all year (no daylight saving), so plain offset maths is exact.
 * Nothing here reads the clock: every function takes `now` (or a date) as a parameter.
 */

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;
export const KARACHI_OFFSET_MS = 5 * HOUR_MS;

/** Shop hours: 1 PM to 1 AM, Karachi time. */
export const SHOP_OPEN_HOUR = 13;
export const SHOP_CLOSE_HOUR = 1;
/** The spin's dinner drop starts at 5 PM. */
export const DINNER_DROP_HOUR = 17;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

export interface KarachiParts {
  year: number;
  /** 1-12 */
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** 0 = Sunday */
  weekday: number;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

export function karachiParts(at: Date): KarachiParts {
  const shifted = new Date(at.getTime() + KARACHI_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds(),
    weekday: shifted.getUTCDay(),
  };
}

/** The instant of a Karachi wall-clock time. Month is 1-12; out-of-range parts roll over. */
export function karachiTime(year: number, month: number, day: number, hour = 0, minute = 0): Date {
  return new Date(Date.UTC(year, month - 1, day, hour, minute) - KARACHI_OFFSET_MS);
}

/** "2026-12-05" */
export function dayKey(at: Date): string {
  const p = karachiParts(at);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}`;
}

/** "2026-12" */
export function monthKey(at: Date): string {
  const p = karachiParts(at);
  return `${p.year}-${pad2(p.month)}`;
}

/** The month before a "YYYY-MM" key. */
export function previousMonthKey(key: string): string {
  const [y, m] = key.split('-').map(Number);
  if (y === undefined || m === undefined || !Number.isInteger(y) || !Number.isInteger(m)) {
    throw new RangeError(`Bad month key: ${key}`);
  }
  return m === 1 ? `${y - 1}-12` : `${y}-${pad2(m - 1)}`;
}

export function addDays(at: Date, days: number): Date {
  return new Date(at.getTime() + days * DAY_MS);
}

export function addMinutes(at: Date, minutes: number): Date {
  return new Date(at.getTime() + minutes * MINUTE_MS);
}

/** Karachi midnight that starts `at`'s day. */
export function startOfKarachiDay(at: Date): Date {
  const p = karachiParts(at);
  return karachiTime(p.year, p.month, p.day);
}

/** The first instant of `at`'s Karachi month. */
export function startOfKarachiMonth(at: Date): Date {
  const p = karachiParts(at);
  return karachiTime(p.year, p.month, 1);
}

/** Open from 13:00 to 00:59:59 Karachi time. */
export function isShopOpen(now: Date): boolean {
  const { hour } = karachiParts(now);
  return hour >= SHOP_OPEN_HOUR || hour < SHOP_CLOSE_HOUR;
}

/**
 * The spin day a moment belongs to: 13:00 to 01:00 the next morning carries the key of the day it started.
 * Before 13:00 (from 01:00) the spin is closed: null.
 */
export function spinDayKey(now: Date): string | null {
  const { hour } = karachiParts(now);
  if (hour >= SHOP_OPEN_HOUR) return dayKey(now);
  if (hour < SHOP_CLOSE_HOUR) return dayKey(addDays(now, -1));
  return null;
}

/** 01:00 at the end of the current shop night (tonight's prizes end then). Null while closed. */
export function nightEndsAt(now: Date): Date | null {
  const key = spinDayKey(now);
  if (key === null) return null;
  const [y, m, d] = key.split('-').map(Number) as [number, number, number];
  return karachiTime(y, m, d + 1, SHOP_CLOSE_HOUR);
}

/** The next 13:00 opening at or after `now` (now itself when open). */
export function nextOpeningAt(now: Date): Date {
  if (isShopOpen(now)) return now;
  const p = karachiParts(now);
  return karachiTime(p.year, p.month, p.day, SHOP_OPEN_HOUR);
}

/** "2 Dec" in Karachi time. */
export function formatDayMonth(at: Date): string {
  const p = karachiParts(at);
  return `${p.day} ${MONTHS[p.month - 1] ?? ''}`;
}

/** "9:52 PM" in Karachi time. */
export function formatClock(at: Date): string {
  const p = karachiParts(at);
  const suffix = p.hour < 12 ? 'AM' : 'PM';
  const hour12 = p.hour % 12 === 0 ? 12 : p.hour % 12;
  return `${hour12}:${pad2(p.minute)} ${suffix}`;
}

/** Whole minutes from `now` until `at`, rounded up, never below 0. */
export function minutesUntil(at: Date, now: Date): number {
  const ms = at.getTime() - now.getTime();
  return ms <= 0 ? 0 : Math.ceil(ms / MINUTE_MS);
}
