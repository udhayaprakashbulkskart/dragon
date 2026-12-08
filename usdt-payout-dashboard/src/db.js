import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/*
 * Money is stored as integers: INR in paise (amount_paise, inr_paise) and USDT
 * in micro-USDT (*_micro). The ledger is append-only. Balances are derived from it.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS merchants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  merchant_id INTEGER NOT NULL REFERENCES merchants(id),
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS quotes (
  id TEXT PRIMARY KEY,
  merchant_id INTEGER NOT NULL REFERENCES merchants(id),
  network TEXT NOT NULL,
  inr_paise INTEGER NOT NULL,
  market_rate REAL NOT NULL,
  rate_source TEXT NOT NULL,
  effective_rate REAL NOT NULL,
  markup_bps INTEGER NOT NULL,
  usdt_gross_micro INTEGER NOT NULL,
  network_fee_micro INTEGER NOT NULL,
  usdt_net_micro INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS withdrawals (
  id TEXT PRIMARY KEY,
  merchant_id INTEGER NOT NULL REFERENCES merchants(id),
  quote_id TEXT NOT NULL UNIQUE REFERENCES quotes(id),
  idempotency_key TEXT NOT NULL,
  network TEXT NOT NULL,
  address TEXT NOT NULL,
  inr_paise INTEGER NOT NULL,
  effective_rate REAL NOT NULL,
  usdt_gross_micro INTEGER NOT NULL,
  network_fee_micro INTEGER NOT NULL,
  usdt_net_micro INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'completed', 'failed')),
  provider TEXT NOT NULL,
  tx_hash TEXT,
  failure_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (merchant_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS withdrawals_by_status ON withdrawals (status, created_at);

CREATE TABLE IF NOT EXISTS ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  merchant_id INTEGER NOT NULL REFERENCES merchants(id),
  kind TEXT NOT NULL CHECK (kind IN ('topup', 'withdrawal_debit', 'withdrawal_refund')),
  amount_paise INTEGER NOT NULL,
  withdrawal_id TEXT REFERENCES withdrawals(id),
  memo TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ledger_by_merchant ON ledger (merchant_id, id);
`;

/** Opens (and creates, if needed) the database and applies the schema. Pass ':memory:' for tests. */
export function openDatabase(path) {
  let target = path;
  if (path !== ':memory:') {
    target = resolve(path);
    mkdirSync(dirname(target), { recursive: true });
  }
  const db = new DatabaseSync(target);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  if (target !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  return db;
}

/** Runs a synchronous function inside BEGIN IMMEDIATE ... COMMIT, rolling back on throw. */
export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
