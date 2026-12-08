import { getRuntime } from '../src/runtime.js';

/** Every /api/* request except the cron route lands here. The runtime is built once per warm instance. */
export default async function handler(req, res) {
  let runtime;
  try {
    runtime = await getRuntime();
  } catch (err) {
    console.error('[startup]', err);
    res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ error: { code: 'startup_failed', message: 'The service is not configured correctly.' } }));
    return;
  }
  return runtime.handler(req, res);
}
