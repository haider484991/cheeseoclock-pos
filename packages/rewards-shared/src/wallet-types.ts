// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
/** Ledger vocabulary, shared by the engine and the contract. */

export const LEDGER_KINDS = ['earn_pending', 'release', 'spend', 'grant', 'lapse', 'reversal', 'correction'] as const;
export type LedgerKind = (typeof LEDGER_KINDS)[number];

/**
 * cashback: 90-day activity expiry (a birthday gift: its own date); welcome: 14 days; prize: its own date; referral:
 * activity expiry.
 */
export const LEDGER_BUCKETS = ['cashback', 'welcome', 'prize', 'referral'] as const;
export type LedgerBucket = (typeof LEDGER_BUCKETS)[number];

/** Why a lot exists (drives the history line). */
export const LEDGER_REASONS = [
  'order',
  'late_apology',
  'welcome',
  'friend_first_order',
  'friend_order',
  'daily_spin',
  'order_spin',
  'streak_reward',
  'owner',
  /** The birthday gift (a cashback-bucket grant with its own end date). */
  'birthday',
] as const;
export type LedgerReason = (typeof LEDGER_REASONS)[number];
