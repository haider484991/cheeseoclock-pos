/**
 * lib/pricing lineBreakdown (the rewards app's per-line bill): each line's share of the discount and its tax, worked
 * with priceOrder's own helpers, must add up to priceOrder's totals exactly, for one % and for a category's own part,
 * with value deals, tax-included prices and delivery charges in the cart.
 */
import { describe, expect, it } from 'vitest';
import { lineBreakdown, priceOrder, type PricedLine } from './pricing';

/** A small deterministic generator (mulberry32), so a failure can be reproduced. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

function cart(next: () => number): PricedLine[] {
  const n = 1 + Math.floor(next() * 6);
  const lines: PricedLine[] = [];
  for (let i = 0; i < n; i++) {
    const r = next();
    lines.push({
      lineTotalCents: (1 + Math.floor(next() * 400)) * 50 * (1 + Math.floor(next() * 3)),
      taxRateBps: [0, 500, 1500, 1600][Math.floor(next() * 4)]!,
      ...(r < 0.2 ? { noDiscount: true } : {}),
      categoryId: next() < 0.4 ? 'pizza' : next() < 0.5 ? 'burgers' : null,
      ...(r > 0.8 ? { taxIncluded: true } : {}),
    });
  }
  if (next() < 0.5) lines.push({ lineTotalCents: 20_000, taxRateBps: next() < 0.5 ? 0 : 1600, noDiscount: true });
  return lines;
}

describe('lineBreakdown', () => {
  it('adds up to priceOrder, cart after cart (one %, category parts, deals, tax-included, delivery charges)', () => {
    const next = random(20261205);
    for (let k = 0; k < 2_000; k++) {
      const lines = cart(next);
      const percent = [0, 5, 10, 15, 50][Math.floor(next() * 5)]!;
      const own = next() < 0.5 ? [{ categoryId: 'pizza', percent: 20 }] : [];
      const totals = priceOrder(lines, percent, own);
      const { shares, taxes } = lineBreakdown(lines, percent, own);
      expect(shares).toHaveLength(lines.length);
      expect(sum(shares)).toBe(totals.discountCents);
      expect(sum(taxes.map((t) => t.added))).toBe(totals.taxCents);
      expect(sum(taxes.map((t) => t.included))).toBe(totals.includedTaxCents ?? 0);
      lines.forEach((l, i) => {
        expect(shares[i]).toBeGreaterThanOrEqual(0);
        expect(shares[i]).toBeLessThanOrEqual(l.lineTotalCents);
        if (l.noDiscount) expect(shares[i]).toBe(0);
      });
    }
  });

  it('gives a value deal and the delivery charge no share, and adds no tax on a tax-included price', () => {
    const lines: PricedLine[] = [
      { lineTotalCents: 185_000, taxRateBps: 1500, categoryId: 'burgers' },
      { lineTotalCents: 99_000, taxRateBps: 1500, noDiscount: true, taxIncluded: true },
      { lineTotalCents: 20_000, taxRateBps: 0, noDiscount: true },
    ];
    const { shares, taxes } = lineBreakdown(lines, 10);
    expect(shares).toEqual([18_500, 0, 0]);
    expect(taxes[0]).toEqual({ added: 24_975, included: 0 });
    expect(taxes[1]!.added).toBe(0);
    expect(taxes[1]!.included).toBe(99_000 - Math.round((99_000 * 10_000) / 11_500));
    expect(taxes[2]).toEqual({ added: 0, included: 0 });
  });
});
