/**
 * The rewards app's ShopPolicy on the website's own functions (lib/rewards/shop-policy.ts), against the website itself:
 * the live menu and offers of 5 Dec 2026 (10% off pick-up and delivery, Pizza 20%) on PGlite, each cart priced by the
 * port AND by POST /api/orders with dryRun. The two must be the same bill, line for line, and the bills B1a measured on
 * the live site (2x Classic Crispy Chicken + Fries Large to DHA Phase 6: Rs 2,114.75).
 */
import type { PGlite } from '@electric-sql/pglite';
import type { PriceCartRequest, ShopPricedCart } from '@cheeseoclock/rewards-server';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { heartbeat, LIVE, liveMenu, publishMenu, siteDb } from './__fixtures__/rewards-db';

const db = vi.hoisted(() => ({
  pg: null as unknown as { query: (t: string, v: unknown[]) => Promise<{ rows: unknown[] }> },
  /** Statements sent through sql() so far (the stored menu, the till's heartbeat, the status table's check). */
  queries: 0,
}));
vi.mock('@/lib/db', () => ({
  sql: () => (strings: TemplateStringsArray, ...values: unknown[]) => {
    db.queries += 1;
    return db.pg.query(strings.reduce((acc, s, i) => acc + (i > 0 ? `$${i}` : '') + s, ''), values).then((r) => r.rows);
  },
  pgClient: () => {
    throw new Error('not in these tests');
  },
}));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined, unstable_noStore: () => undefined }));

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const { siteShopPolicy } = await import('./shop-policy');
const orders = await import('@/app/api/orders/route');

const now = () => new Date();
let caller = 0;

