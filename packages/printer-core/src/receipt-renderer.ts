/**
 * Renders an order to a printable ESC/POS byte buffer. Pure function — given
 * the same snapshot + branding, you always get the same bytes.
 *
 * Layout (80mm / 48 cols):
 *
 *      ****************************************   <- only on a DUPLICATE
 *                    DUPLICATE
 *      Reprint #1 | 25/05/2026 19:52 | by Sana
 *      Original: 25/05/2026 19:35
 *      ****************************************
 *               [ shop logo ]         <- or CHEESE O CLOCK, big, when no
 *      Pakistani Pizza · Cafe            logo prints (never both)
 *
 *                  RECEIPT            <- or BILL - NOT PAID / REFUND /
 *                 DUPLICATE              CANCELLED ORDER
 *
 *      Order #20260525-0042   Dine-in T-3
 *      Cashier: Ali Akbar     25/05/2026 19:35
 *      ----------------------------------------
 *      1x Pepperoni Pizza               1,499.00
 *           Large (12")
 *           Stuffed Crust              + 200.00
 *           Extra Cheese               + 150.00
 *      ----------------------------------------
 *      Subtotal                         1,849.00
 *      Discount (Friend & family)         -200.00
 *      Tax (16%)                          263.84
 *      ============= DUPLICATE ================
 *      TOTAL                            1,912.84
 *      ----------------------------------------
 *      Cash                             2,000.00
 *      Tendered                         2,000.00
 *      Change                              87.16
 *
 *      PAID - CASH (DUPLICATE)
 *
 *            F-10, Islamabad          <- the shop's address, phone and
 *            +92 ...                     website: at the bottom, on every
 *            cheeseoclock.net            paper (owner 2026-09-27)
 *           Thank you — visit us again!
 *           Insta @example               <- the owner's extra lines (up to
 *                                           three; receipt and bill only)
 *
 *           FBR block (live FBR only)
 *        ** DUPLICATE - Reprint #1 **
 *
 * A delivery order with a delivery charge prints the owner's delivery bill
 * (2 Oct 2026: "Food / Sales tax / FOOD TOTAL (with tax) / Delivery charge /
 * CUSTOMER PAYS") in place of Subtotal / Tax / TOTAL, from shared-types
 * deliveryBillOf; the "1x Delivery Charge (Rs 200)" item row is left out (the
 * charge prints once, under FOOD TOTAL). With the charge zero-rated:
 *
 *      1x Big Two                       3,600.00
 *      1x Fries                           300.00
 *      ----------------------------------------
 *      Food                             3,900.00
 *      Sales tax 15%                      585.00
 *      FOOD TOTAL (with tax)         Rs 4,485.00
 *      Delivery charge                    200.00
 *      ========================================
 *      CUSTOMER PAYS                 Rs 4,685.00
 *
 * and with it taxed at 15%, as the live menu has it (owner, Q1: the charge
 * keeps its tax; the outside rider keeps exactly the Rs 200):
 *
 *      Food                             3,900.00
 *      Sales tax 15%                      585.00
 *      Sales tax on delivery 15%           30.00
 *      FOOD TOTAL (with tax)         Rs 4,515.00
 *      Delivery charge                    200.00
 *      ========================================
 *      CUSTOMER PAYS                 Rs 4,715.00
 *
 * Every other order (and a delivery with no charge, or one whose total is
 * below its charge) keeps Subtotal / Tax / TOTAL, byte for byte.
 *
 * An order sent out with an outside rider (Send out; Order.riderKeepsCents):
 * its SHOP COPY alone says, under CUSTOMER PAYS (TOTAL on the old layout),
 * what the rider keeps and hands in, from the figure Send out froze:
 *
 *      CUSTOMER PAYS                 Rs 4,715.00
 *      Outside rider keeps                200.00
 *      RIDER GIVES THE SHOP          Rs 4,515.00   <- RIDER PAID THE SHOP once
 *                                                     he has paid
 *
 * When he paid the shop while still out (riderSettledWhileOut) the customer
 * has not paid anyone yet: both copies stay the BILL, TO COLLECT what he
 * collects at the door (the total less a refund made while he is out).
 */

import type {
  DeliveryBill,
  DrawerSettings,
  KitchenChange,
  KitchenChangeLine,
  OrderSnapshot,
  PrinterWidth,
  ReceiptCopy,
} from '@cheeseoclock/shared-types';
import {
  RECEIPT_EXTRA_LINES_MAX,
  deliveryBillOf,
  discountBillLabel,
  isDeliveryChargeLine,
  isLeaveOutChoice,
  isOutsideRiderOrder,
  orderNotesOf,
  paidAfterItLeft,
  paperCashierName,
  paperClock,
  paperDateTime,
  paperDayMonthClock,
  riderKeepsNothingWhy,
  salesTaxLabel,
  billsByMethod,
  ownRateWaysOf,
  ownRatesOf,
  RATED_PAYMENT_METHODS,
  waysOnPaper,
} from '@cheeseoclock/shared-types';
import { EscPosBuilder, wrap, qrCode, toPrinterAscii } from './escpos.js';
import { paperMoney } from './paper-money.js';
import {
  centreOnPaper,
  isPrintableLogo,
  isValidMonoRaster,
  logoBox,
  type MonoRaster,
} from './logo-raster.js';

export interface ReceiptBranding {
  /** Printed big at the top only when no logo prints: a paper is never nameless. */
  storeName: string;
  /** Under the logo (or the name). */
  storeTagline?: string;
  /** The address: at the bottom. */
  branchLine?: string;
  /** At the bottom, under the address. */
  phoneLine?: string;
  /** The shop's website ("cheeseoclock.net"): at the bottom, under the phone. */
  websiteLine?: string;
  /** The thank-you line, under the website (a receipt or bill for the customer only). */
  footerLine?: string;
  /**
   * The owner's own lines under the thank-you line (Settings → Shop & logo:
   * Instagram, the Wi-Fi password, an offer): on the customer's receipt and
   * bill only, exactly where the thank-you line prints. None (the default)
   * prints the paper exactly as before.
   */
  extraLines?: readonly string[];
}

/** The thank-you line when the shop set none. */
export const DEFAULT_FOOTER_LINE = 'Thank you — visit us again!';

/**
 * The extra lines as they print, in order: each trimmed, empty ones left
 * out, at most RECEIPT_EXTRA_LINES_MAX (the till refuses more; this only
 * keeps a stray value from printing a long tail). Each wraps onto the next
 * row like the thank-you line. The Settings preview shows these too.
 */
export function receiptExtraLines(branding: Pick<ReceiptBranding, 'extraLines'>): string[] {
  return (branding.extraLines ?? [])
    .map((l) => (typeof l === 'string' ? l.trim() : ''))
    .filter((l) => l !== '')
    .slice(0, RECEIPT_EXTRA_LINES_MAX);
}

/**
 * The shop's lines at the top of a customer paper (owner 2026-09-27: "on
 * top logo and tagline"). The logo is the shop's name there: when it prints,
 * the plain name line is left off. With no logo on paper (none set, one that
 * can't print, "Logo on receipts" off) the name prints instead, so a paper is
 * never nameless. The Settings preview lays itself out from this too.
 */
export function receiptHeadLines(
  branding: Pick<ReceiptBranding, 'storeName' | 'storeTagline'>,
  logoPrinted: boolean,
): { name: string | null; tagline: string | null } {
  const name = branding.storeName.trim();
  const tagline = branding.storeTagline?.trim() ?? '';
  return { name: logoPrinted || !name ? null : name, tagline: tagline || null };
}

/**
 * The shop's lines at the bottom of every customer paper, in order: the
 * address, the phone, the website — each only when it is set. The thank-you
 * line (where the paper has one) comes after them.
 */
export function receiptShopLines(branding: Pick<ReceiptBranding, 'branchLine' | 'phoneLine' | 'websiteLine'>): string[] {
  return [branding.branchLine, branding.phoneLine, branding.websiteLine]
    .map((l) => l?.trim() ?? '')
    .filter((l) => l !== '');
}

/**
 * Which paper a customer-facing job prints as. Decided when it prints, from
 * the order as it is then — never from the button that was pressed:
 *  - receipt: money was taken (PAID), or the order was refunded;
 *  - bill:    money is still owed (BILL - NOT PAID) — by the customer: an
 *             order the outside rider paid the shop for while still out
 *             stays a bill (riderSettledWhileOut);
 *  - refund:  the slip for one refund (the job says so — reason 'refund');
 *  - void:    the order was cancelled (CANCELLED ORDER, nothing to pay).
 */
export type ReceiptDocument = 'receipt' | 'bill' | 'refund' | 'void';

/**
 * The outside rider paid the shop while he is still out (Send out asks "Has
 * the rider paid the shop?" — "Paid now", owner 2 Oct 2026): a delivery sent
 * out with an outside rider (it carries what he keeps, riderKeepsCents),
 * still out for delivery, and paid at or after it left. The customer has
 * paid nobody yet, so his paper is still the BILL: TO COLLECT, Pay the rider.
 *
 * Read from the order's own facts only, so the paper is the same whether the
 * rider paid before or after the bill printed, and however often the printer
 * retried. A customer who paid before the food left (not paidAfterItLeft:
 * the one rule, shared-types) is prepaid, not this; once delivered (status
 * paid) the paper is a receipt again. The Refund box reads this too.
 */
export function riderSettledWhileOut(
  order: Pick<OrderSnapshot['order'], 'mode' | 'status' | 'paidAt' | 'dispatchedAt' | 'riderKeepsCents'>,
): boolean {
  if (order.mode !== 'delivery' || !isOutsideRiderOrder(order) || order.status !== 'out_for_delivery') return false;
  return paidAfterItLeft(order);
}

/**
 * Where the cash of one refund went, as the SHOP COPY of its slip says it
 * (null: to the customer, as every refund before v0.7.34):
 *  - 'none': the refund that settles "Customer refused an item" at Delivered
 *    + Pay (OrderSnapshot.refusedItem, its refundAt): the rider brought that
 *    much less, so no cash leaves the drawer for it;
 *  - 'rider': an outside rider's order he paid the shop for while out
 *    (paidAfterItLeft), refunded before it was delivered: the money went back
 *    through him, and he collects that much less at the door.
 * `refundAt` is the paid_at the refund's rows share. Read from the order's
 * own facts, so a slip printed late still says what happened then.
 */
export function refundHandOver(s: OrderSnapshot, refundAt: string): 'rider' | 'none' | null {
  if (s.refusedItem?.refundAt === refundAt) return 'none';
  const { order } = s;
  if (order.mode !== 'delivery' || !isOutsideRiderOrder(order) || !paidAfterItLeft(order)) return null;
  const refunded = Date.parse(refundAt);
  if (!Number.isFinite(refunded)) return null;
  const delivered = order.deliveredAt ? Date.parse(order.deliveredAt) : NaN;
  return Number.isFinite(delivered) && refunded >= delivered ? null : 'rider';
}

