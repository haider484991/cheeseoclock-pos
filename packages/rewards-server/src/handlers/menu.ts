// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { flagsOf, publicRules, type MenuResponse } from '@cheeseoclock/rewards-shared';

import type { HandlerContext } from '../context';
import { menuItemsOf } from '../menu/app-menu';
import { branchSettings, shopNow } from './common';

/** GET menu: public. Names, prices, choices, zones and the heartbeat from the shop (ShopPolicy); never a food cost. */
export async function menu(ctx: HandlerContext): Promise<MenuResponse> {
  const settings = await branchSettings(ctx);
  const shop = await shopNow(ctx);
  return {
    sections: shop.menu.sections,
    items: menuItemsOf(shop.menu),
    zones: shop.zones.zones.map((z) => ({ id: z.id, name: z.name, group: z.group, feeCents: z.feeCents, paused: z.paused })),
    minDeliveryOrderCents: shop.zones.minDeliveryOrderCents,
    shopOpen: shop.status.accepting,
    pickupAvailable: shop.status.pickupAvailable,
    deliveryAvailable: shop.status.deliveryAvailable,
    flags: flagsOf(settings, shop.status.appCreditBilled),
    rules: publicRules(settings),
  };
}
