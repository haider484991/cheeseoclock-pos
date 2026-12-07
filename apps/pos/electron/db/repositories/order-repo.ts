import { v5 as uuidv5, v7 as uuidv7 } from 'uuid';
import log from 'electron-log/main';
import type { AppDatabase } from '../connection.js';
import { nowIso, type Actor } from './base.js';
import { enqueueSync } from './sync-repo.js';
import { writeAudit } from './audit-repo.js';
import { decrementForOrder } from './stock-movement-repo.js';
import { getOrderStockStatus, settleOrderStock } from './order-stock-repo.js';
import { recordDrawerOpen } from './drawer-open-repo.js';
import { findCashMovement, getCurrentShift, recordDeliveryChargeToRider, TRIP_PAYOUT_REASON_START } from './shift-repo.js';
import { skipFbrForOrder, touchedFbrProduction } from './fbr-queue-repo.js';
import { listModifierGroupsForItem, listModifiersByGroup } from './modifier-repo.js';
import { noDiscountOf } from './category-repo.js';
import {
  buildOrderHistoryWhere,
  historyPage,
  methodsFromLegs,
  IS_NOT_PAID_SQL,
  IS_SALE_SQL,
  NET_TOTAL_SQL,
  REFUSED_ITEM_AUDIT_KEY,
  REFUSED_ITEM_MARKED_SQL,
  REFUSED_ITEM_REFUND_OWED_SQL,
} from '../order-history-query.js';
import { kitchenHearsOfClose } from '@cheeseoclock/pos-domain';
import {
  activeFoodpandaDeal,
  computeDiscountCents,
  dealAmount,
  dealMinTillCents,
  formatCents,
  deliveryAreas,
  deliveryChargeTarget,
  discountBaseCents,
  planDeliveryChargeOnAreaChange,
  sameDeliveryArea,
  type DeliveryChargeTarget,
  type DiscountScope,
  discountRuleScope,
  storedDiscountAlsoOffDeliveryCharge,
  storedDiscountScope,
  foodpandaDealRule,
  foodpandaTerms,
  matchOffer,
  matchOffers,
  assignOfferLines,
  isCategoryOffer,
  taxAfterDiscountRows,
  type DiscountRowShare,
  type MethodQuote,
  type OfferLine,
  mostOffWithoutManagerCents,
  normalizePhone,
  offerAmount,
  offerCanApplyTo,
  parseDiscountBaseRule,
  parseFoodpandaDealRule,
  parseOfferRule,
  websitePartRule,
  declinedOfferRule,
  taxAfterDiscount,
  tillDiscountRule,
  digitalCentsOf,
  methodWords,
  settleLegs,
  settledIncludedTax,
  tradingDayOfInstant,
  validateOrderForTender,
  validateVoid,
  validateDiscountInput,
  requiresManagerApproval,
  discountReasonMissing,
  DISCOUNT_REASON_REQUIRED,
  NOTHING_TO_DISCOUNT,
  freeOrderRule,
  isFreeOrderRule,
  orderEditBlock,
  FREE_ORDER_IS_ALL,
  FREE_ORDER_NEEDS_MANAGER,
  FREE_ORDER_NEEDS_REASON,
  FREE_ORDER_NOT_FOODPANDA,
  parseVoucherRule,
  voucherAmountCents,
  voucherBillReason,
  voucherCanCover,
  voucherLineOf,
  voucherNumberText,
  voucherRule,
  type VoucherLine,
  APP_CREDIT_LABEL,
  APP_CREDIT_METHOD,
  amountDueOf,
  appCreditOf,
  creditPaidOneWay,
  creditReducedQuote,
  isAppCreditMethod,
  legsWithCredit,
} from '@cheeseoclock/pos-domain';
import { checkVoucher, findVoucherBatch } from '../vouchers-read.js';
import {
  readApprovalLimits,
  readDeliveryFeeItemIds,
  readDeliveryZones,
  readDiscountAlsoOffDeliveryCharge,
  readDiscountReasonRequired,
  readShopSetting,
} from '../business-settings-read.js';
import {
  type WebDiscountPart,
  COC_ID_NAMESPACE,
  FOODPANDA_ORDER_CODE_MAX,
  categoryNeverDiscounted,
  deliveryChargeItemName,
  deliveryChargeLinesCents,
  isDeliveryChargeLine,
  isDeliveryChargeMenuItem,
  billByMethod,
  isOutsideRiderOrder,
  isRatedPaymentMethod,
  type RatedPaymentMethod,
  methodMapJson,
  paidAfterItLeft,
  parseMethodRates,
  parseMethodTotals,
  RATED_PAYMENT_METHODS,
  rateByMethod,
  type MethodRatesBps,
  type MethodTotalsCents,
  type RatesByMethod,
} from '@cheeseoclock/shared-types';
import type {
  ApplyVoucherRequest,
  CameBy,
  DiscountBaseRule,
  FoodpandaTenderCheck,
  OfferRule,
  OrderCameBy,
  Order,
  OrderItem,
  OrderItemModifier,
  OrderMode,
  OrderStatus,
  Payment,
  PaymentMethod,
  OrderSnapshot,
  OrderStockAnswer,
  PrepStation,
  RefusedItemRefundOwed,
  StockSettlement,
  TestDeleteStock,
  UUID,
  DeletedTestsPage,
  OrderStockStatus,
  TestDeletePreview,
  TestDeleteResult,
  TestDeleteShiftCash,
  TestDeleteStockState,
} from '@cheeseoclock/shared-types';
import type {
  OrderHistoryFilter,
  OrderHistoryPage,
  OrderHistoryRow,
} from '@cheeseoclock/shared-types';
import { orderChoiceGroups, saleOpensDrawer, type DrawerOpensOn } from '@cheeseoclock/shared-types';

interface OrderRow {
  id: string;
  order_number: string;
  mode: OrderMode;
  status: OrderStatus;
  table_id: string | null;
  customer_id: string | null;
  cashier_id: string;
  shift_id: string | null;
  source: 'pos' | 'web';
  notes: string | null;
  subtotal_cents: number;
  discount_cents: number;
  tax_cents: number;
  total_cents: number;
  paid_at: string | null;
  voided_at: string | null;
  voided_by: string | null;
  void_reason: string | null;
  customer_name_snapshot: string | null;
  customer_phone_snapshot: string | null;
  delivery_address_snapshot: string | null;
  delivery_notes: string | null;
  assigned_rider_id: string | null;
  dispatched_at: string | null;
  delivered_at: string | null;
  created_at: string;
  updated_at: string;
  device_id: string;
  version: number;
  deleted_at?: string | null;
  deleted_by?: string | null;
  delete_reason?: string | null;
  delete_kind?: string | null;
  delete_stock?: string | null;
  /** How it came in (0044): 'walk_in' | 'phone' | 'whatsapp' | 'website' | 'foodpanda'; null = not asked. */
  came_by?: string | null;
  /** When it first left 'open' (0048); null = before 0.7.34, or never sent. */
  sent_at?: string | null;
  /** What an outside rider keeps, frozen at Send out (0049); null = own rider, not out, or before 0.7.34. */
  rider_keeps_cents?: number | null;
  /** The bill by card / wallet / bank (0052); null = no card rate on the order. */
  digital_total_cents?: number | null;
  /** The part before tax paid by card / wallet / bank, and the tax on it (0052); 0 = none. */
  digital_net_cents?: number | null;
  digital_tax_cents?: number | null;
  /** The bill by each way of paying whose bill differs from the bill by card (0054); null = none. */
  method_totals_json?: string | null;
  /** The tax inside the tax-included lines, and its part paid at a rate of its own (0057); 0 = none. */
  included_tax_cents?: number | null;
  digital_included_tax_cents?: number | null;
  /** The Cheese Cash (app) the customer spent on it (0058); 0 = none. */
  app_credit_cents?: number | null;
}

const ORDER_CAME_BY: readonly string[] = ['walk_in', 'phone', 'whatsapp', 'website', 'foodpanda'];
function isOrderCameBy(v: unknown): v is OrderCameBy {
  return typeof v === 'string' && ORDER_CAME_BY.includes(v);
}

/**
 * Where an order is, in words for the screen. These refusals now reach the
 * cashier as written ("…a sent_to_kitchen order" read like a fault).
 */
const STATUS_WORDS: Record<OrderStatus, string> = {
  open: 'still open',
  sent_to_kitchen: 'already with the kitchen',
  preparing: 'being cooked',
  ready: 'ready',
  out_for_delivery: 'out for delivery',
  delivered: 'delivered',
  served: 'served',
  paid: 'paid and closed',
  void: 'cancelled',
  refunded: 'refunded',
};
const said = (s: OrderStatus): string => STATUS_WORDS[s] ?? s;

function rowToOrder(row: OrderRow): Order {
  return {
    id: row.id as Order['id'],
    orderNumber: row.order_number as Order['orderNumber'],
    mode: row.mode,
    status: row.status,
    tableId: (row.table_id ?? null) as Order['tableId'],
    customerId: (row.customer_id ?? null) as Order['customerId'],
    cashierId: row.cashier_id as Order['cashierId'],
    shiftId: (row.shift_id ?? '') as Order['shiftId'],
    source: row.source,
    notes: row.notes,
    subtotalCents: row.subtotal_cents as Order['subtotalCents'],
    discountCents: row.discount_cents as Order['discountCents'],
    taxCents: row.tax_cents as Order['taxCents'],
    totalCents: row.total_cents as Order['totalCents'],
    // The bill by card / wallet / bank (0052), only on an order with a card
    // rate; and, once paid, what of it went at the card rate. An order from
    // before 0052, or without a card rate, reads exactly as before.
    ...(typeof row.digital_total_cents === 'number' ? { digitalTotalCents: row.digital_total_cents as Order['totalCents'] } : {}),
    ...(row.digital_net_cents ? { digitalNetCents: row.digital_net_cents as Order['totalCents'] } : {}),
    ...(row.digital_tax_cents ? { digitalTaxCents: row.digital_tax_cents as Order['totalCents'] } : {}),
    // The bill by each way of paying with a rate of its own (0054), only when one has: every
    // other order reads exactly as before.
    ...methodTotalsOf(row.method_totals_json),
    // The tax inside its tax-included lines (0057), only on an order that has some: every
    // other order reads exactly as before.
    ...(row.included_tax_cents ? { includedTaxCents: row.included_tax_cents as Order['taxCents'] } : {}),
    ...(row.digital_included_tax_cents ? { digitalIncludedTaxCents: row.digital_included_tax_cents as Order['taxCents'] } : {}),
    // The Cheese Cash (app) spent on it (0058), only on an app order that spent some: every
    // other order reads exactly as before (pos-domain appCreditOf reads it as 0).
    ...(row.app_credit_cents ? { appCreditCents: row.app_credit_cents as Order['totalCents'] } : {}),
    createdAt: row.created_at,
    // When it was sent (0048), only once it was: an order never sent, or one
    // from before 0.7.34, reads exactly as before (every reader falls back to
    // createdAt).
    ...(row.sent_at ? { sentAt: row.sent_at } : {}),
    paidAt: row.paid_at,
    voidedAt: row.voided_at,
    voidedBy: row.voided_by as Order['voidedBy'],
    voidReason: row.void_reason,
    assignedRiderId: (row.assigned_rider_id ?? null) as Order['assignedRiderId'],
    dispatchedAt: row.dispatched_at,
    deliveredAt: row.delivered_at,
    // What an outside rider keeps (0049), only on an order sent out with one
    // (0 included): one of the shop's own riders, an order not out yet and
    // any order from before 0.7.34 read exactly as before.
    ...(typeof row.rider_keeps_cents === 'number' ? { riderKeepsCents: row.rider_keeps_cents as Order['totalCents'] } : {}),
    // How it came in (0044), only when it was said: an order nobody asked
    // about reads exactly as before.
    ...(isOrderCameBy(row.came_by) ? { cameBy: row.came_by } : {}),
    // Only a deleted order (read with includeDeleted) carries these: a live
    // order's images and audit rows stay exactly as they were.
    ...(row.deleted_at
      ? {
          deletedAt: row.deleted_at,
          deletedBy: (row.deleted_by ?? null) as Order['voidedBy'],
          deleteReason: row.delete_reason ?? null,
          deleteKind: row.delete_kind === 'test' ? ('test' as const) : null,
          deleteStock: isTestDeleteStock(row.delete_stock) ? row.delete_stock : null,
        }
      : {}),
  };
}

/** `{ methodRatesBps }` from a line's stored method_rates_snapshot_json, or nothing at all when it holds none. */
function lineMethodRatesOf(json: string | null | undefined): { methodRatesBps?: MethodRatesBps } {
  const rates = parseMethodRates(json);
  return rates ? { methodRatesBps: rates } : {};
}

/** `{ methodTotalsCents }` from a stored method_totals_json, or nothing at all when it holds none. */
function methodTotalsOf(json: string | null | undefined): { methodTotalsCents?: Order['methodTotalsCents'] } {
  const totals = parseMethodTotals(json);
  return totals ? { methodTotalsCents: totals as Order['methodTotalsCents'] } : {};
}

function isTestDeleteStock(v: unknown): v is TestDeleteStock {
  return v === 'put_back' || v === 'waste' || v === 'none' || v === 'settled_before';
}

const ORDER_SELECT = `
  id, order_number, mode, status, table_id, customer_id, cashier_id, shift_id, source, notes,
  subtotal_cents, discount_cents, tax_cents, total_cents, paid_at, voided_at, voided_by, void_reason,
  customer_name_snapshot, customer_phone_snapshot, delivery_address_snapshot, delivery_notes,
  assigned_rider_id, dispatched_at, delivered_at,
  created_at, updated_at, device_id, version,
  deleted_at, deleted_by, delete_reason, delete_kind, delete_stock, came_by, sent_at, rider_keeps_cents,
  digital_total_cents, digital_net_cents, digital_tax_cents, method_totals_json,
  included_tax_cents, digital_included_tax_cents, app_credit_cents
`;

/**
 * The Live Orders clock in SQL (the owner, 2 Oct 2026: count the card from
 * when the order is sent): when the order was sent, or when it was started
 * for one from before 0.7.34. Written exactly like the expression of
 * idx_orders_status_sent (migration 0048), so a query that filters or sorts
 * on it can use that index.
 */
export const ORDER_CLOCK_SQL = 'COALESCE(sent_at, created_at)';

export function findOrder(db: AppDatabase, id: string): Order | null {
  const row = db
    .prepare(`SELECT ${ORDER_SELECT} FROM orders WHERE id = ? AND deleted_at IS NULL`)
    .get(id) as OrderRow | undefined;
  return row ? rowToOrder(row) : null;
}

export function listOrders(
  db: AppDatabase,
  opts?: { status?: OrderStatus; sinceIso?: string; limit?: number },
): Order[] {
  const conditions: string[] = ['deleted_at IS NULL'];
  const params: unknown[] = [];
  if (opts?.status) {
    conditions.push('status = ?');
    params.push(opts.status);
  }
  if (opts?.sinceIso) {
    conditions.push('created_at >= ?');
    params.push(opts.sinceIso);
  }
  const limit = opts?.limit ?? 200;
  const rows = db
    .prepare(
      `SELECT ${ORDER_SELECT} FROM orders WHERE ${conditions.join(' AND ')}
        ORDER BY created_at DESC LIMIT ?`,
    )
    .all(...params, limit) as OrderRow[];
  return rows.map(rowToOrder);
}

/**
 * Order History page: one page of PLACED orders (never a cart still being
 * rung up — see PLACED_ORDER_SQL) plus totals across every page, all under
 * the same filters. Filter/search rules live in ../order-history-query.ts.
 */
export function listOrderHistory(
  db: AppDatabase,
  filter?: OrderHistoryFilter,
): OrderHistoryPage {
  const where = buildOrderHistoryWhere(filter);
  const { limit, offset } = historyPage(filter);

  const rows = db
    .prepare(
      `SELECT
         o.id, o.order_number, o.mode, o.source, o.status,
         o.customer_name_snapshot, o.customer_phone_snapshot,
         o.total_cents, o.paid_at, o.created_at,
         u.full_name AS cashier_name,
         t.label AS table_label,
         r.name AS rider_name,
         o.rider_keeps_cents IS NOT NULL AS outside_rider,
         (SELECT COALESCE(SUM(oi.quantity), 0) FROM order_items oi
            WHERE oi.order_id = o.id AND oi.deleted_at IS NULL
              AND oi.parent_order_item_id IS NULL) AS item_count,
         (SELECT COALESCE(-SUM(rp.amount_cents), 0) FROM payments rp
            WHERE rp.order_id = o.id AND rp.deleted_at IS NULL AND rp.amount_cents < 0) AS refunded_cents,
         (SELECT group_concat(lp.method || ':' || lp.amount_cents, ',') FROM payments lp
            WHERE lp.order_id = o.id AND lp.deleted_at IS NULL AND lp.amount_cents > 0) AS pay_legs
        FROM orders o
        LEFT JOIN users u ON u.id = o.cashier_id
        LEFT JOIN tables t ON t.id = o.table_id
        LEFT JOIN riders r ON r.id = o.assigned_rider_id
       WHERE ${where.sql}
       ORDER BY o.created_at DESC, o.id DESC
       LIMIT ? OFFSET ?`,
    )
    .all(...where.params, limit, offset) as Array<{
    id: string;
    order_number: string;
    mode: OrderMode;
    source: 'pos' | 'web';
    status: OrderStatus;
    customer_name_snapshot: string | null;
    customer_phone_snapshot: string | null;
    total_cents: number;
    paid_at: string | null;
    created_at: string;
    cashier_name: string | null;
    table_label: string | null;
    rider_name: string | null;
    outside_rider: number;
    item_count: number;
    refunded_cents: number;
    pay_legs: string | null;
  }>;

  const totals = db
    .prepare(
      `SELECT
         COUNT(*) AS orderCount,
         COALESCE(SUM(CASE WHEN ${IS_SALE_SQL} THEN 1 ELSE 0 END), 0) AS paidCount,
         COALESCE(SUM(CASE WHEN ${IS_SALE_SQL} THEN ${NET_TOTAL_SQL} ELSE 0 END), 0) AS salesCents,
         COALESCE(SUM(CASE WHEN ${IS_NOT_PAID_SQL} THEN 1 ELSE 0 END), 0) AS notPaidCount,
         COALESCE(SUM(CASE WHEN ${IS_NOT_PAID_SQL} THEN o.total_cents ELSE 0 END), 0) AS notPaidCents,
         COALESCE(SUM(CASE WHEN o.status = 'void' THEN 1 ELSE 0 END), 0) AS cancelledCount,
         COALESCE(SUM(CASE WHEN o.status = 'void' THEN o.total_cents ELSE 0 END), 0) AS cancelledCents
        FROM orders o
       WHERE ${where.sql}`,
    )
    .get(...where.params) as {
    orderCount: number;
    paidCount: number;
    salesCents: number;
    notPaidCount: number;
    notPaidCents: number;
    cancelledCount: number;
    cancelledCents: number;
  };

  const refunds = db
    .prepare(
      `SELECT COUNT(DISTINCT p.order_id) AS refundCount,
              COALESCE(-SUM(p.amount_cents), 0) AS refundedCents
         FROM payments p
         JOIN orders o ON o.id = p.order_id
        WHERE p.deleted_at IS NULL AND p.amount_cents < 0
          AND ${where.sql}`,
    )
    .get(...where.params) as { refundCount: number; refundedCents: number };

  const byMethod = db
    .prepare(
      `SELECT p.method AS method, SUM(p.amount_cents) AS netCents
         FROM payments p
         JOIN orders o ON o.id = p.order_id
        WHERE p.deleted_at IS NULL
          AND ${where.sql}
        GROUP BY p.method
        ORDER BY netCents DESC`,
    )
    .all(...where.params) as Array<{ method: PaymentMethod; netCents: number }>;

  const pageRows: OrderHistoryRow[] = rows.map((r) => ({
    id: r.id,
    orderNumber: r.order_number,
    mode: r.mode,
    source: r.source,
    status: r.status,
    customerName: r.customer_name_snapshot,
    customerPhone: r.customer_phone_snapshot,
    tableLabel: r.table_label,
    cashierName: r.cashier_name ?? 'Unknown',
    riderName: r.rider_name,
    // Sent out with an outside rider (0049): only then, so every other row reads as before.
    ...(r.outside_rider === 1 ? { outsideRider: true } : {}),
    itemCount: r.item_count,
    totalCents: r.total_cents,
    refundedCents: r.refunded_cents,
    paidAt: r.paid_at,
    createdAt: r.created_at,
    paymentMethods: methodsFromLegs(r.pay_legs),
  }));

  return {
    rows: pageRows,
    total: totals.orderCount,
    summary: {
      ...totals,
      refundCount: refunds.refundCount,
      refundedCents: refunds.refundedCents,
      byMethod: byMethod.filter((m) => m.netCents !== 0),
    },
  };
}

// -----------------------------------------------------------------------------
// Daily order number — pure-local counter, format YYYYMMDD-NNNN.
// -----------------------------------------------------------------------------

/**
 * The shift credited with money changing hands *now*: the shift open on this
 * device. Orders are linked to the shift they were created in, but a COD
 * delivery is often paid after that shift closed — stamping the payment
 * separately keeps the drawer reconciliation honest.
 *
 * There is no fallback any more. Falling back to the order's own shift put
 * cash taken after a close into a shift whose expected cash was already
 * frozen, and with no shift at all into no reconciliation (audit 2026-09-25):
 * money only changes hands while a shift is open.
 */
function shiftForPayment(db: AppDatabase, deviceId: string): string {
  const row = db
    .prepare(
      `SELECT id FROM shifts
        WHERE device_id = ? AND closed_at IS NULL AND deleted_at IS NULL
        ORDER BY opened_at DESC LIMIT 1`,
    )
    .get(deviceId) as { id: string } | undefined;
  if (!row) {
    throw new Error('No shift is open on this till — open a shift before taking or returning money');
  }
  return row.id;
}

/**
 * Every payment and refund row gets its sync entry AND an audit entry with its
 * amount and method (CLAUDE.md: row + sync + audit). The audit log used to
 * hold only order images, so a partial refund's amount and method were in no
 * tamper-evident record at all (audit 2026-09-25).
 */
function enqueuePaymentSyncAndAudit(
  db: AppDatabase,
  entry: Parameters<typeof enqueueSync>[1],
  actorUserId: string,
): void {
  enqueueSync(db, entry);
  const amount = (entry.payload as { amountCents?: number } | null)?.amountCents ?? 0;
  writeAudit(db, {
    entityType: 'payments',
    entityId: entry.entityId,
    action: amount < 0 ? 'refund' : 'create',
    actorUserId,
    before: null,
    after: entry.payload,
  });
}

/**
 * Foodpanda settles its own orders (migration 0020): its method belongs to
 * foodpanda orders alone, and a foodpanda order is paid with nothing else —
 * recorded as the dialog's default Cash it inflated the drawer's expected
 * cash every night (audit 2026-09-25).
 */
function assertMethodFitsOrder(mode: OrderMode, method: PaymentMethod, what: 'pay' | 'refund' = 'pay'): void {
  // The Cheese Cash (app) is settled by the till itself from the order (payAppCredit), and goes
  // back with a full refund: never a way a screen takes or hands back money.
  if (isAppCreditMethod(method)) throw new Error(APP_CREDIT_NOT_A_WAY);
  if ((mode === 'foodpanda') === (method === 'foodpanda')) return;
  if (what === 'refund') {
    throw new Error(
      mode === 'foodpanda'
        ? 'Foodpanda orders are refunded through Foodpanda, never from the drawer — choose Foodpanda as the method'
        : 'Foodpanda is only for foodpanda orders',
    );
  }
  throw new Error(
    mode === 'foodpanda'
      ? 'Foodpanda orders are paid through Foodpanda — choose Foodpanda as the method'
      : 'Foodpanda is only for foodpanda orders',
  );
}

// -----------------------------------------------------------------------------
// Cheese Cash (app) on the bill (migration 0058; the rewards app's phase 2).
// An app order can carry Cheese Cash the customer spent in the app: the
// website took it off AFTER tax, and the order keeps its whole bill. The till
// stores it once on the order at import (setOrderAppCredit), the customer pays
// the bill less it (pos-domain amountDueOf; with a card rate, the reduced
// quote, creditReducedQuote), and when the order is paid the till writes the
// credit's own payment row (payAppCredit, method 'app_credit') beside the
// customer's, so the payments add up to the bill. Never cash in the drawer.
// -----------------------------------------------------------------------------

/** A screen offered 'app_credit' as a way of paying or refunding (the words the screens show). */
export const APP_CREDIT_NOT_A_WAY = `${APP_CREDIT_LABEL} is taken off by the till itself: choose how the customer pays the rest`;

/** A change that would take the bill below the Cheese Cash already spent on it. */
export function appCreditAboveBill(creditCents: number, totalCents: number): string {
  return (
    `This order has ${formatCents(creditCents)} of ${APP_CREDIT_LABEL} on it: the bill can't go below that ` +
    `(it would be ${formatCents(totalCents)}). Keep the items, or cancel the order: the app then gives the Cheese Cash back.`
  );
}

/** Refused unless the order's bill still covers its Cheese Cash (inside the caller's transaction). */
function assertCoversAppCredit(db: AppDatabase, orderId: string): void {
  const row = db.prepare(`SELECT total_cents, app_credit_cents FROM orders WHERE id = ?`).get(orderId) as
    | { total_cents: number; app_credit_cents: number | null }
    | undefined;
  const credit = row?.app_credit_cents ?? 0;
  if (row && credit > 0 && row.total_cents < credit) throw new Error(appCreditAboveBill(credit, row.total_cents));
}

/** The order's live Cheese Cash rows, net (what the credit has settled, less any reversed). */
function appCreditPaidCents(db: AppDatabase, orderId: string): number {
  const row = db
    .prepare(`SELECT COALESCE(SUM(amount_cents), 0) AS n FROM payments WHERE order_id = ? AND method = ? AND deleted_at IS NULL`)
    .get(orderId, APP_CREDIT_METHOD) as { n: number };
  return Number(row.n);
}

/**
 * The credit's settlement, written when the order is paid (Pay, Picked up,
 * Take payment, Delivered + Pay, an outside rider's money): one payment row,
 * method 'app_credit', for exactly the order's Cheese Cash, in the shift
 * taking the customer's money (the open shift on this till), with its sync
 * row and audit row like every payment. Nothing on an order with none, and
 * nothing twice (a row already there). Inside the caller's transaction.
 */
function payAppCredit(db: AppDatabase, order: Order, now: string, actor: Actor & { userId: string }, shiftId?: string | null): void {
  const credit = appCreditOf(order);
  if (credit <= 0 || appCreditPaidCents(db, order.id) > 0) return;
  const shift = shiftId ?? shiftForPayment(db, actor.deviceId);
  const pid = uuidv7();
  db.prepare(
    `INSERT INTO payments
       (id, order_id, method, amount_cents, tendered_cents, reference_no,
        received_by_user_id, paid_at, created_at, updated_at, device_id, version, shift_id)
     VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, 1, ?)`,
  ).run(pid, order.id, APP_CREDIT_METHOD, credit, actor.userId, now, now, now, actor.deviceId, shift);
  enqueuePaymentSyncAndAudit(
    db,
    {
      entityType: 'payments',
      entityId: pid,
      op: 'upsert',
      payload: {
        id: pid,
        orderId: order.id,
        method: APP_CREDIT_METHOD,
        amountCents: credit,
        tenderedCents: null,
        referenceNo: null,
        paidAt: now,
        receivedByUserId: actor.userId,
      },
    },
    actor.userId,
  );
}

/**
 * Put the Cheese Cash an app order spent on the order (the bridge's import,
 * inside its transaction): orders.app_credit_cents, never more than the
 * order's total (a till that prices the order below the credit takes off the
 * whole bill and says so: `clamped`), with the order's sync row and an audit
 * row 'app_credit'. Only on an open website order with no payment yet: once
 * set it is never changed by a screen. 0 on an order with none writes
 * nothing.
 */
export function setOrderAppCredit(
  db: AppDatabase,
  orderId: string,
  creditCents: number,
  actor: Actor & { userId: string },
): { appCreditCents: number; clamped: boolean } {
  if (!Number.isInteger(creditCents) || creditCents < 0) throw new Error('Cheese Cash must be whole paisa, not below zero');
  let result = { appCreditCents: 0, clamped: false };
  db.transaction(() => {
    const order = findOrder(db, orderId);
    if (!order) throw new Error('Order not found');
    const before = appCreditOf(order);
    if (creditCents === 0 && before === 0) return;
    if (order.status !== 'open' || order.source !== 'web') throw new Error(`${APP_CREDIT_LABEL} goes only on a website order as it comes in`);
    const paid = db.prepare(`SELECT 1 AS x FROM payments WHERE order_id = ? AND deleted_at IS NULL LIMIT 1`).get(orderId);
    if (paid) throw new Error(`This order already has a payment: its ${APP_CREDIT_LABEL} can't change now`);
    const applied = Math.min(creditCents, Math.max(0, order.totalCents));
    const now = nowIso();
    db.prepare(`UPDATE orders SET app_credit_cents = ?, updated_at = ?, version = version + 1 WHERE id = ?`).run(applied, now, orderId);
    const after = findOrder(db, orderId)!;
    enqueueSync(db, { entityType: 'orders', entityId: orderId, op: 'upsert', payload: after });
    writeAudit(db, {
      entityType: 'orders',
      entityId: orderId,
      action: 'app_credit',
      actorUserId: actor.userId,
      before: order,
      after: applied < creditCents ? { ...after, appCreditAskedCents: creditCents } : after,
    });
    result = { appCreditCents: applied, clamped: applied < creditCents };
  })();
  if (result.clamped) {
    log.warn('Cheese Cash above the till’s bill: the whole bill taken off', { orderId, askedCents: creditCents, appliedCents: result.appCreditCents });
  }
  return result;
}

function nextOrderNumber(db: AppDatabase): string {
  const today = new Date();
  const ymd = `${today.getUTCFullYear()}${String(today.getUTCMonth() + 1).padStart(2, '0')}${String(
    today.getUTCDate(),
  ).padStart(2, '0')}`;
  const existing = db
    .prepare(`SELECT next_value FROM order_number_counter WHERE day_ymd = ?`)
    .get(ymd) as { next_value: number } | undefined;
  let next: number;
  if (!existing) {
    db.prepare(`INSERT INTO order_number_counter (day_ymd, next_value) VALUES (?, 2)`).run(ymd);
    next = 1;
  } else {
    next = existing.next_value;
    db.prepare(`UPDATE order_number_counter SET next_value = next_value + 1 WHERE day_ymd = ?`).run(
      ymd,
    );
  }
  return `${ymd}-${String(next).padStart(4, '0')}`;
}

// -----------------------------------------------------------------------------
// Create order
// -----------------------------------------------------------------------------

export interface CreateOrderInput {
  mode: OrderMode;
  tableId?: string | null;
  customerId?: string | null;
  notes?: string | null;
  source?: 'pos' | 'web';
  /** A counter order: how it came in (the chip the cashier tapped before the first item). */
  cameBy?: CameBy | null;
}

/**
 * How a new order came in (orders.came_by, 0044): a website order and a
 * foodpanda order fill it in themselves; a counter order takes the chip the
 * cashier tapped, or nothing (not asked).
 */
function cameByOfNewOrder(input: CreateOrderInput): OrderCameBy | null {
  if ((input.source ?? 'pos') === 'web') return 'website';
  if (input.mode === 'foodpanda') return 'foodpanda';
  return input.cameBy ?? null;
}

export function createOrder(
  db: AppDatabase,
  input: CreateOrderInput,
  actor: Actor & { userId: string },
): Order {
  const id = uuidv7();
  const now = nowIso();

  let order!: Order;
  const tx = db.transaction(() => {
    const orderNumber = nextOrderNumber(db);
    // Link to the currently-open shift on this device, if any. Orders taken
    // outside an open shift get null shift_id (managers can run the POS
    // without shift discipline if they want — opening a shift is opt-in).
    const openShift = db
      .prepare(
        `SELECT id FROM shifts
          WHERE device_id = ? AND closed_at IS NULL AND deleted_at IS NULL
          ORDER BY opened_at DESC LIMIT 1`,
      )
      .get(actor.deviceId) as { id: string } | undefined;
    const shiftId = openShift?.id ?? null;
    const cameBy = cameByOfNewOrder(input);
    order = {
      id: id as Order['id'],
      orderNumber: orderNumber as Order['orderNumber'],
      mode: input.mode,
      status: 'open',
      tableId: (input.tableId ?? null) as Order['tableId'],
      customerId: (input.customerId ?? null) as Order['customerId'],
      cashierId: actor.userId as Order['cashierId'],
      shiftId: (shiftId ?? '') as Order['shiftId'],
      source: input.source ?? 'pos',
      notes: input.notes ?? null,
      subtotalCents: 0 as Order['subtotalCents'],
      discountCents: 0 as Order['discountCents'],
      taxCents: 0 as Order['taxCents'],
      totalCents: 0 as Order['totalCents'],
      createdAt: now,
      paidAt: null,
      voidedAt: null,
      voidedBy: null,
      voidReason: null,
      assignedRiderId: null,
      dispatchedAt: null,
      deliveredAt: null,
      ...(cameBy ? { cameBy } : {}),
    };

    db.prepare(
      `INSERT INTO orders
         (id, order_number, mode, status, table_id, customer_id, cashier_id, shift_id, source,
          notes, subtotal_cents, discount_cents, tax_cents, total_cents,
          created_at, updated_at, device_id, version, came_by)
       VALUES (?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, ?, ?, ?, 1, ?)`,
    ).run(
      id,
      orderNumber,
      input.mode,
      input.tableId ?? null,
      input.customerId ?? null,
      actor.userId,
      shiftId, // null if no shift open on this device
      input.source ?? 'pos',
      input.notes ?? null,
      now,
      now,
      actor.deviceId,
      cameBy,
    );

    enqueueSync(db, {
      entityType: 'orders',
      entityId: id,
      op: 'upsert',
      payload: order,
    });
    writeAudit(db, {
      entityType: 'orders',
      entityId: id,
      action: 'create',
      actorUserId: actor.userId,
      before: null,
      after: order,
    });
    // A foodpanda order gets the shop's standing foodpanda deal now, frozen
    // onto it (nothing in it yet, so its rupees are Rs 0 until items land).
    if (input.mode === 'foodpanda' && (input.source ?? 'pos') === 'pos') putOnFoodpandaDeal(db, order, actor);
  });
  tx();
  log.info('Order created', { id, mode: input.mode });
  return order;
}

// -----------------------------------------------------------------------------
// The foodpanda deal (Settings -> foodpanda; shared-types shop-settings.ts)
// -----------------------------------------------------------------------------

/**
 * Who approved an automatic discount — the foodpanda deal or one of the
 * owner's automatic offers: the owner who last saved it
 * (business_settings.updated_by_user_id, the web pick-up pattern), or the
 * first active admin (the bridge's system actor) when that user is not on
 * this till. Being approved, it is never auto-cleared by the approval
 * re-check in recomputeOrderTotals.
 */
function foodpandaDealApprover(db: AppDatabase, savedByUserId: string | null): string | null {
  if (savedByUserId) {
    const u = db.prepare(`SELECT id FROM users WHERE id = ?`).get(savedByUserId) as { id: string } | undefined;
    if (u) return u.id;
  }
  const admin = db
    .prepare(
      `SELECT id FROM users
        WHERE is_active = 1 AND deleted_at IS NULL
        ORDER BY CASE role WHEN 'admin' THEN 0 WHEN 'manager' THEN 1 ELSE 2 END, created_at
        LIMIT 1`,
    )
    .get() as { id: string } | undefined;
  return admin?.id ?? null;
}

/**
 * Put the shop's foodpanda deal on an order that has just become foodpanda
 * (createOrder, setOrderMode). One discount row, source 'foodpanda', with
 * the deal's terms FROZEN in rule_json: the rupees are re-worked from them on
 * every cart change (recomputeOrderTotals), never from the live setting, so
 * a Save while this order is open, or one still on its way from the other
 * till, can't move it. The row replaces any other discount (one discount per
 * order), audited. No deal today (0%, or outside its dates): nothing is
 * touched, exactly as before the setting existed. Returns whether a row was
 * put on. Call inside the caller's transaction.
 */
function putOnFoodpandaDeal(db: AppDatabase, order: Order, actor: Actor & { userId: string }): boolean {
  const setting = readShopSetting(db, 'foodpanda.deal');
  const deal = activeFoodpandaDeal(setting.value, order.createdAt);
  if (!deal) return false;
  // Frozen with how much dearer the listing is now (foodpanda's minimum and
  // most-off are in its prices), and whether a discount comes off the
  // delivery charge now (Settings → Money & discounts: by default no — the
  // deal, its minimum and its most-off are worked on the food).
  const rule = foodpandaDealRule(
    deal,
    setting.savedAt,
    readShopSetting(db, 'foodpanda.fees').value.upliftBps,
    readDiscountAlsoOffDeliveryCharge(db),
  );
  const now = nowIso();

  const replaced = db
    .prepare(
      `SELECT id, discount_type, value, reason, amount_cents, source FROM order_discounts
        WHERE order_id = ? AND deleted_at IS NULL`,
    )
    .all(order.id) as Array<{ id: string; discount_type: string; value: number; reason: string | null; amount_cents: number; source: string | null }>;
  for (const r of replaced) {
    db.prepare(
      `UPDATE order_discounts SET deleted_at = ?, updated_at = ?, version = version + 1 WHERE id = ?`,
    ).run(now, now, r.id);
    enqueueSync(db, { entityType: 'order_discounts', entityId: r.id, op: 'delete', payload: { id: r.id, deletedAt: now } });
  }
  if (replaced.length > 0) {
    writeAudit(db, {
      entityType: 'order_discounts',
      entityId: order.id,
      action: 'replaced_by_foodpanda_deal',
      actorUserId: actor.userId,
      before: replaced,
      after: null,
    });
  }

  const approver = foodpandaDealApprover(db, setting.savedByUserId);
  const discountId = uuidv7();
  db.prepare(
    `INSERT INTO order_discounts
       (id, order_id, discount_type, value, reason, applied_by_user_id, approved_by_user_id,
        amount_cents, source, rule_json, created_at, updated_at, device_id, version)
     VALUES (?, ?, 'percent', ?, ?, ?, ?, 0, 'foodpanda', ?, ?, ?, ?, 1)`,
  ).run(discountId, order.id, rule.shopPercent, rule.label, actor.userId, approver, JSON.stringify(rule), now, now, actor.deviceId);
  enqueueSync(db, {
    entityType: 'order_discounts',
    entityId: discountId,
    op: 'upsert',
    payload: { id: discountId, orderId: order.id, source: 'foodpanda', rule },
  });
  writeAudit(db, {
    entityType: 'order_discounts',
    entityId: discountId,
    action: 'apply_foodpanda_deal',
    actorUserId: actor.userId,
    before: null,
    after: { orderId: order.id, source: 'foodpanda', rule, approverUserId: approver },
  });
  return true;
}