/**
 * The paper an order prints as now (a refund slip is chosen by its job, not
 * here). A cancelled order never prints as a receipt or a bill; an order
 * nobody has paid for yet is a bill, even when its total is 0 — and so is
 * one only its outside rider has paid for, while he is still out.
 */
export function receiptDocumentFor(s: OrderSnapshot): 'receipt' | 'bill' | 'void' {
  if (s.order.status === 'void') return 'void';
  if (riderSettledWhileOut(s.order)) return 'bill';
  if (s.order.paidAt || s.order.status === 'refunded') return 'receipt';
  return 'bill';
}

/**
 * How a paper that is not the first of its kind is marked. Worked out by the
 * spooler from the print log (document_prints), never from which button was
 * pressed:
 *  - reprint: someone pressed a reprint button — "DUPLICATE / Reprint #N";
 *  - copy:    printed again by the till itself (e.g. the dispatch bill after
 *             the counter already printed one) — "DUPLICATE / Copy #N";
 *  - retry:   the printer failed mid-way on this same job, so the first try
 *             may have printed — "DUPLICATE / Printer retry";
 *  - late:    the FIRST paper of this document, printed by hand well after
 *             the sale — not a duplicate, but it says when and by whom.
 */
export type CopyStampKind = 'reprint' | 'copy' | 'retry' | 'late';

export interface CopyStamp {
  kind: CopyStampKind;
  /** reprint: which reprint (1 = the first); copy: which paper (2 = the second). */
  number: number;
  /** When this paper prints. */
  printedAt: Date;
  /** Who asked for it (a reprint, or a late first print). */
  byName?: string | null;
  /** The manager whose PIN or password allowed it. */
  approvedByName?: string | null;
  /** When the first paper of this document went out (unknown for one an older version printed). */
  firstPrintedAt?: Date | null;
  /** The first paper carrying the FBR invoice number; the earlier one printed without it. */
  fbrCopy?: boolean;
  /**
   * The print log could not be read when this paper was pressed for by hand,
   * so which copy it is is not known: it still says DUPLICATE (a paper pressed
   * for by hand is never passed off as an original), just without a number —
   * "DUPLICATE / Reprint | time | by X" and "** DUPLICATE **".
   */
  numberUnknown?: boolean;
}

/** A stamp that makes the paper a DUPLICATE (every kind but a late first print). */
export function isDuplicateStamp(stamp: CopyStamp | null | undefined): stamp is CopyStamp {
  return !!stamp && stamp.kind !== 'late';
}

/** FBR's number for this paper, or why a live till has none yet. */
export interface FbrPrint {
  irn: string;
  qrPayload?: string | null;
  /** Sandbox: a test number, not a tax invoice (no QR). */
  test?: boolean;
}

/** One refund, for its slip. Amounts are positive (what went back). */
export interface RefundSlipInfo {
  refundedAt: Date;
  rows: Array<{ method: string; amountCents: number }>;
  reason: string | null;
  refundedByName: string | null;
  approvedByName: string | null;
  /** Everything refunded on the order so far, this refund included. */
  totalRefundedCents: number;
  /** The debit note for this refund once FBR issued it (customer copy only). */
  debitNote?: (FbrPrint & { saleIrn?: string | null }) | null;
  /** Live FBR, the sale was fiscalised, and the debit note is not issued yet. */
  debitNoteMissing?: 'pending' | 'failed' | null;
  /**
   * Where the cash went when it was not to the customer (refundHandOver):
   * the SHOP COPY then says "Given to the rider", or "No cash handed out"
   * with no signature line. Absent: "Customer received", as before.
   */
  handedTo?: 'rider' | 'none' | null;
}

/** Who cancelled an order, when and why — for the cancelled-order and kitchen CANCELLED slips. */
export interface CancelInfo {
  at: Date | null;
  byName?: string | null;
  reason?: string | null;
}

export interface RenderReceiptOpts {
  width?: PrinterWidth;
  branding: ReceiptBranding;
  /** The paper to print (default: receiptDocumentFor the order). 'refund' needs `refund`. */
  document?: ReceiptDocument;
  /** DUPLICATE (or late-print) marking, from the print log. None on an original. */
  stamp?: CopyStamp | null;
  /** The refund this slip is for (document 'refund'). */
  refund?: RefundSlipInfo;
  /** Who cancelled the order, when and why (document 'void'). */
  cancelled?: CancelInfo | null;
  /**
   * The bill printed again after an Edit order (v0.7.36): ORDER CHANGED and
   * "This replaces the earlier bill" under the title, so the paper the
   * customer or rider already holds is not the one they go by.
   */
  orderChanged?: boolean;
  /**
   * FBR is live but this receipt has no invoice number: 'pending' prints
   * "not yet issued", 'failed' prints "not issued". Leave both this and `fbr`
   * out in noop mode: then nothing about FBR is printed at all.
   */
  fbrMissing?: 'pending' | 'failed' | null;
  /**
   * Pulse the cash drawer at the end of the receipt. The till no longer uses
   * this: a cash payment sends the pulse as its own job, first, so the drawer
   * opens at once instead of after the logo, the FBR wait and the kitchen
   * ticket (see print-spooler.ts).
   */
  openDrawer?: boolean;
  /** Which pin and pulse length the drawer wants (default pin 2, 50 ms). */
  drawer?: DrawerSettings;
  /** Cut paper after printing — default true. Disable for a previewing/test print. */
  cutPaper?: boolean;
  /** FBR Digital Invoicing data once the worker has submitted (live modes only). */
  fbr?: FbrPrint;
  /**
   * 'shop' prints the same receipt with a SHOP COPY banner and a "Received by"
   * signature line, and leaves out the fiscal QR (the customer's copy carries
   * it). Default 'customer'.
   */
  copy?: ReceiptCopy;
  /**
   * Shop logo for the top, as made for this paper width. Skipped when
   * missing, malformed, blank, too dark or too big for this paper — the
   * receipt then prints exactly as it would without one.
   */
  logo?: MonoRaster | null;
}

/** Gap between the logo and the line under it (ESC J units: about 2 mm). */
export const LOGO_GAP_DOTS = 16;

/**
 * Put the logo on the page, centred across the full paper width. Never
 * throws: with a missing or unusable picture nothing is written and it
 * returns false, so a logo can never be the reason a print fails.
 *
 * Right after the picture the printer is reset (ESC @) and centring set
 * again. A printer that prints pictures has finished it by then; one that
 * can't read GS v 0 takes the picture bytes as text and commands, and the
 * reset stops those from turning the rest of the bill upside down, inverted
 * or oversized.
 */
export function appendLogo(
  b: EscPosBuilder,
  logo: MonoRaster | null | undefined,
  width: PrinterWidth,
): boolean {
  try {
    if (!logo || !isPrintableLogo(logo, width)) return false;
    const onPaper = centreOnPaper(logo, logoBox(width).maxWidth);
    if (!isValidMonoRaster(onPaper)) return false;
    b.align('center').rasterImage(onPaper).reset().align('center').feedDots(LOGO_GAP_DOTS);
    return true;
  } catch {
    return false;
  }
}

const MODE_LABEL: Record<OrderSnapshot['order']['mode'], string> = {
  dine_in: 'Dine-in',
  takeaway: 'Takeaway',
  delivery: 'Delivery',
  online: 'Online',
  foodpanda: 'Foodpanda',
};

const METHOD_LABEL: Record<string, string> = {
  cash: 'Cash',
  card: 'Card',
  easypaisa: 'EasyPaisa',
  jazzcash: 'JazzCash',
  bank_transfer: 'Bank Transfer',
  foodpanda: 'Foodpanda',
  app_credit: 'Cheese Cash (app)',
};

/**
 * Cheese Cash (app) an app order spent (0058; the rewards app's phase 2):
 * whole paisa, 0 on every other order — whose paper is then byte for byte as
 * before. The bill keeps its whole total (and its tax); the credit prints as
 * its own line under it, and what the customer pays is the total less it.
 * Its settlement (a payment row 'app_credit') is that line, never money taken.
 */
const APP_CREDIT_PAPER = 'Cheese Cash (app)';

function appCreditOnPaper(order: OrderSnapshot['order']): number {
  const v = order.appCreditCents;
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? Math.min(v, order.totalCents) : 0;
}

/** The credit under the bill's total (0058): "Cheese Cash (app)  - 200.00". None: no line. */
function appendAppCreditLine(b: EscPosBuilder, order: OrderSnapshot['order']): void {
  const credit = appCreditOnPaper(order);
  if (credit > 0) b.bold(true).line(APP_CREDIT_PAPER, `- ${money(credit)}`).bold(false);
}

/** Is a payment row the credit's settlement (not money the customer handed over)? */
function isCreditRow(p: { method: string }): boolean {
  return p.method === 'app_credit';
}

/** Money rows only: never the credit's own rows (its reversal on a refund is no money handed back). */
function moneyRows<P extends { method: string }>(rows: ReadonlyArray<P>): P[] {
  return rows.filter((p) => !isCreditRow(p));
}

/**
 * A refund's Cheese Cash (app) going back to the app: "Cheese Cash (app) back to the app  200.00". None: no line.
 * The rows as a refund slip lists them (what went back, above 0) or as the order's payments (the reversal, below 0).
 */
function appendCreditBackLine(b: EscPosBuilder, rows: ReadonlyArray<{ method: string; amountCents: number }>): void {
  const back = Math.abs(sumOf(rows.filter((p) => isCreditRow(p))));
  if (back > 0) b.line(`${APP_CREDIT_PAPER} back to the app`, money(back));
}

/**
 * One customer-facing paper: a RECEIPT, a BILL - NOT PAID, a REFUND slip or
 * a CANCELLED ORDER slip, customer or SHOP COPY, original or DUPLICATE.
 *
 * Top to bottom: DUPLICATE band, logo (or the shop name when no logo
 * prints), tagline, TITLE (and its sub-line), DUPLICATE (again, inside the
 * body, so tearing the ends off doesn't leave an "original"), SHOP COPY,
 * order details, customer / rider, the order's notes, items, totals, payments and refunds, the
 * state line (PAID - CASH / TO COLLECT / REFUNDED), the rider note, the
 * signature line (shop copy), the bottom stamp, the shop's address, phone and
 * website, thank-you, FBR, DUPLICATE footer, cut. Everything between the two
 * DUPLICATE marks is exactly what the original said: same order number,
 * times, amounts, FBR number and QR.
 *
 * The totals of a delivery with a delivery charge are the delivery bill
 * (deliveryBillOf), on the receipt and the bill, customer and shop copy
 * alike. Zero-rated charge: Food 3,900.00 / Sales tax 15% 585.00 / FOOD
 * TOTAL (with tax) Rs 4,485.00 / Delivery charge 200.00 / CUSTOMER PAYS Rs
 * 4,685.00. Taxed charge: Food 3,900.00 / Sales tax 15% 585.00 / Sales tax on
 * delivery 15% 30.00 / FOOD TOTAL (with tax) Rs 4,515.00 / Delivery charge
 * 200.00 / CUSTOMER PAYS Rs 4,715.00. The figures are the stored ones: FOOD
 * TOTAL + Delivery charge = CUSTOMER PAYS = the order's total.
 */
