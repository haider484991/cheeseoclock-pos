// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
/**
 * The website admin's owner tools (launch decision D8: a "Rewards" section in the shop site's /dashboard, owner role
 * only). Plain server functions, not app endpoints: dashboard pages and dashboard API routes call them server-side
 * after checking the dashboard session (requireUser / userFromRequest, role === 'owner', sameSiteOnly on writes).
 * Every write records the dashboard login that made it ('dash:<login id>'). Refusals throw HandlerError (answer them
 * with toErrorResponse); before the migration has run every function throws HandlerError 'unavailable'.
 */
import {
  balances,
  DEFAULT_SETTINGS,
  maskPhone,
  normalizePkMobile,
  PROFESSIONS,
  type Birthday,
  type BirthdayNext,
  type Level,
  type OwnerAction,
  type OwnerActResponse,
  type OwnerQueueResponse,
  type OwnerSettingsResponse,
  type OwnerSummaryResponse,
  type Profession,
  type ProfessionCounts,
  type RewardSettings,
} from '@cheeseoclock/rewards-shared';

import { actorText, checkedDashboardOwner } from './actor';
import type { ServerConfig } from './config';
import type { DashboardOwner } from './context';
import { dateOrNull, int, textOrNull, type Db } from './db';

import { fail } from './errors';
import { profileOf } from './handlers/account';
import { actOnQueueFor, patchSettingsFor, queueFor, summaryFor, type OwnerScope } from './handlers/owner';
import { readAdminLog, writeAdminLog, type AdminLogEntry } from './repo/admin-log';
import { customerById, lockCustomerRow, type Customer } from './repo/customers';
import { listItemCosts, loadSettingsRow, setItemCost, settingsHistory } from './repo/settings';
import { loadWallet } from './repo/wallet';
import { deleteCustomerData } from './rewards/deletion';
import { requireSchema } from './schema';

/** What every admin function gets from the dashboard: the database, the clock, the config, the owner acting. */
export interface AdminContext {
  db: Db;
  now: Date;
  config: ServerConfig;
  /** The dashboard login acting: the site builds it only after it checked role === 'owner'. */
  owner: DashboardOwner;
}

/** The settings form: what runs now, the plan's proposals (the form's starting point), and the last save. */
export interface AdminSettingsView {
  settings: RewardSettings;
  /** DEFAULT_SETTINGS: every number a proposal the owner has not approved. Never in force by itself. */
  proposals: RewardSettings;
  /** 'dash:<login id>', 'system:0001_rewards' (the seed), or null with no row (the safe fallback). */
  actor: string | null;
  updatedAt: string | null;
}

/** One saved settings change: who, when, why, and each top-level setting it changed (from, to). */
export interface AdminSettingsChange {
  id: string;
  at: string;
  actor: string;
  reason: string;
  changes: { key: string; from: unknown; to: unknown }[];
}

/** A customer as the owner sees them: the phone masked ("0300 ••• 1029"), never in full. */
export interface AdminCustomer {
  id: string;
  name: string | null;
  phoneMasked: string;
  level: Level;
  isStaff: boolean;
  joinedAt: string;
  wallet: { availableCents: number; pendingCents: number };
  deliveredOrders: number;
  lastDeliveredAt: string | null;
  /** Read-only, so a WhatsApp question can be answered ("Birthday 14 Aug · next gift 14 Aug 2027"). */
  birthday: Birthday | null;
  /** Null with no birthday or with the gift off. */
  birthdayNext: BirthdayNext | null;
  profession: Profession | null;
}

export interface AdminItemCost {
  /** The till's item id (posItemId). */
  itemId: string;
  costCents: number;
  actor: string;
  updatedAt: string;
}

export type { AdminLogEntry } from './repo/admin-log';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function begin(ctx: AdminContext): Promise<{ scope: OwnerScope; actor: DashboardOwner }> {
  const actor = checkedDashboardOwner(ctx.owner);
  await requireSchema(ctx.db);
  return { scope: { db: ctx.db, now: ctx.now, config: ctx.config }, actor };
}

function pageSize(limit: number | undefined, fallback: number): number {
  return Math.max(1, Math.min(200, Math.floor(limit ?? fallback)));
}

/** This month's budget, the money customers hold, Profit Guard, what waits on the owner. */
export async function adminSummary(ctx: AdminContext): Promise<OwnerSummaryResponse> {
  const { scope } = await begin(ctx);
  return summaryFor(scope);
}

