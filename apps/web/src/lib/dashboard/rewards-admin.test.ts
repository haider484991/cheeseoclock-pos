/**
 * The dashboard's Rewards section (launch decision D8), end to end on a real Postgres (PGlite, in memory, with
 * db/schema.sql and the rewards migration): the owner's dashboard login reads and changes the app's rewards through
 * /dashboard/api/rewards/** and the pages under /dashboard/rewards; a manager and a signed-out phone are refused on
 * every route before anything is read, and a manager never sees the section.
 *
 * The rewards server runs through the website's own wiring (lib/rewards/context.ts, postgres.js's shape over
 * PGlite). Every person, phone and number here is made up; secrets and password hashes are made at run time.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { siteDb } from '../rewards/__fixtures__/rewards-db';

const db = vi.hoisted(() => ({ pg: null as unknown as PGlite, rewardsQueries: 0 }));
vi.mock('@/lib/db', () => {
  type Rows = Promise<unknown[]>;
  const run = (q: { query: (t: string, v: unknown[]) => Promise<{ rows: unknown[] }> }, text: string, params: unknown[]): Rows => {
    if (/\brw_/.test(text)) db.rewardsQueries += 1;
    return q.query(text, params).then((r) => r.rows);
  };
  return {
    // The Neon client is a tagged template returning rows; PGlite takes $n params.
    sql: () => (strings: TemplateStringsArray, ...values: unknown[]) =>
      run(db.pg, strings.reduce((acc, s, i) => acc + (i > 0 ? `$${i}` : '') + s, ''), values),
    // postgres.js as lib/rewards/context.ts uses it: the pool's unsafe(text, params), and a transaction's own
    // one-connection client for BEGIN … COMMIT (PGlite is one session, so that connection is that session; COMMIT
    // answers COMMIT, or ROLLBACK after a statement in the transaction failed, as Postgres does). Shaped as postgres.js
    // 3.4.9's Query: execute() routes it through query.handler(query) a microtask later, and query.reject fails it
    // (context.ts guards that routing).
    pgClient: () => ({ unsafe: (text: string, params: unknown[] = []) => run(db.pg, text, params) }),
    pgTransactionClient: () => {
      let failed = false;
      return {
        unsafe: (text: string, params: unknown[] = []) => {
          const control = (): Rows => {
            const command = text === 'COMMIT' && failed ? 'ROLLBACK' : text;
            if (text === 'BEGIN') failed = false;
            return db.pg.exec(text).then(() => Object.assign([], { command }));
          };
          const go = (): Rows =>
            /^(BEGIN|COMMIT|ROLLBACK)$/.test(text)
              ? control()
              : run(db.pg, text, params).catch((e: unknown) => {
                  failed = true;
                  throw e;
                });
          let settle!: { ok: (rows: unknown[]) => void; bad: (e: unknown) => void };
          const answered = new Promise<unknown[]>((ok, bad) => (settle = { ok, bad }));
          let executed = false;
          const query = {
            handler: (_routed: unknown) => void go().then(settle.ok, settle.bad),
            reject: (e: unknown) => settle.bad(e),
            execute: () => {
              if (!executed) {
                executed = true;
                void Promise.resolve().then(() => query.handler(query));
              }
              return query;
            },
            then: (ok?: (rows: unknown[]) => unknown, bad?: (e: unknown) => unknown) => (query.execute(), answered.then(ok, bad)),
          };
          return query;
        },
        end: async () => undefined,
      };
    },
  };
});
const ctxCalls = vi.hoisted(() => ({ n: 0 }));
vi.mock('@/lib/rewards/context', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/rewards/context')>();
  return {
    ...real,
    dashboardOwnerContext: (...args: Parameters<typeof real.dashboardOwnerContext>) => {
      ctxCalls.n += 1;
      return real.dashboardOwnerContext(...args);
    },
  };
});
const cookieJar = vi.hoisted(() => ({ value: undefined as string | undefined }));
vi.mock('next/headers', () => ({
  cookies: () => ({ get: (name: string) => (name === 'coc_dash' && cookieJar.value ? { name, value: cookieJar.value } : undefined) }),
}));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`redirect:${to}`);
  },
  useRouter: () => ({ push: () => {}, replace: () => {}, refresh: () => {}, back: () => {} }),
  usePathname: () => '/dashboard/rewards',
  useSearchParams: () => new URLSearchParams(),
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND');
  },
}));

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

// The pages are JSX compiled for React in scope (as Next does it): give the test the same.
const React = await import('react');
(globalThis as { React?: unknown }).React = React;
const { renderServer } = await import('../__fixtures__/render-pages');

const settingsRoute = await import('@/app/dashboard/api/rewards/settings/route');
const queueRoute = await import('@/app/dashboard/api/rewards/queue/[id]/route');
const findRoute = await import('@/app/dashboard/api/rewards/customers/find/route');
const staffRoute = await import('@/app/dashboard/api/rewards/customers/[id]/staff/route');
const deleteRoute = await import('@/app/dashboard/api/rewards/customers/[id]/delete/route');
const costsRoute = await import('@/app/dashboard/api/rewards/costs/route');
const overviewPage = await import('@/app/dashboard/rewards/page');
const settingsPage = await import('@/app/dashboard/rewards/settings/page');
const historyPage = await import('@/app/dashboard/rewards/history/page');
const queuePage = await import('@/app/dashboard/rewards/queue/page');
const customersPage = await import('@/app/dashboard/rewards/customers/page');
const costsPage = await import('@/app/dashboard/rewards/costs/page');
const morePage = await import('@/app/dashboard/more/page');
const menuPage = await import('@/app/dashboard/menu/page');
const { startSession } = await import('@/lib/dashboard/session');
const { REWARDS_NOT_READY } = await import('@/lib/dashboard/rewards');

const SITE = 'https://site.test';
const PHONE = '+923001234567';
const OTHER_ID = '01a0ed81-0000-7000-8000-0000000000ff';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface Person {
  id: string;
  token: string;
}

/** A dashboard login with a password set (its hash made up at run time) and a signed-in phone. */
async function person(username: string, role: 'owner' | 'manager', seesReports = false): Promise<Person> {
  const id = randomUUID();
  await db.pg.query(
    `INSERT INTO dash_logins (id, username, display_name, role, sees_reports, password_hash) VALUES ($1, $2, $3, $4, $5, $6)`,
    [id, username, `Test ${username}`, role, seesReports, randomBytes(24).toString('hex')],
  );
  return { id, token: await startSession(id, 'test-phone') };
}

