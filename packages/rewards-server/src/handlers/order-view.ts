// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { minutesUntil, trackStages, type OrderDetail, type OrderResponse, type OrderStatus } from '@cheeseoclock/rewards-shared';

import type { EndpointInput, HandlerContext } from '../context';
import type { Db } from '../db';
import { fail } from '../errors';
import { bundledOrNull } from '../menu/catalog';
import { appOrderById, shopOrderOf, type AppOrder } from '../repo/orders';
import { requireSession } from '../repo/sessions';
import { isUuid } from './util';

function rewardsStatus(order: AppOrder): OrderDetail['rewards']['status'] {
  if (order.cashbackCents === 0) return 'none';
  if (order.cancelledAt !== null) return 'reversed';
  return order.deliveredAt !== null ? 'available' : 'pending';
}

/** An app order as Track shows it: the till's status and number, the ETA ring, the lines, the pending cashback. */
export async function orderDetail(db: Db, order: AppOrder, now: Date): Promise<OrderDetail> {
  const shop = await shopOrderOf(db, order.orderId);
  const status: OrderStatus = shop?.status ?? (order.cancelledAt !== null ? 'cancelled' : order.deliveredAt !== null ? 'delivered' : 'new');
  const done = status === 'delivered' || status === 'cancelled';
  return {
    id: order.orderId,
    number: shop?.number ?? null,
    status,
    fulfilment: order.fulfilment,
    placedAt: order.placedAt.toISOString(),
    etaAt: status === 'cancelled' ? null : order.etaAt.toISOString(),
    etaMinutes: done ? null : minutesUntil(order.etaAt, now),
    stages: trackStages(status, order.fulfilment),
    summary: order.lines.summary,
    image: bundledOrNull(order.lines.priced[0]?.image),
    lines: order.lines.priced.map((l) => ({ ...l, choices: l.choices ?? [], image: bundledOrNull(l.image) })),
    foodSubtotalCents: order.lines.priced.reduce((sum, l) => sum + l.lineTotalCents, 0),
    shopDiscountCents: order.shopDiscountCents,
    taxCents: order.taxCents,
    creditAppliedCents: order.creditUsedCents,
    deliveryFeeCents: order.deliveryFeeCents,
    totalCents: order.totalCents,
    paymentMethod: 'cod',
    address: order.fulfilment === 'delivery' ? (shop?.addressLine ?? null) : null,
    rewards: { cashbackCents: order.cashbackCents, status: rewardsStatus(order) },
  };
}

/** GET orders/:id: the signed-in customer's own order only (anyone else's is "not found"). */
export async function order(ctx: HandlerContext, input: EndpointInput): Promise<OrderResponse> {
  const session = await requireSession(ctx);
  const id = input.params?.id;
  const found = isUuid(id) ? await appOrderById(ctx.db, id) : null;
  if (found === null || found.customerId !== session.customer.id) fail('not_found', 'Order not found');
  return { order: await orderDetail(ctx.db, found, ctx.now) };
}
