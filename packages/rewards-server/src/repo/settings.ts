// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { RewardSettingsSchema, SAFE_FALLBACK_SETTINGS, type RewardSettings, type SettingsPatch } from '@cheeseoclock/rewards-shared';

import { date, int, json, text, type Db } from '../db';

/** The branch's stored settings row: the settings as the server runs them, who saved them last and when. */
export interface StoredSettings {
  settings: RewardSettings;
  /** Null when the branch has no row (a fresh database): the safe fallback is in force. */
  actor: string | null;
  updatedAt: Date | null;
}

/**
 * The branch's reward settings, failing closed (launch decision D4): no row yet means SAFE_FALLBACK_SETTINGS (every
 * switch off), and a stored row is read over it (a setting added in code later starts there: a new switch starts OFF).
 * The migration seeds the row with every switch off; the owner switches rewards on in the website admin.
 */
export async function loadSettingsRow(db: Db, branchId: string): Promise<StoredSettings> {
  const rows = await db.query<{ settings: unknown; actor: unknown; updated_at: unknown }>(
    'SELECT settings, actor, updated_at FROM rw_settings WHERE branch_id = $1',
    [branchId],
  );
  const row = rows[0];
  const stored = row ? json(row.settings) : null;
  if (!row || stored === null || typeof stored !== 'object') return { settings: SAFE_FALLBACK_SETTINGS, actor: null, updatedAt: null };
  // Only the keys this code knows: a row saved by newer code (a setting added later, then a rollback) still reads,
  // instead of failing the strict schema and taking every rewards endpoint down (12-08 review).
  const known = Object.fromEntries(Object.entries(stored).filter(([k]) => Object.hasOwn(SAFE_FALLBACK_SETTINGS, k)));
  return {
    settings: RewardSettingsSchema.parse({ ...SAFE_FALLBACK_SETTINGS, ...known }),
    actor: text(row.actor),
    updatedAt: date(row.updated_at),
  };
}

export async function loadSettings(db: Db, branchId: string): Promise<RewardSettings> {
  return (await loadSettingsRow(db, branchId)).settings;
}

/** Saves new settings with a history row: what changed, from what, by whom ('dash:<login id>', 'app:<id>') and why. */
export async function saveSettings(
  db: Db,
  args: { branchId: string; patch: SettingsPatch; previous: RewardSettings; next: RewardSettings; actor: string; reason: string; now: Date },
): Promise<void> {
  await db.query(
    `INSERT INTO rw_settings (branch_id, settings, actor, updated_at) VALUES ($1, $2::jsonb, $3, $4)
     ON CONFLICT (branch_id) DO UPDATE SET settings = EXCLUDED.settings, actor = EXCLUDED.actor, updated_at = EXCLUDED.updated_at`,
    [args.branchId, JSON.stringify(args.next), args.actor, args.now],
  );
  await db.query(
    `INSERT INTO rw_settings_history (branch_id, patch, previous, settings, actor, reason, created_at)
     VALUES ($1, $2::jsonb, $3::jsonb, $4::jsonb, $5, $6, $7)`,
    [args.branchId, JSON.stringify(args.patch), JSON.stringify(args.previous), JSON.stringify(args.next), args.actor, args.reason, args.now],
  );
}

/** One saved change of the settings, newest first in lists. */
export interface SettingsHistoryRow {
  id: string;
  at: Date;
  actor: string;
  reason: string;
  patch: Record<string, unknown>;
  previous: Record<string, unknown>;
}

export async function settingsHistory(db: Db, branchId: string, limit: number, before: Date | null): Promise<SettingsHistoryRow[]> {
  const rows = await db.query<{ id: unknown; created_at: unknown; actor: unknown; reason: unknown; patch: unknown; previous: unknown }>(
    `SELECT id, created_at, actor, reason, patch, previous FROM rw_settings_history
      WHERE branch_id = $1 AND ($2::timestamptz IS NULL OR created_at < $2::timestamptz)
      ORDER BY created_at DESC, id DESC LIMIT $3`,
    [branchId, before, limit],
  );
  return rows.map((r) => ({
    id: text(r.id),
    at: date(r.created_at),
    actor: text(r.actor),
    reason: text(r.reason),
    patch: (json(r.patch) ?? {}) as Record<string, unknown>,
    previous: (json(r.previous) ?? {}) as Record<string, unknown>,
  }));
}

/** The owner's food cost per till item (Profit Guard). Never leaves the server for the app. */
export async function loadItemCosts(db: Db, branchId: string): Promise<Map<string, number>> {
  const rows = await db.query<{ item_id: unknown; cost_cents: unknown }>(
    'SELECT item_id, cost_cents FROM rw_item_costs WHERE branch_id = $1',
    [branchId],
  );
  return new Map(rows.map((r) => [text(r.item_id), int(r.cost_cents)]));
}

export interface StoredItemCost {
  itemId: string;
  costCents: number;
  actor: string;
  updatedAt: Date;
}

export async function listItemCosts(db: Db, branchId: string): Promise<StoredItemCost[]> {
  const rows = await db.query<{ item_id: unknown; cost_cents: unknown; actor: unknown; updated_at: unknown }>(
    'SELECT item_id, cost_cents, actor, updated_at FROM rw_item_costs WHERE branch_id = $1 ORDER BY item_id',
    [branchId],
  );
  return rows.map((r) => ({ itemId: text(r.item_id), costCents: int(r.cost_cents), actor: text(r.actor), updatedAt: date(r.updated_at) }));
}

/** Sets (or, with null, clears: back to the default food cost share) one item's food cost. Returns the previous cost. */
export async function setItemCost(
  db: Db,
  args: { branchId: string; itemId: string; costCents: number | null; actor: string; now: Date },
): Promise<number | null> {
  const before = await db.query<{ cost_cents: unknown }>(
    'SELECT cost_cents FROM rw_item_costs WHERE branch_id = $1 AND item_id = $2 FOR UPDATE',
    [args.branchId, args.itemId],
  );
  const previous = before[0] ? int(before[0].cost_cents) : null;
  if (args.costCents === null) {
    await db.query('DELETE FROM rw_item_costs WHERE branch_id = $1 AND item_id = $2', [args.branchId, args.itemId]);
  } else {
    await db.query(
      `INSERT INTO rw_item_costs (branch_id, item_id, cost_cents, actor, updated_at) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (branch_id, item_id) DO UPDATE SET cost_cents = EXCLUDED.cost_cents, actor = EXCLUDED.actor, updated_at = EXCLUDED.updated_at`,
      [args.branchId, args.itemId, args.costCents, args.actor, args.now],
    );
  }
  return previous;
}
