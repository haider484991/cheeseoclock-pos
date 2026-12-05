// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { historyEntries, type WalletHistoryResponse } from '@cheeseoclock/rewards-shared';

import type { HandlerContext } from '../context';
import { text } from '../db';
import { referralsOfInviter } from '../repo/referrals';
import { requireSession } from '../repo/sessions';
import { loadWallet } from '../repo/wallet';
import { branchSettings } from './common';

/** GET wallet/history: settled lines, newest first. A friend's order shows the friend's name, never its order id. */
export async function walletHistory(ctx: HandlerContext): Promise<WalletHistoryResponse> {
  const { customer } = await requireSession(ctx);
  const settings = await branchSettings(ctx);
  const friends = await referralsOfInviter(ctx.db, customer.id);
  const names = new Map(friends.flatMap((f) => (f.friendName === null ? [] : [[f.friendId, f.friendName] as const])));
  const wallet = await loadWallet(ctx.db, customer.id, ctx.now, settings, names);
  const own = new Set(
    (await ctx.db.query<{ order_id: unknown }>('SELECT order_id FROM rw_app_orders WHERE customer_id = $1', [customer.id])).map((r) =>
      text(r.order_id),
    ),
  );
  const entries = historyEntries(wallet.entries, ctx.now, wallet.activity.expiresAt).map((e) =>
    e.orderId === null || own.has(e.orderId) ? e : { ...e, orderId: null },
  );
  return { entries };
}
