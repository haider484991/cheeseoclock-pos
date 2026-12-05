// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import type { AppConfigResponse } from '@cheeseoclock/rewards-shared';

import type { HandlerContext } from '../context';
import { smsSignInOn } from './auth';

/**
 * GET config: public, and needs no database. What the app may offer on this server (D7: SMS sign-in off unless the
 * config turns it on and the wired provider can send).
 */
export function appConfig(ctx: HandlerContext): Promise<AppConfigResponse> {
  return Promise.resolve({ smsSignIn: smsSignInOn(ctx) });
}
