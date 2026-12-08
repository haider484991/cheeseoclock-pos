// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import {
  addMinutes,
  addOnCentsOf,
  launchOfferLive,
  MINUTE_MS,
  PlaceOrderRequestSchema,
  printableName,
  quoteOrder,
  QuoteRequestSchema,
  type ApiErrorCode,
  type FoodLine,
  type LaunchBlockReason,
  type PlaceOrderRequest,
  type PlaceOrderResponse,
  type PricedLine,
  type Quote,
  type QuoteRequest,
  type QuoteResponse,
  type RewardSettings,
} from '@cheeseoclock/rewards-shared';

import { LIMITS } from '../config';
import type { EndpointInput, HandlerContext } from '../context';
import { sha256Hex, uuidV7 } from '../crypto';
import { int, type Db } from '../db';
import { fail, HandlerError, UNAVAILABLE_MESSAGE } from '../errors';
import { choiceProblem, MAX_QTY_PER_ITEM, type AppMenuItem, type CartSummaryItem } from '../menu/app-menu';
import { cleanSocial, composeAppNotes } from '../menu/shop-rules';
import { addressById, type StoredAddress } from '../repo/addresses';
import { lockCustomer, type Customer } from '../repo/customers';
import { appendLedger, type KeyedEntry } from '../repo/ledger';
import { appOrderById, appOrderByKey } from '../repo/orders';
import { loadItemCosts, loadSettings } from '../repo/settings';
import { requireSession, type Session } from '../repo/sessions';
import { loadWallet } from '../repo/wallet';
import { launchDecisionFor } from '../rewards/launch';
import { inviterShareContext } from '../rewards/referral';
import type { ShopPricedCart, ShopRefusal, ShopZone } from '../shop-policy';
import { earningSettings, shopNow, spendSettings, summaryOf, type ShopNow } from './common';
import { isReviewPhone } from './auth';
import { orderDetail } from './order-view';

import { parseInput, requireIdempotencyKey } from './util';

/** The shop's own pick-up line (orders route `PICKUP_ADDRESS`): the till prints it on the ticket. */
const PICKUP_ADDRESS = 'PICK-UP — customer collects from the shop';
/** The orders route's `PICKUP_AREA`. */
const PICKUP_AREA = 'Pick-up';

const CLOSED = 'We are not taking orders right now. Try again soon.';

interface CartItem {
  item: AppMenuItem;
  qty: number;
  choices: string[];
}

interface Checkout {
  settings: RewardSettings;
  shop: ShopNow;
  address: StoredAddress | null;
  zone: ShopZone | null;
  cart: CartItem[];
  priced: ShopPricedCart;
  lines: PricedLine[];
  summary: CartSummaryItem[];
  buy1Get1: boolean;
  socialRequired: boolean;
  inviterId: string | null;
  quote: Quote;
}

/** The shop's refusal in the app's error codes. A fee the till has no item for cannot be billed: the zone is off. */
function refuse(refusal: ShopRefusal, zone: ShopZone | null): never {
  if (refusal.code === 'fee_item_missing') {
    return fail('zone_paused', `Delivery to ${zone?.name ?? 'this area'} is not open in the app yet. Try pick-up.`);
  }
  const code: ApiErrorCode = refusal.code;
  return fail(code, refusal.message);
}

/** The cart against the app's menu: on it, on now, deliverable when delivered, choices by the till's rules. */
function cartOf(shop: ShopNow, body: QuoteRequest): CartItem[] {
  const qtyById = new Map<string, number>();
  return body.lines.map((line) => {
    const item = shop.menu.byId.get(line.itemId);
    if (!item) fail('item_unavailable', 'Something in your order is no longer on the menu');
    if (!item.view.available) fail('item_unavailable', `${item.view.name} is not on right now`);
    if (body.fulfilment === 'delivery' && item.view.pickupOnly) {
      fail('item_unavailable', `${item.view.name} is pick-up only. Switch to pick-up, or remove it.`);
    }
    const qty = (qtyById.get(line.itemId) ?? 0) + line.qty;
    if (qty > MAX_QTY_PER_ITEM) fail('bad_request', `Up to ${MAX_QTY_PER_ITEM} of one item per order. For more, call us.`);
    qtyById.set(line.itemId, qty);
    const problem = choiceProblem(item, line.choices);
    if (problem !== null) fail('bad_choice', problem);
    return { item, qty: line.qty, choices: [...line.choices] };
  });
}