/** POST /api/orders with dryRun: the website's own bill for the same cart. */
async function websiteDryRun(request: PriceCartRequest) {
  caller += 1;
  const res = await orders.POST(
    new Request('https://site.test/api/orders', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.9.0.${caller}` },
      body: JSON.stringify({
        dryRun: true,
        fulfilment: request.fulfilment,
        customerName: 'Parity Check',
        customerPhone: `0300 77700${String(caller).padStart(2, '0')}`,
        ...(request.fulfilment === 'delivery' ? { zoneId: request.zoneId, addressLine: 'House 12, Street 4' } : {}),
        items: request.lines.map((l) => ({ posItemId: l.posItemId, quantity: l.qty, modifierIds: l.modifierIds })),
      }),
    }),
  );
  return { status: res.status, json: (await res.json()) as { ok: boolean; error?: string; message?: string; data?: Record<string, unknown> } };
}

async function priced(request: PriceCartRequest): Promise<ShopPricedCart> {
  const result = await siteShopPolicy().priceCart(request, now());
  if (!result.ok) throw new Error(`refused: ${result.refusal.code} ${result.refusal.message}`);
  return result.priced;
}

/** The port's bill is the website's, line for line, and its lines add up. */
async function expectSameBill(request: PriceCartRequest) {
  const port = await priced(request);
  const site = await websiteDryRun(request);
  expect(site.status).toBe(200);
  const data = site.json.data!;
  expect({
    subtotalCents: port.subtotalCents,
    discountCents: port.discountCents,
    taxCents: port.taxCents,
    totalCents: port.totalCents,
  }).toEqual({
    subtotalCents: data['subtotalCents'],
    discountCents: data['discountCents'],
    taxCents: data['taxCents'],
    totalCents: data['totalCents'],
  });
  expect(port.items).toEqual(data['lines']);
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  expect(sum(port.lines.map((l) => l.lineTotalCents)) + port.deliveryFeeCents).toBe(port.subtotalCents);
  expect(sum(port.lines.map((l) => l.discountCents))).toBe(port.discountCents);
  expect(sum(port.lines.map((l) => l.taxCents))).toBeLessThanOrEqual(port.taxCents);
  expect(port.subtotalCents - port.discountCents + port.taxCents).toBe(port.totalCents);
  return port;
}

const line = (posItemId: string, qty = 1, modifierIds: string[] = []) => ({ posItemId, qty, modifierIds });

beforeAll(async () => {
  db.pg = (await siteDb({ rewards: false })) as unknown as typeof db.pg;
});

beforeEach(async () => {
  await publishMenu(db.pg as unknown as PGlite, liveMenu());
  await heartbeat(db.pg as unknown as PGlite);
});

describe('parity with POST /api/orders (the live menu and offers, 5 Dec 2026)', () => {
  it('2x Classic Crispy Chicken + Fries Large to DHA Phase 6: Rs 2,114.75', async () => {
    const port = await expectSameBill({
      fulfilment: 'delivery',
      zoneId: 'dha-6',
      lines: [line(LIVE.classicCrispyChicken, 2), line(LIVE.friesLarge)],
    });
    expect(port).toMatchObject({
      subtotalCents: 205_000,
      discountCents: 18_500,
      taxCents: 24_975,
      deliveryFeeCents: 20_000,
      totalCents: 211_475,
      discountParts: null,
      zone: { id: 'dha-6', name: 'DHA Phase 6' },
    });
    expect(port.items.at(-1)).toMatchObject({ posItemId: LIVE.feeRs200, quantity: 1, unitPriceCents: 20_000 });
    expect(port.lines.map((l) => l.posItemId)).toEqual([LIVE.classicCrispyChicken, LIVE.friesLarge]);
  });

  it('pick-up with choices, the Pizza 20% and a tax-included deal: Rs 8,041', async () => {
    const port = await expectSameBill({
      fulfilment: 'pickup',
      zoneId: null,
      lines: [
        line(LIVE.crownCrustLarge, 1, ['01a0ed81-9cb3-7554-a620-7e8637124aa2']),
        line(LIVE.fajitaLarge, 2, ['01a0ed81-9cc9-7554-a633-faf76ddfef39']),
        line(LIVE.burgerDuo, 1, [
          '01a16cee-863d-722e-b681-9b41fd0cdd57',
          '01a16cee-863e-722e-b681-ca5ddedaddb5',
          '01a16cee-863f-722e-b682-a5723a7be460',
          '01a172f0-1940-7222-a3f8-538370768cd1',
          '01a172f0-1940-7222-a3f8-6b6762233527',
        ]),
      ],
    });
    expect(port).toMatchObject({ subtotalCents: 830_000, discountCents: 106_000, taxCents: 80_100, totalCents: 804_100, zone: null });
    expect(port.discountParts).toEqual([
      { percent: 20, categoryId: LIVE.pizzaCategory },
      { percent: 10, categoryId: null },
    ]);
    // The deal's price includes its tax: Rs 247.83 inside it, none added.
    expect(port.lines.reduce((s, l) => s + l.includedTaxCents, 0)).toBe(24_783);
  });

  it('Korangi (its own Rs 500 charge), a deal and the Pizza 20%: Rs 4,611.50', async () => {
    const port = await expectSameBill({
      fulfilment: 'delivery',
      zoneId: 'korangi',
      lines: [
        line(LIVE.largeAndChilled, 1, ['01a0ed81-9cb5-7554-a621-c8e9668772df', '01a0ed81-9cb9-7554-a625-2eb4c0d7d8c4', '01a16cee-8640-722e-b683-18f0868354fc']),
        line(LIVE.friesRegular, 3),
        line(LIVE.pepperoniMedium),
      ],
    });
    expect(port).toMatchObject({ subtotalCents: 470_000, discountCents: 39_000, taxCents: 30_150, deliveryFeeCents: 50_000, totalCents: 461_150 });
    expect(port.items.at(-1)).toMatchObject({ posItemId: LIVE.feeKorangi, unitPriceCents: 50_000 });
  });

  it('Clifton Block 1 (Rs 250 charge) with choices: Rs 1,202.20', async () => {
    const port = await expectSameBill({
      fulfilment: 'delivery',
      zoneId: 'clifton-1',
      lines: [line(LIVE.nuggets, 1, ['01a0ed81-9cb3-7554-a620-00a6ef414670']), line(LIVE.drinkLitre, 1, ['01a16cee-863b-722e-b680-62db80347cb9'])],
    });
    expect(port).toMatchObject({ subtotalCents: 117_000, discountCents: 9_200, taxCents: 12_420, deliveryFeeCents: 25_000, totalCents: 120_220 });
    expect(port.items.at(-1)).toMatchObject({ posItemId: LIVE.feeRs250 });
  });
});

describe('refusals, as the website refuses', () => {
  it('outside the areas, and an area switched off', async () => {
    const outside = await siteShopPolicy().priceCart({ fulfilment: 'delivery', zoneId: 'saddar', lines: [line(LIVE.friesLarge)] }, now());
    expect(outside).toMatchObject({ ok: false, refusal: { code: 'outside_zone' } });
    const site = await websiteDryRun({ fulfilment: 'delivery', zoneId: 'saddar', lines: [line(LIVE.friesLarge)] });
    expect(site.json).toMatchObject({ error: 'outside_zone', message: (outside as { refusal: { message: string } }).refusal.message });

    const menu = liveMenu();
    const zones = (menu.settings!.zones ?? []).map((z) => (z.id === 'dha-6' ? { ...z, active: false } : z));
    await publishMenu(db.pg as unknown as PGlite, { ...menu, settings: { ...menu.settings!, zones } });
    const paused = await siteShopPolicy().priceCart({ fulfilment: 'delivery', zoneId: 'dha-6', lines: [line(LIVE.friesLarge)] }, now());
    expect(paused).toMatchObject({ ok: false, refusal: { code: 'zone_paused' } });
  });

  it('a closed shop (a heartbeat older than 3 minutes) and its words', async () => {
    await heartbeat(db.pg as unknown as PGlite, { ageMs: 4 * 60_000 });
    const closed = await siteShopPolicy().priceCart({ fulfilment: 'pickup', zoneId: null, lines: [line(LIVE.friesLarge)] }, now());
    expect(closed).toMatchObject({ ok: false, refusal: { code: 'shop_closed' } });
    const site = await websiteDryRun({ fulfilment: 'pickup', zoneId: null, lines: [line(LIVE.friesLarge)] });
    expect(site.json).toMatchObject({ error: 'store_closed', message: (closed as { refusal: { message: string } }).refusal.message });
    const status = await siteShopPolicy().storeStatus(now());
    expect(status).toMatchObject({ accepting: false, pickupAvailable: false, deliveryAvailable: false });
  });

  it('an item gone from the menu, a delivery charge picked by hand, and a required choice missing', async () => {
    const shop = siteShopPolicy();
    expect(await shop.priceCart({ fulfilment: 'pickup', zoneId: null, lines: [line('no-such-item')] }, now())).toMatchObject({
      ok: false,
      refusal: { code: 'item_unavailable', posItemId: 'no-such-item' },
    });
    expect(await shop.priceCart({ fulfilment: 'pickup', zoneId: null, lines: [line(LIVE.feeRs200)] }, now())).toMatchObject({
      ok: false,
      refusal: { code: 'item_unavailable' },
    });
    const noChoice = await shop.priceCart({ fulfilment: 'pickup', zoneId: null, lines: [line(LIVE.burgerDuo)] }, now());
    expect(noChoice).toMatchObject({ ok: false, refusal: { code: 'bad_choice', posItemId: LIVE.burgerDuo } });
    const site = await websiteDryRun({ fulfilment: 'pickup', zoneId: null, lines: [line(LIVE.burgerDuo)] });
    expect(site.json).toMatchObject({ error: 'invalid_modifiers', message: (noChoice as { refusal: { message: string } }).refusal.message });
    expect(await shop.priceCart({ fulfilment: 'pickup', zoneId: null, lines: [line(LIVE.friesLarge, 1, ['not-a-choice'])] }, now())).toMatchObject({
      ok: false,
      refusal: { code: 'bad_choice' },
    });
  });
});

describe('the menu, offers and areas as the website shows them', () => {
  it('sells no delivery charge, and names choices as the item sheet does', async () => {
    const menu = await siteShopPolicy().menu();
    expect(menu).not.toBeNull();
    const ids = menu!.items.map((i) => i.posItemId);
    for (const fee of [LIVE.feeRs200, LIVE.feeRs250, LIVE.feeKorangi]) expect(ids).not.toContain(fee);
    const duo = menu!.items.find((i) => i.posItemId === LIVE.burgerDuo)!;
    expect(duo.noDiscount).toBe(true);
    expect(duo.choiceGroups.length).toBeGreaterThan(0);
    for (const g of duo.choiceGroups) {
      expect(g.label.length).toBeGreaterThan(0);
      for (const o of g.options) expect(o.label).not.toMatch(/^(?:medium|large):/i);
    }
    const fajita = menu!.items.find((i) => i.posItemId === LIVE.fajitaLarge)!;
    expect(fajita.category).toMatchObject({ id: LIVE.pizzaCategory, name: 'Pizza' });
  });

  it('the offers and the areas from the stored block and the heartbeat', async () => {
    const shop = siteShopPolicy();
    expect(await shop.storeStatus(now())).toEqual({
      accepting: true,
      pickupAvailable: true,
      deliveryAvailable: true,
      pickupPercent: 10,
      deliveryPercent: 10,
      pickupCategoryPercents: [{ categoryId: LIVE.pizzaCategory, percent: 20 }],
      deliveryCategoryPercents: [{ categoryId: LIVE.pizzaCategory, percent: 20 }],
      appCreditBilled: false,
    });
    const zones = await shop.deliveryZones();
    expect(zones.minDeliveryOrderCents).toBe(0);
    expect(zones.zones.find((z) => z.id === 'dha-6')).toEqual({
      id: 'dha-6',
      name: 'DHA Phase 6',
      group: 'DHA',
      feeCents: 20_000,
      feeItemId: LIVE.feeRs200,
      paused: false,
    });
    expect(zones.zones.find((z) => z.id === 'korangi')).toMatchObject({ feeCents: 50_000, feeItemId: LIVE.feeKorangi });
    expect(await shop.buy1Get1Rules()).toMatchObject({ on: true });
  });

  it('APP CREDIT: appCreditBilled follows the till that last beat (its word app_credit), and only that', async () => {
    const pg = db.pg as unknown as PGlite;
    await heartbeat(pg, { appCredit: true });
    expect(await siteShopPolicy().storeStatus(now())).toMatchObject({ accepting: true, appCreditBilled: true });
    // Closed (the shop switched off, or a quiet laptop): still the till's word, but nothing can be ordered.
    await heartbeat(pg, { appCredit: true, ageMs: 4 * 60_000 });
    expect(await siteShopPolicy().storeStatus(now())).toMatchObject({ accepting: false, appCreditBilled: true });
    // An older till's beat turns it off at once.
    await heartbeat(pg, { appCredit: false });
    expect(await siteShopPolicy().storeStatus(now())).toMatchObject({ accepting: true, appCreditBilled: false });
  });

  it('POST orders reads the four before its transaction; priceCart inside it then prices from what they loaded, with no read of its own', async () => {
    // packages/rewards-server checkout.ts placeOrder: menu, storeStatus, deliveryZones and buy1Get1Rules on the
    // request's pool before BEGIN, priceCart inside the transaction. A read there would wait on the pool's other
    // connection while the transaction holds its own and the customer's row lock (TX_DEADLINE, 7 Dec 2026).
    const shop = siteShopPolicy();
    await Promise.all([shop.menu(), shop.storeStatus(now()), shop.deliveryZones(), shop.buy1Get1Rules()]);
    const before = db.queries;
    expect(before).toBeGreaterThan(0);
    const result = await shop.priceCart(
      { fulfilment: 'delivery', zoneId: 'dha-6', lines: [line(LIVE.classicCrispyChicken, 2), line(LIVE.friesLarge)] },
      now(),
    );
    expect(result).toMatchObject({ ok: true, priced: { totalCents: 211_475, zone: { id: 'dha-6' } } });
    expect(db.queries - before).toBe(0);
  });

  it('leaves the Buy 1 Get 1 deals off the menu while the owner has them off', async () => {
    const menu = liveMenu();
    await publishMenu(db.pg as unknown as PGlite, {
      ...menu,
      settings: { ...menu.settings!, buy1Get1: { on: false, opensMinute: 12 * 60, closesMinute: 19 * 60, asksSocial: true } },
    });
    const items = (await siteShopPolicy().menu())!.items;
    expect(items.some((i) => i.buy1Get1)).toBe(false);
    expect(await siteShopPolicy().buy1Get1Rules()).toMatchObject({ on: false });
  });
});
