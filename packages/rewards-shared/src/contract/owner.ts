// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { z } from 'zod';
import { BUDGET_KEYS, RewardSettingsSchema, SettingsPatchSchema } from '../settings';
import { BpsSchema, CentsSchema, CountSchema, DayKeySchema, IdSchema, IsoDateTimeSchema, MonthKeySchema } from './common';

export const BudgetLineSchema = z.object({
  key: z.enum(BUDGET_KEYS),
  limitBps: BpsSchema,
  limitCents: CentsSchema,
  usedCents: CentsSchema,
  usedBps: BpsSchema,
});

/** GET owner/summary (owner session only). */
export const OwnerSummaryResponseSchema = z.object({
  /** "This month so far" */
  month: MonthKeySchema,
  budget: z.object({
    salesCents: CentsSchema,
    limitBps: BpsSchema,
    limitCents: CentsSchema,
    usedCents: CentsSchema,
    usedBps: BpsSchema,
    overLimit: z.boolean(),
    lines: z.array(BudgetLineSchema),
  }),
  /** "Cheese Cash customers hold" */
  liability: z.object({
    outstandingCents: CentsSchema,
    lastMonthSalesCents: CentsSchema,
    ratioBps: z.int().min(0),
    alertBps: BpsSchema,
    alert: z.boolean(),
  }),
  guard: z.object({ marginFloorBps: BpsSchema, trimmedOrdersToday: CountSchema }),
  settings: RewardSettingsSchema,
  heldCount: CountSchema,
  /**
   * Birthday gifts this month. They count inside the Cashback budget line (no budget key of their own); this shows
   * their cost on its own line. Defaults: a server from before the birthday gift sends nothing.
   */
  birthday: z.object({ givenCents: CentsSchema, count: CountSchema }).default({ givenCents: 0, count: 0 }),
  /** The newest night the nightly job ran (it alone pays birthday gifts); null before its first run. */
  nightlyLastOn: DayKeySchema.nullable().default(null),
});
export type OwnerSummaryResponse = z.infer<typeof OwnerSummaryResponseSchema>;

/** PATCH owner/settings */
export const OwnerSettingsRequestSchema = SettingsPatchSchema;
export const OwnerSettingsResponseSchema = z.object({ settings: RewardSettingsSchema });
export type OwnerSettingsResponse = z.infer<typeof OwnerSettingsResponseSchema>;

export const QueueStatusSchema = z.enum(['held', 'approved', 'blocked']);
export type QueueStatus = z.infer<typeof QueueStatusSchema>;

export const OwnerQueueItemSchema = z.object({
  id: IdSchema,
  kind: z.enum(['referral', 'welcome']),
  /** The inviter's name on a referral ("Ayesha"); null on a welcome. */
  name: z.string().max(80).nullable(),
  /** "0333 ••• 1029" */
  phoneMasked: z.string().max(20),
  /** "Same phone and Wi-Fi, 3 minutes apart" */
  detail: z.string().max(200),
  /** "Holding Rs 400" */
  holdingCents: CentsSchema,
  status: QueueStatusSchema,
  createdAt: IsoDateTimeSchema,
});
export type OwnerQueueItem = z.infer<typeof OwnerQueueItemSchema>;

/** GET owner/queue: newest first, held and recently decided items. */
export const OwnerQueueResponseSchema = z.object({ items: z.array(OwnerQueueItemSchema) });
export type OwnerQueueResponse = z.infer<typeof OwnerQueueResponseSchema>;

/** POST owner/queue/:id */
export const OWNER_ACTIONS = ['approve', 'block', 'undo'] as const;
export type OwnerAction = (typeof OWNER_ACTIONS)[number];
export const OwnerActRequestSchema = z.strictObject({ action: z.enum(OWNER_ACTIONS) });
export type OwnerActRequest = z.infer<typeof OwnerActRequestSchema>;

export const OwnerActResponseSchema = z.object({ item: OwnerQueueItemSchema });
export type OwnerActResponse = z.infer<typeof OwnerActResponseSchema>;