// OWNER-CHECK: new customer-facing lines (2026-12-08), English like every server message. Few words, one reason each.
const ONE_LAUNCH_ITEM = 'Only one welcome gift per order.';
const LAUNCH_REFUSALS: Record<LaunchBlockReason, string> = {
  offer_off: 'The welcome gift is not on right now.',
  rewards_off: 'The welcome gift is not on right now.',
  welcome_off: 'The welcome gift is not on right now.',
  staff: 'The welcome gift is not for staff phones.',
  welcome_taken: 'You already had your welcome gift.',
  ordered_before: 'The welcome gift is for your first app order only.',
  order_open: 'Your welcome gift is already in an order.',
  phone_used: 'This number already had a welcome gift.',
  device_used: 'This phone already had a welcome gift.',
  invite_only: "The welcome gift now needs a friend's invite.",
};

/**
 * A cart with a launch item (the welcome gift): exactly one launch line with a quantity of 1, and only for a customer
 * launchEligibility allows (GET me `launchOffer` gives the same answer). Refused with `item_unavailable` otherwise.
 */
async function refuseLaunch(
  db: Db,
  args: { cart: readonly CartItem[]; customer: Customer; deviceHash: string | null; settings: RewardSettings; spendAvailable: boolean; now: Date },
): Promise<void> {
  const launch = args.cart.filter((c) => c.item.view.kind === 'launch');
  if (launch.length === 0) return;
  if (launch.length > 1 || launch.some((c) => c.qty !== 1)) fail('item_unavailable', ONE_LAUNCH_ITEM);
  const decision = await launchDecisionFor(db, args);
  if (decision.decision === 'block') fail('item_unavailable', LAUNCH_REFUSALS[decision.reason]);
}

/**
 * The shop's answer must be the cart it was asked to price, line for line, and add up: the app server stores it as
 * the bill, so anything else is a fault, never an order.
 */
function checkPriced(cart: readonly CartItem[], priced: ShopPricedCart): void {
  const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);
  const ok =
    priced.lines.length === cart.length &&
    priced.lines.every((l, i) => {
      const c = cart[i];
      return (
        c !== undefined &&
        l.posItemId === c.item.shop.posItemId &&
        l.qty === c.qty &&
        l.lineTotalCents === l.unitPriceCents * l.qty &&
        l.discountCents >= 0 &&
        l.discountCents <= l.lineTotalCents &&
        l.includedTaxCents >= 0 &&
        l.includedTaxCents <= l.lineTotalCents - l.discountCents &&
        l.taxCents >= 0
      );
    }) &&
    priced.items.length === cart.length + (priced.deliveryFeeCents > 0 ? 1 : 0) &&
    sum(priced.lines.map((l) => l.lineTotalCents)) + priced.deliveryFeeCents === priced.subtotalCents &&
    sum(priced.lines.map((l) => l.discountCents)) === priced.discountCents &&
    sum(priced.lines.map((l) => l.taxCents)) <= priced.taxCents &&
    priced.subtotalCents - priced.discountCents + priced.taxCents === priced.totalCents;
  if (!ok) fail('internal', 'Something went wrong. Try again.');
}

/**
 * Prices a cart for a customer: the shop prices it exactly as its website would (ShopPolicy.priceCart), then the
 * rules engine adds Cheese Cash on top. Server side only; the app's prices are never trusted. `deviceHash`: the
 * session's device (the launch offer is one per device). `shopRead`: the shop's state already read (placeOrder reads
 * it before its transaction); a failed read is thrown here, where it would have been read.
 */
