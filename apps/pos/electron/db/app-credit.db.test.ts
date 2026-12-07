/**
 * Cheese Cash on the bill (migration 0058; the rewards app's phase 2): an app
 * order carries the Cheese Cash the customer spent in the app, the website
 * took it off AFTER tax, and the till bills it as its own flat line,
 * "Cheese Cash (app)". On a real database built from every migration,
 * through the real repositories:
 *  - the import puts the credit on the order once (setOrderAppCredit), with
 *    its sync row and audit row, never more than the bill, only on a website
 *    order still open and unpaid; 0 writes nothing;
 *  - Pay takes the bill less the credit, and the till writes the credit's own
 *    payment row ('app_credit') so the payments add up to the whole bill;
 *    the drawer's expected cash never counts it;
 *  - with a card rate the rest is settled at its rate on the reduced bill;
 *  - Served at the counter and Pay before pick-up take the same amount;
 *  - a refund gives the money back; the credit is reversed (its own negative
 *    row, no drawer) when the order ends refunded; a credit-only order is
 *    refunded in full;
 *  - edits below the credit, a Free order, and changing the credit row's
 *    method are refused, in plain words;
 *  - the FBR invoice is the whole bill and the receipt prints the line;
 *  - an order without credit reads and pays exactly as before.
 *
 * node's own `node:sqlite` stands in for better-sqlite3 (built for Electron
 * here); skipped where it is missing. Every name and amount is made up.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PaymentMethod, WebOrder } from '@cheeseoclock/shared-types';
import { mapOrderToFbrPayload, type FbrSellerInfo } from '@cheeseoclock/fbr-core';
import { escPosToText, renderReceipt } from '@cheeseoclock/printer-core';
import { CASHIER, DatabaseSync, MANAGER, openCostingShop, openMigrated } from './costing-shop.fixture.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
vi.mock('electron-log/main', () => ({ default: { info: () => {}, warn: () => {}, error: () => {} } }));
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => '', getVersion: () => '0.0.0-test' },
  dialog: {},
  safeStorage: { isEncryptionAvailable: () => false },
  Notification: class {
    static isSupported() {
      return false;
    }
  },
}));
// The website import's side effects: no printer, no FBR, no alert window here.
vi.mock('../services/print-spooler.js', () => ({ printSpooler: new Proxy({}, { get: () => () => undefined }) }));
vi.mock('../services/fbr-worker.js', () => ({ fbrWorker: { kick: () => {}, resetAdapter: () => {} } }));
vi.mock('../services/order-alerts-hub.js', () => ({ orderAlerts: { orderReceived: () => {}, importFailed: () => {} } }));

const SELLER: FbrSellerInfo = { sellerNTNCNIC: '0000000', sellerBusinessName: 'Test Shop', sellerProvince: 'Sindh', sellerAddress: 'Test Road' };

const repos = async () => ({
  ...(await import('./repositories/order-repo.js')),
  ...(await import('./repositories/shift-repo.js')),
  ...(await import('./repositories/tax-category-repo.js')),
  ...(await import('./repositories/category-repo.js')),
  ...(await import('./repositories/menu-item-repo.js')),
  ...(await import('./repositories/payment-method-repo.js')),
});

type Leg = { method: PaymentMethod; amountCents: number; tenderedCents?: number | null };

async function till() {
  const db = openMigrated();
  const shop = await openCostingShop(db);
  const r = await repos();
  // A plain 15% plate, and one at 15% in cash / 8% by card (0052).
  const plain = r.createTaxCategory(db, { name: 'Test plain 15%', rateBps: 1_500 }, MANAGER);
  const sst = r.createTaxCategory(db, { name: 'Test SST', rateBps: 1_500, digitalRateBps: 800 }, MANAGER);
  const cat = r.createCategory(db, { name: 'Test App Credit', displayOrder: 9, colorHex: '#123456' }, MANAGER);
  const plate = r.createMenuItem(db, { categoryId: cat.id, name: 'Test Plate', basePriceCents: 100_000, taxCategoryId: plain.id }, MANAGER).id;
  const cardPlate = r.createMenuItem(db, { categoryId: cat.id, name: 'Test Card Plate', basePriceCents: 100_000, taxCategoryId: sst.id }, MANAGER).id;
  const shift = r.openShift(db, { openingCashCents: 0 }, MANAGER);
  /** A website order as the bridge makes it: the lines, then the Cheese Cash (Rs 1,150 a plate). */
  const web = (creditCents: number, menuItemId = plate, quantity = 1, mode: 'takeaway' | 'delivery' = 'takeaway') => {
    const o = r.createOrder(db, { mode, source: 'web' }, CASHIER);
    r.addOrderItem(db, { orderId: o.id, menuItemId, quantity, modifierIds: [], notes: null }, CASHIER);
    const set = r.setOrderAppCredit(db, o.id, creditCents, CASHIER);
    return { id: o.id, set };
  };
  const counter = (menuItemId = plate) => {
    const o = r.createOrder(db, { mode: 'takeaway' }, CASHIER);
    r.addOrderItem(db, { orderId: o.id, menuItemId, quantity: 1, modifierIds: [], notes: null }, CASHIER);
    return o.id;
  };
  const row = (id: string) =>
    db
      .prepare(`SELECT total_cents AS total, tax_cents AS tax, app_credit_cents AS credit, status, paid_at AS paidAt FROM orders WHERE id = ?`)
      .get(id) as { total: number; tax: number; credit: number; status: string; paidAt: string | null };
  const legs = (id: string) =>
    db
      .prepare(`SELECT method, amount_cents AS amount, shift_id AS shiftId FROM payments WHERE order_id = ? AND deleted_at IS NULL ORDER BY created_at, rowid`)
      .all(id) as Array<{ method: string; amount: number; shiftId: string | null }>;
  const sum = (id: string) => legs(id).reduce((s, l) => s + l.amount, 0);
  const drawer = (id: string) =>
    db.prepare(`SELECT kind, amount_cents AS amount FROM drawer_opens WHERE order_id = ?`).all(id) as Array<Record<string, unknown>>;
  const tender = (id: string, payments: Leg[]) =>
    r.tenderOrder(db, { orderId: id, payments: payments.map((p) => ({ tenderedCents: p.method === 'cash' ? p.amountCents : null, ...p })) }, CASHIER);
  /** A website delivery with Cheese Cash: one plate and the shop's Rs 100 delivery charge, sent to the kitchen. */
  const delivery = (creditCents: number) => {
    const o = r.createOrder(db, { mode: 'delivery', source: 'web' }, CASHIER);
    r.addOrderItem(db, { orderId: o.id, menuItemId: plate, quantity: 1, modifierIds: [], notes: null }, CASHIER);
    r.addOrderItem(db, { orderId: o.id, menuItemId: shop.item.delivery, quantity: 1, modifierIds: [], notes: null }, CASHIER);
    r.setOrderAppCredit(db, o.id, creditCents, CASHIER);
    r.sendOrderToKitchen(db, o.id, CASHIER);
    const total = r.findOrder(db, o.id)!.totalCents;
    return { id: o.id, total, due: total - creditCents };
  };
  const expectedCash = () => r.getShiftSummary(db, shift.id).expectedCashCents;
  return { db, r, plate, cardPlate, shift, web, counter, row, legs, sum, drawer, tender, delivery, expectedCash };
}
type Till = Awaited<ReturnType<typeof till>>;

