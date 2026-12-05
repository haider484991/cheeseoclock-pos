// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import {
  addMinutes,
  AuthStartRequestSchema,
  MINUTE_MS,
  normalizePkMobile,
  SmsSendRequestSchema,
  SmsVerifyRequestSchema,
  startOfKarachiDay,
  type AuthCheckResponse,
  type AuthStartResponse,
  type SignOutResponse,
  type SmsSendResponse,
  type SmsVerifyResponse,
} from '@cheeseoclock/rewards-shared';

import { LIMITS, SIGN_IN, type ServerConfig } from '../config';
import type { EndpointInput, HandlerContext } from '../context';
import { keyedHash, randomDigits, randomToken, sameText } from '../crypto';
import { date, dateOrNull, int, text, textOrNull, type Db } from '../db';
import { fail } from '../errors';
import { requireSchema } from '../schema';

import { phoneHash, upsertVerifiedCustomer } from '../repo/customers';
import { countRecent, limitKey, networkLimitKey, recordEvent, takeOrRefuse } from '../repo/rate-limit';
import { challengeToken, createSession, deviceHash, networkHash, requireSession, revokeSession } from '../repo/sessions';
import { cleanName, isUuid, parseInput } from './util';

/** Rate-limit bucket of the shop-wide SMS free tier (keyed by branch). */
const SMS_SHOP_BUCKET = 'sms:shop';

/** "CHEESE 4821", as the customer's WhatsApp sends it (any case, any spacing). */
const WHATSAPP_CODE = /^\s*cheese\s*(\d{4})\s*$/i;

/**
 * True for a WhatsApp text that is an app sign-in code ("CHEESE 4821", any case, any spacing): the same test
 * handleInboundAppLogin uses. The shop's webhook checks it BEFORE its bot and auto-reply, and hands such a message to
 * handleInboundAppLogin with no reply at all (S10).
 */
export function isAppLoginText(text: string): boolean {
  return WHATSAPP_CODE.test(text);
}

/** A Play review phone (ServerConfig.reviewPhones): verifies by itself, is staff, can never order. */
export function isReviewPhone(config: ServerConfig, phone: string): boolean {
  return config.reviewPhones.includes(phone);
}

/** SMS sign-in is offered: the config says so AND the wired provider can send (D7: off at launch). */
export function smsSignInOn(ctx: Pick<HandlerContext, 'config' | 'sms'>): boolean {
  return ctx.config.smsSignIn && ctx.sms.available !== false;
}

/**
 * Signs a verified phone in: the customer (created on first sign-in) and a new session for the challenge's token.
 * A review phone's account is made staff (earns nothing).
 */
async function signIn(
  db: Db,
  config: ServerConfig,
  args: { challengeId: string; nonce: string; phone: string; name: string | null; deviceHash: string | null; ipHash: string | null; now: Date },
): Promise<string> {
  let customer = await upsertVerifiedCustomer(db, {
    phone: args.phone,
    phoneHash: await phoneHash(config.hashSecret, args.phone),
    name: args.name,
    now: args.now,
    branchId: config.branchId,
  });
  if (isReviewPhone(config, args.phone) && !customer.isStaff) {
    await db.query('UPDATE rw_customers SET is_staff = true WHERE id = $1', [customer.id]);
    customer = { ...customer, isStaff: true };
  }

  const token = await challengeToken(config.hashSecret, args.challengeId, args.nonce);
  const sessionId = await createSession(db, config, {
    token,
    customer,
    phone: args.phone,
    deviceHash: args.deviceHash,
    ipHash: args.ipHash,
    now: args.now,
  });
  await db.query(
    `UPDATE rw_login_challenges SET status = 'verified', verified_phone = $2, verified_at = $3, session_id = $4 WHERE id = $1`,
    [args.challengeId, args.phone, args.now, sessionId],
  );
  return token;
}

/**
 * POST auth/start: a "CHEESE 4821" code for the customer to send from their own WhatsApp. Valid 5 minutes.
 * A Play review phone (ServerConfig.reviewPhones) is verified at once: the app's normal auth/check poll signs it in.
 */

