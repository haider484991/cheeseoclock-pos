import { adminFindCustomer } from '@cheeseoclock/rewards-server';
import { z } from 'zod';
import { ownerPost } from '@/lib/dashboard/rewards';

export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';
export const revalidate = 0;

/** The number in the body, never in the address (it would sit in logs and the browser's history). */
const bodySchema = z.object({ phone: z.string().min(1).max(40) }).strict();

/** An app customer by number, for the owner: { customer } with the number masked, or { customer: null }. */
export async function POST(req: Request): Promise<Response> {
  return ownerPost(req, 'POST /dashboard/api/rewards/customers/find', bodySchema, async (ctx, body) => ({
    customer: await adminFindCustomer(ctx, body.phone),
  }));
}
