// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import type { SavedAddress } from '@cheeseoclock/rewards-shared';

import type { ServerConfig } from '../config';
import { keyedHash } from '../crypto';
import { text, type Db, type Row } from '../db';

/** A saved address with its key (one welcome per address). The key never leaves the server. */
export interface StoredAddress extends SavedAddress {
  addressKey: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fold(value: string): string {
  return value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** One key per place however it is typed ("House 12, St. 4" = "house 12 st 4"), salted with the server secret. */
export function addressKey(config: ServerConfig, line: string, area: string): Promise<string> {
  return keyedHash(config.hashSecret, 'address', `${fold(line)}|${fold(area)}`);
}

const COLUMNS = 'id, label, line, area, zone_id, address_key, is_default';

function addressOf(row: Row): StoredAddress {
  return {
    id: text(row.id),
    label: text(row.label),
    line: text(row.line),
    area: text(row.area),
    zoneId: text(row.zone_id),
    isDefault: row.is_default === true,
    addressKey: text(row.address_key),
  };
}

export async function listAddresses(db: Db, customerId: string): Promise<StoredAddress[]> {
  const rows = await db.query(`SELECT ${COLUMNS} FROM rw_addresses WHERE customer_id = $1 ORDER BY is_default DESC, created_at, id`, [
    customerId,
  ]);
  return rows.map(addressOf);
}

/** The customer's own address, or null (another customer's id is never found). */
export async function addressById(db: Db, customerId: string, id: string): Promise<StoredAddress | null> {
  if (!UUID.test(id)) return null;
  const rows = await db.query(`SELECT ${COLUMNS} FROM rw_addresses WHERE id = $1 AND customer_id = $2`, [id, customerId]);
  return rows[0] ? addressOf(rows[0]) : null;
}

export async function insertAddress(
  db: Db,
  args: { customerId: string; label: string; line: string; area: string; zoneId: string; addressKey: string; isDefault: boolean; now: Date },
): Promise<StoredAddress> {
  if (args.isDefault) await db.query('UPDATE rw_addresses SET is_default = false WHERE customer_id = $1 AND is_default', [args.customerId]);
  const rows = await db.query(
    `INSERT INTO rw_addresses (customer_id, label, line, area, zone_id, address_key, is_default, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING ${COLUMNS}`,
    [args.customerId, args.label, args.line, args.area, args.zoneId, args.addressKey, args.isDefault, args.now],
  );
  const row = rows[0];
  if (!row) throw new Error('Address not saved');
  return addressOf(row);
}

/** Makes one of the customer's addresses the default (and no other). */
export async function makeDefault(db: Db, customerId: string, id: string): Promise<void> {
  await db.query('UPDATE rw_addresses SET is_default = (id = $2) WHERE customer_id = $1', [customerId, id]);
}

/**
 * Removes one of the customer's addresses. Orders keep their address key (one welcome per address still holds); their
 * link to the row is cleared by the foreign key. When it was the default, the oldest one left becomes the default.
 */
export async function deleteAddress(db: Db, customerId: string, id: string): Promise<boolean> {
  if (!UUID.test(id)) return false;
  const rows = await db.query<{ is_default: unknown }>('DELETE FROM rw_addresses WHERE id = $1 AND customer_id = $2 RETURNING is_default', [
    id,
    customerId,
  ]);
  const row = rows[0];
  if (!row) return false;
  if (row.is_default === true) {
    await db.query(
      `UPDATE rw_addresses SET is_default = true
        WHERE id = (SELECT id FROM rw_addresses WHERE customer_id = $1 ORDER BY created_at, id LIMIT 1)`,
      [customerId],
    );
  }
  return true;
}
