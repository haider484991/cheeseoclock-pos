import {
  exportRewardsTables,
  HandlerError,
  runNightlyBatches,
  safeError,
  schemaReady,
  UNAVAILABLE_MESSAGE,
  type Db,
  type NightlyRun,
  type RewardsExport,
  type ServerLogEvent,
} from '@cheeseoclock/rewards-server';
import type { R2BucketLike } from '@/lib/backup-objects';
import { unconfirmedOrderCutoff } from '@/lib/store-status';
import { jobLog, rewardsDb } from './context';

/**
 * The rewards app's nightly job (map s10, launch decision D11): the Worker's cron at 21:00 UTC (02:00 in Karachi, after
 * the 1 AM close) calls /api/app/internal/nightly, which runs this.
 *
 * 0. APP CREDIT (phase 2): an app order holding Cheese Cash that no till took in 45 minutes is cancelled now
 *    (expireHeldCredit), not at the next morning's first till poll, so step 1 gives the credit back tonight.
 * 1. runNightlyBatches: first the app orders whose final status the till's hook missed (reconcileAppOrders: the bridge's
 *    45-minute auto-cancel, a failed hook), then old rate-limit events, sign-in challenges and sessions are pruned, then
 *    each customer's level, lapsed credit, birthday gift (0003_profile) and expiry reminders, in batches within a time
 *    budget. A pass cut short goes on at the next tick. The reminders are NOT sent (that would need paid WhatsApp
 *    templates): only counted.
 * 2. Every rewards table (but rw_rate_limits) as JSONL, read in one REPEATABLE READ, READ ONLY transaction, to the
 *    private R2 bucket TILL_BACKUPS under rewards-export/<UTC yyyy-mm-dd>/<table>.jsonl with a manifest.json. A table
 *    cut short by the export's row limit is not written (the manifest says so): a short copy is never taken as a backup.
 * 3. Export days older than 30 are deleted.
 *
 * Each step runs on its own: one failing does not stop the next. Only counts are logged, never a phone, name or address
 * (the exported rows hold them: the bucket is private, read and written only by this Worker).
 */

export const REWARDS_EXPORT_PREFIX = 'rewards-export/';
export const REWARDS_EXPORT_KEEP_DAYS = 30;
/**
 * The export's transaction deadline: it reads every rewards table in one snapshot, the one transaction whose time
 * grows with the data (the request transactions keep context.ts TX_DEADLINE_MS). Inside the cron's 15 minutes.
 */
export const REWARDS_EXPORT_TX_DEADLINE_MS = 120_000;
/** Wall time the customer batches may take; the export and the clean-up follow inside the cron's limits. */
const NIGHTLY_BUDGET_MS = 15_000;
const R2_DELETE_BATCH = 1000;
const DAY_MS = 86_400_000;
const DATE_DIR = /^rewards-export\/(\d{4}-\d{2}-\d{2})\//;

type Scope = { getStore(): { cron?: unknown } | undefined };

/**
 * True only inside the Worker's scheduled handler (cloudflare/worker.mjs marks that request scope `cron: true`); never
 * for a request from the internet, whose scope the Worker's fetch makes without the mark.
 */
export function inCronScope(): boolean {
  const scope = (globalThis as unknown as Record<symbol, Scope | undefined>)[Symbol.for('site.request-scope')];
  return scope?.getStore()?.cron === true;
}

/** The Worker's private R2 bucket (cloudflare/worker.mjs hands it over on globalThis), or null off Cloudflare. */
export function rewardsExportBucket(): R2BucketLike | null {
  return ((globalThis as Record<symbol, unknown>)[Symbol.for('site.backups-bucket')] as R2BucketLike | undefined) ?? null;
}

export interface RewardsNightlySummary {
  /** The nightly batches: counts only, or why they did not run. */
  nightly:
    | {
        ok: true;
        done: boolean;
        batches: number;
        reconciled: { found: number; settled: number; failed: number } | null;
        customers: number;
        levelChanges: number;
        lapses: number;
        lapsedCents: number;
        /** Birthday gifts paid tonight (a count only, like the rest of the line). */
        birthdays: number;
        /** Expiry reminders due (never sent by this job). */
        reminders: number;
        pruned: NightlyRun['pruned'];
        failed: number;
      }
    | { ok: false; error: string };
  export:
    | { ok: true; date: string; complete: boolean; written: Array<{ table: string; rows: number }>; skipped: string[] }
    | { ok: false; error: string };
  cleanup: { ok: true; deleted: number; days: string[] } | { ok: false; error: string };
}

export interface RewardsNightlyDeps {
  db?: Db;
  bucket?: R2BucketLike | null;
  now?: Date;
  budgetMs?: number;
  log?: (event: ServerLogEvent) => void;
}

/** What a failure may say in the log: a HandlerError's code, or a sanitized error's name and code. */
function why(e: unknown): string {
  if (e instanceof HandlerError) return e.code;
  const safe = safeError(e);
  return safe.code ? `${safe.name} ${safe.code}` : safe.name;
}

/** The export's day folder: the UTC date the export was taken. */
export function exportDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

