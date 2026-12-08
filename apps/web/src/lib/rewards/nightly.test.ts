/**
 * The rewards app's nightly job (lib/rewards/nightly.ts) and its cron-only route (/api/app/internal/nightly): the
 * nightly batches, then every rewards table as JSONL to the private R2 bucket under rewards-export/<day>/ with a
 * manifest, then export days older than 30 deleted. Each step on its own, never throwing, logging counts only. The
 * route is 404 to everyone but the Worker's own cron scope. PGlite and an in-memory bucket stand in for the real ones.
 */
import { randomBytes } from 'node:crypto';
import type { PGlite } from '@electric-sql/pglite';
import { EXPORT_TABLES, pgliteDb, type Db } from '@cheeseoclock/rewards-server';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { R2BucketLike } from '@/lib/backup-objects';
import { siteDb } from './__fixtures__/rewards-db';

const routeDb = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('@/lib/rewards/context', () => ({
  rewardsDb: () => routeDb.db,
  jobLog: () => () => undefined,
}));

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const { REWARDS_EXPORT_KEEP_DAYS, expireHeldCredit, exportDay, runRewardsNightly } = await import('./nightly');
const internal = await import('@/app/api/app/internal/nightly/route');

/** R2 as the Worker sees it, in memory: list pages of at most `limit`, delete up to 1000 keys a call. */
function memoryBucket() {
  const objects = new Map<string, { value: string; uploaded: Date }>();
  const deletes: number[] = [];
  const bucket: R2BucketLike = {
    head: async (key) => (objects.has(key) ? {} : null),
    get: async (key) => {
      const o = objects.get(key);
      return o ? { arrayBuffer: async () => new TextEncoder().encode(o.value).buffer as ArrayBuffer } : null;
    },
    put: async (key, value) => {
      objects.set(key, { value: typeof value === 'string' ? value : new TextDecoder().decode(value), uploaded: new Date() });
      return {};
    },
    delete: async (keys) => {
      if (keys.length > 1000) throw new Error('R2 deletes at most 1000 keys a call');
      deletes.push(keys.length);
      for (const k of keys) objects.delete(k);
    },
    list: async ({ prefix, cursor, limit = 1000 }) => {
      const keys = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
      const from = cursor ? Number(cursor) : 0;
      const page = keys.slice(from, from + limit);
      const truncated = from + limit < keys.length;
      return {
        objects: page.map((key) => ({ key, size: objects.get(key)!.value.length, uploaded: objects.get(key)!.uploaded })),
        truncated,
        ...(truncated ? { cursor: String(from + limit) } : {}),
      };
    },
  };
  return { bucket, objects, deletes };
}

// 02:00 in Karachi on 6 Dec: the cron's time.
const NOW = new Date('2026-12-05T21:00:00.000Z');
const PHONE = '+923001112233';

let migrated: PGlite;
let bare: PGlite;
beforeAll(async () => {
  [migrated, bare] = await Promise.all([siteDb({ rewards: true }), siteDb({ rewards: false })]);
  await migrated.query(`INSERT INTO rw_customers (phone, phone_hash, name, referral_code) VALUES ($1, $2, 'Sana', 'SANA42')`, [
    PHONE,
    randomBytes(32).toString('hex'),
  ]);
});

