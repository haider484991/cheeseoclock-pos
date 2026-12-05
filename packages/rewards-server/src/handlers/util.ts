// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { z } from 'zod';

import { fail } from '../errors';

/** A request body checked against the contract's schema; anything else is `bad_request`. */
export function parseInput<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) fail('bad_request', 'The request is not valid');
  return parsed.data;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string | undefined): value is string {
  return value !== undefined && UUID.test(value);
}

/** The `Idempotency-Key` header: required on orders and spins (a retry never pays or spins twice). */
export function requireIdempotencyKey(key: string | null | undefined): string {
  if (typeof key !== 'string' || !/^[A-Za-z0-9._:-]{8,128}$/.test(key)) fail('bad_request', 'An idempotency key is required');
  return key;
}

/** A number in [0, 1) from the platform's crypto source. */
export function cryptoRandom(): number {
  return (crypto.getRandomValues(new Uint32Array(1))[0] ?? 0) / 4_294_967_296;
}

/** A display name from WhatsApp or the app: trimmed, single-spaced, at most 80 characters, or null. */
export function cleanName(value: string | null | undefined): string | null {
  const name = (value ?? '').replace(/\s+/g, ' ').trim().slice(0, 80).trim();
  return name.length > 0 ? name : null;
}
