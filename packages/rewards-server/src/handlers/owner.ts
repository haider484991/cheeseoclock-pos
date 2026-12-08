// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import {
  addDays,
  applySettingsPatch,
  BPS_WHOLE,
  liabilityAlert,
  maskPhone,
  monthKey,
  monthlyBudget,
  OwnerActRequestSchema,
  SettingsPatchSchema,
  startOfKarachiDay,
  startOfKarachiMonth,
  welcomeGrant,
  type BudgetKey,
  type LedgerBucket,
  type OwnerActResponse,
  type OwnerQueueItem,
  type OwnerQueueResponse,
  type OwnerSettingsResponse,
  type OwnerSummaryResponse,
  type RewardSettings,
} from '@cheeseoclock/rewards-shared';
import { ZodError } from 'zod';

import { actorText } from '../actor';
import type { ServerConfig } from '../config';
import type { EndpointInput, HandlerContext, OwnerActor } from '../context';
import { date, int, text, textOrNull, type Db, type Row } from '../db';
import { fail } from '../errors';
import { lockCustomerRow, type Customer } from '../repo/customers';
import { appendLedger, outstandingCents, reverseRemaining, rowIdByKey } from '../repo/ledger';
import { appOrderById } from '../repo/orders';
import { referralById, type Referral } from '../repo/referrals';
import { requireOwner } from '../repo/sessions';
import { writeAdminLog } from '../repo/admin-log';
import { loadSettings, saveSettings } from '../repo/settings';
import { payInviterAward } from '../rewards/referral';
import { settleWelcome } from '../rewards/welcome';
import { isUuid, parseInput } from './util';

/** Decided items stay on the owner's list this long (so an undo is one tap away). */
const DECIDED_VISIBLE_DAYS = 7;

const BUDGET_OF_BUCKET: Record<LedgerBucket, BudgetKey> = { cashback: 'cashback', welcome: 'welcome', referral: 'referral', prize: 'spin' };

/** Delivered app food sales (food subtotal, cancels left out) in [from, to). */
async function appFoodSales(db: Db, branchId: string, from: Date, to: Date): Promise<number> {
  const rows = await db.query<{ total: unknown }>(
    `SELECT COALESCE(SUM(food_subtotal_cents), 0)::bigint AS total FROM rw_app_orders
      WHERE branch_id = $1 AND delivered_at >= $2 AND delivered_at < $3 AND cancelled_at IS NULL`,
    [branchId, from, to],
  );
  return int(rows[0]?.total ?? 0);
}

/** What the budget lines used, and the birthday gifts among them (inside the Cashback line, shown on their own). */
interface BudgetUsed {
  used: Record<BudgetKey, number>;
  birthday: { givenCents: number; count: number };
}

/**
 * Rewards given in [from, to) per budget line: every lot created (pending cashback included), less what reversals
 * and corrections took back. Spending or expiry gives no budget back. Birthday gifts are cashback-bucket grants: they
 * count in the Cashback line (no budget key of their own) and are also summed apart, so the owner sees their cost.
 */
