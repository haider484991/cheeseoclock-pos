// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import type { RewardSettings } from '@cheeseoclock/rewards-shared';

import type { ServerConfig } from '../config';
import type { HandlerContext } from '../context';
import { fail } from '../errors';
import { buildAppMenu, type AppMenu, type CartSummaryItem } from '../menu/app-menu';
import type { Customer } from '../repo/customers';
import { loadSettings } from '../repo/settings';
import type { ShopBuy1Get1Rules, ShopStatus, ShopZones } from '../shop-policy';

export function branchSettings(ctx: HandlerContext): Promise<RewardSettings> {
  return loadSettings(ctx.db, ctx.config.branchId);
}

/** What one request needs from the shop: its menu as the app sees it, the heartbeat, the zones, the deal hours. */
export interface ShopNow {
  menu: AppMenu;
  status: ShopStatus;
  zones: ShopZones;
  buy1Get1: ShopBuy1Get1Rules;
}

/** The shop's state for this request; refuses with `shop_closed` before the till has published a menu. */
export async function shopNow(ctx: HandlerContext): Promise<ShopNow> {
  const [menu, status, zones, buy1Get1] = await Promise.all([
    ctx.shop.menu(),
    ctx.shop.storeStatus(ctx.now),
    ctx.shop.deliveryZones(),
    ctx.shop.buy1Get1Rules(),
  ]);
  if (menu === null) fail('shop_closed', 'The menu is not ready yet. Try again soon.');
  return { menu: buildAppMenu(menu, ctx.now, buy1Get1), status, zones, buy1Get1 };
}

/**
 * The settings the engine runs with: Cheese Cash is spent only when the owner's switch is on AND the shop's till
 * bills it (ShopStatus.appCreditBilled, a later till release). Launch is earn-only (D2).
 */
export function spendSettings(settings: RewardSettings, status: ShopStatus): RewardSettings {
  const on = settings.spendEnabled && status.appCreditBilled;
  return on === settings.spendEnabled ? settings : { ...settings, spendEnabled: on };
}

/** Staff phones are flagged and earn nothing: every earning rate at 0 for their orders. */
export function earningSettings(settings: RewardSettings, customer: Customer): RewardSettings {
  if (!customer.isStaff) return settings;
  return {
    ...settings,
    baseCashbackBps: 0,
    levelCashbackBps: { cheddar: 0, gouda: 0, parmesan: 0 },
    valueDealCashbackBps: 0,
    b1g1CashbackBps: 0,
    referralShareBps: { regular: 0, value: 0, b1g1: 0 },
  };
}

export function referralLink(config: ServerConfig, code: string): string {
  return `${config.referralBase}${encodeURIComponent(code)}`;
}

export function requireCode(customer: Customer): string {
  if (customer.referralCode === null) fail('internal', 'Something went wrong. Try again.');
  return customer.referralCode;
}

/** "Crown Crust, 2 large fries, 1 litre drink" (at most 200 characters). */
export function summaryOf(lines: readonly CartSummaryItem[]): string {
  const text = lines.map((l) => (l.qty > 1 ? `${l.qty} ${l.shortName}` : l.shortName)).join(', ');
  return text.length <= 200 ? text : `${text.slice(0, 197).trimEnd()}...`;
}