export function renderReceipt(
  snapshot: OrderSnapshot,
  opts: RenderReceiptOpts,
): Uint8Array {
  const width: PrinterWidth = opts.width ?? 48;
  const half = width / 2;
  const b = new EscPosBuilder(width);
  const doc: ReceiptDocument =
    opts.document === 'refund' && !opts.refund ? receiptDocumentFor(snapshot) : (opts.document ?? receiptDocumentFor(snapshot));
  const shopCopy = opts.copy === 'shop';
  const stamp = opts.stamp ?? null;
  const dup = isDuplicateStamp(stamp) ? stamp : null;

  b.align('center');
  if (dup) appendDuplicateBand(b, dup, width);

  // Header — the logo, then the tagline under it (owner 2026-09-27). The logo
  // is the shop's name here, so with it on paper the plain name line is left
  // off; with no logo on paper the name prints large instead — a paper is
  // never nameless. Every copy gets the same header: customer receipt, shop
  // copy, delivery bill, refund slip, cancelled order, reprint. Kitchen
  // tickets never carry it. Free text from settings, so every line is
  // word-wrapped here rather than broken by the printer at the paper edge;
  // double-size glyphs take two columns each. The address, phone and website
  // go at the bottom (receiptShopLines, below).
  const head = receiptHeadLines(opts.branding, appendLogo(b, opts.logo, width));
  b.align('center');
  if (head.name) {
    b.doubleSize(true).bold(true).wrappedText(head.name, half);
    b.doubleSize(false).bold(false);
  }
  if (head.tagline) b.wrappedText(head.tagline);
  b.newline();

  // What this paper IS, before anything else can be misread.
  appendTitle(b, doc, snapshot, opts.refund, width);
  if (dup) {
    b.bold(true).doubleHeight(true).text('DUPLICATE').newline();
    b.doubleHeight(false).bold(false);
  }
  if (stamp?.kind === 'late') {
    const who = stamp.byName ? ` by ${stamp.byName}` : '';
    b.bold(true).wrappedText(`Printed later: ${formatDateTime(stamp.printedAt)}${who}`).bold(false);
    if (stamp.approvedByName) b.wrappedText(`Approved by: ${stamp.approvedByName}`);
  }
  if (opts.orderChanged && doc !== 'void' && doc !== 'refund') {
    b.bold(true).doubleHeight(true).text('ORDER CHANGED').newline();
    b.doubleHeight(false).wrappedText('This replaces the earlier bill').bold(false);
  }
  if (shopCopy) {
    b.bold(true).doubleHeight(true).text('SHOP COPY').newline();
    b.bold(false).doubleHeight(false);
  }
  b.newline();

  b.align('left');
  if (doc === 'void') {
    appendCancelledBody(b, snapshot, opts.cancelled ?? null, width);
  } else if (doc === 'refund' && opts.refund) {
    appendRefundBody(b, snapshot, opts.refund, shopCopy, width);
  } else {
    appendSaleBody(b, snapshot, doc === 'bill' ? 'bill' : 'receipt', dup, shopCopy, width);
  }

  // The shop's address, phone and website, on every paper, then the
  // thank-you: on a receipt and a bill (not once the sale was refunded in
  // full), never on the shop's own copy, a refund slip or a cancelled order.
  // The owner's extra lines go under the thank-you, on exactly those papers.
  b.align('center');
  const shopLines = receiptShopLines(opts.branding);
  for (const line of shopLines) b.wrappedText(line);
  const thanks =
    !shopCopy && (doc === 'bill' || (doc === 'receipt' && snapshot.order.status !== 'refunded'));
  if (thanks) {
    b.wrappedText(opts.branding.footerLine?.trim() || DEFAULT_FOOTER_LINE);
    for (const line of receiptExtraLines(opts.branding)) b.wrappedText(line);
  }
  if (thanks || shopLines.length > 0) b.newline();

  // FBR: the customer's copy of a receipt carries the sale invoice; the
  // customer's copy of a refund slip carries the debit note. A bill, a
  // cancelled order and the shop copy never carry one. In noop mode (the
  // default) nothing about FBR is printed — no promise of a QR to come.
  if (!shopCopy && doc === 'receipt') {
    appendFbrInvoice(b, opts.fbr ?? null, opts.fbrMissing ?? null);
  } else if (!shopCopy && doc === 'refund' && opts.refund) {
    appendFbrDebitNote(b, opts.refund);
  }

  if (dup) {
    b.align('center').bold(true).wrappedText(duplicateFooter(dup)).bold(false);
  }
  b.newline();

  if (opts.openDrawer) b.openDrawer(opts.drawer);
  if (opts.cutPaper !== false) b.cut(true);

  return b.build();
}

/**
 * "RECEIPT", "BILL - NOT PAID" (or "BILL - NOTHING TO PAY"), "REFUND",
 * "CANCELLED ORDER" — in double size, plus the line under it.
 */
function appendTitle(
  b: EscPosBuilder,
  doc: ReceiptDocument,
  snapshot: OrderSnapshot,
  refund: RefundSlipInfo | undefined,
  width: PrinterWidth,
): void {
  const half = width / 2;
  const big = (s: string) => {
    b.bold(true).doubleSize(true).wrappedText(s, half);
    b.doubleSize(false).bold(false);
  };
  switch (doc) {
    case 'void':
      big('CANCELLED ORDER');
      b.bold(true).wrappedText('NOT A BILL - NOTHING TO PAY').bold(false);
      return;
    case 'refund':
      if (!refund) break;
      big('REFUND');
      b.bold(true).doubleHeight(true).wrappedText(`Rs ${money(sumOf(moneyRows(refund.rows)))} RETURNED`, width);
      b.doubleHeight(false).bold(false);
      return;
    case 'bill': {
      const cod = snapshot.order.mode === 'delivery';
      // Nothing due (a 100% discount, a free replacement): the headline
      // must not send the rider after cash the body says is not owed.
      if (billDueCents(snapshot) <= 0) {
        big('BILL - NOTHING TO PAY');
        if (cod) b.bold(true).wrappedText('RIDER COLLECTS NOTHING', width).bold(false);
        return;
      }
      big('BILL - NOT PAID');
      b.bold(true)
        .wrappedText(cod ? 'CASH ON DELIVERY' : 'PAY AT THE COUNTER')
        .bold(false);
      return;
    }
    case 'receipt':
      break;
  }
  big(snapshot.order.status === 'refunded' ? 'RECEIPT - REFUNDED' : 'RECEIPT');
}

/** Order number and mode, then who and when. */
function appendOrderMeta(b: EscPosBuilder, snapshot: OrderSnapshot): void {
  const { order, tableLabel } = snapshot;
  const orderTopRight = tableLabel ? `${MODE_LABEL[order.mode]} ${tableLabel}` : MODE_LABEL[order.mode];
  b.bold(true).line(`Order #${order.orderNumber}`, orderTopRight).bold(false);
}

/**
 * Items with their prices and choices (receipts and bills). On the delivery
 * bill (skipDeliveryCharge) the delivery-charge lines are left out: the
 * charge prints once, as "Delivery charge" under FOOD TOTAL, never also as
 * "1x Delivery Charge (Rs 200)".
 */
function appendPricedItems(b: EscPosBuilder, snapshot: OrderSnapshot, width: PrinterWidth, skipDeliveryCharge = false): void {
  for (const it of snapshot.items) {
    if (skipDeliveryCharge && isDeliveryChargeLine(it)) continue;
    const qty = `${it.quantity}x`;
    const name = `${qty} ${it.menuItemName}`;
    const total = money(it.lineTotalCents);

    // Item name may need wrapping if longer than width - total.length - 1.
    const maxNameWidth = width - total.length - 1;
    const wrapped = wrap(name, maxNameWidth);
    // First wrapped line shares the row with the total; subsequent lines just indent.
    if (wrapped.length === 0) wrapped.push(name);
    b.line(wrapped[0]!, total);
    for (let i = 1; i < wrapped.length; i++) {
      b.text(wrapped[i]!).newline();
    }
    // Modifiers
    for (const mod of it.modifiers) {
      const modName = `    ${mod.modifierName}`;
      if (mod.priceDeltaCents !== 0) {
        const sign = mod.priceDeltaCents > 0 ? '+' : '-';
        b.line(modName, `${sign} ${money(Math.abs(mod.priceDeltaCents))}`);
      } else {
        b.text(modName).newline();
      }
    }
    // Per-line notes
    if (it.notes) {
      for (const line of wrap(`Note: ${it.notes}`, width - 4)) {
        b.text(`    ${line}`).newline();
      }
    }
  }
}

