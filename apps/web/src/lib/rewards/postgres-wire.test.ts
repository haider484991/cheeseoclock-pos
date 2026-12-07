/**
 * The rewards app's API through the website's REAL database client (6 Dec 2026): the route, lib/rewards/context.ts and
 * lib/db.ts's own postgres.js clients (pgClient's pool and pgTransactionClient: prepare false, one statement at a time)
 * against PGlite's wire-protocol server, with the website's schema and the rewards migration. The other rewards tests
 * reach PGlite through a stand-in for those clients, which is how two postgres.js 3.4.9 faults reached the test Worker
 * unseen: begin, broken under max_pipeline 0, and reserve(), which never answers when it must open a connection without
 * a type lookup (lib/db.ts pgTransactionClient).
 *
 * Every call runs as the Worker runs it (cloudflare/worker.mjs): one request with a pool of its own (max 2, no type
 * lookup, idle connections closed after 2 s), ended after it. A call that does not answer in 20 s fails.
 *
 * Only the shop's own reads (lib/db.ts sql(): the stored menu and the till's heartbeat, the live ones of 5 Dec 2026)
 * come from a second, in-process PGlite. PGlite is ONE session: its wire server holds every other connection while one
 * is inside a transaction, so the shop's read on the pool's other connection (which Postgres answers at once: it locks
 * nothing the transaction holds) would wait for that transaction forever here.
 *
 * Every phone, name and order here is made up; the secret is made at run time.
 */
import { randomBytes } from 'node:crypto';
import type { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { heartbeat, LIVE, liveMenu, publishMenu, siteDb } from './__fixtures__/rewards-db';

process.env.TZ = 'UTC';
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
vi.mock('next/cache', () => ({ revalidatePath: () => undefined, revalidateTag: () => undefined, unstable_noStore: () => undefined }));

const shop = vi.hoisted(() => ({ pg: null as unknown as { query: (t: string, v: unknown[]) => Promise<{ rows: unknown[] }> } }));
vi.mock('@/lib/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db')>()),
  // The shop's reads (template or text with $n values), from the shop's own PGlite.
  sql: () => (first: TemplateStringsArray | string, ...rest: unknown[]) =>
    (typeof first === 'string'
      ? shop.pg.query(first, (rest[0] as unknown[] | undefined) ?? [])
      : shop.pg.query(first.reduce((acc, s, i) => acc + (i > 0 ? `$${i}` : '') + s, ''), rest)
    ).then((r) => r.rows),
}));

const REVIEW = '+923990000001';
const CUSTOMER = '+923990000002';
const SHOP_NUMBER_ID = 'shop-number-test';

/** cloudflare/worker.mjs's request scope: lib/db.ts takes this request's pools from it. */
type Pools = Map<string, { end: (o?: { timeout?: number }) => Promise<void> }>;
let current: { pools: Pools } | null = null;
(globalThis as unknown as Record<symbol, unknown>)[Symbol.for('site.request-scope')] = { getStore: () => current ?? undefined };

/** `work` as one Worker request: a pool of its own, ended after. Within 20 s, or it fails. */
async function inRequest<T>(work: () => Promise<T>, what = 'the request'): Promise<T> {
  const mine = { pools: new Map() as Pools };
  current = mine;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} did not answer within 20 s`)), 20_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    current = null;
    await Promise.all([...mine.pools.values()].map((pool) => pool.end({ timeout: 1 })));
  }
}

let pg: PGlite;
let wire: PGLiteSocketServer;
let route: typeof import('@/app/api/app/v1/[...path]/route');
let context: typeof import('./context');
let login: typeof import('./whatsapp-login');
let hook: typeof import('./status-hook');
let nightly: typeof import('./nightly');

beforeAll(async () => {
  pg = await siteDb({ rewards: true });
  const shopPg = await siteDb({ rewards: false });
  await publishMenu(shopPg, liveMenu());
  await heartbeat(shopPg);
  shop.pg = shopPg;
  wire = new PGLiteSocketServer({ db: pg, port: 0, host: '127.0.0.1', maxConnections: 10 });
  await wire.start();
  vi.stubEnv('DEV_NEON_ENDPOINT', '');
  delete process.env['DEV_NEON_ENDPOINT'];
  vi.stubEnv('DATABASE_URL', `postgres://postgres:postgres@${wire.getServerConn()}/postgres`);
  vi.stubEnv('REWARDS_HASH_SECRET', randomBytes(32).toString('base64url'));
  vi.stubEnv('REWARDS_REVIEW_PHONES', REVIEW);
  vi.stubEnv('REWARDS_OWNER_PHONES', '');
  vi.stubEnv('WHATSAPP_PHONE_NUMBER_ID', SHOP_NUMBER_ID);
  route = await import('@/app/api/app/v1/[...path]/route');
  context = await import('./context');
  login = await import('./whatsapp-login');
  hook = await import('./status-hook');
  nightly = await import('./nightly');
});