let t: Till;
beforeEach(async () => {
  if (!DatabaseSync) return;
  t = await till();
});

describe.skipIf(!DatabaseSync)('migration 0058', () => {
  it('adds orders.app_credit_cents (0 on every order) and lets payments carry app_credit, with every index kept', () => {
    const id = t.counter();
    expect(t.row(id).credit).toBe(0);
    const methodCheck = (t.db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'payments'`).get() as { sql: string }).sql;
    expect(methodCheck).toContain("'app_credit'");
    const indexes = (t.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'payments'`).all() as Array<{ name: string }>).map(
      (i) => i.name,
    );
    expect(indexes).toEqual(expect.arrayContaining(['idx_payments_order', 'idx_payments_method_paid', 'idx_payments_shift', 'idx_payments_updated']));
    expect(() => t.db.prepare(`UPDATE orders SET app_credit_cents = -1 WHERE id = ?`).run(id)).toThrow();
  });
});

describe.skipIf(!DatabaseSync)('the bridge reads the Cheese Cash off the website order', () => {
  /** A pick-up order for one Test Plate (Rs 1,150 with its tax) as the website sends it: its total is the bill less the credit. */
  const webOrder = (webId: string, appCreditCents: unknown): WebOrder =>
    ({
      id: webId,
      status: 'new',
      customerName: 'Web Customer',
      customerPhone: '03111234567',
      addressLine: 'Collect from the shop',
      area: null,
      notes: null,
      fulfilment: 'pickup',
      items: [{ posItemId: t.plate, name: 'Test Plate', quantity: 1, unitPriceCents: 100_000, modifiers: [], notes: null }],
      subtotalCents: 100_000,
      discountCents: 0,
      taxCents: 15_000,
      totalCents: 115_000 - (typeof appCreditCents === 'number' ? appCreditCents : 0),
      paymentMethod: 'cod',
      createdAt: new Date().toISOString(),
      posOrderId: null,
      posOrderNumber: null,
      ...(appCreditCents === undefined ? {} : { appCreditCents }),
    }) as WebOrder;
  const importIt = async (web: WebOrder): Promise<string> => {
    const { webOrdersBridge } = await import('../services/web-orders-bridge.js');
    const bridge = webOrdersBridge as unknown as {
      db: unknown;
      deviceId: string;
      systemUserId: string | null;
      api: (...a: unknown[]) => Promise<Response>;
      importOne: (cfg: unknown, web: WebOrder) => Promise<void>;
    };
    bridge.db = t.db;
    bridge.deviceId = CASHIER.deviceId;
    bridge.systemUserId = null;
    bridge.api = async () => new Response(JSON.stringify({ ok: true, data: { acked: true } }), { status: 200 });
    await bridge.importOne({}, web);
    const imported = t.db.prepare(`SELECT pos_order_id, status FROM web_order_imports WHERE web_order_id = ?`).get(web.id) as
      | { pos_order_id: string; status: string }
      | undefined;
    expect(imported?.status).toBe('imported');
    return imported!.pos_order_id;
  };

  it('puts the credit on the order as it is imported; the customer pays the website total', async () => {
    const id = await importIt(webOrder('web-credit-1', 20_000));
    expect(t.row(id)).toMatchObject({ total: 115_000, credit: 20_000, status: 'sent_to_kitchen' });
  });

  it('paisa are taken exactly (Rs 99.50 drawn from the wallet comes off the bill)', async () => {
    const id = await importIt(webOrder('web-credit-paisa', 9_950));
    expect(t.row(id)).toMatchObject({ total: 115_000, credit: 9_950 });
  });

  it('absent, negative or not a number: imported without credit, the whole bill to pay', async () => {
    for (const [webId, credit] of [
      ['web-credit-none', undefined],
      ['web-credit-fraction', 1_050.5],
      ['web-credit-negative', -500],
      ['web-credit-text', '200'],
    ] as const) {
      const id = await importIt(webOrder(webId, credit));
      expect(t.row(id)).toMatchObject({ total: 115_000, credit: 0 });
    }
  });
});

