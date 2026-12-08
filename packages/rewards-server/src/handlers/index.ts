// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { ENDPOINTS, type ApiErrorBody, type EndpointName, type EndpointResponse } from '@cheeseoclock/rewards-shared';

import type { EndpointInput, HandlerContext, ServerLogEvent } from '../context';
import { HandlerError, safeError, toErrorResponse } from '../errors';
import { gatedDb, REQUIRED_SCHEMA_VERSION } from '../schema';

import { deleteAddress, deleteMe, me, saveAddress, updateProfile } from './account';
import { authCheck, authSignOut, authSmsSend, authSmsVerify, authStart } from './auth';
import { placeOrder, quote } from './checkout';
import { appConfig } from './config';
import { menu } from './menu';
import { order } from './order-view';
import { ownerAct, ownerPatchSettings, ownerQueue, ownerSummary } from './owner';
import { quizAnswer, quizNext, quizStart, quizToday } from './quiz';
import { referral, referralClaim } from './referral';
import { spin, spinExtra, spinToday } from './spin';
import { walletHistory } from './wallet';

export type Handler<N extends EndpointName> = (ctx: HandlerContext, input: EndpointInput) => Promise<EndpointResponse<N>>;

/** One handler per contract endpoint (shared ENDPOINTS: method, path, auth, idempotency, schemas). */
export const HANDLERS: { [N in EndpointName]: Handler<N> } = {
  appConfig,
  authStart,
  authCheck,
  authSmsSend,
  authSmsVerify,
  authSignOut,
  deleteMe,
  me,
  updateProfile,
  saveAddress,
  deleteAddress,
  menu,
  quote,
  placeOrder,
  order,
  walletHistory,
  referral,
  referralClaim,
  spinToday,
  spin,
  spinExtra,
  quizToday,
  quizStart,
  quizAnswer,
  quizNext,
  ownerSummary,
  ownerPatchSettings,
  ownerQueue,
  ownerAct,
};

export type EndpointResult<N extends EndpointName> =
  | { status: 200; body: { ok: true; data: EndpointResponse<N> } }
  | { status: number; body: ApiErrorBody };

/** Calls the site's logger; a logger that throws never changes the answer. */
function report(ctx: HandlerContext, event: ServerLogEvent): void {
  try {
    ctx.log?.(event);
  } catch {
    // The log is best effort.
  }
}

/**
 * Runs an endpoint and answers with the contract's envelope and an HTTP status. The answer is checked against the
 * endpoint's response schema (unknown fields dropped): a handler can never send what the contract does not allow.
 * The first database use waits for the schema check (503 'unavailable' until the migration has run). Anything that is
 * not a planned refusal is reported to `ctx.log` (sanitized: never a phone, token or code) and answered as 'internal'.
 */
export async function handle<N extends EndpointName>(name: N, ctx: HandlerContext, input: EndpointInput = {}): Promise<EndpointResult<N>> {
  const db = gatedDb(ctx.db, (found) =>
    report(ctx, { kind: 'schema_unavailable', endpoint: name, found, required: REQUIRED_SCHEMA_VERSION }),
  );
  try {
    const data: unknown = await HANDLERS[name]({ ...ctx, db }, input);
    const checked = ENDPOINTS[name].response.safeParse(data);
    if (!checked.success) {
      report(ctx, {
        kind: 'response_invalid',
        endpoint: name,
        issues: checked.error.issues.slice(0, 5).map((i) => `${i.path.join('.')}: ${i.code}`),
      });
      return toErrorResponse(new HandlerError('internal', 'Something went wrong. Try again.'));
    }
    return { status: 200, body: { ok: true, data: checked.data as EndpointResponse<N> } };
  } catch (e) {
    if (!(e instanceof HandlerError)) report(ctx, { kind: 'unexpected_error', endpoint: name, error: safeError(e) });
    return toErrorResponse(e);
  }
}

