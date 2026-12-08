/*
 * Postgres schema. Applied on startup (idempotent) and used to set up Neon.
 * Money is stored as integers: INR in paise (*_paise) and USDT in micro-USDT (*_micro).
 * Timestamps are epoch milliseconds in BIGINT columns. The ledger is append-only.
 */
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS merchants (
  id BIGSERIAL PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  merchant_id BIGINT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  expires_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS login_failures (
  key TEXT PRIMARY KEY,
  failures INTEGER NOT NULL,
  reset_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS quotes (
  id TEXT PRIMARY KEY,
  merchant_id BIGINT NOT NULL REFERENCES merchants(id),
  network TEXT NOT NULL,
  inr_paise BIGINT NOT NULL,
  market_rate DOUBLE PRECISION NOT NULL,
  rate_source TEXT NOT NULL,
  effective_rate DOUBLE PRECISION NOT NULL,
  markup_bps INTEGER NOT NULL,
  usdt_gross_micro BIGINT NOT NULL,
  network_fee_micro BIGINT NOT NULL,
  usdt_net_micro BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS withdrawals (
  seq BIGSERIAL UNIQUE,
  id TEXT PRIMARY KEY,
  merchant_id BIGINT NOT NULL REFERENCES merchants(id),
  quote_id TEXT NOT NULL UNIQUE REFERENCES quotes(id),
  idempotency_key TEXT NOT NULL,
  network TEXT NOT NULL,
  address TEXT NOT NULL,
  inr_paise BIGINT NOT NULL,
  effective_rate DOUBLE PRECISION NOT NULL,
  usdt_gross_micro BIGINT NOT NULL,
  network_fee_micro BIGINT NOT NULL,
  usdt_net_micro BIGINT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'completed', 'failed')),
  provider TEXT NOT NULL,
  tx_hash TEXT,
  failure_reason TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  UNIQUE (merchant_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS withdrawals_queue ON withdrawals (status, seq);

CREATE TABLE IF NOT EXISTS ledger (
  id BIGSERIAL PRIMARY KEY,
  merchant_id BIGINT NOT NULL REFERENCES merchants(id),
  kind TEXT NOT NULL CHECK (kind IN ('topup', 'withdrawal_debit', 'withdrawal_refund')),
  amount_paise BIGINT NOT NULL,
  withdrawal_id TEXT REFERENCES withdrawals(id),
  memo TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS ledger_by_merchant ON ledger (merchant_id, id);
`;
