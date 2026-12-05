// Runs one SQL file against a database, as psql -v ON_ERROR_STOP=1 -f would, for PCs without psql (6 Dec 2026).
// The file is sent as one simple-protocol query, so its own BEGIN/COMMIT, SET LOCAL lines and $$ bodies run as
// written, and the first error stops it with nothing kept. The database address is read from a file, never typed.
//
//   node apps/web/scripts/run-sql-file.mjs --db-url-file <file with the database address> <file.sql>
//
// It prints who it connected as and the file's notices; it never prints the address.
import { readFileSync } from 'node:fs';
import postgres from 'postgres';

const args = process.argv.slice(2);
const at = args.indexOf('--db-url-file');
const urlFile = at >= 0 ? args[at + 1] : undefined;
const sqlFile = args.find((a, i) => i !== at && i !== at + 1);
if (!urlFile || !sqlFile) {
  console.error('usage: node apps/web/scripts/run-sql-file.mjs --db-url-file <file> <file.sql>');
  process.exit(2);
}

// As lib/db.ts and move-website-database.mjs: no libpq words in the address (postgres.js would send them as startup
// parameters and the login is refused), and TLS always, except to this PC.
const address = new URL(readFileSync(urlFile, 'utf8').trim());
address.search = '';
const local = ['localhost', '127.0.0.1', '[::1]'].includes(address.hostname);
const text = readFileSync(sqlFile, 'utf8');
// Supabase's pooler hangs on pipelined statements (lib/db.ts): one at a time, no prepared statements.
const sql = postgres(address.toString(), {
  ssl: local ? false : 'require',
  max: 1,
  prepare: false,
  max_pipeline: 0,
  connect_timeout: 20,
  onnotice: (n) => console.log(`notice: ${n.message}`),
});

let failed = false;
try {
  const [who] = await sql`SELECT current_user AS role, current_database() AS db`;
  console.log(`connected as ${who?.role} to ${who?.db}${local ? ' (this PC)' : ' over TLS'}`);
  await sql.unsafe(text).simple();
  console.log(`ran ${sqlFile}`);
} catch (e) {
  failed = true;
  console.error(`stopped: ${e instanceof Error ? e.message : String(e)}`);
} finally {
  await sql.end({ timeout: 5 });
}
process.exit(failed ? 1 : 0);