// The till's heartbeat counts as fresh for 3 minutes: renewed before each test.
beforeEach(async () => {
  await heartbeat(shop.pg as unknown as PGlite);
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await wire?.stop();
});

type Json = { ok: boolean; data?: Record<string, unknown> & { [k: string]: unknown }; error?: { code: string; message: string } };
async function call(method: 'GET' | 'POST' | 'DELETE', path: string, init: { token?: string; body?: unknown; key?: string } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.7' };
  if (init.token) headers['authorization'] = `Bearer ${init.token}`;
  if (init.key) headers['idempotency-key'] = init.key;
  const req = new Request(`https://www.cheeseoclock.net/api/app/v1/${path}`, {
    method,
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  return inRequest(async () => {
    const res = await route[method](req, { params: { path: path.split('/') } });
    return { status: res.status, json: (await res.json()) as Json };
  }, `${method} ${path}`);
}

/** Signs a phone in as the app does: start, then (a customer) the WhatsApp text, then check. */
async function signIn(phone: string): Promise<string> {
  const start = await call('POST', 'auth/start', { body: { phone } });
  expect(start.status, JSON.stringify(start.json)).toBe(200);
  const { challengeId, code } = start.json.data as { challengeId: string; code: string };
  if (phone !== REVIEW) {
    const caught = await inRequest(() => login.appLoginMessage({
      phoneNumberId: SHOP_NUMBER_ID,
      waId: phone.slice(1),
      profileName: 'Wire Test',
      kind: 'text',
      at: new Date(),
      text: code,
    }), 'the WhatsApp sign-in message');
    expect(caught).toBe(true);
  }
  const check = await call('GET', `auth/check/${challengeId}`);
  expect(check.json.data).toMatchObject({ status: 'verified', phone });
  return (check.json.data as { token: string }).token;
}

const rows = async (text: string, values: unknown[] = []) => (await pg.query<Record<string, unknown>>(text, values)).rows;

describe('the app API through the real postgres.js and a wire-protocol Postgres', () => {
  it('config and the menu answer from the stored menu and the heartbeat', async () => {
    expect((await call('GET', 'config')).json).toEqual({ ok: true, data: { smsSignIn: false } });
    const menu = await call('GET', 'menu');
    expect(menu.status).toBe(200);
    const data = menu.json.data as { items: unknown[]; zones: unknown[]; shopOpen: boolean };
    expect(data.items.length).toBeGreaterThan(10);
    expect(data.zones.length).toBeGreaterThan(0);
    expect(data.shopOpen).toBe(true);
  });

  it('a Play review phone signs in at once (transactions: the challenge, the account, the session), and can never order', async () => {
    const token = await signIn(REVIEW);
    const me = await call('GET', 'me', { token });
    expect(me.json.data).toMatchObject({ phone: REVIEW, isOwner: false });
    const lines = [{ itemId: LIVE.friesLarge, qty: 1, choices: [] }];
    const quote = await call('POST', 'quote', { token, body: { lines, fulfilment: 'pickup', addressId: null, useCheeseCash: false } });
    expect(quote.status, JSON.stringify(quote.json)).toBe(200);
    const total = (quote.json.data as { totalCents: number }).totalCents;
    const order = await call('POST', 'orders', {
      token,
      key: crypto.randomUUID(),
      body: { lines, fulfilment: 'pickup', addressId: null, useCheeseCash: false, expectedTotalCents: total },
    });
    expect(order.status).toBe(403);
    expect(await rows(`SELECT count(*)::int AS n FROM rw_app_orders`)).toEqual([{ n: 0 }]);
    expect((await call('POST', 'auth/sign-out', { token })).status).toBe(200);
    expect((await call('GET', 'me', { token })).status).toBe(401);
  });

  it('a customer signs in by WhatsApp, orders once (the same Idempotency-Key twice is one order), and the till’s hook settles it', async () => {
    const token = await signIn(CUSTOMER);
    const lines = [{ itemId: LIVE.friesLarge, qty: 2, choices: [] }];
    const quote = await call('POST', 'quote', { token, body: { lines, fulfilment: 'pickup', addressId: null, useCheeseCash: false } });
    expect(quote.status, JSON.stringify(quote.json)).toBe(200);
    const total = (quote.json.data as { totalCents: number }).totalCents;
    const key = crypto.randomUUID();
    const body = { lines, fulfilment: 'pickup', addressId: null, useCheeseCash: false, expectedTotalCents: total, notes: 'wire test' };
    const first = await call('POST', 'orders', { token, key, body });
    expect(first.status, JSON.stringify(first.json)).toBeLessThan(300);
    const again = await call('POST', 'orders', { token, key, body });
    expect(again.status).toBeLessThan(300);
    const orderId = (first.json.data as { order: { id: string } }).order.id;
    expect(orderId).toBeTruthy();
    expect((again.json.data as { order: { id: string } }).order.id).toBe(orderId);
    // One row in the shop's web_orders (the till imports it like any website order) and one in rw_app_orders.
    expect(await rows(`SELECT count(*)::int AS n FROM web_orders WHERE id = $1`, [orderId])).toEqual([{ n: 1 }]);
    expect(await rows(`SELECT count(*)::int AS n FROM rw_app_orders WHERE order_id = $1 AND total_cents = $2`, [orderId, total])).toEqual([{ n: 1 }]);
    expect((await call('GET', `orders/${orderId}`, { token })).status).toBe(200);

    const errors = vi.spyOn(console, 'error');
    await inRequest(() => hook.rewardsOnTillStatus(orderId, 'delivered'), 'the till’s hook');
    expect(errors.mock.calls.filter((c) => String(c[0]).includes('status hook failed'))).toEqual([]);
    expect(await rows(`SELECT (delivered_at IS NOT NULL) AS done FROM rw_app_orders WHERE order_id = $1`, [orderId])).toEqual([{ done: true }]);
    errors.mockRestore();
  });

  it('APP CREDIT (phase 2): Cheese Cash spent on an order is its own column after tax, and the till’s cancel gives it back', async () => {
    const SPENDER = '+923990000003';
    const token = await signIn(SPENDER);
    const lines = [{ itemId: LIVE.friesLarge, qty: 6, choices: [] }];
    const quoteOf = async () => {
      const q = await call('POST', 'quote', { token, body: { lines, fulfilment: 'pickup', addressId: null, useCheeseCash: true } });
      expect(q.status, JSON.stringify(q.json)).toBe(200);
      return q.json.data as { totalCents: number; creditAppliedCents: number };
    };
    // Rs 300 of Cheese Cash in the wallet (an owner grant), rewards and spending switched on.
    const [customer] = await rows(`SELECT id FROM rw_customers WHERE phone = $1`, [SPENDER]);
    await rows(
      `INSERT INTO rw_ledger (customer_id, bucket, kind, amount_cents, available_at, reason, idempotency_key, created_at)
       VALUES ($1, 'cashback', 'grant', 30000, now() - interval '1 minute', 'owner', $2, now() - interval '1 minute')`,
      [customer!['id'], `test:grant:${crypto.randomUUID()}`],
    );
    const [saved] = await rows(`SELECT settings FROM rw_settings WHERE branch_id = 'dha6'`);
    await rows(`UPDATE rw_settings SET settings = settings || '{"rewardsEnabled": true, "spendEnabled": true}'::jsonb WHERE branch_id = 'dha6'`);
    const available = async () => ((await call('GET', 'me', { token })).json.data as { wallet: { availableCents: number } }).wallet.availableCents;
    try {
      // An older till (no app_credit): nothing is taken off, whatever the customer asks.
      expect((await quoteOf()).creditAppliedCents).toBe(0);

      // The till that bills it: the whole Rs 300 comes off (within 20% of the food).
      await heartbeat(shop.pg as unknown as PGlite, { appCredit: true });
      const quote = await quoteOf();
      expect(quote.creditAppliedCents).toBe(30_000);
      const order = await call('POST', 'orders', {
        token,
        key: crypto.randomUUID(),
        body: { lines, fulfilment: 'pickup', addressId: null, useCheeseCash: true, expectedTotalCents: quote.totalCents },
      });
      expect(order.status, JSON.stringify(order.json)).toBeLessThan(300);
      const orderId = (order.json.data as { order: { id: string } }).order.id;
      const [web] = await rows(
        `SELECT subtotal_cents, discount_cents, tax_cents, total_cents, app_credit_cents FROM web_orders WHERE id = $1`,
        [orderId],
      );
      // The shop's own bill, then the credit after tax: what the till bills as "Cheese Cash (app)".
      expect(web!['app_credit_cents']).toBe(30_000);
      expect(web!['total_cents']).toBe(quote.totalCents);
      expect(Number(web!['subtotal_cents']) - Number(web!['discount_cents']) + Number(web!['tax_cents']) - 30_000).toBe(quote.totalCents);
      expect(await available()).toBe(0);

      // The till voids it (or refunds it in full): 'cancelled' gives the Cheese Cash back, once. Both say settled: the
      // second (the till pushing a refund again after a 503 whose first try had in fact gone through) writes nothing.
      expect(await inRequest(() => hook.rewardsOnTillStatus(orderId, 'cancelled'), 'the till’s hook')).toBe(true);
      expect(await inRequest(() => hook.rewardsOnTillStatus(orderId, 'cancelled'), 'the till’s hook again')).toBe(true);
      expect(await available()).toBe(30_000);
    } finally {
      await rows(`UPDATE rw_settings SET settings = $1::jsonb WHERE branch_id = 'dha6'`, [JSON.stringify(saved!['settings'])]);
      await heartbeat(shop.pg as unknown as PGlite);
    }
  });

  it('a transaction that throws keeps nothing, and the pool goes on working', () => inRequest(async () => {
    const db = context.rewardsDb();
    const before = await rows(`SELECT count(*)::int AS n FROM rw_schema_version`);
    await expect(
      db.tx(async (tx) => {
        await tx.query(`INSERT INTO rw_schema_version (version) VALUES (99)`);
        throw new Error('refused half way');
      }),
    ).rejects.toThrow('refused half way');
    expect(await rows(`SELECT count(*)::int AS n FROM rw_schema_version`)).toEqual(before);
    // Several more transactions and plain queries on the same pool: no connection was left held or broken.
    for (let i = 0; i < 6; i += 1) {
      await db.tx(async (tx) => tx.query(`SELECT 1 AS one`));
      await db.query(`SELECT 2 AS two`);
    }
  }));

  it('an error caught inside the work still fails the transaction (Postgres turns that COMMIT into ROLLBACK)', () => inRequest(async () => {
    const db = context.rewardsDb();
    await expect(
      db.tx(async (tx) => {
        await tx.query(`INSERT INTO rw_schema_version (version) VALUES (98)`);
        await tx.query(`SELECT * FROM no_such_table`).catch(() => undefined);
        return 'looked fine';
      }),
    ).rejects.toThrow(/not committed/);
    expect(await rows(`SELECT count(*)::int AS n FROM rw_schema_version WHERE version = 98`)).toEqual([{ n: 0 }]);
  }));

  it('a sign-in whose transaction is the request’s first use of the database (the schema check already cached) answers', async () => {
    // The schema check is cached by now: each auth/start opens with its transaction, on a pool with nothing open.
    for (let i = 0; i < 3; i += 1) {
      const start = await call('POST', 'auth/start', { body: { phone: CUSTOMER } });
      expect(start.status, JSON.stringify(start.json)).toBe(200);
    }
    // And the WhatsApp text, whose transaction is likewise its request's first use of the database.
    const start = await call('POST', 'auth/start', { body: { phone: CUSTOMER } });
    const { code } = start.json.data as { code: string };
    const caught = await inRequest(
      () => login.appLoginMessage({ phoneNumberId: SHOP_NUMBER_ID, waId: CUSTOMER.slice(1), profileName: 'Wire Test', kind: 'text', at: new Date(), text: code }),
      'the WhatsApp sign-in message',
    );
    expect(caught).toBe(true);
  });

  it('a transaction more than 2 s after the request’s last query (its pool’s connection closed), and one beside a query', () =>
    inRequest(async () => {
      const db = context.rewardsDb();
      await db.query(`SELECT 1 AS one`);
      await new Promise((r) => setTimeout(r, 2_500));
      expect(await db.tx(async (tx) => tx.query<{ two: number }>(`SELECT 2 AS two`))).toEqual([{ two: 2 }]);
      const [plain, inTx] = await Promise.all([db.query(`SELECT 3 AS three`), db.tx(async (tx) => tx.query(`SELECT 4 AS four`))]);
      expect([plain, inTx]).toEqual([[{ three: 3 }], [{ four: 4 }]]);
    }));

  it('the nightly job’s batches run through the same client', async () => {
    const summary = await inRequest(() => nightly.runRewardsNightly({ bucket: null, budgetMs: 15_000 }), 'the nightly job');
    expect(summary.nightly).toMatchObject({ ok: true });
  });
});
