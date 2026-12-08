// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
/**
 * The Cheese Cash ledger: append-only rows, balances rebuilt from them.
 *
 * A "lot" is one piece of credit. It is created by an `earn_pending` or `grant` row (amount > 0, `lotId` null:
 * the row's own id is the lot). Every other row points at a lot with `lotId`:
 * - `release`  (amount 0): an `earn_pending` lot becomes spendable from `availableAt` (or the row's `createdAt`).
 * - `spend`, `lapse` (amount < 0): credit used on an order, or expired.
 * - `reversal`, `correction` (amount either sign): a cancel undoing an earn or giving a spend back; an owner fix.
 * So SUM(amountCents) of a lot's rows is what is left of it. A lot never counts below 0.
 */

import { dayKey } from '../time';
import type { LedgerBucket, LedgerKind, LedgerReason } from '../wallet-types';

export type { LedgerBucket, LedgerKind, LedgerReason } from '../wallet-types';
export { LEDGER_BUCKETS, LEDGER_KINDS, LEDGER_REASONS } from '../wallet-types';

export interface LedgerRefs {
  /** Why a lot exists. */
  reason?: LedgerReason;
  orderId?: string;
  friendId?: string;
  friendName?: string;
  spinId?: string;
  prizeKind?: string;
  /** The inviter's share rate on a friend's order, for the history line ("your 3%"). */
  shareBps?: number;
  /**
   * Birthday gifts: the start date ("YYYY-MM-DD") of the window it was paid for. The one-gift-in-365-days rule reads
   * it back from the ledger, so changing the saved birthday can never earn a second gift.
   */
  birthdayOn?: string;
  note?: string;
}

export interface LedgerEntry {
  id: string;
  kind: LedgerKind;
  bucket: LedgerBucket;
  amountCents: number;
  lotId: string | null;
  createdAt: Date;
  /** Lot rows and releases: spendable from here. Null = from `createdAt`. */
  availableAt: Date | null;
  /** Lot rows: fixed end date. Null on cashback and referral lots = the activity expiry (90 days after the last delivered order). */
  expiresAt: Date | null;
  refs: LedgerRefs;
}

/** A row before the database (or mock) gives it an id. */
export type NewLedgerEntry = Omit<LedgerEntry, 'id'>;

export type LotStatus = 'pending' | 'available' | 'expired' | 'used';

export interface LotState {
  lotId: string;
  bucket: LedgerBucket;
  createdAt: Date;
  originalCents: number;
  remainingCents: number;
  status: LotStatus;
  availableAt: Date;
  /** The date it ends, activity expiry applied. Null = no end known. */
  expiresAt: Date | null;
  refs: LedgerRefs;
}

export interface BucketBalance {
  availableCents: number;
  pendingCents: number;
}

export interface WalletBalances {
  availableCents: number;
  pendingCents: number;
  buckets: Record<LedgerBucket, BucketBalance>;
  /** The soonest end date of available credit, and how much ends that Karachi day. */
  nextExpiry: { at: Date; amountCents: number } | null;
  lots: LotState[];
}

export interface SpendDraw {
  lotId: string;
  bucket: LedgerBucket;
  amountCents: number;
}

export class InsufficientCreditError extends Error {
  readonly code = 'insufficient_credit' as const;
  constructor(
    readonly requestedCents: number,
    readonly availableCents: number,
  ) {
    super(`Asked for ${requestedCents} cents of Cheese Cash, only ${availableCents} available`);
    this.name = 'InsufficientCreditError';
  }
}

const LOT_KINDS: ReadonlySet<LedgerKind> = new Set<LedgerKind>(['earn_pending', 'grant']);
const ACTIVITY_BUCKETS: ReadonlySet<LedgerBucket> = new Set<LedgerBucket>(['cashback', 'referral']);

interface LotBuild {
  lot: LedgerEntry;
  delta: number;
  released: Date | null;
}