export async function adminGetSettings(ctx: AdminContext): Promise<AdminSettingsView> {
  const { scope } = await begin(ctx);
  const row = await loadSettingsRow(scope.db, scope.config.branchId);
  return { settings: row.settings, proposals: DEFAULT_SETTINGS, actor: row.actor, updatedAt: row.updatedAt?.toISOString() ?? null };
}

/**
 * Saves any subset of the settings (checked whole, cross-field rules too) with a history row: the dashboard login and
 * the owner's reason (required, 1-200 characters). Spin & Win unlocks only where the Worker sets spinCleared (the owner
 * accepted it on 8 Dec 2026; whether it needs an 18+ line is still open for the owner).
 */
export async function adminPatchSettings(ctx: AdminContext, patch: unknown, reason: string): Promise<OwnerSettingsResponse> {
  const { scope, actor } = await begin(ctx);
  return patchSettingsFor(scope, actor, patch, reason);
}

/** Saved settings changes, newest first (`before`: older than this time, for the next page). */
export async function adminSettingsHistory(ctx: AdminContext, options: { limit?: number; before?: Date | null } = {}): Promise<AdminSettingsChange[]> {
  const { scope } = await begin(ctx);
  const rows = await settingsHistory(scope.db, scope.config.branchId, pageSize(options.limit, 50), options.before ?? null);
  return rows.map((r) => ({
    id: r.id,
    at: r.at.toISOString(),
    actor: r.actor,
    reason: r.reason,
    changes: Object.keys(r.patch)
      .sort()
      .map((key) => ({ key, from: r.previous[key] ?? null, to: r.patch[key] ?? null })),
  }));
}

/** Held welcomes and referrals, and what was decided in the last 7 days. */
export async function adminQueue(ctx: AdminContext): Promise<OwnerQueueResponse> {
  const { scope } = await begin(ctx);
  return queueFor(scope);
}

/** Approve, block or undo one held item (recorded with the dashboard login). */
export async function adminQueueAct(ctx: AdminContext, id: string, action: OwnerAction): Promise<OwnerActResponse> {
  const { scope, actor } = await begin(ctx);
  return actOnQueueFor(scope, actor, id, { action });
}

async function customerView(db: Db, customer: Customer, now: Date, config: ServerConfig): Promise<AdminCustomer> {
  const settings = (await loadSettingsRow(db, config.branchId)).settings;
  const wallet = await loadWallet(db, customer.id, now, settings);
  const bal = balances(wallet.entries, now, wallet.activity.expiresAt);
  const orders = await db.query<{ n: unknown; last: unknown }>(
    `SELECT count(*)::int AS n, max(delivered_at) AS last FROM rw_app_orders
      WHERE customer_id = $1 AND delivered_at IS NOT NULL AND cancelled_at IS NULL`,
    [customer.id],
  );
  const last = dateOrNull(orders[0]?.last);
  const profile = await profileOf(db, customer, settings, now);
  return {
    id: customer.id,
    name: customer.name,
    phoneMasked: customer.phone === null ? '•••' : maskPhone(customer.phone),
    level: customer.level,
    isStaff: customer.isStaff,
    joinedAt: customer.createdAt.toISOString(),
    wallet: { availableCents: bal.availableCents, pendingCents: bal.pendingCents },
    deliveredOrders: int(orders[0]?.n ?? 0),
    lastDeliveredAt: last?.toISOString() ?? null,
    birthday: profile.birthday,
    birthdayNext: profile.birthdayNext,
    profession: profile.profession,
  };
}

/**
 * "What do you do?" counted over live, non-staff accounts, with those who never answered. Counts only: the answers are
 * never used to pick offers per customer (the app's "Helps us plan deals" line).
 */
export async function adminProfessionCounts(ctx: AdminContext): Promise<ProfessionCounts> {
  const { scope } = await begin(ctx);
  const rows = await scope.db.query<{ profession: unknown; n: unknown }>(
    `SELECT profession, count(*)::int AS n FROM rw_customers WHERE deleted_at IS NULL AND NOT is_staff GROUP BY profession`,
  );
  const counts: ProfessionCounts = { student: 0, job: 0, business: 0, freelance: 0, homemaker: 0, other: 0, notAnswered: 0 };
  for (const row of rows) {
    const answer = PROFESSIONS.find((p) => p === textOrNull(row.profession));
    if (answer === undefined) counts.notAnswered += int(row.n);
    else counts[answer] += int(row.n);
  }
  return counts;
}

