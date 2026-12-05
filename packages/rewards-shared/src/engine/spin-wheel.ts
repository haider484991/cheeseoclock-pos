// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import type { SliceOdds, SpinSlice } from './spin';

/**
 * How tonight's odds are drawn as a prize wheel. The wheel stays honest: every slice kind covers exactly its share of
 * the circle, so what the customer sees is the real chance. Where the odds allow, the wheel is cut into equal
 * segments (a prize at 5% gets one of twenty, the streak at 65% gets thirteen) and the prizes are spread around it, so
 * each segment can carry its reward. Odds that do not divide into 8-24 equal segments fall back to one arc per kind.
 */

/** One segment, in degrees clockwise from the pointer (top). `end` is exclusive. */
export interface WheelSegment {
  slice: SpinSlice;
  start: number;
  end: number;
}

const WHOLE = 10_000;
export const WHEEL_MIN_SEGMENTS = 8;
export const WHEEL_MAX_SEGMENTS = 24;
/** A wheel with only the streak slice still turns, so it is cut into this many streak segments. */
const SINGLE_KIND_SEGMENTS = 12;
/** Arcs in the fallback wheel go in this order, clockwise from the pointer, as on the Spin board. */
const FALLBACK_ORDER: readonly SpinSlice[] = ['streak', 'free_dip', 'off_150', 'free_fries'];

function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) [x, y] = [y, x % y];
  return x;
}

/** The odds that can land: a prize at 0% has no segment. */
function liveOdds(odds: readonly SliceOdds[]): SliceOdds[] {
  return odds.filter((o) => Number.isInteger(o.bps) && o.bps > 0);
}

/** How many equal segments each kind gets, or null when the odds need the fallback wheel. */
export function wheelSegmentCounts(odds: readonly SliceOdds[]): Map<SpinSlice, number> | null {
  const live = liveOdds(odds);
  if (live.length === 0) return null;
  const total = live.reduce((sum, o) => sum + o.bps, 0);
  if (total !== WHOLE) return null;
  if (live.length === 1) return new Map([[live[0]!.slice, SINGLE_KIND_SEGMENTS]]);
  const unit = live.reduce((g, o) => gcd(g, o.bps), 0);
  const base = WHOLE / unit;
  if (base > WHEEL_MAX_SEGMENTS) return null;
  const times = Math.ceil(WHEEL_MIN_SEGMENTS / base);
  if (base * times > WHEEL_MAX_SEGMENTS) return null;
  return new Map(live.map((o) => [o.slice, (o.bps / unit) * times]));
}

/** Larger count first; on a tie the streak, then the board's order. */
function byShare(a: [SpinSlice, number], b: [SpinSlice, number]): number {
  return b[1] - a[1] || FALLBACK_ORDER.indexOf(a[0]) - FALLBACK_ORDER.indexOf(b[0]);
}

/**
 * Lays the segments out as evenly as possible: the kind with the most segments (the streak) is the background, the
 * other kinds take evenly spaced places among it, and the same rule orders those kinds among themselves, so no two
 * segments of one prize sit side by side.
 */
function spread(counts: ReadonlyMap<SpinSlice, number>): SpinSlice[] {
  const kinds = [...counts.entries()].filter(([, n]) => n > 0).sort(byShare);
  if (kinds.length === 0) return [];
  const [filler, ...others] = kinds;
  const total = kinds.reduce((sum, [, n]) => sum + n, 0);
  const order: SpinSlice[] = Array.from({ length: total }, () => filler![0]);
  if (others.length === 0) return order;
  const placed = spread(new Map(others));
  placed.forEach((slice, i) => {
    order[Math.floor(((i + 0.5) * total) / placed.length)] = slice;
  });
  return order;
}

/** The wheel for tonight's odds: equal segments when the odds allow, else one arc per kind. Empty for no odds. */
export function wheelSegments(odds: readonly SliceOdds[]): WheelSegment[] {
  const counts = wheelSegmentCounts(odds);
  if (counts) {
    const order = spread(counts);
    const size = 360 / order.length;
    return order.map((slice, i) => ({ slice, start: i * size, end: (i + 1) * size }));
  }
  const live = liveOdds(odds);
  const total = live.reduce((sum, o) => sum + o.bps, 0);
  if (total === 0) return [];
  const segments: WheelSegment[] = [];
  let at = 0;
  for (const slice of FALLBACK_ORDER) {
    const bps = live.find((o) => o.slice === slice)?.bps ?? 0;
    if (bps === 0) continue;
    const end = at + (bps / total) * 360;
    segments.push({ slice, start: at, end });
    at = end;
  }
  return segments;
}

/** The share of the circle each kind covers, in basis points (for checks: it must equal the published odds). */
export function wheelShareBps(segments: readonly WheelSegment[]): Map<SpinSlice, number> {
  const share = new Map<SpinSlice, number>();
  for (const s of segments) share.set(s.slice, (share.get(s.slice) ?? 0) + ((s.end - s.start) / 360) * WHOLE);
  return share;
}
