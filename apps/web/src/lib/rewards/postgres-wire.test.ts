/**
 * The rewards app's API through the website's REAL database client (6 Dec 2026): the route, lib/rewards/context.ts and
 * lib/db.ts's own postgres.js pool (pgClient: prepare false, one statement at a time, max_pipeline 0) against PGlite's
 * wire-protocol server, with the website's schema and the rewards migration. The other rewards tests reach PGlite
 * through a stand-in for that client, which is how postgres.js 3.4.9's begin, broken under max_pipeline 0, reached the
 * test Worker before anyone saw it (context.ts inTransaction).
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
  const res = await route[method](req, { params: { path: path.split('/') } });
  return { status: res.status, json: (await res.json()) as Json };
}

/** Signs a phone in as the app does: start, then (a customer) the WhatsApp text, then check. */
async function signIn(phone: string): Promise<string> {
  const start = await call('POST', 'auth/start', { body: { phone } });
  expect(start.status, JSON.stringify(start.json)).toBe(200);
  const { challengeId, code } = start.json.data as { challengeId: string; code: string };
  if (phone !== REVIEW) {
    const caught = await login.appLoginMessage({
      phoneNumberId: SHOP_NUMBER_ID,
      waId: phone.slice(1),
      profileName: 'Wire Test',
      kind: 'text',
      at: new Date(),
      text: code,
    });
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
    await hook.rewardsOnTillStatus(orderId, 'delivered');
    expect(errors.mock.calls.filter((c) => String(c[0]).includes('status hook failed'))).toEqual([]);
    expect(await rows(`SELECT (delivered_at IS NOT NULL) AS done FROM rw_app_orders WHERE order_id = $1`, [orderId])).toEqual([{ done: true }]);
    errors.mockRestore();
  });

  it('a transaction that throws keeps nothing, and the pool goes on working', async () => {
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
  });

  it('an error caught inside the work still fails the transaction (Postgres turns that COMMIT into ROLLBACK)', async () => {
    const db = context.rewardsDb();
    await expect(
      db.tx(async (tx) => {
        await tx.query(`INSERT INTO rw_schema_version (version) VALUES (98)`);
        await tx.query(`SELECT * FROM no_such_table`).catch(() => undefined);
        return 'looked fine';
      }),
    ).rejects.toThrow(/not committed/);
    expect(await rows(`SELECT count(*)::int AS n FROM rw_schema_version WHERE version = 98`)).toEqual([{ n: 0 }]);
  });

  it('the nightly job’s batches run through the same client', async () => {
    const summary = await nightly.runRewardsNightly({ bucket: null, budgetMs: 20_000 });
    expect(summary.nightly).toMatchObject({ ok: true });
  });
});
