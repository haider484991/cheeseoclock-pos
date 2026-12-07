/**
 * The till's status push and the rewards app (map s09): after POST /api/bridge/orders/[id]/status has changed an order
 * to delivered or cancelled, the rewards server settles an app order's Cheese Cash. Every other status is left alone,
 * and a failure there never changes the till's answer, except for a full refund after delivery (503: the till pushes it
 * again, as nothing else would catch it up). The bridge secret is made at run time.
 */
import { randomBytes } from 'node:crypto';
import { HandlerError, type Db } from '@cheeseoclock/rewards-server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  updated: [] as Array<{ id: string }>,
  found: [] as Array<{ status: string }>,
  hook: null as null | ((db: unknown, orderId: string, status: string, now: Date) => Promise<{ appOrder: boolean; changed: boolean }>),
}));
vi.mock('@/lib/db', () => ({
  sql: () => (strings: TemplateStringsArray) =>
    Promise.resolve(strings.join('?').includes('UPDATE web_orders') ? state.updated : state.found),
  pgClient: () => {
    throw new Error('no rewards database in these tests');
  },
}));
vi.mock('@/lib/whatsapp-updates', () => ({ tellWhatsappCustomer: async () => undefined }));
vi.mock('@cheeseoclock/rewards-server', async (actual) => {
  const real = await actual<typeof import('@cheeseoclock/rewards-server')>();
  return {
    ...real,
    onOrderStatusChange: (db: Db, orderId: string, status: 'delivered' | 'cancelled', now: Date) =>
      state.hook ? state.hook(db, orderId, status, now) : real.onOrderStatusChange(db, orderId, status, now),
  };
});

const { rewardsOnTillStatus } = await import('./status-hook');
const bridgeStatus = await import('@/app/api/bridge/orders/[id]/status/route');

const ORDER = '0193a0b2-2222-7000-8000-000000000042';
const bridgeSecret = randomBytes(24).toString('hex');

