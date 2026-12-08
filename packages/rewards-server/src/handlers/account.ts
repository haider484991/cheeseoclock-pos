// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import {
  addDays,
  balances,
  BIRTHDAY_MIN_ORDERS,
  birthdayGiftOf,
  dayKeyStart,
  flagsOf,
  groupBelongsTo,
  levelProgress,
  nextGiftOn,
  publicRules,
  SaveAddressRequestSchema,
  UpdateProfileRequestSchema,
  type BirthdayNext,
  type CartLine,
  type DeleteAddressResponse,
  type DeleteMeResponse,
  type LevelInfo,
  type MeResponse,
  type Profile,
  type RewardSettings,
  type SaveAddressResponse,
  type SavedAddress,
  type UpdateProfileResponse,
  type Usual,
  type WalletSummary,
} from '@cheeseoclock/rewards-shared';

import type { EndpointInput, HandlerContext } from '../context';
import type { Db } from '../db';
import { fail, HandlerError } from '../errors';
import { choiceProblem, type AppMenu } from '../menu/app-menu';
import { addressKey, deleteAddress as removeAddress, insertAddress, listAddresses, makeDefault, type StoredAddress } from '../repo/addresses';
import { lockCustomer, updateProfileFields, type Customer, type ProfileChanges } from '../repo/customers';
import { lastBirthdayGiftOn } from '../repo/ledger';
import { deliveredAppOrdersBefore, deliveredOrders, firstDeliveredAt } from '../repo/orders';
import { takeOrRefuse } from '../repo/rate-limit';
import { isOwnerPhone, requireSession } from '../repo/sessions';
import { loadWallet } from '../repo/wallet';
import { deleteCustomerData } from '../rewards/deletion';
import { launchOfferStateFor } from '../rewards/launch';
import { branchSettings, referralLink, requireCode, shopNow, summaryOf } from './common';
import { cleanName, parseInput } from './util';

const MAX_ADDRESSES = 10;

/** PATCH me: at most this many calls a day per customer (each birthday change restarts the 7-day wait anyway). */
const PROFILE_LIMIT = { max: 20, minutes: 24 * 60 } as const;

/**
 * The birthday gift is paid while these hold (the nightly job's own test, birthdayGiftCheck 'off'): the settings, not
 * the till's state, so "Next gift" says what the job will do.
 */
function birthdayGiftOn(settings: RewardSettings): boolean {
  return settings.rewardsEnabled && settings.birthdayEnabled && settings.birthdayCreditCents > 0;
}

/**
 * The next gift for the saved birthday, and whether a delivered order is still needed before it (the nightly job
 * counts orders delivered before the birthday starts). Null with no birthday or with the gift off, and for staff: the
 * nightly job never pays them ('staff'), so the app must not promise them a date. A window already open but lost for
 * want of an order before it is skipped, so the app never asks for an order before a past date.
 */
async function birthdayNextOf(db: Db, customer: Customer, lastGiftOn: string | null, settings: RewardSettings, now: Date): Promise<BirthdayNext | null> {
  if (customer.birthday === null || customer.birthdaySetAt === null || customer.isStaff || !birthdayGiftOn(settings)) return null;
  const rules = { setAt: customer.birthdaySetAt, lastGiftOn, validDays: settings.birthdayValidDays };
  let on = nextGiftOn(customer.birthday, { ...rules, now });
  let ordersBefore = await deliveredAppOrdersBefore(db, customer.id, dayKeyStart(on));
  if (ordersBefore < BIRTHDAY_MIN_ORDERS && dayKeyStart(on).getTime() <= now.getTime()) {
    // From midnight after the open window's last day on, it no longer counts: the one after it.
    on = nextGiftOn(customer.birthday, { ...rules, now: addDays(dayKeyStart(on), settings.birthdayValidDays) });
    ordersBefore = await deliveredAppOrdersBefore(db, customer.id, dayKeyStart(on));
  }
  return { on, needsOrder: ordersBefore < BIRTHDAY_MIN_ORDERS };
}

