import { adminDeleteCustomer } from '@cheeseoclock/rewards-server';
import { z } from 'zod';
import { ownerPost } from '@/lib/dashboard/rewards';

export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';
export const revalidate = 0;

/** The page's second tap: nothing is deleted without it. */
const bodySchema = z.object({ confirm: z.literal(true) }).strict();

/**
 * Deletes an app customer's personal data for the owner, exactly as the app's own Delete account does (their order
 * records stay for the shop's sales and tax records), recorded with the dashboard login.
 */
export async function POST(req: Request, { params }: { params: { id: string } }): Promise<Response> {
  return ownerPost(req, 'POST /dashboard/api/rewards/customers/[id]/delete', bodySchema, (ctx) => adminDeleteCustomer(ctx, params.id));
}
