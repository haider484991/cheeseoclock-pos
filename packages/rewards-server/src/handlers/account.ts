// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import {
  balances,
  flagsOf,
  levelProgress,
  publicRules,
  SaveAddressRequestSchema,
  type CartLine,
  type DeleteAddressResponse,
  type DeleteMeResponse,
  type LevelInfo,
  type MeResponse,
  type SaveAddressResponse,
  type SavedAddress,
  type Usual,
  type WalletSummary,
} from '@cheeseoclock/rewards-shared';

import type { EndpointInput, HandlerContext } from '../context';
import { fail, HandlerError } from '../errors';
import { choiceProblem, type AppMenu } from '../menu/app-menu';
import { addressKey, deleteAddress as removeAddress, insertAddress, listAddresses, makeDefault, type StoredAddress } from '../repo/addresses';
import { lockCustomer } from '../repo/customers';
import { deliveredOrders } from '../repo/orders';
import { isOwnerPhone, requireSession } from '../repo/sessions';
import { loadWallet } from '../repo/wallet';
import { deleteCustomerData } from '../rewards/deletion';
import { branchSettings, referralLink, requireCode, shopNow, summaryOf } from './common';
import { parseInput } from './util';

const MAX_ADDRESSES = 10;

function savedAddress(a: StoredAddress): SavedAddress {
  return { id: a.id, label: a.label, line: a.line, area: a.area, zoneId: a.zoneId, isDefault: a.isDefault };
}

/**
 * The customer's most ordered basket among recent delivered orders (ties: the latest), choices included, as it can be
 * ordered now: lines whose item is gone, off, or whose choices no longer fit the till's rules are left out.
 */
async function usualOf(ctx: HandlerContext, customerId: string, appMenu: AppMenu | null): Promise<Usual | null> {
  if (appMenu === null) return null;
  const counts = new Map<string, { n: number; lines: CartLine[] }>();
  for (const order of await deliveredOrders(ctx.db, customerId, 20)) {
    const lines = order.lines.priced.map((l) => ({ itemId: l.itemId, qty: l.qty, choices: (l.choices ?? []).map((c) => c.id) }));
    const key = lines
      .map((l) => `${l.itemId}x${l.qty}[${[...l.choices].sort().join('+')}]`)
      .sort()
      .join(',');
    const seen = counts.get(key);
    if (seen) seen.n += 1;
    else counts.set(key, { n: 1, lines });
  }
  let best: { n: number; lines: CartLine[] } | null = null;
  for (const candidate of counts.values()) if (best === null || candidate.n > best.n) best = candidate;
  if (best === null) return null;
  const lines = best.lines.filter((l) => {
    const item = appMenu.byId.get(l.itemId);
    return item !== undefined && item.view.available && choiceProblem(item, l.choices) === null;
  });
  const main = appMenu.byId.get(lines[0]?.itemId ?? '')?.view;
  if (main === undefined) return null;
  return {
    lines,
    summary: summaryOf(lines.map((l) => ({ qty: l.qty, shortName: appMenu.byId.get(l.itemId)?.view.shortName ?? '' }))),
    image: main.image,
    imageAlt: main.imageAlt,
  };
}

/** GET me */
export async function me(ctx: HandlerContext): Promise<MeResponse> {
  const session = await requireSession(ctx);
  const { customer } = session;
  const settings = await branchSettings(ctx);
  const wallet = await loadWallet(ctx.db, customer.id, ctx.now, settings);
  const bal = balances(wallet.entries, ctx.now, wallet.activity.expiresAt);
  const progress = levelProgress(customer.level, wallet.activity.ordersInWindow, settings);
  // Before the till's first publish there is no menu: no usual yet, and spending shows off.
  const shop = await shopNow(ctx).catch((e: unknown) => {
    if (e instanceof HandlerError) return null;
    throw e;
  });
  const code = requireCode(customer);
  const summary: WalletSummary = {
    availableCents: bal.availableCents,
    pendingCents: bal.pendingCents,
    buckets: bal.buckets,
    nextExpiry: bal.nextExpiry === null ? null : { at: bal.nextExpiry.at.toISOString(), amountCents: bal.nextExpiry.amountCents },
  };
  const level: LevelInfo = {
    current: progress.level,
    rateBps: progress.rateBps,
    ordersInWindow: progress.ordersInWindow,
    windowDays: settings.levelWindowDays,
    next: progress.next,
  };
  return {
    phone: customer.phone,
    name: customer.name,
    isOwner: session.role === 'owner' && isOwnerPhone(ctx.config, customer.phone),
    flags: flagsOf(settings, shop?.status.appCreditBilled ?? false),
    rules: publicRules(settings),
    wallet: summary,
    level,
    referral: { code, link: referralLink(ctx.config, code) },
    addresses: (await listAddresses(ctx.db, customer.id)).map(savedAddress),
    usual: await usualOf(ctx, customer.id, shop?.menu ?? null),
  };
}

/**
 * DELETE me (Apple and Google Play require in-app deletion): see deleteCustomerData. The phone, name and invite code
 * go, every session row is deleted (this token stops working at once), addresses and devices are removed, what is left
 * of the Cheese Cash is forfeited; the shop's order rows stay (its books); the phone's salted hash stays so a new
 * account on the same number never gets a second welcome.
 */
export async function deleteMe(ctx: HandlerContext): Promise<DeleteMeResponse> {
  const session = await requireSession(ctx);
  await deleteCustomerData(ctx.db, session.customer.id, ctx.now);
  return { deleted: true };
}

/**
 * POST me/addresses: saves a delivery address in one of the shop's zones (at most 10). The first one is the default.
 * The same place again (however it is typed, same zone) answers with the saved one, made the default if asked.
 */
export async function saveAddress(ctx: HandlerContext, input: EndpointInput): Promise<SaveAddressResponse> {
  const session = await requireSession(ctx);
  const body = parseInput(SaveAddressRequestSchema, input.body);
  const zone = (await ctx.shop.deliveryZones()).zones.find((z) => z.id === body.zoneId);
  if (!zone) fail('outside_zone', 'We do not deliver to that area. Choose one from the list.');
  const key = await addressKey(ctx.config, body.line, zone.name);
  return ctx.db.tx(async (db) => {
    const customer = await lockCustomer(db, session.customer.id);
    const existing = await listAddresses(db, customer.id);
    const same = existing.find((a) => a.addressKey === key);
    if (same) {
      if (body.isDefault && !same.isDefault) await makeDefault(db, customer.id, same.id);
      return { address: savedAddress({ ...same, isDefault: same.isDefault || body.isDefault }) };
    }
    if (existing.length >= MAX_ADDRESSES) fail('bad_request', `You can save up to ${MAX_ADDRESSES} addresses.`);
    const saved = await insertAddress(db, {
      customerId: customer.id,
      label: body.label,
      line: body.line,
      area: zone.name,
      zoneId: zone.id,
      addressKey: key,
      isDefault: body.isDefault || existing.length === 0,
      now: ctx.now,
    });
    return { address: savedAddress(saved) };
  });
}

/** DELETE me/addresses/:id: the customer's own address only (anyone else's is "not found"). */
export async function deleteAddress(ctx: HandlerContext, input: EndpointInput): Promise<DeleteAddressResponse> {
  const session = await requireSession(ctx);
  const id = input.params?.id ?? '';
  const removed = await ctx.db.tx(async (db) => {
    await lockCustomer(db, session.customer.id);
    return removeAddress(db, session.customer.id, id);
  });
  if (!removed) fail('not_found', 'Address not found');
  return { deleted: true };
}
