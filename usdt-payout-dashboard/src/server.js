import { createServer } from 'node:http';
import { createRuntime } from './runtime.js';

// Local entry point. On Vercel the functions in api/ are used instead.
const { config, provider, seeded, handler, payouts, db } = await createRuntime(process.env);

if (seeded.created) {
  console.log(`[setup] Created merchant login ${config.merchantEmail}`);
  if (seeded.generatedPassword) {
    console.log(`[setup] Generated password (shown once): ${seeded.generatedPassword}`);
    console.log('[setup] Set MERCHANT_PASSWORD to choose your own.');
  }
}

const server = createServer(handler);
server.listen(config.port, () => {
  console.log(`USDT payout dashboard on http://localhost:${config.port} (payout provider: ${provider.name})`);
});

let busy = false;
const worker = setInterval(async () => {
  if (busy) return;
  busy = true;
  try {
    await payouts.processPending();
  } catch (err) {
    console.error('[worker] tick failed:', err);
  } finally {
    busy = false;
  }
}, config.workerIntervalMs);

function shutdown() {
  clearInterval(worker);
  server.close(async () => {
    await db.close();
    process.exit(0);
  });
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
