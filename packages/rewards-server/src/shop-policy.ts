// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
/**
 * ShopPolicy: everything the app server asks of the shop's own website about ordering. The site implements it (B3a)
 * with its own functions, so an app order is priced, checked and stored exactly as a website order: one set of rules,
 * one bill. The app server never re-implements the shop's pricing; it only adds Cheese Cash on top.
 *
 * Every member names the site function (apps/web, the shop's monorepo) that backs it. Money is integer paisa.
 * Nothing here is a reward rate: those live in rw_settings.
 */
import type { WebOrderItem } from './menu/shop-types';

/** One option of a choice group (the till's modifier), names as the website shows them. */
export interface ShopChoiceOption {
  /** The till's posModifierId: what goes into the order's items_json. */
  posModifierId: string;
  /** The till's name after `menuWithoutDrinkBrand` (what the order line stores: "Large: Fajita Pizza", "Cola 345 ml"). */
  name: string;
  /** What the choice sheet shows: lib/menu-view `optionLabel(name)` ("Fajita Pizza"). */
  label: string;
  /** Added to the item's price per item (the till allows a negative one). */
  priceDeltaCents: number;
  /** The till's default (`isDefault`). */
  isDefault: boolean;
}

/** One choice group of an item (the till's modifier group). */
export interface ShopChoiceGroup {
  posGroupId: string;
  /** The till's name after `menuWithoutDrinkBrand`. */
  name: string;
  /** What the choice sheet shows: lib/menu-view `groupLabel(group)` ("Large pizza", "Choose up to 5 veggies"). */
  label: string;
  selectionType: 'single' | 'multi';
  minSelect: number;
  /** 0 = no cap beyond the options (the till's convention). */
  maxSelect: number;
  isRequired: boolean;
  options: ShopChoiceOption[];
}

/** One orderable item of the till's published menu, as the website sells it. */
export interface ShopMenuItem {
  posItemId: string;
  /** The till's name after `menuWithoutDrinkBrand` ("Fajita Pizza — Large", "Soft Drink — 1 litre"). */
  name: string;
  description: string | null;
  category: { id: string; name: string; displayOrder: number };
  sortOrder: number;
  /** The till's base price (before choices). */
  priceCents: number;
  taxRateBps: number;
  /** The price includes its tax (`PublishedMenuItem.taxIncluded`, migration 0057): the bill adds none. */
  taxIncluded: boolean;
  /** A value deal: takes no share of the website's % (`PublishedMenuItem.noDiscount`). */
  noDiscount: boolean;
  /** lib/menu-view `isPickupOnly(item)`: the till's flag, or "pick-up only" in its description. */
  pickupOnly: boolean;
  /** In a Buy 1 Get 1 category (shared-types `isBuy1Get1Category`): sold only inside `buy1Get1Rules()` hours. */
  buy1Get1: boolean;
  /** Choice groups in the website's sheet order: lib/menu-view `sheetGroups(item)`. */
  choiceGroups: ShopChoiceGroup[];
  /** What the website's sheet starts with: lib/menu-view `presetPicks(item)`. */
  presetIds: string[];
}

export interface ShopMenu {
  /** site_menu.menu_json.publishedAt */
  publishedAt: string;
  /** Delivery-charge items left out (lib/delivery-zones `isDeliveryChargeItem` with `feeItemIdsOf(menu)`). */
  items: ShopMenuItem[];
}

/** A category with its own % (shared-types website-category-discount `WebsiteCategoryPercent`). */
export interface ShopCategoryPercent {
  categoryId: string;
  percent: number;
}

/** What the till's heartbeat says right now: lib/store-status `getStoreStatus()` (evaluateStatus). */
export interface ShopStatus {
  /** `acceptingOrders`: the till says yes and its heartbeat is fresh (3 minutes). Fail closed. */
  accepting: boolean;
  /** `pickupAvailable`: accepting, the till's pick-up switch, and the stored block offers it. */
  pickupAvailable: boolean;
  /** accepting and at least one active zone (lib/delivery-facts `activeZones(facts).length > 0`). */
  deliveryAvailable: boolean;
  /** `pickupDiscountPercent` (0 when none). */
  pickupPercent: number;
  /** `deliveryDiscountPercent`: only while the block's `alsoDelivery` is set and the till bills it (0 when none). */
  deliveryPercent: number;
  /** `pickupCategoryPercents` (empty when none). */
  pickupCategoryPercents: ShopCategoryPercent[];
  /** `deliveryCategoryPercents` (empty when none). */
  deliveryCategoryPercents: ShopCategoryPercent[];
  /**
   * The listening till bills an app's Cheese Cash on its own line (a later till release: feature 'app_credit' and
   * web_orders.app_credit_cents). False until then: the app server never takes credit off (launch decision D2).
   */
  appCreditBilled: boolean;
}

/** A delivery area: lib/delivery-facts `factsFromBlock(parseStoredSettings(menu.settings)).zones`. */
export interface ShopZone {
  /** "dha-6" */
  id: string;
  /** "DHA Phase 6": web_orders.area for an order there. */
  name: string;
  /** "DHA", "Clifton"; null when the block has none. */
  group: string | null;
  feeCents: number;
  /** The till's own delivery-charge item for the fee (lib/delivery-zones `zoneFeeItemFor` finds it by this id first). */
  feeItemId: string | null;
  /** `!zone.active`: shown, but an order there is refused (zone_paused). */
  paused: boolean;
}

export interface ShopZones {
  /** In the block's own order (`sort`). */
  zones: ShopZone[];
  /** `facts.minDeliveryOrderCents` (0 = none): food with choices, before tax, delivery and any discount. */
  minDeliveryOrderCents: number;
}

