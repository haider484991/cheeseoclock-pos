/**
 * The Cheese O'Clock Android app as the website's public pages name it (launch decisions D9 and D10): its Play
 * Store listing, the referral page's code check, the Android App Links file, and the call-only number the deletion
 * pages give.
 */

/** The app's Android package (app.json android.package). */
export const APP_PACKAGE = 'net.cheeseoclock.app';

/** The app's Google Play listing. */
export const PLAY_STORE_URL = `https://play.google.com/store/apps/details?id=${APP_PACKAGE}`;

/**
 * The shop's second number: CALL ONLY (owner, 30 Sep 2026: "it's call only"). A tel: link, never WhatsApp. It is
 * not in the shop's details block (that has the WhatsApp line), so the app's deletion pages name it here.
 */
export const CALL_ONLY_LINE = { display: '0331 2188295', tel: 'tel:+923312188295' } as const;

/**
 * A referral code from the address, by its format alone (never looked up: a lookup would let anyone test which
 * codes exist). The same format as the rewards tables' check and the app's own reader: 4-16 letters and digits
 * ("ALI250"), read in upper case. null when it is not one.
 */
export function referralCodeOf(raw: string | undefined | null): string | null {
  let text: string;
  try {
    text = decodeURIComponent(raw ?? '');
  } catch {
    return null;
  }
  const code = text.trim().toUpperCase();
  return /^[A-Z0-9]{4,16}$/.test(code) ? code : null;
}

/**
 * The Play listing with the code for the app's install referrer ("coc_ref=ALI250", encoded once as Play wants it);
 * the plain listing without a code.
 */
export function playStoreUrl(code: string | null): string {
  return code === null ? PLAY_STORE_URL : `${PLAY_STORE_URL}&referrer=${encodeURIComponent(`coc_ref=${code}`)}`;
}

/**
 * The SHA-256 fingerprints of the app's signing certificates from a comma-separated setting
 * (ANDROID_APP_CERT_SHA256), as Android wants them: upper-case hex pairs joined by colons. A bare 64-character hex
 * string is accepted too; anything else is left out. Empty or unset: none.
 */
export function certFingerprints(value: string | undefined): string[] {
  const out: string[] = [];
  for (const part of (value ?? '').split(',')) {
    const hex = part.trim().toUpperCase();
    if (/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(hex)) out.push(hex);
    else if (/^[0-9A-F]{64}$/.test(hex)) out.push(hex.match(/.{2}/g)!.join(':'));
  }
  return [...new Set(out)];
}

/** One Digital Asset Links statement: the app may open this site's links (Android App Links, D9). */
export interface AssetLinkStatement {
  relation: ['delegate_permission/common.handle_all_urls'];
  target: { namespace: 'android_app'; package_name: string; sha256_cert_fingerprints: string[] };
}

/**
 * /.well-known/assetlinks.json: one statement for the app with every fingerprint, or an empty list while none is
 * set (then Android verifies nothing, and the links open in the browser as before).
 */
export function assetLinks(value: string | undefined): AssetLinkStatement[] {
  const fingerprints = certFingerprints(value);
  if (fingerprints.length === 0) return [];
  return [
    {
      relation: ['delegate_permission/common.handle_all_urls'],
      target: { namespace: 'android_app', package_name: APP_PACKAGE, sha256_cert_fingerprints: fingerprints },
    },
  ];
}
