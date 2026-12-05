import type { ReactNode } from 'react';
import { cx } from '../ui';

/**
 * The Rewards section's form pieces (the dashboard's own look, as AuthForms): its boxes, its one gold button, and
 * the website's own words when it refuses or saves. No hooks here: the forms that use them are client components.
 */

export const INPUT =
  'mt-1 block w-full rounded-xl border border-dash-line bg-dash-surface px-3.5 py-2.5 text-base text-dash-ink placeholder:text-dash-muted focus:border-dash-ink focus:outline-none disabled:bg-dash-sunk disabled:text-dash-muted';
export const LABEL = 'block text-sm font-medium text-dash-soft';
export const PLAIN_BUTTON =
  'rounded-xl border border-dash-line bg-dash-surface px-4 py-2.5 text-sm font-semibold text-dash-ink hover:border-dash-axis disabled:opacity-60';
export const DANGER_BUTTON =
  'rounded-xl border border-dash-line bg-dash-surface px-4 py-2.5 text-sm font-semibold text-dash-bad-text hover:border-dash-axis disabled:opacity-60';

export function MainButton({
  busy,
  children,
  type = 'submit',
  onClick,
  disabled,
  className,
}: {
  busy: boolean;
  children: ReactNode;
  type?: 'submit' | 'button';
  onClick?: () => void;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <button
      type={type}
      onClick={onClick}
      disabled={busy || disabled}
      className={cx(
        'rounded-xl bg-dash-accent px-5 py-3 text-base font-semibold text-dash-accent-ink transition active:scale-[0.99] disabled:opacity-60',
        className,
      )}
    >
      {busy ? 'One moment…' : children}
    </button>
  );
}

export function ErrorBox({ text }: { text: string | null }) {
  if (!text) return null;
  return (
    <p role="alert" className="rounded-xl bg-dash-bad-bg px-3.5 py-2.5 text-sm font-medium text-dash-bad-text">
      {text}
    </p>
  );
}

export function DoneBox({ text }: { text: string | null }) {
  if (!text) return null;
  return (
    <p role="status" className="rounded-xl bg-dash-good-bg px-3.5 py-2.5 text-sm font-medium text-dash-good-text">
      {text}
    </p>
  );
}

/** POST JSON to the dashboard's own API (the cookie never leaves /dashboard): ok, data, or its words. */
export async function postJson<T = unknown>(path: string, body: unknown): Promise<{ ok: true; data: T } | { ok: false; message: string }> {
  try {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
      credentials: 'same-origin',
    });
    const json = (await res.json().catch(() => ({}))) as { ok?: boolean; data?: T; message?: string };
    if (res.ok && json.ok === true) return { ok: true, data: json.data as T };
    return { ok: false, message: json.message ?? 'That did not work. Try again.' };
  } catch {
    return { ok: false, message: 'No connection. Check the phone’s internet and try again.' };
  }
}
