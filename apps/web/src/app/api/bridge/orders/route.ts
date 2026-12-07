import { waitUntil } from '@vercel/functions';
import { sql } from '@/lib/db';
import { isBridgeAuthorized, unauthorized } from '@/lib/bridge-auth';
import { sweepComments } from '@/lib/comment-replies';
import { getShopFacts } from '@/lib/site-facts';
import { unconfirmedOrderCutoff } from '@/lib/store-status';
import { ensureWebOrderColumns } from '@/lib/web-order-columns';
import { remindWaitingOrdersNow } from '@/lib/whatsapp-bot-run';
import { orderInProcess } from '@/lib/whatsapp-order';
import { readDiscountParts, type WebDiscountPart } from '@cheeseoclock/shared-types';
import { rewardsOnTillStatus } from '@/lib/rewards/status-hook';

export const dynamic = 'force-dynamic';
// Force every DB query in this route to hit the live database. Without this,
// Next/Vercel caches the Neon driver's fetch (keyed by the SQL string) in the
// persistent Data Cache and serves a stale empty result across deployments.
export const fetchCache = 'force-no-store';
export const revalidate = 0;

/** A claim not acked in this long is released to any till (the first one went quiet). */
const CLAIM_TTL_SECONDS = 180;

/**
 * Bridge: POS polls for new (not-yet-imported) web orders.
 * Returns oldest-first so the kitchen sees them in placement order.
 *
 * Each order handed out is claimed for the asking till (`?device=`) in the
 * same statement. Two tills polling at once used to both get it, both import
 * it, and the kitchen cooked it twice; now the other till skips it until the
 * claim has gone stale (the first till died before acking). A till from before
 * this change sends no device and shares one claim — as before, one till.
 *
 * APP CREDIT (phase 2): an order carrying Cheese Cash (app_credit_cents > 0)
 * is claimed only for a till whose own request says `bills=app_credit` (never
 * on the word of an earlier heartbeat: a till put back to an older build on the
 * same laptop keeps its device id). An older or second till never imports it
 * (it would bill the full total); if no such till takes it, the 45-minute
 * expiry cancels it and the rewards app gives the credit back. Once a till has
 * claimed one, only that till's own poll expires it: that till asks again about
 * the credit orders it imported (its ack retry) BEFORE this GET, so an order it
 * already billed with the credit off is never cancelled under it (which would
 * hand the Cheese Cash back as well). No till claims one past the 45 minutes.
 */
export async function GET(req: Request): Promise<Response> {
  if (!isBridgeAuthorized(req)) return unauthorized();
  // While the till is on it asks every few seconds: the comment auto-replies ride along, at most every 3 minutes,
  // after this answer has gone (lib/comment-replies).
  waitUntil(sweepComments(getShopFacts));
  // So does the WhatsApp order a customer left waiting, shown to them again once (lib/whatsapp-bot-run).
  waitUntil(remindWaitingOrdersNow(orderInProcess));
  try {
    await ensureWebOrderColumns();
    const params = new URL(req.url).searchParams;
    const device = (params.get('device') ?? '').slice(0, 100) || 'unknown';
    // APP CREDIT: this till says it bills an app order's Cheese Cash (its heartbeat's word, on the request itself).
    const billsCredit = (params.get('bills') ?? '').split(',').includes('app_credit');
    const cutoff = unconfirmedOrderCutoff();
    // Expire orders nobody confirmed in time BEFORE handing out the list, so
    // a till that comes back after a long outage never cooks a stale order.
    // The customer's tracker shows "couldn't confirm — please call".
    const expired = (await sql()`
      UPDATE web_orders
         SET status = 'cancelled', updated_at = now()
       WHERE status = 'new' AND created_at < ${cutoff}
         AND (app_credit_cents = 0 OR claimed_by IS NULL OR claimed_by = ${device})
       RETURNING id
    `) as Array<{ id: unknown }>;
    // An app order cancelled here takes back its pending Cheese Cash now, not at the nightly catch-up: after this
    // answer has gone, never throwing (lib/rewards/status-hook; nothing happens for website orders).
    for (const row of Array.isArray(expired) ? expired : []) waitUntil(rewardsOnTillStatus(String(row.id), 'cancelled'));
    const claimed = (await sql()`
      UPDATE web_orders
         SET claimed_by = ${device}, claimed_at = now()
       WHERE id IN (
             SELECT id FROM web_orders
              WHERE status = 'new'
                AND (claimed_by IS NULL OR claimed_by = ${device}
                     OR claimed_at < now() - make_interval(secs => ${CLAIM_TTL_SECONDS}))
                AND (app_credit_cents = 0 OR (${billsCredit} AND created_at >= ${cutoff}))
              ORDER BY created_at ASC
              LIMIT 25
              FOR UPDATE SKIP LOCKED)
       RETURNING id, status, customer_name, customer_phone, address_line, area,
                 notes, items_json, subtotal_cents, discount_cents, tax_cents,
                 total_cents, payment_method, fulfilment, created_at, discount_parts_json,
                 app_credit_cents
    `) as Array<Record<string, unknown>>;
    const rows = claimed.sort(
      (a, b) => new Date(String(a['created_at'])).getTime() - new Date(String(b['created_at'])).getTime(),
    );
    const orders = rows.map((r) => ({
      ...orderFields(r),
      // v0.7.50: the parts of its discount, only on an order that has them (a till before 0.7.50 ignores the key;
      // the site only prices a category's own % while the listening till bills it).
      ...partsOf(r['discount_parts_json']),
      // APP CREDIT (phase 2): the Cheese Cash an app order spent, only when there is some (every other order is
      // today's payload; only a till that bills it is ever handed one, see the claim above).
      ...creditOf(r['app_credit_cents']),
    }));
    return Response.json({ ok: true, data: orders });
  } catch (e) {
    console.error('GET /api/bridge/orders failed', e);
    return Response.json({ ok: false, error: 'internal' }, { status: 500 });
  }
}

/** The parts stored with an order (v0.7.50), as the till reads them; nothing when there are none. */
function partsOf(raw: unknown): { discountParts?: WebDiscountPart[] } {
  if (typeof raw !== 'string' || raw === '') return {};
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return {};
  }
  const parts = readDiscountParts(v);
  return parts ? { discountParts: parts } : {};
}

/**
 * An app order's Cheese Cash (after tax) exactly as stored; nothing when there is none. The till decides what it takes
 * (shared-types readAppCreditCents: any paisa above 0), so a value it cannot bill shows there as a total that differs.
 */
function creditOf(raw: unknown): { appCreditCents?: number } {
  const cents = typeof raw === 'string' ? Number(raw) : raw;
  return typeof cents === 'number' && Number.isSafeInteger(cents) && cents > 0 ? { appCreditCents: cents } : {};
}

/** An order as the till imports it (today's keys, in today's order). */
function orderFields(r: Record<string, unknown>) {
  return {
    id: r['id'],
    status: r['status'],
    customerName: r['customer_name'],
    customerPhone: r['customer_phone'],
    addressLine: r['address_line'],
    area: r['area'],
    notes: r['notes'],
    // A till from before pickup ignores these two; only a till that
    // announced 'pickup' is ever offered pickup orders (lib/store-status).
    fulfilment: r['fulfilment'],
    items: r['items_json'],
    subtotalCents: r['subtotal_cents'],
    discountCents: r['discount_cents'],
    taxCents: r['tax_cents'],
    totalCents: r['total_cents'],
    paymentMethod: r['payment_method'],
    createdAt: r['created_at'],
    posOrderId: null,
    posOrderNumber: null,
  };
}
