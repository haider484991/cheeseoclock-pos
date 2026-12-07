/**
 * Cheese Cash on the bill (the rewards app's phase 2, migration 0058). A
 * customer spends the Cheese Cash in their app wallet on an app order: the
 * website takes it off the bill AFTER tax — the shop's total with its own
 * tax, less the credit, is what the app charged — and the till bills it as
 * its own flat line, "Cheese Cash (app)":
 *
 *   The order keeps its whole bill (subtotal − discount + tax, as stored);
 *   the credit settles exactly that many rupees of it, whichever way the
 *   rest is paid, as a payment of its own ('app_credit') that the till
 *   writes itself when the order is paid; the customer pays the rest.
 *
 * So the payments still add up to the bill (Reports, refunds, the FBR
 * invoice read the sale as before), the drawer's expected cash never counts
 * it (it is not 'cash'), and every order without credit (0) reads and pays
 * exactly as before.
 *
 * shared-types carries the contract (PaymentMethod 'app_credit',
 * Order.appCreditCents, WebOrder.appCreditCents and readAppCreditCents); the
 * till's sums over it are here.
 */
import { billByMethod, isRatedPaymentMethod, RATED_PAYMENT_METHODS, type MethodTotalsCents } from '@cheeseoclock/shared-types';
import type { MethodQuote } from './settle-legs.js';

/** The payments.method of the credit's settlement (0058). Never chosen on a screen. */
export const APP_CREDIT_METHOD = 'app_credit' as const;
export type AppCreditMethod = typeof APP_CREDIT_METHOD;

/** What the receipt, the screens and Reports call it. */
export const APP_CREDIT_LABEL = 'Cheese Cash (app)';

/** Is a payment row the credit's settlement? */
export function isAppCreditMethod(method: string | null | undefined): method is AppCreditMethod {
  return method === APP_CREDIT_METHOD;
}

/** An order as the till reads it, with its Cheese Cash (orders.app_credit_cents; absent = 0). */
export interface WithAppCredit {
  appCreditCents?: number | null;
}

/** The order's Cheese Cash (app): whole paisa, 0 when it has none (every order but an app order that spent some). */
export function appCreditOf(order: object | null | undefined): number {
  const v = (order as WithAppCredit | null | undefined)?.appCreditCents;
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : 0;
}

/** What the customer still pays: the bill less its Cheese Cash (never below 0). */
export function amountDueOf(order: { totalCents: number } & WithAppCredit): number {
  return Math.max(0, order.totalCents - appCreditOf(order));
}

/** Half up, as Math.round does for a positive number, in whole numbers: round(a × b / d), d > 0. */
function share(a: number, b: number, d: number): number {
  if (d <= 0 || a <= 0 || b <= 0) return 0;
  const n = BigInt(a) * BigInt(b);
  const dd = BigInt(d);
  return Number((2n * n + dd) / (2n * dd));
}

/**
 * The bill the customer still settles once `creditCents` of it is paid by
 * Cheese Cash: the credit is that many rupees off whichever way the rest is
 * paid — each way's bill less the credit (the amount due goes down by exactly
 * the credit, the promise the app made) — and the part before tax goes down
 * by the credit's share of it at the cash rates (the parts of a bill paid
 * part in cash, part by card). All cash then is the total less the credit,
 * all by card the bill by card less the credit, both to the paisa, so Pay's
 * "all by card" settles exactly (and the till settles the whole bill at the
 * card's prices: cardRateSettlement). No credit: the quote itself. A credit
 * of the bill (or more) leaves nothing to pay that way.
 */
export function creditReducedQuote<Q extends MethodQuote>(quote: Q, creditCents: number): Q {
  const total = quote.totalCents;
  if (!(Number.isInteger(creditCents) && creditCents > 0) || !(total > 0)) return quote;
  const credit = Math.min(creditCents, total);
  const less = (bill: number) => Math.max(0, bill - credit);
  let methodTotalsCents: MethodTotalsCents | null | undefined = quote.methodTotalsCents;
  if (quote.methodTotalsCents) {
    const out: MethodTotalsCents = {};
    for (const m of RATED_PAYMENT_METHODS) {
      const v = quote.methodTotalsCents[m];
      if (typeof v === 'number') out[m] = less(v);
    }
    methodTotalsCents = out;
  }
  return {
    ...quote,
    totalCents: total - credit,
    digitalTotalCents: typeof quote.digitalTotalCents === 'number' ? less(quote.digitalTotalCents) : quote.digitalTotalCents,
    methodTotalsCents,
    netCents: Math.max(0, quote.netCents - share(credit, Math.max(0, quote.netCents), total)),
  };
}

/**
 * Is the rest of a bill with Cheese Cash paid all ONE way at a rate of its own
 * (all by card, say: nothing in cash, one card / wallet / bank way, its part
 * taxed at that way's rate)? Then the whole bill is that way's — the credit
 * taken off its price — and the till stores it so: every line at that way's
 * rate, so the stored bill, the receipt and the FBR invoice agree. Any other
 * mix settles the credit with the cash part, at the cash rates.
 */
export function creditPaidOneWay(
  creditCents: number,
  legs: ReadonlyArray<{ method: string; amountCents: number }>,
  split: { cashDueCents: number; digitalNetCents: number },
): boolean {
  if (!(creditCents > 0) || split.cashDueCents !== 0 || !(split.digitalNetCents > 0)) return false;
  const paid = legs.filter((l) => l.amountCents > 0);
  return paid.length > 0 && paid.every((l) => isRatedPaymentMethod(l.method)) && new Set(paid.map((l) => l.method)).size === 1;
}

/** The legs with the credit counted on the one way the rest went (creditPaidOneWay): the whole bill that way. */
export function legsWithCredit<L extends { method: string; amountCents: number }>(legs: ReadonlyArray<L>, creditCents: number): L[] {
  const first = legs.findIndex((l) => l.amountCents > 0 && isRatedPaymentMethod(l.method));
  return legs.map((l, i) => (i === first ? { ...l, amountCents: l.amountCents + creditCents } : l));
}

/** What is still to pay `method` (all of the rest that way) once the credit is taken: the reduced quote's bill that way. */
export function dueByMethod(quote: MethodQuote, creditCents: number, method: string): number {
  return billByMethod(creditReducedQuote(quote, creditCents), isRatedPaymentMethod(method) ? method : 'cash');
}
