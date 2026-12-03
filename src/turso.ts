// Turso (libSQL) storage adapter for the shared API.
//
// Implements exactly the D1 surface the codebase uses — prepare/bind/first/all/run,
// batch and exec — with the same result shape as server/sqlite.mjs
// ({ success, results, meta: { changes, last_row_id, duration } }), so business code
// does not change. cloudflare.ts swaps env.DB for this adapter only when the
// TURSO_DATABASE_URL secret is present; without it the native D1 binding is used,
// which keeps the fallback path and the project's own tests untouched.
//
// Differences from D1 that are intentionally normalized here:
// - libSQL can return INTEGER values as bigint (we pin intMode: 'bigint' so large
//   values never throw); every bigint is converted back to number. This database
//   only stores seq/rowid/COUNT-scale integers, so the conversion is exact.
// - batch() runs inside a libSQL 'write' transaction and rolls back on any failure,
//   matching D1's atomic-batch semantics that store.ts relies on.
import { createClient } from '@libsql/client/web';
import type { Client, InValue, ResultSet, Transaction } from '@libsql/client/web';

export interface AgentResult<T = Record<string, unknown>> {
  success: boolean;
  results: T[];
  meta: { changes: number; last_row_id: number; duration: number };
}

export interface AgentPreparedStatement {
  bind(...values: unknown[]): AgentPreparedStatement;
  first<T = Record<string, unknown>>(column?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<AgentResult<T>>;
  run(): Promise<AgentResult>;
}

export interface AgentDatabase {
  prepare(sql: string): AgentPreparedStatement;
  batch(statements: AgentPreparedStatement[]): Promise<AgentResult[]>;
  exec(sql: string): Promise<{ count: number; duration: number }>;
}

type Executor = Client | Transaction;

// The API only ever binds strings, numbers and nulls; booleans and byte arrays are
// mapped the way D1 maps them (0/1, blob) so callers never notice the swap.
function toValue(value: unknown): InValue {
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  throw new Error('Unsupported bind value for the Turso adapter.');
}

function toResult(rs: ResultSet): AgentResult {
  const results = rs.columns.length
    ? rs.rows.map(row => {
        const out: Record<string, unknown> = {};
        rs.columns.forEach((name, index) => {
          const value = row[index];
          out[name] = typeof value === 'bigint' ? Number(value) : value;
        });
        return out;
      })
    : [];
  return {
    success: true,
    results,
    meta: {
      changes: rs.rowsAffected,
      last_row_id: rs.lastInsertRowid === undefined ? 0 : Number(rs.lastInsertRowid),
      duration: 0,
    },
  };
}

class TursoPreparedStatement implements AgentPreparedStatement {
  constructor(
    private database: TursoDatabase,
    private sql: string,
    private values: unknown[] = [],
  ) {}

  bind(...values: unknown[]): TursoPreparedStatement {
    return new TursoPreparedStatement(this.database, this.sql, values);
  }

  async first<T = Record<string, unknown>>(column?: string): Promise<T | null> {
    const { results } = await this.executeWith(this.database.client);
    const row = results[0];
    return row ? ((column === undefined ? row : row[column]) as T) : null;
  }

  async all<T = Record<string, unknown>>(): Promise<AgentResult<T>> {
    return this.executeWith(this.database.client) as Promise<AgentResult<T>>;
  }

  async run(): Promise<AgentResult> {
    return this.executeWith(this.database.client);
  }

  async executeWith(executor: Executor): Promise<AgentResult> {
    const rs = await executor.execute({ sql: this.sql, args: this.values.map(toValue) });
    return toResult(rs);
  }
}

export class TursoDatabase implements AgentDatabase {
  readonly client: Client;

  constructor(url: string, authToken?: string) {
    this.client = createClient({ url, authToken, intMode: 'bigint' });
  }

  prepare(sql: string): TursoPreparedStatement {
    return new TursoPreparedStatement(this, sql);
  }

  async batch(statements: AgentPreparedStatement[]): Promise<AgentResult[]> {
    const tx = await this.client.transaction('write');
    try {
      const results: AgentResult[] = [];
      for (const statement of statements) {
        if (!(statement instanceof TursoPreparedStatement)) {
          throw new Error('Turso adapter batch() only accepts statements prepared by the same adapter.');
        }
        results.push(await statement.executeWith(tx));
      }
      await tx.commit();
      return results;
    } catch (error) {
      try { await tx.rollback(); } catch { /* Transaction already closed. */ }
      throw error;
    } finally {
      try { tx.close(); } catch { /* Already closed by commit/rollback. */ }
    }
  }

  async exec(sql: string): Promise<{ count: number; duration: number }> {
    await this.client.executeMultiple(sql);
    return { count: 0, duration: 0 };
  }
}

// One adapter per (url, token) pair per isolate; creating a libSQL HTTP client is
// cheap, but reusing it avoids rebuilding the config on every request.
const cache = new Map<string, TursoDatabase>();

export interface TursoEnv {
  TURSO_DATABASE_URL?: string;
  TURSO_AUTH_TOKEN?: string;
}

// Returns null when Turso is not configured, so callers keep the native D1 binding.
export function tursoDatabase(env: TursoEnv): TursoDatabase | null {
  const url = env.TURSO_DATABASE_URL;
  if (!url) return null;
  const key = `${url}\n${env.TURSO_AUTH_TOKEN ?? ''}`;
  let database = cache.get(key);
  if (!database) {
    database = new TursoDatabase(url, env.TURSO_AUTH_TOKEN);
    cache.set(key, database);
  }
  return database;
}
