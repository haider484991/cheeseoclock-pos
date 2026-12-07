import { z } from 'zod';
import { sql } from '@/lib/db';
import { isBridgeAuthorized, unauthorized } from '@/lib/bridge-auth';
import { rewardsOnTillStatus } from '@/lib/rewards/status-hook';
import { tellWhatsappCustomer } from '@/lib/whatsapp-updates';

export const dynamic = 'force-dynamic';

const StatusSchema = z.object({
  status: z.enum([
    'accepted',
    'preparing',
    'ready',
    'out_for_delivery',
    'delivered',
    'cancelled',
  ]),
});

/**
 * Bridge: POS pushes a status change so the customer's tracking page updates.
 * Delivered and cancelled are final: a later push (a refund after delivery, a
 * till replaying an old status) must not reopen or cancel an order the
 * customer already has. Those answer ok with updated:false so the till stops
 * pushing. One exception: a refund after delivery whose Cheese Cash could not
 * be given back yet answers 503, so the till pushes it again.
 */
export async function POST(
  req: Request,
  { params }: { params: { id: string } },
): Promise<Response> {
  if (!isBridgeAuthorized(req)) return unauthorized();
  try {
    const parsed = StatusSchema.safeParse(await req.json());
    if (!parsed.success) {
      return Response.json({ ok: false, error: 'validation' }, { status: 400 });
    }
    const rows = (await sql()`
      UPDATE web_orders
         SET status = ${parsed.data.status}, updated_at = now()
       WHERE id = ${params.id}
         AND (status NOT IN ('delivered', 'cancelled') OR status = ${parsed.data.status})
       RETURNING id
    `) as Array<{ id: string }>;
    if (rows.length === 0) {
      const found = (await sql()`
        SELECT status FROM web_orders WHERE id = ${params.id}
      `) as Array<{ status: string }>;
      if (found.length === 0) {
        return Response.json({ ok: false, error: 'not_found' }, { status: 404 });
      }
      // A full refund after delivery (the till sends 'cancelled' for void and refunded): the customer's tracker stays
      // 'delivered', but an app order's Cheese Cash is settled as cancelled — what it spent comes back, its cashback
      // and invite awards are taken back (APP CREDIT phase 2: the till never hands Cheese Cash back as money). Once
      // only (the rewards server's own check); nothing happens for website orders.
      // Nothing else catches this one up: the order stays 'delivered', which the nightly reconcile never looks at
      // again, and a till answered ok records the refund as told and never pushes it again. So when the rewards call
      // failed (a database blip), the till hears 503: it records nothing and pushes the refund again on its next poll.
      if (found[0]!.status === 'delivered' && parsed.data.status === 'cancelled') {
        if (!(await rewardsOnTillStatus(params.id, 'cancelled'))) {
          return Response.json({ ok: false, error: 'rewards_retry' }, { status: 503 });
        }
      }
      return Response.json({ ok: true, data: { updated: false, finalStatus: found[0]!.status } });
    }
    // A WhatsApp customer hears of it (lib/whatsapp-updates: each status once; never fails the till's push).
    await tellWhatsappCustomer(params.id, parsed.data.status);
    // The rewards app settles an app order's Cheese Cash on delivered / cancelled (lib/rewards/status-hook: never
    // throws, never changes this answer).
    await rewardsOnTillStatus(params.id, parsed.data.status);
    return Response.json({ ok: true, data: { updated: true } });
  } catch (e) {
    console.error('POST /api/bridge/orders/[id]/status failed', e);
    return Response.json({ ok: false, error: 'internal' }, { status: 500 });
  }
}
