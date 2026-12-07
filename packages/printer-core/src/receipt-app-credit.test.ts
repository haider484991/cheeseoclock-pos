/**
 * Cheese Cash on the bill, on paper (0058; the rewards app's phase 2): an app
 * order that spent Cheese Cash keeps its whole TOTAL (and its tax), the credit
 * prints as its own line under it, "Cheese Cash (app)", and what the customer
 * pays is the total less it. The credit's own payment row is that line, never
 * money taken. An order without it prints byte for byte as before.
 *
 * Times are Pakistan wall-clock instants (papers print Pakistan time). Every
 * name, number and amount is made up.
 */
import { describe, expect, it } from 'vitest';
import type { Cents, OrderNumber, OrderSnapshot, UUID } from '@cheeseoclock/shared-types';
import { decodeEscPos } from './escpos-decode.js';
import { renderReceipt, type ReceiptBranding } from './receipt-renderer.js';

const id = (s: string) => s as UUID;
const cents = (n: number) => n as Cents;
/** Pakistan wall-clock time (UTC+5) on 7 Dec 2026. */
const iso = (h: number, m: number) => new Date(Date.UTC(2026, 11, 7, h - 5, m)).toISOString();
const branding: ReceiptBranding = { storeName: 'Test Shop' };
const rows = (bytes: Uint8Array) => decodeEscPos(bytes).map((r) => r.text);

type Payment = OrderSnapshot['payments'][number];

/** A website pick-up order: Rs 1,000 of food at 15% (Rs 1,150), Rs 200 of it paid by Cheese Cash in the app. */
function appOrder(creditCents: number | undefined): OrderSnapshot {
  return {
    order: {
      id: id('o1'),
      orderNumber: '20261207-0042' as OrderNumber,
      mode: 'takeaway',
      status: 'ready',
      tableId: null,
      customerId: id('c1'),
      cashierId: id('u1'),
      shiftId: id('s1'),
      source: 'web',
      notes: null,
      subtotalCents: cents(100_000),
      discountCents: cents(0),
      taxCents: cents(15_000),
      totalCents: cents(115_000),
      ...(creditCents === undefined ? {} : { appCreditCents: cents(creditCents) }),
      createdAt: iso(19, 30),
      sentAt: iso(19, 31),
      paidAt: null,
      voidedAt: null,
      voidedBy: null,
      voidReason: null,
      assignedRiderId: null,
      dispatchedAt: null,
      deliveredAt: null,
    },
    items: [
      {
        id: id('i1'),
        orderId: id('o1'),
        menuItemId: id('m1'),
        comboId: null,
        parentOrderItemId: null,
        quantity: 1,
        unitPriceCents: cents(100_000),
        lineTotalCents: cents(100_000),
        taxCategoryId: id('t1'),
        notes: null,
        kitchenStatus: 'ready',
        menuItemName: 'Test Plate',
        categoryName: 'Test Food',
        prepStation: 'kitchen',
        taxRateBps: 1500,
        modifiers: [],
      },
    ],
    discounts: [],
    payments: [],
    cashierName: 'Test Cashier',
    tableLabel: null,
    customerName: 'Test Customer',
    customerPhone: '0300 0000001',
    deliveryAddress: null,
    rider: null,
  };
}

function pay(method: Payment['method'], amount: number, n: number): Payment {
  return {
    id: id(`p${n}`),
    orderId: id('o1'),
    method,
    amountCents: cents(amount),
    tenderedCents: method === 'cash' ? cents(amount) : null,
    referenceNo: null,
    receivedByUserId: id('u1'),
    paidAt: iso(20, 0),
  };
}

/** Paid at pick-up: the credit's own row (the till's) and Rs 950 in cash. */
function paid(s: OrderSnapshot): OrderSnapshot {
  s.order.status = 'paid';
  s.order.paidAt = iso(20, 0);
  s.payments = [pay('app_credit', 20_000, 1), pay('cash', 95_000, 2)];
  return s;
}

