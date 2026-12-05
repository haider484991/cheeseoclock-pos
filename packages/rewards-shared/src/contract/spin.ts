// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { z } from 'zod';
import { SPIN_DROPS, SPIN_PRIZE_KINDS } from '../settings';
import { BpsSchema, CentsSchema, CountSchema, DayKeySchema, IsoDateTimeSchema } from './common';

export const SpinSliceSchema = z.enum([...SPIN_PRIZE_KINDS, 'streak']);
export const SpinPrizeSchema = z.object({
  kind: z.enum([...SPIN_PRIZE_KINDS, 'streak_reward']),
  valueCents: CentsSchema,
  /** "Add it to any order by 1 AM tonight." */
  expiresAt: IsoDateTimeSchema,
});
export type SpinPrizeView = z.infer<typeof SpinPrizeSchema>;

export const StreakSchema = z.object({
  /** "You have 5." */
  count: CountSchema,
  /** "7 streak slices make Rs 150 off." */
  target: CountSchema,
  rewardCents: CentsSchema,
});

export const SpinResultSchema = z.object({
  landed: SpinSliceSchema,
  prize: SpinPrizeSchema.nullable(),
  /** Set when this spin completed the streak. */
  streakReward: SpinPrizeSchema.nullable(),
  streak: StreakSchema,
});
export type SpinResult = z.infer<typeof SpinResultSchema>;

/** GET spin/today */
export const SpinTodayResponseSchema = z.object({
  /** Spin & Win switched on by the owner. */
  enabled: z.boolean(),
  /** Inside spin hours (1 PM to 1 AM). */
  open: z.boolean(),
  spinDay: DayKeySchema.nullable(),
  drop: z.enum(SPIN_DROPS).nullable(),
  canSpin: z.boolean(),
  alreadySpun: z.boolean(),
  /** Published odds of tonight's wheel, adding up to 100%. */
  odds: z.array(z.object({ slice: SpinSliceSchema, bps: BpsSchema })),
  streak: StreakSchema,
  /** Today's spin, once spun. */
  lastResult: SpinResultSchema.nullable(),
  /** Next 1 PM opening while closed. */
  opensAt: IsoDateTimeSchema.nullable(),
});
export type SpinTodayResponse = z.infer<typeof SpinTodayResponseSchema>;

/** POST spin (with an Idempotency-Key header). */
export const SpinResponseSchema = SpinResultSchema;
export type SpinResponse = z.infer<typeof SpinResponseSchema>;
