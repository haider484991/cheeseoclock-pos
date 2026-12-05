// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import type { LedgerEntry, RewardSettings } from '@cheeseoclock/rewards-shared';

import type { Db } from '../db';
import { loadLedger } from './ledger';
import { loadActivity, type Activity } from './orders';

/** A customer's ledger rows and activity (the 90-day expiry and the level window), read together. */
export interface Wallet {
  entries: LedgerEntry[];
  activity: Activity;
}

export async function loadWallet(
  db: Db,
  customerId: string,
  now: Date,
  settings: RewardSettings,
  friendNames?: ReadonlyMap<string, string>,
): Promise<Wallet> {
  // One query at a time: inside a transaction the connection is shared (no pipelining behind the pooler).
  const entries = await loadLedger(db, customerId, friendNames);
  return { entries, activity: await loadActivity(db, customerId, now, settings) };
}
