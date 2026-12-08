// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
/**
 * The app <-> server contract. Base path `/api/app/v1`. Success: `{ ok: true, data }`; error: `{ ok: false, error }`.
 * Requests are strict (unknown fields refused); responses drop unknown fields.
 */
import type { z } from 'zod';
import { SettingsPatchSchema } from './settings';
import * as auth from './contract/auth';
import { AppConfigResponseSchema } from './contract/config';
import * as me from './contract/me';
import { MenuResponseSchema } from './contract/menu';
import * as orders from './contract/orders';
import * as owner from './contract/owner';
import * as referral from './contract/referral';
import * as quiz from './contract/quiz';
import { SpinExtraResponseSchema, SpinResponseSchema, SpinTodayResponseSchema } from './contract/spin';
import { WalletHistoryResponseSchema } from './contract/wallet';

export * from './contract/common';
export * from './contract/auth';
export * from './contract/config';
export * from './contract/rules';
export * from './contract/menu';
export * from './contract/me';
export * from './contract/orders';
export * from './contract/wallet';
export * from './contract/referral';
export * from './contract/spin';
export * from './contract/quiz';
export * from './contract/owner';

export type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';
/** none: public; customer: a signed-in session; owner: an owner session. */
export type EndpointAuth = 'none' | 'customer' | 'owner';

export interface EndpointDef {
  method: HttpMethod;
  /** Relative to API_BASE; `:id` is a path parameter. */
  path: string;
  auth: EndpointAuth;
  /** Needs an `Idempotency-Key` header: a retry never pays or spins twice. */
  idempotent: boolean;
  body: z.ZodType | null;
  response: z.ZodType;
}

export const ENDPOINTS = {
  appConfig: { method: 'GET', path: 'config', auth: 'none', idempotent: false, body: null, response: AppConfigResponseSchema },
  authStart: { method: 'POST', path: 'auth/start', auth: 'none', idempotent: false, body: auth.AuthStartRequestSchema, response: auth.AuthStartResponseSchema },
  authCheck: { method: 'GET', path: 'auth/check/:id', auth: 'none', idempotent: false, body: null, response: auth.AuthCheckResponseSchema },
  authSmsSend: { method: 'POST', path: 'auth/sms/send', auth: 'none', idempotent: false, body: auth.SmsSendRequestSchema, response: auth.SmsSendResponseSchema },
  authSmsVerify: { method: 'POST', path: 'auth/sms/verify', auth: 'none', idempotent: false, body: auth.SmsVerifyRequestSchema, response: auth.SmsVerifyResponseSchema },
  authSignOut: { method: 'POST', path: 'auth/sign-out', auth: 'customer', idempotent: false, body: null, response: auth.SignOutResponseSchema },
  deleteMe: { method: 'DELETE', path: 'me', auth: 'customer', idempotent: false, body: null, response: auth.DeleteMeResponseSchema },
  me: { method: 'GET', path: 'me', auth: 'customer', idempotent: false, body: null, response: me.MeResponseSchema },
  updateProfile: { method: 'PATCH', path: 'me', auth: 'customer', idempotent: false, body: me.UpdateProfileRequestSchema, response: me.UpdateProfileResponseSchema },
  saveAddress: { method: 'POST', path: 'me/addresses', auth: 'customer', idempotent: false, body: me.SaveAddressRequestSchema, response: me.SaveAddressResponseSchema },
  deleteAddress: { method: 'DELETE', path: 'me/addresses/:id', auth: 'customer', idempotent: false, body: null, response: me.DeleteAddressResponseSchema },
  menu: { method: 'GET', path: 'menu', auth: 'none', idempotent: false, body: null, response: MenuResponseSchema },
  quote: { method: 'POST', path: 'quote', auth: 'customer', idempotent: false, body: orders.QuoteRequestSchema, response: orders.QuoteResponseSchema },
  placeOrder: { method: 'POST', path: 'orders', auth: 'customer', idempotent: true, body: orders.PlaceOrderRequestSchema, response: orders.PlaceOrderResponseSchema },
  order: { method: 'GET', path: 'orders/:id', auth: 'customer', idempotent: false, body: null, response: orders.OrderResponseSchema },
  walletHistory: { method: 'GET', path: 'wallet/history', auth: 'customer', idempotent: false, body: null, response: WalletHistoryResponseSchema },
  referral: { method: 'GET', path: 'referral', auth: 'customer', idempotent: false, body: null, response: referral.ReferralResponseSchema },
  referralClaim: { method: 'POST', path: 'referral/claim', auth: 'customer', idempotent: false, body: referral.ClaimReferralRequestSchema, response: referral.ClaimReferralResponseSchema },
  spinToday: { method: 'GET', path: 'spin/today', auth: 'customer', idempotent: false, body: null, response: SpinTodayResponseSchema },
  spin: { method: 'POST', path: 'spin', auth: 'customer', idempotent: true, body: null, response: SpinResponseSchema },
  spinExtra: { method: 'POST', path: 'spin/extra', auth: 'customer', idempotent: true, body: null, response: SpinExtraResponseSchema },
  quizToday: { method: 'GET', path: 'quiz/today', auth: 'customer', idempotent: false, body: null, response: quiz.QuizTodayResponseSchema },
  quizStart: { method: 'POST', path: 'quiz/rounds', auth: 'customer', idempotent: true, body: quiz.StartQuizRequestSchema, response: quiz.StartQuizResponseSchema },
  quizAnswer: { method: 'POST', path: 'quiz/rounds/:id/answer', auth: 'customer', idempotent: false, body: quiz.QuizAnswerRequestSchema, response: quiz.QuizAnswerResponseSchema },
  quizNext: { method: 'POST', path: 'quiz/rounds/:id/next', auth: 'customer', idempotent: false, body: null, response: quiz.QuizNextResponseSchema },
  ownerSummary: { method: 'GET', path: 'owner/summary', auth: 'owner', idempotent: false, body: null, response: owner.OwnerSummaryResponseSchema },
  ownerPatchSettings: { method: 'PATCH', path: 'owner/settings', auth: 'owner', idempotent: false, body: SettingsPatchSchema, response: owner.OwnerSettingsResponseSchema },
  ownerQueue: { method: 'GET', path: 'owner/queue', auth: 'owner', idempotent: false, body: null, response: owner.OwnerQueueResponseSchema },
  ownerAct: { method: 'POST', path: 'owner/queue/:id', auth: 'owner', idempotent: false, body: owner.OwnerActRequestSchema, response: owner.OwnerActResponseSchema },
} as const satisfies Record<string, EndpointDef>;

export type EndpointName = keyof typeof ENDPOINTS;
/** The `data` an endpoint answers with. */
export type EndpointResponse<N extends EndpointName> = z.infer<(typeof ENDPOINTS)[N]['response']>;

/** "orders/:id" + { id: "abc" } -> "orders/abc" */
export function endpointPath(path: string, params: Readonly<Record<string, string>> = {}): string {
  return path.replace(/:([a-zA-Z]+)/g, (_, key: string) => {
    const value = params[key];
    if (value === undefined) throw new Error(`Missing path parameter ${key} for ${path}`);
    return encodeURIComponent(value);
  });
}