const quiet = () => ({
  warn: vi.spyOn(console, 'warn').mockImplementation(() => undefined),
  error: vi.spyOn(console, 'error').mockImplementation(() => undefined),
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('runRewardsNightly', () => {
  // First: the rewards server remembers a good schema for the rest of the isolate (one database in production), so this
  // runs before any test that has seen the migrated database.
  it('before the rewards migration: the batches and the export say unavailable, nothing is written, nothing throws', async () => {
    const log = quiet();
    const { bucket, objects } = memoryBucket();
    const summary = await runRewardsNightly({ db: pgliteDb(bare), bucket, now: NOW, log: () => undefined });
    expect(summary.nightly).toEqual({ ok: false, error: 'unavailable' });
    expect(summary.export).toEqual({ ok: false, error: 'unavailable' });
    expect(summary.cleanup).toEqual({ ok: false, error: 'kept every export: none complete tonight' });
    expect(objects.size).toBe(0);
    expect(log.error).toHaveBeenCalledTimes(1);
  });

  it('runs the batches, writes every table as JSONL with a manifest, and logs counts only', async () => {
    const log = quiet();
    const { bucket, objects } = memoryBucket();
    const summary = await runRewardsNightly({ db: pgliteDb(migrated), bucket, now: NOW, log: () => undefined });

    expect(summary.nightly).toMatchObject({ ok: true, done: true, customers: 1, birthdays: 0, failed: 0 });
    expect(summary.export).toMatchObject({ ok: true, date: '2026-12-05', complete: true, skipped: [] });
    expect(summary.cleanup).toEqual({ ok: true, deleted: 0, days: [] });

    const dir = 'rewards-export/2026-12-05/';
    expect([...objects.keys()].sort()).toEqual([...EXPORT_TABLES.map((t) => `${dir}${t.table}.jsonl`), `${dir}manifest.json`].sort());
    const customers = objects.get(`${dir}rw_customers.jsonl`)!.value.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(customers).toHaveLength(1);
    expect(customers[0]).toMatchObject({ phone: PHONE, name: 'Sana', referral_code: 'SANA42' });
    // 0001_rewards, 0002_app_credit (APP CREDIT, phase 2), 0003_profile (about you, the birthday gift) and
    // 0004_deleted_welcome_devices (what Delete account keeps). Pinned, not read from the file names, so a migration a
    // sync drops or adds fails here. Needs 0004 synced from the rewards app repo (scripts/sync-to-site.mjs): until then
    // the synced package has only 0001-0003 and this line fails.
    const versions = objects.get(`${dir}rw_schema_version.jsonl`)!.value.trim().split('\n').map((l) => (JSON.parse(l) as { version: number }).version);
    expect(versions.sort((a, b) => a - b)).toEqual([1, 2, 3, 4]);
    const manifest = JSON.parse(objects.get(`${dir}manifest.json`)!.value) as { complete: boolean; tables: Array<{ table: string; rows: number; written: boolean }> };
    expect(manifest.complete).toBe(true);
    expect(manifest.tables.find((t) => t.table === 'rw_customers')).toEqual({ table: 'rw_customers', rows: 1, complete: true, written: true });

    // One summary line, counts only: never the phone, the name or a referral code.
    expect(log.warn).toHaveBeenCalledTimes(1);
    const line = log.warn.mock.calls[0]!.join(' ');
    expect(line).toContain('rewards nightly 2026-12-05');
    for (const secret of [PHONE, '3001112233', 'Sana', 'SANA42']) expect(line).not.toContain(secret);
    expect(log.error).not.toHaveBeenCalled();
  });

  it(`deletes export days older than ${REWARDS_EXPORT_KEEP_DAYS} days, a thousand keys a call, and nothing else`, async () => {
    quiet();
    const { bucket, objects, deletes } = memoryBucket();
    // 1,205 files on the oldest day: more than one list page and one delete call.
    for (let i = 0; i < 1205; i++) await bucket.put(`rewards-export/2026-10-01/part-${String(i).padStart(4, '0')}.jsonl`, '');
    await bucket.put('rewards-export/2026-11-04/manifest.json', '{}'); // 31 days before 5 Dec: goes
    await bucket.put('rewards-export/2026-11-05/manifest.json', '{}'); // 30 days: stays
    await bucket.put('rewards-export/2026-12-04/manifest.json', '{}');
    await bucket.put('rewards-export/notes.txt', 'not a day folder'); // stays
    await bucket.put('till/2026-01-01/backup.db', 'the till’s own backups'); // another prefix: never touched

    const summary = await runRewardsNightly({ db: pgliteDb(migrated), bucket, now: NOW, log: () => undefined });
    expect(summary.cleanup).toEqual({ ok: true, deleted: 1206, days: ['2026-10-01', '2026-11-04'] });
    expect(deletes).toEqual([1000, 206]);
    const left = [...objects.keys()];
    expect(left.some((k) => k.startsWith('rewards-export/2026-10-01/') || k.startsWith('rewards-export/2026-11-04/'))).toBe(false);
    for (const kept of ['rewards-export/2026-11-05/manifest.json', 'rewards-export/2026-12-04/manifest.json', 'rewards-export/notes.txt', 'till/2026-01-01/backup.db']) {
      expect(left).toContain(kept);
    }
    expect(exportDay(NOW)).toBe('2026-12-05');
  });

  it('when tonight’s export fails, no old export is deleted (nights of failures never leave no backup at all)', async () => {
    quiet();
    const { bucket, objects } = memoryBucket();
    await bucket.put('rewards-export/2026-10-01/manifest.json', '{}'); // well past the kept days
    const summary = await runRewardsNightly({ db: pgliteDb(bare), bucket, now: NOW, log: () => undefined });
    expect(summary.export.ok).toBe(false); // the tables are missing
    expect(summary.cleanup).toEqual({ ok: false, error: 'kept every export: none complete tonight' });
    expect([...objects.keys()]).toEqual(['rewards-export/2026-10-01/manifest.json']);
  });

  it('without a bucket (off Cloudflare) the batches still run and the export says why it did not', async () => {
    quiet();
    const summary = await runRewardsNightly({ db: pgliteDb(migrated), bucket: null, now: NOW, log: () => undefined });
    expect(summary.nightly.ok).toBe(true);
    expect(summary.export).toEqual({ ok: false, error: 'no bucket' });
    expect(summary.cleanup).toEqual({ ok: false, error: 'no bucket' });
  });

  it('a database that fails outright is reported, never thrown', async () => {
    quiet();
    const broken: Db = {
      query: async () => {
        throw new Error('connection reset');
      },
      tx: async () => {
        throw new Error('connection reset');
      },
    };
    const summary = await runRewardsNightly({ db: broken, bucket: memoryBucket().bucket, now: NOW, log: () => undefined });
    expect(summary.nightly.ok).toBe(false);
    expect(summary.export.ok).toBe(false);
  });

  it('APP CREDIT: an app order still holding Cheese Cash past 45 minutes is cancelled tonight; nothing else moves', async () => {
    quiet();
    const pg = await siteDb({ rewards: true });
    const order = async (id: string, createdAt: string, creditCents: number, status = 'new') =>
      pg.query(
        `INSERT INTO web_orders (id, status, customer_name, customer_phone, address_line, items_json, subtotal_cents, tax_cents,
                                 total_cents, created_at, app_credit_cents)
         VALUES ($1, $2, 'Sana', $3, 'House 1', '[]', 100000, 15000, $4, $5, $6)`,
        [id, status, PHONE, 115_000 - creditCents, createdAt, creditCents],
      );
    const held = crypto.randomUUID();
    const fresh = crypto.randomUUID();
    const website = crypto.randomUUID();
    const taken = crypto.randomUUID();
    await order(held, '2026-12-05T19:00:00.000Z', 20_000); // two hours before the cron
    await order(fresh, '2026-12-05T20:30:00.000Z', 20_000); // 30 minutes: a till may still take it
    await order(website, '2026-12-05T19:00:00.000Z', 0); // no credit: waits for the till's poll, as before
    await order(taken, '2026-12-05T19:00:00.000Z', 20_000, 'accepted');
    // Claimed by a till whose ack never landed (shut at closing): it may have billed it with the credit off.
    const claimed = crypto.randomUUID();
    await order(claimed, '2026-12-05T19:00:00.000Z', 20_000);
    await pg.query(`UPDATE web_orders SET claimed_by = 'till-1', claimed_at = '2026-12-05T19:01:00.000Z' WHERE id = $1`, [claimed]);
    const summary = await runRewardsNightly({ db: pgliteDb(pg), bucket: null, now: NOW, log: () => undefined });
    expect(summary.nightly.ok).toBe(true);
    const rows = (await pg.query<{ id: string; status: string }>('SELECT id, status FROM web_orders')).rows;
    const status = new Map(rows.map((r) => [r.id, r.status]));
    expect(status.get(held)).toBe('cancelled');
    expect(status.get(fresh)).toBe('new');
    expect(status.get(website)).toBe('new');
    expect(status.get(taken)).toBe('accepted');
    expect(status.get(claimed)).toBe('new');
    // Again: nothing more to do.
    expect(await expireHeldCredit(pgliteDb(pg), NOW)).toBe(0);
  });
});

describe('/api/app/internal/nightly', () => {
  const SCOPE = Symbol.for('site.request-scope');
  const BUCKET = Symbol.for('site.backups-bucket');
  const g = globalThis as unknown as Record<symbol, unknown>;

  beforeEach(() => {
    routeDb.db = pgliteDb(migrated);
  });
  afterEach(() => {
    delete g[SCOPE];
    delete g[BUCKET];
  });

  it('does not exist for a request from the internet, whatever the method', async () => {
    g[SCOPE] = { getStore: () => ({ pools: new Map() }) }; // the Worker's fetch scope: no cron mark
    for (const res of [await internal.POST(), internal.GET(), internal.PUT(), internal.PATCH(), internal.DELETE()]) {
      expect(res.status).toBe(404);
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
    delete g[SCOPE];
    expect((await internal.POST()).status).toBe(404); // no scope at all (next dev)
  });

  it('runs the nightly job in the Worker’s cron scope', async () => {
    quiet();
    const { bucket, objects } = memoryBucket();
    g[SCOPE] = { getStore: () => ({ pools: new Map(), cron: true }) };
    g[BUCKET] = bucket;
    const res = await internal.POST();
    expect(res.status).toBe(200);
    const summary = (await res.json()) as { nightly: { ok: boolean }; export: { ok: boolean; date: string } };
    expect(summary.nightly.ok).toBe(true);
    expect(summary.export.ok).toBe(true);
    expect([...objects.keys()].some((k) => k.endsWith('/manifest.json'))).toBe(true);
  });

  it('answers 500 when both the batches and the export failed (the cron logs it)', async () => {
    quiet();
    routeDb.db = pgliteDb(bare);
    g[SCOPE] = { getStore: () => ({ pools: new Map(), cron: true }) };
    g[BUCKET] = memoryBucket().bucket;
    expect((await internal.POST()).status).toBe(500);
  });
});
