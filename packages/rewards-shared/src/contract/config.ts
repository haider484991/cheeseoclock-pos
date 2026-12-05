// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { z } from 'zod';

/** GET config: public, before sign-in. What the app may offer on this server. */
export const AppConfigResponseSchema = z.object({
  /** SMS sign-in is offered (D7: off; WhatsApp sign-in only). */
  smsSignIn: z.boolean(),
});
export type AppConfigResponse = z.infer<typeof AppConfigResponseSchema>;
