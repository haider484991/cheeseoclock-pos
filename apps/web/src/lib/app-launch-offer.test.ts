/**
 * The app launch offer on the website (docs/LAUNCH-OFFER-SPEC.md in cheeseoclock-rewards-app, owner 8 Dec 2026): the
 * till's "App Launch Deals" items are the rewards app's alone. On a real Postgres (PGlite, in memory, db/schema.sql and
 * the rewards migrations) with the live menu of 5 Dec 2026 plus the two launch items as the till would publish them:
 *  - every place the website shows or exports the menu leaves them out: GET /api/menu, the /menu page with its JSON-LD,
 *    the pages' menu facts (home lineup, hero deals, the location gate, prices in the copy), the Meta/WhatsApp catalog
 *    feed, the WhatsApp bot's menu; the rest of the menu is unchanged;
 *  - POST /api/orders refuses them in plain words ('app_only'), a dry run too, and stores nothing; the checkout shows
 *    the words on the cart;
 *  - the app still sees and prices them: the shared ShopPolicy (lib/rewards/shop-policy.ts) keeps them in its menu and
 *    prices a launch line at the till's price, and the rewards server's GET menu and quote, run on that ShopPolicy,
 *    carry them as kind 'launch' with the price coming back as Cheese Cash;
 *  - a guard: every file that reads the published menu is one this test knows about.
 * Every person, phone and id here is made up; secrets are made at run time.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PGlite } from '@electric-sql/pglite';
import { LAUNCH_CATEGORY } from '@cheeseoclock/rewards-shared';
import type { PublishedMenu, PublishedMenuItem } from '@cheeseoclock/shared-types';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { heartbeat, LIVE, liveMenu, publishMenu, siteDb } from './rewards/__fixtures__/rewards-db';

const db = vi.hoisted(() => ({ pg: null as unknown as { query: (t: string, v: unknown[]) => Promise<{ rows: unknown[] }> } }));
vi.mock('@/lib/db', () => ({
  // As the Neon client: a tagged template returning rows (PGlite takes $n params).
  sql: () => (strings: TemplateStringsArray, ...values: unknown[]) =>
    db.pg.query(strings.reduce((acc, s, i) => acc + (i > 0 ? `$${i}` : '') + s, ''), values).then((r) => r.rows),
  pgClient: () => {
    throw new Error('not in these tests');
  },
}));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined, unstable_noStore: () => undefined }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: () => {}, replace: () => {}, refresh: () => {}, back: () => {} }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND');
  },
}));
vi.mock('next/font/google', () => {
  const font = (name: string) => () => ({ className: `font-${name}`, variable: `font-var-${name}`, style: { fontFamily: name } });
  return { Anton: font('anton'), Barlow: font('barlow'), Barlow_Condensed: font('barlow-condensed') };
});

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

// The pages are JSX compiled for React in scope (as Next does it): give the test the same.
const React = await import('react');
(globalThis as { React?: unknown }).React = React;
const { renderServer } = await import('./__fixtures__/render-pages');

const apiMenu = await import('@/app/api/menu/route');
const catalog = await import('@/app/api/meta/catalog/route');
const orders = await import('@/app/api/orders/route');
const layout = await import('@/app/layout');
const home = await import('@/app/page');
const menuPage = await import('@/app/menu/page');
const { publicMenu, withoutAppOnlyItems, withDealsForSale } = await import('./public-menu');
const { catalogRows } = await import('./meta-catalog');
const { heroSlides } = await import('./hero-deals');
const { gateSlides } = await import('./gate-slides');
const { getCopyFacts, getHeroSlides, getHomeView, getMenuFacts } = await import('./site-facts');
const { problemFromServer } = await import('./checkout-validation');
const { siteShopPolicy } = await import('./rewards/shop-policy');
const { adminPatchSettings, handle, NullSmsProvider, pgliteDb, serverConfig } = await import('@cheeseoclock/rewards-server');

// ---------------------------------------------------------------------------
// The launch items, as the till publishes them (spec "Till"): never discounted, price includes tax, one required
// choice at Rs 0; the burger keeps the burgers' cheese add-on at its normal price.
// ---------------------------------------------------------------------------

const LAUNCH = {
  category: '01a1b2c3-0000-7000-8000-00000000c001',
  burger: '01a1b2c3-0000-7000-8000-00000000b001',
  pizza: '01a1b2c3-0000-7000-8000-00000000b002',
  /** A launch-category item named like one with a catalog photo: the feed's photo rule alone would list it. */
  fries: '01a1b2c3-0000-7000-8000-00000000b003',
} as const;
const choiceId = (n: number) => `01a1b2c3-0000-7000-8000-0000000d${String(n).padStart(4, '0')}`;
const BURGER_GROUP = '01a1b2c3-0000-7000-8000-00000000e001';
const PIZZA_GROUP = '01a1b2c3-0000-7000-8000-00000000e002';
/** The burgers' "Add cheese" (Extras · Burgers) on the live menu, priced as there. */
const ADD_CHEESE = '01a0ed81-9cc9-7554-a633-9b112d936f8e';
const LAUNCH_IDS: string[] = [LAUNCH.burger, LAUNCH.pizza, LAUNCH.fries];
const LAUNCH_NAMES = ['Launch Burger', 'Launch Pizza'];

