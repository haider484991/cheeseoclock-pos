import type { ReactNode } from 'react';
import { Shell } from '../Shell';
import { Chip, ChipRow, Empty, PageHeader } from '../ui';
import type { DashUser } from '@/lib/dashboard/session';

/**
 * Every page of the dashboard's Rewards section: the dashboard's Shell, the page's title, and a row of chips to
 * the section's other pages. A login that is not the owner gets one plain line and nothing is loaded.
 */

export type RewardsPage = 'overview' | 'settings' | 'history' | 'queue' | 'customers' | 'costs';

const PAGES: ReadonlyArray<{ key: RewardsPage; href: string; label: string }> = [
  { key: 'overview', href: '/dashboard/rewards', label: 'Overview' },
  { key: 'settings', href: '/dashboard/rewards/settings', label: 'Settings' },
  { key: 'history', href: '/dashboard/rewards/history', label: 'History' },
  { key: 'queue', href: '/dashboard/rewards/queue', label: 'Held for you' },
  { key: 'customers', href: '/dashboard/rewards/customers', label: 'Customers' },
  { key: 'costs', href: '/dashboard/rewards/costs', label: 'Food costs' },
];

export function RewardsShell({
  user,
  title,
  sub,
  current,
  children,
}: {
  user: DashUser;
  title: string;
  sub?: ReactNode;
  current: RewardsPage;
  children: ReactNode;
}) {
  return (
    <Shell user={user}>
      <PageHeader title={title} sub={sub} />
      <ChipRow label="Rewards">
        {PAGES.map((p) => (
          <Chip key={p.key} href={p.href} active={p.key === current}>
            {p.label}
          </Chip>
        ))}
      </ChipRow>
      {children}
    </Shell>
  );
}

/** A manager (or any login but the owner) who opened a Rewards address. */
export function NotOwner({ user }: { user: DashUser }) {
  return (
    <Shell user={user}>
      <PageHeader title="Rewards" />
      <Empty title="Rewards are the owner’s">Only the owner can see and change the app’s rewards.</Empty>
    </Shell>
  );
}

/** The rewards tables or the app's secret are not on the website yet. */
export function NotReady({ user, title, current, message }: { user: DashUser; title: string; current: RewardsPage; message: string }) {
  return (
    <RewardsShell user={user} title={title} current={current}>
      <Empty title={message}>Nothing changes for customers until it is. The rest of the dashboard works as usual.</Empty>
    </RewardsShell>
  );
}