/** Every lot with what is left and its state at `now`. */
export function lotStates(
  entries: readonly LedgerEntry[],
  now: Date,
  activityExpiresAt: Date | null = null,
): LotState[] {
  const builds = new Map<string, LotBuild>();
  for (const e of entries) {
    if (LOT_KINDS.has(e.kind) && e.lotId === null) builds.set(e.id, { lot: e, delta: 0, released: null });
  }
  for (const e of entries) {
    if (e.lotId === null) continue;
    const build = builds.get(e.lotId);
    if (!build) continue; // a row for a lot we do not have: no effect on the balance
    if (e.kind === 'release') build.released = e.availableAt ?? e.createdAt;
    else build.delta += e.amountCents;
  }
  const out: LotState[] = [];
  for (const { lot, delta, released } of builds.values()) {
    const remaining = Math.max(0, lot.amountCents + delta);
    const awaitingRelease = lot.kind === 'earn_pending' && released === null;
    const availableAt = released ?? lot.availableAt ?? lot.createdAt;
    // OWNER-CHECK: cashback and referral credit ends 90 days after the latest delivered order, even credit that has
    // only just become available; with no delivered order yet it has no end date.
    const expiresAt = lot.expiresAt ?? (ACTIVITY_BUCKETS.has(lot.bucket) ? activityExpiresAt : null);
    let status: LotStatus;
    if (remaining === 0) status = 'used';
    else if (awaitingRelease) status = 'pending';
    else if (expiresAt !== null && expiresAt.getTime() <= now.getTime()) status = 'expired';
    else if (availableAt.getTime() > now.getTime()) status = 'pending';
    else status = 'available';
    out.push({
      lotId: lot.id,
      bucket: lot.bucket,
      createdAt: lot.createdAt,
      originalCents: lot.amountCents,
      remainingCents: remaining,
      status,
      availableAt,
      expiresAt,
      refs: lot.refs,
    });
  }
  return out;
}

export function balances(
  entries: readonly LedgerEntry[],
  now: Date,
  activityExpiresAt: Date | null = null,
): WalletBalances {
  const lots = lotStates(entries, now, activityExpiresAt);
  const buckets: Record<LedgerBucket, BucketBalance> = {
    cashback: { availableCents: 0, pendingCents: 0 },
    welcome: { availableCents: 0, pendingCents: 0 },
    prize: { availableCents: 0, pendingCents: 0 },
    referral: { availableCents: 0, pendingCents: 0 },
  };
  let available = 0;
  let pending = 0;
  let soonest: Date | null = null;
  for (const lot of lots) {
    if (lot.status === 'available') {
      buckets[lot.bucket].availableCents += lot.remainingCents;
      available += lot.remainingCents;
      if (lot.expiresAt !== null && (soonest === null || lot.expiresAt < soonest)) soonest = lot.expiresAt;
    } else if (lot.status === 'pending') {
      buckets[lot.bucket].pendingCents += lot.remainingCents;
      pending += lot.remainingCents;
    }
  }
  let nextExpiry: WalletBalances['nextExpiry'] = null;
  if (soonest !== null) {
    const day = dayKey(soonest);
    const amount = lots
      .filter((l) => l.status === 'available' && l.expiresAt !== null && dayKey(l.expiresAt) === day)
      .reduce((sum, l) => sum + l.remainingCents, 0);
    nextExpiry = { at: soonest, amountCents: amount };
  }
  return { availableCents: available, pendingCents: pending, buckets, nextExpiry, lots };
}

/** Available lots in spend order: soonest end first (no end last), then oldest, then id. */
export function spendOrder(lots: readonly LotState[]): LotState[] {
  return lots
    .filter((l) => l.status === 'available')
    .sort((a, b) => {
      const ae = a.expiresAt?.getTime() ?? Number.POSITIVE_INFINITY;
      const be = b.expiresAt?.getTime() ?? Number.POSITIVE_INFINITY;
      if (ae !== be) return ae - be;
      const ac = a.createdAt.getTime() - b.createdAt.getTime();
      if (ac !== 0) return ac;
      return a.lotId < b.lotId ? -1 : a.lotId > b.lotId ? 1 : 0;
    });
}

