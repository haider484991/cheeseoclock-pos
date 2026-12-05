// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { z } from 'zod';
import { LEVELS } from '../settings';
import { BpsSchema, CentsSchema, CountSchema, HttpsUrlSchema, IdSchema, ImageRefSchema, IsoDateTimeSchema, PhoneSchema } from './common';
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
});
export type MeResponse = z.infer<typeof MeResponseSchema>;
