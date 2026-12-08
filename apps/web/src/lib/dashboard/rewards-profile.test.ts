/**
 * What app customers tell the shop about themselves, as the dashboard shows it (onboarding spec 3.4): the work
 * answers only as counts on one line, the birthday and work read only in the customer finder, and the birthday
 * gifts' cost on its own line inside the Cashback budget.
 */
import { PROFESSIONS, type ProfessionCounts } from '@cheeseoclock/rewards-shared';
import { describe, expect, it } from 'vitest';
import { PROFESSION_WORD, birthdayBudget, birthdayWords, customerBirthday, customerWork, workLine } from './rewards-profile';

describe('work: counts only, every choice in words', () => {
  it('has words for every choice the app offers, in the app’s order', () => {
    expect(Object.keys(PROFESSION_WORD)).toEqual([...PROFESSIONS]);
    expect(Object.values(PROFESSION_WORD)).toEqual(['Student', 'Job', 'Business', 'Freelance', 'Homemaker', 'Other']);
  });

  it('one line: each choice, then those who never answered', () => {
    const counts: ProfessionCounts = { student: 12, job: 30, business: 8, freelance: 3, homemaker: 5, other: 2, notAnswered: 140 };
    expect(workLine(counts)).toBe('Work: Student 12 · Job 30 · Business 8 · Freelance 3 · Homemaker 5 · Other 2 · Not answered 140');
    expect(workLine({ ...counts, notAnswered: 1204 })).toMatch(/Not answered 1,204$/);
  });

  it('the finder’s Work row: the answer, or a dash', () => {
    expect(customerWork('homemaker')).toBe('Homemaker');
    expect(customerWork(null)).toBe('–');
    expect(customerWork(undefined)).toBe('–');
  });
});

describe('birthday: day and month only, read only', () => {
  it('a birthday in words, 29 Feb included', () => {
    expect(birthdayWords({ day: 14, month: 8 })).toBe('14 Aug');
    expect(birthdayWords({ day: 29, month: 2 })).toBe('29 Feb');
    expect(birthdayWords({ day: 1, month: 1 })).toBe('1 Jan');
  });

  it('the finder’s Birthday row: the date, the next gift with its year, and an order it still waits for', () => {
    expect(customerBirthday({ day: 14, month: 8 }, { on: '2027-08-14', needsOrder: false })).toBe('14 Aug · next gift 14 Aug 2027');
    expect(customerBirthday({ day: 14, month: 8 }, { on: '2027-08-14', needsOrder: true })).toBe(
      '14 Aug · next gift 14 Aug 2027 · needs an order first',
    );
    // The gift is off: the server sends no next gift.
    expect(customerBirthday({ day: 14, month: 8 }, null)).toBe('14 Aug');
    expect(customerBirthday(null, null)).toBe('–');
    expect(customerBirthday(undefined, undefined)).toBe('–');
  });

  it('the overview’s line: their cost and how many, inside Cashback', () => {
    expect(birthdayBudget({ givenCents: 400_000, count: 20 })).toBe('Rs 4,000 · 20 people (part of Cashback)');
    expect(birthdayBudget({ givenCents: 20_000, count: 1 })).toBe('Rs 200 · 1 person (part of Cashback)');
    expect(birthdayBudget({ givenCents: 0, count: 0 })).toBe('Rs 0 · 0 people (part of Cashback)');
  });
});
