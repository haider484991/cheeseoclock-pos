import { adminQueueAct } from '@cheeseoclock/rewards-server';
import { z } from 'zod';
import { ownerPost } from '@/lib/dashboard/rewards';

export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';
export const revalidate = 0;

const bodySchema = z.object({ action: z.enum(['approve', 'block', 'undo']) }).strict();

/** Approves, blocks or undoes one held reward for the owner, recorded with the dashboard login. */
export async function POST(req: Request, { params }: { params: { id: string } }): Promise<Response> {
  return ownerPost(req, 'POST /dashboard/api/rewards/queue/[id]', bodySchema, (ctx, body) => adminQueueAct(ctx, params.id, body.action));
}