/**
 * Take the foodpanda deal off an order that stopped being foodpanda: the
 * deal exists only on foodpanda orders. Returns whether anything came off.
 * Call inside the caller's transaction.
 */
function takeOffFoodpandaDeal(db: AppDatabase, orderId: string, actor: Actor & { userId: string }): boolean {
  const rows = db
    .prepare(
      `SELECT id, value, reason, amount_cents, rule_json FROM order_discounts
        WHERE order_id = ? AND source = 'foodpanda' AND deleted_at IS NULL`,
    )
    .all(orderId) as Array<{ id: string; value: number; reason: string | null; amount_cents: number; rule_json: string | null }>;
  if (rows.length === 0) return false;
  const now = nowIso();
  for (const r of rows) {
    db.prepare(
      `UPDATE order_discounts SET deleted_at = ?, updated_at = ?, version = version + 1 WHERE id = ?`,
    ).run(now, now, r.id);
    enqueueSync(db, { entityType: 'order_discounts', entityId: r.id, op: 'delete', payload: { id: r.id, deletedAt: now } });
    writeAudit(db, {
      entityType: 'order_discounts',
      entityId: r.id,
      action: 'remove_foodpanda_deal',
      actorUserId: actor.userId,
      before: r,
      after: null,
    });
  }
  return true;
}

/** The audit action when an order stops being foodpanda and its till discount stops coming off the value deals. */
const LEAVE_VALUE_DEALS_OUT_ACTION = 'leave_value_deals_out';

/**
 * An order that stopped being foodpanda (setOrderMode): a till discount
 * given on it — a cashier's, or a manager's matching the tablet in place of
 * the deal — was frozen covering the value deals, as foodpanda's tablet
 * does. A counter order never discounts them (owner, 2 Oct 2026: value
 * deals never get any discount; no override, even a manager's), so its rule
 * is frozen again leaving them out (skipsNoDiscountLines), everything else
 * kept as it was given: its delivery-charge answer, its reason, who gave
 * and who approved it. Its rupees are then worked again by the caller
 * (recomputeOrderTotals) on the food without the deals. Only a till's own
 * rule is touched: not the website's, an automatic offer's (they already
 * skip), the foodpanda deal's (taken off by takeOffFoodpandaDeal) or a row
 * with no rule (an older till's).
 *
 * The approval limit: a % (every F3 preset) needs the same answer on any
 * base, and a manager's discount is never checked again. A rupee amount a
 * cashier gave without a PIN was within the limit on the food WITH the
 * deals; on the smaller base it may be more than the % limit, and the
 * cart-change re-check would then take it off, asking for a manager after
 * the fact. Instead it is lowered here, in the same audited change, to the
 * most a cashier may give without one on that base
 * (mostOffWithoutManagerCents): it stays on, nothing asks for a PIN, and the
 * order never carries more off than a cashier may give. One already over
 * the limit before the switch (the owner lowered it since) is left to the
 * re-check, as on any cart change. Returns whether a row changed. Inside
 * the caller's transaction.
 */
function leaveValueDealsOut(db: AppDatabase, orderId: string, actor: Actor & { userId: string }): boolean {
  const rows = db
    .prepare(
      `SELECT id, discount_type, value, reason, amount_cents, approved_by_user_id, rule_json FROM order_discounts
        WHERE order_id = ? AND source IS NULL AND deleted_at IS NULL
        ORDER BY created_at, id`,
    )
    .all(orderId) as Array<{
    id: string;
    discount_type: 'percent' | 'flat';
    value: number;
    reason: string | null;
    amount_cents: number;
    approved_by_user_id: string | null;
    rule_json: string | null;
  }>;
  let changed = false;
  for (const r of rows) {
    const rule = parseDiscountBaseRule(r.rule_json);
    if (!rule || rule.from !== 'till' || rule.skipsNoDiscountLines === true) continue;
    const refrozen = tillDiscountRule(rule.alsoOffDeliveryCharge, true);
    let value = r.value;
    if (r.discount_type === 'flat' && !r.approved_by_user_id) {
      const lines = discountLinesOf(db, orderId);
      // The one rule with the live limit (Settings → Money & discounts), on each base.
      const needsManager = (skipsNoDiscountLines: boolean): boolean =>
        requiresManagerApproval(
          { type: 'flat', value: r.value },
          discountBaseCents(lines, { alsoOffDeliveryCharge: rule.alsoOffDeliveryCharge, skipsNoDiscountLines }),
          readApprovalLimits(db),
        );
      if (!needsManager(false) && needsManager(true)) {
        const base = discountBaseCents(lines, { alsoOffDeliveryCharge: rule.alsoOffDeliveryCharge, skipsNoDiscountLines: true });
        value = Math.min(r.value, mostOffWithoutManagerCents(readApprovalLimits(db), base));
      }
    }
    const now = nowIso();
    db.prepare(
      `UPDATE order_discounts SET rule_json = ?, value = ?, updated_at = ?, version = version + 1 WHERE id = ?`,
    ).run(JSON.stringify(refrozen), value, now, r.id);
    enqueueSync(db, {
      entityType: 'order_discounts',
      entityId: r.id,
      op: 'upsert',
      payload: { id: r.id, rule: refrozen, value },
    });
    writeAudit(db, {
      entityType: 'order_discounts',
      entityId: r.id,
      action: LEAVE_VALUE_DEALS_OUT_ACTION,
      actorUserId: actor.userId,
      before: { orderId, discountType: r.discount_type, value: r.value, reason: r.reason, amountCents: r.amount_cents, rule },
      after: { orderId, discountType: r.discount_type, value, reason: r.reason, rule: refrozen },
    });
    changed = true;
  }
  return changed;
}

// -----------------------------------------------------------------------------
// The owner's automatic offers (Settings → Money & discounts, 'discounts.offers')
// -----------------------------------------------------------------------------

/** A live discount row as the offer step reads it. */
interface LiveDiscountRow {
  id: string;
  source: string | null;
  rule_json: string | null;
  discount_type: string;
  value: number;
  reason: string | null;
  amount_cents: number;
}

function liveDiscountRows(db: AppDatabase, orderId: string): LiveDiscountRow[] {
  return db
    .prepare(
      `SELECT id, source, rule_json, discount_type, value, reason, amount_cents FROM order_discounts
        WHERE order_id = ? AND deleted_at IS NULL
        ORDER BY created_at, id`,
    )
    .all(orderId) as LiveDiscountRow[];
}

/** Soft-delete offer rows (synced), one audit row each with why. Inside the caller's transaction. */
function takeOffOfferRows(db: AppDatabase, rows: ReadonlyArray<LiveDiscountRow>, actor: Actor, action: string): void {
  const now = nowIso();
  for (const r of rows) {
    db.prepare(`UPDATE order_discounts SET deleted_at = ?, updated_at = ?, version = version + 1 WHERE id = ?`).run(now, now, r.id);
    enqueueSync(db, { entityType: 'order_discounts', entityId: r.id, op: 'delete', payload: { id: r.id, deletedAt: now } });
    writeAudit(db, { entityType: 'order_discounts', entityId: r.id, action, actorUserId: actor.userId ?? null, before: r, after: null });
  }
}

/**
 * Put an automatic offer's row on an order: source 'offer', the offer's name
 * as its reason (it prints on the bill), approved by the owner who saved the
 * offers, its terms FROZEN in rule_json. `declined`: the cashier took it off
 * (Rs 0, "flat 0", so no till ever works rupees out of it). Its rupees are
 * worked by recomputeOrderTotals. Inside the caller's transaction.
 */
function insertOfferRow(
  db: AppDatabase,
  orderId: string,
  rule: OfferRule,
  approverUserId: string | null,
  actor: Actor,
  action: 'apply_offer' | 'decline_offer',
): string {
  const now = nowIso();
  const id = uuidv7();
  const appliedBy = actor.userId ?? approverUserId;
  const declined = rule.offer.declined === true;
  db.prepare(
    `INSERT INTO order_discounts
       (id, order_id, discount_type, value, reason, applied_by_user_id, approved_by_user_id,
        amount_cents, source, rule_json, created_at, updated_at, device_id, version)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'offer', ?, ?, ?, ?, 1)`,
  ).run(
    id,
    orderId,
    declined ? 'flat' : rule.offer.type,
    declined ? 0 : rule.offer.value,
    rule.offer.name,
    appliedBy,
    approverUserId,
    JSON.stringify(rule),
    now,
    now,
    actor.deviceId,
  );
  enqueueSync(db, { entityType: 'order_discounts', entityId: id, op: 'upsert', payload: { id, orderId, source: 'offer', rule } });
  writeAudit(db, {
    entityType: 'order_discounts',
    entityId: id,
    action,
    actorUserId: actor.userId ?? null,
    before: null,
    after: { orderId, source: 'offer', rule, approverUserId },
  });
  return id;
}

/** The trading day an order was started in, as the instants it runs between; null for a date that does not read. */
function offerDayOf(createdAt: string): { from: string; until: string } | null {
  const day = tradingDayOfInstant(createdAt);
  if (!day) return null;
  const from = `${day}T00:00:00.000Z`;
  return { from, until: new Date(Date.parse(from) + 86_400_000).toISOString() };
}

/**
 * The ids of the automatic offers this customer's phone already had today
 * (the trading day the order was started in) on ANOTHER order that is not
 * cancelled, refunded in full or deleted: "once per customer per day". An
 * order refunded in full gives the offer back, so it is rung again at the
 * same price (order-edit #12); one part refunded still has it. Only this
 * till's orders, and the other till's that have arrived (with the link down
 * it can repeat once there, which Reports → Team & leakage lists).
 *
 * Which order keeps it: one already sent or paid always counts; of two
 * still being rung up (the link came back with both on screen), the one
 * started first keeps it and only the later one loses it — each till seeing
 * the other's used to take it off both. `phones`: the phone as normalised
 * and as it was typed (an older customer row may hold either).
 * `leavingOut`: orders not counted (offerHeldByFor: as if they let it go).
 */
function offersUsedToday(
  db: AppDatabase,
  order: { id: string; createdAt: string },
  phones: readonly [string, string],
  opts: { leavingOut?: ReadonlySet<string> } = {},
): Set<string> {
  const day = offerDayOf(order.createdAt);
  if (!day) return new Set();
  const rows = db
    .prepare(
      `SELECT o.id AS orderId, json_extract(d.rule_json, '$.offer.id') AS offerId
         FROM orders o
         JOIN order_discounts d ON d.order_id = o.id
        WHERE o.created_at >= ? AND o.created_at < ? AND o.id != ?
          AND o.deleted_at IS NULL AND o.status NOT IN ('void', 'refunded')
          AND o.customer_phone_snapshot IN (?, ?)
          AND (o.status != 'open' OR o.created_at < ? OR (o.created_at = ? AND o.id < ?))
          AND d.deleted_at IS NULL AND d.source = 'offer' AND d.amount_cents > 0
          AND json_valid(d.rule_json)`,
    )
    .all(day.from, day.until, order.id, phones[0], phones[1], order.createdAt, order.createdAt, order.id) as Array<{
    orderId: string;
    offerId: unknown;
  }>;
  const used = new Set<string>();
  for (const r of rows) if (typeof r.offerId === 'string' && !opts.leavingOut?.has(r.orderId)) used.add(r.offerId);
  return used;
}

type OfferHeldBy = NonNullable<OrderSnapshot['offerHeldBy']>;

/**
 * OrderSnapshot.offerHeldBy (order-edit #12: cancel first, then ring again):
 * the order of this customer's phone, started today, that holds the
 * once-a-day offer this cart would get — still in the kitchen, Ready or out
 * for delivery, so the customer is changing it rather than ordering again.
 * Cancelled (unpaid) or refunded in full (paid), it lets the offer go, and
 * the offer goes on here at the next cart change. Only when that offer is
 * the one this order would get (its type, how it came in, its hours, its
 * minimum): the cart's words never promise an offer it would not get. An
 * open counter order with the customer's phone saved on it (a Pakistani
 * number) and no discount on it (one per order); null otherwise. Either
 * till's orders, the first sent first. `typedPhone`: customer_phone_snapshot.
 */
function offerHeldByFor(db: AppDatabase, order: Order, typedPhone: string | null, hasDiscount: boolean): OfferHeldBy | null {
  if (order.status !== 'open' || !offerCanApplyTo(order) || hasDiscount) return null;
  const phone = normalizePhone(typedPhone);
  const day = offerDayOf(order.createdAt);
  if (!phone || !day) return null;
  const phones: [string, string] = [phone, typedPhone ?? phone];
  const holders = db
    .prepare(
      `SELECT o.id, o.order_number, o.paid_at, json_extract(d.rule_json, '$.offer.id') AS offer_id
         FROM orders o
         JOIN order_discounts d ON d.order_id = o.id
        WHERE o.created_at >= ? AND o.created_at < ? AND o.id != ?
          AND o.deleted_at IS NULL
          AND o.status IN ('sent_to_kitchen', 'preparing', 'ready', 'out_for_delivery')
          AND o.customer_phone_snapshot IN (?, ?)
          AND d.deleted_at IS NULL AND d.source = 'offer' AND d.amount_cents > 0
          AND json_valid(d.rule_json) AND json_extract(d.rule_json, '$.offer.oncePerCustomerPerDay') = 1
        ORDER BY COALESCE(o.sent_at, o.created_at), o.id`,
    )
    .all(day.from, day.until, order.id, phones[0], phones[1]) as Array<{
    id: string;
    order_number: string;
    paid_at: string | null;
    offer_id: unknown;
  }>;
  if (holders.length === 0) return null;
  // The offer this order would get were those orders to let theirs go: the
  // offer step's own match, with the live setting.
  const setting = readShopSetting(db, 'discounts.offers');
  if (setting.newerFormat) return null;
  const lines = discountLinesOf(db, order.id);
  const pick = matchOffer(
    {
      source: order.source,
      mode: order.mode,
      cameBy: order.cameBy ?? null,
      hasPhone: true,
      createdAt: order.createdAt,
      foodCents: discountBaseCents(lines, { alsoOffDeliveryCharge: false, skipsNoDiscountLines: true }),
      subtotalCents: discountBaseCents(lines, { alsoOffDeliveryCharge: true, skipsNoDiscountLines: true }),
    },
    setting.value.offers,
    {
      alsoOffDeliveryCharge: readDiscountAlsoOffDeliveryCharge(db),
      settingsAt: setting.savedAt,
      usedToday: offersUsedToday(db, order, phones, { leavingOut: new Set(holders.map((h) => h.id)) }),
      current: null,
    },
  );
  const holder = pick ? holders.find((h) => h.offer_id === pick.rule.offer.id) : undefined;
  return holder
    ? {
        orderId: holder.id as OfferHeldBy['orderId'],
        orderNumber: String(holder.order_number) as OfferHeldBy['orderNumber'],
        paid: holder.paid_at !== null,
      }
    : null;
}

/**
 * THE offer step: put the owner's automatic offer on an open counter order,
 * keep it, swap it for a bigger one or take it off — pos-domain matchOffer
 * with the live setting, the order's frozen offer (if any) competing on its
 * own terms. Runs at every cart change (recomputeOrderTotals calls it
 * first), when the order type or how it came in changes, and when its
 * customer's phone is saved or taken off. Returns whether a row changed.
 *
 *  - Only a counter order still being rung up (source 'pos', status 'open');
 *    a website order never, and a foodpanda order loses any offer row.
 *  - One discount per order: a staff (F3) or website discount, or the
 *    foodpanda deal, is never replaced by an offer.
 *  - An offer the cashier took off (the declined row) stays off until "Put
 *    it back".
 *  - The approval limit does not apply: the offer is the owner's own rule,
 *    approved by the owner who saved it.
 *  - Fails closed: offers saved by a newer version of the app (a field this
 *    version does not know, say "only on these items") are never put on
 *    here — this till would take them off every order. The one already on
 *    the order keeps its frozen terms.
 *  - "The customer's phone" is a Pakistani number (pos-domain
 *    normalizePhone), not any text typed into the box.
 *
 * Inside the caller's transaction.
 */
function applyOfferStep(db: AppDatabase, orderId: string, actor: Actor): boolean {
  const order = findOrder(db, orderId);
  if (!order || order.status !== 'open' || order.source !== 'pos') return false;
  if (!offerCanApplyTo(order)) {
    const stray = liveDiscountRows(db, orderId).filter((r) => r.source === 'offer');
    if (stray.length === 0) return false;
    takeOffOfferRows(db, stray, actor, 'remove_offer');
    return true;
  }
  const rows = liveDiscountRows(db, orderId);
  // One discount per order: never over a staff, website or foodpanda row.
  if (rows.some((r) => r.source !== 'offer')) return false;
  // Offers on some categories (0.7.44): several offers on one order, each over its own lines.
  const several = severalOffersStep(db, order, rows, actor);
  if (several !== null) return several;
  const offerRows = rows;
  const latest = offerRows[offerRows.length - 1] ?? null;
  const current = latest ? parseOfferRule(latest.rule_json) : null;
  // An offer row this version can't read (a newer till's): left exactly as it is.
  if (latest && !current) return false;
  if (current?.offer.declined) return false;
  const setting = readShopSetting(db, 'discounts.offers');
  // Saved by a newer version of the app: none of its offers is put on here.
  const liveOffers = setting.newerFormat ? [] : setting.value.offers;
  if (!current && liveOffers.length === 0) return false;

  const lines = discountLinesOf(db, orderId);
  const phoneRow = db.prepare(`SELECT customer_phone_snapshot AS phone FROM orders WHERE id = ?`).get(orderId) as
    | { phone: string | null }
    | undefined;
  const typedPhone = phoneRow?.phone?.trim() || null;
  // A Pakistani number, not any text: "1" is no phone (a made-up one each time
  // would get round Phone / WhatsApp and "once a customer a day").
  const phone = normalizePhone(typedPhone);
  const onceAny = liveOffers.some((o) => o.oncePerCustomerPerDay) || current?.offer.oncePerCustomerPerDay === true;
  const pick = matchOffer(
    {
      source: order.source,
      mode: order.mode,
      cameBy: order.cameBy ?? null,
      hasPhone: phone !== null,
      createdAt: order.createdAt,
      // What an offer may come off: never the value deals (an offer's rule
      // skips them), the delivery charge only when the owner's switch says so.
      foodCents: discountBaseCents(lines, { alsoOffDeliveryCharge: false, skipsNoDiscountLines: true }),
      subtotalCents: discountBaseCents(lines, { alsoOffDeliveryCharge: true, skipsNoDiscountLines: true }),
    },
    liveOffers,
    {
      alsoOffDeliveryCharge: readDiscountAlsoOffDeliveryCharge(db),
      settingsAt: setting.savedAt,
      usedToday:
        phone && onceAny ? offersUsedToday(db, { id: orderId, createdAt: order.createdAt }, [phone, typedPhone ?? phone]) : new Set(),
      current,
    },
  );
  if (pick?.isCurrent) return false;
  if (offerRows.length > 0) takeOffOfferRows(db, offerRows, actor, pick ? 'replaced_by_offer' : 'offer_off');
  if (!pick) return offerRows.length > 0;
  insertOfferRow(db, orderId, pick.rule, foodpandaDealApprover(db, setting.savedByUserId), actor, 'apply_offer');
  return true;
}

/**
 * The offer step when the owner has an offer on some categories, or the
 * order already carries several offers or one on some categories (the
 * owner, 11 Oct 2026: "10 percent offer on entire menu and separate 20
 * percent off on regular pizzas so they don't conflict and add separately
 * each"): pos-domain matchOffers — every offer on some categories that fits
 * and takes something off its categories' items, and the whole-menu offer
 * that takes the most off the food they leave — each its own row (its own
 * line on the bill). An offer already on keeps its row and frozen terms; an
 * offer the cashier took off stays off (its Rs 0 row) and only it: the
 * others still go on. Null when none of that applies (the one-offer step
 * goes on as before); else whether a row changed. The lines each row comes
 * off are worked out with its amount (recomputeSeveralOffers).
 */
function severalOffersStep(
  db: AppDatabase,
  order: Order,
  rows: ReadonlyArray<LiveDiscountRow>,
  actor: Actor,
): boolean | null {
  const setting = readShopSetting(db, 'discounts.offers');
  // Saved by a newer version of the app: none of its offers is put on here.
  const liveOffers = setting.newerFormat ? [] : setting.value.offers;
  const parsed = rows.map((r) => parseOfferRule(r.rule_json));
  const several =
    liveOffers.some((o) => isCategoryOffer(o)) ||
    rows.length > 1 ||
    parsed.some((r) => r !== null && (isCategoryOffer(r.offer) || r.lines !== undefined));
  if (!several) return null;
  // An offer row this version can't read (a newer till's): every offer row is left exactly as it is.
  if (parsed.some((r) => r === null)) return false;
  const rules = parsed as OfferRule[];
  const declined = new Set(rules.filter((r) => r.offer.declined).map((r) => r.offer.id));
  const active = rules.map((rule, i) => ({ rule, row: rows[i]! })).filter((x) => !x.rule.offer.declined);
  const lines = discountLinesOf(db, order.id);
  const phoneRow = db.prepare(`SELECT customer_phone_snapshot AS phone FROM orders WHERE id = ?`).get(order.id) as
    | { phone: string | null }
    | undefined;
  const typedPhone = phoneRow?.phone?.trim() || null;
  const phone = normalizePhone(typedPhone);
  const onceAny = liveOffers.some((o) => o.oncePerCustomerPerDay) || active.some((x) => x.rule.offer.oncePerCustomerPerDay);
  const picks = matchOffers(
    {
      source: order.source,
      mode: order.mode,
      cameBy: order.cameBy ?? null,
      hasPhone: phone !== null,
      createdAt: order.createdAt,
      foodCents: discountBaseCents(lines, { alsoOffDeliveryCharge: false, skipsNoDiscountLines: true }),
      subtotalCents: discountBaseCents(lines, { alsoOffDeliveryCharge: true, skipsNoDiscountLines: true }),
    },
    offerLinesOf(lines),
    liveOffers,
    {
      alsoOffDeliveryCharge: readDiscountAlsoOffDeliveryCharge(db),
      settingsAt: setting.savedAt,
      usedToday:
        phone && onceAny ? offersUsedToday(db, { id: order.id, createdAt: order.createdAt }, [phone, typedPhone ?? phone]) : new Set(),
      current: active.map((x) => x.rule),
      declined,
    },
  );
  const kept = new Set(picks.filter((p) => p.isCurrent).map((p) => p.rule));
  const gone = active.filter((x) => !kept.has(x.rule)).map((x) => x.row);
  const fresh = picks.filter((p) => !p.isCurrent);
  if (gone.length === 0 && fresh.length === 0) return false;
  if (gone.length > 0) takeOffOfferRows(db, gone, actor, fresh.length > 0 ? 'replaced_by_offer' : 'offer_off');
  const approver = foodpandaDealApprover(db, setting.savedByUserId);
  for (const p of fresh) insertOfferRow(db, order.id, { ...p.rule, lines: p.lineIds }, approver, actor, 'apply_offer');
  return true;
}

/**
 * Work an open order's automatic offer out again and, when it changed, its
 * totals: its customer's phone was saved or taken off (customer-repo). Call
 * inside the caller's transaction.
 */
export function refreshOrderOffer(db: AppDatabase, orderId: string, actor: Actor): boolean {
  if (!applyOfferStep(db, orderId, actor)) return false;
  recomputeOrderTotals(db, orderId, actor);
  return true;
}

/** What a cashier hears when they try to change how a sent order came in without a manager. */
export const CAME_BY_LOCKED =
  "This order has been sent, so how it came in is locked. A manager's PIN or password changes it.";

/**
 * How a counter order came in (Walk-in · Phone · WhatsApp; null = not said).
 * While the order is being rung up it is the cashier's to set, and the
 * owner's automatic offers are worked out again. Once the order is sent it
 * is LOCKED: a change needs a manager (`approverUserId`, checked by the
 * caller) and leaves its own audit row, and the discount on the order does
 * not move (the bill may be paid). A website or foodpanda order says how it
 * came in by itself. Row, sync and audit in one transaction.
 */
export function setOrderCameBy(
  db: AppDatabase,
  orderId: string,
  cameBy: CameBy | null,
  actor: Actor & { userId: string },
  opts: { approverUserId?: string | null } = {},
): Order {
  let result!: Order;
  const tx = db.transaction(() => {
    const order = findOrder(db, orderId);
    if (!order) throw new Error('Order not found');
    if (order.source !== 'pos' || order.mode === 'foodpanda') {
      throw new Error('A website or foodpanda order says how it came in by itself');
    }
    const was = order.cameBy ?? null;
    if (was === cameBy) {
      result = order;
      return;
    }
    const open = order.status === 'open';
    if (!open && !opts.approverUserId) throw new Error(CAME_BY_LOCKED);
    if (!open && cameBy === null) throw new Error('Pick how the order came in: Walk-in, Phone or WhatsApp');
    db.prepare(`UPDATE orders SET came_by = ?, updated_at = ?, version = version + 1 WHERE id = ?`).run(cameBy, nowIso(), orderId);
    const after = findOrder(db, orderId)!;
    enqueueSync(db, { entityType: 'orders', entityId: orderId, op: 'upsert', payload: after });
    writeAudit(db, {
      entityType: 'orders',
      entityId: orderId,
      action: open ? 'set_came_by' : 'change_came_by',
      actorUserId: actor.userId,
      before: { cameBy: was, status: order.status },
      after: { cameBy, status: order.status, ...(open ? {} : { approverUserId: opts.approverUserId }) },
    });
    // Still being rung up: the offers follow. Sent: the bill stands.
    if (open) refreshOrderOffer(db, orderId, actor);
    result = findOrder(db, orderId) ?? after;
  });
  tx();
  return result;
}

/**
 * Change the mode of an OPEN order (e.g. the cashier picked Takeaway, then
 * switched to Delivery after adding items). Without this the mode was fixed at
 * creation and a later switch only changed the on-screen selection, so the
 * saved order — and therefore the kitchen ticket, the Live Orders board and
 * the reports — kept the original mode. Leaving dine-in clears any table hold.
 */
export function setOrderMode(
  db: AppDatabase,
  orderId: string,
  mode: OrderMode,
  actor: Actor & { userId: string },
): Order {
  let result!: Order;
  const tx = db.transaction(() => {
    const order = findOrder(db, orderId);
    if (!order) throw new Error('Order not found');
    if (order.status !== 'open') throw new Error(`This order is ${said(order.status)} — its type can't be changed now`);

    const tableId = mode === 'dine_in' ? order.tableId : null;
    // How it came in follows the order type: a foodpanda order says so itself;
    // one that stops being foodpanda has not been asked yet.
    const wasCameBy = order.cameBy ?? null;
    const cameBy: OrderCameBy | null =
      order.source !== 'pos' ? wasCameBy : mode === 'foodpanda' ? 'foodpanda' : wasCameBy === 'foodpanda' ? null : wasCameBy;
    const now = nowIso();
    db.prepare(
      `UPDATE orders SET mode = ?, table_id = ?, came_by = ?, updated_at = ?, version = version + 1
        WHERE id = ?`,
    ).run(mode, tableId, cameBy, now, orderId);

    const { cameBy: _was, ...rest } = order;
    void _was;
    const updated: Order = { ...rest, mode, tableId: tableId as Order['tableId'], ...(cameBy ? { cameBy } : {}) };
    enqueueSync(db, {
      entityType: 'orders',
      entityId: orderId,
      op: 'upsert',
      payload: updated,
    });
    writeAudit(db, {
      entityType: 'orders',
      entityId: orderId,
      action: 'update',
      actorUserId: actor.userId,
      before: order,
      after: updated,
    });

    // The foodpanda deal follows the order type: put on when it becomes
    // foodpanda (the terms of NOW, frozen), taken off when it leaves — and a
    // till discount given on it stops coming off the value deals then.
    const wasFoodpanda = order.mode === 'foodpanda';
    const isFoodpanda = mode === 'foodpanda';
    let discountChanged = false;
    if (wasFoodpanda && !isFoodpanda) {
      discountChanged = takeOffFoodpandaDeal(db, orderId, actor);
      if (leaveValueDealsOut(db, orderId, actor)) discountChanged = true;
    } else if (!wasFoodpanda && isFoodpanda) {
      // A client's voucher is never on a foodpanda order: it comes off (free again).
      if (takeOffVoucherRows(db, orderId, actor, 'voucher_off_foodpanda')) discountChanged = true;
      if (order.source === 'pos' && putOnFoodpandaDeal(db, updated, actor)) discountChanged = true;
    }
    // The owner's automatic offers depend on the order type: worked out again
    // on every change (a foodpanda order never carries one).
    if (applyOfferStep(db, orderId, actor)) discountChanged = true;
    if (discountChanged) recomputeOrderTotals(db, orderId, actor);
    // Only a delivery pays the delivery charge: leaving Delivery takes its line off here, in the
    // main process, whoever asks (the till's screen used to do it on its own); becoming a delivery
    // puts on the charge of the area the order already has (deliveryChargeForArea, 'mode').
    let chargesChanged = false;
    if (mode !== 'delivery') chargesChanged = removeDeliveryChargeLines(db, orderId, actor) > 0;
    else if (order.mode !== 'delivery') {
      const r = deliveryChargeForArea(db, orderId, null, 'mode', actor);
      chargesChanged = r.added !== null || r.removed > 0;
    }
    result = discountChanged || chargesChanged ? (findOrder(db, orderId) ?? updated) : updated;
  });
  tx();
  return result;
}

/** The delivery charge lines on an order (sold under a delivery-charge name, or of an area's fee item). */
export function deliveryChargeLinesOf(
  db: AppDatabase,
  orderId: string,
): Array<{ id: string; menuItemId: string | null; unitPriceCents: number; quantity: number }> {
  const feeItemIds = readDeliveryFeeItemIds(db);
  const rows = db
    .prepare(
      `SELECT id, menu_item_id, menu_item_name, unit_price_cents, quantity FROM order_items
        WHERE order_id = ? AND deleted_at IS NULL AND parent_order_item_id IS NULL
        ORDER BY created_at, id`,
    )
    .all(orderId) as Array<{
    id: string;
    menu_item_id: string | null;
    menu_item_name: string;
    unit_price_cents: number;
    quantity: number;
  }>;
  return rows
    .filter((r) => isDeliveryChargeLine({ menuItemName: r.menu_item_name, menuItemId: r.menu_item_id }, feeItemIds))
    .map((r) => ({ id: r.id, menuItemId: r.menu_item_id, unitPriceCents: r.unit_price_cents, quantity: r.quantity }));
}

/** Take every delivery charge line off an open order (each removal synced and audited). */
function removeDeliveryChargeLines(db: AppDatabase, orderId: string, actor: Actor & { userId: string }): number {
  const lines = deliveryChargeLinesOf(db, orderId);
  for (const l of lines) removeOrderItem(db, orderId, l.id, actor);
  return lines.length;
}

/**
 * The audit action recording the area an order's delivery charge follows
 * (deliveryChargeForArea): before/after { area }, and what the till did.
 * It is the till's memory of the area it last brought the charge to, so a
 * save that does not CHANGE the area never puts back a charge taken off by
 * hand.
 */
export const DELIVERY_AREA_ACTION = 'delivery_area';

/** What brought the till to the delivery charge (deliveryChargeForArea). */
export type DeliveryAreaEvent =
  /** The area was set or changed: the customer panel, an address saved on the order, the customer taken off. */
  | 'area'
  /** The order became a delivery (setOrderMode): the area it has decides the charge again. */
  | 'mode'
  /** "Put it back" on the till's delivery-charge row: the area's charge, whatever was taken off by hand. */
  | 'put_back'
  /**
   * The order's phone was saved or taken off (snapshotCustomerOntoOrder:
   * Send's and Pay's customer save; detachCustomerFromOrder): the add-on rule
   * is settled again for the area the charge last followed. Nothing is
   * written when the order goes with the same live delivery as before (or
   * still with none).
   */
  | 'phone';

/**
 * A live delivery of the same customer that has not gone out yet and pays its
 * trip (it has its own delivery charge): an add-on goes with it
 * (deliveryChargeForArea's add-on rule, liveDeliveryNotOutFor).
 */
export interface DeliveryGoesWith {
  orderId: string;
  orderNumber: string;
}

/**
 * Why the order's delivery charge is what it is, as recorded in the
 * DELIVERY_AREA_ACTION after-image:
 *  - 'normal': the area's own rule (charged, swapped or taken off by area);
 *  - 'add_on_off': an add-on — the charge was left off because the same
 *    customer's delivery `goesWith` has not gone out yet;
 *  - 'put_back': "Put it back" on the till's row: the area's charge, add-on
 *    or not, while the area and the delivery it goes with stay the same.
 */
export type DeliveryCharged = 'normal' | 'add_on_off' | 'put_back';

/** What the order's last DELIVERY_AREA_ACTION row recorded (recordedDeliveryArea). */
interface RecordedDeliveryArea {
  area: string | null;
  /** The live delivery of the same phone that had not gone out then; null for none (and in rows before v0.7.34). */
  goesWith: DeliveryGoesWith | null;
  /** 'normal' in rows before v0.7.34. */
  charged: DeliveryCharged;
  /** The area's fee then (its after-image feeCents), when its target was a fee; null otherwise. */
  feeCents: number | null;
}

/** The area as recorded: trimmed, inner spaces collapsed, at most 200 characters; null for none. */
function cleanArea(area: string | null | undefined): string | null {
  const a = (area ?? '').trim().replace(/\s+/g, ' ').slice(0, 200);
  return a || null;
}

/** A recorded goesWith, read leniently (anything else is none). */
function readGoesWith(v: unknown): DeliveryGoesWith | null {
  if (!v || typeof v !== 'object') return null;
  const g = v as { orderId?: unknown; orderNumber?: unknown };
  return typeof g.orderId === 'string' && g.orderId && typeof g.orderNumber === 'string'
    ? { orderId: g.orderId, orderNumber: g.orderNumber }
    : null;
}

/**
 * The area the order's charge last followed, the delivery it went with and
 * why it was charged (its last DELIVERY_AREA_ACTION row), or null when it
 * never had one.
 */
function recordedDeliveryArea(db: AppDatabase, orderId: string): RecordedDeliveryArea | null {
  const row = db
    .prepare(
      `SELECT after_json FROM audit_log
        WHERE entity_type = 'orders' AND entity_id = ? AND action = ?
        ORDER BY rowid DESC LIMIT 1`,
    )
    .get(orderId, DELIVERY_AREA_ACTION) as { after_json: string | null } | undefined;
  if (!row) return null;
  try {
    const after = JSON.parse(row.after_json ?? 'null') as
      | { area?: unknown; goesWith?: unknown; charged?: unknown; feeCents?: unknown }
      | null;
    const charged = after?.charged;
    const fee = after?.feeCents;
    return {
      area: typeof after?.area === 'string' ? after.area : null,
      goesWith: readGoesWith(after?.goesWith),
      charged: charged === 'add_on_off' || charged === 'put_back' ? charged : 'normal',
      feeCents: typeof fee === 'number' && Number.isInteger(fee) && fee > 0 ? fee : null,
    };
  } catch {
    return { area: null, goesWith: null, charged: 'normal', feeCents: null };
  }
}

/**
 * The phone the add-on rule matches on: the order's own (customer_phone_snapshot),
 * else the one the till's panel typed; as normalised and as typed (an older
 * row may hold either, as offersUsedToday reads them). Not a Pakistani number
 * (pos-domain normalizePhone), or none: null — no phone, no add-on.
 */
function addOnPhones(db: AppDatabase, orderId: string, typedPhone: string | null | undefined): [string, string] | null {
  const row = db.prepare(`SELECT customer_phone_snapshot AS phone FROM orders WHERE id = ?`).get(orderId) as
    | { phone: string | null }
    | undefined;
  const typed = row?.phone?.trim() || typedPhone?.trim() || null;
  const phone = normalizePhone(typed);
  return phone ? [phone, typed ?? phone] : null;
}

/**
 * The add-on rule's first delivery (the owner, 2 Oct 2026: "if its out then
 * it should charge if the rider is not out"): another delivery of this phone
 * that the shop still has — sent to the kitchen, being made or Ready, a
 * prepaid one too (Pay leaves a delivery sent to the kitchen, paid) — and
 * that itself carries a delivery charge (carriesDeliveryCharge): the trip's
 * paying order, the first sent. One already out for delivery is a new trip,
 * and so is one delivered, paid, cancelled, refunded or still a cart: none.
 * Never an add-on with no charge of its own (e2e, 2 Oct 2026): its first
 * delivery may have gone out already, and an order going with it made a
 * second trip that charged nothing and paid the rider nothing — with no
 * paying order in the shop, the next order is a new trip, charged as usual.
 * Either till's rows (the other till's arrive by the link), whatever the
 * source (a website order still in the kitchen, its charge on its bill, is a
 * first delivery too). idx_orders_status_sent.
 */
function liveDeliveryNotOutFor(
  db: AppDatabase,
  orderId: string,
  phones: readonly [string, string] | null,
): DeliveryGoesWith | null {
  if (!phones) return null;
  const rows = db
    .prepare(
      `SELECT o.id, o.order_number FROM orders o
        WHERE o.id != ? AND o.deleted_at IS NULL AND o.mode = 'delivery'
          AND o.status IN ('sent_to_kitchen', 'preparing', 'ready')
          AND o.customer_phone_snapshot IN (?, ?)
        ORDER BY COALESCE(o.sent_at, o.created_at), o.id`,
    )
    .all(orderId, phones[0], phones[1]) as Array<{ id: string; order_number: string }>;
  const row = rows.find((r) => carriesDeliveryCharge(db, r.id));
  return row ? { orderId: row.id, orderNumber: String(row.order_number) } : null;
}

/**
 * The order's bill has a delivery charge on it (a line of an area's fee item,
 * or named like one, above Rs 0): the order that pays its trip. An add-on
 * whose charge was left off has none; neither has a delivery whose charge
 * was taken off by hand.
 */
