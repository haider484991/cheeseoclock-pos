/**
 * /api/app/v1/[...path]: the rewards app's API as one route. Method and path come from the contract (ENDPOINTS), the
 * owner's endpoints are not served (404), a body only where the endpoint takes one (JSON, 32 KB at most), the
 * Idempotency-Key header goes through, every answer is no-store and noindex, and a missing secret answers 503.
 * The handlers themselves are packages/rewards-server's (tested there): here `handle` is a stand-in.
 */
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({
  handled: [] as Array<{ name: string; input: { params?: Record<string, string>; body?: unknown; idempotencyKey?: string | null } }>,
  answer: { status: 200, body: { ok: true, data: { fine: true } } } as { status: number; body: unknown },
}));
vi.mock('@cheeseoclock/rewards-server', async (actual) => ({
  ...(await actual<typeof import('@cheeseoclock/rewards-server')>()),
  handle: async (name: string, _ctx: unknown, input: (typeof calls.handled)[number]['input']) => {
    calls.handled.push({ name, input });
    return calls.answer;
  },
}));
vi.mock('@/lib/db', () => ({
  sql: () => () => Promise.resolve([]),
  pgClient: () => {
    throw new Error('no database in these tests');
  },
}));

const route = await import('./route');

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';
async function call(method: Method, path: string, init: { body?: string; headers?: Record<string, string> } = {}) {
  const req = new Request(`https://www.cheeseoclock.net/api/app/v1/${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...init.headers },
    body: init.body,
  });
  const res = await route[method](req, { params: { path: path.split('/') } });
  return { res, json: (await res.json()) as { ok: boolean; error?: { code: string; message: string }; data?: unknown } };
}

beforeEach(() => {
  vi.stubEnv('REWARDS_HASH_SECRET', randomBytes(32).toString('base64url'));
  calls.handled = [];
  calls.answer = { status: 200, body: { ok: true, data: { fine: true } } };
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('the app API route', () => {
  it('maps method and path to the contract’s endpoint, with its path parameters', async () => {
    const config = await call('GET', 'config');
    expect(config.res.status).toBe(200);
    expect(config.json).toEqual({ ok: true, data: { fine: true } });
    expect(config.res.headers.get('cache-control')).toBe('no-store');
    expect(config.res.headers.get('x-robots-tag')).toBe('noindex');
    await call('GET', 'orders/0193a0b2-1111-7000-8000-000000000001');
    await call('GET', 'auth/check/abc');
    await call('DELETE', 'me/addresses/addr-1');
    await call('GET', 'menu');
    expect(calls.handled.map((c) => [c.name, c.input.params])).toEqual([
      ['appConfig', {}],
      ['order', { id: '0193a0b2-1111-7000-8000-000000000001' }],
      ['authCheck', { id: 'abc' }],
      ['deleteAddress', { id: 'addr-1' }],
      ['menu', {}],
    ]);
    // No body is read for an endpoint that takes none.
    expect(calls.handled.every((c) => c.input.body === undefined)).toBe(true);
  });

  it('passes the JSON body and the Idempotency-Key header through', async () => {
    const key = crypto.randomUUID();
    const body = { fulfilment: 'pickup', lines: [{ itemId: 'x', qty: 1, choices: [] }] };
    await call('POST', 'orders', { body: JSON.stringify(body), headers: { 'idempotency-key': key } });
    expect(calls.handled.at(-1)).toEqual({ name: 'placeOrder', input: { params: {}, body, idempotencyKey: key } });
    await call('POST', 'auth/start', { body: '{"phone":"03001234567"}' });
    expect(calls.handled.at(-1)!.input.idempotencyKey).toBeNull();
  });

  it('answers 404 for an unknown path and for every owner endpoint, 405 for a known path with the wrong method', async () => {
    for (const [method, path] of [
      ['GET', 'nothing-here'],
      ['GET', 'orders/a/b'],
      ['GET', 'owner/summary'],
      ['PATCH', 'owner/settings'],
      ['GET', 'owner/queue'],
      ['POST', 'owner/queue/abc'],
    ] as const) {
      const r = await call(method, path, method === 'GET' ? {} : { body: '{}' });
      expect(r.res.status, `${method} ${path}`).toBe(404);
      expect(r.json.error?.code).toBe('not_found');
    }
    const wrong = await call('DELETE', 'menu');
    expect(wrong.res.status).toBe(405);
    expect(wrong.res.headers.get('allow')).toBe('GET');
    expect(calls.handled).toEqual([]);
  });

  it('refuses a body that is not JSON (400) or over 32 KB (413), before any handler', async () => {
    const bad = await call('POST', 'auth/start', { body: '{"phone": ' });
    expect(bad.res.status).toBe(400);
    expect(bad.json.error?.code).toBe('bad_request');
    const big = await call('POST', 'quote', { body: JSON.stringify({ pad: 'x'.repeat(33 * 1024) }) });
    expect(big.res.status).toBe(413);
    expect(calls.handled).toEqual([]);
  });

  it('answers 503 unavailable while the rewards secret is missing, and the handler never runs', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.stubEnv('REWARDS_HASH_SECRET', '');
    const r = await call('GET', 'menu');
    expect(r.res.status).toBe(503);
    expect(r.json).toEqual({ ok: false, error: { code: 'unavailable', message: 'The app is not available right now. Try again later.' } });
    expect(r.res.headers.get('cache-control')).toBe('no-store');
    expect(calls.handled).toEqual([]);
  });

  it('answers with the handler’s status and logs a 500 by endpoint name', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    calls.answer = { status: 409, body: { ok: false, error: { code: 'shop_closed', message: 'Closed' } } };
    expect((await call('GET', 'menu')).res.status).toBe(409);
    expect(log).not.toHaveBeenCalled();
    calls.answer = { status: 500, body: { ok: false, error: { code: 'internal', message: 'Something went wrong. Try again.' } } };
    expect((await call('GET', 'me')).res.status).toBe(500);
    expect(log.mock.calls.flat().join(' ')).toContain('me answered 500');
  });
});
