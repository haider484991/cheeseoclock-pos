// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import {
  drawSpin,
  flagsOf,
  freshSpinPool,
  nextOpeningAt,
  SpinResultSchema,
  spinDayKey,
  spinDropAt,
  spinOdds,
  SPIN_PRIZE_KINDS,
  type PrizeCounts,
  type RewardSettings,
  type SpinDrop,
  type SpinPrize,
  type SpinResult,
  type SpinTodayResponse,
} from '@cheeseoclock/rewards-shared';

import type { EndpointInput, HandlerContext } from '../context';
import { dateOrNull, int, json, type Db } from '../db';
import { fail } from '../errors';
import { lockCustomer } from '../repo/customers';
import { appendLedger, type KeyedEntry } from '../repo/ledger';
import { requireSession } from '../repo/sessions';
import { loadSettings } from '../repo/settings';
import { branchSettings } from './common';
import { cryptoRandom, requireIdempotencyKey } from './util';

function streakView(count: number, settings: RewardSettings): SpinResult['streak'] {
  return { count, target: settings.spinStreakTarget, rewardCents: settings.spinStreakRewardCents };
}

function prizeView(prize: SpinPrize | null): SpinResult['prize'] {
  return prize === null ? null : { kind: prize.kind, valueCents: prize.valueCents, expiresAt: prize.expiresAt.toISOString() };
}

/** The customer's spin on a spin day ("YYYY-MM-DD"), as it was answered. */
async function spinOn(db: Db, customerId: string, spinDay: string): Promise<SpinResult | null> {
  const rows = await db.query('SELECT result FROM rw_spins WHERE customer_id = $1 AND spin_day = $2', [customerId, spinDay]);
  return rows[0] ? SpinResultSchema.parse(json(rows[0].result)) : null;
}

/** The streak after the customer's latest spin (0 before the first). */
async function lastStreak(db: Db, customerId: string): Promise<number> {
  const rows = await db.query('SELECT streak FROM rw_spins WHERE customer_id = $1 ORDER BY created_at DESC, id LIMIT 1', [customerId]);
  return rows[0] ? int(rows[0].streak) : 0;
}

/** The last big prize to this phone (any account it had): one Rs 500+ prize per phone per 30 days. */
async function lastBigPrizeAt(db: Db, phoneHash: string, settings: RewardSettings): Promise<Date | null> {
  const rows = await db.query(
    `SELECT max(s.created_at) AS at FROM rw_spins s JOIN rw_customers c ON c.id = s.customer_id
      WHERE c.phone_hash = $1 AND s.prize_value_cents >= $2`,
    [phoneHash, settings.spinBigPrizeCents],
  );
  return dateOrNull(rows[0]?.at);
}

function countsOf(value: unknown): PrizeCounts {
  const raw = (json(value) ?? {}) as Partial<Record<string, unknown>>;
  const counts = { free_dip: 0, off_150: 0, free_fries: 0 };
  for (const kind of SPIN_PRIZE_KINDS) counts[kind] = Math.max(0, int(raw[kind] ?? 0));
  return counts;
}

/** What is left in a drop today: the stored pool once someone has spun, else the settings' fresh pool. */
async function poolLeft(db: Db, branchId: string, spinDay: string, drop: SpinDrop, settings: RewardSettings, lock: boolean): Promise<PrizeCounts> {
  if (lock) {
    await db.query(
      `INSERT INTO rw_spin_pools (branch_id, day, drop_name, remaining) VALUES ($1, $2, $3, $4::jsonb) ON CONFLICT DO NOTHING`,
      [branchId, spinDay, drop, JSON.stringify(settings.spinPool[drop])],
    );
  }
  const rows = await db.query(
    `SELECT remaining FROM rw_spin_pools WHERE branch_id = $1 AND day = $2 AND drop_name = $3${lock ? ' FOR UPDATE' : ''}`,
    [branchId, spinDay, drop],
  );
  return rows[0] ? countsOf(rows[0].remaining) : { ...settings.spinPool[drop] };
}

