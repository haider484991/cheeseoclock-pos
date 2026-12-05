/**
 * lib/db.ts pgClient(): the raw postgres.js client behind sql(), for the rewards app (transactions, its own values).
 * It is the SAME pool sql() uses (one per request on Workers, made once), never a second one, with the pooler-safe
 * options (prepare false, one statement at a time, at least 2 connections on Workers). It refuses the Neon HTTP driver,
 * which has no connection to hold a transaction on. sql() behaves as before.
 */
import { describe, expect, it, vi } from 'vitest';

const made: Array<{ url: string; options: Record<string, unknown>; client: unknown }> = [];
vi.mock('postgres', () => ({
  default: (url: string, options: Record<string, unknown>) => {
    const run = () => Promise.resolve([]);
    const client = Object.assign(run, { unsafe: run, begin: run });
    made.push({ url, options, client });
    return client;
  },
}));

const SCOPE = Symbol.for('site.request-scope');
const g = globalThis as unknown as Record<symbol, { getStore(): { pools: Map<string, unknown> } | undefined } | undefined>;
async function inRequest<T>(store: { pools: Map<string, unknown> }, run: () => Promise<T> | T): Promise<T> {
  g[SCOPE] = { getStore: () => store };
  try {
    return await run();
  } finally {
    delete g[SCOPE];
  }
}

describe('pgClient', () => {
  it('is the request’s own pool, the one sql() uses, made once with the pooler-safe options', async () => {
    vi.stubEnv('DEV_NEON_ENDPOINT', '');
    vi.stubEnv('DATABASE_URL', 'postgresql://cheeseoclock@a1b2c3.hyperdrive.local:5432/postgres');
    const { pgClient, sql } = await import('./db');
    const store = { pools: new Map<string, unknown>() };
    const before = made.length;
    const [a, b] = await inRequest(store, async () => {
      const first = pgClient();
      await sql()`SELECT 1`;
      return [first, pgClient()];
    });
    expect(made.length - before).toBe(1);
    expect(a).toBe(b);
    expect(a).toBe(made.at(-1)!.client);
    expect(store.pools.size).toBe(1);
    expect(made.at(-1)!.options).toMatchObject({ prepare: false, max_pipeline: 0, max: 2, fetch_types: false, ssl: false });
    expect(made.at(-1)!.options['max']).toBeGreaterThanOrEqual(2);
  });

  it('another request gets its own pool', async () => {
    vi.stubEnv('DEV_NEON_ENDPOINT', '');
    vi.stubEnv('DATABASE_URL', 'postgresql://cheeseoclock@a1b2c3.hyperdrive.local:5432/postgres');
    const { pgClient } = await import('./db');
    const one = await inRequest({ pools: new Map() }, () => pgClient());
    const two = await inRequest({ pools: new Map() }, () => pgClient());
    expect(one).not.toBe(two);
  });

  it('refuses the Neon HTTP driver and a missing address, with words that name no address', async () => {
    const { pgClient } = await import('./db');
    vi.stubEnv('DEV_NEON_ENDPOINT', '');
    vi.stubEnv('DATABASE_URL', 'postgresql://someone@ep-cool-name-123456.ap-southeast-1.aws.neon.tech/neondb');
    expect(() => pgClient()).toThrow(/Neon HTTP driver/);
    try {
      pgClient();
    } catch (e) {
      expect(String(e)).not.toContain('neon.tech');
    }
    vi.stubEnv('DATABASE_URL', '');
    expect(() => pgClient()).toThrow(/DATABASE_URL is not configured/);
  });
});