/** A receipt or a bill: everything about the sale and where the money stands. */
function appendSaleBody(
  b: EscPosBuilder,
  snapshot: OrderSnapshot,
  doc: 'receipt' | 'bill',
  dup: CopyStamp | null,
  shopCopy: boolean,
  width: PrinterWidth,
): void {
  // The outside rider paid the shop while still out: both copies show the
  // bill as its customer still sees it (no payments, nothing paid, TO COLLECT
  // what the rider collects at the door); the SHOP COPY's rider lines say
  // what he paid the shop.
  const settledOut = doc === 'bill' && riderSettledWhileOut(snapshot.order);
  const { order, payments } = settledOut ? customerViewOf(snapshot) : snapshot;
  appendOrderMeta(b, snapshot);
  // Paid: when it was paid. A bill: when the order was sent (0048), not when
  // its cart was started; an order from before 0.7.34 has no sentAt and keeps
  // its start time. ReceiptDialog shows the same expression on screen.
  const dt = new Date(order.paidAt ?? order.sentAt ?? order.createdAt);
  // "Cashier: Website" on a website order (never the login the till files it under).
  b.line(`Cashier: ${paperCashierName(snapshot)}`, formatDateTime(dt));

  // Customer / delivery block (only when present — snapshotted onto the order)
  if (snapshot.customerName || snapshot.customerPhone) {
    b.line(`Customer: ${snapshot.customerName ?? ''}`, snapshot.customerPhone ?? '');
  }
  if (snapshot.deliveryAddress) {
    b.text('Deliver to:').newline();
    for (const ln of wrap(snapshot.deliveryAddress, width - 2)) {
      b.text(`  ${ln}`).newline();
    }
  }
  if (snapshot.rider) {
    b.line(`Rider: ${snapshot.rider.name}`, snapshot.rider.phone);
  }
  // What was written for the whole order (the counter's "Order notes", a
  // website customer's directions) — the rider and the customer read it here.
  for (const note of orderNotesOf(snapshot)) {
    b.bold(true).wrappedText(`Order note: ${note}`, width).bold(false);
  }
  b.rule();

  // A delivery with a delivery charge: the owner's delivery bill (null keeps
  // Subtotal / Tax / TOTAL). Its charge lines print once, under FOOD TOTAL.
  const bill = deliveryBillOf(snapshot);
  appendPricedItems(b, snapshot, width, bill !== null);
  b.rule();

  // Totals
  if (bill) {
    appendDeliveryTotals(b, snapshot, bill, dup, width);
  } else {
    b.line('Subtotal', money(order.subtotalCents));
    appendDiscountLines(b, snapshot);
    for (const [label, cents] of taxLinesOf(snapshot)) b.line(label, money(cents));
    appendTotalsRule(b, dup, width);
    b.bold(true).doubleHeight(true).line('TOTAL', `Rs ${money(order.totalCents)}`);
    b.bold(false).doubleHeight(false);
    appendAppCreditLine(b, order);
    appendIncludedTaxLine(b, snapshot);
    appendByCardLine(b, snapshot);
  }
  const credit = appCreditOnPaper(order);
  // What an outside rider keeps and hands in: the shop's copy only.
  if (shopCopy) appendOutsideRiderLines(b, snapshot, width);
  b.rule();

  // Money taken, then money given back. The credit's own row is the line above, not money taken.
  const taken = payments.filter((p) => p.amountCents > 0);
  const refunds = payments.filter((p) => p.amountCents < 0);
  for (const p of taken) {
    if (isCreditRow(p)) continue;
    b.line(METHOD_LABEL[p.method] ?? p.method, money(p.amountCents));
    // foodpanda's own order number, when it was typed at Pay.
    if (p.method === 'foodpanda' && p.referenceNo) b.line('foodpanda order #', p.referenceNo);
  }
  // Change is what the customer handed over for the CASH part, less that
  // part — not less the whole bill (a card + cash split printed a negative
  // "Change" that way).
  const cash = taken.find((p) => p.method === 'cash' && p.tenderedCents != null);
  if (cash && cash.tenderedCents != null) {
    b.line('Tendered', money(cash.tenderedCents));
    b.line('Change', money(Math.max(0, cash.tenderedCents - cash.amountCents)));
  }
  // Money given back; the credit's reversal is its own line (it goes back to the app, not over the counter).
  for (const r of moneyRows(refunds)) {
    const at = new Date(r.paidAt);
    b.line(`Refund ${formatClock(at)} ${METHOD_LABEL[r.method] ?? r.method}`, money(r.amountCents));
  }
  appendCreditBackLine(b, refunds);
  const takenCents = sumOf(moneyRows(taken));
  const refundedCents = -sumOf(moneyRows(refunds));
  if (refunds.length > 0) {
    b.bold(true).line('NET PAID', money(takenCents - refundedCents)).bold(false);
  }
  b.newline();

  if (doc === 'receipt') {
    appendPaidState(b, snapshot, taken, refunds, dup, width);
  } else {
    // Owed: the total less the credit and the money taken (the credit's row, if any, is not money).
    const takenMoney = sumOf(taken.filter((p) => !isCreditRow(p)));
    appendDueState(b, snapshot, takenMoney, settledOut ? riderCollectsCents(snapshot) : order.totalCents - credit - takenMoney, width);
  }

  if (shopCopy) {
    // Room for the rider or customer to sign; the shop keeps this copy.
    b.newline().text(`Received by: ${'_'.repeat(Math.max(8, width - 13))}`).newline();
  }
  b.newline();
}

/**
 * The order's discounts, one line each, as the bill has always printed them
 * (under Subtotal, or under Food on the delivery bill).
 */
function appendDiscountLines(b: EscPosBuilder, snapshot: OrderSnapshot): void {
  for (const d of snapshot.discounts) {
    // The shop's foodpanda deal prints as itself ("Foodpanda deal 20% off"),
    // with foodpanda's part on a line of its own when the deal is shared.
    // foodpanda's commission never prints.
    if (d.source === 'foodpanda' && d.amountCents === 0) {
      // Nothing off the shop's bill: foodpanda pays all of the deal (say so,
      // not "- 0.00"), or the order is under the deal's minimum (no line).
      const fp = d.foodpanda;
      if (fp && fp.platformCents > 0) b.line(`Foodpanda deal ${fp.dealPercent}% off, paid by foodpanda`, money(fp.platformCents));
      continue;
    }
    // One of the owner's automatic offers the cashier took off: nothing off, no line.
    if (d.source === 'offer' && d.amountCents === 0) continue;
    // A discount that leaves the value deals alone and found nothing else to
    // come off (the food was taken off, the deals stayed): no "- 0.00" line.
    if (d.amountCents === 0 && d.skipsNoDiscountLines === true) continue;
    // "Discount (Staff)" — or, when its frozen rule left the delivery charge
    // or the value deals alone, "Discount 10% (Staff, food only)", "Discount
    // 10% (Staff, not on value deals)"; an automatic offer by its name.
    const tag = discountBillLabel(d, snapshot.items);
    b.line(tag, `- ${money(d.amountCents)}`);
    if (d.foodpanda && d.foodpanda.platformCents > 0) {
      b.line('foodpanda pays another', money(d.foodpanda.platformCents));
    }
  }
}

/** The '=' rule over the amount to pay: "==== DUPLICATE ====" on a duplicate. */
function appendTotalsRule(b: EscPosBuilder, dup: CopyStamp | null, width: PrinterWidth): void {
  if (dup) b.text(ruleWith('=', ' DUPLICATE ', width)).newline();
  else b.rule('=');
}

/**
 * The delivery bill's totals (owner, 2 Oct 2026), from deliveryBillOf's
 * stored figures only:
 *
 *      Food                             3,900.00
 *      (the discount lines, as on every bill)
 *      Sales tax 15%                      585.00
 *      Sales tax on delivery 15%           30.00   <- only when not 0
 *      FOOD TOTAL (with tax)         Rs 4,515.00
 *      Delivery charge                    200.00
 *      ========================================    <- or ==== DUPLICATE ====
 *      CUSTOMER PAYS                 Rs 4,715.00
 *
 * When the discount also came off the charge (the owner's discounts.delivery
 * switch, or an order from before 0.7.26) the whole tax prints on the one
 * "Sales tax N%" line. On 58 mm paper a row that cannot fit wraps, the
 * amount right-aligned under it (EscPosBuilder.line).
 */
function appendDeliveryTotals(
  b: EscPosBuilder,
  snapshot: OrderSnapshot,
  bill: DeliveryBill,
  dup: CopyStamp | null,
  width: PrinterWidth,
): void {
  b.line('Food', money(bill.foodCents));
  appendDiscountLines(b, snapshot);
  // Food whose prices all include their tax (0057) adds none: no "Sales tax 0.00" line (its tax prints below).
  if (!(bill.foodTaxCents === 0 && (snapshot.order.includedTaxCents ?? 0) > 0)) {
    b.line(salesTaxLabel(bill.foodTaxBps), money(bill.foodTaxCents));
  }
  if (bill.deliveryTaxCents !== null && bill.deliveryTaxCents !== 0) {
    b.line(salesTaxLabel(bill.deliveryTaxBps, true), money(bill.deliveryTaxCents));
  }
  b.bold(true).line('FOOD TOTAL (with tax)', `Rs ${money(bill.foodTotalCents)}`).bold(false);
  b.line('Delivery charge', money(bill.deliveryChargeCents));
  appendTotalsRule(b, dup, width);
  const credit = appCreditOnPaper(snapshot.order);
  if (credit > 0) {
    // Cheese Cash (app) on it (0058): the whole bill in plain size, the credit under it, and the big
    // number is what the customer actually pays — a rider reading the headline never asks for the credit.
    b.bold(true).line('BILL TOTAL', `Rs ${money(bill.customerPaysCents)}`).bold(false);
    appendAppCreditLine(b, snapshot.order);
    b.bold(true).doubleHeight(true).line('CUSTOMER PAYS', `Rs ${money(Math.max(0, bill.customerPaysCents - credit))}`);
    b.bold(false).doubleHeight(false);
  } else {
    b.bold(true).doubleHeight(true).line('CUSTOMER PAYS', `Rs ${money(bill.customerPaysCents)}`);
    b.bold(false).doubleHeight(false);
  }
  appendIncludedTaxLine(b, snapshot);
  appendByCardLine(b, snapshot);
}

/**
 * The tax already inside the prices of the bill's tax-included lines (0057; the deal menu, 24 Oct
 * 2026: "THE PRICE YOU SEE IS THE PRICE YOU PAY · TAX INCLUDED"), under the total: "Tax included
 * (15%)  626.09" — at the rate of the way it was paid when every such line has one ("(8%)" paid by
 * card), with no rate when the bill was split or the lines differ. Nothing on a bill without one.
 */
function appendIncludedTaxLine(b: EscPosBuilder, snapshot: OrderSnapshot): void {
  const included = snapshot.order.includedTaxCents ?? 0;
  if (included <= 0) return;
  const lines = snapshot.items.filter((it) => it.taxIncluded === true);
  const ownPart = snapshot.order.digitalIncludedTaxCents ?? 0;
  const rates =
    ownPart <= 0
      ? lines.map((it) => it.taxRateBps)
      : ownPart >= included
        ? (ownRateWaysOf(lines, snapshot.payments).length > 0 ? ownRatesOf(lines, snapshot.payments) : lines.map((it) => it.digitalRateBps ?? it.taxRateBps))
        : null;
  const bps = rates ? oneRateOf(rates) : null;
  b.line(bps === null ? 'Tax included in prices' : `Tax included (${pctText(bps)}%)`, money(included));
}

/**
 * An unpaid bill whose lines charge less by card / wallet / bank (0052: the
 * order's bill by card beside its total): that bill under the total, so the
 * customer can choose how to pay. With ways of paying at rates of their own
 * (0.7.45) one line for each bill: "By card / EasyPaisa", "By bank"; every
 * way at one bill reads "By card / wallet", as before. A way that pays the
 * cash bill needs no line. Nothing on a paid receipt, or on an order with no
 * card rate.
 */
