import { isLaunchCategory } from '@cheeseoclock/rewards-shared';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import { sql } from '@/lib/db';
import {
  deliveryMinimumMessage,
  factsFromBlock,
  findFactZone,
  outsideZoneMessage,
  zonePausedMessage,
} from '@/lib/delivery-facts';
import { callFirstLine } from '@/lib/call-first';
import { composeNotes, cleanSocial, parsePin } from '@/lib/checkout-extras';
import { feeItemIdsOf, zoneFeeItemFor } from '@/lib/delivery-zones';
import { formatCents, normalizePhone } from '@/lib/format';
import { sendServerPurchase } from '@/lib/meta-capi';
import { menuWithoutDrinkBrand } from '@/lib/menu-view';
import { validateModifierSelection, validateOrderable } from '@/lib/order-validation';
import { priceOrder, type PricedLine } from '@/lib/pricing';
import { checkOrderRate, clientIpHash, recordOrderPlaced } from '@/lib/rate-limit';
import { parseStoredSettings } from '@/lib/site-facts';
import { getStoreStatus } from '@/lib/store-status';
import { ensureWebOrderColumns } from '@/lib/web-order-columns';
import { recordLinkOrder, resolveLink, type WaLinkOwner } from '@/lib/whatsapp-store';
import {
  BUY_1_GET_1_SOCIAL_MESSAGE,
  buy1Get1ClosedMessage,
  buy1Get1OpenAt,
  closedNoticeInForce,
  deliveryMinimumShortfallCents,
  isBuy1Get1Category,
  type PublishedMenu,
  type WebFulfilment,
  type WebOrderItem,
} from '@cheeseoclock/shared-types';

export const dynamic = 'force-dynamic';

/**
 * Public: place a COD order — delivered, or picked up from the shop.
 *
 * Refused unless the POS is currently accepting online orders (see
 * lib/store-status) — an order no till is watching never gets cooked.
 *
 * The client sends posItemId + modifier ids + quantities. We re-price
 * EVERYTHING server-side against the published menu — the client's totals
 * are display-only and never trusted. The POS will re-price again at import
 * (its DB is authoritative), so the worst a stale menu can cause is a small
 * estimate drift on the confirmation page, never a wrong charge: cash is
 * collected against the POS receipt. Totals follow the till's own maths
 * (lib/pricing).
 *
 * Delivery areas (lib/delivery-facts): a delivery must name one of the
 * areas the owner delivers to — the settings block stored with the menu
 * (Settings → Delivery areas & fees on the till), or the compiled DHA /
 * Clifton list until a block arrives. Anything else is refused, and so is an
 * area the owner has switched off. The area's fee rides to the till as its
 * "Delivery Charge (Rs N)" menu item, added here — never chosen by the
 * client: the area's own fee item (feeItemId) when the menu has it at the
 * fee, else today's match by name and price, else a note for the cashier to
 * add it by hand.
 *
 * Pickup: no zone, no address, the owner's pick-up % (the settings block's,
 * or before one the listening till's announced %) off every line except
 * items the published menu marks no-discount (value deals) — and only while
 * the owner offers it and that till has announced it can import pickup
 * orders, because an older POS would book one as a delivery at full price.
 * Each stored line whose item is marked carries `noDiscount: true`, on a
 * pick-up and a delivery alike, so the till reads the % back on the lines it
 * was worked on (shared-types web-bridge.ts, NO DISCOUNT ON VALUE DEALS).
 *
 * The owner's website messages (v0.7.30, shared-types web-bridge.ts WEBSITE
 * MESSAGES), from the same block: while the shop is closed, the owner's
 * closed notice (until its last Karachi day) is the store_closed sentence;
 * and a DELIVERY whose food is under the owner's smallest delivery order is
 * refused ('below_minimum') after pricing — a pick-up never is. With neither
 * stored, exactly as before.
 */

/** The words for an app-only item in a website order ('app_only'): the checkout shows them on the cart. */
function appOnlyMessage(itemName: string): string {
  // OWNER-CHECK: new 2026-12-08 (app launch offer)
  return `${itemName} is an app-only offer. Remove it to order here.`;
}

/** Today's store_closed sentence: what a closed shop says with no closed notice of the owner's. */
const STORE_CLOSED_MESSAGE =
  'We are not taking online orders at the moment. Please order on WhatsApp or give us a call — we will take it right away.';

