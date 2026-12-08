// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { addMinutes, cancelRows, dayKey, lapsesDue, releaseRows, type OrderStatus } from '@cheeseoclock/rewards-shared';

import type { ServerLogEvent } from '../context';
import { date, text, type Db } from '../db';
import { safeError } from '../errors';
import { requireSchema, schemaReady } from '../schema';

import { lockCustomerRow } from '../repo/customers';
import { appendLedger, loadLedger, reverseRemaining } from '../repo/ledger';
import { appOrderById, launchLineOf, type AppOrder } from '../repo/orders';
import { loadSettings } from '../repo/settings';
import { loadWallet } from '../repo/wallet';
import { settleReferral } from './referral';
import { settleWelcome } from './welcome';

export interface StatusChangeResult {
  /** The order came from the app (website and till orders are left alone). */
  appOrder: boolean;
  /** Something was written (false for a status with no reward effect, or a repeat). */
  changed: boolean;
}

async function delivered(db: Db, order: AppOrder, now: Date): Promise<void> {
  const customer = await lockCustomerRow(db, order.customerId);
  if (customer === null) return;
  const settings = await loadSettings(db, order.branchId);
  // Credit that already ended (90 days after the last delivered order) lapses before this delivery extends the
  // activity date, so it never comes back. Same keys as the nightly job: whichever runs first writes the row.
  const before = await loadWallet(db, customer.id, now, settings);
  const lapses = lapsesDue(before.entries, now, before.activity.expiresAt);
  await appendLedger(
    db,
    customer.id,
    lapses.map((entry) => ({ key: `lapse:${entry.lotId ?? ''}:${dayKey(now)}`, entry })),
  );
  await db.query('UPDATE rw_app_orders SET delivered_at = $2 WHERE order_id = $1', [order.orderId, now]);

  const rows = releaseRows(await loadLedger(db, customer.id), order.orderId, now);
  await appendLedger(
    db,
    customer.id,
    rows.map((entry) => ({ key: `order:${order.orderId}:release:${entry.lotId ?? ''}`, entry })),
  );

  // OWNER-CHECK: "late" is measured against the time the app promised at placement, "arrived" is the till's delivered.
  // Only a delivery can arrive late: a pick-up is done when the customer collects it.
  const late = order.fulfilment === 'delivery' && now.getTime() >= addMinutes(order.etaAt, settings.lateApologyMinutes).getTime();
  if (settings.rewardsEnabled && settings.lateApologyEnabled && late && !customer.isStaff && customer.deletedAt === null && settings.lateApologyCents > 0) {
    await appendLedger(db, customer.id, [
      {
        key: `order:${order.orderId}:late`,
        entry: {
          kind: 'grant',
          bucket: 'cashback',
          amountCents: settings.lateApologyCents,
          lotId: null,
          createdAt: now,
          availableAt: now,
          expiresAt: null,
          refs: { orderId: order.orderId, reason: 'late_apology' },
        },
      },
    ]);
  }

  // The invite first: the friend's welcome may depend on it being allowed.
  await settleReferral(db, { order: { ...order, deliveredAt: now }, friend: customer, settings, now });
  await settleWelcome(db, { customer, settings, branchId: order.branchId, now, key: `welcome:${customer.id}` });
}

async function cancelled(db: Db, order: AppOrder, now: Date): Promise<void> {
  const customer = await lockCustomerRow(db, order.customerId);
  if (customer === null) return;
  await db.query('UPDATE rw_app_orders SET cancelled_at = $2 WHERE order_id = $1', [order.orderId, now]);
  // The order's own cashback is taken back (what is left of it) and the Cheese Cash it used is given back.
  const rows = cancelRows(await loadLedger(db, customer.id), order.orderId, now);
  await appendLedger(
    db,
    customer.id,
    rows.map((entry) => ({ key: `order:${order.orderId}:reverse:${entry.lotId ?? ''}`, entry })),
  );
  // Credit the order paid out to anyone (the welcome, the inviter's Rs 150 or share, an apology): what is left of it.
  const grants = await db.query<{ id: unknown }>(
    `SELECT id FROM rw_ledger WHERE order_id = $1 AND kind = 'grant' AND lot_id IS NULL ORDER BY created_at, id`,
    [order.orderId],
  );
  for (const grant of grants) {
    const lotId = text(grant.id);
    await reverseRemaining(db, { lotId, key: `order:${order.orderId}:undo:${lotId}`, now, orderId: order.orderId });
  }
  // Anything still waiting on the owner for this order is settled: there is nothing left to approve.
  await db.query(
    `UPDATE rw_owner_queue SET status = 'blocked', decided_at = $2, decided_by = 'system:order_cancelled',
            decision_seq = decision_seq + 1
      WHERE order_id = $1 AND status = 'pending'`,
    [order.orderId, now],
  );
  // Today's welcome for an earlier delivered order waits while a launch order is on its way (settleWelcome): with this
  // launch order gone, it is settled now.
  if (launchLineOf(order) !== null) {
    const settings = await loadSettings(db, order.branchId);
    await settleWelcome(db, { customer, settings, branchId: order.branchId, now, key: `welcome:${customer.id}` });
  }
}


