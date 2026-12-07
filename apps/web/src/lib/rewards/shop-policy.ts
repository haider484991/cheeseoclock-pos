import type {
  PriceCartRequest,
  PriceCartResult,
  ShopBuy1Get1Rules,
  ShopCategoryPercent,
  ShopChoiceGroup,
  ShopMenu,
  ShopMenuItem,
  ShopPolicy,
  ShopPricedLine,
  ShopRefusalCode,
  ShopStatus,
  ShopZones,
  WebOrderItem,
} from '@cheeseoclock/rewards-server';
import {
  buy1Get1ClosedMessage,
  buy1Get1OpenAt,
  closedNoticeInForce,
  deliveryMinimumShortfallCents,
  isBuy1Get1Category,
  type PublishedMenu,
  type PublishedSettings,
  type WebsiteCategoryPercent,
} from '@cheeseoclock/shared-types';
import { sql } from '@/lib/db';
import {
  activeZones,
  deliveryMinimumMessage,
  factsFromBlock,
  findFactZone,
  outsideZoneMessage,
  zonePausedMessage,
  type SiteFacts,
} from '@/lib/delivery-facts';
import { feeItemIdsOf, isDeliveryChargeItem, zoneFeeItemFor } from '@/lib/delivery-zones';
import { groupLabel, isPickupOnly, menuWithoutDrinkBrand, optionLabel, presetPicks, sheetGroups } from '@/lib/menu-view';
import { validateModifierSelection, validateOrderable } from '@/lib/order-validation';
import { lineBreakdown, priceOrder, type PricedLine } from '@/lib/pricing';
import { withDealsForSale } from '@/lib/public-menu';
import { parseStoredSettings } from '@/lib/site-facts';
import { getStoreStatus, type StoreStatus } from '@/lib/store-status';

/**
 * The rewards app's ShopPolicy (packages/rewards-server shop-policy.ts) on the website's own functions: an app order is
 * checked, priced and written exactly as POST /api/orders would (app/api/orders/route.ts, the same checks in the same
 * order, the same lib/pricing), so one shop has one set of rules and one bill. Read-only: it never writes.
 *
 * One per request (lib/rewards/context.ts appContext): the stored menu and the till's heartbeat are read once and kept
 * for that request. Words to the customer are the website's own (its route's sentences, lib/delivery-facts), or, where
 * the route has none, the rewards server's own lines.
 */

/** app/api/orders/route.ts STORE_CLOSED_MESSAGE (a route file may export nothing else, so the sentence is repeated). */
const STORE_CLOSED_MESSAGE =
  'We are not taking online orders at the moment. Please order on WhatsApp or give us a call — we will take it right away.';
/** app/api/orders/route.ts 'pickup_unavailable'. */
const PICKUP_OFF_MESSAGE = 'Online pick-up is not available right now. Choose delivery, or order on WhatsApp and collect from the shop.';
/** The rewards server's own words (handlers/common.ts) for a shop with no menu yet. */
const MENU_NOT_READY = 'The menu is not ready yet. Try again soon.';
/** The rewards server's own words (handlers/checkout.ts) for an item gone from the menu. */
const ITEM_GONE = 'Something in your order is no longer on the menu';

interface Stored {
  /** The till's menu as stored (site_menu.menu_json), or null before the first publish. */
  menu: PublishedMenu | null;
  /** parseStoredSettings(menu_json.settings): the owner's block, or null (the compiled areas then). */
  block: PublishedSettings | null;
  facts: SiteFacts;
}

/** site_menu's one row, as the orders route reads it (menu_json, its settings block, the facts from it). */
async function readStored(): Promise<Stored> {
  const rows = (await sql()`SELECT menu_json FROM site_menu WHERE id = 1`) as Array<{ menu_json: unknown }>;
  const raw = rows[0]?.menu_json;
  const menu = (typeof raw === 'string' ? JSON.parse(raw) : (raw ?? null)) as PublishedMenu | null;
  const block = parseStoredSettings(menu?.settings ?? null);
  return { menu, block, facts: factsFromBlock(block) };
}

function categoryPercents(list: ReadonlyArray<WebsiteCategoryPercent> | undefined): ShopCategoryPercent[] {
  return (list ?? []).map((p) => ({ categoryId: p.categoryId, percent: p.percent }));
}

const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);

