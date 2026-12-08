// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import type { ApiErrorBody, ApiErrorCode } from '@cheeseoclock/rewards-shared';
import { ZodError } from 'zod';

import type { SafeError } from './context';


/** HTTP status for each server error code (the Worker's route sets it). */
const STATUS: Partial<Record<ApiErrorCode, number>> = {
  bad_request: 400,
  wrong_code: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  shop_closed: 409,
  rewards_paused: 409,
  price_changed: 409,
  item_unavailable: 409,
  outside_zone: 400,
  zone_paused: 409,
  below_minimum: 409,
  bad_choice: 409,
  pickup_off: 409,
  social_required: 400,
  insufficient_credit: 409,
  spin_off: 409,
  spin_closed: 409,
  already_spun: 409,
  challenge_expired: 410,
  // Setting a birthday while the birthday gift is off: not a fault in the request, the gift is switched off.
  birthday_off: 403,
  // The daily quiz (docs/QUIZ-SPEC.md 1).
  quiz_off: 403,
  quiz_closed: 409,
  no_rounds_left: 409,
  wrong_question: 409,
  no_extra_spin: 409,
  rate_limited: 429,
  internal: 500,
  unavailable: 503,
};


/** A refusal the customer (or owner) can be told about: `{ ok: false, error: { code, message } }`. */
export class HandlerError extends Error {
  constructor(
    readonly code: ApiErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'HandlerError';
  }

  get status(): number {
    return STATUS[this.code] ?? 400;
  }
}

export function fail(code: ApiErrorCode, message: string): never {
  throw new HandlerError(code, message);
}

/**
 * Any thrown value as the contract's error body and an HTTP status. Unknown errors become `internal` with a plain
 * message (the details stay in the server log, never in the answer).
 */
export function toErrorResponse(e: unknown): { status: number; body: ApiErrorBody } {
  if (e instanceof HandlerError) return { status: e.status, body: { ok: false, error: { code: e.code, message: e.message } } };
  if (e instanceof ZodError) {
    return { status: 400, body: { ok: false, error: { code: 'bad_request', message: 'The request is not valid' } } };
  }
  return { status: 500, body: { ok: false, error: { code: 'internal', message: 'Something went wrong. Try again.' } } };
}

/** "The app is resting" for 503s: the rewards tables are missing, or the server is switched off by configuration. */
export const UNAVAILABLE_MESSAGE = 'The app is not available right now. Try again later.';

/**
 * Removes what must never reach a log: long digit runs (phone numbers, sign-in and SMS codes, order numbers),
 * "CHEESE 1234" codes, bearer tokens and other long url-safe strings, and Postgres' "Key (...)=(...)" details.
 */
function scrub(value: string): string {
  return value
    .replace(/cheese\s*\d{4}/gi, 'CHEESE ####')
    .replace(/\(([^()]*)\)=\(([^()]*)\)/g, '($1)=(…)')
    .replace(/[A-Za-z0-9_-]{32,}/g, '…')
    .replace(/\+?\d[\d\s-]{5,}\d/g, '#')
    .replace(/\b\d{4,}\b/g, '#')
    .slice(0, 500);
}

/**
 * Any thrown value as something safe to log: its name, its code (a Postgres SQLSTATE), its message and the top of its
 * stack, scrubbed of phones, codes and tokens. Never the error object itself (Postgres errors carry row values in
 * `detail`, request errors carry bodies).
 */
export function safeError(e: unknown): SafeError {
  if (e instanceof Error) {
    const code = (e as { code?: unknown }).code;
    return {
      name: e.name.slice(0, 80),
      code: typeof code === 'string' && code.length <= 16 ? code : null,
      message: scrub(e.message),
      stack: typeof e.stack === 'string' ? scrub(e.stack.split('\n').slice(1, 6).join('\n')) : null,
    };
  }
  return { name: typeof e, code: null, message: scrub(String(e)), stack: null };
}
