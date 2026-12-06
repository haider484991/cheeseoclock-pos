/**
 * lib/rewards/context.ts inTransaction against the REAL postgres.js 3.4.9 (its routing, onclose and reconnecting),
 * over an in-memory socket that speaks just enough of the wire protocol (from the review of 6 Dec 2026, before launch).
 *
 * postgres.js routes a statement a microtask after execute() (Query.handle: `await 1`), and when the connection has
 * closed meanwhile it opens a NEW one for it: the statement then runs on its own, outside the transaction, and is
 * kept; a COMMIT there even answers COMMIT. On Workers a socket's close arrives as a promise reaction, so it can land
 * in exactly that gap. Here the close is queued in that gap on purpose; the server's log must never show a second
 * connection, and the transaction must fail.
 *
 * Also a transaction that cannot finish (a server that closes every connection during startup, where postgres.js
 * reconnects for ever; a statement never answered): the deadline destroys the client and the transaction fails. And a
 * statement sent after ROLLBACK went out is refused, never run on its own.
 */
import { EventEmitter } from 'node:events';
import type { Db } from '@cheeseoclock/rewards-server';
import postgres from 'postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type FakeSocket = EventEmitter & {
  id: number;
  readyState: 'open' | 'closed';
  write: (data: Buffer, cb?: () => void) => boolean;
  end: (data?: Buffer) => void;
  destroy: () => void;
  serverClose: () => void;
};

const server = vi.hoisted(() => ({
  log: [] as string[],
  sockets: 0,
  last: null as unknown,
  /** The statement whose hand-over the close (or a socket error with no close) is queued against. */
  closeBefore: null as string | null,
  /** The statement during which the socket fails ('error', no close) and never answers. */
  errorDuring: null as string | null,
  /** Every connection is closed by the server as soon as it sends its startup message. */
  finDuringStartup: false,
  /** The statement the server never answers. */
  stallDuring: null as string | null,
  /** Called with each statement as inTransaction hands it to postgres.js. */
  onSend: null as ((text: string) => void) | null,
}));

/** One connection's server side: trust auth, then a CommandComplete and ReadyForQuery for every simple query. */
function fakeSocket(): FakeSocket {
  const id = ++server.sockets;
  let buf = Buffer.alloc(0);
  let started = false;
  let inTx = false;
  const s = Object.assign(new EventEmitter(), { id, readyState: 'open' as 'open' | 'closed' }) as FakeSocket;
  server.last = s;
  const message = (type: string, payload: Buffer) => {
    const b = Buffer.alloc(5 + payload.length);
    b.write(type, 0);
    b.writeUInt32BE(4 + payload.length, 1);
    payload.copy(b, 5);
    return b;
  };
  const answer = (...parts: Buffer[]) => setImmediate(() => s.readyState === 'open' && s.emit('data', Buffer.concat(parts)));
  const ready = () => message('Z', Buffer.from(inTx ? 'T' : 'I'));
  s.write = (data, cb) => {
    buf = Buffer.concat([buf, data]);
    for (;;) {
      if (!started) {
        if (buf.length < 4 || buf.length < buf.readUInt32BE(0)) break;
        buf = buf.subarray(buf.readUInt32BE(0));
        if (server.finDuringStartup) {
          setImmediate(() => s.serverClose());
          break;
        }
        started = true;
        answer(message('R', Buffer.alloc(4)), ready());
        continue;
      }
      if (buf.length < 5) break;
      const type = String.fromCharCode(buf[0]!);
      const len = buf.readUInt32BE(1);
      if (buf.length < len + 1) break;
      const body = buf.subarray(5, len + 1);
      buf = buf.subarray(len + 1);
      if (type === 'Q') {
        const text = body.toString('utf8', 0, body.length - 1);
        server.log.push(`conn ${id}: ${text}`);
        if (text === server.errorDuring) {
          setImmediate(() => s.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })));
          continue;
        }
        if (text === server.stallDuring) continue;
        if (text === 'BEGIN') inTx = true;
        if (text === 'COMMIT' || text === 'ROLLBACK') inTx = false; // real Postgres outside a transaction: a warning, tag COMMIT
        const tag = text.startsWith('INSERT') ? 'INSERT 0 1' : text.split(' ')[0]!;
        answer(message('C', Buffer.from(`${tag}\0`)), ready());
      } else if (type === 'X') {
        s.end();
      }
    }
    if (cb) setImmediate(cb);
    return true;
  };
  s.end = () => {
    if (s.readyState === 'closed') return;
    s.readyState = 'closed';
    setImmediate(() => s.emit('close'));
  };
  s.destroy = () => s.end();
  s.serverClose = () => {
    if (s.readyState === 'closed') return;
    s.readyState = 'closed';
    if (inTx) server.log.push(`conn ${id}: closed, its transaction rolled back`);
    inTx = false;
    s.emit('close');
  };
  return s;
}