async function checkout(
  ctx: HandlerContext,
  db: Db,
  customer: Customer,
  deviceHash: string | null,
  body: QuoteRequest,
  shopRead?: Promise<ShopNow>,
): Promise<Checkout> {
  const shop = await (shopRead ?? shopNow(ctx));
  const settings = spendSettings(earningSettings(await loadSettings(db, ctx.config.branchId), customer), shop.status);
  if (!shop.status.accepting) fail('shop_closed', CLOSED);
  let address: StoredAddress | null = null;
  let zone: ShopZone | null = null;
  if (body.fulfilment === 'pickup') {
    if (!shop.status.pickupAvailable) fail('pickup_off', 'Pick-up is off right now. Choose delivery.');
  } else {
    address = body.addressId === null ? null : await addressById(db, customer.id, body.addressId);
    if (address === null) fail('bad_request', 'Choose a delivery address');
    const found = shop.zones.zones.find((z) => z.id === address?.zoneId);
    if (!found) fail('outside_zone', 'We do not deliver to that area. Choose another address, or pick up.');
    if (found.paused) fail('zone_paused', `Delivery to ${found.name} is paused right now. Try pick-up.`);
    zone = found;
  }
  const cart = cartOf(shop, body);
  await refuseLaunch(db, { cart, customer, deviceHash, settings, spendAvailable: shop.status.appCreditBilled, now: ctx.now });
  const buy1Get1 = cart.some((c) => c.item.shop.buy1Get1);

  const result = await ctx.shop.priceCart(
    {
      lines: cart.map((c) => ({ posItemId: c.item.shop.posItemId, qty: c.qty, modifierIds: c.choices })),
      fulfilment: body.fulfilment,
      zoneId: zone?.id ?? null,
    },
    ctx.now,
  );
  if (!result.ok) refuse(result.refusal, zone);
  const priced = result.priced;
  checkPriced(cart, priced);
  // Never % off on a launch item (the till's "never discounted"): if the shop discounted one anyway, it is refused, so
  // its cashback is never more than the customer paid for it.
  if (cart.some((c, i) => c.item.view.kind === 'launch' && (priced.lines[i]?.discountCents ?? 0) > 0)) {
    fail('item_unavailable', LAUNCH_REFUSALS.offer_off);
  }

  const costs = await loadItemCosts(db, ctx.config.branchId);
  const food: FoodLine[] = [];
  const lines: PricedLine[] = [];
  cart.forEach((c, i) => {
    const p = priced.lines[i];
    if (!p) return;
    const id = c.item.view.id;
    const options = new Map(c.item.shop.choiceGroups.flatMap((g) => g.options.map((o) => [o.posModifierId, o] as const)));
    food.push({
      itemId: id,
      foodClass: c.item.view.kind,
      unitPriceCents: p.unitPriceCents,
      qty: p.qty,
      unitCostCents: costs.get(id) ?? null,
      shopDiscountCents: p.discountCents,
      includedTaxCents: p.includedTaxCents,
      addOnCents: addOnCentsOf(c.choices.map((choiceId) => ({ priceDeltaCents: options.get(choiceId)?.priceDeltaCents ?? 0 }))),
    });
    lines.push({
      itemId: id,
      name: c.item.view.name,
      kind: c.item.view.kind,
      qty: p.qty,
      unitPriceCents: p.unitPriceCents,
      lineTotalCents: p.lineTotalCents,
      choices: c.choices.map((choiceId) => {
        const o = options.get(choiceId);
        return { id: choiceId, name: o?.label ?? 'Choice', priceDeltaCents: o?.priceDeltaCents ?? 0 };
      }),
      image: c.item.view.image,
    });
  });

  const wallet = await loadWallet(db, customer.id, ctx.now, settings);
  const inviter = await inviterShareContext(db, customer.id, ctx.now, settings);
  const quote = quoteOrder({
    lines: food,
    taxCents: priced.taxCents,
    deliveryFeeCents: priced.deliveryFeeCents,
    wallet: wallet.entries,
    activityExpiresAt: wallet.activity.expiresAt,
    useCheeseCash: body.useCheeseCash,
    level: customer.level,
    inviter: inviter?.context ?? null,
    now: ctx.now,
    settings,
  });
  // The engine's bill before credit is the shop's own, to the paisa.
  if (quote.totalCents + quote.creditAppliedCents !== priced.totalCents) fail('internal', 'Something went wrong. Try again.');
  return {
    settings,
    shop,
    address,
    zone,
    cart,
    priced,
    lines,
    summary: cart.map((c) => ({ qty: c.qty, shortName: c.item.view.shortName })),
    buy1Get1,
    socialRequired: buy1Get1 && shop.buy1Get1.asksSocial,
    inviterId: inviter?.inviterId ?? null,
    quote,
  };
}

