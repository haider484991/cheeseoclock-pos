'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { ErrorBox, MainButton, PLAIN_BUTTON, DANGER_BUTTON, postJson } from './form-bits';

/**
 * A held reward's decision: approve (pays what is held) or block; once decided, undo. Recorded with the owner's
 * dashboard login; the list reloads after.
 */
export function QueueActions({ id, status }: { id: string; status: 'held' | 'approved' | 'blocked' }) {
  const router = useRouter();
  const [busy, setBusy] = useState<null | 'approve' | 'block' | 'undo'>(null);
  const [error, setError] = useState<string | null>(null);

  async function act(action: 'approve' | 'block' | 'undo') {
    setBusy(action);
    setError(null);
    const r = await postJson(`/dashboard/api/rewards/queue/${encodeURIComponent(id)}`, { action });
    setBusy(null);
    if (!r.ok) return setError(r.message);
    router.refresh();
  }

  return (
    <div className="mt-2 space-y-2">
      <ErrorBox text={error} />
      {status === 'held' ? (
        <div className="flex gap-2">
          <MainButton type="button" busy={busy === 'approve'} disabled={busy !== null} onClick={() => void act('approve')} className="!py-2.5 !text-sm">
            Approve
          </MainButton>
          <button type="button" onClick={() => void act('block')} disabled={busy !== null} className={DANGER_BUTTON}>
            {busy === 'block' ? 'One moment…' : 'Block'}
          </button>
        </div>
      ) : (
        <button type="button" onClick={() => void act('undo')} disabled={busy !== null} className={PLAIN_BUTTON}>
          {busy === 'undo' ? 'One moment…' : 'Undo'}
        </button>
      )}
    </div>
  );
}