// The messages below reach the customer as written (the checkout shows the
// first field error), so they are sentences, not Zod's defaults.
const OrderItemSchema = z.object({
  posItemId: z.string().min(1),
  quantity: z
    .number()
    .int()
    .min(1)
    .max(50, 'Up to 50 of one item per order — for more, call or WhatsApp us.'),
  modifierIds: z.array(z.string()).max(30).default([]),
  notes: z.string().max(300, 'Keep each item’s note under 300 characters.').optional(),
});

const PlaceOrderSchema = z
  .object({
    /** Absent from pages loaded before pickup existed: a delivery. */
    fulfilment: z.enum(['delivery', 'pickup']).default('delivery'),
    customerName: z
      .string()
      .trim()
      .min(2, 'Please enter your name.')
      .max(80, 'Please shorten your name to 80 characters.'),
    customerPhone: z
      .string()
      .trim()
      .min(7, 'Enter a Pakistani mobile number, like 0300 1234567.')
      .max(20, 'Enter a Pakistani mobile number, like 0300 1234567.'),
    addressLine: z.string().trim().max(300, 'Please shorten the address to 300 characters.').optional(),
    /** An area id (the settings block's, else the compiled list's). Required for a delivery: no zone, no delivery. */
    zoneId: z.string().trim().max(40).optional(),
    notes: z.string().trim().max(500, 'Please keep the notes under 500 characters.').optional(),
    /**
     * Two optional extras (5 Oct 2026, lib/checkout-extras): where a delivery customer pinned themselves
     * ({ lat, lng, accuracyM }) and their Instagram / Facebook handle for the Tag-us offer. They ride in the
     * order's notes (a map link, "Social: …") and are read leniently — whatever is not one is dropped, never
     * a reason to refuse an order.
     */
    locationPin: z.unknown().optional(),
    social: z.unknown().optional(),
    items: z
      .array(OrderItemSchema)
      .min(1, 'Your order is empty.')
      .max(50, 'That is a very big order — please call or WhatsApp us to place it.'),
    /**
     * Idempotency key, generated by the browser once per checkout. A double
     * tap, or a retry after a lost response, replays the same id and gets the
     * order that already exists instead of a second one.
     */
    clientOrderId: z.string().uuid().optional(),
    /**
     * A Meta Test events code the page was opened with (lib/meta-pixel readTestCode): this order's
     * server-side Purchase then shows in Events Manager → Test events. Anything else is ignored.
     */
    metaTestCode: z.string().max(40).optional(),
    /**
     * The customer's personal WhatsApp order link the page was opened with (lib/wa-link, 26 Oct 2026): the order is
     * a WhatsApp order, and the ad that brought the chat is its ad. An unknown or expired one is ignored.
     */
    waToken: z.string().trim().max(40).optional(),
    /**
     * A quote, not an order (the WhatsApp ordering bot's summary before the customer confirms, lib/whatsapp-bot):
     * every check and the server's pricing as for a real order, then the totals and lines back — nothing stored,
     * counted or sent to Meta. Prices are public, so anyone may ask.
     */
    dryRun: z.boolean().optional(),
    /** Honeypot — real users never fill this hidden field. */
    website: z.string().max(0).optional(),
  })
  .superRefine((v, ctx) => {
    if (v.fulfilment !== 'delivery') return;
    if (!v.zoneId) {
      ctx.addIssue({ code: 'custom', path: ['zoneId'], message: 'Choose your delivery area' });
    }
    if (!v.addressLine || v.addressLine.length < 5) {
      ctx.addIssue({ code: 'custom', path: ['addressLine'], message: 'Enter your house and street' });
    }
  });

/** What a pickup order shows as its address, on the site and at the till. */
const PICKUP_ADDRESS = 'PICK-UP — customer collects from the shop';
const PICKUP_AREA = 'Pick-up';

interface StoredTotals {
  id: string;
  fulfilment: WebFulfilment;
  subtotal_cents: number;
  discount_cents: number;
  tax_cents: number;
  total_cents: number;
}

/**
 * The number has had a website order delivered (lib/call-first): the shop knows it is real. Fails open — a lookup
 * that throws counts as trusted, so a bad moment in the database never puts a warning on a regular's order, nor
 * stops one.
 */
async function hasDeliveredOrder(phone: string): Promise<boolean> {
  try {
    const rows = (await sql()`
      SELECT 1 FROM web_orders WHERE customer_phone = ${phone} AND status = 'delivered' LIMIT 1
    `) as unknown[];
    return rows.length > 0;
  } catch (e) {
    console.error('delivered-order lookup failed — no call-first warning', e);
    return true;
  }
}

