// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
/**
 * Money is integer paisa ("cents", Rs 1 = 100 cents). No floats ever hold money.
 * Rates are basis points (500 = 5%).
 */

export const CENTS_PER_RUPEE = 100;
export const BPS_WHOLE = 10_000;

function assertSafeInt(value: number, what: string): void {
  if (!Number.isSafeInteger(value)) throw new RangeError(`${what} must be a safe integer, got ${value}`);
}

/** Rs -> cents. Whole rupees only. */
export function rupees(amount: number): number {
  assertSafeInt(amount, 'rupees');
  const cents = amount * CENTS_PER_RUPEE;
  assertSafeInt(cents, 'cents');
  return cents;
}

/** Round DOWN to whole rupees (towards minus infinity). */
export function floorToRupee(cents: number): number {
  assertSafeInt(cents, 'cents');
  const rem = cents % CENTS_PER_RUPEE;
  return rem >= 0 ? cents - rem : cents - rem - CENTS_PER_RUPEE;
}

/** Round UP to whole rupees. */
export function ceilToRupee(cents: number): number {
  const floored = floorToRupee(cents);
  return floored === cents ? cents : floored + CENTS_PER_RUPEE;
}

/** `bps` of a non-negative amount, rounded down to the cent. Integer maths only. */
export function bpsOf(cents: number, bps: number): number {
  assertSafeInt(cents, 'cents');
  assertSafeInt(bps, 'bps');
  if (cents < 0 || bps < 0) throw new RangeError('bpsOf takes non-negative values');
  const product = cents * bps;
  assertSafeInt(product, 'cents x bps');
  return Math.floor(product / BPS_WHOLE);
}

/** A reward: `bps` of an amount, floored to whole rupees at the end. */
export function rewardOf(cents: number, bps: number): number {
  return floorToRupee(bpsOf(cents, bps));
}

/** part / whole in basis points, rounded down. 0 when whole is 0. */
export function ratioBps(part: number, whole: number): number {
  assertSafeInt(part, 'part');
  assertSafeInt(whole, 'whole');
  if (whole <= 0 || part <= 0) return 0;
  const product = part * BPS_WHOLE;
  assertSafeInt(product, 'part x 10000');
  return Math.floor(product / whole);
}

/** 27000 -> "27,000". Grouping done by hand: Hermes Intl may lack options. */
export function groupDigits(value: number): string {
  assertSafeInt(value, 'value');
  const digits = String(Math.abs(value));
  let out = '';
  for (let i = 0; i < digits.length; i += 1) {
    const fromEnd = digits.length - i;
    out += digits[i];
    if (fromEnd > 1 && fromEnd % 3 === 1) out += ',';
  }
  return value < 0 ? `-${out}` : out;
}

/** 252000 -> "Rs 2,520"; -15000 -> "-Rs 150". Whole rupees, paisa dropped. */
export function formatRs(cents: number): string {
  assertSafeInt(cents, 'cents');
  const whole = Math.trunc(Math.abs(cents) / CENTS_PER_RUPEE);
  const text = `Rs ${groupDigits(whole)}`;
  return cents < 0 && whole > 0 ? `-${text}` : text;
}

/** 720 -> "7.2%", 900 -> "9%", 1371 -> "13.7%" (one decimal, half up). */
export function formatBps(bps: number): string {
  assertSafeInt(bps, 'bps');
  const tenths = Math.round(Math.abs(bps) / 10);
  const whole = Math.floor(tenths / 10);
  const decimal = tenths % 10;
  const text = decimal === 0 ? `${whole}%` : `${whole}.${decimal}%`;
  return bps < 0 && tenths > 0 ? `-${text}` : text;
}
