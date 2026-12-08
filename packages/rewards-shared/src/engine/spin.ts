// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { addDays, DAY_MS, DINNER_DROP_HOUR, karachiParts, nightEndsAt, spinDayKey, SHOP_OPEN_HOUR } from '../time';
import { SPIN_PRIZE_KINDS, type RewardSettings, type SpinDrop, type SpinPrizeKind } from '../settings';

export type SpinSlice = SpinPrizeKind | 'streak';
export type PrizeCounts = Record<SpinPrizeKind, number>;
/** Prizes left in each drop of one spin day. */
export type SpinPoolState = Record<SpinDrop, PrizeCounts>;

export interface SpinPrize {
  kind: SpinPrizeKind | 'streak_reward';
  valueCents: number;
  expiresAt: Date;
}

export interface SliceOdds {
  slice: SpinSlice;
  bps: number;
}

export type SpinDraw =
  | { ok: false; reason: 'rewards_off' | 'spin_off' | 'closed' | 'already_spun' }
  | {
      ok: true;
      spinDay: string;
      drop: SpinDrop;
      landed: SpinSlice;
      prize: SpinPrize | null;
      /** Set when this spin completed a streak (7 streak slices = Rs 150 off). */
      streakReward: SpinPrize | null;
      /** The streak count after this spin. */
      streak: number;
      /** The pool after this spin. */
      pool: SpinPoolState;
    };

/** A new day's pool from the settings. */
export function freshSpinPool(settings: RewardSettings): SpinPoolState {
  return { lunch: { ...settings.spinPool.lunch }, dinner: { ...settings.spinPool.dinner } };
}

/** Lunch drop 1 PM to 5 PM, dinner drop 5 PM to 1 AM; null while closed. */
export function spinDropAt(now: Date): SpinDrop | null {
  if (spinDayKey(now) === null) return null;
  const { hour } = karachiParts(now);
  return hour >= SHOP_OPEN_HOUR && hour < DINNER_DROP_HOUR ? 'lunch' : 'dinner';
}

/**
 * Published odds for a drop: each prize keeps its slice while the drop still holds one; an empty prize's share
 * goes to the streak slice. Always adds up to 100%.
 */
export function spinOdds(pool: PrizeCounts, settings: RewardSettings): SliceOdds[] {
  const prizes = SPIN_PRIZE_KINDS.map((kind) => ({ slice: kind as SpinSlice, bps: pool[kind] > 0 ? settings.spinOddsBps[kind] : 0 }));
  const taken = prizes.reduce((sum, p) => sum + p.bps, 0);
  return [...prizes, { slice: 'streak', bps: 10_000 - taken }];
}

function pick(odds: readonly SliceOdds[], r: number): SpinSlice {
  const ticket = Math.floor(r * 10_000);
  let edge = 0;
  for (const o of odds) {
    edge += o.bps;
    if (ticket < edge) return o.slice;
  }
  return 'streak';
}

/**
 * One daily spin. Once per spin day (13:00 to 01:00). A prize only comes out of the current drop's pool, so a day
 * never pays more than its pool. No prize worth `spinBigPrizeCents`+ twice within the cooldown. Tonight's prizes end
 * at 01:00. `rng` returns a number in [0, 1).
 *
 * `countsStreak` false (an extra spin the daily quiz earned, docs/QUIZ-SPEC.md Q4): the same wheel, odds and pool, but
 * a streak landing is just no prize: the streak count stays and no streak reward is paid. Default true (the daily spin).
 */
export function drawSpin(args: {
  pool: SpinPoolState;
  streak: number;
  lastBigPrizeAt: Date | null;
  alreadySpunToday: boolean;
  now: Date;
  settings: RewardSettings;
  rng: () => number;
  countsStreak?: boolean;
}): SpinDraw {
  const { settings, now } = args;
  if (!settings.rewardsEnabled) return { ok: false, reason: 'rewards_off' };
  if (!settings.spinEnabled) return { ok: false, reason: 'spin_off' };
  const spinDay = spinDayKey(now);
  const drop = spinDropAt(now);
  const endsAt = nightEndsAt(now);
  if (spinDay === null || drop === null || endsAt === null) return { ok: false, reason: 'closed' };
  if (args.alreadySpunToday) return { ok: false, reason: 'already_spun' };

  const r = args.rng();
  if (!(r >= 0 && r < 1)) throw new RangeError('rng must return a number in [0, 1)');
  const pool: SpinPoolState = { lunch: { ...args.pool.lunch }, dinner: { ...args.pool.dinner } };
  let landed = pick(spinOdds(pool[drop], settings), r);
  let prize: SpinPrize | null = null;
  if (landed !== 'streak') {
    const valueCents = settings.spinPrizeValueCents[landed];
    const cooling =
      valueCents >= settings.spinBigPrizeCents &&
      args.lastBigPrizeAt !== null &&
      now.getTime() - args.lastBigPrizeAt.getTime() < settings.spinBigPrizeCooldownDays * DAY_MS;
    if (cooling || pool[drop][landed] <= 0) {
      landed = 'streak';
    } else {
      pool[drop][landed] -= 1;
      prize = { kind: landed, valueCents, expiresAt: endsAt };
    }
  }

  let streak = args.streak;
  let streakReward: SpinPrize | null = null;
  if (landed === 'streak' && args.countsStreak !== false) {
    streak += 1;
    if (streak >= settings.spinStreakTarget) {
      streak = 0;
      streakReward = {
        kind: 'streak_reward',
        valueCents: settings.spinStreakRewardCents,
        expiresAt: addDays(now, settings.spinStreakRewardValidDays),
      };
    }
  }
  return { ok: true, spinDay, drop, landed, prize, streakReward, streak, pool };
}

/** A seeded random source in [0, 1) (mulberry32): for tests and the demo mock. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}