function launchItems(menu: PublishedMenu): PublishedMenuItem[] {
  const burgers = menu.categories.find((c) => c.name === 'Burgers')!.items;
  const extras = burgers[0]!.modifierGroups.find((g) => g.name === 'Extras · Burgers')!;
  const flavours = ['Fajita Pizza', 'Classic Supreme', 'Malai Supreme', 'Chicken Tikka Pizza', 'Chicken Tikka Malai', 'Cheesalious', 'Veggie Lovers', 'Classic Pepperoni'];
  const common = { description: null, taxRateBps: 1500, imageUrl: null, noDiscount: true, taxIncluded: true } as const;
  return [
    {
      ...common,
      posItemId: LAUNCH.burger,
      name: 'Launch Burger',
      basePriceCents: 35_000,
      sortOrder: 1,
      modifierGroups: [
        {
          posGroupId: BURGER_GROUP,
          name: 'Launch: Burger',
          selectionType: 'single',
          minSelect: 1,
          maxSelect: 1,
          isRequired: true,
          sortOrder: 0,
          modifiers: burgers.map((b, i) => ({ posModifierId: choiceId(i + 1), name: b.name, priceDeltaCents: 0, isDefault: false, sortOrder: i })),
        },
        { ...extras, sortOrder: 1 },
      ],
    },
    {
      ...common,
      posItemId: LAUNCH.pizza,
      name: 'Launch Pizza — Medium 9"',
      basePriceCents: 45_000,
      sortOrder: 2,
      modifierGroups: [
        {
          posGroupId: PIZZA_GROUP,
          name: 'Launch: Regular pizza',
          selectionType: 'single',
          minSelect: 1,
          maxSelect: 1,
          isRequired: true,
          sortOrder: 0,
          modifiers: flavours.map((f, i) => ({ posModifierId: choiceId(101 + i), name: `Medium: ${f}`, priceDeltaCents: 0, isDefault: false, sortOrder: i })),
        },
      ],
    },
  ] as PublishedMenuItem[];
}

/** The live menu with the till's "App Launch Deals" category added (and `extra` items in it). */
function withLaunch(menu: PublishedMenu, extra: PublishedMenuItem[] = [], name: string = LAUNCH_CATEGORY): PublishedMenu {
  return {
    ...menu,
    categories: [...menu.categories, { posCategoryId: LAUNCH.category, name, displayOrder: 99, items: [...launchItems(menu), ...extra] }],
  };
}

const friesInLaunch = (menu: PublishedMenu): PublishedMenuItem => {
  const fries = menu.categories.flatMap((c) => c.items).find((i) => i.posItemId === LIVE.friesLarge)!;
  return { ...fries, posItemId: LAUNCH.fries, name: 'Fries', basePriceCents: 10_000 };
};

/** No launch item, by id or name, anywhere in this text (JSON, HTML or CSV). */
function expectNoLaunch(text: string, where: string) {
  for (const id of LAUNCH_IDS) expect(text, `${where}: ${id}`).not.toContain(id);
  for (const name of LAUNCH_NAMES) expect(text, `${where}: ${name}`).not.toContain(name);
  expect(text, `${where}: the category`).not.toContain(LAUNCH_CATEGORY);
  expect(text, `${where}: a launch choice`).not.toContain('Launch: ');
}

