// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import type { Fulfilment, OrderStatus, TrackStage } from './contract/orders';

const DELIVERY = ['received', 'in_the_oven', 'on_the_way', 'at_your_door'] as const;
const PICKUP = ['received', 'in_the_oven', 'ready', 'picked_up'] as const;

function stepOf(status: OrderStatus, fulfilment: Fulfilment): number {
  switch (status) {
    case 'new':
    case 'accepted':
      return 0;
    case 'preparing':
      return 1;
    case 'ready':
      return fulfilment === 'pickup' ? 2 : 1;
    case 'out_for_delivery':
      return 2;
    case 'delivered':
      return 4;
    case 'cancelled':
      return -1;
  }
}

/** The Track screen's four steps for a shop status. Delivered (or picked up): all done. Cancelled: none. */
export function trackStages(status: OrderStatus, fulfilment: Fulfilment): TrackStage[] {
  const keys = fulfilment === 'pickup' ? PICKUP : DELIVERY;
  const step = stepOf(status, fulfilment);
  return keys.map((key, i) => ({
    key,
    state: step < 0 ? 'todo' : i < step ? 'done' : i === step ? 'current' : 'todo',
  }));
}
