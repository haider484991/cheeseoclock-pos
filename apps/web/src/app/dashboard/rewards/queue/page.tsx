import type { Metadata } from 'next';
import { adminQueue } from '@cheeseoclock/rewards-server';
import { NotOwner, NotReady, RewardsShell } from '@/components/dashboard/rewards/frame';
import { QueueActions } from '@/components/dashboard/rewards/QueueActions';
import { Card, Empty, Note, Pill, type Tone } from '@/components/dashboard/ui';
import { dayClock, money } from '@/lib/dashboard/format';
import { seesRewards } from '@/lib/dashboard/perms';
import { loadForOwner } from '@/lib/dashboard/rewards';
import { requireUser } from '@/lib/dashboard/session';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Held rewards' };

const STATUS: Record<'held' | 'approved' | 'blocked', { word: string; tone: Tone }> = {
  held: { word: 'Held', tone: 'warn' },
  approved: { word: 'Approved', tone: 'good' },
  blocked: { word: 'Blocked', tone: 'bad' },
};

/**
 * Welcome gifts and invites the rewards server held for the owner (same phone or network as another account, a
 * burst of invites): approve, block, or undo a decision of the last 7 days. Phones are masked. "Holding Rs X" is the
 * amount the server held (OwnerQueueItem.holdingCents), and approving pays exactly that: a welcome held while the app
 * launch offer runs holds its launch item's price, never the welcome gift setting.
 */
export default async function RewardsQueuePage() {
  const user = await requireUser('/dashboard/rewards/queue');
  if (!seesRewards(user)) return <NotOwner user={user} />;
  const got = await loadForOwner(user, (ctx) => adminQueue(ctx));
  if (!got.ok) return <NotReady user={user} title="Held for you" current="queue" message={got.message} />;
  const items = got.data.items;
  const held = items.filter((i) => i.status === 'held').length;
  return (
    <RewardsShell user={user} title="Held for you" sub={held === 0 ? 'Nothing waiting' : `${held} waiting for a decision`} current="queue">
      {items.length === 0 ? (
        <Empty title="Nothing held">A welcome gift or an invite that looks like the same person twice waits here for you.</Empty>
      ) : (
        <Card flush>
          <ul className="divide-y divide-dash-line">
            {items.map((i) => (
              <li key={i.id} className="px-4 py-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="font-medium text-dash-ink">
                      {i.kind === 'referral' ? `Invite from ${i.name ?? 'a customer'}` : 'Welcome gift'} · {i.phoneMasked}
                    </p>
                    <p className="text-sm text-dash-soft">{i.detail}</p>
                    <p className="text-xs text-dash-muted">
                      Holding {money(i.holdingCents)} · {dayClock(i.createdAt)}
                    </p>
                  </div>
                  <Pill tone={STATUS[i.status].tone}>{STATUS[i.status].word}</Pill>
                </div>
                <QueueActions id={i.id} status={i.status} />
              </li>
            ))}
          </ul>
        </Card>
      )}
      <Note>Approving pays what is held. Undo takes back what an approval paid, unless it was already spent.</Note>
    </RewardsShell>
  );
}
