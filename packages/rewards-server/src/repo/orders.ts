// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { activityExpiresAt, DAY_MS, type Fulfilment, type OrderStatus, type PricedLine, type RewardSettings } from '@cheeseoclock/rewards-shared';

import { date, dateOrNull, int, json, text, textOrNull, type Db, type Row } from '../db';

/** What rw_app_orders keeps of an order (the full rewards snapshot stays a server-side jsonb). */
export interface AppOrder {
  orderId: string;
  customerId: string;
  branchId: string;
  requestHash: string;
  fulfilment: Fulfilment;
  addressKey: string | null;
  deviceHash: string | null;
  inviterId: string | null;
  /** The food the rules count (D3): after the shop's offer, before tax, without delivery. */
  foodSubtotalCents: number;
  eligibleFoodCents: number;
  creditUsedCents: number;
  /** The shop's own offer on the order (its % off), as it billed it. */
  shopDiscountCents: number;
  /** The tax the shop's bill adds. */
  taxCents: number;
  deliveryFeeCents: number;
  totalCents: number;
  cashbackCents: number;
  lines: StoredLines;
  /** The inviter's share as quoted at placement (after Profit Guard). */
  inviterShareCents: number;
  placedAt: Date;
  etaAt: Date;
  deliveredAt: Date | null;
  cancelledAt: Date | null;
}

/** The order's lines as the app saw them (choices included), and the summary line ("Crown Crust, large fries"). */
export interface StoredLines {
  priced: PricedLine[];
  summary: string;
}

const COLUMNS = `order_id, customer_id, branch_id, request_hash, fulfilment, address_key, device_hash, inviter_id,
  food_subtotal_cents, eligible_food_cents, credit_used_cents, shop_discount_cents, tax_cents, delivery_fee_cents,
  total_cents, cashback_cents, lines,
  (rewards ->> 'inviterShareCents')::int AS inviter_share_cents, placed_at, eta_at, delivered_at, cancelled_at`;

function appOrderOf(row: Row): AppOrder {
  return {
    orderId: text(row.order_id),
    customerId: text(row.customer_id),
    branchId: text(row.branch_id),
    requestHash: text(row.request_hash),
    fulfilment: row.fulfilment === 'pickup' ? 'pickup' : 'delivery',
    addressKey: textOrNull(row.address_key),
    deviceHash: textOrNull(row.device_hash),
    inviterId: textOrNull(row.inviter_id),
    foodSubtotalCents: int(row.food_subtotal_cents),
    eligibleFoodCents: int(row.eligible_food_cents),
    creditUsedCents: int(row.credit_used_cents),
    shopDiscountCents: int(row.shop_discount_cents ?? 0),
    taxCents: int(row.tax_cents ?? 0),
    deliveryFeeCents: int(row.delivery_fee_cents),
    totalCents: int(row.total_cents),
    cashbackCents: int(row.cashback_cents),
    lines: json(row.lines) as StoredLines,
    inviterShareCents: int(row.inviter_share_cents ?? 0),
    placedAt: date(row.placed_at),
    etaAt: date(row.eta_at),
    deliveredAt: dateOrNull(row.delivered_at),
    cancelledAt: dateOrNull(row.cancelled_at),
  };
}

export async function appOrderById(db: Db, orderId: string, lock = false): Promise<AppOrder | null> {
  const rows = await db.query(`SELECT ${COLUMNS} FROM rw_app_orders WHERE order_id = $1${lock ? ' FOR UPDATE' : ''}`, [orderId]);
  return rows[0] ? appOrderOf(rows[0]) : null;
}

export async function appOrderByKey(db: Db, customerId: string, idempotencyKey: string): Promise<AppOrder | null> {
  const rows = await db.query(`SELECT ${COLUMNS} FROM rw_app_orders WHERE customer_id = $1 AND idempotency_key = $2`, [
    customerId,
    idempotencyKey,
  ]);
  return rows[0] ? appOrderOf(rows[0]) : null;
}

