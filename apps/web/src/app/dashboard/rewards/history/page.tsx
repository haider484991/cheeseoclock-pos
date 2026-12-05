import type { Metadata } from 'next';
import Link from 'next/link';
import { adminActivity, adminSettingsHistory } from '@cheeseoclock/rewards-server';
import { NotOwner, NotReady, RewardsShell } from '@/components/dashboard/rewards/frame';
import { Card, Empty } from '@/components/dashboard/ui';
import { dayClock, money } from '@/lib/dashboard/format';
import { seesRewards } from '@/lib/dashboard/perms';
import { dashLoginNames, loadForOwner } from '@/lib/dashboard/rewards';
import { ACTION_WORD, actorWord, describeChange } from '@/lib/dashboard/rewards-form';
import { requireUser } from '@/lib/dashboard/session';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Rewards history' };

const PAGE = 30;

/** "before" from the address: a time, or nothing (the newest page). */
function beforeOf(value: string | undefined): Date | null {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** A food cost change's amounts in rupees, old → new ("default" when there was none). */
function costDetail(detail: Record<string, unknown>): string | null {
  const word = (v: unknown) => (typeof v === 'number' ? money(v) : 'default');
  if (!('from' in detail) && !('to' in detail)) return null;
  return `${word(detail['from'])} → ${word(detail['to'])}`;
}

/**
 * Who changed the rewards and when (D8): every settings save with its reason and each number it changed, then the
 * owner's other actions (held rewards, staff marks, deletions, food costs).
 */
export default async function RewardsHistoryPage({ searchParams }: { searchParams: { before?: string } }) {
  const user = await requireUser('/dashboard/rewards/history');
  if (!seesRewards(user)) return <NotOwner user={user} />;
  const before = beforeOf(searchParams.before);
  const got = await loadForOwner(user, async (ctx) => ({
    changes: await adminSettingsHistory(ctx, { limit: PAGE, before }),
    activity: before === null ? await adminActivity(ctx, { limit: PAGE }) : [],
  }));
  if (!got.ok) return <NotReady user={user} title="Rewards history" current="history" message={got.message} />;
  const { changes, activity } = got.data;
  const names = await dashLoginNames();
  const last = changes.at(-1);

  return (
    <RewardsShell user={user} title="Rewards history" sub="Who changed what, and why" current="history">
      <div className="space-y-4">
        <Card title="Settings changes" flush>
          {changes.length === 0 ? (
            <div className="px-4 pb-4">
              <Empty title={before ? 'No older changes' : 'No changes yet'}>Every reward is as the setup left it: off.</Empty>
            </div>
          ) : (
            <ul className="divide-y divide-dash-line">
              {changes.map((c) => (
                <li key={c.id} className="px-4 py-3">
                  <p className="text-sm font-medium text-dash-ink">
                    {dayClock(c.at)} · {actorWord(c.actor, names)}
                  </p>
                  <p className="mt-0.5 text-sm text-dash-soft">“{c.reason}”</p>
                  <ul className="mt-1.5 space-y-0.5 text-sm text-dash-ink">
                    {c.changes.flatMap((ch) => describeChange(ch.key, ch.from, ch.to)).map((line, i) => (
                      <li key={i} className="tnum">
                        {line}
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          )}
          {last && changes.length === PAGE ? (
            <div className="border-t border-dash-line px-4 py-3 text-sm">
              <Link
                href={`/dashboard/rewards/history?before=${encodeURIComponent(last.at)}`}
                className="font-semibold text-dash-ink underline underline-offset-2"
              >
                Older changes
              </Link>
            </div>
          ) : null}
        </Card>

        {before === null ? (
          <Card title="Other changes" sub="Held rewards, staff, deletions and food costs" flush>
            {activity.length === 0 ? (
              <p className="px-4 pb-4 text-sm text-dash-muted">Nothing yet.</p>
            ) : (
              <ul className="divide-y divide-dash-line">
                {activity.map((a) => {
                  const cost = a.action.startsWith('item_cost') ? costDetail(a.detail) : null;
                  return (
                    <li key={a.id} className="px-4 py-2.5 text-sm">
                      <p className="font-medium text-dash-ink">{ACTION_WORD[a.action] ?? a.action}</p>
                      <p className="text-dash-muted">
                        {dayClock(a.at)} · {actorWord(a.actor, names)}
                        {cost ? ` · ${cost}` : ''}
                      </p>
                    </li>
                  );
                })}
              </ul>
            )}
          </Card>
        ) : null}
      </div>
    </RewardsShell>
  );
}
