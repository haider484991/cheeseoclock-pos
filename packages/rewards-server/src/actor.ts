// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import type { DashboardOwner, OwnerActor } from './context';
import { fail } from './errors';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A server-side actor that is not a person: the migration's seed, an order cancel that closed a queue item. */
export type SystemActor = `system:${string}`;

/**
 * The dashboard owner as the site built it, checked: a dashboard login id (a uuid) and a display name. Anything else
 * is refused (`forbidden`), never stored.
 */
export function checkedDashboardOwner(owner: DashboardOwner): DashboardOwner {
  if (owner.kind !== 'dashboard' || !UUID.test(owner.dashLoginId) || typeof owner.name !== 'string' || owner.name.length > 120) {
    fail('forbidden', 'Owner only');
  }
  return { kind: 'dashboard', dashLoginId: owner.dashLoginId.toLowerCase(), name: owner.name };
}

/** How an actor is stored ('dash:<login id>', 'app:<customer id>'): the rw_ tables' `actor` / `decided_by` text. */
export function actorText(actor: OwnerActor | SystemActor): string {
  if (typeof actor === 'string') return actor;
  return actor.kind === 'dashboard' ? `dash:${actor.dashLoginId}` : `app:${actor.customerId}`;
}
