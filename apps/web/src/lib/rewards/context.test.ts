/**
 * lib/rewards/context.ts: the rewards server's configuration from the Worker's secrets (lazy, cached, 503 while a
 * value is missing or malformed, SMS and Spin & Win always off), its database through the website's own postgres.js
 * pool (every value sent as text), each transaction on a one-connection client of its own (BEGIN … COMMIT), and the request and
 * dashboard contexts.
 * Test secrets are made at run time, never written down.
 */
import { randomBytes } from 'node:crypto';
import { HandlerError } from '@cheeseoclock/rewards-server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const client = vi.hoisted(() => ({
  calls: [] as Array<{ text: string; params: unknown[]; on: 'pool' | 'tx' }>,
  opened: 0,
  ended: 0,
  /** Statements handed to a transaction's client while another of its statements had not answered yet. */
  overlapped: 0,
  /** What COMMIT answers (Postgres answers ROLLBACK when the transaction had failed). */
  commitAnswer: 'COMMIT',
  /** The connection closes while this statement runs (it fails with CONNECTION_CLOSED), or right after it answered. */
  dropDuring: null as string | null,
  dropAfter: null as string | null,
  /** A client whose queries postgres.js would not route through query.handler (another postgres.js). */
  unroutable: false,
  throwOnGet: null as Error | null,
}));
vi.mock('@/lib/db', () => {
  const answer = (text: string) => Object.assign([{ n: '1' }], { command: text === 'COMMIT' ? client.commitAnswer : text.split(' ')[0] });
  const pool = {
    unsafe: (text: string, params: unknown[] = []) => {
      client.calls.push({ text, params, on: 'pool' });
      return Promise.resolve(answer(text));
    },
    // postgres.js's own, never used: begin never takes its connection under max_pipeline 0, and reserve() never
    // answers when it must open one without a type lookup (lib/db.ts pgTransactionClient).
    begin: () => Promise.reject(new Error('postgres.js begin: never use it')),
    reserve: () => Promise.reject(new Error('postgres.js reserve: never use it')),
  };
  // A transaction's own one-connection client, shaped as postgres.js 3.4.9's: execute() routes the statement through
  // query.handler a microtask later (Query.handle's `await 1`), and query.reject fails it.
  const txClient = (onclose: () => void) => {
    client.opened += 1;
    let running = 0;
    return {
      unsafe: (text: string, params: unknown[] = []) => {
        let started: Promise<unknown> | null = null;
        const run = () => {
          started ??= (async () => {
            client.calls.push({ text, params, on: 'tx' });
            if (running > 0) client.overlapped += 1;
            running += 1;
            await new Promise((r) => setTimeout(r, 1));
            running -= 1;
            if (client.dropDuring === text) {
              onclose();
              throw Object.assign(new Error('write CONNECTION_CLOSED'), { code: 'CONNECTION_CLOSED' });
            }
            if (text === 'COMMIT' && client.commitAnswer === 'THROW_PG') {
              throw Object.assign(new Error('could not serialize access'), { severity: 'ERROR', code: '40001' });
            }
            if (client.dropAfter === text) setTimeout(onclose, 0);
            return answer(text);
          })();
          return started;
        };
        let settle!: { ok: (v: unknown) => void; bad: (e: unknown) => void };
        const answered = new Promise<unknown>((ok, bad) => (settle = { ok, bad }));
        let executed = false;
        const query = {
          handler: () => void run().then(settle.ok, settle.bad),
          reject: (e: unknown) => settle.bad(e),
          execute() {
            if (!executed) {
              executed = true;
              void Promise.resolve().then(() => query.handler());
            }
            return query;
          },
          then: (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => (query.execute(), answered.then(ok, bad)),
        };
        if (client.unroutable) return { execute: () => undefined, then: answered.then.bind(answered) };
        return query;
      },
      end: async () => {
        client.ended += 1;
      },
    };
  };
  return {
    pgClient: () => {
      if (client.throwOnGet) throw client.throwOnGet;
      return pool;
    },
    pgTransactionClient: txClient,
    sql: () => () => Promise.resolve([]),
  };
});

const { appContext, bearerToken, clientIp, dashboardOwnerContext, DEFAULT_REFERRAL_BASE, rewardsConfig, rewardsDb } = await import('./context');

const secret = () => randomBytes(32).toString('base64url');

beforeEach(() => {
  vi.stubEnv('REWARDS_HASH_SECRET', secret());
  vi.stubEnv('REWARDS_OWNER_PHONES', '');
  vi.stubEnv('REWARDS_REVIEW_PHONES', '');
  vi.stubEnv('REWARDS_REFERRAL_BASE', '');
  client.calls = [];
  client.opened = 0;
  client.ended = 0;
  client.overlapped = 0;
  client.commitAnswer = 'COMMIT';
  client.dropDuring = null;
  client.dropAfter = null;
  client.unroutable = false;
  client.throwOnGet = null;
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const unavailable = (run: () => unknown) => {
  try {
    run();
  } catch (e) {
    expect(e).toBeInstanceOf(HandlerError);
    expect((e as HandlerError).code).toBe('unavailable');
    expect((e as HandlerError).status).toBe(503);
    return;
  }
  throw new Error('expected 503 unavailable');
};

describe('rewardsConfig', () => {
  it('reads the secrets, keeps SMS and Spin & Win off, and defaults the referral address to www', () => {
    vi.stubEnv('REWARDS_REVIEW_PHONES', ' +923001234567 , +923007654321 ');
    const config = rewardsConfig();
    expect(config).toMatchObject({
      ownerPhones: [],
      reviewPhones: ['+923001234567', '+923007654321'],
      referralBase: DEFAULT_REFERRAL_BASE,
      shopWhatsApp: '923009367865',
      smsSignIn: false,
      spinCleared: false,
    });
    expect(DEFAULT_REFERRAL_BASE).toBe('https://www.cheeseoclock.net/r/');
    expect(rewardsConfig()).toBe(config); // made once, kept while nothing changes
    vi.stubEnv('REWARDS_REFERRAL_BASE', 'https://www.cheeseoclock.net/invite/');
    expect(rewardsConfig().referralBase).toBe('https://www.cheeseoclock.net/invite/');
  });

  it('answers 503 without the hash secret, with a short one, or with a malformed phone, and logs no value', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.stubEnv('REWARDS_HASH_SECRET', '');
    unavailable(() => rewardsConfig());
    const short = randomBytes(8).toString('hex');
    vi.stubEnv('REWARDS_HASH_SECRET', short);
    unavailable(() => rewardsConfig());
    vi.stubEnv('REWARDS_HASH_SECRET', secret());
    vi.stubEnv('REWARDS_OWNER_PHONES', '03001234567');
    unavailable(() => rewardsConfig());
    vi.stubEnv('REWARDS_OWNER_PHONES', '+923001234567');
    vi.stubEnv('REWARDS_REVIEW_PHONES', '+923001234567');
    unavailable(() => rewardsConfig()); // a review phone is never an owner phone
    const logged = JSON.stringify(log.mock.calls);
    expect(logged).not.toContain(short);
    expect(logged).not.toContain('03001234567');
    expect(logged).not.toContain('+923001234567');
  });
});

describe('rewardsDb', () => {
  it('sends every value as text through the website’s pool, and runs a transaction on a one-connection client of its own', async () => {
    const db = rewardsDb();
    const at = new Date('2026-12-05T21:00:00.000Z');
    await db.query('SELECT $1, $2, $3, $4, $5, $6', [7, true, null, at, 'x', { a: 1 }]);
    expect(client.calls.at(-1)).toMatchObject({ on: 'pool', params: ['7', 'true', null, '2026-12-05T21:00:00.000Z', 'x', '{"a":1}'] });
    client.calls = [];
    const rows = await db.tx(async (tx) => {
      await tx.tx(async (inner) => inner.query('SELECT 2')); // a nested transaction joins the outer one
      return tx.query('SELECT 3', [4]);
    });
    expect([...rows]).toEqual([{ n: '1' }]);
    expect(client.calls.map((c) => [c.on, c.text])).toEqual([
      ['tx', 'BEGIN'],
      ['tx', 'SELECT 2'],
      ['tx', 'SELECT 3'],
      ['tx', 'COMMIT'],
    ]);
    expect(client.calls[2]!.params).toEqual(['4']);
    expect([client.opened, client.ended]).toEqual([1, 1]);
  });

  it('hands the transaction’s statements over one at a time, even when the work sends two at once', async () => {
    const db = rewardsDb();
    await db.tx(async (tx) => Promise.all([tx.query('SELECT 1'), tx.query('SELECT 2'), tx.query('SELECT 3')]));
    expect(client.calls.map((c) => c.text)).toEqual(['BEGIN', 'SELECT 1', 'SELECT 2', 'SELECT 3', 'COMMIT']);
    expect(client.overlapped).toBe(0);
  });

  it('rolls back when the work throws, and ends its client', async () => {
    const db = rewardsDb();
    await expect(
      db.tx(async (tx) => {
        await tx.query('INSERT 1');
        throw new Error('the handler refused');
      }),
    ).rejects.toThrow('the handler refused');
    expect(client.calls.map((c) => c.text)).toEqual(['BEGIN', 'INSERT 1', 'ROLLBACK']);
    expect([client.opened, client.ended]).toEqual([1, 1]);
  });

  it('a COMMIT Postgres refused fails the transaction, and its client is ended', async () => {
    client.commitAnswer = 'THROW_PG';
    await expect(rewardsDb().tx(async (tx) => tx.query('INSERT 1'))).rejects.toMatchObject({ code: '40001' });
    expect(client.ended).toBe(1);
  });

  it('a connection that closes during a statement: nothing more is sent, not even ROLLBACK, and the error comes back', async () => {
    client.dropDuring = 'INSERT 1';
    await expect(
      rewardsDb().tx(async (tx) => {
        await tx.query('INSERT 1');
        await tx.query('INSERT 2');
      }),
    ).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' });
    expect(client.calls.map((c) => c.text)).toEqual(['BEGIN', 'INSERT 1']);
    expect(client.ended).toBe(1);
  });

  it('a connection that closes between statements: the next one fails at once instead of being sent (never outside the transaction)', async () => {
    client.dropAfter = 'INSERT 1';
    await expect(
      rewardsDb().tx(async (tx) => {
        await tx.query('INSERT 1');
        await new Promise((r) => setTimeout(r, 5)); // the close arrives meanwhile
        await tx.query('INSERT 2');
      }),
    ).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' });
    expect(client.calls.map((c) => c.text)).toEqual(['BEGIN', 'INSERT 1']);
    expect(client.ended).toBe(1);
  });

  it('fails when Postgres turned the COMMIT into a ROLLBACK (an error caught inside the work), never claims it kept', async () => {
    client.commitAnswer = 'ROLLBACK';
    await expect(rewardsDb().tx(async (tx) => tx.query('INSERT 1'))).rejects.toThrow(/not committed \(ROLLBACK\)/);
    expect(client.ended).toBe(1);
  });

  it('refuses to run a transaction at all when postgres.js no longer routes through query.handler (never unguarded)', async () => {
    client.unroutable = true;
    await expect(rewardsDb().tx(async (tx) => tx.query('INSERT 1'))).rejects.toThrow(/refusing to run the transaction unguarded/);
    expect(client.calls).toEqual([]);
    expect(client.ended).toBe(1);
  });

  it('answers 503 when the website has no TCP database (the Neon HTTP driver)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    client.throwOnGet = new Error('pgClient() needs a TCP Postgres');
    const db = rewardsDb(); // nothing happens until it is used
    await expect(db.query('SELECT 1')).rejects.toMatchObject({ code: 'unavailable' });
  });
});

describe('the request context', () => {
  it('reads the bearer token and Cloudflare’s client address, never x-forwarded-for', () => {
    const req = (headers: Record<string, string>) => new Request('https://site.test/api/app/v1/me', { headers });
    const token = randomBytes(24).toString('base64url');
    expect(bearerToken(req({ authorization: `Bearer ${token}` }))).toBe(token);
    expect(bearerToken(req({ authorization: `bearer   ${token}` }))).toBe(token);
    expect(bearerToken(req({ authorization: `Basic ${token}` }))).toBeNull();
    expect(bearerToken(req({}))).toBeNull();
    expect(clientIp(req({ 'cf-connecting-ip': '203.0.113.9', 'x-real-ip': '10.0.0.1', 'x-forwarded-for': '1.1.1.1' }))).toBe('203.0.113.9');
    expect(clientIp(req({ 'x-real-ip': '10.0.0.1', 'x-forwarded-for': '1.1.1.1' }))).toBe('10.0.0.1');
    expect(clientIp(req({ 'x-forwarded-for': '1.1.1.1' }))).toBe('unknown');
  });

  it('builds the handler context: the shop’s rules, no SMS, the clock passed in', () => {
    const now = new Date('2026-12-05T12:00:00.000Z');
    const ctx = appContext(new Request('https://site.test/api/app/v1/menu', { headers: { 'cf-connecting-ip': '203.0.113.9' } }), now);
    expect(ctx.now).toBe(now);
    expect(ctx.auth).toEqual({ token: null, ip: '203.0.113.9' });
    expect(ctx.sms.available).toBe(false);
    expect(typeof ctx.shop.priceCart).toBe('function');
    expect(ctx.config.spinCleared).toBe(false);
    expect(ctx.owner).toBeUndefined();
  });

  it('is 503 while the configuration is missing', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.stubEnv('REWARDS_HASH_SECRET', '');
    unavailable(() => appContext(new Request('https://site.test/api/app/v1/menu')));
  });
});

describe('dashboardOwnerContext', () => {
  const loginId = '01a0ed81-0000-7000-8000-000000000001';
  it('acts as the dashboard owner login', () => {
    const ctx = dashboardOwnerContext({ loginId, displayName: '  Shop Owner  ', role: 'owner' });
    expect(ctx.owner).toEqual({ kind: 'dashboard', dashLoginId: loginId, name: 'Shop Owner' });
    expect(ctx.config.spinCleared).toBe(false);
  });

  it('refuses a manager', () => {
    expect(() => dashboardOwnerContext({ loginId, displayName: 'Manager', role: 'manager' })).toThrow(HandlerError);
    try {
      dashboardOwnerContext({ loginId, displayName: 'Manager', role: 'manager' });
    } catch (e) {
      expect((e as HandlerError).code).toBe('forbidden');
    }
  });
});