describe.skipIf(!DatabaseSync)('the import puts the Cheese Cash on the order (setOrderAppCredit)', () => {
  it('stores it once, with the order sync row and an app_credit audit row', () => {
    const o = t.web(20_000);
    expect(o.set).toEqual({ appCreditCents: 20_000, clamped: false });
    expect(t.row(o.id)).toMatchObject({ total: 115_000, credit: 20_000 });
    expect(t.r.findOrder(t.db, o.id)).toMatchObject({ totalCents: 115_000, appCreditCents: 20_000 });
    const image = t.db
      .prepare(`SELECT payload_json FROM sync_queue WHERE entity_type = 'orders' AND entity_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`)
      .get(o.id) as { payload_json: string };
    expect(JSON.parse(image.payload_json)).toMatchObject({ appCreditCents: 20_000 });
    const audit = t.db.prepare(`SELECT after_json FROM audit_log WHERE entity_id = ? AND action = 'app_credit'`).all(o.id) as Array<{ after_json: string }>;
    expect(audit).toHaveLength(1);
  });

  it('never more than the bill: the whole bill is taken off and it says so', () => {
    const o = t.web(200_000);
    expect(o.set).toEqual({ appCreditCents: 115_000, clamped: true });
    expect(t.row(o.id).credit).toBe(115_000);
  });

  it('0 writes nothing; a counter order and a paid order are refused', () => {
    const o = t.web(0);
    expect(o.set).toEqual({ appCreditCents: 0, clamped: false });
    expect(t.r.findOrder(t.db, o.id)).not.toHaveProperty('appCreditCents');
    expect(t.db.prepare(`SELECT 1 FROM audit_log WHERE entity_id = ? AND action = 'app_credit'`).get(o.id)).toBeUndefined();
    expect(() => t.r.setOrderAppCredit(t.db, t.counter(), 5_000, CASHIER)).toThrow('goes only on a website order');
    t.tender(o.id, [{ method: 'cash', amountCents: 115_000 }]);
    expect(() => t.r.setOrderAppCredit(t.db, o.id, 5_000, CASHIER)).toThrow();
    expect(() => t.r.setOrderAppCredit(t.db, o.id, 12.5, CASHIER)).toThrow('whole paisa');
  });
});

