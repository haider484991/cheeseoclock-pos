import type { Metadata } from 'next';
import Link from 'next/link';
import { adminGetSettings } from '@cheeseoclock/rewards-server';
import { NotOwner, NotReady, RewardsShell } from '@/components/dashboard/rewards/frame';
import { SettingsForm } from '@/components/dashboard/rewards/SettingsForm';
import { ago } from '@/lib/dashboard/format';
import { seesRewards } from '@/lib/dashboard/perms';
import { dashLoginNames, loadForOwner } from '@/lib/dashboard/rewards';
import { actorWord } from '@/lib/dashboard/rewards-form';
import { requireUser } from '@/lib/dashboard/session';
import { spinCleared } from '@/lib/rewards/context';
import { getStoreStatus } from '@/lib/store-status';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Rewards settings' };

/**
 * Every rewards setting the app runs with, for the owner to approve and change (D4, D8). The numbers start as the
 * plan's proposals with every reward off; each save is kept with the owner's login and reason (History).
 */
export default async function RewardsSettingsPage() {
  const user = await requireUser('/dashboard/rewards/settings');
  if (!seesRewards(user)) return <NotOwner user={user} />;
  const got = await loadForOwner(user, (ctx) => adminGetSettings(ctx));
  if (!got.ok) return <NotReady user={user} title="Rewards settings" current="settings" message={got.message} />;
  const view = got.data;
  // APP CREDIT (phase 2): the Spend switch says whether the till that last beat bills Cheese Cash yet.
  const [names, store] = await Promise.all([dashLoginNames(), getStoreStatus()]);
  const now = new Date();
  return (
    <RewardsShell
      user={user}
      title="Rewards settings"
      sub={view.updatedAt ? `Last saved ${ago(view.updatedAt, now)} by ${actorWord(view.actor, names)}` : 'Not saved yet: every reward is off'}
      current="settings"
    >
      <p className="mb-3 text-sm text-dash-soft">
        The numbers start as the plan’s proposals. Each save is kept in{' '}
        <Link href="/dashboard/rewards/history" className="font-semibold text-dash-ink underline underline-offset-2">
          History
        </Link>
        .
      </p>
      <SettingsForm settings={view.settings} proposals={view.proposals} tillBillsCredit={store.appCreditBilled === true}
        spinCleared={spinCleared()}
      />
    </RewardsShell>
  );
}