async function budgetUsed(db: Db, from: Date, to: Date): Promise<BudgetUsed> {
  const rows = await db.query<{ bucket: unknown; birthday: unknown; used: unknown; n: unknown }>(
    `SELECT l.bucket, COALESCE(l.reason = 'birthday', false) AS birthday,
            COALESCE(SUM(l.amount_cents + COALESCE(adj.cents, 0)), 0)::bigint AS used, count(*)::int AS n
       FROM rw_ledger l
       LEFT JOIN LATERAL (
         SELECT SUM(x.amount_cents) AS cents FROM rw_ledger x
          WHERE x.lot_id = l.id AND (x.kind = 'correction' OR (x.kind = 'reversal' AND x.amount_cents < 0))
       ) adj ON true
      WHERE l.lot_id IS NULL AND l.kind IN ('earn_pending', 'grant') AND l.created_at >= $1 AND l.created_at < $2
      GROUP BY l.bucket, COALESCE(l.reason = 'birthday', false)`,
    [from, to],
  );
  // Summed per line first and floored at 0 after, exactly as before the birthday rows were split out.
  const raw: Record<BudgetKey, number> = { cashback: 0, welcome: 0, referral: 0, spin: 0 };
  const birthday = { givenCents: 0, count: 0 };
  for (const row of rows) {
    raw[BUDGET_OF_BUCKET[text(row.bucket) as LedgerBucket]] += int(row.used);
    if (row.birthday === true) {
      birthday.givenCents += int(row.used);
      birthday.count += int(row.n);
    }
  }
  const used: Record<BudgetKey, number> = { cashback: 0, welcome: 0, referral: 0, spin: 0 };
  for (const key of Object.keys(used) as BudgetKey[]) used[key] = Math.max(0, raw[key]);
  return { used, birthday: { givenCents: Math.max(0, birthday.givenCents), count: birthday.count } };
}

async function countOf(db: Db, sql: string, values: readonly unknown[]): Promise<number> {
  const rows = await db.query<{ n: unknown }>(sql, values);
  return int(rows[0]?.n ?? 0);
}

const clampBps = (bps: number) => Math.min(BPS_WHOLE, bps);

/**
 * What the owner tools need: the database, the clock and the branch. The app's owner endpoints and the website's
 * dashboard (admin.ts) both run them; who may is decided before (requireOwner / the dashboard's owner role).
 */

export interface OwnerScope {
  db: Db;
  now: Date;
  config: ServerConfig;
}

/**
 * Switches whose credit can only be used on an order: refused while spending is off (D2). The launch offer's cashback
 * is the welcome gift while it runs.
 */
const CREDIT_SWITCHES = ['welcomeEnabled', 'referEnabled', 'lateApologyEnabled', 'birthdayEnabled', 'launchOfferEnabled'] as const;

/** The reason stored with a settings change made from the app's owner screen (it has no reason box). */
const APP_SETTINGS_REASON = 'Changed in the app';

/** This month's budget, the money customers hold, Profit Guard, what waits on the owner. */
export async function summaryFor(scope: OwnerScope): Promise<OwnerSummaryResponse> {
  const { db, now, config } = scope;
  const settings = await loadSettings(db, config.branchId);
  const monthStart = startOfKarachiMonth(now);
  const nextMonthStart = startOfKarachiMonth(addDays(monthStart, 32));
  const lastMonthStart = startOfKarachiMonth(new Date(monthStart.getTime() - 1));
  const given = await budgetUsed(db, monthStart, nextMonthStart);
  const budget = monthlyBudget({
    appFoodSalesCents: await appFoodSales(db, config.branchId, monthStart, nextMonthStart),
    used: given.used,
    settings,
  });
  return {
    month: monthKey(now),
    budget: { ...budget, usedBps: clampBps(budget.usedBps), lines: budget.lines.map((l) => ({ ...l, usedBps: clampBps(l.usedBps) })) },
    liability: liabilityAlert({
      outstandingCents: await outstandingCents(db),
      lastMonthSalesCents: await appFoodSales(db, config.branchId, lastMonthStart, monthStart),
      settings,
    }),
    guard: {
      marginFloorBps: settings.marginFloorBps,
      trimmedOrdersToday: await countOf(
        db,
        'SELECT count(*)::int AS n FROM rw_app_orders WHERE branch_id = $1 AND trimmed AND placed_at >= $2',
        [config.branchId, startOfKarachiDay(now)],
      ),
    },
    settings,
    heldCount: await countOf(db, `SELECT count(*)::int AS n FROM rw_owner_queue WHERE branch_id = $1 AND status = 'pending'`, [
      config.branchId,
    ]),
    birthday: given.birthday,
    nightlyLastOn: await nightlyLastOn(db),
  };
}