function quoteView(c: Checkout): QuoteResponse {
  const q = c.quote;
  return {
    lines: c.lines,
    foodSubtotalCents: q.foodSubtotalCents,
    shopDiscountCents: q.shopDiscountCents,
    taxCents: q.taxCents,
    eligibleFoodCents: q.eligibleFoodCents,
    deliveryFeeCents: q.deliveryFeeCents,
    creditAvailableCents: q.creditAvailableCents,
    creditUsableCents: q.creditUsableCents,
    creditAppliedCents: q.creditAppliedCents,
    creditShortfallCents: q.creditShortfallCents,
    welcomeAvailableCents: q.welcomeAvailableCents,
    welcomeUsableCents: q.welcomeUsableCents,
    welcomeShortfallCents: q.welcomeShortfallCents,
    totalCents: q.totalCents,
    earnPreviewCents: q.earnPreviewCents,
    rewardsPaused: !c.settings.rewardsEnabled,
    socialHandleRequired: c.socialRequired,
    launchCashbackCents: q.launchCashbackCents,
  };
}

/** POST quote */
export async function quote(ctx: HandlerContext, input: EndpointInput): Promise<QuoteResponse> {
  const session = await requireSession(ctx);
  const body = parseInput(QuoteRequestSchema, input.body);
  return quoteView(await checkout(ctx, ctx.db, session.customer, session.deviceHash, body));
}

/** The shop's flood limits on web_orders: per phone and site-wide in 15 minutes (as its orders route). */
async function refuseFlood(db: Db, phone: string, now: Date): Promise<void> {
  const since = new Date(now.getTime() - LIMITS.ordersPerPhone.minutes * MINUTE_MS);
  const mine = await db.query<{ n: unknown }>('SELECT count(*)::int AS n FROM web_orders WHERE customer_phone = $1 AND created_at > $2', [
    phone,
    since,
  ]);
  if (int(mine[0]?.n ?? 0) >= LIMITS.ordersPerPhone.max) {
    fail('rate_limited', 'You placed a few orders just now. Wait a few minutes, or call the shop.');
  }
  const siteSince = new Date(now.getTime() - LIMITS.ordersSiteWide.minutes * MINUTE_MS);
  const all = await db.query<{ n: unknown }>('SELECT count(*)::int AS n FROM web_orders WHERE created_at > $1', [siteSince]);
  if (int(all[0]?.n ?? 0) >= LIMITS.ordersSiteWide.max) fail('rate_limited', 'We are very busy right now. Try again in a few minutes.');
}

/** The request as stored for the idempotency check: a retry with other items is refused, not merged. */
function requestHash(body: PlaceOrderRequest): Promise<string> {
  return sha256Hex(JSON.stringify(body));
}

/**
 * How long POST orders waits for the shop's reads before its transaction opens. They come through the site's request
 * pool, where postgres.js reconnects for ever when a connection fails during startup: inside the transaction they were
 * bounded by its deadline, out here by this. Past it the read fails as 503 'unavailable', where checkout reads it.
 */
