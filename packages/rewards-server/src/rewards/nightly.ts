// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import {
  addDays,
  birthdayGiftCheck,
  birthdayGrant,
  dayKey,
  lapsesDue,
  nightlyLevel,
  remindersDue,
  type ExpiryReminder,
  type Level,
  type RewardSettings,
} from '@cheeseoclock/rewards-shared';

import type { ServerLogEvent } from '../context';
import { int, text, type Db } from '../db';
import { safeError } from '../errors';
import { lockCustomerRow } from '../repo/customers';
import { appendLedger, lastBirthdayGiftOn } from '../repo/ledger';
import { deliveredAppOrdersBefore } from '../repo/orders';
import { loadSettings } from '../repo/settings';
import { loadWallet } from '../repo/wallet';
import { requireSchema } from '../schema';
import { reconcileAppOrders, type ReconcileReport } from './order-status';

export interface NightlyReminder extends ExpiryReminder {
  customerId: string;
  phone: string;
}

export interface NightlyReport {
  /** Status changes caught up first (start of a pass only; null on a continuation call). */
  reconciled: ReconcileReport | null;
  customers: number;
  levelChanges: { customerId: string; from: Level; to: Level }[];
  lapses: number;
  lapsedCents: number;
  /** Birthday gifts paid (a count only: no phones, no names). This job tells nobody: the app shows them. */
  birthdays: number;
  /** "Rs 300 of your Cheese Cash ends on 31 Dec": for whoever sends them. This job sends nothing. */
  reminders: NightlyReminder[];
  /** Rows deleted (start of a pass only; zeros on a continuation call). */
  pruned: { rateLimitEvents: number; challenges: number; sessions: number };
  /** Customer ids whose step failed (each in its own transaction; the rest went on). Tried again on the next run. */
  failed: string[];
  /** Pass it back as `cursor` to go on with the next batch; null when every customer is done for this Karachi day. */
  nextCursor: string | null;
}

export interface NightlyOptions {
  /** Reminders due since this time (default: the last 24 hours). */
  since?: Date;
  /** The previous call's nextCursor; null or left out starts a pass (reconcile and prune first). */
  cursor?: string | null;
  /** Customers per call (default 200): one call stays far inside the Worker's 30 s CPU limit. */
  limit?: number;
  /** App orders reconciled at the start of a pass (default 500). */
  reconcileLimit?: number;
  log?: (event: ServerLogEvent) => void;
}

/** Sessions that expired or were signed out this long ago are deleted (with their device and network hashes). */
export const SESSION_PRUNE_DAYS = 30;
const DEFAULT_LIMIT = 200;
const DEFAULT_RECONCILE_LIMIT = 500;
/**
 * A batch cursor: "<the customer's last nightly day, or 1970-01-01>|<customer id>". Customers go stalest first, so a pass
 * that runs out of time one night starts the next night with those it did not reach (never the same lucky few).
 */
const CURSOR = /^(\d{4}-\d{2}-\d{2})\|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

function report(log: NightlyOptions['log'], event: ServerLogEvent): void {
  try {
    log?.(event);
  } catch {
    // The log is best effort.
  }
}

async function prune(db: Db, now: Date): Promise<NightlyReport['pruned']> {
  const count = async (sql: string, values: readonly unknown[]) => int((await db.query<{ n: unknown }>(sql, values))[0]?.n ?? 0);
  const rateLimitEvents = await count(
    'WITH gone AS (DELETE FROM rw_rate_limits WHERE created_at < $1 RETURNING 1) SELECT count(*)::int AS n FROM gone',
    [addDays(now, -2)],
  );
  const challenges = await count(
    'WITH gone AS (DELETE FROM rw_login_challenges WHERE expires_at < $1 RETURNING 1) SELECT count(*)::int AS n FROM gone',
    [addDays(now, -1)],
  );
  // A session a remaining challenge still points at waits (challenges go after a day, so it goes the next night).
  const sessions = await count(
    `WITH gone AS (
       DELETE FROM rw_sessions s WHERE (s.expires_at < $1 OR s.revoked_at < $1)
          AND NOT EXISTS (SELECT 1 FROM rw_login_challenges c WHERE c.session_id = s.id)
       RETURNING 1)
     SELECT count(*)::int AS n FROM gone`,
    [addDays(now, -SESSION_PRUNE_DAYS)],
  );
  return { rateLimitEvents, challenges, sessions };
}

