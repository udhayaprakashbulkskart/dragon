import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createAuth } from './auth.js';
import { createDatabase, migrate } from './db.js';
import { createSandboxProvider } from './providers/sandbox.js';
import { createRateService } from './rates.js';

/**
 * Builds everything the app needs: config, database (migrated), provider, rates, HTTP handler, and the seeded merchant.
 * Overrides let tests inject an in-memory database, a fixed rate or a fake provider.
 */
export async function createRuntime(env = process.env, overrides = {}) {
  const config = overrides.config ?? loadConfig(env);
  if (config.serverless && config.loginRequired && !config.merchantPassword) {
    throw new Error('MERCHANT_PASSWORD must be set in the Vercel project settings.');
  }

  const db = overrides.db ?? (await createDatabase(config.databaseUrl));
  await migrate(db);

  const provider = overrides.provider ?? createSandboxProvider({ delayMs: config.sandboxDelayMs });
  const rates = overrides.rates ?? createRateService({ minInr: config.rateMinInr, maxInr: config.rateMaxInr });
  const app = buildApp({ config, rates, provider, db, now: overrides.now });

  const seeded = await createAuth({ db }).ensureMerchant({
    email: config.merchantEmail,
    password: config.merchantPassword,
  });

  return { config, db, provider, rates, ...app, seeded };
}

let shared = null;

/**
 * One runtime per process. Serverless instances reuse it across warm invocations, so the migration and
 * merchant seed run once per cold start. A failed start is cleared so the next request can retry.
 */
export function getRuntime() {
  shared ??= createRuntime(process.env).catch((err) => {
    shared = null;
    throw err;
  });
  return shared;
}
