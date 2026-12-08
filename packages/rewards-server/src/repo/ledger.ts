// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import {
  LEDGER_BUCKETS,
  LEDGER_KINDS,
  LEDGER_REASONS,
  type LedgerBucket,
  type LedgerEntry,
  type LedgerKind,
  type LedgerReason,
  type LedgerRefs,
  type NewLedgerEntry,
} from '@cheeseoclock/rewards-shared';

import { date, dateOrNull, int, json, text, textOrNull, type Db, type Row } from '../db';
import { lockCustomerRow } from './customers';

/** A ledger row to write, with the idempotency key that makes a retry a no-op. */
export interface KeyedEntry {
  key: string;
  entry: NewLedgerEntry;
}

function oneOf<T extends string>(list: readonly T[], value: unknown): T {
  const found = list.find((v) => v === value);
  if (found === undefined) throw new TypeError(`Unexpected ledger value ${String(value)}`);
  return found;
}

/** Refs kept in the jsonb column. Names are never stored in the ledger: they are looked up when read. */
interface StoredRefs {
  friendId?: string;
  spinId?: string;
  prizeKind?: string;
  shareBps?: number;
  birthdayOn?: string;
}

function storedRefs(refs: LedgerRefs): StoredRefs {
  const out: StoredRefs = {};
  if (refs.friendId !== undefined) out.friendId = refs.friendId;
  if (refs.spinId !== undefined) out.spinId = refs.spinId;
  if (refs.prizeKind !== undefined) out.prizeKind = refs.prizeKind;
  if (refs.shareBps !== undefined) out.shareBps = refs.shareBps;
  if (refs.birthdayOn !== undefined) out.birthdayOn = refs.birthdayOn;
  return out;
}

function refsOf(row: Row, names: ReadonlyMap<string, string>): LedgerRefs {
  const stored = (json(row.refs) ?? {}) as StoredRefs;
  const refs: LedgerRefs = {};
  const reason = textOrNull(row.reason);
  if (reason !== null) refs.reason = oneOf<LedgerReason>(LEDGER_REASONS, reason);
  const orderId = textOrNull(row.order_id);
  if (orderId !== null) refs.orderId = orderId;
  if (typeof stored.friendId === 'string') {
    refs.friendId = stored.friendId;
    const name = names.get(stored.friendId);
    if (name !== undefined) refs.friendName = name;
  }
  if (typeof stored.spinId === 'string') refs.spinId = stored.spinId;
  if (typeof stored.prizeKind === 'string') refs.prizeKind = stored.prizeKind;
  if (typeof stored.shareBps === 'number') refs.shareBps = stored.shareBps;
  if (typeof stored.birthdayOn === 'string') refs.birthdayOn = stored.birthdayOn;
  const note = textOrNull(row.note);
  if (note !== null) refs.note = note;
  return refs;
}

/**
 * Every ledger row of a customer, as the engine reads them. `friendNames` fills `refs.friendName` (the inviter's
 * history line "Sara's order").
 */
export async function loadLedger(db: Db, customerId: string, friendNames: ReadonlyMap<string, string> = new Map()): Promise<LedgerEntry[]> {
  const rows = await db.query(
    `SELECT id, kind, bucket, amount_cents, lot_id, created_at, available_at, expires_at, order_id, reason, refs, note
       FROM rw_ledger WHERE customer_id = $1 ORDER BY created_at, id`,
    [customerId],
  );
  return rows.map((row) => ({
    id: text(row.id),
    kind: oneOf<LedgerKind>(LEDGER_KINDS, row.kind),
    bucket: oneOf<LedgerBucket>(LEDGER_BUCKETS, row.bucket),
    amountCents: int(row.amount_cents),
    lotId: textOrNull(row.lot_id),
    createdAt: date(row.created_at),
    availableAt: dateOrNull(row.available_at),
    expiresAt: dateOrNull(row.expires_at),
    refs: refsOf(row, friendNames),
  }));
}

/**
 * Appends rows (one statement each, so a row may point at a lot written just before it). A key already written is
 * skipped: retried requests and re-run jobs never pay twice. Returns the ids of the rows written, by key.
 */