describe('Cheese Cash (app) on the paper (0058)', () => {
  it('the unpaid bill keeps its whole TOTAL, prints the credit under it, and asks for the rest', () => {
    const text = rows(renderReceipt(appOrder(20_000), { branding }));
    const total = text.findIndex((r) => /^TOTAL\b/.test(r.trim()));
    const credit = text.findIndex((r) => r.includes('Cheese Cash (app)'));
    expect(total).toBeGreaterThanOrEqual(0);
    expect(text[total]).toContain('1,150');
    expect(credit).toBeGreaterThan(total);
    expect(text[credit]).toMatch(/- 200/);
    // What is still owed: the total less the credit.
    expect(text.slice(credit + 1).some((r) => r.includes('950'))).toBe(true);
    expect(text.filter((r) => r.includes('Cheese Cash (app)'))).toHaveLength(1);
  });

  it('the receipt shows the cash taken, never the credit as money taken', () => {
    const text = rows(renderReceipt(paid(appOrder(20_000)), { branding }));
    expect(text.filter((r) => r.includes('Cheese Cash (app)'))).toHaveLength(1);
    expect(text.some((r) => /^Cash\b/.test(r.trim()) && r.includes('950'))).toBe(true);
    expect(text.some((r) => r.includes('1,150'))).toBe(true);
  });

  it('a credit of the whole bill leaves nothing to pay', () => {
    const s = appOrder(115_000);
    s.order.status = 'paid';
    s.order.paidAt = iso(20, 0);
    s.payments = [pay('app_credit', 115_000, 1)];
    const text = rows(renderReceipt(s, { branding }));
    expect(text.find((r) => r.includes('Cheese Cash (app)'))).toMatch(/- 1,150/);
  });

  it('an order without credit (absent or 0) prints byte for byte as before', () => {
    const before = renderReceipt(appOrder(undefined), { branding });
    expect(Array.from(renderReceipt(appOrder(0), { branding }))).toEqual(Array.from(before));
    expect(rows(before).some((r) => r.includes('Cheese Cash'))).toBe(false);
  });
});

describe('Cheese Cash (app) given back, and a delivery bill with it (0058)', () => {
  /** Refunded in full: Rs 950 cash back over the counter, the Rs 200 credit reversed (no money). */
  function refunded(): OrderSnapshot {
    const s = paid(appOrder(20_000));
    s.order.status = 'refunded';
    s.payments.push({ ...pay('cash', -95_000, 3), tenderedCents: null, paidAt: iso(20, 30) });
    s.payments.push({ ...pay('app_credit', -20_000, 4), paidAt: iso(20, 30) });
    return s;
  }

  it('the receipt counts money only as returned; the credit goes back to the app on its own line', () => {
    const text = rows(renderReceipt(refunded(), { branding }));
    expect(text.some((r) => /Rs 950(.00)? returned/.test(r))).toBe(true);
    expect(text.some((r) => /1,150(.00)? returned/.test(r))).toBe(false);
    expect(text.find((r) => r.includes('back to the app'))).toMatch(/200/);
    expect(text.find((r) => r.trim().startsWith('NET PAID'))).toMatch(/0.00/);
  });

  it('the refund slip: the customer received the money only, the credit back to the app', () => {
    const refund = {
      refundedAt: new Date(iso(20, 30)),
      rows: [
        { method: 'cash', amountCents: 95_000 },
        { method: 'app_credit', amountCents: 20_000 },
      ],
      reason: 'Test refund',
      refundedByName: 'Test Cashier',
      approvedByName: 'Test Manager',
      totalRefundedCents: 115_000,
    };
    const text = rows(renderReceipt(refunded(), { branding, document: 'refund', refund, copy: 'shop' }));
    expect(text.some((r) => /Rs 950(.00)? RETURNED/.test(r))).toBe(true);
    expect(text.some((r) => /Customer received Rs 950/.test(r))).toBe(true);
    expect(text.some((r) => /Customer received Rs 1,150/.test(r))).toBe(false);
    expect(text.find((r) => r.includes('back to the app'))).toMatch(/200/);
  });

  it('a delivery bill: the whole bill in plain size, the credit, then CUSTOMER PAYS the rest', () => {
    const s = appOrder(20_000);
    s.order.mode = 'delivery';
    s.order.subtotalCents = cents(110_000);
    s.order.taxCents = cents(15_000);
    s.order.totalCents = cents(125_000);
    s.items.push({
      ...s.items[0]!,
      id: id('i2'),
      menuItemId: id('m2'),
      unitPriceCents: cents(10_000),
      lineTotalCents: cents(10_000),
      menuItemName: 'Delivery Charge',
      taxRateBps: 0,
    });
    const text = rows(renderReceipt(s, { branding }));
    const bill = text.findIndex((r) => r.trim().startsWith('BILL TOTAL'));
    const credit = text.findIndex((r) => r.includes('Cheese Cash (app)'));
    const pays = text.findIndex((r) => r.trim().startsWith('CUSTOMER PAYS'));
    expect(text[bill]).toContain('1,250');
    expect(credit).toBeGreaterThan(bill);
    expect(pays).toBeGreaterThan(credit);
    expect(text[pays]).toContain('1,050');
    // Without credit the delivery bill is as before: CUSTOMER PAYS the whole bill, no BILL TOTAL line.
    const plain = { ...s, order: { ...s.order } };
    delete (plain.order as { appCreditCents?: unknown }).appCreditCents;
    const before = rows(renderReceipt(plain, { branding }));
    expect(before.some((r) => r.trim().startsWith('BILL TOTAL'))).toBe(false);
    expect(before.find((r) => r.trim().startsWith('CUSTOMER PAYS'))).toContain('1,250');
  });
});