async function writeExport(db: Db, bucket: R2BucketLike, now: Date): Promise<RewardsNightlySummary['export']> {
  // One consistent snapshot of every table: the first statement of the transaction sets it.
  const taken: RewardsExport = await db.tx(async (tx) => {
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    return exportRewardsTables(tx, { now });
  });
  const date = exportDay(now);
  const dir = `${REWARDS_EXPORT_PREFIX}${date}/`;
  const written: Array<{ table: string; rows: number }> = [];
  const skipped: string[] = [];
  for (const t of taken.tables) {
    if (!t.complete) {
      skipped.push(t.table);
      continue;
    }
    await bucket.put(`${dir}${t.table}.jsonl`, t.jsonl, { httpMetadata: { contentType: 'application/x-ndjson' } });
    written.push({ table: t.table, rows: t.rows });
  }
  const manifest = {
    takenAt: taken.takenAt,
    complete: taken.complete,
    tables: taken.tables.map((t) => ({ table: t.table, rows: t.rows, complete: t.complete, written: t.complete })),
  };
  await bucket.put(`${dir}manifest.json`, JSON.stringify(manifest), { httpMetadata: { contentType: 'application/json' } });
  if (skipped.length > 0) console.error(`rewards export ${date}: ${skipped.length} table(s) cut short and not written:`, skipped.join(', '));
  return { ok: true, date, complete: taken.complete, written, skipped };
}

/**
 * Deletes every export day older than the kept days (by the date in its folder name). Runs only after tonight's export
 * was written complete, so exports failing night after night never delete the last good ones.
 */
async function cleanOld(bucket: R2BucketLike, now: Date): Promise<RewardsNightlySummary['cleanup']> {
  const oldest = exportDay(new Date(now.getTime() - REWARDS_EXPORT_KEEP_DAYS * DAY_MS));
  const doomed: string[] = [];
  const days = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix: REWARDS_EXPORT_PREFIX, cursor, limit: 1000 });
    for (const o of page.objects) {
      const day = DATE_DIR.exec(o.key)?.[1];
      if (day !== undefined && day < oldest) {
        doomed.push(o.key);
        days.add(day);
      }
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  for (let i = 0; i < doomed.length; i += R2_DELETE_BATCH) await bucket.delete(doomed.slice(i, i + R2_DELETE_BATCH));
  return { ok: true, deleted: doomed.length, days: [...days].sort() };
}

/**
 * App orders still 'new' past the unconfirmed-order cutoff that hold Cheese Cash: cancelled exactly as the bridge GET's
 * 45-minute expiry does (lib/store-status UNCONFIRMED_ORDER_TTL_MS), so reconcileAppOrders gives the credit back the
 * same night. Only orders with credit, and only those NO till has claimed: one a till claimed may be on its board,
 * billed with the credit off, its ack lost (the laptop shut at closing); that till's own next poll settles it (the
 * bridge GET, after its ack retry). Every other order waits for the till's next poll, as before. The count.
 */
export async function expireHeldCredit(db: Db, now: Date): Promise<number> {
  const rows = await db.query<{ id: unknown }>(
    `UPDATE web_orders SET status = 'cancelled', updated_at = now()
      WHERE status = 'new' AND app_credit_cents > 0 AND claimed_by IS NULL AND created_at < $1
      RETURNING id`,
    [unconfirmedOrderCutoff(now.getTime())],
  );
  return rows.length;
}

/** The whole nightly run. Never throws: each step's outcome is in the summary (counts only). */
export async function runRewardsNightly(deps: RewardsNightlyDeps = {}): Promise<RewardsNightlySummary> {
  const now = deps.now ?? new Date();
  const db = deps.db ?? rewardsDb();
  const exportDb = deps.db ?? rewardsDb({ txDeadlineMs: REWARDS_EXPORT_TX_DEADLINE_MS });
  const bucket = deps.bucket !== undefined ? deps.bucket : rewardsExportBucket();
  const log = deps.log ?? jobLog('nightly');

  let nightly: RewardsNightlySummary['nightly'];
  try {
    // Before the rewards migration there is nothing to do: 'unavailable', not a missing-table error each night.
    if (!(await schemaReady(db))) throw new HandlerError('unavailable', UNAVAILABLE_MESSAGE);
    // Never stops the rest: before 0002_app_credit (no column) or on a failure, the till's next poll expires them.
    await expireHeldCredit(db, now).catch((e: unknown) => console.error('rewards nightly: held credit not expired:', why(e)));
    const run = await runNightlyBatches(db, now, { budgetMs: deps.budgetMs ?? NIGHTLY_BUDGET_MS, log });
    nightly = {
      ok: true,
      done: run.done,
      batches: run.batches,
      reconciled: run.reconciled
        ? { found: run.reconciled.found, settled: run.reconciled.settled, failed: run.reconciled.failed.length }
        : null,
      customers: run.customers,
      levelChanges: run.levelChanges.length,
      lapses: run.lapses,
      lapsedCents: run.lapsedCents,
      birthdays: run.birthdays,
      reminders: run.reminders.length,
      pruned: run.pruned,
      failed: run.failed.length,
    };
  } catch (e) {
    nightly = { ok: false, error: why(e) };
  }

  let exported: RewardsNightlySummary['export'];
  if (bucket === null) {
    exported = { ok: false, error: 'no bucket' };
  } else {
    try {
      exported = await writeExport(exportDb, bucket, now);
    } catch (e) {
      exported = { ok: false, error: why(e) };
    }
  }

  let cleanup: RewardsNightlySummary['cleanup'];
  if (bucket === null) {
    cleanup = { ok: false, error: 'no bucket' };
  } else if (!exported.ok || !exported.complete) {
    cleanup = { ok: false, error: 'kept every export: none complete tonight' };
  } else {
    try {
      cleanup = await cleanOld(bucket, now);
    } catch (e) {
      cleanup = { ok: false, error: why(e) };
    }
  }

  const summary: RewardsNightlySummary = { nightly, export: exported, cleanup };
  const line = `rewards nightly ${exportDay(now)}: ${JSON.stringify(summary)}`;
  if (nightly.ok && exported.ok && cleanup.ok) console.warn(line);
  else console.error(line);
  return summary;
}
