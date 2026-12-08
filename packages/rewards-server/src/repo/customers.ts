// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { groupBelongsTo, LEVELS, PROFESSIONS, STUDY_LEVELS, type Birthday, type Level, type Profession, type StudyTrack } from '@cheeseoclock/rewards-shared';

import { keyedHash, randomDigits } from '../crypto';
import { date, dateOrNull, int, text, textOrNull, type Db, type Row } from '../db';
import { fail } from '../errors';

export interface Customer {
  id: string;
  /** Null once the account is deleted. */
  phone: string | null;
  phoneHash: string;
  name: string | null;
  level: Level;
  levelCheckedOn: string | null;
  isStaff: boolean;
  referralCode: string | null;
  createdAt: Date;
  deletedAt: Date | null;
  /** Day and month only (never a year), or null. */
  birthday: Birthday | null;
  /** When the birthday was saved: the gift needs it saved 7+ days before (a change restarts that wait). */
  birthdaySetAt: Date | null;
  /** "What do you do?", only ever counted on the owner's dashboard. */
  profession: Profession | null;
  /** "What do you study?" (students only, migration 0005): picks the daily quiz's subjects. */
  study: StudyTrack | null;
}

const COLUMNS = `id, phone, phone_hash, name, level, level_checked_on::text AS level_checked_on, is_staff, referral_code,
  created_at, deleted_at, birth_day, birth_month, birthday_set_at, profession, study_level, study_group`;

function levelOf(value: unknown): Level {
  const found = LEVELS.find((l) => l === value);
  if (!found) throw new TypeError(`Unknown level ${String(value)}`);
  return found;
}

/**
 * The saved birthday (migration 0003; requireSession in sessions.ts selects these columns too). The table's CHECK keeps
 * day, month and the save time all set or all null.
 */
function birthdayOf(row: Row): Birthday | null {
  if (row.birth_day === null || row.birth_day === undefined || row.birth_month === null || row.birth_month === undefined) return null;
  return { day: int(row.birth_day), month: int(row.birth_month) };
}

function professionOf(value: unknown): Profession | null {
  if (value === null || value === undefined) return null;
  const found = PROFESSIONS.find((p) => p === value);
  if (!found) throw new TypeError(`Unknown profession ${String(value)}`);
  return found;
}

/**
 * The study track (migration 0005; requireSession in sessions.ts selects these columns too). The table's CHECK keeps
 * level and group both set or both null, the group one of its level's.
 */
function studyOf(row: Row): StudyTrack | null {
  const level = STUDY_LEVELS.find((l) => l === row.study_level);
  const group = textOrNull(row.study_group);
  if (level === undefined || group === null) return null;
  // A group this code does not know (added later, then a rollback): no track, never a failed sign-in.
  if (!groupBelongsTo(level, group)) return null;
  return { level, group };
}

export function customerOf(row: Row): Customer {
  return {
    id: text(row.id),
    phone: textOrNull(row.phone),
    phoneHash: text(row.phone_hash),
    name: textOrNull(row.name),
    level: levelOf(row.level),
    levelCheckedOn: textOrNull(row.level_checked_on),
    isStaff: row.is_staff === true,
    referralCode: textOrNull(row.referral_code),
    createdAt: date(row.created_at),
    deletedAt: dateOrNull(row.deleted_at),
    birthday: birthdayOf(row),
    birthdaySetAt: dateOrNull(row.birthday_set_at),
    profession: professionOf(row.profession),
    study: studyOf(row),
  };
}

export function phoneHash(secret: string, phone: string): Promise<string> {
  return keyedHash(secret, 'phone', phone);
}

/**
 * Locks the customer's row for the rest of the transaction. Every wallet write takes this lock first, so two requests
 * for one customer (two taps, two phones) run one after the other and can never spend the same credit twice.
 */
export async function lockCustomer(db: Db, id: string): Promise<Customer> {
  const customer = await lockCustomerRow(db, id);
  if (customer === null || customer.deletedAt !== null) fail('unauthorized', 'Sign in again');
  return customer;
}

