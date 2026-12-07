import { HandlerError, onOrderStatusChange, safeError, type Db, type StatusChangeResult } from '@cheeseoclock/rewards-server';
import { rewardsDb } from './context';

/**
 * The till's status push, for the rewards app (map s09): after POST /api/bridge/orders/[id]/status has changed an
 * order to delivered or cancelled, an app order's Cheese Cash is settled (earned on delivery, given back on a
 * cancel). This never throws. What the hook misses (the bridge GET's auto-cancel, a failure here) the nightly reconcile
 * catches (lib/rewards/nightly.ts), so the route's answer is the same either way. Except for a full refund after
 * delivery: the order stays 'delivered' there, which the reconcile never looks at again, so a failure answers the till
 * 503 and the till pushes the refund again (the route reads the result below).
 */

export interface StatusHookDeps {
  db?: () => Db;
  now?: () => Date;
  change?: (db: Db, orderId: string, status: 'delivered' | 'cancelled', now: Date) => Promise<StatusChangeResult>;
}

/**
 * Never throws. Needs no rewards secret: only the database (and does nothing before the rewards migration has run).
 * True when the order is settled or there is nothing to settle (another status, a website order, a repeat); false
 * only when the rewards server could not be reached or failed, so asking again later can still settle it (once: the
 * rewards server checks that itself).
 */
export async function rewardsOnTillStatus(orderId: string, status: string, deps: StatusHookDeps = {}): Promise<boolean> {
  if (status !== 'delivered' && status !== 'cancelled') return true;
  try {
    const change = deps.change ?? onOrderStatusChange;
    const result = await change((deps.db ?? rewardsDb)(), orderId, status, deps.now?.() ?? new Date());
    if (result.changed) console.warn(`rewards: app order settled as ${status}`);
    return true;
  } catch (e) {
    const err = e instanceof HandlerError ? { name: 'HandlerError', code: e.code } : safeError(e);
    console.error('rewards status hook failed (tried again by the till or the nightly reconcile):', JSON.stringify(err));
    return false;
  }
}