/**
 * The newest night the nightly job went through a customer, or null before its first run. It alone pays birthday gifts,
 * so the dashboard warns when this falls behind (a Worker deployed without its cron).
 */
async function nightlyLastOn(db: Db): Promise<string | null> {
  const rows = await db.query<{ last: unknown }>(`SELECT to_char(max(nightly_on), 'YYYY-MM-DD') AS last FROM rw_customers`);
  return textOrNull(rows[0]?.last);
}

/** GET owner/summary */
export async function ownerSummary(ctx: HandlerContext): Promise<OwnerSummaryResponse> {
  await requireOwner(ctx);
  return summaryFor(ctx);
}

/**
 * Any subset of the settings, checked whole (cross-field rules too), saved with a history row carrying who changed
 * it ('dash:<login id>' / 'app:<customer id>') and why (1-200 characters).
 */
export async function patchSettingsFor(scope: OwnerScope, actor: OwnerActor, body: unknown, reason: string): Promise<OwnerSettingsResponse> {
  const patch = parseInput(SettingsPatchSchema, body);
  if (Object.keys(patch).length === 0) fail('bad_request', 'Nothing to change');
  // D4: the owner accepted Spin & Win on 8 Dec 2026; it unlocks only where the Worker sets ServerConfig.spinCleared
  // (REWARDS_SPIN_CLEARED). Whether it needs an 18+ line is still open for the owner. Switching it off always works.
  if (patch.spinEnabled === true && !scope.config.spinCleared) fail('forbidden', 'Spin & Win is locked on this server.');
  const why = reason.replace(/\s+/g, ' ').trim();
  if (why.length < 1 || why.length > 200) fail('bad_request', 'Say why, in up to 200 characters');
  return scope.db.tx(async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtext('rw_settings'))");
    const previous = await loadSettings(db, scope.config.branchId);
    let next;
    try {
      next = applySettingsPatch(previous, patch);
    } catch (e) {
      if (e instanceof ZodError) fail('bad_request', e.issues[0]?.message ?? 'Those settings do not fit together');
      throw e;
    }
    // D2: these give credit that is only any use on an order, so they wait for spending (switching off always works).
    if (!next.spendEnabled && CREDIT_SWITCHES.some((key) => patch[key] === true)) {
      // OWNER-CHECK: changed 2026-12-08 (owner-facing): the app launch offer added.
      fail(
        'forbidden',
        'The welcome gift, the app launch offer, Refer & Earn, the sorry credit and the birthday gift wait until Cheese Cash can be spent on orders.',
      );
    }
    await saveSettings(db, { branchId: scope.config.branchId, patch, previous, next, actor: actorText(actor), reason: why, now: scope.now });
    return { settings: next };
  });
}

/** PATCH owner/settings */
export async function ownerPatchSettings(ctx: HandlerContext, input: EndpointInput): Promise<OwnerSettingsResponse> {
  const actor = await requireOwner(ctx);
  return patchSettingsFor(ctx, actor, input.body, APP_SETTINGS_REASON);
}

const QUEUE_COLUMNS = `q.id, q.kind, q.customer_id, q.referral_id, q.order_id, q.detail, q.holding_cents, q.status, q.decision_seq,
  q.created_at, c.name, c.phone`;

function queueItemOf(row: Row): OwnerQueueItem {
  const kind = row.kind === 'referral' ? 'referral' : 'welcome';
  const phone = textOrNull(row.phone);
  return {
    id: text(row.id),
    kind,
    name: kind === 'referral' ? textOrNull(row.name) : null,
    phoneMasked: phone === null ? '•••' : maskPhone(phone),
    detail: text(row.detail),
    holdingCents: int(row.holding_cents),
    status: row.status === 'approved' ? 'approved' : row.status === 'blocked' ? 'blocked' : 'held',
    createdAt: date(row.created_at).toISOString(),
  };
}