/** The same lock for jobs that also touch deleted accounts (a cancel after a deletion still reverses). */
export async function lockCustomerRow(db: Db, id: string): Promise<Customer | null> {
  const rows = await db.query(`SELECT ${COLUMNS} FROM rw_customers WHERE id = $1 FOR UPDATE`, [id]);
  return rows[0] ? customerOf(rows[0]) : null;
}

export async function customerById(db: Db, id: string): Promise<Customer | null> {
  const rows = await db.query(`SELECT ${COLUMNS} FROM rw_customers WHERE id = $1`, [id]);
  return rows[0] ? customerOf(rows[0]) : null;
}

export async function customerByCode(db: Db, code: string): Promise<Customer | null> {
  const rows = await db.query(`SELECT ${COLUMNS} FROM rw_customers WHERE referral_code = $1 AND deleted_at IS NULL`, [code]);
  return rows[0] ? customerOf(rows[0]) : null;
}

/**
 * What PATCH me changes: a field left out stays as it is; null removes the birthday (and its save time), the work or
 * the study track.
 */
export interface ProfileChanges {
  name?: string;
  birthday?: (Birthday & { setAt: Date }) | null;
  profession?: Profession | null;
  study?: StudyTrack | null;
}

/** Writes the changes in one UPDATE and returns the row; null when there is nothing to change. */
export async function updateProfileFields(db: Db, id: string, changes: ProfileChanges): Promise<Customer | null> {
  const values: unknown[] = [id];
  const sets: string[] = [];
  const set = (column: string, value: unknown) => {
    values.push(value);
    sets.push(`${column} = $${values.length}`);
  };
  if (changes.name !== undefined) set('name', changes.name);
  if (changes.birthday !== undefined) {
    set('birth_day', changes.birthday?.day ?? null);
    set('birth_month', changes.birthday?.month ?? null);
    set('birthday_set_at', changes.birthday?.setAt ?? null);
  }
  if (changes.profession !== undefined) set('profession', changes.profession);
  if (changes.study !== undefined) {
    set('study_level', changes.study?.level ?? null);
    set('study_group', changes.study?.group ?? null);
  }
  if (sets.length === 0) return null;
  const rows = await db.query(`UPDATE rw_customers SET ${sets.join(', ')} WHERE id = $1 RETURNING ${COLUMNS}`, values);
  return rows[0] ? customerOf(rows[0]) : null;
}

/** "Ali" -> "ALI" + 3 digits (the canvas link is cheeseoclock.net/r/ALI250); no usable name -> "CHEESE" + digits. */
function codeStem(name: string | null): string {
  const letters = (name ?? '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 6);
  return letters.length >= 2 ? letters : 'CHEESE';
}

/**
 * The customer for a verified phone, created on first sign-in (Cheddar, with a referral code). A WhatsApp profile
 * name fills an empty name.
 */
export async function upsertVerifiedCustomer(
  db: Db,
  args: { phone: string; phoneHash: string; name: string | null; now: Date; branchId: string },
): Promise<Customer> {
  const existing = await db.query(`SELECT ${COLUMNS} FROM rw_customers WHERE phone = $1 FOR UPDATE`, [args.phone]);
  const found = existing[0];
  if (found) {
    const customer = customerOf(found);
    if (customer.name !== null || args.name === null) return customer;
    const updated = await db.query(`UPDATE rw_customers SET name = $2 WHERE id = $1 RETURNING ${COLUMNS}`, [customer.id, args.name]);
    return customerOf(updated[0] ?? found);
  }
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const code = `${codeStem(args.name)}${randomDigits(3 + Math.floor(attempt / 3))}`;
    const rows = await db.query(
      `INSERT INTO rw_customers (phone, phone_hash, name, referral_code, branch_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT DO NOTHING
       RETURNING ${COLUMNS}`,
      [args.phone, args.phoneHash, args.name, code, args.branchId, args.now],
    );
    if (rows[0]) return customerOf(rows[0]);
    // Taken: the phone by a request that raced this one, or the code by someone else (then try another code).
    const raced = await db.query(`SELECT ${COLUMNS} FROM rw_customers WHERE phone = $1`, [args.phone]);
    if (raced[0]) return customerOf(raced[0]);
  }
  return fail('internal', 'Could not make a referral code');
}
