// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { z } from 'zod';
import { isValidBirthday } from '../engine/birthday';
import { CustomerNameSchema } from '../names';
import { LEVELS } from '../settings';
import { BpsSchema, CentsSchema, CountSchema, DayKeySchema, HttpsUrlSchema, IdSchema, ImageRefSchema, IsoDateTimeSchema, PhoneSchema } from './common';
import { StudySchema } from './quiz';
import { FlagsSchema, PublicRulesSchema } from './rules';

export const LevelSchema = z.enum(LEVELS);

export const SavedAddressSchema = z.object({
  id: IdSchema,
  /** "Home" */
  label: z.string().min(1).max(40),
  /** "House 12, Street 4, Phase 6" */
  line: z.string().min(1).max(200),
  /** The delivery zone's name, as the shop lists it ("DHA Phase 6"). */
  area: z.string().max(80),
  /** The shop's delivery zone ("dha-6"): the server re-checks it at quote and order time. */
  zoneId: IdSchema,
  isDefault: z.boolean(),
});
export type SavedAddress = z.infer<typeof SavedAddressSchema>;

/** POST me/addresses: saves a delivery address (at most 10). The same address again answers with the saved one. */
export const SaveAddressRequestSchema = z.strictObject({
  /** "Home" */
  label: z.string().trim().min(1).max(40),
  /** "House 12, Street 4, Phase 6" */
  line: z.string().trim().min(5).max(200),
  /** One of the menu's `zones` ids. */
  zoneId: IdSchema,
  /** The first address is always the default. */
  isDefault: z.boolean().default(false),
});
export type SaveAddressRequest = z.input<typeof SaveAddressRequestSchema>;

export const SaveAddressResponseSchema = z.object({ address: SavedAddressSchema });
export type SaveAddressResponse = z.infer<typeof SaveAddressResponseSchema>;

/** DELETE me/addresses/:id */
export const DeleteAddressResponseSchema = z.object({ deleted: z.literal(true) });
export type DeleteAddressResponse = z.infer<typeof DeleteAddressResponseSchema>;

const BucketBalanceSchema = z.object({ availableCents: CentsSchema, pendingCents: CentsSchema });

export const WalletSummarySchema = z.object({
  availableCents: CentsSchema,
  pendingCents: CentsSchema,
  buckets: z.object({
    cashback: BucketBalanceSchema,
    welcome: BucketBalanceSchema,
    prize: BucketBalanceSchema,
    referral: BucketBalanceSchema,
  }),
  /** "Rs 100 of it ends on 31 Dec" */
  nextExpiry: z.object({ at: IsoDateTimeSchema, amountCents: CentsSchema }).nullable(),
});
export type WalletSummary = z.infer<typeof WalletSummarySchema>;

export const LevelInfoSchema = z.object({
  current: LevelSchema,
  /** The regular-food rate now (base rate when levels are off). */
  rateBps: BpsSchema,
  ordersInWindow: CountSchema,
  windowDays: CountSchema,
  next: z
    .object({ level: LevelSchema, rateBps: BpsSchema, threshold: CountSchema, ordersToGo: CountSchema })
    .nullable(),
});
export type LevelInfo = z.infer<typeof LevelInfoSchema>;

export const CartLineSchema = z.strictObject({
  itemId: IdSchema,
  qty: z.int().min(1).max(99),
  /** The chosen options' ids (ChoiceOption.id, the till's POS modifier ids), each once; [] for an item with none. */
  choices: z.array(IdSchema).max(30).default([]),
});
/** A cart line as the server reads it (`choices` always present). */
export type CartLine = z.infer<typeof CartLineSchema>;
/** A cart line as the app may send it (`choices` may be left out for an item with none). */
export type CartLineInput = z.input<typeof CartLineSchema>;

/** "The usual": the customer's most ordered basket. */
export const UsualSchema = z.object({
  lines: z.array(CartLineSchema).min(1),
  /** "Crown Crust, large fries, 1 litre drink" */
  summary: z.string().min(1).max(200),
  /** Photo of the main item (a bundled photo key), or null. */
  image: ImageRefSchema.nullable(),
  imageAlt: z.string().max(200),
});
export type Usual = z.infer<typeof UsualSchema>;

/**
 * "What do you do?": only counted on the owner's dashboard (adminProfessionCounts), never used to pick offers per
 * customer. OWNER-CHECK: choices (2026-12-08).
 */
export const PROFESSIONS = ['student', 'job', 'business', 'freelance', 'homemaker', 'other'] as const;
export const ProfessionSchema = z.enum(PROFESSIONS);
export type Profession = z.infer<typeof ProfessionSchema>;
/** The dashboard's work line: live, non-staff accounts per answer, plus those who never answered. */
export type ProfessionCounts = Record<Profession, number> & { notAnswered: number };