/** Newest first, everything held and what was decided in the last 7 days. */
export async function queueFor(scope: OwnerScope): Promise<OwnerQueueResponse> {
  const rows = await scope.db.query(
    `SELECT ${QUEUE_COLUMNS} FROM rw_owner_queue q JOIN rw_customers c ON c.id = q.customer_id
      WHERE q.branch_id = $1 AND (q.status = 'pending' OR q.decided_at > $2)
      ORDER BY q.created_at DESC, q.id LIMIT 100`,
    [scope.config.branchId, addDays(scope.now, -DECIDED_VISIBLE_DAYS)],
  );
  return { items: rows.map(queueItemOf) };
}

/** GET owner/queue */
export async function ownerQueue(ctx: HandlerContext): Promise<OwnerQueueResponse> {
  await requireOwner(ctx);
  return queueFor(ctx);
}

/** The key of the friend's welcome that approval number `seq` of a referral queue item unlocked. */
const approvalWelcomeKey = (itemId: string, seq: number) => `queue:${itemId}:${seq}:welcome`;

/** What the undo of the latest approval (up to decision `seq`) took back from the welcome it unlocked; 0 if none. */
async function welcomeTakenBack(db: Db, itemId: string, seq: number): Promise<number> {
  for (let n = seq; n >= 1; n -= 1) {
    if ((await rowIdByKey(db, approvalWelcomeKey(itemId, n))) === null) continue;
    const rows = await db.query<{ n: unknown }>('SELECT -amount_cents AS n FROM rw_ledger WHERE idempotency_key = $1', [
      `${approvalWelcomeKey(itemId, n)}:undo`,
    ]);
    return int(rows[0]?.n ?? 0);
  }
  return 0;
}

/**
 * In the invite-only weeks the friend's welcome waits on the invite being approved. It is keyed to this approval, so
 * an undo takes it back; a later approval gives back exactly what that undo took (never a second welcome).
 */
async function unlockFriendWelcome(
  db: Db,
  args: { itemId: string; seq: number; next: number; friend: Customer; referral: Referral; settings: RewardSettings; branchId: string; now: Date },
): Promise<void> {
  const { friend, settings, now } = args;
  const key = approvalWelcomeKey(args.itemId, args.next);
  if ((await settleWelcome(db, { customer: friend, settings, branchId: args.branchId, now, key })) !== 'none') return;
  const back = await welcomeTakenBack(db, args.itemId, args.seq);
  const first = args.referral.firstOrderId === null ? null : await appOrderById(db, args.referral.firstOrderId);
  if (back <= 0 || first === null || first.cancelledAt !== null) return;
  if (!settings.welcomeEnabled || friend.isStaff || friend.deletedAt !== null) return;
  await appendLedger(db, friend.id, [{ key, entry: { ...welcomeGrant(now, settings, { orderId: first.orderId }), amountCents: back } }]);
}

/**
 * Approve (pays what was held), block, or undo the last decision (an approval's credit is taken back, the friend's
 * welcome it unlocked included; what was already spent stays spent). Each decision has its own number, so
 * approve-undo-approve pays once. Every decision is recorded with its actor (decided_by, rw_admin_log).
 */