function post(path: string, body: unknown, init: { token?: string; site?: string; origin?: string } = {}): Request {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    origin: init.origin ?? SITE,
    'sec-fetch-site': init.site ?? 'same-origin',
    'user-agent': 'test-phone',
  };
  if (init.token) headers['cookie'] = `coc_dash=${init.token}`;
  return new Request(`${SITE}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
}

const answers: Response[] = [];
async function call(res: Promise<Response>): Promise<{ status: number; body: { ok: boolean; error?: string; message?: string; data?: unknown } }> {
  const r = await res;
  answers.push(r);
  return { status: r.status, body: (await r.json()) as { ok: boolean; error?: string; message?: string; data?: unknown } };
}

/** Every rewards POST route with a body it takes. */
function routes(customerId: string, queueId: string): Array<{ name: string; send: (req: Request) => Promise<Response>; path: string; body: unknown }> {
  return [
    { name: 'settings', path: '/dashboard/api/rewards/settings', body: { patch: { rewardsEnabled: true }, reason: 'Test' }, send: (r) => settingsRoute.POST(r) },
    { name: 'queue', path: `/dashboard/api/rewards/queue/${queueId}`, body: { action: 'block' }, send: (r) => queueRoute.POST(r, { params: { id: queueId } }) },
    { name: 'find', path: '/dashboard/api/rewards/customers/find', body: { phone: '0300 1234567' }, send: (r) => findRoute.POST(r) },
    {
      name: 'staff',
      path: `/dashboard/api/rewards/customers/${customerId}/staff`,
      body: { isStaff: true },
      send: (r) => staffRoute.POST(r, { params: { id: customerId } }),
    },
    {
      name: 'delete',
      path: `/dashboard/api/rewards/customers/${customerId}/delete`,
      body: { confirm: true },
      send: (r) => deleteRoute.POST(r, { params: { id: customerId } }),
    },
    { name: 'costs', path: '/dashboard/api/rewards/costs', body: { items: [{ itemId: 'item-1', costCents: 10_000 }] }, send: (r) => costsRoute.POST(r) },
  ];
}

async function customer(phone = PHONE, name = 'Test Customer'): Promise<string> {
  const rows = await db.pg.query<{ id: string }>(`INSERT INTO rw_customers (phone, phone_hash, name) VALUES ($1, $2, $3) RETURNING id`, [
    phone,
    randomBytes(32).toString('hex'),
    name,
  ]);
  return rows.rows[0]!.id;
}

/** A welcome the rewards server held for the owner: the welcome gift, or a launch item's price while the offer runs. */
async function heldWelcome(customerId: string, holdingCents = 25_000): Promise<string> {
  const rows = await db.pg.query<{ id: string }>(
    `INSERT INTO rw_owner_queue (kind, customer_id, detail, holding_cents, reasons) VALUES ('welcome', $1, 'Shares a phone with another account', $2, '["device"]') RETURNING id`,
    [customerId, holdingCents],
  );
  return rows.rows[0]!.id;
}

async function page(mod: { default: (props: never) => unknown }, token: string | undefined, props: Record<string, unknown> = {}): Promise<string> {
  cookieJar.value = token;
  return renderServer(React.createElement(mod.default as never, props as never));
}

/** What a reader sees: tags out, the entities React writes decoded. */
function text(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#x27;/g, '’')
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ');
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

beforeEach(async () => {
  // A fresh database for each test: the rewards ledger is append-only (no TRUNCATE), as on the live one.
  db.pg = await siteDb({ rewards: true });
  vi.stubEnv('REWARDS_HASH_SECRET', randomBytes(32).toString('base64url'));
  vi.stubEnv('REWARDS_OWNER_PHONES', '');
  vi.stubEnv('REWARDS_REVIEW_PHONES', '');
  cookieJar.value = undefined;
  ctxCalls.n = 0;
  db.rewardsQueries = 0;
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const r of answers.splice(0)) {
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.headers.get('x-robots-tag')).toBe('noindex, nofollow');
  }
});

// ---------------------------------------------------------------------------

describe('only the owner: every rewards route refuses anyone else before reading anything', () => {
  it('a signed-out phone gets 401 and a manager (even one who sees reports) 403, on every route', async () => {
    const manager = await person('testmgr', 'manager', true);
    const id = await customer();
    const queueId = await heldWelcome(id);
    db.rewardsQueries = 0;
    for (const r of routes(id, queueId)) {
      const out = await call(r.send(post(r.path, r.body)));
      expect([out.status, out.body.error], `${r.name} signed out`).toEqual([401, 'signed_out']);
      const mgr = await call(r.send(post(r.path, r.body, { token: manager.token })));
      expect([mgr.status, mgr.body.error], `${r.name} manager`).toEqual([403, 'owner_only']);
      expect(mgr.body.message).toBe('Rewards are the owner’s.');
    }
    expect(ctxCalls.n).toBe(0);
    expect(db.rewardsQueries).toBe(0);
    // Nothing changed.
    expect((await db.pg.query(`SELECT status FROM rw_owner_queue`)).rows).toEqual([{ status: 'pending' }]);
    expect((await db.pg.query(`SELECT is_staff, deleted_at FROM rw_customers`)).rows).toEqual([{ is_staff: false, deleted_at: null }]);
    expect((await db.pg.query(`SELECT count(*)::int AS n FROM rw_settings_history`)).rows).toEqual([{ n: 0 }]);
  });

  it('another site, a cross-site fetch or a form post is refused even with the owner’s cookie', async () => {
    const owner = await person('testowner', 'owner');
    for (const r of routes(randomUUID(), randomUUID())) {
      expect((await call(r.send(post(r.path, r.body, { token: owner.token, origin: 'https://evil.test' })))).status, r.name).toBe(403);
      expect((await call(r.send(post(r.path, r.body, { token: owner.token, site: 'cross-site' })))).status, r.name).toBe(403);
      const form = new Request(`${SITE}${r.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: `coc_dash=${owner.token}`, origin: SITE },
        body: 'x=1',
      });
      expect((await call(r.send(form))).status, r.name).toBe(415);
    }
    expect(ctxCalls.n).toBe(0);
  });

  it('a body that is not the form’s is refused before the rewards server sees it', async () => {
    const owner = await person('testowner', 'owner');
    const bad = [
      [settingsRoute.POST, '/dashboard/api/rewards/settings', { patch: { rewardsEnabled: true } }],
      [settingsRoute.POST, '/dashboard/api/rewards/settings', { patch: {}, reason: 'x', extra: 1 }],
      [findRoute.POST, '/dashboard/api/rewards/customers/find', { phone: '' }],
      [costsRoute.POST, '/dashboard/api/rewards/costs', { items: [{ itemId: 'a', costCents: 12.5 }] }],
      [costsRoute.POST, '/dashboard/api/rewards/costs', { items: [] }],
    ] as const;
    for (const [send, path, body] of bad) {
      const out = await call(send(post(path, body, { token: owner.token })));
      expect([out.status, out.body.error], JSON.stringify(body)).toEqual([400, 'validation']);
    }
    const del = await call(deleteRoute.POST(post('/x', { confirm: false }, { token: owner.token }), { params: { id: randomUUID() } }));
    expect(del.status).toBe(400);
    expect(ctxCalls.n).toBe(0);
  });
});