/**
 * The nightly job (a Cloudflare cron at 02:00 PKT, after closing; launch decision D11), in batches of customers by
 * the day each was last done (stalest first), then id. A pass starts with `cursor` null: it first catches up on order statuses the till's hook missed
 * (reconcileAppOrders: the bridge's 45-minute auto-cancel), and prunes old rate-limit events, sign-in challenges and
 * sessions (expired or signed out 30+ days ago). Then, per customer (one transaction each): levels (up as far as the
 * orders reach, down at most one a night, only while levels are on), lapses of credit that has ended, the birthday
 * gift (on the birthday, or a later night of its window if one was missed), and the expiry reminders due since `since`. Each customer is gone through once per Karachi day (rw_customers.nightly_on), so a
 * pass cut short by a time limit goes on where it stopped on the next call or the next cron tick, and running it twice
 * in a night changes nothing. Call again with `nextCursor` until it is null (or use runNightlyBatches).
 */
export async function runNightly(db: Db, now: Date, options: NightlyOptions = {}): Promise<NightlyReport> {
  await requireSchema(db);
  const since = options.since ?? addDays(now, -1);
  const today = dayKey(now);
  const limit = Math.max(1, Math.min(5_000, Math.floor(options.limit ?? DEFAULT_LIMIT)));
  const cursor = options.cursor ?? null;
  const at = cursor === null ? null : CURSOR.exec(cursor);
  if (cursor !== null && at === null) throw new TypeError('Bad nightly cursor');
  const out: NightlyReport = {
    reconciled: null,
    customers: 0,
    levelChanges: [],
    lapses: 0,
    lapsedCents: 0,
    birthdays: 0,
    reminders: [],
    pruned: { rateLimitEvents: 0, challenges: 0, sessions: 0 },
    failed: [],
    nextCursor: null,
  };
  if (cursor === null) {
    out.reconciled = await reconcileAppOrders(db, now, options.reconcileLimit ?? DEFAULT_RECONCILE_LIMIT, { log: options.log });
    out.pruned = await prune(db, now);
  }

  const settingsByBranch = new Map<string, RewardSettings>();
  const customers = await db.query<{ id: unknown; branch_id: unknown; last_on: unknown }>(
    `SELECT id, branch_id, to_char(COALESCE(nightly_on, DATE '1970-01-01'), 'YYYY-MM-DD') AS last_on FROM rw_customers
      WHERE deleted_at IS NULL AND (nightly_on IS NULL OR nightly_on < $1::date)
        AND ($2::date IS NULL OR (COALESCE(nightly_on, DATE '1970-01-01'), id) > ($2::date, $3::uuid))
      ORDER BY COALESCE(nightly_on, DATE '1970-01-01'), id LIMIT $4`,
    [today, at?.[1] ?? null, at?.[2] ?? null, limit],
  );

  for (const row of customers) {
    const customerId = text(row.id);
    const branchId = text(row.branch_id);
    try {
      let settings = settingsByBranch.get(branchId);
      if (settings === undefined) {
        settings = await loadSettings(db, branchId);
        settingsByBranch.set(branchId, settings);
      }
      const branchSettings = settings;
      // This customer's part of the report, added to it only once the transaction is kept: a COMMIT that fails (the
      // connection lost, or Postgres answering ROLLBACK) leaves the customer in `failed`, never counted as done.
      const kept = await db.tx(async (tx) => {
        const customer = await lockCustomerRow(tx, customerId);
        if (customer === null || customer.deletedAt !== null || customer.phone === null) return null;
        const part = {
          levelChanges: [] as NightlyReport['levelChanges'],
          lapses: 0,
          lapsedCents: 0,
          birthdays: 0,
          reminders: [] as NightlyReport['reminders'],
        };
        const wallet = await loadWallet(tx, customer.id, now, branchSettings);

        if (branchSettings.levelsEnabled && customer.levelCheckedOn !== today) {
          const level = nightlyLevel(customer.level, wallet.activity.ordersInWindow, branchSettings);
          await tx.query('UPDATE rw_customers SET level = $2, level_checked_on = $3 WHERE id = $1', [customer.id, level, today]);
          if (level !== customer.level) part.levelChanges.push({ customerId: customer.id, from: customer.level, to: level });
        }

        const lapses = lapsesDue(wallet.entries, now, wallet.activity.expiresAt);
        const written = await appendLedger(
          tx,
          customer.id,
          lapses.map((entry) => ({ key: `lapse:${entry.lotId ?? ''}:${today}`, entry })),
        );
        for (const entry of lapses) {
          if (written.has(`lapse:${entry.lotId ?? ''}:${today}`)) {
            part.lapses += 1;
            part.lapsedCents -= entry.amountCents;
          }
        }

        // The birthday gift: the only thing that pays it. Keyed by phone and window, so a re-run, a catch-up night or a
        // new account on the same phone can never pay one window twice; the 365-day rule reads every account's ledger.
        if (branchSettings.rewardsEnabled && branchSettings.spendEnabled && branchSettings.birthdayEnabled && customer.birthday !== null) {
          const check = await birthdayGiftCheck({
            birthday: customer.birthday,
            setAt: customer.birthdaySetAt,
            isStaff: customer.isStaff,
            now,
            settings: branchSettings,
            lastGiftOn: await lastBirthdayGiftOn(tx, customer.phoneHash),
            deliveredOrdersBefore: (at) => deliveredAppOrdersBefore(tx, customer.id, at),
          });
          if (check.give) {
            const key = `birthday:${customer.phoneHash}:${check.window.startsOn}`;
            const paid = await appendLedger(tx, customer.id, [{ key, entry: birthdayGrant(check.window, now, branchSettings) }]);
            if (paid.has(key)) part.birthdays += 1;
          }
        }

        const phone = customer.phone;
        for (const reminder of remindersDue({ entries: wallet.entries, since, now, activityExpiry: wallet.activity.expiresAt, settings: branchSettings })) {
          part.reminders.push({ ...reminder, customerId: customer.id, phone });
        }
        await tx.query('UPDATE rw_customers SET nightly_on = $2 WHERE id = $1', [customer.id, today]);
        return part;
      });
      if (kept !== null) {
        out.customers += 1;
        out.levelChanges.push(...kept.levelChanges);
        out.lapses += kept.lapses;
        out.lapsedCents += kept.lapsedCents;
        out.birthdays += kept.birthdays;
        out.reminders.push(...kept.reminders);
      }
    } catch (e) {
      out.failed.push(customerId);
      report(options.log, { kind: 'job_error', job: 'nightly', ref: customerId, error: safeError(e) });
    }
  }
  const last = customers.at(-1);
  out.nextCursor = customers.length === limit && last !== undefined ? `${text(last.last_on)}|${text(last.id)}` : null;
  return out;
}

