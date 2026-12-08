// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { int, text, type Db } from './db';
import { requireSchema } from './schema';

/**
 * The rw_ tables in the order a restore inserts them (map S15): every table after the tables it points at
 * (rw_app_orders after the shop's web_orders, which the site's website-copy restores first). rw_rate_limits is left
 * out (short-lived hashes, pruned nightly). Each with the ORDER BY its rows are written in.
 */
export const EXPORT_TABLES = [
  { table: 'rw_customers', orderBy: 'created_at, id' },
  { table: 'rw_devices', orderBy: 'first_seen_at, id' },
  { table: 'rw_addresses', orderBy: 'created_at, id' },
  { table: 'rw_sessions', orderBy: 'created_at, id' },
  { table: 'rw_login_challenges', orderBy: 'created_at, id' },
  { table: 'rw_app_orders', orderBy: 'placed_at, order_id' },
  // Lots first (they point at no other ledger row), then the rows pointing at lots in the order they were written;
  // at one time, additions before deductions. rw_ledger_check_lot (AFTER INSERT) then never sees a lot below zero.
  { table: 'rw_ledger', orderBy: '(lot_id IS NOT NULL), created_at, amount_cents DESC, id' },
  { table: 'rw_referrals', orderBy: 'claimed_at, id' },
  { table: 'rw_spin_pools', orderBy: 'day, branch_id, drop_name' },
  // 0005: the quiz's questions (a round keeps their ids; the backup is private, unlike the website's repo), then the
  // rounds, before rw_spins, whose quiz_round_id points at a round.
  { table: 'rw_quiz_questions', orderBy: 'id' },
  { table: 'rw_quiz_rounds', orderBy: 'created_at, id' },
  { table: 'rw_spins', orderBy: 'created_at, id' },
  { table: 'rw_settings', orderBy: 'branch_id' },
  { table: 'rw_settings_history', orderBy: 'created_at, id' },
  { table: 'rw_item_costs', orderBy: 'branch_id, item_id' },
  { table: 'rw_owner_queue', orderBy: 'created_at, id' },
  { table: 'rw_admin_log', orderBy: 'created_at, id' },
  // 0004: no customer or order column (hashes and days only).
  { table: 'rw_deleted_welcome_devices', orderBy: 'paid_on, device_hash' },
  { table: 'rw_schema_version', orderBy: 'version' },
] as const;

export type ExportTableName = (typeof EXPORT_TABLES)[number]['table'];

export interface TableExport {
  table: ExportTableName;
  /** One JSON object per line (Postgres' own row_to_json), each line ending in "\n"; "" for an empty table. */
  jsonl: string;
  rows: number;
  /** False when the table has more than `limit` rows: this copy is cut short and must not be taken as a backup. */
  complete: boolean;
}

export interface RewardsExport {
  /** "2026-12-06T21:00:00.000Z": the time the export was taken (passed in). */
  takenAt: string;
  /** True when every table is complete. */
  complete: boolean;
  tables: TableExport[];
}

/**
 * Every rw_ table but rw_rate_limits as JSONL, for the site's nightly job to write to R2 (one object per table, e.g.
 * `rewards/2026-12-06/rw_ledger.jsonl`). Read-only. Each table is read in its own query in restore order; for one
 * consistent snapshot run it in a REPEATABLE READ transaction (`db.tx`, the caller's choice). A table with more than
 * `limit` rows (default 100,000) is cut short and marked incomplete: alert, never overwrite a good copy with it.
 * The rows hold phone numbers, names and addresses: the R2 bucket must be private.
 */
export async function exportRewardsTables(db: Db, options: { limit?: number; now?: Date } = {}): Promise<RewardsExport> {
  await requireSchema(db);
  const limit = Math.max(1, Math.min(1_000_000, Math.floor(options.limit ?? 100_000)));
  const tables: TableExport[] = [];
  for (const { table, orderBy } of EXPORT_TABLES) {
    // The table and column names are this module's own constants, never input.
    const rows = await db.query<{ line: unknown }>(`SELECT row_to_json(t)::text AS line FROM ${table} t ORDER BY ${orderBy} LIMIT $1`, [
      limit + 1,
    ]);
    const complete = rows.length <= limit;
    const kept = complete ? rows : rows.slice(0, limit);
    tables.push({
      table,
      jsonl: kept.map((r) => `${text(r.line)}\n`).join(''),
      rows: int(kept.length),
      complete,
    });
  }
  return {
    takenAt: (options.now ?? new Date()).toISOString(),
    complete: tables.every((t) => t.complete),
    tables,
  };
}
