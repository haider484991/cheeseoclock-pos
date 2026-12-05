#!/usr/bin/env node
// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
// The migration for another schema and owner role: the test copy (role cheeseoclock_cftest, schema cftest) runs the
// SAME file as live with exactly two things changed, the owner role and the search_path line. Everything else (the
// tables, the ledger triggers, the role guard) is the live text, so the rehearsal tests what will run live.
//
//   node for-schema.mjs <0001_rewards.sql | 0001_rewards.down.sql> --role cheeseoclock_cftest --schema cftest > out.sql
//
// It stops if either anchor is not there exactly as expected, rather than writing a file that would run in public.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const LIVE_ROLE = 'cheeseoclock_web';
const LIVE_PATH = 'SET LOCAL search_path = public, pg_temp;';
const NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/**
 * @param {string} sql the live migration text
 * @param {{ role: string, schema: string }} target
 * @returns {string}
 */
export function migrationForSchema(sql, { role, schema }) {
  if (!NAME.test(role) || !NAME.test(schema)) throw new Error('role and schema must be plain lower-case names');
  if (sql.split(LIVE_PATH).length !== 2) throw new Error(`expected exactly one "${LIVE_PATH}" line`);
  const roleLine = `SET LOCAL ROLE ${LIVE_ROLE};`;
  if (sql.split(roleLine).length !== 2) throw new Error(`expected exactly one "${roleLine}" line`);
  const guard = `current_user <> '${LIVE_ROLE}'`;
  if (sql.split(guard).length !== 2) throw new Error(`expected exactly one role guard (${guard})`);
  return sql
    .replace(LIVE_PATH, `SET LOCAL search_path = ${schema}, pg_temp;`)
    .replace(roleLine, `SET LOCAL ROLE ${role};`)
    .replace(guard, `current_user <> '${role}'`)
    .split(`as ${LIVE_ROLE} (`)
    .join(`as ${role} (`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [file, ...rest] = process.argv.slice(2);
  const arg = (name) => {
    const i = rest.indexOf(`--${name}`);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const role = arg('role');
  const schema = arg('schema');
  if (!file || !role || !schema) {
    console.error('usage: node for-schema.mjs <migration.sql> --role <owner role> --schema <schema>');
    process.exit(2);
  }
  process.stdout.write(migrationForSchema(readFileSync(file, 'utf8'), { role, schema }));
}