let caller = 0;
/** POST /api/orders as the website's checkout sends it. */
async function order(items: Array<{ posItemId: string; quantity: number; modifierIds: string[] }>, dryRun: boolean) {
  caller += 1;
  const res = await orders.POST(
    new Request('https://site.test/api/orders', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.8.0.${caller}` },
      body: JSON.stringify({
        ...(dryRun ? { dryRun: true } : {}),
        fulfilment: 'pickup',
        customerName: 'Launch Check',
        customerPhone: `0300 66600${String(caller).padStart(2, '0')}`,
        items,
      }),
    }),
  );
  return { status: res.status, json: (await res.json()) as { ok: boolean; error?: string; message?: string; data?: Record<string, unknown> } };
}

const pg = () => db.pg as unknown as PGlite;
const now = () => new Date();

beforeAll(async () => {
  db.pg = (await siteDb({ rewards: true })) as unknown as typeof db.pg;
});

beforeEach(async () => {
  // Only whether it is set is read (site-facts, the pages): the database itself is the PGlite above.
  vi.stubEnv('DATABASE_URL', 'pglite-in-memory');
  await publishMenu(pg(), withLaunch(liveMenu()));
  await heartbeat(pg(), { appCredit: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

// ---------------------------------------------------------------------------

describe('withoutAppOnlyItems: the launch category out, the rest as it was', () => {
  it('drops "App Launch Deals" (trimmed, any case) and nothing else; a menu without it is the same object', () => {
    const live = liveMenu();
    expect(withoutAppOnlyItems(live)).toBe(live);
    expect(withoutAppOnlyItems(withLaunch(live))).toEqual(live);
    expect(withoutAppOnlyItems(withLaunch(live, [], '  app launch DEALS '))).toEqual(live);
    // A different category that merely says "Deals" stays.
    const other = withLaunch(live, [], 'Launch Deals');
    expect(withoutAppOnlyItems(other)).toBe(other);
  });
});

describe('hidden everywhere the website shows or exports the menu', () => {
  it('GET /api/menu: no launch category or item, otherwise the live menu’s answer', async () => {
    const res = await apiMenu.GET();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; data: { categories: Array<{ name: string; items: Array<{ posItemId: string }> }> } };
    expectNoLaunch(JSON.stringify(body), 'GET /api/menu');
    // The same answer as with no launch items published at all.
    await publishMenu(pg(), liveMenu());
    const without = (await (await apiMenu.GET()).json()) as typeof body;
    expect(body).toEqual(without);
    expect(body.data.categories.length).toBeGreaterThan(5);
  });

  it('publicMenu (the /menu page’s, its JSON-LD included) has none, while the stored row still does', async () => {
    const stored = withLaunch(liveMenu());
    expect(JSON.stringify(stored)).toContain('Launch Burger');
    expectNoLaunch(JSON.stringify(publicMenu(stored)), 'publicMenu');
  });

  it('the /menu page, the home page and the root layout (hero deals, location gate, JSON-LD) never name one', async () => {
    const page = (el: React.ReactElement) => renderServer(React.createElement(layout.default, { children: el }));
    const menuHtml = await page(React.createElement(menuPage.default as never));
    expect(menuHtml).toContain('Classic Crispy Chicken');
    expect(menuHtml).toContain('application/ld+json');
    expectNoLaunch(menuHtml, '/menu');
    const homeHtml = await page(React.createElement(home.default as never));
    expectNoLaunch(homeHtml, '/');
  });

  it('the pages’ menu facts: lineup, hero deals, gate slides and the copy’s prices leave them out', async () => {
    const facts = await getMenuFacts();
    expect(facts).not.toBeNull();
    expect(facts!.categories.map((c) => c.name)).toEqual(liveMenu().categories.map((c) => c.name));
    expectNoLaunch(JSON.stringify(facts), 'getMenuFacts');
    expectNoLaunch(JSON.stringify(await getHeroSlides()), 'getHeroSlides');
    expectNoLaunch(JSON.stringify(await getHomeView()), 'getHomeView');
    expectNoLaunch(JSON.stringify((await getCopyFacts()).menu), 'getCopyFacts');
    const rules = { on: true, opensMinute: 12 * 60, closesMinute: 19 * 60 };
    expectNoLaunch(JSON.stringify(gateSlides(facts, { buy1Get1: rules })), 'gateSlides');
    // Not vacuous: "App Launch Deals" reads as a deals section, so the home hero WOULD show them unfiltered.
    expect(JSON.stringify(heroSlides(withLaunch(liveMenu()), { buy1Get1: rules }))).toContain('Launch Burger');
  });

  it('the Meta/WhatsApp catalog feed: none, even one named like a photographed item', async () => {
    const menu = withLaunch(liveMenu(), [friesInLaunch(liveMenu())]);
    await publishMenu(pg(), menu);
    // Not vacuous: the photo rule alone would list the launch category's "Fries".
    expect(catalogRows(withDealsForSale(menu, { on: true }), 'Test').map((r) => r.id)).toContain(LAUNCH.fries);
    const res = await catalog.GET();
    expect(res.status).toBe(200);
    const csv = await res.text();
    expect(csv).toContain(LIVE.friesLarge);
    expectNoLaunch(csv, 'catalog feed');
  });

  it('the WhatsApp bot’s menu, the feed and the pages all filter the same one way (withoutAppOnlyItems)', () => {
    const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
    expect(src('./whatsapp-bot-run.ts')).toMatch(/withoutAppOnlyItems\(withDealsForSale\(menuWithoutDrinkBrand\(stored\)/);
    expect(src('../app/api/meta/catalog/route.ts')).toMatch(/withoutAppOnlyItems\(withDealsForSale\(menuWithoutDrinkBrand\(stored\)/);
    expect(src('./site-facts.ts')).toMatch(/withoutAppOnlyItems\(\{ categories: value/);
  });
});

describe('POST /api/orders refuses them, in plain words', () => {
  const burger = { posItemId: LAUNCH.burger, quantity: 1, modifierIds: [choiceId(1)] };
  const fries = { posItemId: LIVE.friesLarge, quantity: 1, modifierIds: [] };

  it('a dry run and a real order with a launch item: 409 app_only, nothing stored; a normal order still goes', async () => {
    const before = (await db.pg.query(`SELECT count(*)::int AS n FROM web_orders`, [])).rows;
    for (const dryRun of [true, false]) {
      const got = await order([fries, burger], dryRun);
      expect([got.status, got.json.error], `dryRun ${dryRun}`).toEqual([409, 'app_only']);
      expect(got.json.message).toBe('Launch Burger is an app-only offer. Remove it to order here.');
    }
    const pizza = await order([{ posItemId: LAUNCH.pizza, quantity: 1, modifierIds: [choiceId(101)] }], true);
    expect(pizza.json).toMatchObject({ ok: false, error: 'app_only', message: 'Launch Pizza — Medium 9" is an app-only offer. Remove it to order here.' });
    // Without its required choice it is still the app-only words, not a choice error.
    expect((await order([{ ...burger, modifierIds: [] }], true)).json.error).toBe('app_only');
    expect((await db.pg.query(`SELECT count(*)::int AS n FROM web_orders`, [])).rows).toEqual(before);

    const ok = await order([fries], false);
    expect(ok.status).toBeLessThan(300);
    expect(ok.json.ok).toBe(true);
    expect((await db.pg.query(`SELECT count(*)::int AS n FROM web_orders`, [])).rows).toEqual([{ n: (before[0] as { n: number }).n + 1 }]);
  });

  it('the checkout shows the words on the cart (the thing to change), with no WhatsApp hand-off', () => {
    const message = 'Launch Burger is an app-only offer. Remove it to order here.';
    expect(problemFromServer({ error: 'app_only', message })).toEqual({ field: 'cart', message });
  });
});

describe('the app still sees and prices them (the shared ShopPolicy, never filtered)', () => {
  it('ShopPolicy.menu keeps both launch items in their category', async () => {
    const menu = await siteShopPolicy().menu();
    const launch = menu!.items.filter((i) => i.category.name === LAUNCH_CATEGORY);
    expect(launch.map((i) => i.posItemId).sort()).toEqual([LAUNCH.burger, LAUNCH.pizza].sort());
    expect(launch.find((i) => i.posItemId === LAUNCH.burger)).toMatchObject({ priceCents: 35_000, noDiscount: true, taxIncluded: true });
    expect(launch.find((i) => i.posItemId === LAUNCH.pizza)).toMatchObject({ priceCents: 45_000, noDiscount: true, taxIncluded: true });
  });

  it('ShopPolicy.priceCart prices a launch line at the till’s price: never discounted, the tax inside it', async () => {
    const shop = siteShopPolicy();
    const line = (posItemId: string, modifierIds: string[]) => ({ posItemId, qty: 1, modifierIds });
    const alone = await shop.priceCart({ fulfilment: 'pickup', zoneId: null, lines: [line(LAUNCH.burger, [choiceId(2)])] }, now());
    expect(alone.ok).toBe(true);
    if (!alone.ok) return;
    expect(alone.priced).toMatchObject({ subtotalCents: 35_000, discountCents: 0, totalCents: 35_000 });
    expect(alone.priced.lines[0]).toMatchObject({ posItemId: LAUNCH.burger, unitPriceCents: 35_000, discountCents: 0 });

    // With the cheese add-on and a regular item: the add-on at its normal price; the 10% pick-up offer on the fries only.
    const mixed = await shop.priceCart(
      { fulfilment: 'pickup', zoneId: null, lines: [line(LAUNCH.burger, [choiceId(3), ADD_CHEESE]), line(LIVE.friesLarge, [])] },
      now(),
    );
    expect(mixed.ok).toBe(true);
    if (!mixed.ok) return;
    const [launchLine, friesLine] = mixed.priced.lines;
    expect(launchLine).toMatchObject({ posItemId: LAUNCH.burger, unitPriceCents: 45_000, discountCents: 0 });
    expect(friesLine!.discountCents).toBeGreaterThan(0);

    const pizza = await shop.priceCart({ fulfilment: 'pickup', zoneId: null, lines: [line(LAUNCH.pizza, [choiceId(104)])] }, now());
    expect(pizza).toMatchObject({ ok: true, priced: { totalCents: 45_000, discountCents: 0 } });
    // Its required choice is still the till's rule.
    expect(await shop.priceCart({ fulfilment: 'pickup', zoneId: null, lines: [line(LAUNCH.pizza, [])] }, now())).toMatchObject({
      ok: false,
      refusal: { code: 'bad_choice', posItemId: LAUNCH.pizza },
    });
  });

  describe('the rewards server on the website’s ShopPolicy', () => {
    const config = () => serverConfig({ hashSecret: randomBytes(32).toString('base64url'), ownerPhones: [] });
    const ownerActor = { kind: 'dashboard' as const, dashLoginId: randomUUID(), name: 'Test Owner' };
    const ctxFor = (token: string | null, cfg = config()) => ({
      db: pgliteDb(db.pg as never),
      now: now(),
      shop: siteShopPolicy(),
      auth: { token, ip: null },
      config: cfg,
      sms: new NullSmsProvider(),
    });

    async function settings(patch: Record<string, unknown>) {
      await adminPatchSettings({ db: pgliteDb(db.pg as never), now: now(), config: config(), owner: ownerActor }, patch, 'Launch offer test');
    }

    it('GET menu: the launch items only in launchItems (kind launch) while the offer runs; never in items or sections', async () => {
      await settings({ rewardsEnabled: true, spendEnabled: true, welcomeEnabled: true, launchOfferEnabled: true });
      const on = await handle('menu', ctxFor(null));
      expect(on.status).toBe(200);
      if (on.status !== 200 || !on.body.ok) throw new Error('menu refused');
      const data = on.body.data;
      expect(data.launchItems.map((i) => i.id).sort()).toEqual([LAUNCH.burger, LAUNCH.pizza].sort());
      for (const i of data.launchItems) expect(i.kind).toBe('launch');
      expect(data.launchItems.find((i) => i.id === LAUNCH.burger)?.priceCents).toBe(35_000);
      expect(data.items.map((i) => i.id)).not.toEqual(expect.arrayContaining([LAUNCH.burger]));
      expect(data.items.some((i) => LAUNCH_IDS.includes(i.id) || i.kind === 'launch')).toBe(false);
      expect(JSON.stringify(data.sections)).not.toContain(LAUNCH.burger);
      expect(data.flags.launchOfferEnabled).toBe(true);
      // The regular menu is all there.
      expect(data.items.some((i) => i.id === LIVE.classicCrispyChicken)).toBe(true);

      await settings({ launchOfferEnabled: false });
      const off = await handle('menu', ctxFor(null));
      if (off.status !== 200 || !off.body.ok) throw new Error('menu refused');
      expect(off.body.data.launchItems).toEqual([]);
      expect(off.body.data.items.some((i) => LAUNCH_IDS.includes(i.id))).toBe(false);
    });

    it('quote: a first-order customer’s launch burger is priced by the till and its price comes back as Cheese Cash', async () => {
      await settings({ rewardsEnabled: true, spendEnabled: true, welcomeEnabled: true, launchOfferEnabled: true });
      const customer = (
        await db.pg.query(`INSERT INTO rw_customers (phone, phone_hash, name) VALUES ($1, $2, 'Launch Customer') RETURNING id`, [
          '+923006660001',
          randomBytes(32).toString('hex'),
        ])
      ).rows[0] as { id: string };
      const token = randomBytes(32).toString('base64url');
      await db.pg.query(
        `INSERT INTO rw_sessions (token_hash, customer_id, role, expires_at) VALUES ($1, $2, 'customer', now() + interval '1 day')`,
        [createHash('sha256').update(token).digest('hex'), customer.id],
      );
      const quote = (choices: string[]) =>
        handle('quote', ctxFor(token), {
          body: { lines: [{ itemId: LAUNCH.burger, qty: 1, choices }], fulfilment: 'pickup', addressId: null, useCheeseCash: false },
        });

      const plain = await quote([choiceId(1)]);
      if (plain.status !== 200 || !plain.body.ok) throw new Error(`quote refused: ${JSON.stringify(plain.body)}`);
      expect(plain.body.data.launchCashbackCents).toBe(35_000);
      expect(plain.body.data.lines[0]).toMatchObject({ itemId: LAUNCH.burger, kind: 'launch', unitPriceCents: 35_000 });

      // Extra cheese is paid at its price, and not paid back.
      const cheese = await quote([choiceId(1), ADD_CHEESE]);
      if (cheese.status !== 200 || !cheese.body.ok) throw new Error(`quote refused: ${JSON.stringify(cheese.body)}`);
      expect(cheese.body.data.lines[0]).toMatchObject({ kind: 'launch', unitPriceCents: 45_000 });
      expect(cheese.body.data.launchCashbackCents).toBe(35_000);
    });
  });
});

describe('guard: every reader of the published menu is accounted for', () => {
  /**
   * Each source file that reads site_menu, and what it does about the launch items. A new reader fails here until it
   * is added with its answer: the website hides them (withoutAppOnlyItems / publicMenu), refuses them, or never
   * lists items at all.
   */
  const READERS: Record<string, string> = {
    'app/api/menu/route.ts': 'publicMenu',
    'app/menu/page.tsx': 'publicMenu',
    'app/api/meta/catalog/route.ts': 'withoutAppOnlyItems',
    'lib/whatsapp-bot-run.ts': 'withoutAppOnlyItems',
    'lib/site-facts.ts': 'withoutAppOnlyItems',
    'app/api/orders/route.ts': 'isLaunchCategory',
    // One photo by its item id: no list of items.
    'app/api/menu-photo/[id]/route.ts': '',
    // The till's publish writes the row; the store status reads only the settings block's pick-up.
    'lib/publish-settings.ts': '',
    'lib/store-status.ts': '',
    // A table list (the website copy export) and a comment.
    'lib/website-copy.ts': '',
    'lib/menu-deploy-store.ts': '',
    // The rewards app's own reads: it MUST keep the launch items (it sells and prices them).
    'lib/rewards/shop-policy.ts': '',
  };
  const SRC = fileURLToPath(new URL('..', import.meta.url));

  function sources(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) return name === '__fixtures__' ? [] : sources(full);
      return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [full] : [];
    });
  }

  it('each file that reads site_menu is listed, and does what the list says', () => {
    const found = sources(SRC)
      .filter((f) => readFileSync(f, 'utf8').includes('site_menu'))
      .map((f) => relative(SRC, f).replace(/\\/g, '/'))
      .sort();
    expect(found).toEqual(Object.keys(READERS).sort());
    for (const [file, how] of Object.entries(READERS)) {
      if (how) expect(readFileSync(join(SRC, file), 'utf8'), file).toContain(how);
    }
  });

  it('the shared ShopPolicy never filters them (the app sees and prices launch items through it)', () => {
    const policy = readFileSync(join(SRC, 'lib/rewards/shop-policy.ts'), 'utf8');
    for (const word of ['withoutAppOnlyItems', 'isLaunchCategory', 'publicMenu(', LAUNCH_CATEGORY]) expect(policy, word).not.toContain(word);
  });
});
