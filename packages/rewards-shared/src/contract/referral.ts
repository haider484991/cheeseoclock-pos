// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { z } from 'zod';
import { BpsSchema, CentsSchema, HttpsUrlSchema, IdSchema, IsoDateTimeSchema } from './common';

/**
 * no_order: claimed the link, no delivered order yet ("No order yet").
 * pending: first order delivered, the Rs 150 is on hold ("Yours on 6 Dec").
 * earning: inside the share window ("Earning 3% till 26 Feb").
 * ended: the share window is over. held / blocked: waiting for or refused by the owner.
 */
export const FriendStatusSchema = z.enum(['no_order', 'pending', 'earning', 'ended', 'held', 'blocked']);
export type FriendStatus = z.infer<typeof FriendStatusSchema>;

export const FriendSchema = z.object({
  id: IdSchema,
  name: z.string().min(1).max(80),
  status: FriendStatusSchema,
  /** All Cheese Cash this friend earned you (pending included). */
  earnedCents: CentsSchema,
  availableOn: IsoDateTimeSchema.nullable(),
  earningUntil: IsoDateTimeSchema.nullable(),
  shareBps: BpsSchema,
  /** The friend's claim on the link ends here if they have not ordered. */
  claimEndsAt: IsoDateTimeSchema.nullable(),
});
export type Friend = z.infer<typeof FriendSchema>;

/** POST referral/claim: a new customer joins through a friend's link (the code from the Play install referrer). */
export const ClaimReferralRequestSchema = z.strictObject({ code: z.string().trim().min(4).max(16) });
export type ClaimReferralRequest = z.infer<typeof ClaimReferralRequestSchema>;

export const ClaimReferralResponseSchema = z.object({
  /** The friend whose link it was (null when they have no name on file). */
  inviterName: z.string().max(80).nullable(),
  /** The claim lapses here if no order is delivered by then. */
  claimEndsAt: IsoDateTimeSchema,
});
export type ClaimReferralResponse = z.infer<typeof ClaimReferralResponseSchema>;

/** GET referral */
export const ReferralResponseSchema = z.object({
  code: z.string().min(1).max(32),
  /** https://www.cheeseoclock.net/r/ALI250 (D9: the www host) */
  link: HttpsUrlSchema,
  friends: z.array(FriendSchema),
  totals: z.object({
    earnedCents: CentsSchema,
    pendingCents: CentsSchema,
    monthEarnedCents: CentsSchema,
    monthCapCents: CentsSchema,
  }),
});
export type ReferralResponse = z.infer<typeof ReferralResponseSchema>;