export const SHOP_READ_MS = 10_000;

/** shopNow, or HandlerError 'unavailable' once it has taken SHOP_READ_MS (the read itself is left unawaited). */
function shopNowWithin(ctx: HandlerContext): Promise<ShopNow> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new HandlerError('unavailable', UNAVAILABLE_MESSAGE)), SHOP_READ_MS);
  });
  return Promise.race([shopNow(ctx), late]).finally(() => clearTimeout(timer));
}

/**
 * POST orders (Idempotency-Key header). One transaction: the customer's row is locked first, so two orders can never
 * spend the same Cheese Cash; the order goes into the shop's web_orders exactly as its website's orders route writes
 * one (the shop's own pricing: subtotal with the zone's delivery-charge line, its offer, its tax, its total, its
 * discount parts, items_json with POS modifier ids), with rw_app_orders and the pending cashback beside it. A retry
 * returns the same order.
 */
export async function placeOrder(ctx: HandlerContext, input: EndpointInput): Promise<PlaceOrderResponse> {
  const session: Session = await requireSession(ctx);
  // A Play review account (D7) browses, quotes and sees checkout, but never orders: nothing is written, no web_orders
  // row, so a review order can never reach the till.
  if (isReviewPhone(ctx.config, session.customer.phone)) fail('forbidden', 'This is a test account. It cannot place orders.');
  const key = requireIdempotencyKey(input.idempotencyKey);

  const body = parseInput(PlaceOrderRequestSchema, input.body);
  const hash = await requestHash(body);
  const { now, config } = ctx;
  // The shop's side (its stored menu and the till's heartbeat, which the site reads through its request pool: another
  // connection) is read BEFORE the transaction opens, so nothing inside it waits on anything but its own statements
  // while it holds its connection and the customer's row lock (the TEST Worker, 7 Dec 2026: TX_DEADLINE on cold
  // isolates). A failed read is thrown inside, where checkout reads it: a retry of a placed order still gets its order.
  // A read that hangs fails at SHOP_READ_MS, as it did at the transaction's deadline when it was read inside.
  const shopRead = shopNowWithin(ctx);
  await shopRead.catch(() => undefined);
  const orderId = await ctx.db.tx(async (db) => {
    const customer = await lockCustomer(db, session.customer.id);
    const phone = session.customer.phone;
    const existing = await appOrderByKey(db, customer.id, key);
    if (existing !== null) {
      if (existing.requestHash !== hash) fail('conflict', 'This order was already placed with different items.');
      return existing.orderId;
    }
    await refuseFlood(db, phone, now);

    const c = await checkout(ctx, db, customer, session.deviceHash, body, shopRead);
    const q = c.quote;
    const social = cleanSocial(body.socialHandle);
    if (c.socialRequired && social === null) {
      fail('social_required', 'Add your Instagram or Facebook name to get the Buy 1 Get 1 deal.');
    }
    if (q.totalCents !== body.expectedTotalCents) fail('price_changed', 'Your total changed. Check your order and try again.');

    const id = uuidV7(now);
    const notes = composeAppNotes({ buy1Get1: c.buy1Get1, social, notes: body.notes });
    const values = [
      id,
      // The till prints in Code Page 437: an Urdu or emoji WhatsApp name would come out as "????" on the ticket.
      printableName(customer.name) ?? config.fallbackCustomerName,
      phone,
      c.address === null ? PICKUP_ADDRESS : c.address.line,
      c.zone === null ? PICKUP_AREA : c.zone.name,
      notes,
      JSON.stringify(c.priced.items),
      c.priced.subtotalCents,
      c.priced.discountCents,
      c.priced.taxCents,
      q.totalCents,
      body.fulfilment,
      // TEXT on the shop's table (web-order-columns): the JSON string, as its orders route writes it.
      c.priced.discountParts === null ? null : JSON.stringify(c.priced.discountParts),
      now,
    ];
    if (q.creditAppliedCents === 0) {
      await db.query(
        `INSERT INTO web_orders (id, status, customer_name, customer_phone, address_line, area, notes, items_json,
                                 subtotal_cents, discount_cents, tax_cents, total_cents, payment_method, fulfilment,
                                 discount_parts_json, created_at, updated_at)
         VALUES ($1, 'new', $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, 'cod', $12, $13, $14, $14)`,
        values,
      );
    } else {
      // Phase 2 only (spending on AND the till bills it, ShopStatus.appCreditBilled): the credit is its own column the
      // till's app-credit release reads; the shop's discount and tax stay its own. Never a note for the cashier.
      await db.query(
        `INSERT INTO web_orders (id, status, customer_name, customer_phone, address_line, area, notes, items_json,
                                 subtotal_cents, discount_cents, tax_cents, total_cents, payment_method, fulfilment,
                                 discount_parts_json, created_at, updated_at, app_credit_cents)
         VALUES ($1, 'new', $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, 'cod', $12, $13, $14, $14, $15)`,
        [...values, q.creditAppliedCents],
      );
    }
    const welcomeUsed = q.draws.filter((d) => d.bucket === 'welcome').reduce((sum, d) => sum + d.amountCents, 0);
    await db.query(
      `INSERT INTO rw_app_orders (order_id, customer_id, idempotency_key, request_hash, branch_id, fulfilment, address_id,
                                  address_key, device_hash, inviter_id, food_subtotal_cents, eligible_food_cents,
                                  credit_used_cents, welcome_used_cents, delivery_fee_cents, total_cents, cashback_cents,
                                  trimmed, lines, rewards, placed_at, eta_at, shop_discount_cents, tax_cents)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19::jsonb, $20::jsonb, $21, $22, $23, $24)`,
      [
        id,
        customer.id,
        key,
        hash,
        config.branchId,
        body.fulfilment,
        c.address?.id ?? null,
        c.address?.addressKey ?? null,
        session.deviceHash,
        c.inviterId,
        q.rewardBaseCents,
        q.eligibleFoodCents,
        q.creditAppliedCents,
        welcomeUsed,
        q.deliveryFeeCents,
        q.totalCents,
        q.earnPreviewCents,
        q.rewards.guard.trims.length > 0,
        JSON.stringify({ priced: c.lines, summary: summaryOf(c.summary) }),
        // The welcome is decided by what held when the order was placed, never by a later switch (welcomeEarned): kept
        // with the snapshot, with the launch cashback the quote promised.
        JSON.stringify({ ...q.rewards, launchOfferLive: launchOfferLive(c.settings, now), launchCashbackCents: q.launchCashbackCents }),
        now,
        addMinutes(now, config.etaMinutes),
        q.shopDiscountCents,
        q.taxCents,
      ],
    );
    const rows: KeyedEntry[] = q.draws.map((d) => ({
      key: `order:${id}:spend:${d.lotId}`,
      entry: {
        kind: 'spend',
        bucket: d.bucket,
        amountCents: -d.amountCents,
        lotId: d.lotId,
        createdAt: now,
        availableAt: null,
        expiresAt: null,
        refs: { orderId: id },
      },
    }));
    if (q.earnPreviewCents > 0) {
      rows.push({
        key: `order:${id}:earn`,
        entry: {
          kind: 'earn_pending',
          bucket: 'cashback',
          amountCents: q.earnPreviewCents,
          lotId: null,
          createdAt: now,
          availableAt: null,
          expiresAt: null,
          refs: { orderId: id, reason: 'order' },
        },
      });
    }
    await appendLedger(db, customer.id, rows);
    return id;
  });
  const placed = await appOrderById(ctx.db, orderId);
  if (placed === null) return fail('internal', 'Something went wrong. Try again.');
  return { order: await orderDetail(ctx.db, placed, now) };
}
