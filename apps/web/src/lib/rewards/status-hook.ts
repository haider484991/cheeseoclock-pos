import { HandlerError, onOrderStatusChange, safeError, type Db, type StatusChangeResult } from '@cheeseoclock/rewards-server';
import { rewardsDb } from './context';

/**
 * The till's status push, for the rewards app (map s09): after POST /api/bridge/orders/[id]/status has changed an
 * order to delivered or cancelled, an app order's Cheese Cash is settled (earned on delivery, given back on a
 * cancel). Any other order, any other status, and every failure change nothing for the till: this never throws, and
 * the route's answer is the same either way. What the hook misses (the bridge GET's auto-cancel, a failure here) the
 * nightly reconcile catches (lib/rewards/nightly.ts).
 */

export interface StatusHookDeps {
  db?: () => Db;
  now?: () => Date;
  change?: (db: Db, orderId: string, status: 'delivered' | 'cancelled', now: Date) => Promise<StatusChangeResult>;
}

/** Never throws. Needs no rewards secret: only the database (and does nothing before the rewards migration has run). */
export async function rewardsOnTillStatus(orderId: string, status: string, deps: StatusHookDeps = {}): Promise<void> {
  if (status !== 'delivered' && status !== 'cancelled') return;
  try {
    const change = deps.change ?? onOrderStatusChange;
    const result = await change((deps.db ?? rewardsDb)(), orderId, status, deps.now?.() ?? new Date());
    if (result.changed) console.warn(`rewards: app order settled as ${status}`);
  } catch (e) {
    const err = e instanceof HandlerError ? { name: 'HandlerError', code: e.code } : safeError(e);
    console.error('rewards status hook failed (the till was answered as usual):', JSON.stringify(err));
  }
}
