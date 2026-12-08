// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import type { HistoryEntry, HistoryType } from './contract/wallet';
import { lotStates, type LedgerEntry } from './engine/wallet';

function lotType(e: LedgerEntry): HistoryType {
  switch (e.refs.reason) {
    case 'late_apology':
      return 'late_apology';
    case 'welcome':
      return 'welcome';
    case 'friend_first_order':
      return 'friend_first_order';
    case 'friend_order':
      return 'friend_order_share';
    case 'daily_spin':
    case 'order_spin':
      return 'spin_prize';
    case 'streak_reward':
      return 'streak_reward';
    case 'owner':
      return 'correction';
    // A type every app build knows; the line's `tag` tells the new build it is the birthday gift.
    case 'birthday':
      return 'correction';
    case 'order':
    case undefined:
      break;
  }
  if (e.bucket === 'welcome') return 'welcome';
  if (e.bucket === 'prize') return 'spin_prize';
  if (e.bucket === 'referral') return e.refs.shareBps === undefined ? 'friend_first_order' : 'friend_order_share';
  return 'order_cashback';
}

const GROUPED: Partial<Record<LedgerEntry['kind'], HistoryType>> = {
  spend: 'spent',
  lapse: 'expired',
  reversal: 'reversed',
  correction: 'correction',
};

/**
 * The Rewards "Recent" list built from ledger rows, newest first: one line per settled lot (an order's cashback dated
 * on delivery, a grant on the day it was given), and one line per order for spends and reversals.
 * Pending lots are left out (see WalletHistoryResponseSchema).
 */
export function historyEntries(entries: readonly LedgerEntry[], now: Date, activityExpiry: Date | null): HistoryEntry[] {
  const lots = new Map(lotStates(entries, now, activityExpiry).map((l) => [l.lotId, l]));
  const releasedAt = new Map<string, Date>();
  for (const e of entries) {
    if (e.kind === 'release' && e.lotId !== null) releasedAt.set(e.lotId, e.availableAt ?? e.createdAt);
  }
  const out: HistoryEntry[] = [];
  const groups = new Map<string, HistoryEntry>();
  for (const e of entries) {
    if (e.lotId === null && (e.kind === 'earn_pending' || e.kind === 'grant')) {
      const lot = lots.get(e.id);
      if (lot === undefined || lot.status === 'pending') continue;
      out.push({
        id: e.id,
        at: (e.kind === 'earn_pending' ? (releasedAt.get(e.id) ?? e.createdAt) : e.createdAt).toISOString(),
        type: lotType(e),
        tag: e.refs.reason === 'birthday' ? 'birthday' : null,
        amountCents: e.amountCents,
        status: lot.status === 'available' ? 'available' : 'done',
        friendName: e.refs.friendName ?? null,
        shareBps: e.refs.shareBps ?? null,
        orderId: e.refs.orderId ?? null,
      });
      continue;
    }
    const type = GROUPED[e.kind];
    if (type === undefined || e.amountCents === 0) continue;
    const key = `${e.kind}:${e.refs.orderId ?? e.createdAt.getTime()}`;
    const group = groups.get(key);
    if (group) {
      group.amountCents += e.amountCents;
      if (e.createdAt.toISOString() > group.at) group.at = e.createdAt.toISOString();
    } else {
      const entry: HistoryEntry = {
        id: e.id,
        at: e.createdAt.toISOString(),
        type,
        tag: null,
        amountCents: e.amountCents,
        status: 'done',
        friendName: null,
        shareBps: null,
        orderId: e.refs.orderId ?? null,
      };
      groups.set(key, entry);
      out.push(entry);
    }
  }
  return out
    .filter((h) => h.amountCents !== 0)
    .sort((a, b) => (a.at === b.at ? (a.id < b.id ? 1 : -1) : a.at < b.at ? 1 : -1));
}
