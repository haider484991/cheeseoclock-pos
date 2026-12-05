// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { date, json, text, textOrNull, type Db } from '../db';

/** What the owner did in the website admin (D8), beside the settings history. */
export const ADMIN_ACTIONS = [
  'queue_approve',
  'queue_block',
  'queue_undo',
  'staff_on',
  'staff_off',
  'customer_delete',
  'item_cost_set',
  'item_cost_clear',
] as const;
export type AdminAction = (typeof ADMIN_ACTIONS)[number];

/** One rw_admin_log row. No phone numbers or names: customers by id only. */
export interface AdminLogEntry {
  id: string;
  at: Date;
  actor: string;
  action: AdminAction;
  customerId: string | null;
  /** The queue item id, or the till item id of a food cost. */
  target: string | null;
  detail: Record<string, unknown>;
}

export async function writeAdminLog(
  db: Db,
  entry: { branchId: string; actor: string; action: AdminAction; customerId: string | null; target: string | null; detail?: Record<string, unknown>; now: Date },
): Promise<void> {
  await db.query(
    `INSERT INTO rw_admin_log (branch_id, actor, action, customer_id, target, detail, created_at)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
    [entry.branchId, entry.actor, entry.action, entry.customerId, entry.target, JSON.stringify(entry.detail ?? {}), entry.now],
  );
}

function actionOf(value: unknown): AdminAction {
  const found = ADMIN_ACTIONS.find((a) => a === value);
  if (found === undefined) throw new TypeError(`Unknown admin action ${String(value)}`);
  return found;
}

export async function readAdminLog(
db: Db, branchId: string, limit: number, before: Date | null): Promise<AdminLogEntry[]> {
  const rows = await db.query(
    `SELECT id, created_at, actor, action, customer_id, target, detail FROM rw_admin_log
      WHERE branch_id = $1 AND ($2::timestamptz IS NULL OR created_at < $2::timestamptz)
      ORDER BY created_at DESC, id DESC LIMIT $3`,
    [branchId, before, limit],
  );
  return rows.map((r) => ({
    id: text(r.id),
    at: date(r.created_at),
    actor: text(r.actor),
    action: actionOf(r.action),

    customerId: textOrNull(r.customer_id),
    target: textOrNull(r.target),
    detail: (json(r.detail) ?? {}) as Record<string, unknown>,
  }));
}
