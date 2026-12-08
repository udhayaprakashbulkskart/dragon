/**
 * Runtime configuration, read from environment variables.
 * INR limits are in whole rupees. USDT values are whole USDT.
 */

function readNumber(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || String(raw).trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${name} must be a non-negative number (got "${raw}")`);
  }
  return value;
}

export function loadConfig(env = process.env) {
  return {
    port: readNumber(env, 'PORT', 3000),
    dbPath: String(env.DB_PATH || './data/payouts.db').trim(),
    merchantEmail: String(env.MERCHANT_EMAIL || 'merchant@example.com').trim(),
    merchantPassword: env.MERCHANT_PASSWORD || null,
    cookieSecure: env.COOKIE_SECURE === 'true',
    markupBps: readNumber(env, 'FX_MARKUP_BPS', 50),
    quoteTtlSeconds: readNumber(env, 'QUOTE_TTL_SECONDS', 90),
    minWithdrawalInr: readNumber(env, 'MIN_WITHDRAWAL_INR', 1000),
    maxWithdrawalInr: readNumber(env, 'MAX_WITHDRAWAL_INR', 500000),
    minNetUsdt: readNumber(env, 'MIN_NET_USDT', 10),
    networkFeesUsdt: {
      TRC20: readNumber(env, 'FEE_TRC20_USDT', 1),
      BEP20: readNumber(env, 'FEE_BEP20_USDT', 0.5),
      ERC20: readNumber(env, 'FEE_ERC20_USDT', 5),
    },
    rateMinInr: readNumber(env, 'RATE_MIN_INR', 50),
    rateMaxInr: readNumber(env, 'RATE_MAX_INR', 200),
    workerIntervalMs: readNumber(env, 'WORKER_INTERVAL_MS', 2000),
    sandboxDelayMs: readNumber(env, 'SANDBOX_DELAY_MS', 3000),
  };
}