function appendByCardLine(b: EscPosBuilder, snapshot: OrderSnapshot): void {
  const { order } = snapshot;
  if (order.paidAt !== null) return;
  const groups = billsByMethod(order);
  // With Cheese Cash (app) on it (0058): what is left to pay that way — the credit is that many
  // rupees off whichever way (pos-domain creditReducedQuote), "Rest by card / wallet".
  const credit = appCreditOnPaper(order);
  const rest = (bill: number) => Math.max(0, bill - credit);
  for (const g of groups) {
    const ways = g.methods.length === RATED_PAYMENT_METHODS.length ? 'card / wallet' : waysOnPaper(g.methods);
    b.line(credit > 0 ? `Rest by ${ways}` : `By ${ways}`, `Rs ${money(rest(g.totalCents))}`);
  }
}

/** PAID - CASH, PART REFUNDED, or REFUNDED IN FULL — and what the rider collects. */
function appendPaidState(
  b: EscPosBuilder,
  snapshot: OrderSnapshot,
  taken: OrderSnapshot['payments'],
  refunds: OrderSnapshot['payments'],
  dup: CopyStamp | null,
  width: PrinterWidth,
): void {
  const { order } = snapshot;
  // Money handed back only: the credit's reversal went back to the app (its own line above).
  const refundedCents = -sumOf(moneyRows(refunds));
  const lastRefund = refunds.reduce<string | null>((m, p) => (m === null || p.paidAt > m ? p.paidAt : m), null);
  const suffix = dup ? ' (DUPLICATE)' : '';
  if (order.status === 'refunded') {
    b.bold(true).doubleHeight(true).wrappedText(`REFUNDED IN FULL${suffix}`, width);
    b.doubleHeight(false);
    const when = lastRefund ? ` ${formatDateTime(new Date(lastRefund))}` : '';
    b.wrappedText(`Rs ${money(refundedCents)} returned${when}`, width).bold(false);
    b.newline();
    b.bold(true).wrappedText('This sale was refunded - not valid for any claim.', width).bold(false);
    return;
  }
  if (taken.length === 0 && order.totalCents <= 0) {
    b.bold(true).doubleHeight(true).wrappedText(`NO CHARGE - NOTHING TO PAY${suffix}`, width);
    b.doubleHeight(false).bold(false);
  } else {
    b.bold(true).doubleHeight(true).wrappedText(`PAID - ${paidMethods(taken)}${suffix}`, width);
    b.doubleHeight(false).bold(false);
  }
  if (refundedCents > 0) {
    b.bold(true).wrappedText(`PART REFUNDED - Rs ${money(refundedCents)} returned`, width).bold(false);
  }
  const when = order.mode === 'delivery' ? deliveryPaidLine(order) : null;
  if (when) b.bold(true).wrappedText(when, width).bold(false);
}

/**
 * When a delivery's money was taken, as the order's own times say — never
 * "PREPAID" for cash the rider brought back:
 *  - before the food left (paid before the rider was assigned, or with no
 *    rider and before it was delivered): PREPAID - RIDER COLLECTS NOTHING;
 *  - when it was delivered (cash on delivery: the board records the payment
 *    and the delivery together): PAID ON DELIVERY; later than that: PAID
 *    AFTER DELIVERY;
 *  - while the rider was out: nothing more than PAID - <method>.
 */
function deliveryPaidLine(order: OrderSnapshot['order']): string | null {
  const paid = order.paidAt ? Date.parse(order.paidAt) : NaN;
  if (!Number.isFinite(paid)) return null;
  const delivered = order.deliveredAt ? Date.parse(order.deliveredAt) : NaN;
  if (Number.isFinite(delivered) && paid >= delivered) {
    return paid - delivered <= 60_000 ? 'PAID ON DELIVERY' : 'PAID AFTER DELIVERY';
  }
  // Paid at or after it left (the one rule, paidAfterItLeft): while the rider was out.
  if (paidAfterItLeft(order)) return null;
  return 'PREPAID - RIDER COLLECTS NOTHING';
}

/**
 * What is still owed on a bill: the total less the money already taken — or,
 * once the outside rider paid the shop while out, what he collects from the
 * customer (riderCollectsCents).
 */
function billDueCents(snapshot: OrderSnapshot): number {
  if (riderSettledWhileOut(snapshot.order)) return riderCollectsCents(snapshot);
  const money = sumOf(snapshot.payments.filter((p) => p.amountCents > 0 && !isCreditRow(p)));
  return snapshot.order.totalCents - appCreditOnPaper(snapshot.order) - money;
}

/**
 * The order as its customer still sees it after the outside rider paid the
 * shop while out (riderSettledWhileOut): nothing paid yet, no payment rows.
 * The money the till holds is the rider's, not the customer's.
 */
function customerViewOf(s: OrderSnapshot): OrderSnapshot {
  return { ...s, order: { ...s.order, paidAt: null }, payments: [] };
}

/**
 * What the outside rider collects at the door of an order he paid the shop
 * for while out: the total, less what was refunded while he was out — that
 * went back through him (a part refund at the door, order-edit finding #4).
 */
function riderCollectsCents(s: OrderSnapshot): number {
  // Less any Cheese Cash (app) on it (0058): the customer never pays that part.
  return s.order.totalCents - appCreditOnPaper(s.order) + sumOf(s.payments.filter((p) => p.amountCents < 0));
}

/**
 * Paid before the food left: a customer-prepaid delivery (PREPAID - RIDER
 * COLLECTS NOTHING). One paid at or after it left (paidAfterItLeft, the one
 * rule) was paid by its rider, or at the door.
 */
function paidBeforeItLeft(order: OrderSnapshot['order']): boolean {
  const paid = order.paidAt ? Date.parse(order.paidAt) : NaN;
  return Number.isFinite(paid) && !paidAfterItLeft(order);
}

/**
 * The SHOP COPY's lines for an order sent out with an outside rider (Send
 * out froze riderKeepsCents), right under CUSTOMER PAYS (TOTAL on the old
 * layout). Never on the customer's copy; nothing for one of the shop's own
 * riders. The figures are the frozen keep and the stored total, never worked
 * out again:
 *
 *      Outside rider keeps                200.00
 *      RIDER GIVES THE SHOP          Rs 4,515.00   <- total − keep
 *
 *  - keep 0: "Outside rider keeps nothing (no delivery charge)", or "(already
 *    paid for this trip)" when the bill still has its charge (the rider was
 *    paid for this trip on an earlier order of the customer's);
 *  - once he has paid (while out, at the door, or later): RIDER PAID THE SHOP,
 *    at the same frozen figure; while he is still out, a refund made since
 *    went back through him: "Refunded to the rider  300.00" under it;
 *  - a customer who paid before the food left: the rider's charge came out of
 *    the drawer at Send out and he hands in nothing — "Paid to him from the
 *    drawer", "RIDER GIVES THE SHOP NOTHING".
 */
function appendOutsideRiderLines(b: EscPosBuilder, snapshot: OrderSnapshot, width: PrinterWidth): void {
  const { order } = snapshot;
  const keep = order.riderKeepsCents;
  if (typeof keep !== 'number') return;
  if (keep > 0) {
    b.line('Outside rider keeps', money(keep));
  } else {
    // One row when it fits (80 mm, no charge), otherwise the why on its own row.
    // The why is the screens' too (riderKeepsNothingWhy: the bill still has its charge, or not).
    const nothing = 'Outside rider keeps nothing';
    const why = `(${riderKeepsNothingWhy(snapshot)})`;
    if (nothing.length + 1 + why.length <= width) b.text(`${nothing} ${why}`).newline();
    else b.text(nothing).newline().wrappedText(why, width);
  }
  if (paidBeforeItLeft(order)) {
    if (keep > 0) b.wrappedText('Paid to him from the drawer', width);
    b.bold(true).wrappedText('RIDER GIVES THE SHOP NOTHING', width).bold(false);
    return;
  }
  // What the customer pays him (the total less any Cheese Cash (app), 0058), less his keep.
  const customerPays = order.totalCents - appCreditOnPaper(order);
  const handsIn = `Rs ${money(customerPays - keep)}`;
  b.bold(true).line(order.paidAt ? 'RIDER PAID THE SHOP' : 'RIDER GIVES THE SHOP', handsIn).bold(false);
  if (riderSettledWhileOut(order)) {
    const refunded = customerPays - riderCollectsCents(snapshot);
    if (refunded > 0) b.line('Refunded to the rider', money(refunded));
  }
}

/** What is still owed on a bill (dueCents), and who collects it. */
function appendDueState(
  b: EscPosBuilder,
  snapshot: OrderSnapshot,
  takenCents: number,
  dueCents: number,
  width: PrinterWidth,
): void {
  const { order } = snapshot;
  const cod = order.mode === 'delivery';
  if (takenCents > 0) b.line('Paid so far', money(takenCents));
  if (dueCents <= 0) {
    // "No charge" only when nothing was ever charged; money already taken covers it otherwise.
    b.bold(true).doubleHeight(true).wrappedText(takenCents > 0 ? 'NOTHING MORE TO PAY' : 'NO CHARGE - NOTHING TO PAY', width);
    b.doubleHeight(false).bold(false);
    return;
  }
  b.bold(true).doubleHeight(true).line(cod ? 'TO COLLECT' : 'TO PAY', `Rs ${money(dueCents)}`);
  b.doubleHeight(false);
  b.newline();
  if (cod) {
    // The customer's only paper until the rider is paid: say who to pay.
    b.wrappedText('NOT PAID', width).wrappedText(`Pay the rider Rs ${money(dueCents)}`, width).bold(false);
  } else {
    b.wrappedText('NOT PAID - pay at the counter', width).bold(false);
    b.wrappedText('This bill is not a receipt.', width);
  }
}

/** A refund slip: how much went back, how, why, and who allowed it. */
function appendRefundBody(
  b: EscPosBuilder,
  snapshot: OrderSnapshot,
  refund: RefundSlipInfo,
  shopCopy: boolean,
  width: PrinterWidth,
): void {
  const { order, payments } = snapshot;
  // The money handed back: never the Cheese Cash (app) reversal, which goes back to the app.
  const returned = sumOf(moneyRows(refund.rows));
  appendOrderMeta(b, snapshot);
  b.text(`Refunded ${formatDateTime(refund.refundedAt)}`).newline();
  b.line(`Sale ${formatDateTime(new Date(order.paidAt ?? order.createdAt))}`, `Cashier: ${paperCashierName(snapshot)}`);
  b.rule();
  for (const r of moneyRows(refund.rows)) {
    b.line(`${METHOD_LABEL[r.method] ?? r.method} refund`, money(r.amountCents));
  }
  appendCreditBackLine(b, refund.rows);
  if (refund.reason) b.wrappedText(`Reason: ${refund.reason}`, width);
  if (refund.refundedByName) b.wrappedText(`Refunded by: ${refund.refundedByName}`, width);
  if (refund.approvedByName) b.wrappedText(`Approved by: ${refund.approvedByName}`, width);
  b.rule();
  const paid = sumOf(payments.filter((p) => p.amountCents > 0));
  b.line('Original bill total', money(order.totalCents));
  b.line('Refunded in all', money(refund.totalRefundedCents));
  b.line('Net paid', money(Math.max(0, paid - refund.totalRefundedCents)));
  b.newline();
  if (shopCopy) {
    // Who took the cash (refundHandOver): the rider signs for it; nobody, when none left the drawer.
    const handedTo = refund.handedTo ?? null;
    if (handedTo === 'none') {
      b.bold(true).wrappedText('No cash handed out', width).bold(false);
      b.wrappedText(`The rider brought Rs ${money(returned)} less`, width).newline();
    } else {
      b.bold(true)
        .wrappedText(handedTo === 'rider' ? `Given to the rider Rs ${money(returned)}` : `Customer received Rs ${money(returned)}`, width)
        .bold(false);
      if (handedTo === 'rider') b.wrappedText(`He collects Rs ${money(returned)} less`, width);
      b.newline().text(`Signature: ${'_'.repeat(Math.max(8, width - 11))}`).newline().newline();
    }
  }
  b.align('center').bold(true).wrappedText('REFUND SLIP - NOT A RECEIPT FOR PAYMENT', width).bold(false);
  b.newline();
}

