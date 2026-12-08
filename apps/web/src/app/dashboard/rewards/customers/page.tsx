import type { Metadata } from 'next';
import { NotOwner, RewardsShell } from '@/components/dashboard/rewards/frame';
import { CustomerFinder } from '@/components/dashboard/rewards/CustomerFinder';
import { Note } from '@/components/dashboard/ui';
import { seesRewards } from '@/lib/dashboard/perms';
import { adminProfessionCounts, loadForOwner } from '@/lib/dashboard/rewards';
import { workLine } from '@/lib/dashboard/rewards-profile';
import { requireUser } from '@/lib/dashboard/session';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Rewards customers' };

/**
 * One app customer at a time, found by their number (the owner never browses a list of numbers): their Cheese Cash,
 * the staff mark, and deleting their personal data (a customer who asked by phone, D10). Above it, one line of
 * counts of the app's "What do you do?" answers: that is all the answers are used for (no offer is picked per
 * customer), which is what makes the app's "Helps us plan deals" true. While the rewards server can't count them
 * yet, the line is left out and the finder still works.
 */
export default async function RewardsCustomersPage() {
  const user = await requireUser('/dashboard/rewards/customers');
  if (!seesRewards(user)) return <NotOwner user={user} />;
  // The counts are extra: if they fail (loadForOwner has logged it), the finder, which is how a customer who asks is
  // deleted, must still load, so the line is left out instead of the page failing.
  const work = await loadForOwner(user, (ctx) => adminProfessionCounts(ctx)).catch(() => null);
  return (
    <RewardsShell user={user} title="Customers" sub="App accounts, found by number" current="customers">
      {work?.ok ? <p className="mb-3 text-sm text-dash-soft">{workLine(work.data)}</p> : null}
      <CustomerFinder />
      <Note>Numbers show only their first and last digits. A customer who asks to be deleted can be found here by the number they give.</Note>
    </RewardsShell>
  );
}
