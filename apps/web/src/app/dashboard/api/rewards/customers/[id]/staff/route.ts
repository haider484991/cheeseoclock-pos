import { adminSetStaff } from '@cheeseoclock/rewards-server';
import { z } from 'zod';
import { ownerPost } from '@/lib/dashboard/rewards';

export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';
export const revalidate = 0;

const bodySchema = z.object({ isStaff: z.boolean() }).strict();

/** Marks an app customer as staff (they earn nothing) or takes the mark off, for the owner. */
export async function POST(req: Request, { params }: { params: { id: string } }): Promise<Response> {
  return ownerPost(req, 'POST /dashboard/api/rewards/customers/[id]/staff', bodySchema, async (ctx, body) => ({
    customer: await adminSetStaff(ctx, params.id, body.isStaff),
  }));
}