/** A cancelled order: what it was, when and why it was cancelled — no prices, nothing to pay. */
function appendCancelledBody(
  b: EscPosBuilder,
  snapshot: OrderSnapshot,
  cancel: CancelInfo | null,
  width: PrinterWidth,
): void {
  const { order } = snapshot;
  appendOrderMeta(b, snapshot);
  const at = cancel?.at ?? (order.voidedAt ? new Date(order.voidedAt) : null);
  if (at) b.text(`Cancelled ${formatDateTime(at)}`).newline();
  const reason = cancel?.reason ?? order.voidReason;
  if (reason) b.wrappedText(`Reason: ${reason}`, width);
  if (cancel?.byName) b.wrappedText(`Approved by: ${cancel.byName}`, width);
  b.rule();
  for (const it of snapshot.items) {
    b.wrappedText(`${it.quantity} x ${it.menuItemName}`, width);
    for (const mod of it.modifiers) {
      for (const ln of wrap(mod.modifierName, width - 4)) b.text(`    ${ln}`).newline();
    }
  }
  b.rule();
  b.newline();
  b.align('center').bold(true).wrappedText('CANCELLED - NOTHING TO PAY', width).bold(false);
  b.newline();
}

/**
 * The sale's FBR invoice number and QR. A duplicate prints exactly the same
 * number and QR (never a new one: the same invoice, printed again).
 */
function appendFbrInvoice(b: EscPosBuilder, fbr: FbrPrint | null, missing: 'pending' | 'failed' | null): void {
  if (fbr?.irn) {
    b.rule();
    if (fbr.test) {
      b.bold(true).text('FBR SANDBOX TEST').newline().bold(false);
      b.text('Not a tax invoice').newline();
      b.wrappedText(`Test no: ${fbr.irn}`);
      return;
    }
    b.bold(true).text('FBR Digital Invoice').newline().bold(false);
    b.wrappedText(`FBR Invoice No: ${fbr.irn}`);
    if (fbr.qrPayload) qrCode(b, fbr.qrPayload, 6);
    return;
  }
  if (missing) {
    b.rule();
    b.wrappedText(missing === 'failed' ? 'FBR invoice no.: not issued' : 'FBR invoice no.: not yet issued');
  }
}

/** A refund's own FBR number (the debit note), never the sale's under "FBR Digital Invoice". */
function appendFbrDebitNote(b: EscPosBuilder, refund: RefundSlipInfo): void {
  const note = refund.debitNote;
  if (note?.irn) {
    b.rule();
    if (note.test) {
      b.bold(true).text('FBR SANDBOX TEST').newline().bold(false);
      b.text('Not a tax invoice').newline();
      b.wrappedText(`Test no: ${note.irn}`);
      return;
    }
    b.bold(true).text('FBR Debit Note').newline().bold(false);
    b.wrappedText(`FBR No: ${note.irn}`);
    if (note.qrPayload) qrCode(b, note.qrPayload, 6);
    if (note.saleIrn) b.wrappedText(`Against invoice: ${note.saleIrn}`);
    return;
  }
  if (refund.debitNoteMissing) {
    b.rule();
    b.wrappedText(refund.debitNoteMissing === 'failed' ? 'FBR debit note: not issued' : 'FBR debit note: not yet issued');
  }
}

/**
 * The band at the very top of a DUPLICATE: a row of stars, DUPLICATE in
 * double size, which copy it is, when and by whom, and when the original
 * went out.
 */
function appendDuplicateBand(b: EscPosBuilder, stamp: CopyStamp, width: PrinterWidth): void {
  b.align('center');
  b.rule('*');
  b.bold(true).doubleSize(true).text('DUPLICATE').newline();
  b.doubleSize(false).bold(false);
  const when = formatDateTime(stamp.printedAt);
  switch (stamp.kind) {
    case 'retry':
      factsLine(b, ['Printer retry', when], width);
      b.wrappedText('The first copy may have printed', width);
      break;
    case 'copy':
      factsLine(b, [`Copy #${stamp.number}`, when], width);
      break;
    default:
      factsLine(b, [reprintLabel(stamp), when, stamp.byName ? `by ${stamp.byName}` : null], width);
      break;
  }
  if (stamp.approvedByName) b.wrappedText(`Approved by: ${stamp.approvedByName}`, width);
  if (stamp.kind !== 'retry' && stamp.firstPrintedAt) {
    b.wrappedText(`Original: ${formatDateTime(stamp.firstPrintedAt)}`, width);
  }
  if (stamp.fbrCopy) b.wrappedText('FBR copy - the first with the FBR number', width);
  b.rule('*');
}

/** The line just above the cut on a DUPLICATE. */
function duplicateFooter(stamp: CopyStamp): string {
  switch (stamp.kind) {
    case 'retry':
      return '** DUPLICATE - printer retry **';
    case 'copy':
      return `** DUPLICATE - Copy #${stamp.number} **`;
    default:
      return stamp.numberUnknown ? '** DUPLICATE **' : `** DUPLICATE - Reprint #${stamp.number} **`;
  }
}

/** "Reprint #2", or just "Reprint" when the print log could not say which one. */
function reprintLabel(stamp: CopyStamp): string {
  return stamp.numberUnknown ? 'Reprint' : `Reprint #${stamp.number}`;
}

/** "a | b | c" on one row when it fits, otherwise one fact per row (58 mm paper). */
function factsLine(b: EscPosBuilder, facts: Array<string | null>, width: number): void {
  const parts = facts.filter((f): f is string => !!f);
  const joined = parts.join(' | ');
  if (toPrinterAscii(joined).length <= width) {
    b.text(joined).newline();
    return;
  }
  for (const p of parts) b.wrappedText(p, width);
}

/** "==== DUPLICATE ====" across the paper. */
function ruleWith(char: string, label: string, width: number): string {
  const left = Math.max(1, Math.floor((width - label.length) / 2));
  const right = Math.max(1, width - label.length - left);
  return `${char.repeat(left)}${label}${char.repeat(right)}`.slice(0, width);
}

/** The one rate of these lines in basis points; null when they differ, or it is missing or 0. */
function oneRateOf(rates: ReadonlyArray<number | null | undefined>): number | null {
  const set = new Set(rates);
  if (set.size !== 1) return null;
  const [bps] = [...set];
  return typeof bps === 'number' && Number.isInteger(bps) && bps > 0 ? bps : null;
}

/** "16", "12.5": a rate in basis points as the tax lines print it. */
function pctText(bps: number): string {
  return bps % 100 === 0 ? String(bps / 100) : (bps / 100).toFixed(2).replace(/0$/, '');
}

/** "Tax (16%)" when every line carries the same rate, otherwise "Tax". */
function taxLabel(snapshot: OrderSnapshot): string {
  const bps = oneRateOf(snapshot.items.filter((it) => it.taxIncluded !== true).map((it) => it.taxRateBps));
  return bps === null ? 'Tax' : `Tax (${pctText(bps)}%)`;
}

/**
 * The tax line(s) of a bill (0052). As ever, one "Tax (15%)" line; a bill
 * paid entirely by card / wallet / bank "Tax (8%)" at its card rate; one paid
 * part by card, part in cash two lines — "Tax 15% (cash part)" and "Tax 8%
 * (card part)" — so each rate's tax reads off the paper, as the SRB return
 * wants it. Since 0.7.45 the part is named for the way it was paid and at
 * that way's rate ("Tax 10% (bank part)"). The amounts are the stored figures
 * (digitalTaxCents is that part's), never worked out again.
 */
function taxLinesOf(snapshot: OrderSnapshot): Array<[string, number]> {
  const { order } = snapshot;
  // Every taxed line holds its tax inside its price (0057): none is added, so no "Tax 0.00" line —
  // appendIncludedTaxLine prints the tax under the total.
  if (order.taxCents === 0 && (order.includedTaxCents ?? 0) > 0) return [];
  const cardNet = order.digitalNetCents ?? 0;
  const cardTax = order.digitalTaxCents ?? 0;
  if (cardNet <= 0 && cardTax <= 0) return [[taxLabel(snapshot), order.taxCents]];
  // The way(s) the part at a rate of its own was paid by, read from the lines and the payments;
  // a snapshot that names none reads as the card part at the card rates, as before.
  const ways = ownRateWaysOf(snapshot.items, snapshot.payments);
  const rates = ways.length > 0 ? ownRatesOf(snapshot.items, snapshot.payments) : snapshot.items.map((it) => it.digitalRateBps ?? it.taxRateBps);
  const cardRate = rates ? oneRateOf(rates) : null;
  const who = ways.length > 0 ? waysOnPaper(ways) : 'card';
  const cashTax = order.taxCents - cardTax;
  if (cardNet >= order.subtotalCents - order.discountCents || cashTax <= 0) {
    return [[cardRate === null ? 'Tax' : `Tax (${pctText(cardRate)}%)`, order.taxCents]];
  }
  const cashRate = oneRateOf(snapshot.items.map((it) => it.taxRateBps));
  const part = (bps: number | null, whose: string) => (bps === null ? `Tax (${whose} part)` : `Tax ${pctText(bps)}% (${whose} part)`);
  return [
    [part(cashRate, 'cash'), cashTax],
    [part(cardRate, who), cardTax],
  ];
}

/** "CASH", "CARD + CASH": the methods money came in by, biggest first. */
function paidMethods(taken: OrderSnapshot['payments']): string {
  const byMethod = new Map<string, number>();
  // Cheese Cash (app) (0058) only when nothing else paid it: "PAID - CASH" with the credit's line above.
  const money = taken.filter((p) => !isCreditRow(p));
  for (const p of money.length > 0 ? money : taken) byMethod.set(p.method, (byMethod.get(p.method) ?? 0) + p.amountCents);
  return [...byMethod.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([m]) => (METHOD_LABEL[m] ?? m).toUpperCase())
    .join(' + ');
}

