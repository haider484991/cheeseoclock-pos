import type { AdminCustomer } from '@cheeseoclock/rewards-server';
import type { Birthday, BirthdayNext, Profession, ProfessionCounts } from '@cheeseoclock/rewards-shared';
import { count, moneyWhole } from './format';
import { dayKeyWords } from './rewards-form';

/**
 * The dashboard's words for what app customers tell the shop about themselves (onboarding spec 3.4, 8 Dec 2026):
 * their birthday (day and month only, never a year) and the kind of work they do. Read only: the owner can answer a
 * customer's WhatsApp question about their gift, and sees the work answers only as counts, because no offer is ever
 * picked per customer. Types only from the rewards packages, so the customer finder (a client component) can use it
 * without pulling them into the browser.
 */

/**
 * STUB until WP-B's B1 sync (packages/rewards-server admin.ts): AdminCustomer gains `birthday`, `birthdayNext` and
 * `profession`. They are optional here so the finder shows nothing for them until the synced server sends them.
 * Once it does, this is the same type as AdminCustomer and can be replaced by it.
 */
export type FinderCustomer = AdminCustomer & {
  birthday?: Birthday | null;
  birthdayNext?: BirthdayNext | null;
  profession?: Profession | null;
};

/** The app's "What do you do?" choices in its own order. A Record, so a new choice can't be left without words. */
// OWNER-CHECK: new 2026-12-08
export const PROFESSION_WORD: Record<Profession, string> = {
  student: 'Student',
  job: 'Job',
  business: 'Business',
  freelance: 'Freelance',
  homemaker: 'Homemaker',
  other: 'Other',
};

/** A birthday as "14 Aug". Drawn in a leap year, so 29 Feb stays 29 Feb. */
export function birthdayWords(b: Birthday): string {
  const d = new Date(Date.UTC(2000, b.month - 1, b.day));
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(d);
}

/**
 * The finder's Birthday row: "14 Aug · next gift 14 Aug 2027", and what the gift still waits for. Just the date while
 * the gift is off (the server sends no next gift then); "–" when none is saved.
 */
export function customerBirthday(birthday: Birthday | null | undefined, next: BirthdayNext | null | undefined): string {
  if (!birthday) return '–';
  const day = birthdayWords(birthday);
  if (!next) return day;
  // OWNER-CHECK: new 2026-12-08
  return `${day} · next gift ${dayKeyWords(next.on, true)}${next.needsOrder ? ' · needs an order first' : ''}`;
}

/** The finder's Work row: the answer in words, or "–" for no answer. */
export function customerWork(profession: Profession | null | undefined): string {
  return profession ? PROFESSION_WORD[profession] : '–';
}

/**
 * The customers page's one work line, live and non-staff accounts only (the server counts them):
 * "Work: Student 12 · Job 30 · Business 8 · Freelance 3 · Homemaker 5 · Other 2 · Not answered 140".
 */
export function workLine(counts: ProfessionCounts): string {
  const parts = (Object.keys(PROFESSION_WORD) as Profession[]).map((p) => `${PROFESSION_WORD[p]} ${count(counts[p])}`);
  // OWNER-CHECK: new 2026-12-08
  return `Work: ${[...parts, `Not answered ${count(counts.notAnswered)}`].join(' · ')}`;
}

/**
 * The overview's birthday budget line: the amount given this month, then "20 people (part of Cashback)". Birthday
 * gifts count inside the Cashback budget (they have no budget of their own); this shows their cost apart.
 */
export function birthdayBudget(b: { givenCents: number; count: number }): string {
  // OWNER-CHECK: new 2026-12-08
  return `${moneyWhole(b.givenCents)} · ${count(b.count)} ${b.count === 1 ? 'person' : 'people'} (part of Cashback)`;
}