describe.skipIf(!DatabaseSync)('Pay takes the bill less the Cheese Cash', () => {
  it('all cash: the rest in cash, the credit its own row, the payments add up to the whole bill; the drawer counts the cash only', () => {
    const o = t.web(20_000);
    expect(() => t.tender(o.id, [{ method: 'cash', amountCents: 115_000 }])).toThrow('must equal what is left to pay (Rs 950');
    expect(t.legs(o.id)).toEqual([]);
    const paid = t.tender(o.id, [{ method: 'cash', amountCents: 95_000 }]);
    expect(paid).toMatchObject({ totalCents: 115_000, taxCents: 15_000 });
    expect(t.legs(o.id).map(({ method, amount }) => ({ method, amount }))).toEqual([
      { method: 'app_credit', amount: 20_000 },
      { method: 'cash', amount: 95_000 },
    ]);
    expect(t.legs(o.id).every((l) => l.shiftId === t.shift.id)).toBe(true);
    expect(t.sum(o.id)).toBe(115_000);
    expect(t.row(o.id)).toMatchObject({ total: 115_000, tax: 15_000, credit: 20_000 });
    expect(t.drawer(o.id)).toEqual([{ kind: 'sale', amount: 95_000 }]);
    const summary = t.r.getShiftSummary(t.db, t.shift.id);
    expect(summary.expectedCashCents).toBe(95_000);
    expect(summary.byMethod.find((m) => m.method === 'app_credit')).toMatchObject({ salesCents: 20_000 });
    // The credit's row travels and is audited like every payment.
    const credit = t.legs(o.id)[0]!;
    expect(credit).toBeDefined();
    const pay = t.db
      .prepare(`SELECT payload_json FROM sync_queue WHERE entity_type = 'payments' AND payload_json LIKE '%app_credit%'`)
      .all() as Array<{ payload_json: string }>;
    expect(pay.map((p) => JSON.parse(p.payload_json))).toEqual([expect.objectContaining({ orderId: o.id, method: 'app_credit', amountCents: 20_000 })]);
  });

  it('the credit covering the whole bill leaves nothing to pay: no legs, the credit row settles it', () => {
    const o = t.web(115_000);
    expect(() => t.tender(o.id, [{ method: 'cash', amountCents: 100 }])).toThrow();
    t.tender(o.id, []);
    expect(t.legs(o.id).map(({ method, amount }) => ({ method, amount }))).toEqual([{ method: 'app_credit', amount: 115_000 }]);
    expect(t.row(o.id).paidAt).not.toBeNull();
    expect(t.drawer(o.id)).toEqual([]);
  });

  it('with a card rate the rest all by card is the bill by card less the credit; the whole bill at the card rate, FBR the same', () => {
    // Rs 1,150 in cash, Rs 1,080 by card; Rs 115 of credit off whichever: Rs 965 by card.
    const o = t.web(11_500, t.cardPlate);
    expect(() => t.tender(o.id, [{ method: 'card', amountCents: 108_000 }])).toThrow();
    expect(() => t.tender(o.id, [{ method: 'card', amountCents: 97_200 }])).toThrow();
    const paid = t.tender(o.id, [{ method: 'card', amountCents: 96_500 }]);
    expect(paid).toMatchObject({ totalCents: 108_000, taxCents: 8_000, digitalNetCents: 100_000, digitalTaxCents: 8_000 });
    expect(t.legs(o.id).map(({ method, amount }) => ({ method, amount }))).toEqual([
      { method: 'app_credit', amount: 11_500 },
      { method: 'card', amount: 96_500 },
    ]);
    expect(t.sum(o.id)).toBe(t.row(o.id).total);
    // The FBR invoice is the bill as stored: every line at the card rate.
    const fbr = mapOrderToFbrPayload(t.r.getOrderSnapshot(t.db, o.id)!, SELLER);
    expect(fbr.items.reduce((s, i) => s + Math.round(i.totalValues * 100), 0)).toBe(108_000);
    expect(fbr.items.reduce((s, i) => s + Math.round(i.salesTaxApplicable * 100), 0)).toBe(8_000);
    // Part cash, part card: the credit with the cash part, at the cash rates; the payments still add up to the bill.
    const m = t.web(11_500, t.cardPlate);
    const mixed = t.tender(m.id, [
      { method: 'card', amountCents: 48_250 },
      { method: 'cash', amountCents: 51_750 },
    ]);
    expect(t.sum(m.id)).toBe(mixed.totalCents);
    expect(mixed.taxCents).toBe(mixed.totalCents - 100_000);
    // All cash on the same bill: the total less the credit to the paisa.
    const c = t.web(11_500, t.cardPlate);
    expect(t.tender(c.id, [{ method: 'cash', amountCents: 103_500 }])).toMatchObject({ totalCents: 115_000, taxCents: 15_000 });
  });

  it('Served at the counter and Pay before pick-up take the bill less the credit', () => {
    const a = t.web(20_000);
    t.r.sendOrderToKitchen(t.db, a.id, CASHIER);
    t.db.prepare(`UPDATE orders SET status = 'ready' WHERE id = ?`).run(a.id);
    expect(() => t.r.markOrderServed(t.db, { orderId: a.id, payment: { method: 'cash', amountCents: 115_000 } }, CASHIER)).toThrow();
    t.r.markOrderServed(t.db, { orderId: a.id, payment: { method: 'cash', amountCents: 95_000 } }, CASHIER);
    expect(t.legs(a.id).map((l) => l.method).sort()).toEqual(['app_credit', 'cash']);
    expect(t.sum(a.id)).toBe(115_000);

    const b = t.web(20_000);
    t.r.sendOrderToKitchen(t.db, b.id, CASHIER);
    t.r.payBeforePickup(t.db, { orderId: b.id, payment: { method: 'cash', amountCents: 95_000 } }, CASHIER);
    expect(t.sum(b.id)).toBe(115_000);
    expect(t.legs(b.id).filter((l) => l.method === 'app_credit')).toHaveLength(1);
  });

  it('an order without credit pays its total exactly as before', () => {
    const o = t.counter();
    t.tender(o, [{ method: 'cash', amountCents: 115_000 }]);
    expect(t.legs(o).map(({ method, amount }) => ({ method, amount }))).toEqual([{ method: 'cash', amount: 115_000 }]);
    expect(t.r.findOrder(t.db, o)).not.toHaveProperty('appCreditCents');
  });
});

