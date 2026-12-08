// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { z } from 'zod';
import { FOOD_CLASSES } from '../settings';
import { CentsSchema, IdSchema, ImageRefSchema, IsoDateTimeSchema, SignedCentsSchema } from './common';
import { CartLineSchema } from './me';

export const FulfilmentSchema = z.enum(['delivery', 'pickup']);
export type Fulfilment = z.infer<typeof FulfilmentSchema>;

/** POST quote */
export const QuoteRequestSchema = z.strictObject({
  lines: z.array(CartLineSchema).min(1).max(50),
  fulfilment: FulfilmentSchema,
  /** A saved address id (it carries the delivery zone); null for pick-up. */
  addressId: IdSchema.nullable(),
  /** Ignored while spending is off (flags.spendEnabled false): nothing is taken off. */
  useCheeseCash: z.boolean(),
  /**
   * The customer's Instagram or Facebook name, for a Buy 1 Get 1 deal while the shop asks for it (the quote's
   * `socialHandleRequired`). Goes on the order's notes for the cashier.
   */
  socialHandle: z.string().trim().min(2).max(80).optional(),
});
export type QuoteRequest = z.infer<typeof QuoteRequestSchema>;
/** What a client sends (a line's `choices` may be left out when the item has none). */
export type QuoteRequestInput = z.input<typeof QuoteRequestSchema>;

/** A chosen option on a priced line, as the till priced it. */
export const PricedChoiceSchema = z.object({
  id: IdSchema,
  name: z.string().min(1).max(120),
  priceDeltaCents: SignedCentsSchema,
});
export type PricedChoice = z.infer<typeof PricedChoiceSchema>;

export const PricedLineSchema = z.object({
  itemId: IdSchema,
  name: z.string().min(1).max(120),
  kind: z.enum(FOOD_CLASSES),
  qty: z.int().min(1),
  /** The item's price with its choices, per item, at menu prices. */
  unitPriceCents: CentsSchema,
  /** unitPriceCents x qty, before the shop's offer. */
  lineTotalCents: CentsSchema,
  choices: z.array(PricedChoiceSchema),
  image: ImageRefSchema.nullable(),
});
export type PricedLine = z.infer<typeof PricedLineSchema>;

export const QuoteResponseSchema = z.object({
  lines: z.array(PricedLineSchema),
  /** The food at menu prices with choices (the lines added up). */
  foodSubtotalCents: CentsSchema,
  /** The shop's own offer on this order (its pick-up or delivery %), exactly as the website prices it. */
  shopDiscountCents: CentsSchema,
  /** The tax the shop adds (tax already inside a deal's price is not added again). */
  taxCents: CentsSchema,
  /** Regular food + Value Deals after the shop's offer, before tax (what spending rules count). */
  eligibleFoodCents: CentsSchema,
  /** The zone's delivery charge (0 for pick-up). Never reduced by Cheese Cash. */
  deliveryFeeCents: CentsSchema,
  /** "You have Rs 680" */
  creditAvailableCents: CentsSchema,
  /** What this order can take (Rs 1,000+ of food, at most 20% of it). */
  creditUsableCents: CentsSchema,
  /** "Rs 580 off this order" (0 when the switch is off, and always 0 while spending is off). */
  creditAppliedCents: CentsSchema,
  /** "Add Rs 420 more food to use it" (0 = nothing to say). */
  creditShortfallCents: CentsSchema,
  welcomeAvailableCents: CentsSchema,
  welcomeUsableCents: CentsSchema,
  /** "Add Rs 100 to use all Rs 250" (0 = all usable; null = cannot be used on this order). */
  welcomeShortfallCents: CentsSchema.nullable(),
  /** foodSubtotal - shopDiscount + tax + delivery - creditApplied: the shop's own total less any Cheese Cash. */
  totalCents: CentsSchema,
  /** "This order earns you Rs 139 Cheese Cash" (on the food after the shop's offer, before tax, without delivery). */
  earnPreviewCents: CentsSchema,
  /** The owner's master switch is off: no earning, no spending. */
  rewardsPaused: z.boolean(),
  /** The cart has a Buy 1 Get 1 deal and the shop asks for the customer's Instagram or Facebook name. */
  socialHandleRequired: z.boolean(),
  /**
   * The launch item's price that comes back as Cheese Cash once the order is delivered (the welcome gift): "Rs 350
   * comes back as Cheese Cash after delivery". 0 without a launch item, and from a server that predates it.
   */
  launchCashbackCents: CentsSchema.default(0),
});
export type QuoteResponse = z.infer<typeof QuoteResponseSchema>;

