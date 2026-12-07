import { describe, expect, it } from 'vitest';
import {
  APP_CREDIT_LABEL,
  amountDueOf,
  appCreditOf,
  creditReducedQuote,
  dueByMethod,
  isAppCreditMethod,
} from './app-credit.js';
import type { MethodQuote } from './settle-legs.js';

// Rs 1,000 of food at 15% in cash, 8% by card: Rs 1,150 in cash, Rs 1,080 by card.
const RATED: MethodQuote = { totalCents: 115_000, digitalTotalCents: 108_000, methodTotalsCents: null, netCents: 100_000 };
const PLAIN: MethodQuote = { totalCents: 115_000, digitalTotalCents: null, methodTotalsCents: null, netCents: 100_000 };

describe('the Cheese Cash on an order (0058)', () => {
  it('reads whole paisa above 0, else 0 (every order without it)', () => {
    expect(appCreditOf({ appCreditCents: 20_000 })).toBe(20_000);
    expect(appCreditOf({})).toBe(0);
    expect(appCreditOf(null)).toBe(0);
    expect(appCreditOf({ appCreditCents: null })).toBe(0);
    expect(appCreditOf({ appCreditCents: -5 })).toBe(0);
    expect(appCreditOf({ appCreditCents: 12.5 })).toBe(0);
    expect(appCreditOf({ appCreditCents: '500' })).toBe(0);
  });

  it('leaves the total less it to pay, never below 0', () => {
    expect(amountDueOf({ totalCents: 115_000, appCreditCents: 20_000 })).toBe(95_000);
    expect(amountDueOf({ totalCents: 115_000 })).toBe(115_000);
    expect(amountDueOf({ totalCents: 10_000, appCreditCents: 20_000 })).toBe(0);
  });

  it('is its own way of paying, by its own name', () => {
    expect(isAppCreditMethod('app_credit')).toBe(true);
    expect(isAppCreditMethod('cash')).toBe(false);
    expect(isAppCreditMethod(null)).toBe(false);
    expect(APP_CREDIT_LABEL).toBe('Cheese Cash (app)');
  });
});

describe('the bill left once the credit is taken (creditReducedQuote)', () => {
  it('no credit: the quote itself', () => {
    expect(creditReducedQuote(RATED, 0)).toBe(RATED);
    expect(creditReducedQuote(RATED, -100)).toBe(RATED);
    expect(creditReducedQuote(RATED, 1.5)).toBe(RATED);
    expect(creditReducedQuote({ ...RATED, totalCents: 0 }, 500)).toEqual({ ...RATED, totalCents: 0 });
  });

  it('the amount due goes down by exactly the credit, whichever way the rest is paid', () => {
    const q = creditReducedQuote(RATED, 11_500);
    expect(q).toEqual({ totalCents: 103_500, digitalTotalCents: 96_500, methodTotalsCents: null, netCents: 90_000 });
    expect(dueByMethod(RATED, 11_500, 'cash')).toBe(103_500);
    expect(dueByMethod(RATED, 11_500, 'card')).toBe(96_500);
    expect(dueByMethod(RATED, 11_500, 'foodpanda')).toBe(103_500);
  });

  it('the part before tax goes down by the credit’s share, half up, in whole paisa', () => {
    // 333 × 100,000 / 115,000 = 289.56… → 290.
    const q = creditReducedQuote(RATED, 333);
    expect(q.totalCents).toBe(114_667);
    expect(q.digitalTotalCents).toBe(108_000 - 333);
    expect(q.netCents).toBe(100_000 - 290);
    for (const v of [q.totalCents, q.digitalTotalCents, q.netCents]) expect(Number.isInteger(v)).toBe(true);
  });

  it('each way with a bill of its own goes down by the credit too', () => {
    const q = creditReducedQuote({ ...RATED, methodTotalsCents: { jazzcash: 110_000 } }, 11_500);
    expect(q.methodTotalsCents).toEqual({ jazzcash: 98_500 });
    expect(dueByMethod({ ...RATED, methodTotalsCents: { jazzcash: 110_000 } }, 11_500, 'jazzcash')).toBe(98_500);
  });

  it('a credit above the bill by card leaves nothing to pay by card', () => {
    expect(creditReducedQuote(RATED, 110_000)).toMatchObject({ totalCents: 5_000, digitalTotalCents: 0 });
  });

  it('a credit of the whole bill (or more) leaves nothing to pay any way', () => {
    for (const credit of [115_000, 200_000]) {
      const q = creditReducedQuote(RATED, credit);
      expect(q).toMatchObject({ totalCents: 0, digitalTotalCents: 0, netCents: 0 });
    }
  });

  it('without a card rate every way pays the total less the credit', () => {
    const q = creditReducedQuote(PLAIN, 20_000);
    expect(q).toMatchObject({ totalCents: 95_000, digitalTotalCents: null });
    expect(dueByMethod(PLAIN, 20_000, 'card')).toBe(95_000);
    expect(dueByMethod(PLAIN, 20_000, 'cash')).toBe(95_000);
  });
});