/** About you: the customer's answers and the birthday gift's state (GET me, PATCH me, the owner's customer view). */
export async function profileOf(db: Db, customer: Customer, settings: RewardSettings, now: Date): Promise<Profile> {
  // One query at a time: inside a transaction the connection is shared (no pipelining behind the pooler).
  const lastGiftOn = await lastBirthdayGiftOn(db, customer.phoneHash);
  const birthdayNext = await birthdayNextOf(db, customer, lastGiftOn, settings, now);
  const first = await firstDeliveredAt(db, customer.id);
  return {
    birthday: customer.birthday,
    profession: customer.profession,
    lastBirthdayGiftOn: lastGiftOn,
    birthdayNext,
    firstDeliveredAt: first?.toISOString() ?? null,
    study: customer.study,
  };
}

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
  // A launch item is the first order's welcome gift only: never part of "the usual".
  const lines = best.lines.filter((l) => {
    const item = appMenu.byId.get(l.itemId);
    return item !== undefined && item.view.available && item.view.kind !== 'launch' && choiceProblem(item, l.choices) === null;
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
    flags: flagsOf(settings, shop?.status.appCreditBilled ?? false, ctx.now),
    rules: publicRules(settings),
    wallet: summary,
    level,
    referral: { code, link: referralLink(ctx.config, code) },
    addresses: (await listAddresses(ctx.db, customer.id)).map(savedAddress),
    usual: await usualOf(ctx, customer.id, shop?.menu ?? null),
    profile: await profileOf(ctx.db, customer, settings, ctx.now),
    birthdayGift: birthdayGiftOf(bal.lots),
    // The same answer checkout gives for this device (launchEligibility).
    launchOffer: await launchOfferStateFor(ctx.db, {
      customer,
      deviceHash: session.deviceHash,
      settings,
      spendAvailable: shop?.status.appCreditBilled ?? false,
      now: ctx.now,
    }),
  };
}

const sameBirthday = (a: Customer['birthday'], b: Customer['birthday']) =>
  a !== null && b !== null && a.day === b.day && a.month === b.month;

/**
 * PATCH me: the customer's name (English letters, as the till prints it), birthday (day and month), work and study
 * track; null removes the birthday, the work or the study track. Setting or changing the birthday needs the gift on
 * (`birthday_off`); the same date again changes nothing, so its 7-day wait is not restarted; removing always works.
 * A study track makes the work 'student'; any other work (or none) removes the study track (docs/QUIZ-SPEC.md 2.5).
 * 20 calls a day.
 */
export async function updateProfile(ctx: HandlerContext, input: EndpointInput): Promise<UpdateProfileResponse> {
  const session = await requireSession(ctx);
  const body = parseInput(UpdateProfileRequestSchema, input.body);
  // Its own transaction: a call that fails later (birthday_off, a race) still uses up one of the 20.
  await ctx.db.tx((db) =>
    takeOrRefuse(db, ctx.config.hashSecret, ctx.now, [{ bucket: 'profile', key: session.customer.id, limit: PROFILE_LIMIT }]),
  );
  const settings = await branchSettings(ctx);
  return ctx.db.tx(async (db) => {
    const c = await lockCustomer(db, session.customer.id);
    const changes: ProfileChanges = {};
    // Already checked by CustomerNameSchema; runs of spaces become one, as the till prints it.
    if (body.name !== undefined) changes.name = cleanName(body.name) ?? body.name;
    if (body.birthday === null) {
      if (c.birthday !== null) changes.birthday = null;
    } else if (body.birthday !== undefined && !sameBirthday(body.birthday, c.birthday)) {
      // OWNER-CHECK: new 2026-12-08
      if (!settings.rewardsEnabled || !settings.birthdayEnabled) fail('birthday_off', 'Birthday gifts are off right now.');
      changes.birthday = { ...body.birthday, setAt: ctx.now };
    }
    if (body.profession !== undefined) changes.profession = body.profession;
    // The daily quiz's "What do you study?" (2.5): only a student has one. The contract refuses a study track sent with
    // another work answer.
    if (body.study !== undefined && body.study !== null) {
      const { level, group } = body.study;
      // Already checked by StudySchema; this narrows the group's type.
      if (!groupBelongsTo(level, group)) fail('bad_request', 'The request is not valid');
      changes.study = { level, group };
      changes.profession = 'student';
    } else if (body.study === null && c.study !== null) {
      changes.study = null;
    }
    if (body.profession !== undefined && changes.profession !== 'student' && c.study !== null) changes.study = null;
    const customer = (await updateProfileFields(db, c.id, changes)) ?? c;
    return { name: customer.name, profile: await profileOf(db, customer, settings, ctx.now) };
  });
}

/**
 * DELETE me (Apple and Google Play require in-app deletion): see deleteCustomerData. The phone, name and invite code
 * go, every session row is deleted (this token stops working at once), addresses and devices are removed, what is left
 * of the Cheese Cash is forfeited; the shop's order rows stay (its books); the phone number's keyed hash stays on the
 * row so a new account on the same number never gets a second welcome, and the keyed hash of each device a welcome was
 * paid for is kept with the day it was paid (rw_deleted_welcome_devices, owner decision 8 Dec 2026), so another number
 * on that phone doesn't either. The details, and what else stays: deleteCustomerData.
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
