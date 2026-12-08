import pg from 'pg';
import { SCHEMA_SQL } from './schema.js';

// BIGINT (int8) comes back as a string by default. Every value we store fits well inside 2^53, so parse to Number.
pg.types.setTypeParser(20, (value) => Number(value));

const MIGRATION_LOCK_ID = 727_001;

/** Normalises a driver result into { query, exec, transaction, close }, the same shape for Neon and PGlite. */
function wrapPglite(lite) {
  const rowsOf = (result) => result.rows.map(normaliseRow);
  return {
    async query(text, params = []) {
      return rowsOf(await lite.query(text, params));
    },
    async exec(text) {
      await lite.exec(text);
    },
    async transaction(fn) {
      return lite.transaction((tx) =>
        fn({ query: async (text, params = []) => rowsOf(await tx.query(text, params)) }),
      );
    },
    async close() {
      await lite.close();
    },
  };
}

function normaliseRow(row) {
  const out = {};
  for (const [key, value] of Object.entries(row)) out[key] = typeof value === 'bigint' ? Number(value) : value;
  return out;
}

/**
 * Opens a database. 'memory://' gives an in-process Postgres (PGlite) for tests.
 * Any other value is a Postgres connection string, e.g. a Neon pooled URL.
 */
export async function createDatabase(url) {
  if (url === 'memory://') {
    const { PGlite } = await import('@electric-sql/pglite');
    return wrapPglite(new PGlite());
  }
  const pool = new pg.Pool({ connectionString: url, max: 3, idleTimeoutMillis: 10_000 });
  return {
    async query(text, params = []) {
      return (await pool.query(text, params)).rows;
    },
    async exec(text) {
      await pool.query(text);
    },
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const tx = { query: async (text, params = []) => (await client.query(text, params)).rows };
        const result = await fn(tx);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
    async close() {
      await pool.end();
    },
  };
}

/**
 * Applies the schema in one transaction. The advisory lock stops two cold-starting
 * serverless instances from racing on CREATE TABLE. Statements run one at a time so
 * the same code works on Neon (node-postgres) and PGlite.
 */
export async function migrate(db) {
  const statements = SCHEMA_SQL.split(';').map((s) => s.trim()).filter(Boolean);
  await db.transaction(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_ID]);
    for (const statement of statements) await tx.query(statement);
  });
}