/** shared-types buy-1-get-1 `Buy1Get1Rules`, as `factsFromBlock(...).buy1Get1` reads them (the poster's defaults). */
export interface ShopBuy1Get1Rules {
  on: boolean;
  /** From this minute of the Karachi day (0-1439)... */
  opensMinute: number;
  /** ...up to, not including, this one (1-1440). Past midnight when not after `opensMinute`. */
  closesMinute: number;
  /** A deal on the order needs the customer's Instagram or Facebook name (`cleanSocial`), on the notes. */
  asksSocial: boolean;
}

/** One cart line as the site's orders route takes it. */
export interface PriceCartLine {
  posItemId: string;
  qty: number;
  /** POS modifier ids, each once. */
  modifierIds: string[];
}

export interface PriceCartRequest {
  lines: PriceCartLine[];
  fulfilment: 'delivery' | 'pickup';
  /** A delivery's zone id; null for pick-up. */
  zoneId: string | null;
}

/** One request line as the site priced it (same order as the request). */
export interface ShopPricedLine {
  posItemId: string;
  qty: number;
  /** Base price + the chosen options' deltas. */
  unitPriceCents: number;
  /** unitPriceCents x qty */
  lineTotalCents: number;
  /** This line's share of `discountCents` (lib/pricing `allocateDiscount`, per part). */
  discountCents: number;
  /** Tax this line adds (0 for a tax-included line). */
  taxCents: number;
  /** Tax already inside a tax-included line, after its share (`includedTaxCents`), else 0. */
  includedTaxCents: number;
}

/** The website's priced order: exactly what its orders route would INSERT into web_orders. */
export interface ShopPricedCart {
  /** web_orders.items_json: the food lines in request order, then the zone's delivery-charge line (if a fee). */
  items: WebOrderItem[];
  lines: ShopPricedLine[];
  /** lib/pricing `priceOrder(...).subtotalCents`: food lines + the delivery-charge line. */
  subtotalCents: number;
  /** The shop's own offer (the fee line never takes a share). */
  discountCents: number;
  /** `discountParts` (shared-types `discountPartsToSend`), or null: web_orders.discount_parts_json. */
  discountParts: { percent: number; categoryId: string | null }[] | null;
  /** Tax added to the bill. */
  taxCents: number;
  /** The zone's fee (the delivery-charge line's price); 0 for pick-up or a free zone. */
  deliveryFeeCents: number;
  /** subtotal - discount + tax */
  totalCents: number;
  /** The delivery zone (web_orders.area = its name); null for pick-up. */
  zone: { id: string; name: string } | null;
}

/** Why the site would not take the order (its orders route's refusals, in the app's words). */
export type ShopRefusalCode =
  | 'outside_zone'
  | 'zone_paused'
  | 'below_minimum'
  | 'item_unavailable'
  | 'bad_choice'
  | 'pickup_off'
  | 'shop_closed'
  /** The zone has a fee but the till's menu has no delivery-charge item for it (the site would ask for a hand entry). */
  | 'fee_item_missing';

export interface ShopRefusal {
  code: ShopRefusalCode;
  /** The site's own customer message (e.g. `outsideZoneMessage`, `deliveryMinimumMessage`, `validateModifierSelection`). */
  message: string;
  /** The line's item, when one line is the reason. */
  posItemId?: string;
}

export type PriceCartResult = { ok: true; priced: ShopPricedCart } | { ok: false; refusal: ShopRefusal };

/**
 * The port. The site's Worker builds one per request over its own database (site_menu, store_status) and passes it
 * in the HandlerContext; tests use a faithful fake (server/test/fake-shop.ts).
 */
export interface ShopPolicy {
  /**
   * The till's published menu as the website sells it, or null before the first publish. Backed by the site_menu row
   * through `menuWithoutDrinkBrand` (lib/menu-view) and `withDealsForSale` (lib/public-menu: Buy 1 Get 1 left out
   * while its rules are off), with `isPickupOnly`, `sheetGroups`, `groupLabel`, `optionLabel`, `presetPicks`.
   */
  menu(): Promise<ShopMenu | null>;
  /** lib/store-status `getStoreStatus()` (evaluateStatus over store_status and the stored block) at `now`. */
  storeStatus(now: Date): Promise<ShopStatus>;
  /** lib/delivery-facts `factsFromBlock(parseStoredSettings(site_menu.menu_json.settings))`: zones and the minimum. */
  deliveryZones(): Promise<ShopZones>;
  /** `factsFromBlock(...).buy1Get1` (shared-types `DEFAULT_BUY_1_GET_1_RULES` when the owner saved none). */
  buy1Get1Rules(): Promise<ShopBuy1Get1Rules>;
  /**
   * The website's orders route, dry: `findFactZone` (outside_zone / zone_paused), `getStoreStatus` (shop_closed /
   * pickup_off), `validateOrderable` (item_unavailable: pick-up only on a delivery, a delivery-charge item),
   * `validateModifierSelection` and the item's own modifiers (bad_choice), `buy1Get1OpenAt` (item_unavailable),
   * `deliveryMinimumShortfallCents` (below_minimum), `zoneFeeItemFor` (the fee line), then lib/pricing `priceOrder`
   * with the pick-up or delivery % and category percents. Never writes. `now` is the clock for the deal hours.
   * POST orders calls it inside its transaction, after reading the four above before it: it must price from what
   * those reads loaded (the site keeps them per request), never wait on a read of its own.
   */
  priceCart(request: PriceCartRequest, now: Date): Promise<PriceCartResult>;
}
