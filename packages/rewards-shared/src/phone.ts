// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
/** Pakistani mobile numbers. Customers are keyed by verified phone in E.164: "+923001234567". */

export const PK_MOBILE_E164 = /^\+923\d{9}$/;

/** "0300 1234567", "300-1234567", "92 300 1234567", "+923001234567" -> "+923001234567"; anything else -> null. */
export function normalizePkMobile(input: string): string | null {
  const digits = input.replace(/[\s\-().]/g, '');
  let national: string | null = null;
  if (/^\+923\d{9}$/.test(digits)) national = digits.slice(3);
  else if (/^00923\d{9}$/.test(digits)) national = digits.slice(4);
  else if (/^923\d{9}$/.test(digits)) national = digits.slice(2);
  else if (/^03\d{9}$/.test(digits)) national = digits.slice(1);
  else if (/^3\d{9}$/.test(digits)) national = digits;
  return national === null ? null : `+92${national}`;
}

/** "+923331231029" -> "0333 ••• 1029" (the owner's queue never shows a whole number). */
export function maskPhone(e164: string): string {
  if (!PK_MOBILE_E164.test(e164)) return '•••';
  return `0${e164.slice(3, 6)} ••• ${e164.slice(-4)}`;
}

/** "+923001234567" -> "0300 1234567". */
export function formatPkMobile(e164: string): string {
  if (!PK_MOBILE_E164.test(e164)) return e164;
  return `0${e164.slice(3, 6)} ${e164.slice(6)}`;
}