export async function authStart(ctx: HandlerContext, input: EndpointInput): Promise<AuthStartResponse> {
  const body = parseInput(AuthStartRequestSchema, input.body);
  const { config, now } = ctx;
  const device = await deviceHash(config, body.deviceId);
  const network = await networkHash(config, ctx.auth.ip);
  return ctx.db.tx(async (db) => {
    await takeOrRefuse(db, config.hashSecret, now, [
      { bucket: 'start:phone', key: body.phone, limit: LIMITS.startPerPhone },
      { bucket: 'start:device', key: body.deviceId ?? null, limit: LIMITS.startPerDevice },
      { bucket: 'start:network', key: networkLimitKey(ctx.auth.ip), limit: LIMITS.startPerNetwork },
    ]);
    const expiresAt = addMinutes(now, SIGN_IN.codeValidMinutes);
    // A code is unique among this phone's open challenges (index rw_login_challenges_open_code_uq), so a message from
    // the phone matches one sign-in only. Other phones' codes never matter: a message is matched by its sender's phone,
    // so nobody can use up the 10,000 codes to stop other people signing in.
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const digits = randomDigits(4);
      const codeHash = await keyedHash(config.hashSecret, 'wa-code', digits);
      const nonce = randomToken();
      const rows = await db.query<{ id: unknown }>(
        `INSERT INTO rw_login_challenges (channel, code_hash, phone, nonce, device_hash, ip_hash, created_at, expires_at)
         VALUES ('whatsapp', $1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (phone, code_hash) WHERE channel = 'whatsapp' AND status = 'pending' DO NOTHING RETURNING id`,
        [codeHash, body.phone, nonce, device, network, now, expiresAt],
      );
      if (rows.length === 0) continue;
      const challengeId = text(rows[0]?.id);
      if (isReviewPhone(config, body.phone)) {
        await signIn(db, config, { challengeId, nonce, phone: body.phone, name: null, deviceHash: device, ipHash: network, now });
      }
      const code = `CHEESE ${digits}`;
      return {
        challengeId,

        code,
        waLink: `https://wa.me/${config.shopWhatsApp}?text=${encodeURIComponent(code)}`,
        expiresAt: expiresAt.toISOString(),
      };
    }
    return fail('rate_limited', 'Sign-in is busy. Try again in a minute.');
  });
}

/**
 * GET auth/check/:id: the app polls while the customer sends the code. Once the message has arrived the session token
 * is handed out (derived again, never stored) for a few minutes; then the challenge counts as expired.
 */
export async function authCheck(ctx: HandlerContext, input: EndpointInput): Promise<AuthCheckResponse> {
  const id = input.params?.id;
  if (!isUuid(id)) fail('not_found', 'Start again');
  const rows = await ctx.db.query(
    `SELECT c.status, c.nonce, c.expires_at, c.verified_at, c.verified_phone, s.revoked_at
       FROM rw_login_challenges c LEFT JOIN rw_sessions s ON s.id = c.session_id
      WHERE c.id = $1 AND c.channel = 'whatsapp'`,
    [id],
  );
  const row = rows[0];
  if (!row) fail('not_found', 'Start again');
  if (row.status === 'verified') {
    const pickupEnds = addMinutes(date(row.verified_at), SIGN_IN.tokenPickupMinutes);
    if (ctx.now.getTime() >= pickupEnds.getTime() || dateOrNull(row.revoked_at) !== null) return { status: 'expired' };
    return {
      status: 'verified',
      token: await challengeToken(ctx.config.hashSecret, id, text(row.nonce)),
      phone: text(row.verified_phone),
    };
  }
  if (row.status === 'pending' && date(row.expires_at).getTime() > ctx.now.getTime()) return { status: 'pending' };
  return { status: 'expired' };
}

export interface InboundDeps {
  db: Db;
  config: ServerConfig;
}

export type InboundLoginResult =
  | { status: 'verified'; phone: string }
  /** Not a sign-in message: the webhook handles it as usual. */
  | { status: 'not_a_code' }
  /** A wrong or expired code from a number that has started a WhatsApp sign-in lately (counted against the number). */
  | { status: 'no_match' }
  /** The same code already signed this number in: a repeat delivery from Meta. Not counted as a wrong code. */
  | { status: 'duplicate' }
  /**
   * The number has started no WhatsApp sign-in lately, so this is not sign-in traffic (a customer who wrote
   * "cheese 1500"): the webhook handles it as an ordinary message. Not counted as a wrong code.
   */
  | { status: 'no_challenge' }
  | { status: 'rate_limited' };

