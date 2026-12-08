'use client';

import { useRouter } from 'next/navigation';
import { useMemo, useState, type FormEvent } from 'react';
import type { RewardSettings } from '@cheeseoclock/rewards-shared';
import {
  SETTING_GROUPS,
  fieldText,
  formatValue,
  lockedReason,
  parseField,
  pathKey,
  settingsPatch,
  spendNote,
  spendWaits,
  spinNote,
  turnsRewardsOn,
  valueAt,
  withValueAt,
  type SettingField,
} from '@/lib/dashboard/rewards-form';
import { Card, cx } from '../ui';
import { DoneBox, ErrorBox, INPUT, LABEL, MainButton, PLAIN_BUTTON, postJson } from './form-bits';

/**
 * Every rewards setting in plain words (lib/dashboard/rewards-form.ts), the owner's reason, and one Save. Only what
 * changed is sent (a group whole); the rewards server checks it all again and keeps a history row with the owner's
 * dashboard login. Switching rewards on asks first. Spin & Win is locked unless the Worker clears it; under the Spend switch, whether the
 * till bills Cheese Cash yet (`tillBillsCredit`, the till that last beat announced 'app_credit'); under the Spin switch,
 * what it still waits for (its prizes are Cheese Cash, so it runs only while customers can spend them).
 * The credit switches (welcome, app launch offer, refer, sorry credit, birthday) are greyed out while the form's Spend
 * switch is off, because the rewards server refuses them then; one already on can still go off. The Birthday gift group
 * carries the nightly job's status line (`nightly`, worked out on the server page), red when the job has stopped, because
 * that job is the only thing that pays the gift. The app launch offer's last day is a day picker that may be left
 * empty (no end date).
 */

const UNIT: Partial<Record<SettingField['kind'], string>> = {
  percent: '%',
  rupees: 'Rs',
  days: 'days',
  minutes: 'min',
  count: '',
};

function initialTexts(settings: RewardSettings): Record<string, string> {
  const out: Record<string, string> = {};
  for (const g of SETTING_GROUPS) for (const f of g.fields) out[pathKey(f.path)] = fieldText(f, valueAt(settings, f.path));
  return out;
}

function initialSwitches(settings: RewardSettings): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const g of SETTING_GROUPS) for (const f of g.fields) if (f.kind === 'switch') out[pathKey(f.path)] = valueAt(settings, f.path) === true;
  return out;
}

/** The settings the boxes stand for, and each box that is not a number it can take. */
function build(
  settings: RewardSettings,
  texts: Record<string, string>,
  switches: Record<string, boolean>,
  spinCleared: boolean,
): { next: RewardSettings; errors: Record<string, string> } {
  let next = settings;
  const errors: Record<string, string> = {};
  for (const g of SETTING_GROUPS) {
    for (const f of g.fields) {
      const key = pathKey(f.path);
      const locked = lockedReason(f, spinCleared) !== null;
      if (f.kind === 'switch') {
        const was = valueAt(settings, f.path) === true;
        const now = switches[key] === true;
        // A locked switch only ever goes off.
        if (locked && now) continue;
        if (now !== was) next = withValueAt(next, f.path, now);
        continue;
      }
      if (locked) continue;
      const parsed = parseField(f, texts[key] ?? '');
      if ('error' in parsed) errors[key] = parsed.error;
      else next = withValueAt(next, f.path, parsed.value);
    }
  }
  return { next, errors };
}