/** A customer by phone (any common form: "0300 1234567", "+92 300 ..."): null when no account has it. */
export async function adminFindCustomer(ctx: AdminContext, phone: string): Promise<AdminCustomer | null> {
  const { scope } = await begin(ctx);
  const e164 = normalizePkMobile(phone);
  if (e164 === null) fail('bad_request', 'Enter a Pakistani mobile number, like 0300 1234567');
  const rows = await scope.db.query<{ id: unknown }>('SELECT id FROM rw_customers WHERE phone = $1 AND deleted_at IS NULL', [e164]);
  const id = rows[0]?.id;
  if (typeof id !== 'string') return null;
  const customer = await customerById(scope.db, id);
  return customer === null ? null : customerView(scope.db, customer, scope.now, scope.config);
}

/** Flags (or unflags) a customer as staff: staff earn nothing (no cashback, welcome, referral pay or spins). */
export async function adminSetStaff(ctx: AdminContext, customerId: string, isStaff: boolean): Promise<AdminCustomer> {
  const { scope, actor } = await begin(ctx);
  if (!UUID.test(customerId)) fail('not_found', 'Customer not found');
  return scope.db.tx(async (db) => {
    const customer = await lockCustomerRow(db, customerId);
    if (customer === null || customer.deletedAt !== null) fail('not_found', 'Customer not found');
    if (customer.isStaff !== isStaff) {
      await db.query('UPDATE rw_customers SET is_staff = $2 WHERE id = $1', [customer.id, isStaff]);
      await writeAdminLog(db, {
        branchId: scope.config.branchId,
        actor: actorText(actor),
        action: isStaff ? 'staff_on' : 'staff_off',
        customerId: customer.id,
        target: null,
        now: scope.now,
      });
    }
    return customerView(db, { ...customer, isStaff }, scope.now, scope.config);
  });
}

/** Deletes a customer's personal data exactly as their own "Delete account" does (deleteCustomerData). */
export async function adminDeleteCustomer(ctx: AdminContext, customerId: string): Promise<{ deleted: true }> {
  const { scope, actor } = await begin(ctx);
  if (!UUID.test(customerId)) fail('not_found', 'Customer not found');
  await scope.db.tx(async (db) => {
    if (!(await deleteCustomerData(db, customerId, scope.now))) fail('not_found', 'Customer not found');
    await writeAdminLog(db, {
      branchId: scope.config.branchId,
      actor: actorText(actor),
      action: 'customer_delete',
      customerId,
      target: null,
      now: scope.now,
    });
  });
  return { deleted: true };
}

/** The food costs the owner entered, per till item. An item without one uses defaultFoodCostBps. */
export async function adminItemCosts(ctx: AdminContext): Promise<AdminItemCost[]> {
  const { scope } = await begin(ctx);
  return (await listItemCosts(scope.db, scope.config.branchId)).map((c) => ({ ...c, updatedAt: c.updatedAt.toISOString() }));
}

/**
 * Sets one till item's food cost in paisa (an integer, Rs 0 to Rs 1,000,000), or clears it with null (back to the
 * default share). Returns the saved cost, or null after a clear.
 */
export async function adminSetItemCost(ctx: AdminContext, itemId: string, costCents: number | null): Promise<AdminItemCost | null> {
  const { scope, actor } = await begin(ctx);
  const id = itemId.trim();
  if (id.length < 1 || id.length > 64) fail('bad_request', 'Choose a menu item');
  if (costCents !== null && (!Number.isSafeInteger(costCents) || costCents < 0 || costCents > 100_000_000)) {
    fail('bad_request', 'Enter a cost in whole paisa, from 0 to Rs 1,000,000');
  }
  const by = actorText(actor);
  return scope.db.tx(async (db) => {
    const previous = await setItemCost(db, { branchId: scope.config.branchId, itemId: id, costCents, actor: by, now: scope.now });
    if (previous !== costCents) {
      await writeAdminLog(db, {
        branchId: scope.config.branchId,
        actor: by,
        action: costCents === null ? 'item_cost_clear' : 'item_cost_set',
        customerId: null,
        target: id,
        detail: { from: previous, to: costCents },
        now: scope.now,
      });
    }
    return costCents === null ? null : { itemId: id, costCents, actor: by, updatedAt: scope.now.toISOString() };
  });
}

/** What was done in the admin (queue decisions, staff flags, deletions, food costs), newest first. */
export async function adminActivity(ctx: AdminContext, options: { limit?: number; before?: Date | null } = {}): Promise<AdminLogEntry[]> {
  const { scope } = await begin(ctx);
  return readAdminLog(scope.db, scope.config.branchId, pageSize(options.limit, 50), options.before ?? null);
}
