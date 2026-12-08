import { HandlerError, safeError, type AdminContext } from '@cheeseoclock/rewards-server';
import type { z } from 'zod';
import { sql } from '@/lib/db';
import { dashboardOwnerContext } from '@/lib/rewards/context';
import { seesRewards } from './perms';
import { levelWords } from './rewards-form';
import { answer, refuse, sameSiteOnly, userFromRequest, type DashUser } from './session';

/**
 * The dashboard's Rewards section (launch decision D8) on the server: the rewards app's admin functions
 * (packages/rewards-server admin.ts) for the OWNER's dashboard login, through lib/rewards/context.ts
 * dashboardOwnerContext, which records the login on every change ('dash:<login id>').
 *
 * - Pages load through `loadForOwner` after their own requireUser and seesRewards check. While the rewards tables
 *   or the app's secret are missing, the server answers 'unavailable' and the page says so; the dashboard keeps
 *   working.
 * - Every POST under /dashboard/api/rewards goes through `ownerPost`: same site only (and JSON), a signed-in
 *   dashboard login, the owner role (checked here, and again by dashboardOwnerContext), then the body, then the
 *   admin function. A manager or a signed-out request is refused before the body is read or anything is loaded.
 * - Only plain data crosses into the rewards packages (their Zod 4 checks it); the bodies here are checked with the
 *   website's own Zod 3 schemas.
 * - Logs never carry a phone, a code or a token (the rewards server's safeError scrubs them).
 */

export const REWARDS_NOT_READY = 'Rewards are not set up on the website yet.';
const OWNER_ONLY = 'Rewards are the owner’s.';

/** A rewards failure as a log line without personal data. */
export function logRewardsFailure(label: string, e: unknown): void {
  console.error(label, JSON.stringify(safeError(e)));
}

export type Loaded<T> = { ok: true; data: T } | { ok: false; message: string };

/**
 * Runs `load` with the owner's admin context. 'unavailable' (no rewards tables or secret yet) comes back as a
 * message for the page; anything else is thrown to the dashboard's error page, as on every other page.
 */
export async function loadForOwner<T>(user: DashUser, load: (ctx: AdminContext) => Promise<T>): Promise<Loaded<T>> {
  if (!seesRewards(user)) throw new HandlerError('forbidden', 'Owner only');
  try {
    return { ok: true, data: await load(dashboardOwnerContext(user)) };
  } catch (e) {
    if (e instanceof HandlerError && e.code === 'unavailable') return { ok: false, message: REWARDS_NOT_READY };
    logRewardsFailure('dashboard rewards: a page could not load', e);
    throw e;
  }
}

/** The "What do you do?" answers counted over live, non-staff accounts (onboarding spec 4.3), for the customers page. */
export { adminProfessionCounts } from '@cheeseoclock/rewards-server';

/** The dashboard logins' names by id (removed ones too: the history names who made an old change). */
export async function dashLoginNames(): Promise<Map<string, string>> {
  try {
    const rows = (await sql()`SELECT id::text AS id, display_name FROM dash_logins`) as Array<{ id: string; display_name: string }>;
    return new Map(rows.map((r) => [r.id.toLowerCase(), r.display_name]));
  } catch (e) {
    logRewardsFailure('dashboard rewards: the logins could not be read', e);
    return new Map();
  }
}

/**
 * A POST of the Rewards section: refuses another site, a signed-out phone (401) and any login but the owner (403)
 * before it reads the body; then checks the body, builds the owner's admin context and runs `run`. Answers
 * `{ ok: true, data }`, or `{ ok: false, error, message }` with the rewards server's own status and words.
 */
export async function ownerPost<T>(
  req: Request,
  label: string,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  run: (ctx: AdminContext, body: T) => Promise<unknown>,
): Promise<Response> {
  const crossSite = sameSiteOnly(req);
  if (crossSite) return crossSite;
  let user: DashUser | null;
  try {
    user = await userFromRequest(req);
  } catch (e) {
    logRewardsFailure(`${label}: the session could not be read`, e);
    return refuse(503, 'internal', 'The website could not check your sign-in just now. Try again in a minute.');
  }
  if (!user) return refuse(401, 'signed_out', 'You are signed out. Sign in again.');
  if (!seesRewards(user)) return refuse(403, 'owner_only', OWNER_ONLY);

  let json: unknown;
  try {
    json = await req.json();
  } catch {
    return refuse(400, 'validation', 'Something in the form is not right. Reload the page and try again.');
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) return refuse(400, 'validation', 'Something in the form is not right. Reload the page and try again.');

  try {
    const data = await run(dashboardOwnerContext(user), parsed.data);
    return answer({ ok: true, data: data ?? null });
  } catch (e) {
    if (e instanceof HandlerError) {
      if (e.code === 'unavailable') return refuse(503, 'unavailable', REWARDS_NOT_READY);
      if (e.code === 'forbidden' && e.message === 'Owner only') return refuse(403, 'owner_only', OWNER_ONLY);
      // The server's own words, with the levels in the menu's names (Crown Crust, Cheesy Star).
      return refuse(e.status, e.code, levelWords(e.message));
    }
    logRewardsFailure(`${label} failed`, e);
    return refuse(503, 'internal', 'That could not be saved just now. Try again in a minute.');
  }
}
