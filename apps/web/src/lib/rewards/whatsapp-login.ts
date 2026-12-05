import {
  HandlerError,
  handleInboundAppLogin,
  isAppLoginText,
  type InboundDeps,
  type InboundLoginResult,
} from '@cheeseoclock/rewards-server';
import { rewardsConfig, rewardsDb } from './context';

/**
 * The rewards app's WhatsApp sign-in (map s08, "reverse OTP"): the app asks the customer to send "CHEESE 4821" to the
 * shop's WhatsApp, and that message, from their own number, proves the number. The webhook
 * (app/api/whatsapp/webhook/route.ts) asks this FIRST for every inbound message.
 *
 * A code-shaped text to the shop's own number that is sign-in traffic (its number started a WhatsApp sign-in in the app
 * lately: verified, a repeat, a wrong code, or rate limited) is swallowed: it never reaches the inbox (recordInbound),
 * the ordering bot or the day's auto-reply, and nothing is sent back (replies past 1,000 a month cost money). Any other
 * message, a "cheese 1500" from a customer who started no sign-in, a message too old to be a live code, and every
 * message while the rewards app is not set up (no secret, no migration) goes on as before. Only the outcome is logged,
 * never the phone or the code.
 */

/**
 * Meta retries a webhook for days; a code older than this is not a live sign-in (the app's code is long gone). It
 * matches the webhook's own answer window (ANSWER_WITHIN_MS, 15 minutes): a late repeat of a code that signed in is
 * swallowed as a repeat, never answered by the bot or the auto-reply.
 */
export const APP_LOGIN_MAX_AGE_MS = 15 * 60_000;

/** The slice of an inbound WhatsApp message this needs (lib/whatsapp-webhook WaCall inbound). */
export interface AppLoginMessage {
  phoneNumberId: string;
  waId: string;
  profileName: string | null;
  kind: string;
  at: Date;
  text: string | null;
}

export interface AppLoginDeps {
  /** The shop's WhatsApp number id (default: WHATSAPP_PHONE_NUMBER_ID). */
  shopPhoneNumberId?: string | null;
  now?: () => Date;
  /** The rewards server's check (default: handleInboundAppLogin over rewardsDb() and rewardsConfig()). */
  verify?: (deps: InboundDeps, fromPhone: string, text: string, now: Date, profileName: string | null) => Promise<InboundLoginResult>;
  inbound?: () => InboundDeps;
}

/** A text that is a sign-in code, sent to the shop's own WhatsApp number. Never throws. */
function isCodeForShop(m: AppLoginMessage, shopPhoneNumberId: string | null | undefined): m is AppLoginMessage & { text: string } {
  try {
    if (m.kind !== 'text' || typeof m.text !== 'string' || !isAppLoginText(m.text)) return false;
    const shop = shopPhoneNumberId?.trim();
    return !!shop && m.phoneNumberId === shop;
  } catch {
    return false;
  }
}

/** The outcomes that mean the customer is signing in to the app: the message is theirs to the app, not to the shop. */
const SIGN_IN_TRAFFIC: ReadonlySet<string> = new Set(['verified', 'duplicate', 'no_match', 'rate_limited']);

/**
 * True when the message was app sign-in traffic and has been dealt with: the webhook goes on to its next message
 * (`if (await appLoginMessage(m)) continue;`). False for every other message. Never throws.
 */
export async function appLoginMessage(m: AppLoginMessage, deps: AppLoginDeps = {}): Promise<boolean> {
  const shopId = deps.shopPhoneNumberId !== undefined ? deps.shopPhoneNumberId : process.env['WHATSAPP_PHONE_NUMBER_ID'];
  if (!isCodeForShop(m, shopId)) return false;
  try {
    const now = deps.now?.() ?? new Date();
    if (now.getTime() - m.at.getTime() > APP_LOGIN_MAX_AGE_MS) {
      console.warn('rewards whatsapp sign-in: too old, handled as a message');
      return false;
    }
    const verify = deps.verify ?? handleInboundAppLogin;
    const inbound = deps.inbound ?? (() => ({ db: rewardsDb(), config: rewardsConfig() }));
    const result = await verify(inbound(), m.waId, m.text, now, m.profileName);
    console.warn(`rewards whatsapp sign-in: ${result.status}`);
    return SIGN_IN_TRAFFIC.has(result.status);
  } catch (e) {
    // The rewards app not set up (no secret, no migration: 'unavailable'), or the database: the shop sees the message.
    console.error('rewards whatsapp sign-in: failed', e instanceof HandlerError ? e.code : e instanceof Error ? e.name : 'error');
    return false;
  }
}
