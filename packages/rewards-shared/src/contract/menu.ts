// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { z } from 'zod';
import { FOOD_CLASSES } from '../settings';
import { CentsSchema, IdSchema, ImageFitSchema, ImageRefSchema, SignedCentsSchema } from './common';
import { FlagsSchema, PublicRulesSchema } from './rules';

/** One option of a choice group, with the till's own id (it goes into the order as a POS modifier id). */
export const ChoiceOptionSchema = z.object({
  /** The till's posModifierId. */
  id: IdSchema,
  /** As the shop's website reads it ("Fajita Pizza", "Cola 345 ml"): never a drink brand. */
  name: z.string().min(1).max(120),
  /** Added to the item's price per item (may be 0; the till allows a negative one). */
  priceDeltaCents: SignedCentsSchema,
  /** Picked when the sheet opens (the till's default, or the first option of a one-of deal choice, as the website). */
  preset: z.boolean(),
});
export type ChoiceOption = z.infer<typeof ChoiceOptionSchema>;

/** One choice group of an item (the till's modifier group), in the order the website's choice sheet asks them. */
export const ChoiceGroupSchema = z.object({
  /** The till's posGroupId. */
  id: IdSchema,
  /** "Large pizza", "Choose your dip", "Choose up to 5 veggies", "Leave out" */
  name: z.string().min(1).max(120),
  /** Choices needed before the item can go in the cart (0 = optional). */
  min: z.int().min(0),
  /** Most choices allowed (1 = pick one). */
  max: z.int().min(1),
  options: z.array(ChoiceOptionSchema).min(1),
});
export type ChoiceGroup = z.infer<typeof ChoiceGroupSchema>;

/** A menu item as the app sees it. There is NO food cost here, ever. */
export const MenuItemSchema = z.object({
  /** The till's posItemId. */
  id: IdSchema,
  /** "Fries, large" */
  name: z.string().min(1).max(120),
  /** In a sentence: "large fries" ("Crown Crust, large fries, 1 litre drink"). */
  shortName: z.string().min(1).max(60),
  /** The till's price before choices (what the menu shows). */
  priceCents: CentsSchema,
  /** regular food, a Value Deal, Buy 1 Get 1, or a launch item (only ever in MenuResponse.launchItems). */
  kind: z.enum(FOOD_CLASSES),
  /** A photo bundled in the app (one of BUNDLED_PHOTO_KEYS), or null: then the app shows no photo. */
  image: ImageRefSchema.nullable(),
  imageAlt: z.string().max(200),
  imageFit: ImageFitSchema,
  hot: z.boolean(),
  /** False outside the item's hours (Buy 1 Get 1) or when sold out. */
  available: z.boolean(),
  /** The till marked it pick-up only: it can never be delivered. */
  pickupOnly: z.boolean(),
  /** The till's choice groups (empty = none). Required ones must be answered in the cart line's `choices`. */
  choiceGroups: z.array(ChoiceGroupSchema),
});
export type MenuItem = z.infer<typeof MenuItemSchema>;

export const MenuSectionSchema = z.object({
  /** "popular" | "pizza" | "burgers" | "deals" | "sides" */
  id: z.string().min(1).max(40),
  title: z.string().min(1).max(40),
  itemIds: z.array(IdSchema),
  /** Round tile photo on Home (null for Popular). */
  image: ImageRefSchema.nullable(),
  imageFit: ImageFitSchema,
});
export type MenuSection = z.infer<typeof MenuSectionSchema>;

/** A delivery area the shop serves, as its website's area picker lists them. */
export const DeliveryZoneSchema = z.object({
  /** "dha-6" (the shop's own zone id; a saved address carries it). */
  id: IdSchema,
  /** "DHA Phase 6" */
  name: z.string().min(1).max(80),
  /** "DHA", "Clifton" (for grouping the list); null when the shop set none. */
  group: z.string().max(40).nullable(),
  /** The zone's delivery charge. */
  feeCents: CentsSchema,
  /** The shop paused delivery here for now: show it, but it cannot take an order. */
  paused: z.boolean(),
});
export type DeliveryZone = z.infer<typeof DeliveryZoneSchema>;

/** GET menu: public, works before sign-in. */
export const MenuResponseSchema = z.object({
  sections: z.array(MenuSectionSchema),
  /** Every orderable item, including ones on no section (dips, drinks). Never a launch item: app builds that predate the launch offer must not see them. */
  items: z.array(MenuItemSchema),
  /**
   * The launch offer's items (kind 'launch', the till's "App Launch Deals"), only while the offer runs; else empty.
   * On no section: the app shows them as the "Welcome gift" only to a customer whose GET me `launchOffer.eligible`.
   * Empty from a server that predates them.
   */
  launchItems: z.array(MenuItemSchema).default([]),
  /** The shop's delivery areas, in its own order. */
  zones: z.array(DeliveryZoneSchema),
  /** The smallest delivery order (food at menu prices with choices, before offers, tax and delivery); 0 = none. */
  minDeliveryOrderCents: CentsSchema,
  /** The till is taking orders right now (its heartbeat is fresh). */
  shopOpen: z.boolean(),
  /** Pick-up orders are on right now. */
  pickupAvailable: z.boolean(),
  /** Delivery orders are on right now (open, and at least one zone not paused). */
  deliveryAvailable: z.boolean(),
  flags: FlagsSchema,
  rules: PublicRulesSchema,
});
export type MenuResponse = z.infer<typeof MenuResponseSchema>;
