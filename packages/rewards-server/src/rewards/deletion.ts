// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { lotStates } from '@cheeseoclock/rewards-shared';

import type { Db } from '../db';
import { lockCustomerRow } from '../repo/customers';
import { appendLedger, loadLedger } from '../repo/ledger';
import { keepWelcomeDevices } from './welcome';

/**
 * Deletes a customer's personal data (Apple and Google Play account deletion; launch decision D10, map S13). One
 * transaction, the customer's row locked first:
 * - whatever Cheese Cash is left is forfeited with ledger rows (the ledger itself is append-only and keeps no names);
 * - every sign-in session row is DELETED (with its device and network hashes), and every sign-in challenge of the phone;
 * - saved addresses and devices are removed; app orders lose their device hash and address key;
 * - the phone, name and invite code go (the code also from the invites it made: it is built from the name), and the
 *   birthday (with its save time), work answer and study track; the daily quiz's rounds are deleted;
 * - the phone's keyed hash stays on the row, so a new account on the same number never gets a second welcome (nor a
 *   second birthday gift within 365 days); the row still links to the account's app orders, and they to the shop's
 *   order rows below (with the number in the clear), so this hash is not anonymous;
 * - first, the keyed hash of each device a welcome was paid for, with the day it was paid, is copied to
 *   rw_deleted_welcome_devices, which has no customer or order column (keepWelcomeDevices; owner decision 8 Dec 2026),
 *   so another number on that phone meets the earlier welcome too. The address's hash is not kept.
 * The shop's own order rows (web_orders: name, phone, address of app orders) stay for its sales and tax records; the
 * privacy page says so, and that the two scrambled codes stay while the rewards run. Returns false when there is no
 * such customer or the account is already deleted.
 */
export async function deleteCustomerData(db: Db, customerId: string, now: Date): Promise<boolean> {
  return db.tx(async (tx) => {
    const customer = await lockCustomerRow(tx, customerId);
    if (customer === null || customer.deletedAt !== null || customer.phone === null) return false;
    const left = lotStates(await loadLedger(tx, customer.id), now).filter((lot) => lot.remainingCents > 0);
    await appendLedger(
      tx,
      customer.id,
      left.map((lot) => ({
        key: `delete:${customer.id}:${lot.lotId}`,
        entry: {
          kind: 'lapse',
          bucket: lot.bucket,
          amountCents: -lot.remainingCents,
          lotId: lot.lotId,
          createdAt: now,
          availableAt: null,
          expiresAt: null,
          refs: { note: 'account deleted' },
        },
      })),
    );
    await tx.query(
      `DELETE FROM rw_login_challenges
        WHERE phone = $1 OR verified_phone = $1 OR session_id IN (SELECT id FROM rw_sessions WHERE customer_id = $2)`,
      [customer.phone, customer.id],
    );
    await tx.query('DELETE FROM rw_sessions WHERE customer_id = $1', [customer.id]);
    await keepWelcomeDevices(tx, customer.id);
    await tx.query('UPDATE rw_app_orders SET device_hash = NULL, address_key = NULL WHERE customer_id = $1', [customer.id]);
    await tx.query('DELETE FROM rw_addresses WHERE customer_id = $1', [customer.id]);
    await tx.query('DELETE FROM rw_devices WHERE customer_id = $1', [customer.id]);
    await tx.query(`UPDATE rw_referrals SET code = 'DELETED' WHERE inviter_id = $1`, [customer.id]);
    // The daily quiz's rounds go (docs/QUIZ-SPEC.md 2.5); the spins they paid for stay, like every spin (their
    // quiz_round_id becomes NULL: the foreign key is ON DELETE SET NULL).
    await tx.query('DELETE FROM rw_quiz_rounds WHERE customer_id = $1', [customer.id]);
    await tx.query(
      `UPDATE rw_customers SET phone = NULL, name = NULL, referral_code = NULL, birth_day = NULL, birth_month = NULL,
                              birthday_set_at = NULL, profession = NULL, study_level = NULL, study_group = NULL, deleted_at = $2
        WHERE id = $1`,
      [customer.id, now],
    );
    return true;
  });
}
