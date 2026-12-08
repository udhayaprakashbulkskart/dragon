import { timingSafeEqual } from 'node:crypto';
import { getRuntime } from '../../src/runtime.js';

/** Vercel Cron sends `Authorization: Bearer $CRON_SECRET`. Anything else is refused. */
function authorised(header) {
  const secret = process.env.CRON_SECRET ?? '';
  if (!secret) return false;
  const expected = Buffer.from(`Bearer ${secret}`);
  const actual = Buffer.from(String(header ?? ''));
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

export default async function handler(req, res) {
  if (!authorised(req.headers.authorization)) {
    return send(res, 401, { error: { code: 'unauthorised', message: 'Missing or invalid cron secret.' } });
  }
  try {
    const { payouts } = await getRuntime();
    const processed = await payouts.processPending({ limit: 50 });
    return send(res, 200, { processed });
  } catch (err) {
    console.error('[cron]', err);
    return send(res, 500, { error: { code: 'cron_failed', message: 'Processing failed. Check the function logs.' } });
  }
}
