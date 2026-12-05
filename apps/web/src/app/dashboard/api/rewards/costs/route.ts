import { adminSetItemCost } from '@cheeseoclock/rewards-server';
import { z } from 'zod';
import { ownerPost } from '@/lib/dashboard/rewards';

export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';
export const revalidate = 0;

/** Food costs in whole paisa (null: back to the default share), up to 200 items at once. */
const bodySchema = z
  .object({
    items: z
      .array(z.object({ itemId: z.string().min(1).max(64), costCents: z.number().int().min(0).max(100_000_000).nullable() }).strict())
      .min(1)
      .max(200),
  })
  .strict();

/** Saves the owner's food cost of each till item (Profit Guard), one by one, each recorded with the dashboard login. */
export async function POST(req: Request): Promise<Response> {
  return ownerPost(req, 'POST /dashboard/api/rewards/costs', bodySchema, async (ctx, body) => {
    for (const item of body.items) await adminSetItemCost(ctx, item.itemId, item.costCents);
    return { saved: body.items.length };
  });
}
