import type { Cents } from './money.js';
import type { UUID, OrderNumber } from './ids.js';
import type { DiscountSource, FoodpandaDealShare, OfferShare, OrderCameBy } from './shop-settings.js';
import type { MethodRatesBps, MethodTotalsCents } from './tax-by-method.js';
import type { VoucherShare } from './vouchers.js';

// 'dine_in' is retained for historical orders; the POS no longer offers it.
export type OrderMode = 'dine_in' | 'takeaway' | 'delivery' | 'online' | 'foodpanda';
/**
 * Order lifecycle. The board groups these into 5 visible columns:
 *   New             → open, sent_to_kitchen
 *   Preparing       → preparing
 *   Ready           → ready
 *   Out for delivery→ out_for_delivery
 *   Done            → delivered, served, paid
 * void/refunded are hidden from the board (visible under filters).
 */
export type OrderStatus =
  | 'open'
  | 'sent_to_kitchen'
  | 'preparing'
  | 'ready'
  | 'out_for_delivery'
  | 'delivered'
  | 'served'
  | 'paid'
  | 'void'
  | 'refunded';
export type OrderSource = 'pos' | 'web';

/**
 * Delivery rider / driver. Lightweight roster managed in the Riders page.
 * Inactive riders are hidden from the assignment picker but kept for history.
 */