function sumOf(rows: ReadonlyArray<{ amountCents: number }>): number {
  return rows.reduce((n, r) => n + r.amountCents, 0);
}

export interface RenderKitchenTicketOpts {
  width?: PrinterWidth;
  /** Cut paper after printing — default true. */
  cutPaper?: boolean;
  /**
   * Stamps the ticket REPRINT so the kitchen doesn't cook the order twice.
   * Only used when there is no `stamp` (older callers): the till's own
   * tickets are stamped from the print log.
   */
  reprint?: boolean;
  /** The order was cancelled while the kitchen had it: "CANCELLED — DO NOT MAKE", then what it was. */
  cancelled?: boolean;
  /** When, by whom and why it was cancelled (for a `cancelled` ticket). */
  cancelInfo?: CancelInfo | null;
  /**
   * From the print log. 'reprint' / 'copy': a ticket for this order already
   * printed — "* REPRINT * / SAME ORDER - DO NOT COOK TWICE". 'retry': the
   * printer failed mid-way, so the first try may have printed — "* RE-SENT *
   * / CHECK FOR TICKET #0042 BEFORE COOKING". None: the kitchen's first ticket.
   */
  stamp?: CopyStamp | null;
  /** When the ticket was queued: one printing 2 minutes or more later says "LATE - sent 19:35". */
  queuedAt?: Date | null;
  /** Clock for the "printed at" time — injectable for tests. */
  now?: Date;
  /**
   * This till's kitchen-ticket rules (Settings → Printers; PrintPolicy's
   * kitchen fields, read with kitchenTicketRules): the customer's phone —
   * default true — and the drinks — default true; off, they are left off
   * and one line says how many drinks the counter hands out.
   */
  showPhone?: boolean;
  showDrinks?: boolean;
  /** One of several tickets printed for the order at once: "COPY 1 OF 2" under the order type. Null / 1 of 1: nothing. */
  copyOf?: { n: number; of: number } | null;
}

/** A kitchen ticket printing this long after it was queued says LATE. */
export const KITCHEN_LATE_MS = 2 * 60_000;

/**
 * A drink, for the kitchen ticket's "drinks" rule (Settings → Printers): an
 * item sent to the bar, or in a menu category called Drinks or Beverages
 * ("Cold Drinks", "Soft drinks"…) — the names the till's food-cost
 * suggestions know drinks by.
 */
/** A deal part that is the drink ("Pepsi 1 litre", "2nd: 7Up 345 ml") or a dip ("Ranch Dip", "2nd dip: BBQ Dip"). */
const DEAL_DRINK_PART = /\b\d+\s*ml\b|\blit(?:re|er)s?\b/i;
const DEAL_DIP_PART = /\bdips?\b/i;

/**
 * A deal line's parts in the order the kitchen makes them (the user, 25 Oct 2026: "kitchen slip make them easy to
 * understand"): what was picked (the pizzas, the burger), then the deal's fixed parts ("Comes with": the Signature
 * Crispy burger, the fries), then the dips, the drink last. Each kind keeps the order it was asked in.
 */
