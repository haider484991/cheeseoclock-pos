import { readdirSync, readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import type { PublishedMenu } from '@cheeseoclock/shared-types';

/**
 * Test databases for lib/rewards: PGlite (in memory) shaped like the live one. The role cheeseoclock_web exists and
 * owns the website's tables (db/schema.sql), so the rewards migrations (packages/rewards-server/migrations/000*.sql)
 * run unedited, their SET ROLE and role guard included. Tests then query as the superuser.
 */

const SITE_SCHEMA = () => readFileSync(new URL('../../../../db/schema.sql', import.meta.url), 'utf8');
export const REWARDS_MIGRATION = () =>
  readFileSync(new URL('../../../../../../packages/rewards-server/migrations/0001_rewards.sql', import.meta.url), 'utf8');
/** Phase 2 (APP CREDIT): web_orders.app_credit_cents and store_status.app_credit, schema version 2. */
export const APP_CREDIT_MIGRATION = () =>
  readFileSync(new URL('../../../../../../packages/rewards-server/migrations/0002_app_credit.sql', import.meta.url), 'utf8');
/** About you and the birthday gift: rw_customers' birthday and work columns, schema version 3. */
export const PROFILE_MIGRATION = () =>
  readFileSync(new URL('../../../../../../packages/rewards-server/migrations/0003_profile.sql', import.meta.url), 'utf8');

const MIGRATIONS = new URL('../../../../../../packages/rewards-server/migrations/', import.meta.url);
/**
 * Every rewards up-migration the synced package has, in order: 0001_rewards, 0002_app_credit, 0003_profile, and any
 * later one a sync brings (0004_deleted_welcome_devices: the code needs version 4 once it is synced), so the test
 * database is always at the version the synced server code needs. "NNNN_name.sql" only: the .down.sql files never match.
 */
export const REWARDS_UP_MIGRATIONS = (): string[] => readdirSync(MIGRATIONS).filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort();

export async function siteDb(options: { rewards: boolean }): Promise<PGlite> {
  const pg = new PGlite();
  await pg.exec(`CREATE ROLE cheeseoclock_web NOLOGIN; GRANT USAGE, CREATE ON SCHEMA public TO cheeseoclock_web;`);
  await pg.exec(`SET ROLE cheeseoclock_web; ${SITE_SCHEMA()}; RESET ROLE;`);
  if (options.rewards) {
    for (const file of REWARDS_UP_MIGRATIONS()) await pg.exec(readFileSync(new URL(file, MIGRATIONS), 'utf8'));
  }
  return pg;
}

/** The live menu of 5 Dec 2026 (GET /api/menu, public) with the stamps a stored settings block carries. */
export function liveMenu(): PublishedMenu {
  const menu = JSON.parse(readFileSync(new URL('./live-menu-2026-12-05.json', import.meta.url), 'utf8')) as PublishedMenu & {
    settings: Record<string, unknown>;
  };
  return {
    ...menu,
    settings: {
      ...menu.settings,
      settingsAt: '2026-12-05T08:00:00.000Z',
      settingsRev: 1,
      settingsTie: 0,
      deviceId: 'till-test',
    },
  } as PublishedMenu;
}

/** The live menu's ids used by the parity tests (fixtures/live-menu-2026-12-05.json). */
export const LIVE = {
  classicCrispyChicken: '01a0ed81-9d04-7554-a66f-e2a8e1046dd0',
  friesLarge: '01a0ed81-9d10-7554-a67c-da7832a3547b',
  friesRegular: '01a0ed81-9d0e-7554-a67a-f050b1ee9f45',
  crownCrustLarge: '01a0ed81-9cf9-7554-a663-ae9c1d3cca89',
  fajitaLarge: '01a0ed81-9ccf-7554-a638-5b32e0dbc2d2',
  pepperoniMedium: '01a0ed81-9cf0-7554-a65b-9b2c2df9e6f2',
  burgerDuo: '01a16cee-8683-722e-b6b9-0eb6cb14c3a5',
  largeAndChilled: '01a16cee-8678-722e-b6ad-5eab745918ea',
  nuggets: '01a0ed81-9d18-7554-a684-e95c10757562',
  drinkLitre: '01a1783b-b769-7cc0-ad76-10dfa7ba78d6',
  feeRs200: '01a0e339-93a6-755a-9369-d18ce711b89a',
  feeRs250: '01a0e339-93a7-755a-9369-ec6327453699',
  feeKorangi: 'c1395187-84b6-5ec7-9d31-0012a9d42f8e',
  pizzaCategory: '01a0ed81-9b87-7554-a5f6-e6da9acaed1c',
} as const;

/** Stores a menu as the till's publish does (site_menu row 1). */
export async function publishMenu(pg: PGlite, menu: PublishedMenu): Promise<void> {
  await pg.query(
    `INSERT INTO site_menu (id, menu_json, published_at) VALUES (1, $1, now())
     ON CONFLICT (id) DO UPDATE SET menu_json = EXCLUDED.menu_json`,
    [JSON.stringify(menu)],
  );
}

/**
 * The till's heartbeat as the live one was on 5 Dec 2026: open, pick-up on, and billing the delivery % and the
 * categories' own (the % themselves come from the stored block: 10% off, Pizza 20%). `ageMs` makes it stale;
 * `appCredit` is a phase-2 till that bills an app order's Cheese Cash (heartbeat 'app_credit').
 */
export async function heartbeat(
  pg: PGlite,
  options: { accepting?: boolean; ageMs?: number; appCredit?: boolean } = {},
): Promise<void> {
  await pg.query(
    `INSERT INTO store_status (id, accepting_orders, device_id, updated_at, pickup, pickup_discount_pct, delivery_discount, category_discount, app_credit)
     VALUES (1, $1, 'till-test', now() - ($2::int * interval '1 millisecond'), true, 10, true, true, $3)
     ON CONFLICT (id) DO UPDATE SET accepting_orders = EXCLUDED.accepting_orders, updated_at = EXCLUDED.updated_at,
       pickup = true, pickup_discount_pct = 10, delivery_discount = true, category_discount = true, app_credit = EXCLUDED.app_credit`,
    [options.accepting ?? true, options.ageMs ?? 0, options.appCredit ?? false],
  );
}