describe('the owner changes the rewards', () => {
  it('a settings save is kept with the owner’s dashboard login and reason; Spin & Win is refused', async () => {
    const owner = await person('testowner', 'owner');
    const saved = await call(
      settingsRoute.POST(post('/dashboard/api/rewards/settings', { patch: { rewardsEnabled: true, baseCashbackBps: 400 }, reason: 'Rates approved' }, { token: owner.token })),
    );
    expect(saved.status).toBe(200);
    expect((saved.body.data as { settings: { rewardsEnabled: boolean; baseCashbackBps: number } }).settings).toMatchObject({
      rewardsEnabled: true,
      baseCashbackBps: 400,
    });
    const history = (await db.pg.query<{ actor: string; reason: string }>(`SELECT actor, reason FROM rw_settings_history`)).rows;
    expect(history).toEqual([{ actor: `dash:${owner.id}`, reason: 'Rates approved' }]);

    const spin = await call(
      settingsRoute.POST(post('/dashboard/api/rewards/settings', { patch: { spinEnabled: true }, reason: 'Spin on' }, { token: owner.token })),
    );
    expect([spin.status, spin.body.error]).toEqual([403, 'forbidden']);
    const noReason = await call(settingsRoute.POST(post('/dashboard/api/rewards/settings', { patch: { welcomeEnabled: true }, reason: '  ' }, { token: owner.token })));
    expect([noReason.status, noReason.body.ok]).toEqual([400, false]);
    expect((await db.pg.query(`SELECT count(*)::int AS n FROM rw_settings_history`)).rows).toEqual([{ n: 1 }]);
  });

  it('held rewards: block, undo, and no approving while rewards are off', async () => {
    const owner = await person('testowner', 'owner');
    const id = await customer();
    const queueId = await heldWelcome(id);
    const act = (action: string) => call(queueRoute.POST(post(`/q`, { action }, { token: owner.token }), { params: { id: queueId } }));
    expect((await act('block')).status).toBe(200);
    expect((await db.pg.query(`SELECT status, decided_by FROM rw_owner_queue`)).rows).toEqual([{ status: 'blocked', decided_by: `dash:${owner.id}` }]);
    expect((await act('block')).status).toBe(409);
    expect((await act('undo')).status).toBe(200);
    const paused = await act('approve');
    expect(paused.body).toMatchObject({ ok: false, error: 'rewards_paused' });
    expect((await call(queueRoute.POST(post('/q', { action: 'block' }, { token: owner.token }), { params: { id: OTHER_ID } }))).status).toBe(404);
  });

  it('customers: found by phone (masked), marked staff, deleted', async () => {
    const owner = await person('testowner', 'owner');
    const id = await customer();
    const find = (phone: string) => call(findRoute.POST(post('/f', { phone }, { token: owner.token })));
    const found = await find('0300 1234567');
    expect(found.status).toBe(200);
    const c = (found.body.data as { customer: { id: string; phoneMasked: string; isStaff: boolean } }).customer;
    expect(c).toMatchObject({ id, isStaff: false });
    expect(c.phoneMasked).not.toContain('1234567');
    expect(JSON.stringify(found.body)).not.toContain(PHONE);
    expect((await find('0300 7654321')).body.data).toEqual({ customer: null });
    expect((await find('not a phone')).status).toBe(400);

    const staff = await call(staffRoute.POST(post('/s', { isStaff: true }, { token: owner.token }), { params: { id } }));
    expect((staff.body.data as { customer: { isStaff: boolean } }).customer.isStaff).toBe(true);

    const del = await call(deleteRoute.POST(post('/d', { confirm: true }, { token: owner.token }), { params: { id } }));
    expect(del.body).toEqual({ ok: true, data: { deleted: true } });
    expect((await db.pg.query(`SELECT phone, deleted_at IS NOT NULL AS gone FROM rw_customers`)).rows).toEqual([{ phone: null, gone: true }]);
    expect((await find('0300 1234567')).body.data).toEqual({ customer: null });
    const again = await call(deleteRoute.POST(post('/d', { confirm: true }, { token: owner.token }), { params: { id } }));
    expect(again.status).toBe(404);
    const log = (await db.pg.query<{ action: string; actor: string }>(`SELECT action, actor FROM rw_admin_log ORDER BY created_at, action`)).rows;
    expect(log.map((l) => l.action).sort()).toEqual(['customer_delete', 'staff_on']);
    for (const l of log) expect(l.actor).toBe(`dash:${owner.id}`);
  });

  it('food costs: saved in paisa, cleared back to the default', async () => {
    const owner = await person('testowner', 'owner');
    const save = (items: unknown) => call(costsRoute.POST(post('/c', { items }, { token: owner.token })));
    expect((await save([{ itemId: 'item-1', costCents: 30_000 }, { itemId: 'item-2', costCents: 12_050 }])).body).toEqual({ ok: true, data: { saved: 2 } });
    expect((await db.pg.query(`SELECT item_id, cost_cents, actor FROM rw_item_costs ORDER BY item_id`)).rows).toEqual([
      { item_id: 'item-1', cost_cents: 30_000, actor: `dash:${owner.id}` },
      { item_id: 'item-2', cost_cents: 12_050, actor: `dash:${owner.id}` },
    ]);
    expect((await save([{ itemId: 'item-1', costCents: null }])).status).toBe(200);
    expect((await db.pg.query(`SELECT item_id FROM rw_item_costs`)).rows).toEqual([{ item_id: 'item-2' }]);
  });

  it('while the app’s secret is not set, every route says rewards are not set up (503), and nothing is written', async () => {
    const owner = await person('testowner', 'owner');
    vi.stubEnv('REWARDS_HASH_SECRET', '');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const r of routes(randomUUID(), randomUUID())) {
      const out = await call(r.send(post(r.path, r.body, { token: owner.token })));
      expect([out.status, out.body.error, out.body.message], r.name).toEqual([503, 'unavailable', REWARDS_NOT_READY]);
    }
    expect((await db.pg.query(`SELECT count(*)::int AS n FROM rw_settings_history`)).rows).toEqual([{ n: 0 }]);
    vi.mocked(console.error).mockRestore();
  });
});

