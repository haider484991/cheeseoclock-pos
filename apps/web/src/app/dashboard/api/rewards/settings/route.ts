import { adminPatchSettings } from '@cheeseoclock/rewards-server';
import { z } from 'zod';
import { ownerPost } from '@/lib/dashboard/rewards';

export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';
export const revalidate = 0;

/** The changed settings (top-level keys; a group whole) and the owner's reason. The rewards server checks the rest. */
const bodySchema = z.object({ patch: z.record(z.unknown()), reason: z.string().max(400) }).strict();

/**
 * Saves rewards settings for the owner (launch decision D8), with a history row naming the dashboard login and the
 * reason. Spin & Win can't be switched on (D4: the rewards server refuses it). 401 signed out, 403 not the owner,
 * 400 a setting out of range (the server's own words), 503 the rewards tables or secret missing.
 */
export async function POST(req: Request): Promise<Response> {
  return ownerPost(req, 'POST /dashboard/api/rewards/settings', bodySchema, (ctx, body) => adminPatchSettings(ctx, body.patch, body.reason));
}