export async function appendLedger(db: Db, customerId: string, rows: readonly KeyedEntry[]): Promise<Map<string, string>> {
  const written = new Map<string, string>();
  for (const { key, entry } of rows) {
    const inserted = await db.query<{ id: unknown }>(
      `INSERT INTO rw_ledger (customer_id, bucket, kind, amount_cents, lot_id, available_at, expires_at, order_id, reason,
                              refs, note, idempotency_key, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING id`,
      [
        customerId,
        entry.bucket,
        entry.kind,
        entry.amountCents,
        entry.lotId,
        entry.availableAt,
        entry.expiresAt,
        entry.refs.orderId ?? null,
        entry.refs.reason ?? null,
        JSON.stringify(storedRefs(entry.refs)),
        entry.refs.note ?? null,
        key,
        entry.createdAt,
      ],
    );
    const id = inserted[0]?.id;
    if (id !== undefined) written.set(key, text(id));
  }
  return written;
}

/**
 * The start date ("YYYY-MM-DD") of the newest birthday gift on any account with this phone, deleted ones included
 * (phone_hash outlives a deletion), or null. The one-gift-in-365-days rule reads the ledger, never the saved date, so
 * changing the date or making a new account cannot earn a second gift.
 */
export async function lastBirthdayGiftOn(db: Db, phoneHash: string): Promise<string | null> {
  const rows = await db.query<{ last: unknown }>(
    `SELECT max(l.refs ->> 'birthdayOn') AS last
       FROM rw_ledger l JOIN rw_customers c ON c.id = l.customer_id
      WHERE c.phone_hash = $1 AND l.kind = 'grant' AND l.reason = 'birthday'`,
    [phoneHash],
  );
  return textOrNull(rows[0]?.last);
}

/** Every customer's balance summed in SQL: what customers hold (lots never go below zero, lapses written nightly). */
export async function outstandingCents(db: Db): Promise<number> {
  const rows = await db.query<{ total: unknown }>('SELECT COALESCE(SUM(amount_cents), 0)::bigint AS total FROM rw_ledger');
  return int(rows[0]?.total ?? 0);
}

/** The id of the row written under an idempotency key, or null. */
export async function rowIdByKey(db: Db, key: string): Promise<string | null> {
  const rows = await db.query<{ id: unknown }>('SELECT id FROM rw_ledger WHERE idempotency_key = $1', [key]);
  return rows[0] ? text(rows[0].id) : null;
}

/**
 * Takes back what is left of a lot (an owner's undo, a cancelled order's grants): one `reversal` row under `key`.
 * Whatever was already spent stays spent. Returns the amount reversed.
 * The lot's owner is locked first (the lot is often another customer's: an inviter's award on a friend's cancel), so
 * a spend of that lot running at the same time waits, and the two can never take it below zero together.
 */
export async function reverseRemaining(db: Db, args: { lotId: string; key: string; now: Date; orderId?: string; note?: string }): Promise<number> {
  const owner = await db.query<{ customer_id: unknown }>('SELECT customer_id FROM rw_ledger WHERE id = $1 AND lot_id IS NULL', [args.lotId]);
  if (!owner[0]) return 0;
  await lockCustomerRow(db, text(owner[0].customer_id));
  const rows = await db.query(
    `SELECT customer_id, bucket,
            (SELECT COALESCE(SUM(x.amount_cents), 0) FROM rw_ledger x WHERE x.id = l.id OR x.lot_id = l.id)::int AS left_cents
       FROM rw_ledger l WHERE l.id = $1 AND l.lot_id IS NULL`,
    [args.lotId],
  );
  const row = rows[0];
  const left = row ? int(row.left_cents) : 0;
  if (!row || left <= 0) return 0;
  const refs: LedgerRefs = {};
  if (args.orderId !== undefined) refs.orderId = args.orderId;
  if (args.note !== undefined) refs.note = args.note;
  const written = await appendLedger(db, text(row.customer_id), [
    {
      key: args.key,
      entry: {
        kind: 'reversal',
        bucket: oneOf<LedgerBucket>(LEDGER_BUCKETS, row.bucket),
        amountCents: -left,
        lotId: args.lotId,
        createdAt: args.now,
        availableAt: null,
        expiresAt: null,
        refs,
      },
    },
  ]);
  return written.size > 0 ? left : 0;
}