function carriesDeliveryCharge(db: AppDatabase, orderId: string): boolean {
  return deliveryChargeLinesOf(db, orderId).some((l) => l.unitPriceCents * l.quantity > 0);
}

type AddOnTo = NonNullable<OrderSnapshot['addOnTo']>;

/**
 * OrderSnapshot.addOnTo: the delivery this order goes with, while its last
 * DELIVERY_AREA_ACTION row recorded the charge left off for it (charged
 * 'add_on_off'); null otherwise (charged as usual, put back, never told).
 * What the main process last settled — the next area, phone or customer
 * save settles it again.
 */
function addOnToOf(db: AppDatabase, orderId: string): AddOnTo | null {
  const recorded = recordedDeliveryArea(db, orderId);
  const g = recorded?.charged === 'add_on_off' ? recorded.goesWith : null;
  return g ? { orderId: g.orderId as AddOnTo['orderId'], orderNumber: g.orderNumber as AddOnTo['orderNumber'] } : null;
}

type GoesAlone = NonNullable<OrderSnapshot['goesAlone']>;

/** Where the delivery an add-on goes with is still waiting to go together, or out with it (samePhoneDelivery's 'gone' line). */
const STILL_GOES_WITH: readonly OrderStatus[] = ['sent_to_kitchen', 'preparing', 'ready', 'out_for_delivery'];

/**
 * OrderSnapshot.goesAlone: an add-on delivery (its last DELIVERY_AREA_ACTION
 * row recorded the charge left off for `goesWith`, charged 'add_on_off')
 * that still has no delivery charge on its bill, while the delivery it went
 * with is no longer here — cancelled, refunded, delivered, closed, or
 * deleted (anything but in the kitchen, Ready or out for delivery). It makes
 * its own trip with no charge: Send out says so and can pay the outside
 * rider the area's fee recorded then (feeCents) for it. Null otherwise. The
 * add-on rule settles itself while the order is a cart (addOnTo), so this
 * is only asked of one already sent. The audit row never syncs: only the
 * till that rang it knows.
 */
function goesAloneOf(
  db: AppDatabase,
  orderId: string,
  items: ReadonlyArray<{ readonly menuItemName?: string | null; readonly lineTotalCents: number }>,
): GoesAlone | null {
  const recorded = recordedDeliveryArea(db, orderId);
  const first = recorded?.charged === 'add_on_off' ? recorded.goesWith : null;
  if (!first || !recorded) return null;
  // A charge put on since (by hand): the bill pays this trip as usual.
  if (deliveryChargeLinesCents({ items }) > 0) return null;
  const row = db.prepare(`SELECT status, deleted_at FROM orders WHERE id = ?`).get(first.orderId) as
    | { status: OrderStatus; deleted_at: string | null }
    | undefined;
  if (row && row.deleted_at === null && STILL_GOES_WITH.includes(row.status)) return null;
  return {
    orderId: first.orderId as GoesAlone['orderId'],
    orderNumber: first.orderNumber as GoesAlone['orderNumber'],
    feeCents: (recorded.feeCents ?? 0) as GoesAlone['feeCents'],
  };
}

/** The area of the address saved on the order (delivery_address_snapshot), or null. */
function snapshotArea(db: AppDatabase, orderId: string): string | null {
  const row = db.prepare(`SELECT delivery_address_snapshot AS a FROM orders WHERE id = ?`).get(orderId) as
    | { a: string | null }
    | undefined;
  if (!row?.a) return null;
  try {
    const a = JSON.parse(row.a) as { area?: unknown };
    return typeof a.area === 'string' ? cleanArea(a.area) : null;
  } catch {
    return null;
  }
}

/**
 * The owner's rule of 28 Sep 2026 — "if delivery area selected the delivery
 * fee should be automatically added" — in the main process, INSIDE the
 * caller's transaction, for every path that gives a counter order its area:
 * the customer panel (orders:setDeliveryArea), an address saved on the
 * order (snapshotCustomerOntoOrder: Send's and Pay's customer save, an
 * address change), the customer taken off (detachCustomerFromOrder), and
 * the order becoming a delivery (setOrderMode). On an OPEN counter delivery:
 *  - an area the shop delivers to: its fee item (Settings → Delivery areas:
 *    its feeItemId, else today's by name and price) goes on; a charge at
 *    another fee is swapped for it; one at the right fee is never doubled;
 *  - the area cleared, a free area, an area switched off: the charge comes off;
 *  - an area the till can't pin to one fee (not on the list, a road across
 *    phases): after an area it charged, that charge comes off (changing the
 *    area swaps it); otherwise the bill is left as it is.
 * Only on an area CHANGE ('area': compared with the area recorded last, in
 * DELIVERY_AREA_ACTION, as a place — pos-domain sameDeliveryArea: "Phase 6,
 * DHA" is not a change from "DHA Phase 6"), the order becoming a delivery ('mode') or "Put it
 * back" ('put_back'): a charge the cashier took off by hand — the removal
 * audited like any line — stays off through saves that do not change the
 * area (Pay's early save, Send, the panel asking again). A takeaway only
 * records the area (its charge goes on if it becomes a delivery). Never a
 * website order (it arrives with the fee the customer paid) or a foodpanda
 * one (foodpanda delivers it). Each line change is synced and audited
 * (addOrderItem / removeOrderItem), and the event is audited on the order.
 * `area` for 'mode' and 'phone' is ignored: the recorded area, else the
 * saved address's.
 *
 * The add-on rule (the owner, 2 Oct 2026: "if its out then it should charge
 * if the rider is not out"): a counter delivery whose phone (the order's,
 * else `opts.phone`, the one the panel typed; addOnPhones) has another
 * delivery the shop still has — sent to the kitchen, being made or Ready —
 * that carries its own delivery charge (liveDeliveryNotOutFor; never an
 * add-on with none) goes with it on one trip: while the area's
 * target is a fee, every charge line comes off and none goes on (recorded
 * charged 'add_on_off', goesWith that order). Once the first is out for
 * delivery (or closed, or still a cart) it is a new trip: charged as usual.
 *  - "Put it back" puts the area's charge on as always (recorded 'put_back'
 *    with the delivery it goes with), and it holds while the area and that
 *    delivery stay the same — through saves, phone events and the order
 *    type switched back to Delivery.
 *  - No delivery to go with any more while the charge was left off (the
 *    first went out, was cancelled, the phone changed): the area's charge
 *    goes on as "Put it back" would (recorded 'normal').
 *  - Only the delivery it goes with changed ('area' with the same place, or
 *    'phone') otherwise: the bill is left as it is, as a save that does not
 *    change the area always left it.
 * Not a change, nothing written: 'area' with the same place AND the same
 * delivery to go with; 'phone' with the same delivery to go with.
 */
export function deliveryChargeForArea(
  db: AppDatabase,
  orderId: string,
  area: string | null,
  event: DeliveryAreaEvent,
  actor: Actor,
  opts: { phone?: string | null } = {},
): { added: string | null; removed: number } {
  const none = { added: null, removed: 0 };
  const order = findOrder(db, orderId);
  // Only the till's own order that is still being built: a website order carries its own fee.
  if (!order || order.status !== 'open' || order.source !== 'pos' || !actor.userId) return none;
  const who = { ...actor, userId: actor.userId };
  const recorded = recordedDeliveryArea(db, orderId);
  const was = recorded ? recorded.area : null;
  const followsRecorded = event === 'mode' || event === 'phone';
  const now = followsRecorded ? (recorded ? recorded.area : snapshotArea(db, orderId)) : cleanArea(area);
  const areas = deliveryAreas(readDeliveryZones(db));
  const sameArea = sameDeliveryArea(areas, was, now);
  // The add-on rule: only a delivery goes with another (a takeaway records none).
  const goesWith = order.mode === 'delivery' ? liveDeliveryNotOutFor(db, orderId, addOnPhones(db, orderId, opts.phone)) : null;
  const wasWith = recorded ? recorded.goesWith : null;
  const sameLink = (goesWith?.orderId ?? null) === (wasWith?.orderId ?? null);
  // Not a change: nothing (a charge taken off by hand stays off) — the same words, or the same
  // place in other words ("DHA Phase 6" / "Phase 6, DHA": a customer's two saved addresses),
  // going with the same delivery as before (or still with none).
  if (event === 'area' && sameArea && sameLink) return none;
  if (event === 'phone' && sameLink) return none;
  if (event !== 'area' && order.mode !== 'delivery') return none;

  let out: { added: string | null; removed: number } = none;
  let target: DeliveryChargeTarget | null = null;
  let charged: DeliveryCharged = 'normal';
  if (order.mode === 'delivery') {
    const items = (
      db
        .prepare(`SELECT id, name, base_price_cents FROM menu_items WHERE deleted_at IS NULL AND is_active = 1`)
        .all() as Array<{ id: string; name: string; base_price_cents: number }>
    ).map((i) => ({ id: i.id, name: i.name, basePriceCents: i.base_price_cents }));
    target = deliveryChargeTarget(areas, order.mode, now, items);
    const lines = deliveryChargeLinesOf(db, orderId);
    // "Put it back" still holds: the same place, going with the same delivery.
    const putBackHeld = recorded?.charged === 'put_back' && sameArea && sameLink;
    let plan: { remove: string[]; add: string | null };
    if (event === 'put_back') {
      // The area's charge, add-on or not (as before this rule).
      plan = planDeliveryChargeOnAreaChange(null, target, lines);
      charged = 'put_back';
    } else if (target.kind === 'fee' && goesWith && !putBackHeld) {
      // Goes with a delivery that has not gone out: one trip, no second charge.
      plan = { remove: lines.map((l) => l.id), add: null };
      charged = 'add_on_off';
    } else if (!goesWith && recorded?.charged === 'add_on_off') {
      // Left off for a delivery it no longer goes with: the area's charge, as "Put it back" would.
      plan = planDeliveryChargeOnAreaChange(null, target, lines);
    } else if (event === 'mode' || (event === 'area' && !sameArea)) {
      // The area's own rule (an area change swaps the charge; a new delivery takes its area's).
      const previous = event === 'area' && was ? deliveryChargeTarget(areas, 'delivery', was, items) : null;
      plan = planDeliveryChargeOnAreaChange(previous, target, lines);
      if (putBackHeld) charged = 'put_back';
    } else {
      // Only the delivery it goes with changed: the bill is left as it is.
      plan = { remove: [], add: null };
    }
    for (const id of plan.remove) removeOrderItem(db, orderId, id, who);
    if (plan.add) addOrderItem(db, { orderId, menuItemId: plan.add, quantity: 1, modifierIds: [] }, who);
    out = { added: plan.add, removed: plan.remove.length };
  }
  writeAudit(db, {
    entityType: 'orders',
    entityId: orderId,
    action: DELIVERY_AREA_ACTION,
    actorUserId: actor.userId,
    before: { area: was, goesWith: wasWith, charged: recorded ? recorded.charged : null },
    after: {
      area: now,
      event,
      mode: order.mode,
      target: target ? (target.kind === 'fee' ? 'fee' : target.reason) : null,
      feeCents: target?.kind === 'fee' ? target.feeCents : null,
      added: out.added,
      removed: out.removed,
      goesWith,
      charged,
    },
  });
  return out;
}

/**
 * orders:setDeliveryArea — the customer panel's area, or its "Put it back",
 * on an open counter order, in one transaction (deliveryChargeForArea).
 * `opts.phone`: the phone typed on the panel (the add-on rule's, when the
 * order has none of its own yet).
 */
export function syncOrderDeliveryCharge(
  db: AppDatabase,
  orderId: string,
  area: string | null,
  actor: Actor & { userId: string },
  opts: { putBack?: boolean; phone?: string | null } = {},
): { added: boolean; removed: number } {
  let out = { added: false, removed: 0 };
  const tx = db.transaction(() => {
    if (!findOrder(db, orderId)) throw new Error('Order not found');
    const r = deliveryChargeForArea(db, orderId, area, opts.putBack ? 'put_back' : 'area', actor, { phone: opts.phone ?? null });
    out = { added: r.added !== null, removed: r.removed };
  });
  tx();
  return out;
}

/**
 * The newest unfinished POS order with something in it — the cart a cashier
 * was building when the app last closed. Without this, a restart orphaned the
 * draft: still 'open' in the database, gone from the screen.
 */
export function findResumableDraft(db: AppDatabase, deviceId: string): OrderSnapshot | null {
  // Scoped to this till: a draft another device is building (arrived via
  // sync) belongs to that cashier's screen, not this one.
  const row = db
    .prepare(
      `SELECT o.id FROM orders o
        WHERE o.status = 'open' AND o.source = 'pos' AND o.device_id = ?
          AND o.deleted_at IS NULL
          AND EXISTS (SELECT 1 FROM order_items oi
                       WHERE oi.order_id = o.id AND oi.deleted_at IS NULL)
        ORDER BY o.created_at DESC LIMIT 1`,
    )
    .get(deviceId) as { id: string } | undefined;
  return row ? getOrderSnapshot(db, row.id) : null;
}

/**
 * Soft-delete open POS orders that have no items left — a product tapped and
 * removed again, or a shell whose first add-item failed. Nothing of value is
 * lost; left alone they sit in history as empty "open" orders forever. Called
 * when the checkout resumes after a restart, so a draft the cashier is
 * actively building is never touched, and when the counter starts a new cart
 * (orders:create): the emptied cart it replaces is dropped, never reused. Only
 * this till's own counter carts; never from createOrder, which the website
 * bridge calls on the same till.
 */
export function discardEmptyDrafts(db: AppDatabase, actor: Actor & { userId: string }): number {
  let count = 0;
  const tx = db.transaction(() => {
    const rows = db
      .prepare(
        `SELECT o.id FROM orders o
          WHERE o.status = 'open' AND o.source = 'pos' AND o.device_id = ?
            AND o.deleted_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM order_items oi
                             WHERE oi.order_id = o.id AND oi.deleted_at IS NULL)`,
      )
      .all(actor.deviceId) as Array<{ id: string }>;
    const now = nowIso();
    for (const { id } of rows) {
      const before = findOrder(db, id);
      if (!before) continue;
      db.prepare(
        `UPDATE orders SET deleted_at = ?, updated_at = ?, version = version + 1 WHERE id = ?`,
      ).run(now, now, id);
      enqueueSync(db, {
        entityType: 'orders',
        entityId: id,
        op: 'delete',
        payload: { id, deletedAt: now },
      });
      writeAudit(db, {
        entityType: 'orders',
        entityId: id,
        action: 'discard_empty_draft',
        actorUserId: actor.userId,
        before,
        after: null,
      });
      count += 1;
    }
  });
  tx();
  return count;
}

/**
 * Drop an open till draft entirely. Nothing has been sent to the kitchen or
 * charged, so this is a cart being abandoned, not a void — which is why it
 * needs no manager PIN. Anything past 'open' is refused: that is a void or a
 * refund, with their approvals. Recorded as a soft delete with the full order
 * image in the audit row.
 */
export function discardDraft(
  db: AppDatabase,
  orderId: string,
  actor: Actor & { userId: string },
): void {
  const tx = db.transaction(() => {
    const before = getOrderSnapshot(db, orderId);
    if (!before) throw new Error('Order not found');
    if (before.order.status !== 'open') {
      throw new Error(`Cannot discard a ${before.order.status} order`);
    }
    if (before.order.source !== 'pos') throw new Error('Only till orders can be discarded');
    if (before.payments.length > 0) throw new Error('Order has payments; refund it instead');
    const now = nowIso();
    db.prepare(
      `UPDATE orders SET deleted_at = ?, updated_at = ?, version = version + 1 WHERE id = ?`,
    ).run(now, now, orderId);
    enqueueSync(db, {
      entityType: 'orders',
      entityId: orderId,
      op: 'delete',
      payload: { id: orderId, deletedAt: now },
    });
    writeAudit(db, {
      entityType: 'orders',
      entityId: orderId,
      action: 'discard_draft',
      actorUserId: actor.userId,
      before,
      after: null,
    });
  });
  tx();
}

// -----------------------------------------------------------------------------
// Add / remove / update items
// -----------------------------------------------------------------------------

export interface AddItemInput {
  orderId: string;
  menuItemId: string;
  quantity: number;
  modifierIds: string[];
  notes?: string | null;
  /** For combo expansion — the parent combo order_item id. */
  parentOrderItemId?: string | null;
  /** Override base price (used by combo expansion). Otherwise menu_item.base_price. */
  unitPriceOverrideCents?: number;
  /**
   * A delivery charge item that has since been switched off still goes on
   * (the web bridge: a website order placed at a fee Settings → Delivery
   * areas has just moved carries the old fee's item; orders:setDeliveryCharge:
   * a typed charge's item is made switched off). Food never does.
   * orders:addItem never passes it.
   */
  allowSwitchedOffDeliveryCharge?: boolean;
  /**
   * BRIDGE-ONLY, like allowSwitchedOffDeliveryCharge: the website's own
   * "never discounted" flag on this line, which wins over the till's
   * category (the customer was priced by it). Absent = the category's answer
   * now. A delivery charge ignores it (always 0). orders:addItem never
   * passes it, so the renderer can't set it.
   */
  noDiscount?: boolean;
  /**
   * BRIDGE-ONLY, like noDiscount: the website's own "price includes tax" mark on this line (0057),
   * which wins over the till's item (the customer was priced by it). Absent = the item's mark now.
   * A delivery charge ignores it (always 0). orders:addItem never passes it.
   */
  taxIncluded?: boolean;
  /**
   * EDIT-ORDER-ONLY (v0.7.36, order-edit-repo.ts): the new line's id, made
   * by the screen (a UUID v7) so an edit's preview and its save give the line
   * the same id. Only with { editing: true }; orders:addItem never passes it.
   */
  itemId?: string;
}

/**
 * Edit order (v0.7.36): a change made inside an Edit-order transaction
 * (order-edit-repo.ts). It may touch an order the kitchen already has while
 * pos-domain orderEditBlock allows it (in the kitchen, unpaid, not out, not
 * foodpanda); without it every item and discount write still refuses
 * anything past 'open'. The IPC handlers never pass it.
 */
export interface OrderEditing {
  editing?: boolean;
}

/** The order takes item / discount changes: still being rung up, or (in an edit) one orderEditBlock lets through. */
function assertOrderTakesChanges(order: Order, opts: OrderEditing | undefined, refusal: string): void {
  if (order.status === 'open') return;
  if (opts?.editing === true && orderEditBlock(order) === null) return;
  throw new Error(refusal);
}

/** A UUID (the line id an edit's screen made): 8-4-4-4-12 hex. */
const EDIT_LINE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A line's chosen choices in the order the choices popup asks them (owner
 * 2026-09-27): required ones, dips on the side, extras, drinks, leave-outs,
 * anything else — shared-types `orderChoiceGroups` over the item's groups,
 * each group's options in their menu order (exactly the lists the popup
 * shows, menu-handlers `menu:listModifierGroupsForItem`). Stored as
 * order_item_modifiers.sort_order and read back by it, so the cart line, the
 * kitchen ticket and the receipt list them as they were asked. The kitchen
 * ticket still pulls the leave-outs to the top, in capitals.
 *
 * A choice that is not on one of this item's groups (the item's groups
 * changed since it was picked) keeps the order it was sent in, after the rest.
 */
function inAskedOrder<M extends { id: string }>(
  db: AppDatabase,
  menuItemId: string,
  chosen: readonly M[],
  requested: readonly string[],
): M[] {
  const groups = listModifierGroupsForItem(db, menuItemId).map((g) => ({
    ...g,
    modifiers: listModifiersByGroup(db, g.id),
  }));
  const asked = new Map<string, number>();
  for (const g of orderChoiceGroups(groups)) {
    for (const m of g.modifiers) if (!asked.has(m.id)) asked.set(m.id, asked.size);
  }
  const sent = (id: string) => {
    const i = requested.indexOf(id);
    return i < 0 ? requested.length : i;
  };
  return chosen
    .map((m) => ({ m, asked: asked.get(m.id) ?? Number.MAX_SAFE_INTEGER, sent: sent(m.id) }))
    .sort((a, b) => a.asked - b.asked || a.sent - b.sent)
    .map((x) => x.m);
}

