import type { Metadata } from 'next';
import Link from 'next/link';
import { Fragment } from 'react';
import { adminSummary } from '@cheeseoclock/rewards-server';
import { NotOwner, NotReady, RewardsShell } from '@/components/dashboard/rewards/frame';
import { Card, Note, Pill, Row, StatTile } from '@/components/dashboard/ui';
import { count, moneyWhole } from '@/lib/dashboard/format';
import { seesRewards } from '@/lib/dashboard/perms';
import { loadForOwner } from '@/lib/dashboard/rewards';
import { bpsToPercentText } from '@/lib/dashboard/rewards-form';
import { birthdayBudget } from '@/lib/dashboard/rewards-profile';
import { requireUser } from '@/lib/dashboard/session';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Rewards' };

const pct = (bps: number) => `${bpsToPercentText(bps)}%`;

const BUDGET_WORD: Record<string, string> = {
  cashback: 'Cashback',
  welcome: 'Welcome gifts',
  referral: 'Refer & Earn',
  spin: 'Spin & Win',
};

/** "2026-12" → "December 2026". */
function monthWords(month: string): string {
  const d = new Date(`${month}-01T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? month : new Intl.DateTimeFormat('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(d);
}

/**
 * The app's rewards at a glance, for the owner (launch decision D8): on or off, this month's cost against its
 * budget, the Cheese Cash customers hold, and what waits for a decision. While rewards are off (as the setup leaves
 * them, D4) a banner says so.
 */
export default async function RewardsOverviewPage() {
  const user = await requireUser('/dashboard/rewards');
  if (!seesRewards(user)) return <NotOwner user={user} />;
  const got = await loadForOwner(user, (ctx) => adminSummary(ctx));
  if (!got.ok) return <NotReady user={user} title="Rewards" current="overview" message={got.message} />;
  const s = got.data;
  const on = s.settings.rewardsEnabled;
  const extras = [
    s.settings.spendEnabled ? 'Spending' : null,
    s.settings.welcomeEnabled ? 'Welcome gift' : null,
    // OWNER-CHECK: new 2026-12-08 (app launch offer)
    s.settings.launchOfferEnabled ? 'App launch offer' : null,
    s.settings.referEnabled ? 'Refer & Earn' : null,
    s.settings.levelsEnabled ? 'Levels (Cheesy Star, Crown Crust)' : null,
    s.settings.lateApologyEnabled ? 'Sorry credit' : null,
    s.settings.birthdayEnabled ? 'Birthday gift' : null,
  ].filter((x): x is string => x !== null);
  // A rewards server from before the birthday gift sends no birthday figures (the contract defaults them to zero).
  const birthday = s.birthday ?? { givenCents: 0, count: 0 };
  // Birthday gifts sit inside the Cashback budget; their own line shows while the gift is on or this month gave any.
  const showBirthday = s.settings.birthdayEnabled || birthday.count > 0;

  return (
    <RewardsShell user={user} title="Rewards" sub={`The app’s Cheese Cash · ${monthWords(s.month)}`} current="overview">
      {!on ? (
        <div role="status" className="mb-4 rounded-2xl border border-dash-line bg-dash-warn-bg px-4 py-3 text-dash-warn-text">
          <p className="font-semibold">Rewards are off. Turn them on after you approve the rates.</p>
          <Link href="/dashboard/rewards/settings" className="mt-1 inline-block text-sm font-semibold underline underline-offset-2">
            Check the rates
          </Link>
        </div>
      ) : null}

      <div className="mb-4 grid grid-cols-2 gap-2.5 lg:grid-cols-4">
        <StatTile
          label="Rewards"
          value={on ? 'On' : 'Off'}
          tone={on ? 'good' : 'warn'}
          sub={on ? (extras.length > 0 ? extras.join(', ') : 'Cashback only') : 'Nobody earns anything'}
          href="/dashboard/rewards/settings"
        />
        <StatTile
          label="This month’s cost"
          value={moneyWhole(s.budget.usedCents)}
          tone={s.budget.overLimit ? 'bad' : undefined}
          sub={`of a ${moneyWhole(s.budget.limitCents)} budget`}
        />
        <StatTile
          label="Cheese Cash customers hold"
          value={moneyWhole(s.liability.outstandingCents)}
          tone={s.liability.alert ? 'warn' : undefined}
          sub={s.liability.alert ? 'Over your warning level' : `Warning over ${pct(s.liability.alertBps)} of last month’s sales`}
        />
        <StatTile
          label="Held for you"
          value={count(s.heldCount)}
          tone={s.heldCount > 0 ? 'warn' : undefined}
          sub={s.heldCount === 1 ? 'Waiting for a decision' : 'Waiting for decisions'}
          href="/dashboard/rewards/queue"
        />
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card
          title="This month’s budget"
          sub={`${pct(s.budget.limitBps)} of the month’s app food sales`}
          action={s.budget.overLimit ? <Pill tone="bad">Over budget</Pill> : null}
        >
          <div className="text-sm">
            <Row label="App food sales this month" value={moneyWhole(s.budget.salesCents)} />
            {s.budget.lines.map((l) => (
              <Fragment key={l.key}>
                <Row label={BUDGET_WORD[l.key] ?? l.key} value={`${moneyWhole(l.usedCents)} of ${moneyWhole(l.limitCents)}`} />
                {/* OWNER-CHECK: new 2026-12-08 */}
                {l.key === 'cashback' && showBirthday ? <Row label="Birthday gifts" value={birthdayBudget(birthday)} muted /> : null}
              </Fragment>
            ))}
            <Row label="Total" value={`${moneyWhole(s.budget.usedCents)} of ${moneyWhole(s.budget.limitCents)}`} strong />
          </div>
          <Note>Sales are delivered app orders. A reward counts when it is given, even before it is spent.</Note>
        </Card>

        <Card title="Profit Guard" sub="Rewards never take an order below this margin">
          <div className="text-sm">
            <Row label="Lowest margin an order keeps" value={pct(s.guard.marginFloorBps)} />
            <Row label="Orders trimmed today" value={count(s.guard.trimmedOrdersToday)} />
            <Row label="Last month’s app food sales" value={moneyWhole(s.liability.lastMonthSalesCents)} muted />
          </div>
          <Note>
            Food costs come from{' '}
            <Link href="/dashboard/rewards/costs" className="font-semibold text-dash-ink underline underline-offset-2">
              Food costs
            </Link>
            ; an item without one uses {pct(s.settings.defaultFoodCostBps)} of its price.
          </Note>
        </Card>
      </div>
    </RewardsShell>
  );
}
