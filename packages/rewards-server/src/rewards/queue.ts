// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { formatDayMonth, type ReferralHoldReason } from '@cheeseoclock/rewards-shared';

import type { Db } from '../db';

export type WelcomeHoldReason = 'device_used' | 'address_used';

/** "Same device and address as a welcome paid on 18 Nov" */
export function welcomeHoldDetail(reasons: readonly WelcomeHoldReason[], paidOn: Date | null): string {
  const parts = reasons.map((r) => (r === 'device_used' ? 'device' : 'address')).join(' and ');
  return paidOn === null ? `Same ${parts} as an earlier welcome` : `Same ${parts} as a welcome paid on ${formatDayMonth(paidOn)}`;
}

/**
 * "Same internet connection as the inviter; 5 invites in a day".
 * OWNER-CHECK: mobile networks put many people behind one address, so a shared network is only ever a hold.
 */
export function referralHoldDetail(reasons: readonly ReferralHoldReason[], invitesInDay: number): string {
  return reasons
    .map((r) => (r === 'same_network' ? 'Same internet connection as the inviter' : `${invitesInDay} invites in a day`))
    .join('; ');
}

/** Puts a welcome or referral on the owner's queue. One item per referral and one welcome item per customer. */
export async function enqueue(
  db: Db,
  item: {
    branchId: string;
    kind: 'referral' | 'welcome';
    customerId: string;
    referralId: string | null;
    orderId: string;
    reasons: readonly string[];
    detail: string;
    holdingCents: number;
    now: Date;
  },
): Promise<void> {
  await db.query(
    `INSERT INTO rw_owner_queue (branch_id, kind, customer_id, referral_id, order_id, reasons, detail, holding_cents, created_at)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)
     ON CONFLICT DO NOTHING`,
    [
      item.branchId,
      item.kind,
      item.customerId,
      item.referralId,
      item.orderId,
      JSON.stringify(item.reasons),
      item.detail.slice(0, 200),
      item.holdingCents,
      item.now,
    ],
  );
}
