// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { z } from 'zod';
import { BpsSchema, IdSchema, IsoDateTimeSchema, SignedCentsSchema } from './common';

/** What a Rewards "Recent" line is about. Screens turn it into words ("Order delivered", "Sara's order, your 3%"). */
export const HISTORY_TYPES = [
  'order_cashback',
  'spin_prize',
  'streak_reward',
  'friend_first_order',
  'friend_order_share',
  'welcome',
  'late_apology',
  'spent',
  'expired',
  'reversed',
  'correction',
] as const;
export const HistoryTypeSchema = z.enum(HISTORY_TYPES);
export type HistoryType = z.infer<typeof HistoryTypeSchema>;

export const HistoryEntrySchema = z.object({
  id: IdSchema,
  /** The date shown: when it was earned, delivered, spent or ended. */
  at: IsoDateTimeSchema,
  type: HistoryTypeSchema,
  /** + earned, - spent or ended. */
  amountCents: SignedCentsSchema,
  /** available = credit still held; done = used up, ended, or a spend, an end or a fix. */
  status: z.enum(['available', 'done']),
  friendName: z.string().max(80).nullable(),
  /** The share rate on a friend's order ("your 3%"). */
  shareBps: BpsSchema.nullable(),
  orderId: IdSchema.nullable(),
});
export type HistoryEntry = z.infer<typeof HistoryEntrySchema>;

/**
 * GET wallet/history: newest first. Settled lines only: credit still pending (an order on its way, a friend's Rs 150
 * on hold) shows on Track, Refer and in `wallet.pendingCents` instead.
 */
export const WalletHistoryResponseSchema = z.object({ entries: z.array(HistoryEntrySchema) });
export type WalletHistoryResponse = z.infer<typeof WalletHistoryResponseSchema>;