/** Day and month only, never a year. 29 Feb is allowed. */
export const BirthdaySchema = z
  .strictObject({ day: z.int().min(1).max(31), month: z.int().min(1).max(12) })
  .refine(isValidBirthday, { message: 'No such day in that month' });

/** The next gift's start date for the saved birthday, and whether a delivered order is still needed before it. */
export const BirthdayNextSchema = z.object({ on: DayKeySchema, needsOrder: z.boolean() });
export type BirthdayNext = z.infer<typeof BirthdayNextSchema>;

/** About you: the answers the customer gave, and the birthday gift's state. */
export const ProfileSchema = z.object({
  birthday: BirthdaySchema.nullable(),
  profession: ProfessionSchema.nullable(),
  /** Start date of the last birthday gift on this phone (the next is 365+ days later). */
  lastBirthdayGiftOn: DayKeySchema.nullable(),
  /** Null with no birthday or with the gift off. */
  birthdayNext: BirthdayNextSchema.nullable(),
  /** The first delivered app order (the 24 hours "What do you do?" may show in). */
  firstDeliveredAt: IsoDateTimeSchema.nullable(),
  /**
   * "What do you study?" (students only, docs/QUIZ-SPEC.md): picks the daily quiz's subjects. Null: not a student, or
   * not answered. Default keeps a new app working against an old server.
   */
  study: StudySchema.nullable().default(null),
});
export type Profile = z.infer<typeof ProfileSchema>;

/** A birthday gift the customer can still use (the newest, with something left). */
export const BirthdayGiftSchema = z.object({
  /** The window's start date: the app's "seen" key for the Happy birthday sheet (`bday.<startsOn>`). */
  startsOn: DayKeySchema,
  remainingCents: CentsSchema,
  /** 03:00 after the last night: screens show lastShopDayKey(expiresAt), never this date. */
  expiresAt: IsoDateTimeSchema,
});
export type BirthdayGift = z.infer<typeof BirthdayGiftSchema>;

/**
 * The app launch offer for this customer (launchEligibility, the same answer checkout gives). Show the "Welcome gift"
 * (MenuResponse.launchItems) only when `eligible`.
 */
export const LaunchOfferStateSchema = z.object({
  eligible: z.boolean(),
  /**
   * Why not, when not eligible (LAUNCH_BLOCK_REASONS: 'rewards_off', 'welcome_off', 'staff', 'welcome_taken',
   * 'ordered_before', 'order_open', 'phone_used', 'device_used', 'invite_only'); null when eligible. A plain string,
   * so a reason added later never breaks an app.
   */
  reason: z.string().max(40).nullable(),
  /** The offer's last day (Karachi, inclusive), or null: no end date. */
  endsOn: DayKeySchema.nullable(),
});
export type LaunchOfferState = z.infer<typeof LaunchOfferStateSchema>;

/** GET me */
export const MeResponseSchema = z.object({
  phone: PhoneSchema,
  name: z.string().max(80).nullable(),
  isOwner: z.boolean(),
  flags: FlagsSchema,
  rules: PublicRulesSchema,
  wallet: WalletSummarySchema,
  level: LevelInfoSchema,
  referral: z.object({ code: z.string().min(1).max(32), link: HttpsUrlSchema }),
  addresses: z.array(SavedAddressSchema),
  usual: UsualSchema.nullable(),
  // Defaults keep a new app working against an old server (null = that server has no PATCH me: no questions asked);
  // an old app strips them.
  profile: ProfileSchema.nullable().default(null),
  birthdayGift: BirthdayGiftSchema.nullable().default(null),
  /** The app launch offer for this customer; null while it does not run (and from a server that predates it). */
  launchOffer: LaunchOfferStateSchema.nullable().default(null),
});
export type MeResponse = z.infer<typeof MeResponseSchema>;

/**
 * PATCH me: any of these; null removes. Strict: unknown fields refused. Setting or changing the birthday needs the
 * birthday gift on (`birthday_off` otherwise); the same date again changes nothing; removing always works.
 */
export const UpdateProfileRequestSchema = z
  .strictObject({
    name: CustomerNameSchema.optional(),
    birthday: BirthdaySchema.nullable().optional(),
    profession: ProfessionSchema.nullable().optional(),
    /**
     * Setting it also sets profession to 'student'. Setting profession to anything but 'student' (or null) removes it.
     * Sending both with a profession other than 'student' is refused.
     */
    study: StudySchema.nullable().optional(),
  })
  .refine((b) => !(b.study != null && b.profession != null && b.profession !== 'student'), {
    message: 'Only a student has a study track',
    path: ['study'],
  })
  .refine((b) => Object.values(b).some((v) => v !== undefined), { message: 'Nothing to change' });
/** What the app sends. */
export type UpdateProfileRequest = z.input<typeof UpdateProfileRequestSchema>;

export const UpdateProfileResponseSchema = z.object({ name: z.string().max(80).nullable(), profile: ProfileSchema });
export type UpdateProfileResponse = z.infer<typeof UpdateProfileResponseSchema>;