export interface Rider {
  id: UUID;
  name: string;
  phone: string;
  isActive: boolean;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

export type PaymentMethod =
  | 'cash'
  | 'card'
  | 'easypaisa'
  | 'jazzcash'
  | 'bank_transfer'
  /** Settled by the platform (migration 0020) — never drawer cash. Only foodpanda orders use it. */
  | 'foodpanda'
  /**
   * APP CREDIT (phase 2): an app order's Cheese Cash, written only by the main
   * process from orders.app_credit_cents — never drawer cash, never taken from
   * a screen, never in CHANGEABLE_PAYMENT_METHODS.
   */
  | 'app_credit';

export interface Order {
  id: UUID;
  orderNumber: OrderNumber;
  mode: OrderMode;
  status: OrderStatus;
  tableId: UUID | null;
  customerId: UUID | null;
  cashierId: UUID;
  shiftId: UUID;
  source: OrderSource;
  notes: string | null;
  subtotalCents: Cents;
  discountCents: Cents;
  taxCents: Cents;
  totalCents: Cents;
  /**
   * APP CREDIT (phase 2): the Cheese Cash an app order spent
   * (orders.app_credit_cents), settled as an 'app_credit' payment; the amount
   * due is totalCents less it. Absent = 0 (every other order).
   */
  appCreditCents?: Cents;
  /**
   * The bill if paid entirely by card, wallet or bank transfer
   * (orders.digital_total_cents, migration 0052): the same lines and
   * discount shares, taxed at their card rates, stored with the other
   * totals. Absent / null = no card rate on this order: the total is the
   * total. Pay reads it through pos-domain splitTender.
   */
  digitalTotalCents?: Cents | null;
  /**
   * The bill if paid entirely one way, for the ways of paying whose bill
   * differs from the bill by card (orders.method_totals_json, 0.7.45: a
   * rate for each way of paying): {"jazzcash": 115000}. Absent / null =
   * none: every way but cash pays digitalTotalCents (else the total). Read
   * it through billByMethod (tax-by-method.ts).
   */
  methodTotalsCents?: MethodTotalsCents | null;
  /**
   * Written by the sale (0052): the part of the bill before tax that was
   * paid by card / wallet / bank, and the tax on that part (pos-domain
   * splitTender) — what Reports split the tax by. Absent / 0 on a cash
   * sale and on every order from before 0052.
   */
  digitalNetCents?: Cents;
  digitalTaxCents?: Cents;
  /**
   * The tax already inside the order's tax-included lines (orders.included_tax_cents, 0057):
   * taxCents is only the tax ADDED on top (total = subtotal − discount + taxCents holds), so
   * the order's whole tax is taxCents + includedTaxCents. Worked at the cash rates with the
   * other totals, then as the sale's payments settle it (pos-domain settledIncludedTax).
   * Absent / 0 with no such line (every order before 0057).
   */
  includedTaxCents?: Cents;
  /** The part of includedTaxCents paid a way with a rate of its own (beside digitalTaxCents); absent / 0 = none. */
  digitalIncludedTaxCents?: Cents;
  createdAt: string;
  /**
   * When the order first left open (orders.sent_at, migration 0048): Send to
   * kitchen, Pay now or a website order's import. Stamped once, never moved.
   * Absent before 0.7.34 and on an order never sent: read createdAt then.
   */
  sentAt?: string | null;
  paidAt: string | null;
  voidedAt: string | null;
  voidedBy: UUID | null;
  voidReason: string | null;
  // Delivery tracking (set only when applicable):
  assignedRiderId: UUID | null;
  dispatchedAt: string | null;
  deliveredAt: string | null;
  /**
   * What an outside rider keeps of this order (orders.rider_keeps_cents,
   * migration 0049), frozen when it was sent out: its delivery-charge lines
   * as sold, never more than the total; 0 = sent out with no charge to keep.
   * Absent = one of the shop's own riders (Assign rider), not out yet, or an
   * order from before 0.7.34. Read it through isOutsideRiderOrder.
   */
  riderKeepsCents?: Cents | null;
  /**
   * Set only on an order read with its deleted ones (getOrderSnapshot
   * includeDeleted): when and by whom it was deleted, why, and how
   * (migration 0043: 'test' — deleted by the owner as a test order; a
   * discarded draft carries no kind). Deleted orders never reach a screen.
   */
  deletedAt?: string | null;
  deletedBy?: UUID | null;
  deleteReason?: string | null;
  deleteKind?: OrderDeleteKind | null;
  /** What deleting it as a test did to its stock. */
  deleteStock?: TestDeleteStock | null;
  /**
   * How the order came in (orders.came_by, migration 0044): the counter's
   * Walk-in / Phone / WhatsApp chip, or 'website' / 'foodpanda', filled in
   * by the order itself. Absent = not asked, or an order from before 0044.
   * Locked when the order is sent: a change after that needs a manager's PIN
   * and is audited (order-repo setOrderCameBy).
   */
  cameBy?: OrderCameBy | null;
}

/** How an order was deleted: 'test' — the owner deleted it as a test order (0043). */
export type OrderDeleteKind = 'test';

/**
 * What deleting a test order did to its stock:
 *  - put_back: "Yes — put it back": the food was not made, back on the shelf;
 *  - waste: "No — count it as waste": the food was made, booked as waste;
 *  - none: it took no stock (no recipes, or nothing sent);
 *  - settled_before: already put back or wasted when it was cancelled or
 *    refunded — that answer stands.
 */
export type TestDeleteStock = 'put_back' | 'waste' | 'none' | 'settled_before';

export type KitchenStatus = 'pending' | 'preparing' | 'ready' | 'served';

export interface OrderItem {
  id: UUID;
  orderId: UUID;
  menuItemId: UUID | null;
  comboId: UUID | null;
  parentOrderItemId: UUID | null;
  quantity: number;
  unitPriceCents: Cents;
  lineTotalCents: Cents;
  taxCategoryId: UUID;
  notes: string | null;
  kitchenStatus: KitchenStatus;
  /**
   * Never discounted (migration 0047 order_items.no_discount): a snapshot
   * taken when the line was added — its category's answer then
   * (categoryNeverDiscounted), or the website's own flag on a web line; never
   * on a delivery charge. A later change to the category leaves it as it is.
   * Absent / false on every line sold before 0.7.34.
   */
  noDiscount?: boolean;
  /**
   * Its price includes the tax (order_items.tax_included, 0057): a snapshot of the menu item's
   * mark when the line was added. Absent / false = tax added on top (every line before 0057).
   */
  taxIncluded?: boolean;
}

export interface OrderItemModifier {
  id: UUID;
  orderItemId: UUID;
  modifierId: UUID;
  modifierName: string;
  priceDeltaCents: Cents;
  /**
   * One of a deal's fixed parts (a "Comes with" group, isFixedChoiceGroup; v0.7.57), in an order's snapshot only: the
   * kitchen ticket lists it after what was picked. Absent on every other choice.
   */
  fixed?: true;
}

export interface OrderDiscount {
  id: UUID;
  orderId: UUID;
  discountType: 'percent' | 'flat';
  value: number;
  reason: string | null;
  appliedByUserId: UUID;
  approvedByUserId: UUID | null;
  amountCents: Cents;
  /**
   * Where it came from (migration 0040): 'foodpanda' = the shop's standing
   * foodpanda deal, put on automatically; 'offer' = one of the owner's
   * automatic offers (Money & discounts); 'voucher' = a client's voucher,
   * its number and code typed at the till (v0.7.48); null/absent = typed by
   * staff (F3).
   */
  source?: DiscountSource | null;
  /** A foodpanda deal's figures on this order (the whole deal, foodpanda's part). */
  foodpanda?: FoodpandaDealShare | null;
  /** One of the owner's automatic offers (source 'offer'): its name and frozen terms, and whether the cashier took it off. */
  offer?: OfferShare | null;
  /** A client's voucher (source 'voucher', v0.7.48): its number, its batch and the line it is for, as frozen on the row. */
  voucher?: VoucherShare | null;
  /**
   * Whether this discount also came off the order's delivery charge, as
   * FROZEN on its row when it was given (order_discounts.rule_json; pos-domain
   * discountRuleAlsoOffDeliveryCharge), never the live setting. false = worked
   * on and split over the food only: the delivery charge takes none of it
   * (the tax split and the FBR invoice follow). true = over every line, as
   * every discount before the rule existed (a row with no rule reads true).
   */
  alsoOffDeliveryCharge?: boolean;
  /**
   * Whether this discount left the value deals alone (the order lines marked
   * noDiscount), as FROZEN on its row (pos-domain discountRuleScope) and, on
   * the order's newest row, read against the stored bill (storedDiscountScope:
   * false when a till older than the rule re-worked it over the deals too).
   * true = not worked on them, not split over them (the tax split and the FBR
   * invoice follow). false / absent = over them too, as every discount before
   * 0.7.34, the foodpanda deal and a manager's discount on a foodpanda order.
   */
  skipsNoDiscountLines?: boolean;
  /**
   * A Free order (v0.7.36; pos-domain freeOrderRule): 100% off every line,
   * the value deals and the delivery charge included, given with a manager's
   * PIN and a reason (`reason`). Absent = any other discount.
   */
  freeOrder?: boolean;
  /**
   * The order lines (items' ids) this discount came off, when its row says
   * (an order carrying an offer on some categories: OfferRule.lines). The
   * bill's readers split each such discount over these lines only. Absent =
   * every line its scope lets it come off, as always.
   */
  lineIds?: string[];
}

export interface Payment {
  id: UUID;
  orderId: UUID;
  method: PaymentMethod;
  amountCents: Cents;
  tenderedCents: Cents | null;
  referenceNo: string | null;
  receivedByUserId: UUID;
  paidAt: string;
  /** Only on a snapshot read with its deleted rows: this payment was deleted (with its test order). */
  deletedAt?: string | null;
}

/**
 * OrderSnapshot is the read-model handed to print templates, FBR mappers, and
 * report exporters. It carries all the data needed to render an order without
 * doing additional lookups.
 */
export interface OrderSnapshot {
  order: Order;
  items: Array<
    OrderItem & {
      menuItemName: string;
      categoryName: string;
      prepStation: 'kitchen' | 'bar' | 'cold';
      /** Tax rate snapshotted on the line at order time (basis points). */
      taxRateBps?: number;
      /**
       * The line's rate when the bill is paid by card / wallet / bank
       * (order_items.digital_rate_bps_snapshot, 0052), frozen with taxRateBps.
       * Absent / null = none: the line is taxed at taxRateBps however it is paid.
       */
      digitalRateBps?: number | null;
      /**
       * The line's rates for the ways of paying with a rate of their own
       * (order_items.method_rates_snapshot_json, 0.7.45), frozen with the
       * others. Absent / null = none: every way but cash at digitalRateBps.
       */
      methodRatesBps?: MethodRatesBps | null;
      modifiers: OrderItemModifier[];
      /**
       * What a deal is made of, for the kitchen (the owner, 24 Oct 2026: "in the kitchen receipt we
       * don't see … what items are in the deals"): its menu item's description, for a line of a
       * never-discounted (deal) category. Absent on every other line and when it has none.
       */
      dealContents?: string;
      /**
       * A deal line that carries its fixed parts as choices ("Comes with", v0.7.57): its choices are the whole deal, so
       * the kitchen ticket lists them as its parts and leaves out dealContents. Absent otherwise.
       */
      dealPartsListed?: true;
    }
  >;
  discounts: OrderDiscount[];
  payments: Payment[];
  cashierName: string;
  tableLabel: string | null;
  customerName: string | null;
  customerPhone: string | null;
  deliveryAddress: string | null;
  /**
   * The counter's "Order notes" box (orders.delivery_notes): "ring upper
   * bell", "collect by 7pm". Printed on the kitchen ticket and the bill, and
   * shown on the Live Orders card, with the website customer's own note —
   * see orderNotesOf. Absent from a snapshot made before it was read.
   */
  deliveryNotes?: string | null;
  /** Rider snapshot for the order — null until a rider is assigned. */
  rider: { id: UUID; name: string; phone: string } | null;
  /**
   * What the drawer paid the outside rider for this order (migration 0049: a
   * live cash payout with cash_movements.order_id): the delivery charge he
   * kept when the money was settled ('kept': Rider paid, Delivered + Pay, or
   * a prepaid order sent out), or a trip he went on for an order then
   * cancelled ('trip'). amountCents is the payout, `at` when it was paid.
   * Null on an outside-rider order (isOutsideRiderOrder) nothing has been
   * paid out for yet; absent on every other order with no such payout. A
   * refund never takes it back. Read from the oldest live payout: two meet
   * only through a two-till race.
   */
  deliveryChargeToRider?: { amountCents: Cents; at: string; why: 'kept' | 'trip' } | null;
  /**
   * One trip, one fee (the owner, 2 Oct 2026: an order refunded and sent
   * again on the same trip pays the rider one Rs 200, not two): another
   * delivery of this customer's phone, started today, that an outside rider
   * took out and that was refunded in full WHILE STILL ON ITS TRIP (sent
   * out, never delivered) — the drawer already paid him its charge
   * (amountCents, the live payout). Send out then defaults to no delivery
   * charge for him on this order ('Charge again' puts it back). Filled on a
   * delivery still in the kitchen or Ready that has a phone (null when there
   * is none); absent on every other order. An order delivered and refunded
   * later, or a cancelled one paid for a wasted trip, never counts.
   */
  riderPaidEarlier?: { orderId: UUID; orderNumber: OrderNumber; amountCents: Cents } | null;
  /**
   * "Customer refused an item" (order-edit #5): this till took the outside
   * rider's money at Delivered + Pay for the whole bill, and the refused
   * item's part refund settles what he did not bring (the audit after-image
   * of that Delivered + Pay says so; it never syncs, so only this till
   * knows). `refundAt`: when that refund was made — the order's first refund
   * (paid_at of its rows; nothing could be refunded before the order was
   * paid); null = not done yet: the drawer is short by the item until it is
   * (the order says so, and so does the Close shift box). The refund it
   * points at handed out no cash: its slip says so. Absent on every other
   * order.
   */
  refusedItem?: { refundAt: string | null };
  /**
   * Add-on delivery (the owner, 2 Oct 2026: "if its out then it should
   * charge if the rider is not out"): the delivery of the same phone that this
   * order goes with on one trip, so the till left its area's delivery charge
   * off ('Goes with #0042: no second delivery charge'; "Put it back" puts it
   * on). As the main process last settled it (the order's delivery_area
   * audit row recorded charged 'add_on_off'); null when the charge follows
   * the area as usual, or was put back. The next area, phone or customer
   * save settles it again (a first delivery gone out by then is a new trip).
   * Filled on an open counter delivery; absent on every other order.
   */
  addOnTo?: { orderId: UUID; orderNumber: OrderNumber } | null;
  /**
   * An add-on delivery that now goes alone: the till left this order's
   * delivery charge off because it went with the same customer's delivery
   * `orderNumber` (its delivery_area audit row recorded charged
   * 'add_on_off'), and that delivery is no longer here — cancelled,
   * refunded, delivered or closed, or deleted — while this one is still in
   * the kitchen or Ready. It makes its own trip with no delivery charge on
   * its bill: Send out and Assign rider say so ('#0042 is no longer here:
   * this order goes alone with no delivery charge.'), and Send out can pay
   * the outside rider `feeCents` for the trip from the drawer (the area's
   * charge that was left off; 0 when it was not recorded). Null when the
   * charge is on the bill, or that delivery is still in the shop or out.
   * Filled on a counter delivery still in the kitchen or Ready; absent on
   * every other order. Only the till that rang it knows (the audit row never
   * syncs).
   */
  goesAlone?: { orderId: UUID; orderNumber: OrderNumber; feeCents: Cents } | null;
  /**
   * Once a day per phone (order-edit #12: cancel first, then ring again):
   * the order of this customer's phone, started today and still in the
   * kitchen, Ready or out for delivery, that holds the once-a-day offer this
   * order would get. Cancelled (unpaid) or refunded in full (`paid`), it
   * lets the offer go, and the offer goes on here at the next cart change:
   * the cart says 'Cancel #0042 first to keep the offer' / 'Refund #0042
   * first to keep the offer'. Null when there is none, or the order has no
   * phone saved or already has a discount. Filled on an open counter order;
   * absent on every other order.
   */
  offerHeldBy?: { orderId: UUID; orderNumber: OrderNumber; paid: boolean } | null;
  /**
   * Only on orders:listActive, from this till's print queue: the kitchen
   * ticket did not print and nothing has printed it since (Live Orders'
   * "Ticket not printed"). Absent everywhere else.
   */
  kitchenTicketNotPrinted?: boolean;
}
/**
 * The owner changes how a paid order was paid (v0.7.42; the owner, 8 Oct 2026:
 * "admin be able to change payment method after the order have done so this
 * issues can be resolve after at closing"). Between these only: foodpanda
 * settles its own orders, so never to or from it.
 */
export const CHANGEABLE_PAYMENT_METHODS = ['cash', 'card', 'easypaisa', 'jazzcash', 'bank_transfer'] as const;
export type ChangeablePaymentMethod = (typeof CHANGEABLE_PAYMENT_METHODS)[number];

/**
 * One other way a payment could have been paid, before it is changed (0.7.45:
 * Change payment shows it on its buttons): the payment's amount and the
 * order's total that way — or why it can't be.
 */
export type PaymentChangeOption =
  | { method: ChangeablePaymentMethod; amountCents: number; totalCents: number }
  | { method: ChangeablePaymentMethod; refusal: string };

/** A payment's method changed: the order as it is now, and the closed shift whose drawer followed. */
export interface PaymentMethodChanged {
  snapshot: OrderSnapshot;
  /**
   * The payment's shift was already closed and its cash moved (cash to card,
   * say): that shift's "should be in the drawer" and difference were put
   * right with it. Null: the shift is still open (its figures follow by
   * themselves), or no cash moved (card to JazzCash).
   */
  closedShift: {
    shiftId: string;
    openedAt: string;
    expectedCashCents: number;
    varianceCents: number;
    previousVarianceCents: number;
  } | null;
  /**
   * The bill was worked out again for the new way of paying (0.7.45: a card
   * rate, or a way with a rate of its own): the payment's amount and the
   * order's total before and after. Null / absent: the amount stayed.
   */
  rebilled?: {
    amountBeforeCents: number;
    amountAfterCents: number;
    totalBeforeCents: number;
    totalAfterCents: number;
  } | null;
}

/**
 * The till's tag in front of a website customer's note, as the web bridge
 * stores it in orders.notes: "[web] …" / "[web pick-up] …", or the tag alone
 * when the customer wrote nothing ("[web order]", "[web pick-up order]").
 */
const WEB_NOTE_TAG = /^\[web(?: pick-up)?(?: order)?\]\s*/i;

/**
 * What was written for the WHOLE order — not one item (each line's allergy /
 * special-request note stays on its line) — for the kitchen ticket, the bill
 * and receipt, and the Live Orders card, the same way for every order:
 *  - the order's own note (orders.notes). For a website order that is the
 *    customer's "Directions for the rider" / "Notes for the counter", without
 *    the till's "[web]" tag; the tag alone is not a note (the card's Web
 *    badge and the kitchen ticket's WEBSITE line say where it came from);
 *  - the counter's "Order notes" box (orders.delivery_notes).
 * Trimmed; empty ones left out; the same words never twice.
 */
export function orderNotesOf(s: {
  order: Pick<Order, 'notes' | 'source'>;
  deliveryNotes?: string | null;
}): string[] {
  const own = (s.order.notes ?? '').trim();
  const fromOrder = s.order.source === 'web' ? own.replace(WEB_NOTE_TAG, '').trim() : own;
  const fromCounter = (s.deliveryNotes ?? '').trim();
  const notes: string[] = [];
  if (fromOrder) notes.push(fromOrder);
  if (fromCounter && fromCounter !== fromOrder) notes.push(fromCounter);
  return notes;
}

/** Who a website order was taken by, on paper. */
export const WEBSITE_CASHIER_NAME = 'Website';

/**
 * Who took the order, as the papers print it: "Cashier: …" on a bill, a
 * receipt or a refund slip, and the name on a kitchen ticket. A website
 * order says "Website". The till files a website order under its first
 * owner login (web-orders-bridge resolveActor), because orders.cashier_id
 * must name a user; that stays as it is for the audit trail, and only the
 * paper says where the order came from. It is decided from the order
 * itself, so a reprint of an old website order says "Website" too.
 */
export function paperCashierName(s: { order: Pick<Order, 'source'>; cashierName: string }): string {
  return s.order.source === 'web' ? WEBSITE_CASHIER_NAME : s.cashierName;
}

/**
 * The order went out with an outside rider (Send out): it carries what he
 * keeps (Order.riderKeepsCents, 0 included). False for one of the shop's own
 * riders (Assign rider: he brings back the full bill), an order not out yet,
 * and every order from before 0.7.34.
 */
export function isOutsideRiderOrder(o: { readonly riderKeepsCents?: number | null }): boolean {
  return typeof o.riderKeepsCents === 'number';
}

/**
 * The money came at or after the food left (paid_at >= dispatched_at): an
 * outside rider paid the shop while out, or it was paid at the door — not a
 * customer who paid before it left. The ONE comparison for "paid before it
 * left" against "the rider paid while out": the papers, the Refund box and
 * the till's settlement lock all use it, so they can never disagree on the
 * same order. The till's stamps keep it true to what happened whatever two
 * tills' clocks say: Send out (or Assign rider) on an order already paid
 * stamps dispatched_at strictly after its paid_at, and Rider paid's or
 * Delivered + Pay's paid_at is never before dispatched_at (order-repo
 * leftAtFor / notBeforeItLeft). False when either time is missing or
 * unreadable.
 */
export function paidAfterItLeft(o: { readonly paidAt: string | null; readonly dispatchedAt: string | null }): boolean {
  if (!o.paidAt || !o.dispatchedAt) return false;
  const paid = Date.parse(o.paidAt);
  const left = Date.parse(o.dispatchedAt);
  return Number.isFinite(paid) && Number.isFinite(left) && paid >= left;
}
