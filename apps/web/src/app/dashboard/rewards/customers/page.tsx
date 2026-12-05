import type { Metadata } from 'next';
import { NotOwner, RewardsShell } from '@/components/dashboard/rewards/frame';
import { CustomerFinder } from '@/components/dashboard/rewards/CustomerFinder';
import { Note } from '@/components/dashboard/ui';
import { seesRewards } from '@/lib/dashboard/perms';
import { requireUser } from '@/lib/dashboard/session';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Rewards customers' };

/**
 * One app customer at a time, found by their number (the owner never browses a list of numbers): their Cheese Cash,
 * the staff mark, and deleting their personal data (a customer who asked by phone, D10).
 */
export default async function RewardsCustomersPage() {
  const user = await requireUser('/dashboard/rewards/customers');
  if (!seesRewards(user)) return <NotOwner user={user} />;
  return (
    <RewardsShell user={user} title="Customers" sub="App accounts, found by number" current="customers">
      <CustomerFinder />
      <Note>Numbers show only their first and last digits. A customer who asks to be deleted can be found here by the number they give.</Note>
    </RewardsShell>
  );
}