/**
 * Called by the shop site whenever the till moves an order (web_orders.status). Delivered (or picked up) releases
 * the order's cashback and settles the welcome, the inviter's award or share and a late apology; cancelled reverses
 * them. Idempotent: a repeated or out-of-order status changes nothing. Sends nothing.
 * The site calls it after its own UPDATE, inside try/catch: it must never make the till's push fail. Before the
 * migration has run it does nothing (every order is a website order then); reconcileAppOrders catches up later.
 */
export async function onOrderStatusChange(db: Db, orderId: string, status: OrderStatus, now: Date): Promise<StatusChangeResult> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(orderId)) return { appOrder: false, changed: false };
  if (!(await schemaReady(db))) return { appOrder: false, changed: false };

  return db.tx(async (tx) => {

    const order = await appOrderById(tx, orderId, true);
    if (order === null) return { appOrder: false, changed: false };
    if (status === 'delivered' && order.deliveredAt === null && order.cancelledAt === null) {
      await delivered(tx, order, now);
      return { appOrder: true, changed: true };
    }
    if (status === 'cancelled' && order.cancelledAt === null) {
      await cancelled(tx, order, now);
      return { appOrder: true, changed: true };
    }
    return { appOrder: true, changed: false };
  });
}

export interface ReconcileReport {
  /** App orders the till finished (delivered or cancelled) whose rewards were not settled yet. */
  found: number;
  /** Of those, settled now. */
  settled: number;
  /** Order ids that failed (each in its own transaction; the rest went on). Tried again on the next run. */
  failed: string[];
}

/**
 * Catches up on status changes the hook never saw (map S8): the till bridge's 45-minute auto-cancel writes
 * web_orders.status directly, and a hook can fail. Every app order whose web_orders row is delivered (and not settled
 * as delivered) or cancelled (and not settled as cancelled, a refund after delivery included) goes through
 * onOrderStatusChange, oldest first, at most `limit`, timed at the till's own updated_at (kept between the order's
 * placing and `now`).

 * Idempotent: a re-run settles nothing twice. Call it first in the nightly job, and after the bridge's auto-cancel.
 */
export async function reconcileAppOrders(
  db: Db,
  now: Date,
  limit: number,
  options: { log?: (event: ServerLogEvent) => void } = {},
): Promise<ReconcileReport> {
  await requireSchema(db);
  const rows = await db.query<{ order_id: unknown; status: unknown; updated_at: unknown; placed_at: unknown }>(
    `SELECT a.order_id, w.status, w.updated_at, a.placed_at

       FROM rw_app_orders a JOIN web_orders w ON w.id = a.order_id
      WHERE a.cancelled_at IS NULL
        AND ((w.status = 'delivered' AND a.delivered_at IS NULL) OR w.status = 'cancelled')
      ORDER BY a.placed_at, a.order_id
      LIMIT $1`,
    [Math.max(1, Math.min(10_000, Math.floor(limit)))],
  );
  const report: ReconcileReport = { found: rows.length, settled: 0, failed: [] };
  for (const row of rows) {
    const orderId = text(row.order_id);
    const status: OrderStatus = row.status === 'delivered' ? 'delivered' : 'cancelled';
    // The till's time, kept between the order's placing and now (a till clock running fast or slow moves nothing).
    const at = new Date(Math.max(date(row.placed_at).getTime(), Math.min(date(row.updated_at).getTime(), now.getTime())));

    try {
      if ((await onOrderStatusChange(db, orderId, status, at)).changed) report.settled += 1;
    } catch (e) {
      report.failed.push(orderId);
      try {
        options.log?.({ kind: 'job_error', job: 'reconcile', ref: orderId, error: safeError(e) });
      } catch {
        // The log is best effort.
      }
    }
  }
  return report;
}
