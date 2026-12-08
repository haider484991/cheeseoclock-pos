// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { isLaunchCategory, type ChoiceGroup, type FoodClass, type MenuItem, type MenuSection } from '@cheeseoclock/rewards-shared';

import type { ShopBuy1Get1Rules, ShopChoiceGroup, ShopMenu, ShopMenuItem } from '../shop-policy';
import { displayOf, isValueDealsCategory, photoOf, SECTIONS, sectionOfCategory } from './catalog';
import { buy1Get1OpenAt } from './shop-rules';

/** The till's own limit on one item per order (the shop's orders route). */
export const MAX_QTY_PER_ITEM = 50;

export interface AppMenuItem {
  view: MenuItem;
  shop: ShopMenuItem;
  section: string | null;
  popular: number | null;
}

export interface AppMenu {
  items: AppMenuItem[];
  byId: ReadonlyMap<string, AppMenuItem>;
  sections: MenuSection[];
}

/** "Fajita Pizza — Medium" -> ["Fajita Pizza, medium", "medium Fajita Pizza"]. */
function namesOf(tillName: string): { name: string; shortName: string } {
  const sized = /^(.*?)\s+[—–-]\s+(.+)$/.exec(tillName.trim());
  if (!sized?.[1] || !sized[2]) return { name: tillName.trim(), shortName: tillName.trim() };
  const size = sized[2].toLowerCase();
  return { name: `${sized[1]}, ${size}`, shortName: `${size} ${sized[1]}` };
}

function kindOf(item: ShopMenuItem): FoodClass {
  // First: a launch item may also carry "never discounted" (the owner sets it on the till) or sit in a "Deals" name.
  if (isLaunchCategory(item.category.name)) return 'launch';
  if (item.buy1Get1) return 'b1g1';
  if (item.noDiscount || isValueDealsCategory(item.category.name)) return 'value';
  return 'regular';
}

/** The choices a group needs, as lib/order-validation `validateModifierSelection` counts them. */
export function minOf(group: ShopChoiceGroup): number {
  return group.isRequired ? Math.max(1, group.minSelect) : 0;
}

/** The most a group takes: one for a single choice, the till's cap when it has one, else every option. */
export function maxOf(group: ShopChoiceGroup): number {
  if (group.selectionType === 'single') return 1;
  return group.maxSelect > 0 ? Math.min(group.maxSelect, group.options.length) : group.options.length;
}

/** The item's groups as the contract sends them, or null when a required one cannot be answered (never sold). */
function choiceGroupsOf(item: ShopMenuItem): ChoiceGroup[] | null {
  const preset = new Set(item.presetIds);
  const out: ChoiceGroup[] = [];
  for (const g of item.choiceGroups) {
    const min = minOf(g);
    if (g.options.length === 0) {
      if (min > 0) return null;
      continue;
    }
    const max = maxOf(g);
    if (min > max) return null;
    out.push({
      id: g.posGroupId,
      name: g.label,
      min,
      max,
      options: g.options.map((o) => ({ id: o.posModifierId, name: o.label, priceDeltaCents: o.priceDeltaCents, preset: preset.has(o.posModifierId) })),
    });
  }
  return out;
}

/**
 * The app's menu from the shop's menu (ShopPolicy.menu). Every item the website sells is here, choices and all;
 * pick-up-only items carry the flag. Left out: items priced at 0 and items whose required choice has no option.
 * Buy 1 Get 1 deals are listed but not `available` outside the shop's hours for them.
 */
export function buildAppMenu(menu: ShopMenu, now: Date, buy1Get1: ShopBuy1Get1Rules): AppMenu {
  const items: AppMenuItem[] = [];
  const dealsOpen = buy1Get1OpenAt(now.getTime(), buy1Get1);
  const ordered = [...menu.items].sort((a, b) => a.category.displayOrder - b.category.displayOrder || a.sortOrder - b.sortOrder);
  for (const shop of ordered) {
    if (shop.priceCents <= 0) continue;
    const choiceGroups = choiceGroupsOf(shop);
    if (choiceGroups === null) continue;
    const section = sectionOfCategory(shop.category.name);
    const display = displayOf(shop.name);
    const names = display ?? namesOf(shop.name);
    const photo = photoOf(shop.name);
    items.push({
      shop,
      section,
      popular: display?.popular ?? null,
      view: {
        id: shop.posItemId,
        name: names.name,
        shortName: names.shortName,
        priceCents: shop.priceCents,
        kind: kindOf(shop),
        image: photo?.image ?? null,
        imageAlt: display?.imageAlt ?? names.name,
        imageFit: photo?.fit ?? 'contain',
        hot: /\(hot\)/i.test(shop.name),
        available: !shop.buy1Get1 || dealsOpen,
        pickupOnly: shop.pickupOnly,
        choiceGroups,
      },
    });
  }
  // Launch items are on no tab, Popular included: only `launchItems` carries them (launchItemsOf).
  const listed = items.filter((i) => i.view.kind !== 'launch');
  const sections = SECTIONS.map((tile) => ({
    ...tile,
    itemIds:
      tile.id === 'popular'
        ? listed
            .filter((i) => i.popular !== null)
            .sort((a, b) => (a.popular ?? 0) - (b.popular ?? 0))
            .map((i) => i.view.id)
        : listed.filter((i) => i.section === tile.id).map((i) => i.view.id),
  }));
  return { items, byId: new Map(items.map((i) => [i.view.id, i])), sections };
}

/**
 * The till's rules for a line's choices, as lib/order-validation `validateModifierSelection` and the orders route
 * apply them: each once, every one on this item, a single choice at most one, the cap, and a required group answered.
 * Null when the choices are fine, else the customer's message.
 */
export function choiceProblem(item: AppMenuItem, choiceIds: readonly string[]): string | null {
  const name = item.view.name;
  if (new Set(choiceIds).size !== choiceIds.length) return `Choose each option once for ${name}.`;
  const known = new Set(item.shop.choiceGroups.flatMap((g) => g.options.map((o) => o.posModifierId)));
  if (choiceIds.some((id) => !known.has(id))) return `A choice for ${name} is no longer on the menu. Choose again.`;
  for (const g of item.shop.choiceGroups) {
    const ids = new Set(g.options.map((o) => o.posModifierId));
    const chosen = choiceIds.filter((id) => ids.has(id)).length;
    if (g.selectionType === 'single' && chosen > 1) return `Choose one for "${g.label}".`;
    if (g.maxSelect > 0 && chosen > g.maxSelect) return `Choose up to ${g.maxSelect} for "${g.label}".`;
    if (chosen < minOf(g)) return `Choose "${g.label}" for ${name}.`;
  }
  return null;
}

/**
 * Only the fields of an item the app sees (no till cost, ever). Never a launch item: app builds that predate the launch
 * offer read `items` and must not see them (launchItemsOf).
 */
export function menuItemsOf(menu: AppMenu): MenuItem[] {
  return menu.items.filter((i) => i.view.kind !== 'launch').map((i) => i.view);
}

/** The launch offer's items (the till's LAUNCH_CATEGORY), for MenuResponse.launchItems while the offer runs. */
export function launchItemsOf(menu: AppMenu): MenuItem[] {
  return menu.items.filter((i) => i.view.kind === 'launch').map((i) => i.view);
}

/** A line as a sentence needs it ("2 large fries"). */
export interface CartSummaryItem {
  qty: number;
  shortName: string;
}
