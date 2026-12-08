/**
 * Runtime configuration, read from environment variables.
 * INR limits are in whole rupees. USDT values are whole USDT.
 * Vercel sets VERCEL=1 on every deployment. In that case cookies are Secure and the worker runs inline by default.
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

function readBool(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || String(raw).trim() === '') return fallback;
  return String(raw).trim().toLowerCase() === 'true';
}

export function loadConfig(env = process.env) {
  const serverless = env.VERCEL === '1';
  const databaseUrl = String(env.DATABASE_URL ?? '').trim();
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required: set it to the Neon pooled connection string.');
  }
  return {
    serverless,
    port: readNumber(env, 'PORT', 3000),
    databaseUrl,
    merchantEmail: String(env.MERCHANT_EMAIL || 'merchant@example.com').trim(),
    merchantPassword: env.MERCHANT_PASSWORD || null,
    // Set LOGIN_REQUIRED=false for a single-user deployment with no sign-in step. The dashboard is then open to
    // anyone who can reach it, so protect the URL another way (on Vercel, Deployment Protection).
    loginRequired: readBool(env, 'LOGIN_REQUIRED', true),
    cookieSecure: readBool(env, 'COOKIE_SECURE', serverless),
    inlineWorker: readBool(env, 'INLINE_WORKER', serverless),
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