/** The customer's earliest delivered (not cancelled) app order: the one that can earn the welcome. */
export async function firstDeliveredOrder(db: Db, customerId: string): Promise<AppOrder | null> {
  const rows = await db.query(
    `SELECT ${COLUMNS} FROM rw_app_orders
      WHERE customer_id = $1 AND delivered_at IS NOT NULL AND cancelled_at IS NULL
      ORDER BY delivered_at, order_id LIMIT 1`,
    [customerId],
  );
  return rows[0] ? appOrderOf(rows[0]) : null;
}

/**
 * Delivered (not cancelled) app orders delivered before `before`: the birthday gift needs one before the birthday
 * (BIRTHDAY_MIN_ORDERS), so a first order on the birthday itself never pays that year's gift.
 */
export async function deliveredAppOrdersBefore(db: Db, customerId: string, before: Date): Promise<number> {
  const rows = await db.query<{ n: unknown }>(
    `SELECT count(*)::int AS n FROM rw_app_orders
      WHERE customer_id = $1 AND delivered_at IS NOT NULL AND delivered_at < $2 AND cancelled_at IS NULL`,
    [customerId, before],
  );
  return int(rows[0]?.n ?? 0);
}

/** When the customer's first delivered (not cancelled) app order arrived: "What do you do?" is asked only near it. */
export async function firstDeliveredAt(db: Db, customerId: string): Promise<Date | null> {
  const rows = await db.query<{ at: unknown }>(
    `SELECT min(delivered_at) AS at FROM rw_app_orders
      WHERE customer_id = $1 AND delivered_at IS NOT NULL AND cancelled_at IS NULL`,
    [customerId],
  );
  return dateOrNull(rows[0]?.at);
}

/** Delivered (not cancelled) app orders, newest first: the "usual" basket is picked from these. */
export async function deliveredOrders(db: Db, customerId: string, limit: number): Promise<AppOrder[]> {
  const rows = await db.query(
    `SELECT ${COLUMNS} FROM rw_app_orders
      WHERE customer_id = $1 AND delivered_at IS NOT NULL AND cancelled_at IS NULL
      ORDER BY delivered_at DESC LIMIT $2`,
    [customerId, limit],
  );
  return rows.map(appOrderOf);
}

/** The till's side of an order (web_orders): its status, number once imported, and the delivery line. */
export interface ShopOrder {
  status: OrderStatus;
  number: string | null;
  addressLine: string;
}

export async function shopOrderOf(db: Db, orderId: string): Promise<ShopOrder | null> {
  const rows = await db.query('SELECT status, pos_order_number, address_line FROM web_orders WHERE id = $1', [orderId]);
  const row = rows[0];
  return row
    ? { status: text(row.status) as OrderStatus, number: textOrNull(row.pos_order_number), addressLine: text(row.address_line) }
    : null;
}

/** Delivered (not cancelled) app orders of a customer, oldest first. */
async function deliveredTimes(db: Db, customerId: string): Promise<Date[]> {
  const rows = await db.query<{ delivered_at: unknown }>(
    `SELECT delivered_at FROM rw_app_orders
      WHERE customer_id = $1 AND delivered_at IS NOT NULL AND cancelled_at IS NULL ORDER BY delivered_at`,
    [customerId],
  );
  return rows.map((r) => date(r.delivered_at));
}

/** The customer's activity: 90 days after the latest delivered order, and how many delivered in the level window. */
export interface Activity {
  expiresAt: Date | null;
  ordersInWindow: number;
}

export function activityOf(delivered: readonly Date[], now: Date, settings: RewardSettings): Activity {
  const last = delivered.filter((d) => d.getTime() <= now.getTime()).at(-1) ?? null;
  const from = now.getTime() - settings.levelWindowDays * DAY_MS;
  return {
    expiresAt: activityExpiresAt(last, settings),
    ordersInWindow: delivered.filter((d) => d.getTime() > from && d.getTime() <= now.getTime()).length,
  };
}

export async function loadActivity(db: Db, customerId: string, now: Date, settings: RewardSettings): Promise<Activity> {
  return activityOf(await deliveredTimes(db, customerId), now, settings);
}