export interface AllocateOptions {
  activityExpiresAt?: Date | null;
  /** Only draw from these buckets. Default: all. */
  buckets?: readonly LedgerBucket[];
}

/** Draws `amountCents` from available credit, soonest-ending first. Throws InsufficientCreditError when short. */
export function allocateSpend(
  entries: readonly LedgerEntry[],
  amountCents: number,
  now: Date,
  options: AllocateOptions = {},
): SpendDraw[] {
  if (!Number.isSafeInteger(amountCents) || amountCents < 0) throw new RangeError('Spend must be a whole, non-negative amount');
  const allowed = options.buckets ? new Set(options.buckets) : null;
  const lots = spendOrder(lotStates(entries, now, options.activityExpiresAt ?? null)).filter(
    (l) => allowed === null || allowed.has(l.bucket),
  );
  const total = lots.reduce((sum, l) => sum + l.remainingCents, 0);
  if (total < amountCents) throw new InsufficientCreditError(amountCents, total);
  const draws: SpendDraw[] = [];
  let left = amountCents;
  for (const lot of lots) {
    if (left === 0) break;
    const take = Math.min(left, lot.remainingCents);
    draws.push({ lotId: lot.lotId, bucket: lot.bucket, amountCents: take });
    left -= take;
  }
  return draws;
}

/** `spend` rows for draws on an order. */
export function spendRows(draws: readonly SpendDraw[], now: Date, orderId: string): NewLedgerEntry[] {
  return draws.map((d) => ({
    kind: 'spend',
    bucket: d.bucket,
    amountCents: -d.amountCents,
    lotId: d.lotId,
    createdAt: now,
    availableAt: null,
    expiresAt: null,
    refs: { orderId },
  }));
}

/** `release` rows making an order's pending earnings spendable (delivered or picked up). */
export function releaseRows(entries: readonly LedgerEntry[], orderId: string, now: Date): NewLedgerEntry[] {
  const released = new Set(entries.filter((e) => e.kind === 'release').map((e) => e.lotId));
  return entries
    .filter((e) => e.kind === 'earn_pending' && e.lotId === null && e.refs.orderId === orderId && !released.has(e.id))
    .map((e) => ({
      kind: 'release',
      bucket: e.bucket,
      amountCents: 0,
      lotId: e.id,
      createdAt: now,
      availableAt: now,
      expiresAt: null,
      refs: { orderId },
    }));
}

/** A cancel: undo what the order earned and give back what it spent. */
export function cancelRows(entries: readonly LedgerEntry[], orderId: string, now: Date): NewLedgerEntry[] {
  if (entries.some((e) => e.kind === 'reversal' && e.refs.orderId === orderId)) return [];
  const lots = new Map(lotStates(entries, now).map((l) => [l.lotId, l]));
  const rows: NewLedgerEntry[] = [];
  for (const e of entries) {
    if (e.refs.orderId !== orderId) continue;
    if (e.kind === 'earn_pending' && e.lotId === null) {
      const left = lots.get(e.id)?.remainingCents ?? 0;
      if (left > 0) rows.push(row('reversal', e.bucket, -left, e.id, now, orderId));
    } else if (e.kind === 'spend' && e.lotId !== null) {
      rows.push(row('reversal', e.bucket, -e.amountCents, e.lotId, now, orderId));
    }
  }
  return rows;
}

function row(
  kind: LedgerKind,
  bucket: LedgerBucket,
  amountCents: number,
  lotId: string,
  now: Date,
  orderId: string,
): NewLedgerEntry {
  return { kind, bucket, amountCents, lotId, createdAt: now, availableAt: null, expiresAt: null, refs: { orderId } };
}
