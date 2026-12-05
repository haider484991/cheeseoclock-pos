// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
/**
 * The shop's own small rules the app server needs beside ShopPolicy, mirrored from the site's code (named on each) so
 * the app reads them the same way. Pure: no clock, no I/O.
 */
import type { ShopBuy1Get1Rules } from '../shop-policy';

/** Pakistan Standard Time is UTC+5 all year. shared-types buy-1-get-1 `karachiMinuteOfDay`. */
export function karachiMinuteOfDay(ms: number): number {
  const day = 24 * 60 * 60 * 1000;
  const local = (((ms + 5 * 60 * 60 * 1000) % day) + day) % day;
  return Math.floor(local / 60_000);
}

/** shared-types buy-1-get-1 `buy1Get1OpenAt`: on, and inside the hours (hours past midnight allowed). */
export function buy1Get1OpenAt(ms: number, rules: ShopBuy1Get1Rules): boolean {
  if (!rules.on) return false;
  const m = karachiMinuteOfDay(ms);
  return rules.opensMinute < rules.closesMinute ? m >= rules.opensMinute && m < rules.closesMinute : m >= rules.opensMinute || m < rules.closesMinute;
}

/** shared-types buy-1-get-1 `buy1Get1NoteLine`: what the notes lead with, so the cashier knows whose post to check. */
export function buy1Get1NoteLine(social: string | null): string {
  return social ? `Buy 1 Get 1: check the post by ${social}` : 'Buy 1 Get 1: ask to see the post';
}

/** lib/checkout-extras `SOCIAL_MAX`. */
const SOCIAL_MAX = 80;

/** lib/checkout-extras `cleanSocial`: no control characters or angle brackets, one space, 2-80 characters, else null. */
export function cleanSocial(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const text = raw.replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, SOCIAL_MAX).trim();
  return text.length >= 2 ? text : null;
}

/** lib/checkout-extras `ORDER_NOTES_MAX`: the till prefixes "[web] " and caps notes at 500. */
export const ORDER_NOTES_MAX = 490;

/**
 * An app order's notes, in the order lib/checkout-extras `composeNotes` builds a website order's: the source ("App
 * order", where the website writes "WhatsApp order"), the Buy 1 Get 1 line, the social handle when no deal, then the
 * customer's own words, which are what gives way to the cap. No call-first line: the phone is verified at sign-in.
 */
export function composeAppNotes(parts: { buy1Get1: boolean; social: string | null; notes: string | undefined }): string {
  const head = ['App order', parts.buy1Get1 ? buy1Get1NoteLine(parts.social) : null, parts.social && !parts.buy1Get1 ? `Social: ${parts.social}` : null]
    .filter((s): s is string => s !== null)
    .join('. ');
  const rest = parts.notes?.trim() ?? '';
  return (rest ? `${head}. ${rest}` : head).slice(0, ORDER_NOTES_MAX);
}