describe.skipIf(!DatabaseSync)('a delivery with Cheese Cash: the rider collects the bill less it', () => {
  it('Delivered + Pay (the shop’s rider): cash on delivery is the bill less the credit; the drawer counts that cash only', () => {
    const d = t.delivery(20_000);
    t.r.markOrderReady(t.db, d.id, CASHIER);
    expect(() => t.r.markOrderDelivered(t.db, { orderId: d.id, payment: { method: 'cash', amountCents: d.total } }, CASHIER)).toThrow();
    t.r.markOrderDelivered(t.db, { orderId: d.id, payment: { method: 'cash', amountCents: d.due } }, CASHIER);
    expect(t.legs(d.id).map(({ method, amount }) => ({ method, amount })).sort((a, b) => a.method.localeCompare(b.method))).toEqual([
      { method: 'app_credit', amount: 20_000 },
      { method: 'cash', amount: d.due },
    ]);
    expect(t.sum(d.id)).toBe(t.row(d.id).total);
    expect(t.expectedCash()).toBe(d.due);
  });

  it('an outside rider paying at the door in cash: he keeps the charge, hands in the rest of the amount due', () => {
    const d = t.delivery(20_000);
    const out = t.r.sendOutOrder(t.db, d.id, CASHIER);
    const keep = out.riderKeepsCents!;
    expect(keep).toBe(10_000);
    expect(() =>
      t.r.markOrderDelivered(t.db, { orderId: d.id, payment: { method: 'cash', amountCents: d.total }, riderKeepsCents: keep }, CASHIER),
    ).toThrow();
    t.r.markOrderDelivered(t.db, { orderId: d.id, payment: { method: 'cash', amountCents: d.due }, riderKeepsCents: keep }, CASHIER);
    expect(t.sum(d.id)).toBe(t.row(d.id).total);
    expect(t.legs(d.id).filter((l) => l.method === 'app_credit').map((l) => l.amount)).toEqual([20_000]);
    expect(t.drawer(d.id)).toEqual([{ kind: 'sale', amount: d.due - keep }]);
    expect(t.expectedCash()).toBe(d.due - keep);
  });

  it('an outside rider paying by wallet: the wallet is the amount due less his keep; no drawer cash', () => {
    const d = t.delivery(20_000);
    const keep = t.r.sendOutOrder(t.db, d.id, CASHIER).riderKeepsCents!;
    t.r.markOrderDelivered(t.db, { orderId: d.id, payment: { method: 'jazzcash', amountCents: d.due }, riderKeepsCents: keep }, CASHIER);
    expect(t.sum(d.id)).toBe(t.row(d.id).total);
    expect(t.legs(d.id).find((l) => l.method === 'jazzcash')?.amount).toBe(d.due - keep);
    expect(t.expectedCash()).toBe(0);
  });

  it('Rider paid while out, and Send out + Paid now: the amount due less his keep, the credit its own row', () => {
    const a = t.delivery(20_000);
    const keep = t.r.sendOutOrder(t.db, a.id, CASHIER).riderKeepsCents!;
    t.r.takeRiderPayment(t.db, { orderId: a.id, method: 'cash', riderKeepsCents: keep }, CASHIER);
    expect(t.sum(a.id)).toBe(t.row(a.id).total);
    expect(t.legs(a.id).filter((l) => l.method === 'app_credit')).toHaveLength(1);
    expect(t.drawer(a.id)).toEqual([{ kind: 'sale', amount: a.due - keep }]);

    const b = t.delivery(20_000);
    const keepB = 10_000; // the Rs 100 delivery charge, as Send out freezes it
    t.r.sendOutRiderPaid(t.db, { orderId: b.id, method: 'cash', riderKeepsCents: keepB }, CASHIER);
    expect(t.sum(b.id)).toBe(t.row(b.id).total);
    expect(t.drawer(b.id).filter((d) => d.kind === 'sale')).toEqual([{ kind: 'sale', amount: b.due - keepB }]);
    expect(t.expectedCash()).toBe(a.due - keep + b.due - keepB);
  });

  it('the rider never keeps more than the amount due (credit covering all but the charge)', () => {
    const d = t.delivery(0);
    const credit = d.total - 5_000;
    const o = t.delivery(credit);
    expect(t.r.sendOutOrder(t.db, o.id, CASHIER).riderKeepsCents).toBe(5_000);
  });
});

