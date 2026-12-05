// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { z } from 'zod';
import { HttpsUrlSchema, IdSchema, IsoDateTimeSchema, PhoneSchema } from './common';

/** A sign-in code (WhatsApp or SMS) works this long. The server and the mock both use it. */
export const SIGN_IN_CODE_VALID_MINUTES = 5;

/** Optional device id (for one-welcome-per-device and rate limits). */
const DeviceIdSchema = z.string().min(1).max(128);

/** POST auth/start: a WhatsApp "reverse OTP" challenge. */
export const AuthStartRequestSchema = z.strictObject({ phone: PhoneSchema, deviceId: DeviceIdSchema.optional() });
export type AuthStartRequest = z.infer<typeof AuthStartRequestSchema>;

export const AuthStartResponseSchema = z.object({
  challengeId: IdSchema,
  /** "CHEESE 4821": the customer sends it from their own WhatsApp. */
  code: z.string().regex(/^CHEESE \d{4}$/),
  /** https://wa.me/<shop number>?text=CHEESE%204821 */
  waLink: HttpsUrlSchema,
  expiresAt: IsoDateTimeSchema,
});
export type AuthStartResponse = z.infer<typeof AuthStartResponseSchema>;

/** GET auth/check/:id */
export const AuthCheckResponseSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('pending') }),
  z.object({ status: z.literal('verified'), token: z.string().min(16).max(512), phone: PhoneSchema }),
  z.object({ status: z.literal('expired') }),
]);
export type AuthCheckResponse = z.infer<typeof AuthCheckResponseSchema>;

/** POST auth/sms/send: the SMS backup. */
export const SmsSendRequestSchema = z.strictObject({ phone: PhoneSchema, deviceId: DeviceIdSchema.optional() });
export type SmsSendRequest = z.infer<typeof SmsSendRequestSchema>;

export const SmsSendResponseSchema = z.object({ challengeId: IdSchema, expiresAt: IsoDateTimeSchema });
export type SmsSendResponse = z.infer<typeof SmsSendResponseSchema>;

/** POST auth/sms/verify */
export const SmsVerifyRequestSchema = z.strictObject({ challengeId: IdSchema, code: z.string().regex(/^\d{4,6}$/) });
export type SmsVerifyRequest = z.infer<typeof SmsVerifyRequestSchema>;

export const SmsVerifyResponseSchema = z.object({ token: z.string().min(16).max(512), phone: PhoneSchema });
export type SmsVerifyResponse = z.infer<typeof SmsVerifyResponseSchema>;

/** POST auth/sign-out */
export const SignOutResponseSchema = z.object({ signedOut: z.literal(true) });
export type SignOutResponse = z.infer<typeof SignOutResponseSchema>;

/** DELETE me: Apple requires in-app account deletion. */
export const DeleteMeResponseSchema = z.object({ deleted: z.literal(true) });
export type DeleteMeResponse = z.infer<typeof DeleteMeResponseSchema>;
