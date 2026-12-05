// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
/**
 * The till's published menu as the shop site stores it (site_menu.menu_json; the shop's menu-schema.ts), typed
 * structurally: only the fields the app server reads. The shop's golden-menu fixture type-checks against these
 * (server/tsconfig.json maps `@cheeseoclock/shared-types` here for the tests).
 */

export interface PublishedModifier {
  posModifierId: string;
  name: string;
  priceDeltaCents: number;
  isDefault: boolean;
  sortOrder: number;
}

export interface PublishedModifierGroup {
  posGroupId: string;
  name: string;
  selectionType: 'single' | 'multi';
  minSelect: number;
  maxSelect: number;
  isRequired: boolean;
  sortOrder: number;
  modifiers: PublishedModifier[];
}

export interface PublishedMenuItem {
  posItemId: string;
  name: string;
  description: string | null;
  basePriceCents: number;
  taxRateBps: number;
  imageUrl: string | null;
  sortOrder: number;
  modifierGroups: PublishedModifierGroup[];
  pickupOnly?: boolean;
  /** A value deal: never discounted on the till. */
  noDiscount?: boolean;
  taxIncluded?: boolean;
}

export interface PublishedCategory {
  posCategoryId: string;
  name: string;
  displayOrder: number;
  items: PublishedMenuItem[];
}

export interface PublishedMenu {
  categories: PublishedCategory[];
  publishedAt: string;
  store: { name: string; phone: string | null; whatsapp: string | null; addressLine: string | null; tagline: string | null };
  settings?: unknown;
  shop?: unknown;
}

/** One stored line of web_orders.items_json, key order as the shop's orders route writes it. */
export interface WebOrderItem {
  posItemId: string;
  name: string;
  quantity: number;
  unitPriceCents: number;
  modifiers: { posModifierId: string; name: string; priceDeltaCents: number }[];
  notes: string | null;
  noDiscount?: true;
  taxIncluded?: true;
}