/** The WhatsApp link's owner, or null — unknown, expired, or the lookup failed (an order is never refused for it). */
async function whatsappLinkOf(token: string): Promise<WaLinkOwner | null> {
  try {
    return await resolveLink(token);
  } catch (e) {
    console.error('whatsapp link lookup failed — ordered as a website order', e);
    return null;
  }
}

async function findExisting(id: string): Promise<StoredTotals | null> {
  const rows = (await sql()`
    SELECT id, fulfilment, subtotal_cents, discount_cents, tax_cents, total_cents
      FROM web_orders WHERE id = ${id}
  `) as StoredTotals[];
  return rows[0] ?? null;
}

function placedResponse(row: StoredTotals, replayed: boolean): Response {
  return Response.json({
    ok: true,
    data: {
      orderId: row.id,
      fulfilment: row.fulfilment,
      subtotalCents: row.subtotal_cents,
      discountCents: row.discount_cents,
      taxCents: row.tax_cents,
      totalCents: row.total_cents,
      replayed,
    },
  });
}

export async function POST(req: Request): Promise<Response> {
  try {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return Response.json({ ok: false, error: 'bad_request' }, { status: 400 });
    }
    const parsed = PlaceOrderSchema.safeParse(body);
    if (!parsed.success) {
      return Response.json(
        { ok: false, error: 'validation', details: parsed.error.flatten().fieldErrors },
        { status: 400 },
      );
    }
    const input = parsed.data;
    const pickup = input.fulfilment === 'pickup';
    await ensureWebOrderColumns();

    // Same checkout submitted twice (double tap, or a retry after the first
    // response was lost): hand back the order that already exists. Checked
    // before the store gate and the limiter so a replay is never refused or
    // counted.
    if (input.clientOrderId) {
      const existing = await findExisting(input.clientOrderId);
      if (existing) return placedResponse(existing, true);
    }

    // Where the owner delivers: the settings block stored with the menu, else
    // the built-in areas. Only the block here (the menu, with its images, is
    // read after the flood check below).
    const settingsRows = (await sql()`
      SELECT menu_json -> 'settings' AS settings FROM site_menu WHERE id = 1
    `) as Array<{ settings: unknown }>;
    const block = parseStoredSettings(settingsRows[0]?.settings ?? null);
    const facts = factsFromBlock(block);

    // Only where the owner delivers — the owner's rule, not a UI nicety.
    const zoneAsked = pickup ? undefined : findFactZone(facts, input.zoneId);
    if (!pickup && !zoneAsked) {
      return Response.json(
        { ok: false, error: 'outside_zone', message: outsideZoneMessage(facts) },
        { status: 400 },
      );
    }
    if (zoneAsked && !zoneAsked.active) {
      return Response.json(
        { ok: false, error: 'zone_paused', message: zonePausedMessage(zoneAsked) },
        { status: 400 },
      );
    }

    // The till is the authority on whether anyone is listening. Checked before
    // any pricing work and regardless of what the page showed — a customer who
    // loaded the menu while the shop was open must not slip an order through
    // after it closed.
    const store = await getStoreStatus();
    if (!store.acceptingOrders) {
      // The owner's closed notice while it is in force (its last Karachi day included), else today's words.
      return Response.json(
        {
          ok: false,
          error: 'store_closed',
          message: closedNoticeInForce(block?.closedNotice, Date.now()) ?? STORE_CLOSED_MESSAGE,
        },
        { status: 409 },
      );
    }
    if (pickup && !store.pickupAvailable) {
      return Response.json(
        {
          ok: false,
          error: 'pickup_unavailable',
          message:
            'Online pick-up is not available right now. Choose delivery, or order on WhatsApp and collect from the shop.',
        },
        { status: 409 },
      );
    }

    const phone = normalizePhone(input.customerPhone);
    if (!phone) {
      return Response.json(
        { ok: false, error: 'validation', details: { customerPhone: ['Enter a valid Pakistani mobile number'] } },
        { status: 400 },
      );
    }

    // Flood check before any real work. Fails open — see lib/rate-limit.
    const rate = await checkOrderRate(phone, clientIpHash(req));
    if (!rate.allowed) {
      return Response.json(
        {
          ok: false,
          error: 'rate_limited',
          message:
            'That is a lot of orders in a short window. Please wait a few minutes, or call us and we will take it over the phone.',
        },
        { status: 429, headers: { 'Retry-After': String(rate.retryAfterSec) } },
      );
    }

    // Load the published menu and re-price server-side. Brand-free names (the
    // till sells drinks as "Pepsi"; customers read "Cola"): what the order
    // stores and every message below says them as the menu page did. Ids and
    // prices are the till's own — it imports by id.
    const menuRows = (await sql()`
      SELECT menu_json FROM site_menu WHERE id = 1
    `) as Array<{ menu_json: PublishedMenu }>;
    const menu = menuRows[0] ? menuWithoutDrinkBrand(menuRows[0].menu_json) : undefined;
    if (!menu) {
      return Response.json({ ok: false, error: 'menu_not_published' }, { status: 409 });
    }
    // The area again, from the block stored WITH this menu (the same row, the same read): a till's
    // publish that landed since the check above may have moved the fee to a new item this menu
    // carries and the old one does not — the fee and its item must come from one publish.
    const priceFacts = factsFromBlock(parseStoredSettings(menuRows[0]?.menu_json.settings ?? null));
    const zoneNow = pickup ? undefined : findFactZone(priceFacts, input.zoneId);
    if (!pickup && !zoneNow) {
      return Response.json(
        { ok: false, error: 'outside_zone', message: outsideZoneMessage(priceFacts) },
        { status: 400 },
      );
    }
    if (zoneNow && !zoneNow.active) {
      return Response.json(
        { ok: false, error: 'zone_paused', message: zonePausedMessage(zoneNow) },
        { status: 400 },
      );
    }
    const itemIndex = new Map(
      menu.categories.flatMap((c) => c.items.map((i) => [i.posItemId, i] as const)),
    );
    // Each item's category (v0.7.50): a category with its own % prices its lines so.
    const categoryOf = new Map(menu.categories.flatMap((c) => c.items.map((i) => [i.posItemId, c.posCategoryId] as const)));
    const feeItemIds = feeItemIdsOf(menu);
    // The app launch offer's items (the till's "App Launch Deals", owner 8 Dec 2026) are the rewards app's alone: the
    // website never shows them (lib/public-menu withoutAppOnlyItems) and never sells them, whatever a stale page or a
    // hand-made request sends. Refused here only: the app prices them through lib/rewards/shop-policy, never this route.
    const appOnlyIds = new Set(
      menu.categories.filter((c) => isLaunchCategory(c.name)).flatMap((c) => c.items.map((i) => i.posItemId)),
    );

    const priced: PricedLine[] = [];
    const lines: WebOrderItem[] = [];
    for (const line of input.items) {
      const item = itemIndex.get(line.posItemId);
      if (!item) {
        return Response.json(
          { ok: false, error: 'item_not_on_menu', itemId: line.posItemId },
          { status: 409 },
        );
      }
      if (appOnlyIds.has(item.posItemId)) {
        return Response.json({ ok: false, error: 'app_only', message: appOnlyMessage(item.name) }, { status: 409 });
      }
      const notOrderable = validateOrderable(item, input.fulfilment, feeItemIds);
      if (notOrderable) {
        return Response.json(
          { ok: false, error: 'not_deliverable', message: notOrderable },
          { status: 409 },
        );
      }
      const groupError = validateModifierSelection(item, line.modifierIds);
      if (groupError) {
        return Response.json(
          { ok: false, error: 'invalid_modifiers', message: groupError },
          { status: 409 },
        );
      }
      const allMods = item.modifierGroups.flatMap((g) => g.modifiers);
      const modIndex = new Map(allMods.map((m) => [m.posModifierId, m] as const));
      const mods = [];
      let unit = item.basePriceCents;
      for (const modId of line.modifierIds) {
        const mod = modIndex.get(modId);
        if (!mod) {
          return Response.json(
            { ok: false, error: 'modifier_not_on_item', modifierId: modId },
            { status: 409 },
          );
        }
        unit += mod.priceDeltaCents;
        mods.push({
          posModifierId: mod.posModifierId,
          name: mod.name,
          priceDeltaCents: mod.priceDeltaCents,
        });
      }
      // A value deal (the stored menu's mark, never the browser's): no share of the pick-up %,
      // and the flag on its stored line — the LAST key, so an unmarked line's JSON is today's.
      const marked = item.noDiscount === true;
      // Its price includes the tax (0057; the stored menu's mark): it adds none, and the till bills it so
      // (the flag after noDiscount on its stored line, so an unmarked line's JSON is today's).
      const taxIncluded = item.taxIncluded === true;
      priced.push({
        lineTotalCents: unit * line.quantity,
        taxRateBps: item.taxRateBps,
        ...(marked ? { noDiscount: true } : {}),
        categoryId: categoryOf.get(item.posItemId) ?? null,
        ...(taxIncluded ? { taxIncluded: true } : {}),
      });
      lines.push({
        posItemId: item.posItemId,
        name: item.name,
        quantity: line.quantity,
        unitPriceCents: unit,
        modifiers: mods,
        notes: line.notes?.trim() || null,
        ...(marked ? { noDiscount: true as const } : {}),
        ...(taxIncluded ? { taxIncluded: true as const } : {}),
      });
    }

    // Buy 1 Get 1 deals (shared-types buy-1-get-1; owner 7 Oct 2026): sold only while the owner's rules say so —
    // the block stored with this menu (Settings → Money & discounts on the till; the poster's 1–7 PM with none) — by
    // this server's clock (Karachi). While the rules ask for it, the customer's Instagram / Facebook name is required:
    // it leads the order's notes so the cashier knows whose post to check. A replayed order never gets here (answered
    // above), so a retry after closing of an order placed at 6:59 still gets its order back.
    const dealRules = priceFacts.buy1Get1;
    const buy1Get1Ids = new Set(
      menu.categories.filter((c) => isBuy1Get1Category(c.name)).flatMap((c) => c.items.map((i) => i.posItemId)),
    );
    const buy1Get1 = input.items.some((l) => buy1Get1Ids.has(l.posItemId));
    if (buy1Get1 && !buy1Get1OpenAt(Date.now(), dealRules)) {
      return Response.json(
        { ok: false, error: 'buy1get1_closed', message: `${buy1Get1ClosedMessage(dealRules)} Remove the deal to order now.` },
        { status: 409 },
      );
    }
    if (buy1Get1 && dealRules.asksSocial && cleanSocial(input.social) === null) {
      return Response.json({ ok: false, error: 'buy1get1_social', message: BUY_1_GET_1_SOCIAL_MESSAGE }, { status: 400 });
    }

    // The owner's smallest website DELIVERY order (the block stored with this menu; 0 = none, as
    // before): the food just priced — each line with its choices, times its quantity — before tax,
    // the delivery charge (added below) and any discount. A pick-up is never refused.
    if (!pickup) {
      const minimum = priceFacts.minDeliveryOrderCents;
      const food = priced.reduce((sum, l) => sum + l.lineTotalCents, 0);
      const short = deliveryMinimumShortfallCents(food, minimum);
      if (short > 0) {
        return Response.json(
          { ok: false, error: 'below_minimum', message: deliveryMinimumMessage(minimum, short, store.pickupAvailable) },
          { status: 409 },
        );
      }
    }

    // The food as the Meta Pixel's Purchase lists it (lib/meta-capi): taken before the delivery charge joins the lines.
    const metaLines = lines.map((l) => ({ id: l.posItemId, quantity: l.quantity, unitCents: l.unitPriceCents }));

    let orderNotes = input.notes?.trim() || null;
    const zone = zoneNow;
    if (zone && zone.feeCents > 0) {
      // The area's fee, as the till's own delivery-charge item so the receipt
      // and the rider's cash agree: its own item (feeItemId), else the item
      // named for that fee. A till whose menu has neither (it has not
      // imported them, or an older till published over a kept block) still
      // gets the order, with the fee spelled out for the cashier. A free area
      // has no charge line.
      const feeItem = zoneFeeItemFor(menu, zone);
      // The charge never takes a share of the website's delivery % (WEBSITE DELIVERY DISCOUNT, v0.7.37):
      // noDiscount on its PRICED line only — its stored line stays as before (the till knows it by name).
      if (feeItem) {
        priced.push({ lineTotalCents: feeItem.basePriceCents, taxRateBps: feeItem.taxRateBps, noDiscount: true });
        lines.push({
          posItemId: feeItem.posItemId,
          name: feeItem.name,
          quantity: 1,
          unitPriceCents: feeItem.basePriceCents,
          modifiers: [],
          notes: null,
        });
      } else {
        priced.push({ lineTotalCents: zone.feeCents, taxRateBps: 0, noDiscount: true });
        const reminder = `Delivery ${zone.name} ${formatCents(zone.feeCents)} — add the delivery charge by hand`;
        orderNotes = orderNotes ? `${reminder}. ${orderNotes}` : reminder;
      }
    }
    // Opened from the customer's WhatsApp order link: the number they wrote to the shop from is real, so when they
    // order with it there is nothing to call and confirm.
    const waLink = input.waToken ? await whatsappLinkOf(input.waToken) : null;
    // A number the shop has never delivered to, or a made-up-looking address or number: the notes lead with
    // "CALL TO CONFIRM BEFORE COOKING" (lib/call-first, 24 Oct 2026). Never a reason to refuse.
    const callFirst = callFirstLine({
      trusted: waLink?.phone === phone || (await hasDeliveredOrder(phone)),
      phone,
      address: pickup ? null : input.addressLine!.trim(),
    });
    // The warning, the pin (a delivery's only) and the social handle go first, then the customer's own words. The
    // till caps order notes at 500 and prefixes "[web] " — composeNotes stays under it (ORDER_NOTES_MAX 490) or the
    // import fails validation and retries until it gives up; the customer's words are what gives way.
    orderNotes = composeNotes({
      pin: pickup ? null : parsePin(input.locationPin),
      social: cleanSocial(input.social),
      notes: orderNotes,
      buy1Get1,
      callFirst,
      whatsapp: waLink !== null,
    });

    // A pick-up's %, or (v0.7.37) the owner's % off a delivery's food — 0 unless the stored block
    // asks for it and the listening till bills it (store-status deliveryDiscountPercent). And (v0.7.50)
    // the categories with their own %, under the same rules and only while the listening till bills the
    // parts: an order with a line in one carries its parts to the till (discountParts); every other
    // order is priced exactly as before.
    const totals = priceOrder(
      priced,
      pickup ? store.pickupDiscountPercent : store.deliveryDiscountPercent,
      (pickup ? store.pickupCategoryPercents : store.deliveryCategoryPercents) ?? [],
    );
    const { discountParts, ...shownTotals } = totals;
    if (input.dryRun) {
      return Response.json({ ok: true, data: { dryRun: true, fulfilment: input.fulfilment, ...shownTotals, lines } });
    }

    const id = input.clientOrderId ?? uuidv7();
    const inserted = (await sql()`
      INSERT INTO web_orders
        (id, status, customer_name, customer_phone, address_line, area, notes,
         items_json, subtotal_cents, discount_cents, tax_cents, total_cents,
         payment_method, fulfilment, discount_parts_json)
      VALUES
        (${id}, 'new', ${input.customerName.trim()}, ${phone},
         ${pickup ? PICKUP_ADDRESS : input.addressLine!.trim()},
         ${pickup ? PICKUP_AREA : zone!.name},
         ${orderNotes}, ${JSON.stringify(lines)},
         ${totals.subtotalCents}, ${totals.discountCents}, ${totals.taxCents},
         ${totals.totalCents}, 'cod', ${input.fulfilment},
         ${discountParts ? JSON.stringify(discountParts) : null})
      ON CONFLICT (id) DO NOTHING
      RETURNING id
    `) as Array<{ id: string }>;
    if (inserted.length === 0) {
      // Two requests raced past the check above; the other one won.
      const existing = await findExisting(id);
      if (existing) return placedResponse(existing, true);
    }
    // The WhatsApp chat (and its ad) gets the order. Never a reason to fail one already placed.
    if (waLink) {
      await recordLinkOrder(id, waLink).catch((e) => console.error('whatsapp link order not recorded', e));
    }

    // Meta hears of the sale from here too (lib/meta-capi; off without its token), with the same event id as
    // the browser's Purchase so it counts once. It never fails the order and waits CAPI_TIMEOUT_MS at most.
    const toMeta = sendServerPurchase(req, {
      orderId: id,
      totalCents: totals.totalCents,
      lines: metaLines,
      customer: { phone, name: input.customerName },
    }, { testCode: input.metaTestCode ?? null });
    await recordOrderPlaced(clientIpHash(req));
    await toMeta;

    return Response.json({
      ok: true,
      data: { orderId: id, fulfilment: input.fulfilment, ...shownTotals, replayed: false },
    });
  } catch (e) {
    console.error('POST /api/orders failed', e);
    return Response.json({ ok: false, error: 'internal' }, { status: 500 });
  }
}
