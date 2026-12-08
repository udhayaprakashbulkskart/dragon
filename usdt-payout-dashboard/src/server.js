import { createServer } from 'node:http';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createSandboxProvider } from './providers/sandbox.js';
import { createRateService } from './rates.js';

const config = loadConfig(process.env);
const provider = createSandboxProvider({ delayMs: config.sandboxDelayMs });
const rates = createRateService({ minInr: config.rateMinInr, maxInr: config.rateMaxInr });
const app = buildApp({ config, rates, provider });

if (app.seeded.created) {
  console.log(`[setup] Created merchant login ${config.merchantEmail}`);
  if (app.seeded.generatedPassword) {
    console.log(`[setup] Generated password (shown once): ${app.seeded.generatedPassword}`);
    console.log('[setup] Set MERCHANT_PASSWORD to choose your own.');
  }
}

const server = createServer(app.handler);
server.listen(config.port, () => {
  console.log(`USDT payout dashboard on http://localhost:${config.port} (payout provider: ${provider.name})`);
});

let busy = false;
const worker = setInterval(async () => {
  if (busy) return;
  busy = true;
  try {
    await app.payouts.processPending();
  } catch (err) {
    console.error('[worker] tick failed:', err);
  } finally {
    busy = false;
  }
}, config.workerIntervalMs);

function shutdown() {
  clearInterval(worker);
  server.close(() => {
    app.db.close();
    process.exit(0);
  });
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