describe.skipIf(!DatabaseSync)('refunds give the money back and the credit back to the app', () => {
  const refund = (id: string, extra: { amountCents?: number; method?: PaymentMethod } = {}) =>
    t.r.refundOrder(t.db, { orderId: id, reason: 'Test refund', approverUserId: MANAGER.userId, ...extra }, CASHIER);

  it('in full: the cash back from the drawer, the credit reversed by its own row, no drawer for it', () => {
    const o = t.web(20_000);
    t.tender(o.id, [{ method: 'cash', amountCents: 95_000 }]);
    refund(o.id);
    expect(t.row(o.id).status).toBe('refunded');
    expect(t.legs(o.id).filter((l) => l.amount < 0).map(({ method, amount }) => ({ method, amount })).sort((a, b) => a.method.localeCompare(b.method))).toEqual([
      { method: 'app_credit', amount: -20_000 },
      { method: 'cash', amount: -95_000 },
    ]);
    expect(t.sum(o.id)).toBe(0);
    expect(t.drawer(o.id).filter((d) => d.kind === 'refund')).toEqual([{ kind: 'refund', amount: -95_000 }]);
    expect(t.r.getShiftSummary(t.db, t.shift.id).expectedCashCents).toBe(0);
  });

  it('in part: never more than the money; the rest of the money ends it refunded and reverses the credit', () => {
    const o = t.web(20_000);
    t.tender(o.id, [{ method: 'cash', amountCents: 95_000 }]);
    expect(() => refund(o.id, { amountCents: 100_000, method: 'cash' })).toThrow('goes back to the app, not in cash');
    refund(o.id, { amountCents: 45_000, method: 'cash' });
    expect(t.row(o.id).status).not.toBe('refunded');
    expect(t.legs(o.id).filter((l) => l.method === 'app_credit').map((l) => l.amount)).toEqual([20_000]);
    refund(o.id, { amountCents: 50_000, method: 'cash' });
    expect(t.row(o.id).status).toBe('refunded');
    expect(t.legs(o.id).filter((l) => l.method === 'app_credit').map((l) => l.amount)).toEqual([20_000, -20_000]);
    expect(t.sum(o.id)).toBe(0);
  });

  it('an order paid all by Cheese Cash is refunded in full (no drawer); a part refund is refused', () => {
    const o = t.web(115_000);
    t.tender(o.id, []);
    expect(() => refund(o.id, { amountCents: 10_000, method: 'cash' })).toThrow('refund it in full');
    refund(o.id);
    expect(t.row(o.id).status).toBe('refunded');
    expect(t.sum(o.id)).toBe(0);
    expect(t.drawer(o.id)).toEqual([]);
  });

  it('a screen never refunds or pays by app_credit itself', () => {
    const o = t.web(20_000);
    expect(() => t.tender(o.id, [{ method: 'app_credit' as PaymentMethod, amountCents: 95_000 }])).toThrow(t.r.APP_CREDIT_NOT_A_WAY);
    t.tender(o.id, [{ method: 'cash', amountCents: 95_000 }]);
    expect(() => refund(o.id, { amountCents: 10_000, method: 'app_credit' as PaymentMethod })).toThrow();
  });
});