/** How far back a number's WhatsApp sign-ins count as "lately" (a code lives 5 minutes, its token 10 more). */
const RECENT_SIGN_IN_MINUTES = 30;

/**
 * For the shop's WhatsApp webhook: a "CHEESE 4821" message signs in the phone that SENT it (the proof of the number)
 * on the open challenge with that code, and only a challenge started for that same number. A code sent from any other
 * number matches nothing, so nobody can sign their own account into someone else's app. Sends NO reply (replies past
 * 1,000 a month cost money). Wrong codes from one number are rate limited. `profileName` (the WhatsApp profile name)
 * fills an empty customer name. Throws HandlerError 'unavailable' before the migration has run: the webhook calls it
 * inside try/catch and still sends nothing for a code message.
 */

export async function handleInboundAppLogin(
  deps: InboundDeps,
  fromPhone: string,
  messageText: string,
  now: Date,
  profileName: string | null = null,
): Promise<InboundLoginResult> {
  const digits = WHATSAPP_CODE.exec(messageText)?.[1];
  if (digits === undefined) return { status: 'not_a_code' };
  const phone = normalizePkMobile(fromPhone);
  // Only Pakistani mobiles can sign in to the app, so any other sender started no sign-in: the shop gets the message.
  if (phone === null) return { status: 'no_challenge' };
  const { config } = deps;
  await requireSchema(deps.db);
  return deps.db.tx(async (db) => {

    const sender = await limitKey(config.hashSecret, 'wa-wrong', phone);
    const since = new Date(now.getTime() - LIMITS.wrongCodePerPhone.minutes * MINUTE_MS);
    if ((await countRecent(db, 'wa-wrong', sender, since)) >= LIMITS.wrongCodePerPhone.max) return { status: 'rate_limited' };
    const rows = await db.query(
      `SELECT id, nonce, device_hash, ip_hash FROM rw_login_challenges
        WHERE channel = 'whatsapp' AND status = 'pending' AND code_hash = $1 AND expires_at > $2 AND phone = $3
        ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
      [await keyedHash(config.hashSecret, 'wa-code', digits), now, phone],
    );
    const challenge = rows[0];
    if (!challenge) {
      const recentSince = new Date(now.getTime() - RECENT_SIGN_IN_MINUTES * MINUTE_MS);
      const recent = await db.query(
        `SELECT (status <> 'pending' AND code_hash = $3) AS same_code FROM rw_login_challenges
          WHERE channel = 'whatsapp' AND phone = $1 AND created_at > $2
          ORDER BY (status <> 'pending' AND code_hash = $3) DESC LIMIT 1`,
        [phone, recentSince, await keyedHash(config.hashSecret, 'wa-code', digits)],
      );
      const last = recent[0];
      if (!last) return { status: 'no_challenge' };
      if (last.same_code === true) return { status: 'duplicate' };
      await recordEvent(db, 'wa-wrong', sender, now);
      return { status: 'no_match' };
    }
    await signIn(db, config, {
      challengeId: text(challenge.id),
      nonce: text(challenge.nonce),
      phone,
      name: cleanName(profileName),
      deviceHash: textOrNull(challenge.device_hash),
      ipHash: textOrNull(challenge.ip_hash),
      now,
    });
    return { status: 'verified', phone };
  });
}

/**
 * POST auth/sms/send: the SMS backup. 10 codes a Karachi day shop-wide (the free tier), and per phone, device, IP.
 * The shop-wide count is kept as rate-limit events (pruned after two days), not as challenge rows, so deleting an
 * account (which removes its challenges) never gives the day's codes back.
 */
export async function authSmsSend(ctx: HandlerContext, input: EndpointInput): Promise<SmsSendResponse> {
  // Off (D7): refused before the body is read or any quota is touched.
  if (!smsSignInOn(ctx)) fail('unavailable', 'Sign in with WhatsApp.');

  const body = parseInput(SmsSendRequestSchema, input.body);
  const { config, now } = ctx;
  const challengeId = crypto.randomUUID();
  const digits = randomDigits(6);
  const expiresAt = addMinutes(now, SIGN_IN.codeValidMinutes);
  const device = await deviceHash(config, body.deviceId);
  const network = await networkHash(config, ctx.auth.ip);
  await ctx.db.tx(async (db) => {
    // One at a time, so two requests can never both take the day's last code.
    await db.query("SELECT pg_advisory_xact_lock(hashtext('rw_sms_codes'))");
    const shop = await limitKey(config.hashSecret, SMS_SHOP_BUCKET, config.branchId);
    if ((await countRecent(db, SMS_SHOP_BUCKET, shop, startOfKarachiDay(now), true)) >= LIMITS.smsShopPerDay) {
      fail('rate_limited', 'Text codes are used up for today. Sign in with WhatsApp.');
    }
    await takeOrRefuse(db, config.hashSecret, now, [
      { bucket: 'sms:phone', key: body.phone, limit: LIMITS.smsPerPhone },
      { bucket: 'sms:device', key: body.deviceId ?? null, limit: LIMITS.smsPerDevice },
      { bucket: 'sms:network', key: networkLimitKey(ctx.auth.ip), limit: LIMITS.smsPerNetwork },
    ]);
    await recordEvent(db, SMS_SHOP_BUCKET, shop, now);
    await db.query(
      `INSERT INTO rw_login_challenges (id, channel, code_hash, phone, nonce, device_hash, ip_hash, created_at, expires_at)
       VALUES ($1, 'sms', $2, $3, $4, $5, $6, $7, $8)`,
      [challengeId, await keyedHash(config.hashSecret, 'sms', `${challengeId}:${digits}`), body.phone, randomToken(), device, network, now, expiresAt],
    );
  });
  const delivered = await ctx.sms.send(
    body.phone,
    `Cheese O'Clock code: ${digits}. It ends in ${SIGN_IN.codeValidMinutes} minutes. Never share it.`,
  );
  if (!delivered) fail('internal', 'The text could not be sent. Sign in with WhatsApp.');
  return { challengeId, expiresAt: expiresAt.toISOString() };
}

/** POST auth/sms/verify: 5 tries per code, then it ends. */
export async function authSmsVerify(ctx: HandlerContext, input: EndpointInput): Promise<SmsVerifyResponse> {
  if (!smsSignInOn(ctx)) fail('unavailable', 'Sign in with WhatsApp.');

  const body = parseInput(SmsVerifyRequestSchema, input.body);
  if (!isUuid(body.challengeId)) fail('not_found', 'Ask for a new code');
  const { config, now } = ctx;
  const network = await networkHash(config, ctx.auth.ip);
  const result = await ctx.db.tx(async (db) => {
    const rows = await db.query(
      `SELECT id, code_hash, phone, nonce, status, attempts, expires_at, device_hash
         FROM rw_login_challenges WHERE id = $1 AND channel = 'sms' FOR UPDATE`,
      [body.challengeId],
    );
    const row = rows[0];
    if (!row) fail('not_found', 'Ask for a new code');
    const attempts = int(row.attempts);
    if (row.status !== 'pending' || date(row.expires_at).getTime() <= now.getTime() || attempts >= SIGN_IN.smsMaxAttempts) {
      fail('challenge_expired', 'This code has ended. Ask for a new one.');
    }
    const given = await keyedHash(config.hashSecret, 'sms', `${body.challengeId}:${body.code}`);
    if (!sameText(text(row.code_hash), given)) {
      // Kept even though the request fails: the count is what stops guessing.
      const tries = attempts + 1;
      await db.query(
        `UPDATE rw_login_challenges SET attempts = $2::int,
                status = CASE WHEN $2::int >= $3::int THEN 'expired' ELSE status END
          WHERE id = $1`,
        [body.challengeId, tries, SIGN_IN.smsMaxAttempts],
      );
      return { ok: false as const, last: tries >= SIGN_IN.smsMaxAttempts };
    }
    const phone = text(row.phone);
    const token = await signIn(db, config, {
      challengeId: body.challengeId,
      nonce: text(row.nonce),
      phone,
      name: null,
      deviceHash: textOrNull(row.device_hash),
      ipHash: network,
      now,
    });
    return { ok: true as const, token, phone };
  });
  if (!result.ok) {
    if (result.last) fail('challenge_expired', 'Too many wrong codes. Ask for a new one.');
    fail('wrong_code', 'That code is not right. Check the text and try again.');
  }
  return { token: result.token, phone: result.phone };
}

/** POST auth/sign-out: this session only. */
export async function authSignOut(ctx: HandlerContext): Promise<SignOutResponse> {
  const session = await requireSession(ctx);
  await revokeSession(ctx.db, session.id, ctx.now);
  return { signedOut: true };
}