/** GET spin/today */
export async function spinToday(ctx: HandlerContext): Promise<SpinTodayResponse> {
  const { customer } = await requireSession(ctx);
  const settings = await branchSettings(ctx);
  // A prize is Cheese Cash ending that night, so the wheel is on only while it can be spent: the owner's spend switch
  // AND the till billing it (the app's flags, flagsOf).
  const enabled = flagsOf(settings, (await ctx.shop.storeStatus(ctx.now)).appCreditBilled).spinEnabled;
  const spinDay = spinDayKey(ctx.now);
  const drop = spinDropAt(ctx.now);
  const today = spinDay === null ? null : await spinOn(ctx.db, customer.id, spinDay);
  // Closed: the odds of the next wheel, the lunch drop at 1 PM.
  const pool =
    spinDay === null || drop === null ? settings.spinPool.lunch : await poolLeft(ctx.db, ctx.config.branchId, spinDay, drop, settings, false);
  return {
    enabled,
    open: spinDay !== null,
    spinDay,
    drop,
    canSpin: enabled && spinDay !== null && today === null && !customer.isStaff,
    alreadySpun: today !== null,
    odds: spinOdds(pool, settings),
    streak: today?.streak ?? streakView(await lastStreak(ctx.db, customer.id), settings),
    lastResult: today,
    opensAt: spinDay === null ? nextOpeningAt(ctx.now).toISOString() : null,
  };
}

/**
 * POST spin (Idempotency-Key header): once a spin day, from the current drop's pool (a day never pays more than its
 * pool). A prize is Cheese Cash at the prize's menu value, ending with the night; a retry returns the same spin.
 */
export async function spin(ctx: HandlerContext, input: EndpointInput): Promise<SpinResult> {
  const session = await requireSession(ctx);
  const key = requireIdempotencyKey(input.idempotencyKey);
  const { now, config } = ctx;
  // Read before the locked transaction so it stays short: whether the till bills Cheese Cash (see spinToday).
  const { appCreditBilled } = await ctx.shop.storeStatus(now);
  return ctx.db.tx(async (db) => {
    const customer = await lockCustomer(db, session.customer.id);
    const repeat = await db.query('SELECT result FROM rw_spins WHERE customer_id = $1 AND idempotency_key = $2', [customer.id, key]);
    if (repeat[0]) return SpinResultSchema.parse(json(repeat[0].result));
    const settings = await loadSettings(db, config.branchId);
    if (!flagsOf(settings, appCreditBilled).spinEnabled) fail('spin_off', 'Spin & Win is off right now.');
    if (customer.isStaff) fail('spin_off', 'Spin & Win is not for staff accounts.');
    const spinDay = spinDayKey(now);
    const drop = spinDropAt(now);
    if (spinDay === null || drop === null) fail('spin_closed', 'Spin & Win opens at 1 PM.');

    const pool = { ...freshSpinPool(settings), [drop]: await poolLeft(db, config.branchId, spinDay, drop, settings, true) };
    const draw = drawSpin({
      pool,
      streak: await lastStreak(db, customer.id),
      lastBigPrizeAt: await lastBigPrizeAt(db, customer.phoneHash, settings),
      alreadySpunToday: (await spinOn(db, customer.id, spinDay)) !== null,
      now,
      settings,
      rng: ctx.random ?? cryptoRandom,
    });
    if (!draw.ok) {
      if (draw.reason === 'already_spun') fail('already_spun', 'You have had today’s spin. Come back after 1 PM tomorrow.');
      if (draw.reason === 'closed') fail('spin_closed', 'Spin & Win opens at 1 PM.');
      fail('spin_off', 'Spin & Win is off right now.');
    }

    const id = crypto.randomUUID();
    const result: SpinResult = {
      landed: draw.landed,
      prize: prizeView(draw.prize),
      streakReward: prizeView(draw.streakReward),
      streak: streakView(draw.streak, settings),
    };
    await db.query('UPDATE rw_spin_pools SET remaining = $4::jsonb, updated_at = $5 WHERE branch_id = $1 AND day = $2 AND drop_name = $3', [
      config.branchId,
      draw.spinDay,
      draw.drop,
      JSON.stringify(draw.pool[draw.drop]),
      now,
    ]);
    await db.query(
      `INSERT INTO rw_spins (id, customer_id, branch_id, spin_day, drop_name, landed, prize_value_cents, streak, result, idempotency_key, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11)`,
      [id, customer.id, config.branchId, draw.spinDay, draw.drop, draw.landed, draw.prize?.valueCents ?? 0, draw.streak, JSON.stringify(result), key, now],
    );
    const grants: KeyedEntry[] = [];
    for (const [prize, reason, suffix] of [
      [draw.prize, 'daily_spin', 'prize'],
      [draw.streakReward, 'streak_reward', 'streak'],
    ] as const) {
      if (prize === null || prize.valueCents <= 0) continue;
      grants.push({
        key: `spin:${id}:${suffix}`,
        entry: {
          kind: 'grant',
          bucket: 'prize',
          amountCents: prize.valueCents,
          lotId: null,
          createdAt: now,
          availableAt: now,
          expiresAt: prize.expiresAt,
          refs: { reason, spinId: id, prizeKind: prize.kind },
        },
      });
    }
    await appendLedger(db, customer.id, grants);
    return result;
  });
}
