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
  /** `no`: which transaction client (1 for the first opened). */
  calls: [] as Array<{ text: string; params: unknown[]; on: 'pool' | 'tx'; no?: number }>,
  opened: 0,
  ended: 0,
  /** The timeout each end() was given (0: destroy at once). */
  endTimeouts: [] as Array<number | undefined>,
  /** The idle timeout (seconds) each transaction client was opened with. */
  idleTimeouts: [] as number[],
  /** Statements handed to a transaction's client while another of its statements had not answered yet. */
  overlapped: 0,
  /** What COMMIT answers (Postgres answers ROLLBACK when the transaction had failed). */
  commitAnswer: 'COMMIT',
  /** The connection closes while this statement runs (it fails with CONNECTION_CLOSED), or right after it answered. */
  dropDuring: null as string | null,
  dropAfter: null as string | null,
  /** The connection closes after execute() handed this statement over, before postgres.js routes it. */
  dropInGap: null as string | null,
  /** This statement never answers (until the client is destroyed). */
  hangDuring: null as string | null,
  /** BEGIN answers only after this long (a slow connection). */
  beginDelayMs: 0,
  /** Client n's BEGIN answers after beginAfter[n - 1] ms, or never; at once when absent. */
  beginAfter: [] as Array<number | 'never'>,
  /** The BEGIN of the first this-many clients fails at the connection (CONNECTION_CLOSED, no severity). */
  beginDrops: 0,
  /** Postgres refuses this statement (an error with a severity). */
  pgErrorOn: null as string | null,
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
  const txClient = (onclose: () => void, idleTimeout: number) => {
    client.opened += 1;
    const no = client.opened;
    client.idleTimeouts.push(idleTimeout);
    let running = 0;
    const inflight = new Set<(e: unknown) => void>();
    return {
      unsafe: (text: string, params: unknown[] = []) => {
        let started: Promise<unknown> | null = null;
        const run = () => {
          started ??= (async () => {
            client.calls.push({ text, params, on: 'tx', no });
            if (running > 0) client.overlapped += 1;
            running += 1;
            await new Promise((r) => setTimeout(r, 1));
            if (client.hangDuring === text) await new Promise(() => undefined);
            if (text === 'BEGIN' && client.beginDelayMs > 0) await new Promise((r) => setTimeout(r, client.beginDelayMs));
            const after = text === 'BEGIN' ? client.beginAfter[no - 1] : undefined;
            if (after === 'never') await new Promise(() => undefined);
            if (typeof after === 'number') await new Promise((r) => setTimeout(r, after));
            running -= 1;
            if (client.pgErrorOn === text) {
              throw Object.assign(new Error('sorry, too many clients already'), { severity: 'FATAL', code: '53300' });
            }
            if (text === 'BEGIN' && no <= client.beginDrops) {
              onclose();
              throw Object.assign(new Error('write CONNECTION_CLOSED'), { code: 'CONNECTION_CLOSED' });
            }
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
        inflight.add(settle.bad);
        const done = () => inflight.delete(settle.bad);
        void answered.then(done, done);
        let executed = false;
        const query = {
          handler: (_routed: unknown) => void run().then(settle.ok, settle.bad),
          reject: (e: unknown) => settle.bad(e),
          execute() {
            if (!executed) {
              executed = true;
              if (client.dropInGap === text) onclose();
              void Promise.resolve().then(() => query.handler(query));
            }
            return query;
          },
          then: (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => (query.execute(), answered.then(ok, bad)),
        };
        if (client.unroutable) return { execute: () => undefined, then: answered.then.bind(answered) };
        return query;
      },
      // As postgres.js's: timeout 0 destroys the connection, failing what is in flight.
      end: async (o?: { timeout?: number }) => {
        client.ended += 1;
        client.endTimeouts.push(o?.timeout);
        if (o?.timeout === 0) {
          for (const bad of inflight) bad(Object.assign(new Error('write CONNECTION_DESTROYED'), { code: 'CONNECTION_DESTROYED' }));
        }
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

const {
  appContext,
  bearerToken,
  clientIp,
  dashboardOwnerContext,
  DEFAULT_REFERRAL_BASE,
  rewardsConfig,
  rewardsDb,
  TX_CONNECT_ATTEMPTS,
  TX_CONNECT_MS,
  TX_DEADLINE_MS,
  txIdleSeconds,
} = await import('./context');

const secret = () => randomBytes(32).toString('base64url');

beforeEach(() => {
  vi.stubEnv('REWARDS_HASH_SECRET', secret());
  vi.stubEnv('REWARDS_OWNER_PHONES', '');
  vi.stubEnv('REWARDS_REVIEW_PHONES', '');
  vi.stubEnv('REWARDS_REFERRAL_BASE', '');
  client.calls = [];
  client.opened = 0;
  client.ended = 0;
  client.endTimeouts = [];
  client.idleTimeouts = [];
  client.overlapped = 0;
  client.commitAnswer = 'COMMIT';
  client.dropDuring = null;
  client.dropAfter = null;
  client.dropInGap = null;
  client.hangDuring = null;
  client.beginDelayMs = 0;
  client.beginAfter = [];
  client.beginDrops = 0;
  client.pgErrorOn = null;
  client.unroutable = false;
  client.throwOnGet = null;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

type Settled<T> = { ok: true; value: T; at: number } | { ok: false; error: unknown; at: number };

/**
 * `run` on a fake clock, so the real bounds (TX_CONNECT_MS, TX_DEADLINE_MS) are tested as they are, to the millisecond:
 * `to(ms)` plays the clock out to `ms` after the start; `outcome` is how `run` settled, and at what ms (null: not yet).
 */
function onFakeClock<T>(run: () => Promise<T>) {
  vi.useFakeTimers();
  const start = Date.now();
  let outcome: Settled<T> | null = null;
  void run().then(
    (value) => (outcome = { ok: true, value, at: Date.now() - start }),
    (error: unknown) => (outcome = { ok: false, error, at: Date.now() - start }),
  );
  return {
    to: async (ms: number) => {
      await vi.advanceTimersByTimeAsync(start + ms - Date.now());
    },
    outcome: (): Settled<T> | null => outcome,
  };
}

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
    expect(client.endTimeouts).toEqual([1]); // a healthy connection says goodbye
    expect(client.idleTimeouts).toEqual([16]); // longer than the 15 s deadline: never closes a transaction itself
    expect(TX_DEADLINE_MS).toBe(15_000);
    // A second client beside a slow first at 5 s, TX_CONNECT at 10 s: the transaction at most 10 s + 15 s of work.
    expect([TX_CONNECT_MS, TX_CONNECT_ATTEMPTS]).toEqual([5_000, 2]);
    expect(txIdleSeconds(200)).toBe(2);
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
    expect(client.endTimeouts).toEqual([0]); // a closed one has nothing to wait for
  });

  it('a connection that closes after a statement was handed over but before postgres.js routes it: refused there, never sent', async () => {
    client.dropInGap = 'INSERT 2';
    await expect(
      rewardsDb().tx(async (tx) => {
        await tx.query('INSERT 1');
        await tx.query('INSERT 2');
      }),
    ).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' });
    expect(client.calls.map((c) => c.text)).toEqual(['BEGIN', 'INSERT 1']);
    expect(client.endTimeouts).toEqual([0]);
  });

  it('a statement a branch of the work sends after the work failed is refused, never run on its own after the ROLLBACK', async () => {
    let late: Promise<unknown> | undefined;
    await expect(
      rewardsDb().tx(async (tx) => {
        await tx.query('INSERT 1');
        // A branch the work does not wait for (its outcome kept, so nothing goes unhandled meanwhile).
        late = new Promise((r) => setTimeout(r, 0)).then(() => tx.query('INSERT LATE')).then(() => 'ran', (e: unknown) => e);
        throw new Error('the handler refused');
      }),
    ).rejects.toThrow('the handler refused');
    expect(await late).toMatchObject({ message: expect.stringMatching(/after its transaction ended/) });
    expect(client.calls.map((c) => c.text)).toEqual(['BEGIN', 'INSERT 1', 'ROLLBACK']);
  });

  it('a statement sent after the work returned is refused too (the COMMIT is the last thing sent)', async () => {
    let late: Promise<unknown> | undefined;
    await rewardsDb().tx(async (tx) => {
      await tx.query('INSERT 1');
      late = new Promise((r) => setTimeout(r, 0)).then(() => tx.query('INSERT LATE')).then(() => 'ran', (e: unknown) => e);
    });
    expect(await late).toMatchObject({ message: expect.stringMatching(/after its transaction ended/) });
    expect(client.calls.map((c) => c.text)).toEqual(['BEGIN', 'INSERT 1', 'COMMIT']);
  });

  it('a statement that never answers: past the deadline the client is destroyed and the transaction fails, with no ROLLBACK', async () => {
    client.hangDuring = 'INSERT 1';
    const started = Date.now();
    await expect(rewardsDb({ txDeadlineMs: 30 }).tx(async (tx) => tx.query('INSERT 1'))).rejects.toMatchObject({
      code: 'TX_DEADLINE',
      message: expect.stringContaining('(statements answered: 1; a statement unanswered)'), // BEGIN; INSERT 1 hung
    });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(client.calls.map((c) => c.text)).toEqual(['BEGIN', 'INSERT 1']);
    expect(client.endTimeouts).toEqual([0, 0]);
  });

  it('work waiting on something else (not its own statement) past the deadline: the transaction fails at the deadline all the same, and the work can send nothing more', async () => {
    let release!: () => void;
    const elsewhere = new Promise<void>((r) => (release = r)); // the shop's menu through the request pool, say
    let after: Promise<unknown> | undefined;
    const started = Date.now();
    await expect(
      rewardsDb({ txDeadlineMs: 30 }).tx(async (tx) => {
        await tx.query('INSERT 1');
        await elsewhere;
        after = tx.query('INSERT 2').then(() => 'ran', (e: unknown) => e);
        await after;
      }),
    ).rejects.toMatchObject({ code: 'TX_DEADLINE', message: expect.stringContaining('(statements answered: 2; no statement in flight)') });
    expect(Date.now() - started).toBeLessThan(2_000);
    release();
    await new Promise((r) => setTimeout(r, 10));
    expect(await after).toMatchObject({ message: expect.stringMatching(/after its transaction ended/) });
    expect(client.calls.map((c) => c.text)).toEqual(['BEGIN', 'INSERT 1']); // no ROLLBACK on a destroyed client either
    expect(client.endTimeouts).toEqual([0, 0]);
  });

  const sent = () => client.calls.map((c) => [c.no, c.text]);

  it('a slow but working connection (BEGIN answered at 7 s): a second client opens at 5 s beside it, the first still wins, and the second is destroyed having sent only BEGIN', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    client.beginAfter = [7_000, 'never'];
    const clock = onFakeClock(() => rewardsDb().tx(async (tx) => tx.query('INSERT 1')));
    await clock.to(4_999);
    expect(client.opened).toBe(1);
    expect(warn).not.toHaveBeenCalled();
    await clock.to(5_000);
    expect(sent()).toEqual([
      [1, 'BEGIN'],
      [2, 'BEGIN'],
    ]);
    expect(warn).toHaveBeenCalledTimes(1);
    await clock.to(30_000);
    // Before the hedge this failed with TX_CONNECT at 10 s: the first client was destroyed at 5 s.
    expect(clock.outcome()).toMatchObject({ ok: true, value: [{ n: '1' }] });
    expect(clock.outcome()!.at).toBeGreaterThanOrEqual(7_000);
    expect(clock.outcome()!.at).toBeLessThan(7_100);
    expect(sent()).toEqual([
      [1, 'BEGIN'],
      [2, 'BEGIN'],
      [1, 'INSERT 1'],
      [1, 'COMMIT'],
    ]);
    expect([client.opened, client.ended]).toEqual([2, 2]);
    expect(client.endTimeouts).toEqual([0, 1]); // the second destroyed the moment the first answered; the first says goodbye
  });

  it('a second client that answers first runs the whole transaction; the first, still opening, is destroyed having sent only BEGIN', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    client.beginAfter = ['never']; // the second answers at once
    const clock = onFakeClock(() => rewardsDb().tx(async (tx) => tx.query('INSERT 1')));
    await clock.to(30_000);
    expect(clock.outcome()).toMatchObject({ ok: true, value: [{ n: '1' }] });
    expect(clock.outcome()!.at).toBeGreaterThanOrEqual(5_000);
    expect(clock.outcome()!.at).toBeLessThan(5_100);
    // Only BEGIN went out on the first: nothing of the transaction is ever run twice.
    expect(sent()).toEqual([
      [1, 'BEGIN'],
      [2, 'BEGIN'],
      [2, 'INSERT 1'],
      [2, 'COMMIT'],
    ]);
    expect([client.opened, client.ended]).toEqual([2, 2]);
    expect(client.endTimeouts).toEqual([0, 1]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('a loser whose BEGIN would answer later is already destroyed: it never answers, and nothing more is sent on it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    client.beginAfter = [7_000, 8_000];
    const clock = onFakeClock(() => rewardsDb().tx(async (tx) => tx.query('INSERT 1')));
    await clock.to(60_000);
    expect(clock.outcome()).toMatchObject({ ok: true });
    expect(sent()).toEqual([
      [1, 'BEGIN'],
      [2, 'BEGIN'],
      [1, 'INSERT 1'],
      [1, 'COMMIT'],
    ]);
    expect(client.endTimeouts).toEqual([0, 1]);
  });

  it('neither BEGIN answers: TX_CONNECT at 2 × TX_CONNECT_MS (10 s), not before, both clients destroyed with nothing but BEGIN sent', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    client.beginAfter = ['never', 'never'];
    const clock = onFakeClock(() => rewardsDb().tx(async (tx) => tx.query('INSERT 1')));
    await clock.to(9_999);
    expect(clock.outcome()).toBeNull();
    await clock.to(10_000);
    expect(clock.outcome()).toMatchObject({
      ok: false,
      at: 10_000,
      error: {
        code: 'TX_CONNECT',
        message: expect.stringContaining('within 10000 ms (2 clients tried) (statements answered: 0; a statement unanswered)'),
      },
    });
    expect(sent()).toEqual([
      [1, 'BEGIN'],
      [2, 'BEGIN'],
    ]);
    expect([client.opened, client.endTimeouts]).toEqual([2, [0, 0, 0, 0]]);
  });

  it('a BEGIN that fails at the connection (CONNECTION_CLOSED, no severity): a second client opens at once and runs the whole transaction, exactly once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    client.beginDrops = 1;
    const clock = onFakeClock(() => rewardsDb().tx(async (tx) => tx.query('INSERT 1')));
    await clock.to(30_000);
    expect(clock.outcome()).toMatchObject({ ok: true, value: [{ n: '1' }] });
    expect(clock.outcome()!.at).toBeLessThan(100); // at once, not at TX_CONNECT_MS
    expect(sent()).toEqual([
      [1, 'BEGIN'],
      [2, 'BEGIN'],
      [2, 'INSERT 1'],
      [2, 'COMMIT'],
    ]);
    expect(client.opened).toBe(2);
    expect(client.endTimeouts).toEqual([0, 1]); // the broken one at once, the second says goodbye
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('CONNECTION_CLOSED');
  });

  it('both BEGINs fail at the connection: that error, with two clients tried and nothing but BEGIN sent', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    client.beginDrops = 2;
    await expect(rewardsDb().tx(async (tx) => tx.query('INSERT 1'))).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' });
    expect(sent()).toEqual([
      [1, 'BEGIN'],
      [2, 'BEGIN'],
    ]);
    expect([client.opened, client.endTimeouts]).toEqual([2, [0, 0]]);
  });

  it('the work’s deadline counts from BEGIN answered: a slow connection takes nothing from it', async () => {
    client.beginDelayMs = 80; // longer than the whole deadline below
    await expect(rewardsDb({ txDeadlineMs: 50, txConnectMs: 2_000 }).tx(async (tx) => tx.query('INSERT 1'))).resolves.toEqual([{ n: '1' }]);
    expect(client.calls.map((c) => c.text)).toEqual(['BEGIN', 'INSERT 1', 'COMMIT']);
    expect(client.opened).toBe(1);
  });

  it('a BEGIN Postgres refuses fails at once: no second client', async () => {
    client.pgErrorOn = 'BEGIN';
    await expect(rewardsDb({ txConnectMs: 30 }).tx(async (tx) => tx.query('INSERT 1'))).rejects.toMatchObject({ code: '53300' });
    expect(client.calls.map((c) => c.text)).toEqual(['BEGIN']);
    expect([client.opened, client.ended]).toEqual([1, 1]);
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

  it('clears Spin & Win only for REWARDS_SPIN_CLEARED exactly "true"', () => {
    const at = () => appContext(new Request('https://site.test/api/app/v1/menu')).config.spinCleared;
    vi.stubEnv('REWARDS_SPIN_CLEARED', 'true');
    expect(at()).toBe(true);
    vi.stubEnv('REWARDS_SPIN_CLEARED', 'yes');
    expect(at()).toBe(false);
    vi.stubEnv('REWARDS_SPIN_CLEARED', '');
    expect(at()).toBe(false);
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
