// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { z } from 'zod';
import { PK_MOBILE_E164 } from '../phone';

export const API_BASE = '/api/app/v1';

export const CentsSchema = z.int().min(0);
export const SignedCentsSchema = z.int();
export const BpsSchema = z.int().min(0).max(10_000);
export const CountSchema = z.int().min(0);
export const IdSchema = z.string().min(1).max(64);
/** ISO 8601 with a zone ("2026-12-05T16:24:00.000Z"). */
export const IsoDateTimeSchema = z.iso.datetime({ offset: true });
export const DayKeySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const MonthKeySchema = z.string().regex(/^\d{4}-\d{2}$/);
/** A verified Pakistani mobile in E.164: "+923001234567". */
export const PhoneSchema = z.string().regex(PK_MOBILE_E164);
/**
 * An https link (wa.me sign-in link, referral link). A plain pattern rather than `z.url()`: on Android and iOS Zod's URL
 * check falls back to React Native's URL polyfill, which accepts any string.
 */
export const HttpsUrlSchema = z.string().max(2048).regex(/^https:\/\/[^\s/?#]+[^\s]*$/);
/** An image: a bundled photo key ("menu/crown-crust.jpg") or an https URL. */
export const ImageRefSchema = z.string().min(1).max(500);
export const ImageFitSchema = z.enum(['cover', 'contain']);

/** Error codes the server and the mock use. The client also makes `network`, `timeout` and `bad_response`. */
export const API_ERROR_CODES = [
  'bad_request',
  'unauthorized',
  'forbidden',
  'not_found',
  'conflict',
  'rate_limited',
  'shop_closed',
  'rewards_paused',
  'price_changed',
  'item_unavailable',
  /** The address is in no delivery zone the shop has. */
  'outside_zone',
  /** The shop has paused delivery to the address's zone. */
  'zone_paused',
  /** Delivery food under the shop's smallest delivery order. */
  'below_minimum',
  /** A line's choices break the till's rules (a required choice missing, too many, one not on the item). */
  'bad_choice',
  /** The shop is not taking pick-up orders right now. */
  'pickup_off',
  /** A Buy 1 Get 1 order needs the customer's Instagram or Facebook name. */
  'social_required',
  'insufficient_credit',
  'spin_off',
  'spin_closed',
  'already_spun',
  'challenge_expired',
  'wrong_code',
  /** Setting or changing a birthday while the birthday gift is off (HTTP 403). Removing one always works. */
  'birthday_off',
  /** The daily quiz is off for customers (HTTP 403). */
  'quiz_off',
  /** Outside quiz hours, the spin hours (HTTP 409). */
  'quiz_closed',
  /** Today's quiz tries are used (HTTP 409). */
  'no_rounds_left',
  /** The answer is not for the question on screen, or the round is finished (HTTP 409): read the round again. */
  'wrong_question',
  /** POST spin/extra with no extra spin left today (HTTP 409). */
  'no_extra_spin',
  'internal',
  /** The app's server is not ready (its tables are missing or older than the code): HTTP 503. Try again later. */
  'unavailable',

  'network',
  'timeout',
  'bad_response',
] as const;
export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

/** Every error response: `{ ok: false, error: { code, message } }`. Unknown codes are allowed through. */
export const ApiErrorSchema = z.object({
  ok: z.literal(false),
  error: z.object({ code: z.string().min(1).max(64), message: z.string().max(500) }),
});
export type ApiErrorBody = z.infer<typeof ApiErrorSchema>;

/** Every success response: `{ ok: true, data }`. */
export function okEnvelope<T extends z.ZodType>(data: T) {
  return z.object({ ok: z.literal(true), data });
}
