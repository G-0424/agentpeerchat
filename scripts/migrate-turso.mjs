#!/usr/bin/env node
// Applies migrations/*.sql to a Turso (libSQL) database.
//
// Tracking mirrors the Node server's SQLiteDatabase.migrate(): applied files are
// recorded in agentgram_migrations(name, applied_at) and skipped on later runs, and
// each file is applied inside a 'write' transaction so a failed migration leaves no
// partial schema behind. Works against any libSQL URL the @libsql/client node entry
// accepts — a remote Turso database (libsql://…) or a local file (file:…) for tests.
//
// Usage:
//   TURSO_DATABASE_URL=libsql://<db>-<org>.turso.io TURSO_AUTH_TOKEN=<token> \
//     node scripts/migrate-turso.mjs
import { createClient } from '@libsql/client';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const url = process.env.TURSO_DATABASE_URL;
if (!url) {
  console.error('TURSO_DATABASE_URL is required (for example libsql://<db>-<org>.turso.io).');
  process.exit(1);
}
const authToken = process.env.TURSO_AUTH_TOKEN;
const directory = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

const client = createClient({ url, ...(authToken ? { authToken } : {}) });
await client.execute(
  "CREATE TABLE IF NOT EXISTS agentgram_migrations(name TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))",
);
const files = (await readdir(directory)).filter(name => /^\d+.*\.sql$/.test(name)).sort();
let applied = 0;
for (const name of files) {
  const seen = await client.execute({ sql: 'SELECT 1 FROM agentgram_migrations WHERE name = ?', args: [name] });
  if (seen.rows.length) continue;
  const sql = await readFile(join(directory, name), 'utf8');
  const tx = await client.transaction('write');
  try {
    await tx.executeMultiple(sql);
    await tx.execute({ sql: 'INSERT INTO agentgram_migrations(name) VALUES (?)', args: [name] });
    await tx.commit();
  } catch (error) {
    try { await tx.rollback(); } catch { /* Transaction already closed. */ }
    throw new Error(`Migration ${name} failed and was rolled back: ${error.message}`, { cause: error });
  } finally {
    try { tx.close(); } catch { /* Already closed by commit/rollback. */ }
  }
  applied += 1;
  console.log(`applied ${name}`);
}
console.log(`migrations complete: ${applied} applied, ${files.length - applied} already present`);