describe.skipIf(!DatabaseSync)('what an order with Cheese Cash refuses', () => {
  it('an edit that takes the bill below the credit, in plain words; the order is untouched', () => {
    const o = t.web(150_000, t.plate, 2);
    expect(t.row(o.id)).toMatchObject({ total: 230_000, credit: 150_000 });
    const item = t.r.getOrderSnapshot(t.db, o.id)!.items[0]!;
    expect(() => t.r.updateOrderItemQuantity(t.db, o.id, item.id, 1, CASHIER)).toThrow("the bill can't go below that");
    expect(t.row(o.id)).toMatchObject({ total: 230_000, credit: 150_000 });
  });

  it('a Free order, and changing how the credit row was paid', () => {
    const o = t.web(20_000);
    expect(() => t.r.completeFreeOrder(t.db, o.id, CASHIER)).toThrow();
    t.tender(o.id, [{ method: 'cash', amountCents: 95_000 }]);
    const creditRow = t.db.prepare(`SELECT id FROM payments WHERE order_id = ? AND method = 'app_credit'`).get(o.id) as { id: string };
    expect(() => t.r.changePaymentMethod(t.db, { orderId: o.id, paymentId: creditRow.id, method: 'card' }, CASHIER)).toThrow(
      t.r.PAYMENT_METHOD_APP_CREDIT,
    );
  });

  it('a cancel before payment writes no payment at all', () => {
    const o = t.web(20_000);
    t.r.voidOrder(t.db, { orderId: o.id, reason: 'Test cancel', approverUserId: MANAGER.userId }, CASHIER);
    expect(t.row(o.id).status).toBe('void');
    expect(t.legs(o.id)).toEqual([]);
  });
});

describe.skipIf(!DatabaseSync)('the papers', () => {
  it('the FBR invoice is the whole bill; the receipt prints the Cheese Cash line and what was paid', () => {
    const o = t.web(20_000);
    t.tender(o.id, [{ method: 'cash', amountCents: 95_000 }]);
    const snap = t.r.getOrderSnapshot(t.db, o.id)!;
    const fbr = mapOrderToFbrPayload(snap, SELLER);
    expect(fbr.items.reduce((s, i) => s + Math.round(i.totalValues * 100), 0)).toBe(115_000);
    const text = escPosToText(renderReceipt(snap, { branding: { storeName: 'Test Shop' } }));
    expect(text).toContain('Cheese Cash (app)');
    expect(text).toMatch(/Cheese Cash \(app\)[^\n]*200/);
  });
});
