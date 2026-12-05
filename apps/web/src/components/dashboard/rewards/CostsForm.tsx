'use client';

import { useRouter } from 'next/navigation';
import { useMemo, useState, type FormEvent } from 'react';
import { money } from '@/lib/dashboard/format';
import { bpsToPercentText, centsToRupeesText, rupeesToCents } from '@/lib/dashboard/rewards-form';
import { Card, cx } from '../ui';
import { DoneBox, ErrorBox, INPUT, MainButton, postJson } from './form-bits';

/** One till item as the food cost form shows it. */
export interface CostRow {
  itemId: string;
  name: string;
  category: string;
  priceCents: number;
  /** The till's plate cost (its Costing), or null. */
  tillCostCents: number | null;
  /** The food cost saved for rewards, or null (the default share). */
  savedCents: number | null;
}

/** What a box stands for: paisa, null (empty: back to the default share), or 'bad'. */
function parse(text: string): number | null | 'bad' {
  if (text.trim() === '') return null;
  return rupeesToCents(text) ?? 'bad';
}

/**
 * The food cost of each till item for Profit Guard. A box starts with the saved cost, else the till's own plate
 * cost (marked "from the till, not saved"); empty means the default share of the price. One Save sends every
 * changed box.
 */
export function CostsForm({ rows, defaultFoodCostBps }: { rows: CostRow[]; defaultFoodCostBps: number }) {
  const router = useRouter();
  const [texts, setTexts] = useState<Record<string, string>>(() =>
    Object.fromEntries(rows.map((r) => [r.itemId, r.savedCents !== null ? centsToRupeesText(r.savedCents) : r.tillCostCents !== null ? centsToRupeesText(r.tillCostCents) : ''])),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const changes = useMemo(() => {
    const out: Array<{ itemId: string; costCents: number | null }> = [];
    for (const r of rows) {
      const v = parse(texts[r.itemId] ?? '');
      if (v !== 'bad' && v !== r.savedCents) out.push({ itemId: r.itemId, costCents: v });
    }
    return out;
  }, [rows, texts]);
  const bad = rows.filter((r) => parse(texts[r.itemId] ?? '') === 'bad').map((r) => r.itemId);

  const categories = useMemo(() => {
    const out: Array<{ name: string; rows: CostRow[] }> = [];
    for (const r of rows) {
      const last = out.at(-1);
      if (last && last.name === r.category) last.rows.push(r);
      else out.push({ name: r.category, rows: [r] });
    }
    return out;
  }, [rows]);

  async function save(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setDone(null);
    if (bad.length > 0) return setError('Fix the boxes marked in red: an amount in rupees, or empty.');
    if (changes.length === 0) return setError('Nothing has changed.');
    setBusy(true);
    const r = await postJson('/dashboard/api/rewards/costs', { items: changes });
    setBusy(false);
    if (!r.ok) return setError(r.message);
    setDone(`Saved ${changes.length} food cost${changes.length === 1 ? '' : 's'}.`);
    router.refresh();
  }

  const share = `${bpsToPercentText(defaultFoodCostBps)}%`;
  return (
    <form onSubmit={save} className="space-y-4" noValidate>
      {categories.map((c, ci) => (
        <Card key={`${c.name}-${ci}`} title={c.name} flush>
          <ul className="divide-y divide-dash-line">
            {c.rows.map((r) => {
              const text = texts[r.itemId] ?? '';
              const v = parse(text);
              const fromTill = r.savedCents === null && r.tillCostCents !== null && v === r.tillCostCents;
              const id = `cost-${r.itemId}`;
              const fallback = Math.round((r.priceCents * defaultFoodCostBps) / 10_000);
              return (
                <li key={r.itemId} className="flex items-start justify-between gap-3 px-4 py-3">
                  <label htmlFor={id} className="min-w-0 text-sm">
                    <span className="block font-medium text-dash-ink">{r.name}</span>
                    <span className="block text-dash-muted">
                      Price {money(r.priceCents)} · {r.tillCostCents !== null ? `till cost ${money(r.tillCostCents)}` : 'no till cost'}
                    </span>
                    {fromTill ? <span className="block text-xs font-medium text-dash-warn-text">From the till, not saved</span> : null}
                    {v === null ? <span className="block text-xs text-dash-muted">Empty: {share} of the price ({money(fallback)})</span> : null}
                  </label>
                  <div className="relative w-32 shrink-0">
                    <span className="pointer-events-none absolute inset-y-0 left-0 mt-1 flex items-center pl-3 text-sm text-dash-muted">Rs</span>
                    <input
                      id={id}
                      inputMode="decimal"
                      value={text}
                      aria-invalid={v === 'bad' ? true : undefined}
                      onChange={(ev) => setTexts((t) => ({ ...t, [r.itemId]: ev.target.value }))}
                      className={cx(INPUT, 'pl-9 text-right tnum', v === 'bad' && 'border-dash-bad-text')}
                    />
                  </div>
                </li>
              );
            })}
          </ul>
        </Card>
      ))}
      <Card title="Save" sub={changes.length === 0 ? 'Nothing changed yet' : `${changes.length} food cost${changes.length === 1 ? '' : 's'} to save`}>
        <div className="space-y-3">
          <ErrorBox text={error} />
          <DoneBox text={done} />
          <MainButton busy={busy} className="w-full sm:w-auto">
            Save food costs
          </MainButton>
        </div>
      </Card>
    </form>
  );
}