export function addOrderItem(
  db: AppDatabase,
  input: AddItemInput,
  actor: Actor & { userId: string },
  opts: OrderEditing = {},
): OrderItem {
  let inserted!: OrderItem;
  const tx = db.transaction(() => {
    const order = findOrder(db, input.orderId);
    if (!order) throw new Error('Order not found');
    assertOrderTakesChanges(order, opts, `This order is ${said(order.status)} — items can't be added now`);
    // An edit's line id, made by its screen: only inside an edit, a UUID, and never one already used.
    if (input.itemId !== undefined) {
      if (opts.editing !== true) throw new Error('A line id is only given inside an edit');
      if (!EDIT_LINE_ID.test(input.itemId)) throw new Error('That line id is not valid');
      if (db.prepare(`SELECT 1 AS x FROM order_items WHERE id = ?`).get(input.itemId)) throw new Error('That line id is already used');
    }
    if (!Number.isInteger(input.quantity) || input.quantity < 1 || input.quantity > 999) {
      throw new Error('Quantity must be a whole number between 1 and 999');
    }

    const itemRow = db
      .prepare(
        `SELECT mi.id, mi.name, mi.base_price_cents, mi.prep_station, mi.tax_category_id, mi.is_active,
                mi.price_includes_tax, c.name AS category_name, c.no_discount AS category_no_discount
           FROM menu_items mi
      LEFT JOIN categories c ON c.id = mi.category_id
          WHERE mi.id = ? AND mi.deleted_at IS NULL`,
      )
      .get(input.menuItemId) as
      | {
          id: string;
          name: string;
          base_price_cents: number;
          prep_station: PrepStation;
          tax_category_id: string;
          is_active: number;
          price_includes_tax: number;
          category_name: string | null;
          category_no_discount: unknown;
        }
      | undefined;
    // A delivery charge (an area's fee item, or named like one: Settings → Delivery areas).
    const isFee = !!itemRow && isDeliveryChargeMenuItem(itemRow, readDeliveryFeeItemIds(db));
    if (!itemRow || (itemRow.is_active !== 1 && !(isFee && input.allowSwitchedOffDeliveryCharge))) {
      throw new Error('Menu item not found or inactive');
    }
    // foodpanda delivers foodpanda's orders and charges for it: never the shop's delivery charge.
    if (isFee && order.mode === 'foodpanda') {
      throw new Error('A foodpanda order never carries the shop’s delivery charge');
    }
    // A fee item's line is always sold under a delivery-charge name — the one test every reader of a
    // stored order uses (isDeliveryChargeLine): an item an older till renamed still reads as a charge.
    const soldAs =
      isFee && !isDeliveryChargeLine({ menuItemName: itemRow.name }) ? deliveryChargeItemName(itemRow.base_price_cents) : itemRow.name;
    // Never discounted (0047), frozen on the line like its price: the category's answer now (what the
    // owner set, else its name), or the website's own flag (bridge only). A delivery charge never is:
    // whether a discount comes off it is the discount's own rule (alsoOffDeliveryCharge).
    const noDiscount = isFee
      ? false
      : (input.noDiscount ??
        categoryNeverDiscounted({ name: itemRow.category_name ?? '', noDiscount: noDiscountOf(itemRow.category_no_discount) }));
    // The price includes its tax (0057), frozen on the line the same way: the item's mark now, or the
    // website's own (bridge only). Never a delivery charge ("delivery charges not included").
    const taxIncluded = isFee ? false : (input.taxIncluded ?? itemRow.price_includes_tax === 1);

    const taxRow = db
      .prepare(`SELECT rate_bps, digital_rate_bps, method_rates_json FROM tax_categories WHERE id = ? AND deleted_at IS NULL`)
      .get(itemRow.tax_category_id) as { rate_bps: number; digital_rate_bps: number | null; method_rates_json: string | null } | undefined;
    const rateBps = taxRow?.rate_bps ?? 0;
    // The category's card rate (0052), frozen on the line like its rate; null = none.
    const digitalRateBps = taxRow?.digital_rate_bps ?? null;
    // …and the ways of paying with a rate of their own (0054), read back and stored again as this till reads them.
    const methodRatesJson = methodMapJson(parseMethodRates(taxRow?.method_rates_json));

    const unitPrice = input.unitPriceOverrideCents ?? itemRow.base_price_cents;

    // Load selected modifiers (snapshot name + price_delta at insert time).
    const modPlaceholders = input.modifierIds.map(() => '?').join(',') || 'NULL';
    const found = input.modifierIds.length
      ? (db
          .prepare(
            `SELECT id, name, price_delta_cents FROM modifiers
              WHERE id IN (${modPlaceholders}) AND deleted_at IS NULL`,
          )
          .all(...input.modifierIds) as Array<{
          id: string;
          name: string;
          price_delta_cents: number;
        }>)
      : [];
    // Every requested choice must still exist. A deleted one used to be dropped
    // silently — a website order for a deal or a pizza with a choice arrived
    // without it, and the kitchen ticket, bill and stock all left it out
    // (audit 2026-09-25). Failing here sends a web order down the usual
    // retry → "couldn't import, call the customer" path instead.
    if (found.length !== new Set(input.modifierIds).size) {
      throw new Error('One of the chosen options is no longer on the menu — publish the menu again');
    }
    // The order they were asked in (the SELECT hands them back in id order).
    const modRows = inAskedOrder(db, input.menuItemId, found, input.modifierIds);

    const modSum = modRows.reduce((sum, m) => sum + m.price_delta_cents, 0);
    const lineTotal = (unitPrice + modSum) * input.quantity;

    const now = nowIso();
    const itemId = input.itemId ?? uuidv7();

    const newItem: OrderItem = {
      id: itemId as OrderItem['id'],
      orderId: input.orderId as OrderItem['orderId'],
      menuItemId: input.menuItemId as OrderItem['menuItemId'],
      comboId: null,
      parentOrderItemId: (input.parentOrderItemId ?? null) as OrderItem['parentOrderItemId'],
      quantity: input.quantity,
      unitPriceCents: unitPrice as OrderItem['unitPriceCents'],
      lineTotalCents: lineTotal as OrderItem['lineTotalCents'],
      taxCategoryId: itemRow.tax_category_id as OrderItem['taxCategoryId'],
      notes: input.notes ?? null,
      kitchenStatus: 'pending',
      noDiscount,
      ...(taxIncluded ? { taxIncluded: true } : {}),
    };

    db.prepare(
      `INSERT INTO order_items
         (id, order_id, menu_item_id, menu_item_name, combo_id, parent_order_item_id,
          quantity, unit_price_cents, line_total_cents, tax_category_id, tax_rate_bps_snapshot,
          digital_rate_bps_snapshot, method_rates_snapshot_json, prep_station_snapshot, notes, kitchen_status, no_discount,
          tax_included, created_at, updated_at, device_id, version)
       VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, 1)`,
    ).run(
      itemId,
      input.orderId,
      input.menuItemId,
      soldAs,
      input.parentOrderItemId ?? null,
      input.quantity,
      unitPrice,
      lineTotal,
      itemRow.tax_category_id,
      rateBps,
      digitalRateBps,
      methodRatesJson,
      itemRow.prep_station,
      input.notes ?? null,
      noDiscount ? 1 : 0,
      taxIncluded ? 1 : 0,
      now,
      now,
      actor.deviceId,
    );

    enqueueSync(db, { entityType: 'order_items', entityId: itemId, op: 'upsert', payload: newItem });

    // Insert modifier snapshots, each with its place in the asked order.
    for (const [position, mr] of modRows.entries()) {
      const modOrderId = uuidv7();
      db.prepare(
        `INSERT INTO order_item_modifiers
           (id, order_item_id, modifier_id, modifier_name, price_delta_cents, sort_order,
            created_at, updated_at, device_id, version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      ).run(modOrderId, itemId, mr.id, mr.name, mr.price_delta_cents, position, now, now, actor.deviceId);
      enqueueSync(db, {
        entityType: 'order_item_modifiers',
        entityId: modOrderId,
        op: 'upsert',
        payload: {
          id: modOrderId,
          orderItemId: itemId,
          modifierId: mr.id,
          modifierName: mr.name,
          priceDeltaCents: mr.price_delta_cents,
          sortOrder: position,
        },
      });
    }

    // The audit trail must show what was added at what price — the void /
    // refund before-images only carry order totals, not lines.
    writeAudit(db, {
      entityType: 'order_items',
      entityId: itemId,
      action: 'create',
      actorUserId: actor.userId,
      before: null,
      after: {
        ...newItem,
        menuItemName: soldAs,
        taxRateBps: rateBps,
        modifiers: modRows.map((m) => ({
          modifierId: m.id,
          modifierName: m.name,
          priceDeltaCents: m.price_delta_cents,
        })),
      },
    });

    recomputeOrderTotals(db, input.orderId, actor);
    inserted = newItem;
  });
  tx();
  return inserted;
}

/**
 * Change a line's choices and its note after it is in the cart: "Customize" on
 * the till (owner 2026-09-26 — leave-outs for allergic customers, extras, and
 * an "allergy / special request" note that prints on the kitchen ticket).
 * Open orders only. The chosen choices replace the line's old ones; the line
 * total is re-priced from their snapshots, the same way addOrderItem prices it.
 */
export function updateOrderItemOptions(
  db: AppDatabase,
  input: { orderId: string; orderItemId: string; modifierIds: string[]; notes: string | null },
  actor: Actor & { userId: string },
  opts: OrderEditing = {},
): void {
  const tx = db.transaction(() => {
    const order = findOrder(db, input.orderId);
    if (!order) throw new Error('Order not found');
    assertOrderTakesChanges(order, opts, `This order is ${said(order.status)} — items can't be changed now`);
    const line = db
      .prepare(
        `SELECT id, menu_item_id, unit_price_cents, quantity, notes FROM order_items
          WHERE id = ? AND order_id = ? AND deleted_at IS NULL`,
      )
      .get(input.orderItemId, input.orderId) as
      | { id: string; menu_item_id: string | null; unit_price_cents: number; quantity: number; notes: string | null }
      | undefined;
    if (!line) throw new Error('Order item not found');

    const ids = [...new Set(input.modifierIds)];
    const found = ids.length
      ? (db
          .prepare(
            `SELECT id, name, price_delta_cents FROM modifiers
              WHERE id IN (${ids.map(() => '?').join(',')}) AND deleted_at IS NULL`,
          )
          .all(...ids) as Array<{ id: string; name: string; price_delta_cents: number }>)
      : [];
    if (found.length !== ids.length) {
      throw new Error('One of the chosen options is no longer on the menu — publish the menu again');
    }
    // The order they were asked in, as addOrderItem stores them.
    const modRows = inAskedOrder(db, line.menu_item_id ?? '', found, ids);
    const notes = input.notes?.trim().slice(0, 300) || null;

    const before = db
      .prepare(
        `SELECT id, modifier_id, modifier_name, price_delta_cents FROM order_item_modifiers
          WHERE order_item_id = ? AND deleted_at IS NULL
          ORDER BY sort_order, created_at, id`,
      )
      .all(input.orderItemId) as Array<{ id: string; modifier_id: string; modifier_name: string; price_delta_cents: number }>;

    const now = nowIso();
    for (const old of before) {
      db.prepare(
        `UPDATE order_item_modifiers SET deleted_at = ?, updated_at = ?, version = version + 1 WHERE id = ?`,
      ).run(now, now, old.id);
      enqueueSync(db, { entityType: 'order_item_modifiers', entityId: old.id, op: 'delete', payload: { id: old.id, deletedAt: now } });
    }
    for (const [position, mr] of modRows.entries()) {
      const modOrderId = uuidv7();
      db.prepare(
        `INSERT INTO order_item_modifiers
           (id, order_item_id, modifier_id, modifier_name, price_delta_cents, sort_order,
            created_at, updated_at, device_id, version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      ).run(modOrderId, input.orderItemId, mr.id, mr.name, mr.price_delta_cents, position, now, now, actor.deviceId);
      enqueueSync(db, {
        entityType: 'order_item_modifiers',
        entityId: modOrderId,
        op: 'upsert',
        payload: {
          id: modOrderId,
          orderItemId: input.orderItemId,
          modifierId: mr.id,
          modifierName: mr.name,
          priceDeltaCents: mr.price_delta_cents,
          sortOrder: position,
        },
      });
    }

    const modSum = modRows.reduce((sum, m) => sum + m.price_delta_cents, 0);
    const lineTotal = (line.unit_price_cents + modSum) * line.quantity;
    db.prepare(
      `UPDATE order_items SET line_total_cents = ?, notes = ?, updated_at = ?, version = version + 1 WHERE id = ?`,
    ).run(lineTotal, notes, now, input.orderItemId);
    enqueueSync(db, {
      entityType: 'order_items',
      entityId: input.orderItemId,
      op: 'upsert',
      payload: { id: input.orderItemId, lineTotalCents: lineTotal, notes },
    });
    writeAudit(db, {
      entityType: 'order_items',
      entityId: input.orderItemId,
      action: 'update_options',
      actorUserId: actor.userId,
      before: {
        notes: line.notes,
        modifiers: before.map((m) => ({ modifierId: m.modifier_id, modifierName: m.modifier_name, priceDeltaCents: m.price_delta_cents })),
      },
      after: {
        notes,
        lineTotalCents: lineTotal,
        modifiers: modRows.map((m) => ({ modifierId: m.id, modifierName: m.name, priceDeltaCents: m.price_delta_cents })),
      },
    });

    recomputeOrderTotals(db, input.orderId, actor);
  });
  tx();
}

export function removeOrderItem(
  db: AppDatabase,
  orderId: string,
  orderItemId: string,
  actor: Actor & { userId: string },
  opts: OrderEditing = {},
): void {
  const tx = db.transaction(() => {
    const order = findOrder(db, orderId);
    if (!order) throw new Error('Order not found');
    assertOrderTakesChanges(order, opts, `This order is ${said(order.status)} — items can't be removed now`);

    const item = db
      .prepare(`SELECT id FROM order_items WHERE id = ? AND order_id = ? AND deleted_at IS NULL`)
      .get(orderItemId, orderId) as { id: string } | undefined;
    if (!item) throw new Error('Order item not found');

    const now = nowIso();
    // Every row this soft-deletes goes to sync, not only the line itself: the
    // cloud copy kept a deal's children and a line's options alive.
    const childIds = (
      db
        .prepare(
          `SELECT id FROM order_items WHERE parent_order_item_id = ? AND deleted_at IS NULL`,
        )
        .all(orderItemId) as Array<{ id: string }>
    ).map((r) => r.id);
    const modifierRowIds = (
      db
        .prepare(
          `SELECT id FROM order_item_modifiers
            WHERE order_item_id IN (SELECT id FROM order_items WHERE id = ? OR parent_order_item_id = ?)
              AND deleted_at IS NULL`,
        )
        .all(orderItemId, orderItemId) as Array<{ id: string }>
    ).map((r) => r.id);

    // Soft-delete child items (combo children share parent_order_item_id)
    db.prepare(
      `UPDATE order_items SET deleted_at = ?, updated_at = ?, version = version + 1
        WHERE (id = ? OR parent_order_item_id = ?) AND deleted_at IS NULL`,
    ).run(now, now, orderItemId, orderItemId);

    // Soft-delete modifiers for the removed item
    db.prepare(
      `UPDATE order_item_modifiers SET deleted_at = ?, updated_at = ?, version = version + 1
        WHERE order_item_id IN (SELECT id FROM order_items WHERE id = ? OR parent_order_item_id = ?)
          AND deleted_at IS NULL`,
    ).run(now, now, orderItemId, orderItemId);

    for (const id of [orderItemId, ...childIds]) {
      enqueueSync(db, {
        entityType: 'order_items',
        entityId: id,
        op: 'delete',
        payload: { id, deletedAt: now },
      });
    }
    for (const id of modifierRowIds) {
      enqueueSync(db, {
        entityType: 'order_item_modifiers',
        entityId: id,
        op: 'delete',
        payload: { id, deletedAt: now },
      });
    }
    writeAudit(db, {
      entityType: 'order_items',
      entityId: orderItemId,
      action: 'delete',
      actorUserId: actor.userId,
      before: { id: orderItemId },
      after: null,
    });

    recomputeOrderTotals(db, orderId, actor);
  });
  tx();
}

export function updateOrderItemQuantity(
  db: AppDatabase,
  orderId: string,
  orderItemId: string,
  quantity: number,
  actor: Actor & { userId: string },
  opts: OrderEditing = {},
): void {
  if (quantity <= 0) {
    removeOrderItem(db, orderId, orderItemId, actor, opts);
    return;
  }
  if (!Number.isInteger(quantity) || quantity > 999) {
    throw new Error('Quantity must be a whole number between 1 and 999');
  }
  const tx = db.transaction(() => {
    // Same gate as add/remove: only a draft can change shape (or an order an
    // Edit order may change). Without this a paid order's totals could be
    // rewritten after the money was taken.
    const order = findOrder(db, orderId);
    if (!order) throw new Error('Order not found');
    assertOrderTakesChanges(order, opts, `This order is ${said(order.status)} — items can't be changed now`);
    const row = db
      .prepare(
        `SELECT unit_price_cents, quantity FROM order_items
          WHERE id = ? AND order_id = ? AND deleted_at IS NULL`,
      )
      .get(orderItemId, orderId) as { unit_price_cents: number; quantity: number } | undefined;
    if (!row) throw new Error('Order item not found');

    const modSumRow = db
      .prepare(
        `SELECT COALESCE(SUM(price_delta_cents), 0) AS s
           FROM order_item_modifiers WHERE order_item_id = ? AND deleted_at IS NULL`,
      )
      .get(orderItemId) as { s: number };

    const newLineTotal = (row.unit_price_cents + modSumRow.s) * quantity;
    const now = nowIso();

    db.prepare(
      `UPDATE order_items SET quantity = ?, line_total_cents = ?, updated_at = ?, version = version + 1
        WHERE id = ? AND order_id = ?`,
    ).run(quantity, newLineTotal, now, orderItemId, orderId);

    enqueueSync(db, {
      entityType: 'order_items',
      entityId: orderItemId,
      op: 'upsert',
      payload: { id: orderItemId, quantity, lineTotalCents: newLineTotal },
    });
    writeAudit(db, {
      entityType: 'order_items',
      entityId: orderItemId,
      action: 'update',
      actorUserId: actor.userId,
      before: { quantity: row.quantity },
      after: { quantity, lineTotalCents: newLineTotal },
    });

    recomputeOrderTotals(db, orderId, actor);
  });
  tx();
}

// -----------------------------------------------------------------------------
// Discounts
// -----------------------------------------------------------------------------

export interface ApplyDiscountInput {
  orderId: string;
  discountType: 'percent' | 'flat';
  value: number;
  reason?: string | null;
  approverUserId?: string | null;
  /**
   * A Free order (v0.7.36): percent 100 on every line, the value deals and
   * the delivery charge included (pos-domain freeOrderRule). Needs
   * `approverUserId` and a reason, whatever the settings say; never on a
   * foodpanda order.
   */
  free?: boolean;
}

/**
 * Repository-only options of applyDiscount (never through the IPC contract:
 * the screen can't choose the rule).
 */
export interface ApplyDiscountOptions extends OrderEditing {
  /**
   * The rule to freeze on the discount instead of the till's Settings switch
   * ('discounts.delivery'): the web bridge passes the website's own
   * (pos-domain websiteDiscountRule), so a web order keeps exactly what the
   * customer was shown.
   */
  rule?: DiscountBaseRule;
}

/**
 * An order's live lines as the discount maths sees them (pos-domain
 * discount-base.ts): what each came to, the name it was sold under, its tax
 * rate and its never-discounted mark (0047 order_items.no_discount, frozen
 * when the line was added), in the till's order ((created_at, id)) — the
 * order the discount is split in, here, on the F3 screen and on the FBR
 * invoice.
 */
function discountLinesOf(
  db: AppDatabase,
  orderId: string,
): Array<{
  id: string;
  lineTotalCents: number;
  menuItemName: string;
  menuItemId: string | null;
  categoryId: string | null;
  taxRateBps: number;
  noDiscount: boolean;
  digitalRateBps: number | null;
  methodRatesBps: MethodRatesBps | null;
  taxIncluded: boolean;
}> {
  const rows = db
    .prepare(
      `SELECT oi.id, oi.line_total_cents, oi.menu_item_name, oi.menu_item_id, mi.category_id,
              oi.tax_rate_bps_snapshot, oi.digital_rate_bps_snapshot, oi.method_rates_snapshot_json, oi.no_discount,
              oi.tax_included
         FROM order_items oi
         LEFT JOIN menu_items mi ON mi.id = oi.menu_item_id
        WHERE oi.order_id = ? AND oi.deleted_at IS NULL
        ORDER BY oi.created_at, oi.id`,
    )
    .all(orderId) as Array<{
    id: string;
    line_total_cents: number;
    menu_item_name: string;
    menu_item_id: string | null;
    category_id: string | null;
    tax_rate_bps_snapshot: number;
    digital_rate_bps_snapshot: number | null;
    method_rates_snapshot_json: string | null;
    no_discount: number;
    tax_included: number;
  }>;
  return rows.map((r) => ({
    id: r.id,
    lineTotalCents: r.line_total_cents,
    menuItemName: r.menu_item_name,
    menuItemId: r.menu_item_id,
    // The category its menu item is in now: the offers on some categories go by it (0.7.44).
    categoryId: r.category_id ?? null,
    taxRateBps: r.tax_rate_bps_snapshot,
    noDiscount: r.no_discount === 1,
    // The line's card rate (0052); null = none.
    digitalRateBps: r.digital_rate_bps_snapshot ?? null,
    // The ways of paying with a rate of their own (0054); null = none.
    methodRatesBps: parseMethodRates(r.method_rates_snapshot_json),
    // Its price includes the tax (0057): it adds none to the bill and holds its tax inside.
    taxIncluded: r.tax_included === 1,
  }));
}

/** A line as the bill by each way of paying sees it. */
type RatedLine = ReturnType<typeof discountLinesOf>[number];

/** A line's rates as tax-by-method reads them. */
function ratesOf(l: Pick<RatedLine, 'taxRateBps' | 'digitalRateBps' | 'methodRatesBps'>): RatesByMethod {
  return { rateBps: l.taxRateBps, digitalRateBps: l.digitalRateBps, methodRatesBps: l.methodRatesBps };
}

/**
 * The bill by card (orders.digital_total_cents, 0052) and by each way of
 * paying with a rate of its own (orders.method_totals_json, 0054): the same
 * lines and the same discount shares, each line at that way's rate. `taxAt`
 * works the tax of the lines at the rates it is given exactly as the stored
 * tax is worked (one discount, or several offers). The bill by card is null
 * when no line has a card rate different from its rate, as since 0052; a way
 * has a bill of its own only when some line's rate that way differs from its
 * card rate — so an order from before 0054, or with no way of its own, is
 * stored exactly as before.
 */
function billsByMethodOf(
  lines: ReadonlyArray<RatedLine>,
  subtotal: number,
  discount: number,
  taxAt: (lines: RatedLine[]) => number,
): { digitalTotal: number | null; methodTotals: MethodTotalsCents | null } {
  const billAt = (method: string) =>
    subtotal - discount + (subtotal > 0 ? taxAt(lines.map((l) => ({ ...l, taxRateBps: rateByMethod(ratesOf(l), method) }))) : 0);
  const digitalTotal = lines.some((l) => rateByMethod(ratesOf(l), 'card') !== l.taxRateBps) ? billAt('card') : null;
  const methodTotals: MethodTotalsCents = {};
  for (const m of RATED_PAYMENT_METHODS) {
    if (m === 'card') continue;
    if (lines.some((l) => rateByMethod(ratesOf(l), m) !== rateByMethod(ratesOf(l), 'card'))) methodTotals[m] = billAt(m);
  }
  return { digitalTotal, methodTotals: Object.keys(methodTotals).length > 0 ? methodTotals : null };
}

/** The order's lines as the offers see them (pos-domain OfferLine). */
function offerLinesOf(lines: ReturnType<typeof discountLinesOf>): OfferLine[] {
  return lines.map((l) => ({
    id: l.id,
    categoryId: l.categoryId,
    lineTotalCents: l.lineTotalCents,
    menuItemName: l.menuItemName,
    menuItemId: l.menuItemId,
    noDiscount: l.noDiscount,
  }));
}

const sameIds = (a: readonly string[] | undefined, b: readonly string[]) =>
  !!a && a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * The totals of an order carrying SEVERAL of the owner's offers (0.7.44:
 * an offer on some categories beside the whole-menu one): every live row an
 * offer, and more than one, or one on some categories or naming its lines.
 * Each offer is worked over its own lines (pos-domain assignOfferLines: its
 * categories' lines, the whole-menu offer the food they left; one taken off
 * takes nothing), its amount and its lines written back to its row when
 * they changed; the tax per line on what is left of it (taxAfterDiscountRows)
 * and the same at the card rates. Returns false for any other order: the
 * one-discount path. Inside the caller's transaction.
 */
function recomputeSeveralOffers(db: AppDatabase, orderId: string): boolean {
  const rows = liveDiscountRows(db, orderId);
  if (rows.length === 0 || rows.some((r) => r.source !== 'offer')) return false;
  const parsed = rows.map((r) => parseOfferRule(r.rule_json));
  // A row this version can't read (a newer till's): the one-discount path, as before.
  if (parsed.some((r) => r === null)) return false;
  const rules = parsed as OfferRule[];
  if (rows.length < 2 && !rules.some((r) => isCategoryOffer(r.offer) || r.lines !== undefined)) return false;

  const lines = discountLinesOf(db, orderId);
  const subtotal = lines.reduce((sum, l) => sum + l.lineTotalCents, 0);
  // The minimum of every offer is measured on the order's food, the value deals left out.
  const foodCents = discountBaseCents(lines, { alsoOffDeliveryCharge: false, skipsNoDiscountLines: true });
  const shares = assignOfferLines(
    rules.filter((r) => !r.offer.declined),
    offerLinesOf(lines),
    foodCents,
  );
  const now = nowIso();
  const worked: DiscountRowShare[] = [];
  rules.forEach((rule, i) => {
    const row = rows[i]!;
    const share = rule.offer.declined ? null : (shares.find((x) => x.rule === rule) ?? null);
    const amount = share ? share.amountCents : 0;
    const next: OfferRule = share ? { ...rule, lines: share.lineIds } : rule;
    const json = JSON.stringify(next);
    if (amount !== row.amount_cents || (share && !sameIds(rule.lines, share.lineIds))) {
      db.prepare(
        `UPDATE order_discounts SET amount_cents = ?, rule_json = ?, updated_at = ?, version = version + 1 WHERE id = ?`,
      ).run(amount, json, now, row.id);
      enqueueSync(db, {
        entityType: 'order_discounts',
        entityId: row.id,
        op: 'upsert',
        payload: { id: row.id, amountCents: amount, rule: next },
      });
    }
    worked.push({ amountCents: amount, ruleJson: json });
  });
  const discount = worked.reduce((sum, w) => sum + w.amountCents, 0);
  const worked0 = subtotal > 0 ? taxAfterDiscountRows(lines, worked) : null;
  const tax = worked0 ? worked0.taxCents : 0;
  // The tax inside the tax-included lines (0057), at the cash rates as the other totals.
  const included = worked0 ? worked0.includedTaxCents : 0;
  // The same bill paid by card / wallet / bank (0052), each line at its card rate, and by each way
  // of paying with a rate of its own (0054); null when no line has one.
  const { digitalTotal, methodTotals } = billsByMethodOf(lines, subtotal, discount, (ls) => taxAfterDiscountRows(ls, worked).taxCents);
  const total = subtotal - discount + tax;
  db.prepare(
    `UPDATE orders SET
       subtotal_cents = ?, discount_cents = ?, tax_cents = ?, total_cents = ?, digital_total_cents = ?, method_totals_json = ?,
       included_tax_cents = ?, updated_at = ?, version = version + 1
     WHERE id = ?`,
  ).run(subtotal, discount, tax, total, digitalTotal, methodMapJson(methodTotals), included, now, orderId);
  enqueueSync(db, {
    entityType: 'orders',
    entityId: orderId,
    op: 'upsert',
    payload: {
      id: orderId,
      subtotalCents: subtotal,
      discountCents: discount,
      taxCents: tax,
      totalCents: total,
      digitalTotalCents: digitalTotal,
      methodTotalsCents: methodTotals,
      ...(included > 0 ? { includedTaxCents: included } : {}),
    },
  });
  return true;
}

export function applyDiscount(
  db: AppDatabase,
  input: ApplyDiscountInput,
  actor: Actor & { userId: string },
  opts: ApplyDiscountOptions = {},
): void {
  const tx = db.transaction(() => {
    const order = findOrder(db, input.orderId);
    if (!order) throw new Error('Order not found');
    assertOrderTakesChanges(order, opts, `This order is ${said(order.status)} — a discount can't be added now`);
    // A client's voucher is the order's one discount: taken off first (the × frees it), never replaced unseen.
    const voucherOn = liveVoucherRow(db, input.orderId);
    if (voucherOn) throw new Error(VOUCHER_ON_ORDER(voucherNumberOn(voucherOn) ?? 0));

    // Validate the discount input shape (percent 0-100, value >= 0).
    const v = validateDiscountInput({ discountType: input.discountType, value: input.value });
    if (!v.ok) throw new Error(v.missing.join('; '));

    // A Free order (v0.7.36): 100% off the whole order, with a manager and a reason — always.
    const free = input.free === true;
    if (free) {
      if (input.discountType !== 'percent' || input.value !== 100) throw new Error(FREE_ORDER_IS_ALL);
      if (order.mode === 'foodpanda') throw new Error(FREE_ORDER_NOT_FOODPANDA);
      if (discountReasonMissing(input.reason)) throw new Error(FREE_ORDER_NEEDS_REASON);
      if (!input.approverUserId) throw new Error(FREE_ORDER_NEEDS_MANAGER);
    }

    // The rule this discount is given under, FROZEN on its row below: does it
    // also come off the delivery charge, and does it leave the value deals
    // alone? The till's switch as it is now (Settings → Money & discounts),
    // and never on a value deal (owner, 2 Oct 2026) — except on a foodpanda
    // order, where a manager's discount must match the tablet, which covers
    // them; or the website's own for a web order. Everything after — each
    // cart change, the tax, the FBR invoice, profit, a reprint — follows the
    // row, never the live setting.
    // A Free order's own rule: every line, the value deals and the delivery charge included.
    const rule = free ? freeOrderRule() : (opts.rule ?? tillDiscountRule(readDiscountAlsoOffDeliveryCharge(db), order.mode !== 'foodpanda'));
    // The owner's "a discount needs a reason" (Settings → Money & discounts), read live —
    // defense in depth behind the IPC handler. Every discount the till gives by hand; not the
    // website's pick-up % (its rule is the website's and it carries its own name), and never
    // the automatic offers or the foodpanda deal (their own paths, their own names).
    if (rule.from === 'till' && readDiscountReasonRequired(db) && discountReasonMissing(input.reason)) {
      throw new Error(DISCOUNT_REASON_REQUIRED);
    }
    // What it is worked on: the lines its rule lets it come off — the food
    // only, unless it says every line; never the value deals when it skips them.
    const lines = discountLinesOf(db, input.orderId);
    const base = discountBaseCents(lines, {
      alsoOffDeliveryCharge: rule.alsoOffDeliveryCharge,
      skipsNoDiscountLines: rule.skipsNoDiscountLines === true,
    });
    // Nothing it may come off: every line it could is a value deal. A till
    // discount is refused (the IPC handler refuses first, before any PIN is
    // checked). The website's pick-up % writes nothing — the customer was
    // shown no discount — and never throws: a refusal inside the web import
    // would retry it until the order is cancelled.
    if (base === 0 && rule.skipsNoDiscountLines === true && lines.some((l) => l.noDiscount)) {
      if (rule.from === 'website') return;
      throw new Error(NOTHING_TO_DISCOUNT);
    }

    // Repo-level approval guard — defense in depth even if a future caller
    // bypasses the IPC handler (which already enforces it via verifyManagerPin).
    // The live limit (Settings → Money & discounts), the same rule as the screen
    // and the handler, on the same base as the amount.
    if (
      requiresManagerApproval({ type: input.discountType, value: input.value }, base, readApprovalLimits(db)) &&
      !input.approverUserId
    ) {
      throw new Error('Manager approval is required for this discount');
    }
    // The shop's foodpanda deal on this order: a cashier can't change it. A
    // manager can, for one order (to match the tablet); it is then a manual
    // discount with that manager as approver.
    if (hasFoodpandaDeal(db, input.orderId) && !input.approverUserId) {
      throw new Error(FOODPANDA_DEAL_NEEDS_MANAGER);
    }

    // A % of the base; a rupee amount capped at it (100% off the food leaves
    // the delivery charge to pay).
    const amount = computeDiscountCents(base, {
      type: input.discountType,
      value: input.value,
    });

    // Remove prior discounts on this order (single-discount model for Phase 2).
    // Each one replaced goes to sync as a delete — without it the cloud copy
    // kept both discounts and summed them.
    const now = nowIso();
    const replaced = db
      .prepare(`SELECT id, source, reason, amount_cents, rule_json FROM order_discounts WHERE order_id = ? AND deleted_at IS NULL`)
      .all(input.orderId) as Array<{ id: string; source: string | null; reason: string | null; amount_cents: number; rule_json: string | null }>;
    db.prepare(
      `UPDATE order_discounts SET deleted_at = ?, updated_at = ?, version = version + 1
        WHERE order_id = ? AND deleted_at IS NULL`,
    ).run(now, now, input.orderId);
    for (const r of replaced) {
      enqueueSync(db, {
        entityType: 'order_discounts',
        entityId: r.id,
        op: 'delete',
        payload: { id: r.id, deletedAt: now },
      });
    }
    // An automatic offer this discount replaces (under the normal PIN rule): on record.
    const offersReplaced = replaced.filter((r) => r.source === 'offer');
    if (offersReplaced.length > 0) {
      writeAudit(db, {
        entityType: 'order_discounts',
        entityId: input.orderId,
        action: 'replaced_offer',
        actorUserId: actor.userId,
        before: offersReplaced,
        after: null,
      });
    }

    // source stays NULL (a staff or website discount: Reports group by it),
    // and the rule goes in rule_json (migration 0040; synced with the row).
    const discountId = uuidv7();
    db.prepare(
      `INSERT INTO order_discounts
         (id, order_id, discount_type, value, reason, applied_by_user_id, approved_by_user_id,
          amount_cents, rule_json, created_at, updated_at, device_id, version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    ).run(
      discountId,
      input.orderId,
      input.discountType,
      input.value,
      input.reason ?? null,
      actor.userId,
      input.approverUserId ?? null,
      amount,
      JSON.stringify(rule),
      now,
      now,
      actor.deviceId,
    );

    enqueueSync(db, {
      entityType: 'order_discounts',
      entityId: discountId,
      op: 'upsert',
      payload: { ...input, id: discountId, amountCents: amount, rule },
    });
    writeAudit(db, {
      entityType: 'order_discounts',
      entityId: discountId,
      action: 'create',
      actorUserId: actor.userId,
      before: null,
      after: { ...input, amountCents: amount, approverUserId: input.approverUserId, rule },
    });

    recomputeOrderTotals(db, input.orderId, actor);
  });
  tx();
}

/**
 * A website order's discount parts (v0.7.50, WEBSITE DISCOUNT BY CATEGORY;
 * the owner, 13 Oct 2026: "20% off regular pizzas everywhere"): one of the
 * owner's offers' rows per part (pos-domain websitePartRule) — a category's
 * own % over its category's lines, the main % over the food they left —
 * worked by the offers engine (recomputeSeveralOffers), exactly as the
 * website priced them. The shop's admin the bridge acts as is their
 * approver, as for the website's one %. Inside the caller's transaction
 * (the web import); an order that carries no parts never comes here.
 */
export function applyWebsiteDiscountParts(
  db: AppDatabase,
  orderId: string,
  parts: ReadonlyArray<WebDiscountPart>,
  actor: Actor & { userId: string },
  opts: { pickup: boolean },
): void {
  for (const part of parts) {
    const categoryName =
      part.categoryId === null
        ? null
        : ((db.prepare(`SELECT name FROM categories WHERE id = ?`).get(part.categoryId) as { name: string } | undefined)?.name ?? null);
    insertOfferRow(db, orderId, websitePartRule(part, { pickup: opts.pickup, categoryName }), actor.userId, actor, 'apply_offer');
  }
  recomputeOrderTotals(db, orderId, actor);
}

/** The names of these categories as the menu has them now, in the offer's order (one gone since: left out). */
function categoryNamesOf(db: AppDatabase, ids: readonly string[]): string[] {
  const names: string[] = [];
  for (const id of ids) {
    const row = db.prepare(`SELECT name FROM categories WHERE id = ?`).get(id) as { name: string } | undefined;
    if (row) names.push(row.name);
  }
  return names;
}

/** The order carries the shop's foodpanda deal (a live source 'foodpanda' discount row). */
export function hasFoodpandaDeal(db: AppDatabase, orderId: string): boolean {
  return (
    db
      .prepare(`SELECT 1 AS x FROM order_discounts WHERE order_id = ? AND source = 'foodpanda' AND deleted_at IS NULL LIMIT 1`)
      .get(orderId) !== undefined
  );
}

/** The order carries one of the owner's automatic offers (a live source 'offer' row taking something off). */
export function hasAutomaticOffer(db: AppDatabase, orderId: string): boolean {
  return (
    db
      .prepare(`SELECT 1 AS x FROM order_discounts WHERE order_id = ? AND source = 'offer' AND amount_cents > 0 AND deleted_at IS NULL LIMIT 1`)
      .get(orderId) !== undefined
  );
}

/** What a cashier hears when they try to change a foodpanda order's deal. */
export const FOODPANDA_DEAL_NEEDS_MANAGER =
  "The foodpanda deal is set by the owner. Only a manager can change it on this order, with their PIN or password.";

export function clearDiscount(
  db: AppDatabase,
  orderId: string,
  actor: Actor & { userId: string },
  opts: { approverUserId?: string | null; discountId?: string } & OrderEditing = {},
): void {
  const tx = db.transaction(() => {
    // Same gate as applying one: taking a discount off a paid order would
    // rewrite a total the customer has already paid.
    const order = findOrder(db, orderId);
    if (!order) throw new Error('Order not found');
    assertOrderTakesChanges(order, opts, `This order is ${said(order.status)} — its discount can't be changed now`);
    const now = nowIso();
    const existing = db
      .prepare(
        `SELECT id, discount_type, value, amount_cents, source, rule_json
           FROM order_discounts WHERE order_id = ? AND deleted_at IS NULL
          ORDER BY created_at, id`,
      )
      .all(orderId) as Array<{
      id: string;
      discount_type: string;
      value: number;
      amount_cents: number;
      source: string | null;
      rule_json: string | null;
    }>;
    if (existing.length === 0) return; // nothing to clear, no audit noise
    // Taking the foodpanda deal off is changing it: a manager's, like applyDiscount.
    if (existing.some((d) => d.source === 'foodpanda') && !opts.approverUserId) throw new Error(FOODPANDA_DEAL_NEEDS_MANAGER);
    // Several offers on one order (0.7.44). The × on ONE offer's line (`discountId`) takes that
    // offer off this order — it stays off, Rs 0, and the whole-menu offer may then cover its
    // items — and on one taken off it puts it back; the others stay. With no offer named (the
    // F3 box's "No discount"), every offer on it comes off, each staying off; when all of them
    // are off already, they all go back. No PIN: the bill only goes up. Audited.
    const named = opts.discountId !== undefined ? existing.find((d) => d.id === opts.discountId) : undefined;
    if (opts.discountId !== undefined && !named) throw new Error('That discount is no longer on this order');
    const offerRules = existing.map((d) => (d.source === 'offer' ? parseOfferRule(d.rule_json) : null));
    const allOffers = offerRules.every((r) => r !== null);
    if (named || (existing.length > 1 && allOffers)) {
      const targets = named ? [named] : existing;
      const rules = named ? [parseOfferRule(named.source === 'offer' ? named.rule_json : null)] : offerRules;
      if (rules.some((r) => r === null)) throw new Error('Only an automatic offer comes off by itself — change the discount with F3');
      const allOff = rules.every((r) => r!.offer.declined === true);
      for (const row of targets) {
        db.prepare(`UPDATE order_discounts SET deleted_at = ?, updated_at = ?, version = version + 1 WHERE id = ?`).run(now, now, row.id);
        enqueueSync(db, { entityType: 'order_discounts', entityId: row.id, op: 'delete', payload: { id: row.id, deletedAt: now } });
      }
      writeAudit(db, {
        entityType: 'order_discounts',
        entityId: orderId,
        action: 'clear',
        actorUserId: actor.userId,
        before: targets,
        after: null,
      });
      // Taken off: each offer that was on gets its Rs 0 row (its lines left out: it comes off none).
      // Putting back (all of them off): nothing more, and the offer step puts them on again.
      if (!allOff) {
        for (const rule of rules) {
          if (rule!.offer.declined) {
            // Named, or already off among several: it stays off.
            if (!named) insertOfferRow(db, orderId, rule!, null, actor, 'decline_offer');
            continue;
          }
          const { lines: _comesOffNone, ...rest } = rule!;
          insertOfferRow(db, orderId, declinedOfferRule(rest), null, actor, 'decline_offer');
        }
      }
      recomputeOrderTotals(db, orderId, actor);
      return;
    }
    // The × on the owner's automatic offer: it comes off THIS order and stays
    // off (a Rs 0 row, so the next cart change does not put it straight back).
    // It only raises the bill, so no PIN; audited. Clearing that row ("Put it
    // back") lets the offers match again.
    const latest = existing[existing.length - 1]!;
    const offerOn = latest.source === 'offer' ? parseOfferRule(latest.rule_json) : null;
    if (offerOn && !offerOn.offer.declined) {
      for (const row of existing) {
        db.prepare(`UPDATE order_discounts SET deleted_at = ?, updated_at = ?, version = version + 1 WHERE id = ?`).run(now, now, row.id);
        enqueueSync(db, { entityType: 'order_discounts', entityId: row.id, op: 'delete', payload: { id: row.id, deletedAt: now } });
      }
      writeAudit(db, {
        entityType: 'order_discounts',
        entityId: orderId,
        action: 'clear',
        actorUserId: actor.userId,
        before: existing,
        after: null,
      });
      insertOfferRow(db, orderId, declinedOfferRule(offerOn), null, actor, 'decline_offer');
      recomputeOrderTotals(db, orderId, actor);
      return;
    }
    db.prepare(
      `UPDATE order_discounts SET deleted_at = ?, updated_at = ?, version = version + 1
        WHERE order_id = ? AND deleted_at IS NULL`,
    ).run(now, now, orderId);
    for (const row of existing) {
      enqueueSync(db, {
        entityType: 'order_discounts',
        entityId: row.id,
        op: 'delete',
        payload: { id: row.id, deletedAt: now },
      });
    }
    writeAudit(db, {
      entityType: 'order_discounts',
      entityId: orderId,
      action: 'clear',
      actorUserId: actor.userId,
      before: existing,
      after: opts.approverUserId ? { approverUserId: opts.approverUserId } : null,
    });
    recomputeOrderTotals(db, orderId, actor);
  });
  tx();
}

// -----------------------------------------------------------------------------
// Vouchers (v0.7.48) — a client's printed voucher, its number and code typed
// at the till (Vouchers page; vouchers-read.ts says whether one is used)
// -----------------------------------------------------------------------------

export const VOUCHER_NOT_ON_FOODPANDA = 'A voucher is for the shop’s own orders, not a foodpanda order.';
export const VOUCHER_NOT_ON_WEB = 'A voucher is used at the counter, not on a website order.';
export const VOUCHER_LINE_GONE = 'That item is no longer on this order. Pick the item the voucher is for.';
export const VOUCHER_LINE_CANT = 'A voucher can’t come off that line. Pick a food item, not a value deal or the delivery charge.';
export const VOUCHER_ONE_PER_ORDER = 'This order already has a voucher. One voucher per order: start a new order for the next one.';
/** What F3 hears on an order carrying a voucher: one discount per order, and taking the voucher off frees it. */
export const VOUCHER_ON_ORDER = (number: number): string =>
  `Voucher No. ${voucherNumberText(number)} is on this order. Take the voucher off first (the × beside it), then add a discount.`;

/** An order's live lines as a voucher sees them, in the till's order ((created_at, id)). */
function voucherLinesOf(db: AppDatabase, orderId: string): VoucherLine[] {
  const rows = db
    .prepare(
      `SELECT oi.id, oi.menu_item_name, oi.menu_item_id, oi.quantity, oi.line_total_cents, oi.no_discount, oi.parent_order_item_id,
              mi.category_id
         FROM order_items oi
         LEFT JOIN menu_items mi ON mi.id = oi.menu_item_id
        WHERE oi.order_id = ? AND oi.deleted_at IS NULL
        ORDER BY oi.created_at, oi.id`,
    )
    .all(orderId) as Array<{
    id: string;
    menu_item_name: string;
    menu_item_id: string | null;
    quantity: number;
    line_total_cents: number;
    no_discount: number;
    parent_order_item_id: string | null;
    category_id: string | null;
  }>;
  return rows.map((r) => ({
    id: r.id,
    menuItemName: r.menu_item_name,
    menuItemId: r.menu_item_id,
    quantity: r.quantity,
    lineTotalCents: r.line_total_cents,
    noDiscount: r.no_discount === 1,
    parentOrderItemId: r.parent_order_item_id,
    categoryId: r.category_id ?? null,
  }));
}

/** The menu category of the item an order line sold (taken off or not); null when not known. */
function lineCategoryOf(db: AppDatabase, lineId: string): string | null {
  const row = db
    .prepare(`SELECT mi.category_id FROM order_items oi LEFT JOIN menu_items mi ON mi.id = oi.menu_item_id WHERE oi.id = ?`)
    .get(lineId) as { category_id: string | null } | undefined;
  return row?.category_id ?? null;
}

/** The order's live voucher row, if it carries one. */
function liveVoucherRow(db: AppDatabase, orderId: string): { id: string; voucher_id: string | null; rule_json: string | null } | undefined {
  return db
    .prepare(
      `SELECT id, voucher_id, rule_json FROM order_discounts
        WHERE order_id = ? AND source = 'voucher' AND deleted_at IS NULL
        ORDER BY created_at DESC, id DESC LIMIT 1`,
    )
    .get(orderId) as { id: string; voucher_id: string | null; rule_json: string | null } | undefined;
}

/**
 * Take an order's voucher off — the voucher is free again (it is read from
 * the live rows) — synced, one audit row each with why. Returns whether one
 * came off. Inside the caller's transaction.
 */
function takeOffVoucherRows(db: AppDatabase, orderId: string, actor: Actor, action: string): boolean {
  const rows = db
    .prepare(
      `SELECT id, voucher_id, reason, amount_cents, rule_json FROM order_discounts
        WHERE order_id = ? AND source = 'voucher' AND deleted_at IS NULL`,
    )
    .all(orderId) as Array<{ id: string; voucher_id: string | null; reason: string | null; amount_cents: number; rule_json: string | null }>;
  const now = nowIso();
  for (const r of rows) {
    db.prepare(`UPDATE order_discounts SET deleted_at = ?, updated_at = ?, version = version + 1 WHERE id = ?`).run(now, now, r.id);
    enqueueSync(db, { entityType: 'order_discounts', entityId: r.id, op: 'delete', payload: { id: r.id, deletedAt: now } });
    writeAudit(db, { entityType: 'order_discounts', entityId: r.id, action, actorUserId: actor.userId ?? null, before: r, after: null });
  }
  return rows.length > 0;
}

/** The voucher number on an order's voucher row (for the words), or null. */
function voucherNumberOn(row: { rule_json: string | null } | undefined): number | null {
  return row ? (parseVoucherRule(row.rule_json)?.voucher.number ?? null) : null;
}

/**
 * Use a client's voucher on the order being rung up (orders:applyVoucher):
 * its number and code checked again inside the transaction (a voucher no
 * live order carries, not past its last day — vouchers-read checkVoucher),
 * and the line it is for (food: not a value deal, the delivery charge or a
 * combo's inside line). One of that line's items comes off, up to what the
 * voucher covers (re-worked at every cart change, recomputeOrderTotals). It
 * replaces any other discount on the order (one per order; an automatic
 * offer stays off while it is on), audited. No PIN: the code is the proof;
 * the row's approver is whoever added the vouchers. Never on a foodpanda or
 * website order.
 */
export function applyVoucher(
  db: AppDatabase,
  input: ApplyVoucherRequest,
  actor: Actor & { userId: string },
  opts: OrderEditing = {},
): void {
  db.transaction(() => {
    const order = findOrder(db, input.orderId);
    if (!order) throw new Error('Order not found');
    assertOrderTakesChanges(order, opts, `This order is ${said(order.status)} — a voucher can't be used now`);
    if (order.mode === 'foodpanda') throw new Error(VOUCHER_NOT_ON_FOODPANDA);
    if (order.source !== 'pos') throw new Error(VOUCHER_NOT_ON_WEB);
    const now = nowIso();
    const check = checkVoucher(db, { number: input.number, code: input.code, orderId: input.orderId }, tradingDayOfInstant(now) ?? now.slice(0, 10));
    if (!check.ok) throw new Error(check.message);
    if (liveVoucherRow(db, input.orderId)) throw new Error(VOUCHER_ONE_PER_ORDER);
    const line = voucherLinesOf(db, input.orderId).find((l) => l.id === input.lineId);
    if (!line) throw new Error(VOUCHER_LINE_GONE);
    if (!voucherCanCover(line)) throw new Error(VOUCHER_LINE_CANT);
    const batch = findVoucherBatch(db, check.batch.id);
    if (!batch) throw new Error('Those vouchers are no longer on this till.');

    const rule = voucherRule({
      v: 1,
      id: check.voucherId,
      batchId: batch.id,
      number: check.number,
      batchName: batch.name,
      gives: batch.gives,
      coversCents: batch.coversCents,
      lineId: line.id,
    });
    const amount = voucherAmountCents(batch.coversCents, line);

    // One discount per order: whatever was on comes off (an automatic offer, a staff discount), on record.
    const replaced = liveDiscountRows(db, input.orderId);
    for (const r of replaced) {
      db.prepare(`UPDATE order_discounts SET deleted_at = ?, updated_at = ?, version = version + 1 WHERE id = ?`).run(now, now, r.id);
      enqueueSync(db, { entityType: 'order_discounts', entityId: r.id, op: 'delete', payload: { id: r.id, deletedAt: now } });
    }
    if (replaced.length > 0) {
      writeAudit(db, {
        entityType: 'order_discounts',
        entityId: input.orderId,
        action: 'replaced_by_voucher',
        actorUserId: actor.userId,
        before: replaced,
        after: null,
      });
    }

    // A flat discount whose value is kept equal to what it takes off, so a
    // till that knows the rule but not vouchers works out the same rupees.
    const discountId = uuidv7();
    db.prepare(
      `INSERT INTO order_discounts
         (id, order_id, discount_type, value, reason, applied_by_user_id, approved_by_user_id,
          amount_cents, source, rule_json, voucher_id, created_at, updated_at, device_id, version)
       VALUES (?, ?, 'flat', ?, ?, ?, ?, ?, 'voucher', ?, ?, ?, ?, ?, 1)`,
    ).run(
      discountId,
      input.orderId,
      amount,
      voucherBillReason(check.number, batch.name),
      actor.userId,
      batch.createdByUserId,
      amount,
      JSON.stringify(rule),
      check.voucherId,
      now,
      now,
      actor.deviceId,
    );
    enqueueSync(db, {
      entityType: 'order_discounts',
      entityId: discountId,
      op: 'upsert',
      payload: { id: discountId, orderId: input.orderId, source: 'voucher', voucherId: check.voucherId, rule },
    });
    writeAudit(db, {
      entityType: 'order_discounts',
      entityId: discountId,
      action: 'apply_voucher',
      actorUserId: actor.userId,
      before: null,
      after: {
        orderId: input.orderId,
        voucherId: check.voucherId,
        number: check.number,
        batchId: batch.id,
        batchName: batch.name,
        lineId: line.id,
        amountCents: amount,
        approverUserId: batch.createdByUserId,
      },
    });
    recomputeOrderTotals(db, input.orderId, actor);
  })();
}

// -----------------------------------------------------------------------------
// Recompute totals (subtotal, discount, tax, total) — called after every mutation
// -----------------------------------------------------------------------------

function recomputeOrderTotals(
  db: AppDatabase,
  orderId: string,
  actor: Actor,
): void {
  recomputeTotalsOf(db, orderId, actor);
  // Cheese Cash (app) already spent on the order (0058): no item taken off, discount or voucher
  // may take the bill below it (the payments could never add up). Every other order: no change.
  assertCoversAppCredit(db, orderId);
}

function recomputeTotalsOf(
  db: AppDatabase,
  orderId: string,
  actor: Actor,
): void {
  // The owner's automatic offers first: put on, kept, swapped or taken off
  // for the cart as it is now (a counter order being rung up only).
  applyOfferStep(db, orderId, actor);
  // Several offers on one order (0.7.44): each over its own lines. Any other order: below, as before.
  if (recomputeSeveralOffers(db, orderId)) return;

  // Subtotal = sum of line_total_cents over non-deleted items
  const subtotalRow = db
    .prepare(
      `SELECT COALESCE(SUM(line_total_cents), 0) AS s
         FROM order_items WHERE order_id = ? AND deleted_at IS NULL`,
    )
    .get(orderId) as { s: number };
  const subtotal = subtotalRow.s;

  // Discount = single most recent (we enforce one discount per order in Phase 2),
  // re-worked from its type and value against the subtotal as it is NOW. It was
  // frozen at the rupee amount from when it was applied, so 10% of a big cart
  // became 100% once items were taken off (no PIN), and items added later got
  // nothing (audit 2026-09-25).
  const discountRow = db
    .prepare(
      `SELECT id, discount_type, value, amount_cents, approved_by_user_id, source, rule_json FROM order_discounts
         WHERE order_id = ? AND deleted_at IS NULL
         ORDER BY created_at DESC, id DESC LIMIT 1`,
    )
    .get(orderId) as
    | {
        id: string;
        discount_type: 'percent' | 'flat';
        value: number;
        amount_cents: number;
        approved_by_user_id: string | null;
        source: string | null;
        rule_json: string | null;
      }
    | undefined;
  // The lines in the till's order: what the discount is worked on and split over.
  const lines = discountLinesOf(db, orderId);
  // Does the discount also come off the delivery charge, and does it leave
  // the value deals alone? The rule FROZEN on its row when it was given —
  // never the live setting. A row with no rule (given before 0.7.26, or on
  // an older till) covers every line, as then; one from before 0.7.34, and
  // the foodpanda deal, cover the value deals.
  const scope: DiscountScope = discountRow
    ? discountRuleScope(discountRow.rule_json)
    : { alsoOffDeliveryCharge: true, skipsNoDiscountLines: false };
  // What it is worked on: the food only, or every line (the subtotal); the
  // value deals left out when the rule skips them. A staff discount whose
  // lines are all value deals now (the pizza taken off) stays on at Rs 0,
  // and works again when food is added.
  const base = discountBaseCents(lines, scope);
  let discount = 0;
  if (discountRow) {
    const d = { type: discountRow.discount_type, value: discountRow.value };
    const now = nowIso();
    // The shop's foodpanda deal: re-worked from the terms frozen on the row
    // (the minimum, the most off, the delivery charge), never from the live
    // setting — and never cleared by the approval re-check (the owner set
    // it). A rule this version can't read is worked as its type and value on
    // the whole subtotal, as an older till does.
    const dealRule = discountRow.source === 'foodpanda' ? parseFoodpandaDealRule(discountRow.rule_json) : null;
    // One of the owner's automatic offers: re-worked from the terms frozen on
    // the row (its %/rupees, most-off; the minimum on the food, without the
    // value deals when its rule skips them; the delivery charge as its rule
    // says), never from the live setting; never cleared by the approval
    // re-check (the owner's own rule). Taken off by the cashier: Rs 0. A rule
    // this version can't read: its type and value on the base.
    const offerRule = discountRow.source === 'offer' ? parseOfferRule(discountRow.rule_json) : null;
    if (discountRow.source === 'offer') {
      discount = offerRule
        ? offerRule.offer.declined
          ? 0
          : offerAmount(
              offerRule.offer,
              base,
              discountBaseCents(lines, { alsoOffDeliveryCharge: false, skipsNoDiscountLines: scope.skipsNoDiscountLines }),
            )
        : computeDiscountCents(base, d);
      if (discount !== discountRow.amount_cents) {
        db.prepare(
          `UPDATE order_discounts SET amount_cents = ?, updated_at = ?, version = version + 1 WHERE id = ?`,
        ).run(discount, now, discountRow.id);
        enqueueSync(db, {
          entityType: 'order_discounts',
          entityId: discountRow.id,
          op: 'upsert',
          payload: { id: discountRow.id, amountCents: discount },
        });
      }
    } else if (discountRow.source === 'voucher') {
      // A client's voucher: one of its line's items, up to what the voucher
      // covers — from the terms frozen on the row, never the live batch;
      // never cleared by the approval re-check (the code was its proof). Its
      // line gone (the flavour swapped): the dearest line of the same menu
      // category (a pizza for a pizza, never the drink beside it). None
      // left: the voucher comes off the order, free again, and the owner's
      // automatic offer may fit again in this same step. The flat
      // value is kept equal to the amount, so a till without vouchers reads
      // the same rupees. A rule this version can't read: its type and value
      // on the base.
      const vr = parseVoucherRule(discountRow.rule_json);
      const line = vr ? voucherLineOf(vr.voucher.lineId, voucherLinesOf(db, orderId), lineCategoryOf(db, vr.voucher.lineId)) : null;
      if (vr && !line) {
        takeOffVoucherRows(db, orderId, actor, 'voucher_off_no_item');
        if (applyOfferStep(db, orderId, actor)) {
          recomputeOrderTotals(db, orderId, actor);
          return;
        }
      } else {
        discount = vr && line ? Math.min(voucherAmountCents(vr.voucher.coversCents, line), base) : computeDiscountCents(base, d);
        const moved = vr && line && line.id !== vr.voucher.lineId ? voucherRule({ ...vr.voucher, lineId: line.id }) : null;
        if (discount !== discountRow.amount_cents || (vr && discount !== discountRow.value) || moved) {
          db.prepare(
            `UPDATE order_discounts SET amount_cents = ?, value = ?, rule_json = ?, updated_at = ?, version = version + 1 WHERE id = ?`,
          ).run(discount, vr ? discount : discountRow.value, moved ? JSON.stringify(moved) : discountRow.rule_json, now, discountRow.id);
          enqueueSync(db, {
            entityType: 'order_discounts',
            entityId: discountRow.id,
            op: 'upsert',
            payload: { id: discountRow.id, amountCents: discount, ...(moved ? { rule: moved } : {}) },
          });
          if (moved) {
            writeAudit(db, {
              entityType: 'order_discounts',
              entityId: discountRow.id,
              action: 'voucher_moved',
              actorUserId: actor.userId ?? null,
              before: { lineId: vr!.voucher.lineId },
              after: { lineId: moved.voucher.lineId, amountCents: discount },
            });
          }
        }
      }
    } else if (discountRow.source === 'foodpanda') {
      discount = dealRule ? dealAmount(dealRule, base).shopCents : computeDiscountCents(subtotal, d);
      if (discount !== discountRow.amount_cents) {
        db.prepare(
          `UPDATE order_discounts SET amount_cents = ?, updated_at = ?, version = version + 1 WHERE id = ?`,
        ).run(discount, now, discountRow.id);
        enqueueSync(db, {
          entityType: 'order_discounts',
          entityId: discountRow.id,
          op: 'upsert',
          payload: { id: discountRow.id, amountCents: discount },
        });
      }
    } else if (!discountRow.approved_by_user_id && requiresManagerApproval(d, base, readApprovalLimits(db))) {
      // Unapproved, and now over the limit: a flat discount that has become
      // more than the % limit of a shrunken cart, or any discount over a
      // limit the owner has lowered since (Settings → Money & discounts, read
      // live here, at the order's next cart change). Take it off; the cashier
      // re-applies it with a manager's PIN.
      db.prepare(
        `UPDATE order_discounts SET deleted_at = ?, updated_at = ?, version = version + 1 WHERE id = ?`,
      ).run(now, now, discountRow.id);
      enqueueSync(db, { entityType: 'order_discounts', entityId: discountRow.id, op: 'delete', payload: { id: discountRow.id, deletedAt: now } });
      writeAudit(db, {
        entityType: 'order_discounts',
        entityId: discountRow.id,
        action: 'auto_clear_needs_approval',
        actorUserId: actor.userId ?? null,
        before: discountRow,
        after: null,
      });
      // The cashier's discount is gone: the owner's automatic offer may fit
      // the order again, in this same step — else Pay would charge the full
      // price until the next cart change. (The offer step ran first, above,
      // and saw this discount there.)
      if (applyOfferStep(db, orderId, actor)) {
        recomputeOrderTotals(db, orderId, actor);
        return;
      }
    } else {
      discount = computeDiscountCents(base, d);
      if (discount !== discountRow.amount_cents) {
        db.prepare(
          `UPDATE order_discounts SET amount_cents = ?, updated_at = ?, version = version + 1 WHERE id = ?`,
        ).run(discount, now, discountRow.id);
        enqueueSync(db, {
          entityType: 'order_discounts',
          entityId: discountRow.id,
          op: 'upsert',
          payload: { id: discountRow.id, amountCents: discount },
        });
      }
    }
  }

  // Tax = per-line tax on (line_total - its share of the discount) * rate.
  // The discount is split over the lines by weight in whole paisa that add up
  // to it exactly (pos-domain taxAfterDiscount → allocateDiscount), a
  // delivery charge or a value deal the rule leaves alone weighing 0; the F3
  // preview, the FBR mapper and the website's estimate split it the same
  // way. Lines in insertion order so they all agree. A tax-included line (0057)
  // adds none: its tax is inside its price (includedTaxCents), stored apart.
  const taxed = subtotal > 0 ? taxAfterDiscount(lines, discount, scope) : null;
  const tax = taxed ? taxed.taxCents : 0;
  const included = taxed ? taxed.includedTaxCents : 0;
  // The same bill paid by card / wallet / bank (0052): the same shares, each
  // line at its card rate — and by each way of paying with a rate of its own
  // (0054). Null when no line has one: the total is the total.
  const { digitalTotal, methodTotals } = billsByMethodOf(lines, subtotal, discount, (ls) => taxAfterDiscount(ls, discount, scope).taxCents);

  const total = subtotal - discount + tax;
  const now = nowIso();

  db.prepare(
    `UPDATE orders SET
       subtotal_cents = ?, discount_cents = ?, tax_cents = ?, total_cents = ?, digital_total_cents = ?, method_totals_json = ?,
       included_tax_cents = ?, updated_at = ?, version = version + 1
     WHERE id = ?`,
  ).run(subtotal, discount, tax, total, digitalTotal, methodMapJson(methodTotals), included, now, orderId);

  enqueueSync(db, {
    entityType: 'orders',
    entityId: orderId,
    op: 'upsert',
    payload: {
      id: orderId,
      subtotalCents: subtotal,
      discountCents: discount,
      taxCents: tax,
      totalCents: total,
      digitalTotalCents: digitalTotal,
      methodTotalsCents: methodTotals,
      ...(included > 0 ? { includedTaxCents: included } : {}),
    },
  });
  // Note: no audit_log for total recomputes — they're a side-effect, not a user action
  void actor; // (reserved for future per-recompute audit if needed)
}

// -----------------------------------------------------------------------------
// Tender (finalize)
// -----------------------------------------------------------------------------

export interface TenderInputItem {
  method: PaymentMethod;
  amountCents: number;
  tenderedCents?: number | null;
  referenceNo?: string | null;
}

/**
 * An order after money changed hands, and the drawer_opens row (0042) its
 * drawer pulse is for — written in the same transaction as the cash, only
 * when cash moved (null for card, wallet or Foodpanda). The handler passes
 * the id to the spooler: no row, no pulse.
 */
export type OrderWithDrawer = Order & { drawerOpenId: string | null };

/**
 * The drawer_opens row for cash taken on an order: one per payment event,
 * for the CASH part only (a split cash + card payment opens it for the cash).
 * Null when no cash moved. Inside the caller's transaction.
 */
function recordCashSale(
  db: AppDatabase,
  orderId: string,
  payments: ReadonlyArray<{ method: PaymentMethod; amountCents: number }>,
  actor: Actor & { userId: string },
  opensOn: DrawerOpensOn | null | undefined = null,
): string | null {
  const cash = payments.filter((p) => p.method === 'cash').reduce((n, p) => n + p.amountCents, 0);
  if (cash > 0) return recordDrawerOpen(db, { kind: 'sale', orderId, amountCents: cash }, actor).id;
  // A card / wallet / bank sale (0052): the drawer opens for the slip when the
  // till is set to open on every sale (Settings → Printers; the default) — on
  // record as a sale that moved no cash. Never for foodpanda's money.
  if (digitalCentsOf(payments) > 0 && saleOpensDrawer(opensOn, false)) {
    return recordDrawerOpen(db, { kind: 'sale', orderId, amountCents: null, reason: CARD_SALE_DRAWER_REASON }, actor).id;
  }
  return null;
}

/** Why the drawer opened on a card / wallet / bank sale (the drawer log). */
export const CARD_SALE_DRAWER_REASON = 'Card sale: the slip goes in the drawer';

/** The bill as the customer's legs settle it (cardRateSettlement). */
interface SettledBill {
  totalCents: number;
  taxCents: number;
  digitalNetCents: number;
  digitalTaxCents: number;
  /** The tax inside the tax-included lines as the legs settle it, and its part at a rate of its own (0057). */
  includedTaxCents: number;
  digitalIncludedTaxCents: number;
}

/**
 * The order's lines and its tax as recomputeOrderTotals works it — the one
 * discount over the scope frozen on its row, or several offers each over its
 * own lines — for lines at any rates (`taxOf(lines)`): what orderBillQuote
 * bills by each way of paying, and what the tax inside the tax-included
 * lines (0057) is at each way's rates. Writes nothing.
 */
function orderTaxWorker(
  db: AppDatabase,
  order: Order,
): { lines: RatedLine[]; taxOf: (lines: RatedLine[]) => { taxCents: number; includedTaxCents: number } } {
  const lines = discountLinesOf(db, order.id);
  const rows = liveDiscountRows(db, order.id);
  const discount = order.discountCents;
  // Several offers on one order (0.7.44), as recomputeSeveralOffers tells them apart.
  const rules = rows.map((r) => (r.source === 'offer' ? parseOfferRule(r.rule_json) : null));
  const several =
    rows.length > 0 &&
    rules.every((r) => r !== null) &&
    (rows.length >= 2 || rules.some((r) => r !== null && (isCategoryOffer(r.offer) || r.lines !== undefined)));
  const last = rows[rows.length - 1];
  const scope: DiscountScope = last ? discountRuleScope(last.rule_json) : { alsoOffDeliveryCharge: true, skipsNoDiscountLines: false };
  const taxOf = several
    ? (ls: RatedLine[]) => taxAfterDiscountRows(ls, rows.map((r) => ({ amountCents: r.amount_cents, ruleJson: r.rule_json })))
    : (ls: RatedLine[]) => taxAfterDiscount(ls, discount, scope);
  return { lines, taxOf };
}

/**
 * The tax inside an order's tax-included lines (0057) as these legs settle it (pos-domain
 * settledIncludedTax over the order's own lines and discount): Change payment's re-bill, as Pay's.
 * An order with none: 0, worked out from nothing.
 */
export function settleIncludedTaxOf(
  db: AppDatabase,
  order: Order,
  quote: MethodQuote,
  legs: ReadonlyArray<{ method: PaymentMethod | string; amountCents: number }>,
  cashDueCents: number,
): { includedTaxCents: number; digitalIncludedTaxCents: number } {
  if (!((order.includedTaxCents ?? 0) > 0)) return { includedTaxCents: 0, digitalIncludedTaxCents: 0 };
  const worker = orderTaxWorker(db, order);
  return settledIncludedTax(quote, legs, cashDueCents, (way) => includedTaxAt(worker, way));
}

/** The whole bill's tax inside its tax-included lines (0057) at a way of paying's rates ('cash' = the lines' own). */
function includedTaxAt(worker: ReturnType<typeof orderTaxWorker>, way: 'cash' | RatedPaymentMethod): number {
  const at = way === 'cash' ? worker.lines : worker.lines.map((l) => ({ ...l, taxRateBps: rateByMethod(ratesOf(l), way) }));
  return worker.taxOf(at).includedTaxCents;
}

/**
 * An order's bill by each way of paying, worked out again from its lines and
 * its discount rows as they are now (0.7.45: Change payment on a paid order,
 * whose stored total is the bill as it was settled, not the bill in cash).
 * The same sums as recomputeOrderTotals — the one discount over the scope
 * frozen on its row, or several offers each over its own lines — on the
 * stored subtotal and discount, so an order that has not changed since it
 * was rung up reads exactly the bill Pay was shown. Writes nothing.
 */
export function orderBillQuote(db: AppDatabase, orderId: string): MethodQuote | null {
  const order = findOrder(db, orderId);
  if (!order) return null;
  const { lines, taxOf } = orderTaxWorker(db, order);
  const subtotal = order.subtotalCents;
  const discount = order.discountCents;
  const taxAt = (ls: RatedLine[]) => taxOf(ls).taxCents;
  const cashTax = subtotal > 0 ? taxAt(lines) : 0;
  const { digitalTotal, methodTotals } = billsByMethodOf(lines, subtotal, discount, taxAt);
  return {
    totalCents: subtotal - discount + cashTax,
    digitalTotalCents: digitalTotal,
    methodTotalsCents: methodTotals,
    netCents: subtotal - discount,
  };
}

/**
 * Does this order's bill depend on how it is paid: a card rate (0052) or a
 * way of paying with a rate of its own (0054)? Never a foodpanda order's.
 */
export function orderHasPaymentRates(order: Pick<Order, 'mode' | 'digitalTotalCents' | 'methodTotalsCents'>): boolean {
  if (order.mode === 'foodpanda') return false;
  return typeof order.digitalTotalCents === 'number' || Object.keys(order.methodTotalsCents ?? {}).length > 0;
}

/**
 * The bill as these legs settle it when the order's bill depends on how it
 * is paid (0052, 0054; pos-domain settleLegs): each part by card, a wallet or
 * a bank at that way's rates, the cash part at the cash rates. Null when it
 * does not, or the order is foodpanda's: the stored total stands and the
 * caller checks the legs against it as before 0052. Legs that do not fit are
 * refused in plain words.
 */
function cardRateSettlement(
  db: AppDatabase,
  order: Order,
  payments: ReadonlyArray<{ method: PaymentMethod; amountCents: number }>,
): SettledBill | null {
  if (!orderHasPaymentRates(order)) return null;
  const sum = payments.reduce((s, p) => s + p.amountCents, 0);
  const rated = payments.filter((p) => isRatedPaymentMethod(p.method));
  const digital = rated.reduce((s, p) => s + p.amountCents, 0);
  const fullQuote = {
    totalCents: order.totalCents,
    digitalTotalCents: order.digitalTotalCents ?? null,
    methodTotalsCents: order.methodTotalsCents ?? null,
    netCents: order.subtotalCents - order.discountCents,
  };
  // Cheese Cash (app) on the order (0058): that many rupees off whichever way the rest is paid
  // (pos-domain creditReducedQuote); the customer's legs settle the rest. No credit: the quote
  // itself, exactly as before.
  const credit = Math.min(appCreditOf(order), order.totalCents);
  const quote = creditReducedQuote(fullQuote, credit);
  const split = settleLegs(quote, payments);
  if (!split.ok) throw new Error(split.reason);
  const cash = sum - digital;
  if (cash !== split.cashDueCents) {
    const rs = (cents: number) => (cents / 100).toLocaleString('en-PK', { maximumFractionDigits: 2 });
    if (digital === 0) {
      throw new Error(
        credit > 0
          ? `Payments (Rs ${sum / 100}) must equal what is left to pay (Rs ${quote.totalCents / 100}: the total less ${APP_CREDIT_LABEL})`
          : `Payments (Rs ${sum / 100}) must equal the order total (Rs ${order.totalCents / 100})`,
      );
    }
    // The way paid other than cash, as the cashier reads it: "on the card", "by JazzCash".
    const ways = [...new Set(rated.map((p) => p.method))].filter(isRatedPaymentMethod);
    const one = ways.length === 1 ? ways[0]! : null;
    const on = one === null || one === 'card' ? 'on the card' : `by ${methodWords(one)}`;
    if (cash === 0) {
      throw new Error(
        `Rs ${rs(digital)} ${on} leaves Rs ${rs(split.cashDueCents)} to pay in cash` +
          (one ? ` (the bill by ${methodWords(one)} is Rs ${rs(billByMethod(quote, one))})` : ''),
      );
    }
    throw new Error(`With Rs ${rs(digital)} ${on} the cash part is Rs ${rs(split.cashDueCents)}, not Rs ${rs(cash)}`);
  }
  // The rest paid all one way at a rate of its own (all by card, say): the whole bill is that way's,
  // the credit taken off its price — so the stored bill, the receipt and the FBR invoice (every line
  // at that way's rate: digitalNetCents covers the whole net) agree. Any other mix: the credit counts
  // with the cash part, at the cash rates.
  const allOneWay = creditPaidOneWay(credit, payments, split);
  const creditLegs = allOneWay ? legsWithCredit(payments, credit) : payments;
  // The tax inside the tax-included lines (0057): each part's share of it at its way's rates. An order
  // with none (every order before 0057) works nothing out: 0, as stored.
  let included = { includedTaxCents: order.includedTaxCents ?? 0, digitalIncludedTaxCents: 0 };
  if ((order.includedTaxCents ?? 0) > 0) {
    const worker = orderTaxWorker(db, order);
    included = settledIncludedTax(fullQuote, creditLegs, allOneWay ? 0 : split.cashDueCents + credit, (way) => includedTaxAt(worker, way));
  }
  // The bill as settled: the customer's part plus the credit; its tax, over the whole net.
  const totalCents = split.totalCents + credit;
  const netCents = fullQuote.netCents;
  return {
    totalCents,
    taxCents: credit > 0 ? totalCents - netCents : split.taxCents,
    digitalNetCents: allOneWay ? netCents : split.digitalNetCents,
    digitalTaxCents: allOneWay ? totalCents - netCents : split.digitalTaxCents,
    ...included,
  };
}

/**
 * Writes the settled bill on the order (inside the caller's transaction) and
 * returns the order as it now reads. Nothing is written when the legs settle
 * it exactly as stored (an all-cash sale): the row stays byte for byte as it
 * was, as before 0052.
 */
function writeSettledTotals(db: AppDatabase, order: Order, settled: SettledBill, now: string): Order {
  if (
    settled.totalCents === order.totalCents &&
    settled.taxCents === order.taxCents &&
    settled.digitalNetCents === (order.digitalNetCents ?? 0) &&
    settled.digitalTaxCents === (order.digitalTaxCents ?? 0) &&
    settled.includedTaxCents === (order.includedTaxCents ?? 0) &&
    settled.digitalIncludedTaxCents === (order.digitalIncludedTaxCents ?? 0)
  ) {
    return order;
  }
  db.prepare(
    `UPDATE orders SET tax_cents = ?, total_cents = ?, digital_net_cents = ?, digital_tax_cents = ?,
                       included_tax_cents = ?, digital_included_tax_cents = ?,
                       updated_at = ?, version = version + 1
      WHERE id = ?`,
  ).run(
    settled.taxCents,
    settled.totalCents,
    settled.digitalNetCents,
    settled.digitalTaxCents,
    settled.includedTaxCents,
    settled.digitalIncludedTaxCents,
    now,
    order.id,
  );
  return {
    ...order,
    taxCents: settled.taxCents as Order['taxCents'],
    totalCents: settled.totalCents as Order['totalCents'],
    ...(settled.digitalNetCents ? { digitalNetCents: settled.digitalNetCents as Order['totalCents'] } : {}),
    ...(settled.digitalTaxCents ? { digitalTaxCents: settled.digitalTaxCents as Order['totalCents'] } : {}),
    ...(settled.includedTaxCents ? { includedTaxCents: settled.includedTaxCents as Order['taxCents'] } : {}),
    ...(settled.digitalIncludedTaxCents ? { digitalIncludedTaxCents: settled.digitalIncludedTaxCents as Order['taxCents'] } : {}),
  };
}

export function tenderOrder(
  db: AppDatabase,
  input: {
    orderId: string;
    payments: TenderInputItem[];
    foodpanda?: FoodpandaTenderCheck | null;
    /** Settings → Printers: which sales open the drawer (0052); absent = every sale. */
    drawerOpensOn?: DrawerOpensOn | null;
  },
  actor: Actor & { userId: string },
): OrderWithDrawer {
  let result!: OrderWithDrawer;
  const tx = db.transaction(() => {
    const order = findOrder(db, input.orderId);
    if (!order) throw new Error('Order not found');
    if (order.status !== 'open') throw new Error(`This order is ${said(order.status)} — it can't be paid again here`);

    // Snapshot the order again to pick up customer/address fields written by attachCustomer.
    const orderRow = db
      .prepare(`SELECT ${ORDER_SELECT} FROM orders WHERE id = ? AND deleted_at IS NULL`)
      .get(input.orderId) as OrderRow | undefined;
    const itemCount = (
      db.prepare(
        `SELECT COUNT(*) AS n FROM order_items WHERE order_id = ? AND deleted_at IS NULL`,
      ).get(input.orderId) as { n: number }
    ).n;

    // Defense in depth: world-standard POS rules — checked here in addition to the UI.
    const validation = validateOrderForTender({
      mode: order.mode,
      itemCount,
      subtotalCents: order.subtotalCents,
      tableId: order.tableId,
      customerName: orderRow?.customer_name_snapshot ?? null,
      customerPhone: orderRow?.customer_phone_snapshot ?? null,
      deliveryAddress: orderRow?.delivery_address_snapshot ?? null,
    });
    if (!validation.ok) {
      throw new Error(`Cannot tender: ${validation.missing.join('; ')}`);
    }

    // A fully discounted order (total 0) has nothing to collect: an empty
    // payments array is valid and inserts no payment rows (payments has a
    // CHECK (amount_cents != 0)). The order is still stamped paid below.
    // Cheese Cash (app) covering the whole bill (0058) leaves nothing to pay too: its own row settles it.
    const due = amountDueOf(order);
    const nothingToPay = due === 0 && input.payments.length === 0;
    // The bill as these legs settle it (0052): with a card rate on the order
    // the card part is taxed at it (pos-domain splitTender) and the legs must
    // fit that; without one the stored total stands, checked below as before.
    const settled = nothingToPay ? null : cardRateSettlement(db, order, input.payments);
    if (!nothingToPay && settled === null) {
      // The payments ARE the sale: they must add up to the bill exactly. More
      // than the bill was accepted (a Rs 5,000 card charge on a Rs 2,000 order
      // went into the books as Rs 5,000 of sales). Cash change lives in
      // tendered_cents, never in the amount. With Cheese Cash on the order:
      // the bill less it (the till writes the credit's own row below).
      const sum = input.payments.reduce((s, p) => s + p.amountCents, 0);
      if (sum !== due) {
        throw new Error(
          due !== order.totalCents
            ? `Payments (Rs ${sum / 100}) must equal what is left to pay (Rs ${due / 100}: the total less ${APP_CREDIT_LABEL})`
            : `Payments (Rs ${sum / 100}) must equal the order total (Rs ${order.totalCents / 100})`,
        );
      }
    }
    // Cash legs must satisfy tendered >= leg amount (UI enforces, server confirms).
    for (const p of input.payments) {
      if (p.amountCents <= 0) throw new Error('Payment amounts must be positive');
      assertMethodFitsOrder(order.mode, p.method);
      if (p.method === 'cash' && p.tenderedCents != null && p.tenderedCents < p.amountCents) {
        throw new Error('Cash tendered cannot be less than the cash amount');
      }
    }

    // The foodpanda deal exists only on foodpanda orders.
    if (order.mode !== 'foodpanda' && hasFoodpandaDeal(db, input.orderId)) {
      throw new Error('This order still has the foodpanda deal but is not a foodpanda order — make it foodpanda again, or take the deal off');
    }
    // …and the owner's automatic offers only on counter orders: never a website or foodpanda order.
    if (!offerCanApplyTo(order) && hasAutomaticOffer(db, input.orderId)) {
      throw new Error("This order has one of the shop's automatic offers, but offers are for counter orders only — take it off");
    }
    // foodpanda's order number (on the payment) and the tablet's total, as the owner's checks ask.
    let payments = input.payments;
    let tabletTotalCents: number | null = null;
    if (order.mode === 'foodpanda') {
      const checks = readShopSetting(db, 'foodpanda.checks').value;
      payments = input.payments.map((p) => ({ ...p, referenceNo: foodpandaOrderCode(p.referenceNo) }));
      const code = payments.find((p) => p.method === 'foodpanda')?.referenceNo ?? null;
      if (checks.orderCode === 'required' && payments.length > 0 && code === null) {
        throw new Error("Type foodpanda's order number — the owner has made it required");
      }
      const typed = input.foodpanda?.tabletTotalCents;
      tabletTotalCents = typeof typed === 'number' && Number.isInteger(typed) && typed >= 0 ? typed : null;
      if (checks.tabletTotal === 'required' && tabletTotalCents === null) {
        throw new Error('Type the total on the foodpanda tablet — the owner has made it required');
      }
    }

    const now = nowIso();
    const shiftId = payments.length > 0 || appCreditOf(order) > 0 ? shiftForPayment(db, actor.deviceId) : null;
    // The Cheese Cash's own row first (0058): with the customer's, the payments add up to the bill.
    payAppCredit(db, order, now, actor, shiftId);
    for (const p of payments) {
      const pid = uuidv7();
      db.prepare(
        `INSERT INTO payments
           (id, order_id, method, amount_cents, tendered_cents, reference_no,
            received_by_user_id, paid_at, created_at, updated_at, device_id, version, shift_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      ).run(
        pid,
        input.orderId,
        p.method,
        p.amountCents,
        p.tenderedCents ?? null,
        p.referenceNo ?? null,
        actor.userId,
        now,
        now,
        now,
        actor.deviceId,
        shiftId,
      );
      enqueuePaymentSyncAndAudit(db, {
        entityType: 'payments',
        entityId: pid,
        op: 'upsert',
        payload: { id: pid, orderId: input.orderId, ...p, paidAt: now, receivedByUserId: actor.userId },
      }, actor.userId);
    }

    // Paying is not the end of the order's life: the kitchen still has to
    // cook it and someone has to hand it over. A prepaid order therefore goes
    // to the Live Orders board as `sent_to_kitchen` with `paid_at` set, and
    // only becomes `paid` (terminal) when it is marked picked up / delivered.
    // `paid` straight from tender used to make prepaid deliveries vanish from
    // the board with no way to assign a rider.
    const nextStatus: OrderStatus = 'sent_to_kitchen';
    // The bill as settled (0052): the card part's tax at the card rate,
    // written before the order is stamped paid so its images carry it.
    const settledOrder = settled ? writeSettledTotals(db, order, settled, now) : order;
    // Paid and sent in one step (Pay now, foodpanda's pay-and-send): sent now
    // too (0048), stamped once like Send to kitchen.
    db.prepare(
      `UPDATE orders SET status = ?, paid_at = ?, sent_at = COALESCE(sent_at, ?), updated_at = ?, version = version + 1
        WHERE id = ?`,
    ).run(nextStatus, now, now, now, input.orderId);

    const finalized = { ...settledOrder, status: nextStatus, paidAt: now, sentAt: order.sentAt ?? now };
    enqueueSync(db, {
      entityType: 'orders',
      entityId: input.orderId,
      op: 'upsert',
      payload: finalized,
    });
    writeAudit(db, {
      entityType: 'orders',
      entityId: input.orderId,
      action: 'tender',
      actorUserId: actor.userId,
      before: order,
      after: finalized,
    });

    // A foodpanda order's economics, frozen now: next month's terms never rewrite it.
    if (order.mode === 'foodpanda') writeFoodpandaTerms(db, order, tabletTotalCents, actor);

    // Cash in the drawer: its open on record with the sale (the cash part); a
    // card sale's when the till opens on every sale (0052). foodpanda pays
    // foodpanda, never the drawer: no cash leg, no row, no pulse.
    const drawerOpenId = recordCashSale(db, input.orderId, payments, actor, input.drawerOpensOn);
    result = { ...finalized, drawerOpenId };
  });
  tx();
  log.info('Order tendered', { id: input.orderId, total: result.totalCents });
  return result;
}

/** The order's discount (its newest live row) is a Free order (pos-domain freeOrderRule). */
export function hasFreeOrder(db: AppDatabase, orderId: string): boolean {
  const row = db
    .prepare(`SELECT rule_json FROM order_discounts WHERE order_id = ? AND deleted_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 1`)
    .get(orderId) as { rule_json: string | null } | undefined;
  return !!row && isFreeOrderRule(row.rule_json);
}

/**
 * A Free order the kitchen already has (made free in an Edit order, v0.7.36):
 * there is nothing to collect, so it is paid now — Rs 0, no payment rows, no
 * drawer — as Pay's "Nothing to pay — complete order" does for a cart. From
 * then on it is a prepaid order: Send out pays an outside rider his delivery
 * charge from the drawer, and the hand-over takes no money. Refused unless
 * it is still unpaid, sent, Rs 0 and carries a Free order. Inside the
 * caller's transaction (a savepoint); one sync row and audit 'tender'
 * (freeOrder: true). The caller queues the FBR invoice after the commit, as
 * Pay does.
 */
export function completeFreeOrder(db: AppDatabase, orderId: string, actor: Actor & { userId: string }): Order {
  let result!: Order;
  db.transaction(() => {
    const order = findOrder(db, orderId);
    if (!order) throw new Error('Order not found');
    if (order.paidAt !== null) throw new Error('Order is already paid');
    if (order.status === 'open' || !EDITABLE_AFTER_SEND.includes(order.status)) {
      throw new Error(`This order is ${said(order.status)} — it can't be completed here`);
    }
    if (order.totalCents !== 0 || !hasFreeOrder(db, orderId)) throw new Error('Only a Free order with nothing to pay is completed this way');
    // Cheese Cash (app) is never on a Rs 0 bill (assertCoversAppCredit); held to here too.
    if (appCreditOf(order) > 0) throw new Error(appCreditAboveBill(appCreditOf(order), order.totalCents));
    const now = nowIso();
    const upd = db
      .prepare(`UPDATE orders SET paid_at = ?, updated_at = ?, version = version + 1 WHERE id = ? AND paid_at IS NULL AND deleted_at IS NULL`)
      .run(now, now, orderId);
    if (upd.changes === 0) throw new Error('Order changed state before this action could complete. Refresh and try again.');
    const after = findOrder(db, orderId)!;
    enqueueSync(db, { entityType: 'orders', entityId: orderId, op: 'upsert', payload: after });
    writeAudit(db, { entityType: 'orders', entityId: orderId, action: 'tender', actorUserId: actor.userId, before: order, after: { ...after, freeOrder: true } });
    result = after;
  })();
  return result;
}

/** The kitchen's states a Free order made in an edit is completed from (pos-domain EDITABLE_STATUSES). */
const EDITABLE_AFTER_SEND: OrderStatus[] = ['sent_to_kitchen', 'preparing', 'ready'];

/** foodpanda's order number as typed: trimmed, no leading '#', at most FOODPANDA_ORDER_CODE_MAX letters; empty = null. */
export function foodpandaOrderCode(raw: string | null | undefined): string | null {
  const t = (raw ?? '').replace(/\s+/g, ' ').trim().replace(/^#\s*/, '').slice(0, FOODPANDA_ORDER_CODE_MAX).trim();
  return t === '' ? null : t;
}

/** The one channel-terms row of an order: the same id on both tills. */
export function orderChannelTermsId(orderId: string): string {
  return uuidv5(`order_channel_terms:${orderId}`, COC_ID_NAMESPACE);
}

/**
 * A foodpanda order's economics at payment (order_channel_terms, migration
 * 0040), in the tender's transaction: the deal as frozen on the order, the
 * shop's part and foodpanda's, the fees in force now and what they come to
 * (pos-domain foodpandaTerms, at foodpanda's prices when its menu is dearer:
 * the uplift in force is kept too, and foodpanda's % of the total, 0041),
 * what foodpanda should pay, and the tablet's total with its difference from
 * the one expected. Reports read it back through foodpandaOrderMoney.
 * Insert-only (a second tender of the same order never happens; the row is
 * never rewritten), and it never bumps orders.version.
 */
function writeFoodpandaTerms(db: AppDatabase, order: Order, tabletTotalCents: number | null, actor: Actor & { userId: string }): void {
  const id = orderChannelTermsId(order.id);
  if (db.prepare(`SELECT 1 AS x FROM order_channel_terms WHERE id = ?`).get(id) !== undefined) return;
  const dealRow = db
    .prepare(
      `SELECT discount_type, value, rule_json FROM order_discounts
        WHERE order_id = ? AND source = 'foodpanda' AND deleted_at IS NULL
        ORDER BY created_at DESC LIMIT 1`,
    )
    .get(order.id) as { discount_type: 'percent' | 'flat'; value: number; rule_json: string | null } | undefined;
  const rule = parseFoodpandaDealRule(dealRow?.rule_json);
  // On what the deal was worked: the food, when its frozen rule left the
  // delivery charge alone — read against the stored bill (an older till
  // re-works it over every line: pos-domain storedDiscountAlsoOffDeliveryCharge,
  // by the deal's own terms first, then the tax).
  // The value deals always count: the deal matches the tablet, which covers them.
  const lines = discountLinesOf(db, order.id);
  const share =
    rule && dealRow
      ? dealAmount(
          rule,
          discountBaseCents(lines, {
            alsoOffDeliveryCharge: storedDiscountAlsoOffDeliveryCharge(
              rule.alsoOffDeliveryCharge !== false,
              lines,
              order.discountCents,
              order.taxCents,
              { discountType: dealRow.discount_type, value: dealRow.value, source: 'foodpanda', ruleJson: dealRow.rule_json },
            ),
            skipsNoDiscountLines: false,
          }),
        )
      : null;
  const fees = readShopSetting(db, 'foodpanda.fees');
  const t = foodpandaTerms(
    { subtotalCents: order.subtotalCents, shopDiscountCents: order.discountCents, totalCents: order.totalCents },
    fees.value,
  );
  const now = nowIso();
  const terms = {
    id,
    orderId: order.id,
    channel: 'foodpanda',
    dealLabel: rule?.label ?? null,
    dealBps: rule ? rule.dealPercent * 100 : null,
    shopBps: rule ? rule.shopPercent * 100 : null,
    shopDiscountCents: order.discountCents as number,
    platformFundedCents: share?.platformCents ?? 0,
    commissionBps: fees.value.commissionBps,
    commissionBase: fees.value.base,
    commissionConfirmed: fees.value.confirmed,
    commissionCents: t.commissionCents,
    fixedFeeCents: t.fixedFeeCents,
    commissionTaxCents: t.commissionTaxCents,
    paymentFeeCents: t.paymentFeeCents,
    upliftBps: fees.value.upliftBps,
    expectedPayoutCents: t.expectedPayoutCents,
    tabletTotalCents,
    // Against what the tablet should show: the till's total at foodpanda's prices (Settings → foodpanda).
    tabletDiffCents: tabletTotalCents === null ? null : tabletTotalCents - t.expectedTabletCents,
    settingsAt: fees.savedAt,
  };
  db.prepare(
    `INSERT INTO order_channel_terms
       (id, order_id, channel, deal_label, deal_bps, shop_bps, shop_discount_cents, platform_funded_cents,
        commission_bps, commission_base, commission_confirmed, commission_cents, fixed_fee_cents,
        commission_tax_cents, payment_fee_cents, uplift_bps, expected_payout_cents, tablet_total_cents,
        tablet_diff_cents, settings_at, created_at, updated_at, device_id, version)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
  ).run(
    terms.id,
    terms.orderId,
    terms.channel,
    terms.dealLabel,
    terms.dealBps,
    terms.shopBps,
    terms.shopDiscountCents,
    terms.platformFundedCents,
    terms.commissionBps,
    terms.commissionBase,
    terms.commissionConfirmed ? 1 : 0,
    terms.commissionCents,
    terms.fixedFeeCents,
    terms.commissionTaxCents,
    terms.paymentFeeCents,
    terms.upliftBps,
    terms.expectedPayoutCents,
    terms.tabletTotalCents,
    terms.tabletDiffCents,
    terms.settingsAt,
    now,
    now,
    actor.deviceId,
  );
  enqueueSync(db, { entityType: 'order_channel_terms', entityId: id, op: 'upsert', payload: terms });
  writeAudit(db, {
    entityType: 'order_channel_terms',
    entityId: id,
    action: 'create',
    actorUserId: actor.userId,
    before: null,
    after: terms,
  });
}

// -----------------------------------------------------------------------------
// Void
// -----------------------------------------------------------------------------

/** What a cancel or refund did: the order after it, and to its stock. */
export interface OrderCloseResult {
  order: Order;
  /** Null when the order held no stock here (or a part refund left money on it). */
  stock: StockSettlement | null;
  /** The status it had just before (the kitchen gets a CANCELLED slip while it was cooking). */
  statusBefore: OrderStatus;
  /**
   * The drawer_opens row (0042) for cash handed back by THIS refund, or paid
   * to an outside rider for a wasted trip by THIS cancel, written in the same
   * transaction; null when no cash moved (a card refund, a cancel of an
   * unpaid order with no trip paid).
   */
  drawerOpenId: string | null;
}

/** The dialog showed one status; the order has moved on since (the kitchen tapped a button). */
function checkExpectedStatus(order: Order, expected: OrderStatus | undefined): void {
  if (expected !== undefined && order.status !== expected) {
    throw new Error(`This order is now ${said(order.status)} — close this and check again`);
  }
}

/** A cancel of an outside rider's trip that does not say whether he is paid for it (the words the screens show). */
export const TRIP_ANSWER_NEEDED = 'Say whether the rider is paid for the trip';
/** "Pay the rider for the trip" on a cancel that has no trip to pay (one of the shop's own riders, nothing kept, not out, paid already). */
export const NO_TRIP_TO_PAY = 'Nothing to pay the rider for on this order';
/** A trip paid from the drawer with no shift open on this till. */
export const NO_SHIFT_FOR_TRIP = 'No shift is open on this till — open a shift to pay the rider for the trip';

export interface VoidOrderInput extends OrderStockAnswer {
  orderId: string;
  reason: string;
  approverUserId: string;
  /**
   * A wasted trip (the owner, 2 Oct 2026: "pay the rider's fee if they
   * went"): whether the outside rider who took this order out is paid what
   * he keeps for the trip. Required when one is due (tripDue); true anywhere
   * else is refused.
   */
  payRiderForTrip?: boolean;
}

/**
 * Cancel an order nothing has been paid on (validateVoid). Its stock is put
 * back or booked as waste per "Was the food made?".
 *
 * A wasted trip: an order sent out with an outside rider (rider_keeps_cents
 * frozen at Send out, above 0), still out for delivery, with no payout to
 * him for it yet, is cancelled or refused at the door. The cancel must say
 * whether he is paid for the trip (TRIP_ANSWER_NEEDED otherwise). Yes, while
 * a shift is open on this till (NO_SHIFT_FOR_TRIP otherwise, nothing
 * written): in this same transaction, one payout of what he keeps linked to
 * the order (recordDeliveryChargeToRider, why 'trip') and the drawer's one
 * 'payout' row for it, with the manager who allowed the cancel when that is
 * not the person at the till; the caller opens the drawer after the commit.
 * Yes on any other order is refused (NO_TRIP_TO_PAY). A paid order is never
 * cancelled (refund it: a payout made when he settled stays his), so a trip
 * payout never meets a kept one on this till. rider_keeps_cents stays as it
 * was frozen; the 'void' audit after-image says what the trip cost
 * (tripPaidCents, 0 when nothing was paid).
 */
export function voidOrder(
  db: AppDatabase,
  input: VoidOrderInput,
  actor: Actor & { userId: string },
): OrderCloseResult {
  let result!: OrderCloseResult;
  const tx = db.transaction(() => {
    const order = findOrder(db, input.orderId);
    if (!order) throw new Error('Order not found');
    checkExpectedStatus(order, input.expectStatus);

    const v = validateVoid({ status: order.status, paidAt: order.paidAt, reason: input.reason });
    if (!v.ok) throw new Error(v.missing.join('; '));

    // The wasted trip, decided before anything is written.
    const keep = typeof order.riderKeepsCents === 'number' ? (order.riderKeepsCents as number) : 0;
    const tripDue =
      isOutsideRiderOrder(order) && order.status === 'out_for_delivery' && keep > 0 && liveRiderPayout(db, order.id) === null;
    if (tripDue && input.payRiderForTrip === undefined) throw new Error(TRIP_ANSWER_NEEDED);
    if (input.payRiderForTrip === true && !tripDue) throw new Error(NO_TRIP_TO_PAY);
    const payTrip = tripDue && input.payRiderForTrip === true;
    if (payTrip && getCurrentShift(db, actor.deviceId) === null) throw new Error(NO_SHIFT_FOR_TRIP);

    const now = nowIso();
    db.prepare(
      `UPDATE orders SET status = 'void', voided_at = ?, voided_by = ?, void_reason = ?,
                          updated_at = ?, version = version + 1
        WHERE id = ?`,
    ).run(now, input.approverUserId, input.reason, now, input.orderId);

    // Stock left when the kitchen got the order. Whatever it still holds is
    // put back or booked as waste, per "Was the food made?" — at any status
    // (order-stock-repo.ts). A refusal there (no answer; "not made" for food
    // that left the shop) rolls the whole cancel back.
    const stock = settleOrderStock(
      db,
      {
        orderId: input.orderId,
        how: 'cancelled',
        statusBefore: order.status,
        approverUserId: input.approverUserId,
        ...(input.foodMade !== undefined ? { foodMade: input.foodMade } : {}),
        ...(input.putBack !== undefined ? { putBack: input.putBack } : {}),
      },
      actor,
    );

    // The trip, when he is paid for it: his payout (cash_movements.order_id,
    // audited 'delivery_charge_to_rider' why 'trip') and the drawer's one row,
    // −what he keeps, with the payout's own reason ('Trip paid to the outside
    // rider — Order #0042 cancelled').
    let drawerOpenId: string | null = null;
    if (payTrip) {
      const approvedByUserId = input.approverUserId === actor.userId ? null : input.approverUserId;
      const payoutId = recordDeliveryChargeToRider(
        db,
        { orderId: order.id, orderNumber: order.orderNumber, amountCents: keep, why: 'trip', approvedByUserId },
        actor,
      );
      drawerOpenId = recordDrawerOpen(
        db,
        {
          kind: 'payout',
          reason: findCashMovement(db, payoutId)?.reason ?? null,
          orderId: order.id,
          cashMovementId: payoutId,
          amountCents: -keep,
          approvedByUserId,
        },
        actor,
      ).id;
    }

    const voided = {
      ...order,
      status: 'void' as OrderStatus,
      voidedAt: now,
      voidedBy: input.approverUserId as Order['voidedBy'],
      voidReason: input.reason,
    };
    enqueueSync(db, {
      entityType: 'orders',
      entityId: input.orderId,
      op: 'upsert',
      payload: voided,
    });
    writeAudit(db, {
      entityType: 'orders',
      entityId: input.orderId,
      action: 'void',
      actorUserId: actor.userId,
      before: order,
      after: { ...voided, tripPaidCents: payTrip ? keep : 0 },
    });
    // Nothing was paid on a cancelled order: no cash comes in. The drawer
    // opens only to pay the rider for a wasted trip.
    result = { order: voided, stock, statusBefore: order.status, drawerOpenId };
  });
  tx();
  return result;
}

// -----------------------------------------------------------------------------
// Refund (full or partial)
// -----------------------------------------------------------------------------

/**
 * Refund a paid order. Supports two modes:
 *   1. Full refund (no `amountCents` given) — inserts one negative payment
 *      per original positive payment so the books mirror perfectly (or, after
 *      an earlier part refund, one refund of what is left). Status moves to
 *      'refunded'.
 *   2. Partial refund (`amountCents` provided) — inserts a single negative
 *      payment with the supplied method (or the dominant payment method on
 *      the order if not specified). The status is left as it is (an order
 *      still in the kitchen stays there; a closed one stays paid) until the
 *      refunds add up to everything paid, when it flips to 'refunded'.
 *
 * Partial-refund accumulation is computed from the payments ledger, so
 * multiple partials add up correctly. Refund amount can't exceed the
 * remaining refundable balance.
 *
 * Stock: money only, until the order is refunded in full. Then whatever it
 * still holds is put back or booked as waste, per "Was the food made?"
 * (order-stock-repo.ts) — a part refund can't say which item it was for.
 */
export function refundOrder(
  db: AppDatabase,
  input: {
    orderId: string;
    reason: string;
    approverUserId: string;
    amountCents?: number;
    method?: PaymentMethod;
  } & OrderStockAnswer,
  actor: Actor & { userId: string },
): OrderCloseResult {
  let result!: OrderCloseResult;
  // Cash handed back by THIS refund opens the drawer: its row, with who
  // pressed Refund and the manager who allowed it (null when they are the
  // same person), amount negative (cash out). Null when no cash went back.
  const cashBack = (rows: ReadonlyArray<{ method: PaymentMethod; amountCents: number }>): string | null => {
    const cash = rows.filter((r) => r.method === 'cash').reduce((n, r) => n + r.amountCents, 0);
    if (cash <= 0) return null;
    return recordDrawerOpen(
      db,
      {
        kind: 'refund',
        orderId: input.orderId,
        amountCents: -cash,
        approvedByUserId: input.approverUserId === actor.userId ? null : input.approverUserId,
      },
      actor,
    ).id;
  };
  const settle = (statusBefore: OrderStatus): StockSettlement | null =>
    settleOrderStock(
      db,
      {
        orderId: input.orderId,
        how: 'refunded',
        statusBefore,
        approverUserId: input.approverUserId,
        ...(input.foodMade !== undefined ? { foodMade: input.foodMade } : {}),
        ...(input.putBack !== undefined ? { putBack: input.putBack } : {}),
      },
      actor,
    );
  const tx = db.transaction(() => {
    const order = findOrder(db, input.orderId);
    if (!order) throw new Error('Order not found');
    checkExpectedStatus(order, input.expectStatus);
    if (order.status === 'refunded') throw new Error('Order already fully refunded');
    if (order.status === 'void') throw new Error('Cannot refund a voided order');
    if (order.paidAt === null) {
      throw new Error(`Nothing has been paid on this order yet (it is ${said(order.status)}) — cancel it instead`);
    }
    if (!input.reason.trim()) throw new Error('Refund reason is required');
    // A method the refund screen chose must fit the order: foodpanda's money
    // goes back through foodpanda, never out of the drawer (so no drawer row
    // and no pulse), and no other order's through foodpanda. The screen offers
    // only that; the main process holds to it. Left to itself the refund
    // reverses what was paid, in the way it was paid.
    if (input.method !== undefined) assertMethodFitsOrder(order.mode, input.method, 'refund');
    // This refund settles a refused item still owed (Delivered + Pay with "Customer refused an
    // item"): its audit row says so. What clears it is the refund row itself (refusedItemOf).
    const settlesRefusedItem = refusedItemOf(db, order)?.refundAt === null;

    const now = nowIso();
    const shiftId = shiftForPayment(db, actor.deviceId);
    const payments = db
      .prepare(
        `SELECT id, method, amount_cents FROM payments
          WHERE order_id = ? AND deleted_at IS NULL`,
      )
      .all(input.orderId) as Array<{
      id: string;
      method: PaymentMethod;
      amount_cents: number;
    }>;
    // Cheese Cash (app) (0058) is not money the customer handed over: a refund hands back
    // the money only, and the credit is reversed (its own negative row, no drawer) once the
    // order is refunded in full — the website then gives the Cheese Cash back to the app.
    const creditRows = payments.filter((p) => isAppCreditMethod(p.method));
    const creditLeftCents = creditRows.reduce((s, p) => s + p.amount_cents, 0);
    const creditRow = creditRows.find((p) => p.amount_cents > 0) ?? null;
    const moneyRows = payments.filter((p) => !isAppCreditMethod(p.method));
    const positivePayments = moneyRows.filter((p) => p.amount_cents > 0);
    if (positivePayments.length === 0 && creditLeftCents <= 0) {
      throw new Error('No positive payments to refund against');
    }
    // Net amount paid so far (positive - already-refunded): the money, without the credit.
    const netPaidCents = moneyRows.reduce((s, p) => s + p.amount_cents, 0);
    if (netPaidCents <= 0 && creditLeftCents <= 0) {
      throw new Error('Order has no refundable balance left');
    }
    // The credit's reversal, when the order ends refunded: one negative 'app_credit' row.
    const creditBack = (): Array<{ method: PaymentMethod; amountCents: number; ref: string }> =>
      creditLeftCents > 0
        ? [{ method: APP_CREDIT_METHOD as PaymentMethod, amountCents: creditLeftCents, ref: creditRow ? `refund-of:${creditRow.id}` : 'refund-of:app-credit' }]
        : [];
    const insertRefundRow = (p: { method: PaymentMethod; amountCents: number; ref: string }) => {
      const refundId = uuidv7();
      db.prepare(
        `INSERT INTO payments
           (id, order_id, method, amount_cents, tendered_cents, reference_no,
            received_by_user_id, paid_at, created_at, updated_at, device_id, version, shift_id)
         VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, 1, ?)`,
      ).run(refundId, input.orderId, p.method, -p.amountCents, p.ref, input.approverUserId, now, now, now, actor.deviceId, shiftId);
      enqueuePaymentSyncAndAudit(db, {
        entityType: 'payments',
        entityId: refundId,
        op: 'upsert',
        payload: {
          id: refundId,
          orderId: input.orderId,
          method: p.method,
          amountCents: -p.amountCents,
          referenceNo: p.ref,
          receivedByUserId: input.approverUserId,
          paidAt: now,
        },
      }, actor.userId);
    };

    // ---- PARTIAL REFUND PATH ----------------------------------------
    if (input.amountCents !== undefined) {
      const requested = Math.round(input.amountCents);
      if (requested <= 0) throw new Error('Refund amount must be positive');
      if (netPaidCents <= 0) {
        throw new Error(`The customer paid nothing but ${APP_CREDIT_LABEL} on this order — refund it in full to give the Cheese Cash back`);
      }
      if (requested > netPaidCents) {
        throw new Error(
          `Refund (Rs ${requested / 100}) exceeds remaining balance (Rs ${
            netPaidCents / 100
          })` + (creditLeftCents > 0 ? ` — the ${APP_CREDIT_LABEL} goes back to the app, not in cash` : ''),
        );
      }
      // Pick the method: caller's, else the largest positive payment's.
      const dominant = positivePayments
        .slice()
        .sort((a, b) => b.amount_cents - a.amount_cents)[0]!;
      const method: PaymentMethod = input.method ?? dominant.method;
      const refundId = uuidv7();
      db.prepare(
        `INSERT INTO payments
           (id, order_id, method, amount_cents, tendered_cents, reference_no,
            received_by_user_id, paid_at, created_at, updated_at, device_id, version, shift_id)
         VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, 1, ?)`,
      ).run(
        refundId,
        input.orderId,
        method,
        -requested,
        `partial-refund: ${input.reason.trim()}`,
        input.approverUserId,
        now,
        now,
        now,
        actor.deviceId,
        shiftId,
      );
      enqueuePaymentSyncAndAudit(db, {
        entityType: 'payments',
        entityId: refundId,
        op: 'upsert',
        payload: {
          id: refundId,
          orderId: input.orderId,
          method,
          amountCents: -requested,
          referenceNo: `partial-refund: ${input.reason.trim()}`,
          receivedByUserId: input.approverUserId,
          paidAt: now,
        },
      }, actor.userId);

      // Status flips to 'refunded' only when cumulative refunds hit total
      // (the money: the Cheese Cash on it is then reversed too, 0058).
      const remaining = netPaidCents - requested;
      const fullyRefunded = remaining === 0;
      if (fullyRefunded) for (const c of creditBack()) insertRefundRow(c);
      const statusUpdate = fullyRefunded
        ? `, status = 'refunded', voided_at = ?, voided_by = ?, void_reason = ?`
        : '';
      const statusParams = fullyRefunded
        ? [now, input.approverUserId, input.reason.trim()]
        : [];
      db.prepare(
        `UPDATE orders SET updated_at = ?, version = version + 1${statusUpdate}
          WHERE id = ?`,
      ).run(now, ...statusParams, input.orderId);
      // The last of the money back: the order ends, and so does its hold on stock.
      const stock = fullyRefunded ? settle(order.status) : null;

      const after = findOrder(db, input.orderId)!;
      enqueueSync(db, {
        entityType: 'orders',
        entityId: input.orderId,
        op: 'upsert',
        payload: after,
      });
      writeAudit(db, {
        entityType: 'orders',
        entityId: input.orderId,
        action: fullyRefunded ? 'refund_partial_final' : 'refund_partial',
        actorUserId: actor.userId,
        before: order,
        after: settlesRefusedItem ? { ...after, refusedItemRefund: true } : after,
      });
      const drawerOpenId = cashBack([{ method, amountCents: requested }]);
      result = { order: after, stock, statusBefore: order.status, drawerOpenId };
      return;
    }

    // ---- FULL REFUND PATH ----------------------------------------------
    // After a partial refund only the rest is still paid. Reversing every
    // original payment again paid out more than the customer ever paid
    // (Rs 1,000 order, Rs 300 back, then "full refund" wrote −Rs 1,000:
    // Rs 1,300 in all — audit 2026-09-25). So: one refund of what is left.
    const positiveTotal = positivePayments.reduce((s, p) => s + p.amount_cents, 0);
    const alreadyRefunded = positiveTotal !== netPaidCents;
    const dominantMethod = positivePayments
      .slice()
      .sort((a, b) => b.amount_cents - a.amount_cents)[0]?.method;
    const moneyBack: Array<{ method: PaymentMethod; amountCents: number; ref: string }> = alreadyRefunded
      ? netPaidCents > 0 && (input.method ?? dominantMethod)
        ? [{ method: (input.method ?? dominantMethod)!, amountCents: netPaidCents, ref: `refund-rest: ${input.reason.trim()}` }]
        : []
      : positivePayments.map((p) => ({ method: p.method, amountCents: p.amount_cents, ref: `refund-of:${p.id}` }));
    // The money back in its own ways, then the Cheese Cash (app) reversed (0058; no drawer).
    const reversals = [...moneyBack, ...creditBack()];
    for (const p of reversals) insertRefundRow(p);

    db.prepare(
      `UPDATE orders SET status = 'refunded', voided_at = ?, voided_by = ?, void_reason = ?,
                          updated_at = ?, version = version + 1
        WHERE id = ?`,
    ).run(now, input.approverUserId, input.reason.trim(), now, input.orderId);
    // Refunded in full: whatever it still holds is put back or wasted.
    const stock = settle(order.status);

    const after = findOrder(db, input.orderId)!;
    enqueueSync(db, {
      entityType: 'orders',
      entityId: input.orderId,
      op: 'upsert',
      payload: after,
    });
    writeAudit(db, {
      entityType: 'orders',
      entityId: input.orderId,
      action: 'refund',
      actorUserId: actor.userId,
      before: order,
      after: settlesRefusedItem ? { ...after, refusedItemRefund: true } : after,
    });
    const drawerOpenId = cashBack(reversals);
    result = { order: after, stock, statusBefore: order.status, drawerOpenId };
  });
  tx();
  log.info('Order refunded', { id: input.orderId });
  return result;
}

// -----------------------------------------------------------------------------
// Snapshot (for receipt + reports)
// -----------------------------------------------------------------------------

/**
 * One order in full. A deleted order is not found — unless `includeDeleted`
 * (the owner's list of deleted test orders, the kitchen's CANCELLED slip for
 * one, the audit's before-image): then its delete columns are on the order and
 * its deleted payments are in, each marked with its deletedAt.
 */
/**
 * A deal line's contents for the kitchen (OrderSnapshot items' dealContents): the menu item's
 * description, when the item is in a never-discounted category (Value Deals, Buy 1 Get 1 Deals)
 * and has one. The burger deals ask only for the drink, so their ticket said "Classic Crispy Deal
 * + Cola" and the kitchen had to know the rest.
 */
function dealContentsOf(r: { category_name: string | null; category_no_discount: unknown; menu_description: string | null }): {
  dealContents?: string;
} {
  const words = r.menu_description?.trim();
  if (!words || !isDealLine(r)) return {};
  return { dealContents: words };
}

/** A line of a deal category (never discounted: Value Deals, Buy 1 Get 1 Deals). */
function isDealLine(r: { category_name: string | null; category_no_discount: unknown }): boolean {
  if (r.category_name === null) return false;
  return categoryNeverDiscounted({ name: r.category_name, noDiscount: noDiscountOf(r.category_no_discount) });
}

export function getOrderSnapshot(
  db: AppDatabase,
  orderId: string,
  opts: { includeDeleted?: boolean } = {},
): OrderSnapshot | null {
  const withDeleted = opts.includeDeleted === true;
  const orderRow = db
    .prepare(`SELECT ${ORDER_SELECT} FROM orders WHERE id = ?${withDeleted ? '' : ' AND deleted_at IS NULL'}`)
    .get(orderId) as OrderRow | undefined;
  if (!orderRow) return null;

  const order = rowToOrder(orderRow);

  const itemRows = db
    .prepare(
      `SELECT oi.id, oi.order_id, oi.menu_item_id, oi.menu_item_name, oi.combo_id,
              oi.parent_order_item_id, oi.quantity, oi.unit_price_cents, oi.line_total_cents,
              oi.tax_category_id, oi.tax_rate_bps_snapshot, oi.digital_rate_bps_snapshot, oi.method_rates_snapshot_json, oi.prep_station_snapshot,
              oi.notes, oi.kitchen_status, oi.no_discount, oi.tax_included, oi.created_at, oi.updated_at, oi.device_id, oi.version,
              c.name AS category_name, c.no_discount AS category_no_discount, mi.description AS menu_description
         FROM order_items oi
    LEFT JOIN menu_items mi ON mi.id = oi.menu_item_id
    LEFT JOIN categories c ON c.id = mi.category_id
        WHERE oi.order_id = ? AND oi.deleted_at IS NULL
        ORDER BY oi.created_at, oi.id`,
    )
    .all(orderId) as Array<{
    id: string;
    menu_item_id: string | null;
    menu_item_name: string;
    combo_id: string | null;
    parent_order_item_id: string | null;
    quantity: number;
    unit_price_cents: number;
    line_total_cents: number;
    tax_category_id: string;
    tax_rate_bps_snapshot: number | null;
    digital_rate_bps_snapshot: number | null;
    method_rates_snapshot_json: string | null;
    prep_station_snapshot: PrepStation;
    notes: string | null;
    kitchen_status: OrderItem['kitchenStatus'];
    no_discount: number;
    tax_included: number;
    category_name: string | null;
    category_no_discount: unknown;
    menu_description: string | null;
  }>;

  // Fetch modifiers for all items in one query, each line's in the order they
  // were asked (sort_order, written by addOrderItem / updateOrderItemOptions).
  // Rows from before 0031 all carry 0: they keep the order they were written in.
  const modRows = itemRows.length
    ? (db
        .prepare(
          `SELECT id, order_item_id, modifier_id, modifier_name, price_delta_cents
             FROM order_item_modifiers
            WHERE order_item_id IN (${itemRows.map(() => '?').join(',')}) AND deleted_at IS NULL
            ORDER BY order_item_id, sort_order, created_at, id`,
        )
        .all(...itemRows.map((r) => r.id)) as Array<{
        id: string;
        order_item_id: string;
        modifier_id: string | null;
        modifier_name: string;
        price_delta_cents: number;
      }>)
    : [];

  // A deal's fixed parts (a "Comes with" group: required, every option already picked, all needed — shared-types
  // isFixedChoiceGroup; v0.7.57), as the group stands now: the kitchen ticket lists them after what was picked.
  const modIds = [...new Set(modRows.map((m) => m.modifier_id).filter((id): id is string => !!id))];
  const fixedMods = new Set(
    modIds.length
      ? (
          db
            .prepare(
              `SELECT m.id FROM modifiers m JOIN modifier_groups g ON g.id = m.modifier_group_id
                WHERE m.id IN (${modIds.map(() => '?').join(',')}) AND g.is_required = 1
                  AND g.min_select >= (SELECT COUNT(*) FROM modifiers x WHERE x.modifier_group_id = g.id AND x.deleted_at IS NULL)
                  AND NOT EXISTS (SELECT 1 FROM modifiers x WHERE x.modifier_group_id = g.id AND x.deleted_at IS NULL AND x.is_default = 0)`,
            )
            .all(...modIds) as Array<{ id: string }>
        ).map((r) => r.id)
      : [],
  );

  const modsByItem = new Map<string, OrderItemModifier[]>();
  for (const m of modRows) {
    const arr = modsByItem.get(m.order_item_id) ?? [];
    arr.push({
      id: m.id as OrderItemModifier['id'],
      orderItemId: m.order_item_id as OrderItemModifier['orderItemId'],
      modifierId: (m.modifier_id ?? '') as OrderItemModifier['modifierId'],
      modifierName: m.modifier_name,
      priceDeltaCents: m.price_delta_cents as OrderItemModifier['priceDeltaCents'],
      ...(m.modifier_id && fixedMods.has(m.modifier_id) ? { fixed: true as const } : {}),
    });
    modsByItem.set(m.order_item_id, arr);
  }

  const items: OrderSnapshot['items'] = itemRows.map((r) => ({
    id: r.id as OrderItem['id'],
    orderId: orderId as OrderItem['orderId'],
    menuItemId: r.menu_item_id as OrderItem['menuItemId'],
    comboId: r.combo_id as OrderItem['comboId'],
    parentOrderItemId: r.parent_order_item_id as OrderItem['parentOrderItemId'],
    quantity: r.quantity,
    unitPriceCents: r.unit_price_cents as OrderItem['unitPriceCents'],
    lineTotalCents: r.line_total_cents as OrderItem['lineTotalCents'],
    taxCategoryId: r.tax_category_id as OrderItem['taxCategoryId'],
    taxRateBps: r.tax_rate_bps_snapshot ?? 0,
    // The line's card rate (0052), only when it has one: every other line reads exactly as before.
    ...(typeof r.digital_rate_bps_snapshot === 'number' ? { digitalRateBps: r.digital_rate_bps_snapshot } : {}),
    // …and the ways of paying with a rate of their own (0054), only when it has any.
    ...lineMethodRatesOf(r.method_rates_snapshot_json),
    notes: r.notes,
    kitchenStatus: r.kitchen_status,
    // The line's own snapshot (0047), never worked out again from the category it is in today.
    noDiscount: r.no_discount === 1,
    // Its price includes the tax (0057), only when it does: every other line reads exactly as before.
    ...(r.tax_included === 1 ? { taxIncluded: true } : {}),
    menuItemName: r.menu_item_name,
    categoryName: r.category_name ?? '',
    prepStation: r.prep_station_snapshot,
    modifiers: modsByItem.get(r.id) ?? [],
    // What a deal is made of, for the kitchen ticket (the owner, 24 Oct 2026): its description, for a
    // line of a deal category (never discounted) that has one.
    ...dealContentsOf(r),
    // …and when its fixed parts are among its choices, the choices are the whole deal (v0.7.57).
    ...(isDealLine(r) && (modsByItem.get(r.id) ?? []).some((m) => m.fixed) ? { dealPartsListed: true as const } : {}),
  }));

  const paymentRows = db
    .prepare(
      `SELECT id, order_id, method, amount_cents, tendered_cents, reference_no,
              received_by_user_id, paid_at, deleted_at
         FROM payments WHERE order_id = ?${withDeleted ? '' : ' AND deleted_at IS NULL'} ORDER BY paid_at`,
    )
    .all(orderId) as Array<{
    id: string;
    method: PaymentMethod;
    amount_cents: number;
    tendered_cents: number | null;
    reference_no: string | null;
    received_by_user_id: string;
    paid_at: string;
    deleted_at: string | null;
  }>;

  const payments: Payment[] = paymentRows.map((p) => ({
    id: p.id as Payment['id'],
    orderId: orderId as Payment['orderId'],
    method: p.method,
    amountCents: p.amount_cents as Payment['amountCents'],
    tenderedCents: p.tendered_cents as Payment['tenderedCents'],
    referenceNo: p.reference_no,
    receivedByUserId: p.received_by_user_id as Payment['receivedByUserId'],
    paidAt: p.paid_at,
    ...(p.deleted_at ? { deletedAt: p.deleted_at } : {}),
  }));

  const discountRows = db
    .prepare(
      `SELECT id, order_id, discount_type, value, reason, applied_by_user_id,
              approved_by_user_id, amount_cents, source, rule_json
         FROM order_discounts WHERE order_id = ? AND deleted_at IS NULL
        ORDER BY created_at, id`,
    )
    .all(orderId) as Array<{
    id: string;
    discount_type: 'percent' | 'flat';
    value: number;
    reason: string | null;
    applied_by_user_id: string;
    approved_by_user_id: string | null;
    amount_cents: number;
    source: string | null;
    rule_json: string | null;
  }>;

  // Several offers (0.7.44): every row as frozen — each names the lines it came off.
  const severalOffers =
    discountRows.length > 1 ||
    discountRows.some((d) => d.source === 'offer' && parseOfferRule(d.rule_json)?.lines !== undefined);
  const discounts: OrderSnapshot['discounts'] = discountRows.map((d, i) => {
    // Which lines it came off: whether it also came off the delivery charge
    // (none = yes, as every discount before 0.7.26) and whether it left the
    // value deals alone (none = no, as every discount before 0.7.34), from
    // the rule FROZEN on the row, with each line's own never-discounted mark.
    // The FBR mapper, the receipt and the screens read both from here, never
    // from the setting or the category a line is in today. The order's
    // discount (its newest row, the one its totals are worked from) is read
    // against the STORED bill: one a till older than the rule re-worked over
    // more lines reads that way, so the invoice, the debit note and the words
    // add up to what was stored. Read by the row's own terms first (its type
    // and value, the deal's or the offer's frozen terms: the amount each
    // scope gives), then the tax — one tax rate can't tell the splits apart.
    const frozen = discountRuleScope(d.rule_json);
    const { alsoOffDeliveryCharge, skipsNoDiscountLines } =
      i === discountRows.length - 1 && !severalOffers
        ? storedDiscountScope(frozen, items, order.discountCents, order.taxCents, {
            discountType: d.discount_type,
            value: d.value,
            source: d.source,
            ruleJson: d.rule_json,
          })
        : frozen;
    // The foodpanda deal's figures on this order, from its frozen terms and
    // the lines it was worked on (the food, when it left the delivery charge
    // alone; else the stored subtotal): the whole deal, and foodpanda's part
    // (the bill says "foodpanda pays another Rs …" when it is shared).
    const rule = d.source === 'foodpanda' ? parseFoodpandaDealRule(d.rule_json) : null;
    const dealBase = rule
      ? alsoOffDeliveryCharge
        ? order.subtotalCents
        : discountBaseCents(items, { alsoOffDeliveryCharge: false, skipsNoDiscountLines: false })
      : 0;
    const share = rule ? dealAmount(rule, dealBase) : null;
    // An automatic offer: its name and frozen terms (the cart, Pay and the bill say it).
    const offer = d.source === 'offer' ? parseOfferRule(d.rule_json) : null;
    const voucher = d.source === 'voucher' ? (parseVoucherRule(d.rule_json)?.voucher ?? null) : null;
    return {
      id: d.id as OrderSnapshot['discounts'][number]['id'],
      orderId: orderId as OrderSnapshot['discounts'][number]['orderId'],
      discountType: d.discount_type,
      value: d.value,
      reason: d.reason,
      appliedByUserId: d.applied_by_user_id as OrderSnapshot['discounts'][number]['appliedByUserId'],
      approvedByUserId: (d.approved_by_user_id ?? null) as OrderSnapshot['discounts'][number]['approvedByUserId'],
      amountCents: d.amount_cents as OrderSnapshot['discounts'][number]['amountCents'],
      source: d.source === 'foodpanda' ? 'foodpanda' : d.source === 'offer' ? 'offer' : d.source === 'voucher' ? 'voucher' : null,
      foodpanda:
        rule && share
          ? {
              dealPercent: rule.dealPercent,
              shopPercent: rule.shopPercent,
              dealCents: share.dealCents,
              platformCents: share.platformCents,
              // At till prices, like the food it is compared with.
              minOrderCents: dealMinTillCents(rule),
              baseCents: dealBase,
            }
          : null,
      ...(offer
        ? {
            offer: {
              id: offer.offer.id,
              name: offer.offer.name,
              type: offer.offer.type,
              value: offer.offer.value,
              minOrderCents: offer.offer.minOrderCents,
              maxOffCents: offer.offer.maxOffCents,
              declined: offer.offer.declined === true,
              ...(offer.offer.categoryIds
                ? { categoryIds: [...offer.offer.categoryIds], categoryNames: categoryNamesOf(db, offer.offer.categoryIds) }
                : {}),
            },
          }
        : {}),
      // The lines it came off, when its row names them (several offers, 0.7.44).
      ...(offer?.lines ? { lineIds: [...offer.lines] } : {}),
      alsoOffDeliveryCharge,
      skipsNoDiscountLines,
      // A Free order (v0.7.36): the screens and papers say "Free order · <reason>".
      ...(isFreeOrderRule(d.rule_json) ? { freeOrder: true } : {}),
      // A client's voucher: its number, its batch and the line it is for, as frozen on the row.
      ...(voucher
        ? {
            voucher: {
              id: voucher.id,
              batchId: voucher.batchId,
              number: voucher.number,
              batchName: voucher.batchName,
              gives: voucher.gives,
              coversCents: voucher.coversCents,
              lineId: voucher.lineId,
            },
          }
        : {}),
    };
  });

  const cashier = db
    .prepare(`SELECT full_name FROM users WHERE id = ?`)
    .get(order.cashierId) as { full_name: string } | undefined;
  const tableRow = order.tableId
    ? (db.prepare(`SELECT label FROM tables WHERE id = ?`).get(order.tableId) as
        | { label: string }
        | undefined)
    : undefined;

  // Resolve delivery address from the snapshotted JSON if present.
  let deliveryAddress: string | null = null;
  if (orderRow.delivery_address_snapshot) {
    try {
      const a = JSON.parse(orderRow.delivery_address_snapshot) as {
        label?: string;
        addressLine?: string;
        area?: string | null;
        city?: string | null;
        notes?: string | null;
      };
      const parts = [a.addressLine, a.area, a.city].filter(Boolean);
      deliveryAddress = parts.join(', ');
    } catch {
      deliveryAddress = null;
    }
  }

  // Resolve assigned rider (if any). We join soft-deleted riders too because
  // an order assigned to a now-deactivated rider should still show who's
  // holding it.
  let rider: OrderSnapshot['rider'] = null;
  if (orderRow.assigned_rider_id) {
    const r = db
      .prepare(`SELECT id, name, phone FROM riders WHERE id = ?`)
      .get(orderRow.assigned_rider_id) as
      | { id: string; name: string; phone: string }
      | undefined;
    if (r) {
      rider = { id: r.id as UUID, name: r.name, phone: r.phone };
    }
  }

  // What the drawer paid an outside rider for this order (0049): only on an
  // order that has such a payout, or that went out with one (null until it
  // is paid), so every other snapshot reads exactly as before.
  const riderPayout = deliveryChargeToRiderOf(db, orderId);

  // One trip, one fee: a delivery the kitchen still has (Send out is next)
  // with a phone says whether the rider was already paid for this trip on a
  // refunded order of the same customer. Every other snapshot reads as before.
  const typedPhone = orderRow.customer_phone_snapshot?.trim() || null;
  const asksRiderPaidEarlier =
    order.mode === 'delivery' &&
    (order.status === 'sent_to_kitchen' || order.status === 'preparing' || order.status === 'ready') &&
    typedPhone !== null;

  // Add-on delivery: an open counter delivery says which delivery of the same phone it goes with,
  // as deliveryChargeForArea last settled it (its charge left off). Every other snapshot reads as before.
  const asksAddOn = order.mode === 'delivery' && order.status === 'open' && order.source === 'pos';

  // An add-on whose first delivery is no longer here (cancelled, refunded, delivered): a counter
  // delivery the kitchen still has says it goes alone with no delivery charge. Every other snapshot
  // reads as before.
  const asksGoesAlone =
    order.mode === 'delivery' &&
    order.source === 'pos' &&
    (order.status === 'sent_to_kitchen' || order.status === 'preparing' || order.status === 'ready');

  // Once a day per phone: an open counter order says which live order of the same phone holds the
  // offer it would get ('Cancel #0042 first to keep the offer'). Every other snapshot reads as before.
  const asksOfferHeld = order.status === 'open' && offerCanApplyTo(order);

  // "Customer refused an item" at Delivered + Pay on this till: whether its part refund is done.
  // Only on such an order; every other snapshot reads as before.
  const refusedItem = refusedItemOf(db, order);

  return {
    order,
    items,
    discounts,
    payments,
    cashierName: cashier?.full_name ?? 'Unknown',
    tableLabel: tableRow?.label ?? null,
    customerName: orderRow.customer_name_snapshot,
    customerPhone: orderRow.customer_phone_snapshot,
    deliveryAddress,
    // The counter's "Order notes" box: printed and shown with the order's
    // own note (orderNotesOf), not left in the row unread.
    deliveryNotes: orderRow.delivery_notes?.trim() || null,
    rider,
    ...(riderPayout
      ? { deliveryChargeToRider: riderPayout }
      : isOutsideRiderOrder(order)
        ? { deliveryChargeToRider: null }
        : {}),
    ...(asksRiderPaidEarlier ? { riderPaidEarlier: riderPaidEarlierFor(db, orderId, typedPhone) } : {}),
    ...(asksAddOn ? { addOnTo: addOnToOf(db, orderId) } : {}),
    ...(asksGoesAlone ? { goesAlone: goesAloneOf(db, orderId, items) } : {}),
    ...(asksOfferHeld ? { offerHeldBy: offerHeldByFor(db, order, typedPhone, discountRows.length > 0) } : {}),
    ...(refusedItem ? { refusedItem } : {}),
  };
}

// -----------------------------------------------------------------------------
// Live order tracking — status transitions for the Live Orders board.
//
// State machine (legal transitions enforced here, in addition to UI):
//   open                     → sent_to_kitchen (sendOrderToKitchen; or tenderOrder,
//                              which pays and sends in one step). Stock leaves here.
//   sent_to_kitchen          → preparing | ready | out_for_delivery (a rider pre-assigned)
//   preparing                → ready | out_for_delivery
//   ready                    → out_for_delivery (delivery)  | served / paid (takeaway, dine-in)
//   out_for_delivery         → ready (rider un-assigned) | delivered / paid (markOrderDelivered)
//                              An outside rider who pays the shop while out
//                              (takeRiderPayment) leaves it out_for_delivery
//                              with paid_at set; Delivered then closes it.
//   served / delivered       → paid (markOrderServed / markOrderDelivered with a payment)
//   unpaid, not void         → void (voidOrder); paid → refunded (refundOrder).
//                              Either way the stock it holds is settled
//                              ("Was the food made?", order-stock-repo.ts).
//
// Nothing moves an order forward from 'open' but sending it: preparing, ready
// or a rider straight from a draft skipped the stock (found 2026-09-26).
//
// Each transition uses writeWithSync so sync + audit get the change.
// -----------------------------------------------------------------------------

// 'open' is deliberately absent: an open order is a checkout draft still being
// built at the till (web orders are committed with sendOrderToKitchen at
// import). Drafts are not kitchen work and must not appear on the board.
const ACTIVE_STATUSES: OrderStatus[] = [
  'sent_to_kitchen',
  'preparing',
  'ready',
  'out_for_delivery',
];

/**
 * Active orders for the Live Orders board: anything that isn't done, voided,
 * or refunded, the one sent longest ago first (ORDER_CLOCK_SQL: started,
 * for an order from before 0.7.34). Returned as full snapshots so the UI
 * doesn't need a second round-trip per card.
 */
export function listActiveOrders(
  db: AppDatabase,
  opts?: { mode?: OrderMode },
): OrderSnapshot[] {
  const conditions: string[] = ['deleted_at IS NULL'];
  const params: unknown[] = [];
  conditions.push(`status IN (${ACTIVE_STATUSES.map(() => '?').join(',')})`);
  params.push(...ACTIVE_STATUSES);
  if (opts?.mode) {
    conditions.push('mode = ?');
    params.push(opts.mode);
  }
  const rows = db
    .prepare(
      `SELECT id FROM orders WHERE ${conditions.join(' AND ')}
        ORDER BY ${ORDER_CLOCK_SQL} ASC, created_at ASC LIMIT 200`,
    )
    .all(...params) as Array<{ id: string }>;
  // Reuse getOrderSnapshot so the rider join + delivery address logic is
  // identical to single-order reads.
  const snaps: OrderSnapshot[] = [];
  for (const r of rows) {
    const s = getOrderSnapshot(db, r.id);
    if (s) snaps.push(s);
  }
  return snaps;
}

/**
 * `auditExtra`: facts for the audit row's after-image only (never the sync
 * image): Send out names the order the rider was already paid on.
 */
function setOrderStatus(
  db: AppDatabase,
  orderId: string,
  next: OrderStatus,
  legalFrom: OrderStatus[],
  extraSet: { col: string; value: string | number | null }[],
  actor: Actor & { userId: string },
  action: string,
  auditExtra?: Record<string, string | number>,
): Order {
  let result!: Order;
  const tx = db.transaction(() => {
    const order = findOrder(db, orderId);
    if (!order) throw new Error('Order not found');
    if (!legalFrom.includes(order.status)) {
      throw new Error(`This order is ${said(order.status)} — it can't be marked ${said(next)} from there`);
    }
    const now = nowIso();
    const setParts = ['status = ?', 'updated_at = ?', 'version = version + 1'];
    const setParams: unknown[] = [next, now];
    for (const e of extraSet) {
      setParts.push(`${e.col} = ?`);
      setParams.push(e.value);
    }
    // The first time the order leaves 'open' (Send to kitchen, a website
    // order's import) is when it was sent (0048): stamped once, never moved
    // by a second Send or any later status.
    if (order.status === 'open' && next !== 'open') {
      setParts.push('sent_at = COALESCE(sent_at, ?)');
      setParams.push(now);
    }
    // Race-safe UPDATE: gate on the *current* status matching one of the
    // legalFrom values. If two dispatchers click the same action within ms,
    // the first wins and the second gets changes === 0 — we surface that as
    // a precondition error and skip the audit/sync writes that would
    // otherwise double-emit.
    const placeholders = legalFrom.map(() => '?').join(',');
    const upd = db
      .prepare(
        `UPDATE orders SET ${setParts.join(', ')}
          WHERE id = ? AND status IN (${placeholders})`,
      )
      .run(...setParams, orderId, ...legalFrom);
    if (upd.changes === 0) {
      throw new Error(
        `Order changed state before this action could complete. Refresh and try again.`,
      );
    }
    // Re-read for the after-image (includes any column we set).
    const after = findOrder(db, orderId)!;
    enqueueSync(db, {
      entityType: 'orders',
      entityId: orderId,
      op: 'upsert',
      payload: after,
    });
    writeAudit(db, {
      entityType: 'orders',
      entityId: orderId,
      action,
      actorUserId: actor.userId,
      before: order,
      after: auditExtra ? { ...after, ...auditExtra } : after,
    });
    result = after;
  });
  tx();
  return result;
}

/**
 * Cashier in Checkout clicks "Send to kitchen" — commits the order without
 * tendering. Used primarily for delivery/COD where payment happens on
 * delivery. Moves status `open` → `sent_to_kitchen`. The order then appears
 * on the Live Orders board for the kitchen + dispatcher to drive forward.
 *
 * A Free order (v0.7.36) has nothing to collect: it is paid at Rs 0 in the
 * same transaction (completeFreeOrder), as Pay's "Nothing to pay — complete
 * order" and an edit's Free order are, so Send out pays an outside rider his
 * charge from the drawer and the hand-over takes no money. The caller queues
 * its FBR invoice after the commit when the returned order is newly paid.
 */
export function sendOrderToKitchen(
  db: AppDatabase,
  orderId: string,
  actor: Actor & { userId: string },
): Order {
  // A foodpanda order is recorded as paid and sent in one step. Sent unpaid (F2)
  // it reached Ready with only a 'Served' button, closed as served-unpaid and
  // left the board: no sale, no FBR invoice, no stock taken (audit 2026-09-25).
  const order = findOrder(db, orderId);
  if (order && order.mode === 'foodpanda' && order.paidAt === null) {
    throw new Error('Foodpanda orders are paid and sent in one step — use Pay (F1)');
  }
  let sent!: Order;
  db.transaction(() => {
    sent = setOrderStatus(
      db,
      orderId,
      'sent_to_kitchen',
      ['open', 'sent_to_kitchen'], // idempotent — re-sending is a no-op transition
      [],
      actor,
      'send_to_kitchen',
    );
    if (sent.paidAt === null && sent.totalCents === 0 && hasFreeOrder(db, orderId)) sent = completeFreeOrder(db, orderId, actor);
  })();
  // The kitchen is about to use the ingredients: take them off stock now, not
  // at payment. Unpaid orders (cash on delivery, served then paid later, web
  // orders) used to take nothing until the money came in, and a served-unpaid
  // order never did. Idempotent; a failure never blocks the order.
  try {
    decrementForOrder(db, orderId, actor);
  } catch (e) {
    log.warn('Stock decrement on send failed (order not affected)', { orderId, error: String(e) });
  }
  return sent;
}

export function markOrderPreparing(
  db: AppDatabase,
  orderId: string,
  actor: Actor & { userId: string },
): Order {
  return setOrderStatus(
    db,
    orderId,
    'preparing',
    ['sent_to_kitchen'],
    [],
    actor,
    'mark_preparing',
  );
}

export function markOrderReady(
  db: AppDatabase,
  orderId: string,
  actor: Actor & { userId: string },
): Order {
  return setOrderStatus(
    db,
    orderId,
    'ready',
    ['sent_to_kitchen', 'preparing'],
    [],
    actor,
    'mark_ready',
  );
}

/**
 * When the food left (dispatched_at), as Send out and Assign rider stamp it:
 * now, except on an order already paid (prepaid at the counter, perhaps on
 * the other till), where it is always strictly after that payment: paid_at
 * + 1 ms when this till's clock reads earlier than the one that took the
 * money (papers note #2, case 1: till B a minute ahead took it, till A sent
 * it out by its own clock). The papers, the Refund box and the settlement
 * lock tell "the customer paid before it left" from "the rider paid while
 * out" by these two stamps alone (shared-types paidAfterItLeft, paid_at >=
 * dispatched_at), so a prepaid order can never read as the rider's while
 * out, whatever the clocks say. The other side is kept by the stamps made
 * after it left: Rider paid's paid_at (its own clamp) and Delivered's
 * delivered_at and paid_at (notBeforeItLeft) are never before dispatched_at.
 * An unpaid order — or a paid_at that does not read as a time — gets now,
 * exactly as before.
 */
function leftAtFor(order: Pick<Order, 'paidAt'>, now: string = nowIso()): string {
  const paid = order.paidAt === null ? NaN : Date.parse(order.paidAt);
  if (!Number.isFinite(paid) || Date.parse(now) > paid) return now;
  return new Date(paid + 1).toISOString();
}

/**
 * A stamp for something that happens once the food has left (Delivered, and
 * the payment Delivered + Pay takes): `now`, or the order's dispatched_at
 * when this till's clock reads earlier than the till that sent it out, as
 * Rider paid stamps its paid_at. Never before it left, so a rider's money
 * taken at the door reads as paid after it left (paidAfterItLeft), never as
 * a customer who paid before. `now` when it has not left (no dispatched_at).
 */
function notBeforeItLeft(order: Pick<Order, 'dispatchedAt'>, now: string): string {
  const left = order.dispatchedAt;
  if (left === null) return now;
  const t = Date.parse(left);
  return Number.isFinite(t) && t > Date.parse(now) ? left : now;
}

/**
 * Send out (the owner, 2 Oct 2026: "Ready delivery -> Send out"; "Third-party
 * rider keeps the delivery charge: the drawer expects the food total from the
 * rider"): a delivery order the kitchen has goes out with an outside rider.
 * Moves it to `out_for_delivery` with no rider named, stamps `dispatched_at`
 * (leftAtFor: on a prepaid order always later than its paid_at)
 * and freezes what the rider keeps (orders.rider_keeps_cents, 0049): the
 * order's delivery-charge lines as sold, before tax, never more than the
 * total (deliveryChargeLinesCents; 0 with no charge line). Everything after
 * reads the frozen value, never the lines again. Allowed from the kitchen's
 * states (`sent_to_kitchen`, `preparing`, `ready`) on a delivery only: never
 * a takeaway or a foodpanda order, never a cart that was not sent (it would
 * skip the stock), never twice. No money moves here.
 *
 * One transaction: the order is read, the charge worked out from its lines
 * and the status moved together, so a line can't change in between (a sent
 * order's lines are locked anyway: addOrderItem and the discounts refuse
 * anything past 'open'). One sync row (the image carries riderKeepsCents) and
 * one audit row 'send_out'.
 *
 * An order the customer already paid the shop for (prepaid at the counter;
 * the owner's Q2, 2 Oct 2026: "pay the rider's fee AT SEND OUT, drawer
 * opens"): the drawer pays the rider what he keeps, in this same transaction
 * (settleOutsideRider with no payment): one payout linked to the order and
 * one drawer 'payout' row for it. Only while a shift is open on this till —
 * with none it is refused in its own words and nothing is written. Nothing
 * is paid out when he keeps 0. Returns the order with that drawer row's id
 * (the caller opens the drawer after the commit), null when no money moved.
 *
 * One trip, one fee (the owner, 2 Oct 2026: "If the order is refunded and
 * sent again on the same trip, he gets one Rs 200, not two"):
 * `riderAlreadyPaid` says the box showed the rider was already paid on
 * another order of this customer today (riderPaidEarlierFor) and nobody
 * tapped 'Charge again'. It is checked again here, in this transaction: with
 * no such order Send out is refused (RIDER_NOT_PAID_EARLIER) and nothing is
 * written; with one, he keeps 0 on this order (no payout now, even prepaid,
 * and none at Delivered) and the 'send_out' audit row names that order
 * (riderAlreadyPaidOn). The bill still carries its charge: the customer got
 * the first one back with the refund.
 *
 * An add-on that now goes alone (OrderSnapshot.goesAlone: its charge was
 * left off for the same customer's first delivery, which is no longer here):
 * it goes out with no delivery charge, so he keeps 0. `payRiderForTrip`
 * (the box's 'Pay the rider Rs 200 for this trip', ticked, with the manager
 * who allowed it) pays him the area's fee for this trip from the drawer, as
 * a cancel's wasted trip does: checked again here (no such add-on, or no fee
 * recorded: NO_TRIP_TO_PAY; no shift open on this till: NO_SHIFT_FOR_TRIP;
 * nothing written either way), then one payout linked to the order
 * (recordDeliveryChargeToRider, why 'trip', 'went alone') and one drawer
 * 'payout' row for it in this same transaction; the 'send_out' audit row
 * says tripPaidCents and wentAloneFrom. Left out, nothing is paid.
 */
export function sendOutOrder(
  db: AppDatabase,
  orderId: string,
  actor: Actor & { userId: string },
  opts: { riderAlreadyPaid?: boolean; payRiderForTrip?: { approverUserId: string } } = {},
): OrderWithDrawer {
  let result!: OrderWithDrawer;
  const from: OrderStatus[] = ['sent_to_kitchen', 'preparing', 'ready'];
  const tx = db.transaction(() => {
    const order = findOrder(db, orderId);
    if (!order) throw new Error('Order not found');
    if (order.mode !== 'delivery') throw new Error('Only delivery orders can be sent out');
    if (order.status === 'out_for_delivery') throw new Error('This order is already out for delivery');
    const snapshot = getOrderSnapshot(db, orderId);
    if (!snapshot) throw new Error('Order not found');
    // Already paid for this trip on a refunded order of the same customer:
    // checked only on an order Send out can take (else setOrderStatus's words).
    let paidEarlier: RiderPaidEarlier | null = null;
    if (opts.riderAlreadyPaid === true && from.includes(order.status)) {
      paidEarlier = riderPaidEarlierFor(db, order.id, snapshot.customerPhone);
      if (paidEarlier === null) throw new Error(RIDER_NOT_PAID_EARLIER);
    }
    // What the rider keeps: the charge as sold (Rs 200, not Rs 230: the
    // owner's Q1, the charge keeps its 15% tax, and that tax is in the FOOD
    // TOTAL he hands over), and never more than the customer pays. Nothing
    // when he was already paid for this trip.
    //
    // A Free order (v0.7.36; the user, 3 Oct 2026: "I will pay for delivery
    // but not charge from customer"): the customer pays nothing, so it is
    // never capped by the Rs 0 total — he keeps the charge as sold, and as
    // the order is already paid (Rs 0, completed when it was made free) the
    // drawer pays it to him right here, like any prepaid order.
    const freeOrder = snapshot.discounts.some((d) => d.freeOrder === true);
    const keeps = paidEarlier
      ? 0
      : freeOrder
        ? deliveryChargeLinesCents(snapshot)
        : Math.min(deliveryChargeLinesCents(snapshot), amountDueOf(order));
    // Prepaid: the drawer pays his fee now, so a shift must be open here.
    // Checked before anything is written; an order Send out can't take at
    // all (cancelled, refunded, closed) gets setOrderStatus's own words.
    const prepaid = order.paidAt !== null;
    if (prepaid && keeps > 0 && from.includes(order.status) && getCurrentShift(db, actor.deviceId) === null) {
      throw new Error(`No shift is open on this till — open a shift to give the rider his ${formatCents(keeps)} delivery charge`);
    }
    // An add-on going alone: his trip, when the box said to pay it. Checked
    // only on an order Send out can take (else setOrderStatus's words).
    const alone = snapshot.goesAlone ?? null;
    const tripCents = opts.payRiderForTrip && alone && keeps === 0 ? (alone.feeCents as number) : 0;
    if (opts.payRiderForTrip && from.includes(order.status)) {
      if (tripCents <= 0) throw new Error(NO_TRIP_TO_PAY);
      if (getCurrentShift(db, actor.deviceId) === null) throw new Error(NO_SHIFT_FOR_TRIP);
    }
    const extra = {
      ...(paidEarlier ? { riderAlreadyPaidOn: paidEarlier.orderNumber } : {}),
      ...(tripCents > 0 && alone ? { wentAloneFrom: alone.orderNumber, tripPaidCents: tripCents } : {}),
    };
    const sent = setOrderStatus(
      db,
      orderId,
      'out_for_delivery',
      from,
      [
        { col: 'assigned_rider_id', value: null },
        // Prepaid: later than the payment, whatever the two tills' clocks say.
        { col: 'dispatched_at', value: leftAtFor(order) },
        { col: 'rider_keeps_cents', value: keeps },
      ],
      actor,
      'send_out',
      Object.keys(extra).length > 0 ? extra : undefined,
    );
    // settleOutsideRider reads the frozen keep from the order as it is now.
    let drawerOpenId = prepaid ? settleOutsideRider(db, sent, null, actor) : null;
    // His trip (he keeps 0, so the line above paid nothing): the payout and the drawer's one row for it.
    if (tripCents > 0 && opts.payRiderForTrip) {
      const approver = opts.payRiderForTrip.approverUserId;
      const approvedByUserId = approver === actor.userId ? null : approver;
      const payoutId = recordDeliveryChargeToRider(
        db,
        { orderId: sent.id, orderNumber: sent.orderNumber, amountCents: tripCents, why: 'trip', tripWhy: 'went_alone', approvedByUserId },
        actor,
      );
      drawerOpenId = recordDrawerOpen(
        db,
        {
          kind: 'payout',
          reason: findCashMovement(db, payoutId)?.reason ?? null,
          orderId: sent.id,
          cashMovementId: payoutId,
          amountCents: -tripCents,
          approvedByUserId,
        },
        actor,
      ).id;
    }
    result = { ...sent, drawerOpenId };
  });
  tx();
  return result;
}

/**
 * Assign one of the shop's own riders to a delivery order (owner, 2 Oct 2026,
 * Q3: he brings back the full bill). Moves the status to `out_for_delivery`
 * and stamps `dispatched_at` (leftAtFor: on a prepaid order always later
 * than its paid_at, so its receipt still says PREPAID - RIDER COLLECTS
 * NOTHING whatever the clocks say). Allowed from `ready` (the usual path), but also
 * from earlier kitchen states if the dispatcher wants to pre-assign — never
 * from a draft that was not sent (it would skip the stock).
 *
 * It clears what an outside rider would keep (rider_keeps_cents): the order
 * is now an own rider's. On an order already sent out (out for delivery, no
 * rider named) it keeps `dispatched_at`: the food left when it was sent out.
 * From Ready, or from one own rider to another, exactly as v0.7.33 did.
 * Refused once the outside rider's money is settled (RIDER_MONEY_SETTLED).
 */
export function assignRiderToOrder(
  db: AppDatabase,
  orderId: string,
  riderId: string,
  actor: Actor & { userId: string },
): Order {
  let result!: Order;
  const tx = db.transaction(() => {
    // Verify the rider exists + is active.
    const rider = db
      .prepare(
        `SELECT id, is_active FROM riders WHERE id = ? AND deleted_at IS NULL`,
      )
      .get(riderId) as { id: string; is_active: number } | undefined;
    if (!rider) throw new Error('Rider not found');
    if (rider.is_active !== 1) throw new Error('Rider is inactive');

    const order = findOrder(db, orderId);
    if (!order) throw new Error('Order not found');
    if (order.mode !== 'delivery') {
      throw new Error('Only delivery orders can be assigned to a rider');
    }
    if (outsideRiderMoneySettled(db, order)) throw new Error(RIDER_MONEY_SETTLED);
    const alreadySentOut =
      order.status === 'out_for_delivery' && order.assignedRiderId === null && order.dispatchedAt !== null;
    result = setOrderStatus(
      db,
      orderId,
      'out_for_delivery',
      ['sent_to_kitchen', 'preparing', 'ready', 'out_for_delivery'],
      [
        { col: 'assigned_rider_id', value: riderId },
        ...(alreadySentOut ? [] : [{ col: 'dispatched_at', value: leftAtFor(order) }]),
        { col: 'rider_keeps_cents', value: null },
      ],
      actor,
      'assign_rider',
    );
  });
  tx();
  return result;
}

/**
 * Back to Ready: take an order that is out for delivery off its rider
 * (mistakes happen), or bring back one that was sent out with an outside
 * rider who has not left. Reverts to `ready` with no rider and nothing kept
 * (rider_keeps_cents NULL), so it can be sent out or assigned again. Audited
 * 'undo_send_out' when no rider was named (it was sent out), 'unassign_rider'
 * otherwise, as before. Does not clear `dispatched_at` — that's a historical
 * fact even if it gets re-set. Refused once the outside rider's money is
 * settled (RIDER_MONEY_SETTLED).
 */
export function unassignRiderFromOrder(
  db: AppDatabase,
  orderId: string,
  actor: Actor & { userId: string },
): Order {
  let result!: Order;
  const tx = db.transaction(() => {
    const order = findOrder(db, orderId);
    if (!order) throw new Error('Order not found');
    if (outsideRiderMoneySettled(db, order)) throw new Error(RIDER_MONEY_SETTLED);
    if (order.status !== 'out_for_delivery') {
      throw new Error('Only out-for-delivery orders can be taken off a rider or brought back');
    }
    result = setOrderStatus(
      db,
      orderId,
      'ready',
      ['out_for_delivery'],
      [
        { col: 'assigned_rider_id', value: null },
        { col: 'rider_keeps_cents', value: null },
      ],
      actor,
      order.assignedRiderId === null ? 'undo_send_out' : 'unassign_rider',
    );
  });
  tx();
  return result;
}

/**
 * Mark a takeaway or dine-in order served (i.e. handed to the customer).
 * Optional payment param mirrors `markOrderDelivered` — for takeaway COD
 * we capture cash + close the order in one step.
 *
 *  takeaway / dine_in:
 *    ready                → served    (no payment)
 *    ready                → paid      (with payment, COD-at-pickup)
 *    served               → paid      (split flow: served first, paid later)
 *
 * Delivery uses `markOrderDelivered` instead — that path also sets
 * `delivered_at` and gates on `out_for_delivery`.
 */
export function markOrderServed(
  db: AppDatabase,
  input: {
    orderId: string;
    payment?: {
      method: PaymentMethod;
      amountCents: number;
      tenderedCents?: number | null;
      referenceNo?: string | null;
    };
    /** Settings → Printers: which sales open the drawer (0052); absent = every sale. */
    drawerOpensOn?: DrawerOpensOn | null;
  },
  actor: Actor & { userId: string },
): OrderWithDrawer {
  let result!: OrderWithDrawer;
  const tx = db.transaction(() => {
    const order = findOrder(db, input.orderId);
    if (!order) throw new Error('Order not found');
    if (order.mode === 'delivery') {
      throw new Error(
        'Use markOrderDelivered for delivery orders (it stamps delivered_at + handles rider state).',
      );
    }
    if (order.status !== 'ready' && order.status !== 'served') {
      throw new Error(`This order is ${said(order.status)} — it can't be marked served`);
    }
    // Prepaid (tendered at the till): handing it over closes the order. A
    // second payment must not be recorded against it.
    const alreadyPaid = order.paidAt !== null;
    if (alreadyPaid && input.payment) throw new Error('Order is already paid');

    const now = nowIso();
    const shiftId = input.payment ? shiftForPayment(db, actor.deviceId) : null;
    let finalStatus: OrderStatus = alreadyPaid ? 'paid' : 'served';

    if (input.payment) {
      const p = input.payment;
      assertMethodFitsOrder(order.mode, p.method);
      // Nothing to pay (a 100% discount): handed over and closed with no
      // payment row (payments has CHECK amount_cents != 0), as Pay's
      // "Nothing to pay — complete order" does for a cart.
      // (Or Cheese Cash (app) covering the whole bill, 0058: its own row settles it.)
      const due = amountDueOf(order);
      const nothingToPay = p.amountCents === 0 && due === 0;
      if (p.amountCents <= 0 && !nothingToPay) throw new Error('Payment amount must be positive');
      // With a card rate on the order (0052) the one leg settles the bill at
      // its rate (pos-domain splitTender); else it must be the stored total
      // (less any Cheese Cash on it).
      const settled = nothingToPay ? null : cardRateSettlement(db, order, [p]);
      if (settled === null && p.amountCents !== due) {
        throw new Error(
          `Payment (Rs ${p.amountCents / 100}) must equal the total (Rs ${
            due / 100
          })`,
        );
      }
      if (p.method === 'cash' && p.tenderedCents != null && p.tenderedCents < p.amountCents) {
        throw new Error('Cash tendered cannot be less than the cash amount');
      }
      if (settled) writeSettledTotals(db, order, settled, now);
      payAppCredit(db, order, now, actor, shiftId);
      if (!nothingToPay) {
        const pid = uuidv7();
        db.prepare(
          `INSERT INTO payments
             (id, order_id, method, amount_cents, tendered_cents, reference_no,
              received_by_user_id, paid_at, created_at, updated_at, device_id, version, shift_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
        ).run(
          pid,
          input.orderId,
          p.method,
          p.amountCents,
          p.tenderedCents ?? null,
          p.referenceNo ?? null,
          actor.userId,
          now,
          now,
          now,
          actor.deviceId,
          shiftId,
        );
        enqueuePaymentSyncAndAudit(db, {
          entityType: 'payments',
          entityId: pid,
          op: 'upsert',
          payload: {
            id: pid,
            orderId: input.orderId,
            ...p,
            paidAt: now,
            receivedByUserId: actor.userId,
          },
        }, actor.userId);
      }
      finalStatus = 'paid';
    }

    db.prepare(
      `UPDATE orders SET status = ?,
                          ${input.payment ? 'paid_at = ?,' : ''}
                          updated_at = ?, version = version + 1
        WHERE id = ?`,
    ).run(
      ...(input.payment
        ? [finalStatus, now, now, input.orderId]
        : [finalStatus, now, input.orderId]),
    );

    const after = findOrder(db, input.orderId)!;
    enqueueSync(db, {
      entityType: 'orders',
      entityId: input.orderId,
      op: 'upsert',
      payload: after,
    });
    writeAudit(db, {
      entityType: 'orders',
      entityId: input.orderId,
      action: input.payment ? 'mark_served_with_payment' : 'mark_served',
      actorUserId: actor.userId,
      before: order,
      after,
    });
    // Cash collected at the table / counter: a cash sale's drawer open (a card sale's when the till opens on every sale).
    const drawerOpenId = input.payment ? recordCashSale(db, input.orderId, [input.payment], actor, input.drawerOpensOn) : null;
    result = { ...after, drawerOpenId };
  });
  tx();
  log.info('Order served', { id: input.orderId, withPayment: !!input.payment });
  return result;
}

/** Take payment is for a takeaway the kitchen has and nobody has paid for yet. */
export const PAY_BEFORE_PICKUP_TAKEAWAY_ONLY = 'Take payment is for a takeaway in the kitchen: a delivery is paid when it is delivered.';
export const PAY_BEFORE_PICKUP_NOT_IN_KITCHEN = 'This order is not with the kitchen: take its payment with Pay or Picked up.';

/**
 * Take the money for a takeaway the kitchen already has, before it is
 * picked up (0.7.45; the owner, 12 Oct 2026: a customer who "did [not] pay
 * yet on take away and we added [it to the] kitchen"): the customer pays
 * while they wait, by any way, at that way's bill (cardRateSettlement, as Pay
 * and Picked up settle it). The order is stamped paid and stays where it is
 * on the board, with its PAID chip; Picked up then closes it with no money.
 * One payment. Never a delivery (its money comes with the rider) or a
 * foodpanda order (the platform settles it).
 */
export function payBeforePickup(
  db: AppDatabase,
  input: {
    orderId: string;
    payment: { method: PaymentMethod; amountCents: number; tenderedCents?: number | null; referenceNo?: string | null };
    /** Settings → Printers: which sales open the drawer (0052); absent = every sale. */
    drawerOpensOn?: DrawerOpensOn | null;
  },
  actor: Actor & { userId: string },
): OrderWithDrawer {
  let result!: OrderWithDrawer;
  const tx = db.transaction(() => {
    const order = findOrder(db, input.orderId);
    if (!order) throw new Error('Order not found');
    if (order.mode !== 'takeaway' && order.mode !== 'dine_in') throw new Error(PAY_BEFORE_PICKUP_TAKEAWAY_ONLY);
    if (order.paidAt !== null) throw new Error('Order is already paid');
    if (order.status !== 'sent_to_kitchen' && order.status !== 'preparing' && order.status !== 'ready') {
      throw new Error(PAY_BEFORE_PICKUP_NOT_IN_KITCHEN);
    }
    const p = input.payment;
    assertMethodFitsOrder(order.mode, p.method);
    if (!Number.isInteger(p.amountCents) || p.amountCents <= 0) throw new Error('Payment amount must be positive');
    // The one leg settles the bill at its way's rate (0052, 0.7.45); else it must be the stored total.
    const settled = cardRateSettlement(db, order, [p]);
    // With Cheese Cash (app) on it (0058): the total less it.
    const due = amountDueOf(order);
    if (settled === null && p.amountCents !== due) {
      throw new Error(`Payment (Rs ${p.amountCents / 100}) must equal the total (Rs ${due / 100})`);
    }
    if (p.method === 'cash' && p.tenderedCents != null && p.tenderedCents < p.amountCents) {
      throw new Error('Cash tendered cannot be less than the cash amount');
    }
    const now = nowIso();
    const shiftId = shiftForPayment(db, actor.deviceId);
    if (settled) writeSettledTotals(db, order, settled, now);
    payAppCredit(db, order, now, actor, shiftId);
    const pid = uuidv7();
    db.prepare(
      `INSERT INTO payments
         (id, order_id, method, amount_cents, tendered_cents, reference_no,
          received_by_user_id, paid_at, created_at, updated_at, device_id, version, shift_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    ).run(pid, input.orderId, p.method, p.amountCents, p.tenderedCents ?? null, p.referenceNo ?? null, actor.userId, now, now, now, actor.deviceId, shiftId);
    enqueuePaymentSyncAndAudit(
      db,
      {
        entityType: 'payments',
        entityId: pid,
        op: 'upsert',
        payload: { id: pid, orderId: input.orderId, ...p, paidAt: now, receivedByUserId: actor.userId },
      },
      actor.userId,
    );
    // Paid, and still with the kitchen: only paid_at moves.
    db.prepare(`UPDATE orders SET paid_at = ?, updated_at = ?, version = version + 1 WHERE id = ?`).run(now, now, input.orderId);
    const after = findOrder(db, input.orderId)!;
    enqueueSync(db, { entityType: 'orders', entityId: input.orderId, op: 'upsert', payload: after });
    writeAudit(db, {
      entityType: 'orders',
      entityId: input.orderId,
      action: 'pay_before_pickup',
      actorUserId: actor.userId,
      before: order,
      after,
    });
    const drawerOpenId = recordCashSale(db, input.orderId, [p], actor, input.drawerOpensOn);
    result = { ...after, drawerOpenId };
  });
  tx();
  log.info('Order paid before pickup', { id: input.orderId, method: input.payment.method });
  return result;
}

// -----------------------------------------------------------------------------
// An outside rider's money (migration 0049; the owner, 2 Oct 2026: "Third-party
// rider keeps the delivery charge: the drawer expects the food total from the
// rider"; "some pay in advance some dont" -> ask at Send out; Q4: a rider who
// pays by EasyPaisa / JazzCash sends the FOOD TOTAL and keeps his fee from the
// customer's cash).
//
// The sale stays the full total: the payments add up to it, so Reports, the
// refunds and FBR read it as before. What the rider keeps (the order's frozen
// rider_keeps_cents) is a cash payout linked to the order, written in the same
// transaction as the money, and each event writes exactly one drawer row (or
// none, when no cash reaches the drawer), so the shift's expected cash is what
// the rider really hands in.
// -----------------------------------------------------------------------------

/** The outside rider pays the shop in cash or by wallet — never by card (the words the screens show). */
export const OUTSIDE_RIDER_NO_CARD = "An outside rider can't take a card: choose Cash, EasyPaisa or JazzCash.";

/**
 * The window's riderKeepsCents is not what the order says now (the other
 * till sent it out again, assigned one of the shop's own riders, or brought
 * it back): what the rider hands in may have changed, so nothing is taken.
 */
export const RIDER_WINDOW_CHANGED = 'This order changed since this window opened — close it and open the order again.';

/** Send out's "Paid now" with a rider's payment that is not one (orders:sendOut riderPayment): nothing is sent. */
export const RIDER_PAYMENT_UNREADABLE = "The rider's payment could not be read — close this window and try again.";

/** The oldest live payout to an outside rider for this order (cash_movements.order_id, idx_cash_movements_order). */
function liveRiderPayout(
  db: AppDatabase,
  orderId: string,
): { id: string; amount_cents: number; created_at: string; reason: string | null } | null {
  const row = db
    .prepare(
      `SELECT id, amount_cents, created_at, reason FROM cash_movements
        WHERE order_id = ? AND type = 'payout' AND deleted_at IS NULL
        ORDER BY created_at, id LIMIT 1`,
    )
    .get(orderId) as { id: string; amount_cents: number; created_at: string; reason: string | null } | undefined;
  return row ?? null;
}

/** Assign rider and Back to Ready, once the outside rider's money is settled (the words the screens show). */
export const RIDER_MONEY_SETTLED =
  "Money has already been settled with the outside rider for this order — its rider can't be changed now.";

/**
 * The outside rider's money for this order is settled: the drawer paid him
 * (a live payout linked to the order: a prepaid order sent out, Rider paid,
 * Delivered + Pay, a wasted trip), or he paid the shop for it after it left
 * (paid_at at or after dispatched_at; any status, a closed order included).
 * Changing its rider then would leave that money wrong, so Assign rider and
 * Back to Ready refuse (RIDER_MONEY_SETTLED). "After it left" is the papers'
 * own rule (shared-types paidAfterItLeft).
 */
function outsideRiderMoneySettled(db: AppDatabase, order: Order): boolean {
  if (liveRiderPayout(db, order.id) !== null) return true;
  return isOutsideRiderOrder(order) && paidAfterItLeft(order);
}

// -----------------------------------------------------------------------------
// "Customer refused an item" — the part refund still owed (order-edit #5)
// -----------------------------------------------------------------------------

/**
 * OrderSnapshot.refusedItem: only on an outside rider's delivery delivered
 * with "Customer refused an item" on this till; `refundAt` = its first
 * refund's paid_at, or null while none.
 */
function refusedItemOf(db: AppDatabase, order: Order): NonNullable<OrderSnapshot['refusedItem']> | null {
  if (order.mode !== 'delivery' || !isOutsideRiderOrder(order) || order.deliveredAt === null) return null;
  if (order.status !== 'paid' && order.status !== 'refunded') return null;
  const marked = db.prepare(`SELECT ${REFUSED_ITEM_MARKED_SQL} AS marked FROM orders o WHERE o.id = ?`).get(order.id) as
    | { marked: number }
    | undefined;
  if (!marked || Number(marked.marked) !== 1) return null;
  const first = db
    .prepare(`SELECT MIN(paid_at) AS at FROM payments WHERE order_id = ? AND amount_cents < 0 AND deleted_at IS NULL`)
    .get(order.id) as { at: string | null } | undefined;
  return { refundAt: first?.at ?? null };
}

/**
 * The deliveries of this shift with a refused item still to refund, oldest
 * first: delivered with "Customer refused an item" on this till, the money
 * taken in this shift, and no refund on them yet. The Close shift box lists
 * them so the manager sees why the drawer is short; the close is never
 * refused for them.
 */
export function listRefusedItemRefundsOwed(db: AppDatabase, shiftId: string): RefusedItemRefundOwed[] {
  const rows = db
    .prepare(
      `SELECT o.id, o.order_number
         FROM orders o
        WHERE o.deleted_at IS NULL AND o.mode = 'delivery' AND o.status = 'paid' AND o.rider_keeps_cents IS NOT NULL
          AND EXISTS (SELECT 1 FROM payments sp WHERE sp.order_id = o.id AND sp.shift_id = ? AND sp.amount_cents > 0
                         AND sp.deleted_at IS NULL)
          AND ${REFUSED_ITEM_REFUND_OWED_SQL}
        ORDER BY o.created_at, o.id`,
    )
    .all(shiftId) as Array<{ id: string; order_number: string }>;
  return rows.map((r) => ({ orderId: r.id as RefusedItemRefundOwed['orderId'], orderNumber: r.order_number }));
}

/**
 * OrderSnapshot.deliveryChargeToRider: the live payout to the outside rider
 * for this order, or null. Kept or trip is read from its reason (the row has
 * no column for it, and the reason travels to the other till with the row).
 */
function deliveryChargeToRiderOf(db: AppDatabase, orderId: string): NonNullable<OrderSnapshot['deliveryChargeToRider']> | null {
  const p = liveRiderPayout(db, orderId);
  if (!p) return null;
  return {
    amountCents: Number(p.amount_cents) as Order['totalCents'],
    at: p.created_at,
    why: (p.reason ?? '').startsWith(TRIP_PAYOUT_REASON_START) ? 'trip' : 'kept',
  };
}

/** Send out with riderAlreadyPaid, when no order of this customer qualifies (the words the screens show). */
export const RIDER_NOT_PAID_EARLIER =
  'The rider was not paid on another order of this customer today — send it out normally';

type RiderPaidEarlier = NonNullable<OrderSnapshot['riderPaidEarlier']>;

/**
 * One trip, one fee (the owner, 2 Oct 2026: "If the order is refunded and
 * sent again on the same trip, he gets one Rs 200, not two"): the newest
 * other delivery of this customer's phone that an outside rider took out
 * and that was refunded in full WHILE STILL ON ITS TRIP, with the drawer's
 * payout to him for it still standing (a refund never takes it back).
 *
 * The phone is a Pakistani number (normalizePhone), matched as normalised
 * and as typed (an older row may hold either), as offersUsedToday does; no
 * such phone, no match. Today = the trading day of `now` (offersUsedToday's
 * window; idx_orders_status_created). On its trip = sent out (dispatched_at
 * and rider_keeps_cents set) and never delivered (delivered_at NULL).
 * Never counted: an order delivered and refunded later (a past trip: a new
 * trip earns a new fee), a cancelled order paid for a wasted trip (he went
 * and came back), a refund with no payout to him, a deleted order. Either
 * till's rows. amountCents = the payout (oldest live one, as
 * deliveryChargeToRiderOf reads it).
 */
function riderPaidEarlierFor(
  db: AppDatabase,
  orderId: string,
  typedPhone: string | null,
  now: string = nowIso(),
): RiderPaidEarlier | null {
  const typed = typedPhone?.trim() || null;
  const phone = normalizePhone(typed);
  if (!phone) return null;
  const day = tradingDayOfInstant(now);
  if (!day) return null;
  const from = `${day}T00:00:00.000Z`;
  const until = new Date(Date.parse(from) + 86_400_000).toISOString();
  const row = db
    .prepare(
      `SELECT id, order_number, paid_cents FROM (
         SELECT o.id, o.order_number, o.created_at,
                (SELECT m.amount_cents FROM cash_movements m
                  WHERE m.order_id = o.id AND m.type = 'payout' AND m.deleted_at IS NULL
                  ORDER BY m.created_at, m.id LIMIT 1) AS paid_cents
           FROM orders o
          WHERE o.status = 'refunded' AND o.created_at >= ? AND o.created_at < ?
            AND o.id != ? AND o.deleted_at IS NULL AND o.mode = 'delivery'
            AND o.customer_phone_snapshot IN (?, ?)
            AND o.dispatched_at IS NOT NULL AND o.delivered_at IS NULL AND o.rider_keeps_cents IS NOT NULL
       )
        WHERE paid_cents IS NOT NULL
        ORDER BY created_at DESC, id DESC
        LIMIT 1`,
    )
    .get(from, until, orderId, phone, typed ?? phone) as { id: string; order_number: string; paid_cents: number } | undefined;
  if (!row) return null;
  return {
    orderId: row.id as RiderPaidEarlier['orderId'],
    orderNumber: row.order_number as RiderPaidEarlier['orderNumber'],
    amountCents: Number(row.paid_cents) as RiderPaidEarlier['amountCents'],
  };
}

/** How the outside rider settles: Cash, EasyPaisa or JazzCash (Card is refused); null = the customer paid the shop before. */
interface OutsideRiderPay {
  method: PaymentMethod;
  referenceNo?: string | null;
}

/** One payment leg of a rider's settlement: row + sync + audit, like every payment (tendered_cents NULL). */
function insertRiderPayment(
  db: AppDatabase,
  orderId: string,
  leg: { method: PaymentMethod; amountCents: number; referenceNo: string | null },
  shiftId: string,
  now: string,
  actor: Actor & { userId: string },
): void {
  const pid = uuidv7();
  db.prepare(
    `INSERT INTO payments
       (id, order_id, method, amount_cents, tendered_cents, reference_no,
        received_by_user_id, paid_at, created_at, updated_at, device_id, version, shift_id)
     VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, 1, ?)`,
  ).run(pid, orderId, leg.method, leg.amountCents, leg.referenceNo, actor.userId, now, now, now, actor.deviceId, shiftId);
  enqueuePaymentSyncAndAudit(db, {
    entityType: 'payments',
    entityId: pid,
    op: 'upsert',
    payload: {
      id: pid,
      orderId,
      method: leg.method,
      amountCents: leg.amountCents,
      tenderedCents: null,
      referenceNo: leg.referenceNo,
      paidAt: now,
      receivedByUserId: actor.userId,
    },
  }, actor.userId);
}

/**
 * Settle an order sent out with an outside rider, INSIDE the caller's
 * transaction (Rider paid, Delivered + Pay; a prepaid order at Send out, step
 * 18-3). keep = the order's frozen riderKeepsCents. The payout of `keep` to
 * the rider is written once (recordDeliveryChargeToRider, why 'kept'):
 * skipped when keep is 0 or a live payout for this order already exists.
 *  - cash: ONE payment of the total (tendered_cents NULL: the dialog works out
 *    the rider's change itself) and ONE drawer 'sale' row for what he hands
 *    in, total − keep, pointing at the payout, reason 'Rider kept Rs 200
 *    delivery charge' (none when he keeps nothing);
 *  - easypaisa / jazzcash: he sends the FOOD TOTAL and keeps his fee from the
 *    customer's cash (owner Q4): the wallet for total − keep and cash for
 *    keep (only when he keeps something); NO drawer row — no cash comes in;
 *  - null (the customer paid the shop before): no payment; the drawer pays
 *    his fee: one drawer 'payout' row −keep for the payout written now;
 *  - card, or anything else: refused (OUTSIDE_RIDER_NO_CARD).
 * Money only changes hands while a shift is open on this till
 * (shiftForPayment's refusal). Returns the drawer row's id (its pulse), or
 * null when no drawer row was written.
 */
function settleOutsideRider(
  db: AppDatabase,
  order: Order,
  pay: OutsideRiderPay | null,
  actor: Actor & { userId: string },
  now: string = nowIso(),
): string | null {
  const keep = order.riderKeepsCents;
  if (typeof keep !== 'number' || !Number.isInteger(keep) || keep < 0) {
    throw new Error('This order did not go out with an outside rider');
  }
  if (pay && pay.method !== 'cash' && pay.method !== 'easypaisa' && pay.method !== 'jazzcash') {
    throw new Error(OUTSIDE_RIDER_NO_CARD);
  }
  // What the customer pays the rider: the bill, less any Cheese Cash (app) on it (0058), whose
  // own row the till writes with his money so the payments still add up to the bill.
  const total = amountDueOf(order);
  const handedIn = total - keep;

  if (pay) {
    const shiftId = shiftForPayment(db, actor.deviceId);
    payAppCredit(db, order, now, actor, shiftId);
    if (pay.method === 'cash') {
      if (total > 0) insertRiderPayment(db, order.id, { method: 'cash', amountCents: total, referenceNo: null }, shiftId, now, actor);
    } else {
      const referenceNo = pay.referenceNo?.trim() || null;
      if (handedIn > 0) insertRiderPayment(db, order.id, { method: pay.method, amountCents: handedIn, referenceNo }, shiftId, now, actor);
      if (keep > 0) insertRiderPayment(db, order.id, { method: 'cash', amountCents: keep, referenceNo: null }, shiftId, now, actor);
    }
  }

  // His fee, once per order.
  const payoutId =
    keep > 0 && liveRiderPayout(db, order.id) === null
      ? recordDeliveryChargeToRider(db, { orderId: order.id, orderNumber: order.orderNumber, amountCents: keep, why: 'kept' }, actor)
      : null;

  if (pay === null) {
    // The customer paid the shop before: the drawer opens to pay his fee.
    if (payoutId === null) return null;
    return recordDrawerOpen(
      db,
      {
        kind: 'payout',
        reason: findCashMovement(db, payoutId)?.reason ?? null,
        orderId: order.id,
        cashMovementId: payoutId,
        amountCents: -keep,
      },
      actor,
    ).id;
  }
  if (pay.method !== 'cash' || handedIn <= 0) return null;
  return recordDrawerOpen(
    db,
    {
      kind: 'sale',
      reason: keep > 0 ? `Rider kept ${formatCents(keep)} delivery charge` : null,
      orderId: order.id,
      cashMovementId: payoutId,
      amountCents: handedIn,
    },
    actor,
  ).id;
}

export interface TakeRiderPaymentInput {
  orderId: string;
  /** Cash, EasyPaisa or JazzCash (a card is refused). */
  method: PaymentMethod;
  /** The wallet's transaction number, when there is one. */
  referenceNo?: string | null;
  /** What the window showed the rider keeps: it must still be the order's frozen riderKeepsCents. */
  riderKeepsCents: number;
}

/**
 * Rider paid (Send out's "Has the rider paid the shop?" -> Paid now; the
 * owner's shortage report of 2 Oct 2026: riders who pay in advance hand over
 * the bill less their fee): the outside rider pays the shop while he is
 * still out. Only for an order out for delivery with an outside rider, not
 * paid yet, with a shift open on this till, and only while the order still
 * keeps what the window showed (else RIDER_WINDOW_CHANGED; an order now with
 * one of the shop's own riders keeps nothing, so it is refused the same way).
 * Settles (settleOutsideRider) and stamps paid_at — never before it left, so
 * the paper reads it as paid while out (riderSettledWhileOut) — and leaves the
 * status out for delivery: the customer still pays the rider at the door,
 * and Delivered closes it with no payment and no second payout. One
 * transaction; the order's sync row and audit 'rider_paid'. Returns the
 * order with its drawer row (null when no cash came in).
 */
export function takeRiderPayment(
  db: AppDatabase,
  input: TakeRiderPaymentInput,
  actor: Actor & { userId: string },
  /**
   * `after`: the payment is stamped later than this instant, even within the
   * same millisecond (sendOutRiderPaid passes the dispatched_at it just
   * wrote, so dispatched_at < paid_at). Left out, as before.
   */
  opts: { after?: string | null } = {},
): OrderWithDrawer {
  let result!: OrderWithDrawer;
  const tx = db.transaction(() => {
    const order = findOrder(db, input.orderId);
    if (!order) throw new Error('Order not found');
    if (order.status !== 'out_for_delivery') {
      throw new Error(`This order is ${said(order.status)} — the rider pays the shop only while it is out for delivery`);
    }
    if (order.paidAt !== null) throw new Error('Order is already paid');
    if (!isOutsideRiderOrder(order) || input.riderKeepsCents !== order.riderKeepsCents) {
      throw new Error(RIDER_WINDOW_CHANGED);
    }
    if (!(amountDueOf(order) > 0)) throw new Error('This order has nothing to pay');

    let now = nowIso();
    const notUntil = opts.after ? Date.parse(opts.after) : NaN;
    if (Number.isFinite(notUntil) && notUntil >= Date.parse(now)) now = new Date(notUntil + 1).toISOString();
    const drawerOpenId = settleOutsideRider(db, order, { method: input.method, referenceNo: input.referenceNo ?? null }, actor, now);

    // Paid while out: never stamped before the food left (a clock set back).
    const paidAt = order.dispatchedAt !== null && order.dispatchedAt > now ? order.dispatchedAt : now;
    const upd = db
      .prepare(
        `UPDATE orders SET paid_at = ?, updated_at = ?, version = version + 1
          WHERE id = ? AND status = 'out_for_delivery' AND paid_at IS NULL AND rider_keeps_cents = ?
            AND deleted_at IS NULL`,
      )
      .run(paidAt, now, order.id, order.riderKeepsCents);
    if (upd.changes === 0) {
      throw new Error('Order changed state before this action could complete. Refresh and try again.');
    }
    const after = findOrder(db, order.id)!;
    enqueueSync(db, { entityType: 'orders', entityId: order.id, op: 'upsert', payload: after });
    writeAudit(db, {
      entityType: 'orders',
      entityId: order.id,
      action: 'rider_paid',
      actorUserId: actor.userId,
      before: order,
      after,
    });
    result = { ...after, drawerOpenId };
  });
  tx();
  log.info('Outside rider paid the shop', { id: input.orderId, method: input.method, total: result.totalCents });
  return result;
}

/** Send out with "Paid now": the order as it is after, with both drawer rows (null: none). */
export type SentOutRiderPaid = OrderWithDrawer & {
  /** The drawer row Send out itself wrote (an add-on going alone, its trip paid); `drawerOpenId` is the rider's cash. */
  sentDrawerOpenId: string | null;
};

/**
 * Send out with "Paid now" (e2e fix A, v0.7.34): the outside rider pays the
 * shop as the order leaves. Send out (sendOutOrder, with its options) and
 * then Rider paid (takeRiderPayment) in ONE transaction: both or nothing.
 * Any refusal — no shift open, a card, a window whose riderKeepsCents is not
 * what Send out froze, an order already paid — leaves the order where it was
 * (not out, nothing paid, nothing audited), in that step's own words. The
 * payment is stamped after it left, even within the same millisecond
 * (dispatched_at < paid_at), so the papers read it as paid while out
 * (riderSettledWhileOut). The audit says 'send_out', then 'rider_paid'. The
 * caller prints the bill once, after the commit: its SHOP COPY then says
 * RIDER PAID THE SHOP.
 */
export function sendOutRiderPaid(
  db: AppDatabase,
  input: TakeRiderPaymentInput,
  actor: Actor & { userId: string },
  opts: Parameters<typeof sendOutOrder>[3] = {},
): SentOutRiderPaid {
  let result!: SentOutRiderPaid;
  const tx = db.transaction(() => {
    const sent = sendOutOrder(db, input.orderId, actor, opts);
    const paid = takeRiderPayment(db, input, actor, { after: sent.dispatchedAt });
    result = { ...paid, sentDrawerOpenId: sent.drawerOpenId };
  });
  tx();
  return result;
}

/**
 * Mark a delivery order delivered. Optionally records a COD payment in the
 * same transaction — when `payment` is provided we transition straight from
 * `out_for_delivery` (or `ready`) through `delivered` to `paid`.
 *
 * An order sent out with an outside rider (Send out, 0049) is settled the
 * outside rider's way (settleOutsideRider): `riderKeepsCents` is what the
 * window showed he keeps and must still be the order's frozen value (a
 * missing one on an outside order is a change too: RIDER_WINDOW_CHANGED).
 * One he already paid for while out (Rider paid) closes with no payment and
 * no second payout. One of the shop's own riders, a takeaway or a foodpanda
 * order goes exactly the v0.7.33 way.
 *
 * `refusedItem` (order-edit #5, an outside rider's Delivered + Pay only;
 * refused on anything else): the customer refused an item at the door. The
 * money is taken as for any Delivered + Pay, and the audit after-image says
 * the item's part refund is still owed (REFUSED_ITEM_AUDIT_KEY) — in this
 * same transaction — until a refund on the order settles it
 * (OrderSnapshot.refusedItem, the Close shift box).
 *
 * delivered_at (and paid_at when the money is taken here) is never before
 * the order left (notBeforeItLeft): on a till whose clock reads earlier than
 * the one that sent it out, it is the time it left.
 */
export function markOrderDelivered(
  db: AppDatabase,
  input: {
    orderId: string;
    payment?: {
      method: PaymentMethod;
      amountCents: number;
      tenderedCents?: number | null;
      referenceNo?: string | null;
    };
    /** What the window showed an outside rider keeps (Order.riderKeepsCents); absent for one of the shop's own riders. */
    riderKeepsCents?: number | null;
    /** "Customer refused an item": its part refund is owed (outside rider's Delivered + Pay only). */
    refusedItem?: boolean;
    /** Settings → Printers: which sales open the drawer (0052); absent = every sale. */
    drawerOpensOn?: DrawerOpensOn | null;
  },
  actor: Actor & { userId: string },
): OrderWithDrawer {
  let result!: OrderWithDrawer;
  const tx = db.transaction(() => {
    const order = findOrder(db, input.orderId);
    if (!order) throw new Error('Order not found');
    if (order.mode !== 'delivery') {
      throw new Error('Only delivery orders can be marked delivered');
    }
    if (
      order.status !== 'ready' &&
      order.status !== 'out_for_delivery' &&
      order.status !== 'delivered'
    ) {
      throw new Error(`This delivery is ${said(order.status)} — it can't be marked delivered`);
    }

    // Prepaid (tendered at the till): delivering it closes the order. A
    // second payment must not be recorded against it.
    const alreadyPaid = order.paidAt !== null;
    if (alreadyPaid && input.payment) throw new Error('Order is already paid');

    const now = nowIso();
    const shiftId = input.payment ? shiftForPayment(db, actor.deviceId) : null;

    // If a payment was supplied, insert it and bump to `paid`. Otherwise just
    // mark `delivered` and leave tendering for later.
    let finalStatus: OrderStatus = alreadyPaid ? 'paid' : 'delivered';
    // An outside rider's money (0049): settled his way, in this transaction.
    // A window that says he keeps something on an order that keeps nothing
    // now (one of the shop's own riders) is a change as well.
    const outside = input.payment !== undefined && (isOutsideRiderOrder(order) || typeof input.riderKeepsCents === 'number');
    const refusedItem = input.refusedItem === true;
    if (refusedItem && !outside) throw new Error(REFUSED_ITEM_OUTSIDE_ONLY);
    let outsideDrawerOpenId: string | null = null;
    if (outside && input.payment) {
      const p = input.payment;
      if (!isOutsideRiderOrder(order) || input.riderKeepsCents !== order.riderKeepsCents) {
        throw new Error(RIDER_WINDOW_CHANGED);
      }
      // Nothing to pay (a 100% discount): he keeps nothing and hands in nothing (settleOutsideRider writes no row).
      // With Cheese Cash (app) on it (0058) he collects the total less it.
      const due = amountDueOf(order);
      if (p.amountCents < 0 || (p.amountCents === 0 && due !== 0)) throw new Error('Payment amount must be positive');
      if (p.amountCents !== due) {
        throw new Error(
          `COD payment (Rs ${p.amountCents / 100}) must equal the total (Rs ${
            due / 100
          })`,
        );
      }
      outsideDrawerOpenId = settleOutsideRider(db, order, { method: p.method, referenceNo: p.referenceNo ?? null }, actor, now);
      finalStatus = 'paid';
    } else if (input.payment) {
      const p = input.payment;
      assertMethodFitsOrder(order.mode, p.method);
      // Nothing to pay (a 100% discount, or Cheese Cash (app) covering the whole
      // bill, 0058): delivered and closed with no payment row of the customer's.
      const due = amountDueOf(order);
      const nothingToPay = p.amountCents === 0 && due === 0;
      if (p.amountCents <= 0 && !nothingToPay) throw new Error('Payment amount must be positive');
      // With a card rate on the order (0052) the one leg settles the bill at
      // its rate (pos-domain splitTender); else it must be the stored total
      // (less any Cheese Cash on it).
      const settled = nothingToPay ? null : cardRateSettlement(db, order, [p]);
      if (settled === null && p.amountCents !== due) {
        throw new Error(
          `COD payment (Rs ${p.amountCents / 100}) must equal the total (Rs ${
            due / 100
          })`,
        );
      }
      if (p.method === 'cash' && p.tenderedCents != null && p.tenderedCents < p.amountCents) {
        throw new Error('Cash tendered cannot be less than the cash amount');
      }
      if (settled) writeSettledTotals(db, order, settled, now);
      payAppCredit(db, order, now, actor, shiftId);
      if (!nothingToPay) {
        const pid = uuidv7();
        db.prepare(
          `INSERT INTO payments
             (id, order_id, method, amount_cents, tendered_cents, reference_no,
              received_by_user_id, paid_at, created_at, updated_at, device_id, version, shift_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
        ).run(
          pid,
          input.orderId,
          p.method,
          p.amountCents,
          p.tenderedCents ?? null,
          p.referenceNo ?? null,
          actor.userId,
          now,
          now,
          now,
          actor.deviceId,
          shiftId,
        );
        enqueuePaymentSyncAndAudit(db, {
          entityType: 'payments',
          entityId: pid,
          op: 'upsert',
          payload: {
            id: pid,
            orderId: input.orderId,
            ...p,
            paidAt: now,
            receivedByUserId: actor.userId,
          },
        }, actor.userId);
      }
      finalStatus = 'paid';
    }

    // Delivered, and the money taken at the door, are never before it left
    // (a till whose clock reads earlier than the one that sent it out), as
    // Rider paid's paid_at: the papers then never read the rider's money as a
    // customer's who paid before it left.
    const at = notBeforeItLeft(order, now);
    db.prepare(
      `UPDATE orders SET status = ?, delivered_at = ?,
                          ${input.payment ? 'paid_at = ?,' : ''}
                          updated_at = ?, version = version + 1
        WHERE id = ?`,
    ).run(
      ...(input.payment
        ? [finalStatus, at, at, now, input.orderId]
        : [finalStatus, at, now, input.orderId]),
    );

    const after = findOrder(db, input.orderId)!;
    enqueueSync(db, {
      entityType: 'orders',
      entityId: input.orderId,
      op: 'upsert',
      payload: after,
    });
    writeAudit(db, {
      entityType: 'orders',
      entityId: input.orderId,
      action: input.payment ? 'mark_delivered_with_payment' : 'mark_delivered',
      actorUserId: actor.userId,
      before: order,
      // The refused item's part refund is owed from now on (read back by refusedItemOf).
      after: refusedItem ? { ...after, [REFUSED_ITEM_AUDIT_KEY]: true } : after,
    });
    // Cash on delivery brought back by the rider: a cash sale's drawer open
    // (an outside rider's was written when he settled; a card sale's when the
    // till opens on every sale).
    const drawerOpenId = outside
      ? outsideDrawerOpenId
      : input.payment
        ? recordCashSale(db, input.orderId, [input.payment], actor, input.drawerOpensOn)
        : null;
    result = { ...after, drawerOpenId };
  });
  tx();
  log.info('Order delivered', {
    id: input.orderId,
    withPayment: !!input.payment,
    ...(input.refusedItem === true ? { refusedItem: true } : {}),
  });
  return result;
}

/** Delivered + Pay with "Customer refused an item" on anything but an outside rider's order (the words the screens show). */
export const REFUSED_ITEM_OUTSIDE_ONLY =
  '"Customer refused an item" is only for an outside rider who brings the money back. Use Refund for this order.';

// -----------------------------------------------------------------------------
// Deleting a test order — the owner only (migration 0043)
// -----------------------------------------------------------------------------

/** The owner's refusals, word for word (the dialog shows them as they are). */
export const TEST_DELETE_REFUSED = {
  gone: "This order is already deleted or can't be found.",
  open: 'This order is still being rung up. Use Discard at Checkout instead.',
  changed: 'This order changed while the window was open. Close it and check the order again.',
  otherTillOrder: 'This order was taken on the other till. Delete it on that till.',
  otherTillPayment: "Part of this order was paid on the other till, so it can't be deleted here. Cancel or refund it instead.",
  fbr: "This sale was sent to FBR, so it can't be deleted. Refund it instead.",
  restock: 'Choose whether to put the stock back.',
  reason: 'Write why this was a test order.',
} as const;

/** What deleting would touch, read in one place so the preview and the delete can't drift. */
export interface TestDeleteFacts {
  order: Order;
  snapshot: OrderSnapshot;
  statusBefore: OrderStatus;
  /** Live payment rows (sales and refunds). */
  payments: Array<{ id: string; method: PaymentMethod; amountCents: number; shiftId: string | null }>;
  /** Live payouts to its outside rider (cash_movements.order_id, 0049): cash that left the drawer for it. */
  payouts: Array<{ id: string; amountCents: number; shiftId: string }>;
  paid: TestDeletePreview['paid'];
  stockStatus: OrderStockStatus | null;
  stockState: TestDeleteStockState;
  cash: TestDeleteShiftCash[];
  web: boolean;
  kitchenSlip: boolean;
}

export type TestDeleteCheck = { ok: false; refusal: string; facts: TestDeleteFacts | null } | { ok: true; facts: TestDeleteFacts };

/**
 * Whether this order may be deleted as a test on this till, and what that
 * would touch. Pure read. The refusals that don't depend on what the owner
 * typed, in order: gone, still a cart, taken on the other till, paid (in
 * part) on the other till — or its outside rider paid from the other till's
 * drawer — sent to FBR in production (any status, or a paper that printed a
 * production number). Same till only: its FBR queue, website import, print
 * jobs and shift cash are all on this till. The cash per shift is net of
 * what the drawer paid its outside rider (the payouts go with the order).
 */
export function checkTestDelete(db: AppDatabase, orderId: string, deviceId: string, nowMs: number = Date.now()): TestDeleteCheck {
  const snapshot = getOrderSnapshot(db, orderId);
  if (!snapshot) return { ok: false, refusal: TEST_DELETE_REFUSED.gone, facts: null };
  const order = snapshot.order;
  const row = db.prepare(`SELECT device_id FROM orders WHERE id = ?`).get(orderId) as { device_id: string };

  const payments = (
    db
      .prepare(
        `SELECT p.id, p.method, p.amount_cents, COALESCE(p.shift_id, o.shift_id) AS shift_id, p.device_id
           FROM payments p JOIN orders o ON o.id = p.order_id
          WHERE p.order_id = ? AND p.deleted_at IS NULL
          ORDER BY p.paid_at, p.id`,
      )
      .all(orderId) as Array<{ id: string; method: PaymentMethod; amount_cents: number; shift_id: string | null; device_id: string }>
  ).map((p) => ({ id: p.id, method: p.method, amountCents: Number(p.amount_cents), shiftId: p.shift_id, deviceId: p.device_id }));

  const paidBy = new Map<PaymentMethod, number>();
  for (const p of payments) paidBy.set(p.method, (paidBy.get(p.method) ?? 0) + p.amountCents);
  const paid = [...paidBy].filter(([, n]) => n !== 0).map(([method, netCents]) => ({ method, netCents }));

  // What the drawer paid its outside rider (a kept charge or a wasted trip),
  // and on which till's shift (cash_movements.shift_id is always set).
  const payoutRows = (
    db
      .prepare(
        `SELECT m.id, m.amount_cents, m.shift_id, COALESCE(s.device_id, m.device_id) AS device_id
           FROM cash_movements m LEFT JOIN shifts s ON s.id = m.shift_id
          WHERE m.order_id = ? AND m.type = 'payout' AND m.deleted_at IS NULL
          ORDER BY m.created_at, m.id`,
      )
      .all(orderId) as Array<{ id: string; amount_cents: number; shift_id: string; device_id: string }>
  ).map((m) => ({ id: m.id, amountCents: Number(m.amount_cents), shiftId: m.shift_id, deviceId: m.device_id }));

  const cashBy = new Map<string, number>();
  for (const p of payments) {
    if (p.method !== 'cash' || !p.shiftId) continue;
    cashBy.set(p.shiftId, (cashBy.get(p.shiftId) ?? 0) + p.amountCents);
  }
  for (const m of payoutRows) cashBy.set(m.shiftId, (cashBy.get(m.shiftId) ?? 0) - m.amountCents);
  const cash: TestDeleteShiftCash[] = [...cashBy]
    .filter(([, n]) => n !== 0)
    .map(([shiftId, netCents]) => {
      const s = db.prepare(`SELECT closed_at FROM shifts WHERE id = ?`).get(shiftId) as { closed_at: string | null } | undefined;
      return { shiftId, open: s !== undefined && s.closed_at === null, netCents };
    });

  const stockStatus = order.status === 'open' ? null : getOrderStockStatus(db, orderId, deviceId, nowMs);
  const stockState: TestDeleteStockState =
    stockStatus === null || stockStatus.state === 'none'
      ? 'none'
      : stockStatus.state === 'out' || stockStatus.state === 'kept'
        ? 'holds'
        : stockStatus.state === 'wasted'
          ? 'wasted_before'
          : 'returned_before';

  const web =
    order.source === 'web' ||
    db.prepare(`SELECT 1 AS x FROM web_order_imports WHERE pos_order_id = ? LIMIT 1`).get(orderId) !== undefined;
  // The kitchen hears of it when the food had not been handed over, the order
  // was not already cancelled (that slip printed then), and a ticket printed
  // or may have (the print log), or is printing now.
  const ticket =
    db
      .prepare(`SELECT 1 AS x FROM document_prints WHERE order_id = ? AND doc_key = 'kitchen' AND copy = 'kitchen' AND deleted_at IS NULL LIMIT 1`)
      .get(orderId) !== undefined ||
    db
      .prepare(
        `SELECT 1 AS x FROM print_queue WHERE order_id = ? AND job_kind = 'kitchen' AND status = 'in_flight'
            AND COALESCE(json_extract(payload_json, '$.cancelled'), 0) = 0 LIMIT 1`,
      )
      .get(orderId) !== undefined;
  const kitchenSlip =
    ticket && order.status !== 'void' && order.status !== 'refunded' && kitchenHearsOfClose(order.status);

  const facts: TestDeleteFacts = {
    order,
    snapshot,
    statusBefore: order.status,
    payments: payments.map(({ deviceId: _d, ...p }) => p),
    payouts: payoutRows.map(({ deviceId: _d, ...m }) => m),
    paid,
    stockStatus,
    stockState,
    cash,
    web,
    kitchenSlip,
  };
  if (order.status === 'open') return { ok: false, refusal: TEST_DELETE_REFUSED.open, facts };
  if (row.device_id !== deviceId) return { ok: false, refusal: TEST_DELETE_REFUSED.otherTillOrder, facts };
  if (payments.some((p) => p.deviceId !== deviceId) || payoutRows.some((m) => m.deviceId !== deviceId)) {
    return { ok: false, refusal: TEST_DELETE_REFUSED.otherTillPayment, facts };
  }
  if (touchedFbrProduction(db, orderId)) return { ok: false, refusal: TEST_DELETE_REFUSED.fbr, facts };
  return { ok: true, facts };
}

/** What the delete dialog shows (orders:testDeletePreview). Throws the "gone" refusal for no such order. */
export function testDeletePreview(db: AppDatabase, orderId: string, deviceId: string, nowMs: number = Date.now()): TestDeletePreview {
  const check = checkTestDelete(db, orderId, deviceId, nowMs);
  const f = check.facts;
  if (!f) throw new Error(TEST_DELETE_REFUSED.gone);
  const s = f.snapshot;
  return {
    orderId,
    orderNumber: s.order.orderNumber,
    status: s.order.status,
    mode: s.order.mode,
    totalCents: s.order.totalCents,
    takenAt: s.order.createdAt,
    takenBy: s.cashierName,
    items: s.items.filter((i) => !i.parentOrderItemId).map((i) => ({ name: i.menuItemName, quantity: i.quantity })),
    paid: f.paid,
    refusal: check.ok ? null : check.refusal,
    stock: { state: f.stockState, lines: f.stockState === 'holds' ? (f.stockStatus?.lines ?? []) : [] },
    cash: f.cash,
    kitchenSlip: f.kitchenSlip,
    web: f.web,
  };
}

export interface DeleteTestOrderInput {
  orderId: string;
  reason: string;
  /** "Put the stock back?" — true yes (not made), false no (made: waste), null when it holds none. */
  restock: boolean | null;
  /** The status the dialog showed. */
  expectStatus: OrderStatus;
  /** The owner whose PIN or password confirmed it (deleted_by). */
  ownerUserId: string;
}

/**
 * Soft-delete an order's live foodpanda terms (order_channel_terms, one live
 * row per order at most), each synced as its row image and audited with the
 * row as it was, action 'delete_test_order'. Inside the caller's
 * transaction. Returns the ids deleted (none for a non-foodpanda order, or
 * one paid before the terms were kept).
 */
function softDeleteChannelTerms(db: AppDatabase, orderId: string, now: string, actorUserId: string): string[] {
  const rows = db
    .prepare(`SELECT * FROM order_channel_terms WHERE order_id = ? AND deleted_at IS NULL ORDER BY id`)
    .all(orderId) as Array<Record<string, unknown> & { id: string }>;
  for (const row of rows) {
    db.prepare(
      `UPDATE order_channel_terms SET deleted_at = ?, updated_at = ?, version = version + 1 WHERE id = ? AND deleted_at IS NULL`,
    ).run(now, now, row.id);
    enqueueSync(db, { entityType: 'order_channel_terms', entityId: row.id, op: 'delete', payload: { id: row.id, deletedAt: now } });
    writeAudit(db, {
      entityType: 'order_channel_terms',
      entityId: row.id,
      action: 'delete_test_order',
      actorUserId,
      before: row,
      after: { deletedAt: now },
    });
  }
  return rows.map((r) => r.id);
}

/**
 * Delete a TEST order, for the owner. One transaction — or nothing:
 *  a. the checks above, then the status the dialog showed, the stock answer
 *     and the reason;
 *  b. stock: what it still holds is settled per the answer ("put it back" =
 *     not made, even after a hand-over that never really happened; "don't"
 *     = made, ALWAYS booked as waste — never left as sale rows, which would
 *     count as food sold with no money). Stock already dealt with at a cancel
 *     or refund stays as it is ('settled_before');
 *  c. every live payment (sales and refunds) soft-deleted, synced and audited;
 *     so is a foodpanda order's kept terms row (order_channel_terms), and
 *     every payout the drawer made to its outside rider (cash_movements);
 *  d. the order soft-deleted with who, why, how and what it did to stock —
 *     its status, lines, discounts, costs, papers and stock rows untouched —
 *     synced, and audited with the full order before;
 *  e. its FBR submissions still waiting (noop / sandbox) skipped.
 * A refusal throws its words and writes nothing.
 */
export function deleteTestOrder(
  db: AppDatabase,
  input: DeleteTestOrderInput,
  actor: Actor & { userId: string },
): TestDeleteResult {
  return db.transaction((): TestDeleteResult => {
    // The refusals in the owner's order: gone, still a cart, moved on since
    // the dialog read it, then the till / FBR checks, then the answers.
    const current = findOrder(db, input.orderId);
    if (!current) throw new Error(TEST_DELETE_REFUSED.gone);
    if (current.status === 'open') throw new Error(TEST_DELETE_REFUSED.open);
    if (current.status !== input.expectStatus) throw new Error(TEST_DELETE_REFUSED.changed);
    const check = checkTestDelete(db, input.orderId, actor.deviceId);
    if (!check.ok) throw new Error(check.refusal);
    const f = check.facts;
    if (f.stockState === 'holds' && typeof input.restock !== 'boolean') throw new Error(TEST_DELETE_REFUSED.restock);
    const reason = (input.reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!reason) throw new Error(TEST_DELETE_REFUSED.reason);
    const before = getOrderSnapshot(db, input.orderId)!;
    const now = nowIso();

    // b. Stock
    let stock: StockSettlement | null = null;
    let deleteStock: TestDeleteStock;
    if (f.stockState === 'holds') {
      stock = settleOrderStock(
        db,
        {
          orderId: input.orderId,
          how: 'test_deleted',
          statusBefore: f.statusBefore,
          foodMade: input.restock === true ? 'not_made' : 'made',
          // One answer for everything, sealed drinks included.
          putBack: [],
          approverUserId: input.ownerUserId,
        },
        actor,
      );
      deleteStock = input.restock === true ? 'put_back' : 'waste';
    } else {
      deleteStock = f.stockState === 'none' ? 'none' : 'settled_before';
    }

    // c. Payments
    for (const p of f.payments) {
      const row = db.prepare(`SELECT * FROM payments WHERE id = ?`).get(p.id) as Record<string, unknown>;
      db.prepare(`UPDATE payments SET deleted_at = ?, updated_at = ?, version = version + 1 WHERE id = ? AND deleted_at IS NULL`).run(
        now,
        now,
        p.id,
      );
      enqueueSync(db, { entityType: 'payments', entityId: p.id, op: 'delete', payload: { id: p.id, deletedAt: now } });
      writeAudit(db, {
        entityType: 'payments',
        entityId: p.id,
        action: 'delete_test_order',
        actorUserId: actor.userId,
        before: row,
        after: { deletedAt: now },
      });
    }

    // c2. A foodpanda order's terms kept at payment (order_channel_terms,
    // 0040): its commission and expected payout are money of their own, like
    // its payments, so they go with them — soft-deleted, synced and audited —
    // and nothing that reads the table by itself can count a test.
    const channelTermsIds = softDeleteChannelTerms(db, input.orderId, now, actor.userId);

    // c3. What the drawer paid its outside rider (0049: a kept charge, a
    // wasted trip) is money of the order too: soft-deleted, synced and
    // audited, so the shift's expected cash no longer takes it out. Its
    // drawer row stays: the drawer log has no delete.
    const cashMovementIds: string[] = [];
    for (const m of f.payouts) {
      const row = db.prepare(`SELECT * FROM cash_movements WHERE id = ?`).get(m.id) as Record<string, unknown>;
      const upd = db
        .prepare(`UPDATE cash_movements SET deleted_at = ?, updated_at = ?, version = version + 1 WHERE id = ? AND deleted_at IS NULL`)
        .run(now, now, m.id);
      if (Number(upd.changes) === 0) continue;
      enqueueSync(db, { entityType: 'cash_movements', entityId: m.id, op: 'delete', payload: { id: m.id, deletedAt: now } });
      writeAudit(db, {
        entityType: 'cash_movements',
        entityId: m.id,
        action: 'delete_test_order',
        actorUserId: actor.userId,
        before: row,
        after: { deletedAt: now },
      });
      cashMovementIds.push(m.id);
    }

    // e. FBR (pure-local): noop / sandbox submissions still waiting are never sent.
    const fbrSkippedIds = skipFbrForOrder(db, input.orderId);

    // d. The order
    const upd = db
      .prepare(
        `UPDATE orders
            SET deleted_at = ?, deleted_by = ?, delete_reason = ?, delete_kind = 'test', delete_stock = ?,
                updated_at = ?, version = version + 1
          WHERE id = ? AND deleted_at IS NULL`,
      )
      .run(now, input.ownerUserId, reason, deleteStock, now, input.orderId);
    if (Number(upd.changes) === 0) throw new Error(TEST_DELETE_REFUSED.gone);
    enqueueSync(db, { entityType: 'orders', entityId: input.orderId, op: 'delete', payload: { id: input.orderId, deletedAt: now } });
    writeAudit(db, {
      entityType: 'orders',
      entityId: input.orderId,
      action: 'delete_test_order',
      actorUserId: actor.userId,
      before,
      after: {
        deletedAt: now,
        deletedBy: input.ownerUserId,
        reason,
        restock: input.restock,
        statusBefore: f.statusBefore,
        deleteStock,
        cashByShift: f.cash,
        paymentIds: f.payments.map((p) => p.id),
        channelTermsIds,
        cashMovementIds,
        fbrSkippedIds,
        web: f.web,
      },
    });
    log.info('Test order deleted', { id: input.orderId, deleteStock, payments: f.payments.length });
    return {
      orderId: input.orderId,
      orderNumber: f.order.orderNumber,
      statusBefore: f.statusBefore,
      deleteStock,
      stock,
      cash: f.cash,
      kitchenSlip: f.kitchenSlip,
      web: f.web,
    };
  })();
}

/**
 * The owner's list of deleted test orders, by when the order was taken,
 * newest deletion first. Read-only; nothing here can bring one back.
 */
export function listDeletedTests(
  db: AppDatabase,
  q: { sinceIso: string; untilIso: string; limit?: number | undefined; offset?: number | undefined },
): DeletedTestsPage {
  const limit = Math.min(Math.max(Math.floor(q.limit ?? 100), 1), 500);
  const offset = Math.max(Math.floor(q.offset ?? 0), 0);
  const where = `o.deleted_at IS NOT NULL AND o.delete_kind = 'test' AND o.created_at >= ? AND o.created_at < ?`;
  const rows = db
    .prepare(
      `SELECT o.id, o.order_number, o.mode, o.status, o.total_cents, o.created_at, o.deleted_at,
              o.delete_reason, o.delete_stock,
              COALESCE(uc.full_name, 'Unknown') AS taken_by, COALESCE(ud.full_name, 'Unknown') AS deleted_by,
              (SELECT COALESCE(SUM(p.amount_cents), 0) FROM payments p WHERE p.order_id = o.id) AS paid_cents,
              (SELECT group_concat(DISTINCT p.method) FROM payments p WHERE p.order_id = o.id AND p.amount_cents > 0) AS methods,
              (SELECT COALESCE(-SUM(m.value_cents), 0) FROM stock_movements m
                WHERE m.ref_order_id = o.id AND m.reason = 'waste' AND m.deleted_at IS NULL) AS waste_cents,
              (SELECT group_concat(oi.quantity || '× ' || oi.menu_item_name, ', ') FROM order_items oi
                WHERE oi.order_id = o.id AND oi.deleted_at IS NULL AND oi.parent_order_item_id IS NULL) AS items
         FROM orders o
         LEFT JOIN users uc ON uc.id = o.cashier_id
         LEFT JOIN users ud ON ud.id = o.deleted_by
        WHERE ${where}
        ORDER BY o.deleted_at DESC, o.id DESC
        LIMIT ? OFFSET ?`,
    )
    .all(q.sinceIso, q.untilIso, limit, offset) as Array<{
    id: string;
    order_number: string;
    mode: OrderMode;
    status: OrderStatus;
    total_cents: number;
    created_at: string;
    deleted_at: string;
    delete_reason: string | null;
    delete_stock: string | null;
    taken_by: string;
    deleted_by: string;
    paid_cents: number;
    methods: string | null;
    waste_cents: number;
    items: string | null;
  }>;
  const totals = db
    .prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(o.total_cents), 0) AS cents FROM orders o WHERE ${where}`)
    .get(q.sinceIso, q.untilIso) as { n: number; cents: number };
  return {
    rows: rows.map((r) => ({
      orderId: r.id,
      orderNumber: r.order_number,
      mode: r.mode,
      status: r.status,
      totalCents: Number(r.total_cents),
      takenAt: r.created_at,
      takenBy: r.taken_by,
      deletedAt: r.deleted_at,
      deletedBy: r.deleted_by,
      reason: r.delete_reason,
      paidCents: Number(r.paid_cents),
      paidMethods: (r.methods ? r.methods.split(',') : []) as PaymentMethod[],
      deleteStock: isTestDeleteStock(r.delete_stock) ? r.delete_stock : null,
      wasteCents: Number(r.waste_cents),
      itemsSummary: r.items ?? '',
    })),
    total: Number(totals.n),
    totalCents: Number(totals.cents),
  };
}
