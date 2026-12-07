/**
 * The till's status push and the rewards app (map s09): after POST /api/bridge/orders/[id]/status has changed an order
 * to delivered or cancelled, the rewards server settles an app order's Cheese Cash. Every other status is left alone,
 * and a failure there never changes the till's answer. The bridge secret is made at run time.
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
      await rewardsOnTillStatus(ORDER, status, { change, db: () => db, now: () => now });
    }
    expect(change).not.toHaveBeenCalled();
    await rewardsOnTillStatus(ORDER, 'delivered', { change, db: () => db, now: () => now });
    await rewardsOnTillStatus(ORDER, 'cancelled', { change, db: () => db, now: () => now });
    expect(change.mock.calls).toEqual([
      [db, ORDER, 'delivered', now],
      [db, ORDER, 'cancelled', now],
    ]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(ORDER);
  });

  it('never throws: a refusal, a failure, or no rewards database at all', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const refused = async () => {
      throw new HandlerError('unavailable', 'The app is not available right now. Try again later.');
    };
    await expect(rewardsOnTillStatus(ORDER, 'delivered', { change: refused })).resolves.toBeUndefined();
    const broken = async () => {
      throw new Error('connection reset');
    };
    await expect(rewardsOnTillStatus(ORDER, 'cancelled', { change: broken })).resolves.toBeUndefined();
    expect(errors).toHaveBeenCalledTimes(2);
    expect(errors.mock.calls[0]!.join(' ')).toContain('"code":"unavailable"');
    // The real server check over the real (lazy) database: the website has no TCP database here.
    await expect(rewardsOnTillStatus(ORDER, 'delivered')).resolves.toBeUndefined();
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
    expect(seen).toEqual([[ORDER, 'delivered']]);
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

  it('APP CREDIT: the refund hook failing never changes the till’s answer', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    state.hook = async () => {
      throw new Error('connection reset');
    };
    state.updated = [];
    state.found = [{ status: 'delivered' }];
    expect(await push('cancelled')).toEqual({ status: 200, body: { ok: true, data: { updated: false, finalStatus: 'delivered' } } });
  });
});
