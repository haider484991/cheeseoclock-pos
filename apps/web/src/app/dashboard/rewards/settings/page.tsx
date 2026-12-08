import type { Metadata } from 'next';
import Link from 'next/link';
import { adminGetSettings, adminSummary } from '@cheeseoclock/rewards-server';
import { NotOwner, NotReady, RewardsShell } from '@/components/dashboard/rewards/frame';
import { SettingsForm } from '@/components/dashboard/rewards/SettingsForm';
import { ago } from '@/lib/dashboard/format';
import { seesRewards } from '@/lib/dashboard/perms';
import { dashLoginNames, loadForOwner, logRewardsFailure } from '@/lib/dashboard/rewards';
import { actorWord, nightlyNote } from '@/lib/dashboard/rewards-form';
import { requireUser } from '@/lib/dashboard/session';
import { spinCleared } from '@/lib/rewards/context';
import { getStoreStatus } from '@/lib/store-status';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Rewards settings' };

/**
 * Every rewards setting the app runs with, for the owner to approve and change (D4, D8). The numbers start as the
 * plan's proposals with every reward off; each save is kept with the owner's login and reason (History). The summary
 * is read too, only for the night the nightly job last ran: it alone pays birthday gifts, so the Birthday gift group
 * says when it stopped.
 */
export default async function RewardsSettingsPage() {
  const user = await requireUser('/dashboard/rewards/settings');
  if (!seesRewards(user)) return <NotOwner user={user} />;
  const got = await loadForOwner(user, async (ctx) => {
    const settingsView = await adminGetSettings(ctx);
    // The summary is only for the nightly line. This page is where the owner switches rewards off, so a summary that
    // fails leaves the line out (undefined) instead of taking the switches down with it.
    const nightlyLastOn = await adminSummary(ctx).then(
      // A rewards server from before the birthday gift sends no night (the contract defaults it to null).
      (summary) => summary.nightlyLastOn ?? null,
      (e: unknown) => {
        logRewardsFailure('dashboard rewards: the nightly line could not load', e);
        return undefined;
      },
    );
    return { view: settingsView, nightlyLastOn };
  });
  if (!got.ok) return <NotReady user={user} title="Rewards settings" current="settings" message={got.message} />;
  const { view, nightlyLastOn } = got.data;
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
        spinCleared={spinCleared()} nightly={nightlyLastOn === undefined ? null : nightlyNote(nightlyLastOn, now)}
      />
    </RewardsShell>
  );
}