/** The website's ShopPolicy for one request. */
export function siteShopPolicy(): ShopPolicy {
  let stored: Promise<Stored> | null = null;
  let status: Promise<StoreStatus> | null = null;
  const load = () => (stored ??= readStored());
  // lib/store-status: fail closed (CLOSED when it cannot be read), a heartbeat older than 3 minutes is closed.
  const heartbeat = () => (status ??= getStoreStatus());

  async function menu(): Promise<ShopMenu | null> {
    const { menu: published, facts } = await load();
    if (published === null) return null;
    // GET /api/menu's shaping: no drink brand, no Buy 1 Get 1 while its rules are off, no delivery-charge items.
    const forSale = withDealsForSale(menuWithoutDrinkBrand(published), facts.buy1Get1);
    const feeIds = feeItemIdsOf(forSale);
    const items: ShopMenuItem[] = forSale.categories.flatMap((c) =>
      c.items
        .filter((i) => !isDeliveryChargeItem(i, feeIds))
        .map(
          (i): ShopMenuItem => ({
            posItemId: i.posItemId,
            name: i.name,
            description: i.description,
            category: { id: c.posCategoryId, name: c.name, displayOrder: c.displayOrder },
            sortOrder: i.sortOrder,
            priceCents: i.basePriceCents,
            taxRateBps: i.taxRateBps,
            taxIncluded: i.taxIncluded === true,
            noDiscount: i.noDiscount === true,
            pickupOnly: isPickupOnly(i),
            buy1Get1: isBuy1Get1Category(c.name),
            choiceGroups: sheetGroups(i).map(
              (g): ShopChoiceGroup => ({
                posGroupId: g.posGroupId,
                name: g.name,
                label: groupLabel(g),
                selectionType: g.selectionType,
                minSelect: g.minSelect,
                maxSelect: g.maxSelect,
                isRequired: g.isRequired,
                // In the published order, as the website's item sheet lists them (presetPicks takes the first).
                options: g.modifiers.map((m) => ({
                  posModifierId: m.posModifierId,
                  name: m.name,
                  label: optionLabel(m.name),
                  priceDeltaCents: m.priceDeltaCents,
                  isDefault: m.isDefault,
                })),
              }),
            ),
            presetIds: presetPicks(i),
          }),
        ),
    );
    return { publishedAt: published.publishedAt, items };
  }

  async function storeStatus(_now: Date): Promise<ShopStatus> {
    // getStoreStatus reads the clock itself (Date.now()), exactly as the orders route does.
    const [s, { facts }] = await Promise.all([heartbeat(), load()]);
    return {
      accepting: s.acceptingOrders,
      pickupAvailable: s.pickupAvailable,
      deliveryAvailable: s.acceptingOrders && activeZones(facts).length > 0,
      pickupPercent: s.pickupDiscountPercent,
      deliveryPercent: s.deliveryDiscountPercent,
      pickupCategoryPercents: categoryPercents(s.pickupCategoryPercents),
      deliveryCategoryPercents: categoryPercents(s.deliveryCategoryPercents),
      // APP CREDIT (phase 2): the till that last beat announced 'app_credit' bills an app's Cheese Cash on its own
      // line; an older till's first beat turns it off at once (launch decision D2). Not tied to a fresh beat, so the
      // app's welcome gift and Refer & Earn do not vanish each night the laptop is off: spending itself still needs
      // `accepting` (an open, fresh shop), and the bridge hands an order with credit only to a till that bills it.
      appCreditBilled: s.appCreditBilled === true,
    };
  }

  async function deliveryZones(): Promise<ShopZones> {
    const { facts } = await load();
    return {
      zones: facts.zones.map((z) => ({
        id: z.id,
        name: z.name,
        group: z.group ?? null,
        feeCents: z.feeCents,
        feeItemId: z.feeItemId ?? null,
        paused: !z.active,
      })),
      minDeliveryOrderCents: facts.minDeliveryOrderCents,
    };
  }

  async function buy1Get1Rules(): Promise<ShopBuy1Get1Rules> {
    const { facts } = await load();
    const r = facts.buy1Get1;
    return { on: r.on, opensMinute: r.opensMinute, closesMinute: r.closesMinute, asksSocial: r.asksSocial };
  }

  /** POST /api/orders with dryRun, check for check (app/api/orders/route.ts). Never writes. */
  async function priceCart(request: PriceCartRequest, now: Date): Promise<PriceCartResult> {
    const no = (code: ShopRefusalCode, message: string, posItemId?: string): PriceCartResult => ({
      ok: false,
      refusal: { code, message, ...(posItemId === undefined ? {} : { posItemId }) },
    });
    const { menu: published, block, facts } = await load();
    const pickup = request.fulfilment === 'pickup';

    const zone = pickup ? undefined : findFactZone(facts, request.zoneId);
    if (!pickup && !zone) return no('outside_zone', outsideZoneMessage(facts));
    if (zone && !zone.active) return no('zone_paused', zonePausedMessage(zone));

    const store = await heartbeat();
    if (!store.acceptingOrders) {
      return no('shop_closed', closedNoticeInForce(block?.closedNotice, now.getTime()) ?? STORE_CLOSED_MESSAGE);
    }
    if (pickup && !store.pickupAvailable) return no('pickup_off', PICKUP_OFF_MESSAGE);

    if (published === null) return no('shop_closed', MENU_NOT_READY);
    const menu = menuWithoutDrinkBrand(published);
    const found = new Map(
      menu.categories.flatMap((c) => c.items.map((i) => [i.posItemId, { item: i, categoryId: c.posCategoryId }] as const)),
    );
    const feeItemIds = feeItemIdsOf(menu);

    const priced: PricedLine[] = [];
    const items: WebOrderItem[] = [];
    for (const line of request.lines) {
      const hit = found.get(line.posItemId);
      if (!hit) return no('item_unavailable', ITEM_GONE, line.posItemId);
      const { item, categoryId } = hit;
      const notOrderable = validateOrderable(item, request.fulfilment, feeItemIds);
      if (notOrderable) return no('item_unavailable', notOrderable, item.posItemId);
      const groupError = validateModifierSelection(item, line.modifierIds);
      if (groupError) return no('bad_choice', groupError, item.posItemId);
      const modIndex = new Map(item.modifierGroups.flatMap((g) => g.modifiers).map((m) => [m.posModifierId, m] as const));
      const mods: WebOrderItem['modifiers'] = [];
      let unit = item.basePriceCents;
      for (const modId of line.modifierIds) {
        const mod = modIndex.get(modId);
        if (!mod) return no('bad_choice', `A choice for ${item.name} is no longer on the menu. Choose again.`, item.posItemId);
        unit += mod.priceDeltaCents;
        mods.push({ posModifierId: mod.posModifierId, name: mod.name, priceDeltaCents: mod.priceDeltaCents });
      }
      const marked = item.noDiscount === true;
      const taxIncluded = item.taxIncluded === true;
      priced.push({
        lineTotalCents: unit * line.qty,
        taxRateBps: item.taxRateBps,
        ...(marked ? { noDiscount: true } : {}),
        categoryId,
        ...(taxIncluded ? { taxIncluded: true } : {}),
      });
      items.push({
        posItemId: item.posItemId,
        name: item.name,
        quantity: line.qty,
        unitPriceCents: unit,
        modifiers: mods,
        notes: null,
        ...(marked ? { noDiscount: true as const } : {}),
        ...(taxIncluded ? { taxIncluded: true as const } : {}),
      });
    }

    const dealRules = facts.buy1Get1;
    const dealIds = new Set(
      menu.categories.filter((c) => isBuy1Get1Category(c.name)).flatMap((c) => c.items.map((i) => i.posItemId)),
    );
    if (request.lines.some((l) => dealIds.has(l.posItemId)) && !buy1Get1OpenAt(now.getTime(), dealRules)) {
      return no('item_unavailable', `${buy1Get1ClosedMessage(dealRules)} Remove the deal to order now.`);
    }

    if (!pickup) {
      const minimum = facts.minDeliveryOrderCents;
      const short = deliveryMinimumShortfallCents(sum(priced.map((l) => l.lineTotalCents)), minimum);
      if (short > 0) return no('below_minimum', deliveryMinimumMessage(minimum, short, store.pickupAvailable));
    }

    const foodLines = priced.length;
    let deliveryFeeCents = 0;
    if (zone && zone.feeCents > 0) {
      const feeItem = zoneFeeItemFor(menu, zone);
      // The website would take the order with a note for the cashier to add the charge by hand; an app order never
      // goes without its charge line (the rewards server answers this as the zone not open in the app).
      if (!feeItem) return no('fee_item_missing', zonePausedMessage(zone));
      priced.push({ lineTotalCents: feeItem.basePriceCents, taxRateBps: feeItem.taxRateBps, noDiscount: true });
      items.push({
        posItemId: feeItem.posItemId,
        name: feeItem.name,
        quantity: 1,
        unitPriceCents: feeItem.basePriceCents,
        modifiers: [],
        notes: null,
      });
      deliveryFeeCents = feeItem.basePriceCents;
    }

    const percent = pickup ? store.pickupDiscountPercent : store.deliveryDiscountPercent;
    const own = (pickup ? store.pickupCategoryPercents : store.deliveryCategoryPercents) ?? [];
    const totals = priceOrder(priced, percent, own);
    const { shares, taxes } = lineBreakdown(priced, percent, own);
    // The lines must add up to the website's own totals, or the bill and its lines disagree: a fault, never an order.
    if (
      sum(shares) !== totals.discountCents ||
      sum(taxes.map((t) => t.added)) !== totals.taxCents ||
      sum(taxes.map((t) => t.included)) !== (totals.includedTaxCents ?? 0)
    ) {
      throw new Error('lib/pricing lineBreakdown disagrees with priceOrder');
    }

    const lines: ShopPricedLine[] = request.lines.slice(0, foodLines).map((l, i) => ({
      posItemId: l.posItemId,
      qty: l.qty,
      unitPriceCents: items[i]?.unitPriceCents ?? 0,
      lineTotalCents: priced[i]?.lineTotalCents ?? 0,
      discountCents: shares[i] ?? 0,
      taxCents: taxes[i]?.added ?? 0,
      includedTaxCents: taxes[i]?.included ?? 0,
    }));
    return {
      ok: true,
      priced: {
        items,
        lines,
        subtotalCents: totals.subtotalCents,
        discountCents: totals.discountCents,
        discountParts: totals.discountParts?.map((p) => ({ percent: p.percent, categoryId: p.categoryId })) ?? null,
        taxCents: totals.taxCents,
        deliveryFeeCents,
        totalCents: totals.totalCents,
        zone: zone ? { id: zone.id, name: zone.name } : null,
      },
    };
  }

  return { menu, storeStatus, deliveryZones, buy1Get1Rules, priceCart };
}