export function dealPartsInOrder(names: readonly string[], fixed: ReadonlySet<string>): string[] {
  const rank = (n: string) => (fixed.has(n) ? 1 : DEAL_DRINK_PART.test(n) ? 3 : DEAL_DIP_PART.test(n) ? 2 : 0);
  return names
    .map((n, i) => ({ n, i, r: rank(n) }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.n);
}

export function isDrinkLine(item: Pick<OrderSnapshot['items'][number], 'categoryName' | 'prepStation'>): boolean {
  return item.prepStation === 'bar' || /\bdrinks?\b|\bbeverages?\b/i.test(item.categoryName ?? '');
}

const MODE_SHOUT: Record<OrderSnapshot['order']['mode'], string> = {
  dine_in: 'DINE-IN',
  takeaway: 'TAKEAWAY',
  delivery: 'DELIVERY',
  online: 'ONLINE',
  foodpanda: 'FOODPANDA',
};

/**
 * The kitchen's copy: what to cook, big enough to read from the pass, and
 * nothing about money. Order number and mode in double size (and WEBSITE
 * ORDER for one from the website), the order's notes in bold before the
 * items (the counter's "Order notes", a website customer's note — as loud as
 * an allergy note), one double-height row per item with its modifiers and
 * notes beneath, then — for deliveries — the address, so the bag can be
 * matched to its rider. Beside the time: who took the order ("Website" for
 * a website order: paperCashierName).
 *
 * Layout (80mm / 48 cols):
 *
 *                    KITCHEN
 *                     #0042
 *                    DELIVERY
 *                 WEBSITE ORDER
 *      14/09 19:35                        Website
 *      Customer: Hamza              0300 9367865
 *      !! ORDER NOTE: Ring the upper bell
 *      ----------------------------------------
 *      2 x Chicken Tikka Pizza Large (12")
 *          + Extra Cheese
 *          + No onions
 *          ** Extra crispy please
 *      1 x Coke 500ml
 *      ----------------------------------------
 *      Deliver to:
 *        House 12, Street 7, ...
 */
export function renderKitchenTicket(
  snapshot: OrderSnapshot,
  opts: RenderKitchenTicketOpts = {},
): Uint8Array {
  const width: PrinterWidth = opts.width ?? 48;
  const half = width / 2; // double-size glyphs take two columns each
  const b = new EscPosBuilder(width);
  const { order, items } = snapshot;

  const short = order.orderNumber.split('-').pop() ?? order.orderNumber;
  const stamp = opts.stamp ?? null;
  // The log decides; a caller without one may still ask for the old stamp.
  const reprinted = stamp ? stamp.kind === 'reprint' || stamp.kind === 'copy' : opts.reprint === true;
  const resent = !opts.cancelled && stamp?.kind === 'retry';

  b.align('center');
  b.bold(true).doubleSize(true).wrappedText('KITCHEN', half);
  if (opts.cancelled) {
    b.doubleSize(true).wrappedText('* CANCELLED *', half);
    b.doubleSize(false).doubleHeight(true).wrappedText('DO NOT MAKE - DO NOT SEND', width);
  } else if (resent) {
    // The first try may be on the rail already: look before cooking.
    b.doubleSize(false).doubleHeight(true).wrappedText('* RE-SENT *', width);
    b.doubleHeight(false).bold(false).wrappedText('Printer error on first try', width);
    b.bold(true).wrappedText(`CHECK FOR TICKET #${short}`, width).wrappedText('BEFORE COOKING', width);
  }
  b.bold(true).doubleSize(true).wrappedText(`#${short}`, half);
  if (!opts.cancelled && reprinted) {
    // Right under the number the kitchen looks for: the same order again.
    b.doubleSize(false).doubleHeight(true).wrappedText('* REPRINT *', width);
    b.wrappedText('SAME ORDER - DO NOT COOK TWICE', width);
    b.doubleHeight(false);
    if (stamp?.firstPrintedAt) {
      b.wrappedText(`First printed ${formatTicketTime(stamp.firstPrintedAt)} - check the rail`, width);
    }
    if (stamp) {
      b.bold(false);
      const who = stamp.byName ? ` by ${stamp.byName}` : '';
      const which = stamp.kind === 'copy' ? `Copy #${stamp.number}` : reprintLabel(stamp);
      b.wrappedText(`${which} ${formatTicketTime(stamp.printedAt)}${who}`, width);
      b.bold(true);
    }
  }
  b.doubleSize(false).doubleHeight(true).wrappedText(MODE_SHOUT[order.mode], width);
  b.doubleHeight(false);
  // Several tickets at once (Settings → Printers): each says which it is, so two are never cooked as two orders.
  if (opts.copyOf && opts.copyOf.of > 1) b.wrappedText(`COPY ${opts.copyOf.n} OF ${opts.copyOf.of}`, width);
  // Where it came from: the website order's "[web …]" tag used to be the
  // only sign of it on the ticket (as its note); the note now prints alone.
  if (order.source === 'web') {
    b.wrappedText(order.mode === 'takeaway' ? 'WEBSITE PICK-UP' : 'WEBSITE ORDER', width);
  }
  b.bold(false);

  b.align('left');
  const when = opts.now ?? new Date();
  b.line(formatTicketTime(when), paperCashierName(snapshot));
  if (opts.cancelled && opts.cancelInfo) {
    const c = opts.cancelInfo;
    b.bold(true);
    if (c.at) b.wrappedText(`Cancelled ${formatTicketTime(c.at)}${c.byName ? ` by ${c.byName}` : ''}`, width);
    if (c.reason) b.wrappedText(`Reason: ${c.reason}`, width);
    b.bold(false);
    if (stamp) b.wrappedText('(printed again: printer retry)', width);
  } else if (!reprinted && opts.queuedAt && when.getTime() - opts.queuedAt.getTime() >= KITCHEN_LATE_MS) {
    // A ticket that sat in the printer queue must not look fresh.
    b.bold(true).wrappedText(`LATE - sent ${formatClock(opts.queuedAt)}`, width).bold(false);
  }
  if (snapshot.tableLabel) b.line(`Table: ${snapshot.tableLabel}`);
  // The customer's phone only while this till's rule has it on (the default).
  const phone = opts.showPhone === false ? null : snapshot.customerPhone;
  if (snapshot.customerName || phone) {
    b.line(`Customer: ${snapshot.customerName ?? ''}`, phone ?? '');
  }
  // What was written for the whole order, before the first item and as loud
  // as an allergy note: the counter's "Order notes" box and a website
  // customer's note print the same way. It used to be missed altogether (the
  // counter's) or printed small after the items (the website's).
  for (const note of orderNotesOf(snapshot)) {
    b.bold(true);
    for (const ln of wrap(`!! ORDER NOTE: ${note}`, width)) b.text(ln).newline();
    b.bold(false);
  }
  b.rule();

  // Drinks left off when this till's rule says so: the counter hands them out.
  const toCook = opts.showDrinks === false ? items.filter((it) => !isDrinkLine(it)) : items;
  const drinksLeftOff = items.filter((it) => !toCook.includes(it)).reduce((n, it) => n + it.quantity, 0);
  for (const it of toCook) {
    b.bold(true).doubleHeight(true);
    b.wrappedText(`${it.quantity} x ${it.menuItemName}`, width);
    b.bold(false).doubleHeight(false);
    // What a deal is made of, before its choices (the owner, 24 Oct 2026: "in the kitchen receipt we
    // don't see … what items are in the deals" — a burger deal asks only for its drink). Not when its fixed parts are
    // among its choices (v0.7.57): then the list below is the whole deal.
    const deal = it.dealContents !== undefined || it.dealPartsListed === true;
    if (it.dealContents && !it.dealPartsListed) {
      for (const ln of wrap(`Includes: ${it.dealContents}`, width - 4)) {
        b.text(`    ${ln}`).newline();
      }
    }
    // What to leave off comes first and loudest: "NO ONION" in bold capitals,
    // then the extras, then the line's allergy / special-request note — a
    // missed leave-out can put an allergic customer in hospital (2026-09-26).
    for (const mod of it.modifiers.filter((m) => isLeaveOutChoice(m.modifierName))) {
      b.bold(true);
      for (const ln of wrap(mod.modifierName.toUpperCase(), width - 4)) {
        b.text(`    ${ln}`).newline();
      }
      b.bold(false);
    }
    // A deal's choices are its parts: one "- " line each, in the order the kitchen makes them (v0.7.57). Any other
    // item's are additions: "+ ".
    const rest = it.modifiers.filter((m) => !isLeaveOutChoice(m.modifierName));
    const names = deal
      ? dealPartsInOrder(rest.map((m) => m.modifierName), new Set(rest.filter((m) => m.fixed).map((m) => m.modifierName)))
      : rest.map((m) => m.modifierName);
    for (const name of names) {
      for (const ln of wrap(`${deal ? '-' : '+'} ${name}`, width - 4)) {
        b.text(`    ${ln}`).newline();
      }
    }
    if (it.notes) {
      b.bold(true);
      for (const ln of wrap(`!! ALLERGY/NOTE: ${it.notes}`, width - 4)) {
        b.text(`    ${ln}`).newline();
      }
      b.bold(false);
    }
  }
  if (drinksLeftOff > 0) {
    b.wrappedText(
      toCook.length === 0
        ? `Only drinks (${drinksLeftOff}) - nothing to cook`
        : `+ ${drinksLeftOff} drink${drinksLeftOff === 1 ? '' : 's'} from the counter (not listed)`,
      width,
    );
  }
  b.rule();

  if (snapshot.deliveryAddress) {
    b.text('Deliver to:').newline();
    for (const ln of wrap(snapshot.deliveryAddress, width - 2)) {
      b.text(`  ${ln}`).newline();
    }
  }
  b.newline();

  if (opts.cutPaper !== false) b.cut(true);
  return b.build();
}

export interface RenderKitchenChangeOpts {
  width?: PrinterWidth;
  /** Cut paper after printing — default true. */
  cutPaper?: boolean;
  /**
   * From the print log. 'retry': the printer failed mid-way, so the first
   * try may have printed — "* RE-SENT * / CHECK FOR THIS CHANGE BEFORE
   * COOKING". 'reprint' / 'copy': this change already printed.
   */
  stamp?: CopyStamp | null;
  /** When the slip was queued: one printing 2 minutes or more later says "LATE - sent 19:52". */
  queuedAt?: Date | null;
  /** Clock for the "printed at" time — injectable for tests. */
  now?: Date;
  /** Who saved the edit, by name. */
  byName?: string | null;
  /** This till's kitchen-ticket rules (Settings → Printers), as the order's ticket follows them. */
  showPhone?: boolean;
  showDrinks?: boolean;
  /** One of several slips printed at once: "COPY 1 OF 2". */
  copyOf?: { n: number; of: number } | null;
}

/** The lines of one half of a CHANGE slip, with the item's choices and note under it, as the ticket prints them. */
function changeLines(b: EscPosBuilder, width: PrinterWidth, lines: ReadonlyArray<KitchenChangeLine>): void {
  for (const it of lines) {
    b.bold(true).doubleHeight(true);
    b.wrappedText(`${it.quantity} x ${it.name}`, width);
    b.bold(false).doubleHeight(false);
    // What a deal is made of, before its choices, as on the order's ticket.
    if (it.contents) {
      for (const ln of wrap(`Includes: ${it.contents}`, width - 4)) b.text(`    ${ln}`).newline();
    }
    for (const m of it.modifiers.filter((n) => isLeaveOutChoice(n))) {
      b.bold(true);
      for (const ln of wrap(m.toUpperCase(), width - 4)) b.text(`    ${ln}`).newline();
      b.bold(false);
    }
    const rest = it.modifiers.filter((n) => !isLeaveOutChoice(n));
    for (const m of it.deal ? dealPartsInOrder(rest, new Set(it.fixed ?? [])) : rest) {
      for (const ln of wrap(`${it.deal ? '-' : '+'} ${m}`, width - 4)) b.text(`    ${ln}`).newline();
    }
    if (it.notes) {
      b.bold(true);
      for (const ln of wrap(`!! ALLERGY/NOTE: ${it.notes}`, width - 4)) b.text(`    ${ln}`).newline();
      b.bold(false);
    }
  }
}

/**
 * The kitchen's CHANGE slip (Edit order, v0.7.36; the owner, 2 Oct 2026:
 * "same number, ADDED / REMOVED kitchen slips"): only what the edit changed,
 * as loud as the ticket — what to make now, and what NOT to make — under the
 * same order number, so the kitchen changes the order on the rail instead of
 * cooking a second one. Nothing about money. The rest of the order is as on
 * its first ticket, and the slip says so.
 *
 * Layout (80mm / 48 cols):
 *
 *                    KITCHEN
 *                * ORDER CHANGED *
 *                     #0042
 *                    DELIVERY
 *      03/10 19:52                          Ali
 *      Change 1 - by Ali
 *      Reason: Customer changed order
 *      Customer: Hamza              0300 9367865
 *      ----------------------------------------
 *      ADD - MAKE NOW
 *      1 x Fajita Pizza — Large 12"
 *          NO ONION
 *          + Extra cheese
 *      ----------------------------------------
 *      REMOVE - DO NOT MAKE
 *      1 x Cola 345 ml
 *      ----------------------------------------
 *      Everything else on #0042 stays as it is.
 */
export function renderKitchenChangeTicket(
  snapshot: OrderSnapshot,
  change: KitchenChange,
  opts: RenderKitchenChangeOpts = {},
): Uint8Array {
  const width: PrinterWidth = opts.width ?? 48;
  const half = width / 2;
  const b = new EscPosBuilder(width);
  const { order } = snapshot;
  const short = order.orderNumber.split('-').pop() ?? order.orderNumber;
  const stamp = opts.stamp ?? null;
  const reprinted = stamp?.kind === 'reprint' || stamp?.kind === 'copy';
  const resent = stamp?.kind === 'retry';

  b.align('center');
  b.bold(true).doubleSize(true).wrappedText('KITCHEN', half);
  b.doubleSize(false).doubleHeight(true).wrappedText('* ORDER CHANGED *', width);
  if (resent) {
    b.doubleHeight(false).bold(false).wrappedText('Printer error on first try', width);
    b.bold(true).wrappedText('CHECK FOR THIS CHANGE BEFORE COOKING', width);
  }
  b.doubleHeight(false).bold(true).doubleSize(true).wrappedText(`#${short}`, half);
  if (reprinted) {
    b.doubleSize(false).doubleHeight(true).wrappedText('* REPRINT *', width);
    b.wrappedText('SAME CHANGE - DO NOT DO IT TWICE', width);
  }
  b.doubleSize(false).doubleHeight(true).wrappedText(MODE_SHOUT[order.mode], width);
  b.doubleHeight(false);
  if (opts.copyOf && opts.copyOf.of > 1) b.wrappedText(`COPY ${opts.copyOf.n} OF ${opts.copyOf.of}`, width);
  if (order.source === 'web') b.wrappedText(order.mode === 'takeaway' ? 'WEBSITE PICK-UP' : 'WEBSITE ORDER', width);
  b.bold(false);

  b.align('left');
  const when = opts.now ?? new Date();
  b.line(formatTicketTime(when), paperCashierName(snapshot));
  b.bold(true).wrappedText(`Change ${change.editNo}${opts.byName ? ` - by ${opts.byName}` : ''}`, width).bold(false);
  if (change.reason) b.wrappedText(`Reason: ${change.reason}`, width);
  if (!reprinted && opts.queuedAt && when.getTime() - opts.queuedAt.getTime() >= KITCHEN_LATE_MS) {
    b.bold(true).wrappedText(`LATE - sent ${formatClock(opts.queuedAt)}`, width).bold(false);
  }
  if (snapshot.tableLabel) b.line(`Table: ${snapshot.tableLabel}`);
  const phone = opts.showPhone === false ? null : snapshot.customerPhone;
  if (snapshot.customerName || phone) b.line(`Customer: ${snapshot.customerName ?? ''}`, phone ?? '');
  b.rule();

  // Drinks left off when this till's rule says so, as on the order's ticket: the counter hands them out.
  const keep = (l: KitchenChangeLine) => opts.showDrinks !== false || !l.drink;
  const added = change.added.filter(keep);
  const removed = change.removed.filter(keep);
  const drinksLeftOff = [...change.added, ...change.removed].filter((l) => !keep(l)).reduce((n, l) => n + l.quantity, 0);
  if (added.length > 0) {
    b.bold(true).doubleHeight(true).wrappedText('ADD - MAKE NOW', width).doubleHeight(false).bold(false);
    changeLines(b, width, added);
    b.rule();
  }
  if (removed.length > 0) {
    b.bold(true).doubleHeight(true).wrappedText('REMOVE - DO NOT MAKE', width).doubleHeight(false).bold(false);
    changeLines(b, width, removed);
    b.rule();
  }
  if (drinksLeftOff > 0) {
    b.wrappedText(`${drinksLeftOff} drink${drinksLeftOff === 1 ? '' : 's'} changed at the counter (not listed)`, width);
  }
  b.wrappedText(`Everything else on #${short} stays as it is.`, width);
  b.newline();
  if (opts.cutPaper !== false) b.cut(true);
  return b.build();
}

/**
 * Just the cash-drawer pulse (ESC @ then ESC p) — what every cash payment,
 * cash refund, drawer cash in / out and the Open drawer button send, on its
 * own and ahead of any paper.
 */
export function renderDrawerKick(settings?: Partial<DrawerSettings> | null): Uint8Array {
  return new EscPosBuilder().openDrawer(settings).build();
}

// Helpers ---------------------------------------------------------------------

// Every printed time is Pakistan time, whatever the PC's own zone (shared-types paper-time).

/** "26/09 19:35" (the kitchen ticket). */
function formatTicketTime(d: Date): string {
  return paperDayMonthClock(d);
}

/** "1,234.56" with thousands separators, no currency symbol: every paper's money (paper-money.ts). */
function money(cents: number): string {
  return paperMoney(cents);
}

/** "26/09/2026 19:35" — the one date format on every paper (Pakistan writes the day first). */
function formatDateTime(d: Date): string {
  return paperDateTime(d);
}

/** "19:35" */
function formatClock(d: Date): string {
  return paperClock(d);
}
