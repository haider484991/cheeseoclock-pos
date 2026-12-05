// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { addDays } from '../time';
import type { RewardSettings } from '../settings';
import { lotStates, type LedgerEntry, type NewLedgerEntry } from './wallet';

/**
 * Cashback and referral earnings end `earnedExpiryDays` after the customer's latest delivered order
 * (each delivered order extends all of it). Null when the customer has no delivered order.
 */
export function activityExpiresAt(lastDeliveredAt: Date | null, settings: RewardSettings): Date | null {
  return lastDeliveredAt === null ? null : addDays(lastDeliveredAt, settings.earnedExpiryDays);
}

/** `lapse` rows for every lot that has ended with credit left. Pending (unreleased) earnings never lapse. */
export function lapsesDue(entries: readonly LedgerEntry[], now: Date, activityExpiry: Date | null): NewLedgerEntry[] {
  return lotStates(entries, now, activityExpiry)
    .filter((lot) => lot.status === 'expired')
    .map((lot) => ({
      kind: 'lapse',
      bucket: lot.bucket,
      amountCents: -lot.remainingCents,
      lotId: lot.lotId,
      createdAt: now,
      availableAt: null,
      expiresAt: null,
      refs: {},
    }));
}

/** Reminder moments before an end date: 14 and 3 days before by default, earliest first. */
export function reminderDates(expiresAt: Date, settings: RewardSettings): Date[] {
  return [...settings.expiryReminderDays].sort((a, b) => b - a).map((d) => addDays(expiresAt, -d));
}

export interface ExpiryReminder {
  expiresAt: Date;
  amountCents: number;
  daysBefore: number;
}

/** Reminders whose moment fell in (since, now]: one per end date with credit still available. */
export function remindersDue(args: {
  entries: readonly LedgerEntry[];
  since: Date;
  now: Date;
  activityExpiry: Date | null;
  settings: RewardSettings;
}): ExpiryReminder[] {
  const byEnd = new Map<number, number>();
  for (const lot of lotStates(args.entries, args.now, args.activityExpiry)) {
    if (lot.status !== 'available' || lot.expiresAt === null) continue;
    const key = lot.expiresAt.getTime();
    byEnd.set(key, (byEnd.get(key) ?? 0) + lot.remainingCents);
  }
  const out: ExpiryReminder[] = [];
  for (const [end, amount] of byEnd) {
    const expiresAt = new Date(end);
    for (const daysBefore of args.settings.expiryReminderDays) {
      const at = addDays(expiresAt, -daysBefore).getTime();
      if (at > args.since.getTime() && at <= args.now.getTime()) out.push({ expiresAt, amountCents: amount, daysBefore });
    }
  }
  return out.sort((a, b) => a.expiresAt.getTime() - b.expiresAt.getTime() || b.daysBefore - a.daysBefore);
}