describe('the app launch offer (owner, 8 Dec 2026)', () => {
  const save = (token: string, patch: Record<string, unknown>, reason = 'Launch offer') =>
    call(settingsRoute.POST(post('/dashboard/api/rewards/settings', { patch, reason }, { token })));

  it('its switch is refused while Spend is off (the server’s words), and saves once Spend is on', async () => {
    const owner = await person('testowner', 'owner');
    const refused = await save(owner.token, { launchOfferEnabled: true });
    expect([refused.status, refused.body.error]).toEqual([403, 'forbidden']);
    expect(refused.body.message).toBe(
      'The welcome gift, the app launch offer, Refer & Earn, the sorry credit and the birthday gift wait until Cheese Cash can be spent on orders.',
    );
    expect((await db.pg.query(`SELECT count(*)::int AS n FROM rw_settings_history`)).rows).toEqual([{ n: 0 }]);

    const on = await save(owner.token, { spendEnabled: true, welcomeEnabled: true, launchOfferEnabled: true });
    expect(on.status).toBe(200);
    expect((on.body.data as { settings: Record<string, unknown> }).settings).toMatchObject({ launchOfferEnabled: true, spendEnabled: true });
  });

  it('its last day and cap save as the form sends them; an impossible day is refused', async () => {
    const owner = await person('testowner', 'owner');
    const saved = await save(owner.token, { launchOfferEndsOn: '2027-01-31', launchCashbackMaxCents: 35_000 });
    expect(saved.status).toBe(200);
    expect((saved.body.data as { settings: Record<string, unknown> }).settings).toMatchObject({
      launchOfferEndsOn: '2027-01-31',
      launchCashbackMaxCents: 35_000,
    });
    // Emptied in the form: no end date.
    const cleared = await save(owner.token, { launchOfferEndsOn: null });
    expect((cleared.body.data as { settings: Record<string, unknown> }).settings).toMatchObject({ launchOfferEndsOn: null });

    // The form never sends one (its box says "Pick a day, or leave it empty"); a hand-made request is refused, unsaved.
    for (const day of ['2027-02-30', '31-01-2027']) {
      const bad = await save(owner.token, { launchOfferEndsOn: day });
      expect([bad.status, bad.body.ok, bad.body.error], day).toEqual([400, false, 'bad_request']);
    }
    const history = (await db.pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM rw_settings_history`)).rows;
    expect(history).toEqual([{ n: 2 }]);
  });

  it('the queue’s "Holding Rs X" is the real amount held, and approving pays exactly that', async () => {
    const owner = await person('testowner', 'owner');
    const burgerFan = await customer('+923001110001', 'Burger Fan');
    const pizzaFan = await customer('+923001110002', 'Pizza Fan');
    const burgerHeld = await heldWelcome(burgerFan, 35_000);
    const pizzaHeld = await heldWelcome(pizzaFan, 45_000);
    const queue = text(await page(queuePage, owner.token));
    expect(queue).toContain('Holding Rs 350');
    expect(queue).toContain('Holding Rs 450');
    expect(queue).not.toContain('Holding Rs 250');

    expect((await save(owner.token, { rewardsEnabled: true })).status).toBe(200);
    for (const id of [burgerHeld, pizzaHeld]) {
      const approved = await call(queueRoute.POST(post('/q', { action: 'approve' }, { token: owner.token }), { params: { id } }));
      expect(approved.status).toBe(200);
    }
    const paid = (
      await db.pg.query<{ customer_id: string; amount_cents: number; bucket: string; reason: string }>(
        `SELECT customer_id, amount_cents, bucket, reason FROM rw_ledger WHERE kind = 'grant' ORDER BY amount_cents`,
      )
    ).rows;
    expect(paid).toEqual([
      { customer_id: burgerFan, amount_cents: 35_000, bucket: 'welcome', reason: 'welcome' },
      { customer_id: pizzaFan, amount_cents: 45_000, bucket: 'welcome', reason: 'welcome' },
    ]);
  });

  it('the settings page shows its switch and group; the overview names it once it is on', async () => {
    const owner = await person('testowner', 'owner');
    const settings = text(await page(settingsPage, owner.token));
    for (const w of ['App launch offer', 'Launch offer’s last day', 'Most one launch item pays back', 'Empty: no end date']) {
      expect(settings, w).toContain(w);
    }
    // Off: the welcome boxes carry no launch note.
    expect(settings).not.toContain('the launch item’s price comes back instead');

    expect((await save(owner.token, { rewardsEnabled: true, spendEnabled: true, welcomeEnabled: true, launchOfferEnabled: true })).status).toBe(200);
    const on = text(await page(settingsPage, owner.token));
    expect(on).toContain('Not used while the app launch offer is on: the launch item’s price comes back instead');
    expect(on).toContain('While the app launch offer is on, this decides only the inviter’s Refer & Earn');
    expect(text(await page(overviewPage, owner.token))).toContain('App launch offer');
  });

  it('the dashboard’s Menu page says the till’s "App Launch Deals" are app only', async () => {
    const owner = await person('testowner', 'owner');
    await db.pg.query(`INSERT INTO dash_menu (device_id, doc, updated_at) VALUES ('till-test', $1, now())`, [
      JSON.stringify({
        updatedAt: '2026-12-08T08:00:00.000Z',
        categories: [
          { id: 'cat-1', name: 'Burgers', displayOrder: 1, active: true, onWebsite: true },
          { id: 'cat-2', name: 'App Launch Deals', displayOrder: 2, active: true, onWebsite: true },
        ],
        items: [
          { id: 'item-1', categoryId: 'cat-1', name: 'Test Burger', priceCents: 70_000, active: true, web: 'on', taxRateBps: null, sortOrder: 1, costCents: null },
          { id: 'item-2', categoryId: 'cat-2', name: 'Launch Burger', priceCents: 35_000, active: true, web: 'on', taxRateBps: null, sortOrder: 2, costCents: null },
        ],
      }),
    ]);
    const seen = text(await page(menuPage, owner.token, { searchParams: {} }));
    expect(seen).toContain('Launch Burger');
    expect(seen.split('App only: the app sells these, the website never shows them').length - 1).toBe(1);
  });
});

describe('the pages', () => {
  const PAGES = [
    ['overview', overviewPage, '/dashboard/rewards'],
    ['settings', settingsPage, '/dashboard/rewards/settings'],
    ['history', historyPage, '/dashboard/rewards/history'],
    ['queue', queuePage, '/dashboard/rewards/queue'],
    ['customers', customersPage, '/dashboard/rewards/customers'],
    ['costs', costsPage, '/dashboard/rewards/costs'],
  ] as const;
  const propsFor = (name: string) => (name === 'history' ? { searchParams: {} } : {});

  it('a signed-out phone is sent to sign in, back to the page after', async () => {
    for (const [name, mod, path] of PAGES) {
      await expect(page(mod, undefined, propsFor(name)), name).rejects.toThrow(`redirect:/dashboard/sign-in?next=${encodeURIComponent(path)}`);
    }
  });

  it('a manager sees one plain line on every page, nothing loaded, and no Rewards in the menus', async () => {
    const manager = await person('testmgr', 'manager', true);
    await customer();
    db.rewardsQueries = 0;
    for (const [name, mod] of PAGES) {
      const html = await page(mod, manager.token, propsFor(name));
      expect(text(html), name).toContain('Only the owner can see and change the app’s rewards.');
      expect(html, name).not.toContain('href="/dashboard/rewards"');
      expect(html, name).not.toContain('Cheese Cash customers hold');
    }
    expect(ctxCalls.n).toBe(0);
    expect(db.rewardsQueries).toBe(0);
    const more = await page(morePage as never, manager.token);
    expect(more).not.toContain('/dashboard/rewards');
  });

  it('the owner sees every page, the banner while rewards are off, and Rewards in the menus', async () => {
    const owner = await person('testowner', 'owner');
    const id = await customer();
    await heldWelcome(id);
    await db.pg.query(`INSERT INTO dash_menu (device_id, doc, updated_at) VALUES ('till-test', $1, now())`, [
      JSON.stringify({
        updatedAt: '2026-12-05T08:00:00.000Z',
        categories: [{ id: 'cat-1', name: 'Pizza', displayOrder: 1, active: true, onWebsite: true }],
        items: [
          { id: 'item-1', categoryId: 'cat-1', name: 'Test Pizza', priceCents: 150_000, active: true, web: 'on', taxRateBps: null, sortOrder: 1, costCents: 52_000 },
          { id: 'item-2', categoryId: 'cat-1', name: 'Hidden Pizza', priceCents: 99_000, active: false, web: 'off', taxRateBps: null, sortOrder: 2, costCents: null },
        ],
      }),
    ]);
    const words: Record<string, string[]> = {
      overview: ['Rewards are off. Turn them on after you approve the rates.', 'This month’s cost', 'Cheese Cash customers hold', 'Held for you'],
      settings: [
        'Rewards settings',
        'Spin & Win is locked on this server.',
        'Why (kept in the history)',
        'Save changes',
        // No customer has been through the nightly job here, so the Birthday gift group's line is the red one.
        'Birthday gifts are paid by the nightly job. It has not run yet.',
      ],
      history: ['Rewards history', 'No changes yet'],
      queue: ['Shares a phone with another account'],
      // The one live, non-staff account here never answered "What do you do?".
      customers: ['Customers', 'Work: Student 0 · Job 0 · Business 0 · Freelance 0 · Homemaker 0 · Other 0 · Not answered 1'],
      costs: ['Test Pizza', 'Food costs'],
    };
    for (const [name, mod] of PAGES) {
      const html = await page(mod, owner.token, propsFor(name));
      const seen = text(html);
      for (const w of words[name] ?? []) expect(seen, `${name}: ${w}`).toContain(w);
      expect(html, name).toContain('href="/dashboard/rewards"');
      expect(seen, name).not.toContain(PHONE);
    }
    // Spend is off in these settings, so the credit switches (the birthday gift's and the app launch offer's included)
    // are greyed out.
    const settings = await page(settingsPage, owner.token);
    for (const key of ['welcomeEnabled', 'referEnabled', 'lateApologyEnabled', 'birthdayEnabled', 'launchOfferEnabled']) {
      expect(settings, key).toMatch(new RegExp(`<input id="rw-${key}"[^>]*disabled=""`));
    }
    expect(settings).not.toMatch(/<input id="rw-spendEnabled"[^>]*disabled=""/);
    const costs = text(await page(costsPage, owner.token));
    expect(costs).not.toContain('Hidden Pizza');
    const more = await page(morePage as never, owner.token);
    expect(more).toContain('href="/dashboard/rewards"');
  });

  it('the owner’s pages say plainly when rewards are not set up, and the dashboard goes on', async () => {
    const owner = await person('testowner', 'owner');
    vi.stubEnv('REWARDS_HASH_SECRET', '');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const [name, mod] of PAGES) {
      if (name === 'customers') continue; // the finder loads nothing until a search, and the work line just stays out
      expect(text(await page(mod, owner.token, propsFor(name))), name).toContain(REWARDS_NOT_READY);
    }
    vi.mocked(console.error).mockRestore();
  });
});