export function SettingsForm({
  settings,
  proposals,
  tillBillsCredit = false,
  spinCleared = false,
  nightly = null,
}: {
  settings: RewardSettings;
  proposals: RewardSettings;
  tillBillsCredit?: boolean;
  /** REWARDS_SPIN_CLEARED on the Worker: Spin & Win may be switched on here. */
  spinCleared?: boolean;
  /** The nightly job's status line for the Birthday gift group (nightlyNote), or null to leave it out. */
  nightly?: { text: string; stale: boolean } | null;
}) {
  const router = useRouter();
  const [texts, setTexts] = useState(() => initialTexts(settings));
  const [switches, setSwitches] = useState(() => initialSwitches(settings));
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [shownErrors, setShownErrors] = useState<Record<string, string>>({});

  const { next, errors } = useMemo(() => build(settings, texts, switches, spinCleared), [settings, texts, switches, spinCleared]);
  const patch = useMemo(() => settingsPatch(settings, next), [settings, next]);
  const changed = Object.keys(patch).length;

  async function save(e?: FormEvent) {
    e?.preventDefault();
    setError(null);
    setDone(null);
    setShownErrors(errors);
    if (Object.keys(errors).length > 0) return setError('Fix the boxes marked in red.');
    if (changed === 0) return setError('Nothing has changed.');
    if (reason.trim().length === 0) return setError('Say why you are making this change.');
    if (turnsRewardsOn(settings, patch) && !confirming) {
      setConfirming(true);
      return;
    }
    setBusy(true);
    const r = await postJson('/dashboard/api/rewards/settings', { patch, reason: reason.trim() });
    setBusy(false);
    setConfirming(false);
    if (!r.ok) return setError(r.message);
    setReason('');
    setDone('Saved. The app uses the new settings now.');
    router.refresh();
  }

  return (
    <form onSubmit={save} className="space-y-4" noValidate>
      {SETTING_GROUPS.map((g) => (
        <Card key={g.id} title={g.title} sub={g.locked}>
          {g.id === 'birthday' && nightly ? (
            <p role="status" className={cx('mb-3 text-sm', nightly.stale ? 'font-medium text-dash-bad-text' : 'text-dash-muted')}>
              {nightly.text}
            </p>
          ) : null}
          <div className="grid grid-cols-1 gap-x-4 gap-y-3 sm:grid-cols-2">
            {g.fields.map((f) => {
              const key = pathKey(f.path);
              const id = `rw-${key.replace(/\./g, '-')}`;
              const locked = lockedReason(f, spinCleared);
              const plan = valueAt(proposals, f.path);
              const showPlan = JSON.stringify(plan) !== JSON.stringify(valueAt(settings, f.path)) && plan !== undefined;
              // Worked out from the boxes as they are now, so the line moves as the owner types.
              const help = f.liveHelp ? f.liveHelp(next) : f.help;
              if (f.kind === 'switch') {
                const on = switches[key] === true;
                // A credit switch can't go on while Spend is off in the form (its help line already says so).
                const disabled = (locked !== null || spendWaits(f, switches.spendEnabled === true)) && !on;
                // While the server lock shows, that is the reason; once cleared and switched on, say what the wheel still waits for.
                const spinWaits = key === 'spinEnabled' && !locked && on ? spinNote(tillBillsCredit, switches.spendEnabled === true) : null;
                return (
                  <div key={key} className="flex items-start justify-between gap-3 rounded-xl border border-dash-line px-3.5 py-3 sm:col-span-2">
                    <label htmlFor={id} className="min-w-0">
                      <span className="block font-medium text-dash-ink">{f.label}</span>
                      {locked ? <span className="block text-xs text-dash-muted">{locked}</span> : null}
                      {help && !locked ? <span className="block text-xs text-dash-muted">{help}</span> : null}
                      {key === 'spendEnabled' ? <span className="block text-xs text-dash-muted">{spendNote(tillBillsCredit)}</span> : null}
                      {spinWaits ? <span className="block text-xs text-dash-muted">{spinWaits}</span> : null}
                    </label>
                    <input
                      id={id}
                      type="checkbox"
                      role="switch"
                      checked={on}
                      disabled={disabled}
                      onChange={(ev) => setSwitches((s) => ({ ...s, [key]: ev.target.checked }))}
                      className="mt-1 h-6 w-6 shrink-0 accent-[var(--d-accent)] disabled:opacity-50"
                    />
                  </div>
                );
              }
              const unit = UNIT[f.kind];
              const bad = shownErrors[key];
              return (
                <div key={key}>
                  <label htmlFor={id} className={LABEL}>
                    {f.label}
                  </label>
                  <div className="relative">
                    {unit === 'Rs' ? <span className="pointer-events-none absolute inset-y-0 left-0 mt-1 flex items-center pl-3.5 text-dash-muted">Rs</span> : null}
                    <input
                      id={id}
                      type={f.kind === 'date' || f.kind === 'optionalDate' ? 'date' : 'text'}
                      inputMode={
                        f.kind === 'date' || f.kind === 'optionalDate' || f.kind === 'dayList'
                          ? undefined
                          : f.kind === 'rupees' || f.kind === 'percent'
                            ? 'decimal'
                            : 'numeric'
                      }
                      value={texts[key] ?? ''}
                      disabled={locked !== null}
                      aria-invalid={bad ? true : undefined}
                      aria-describedby={bad ? `${id}-error` : undefined}
                      onChange={(ev) => setTexts((t) => ({ ...t, [key]: ev.target.value }))}
                      className={cx(INPUT, unit === 'Rs' && 'pl-11', unit && unit !== 'Rs' && 'pr-14', bad && 'border-dash-bad-text')}
                    />
                    {unit && unit !== 'Rs' ? (
                      <span className="pointer-events-none absolute inset-y-0 right-0 mt-1 flex items-center pr-3.5 text-sm text-dash-muted">{unit}</span>
                    ) : null}
                  </div>
                  {bad ? (
                    <p id={`${id}-error`} className="mt-1 text-xs font-medium text-dash-bad-text">
                      {bad}
                    </p>
                  ) : null}
                  {help ? <p className="mt-1 text-xs text-dash-muted">{help}</p> : null}
                  {showPlan ? <p className="mt-0.5 text-xs text-dash-muted">Plan: {formatValue(f, plan)}</p> : null}
                </div>
              );
            })}
          </div>
        </Card>
      ))}

      <Card title="Save" sub={changed === 0 ? 'Nothing changed yet' : `${changed} setting${changed === 1 ? '' : 's'} changed`}>
        <div className="space-y-3">
          <ErrorBox text={error} />
          <DoneBox text={done} />
          <div>
            <label htmlFor="rw-reason" className={LABEL}>
              Why (kept in the history)
            </label>
            <input id="rw-reason" value={reason} maxLength={200} onChange={(ev) => setReason(ev.target.value)} className={INPUT} />
          </div>
          {confirming ? (
            <div role="alertdialog" aria-labelledby="rw-confirm" className="rounded-xl border border-dash-line bg-dash-warn-bg px-3.5 py-3 text-dash-warn-text">
              <p id="rw-confirm" className="font-semibold">
                Turn rewards on for every customer?
              </p>
              <p className="mt-0.5 text-sm">Customers start earning at these rates straight away.</p>
              <div className="mt-3 flex flex-col gap-2 sm:flex-row">
                <MainButton busy={busy}>Yes, turn rewards on</MainButton>
                <button type="button" onClick={() => setConfirming(false)} disabled={busy} className={PLAIN_BUTTON}>
                  Not yet
                </button>
              </div>
            </div>
          ) : (
            <MainButton busy={busy} className="w-full sm:w-auto">
              Save changes
            </MainButton>
          )}
        </div>
      </Card>
    </form>
  );
}
