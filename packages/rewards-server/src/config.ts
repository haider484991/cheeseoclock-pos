// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { PK_MOBILE_E164, SIGN_IN_CODE_VALID_MINUTES } from '@cheeseoclock/rewards-shared';

/**
 * What the Worker passes in from its environment. Nothing here is a reward rate: those live in rw_settings.
 * Phone numbers and the owner allowlist are configuration, never code.
 */
export interface ServerConfig {
  /**
   * Keys the HMACs of codes, phones, devices, networks and addresses, and derives session tokens. 32+ characters.
   * Its own Worker secret (REWARDS_HASH_SECRET: 32+ random bytes, never reused, never committed, never rotated:
   * rotating it signs everyone out and breaks the one-welcome-per-phone/device/address links).
   */
  hashSecret: string;
  /**
   * Verified phones (E.164) whose new app sessions get the owner role. EMPTY in production (valid): the owner works in
   * the website's dashboard (launch decision D8), so no app session ever has owner rights there.
   */
  ownerPhones: readonly string[];
  /**
   * Play review phones (E.164; from an env secret, launch decision D7 / map A16). auth/start for one of them verifies
   * at once (the app's normal poll signs in, no WhatsApp message needed). Such an account is staff (earns nothing) and
   * placeOrder refuses it before anything is written, so a review order never reaches the till. Never an owner phone.
   */
  reviewPhones: readonly string[];

  /** The shop's WhatsApp line in wa.me form ("923009367865"): sign-in messages go there. */
  shopWhatsApp: string;
  /**
   * "https://www.cheeseoclock.net/r/" (launch decision D9: the www host, so Android App Links verify without the apex's
   * redirect). The site serves /r/<code> there.
   */
  referralBase: string;
  branchId: string;
  /** The kitchen's estimate shown on Track. OWNER-CHECK: 28 minutes, as on the canvas. */
  etaMinutes: number;
  /** The `name` the till sees on app orders when the customer has none on file. */
  fallbackCustomerName: string;
  /**
   * SMS sign-in is offered (launch decision D7: off, WhatsApp sign-in only; there is no paid SMS gateway). While off
   * (or while the wired SmsProvider cannot send, e.g. NullSmsProvider), auth/sms/* answer 503 'unavailable' before
   * touching any quota, and GET config tells the app to hide it.
   */
  smsSignIn: boolean;
  /**
   * Spin & Win may be switched on (launch decision D4). The owner accepted it on 8 Dec 2026 without a lawyer's opinion,
   * and the live Worker sets REWARDS_SPIN_CLEARED=true; whether it needs an 18+ line, and in what words, is still open
   * for the owner. While false (the default, so a new Worker fails closed), a settings change that turns spinEnabled on
   * (website admin or app owner) is refused with 'forbidden'; switching it off always works.
   */
  spinCleared: boolean;
}

export const DEFAULT_CONFIG: Omit<ServerConfig, 'hashSecret' | 'ownerPhones'> = {
  reviewPhones: [],
  shopWhatsApp: '923009367865',

  referralBase: 'https://www.cheeseoclock.net/r/',
  branchId: 'dha6',
  etaMinutes: 28,
  fallbackCustomerName: 'App customer',
  smsSignIn: false,
  spinCleared: false,
};

/**
 * The config from the Worker's environment: a 32+ character secret and the owner phones (E.164, empty in production),
 * over the defaults. Throws at start-up on anything malformed, so a typo never silently gives (or takes away) owner
 * access; the site answers the app API with 503 'unavailable' while it throws (the website keeps working).
 */
export function serverConfig(
  env: Pick<ServerConfig, 'hashSecret' | 'ownerPhones'> & Partial<Omit<ServerConfig, 'hashSecret' | 'ownerPhones'>>,
): ServerConfig {
  if (env.hashSecret.length < 32) throw new Error('hashSecret must be at least 32 characters');
  const bad = env.ownerPhones.filter((p) => !PK_MOBILE_E164.test(p));
  if (bad.length > 0) throw new Error(`Owner phones must be E.164 Pakistani mobiles (+923...): ${bad.length} are not`);
  const reviewPhones = [...(env.reviewPhones ?? [])];
  const badReview = reviewPhones.filter((p) => !PK_MOBILE_E164.test(p));
  if (badReview.length > 0) throw new Error(`Review phones must be E.164 Pakistani mobiles (+923...): ${badReview.length} are not`);
  if (reviewPhones.some((p) => env.ownerPhones.includes(p))) throw new Error('A review phone can never be an owner phone');
  const config: ServerConfig = { ...DEFAULT_CONFIG, ...env, ownerPhones: [...env.ownerPhones], reviewPhones };

  if (!/^92\d{10}$/.test(config.shopWhatsApp)) throw new Error('shopWhatsApp must be the wa.me form, 92 and 10 digits');
  if (!/^https:\/\/.+\/$/.test(config.referralBase)) throw new Error('referralBase must be an https URL ending in /');
  return config;
}

export const SIGN_IN = {
  codeValidMinutes: SIGN_IN_CODE_VALID_MINUTES,
  /** The app polls auth/check; a verified challenge hands out its token for this long after the message arrived. */
  tokenPickupMinutes: 10,
  sessionDays: 90,
  smsMaxAttempts: 5,
} as const;

/** Rate limits: at most `max` events per key in `minutes`. Fixed technical limits, not reward rules. */
export const LIMITS = {
  startPerPhone: { max: 5, minutes: 15 },
  startPerDevice: { max: 10, minutes: 60 },
  startPerNetwork: { max: 30, minutes: 15 },
  smsPerPhone: { max: 3, minutes: 24 * 60 },
  smsPerDevice: { max: 3, minutes: 24 * 60 },
  smsPerNetwork: { max: 5, minutes: 24 * 60 },
  /** The SMS free tier: 10 codes a Karachi day, shop-wide. */
  smsShopPerDay: 10,
  /** Wrong "CHEESE nnnn" messages from one WhatsApp number. */
  wrongCodePerPhone: { max: 5, minutes: 15 },
  /** The shop's own order flood limits (rate-limit.ts): per phone and site-wide in 15 minutes. */
  ordersPerPhone: { max: 3, minutes: 15 },
  ordersSiteWide: { max: 40, minutes: 15 },
} as const;