async function push(status: string) {
  const res = await bridgeStatus.POST(
    new Request(`https://site.test/api/bridge/orders/${ORDER}/status`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bridgeSecret}`, 'content-type': 'application/json' },
      body: JSON.stringify({ status }),
    }),
    { params: { id: ORDER } },
  );
  return { status: res.status, body: (await res.json()) as unknown };
}

beforeEach(() => {
  vi.stubEnv('BRIDGE_SECRET', bridgeSecret);
  state.updated = [{ id: ORDER }];
  state.found = [];
  state.hook = null;
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('rewardsOnTillStatus', () => {
  it('settles only delivered and cancelled', async () => {
    const change = vi.fn(async () => ({ appOrder: true, changed: true }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const db = { query: vi.fn(), tx: vi.fn() } as unknown as Db;
    const now = new Date('2026-12-05T16:00:00.000Z');
    for (const status of ['accepted', 'preparing', 'ready', 'out_for_delivery', 'refunded']) {
      // Nothing to settle counts as settled: no caller asks again.
      expect(await rewardsOnTillStatus(ORDER, status, { change, db: () => db, now: () => now })).toBe(true);
    }
    expect(change).not.toHaveBeenCalled();
    expect(await rewardsOnTillStatus(ORDER, 'delivered', { change, db: () => db, now: () => now })).toBe(true);
    expect(await rewardsOnTillStatus(ORDER, 'cancelled', { change, db: () => db, now: () => now })).toBe(true);
    expect(change.mock.calls).toEqual([
      [db, ORDER, 'delivered', now],
      [db, ORDER, 'cancelled', now],
    ]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(ORDER);
  });

  it('a website order, or one already settled, is settled: nothing to ask again', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await rewardsOnTillStatus(ORDER, 'cancelled', { change: async () => ({ appOrder: false, changed: false }) })).toBe(true);
    expect(await rewardsOnTillStatus(ORDER, 'cancelled', { change: async () => ({ appOrder: true, changed: false }) })).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it('never throws: a refusal, a failure, or no rewards database at all — each says it did not settle', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const refused = async () => {
      throw new HandlerError('unavailable', 'The app is not available right now. Try again later.');
    };
    await expect(rewardsOnTillStatus(ORDER, 'delivered', { change: refused })).resolves.toBe(false);
    const broken = async () => {
      throw new Error('connection reset');
    };
    await expect(rewardsOnTillStatus(ORDER, 'cancelled', { change: broken })).resolves.toBe(false);
    expect(errors).toHaveBeenCalledTimes(2);
    expect(errors.mock.calls[0]!.join(' ')).toContain('"code":"unavailable"');
    // The real server check over the real (lazy) database: the website has no TCP database here.
    await expect(rewardsOnTillStatus(ORDER, 'delivered')).resolves.toBe(false);
  });
});

describe('the bridge status route with the rewards hook', () => {
  it('answers the till exactly as before when the hook fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const seen: Array<[string, string]> = [];
    state.hook = async (_db, orderId, status) => {
      seen.push([orderId, status]);
      throw new Error('rw_orders does not exist');
    };
    expect(await push('delivered')).toEqual({ status: 200, body: { ok: true, data: { updated: true } } });
    // A real cancel too: the order is 'cancelled' on the site, so the nightly reconcile settles it later.
    expect(await push('cancelled')).toEqual({ status: 200, body: { ok: true, data: { updated: true } } });
    expect(seen).toEqual([
      [ORDER, 'delivered'],
      [ORDER, 'cancelled'],
    ]);
  });

  it('calls the hook only for a real change to delivered or cancelled', async () => {
    const seen: string[] = [];
    state.hook = async (_db, _orderId, status) => {
      seen.push(status);
      return { appOrder: false, changed: false };
    };
    expect(await push('preparing')).toEqual({ status: 200, body: { ok: true, data: { updated: true } } });
    expect(await push('cancelled')).toEqual({ status: 200, body: { ok: true, data: { updated: true } } });
    // Already final: no change, no hook — a replayed status, or a delivered push after a cancel.
    state.updated = [];
    state.found = [{ status: 'cancelled' }];
    expect(await push('delivered')).toEqual({ status: 200, body: { ok: true, data: { updated: false, finalStatus: 'cancelled' } } });
    expect(await push('cancelled')).toEqual({ status: 200, body: { ok: true, data: { updated: false, finalStatus: 'cancelled' } } });
    state.found = [{ status: 'delivered' }];
    expect(await push('out_for_delivery')).toEqual({ status: 200, body: { ok: true, data: { updated: false, finalStatus: 'delivered' } } });
    expect(seen).toEqual(['cancelled']);
  });

  it('APP CREDIT: a full refund after delivery settles the app order as cancelled; the tracker stays delivered', async () => {
    const seen: Array<[string, string]> = [];
    state.hook = async (_db, orderId, status) => {
      seen.push([orderId, status]);
      return { appOrder: true, changed: true };
    };
    state.updated = [];
    state.found = [{ status: 'delivered' }];
    // The till's answer is exactly as before (no update: the customer's order stays delivered) ...
    expect(await push('cancelled')).toEqual({ status: 200, body: { ok: true, data: { updated: false, finalStatus: 'delivered' } } });
    // ... and the rewards server gives the Cheese Cash back (it settles each order once itself).
    expect(seen).toEqual([[ORDER, 'cancelled']]);
  });

  it('APP CREDIT: the refund hook failing answers 503, so the till pushes the refund again; the retry settles it', async () => {
    // Nothing else would catch this one up: the order stays 'delivered' (the nightly reconcile never looks again), and a
    // till answered ok records the refund as told. A 503 leaves it unrecorded on the till, which pushes it next poll.
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const seen: string[] = [];
    let settled = false;
    state.hook = async (_db, _orderId, status) => {
      seen.push(status);
      if (seen.length === 1) throw new Error('connection reset');
      // The rewards server's own once-only check: the second retry finds it settled and writes nothing.
      const changed = !settled;
      settled = true;
      return { appOrder: true, changed };
    };
    state.updated = [];
    state.found = [{ status: 'delivered' }];
    expect(await push('cancelled')).toEqual({ status: 503, body: { ok: false, error: 'rewards_retry' } });
    expect(errors).toHaveBeenCalledTimes(1);
    // The till's next poll: settled now, and answered exactly as before.
    expect(await push('cancelled')).toEqual({ status: 200, body: { ok: true, data: { updated: false, finalStatus: 'delivered' } } });
    // A push after that (an answer the till never heard) changes nothing and is answered the same.
    expect(await push('cancelled')).toEqual({ status: 200, body: { ok: true, data: { updated: false, finalStatus: 'delivered' } } });
    expect(seen).toEqual(['cancelled', 'cancelled', 'cancelled']);
    expect(settled).toBe(true);
  });

  it('APP CREDIT: only the refund after delivery answers 503 on a failed hook; other final orders answer as before', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const seen: string[] = [];
    state.hook = async (_db, _orderId, status) => {
      seen.push(status);
      throw new Error('connection reset');
    };
    state.updated = [];
    // A delivered push for a cancelled order, an old status replayed for a delivered one: no hook, ok as before.
    state.found = [{ status: 'cancelled' }];
    expect(await push('delivered')).toEqual({ status: 200, body: { ok: true, data: { updated: false, finalStatus: 'cancelled' } } });
    state.found = [{ status: 'delivered' }];
    expect(await push('out_for_delivery')).toEqual({ status: 200, body: { ok: true, data: { updated: false, finalStatus: 'delivered' } } });
    expect(seen).toEqual([]);
  });
});