export interface NightlyRun extends Omit<NightlyReport, 'nextCursor'> {
  /** Every customer is done for this Karachi day. False: the time budget ran out; the next cron tick goes on. */
  done: boolean;
  batches: number;
}

/**
 * runNightly batch after batch until every customer is done or `budgetMs` of wall time is spent (default 20 s, inside
 * the Worker's 30 s CPU limit: waiting on the database counts as wall time, not CPU). For the site's scheduled handler:
 * `ctx.waitUntil(runNightlyBatches(db, new Date()))`. A run cut short goes on at the next cron tick.
 */
export async function runNightlyBatches(
  db: Db,
  now: Date,
  options: Omit<NightlyOptions, 'cursor'> & { budgetMs?: number; clock?: () => number } = {},
): Promise<NightlyRun> {
  const clock = options.clock ?? (() => Date.now());
  const started = clock();
  const budget = options.budgetMs ?? 20_000;
  const total: NightlyRun = {
    reconciled: null,
    customers: 0,
    levelChanges: [],
    lapses: 0,
    lapsedCents: 0,
    birthdays: 0,
    reminders: [],
    pruned: { rateLimitEvents: 0, challenges: 0, sessions: 0 },
    failed: [],
    done: false,
    batches: 0,
  };
  let cursor: string | null = null;
  for (;;) {
    const batch: NightlyReport = await runNightly(db, now, { ...options, cursor });
    total.batches += 1;
    if (batch.reconciled !== null) total.reconciled = batch.reconciled;
    total.customers += batch.customers;
    total.levelChanges.push(...batch.levelChanges);
    total.lapses += batch.lapses;
    total.lapsedCents += batch.lapsedCents;
    total.birthdays += batch.birthdays;
    total.reminders.push(...batch.reminders);
    total.pruned = {
      rateLimitEvents: total.pruned.rateLimitEvents + batch.pruned.rateLimitEvents,
      challenges: total.pruned.challenges + batch.pruned.challenges,
      sessions: total.pruned.sessions + batch.pruned.sessions,
    };
    total.failed.push(...batch.failed);
    cursor = batch.nextCursor;
    if (cursor === null) {
      total.done = true;
      return total;
    }
    if (clock() - started >= budget) return total;
  }
}