vi.mock('@/lib/db', () => ({
  pgClient: () => ({ unsafe: () => Promise.resolve([]) }),
  // lib/db.ts pgTransactionClient's options, over the in-memory socket.
  pgTransactionClient: (onclose: () => void, idleTimeout: number) => {
    const real = postgres('postgres://wire@socket.invalid:5432/test', {
      socket: () => fakeSocket() as never,
      ssl: false,
      prepare: false,
      max_pipeline: 0,
      max: 1,
      fetch_types: false,
      idle_timeout: idleTimeout,
      connect_timeout: 5,
      onclose: () => onclose(),
      onnotice: () => undefined,
    } as postgres.Options<Record<string, never>>);
    return {
      // inTransaction calls unsafe() right after its own check; the close is queued here, before postgres.js routes.
      unsafe: (text: string, params: never[]) => {
        const socket = server.last as FakeSocket;
        server.onSend?.(text);
        if (text === server.closeBefore) queueMicrotask(() => socket.serverClose());
        return real.unsafe(text, params);
      },
      end: (o?: { timeout?: number }) => real.end(o),
    };
  },
  sql: () => () => Promise.resolve([]),
}));

const { rewardsDb } = await import('./context');

beforeEach(() => {
  server.log = [];
  server.sockets = 0;
  server.closeBefore = null;
  server.errorDuring = null;
  server.finDuringStartup = false;
  server.stallDuring = null;
  server.onSend = null;
});

const work = (db: Db = rewardsDb()) =>
  db.tx(async (tx) => {
    await tx.query('INSERT A');
    await tx.query('INSERT B');
    return 'kept';
  });

describe('a transaction whose connection closes just before postgres.js routes its next statement', () => {
  it('with nothing closing: one connection, BEGIN … COMMIT, kept', async () => {
    await expect(work()).resolves.toBe('kept');
    expect(server.log).toEqual(['conn 1: BEGIN', 'conn 1: INSERT A', 'conn 1: INSERT B', 'conn 1: COMMIT']);
    expect(server.sockets).toBe(1);
  });

  it('closed before a statement in the middle: it never runs on a new connection, and the transaction fails', async () => {
    server.closeBefore = 'INSERT B';
    await expect(work()).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' });
    expect(server.log).toEqual(['conn 1: BEGIN', 'conn 1: INSERT A', 'conn 1: closed, its transaction rolled back']);
    expect(server.sockets).toBe(1);
  });

  it('closed before COMMIT: no COMMIT on a new connection, and never reported as kept', async () => {
    server.closeBefore = 'COMMIT';
    await expect(work()).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' });
    expect(server.log).toEqual(['conn 1: BEGIN', 'conn 1: INSERT A', 'conn 1: INSERT B', 'conn 1: closed, its transaction rolled back']);
    expect(server.sockets).toBe(1);
  });

  it('a socket that fails during a statement with no close: nothing more is sent, not even ROLLBACK, and nothing waits', async () => {
    server.errorDuring = 'INSERT A';
    await expect(work()).rejects.toMatchObject({ code: 'ECONNRESET' });
    expect(server.log).toEqual(['conn 1: BEGIN', 'conn 1: INSERT A']);
    expect(server.sockets).toBe(1);
  });
});

describe('a transaction that cannot finish', () => {
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('a server that closes every connection during startup: the deadline fails BEGIN, and the reconnecting stops', async () => {
    server.finDuringStartup = true;
    const started = Date.now();
    await expect(work(rewardsDb({ txDeadlineMs: 200 }))).rejects.toMatchObject({ code: 'TX_DEADLINE' });
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(server.log).toEqual([]);
    expect(server.sockets).toBeGreaterThan(1); // postgres.js did keep reconnecting
    await pause(50);
    const after = server.sockets;
    await pause(100);
    expect(server.sockets).toBe(after); // and no longer does
  });

  it('a statement the server never answers: past the deadline the client is destroyed, and nothing more is sent', async () => {
    server.stallDuring = 'INSERT A';
    await expect(work(rewardsDb({ txDeadlineMs: 200 }))).rejects.toMatchObject({ code: 'TX_DEADLINE' });
    expect(server.log).toEqual(['conn 1: BEGIN', 'conn 1: INSERT A']);
    expect(server.sockets).toBe(1);
  });

  it('a statement sent once ROLLBACK went out is refused, never run on its own (it would be kept)', async () => {
    let inside: Db | undefined;
    let late: Promise<unknown> | undefined;
    server.onSend = (text) => {
      if (text === 'ROLLBACK' && inside) late = inside.query('INSERT LATE').then(() => 'ran', (e: unknown) => e);
    };
    await expect(
      rewardsDb().tx(async (tx) => {
        inside = tx;
        await tx.query('INSERT A');
        throw new Error('the handler refused');
      }),
    ).rejects.toThrow('the handler refused');
    expect(await late).toMatchObject({ message: expect.stringMatching(/after its transaction ended/) });
    await pause(20);
    expect(server.log).toEqual(['conn 1: BEGIN', 'conn 1: INSERT A', 'conn 1: ROLLBACK']);
    expect(server.sockets).toBe(1);
  });
});
