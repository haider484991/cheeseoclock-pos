import type { Metadata } from 'next';
import { adminGetSettings, adminItemCosts } from '@cheeseoclock/rewards-server';
import { CostsForm, type CostRow } from '@/components/dashboard/rewards/CostsForm';
import { NotOwner, NotReady, RewardsShell } from '@/components/dashboard/rewards/frame';
import { Empty, Note } from '@/components/dashboard/ui';
import { ago } from '@/lib/dashboard/format';
import { seesRewards } from '@/lib/dashboard/perms';
import { getMenu, tillsWith } from '@/lib/dashboard/queries';
import { loadForOwner } from '@/lib/dashboard/rewards';
import { requireUser } from '@/lib/dashboard/session';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Food costs' };

/**
 * What each item costs the shop to make, for Profit Guard (rewards never take an order below the margin floor).
 * The items are the till's menu as the dashboard holds it (dash_menu), each box prefilled with the till's own plate
 * cost where its Costing has one. Items hidden on the till are left out unless they have a saved cost.
 */
export default async function RewardsCostsPage() {
  const user = await requireUser('/dashboard/rewards/costs');
  if (!seesRewards(user)) return <NotOwner user={user} />;
  const got = await loadForOwner(user, async (ctx) => ({
    saved: await adminItemCosts(ctx),
    defaultFoodCostBps: (await adminGetSettings(ctx)).settings.defaultFoodCostBps,
  }));
  if (!got.ok) return <NotReady user={user} title="Food costs" current="costs" message={got.message} />;
  const { saved, defaultFoodCostBps } = got.data;
  const savedBy = new Map(saved.map((c) => [c.itemId, c.costCents]));

  const deviceId = (await tillsWith('menu'))[0];
  const got2 = deviceId ? await getMenu(deviceId) : null;
  const rows: CostRow[] = [];
  if (got2) {
    const { menu } = got2;
    const order = new Map([...menu.categories].sort((a, b) => a.displayOrder - b.displayOrder || a.name.localeCompare(b.name)).map((c, i) => [c.id, i]));
    const nameOf = new Map(menu.categories.map((c) => [c.id, c.name]));
    const items = [...menu.items]
      .filter((i) => i.active || savedBy.has(i.id))
      .sort(
        (a, b) =>
          (order.get(a.categoryId ?? '') ?? 1e9) - (order.get(b.categoryId ?? '') ?? 1e9) || a.sortOrder - b.sortOrder || a.name.localeCompare(b.name),
      );
    for (const i of items) {
      rows.push({
        itemId: i.id,
        name: i.name,
        category: nameOf.get(i.categoryId ?? '') ?? 'No category',
        priceCents: i.priceCents,
        tillCostCents: i.costCents,
        savedCents: savedBy.get(i.id) ?? null,
      });
    }
  }
  const known = new Set(rows.map((r) => r.itemId));
  for (const c of saved) {
    if (known.has(c.itemId)) continue;
    rows.push({ itemId: c.itemId, name: 'An item no longer on the till’s menu', category: 'Not on the menu', priceCents: 0, tillCostCents: null, savedCents: c.costCents });
  }

  return (
    <RewardsShell
      user={user}
      title="Food costs"
      sub={got2 ? `The till’s menu · sent ${ago(got2.receivedAt)}` : 'For Profit Guard'}
      current="costs"
    >
      {rows.length === 0 ? (
        <Empty title="No menu yet">The items appear once a till with the update sends its menu.</Empty>
      ) : (
        <CostsForm rows={rows} defaultFoodCostBps={defaultFoodCostBps} />
      )}
      <Note>Profit Guard trims an order’s rewards so it keeps your lowest margin. It never shows these costs in the app.</Note>
    </RewardsShell>
  );
}
