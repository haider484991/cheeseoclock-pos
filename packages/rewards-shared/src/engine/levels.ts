// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { LEVELS, type Level, type RewardSettings } from '../settings';

const RANK: Record<Level, number> = { cheddar: 0, gouda: 1, parmesan: 2 };

/** The level a count of delivered orders in the last 90 days reaches. */
export function levelForOrders(deliveredOrders: number, settings: RewardSettings): Level {
  if (deliveredOrders >= settings.levelThresholds.parmesan) return 'parmesan';
  if (deliveredOrders >= settings.levelThresholds.gouda) return 'gouda';
  return 'cheddar';
}

/** The nightly check: up as far as the orders reach, but down at most one level a night. */
export function nightlyLevel(current: Level, deliveredOrdersLast90Days: number, settings: RewardSettings): Level {
  const target = levelForOrders(deliveredOrdersLast90Days, settings);
  if (RANK[target] >= RANK[current]) return target;
  return LEVELS[RANK[current] - 1] ?? 'cheddar';
}

export interface LevelProgress {
  level: Level;
  rateBps: number;
  ordersInWindow: number;
  next: { level: Level; rateBps: number; threshold: number; ordersToGo: number } | null;
}

/** "Gouda level, 6% back; 4 more orders for 7% back." */
export function levelProgress(level: Level, ordersInWindow: number, settings: RewardSettings): LevelProgress {
  const rateBps = settings.levelsEnabled ? settings.levelCashbackBps[level] : settings.baseCashbackBps;
  const nextLevel = LEVELS[RANK[level] + 1];
  if (!settings.levelsEnabled || nextLevel === undefined) return { level, rateBps, ordersInWindow, next: null };
  const threshold = nextLevel === 'parmesan' ? settings.levelThresholds.parmesan : settings.levelThresholds.gouda;
  return {
    level,
    rateBps,
    ordersInWindow,
    next: {
      level: nextLevel,
      rateBps: settings.levelCashbackBps[nextLevel],
      threshold,
      ordersToGo: Math.max(0, threshold - ordersInWindow),
    },
  };
}