/** POST orders (with an Idempotency-Key header). Cash on delivery only in phase 1. */
export const PlaceOrderRequestSchema = QuoteRequestSchema.extend({
  /** The total the customer saw; the server refuses with `price_changed` when it differs. */
  expectedTotalCents: CentsSchema,
  notes: z.string().max(300).optional(),
});
export type PlaceOrderRequest = z.infer<typeof PlaceOrderRequestSchema>;
/** What a client sends. */
export type PlaceOrderRequestInput = z.input<typeof PlaceOrderRequestSchema>;

/** The shop's own web_orders statuses. */
export const ORDER_STATUSES = ['new', 'accepted', 'preparing', 'ready', 'out_for_delivery', 'delivered', 'cancelled'] as const;
export const OrderStatusSchema = z.enum(ORDER_STATUSES);
export type OrderStatus = z.infer<typeof OrderStatusSchema>;

/** Track screen steps: delivery = received, in the oven, on the way, at your door; pick-up ends ready, picked up. */
export const TRACK_STAGE_KEYS = ['received', 'in_the_oven', 'on_the_way', 'at_your_door', 'ready', 'picked_up'] as const;
export const TrackStageSchema = z.object({
  key: z.enum(TRACK_STAGE_KEYS),
  state: z.enum(['done', 'current', 'todo']),
});
export type TrackStage = z.infer<typeof TrackStageSchema>;

export const OrderDetailSchema = z.object({
  id: IdSchema,
  /** The till's order number once imported. */
  number: z.string().max(20).nullable(),
  status: OrderStatusSchema,
  fulfilment: FulfilmentSchema,
  placedAt: IsoDateTimeSchema,
  /** "At your door by 9:52 PM" */
  etaAt: IsoDateTimeSchema.nullable(),
  /** Minutes left, worked out by the server when it answered (the ring). */
  etaMinutes: z.int().min(0).nullable(),
  stages: z.array(TrackStageSchema),
  /** "Crown Crust, large fries, 1 litre drink" */
  summary: z.string().min(1).max(200),
  image: ImageRefSchema.nullable(),
  lines: z.array(PricedLineSchema),
  /** The food at menu prices with choices. */
  foodSubtotalCents: CentsSchema,
  /** The shop's own offer on the order. */
  shopDiscountCents: CentsSchema,
  taxCents: CentsSchema,
  creditAppliedCents: CentsSchema,
  deliveryFeeCents: CentsSchema,
  totalCents: CentsSchema,
  paymentMethod: z.literal('cod'),
  /** Delivery address line; null for pick-up. */
  address: z.string().max(200).nullable(),
  /** "Rs 139 Cheese Cash coming / Yours when the order arrives" */
  rewards: z.object({
    cashbackCents: CentsSchema,
    status: z.enum(['pending', 'available', 'reversed', 'none']),
  }),
});
export type OrderDetail = z.infer<typeof OrderDetailSchema>;

export const PlaceOrderResponseSchema = z.object({ order: OrderDetailSchema });
export type PlaceOrderResponse = z.infer<typeof PlaceOrderResponseSchema>;

/** GET orders/:id */
export const OrderResponseSchema = z.object({ order: OrderDetailSchema });
export type OrderResponse = z.infer<typeof OrderResponseSchema>;