export async function actOnQueueFor(scope: OwnerScope, actor: OwnerActor, id: string | undefined, body: unknown): Promise<OwnerActResponse> {
  if (!isUuid(id)) fail('not_found', 'Not found');
  const { action } = parseInput(OwnerActRequestSchema, body);
  const { now, config } = scope;
  const by = actorText(actor);
  return scope.db.tx(async (db) => {
    const rows = await db.query(
      `SELECT ${QUEUE_COLUMNS} FROM rw_owner_queue q JOIN rw_customers c ON c.id = q.customer_id
        WHERE q.id = $1 AND q.branch_id = $2 FOR UPDATE OF q`,
      [id, config.branchId],
    );
    const row = rows[0];
    if (!row) fail('not_found', 'Not found');
    const status = text(row.status);
    const seq = int(row.decision_seq);
    const settings = await loadSettings(db, config.branchId);
    const referralId = textOrNull(row.referral_id);
    const referral = referralId === null ? null : await referralById(db, referralId, true);

    if (action === 'undo') {
      if (status === 'pending') fail('conflict', 'Nothing to undo');
      if (status === 'approved') {
        for (const key of [`queue:${id}:${seq}`, approvalWelcomeKey(id, seq)]) {
          const lotId = await rowIdByKey(db, key);
          if (lotId !== null) await reverseRemaining(db, { lotId, key: `${key}:undo`, now, note: 'owner undo' });
        }
      }
      await db.query(`UPDATE rw_owner_queue SET status = 'pending', decided_by = NULL, decided_at = NULL WHERE id = $1`, [id]);
      await writeAdminLog(db, { branchId: config.branchId, actor: by, action: 'queue_undo', customerId: text(row.customer_id), target: id, detail: { was: status }, now });
      if (referral !== null) await db.query(`UPDATE rw_referrals SET status = 'held' WHERE id = $1`, [referral.id]);
    } else {
      if (status !== 'pending') fail('conflict', 'Already decided. Undo it first.');
      if (action === 'approve' && !settings.rewardsEnabled) fail('rewards_paused', 'Rewards are paused. Switch them on to approve.');
      const next = seq + 1;
      await db.query(
        `UPDATE rw_owner_queue SET status = $2, decision_seq = $3, decided_by = $4, decided_at = $5 WHERE id = $1`,
        [id, action === 'approve' ? 'approved' : 'blocked', next, by, now],
      );
      await writeAdminLog(db, {
        branchId: config.branchId,
        actor: by,
        action: action === 'approve' ? 'queue_approve' : 'queue_block',
        customerId: text(row.customer_id),
        target: id,
        detail: { kind: text(row.kind), holdingCents: int(row.holding_cents) },
        now,
      });
      if (referral !== null) {
        await db.query('UPDATE rw_referrals SET status = $2 WHERE id = $1', [referral.id, action === 'approve' ? 'active' : 'blocked']);
      }
      if (action === 'approve' && referral !== null) {
        await payInviterAward(db, { referral: { ...referral, status: 'active' }, settings, now, key: `queue:${id}:${next}` });
        const friend = await lockCustomerRow(db, referral.friendId);
        if (friend !== null) {
          await unlockFriendWelcome(db, { itemId: id, seq, next, friend, referral, settings, branchId: config.branchId, now });
        }
      } else if (action === 'approve') {
        const customer = await lockCustomerRow(db, text(row.customer_id));
        const orderId = textOrNull(row.order_id);
        // Pays what the queue showed it holding: the welcome as it was when held (a launch item's Rs 350 or Rs 450).
        const holding = int(row.holding_cents);
        if (customer !== null && customer.deletedAt === null && !customer.isStaff && holding > 0) {
          await appendLedger(db, customer.id, [
            { key: `queue:${id}:${next}`, entry: welcomeGrant(now, settings, orderId === null ? {} : { orderId }, holding) },
          ]);
        }
      }
    }
    const updated = await db.query(
      `SELECT ${QUEUE_COLUMNS} FROM rw_owner_queue q JOIN rw_customers c ON c.id = q.customer_id WHERE q.id = $1`,
      [id],
    );
    const item = updated[0];
    if (!item) return fail('internal', 'Something went wrong. Try again.');
    return { item: queueItemOf(item) };
  });
}

/** POST owner/queue/:id */
export async function ownerAct(ctx: HandlerContext, input: EndpointInput): Promise<OwnerActResponse> {
  const actor = await requireOwner(ctx);
  return actOnQueueFor(ctx, actor, input.params?.id, input.body);
}
