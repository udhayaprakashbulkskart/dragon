import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RATE_SOURCES, createRateService } from '../src/rates.js';

const URL_OF = Object.fromEntries(RATE_SOURCES.map((s) => [s.name, s.url]));

/** `script` maps URL to { status, body } or to an Error. It is read on every call, so tests can change it mid-run. */
function scriptedFetch(script) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    const step = script[url];
    if (step instanceof Error) throw step;
    if (!step) throw new Error(`no route for ${url}`);
    return new Response(JSON.stringify(step.body ?? {}), {
      status: step.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { fetchImpl, calls };
}

const HEALTHY = () => ({
  [URL_OF.coindcx]: {
    body: [
      { market: 'BTCINR', ask: '6000000' },
      { market: 'USDTINR', ask: '84.10', last_price: '84.05' },
    ],
  },
  [URL_OF.coingecko]: { body: { tether: { inr: 84 } } },
  [URL_OF['open-er-api']]: { body: { rates: { INR: 83.2 } } },
});

function makeService(script, clock) {
  const { fetchImpl, calls } = scriptedFetch(script);
  const service = createRateService({
    fetchImpl,
    now: () => clock.t,
    ttlMs: 20_000,
    maxStaleMs: 600_000,
    log: () => {},
  });
  return { service, calls };
}

test('prefers the CoinDCX USDT/INR ask price', async () => {
  const { service } = makeService(HEALTHY(), { t: 0 });
  const rate = await service.getRate();
  assert.equal(rate.rate, 84.1);
  assert.equal(rate.source, 'coindcx');
  assert.equal(rate.stale, false);
});

test('uses the last price when the ask is missing', async () => {
  const script = HEALTHY();
  script[URL_OF.coindcx] = { body: [{ market: 'USDTINR', ask: '', last_price: '84.05' }] };
  const { service } = makeService(script, { t: 0 });
  assert.equal((await service.getRate()).rate, 84.05);
});

test('falls through to CoinGecko, then to the indicative USD/INR feed', async () => {
  const clock = { t: 0 };

  const coindcxDown = HEALTHY();
  coindcxDown[URL_OF.coindcx] = { status: 500, body: {} };
  assert.equal((await makeService(coindcxDown, clock).service.getRate()).source, 'coingecko');

  const twoDown = HEALTHY();
  twoDown[URL_OF.coindcx] = new Error('ECONNRESET');
  twoDown[URL_OF.coingecko] = { status: 503, body: {} };
  const fallback = await makeService(twoDown, clock).service.getRate();
  assert.equal(fallback.source, 'open-er-api');
  assert.equal(fallback.rate, 83.2);
});

test('discards implausible quotes and keeps walking the list', async () => {
  const script = HEALTHY();
  script[URL_OF.coindcx] = { body: [{ market: 'USDTINR', ask: '0.0001' }] };
  assert.equal((await makeService(script, { t: 0 }).service.getRate()).source, 'coingecko');
});

test('fails with rate_unavailable when every source is down and nothing is cached', async () => {
  const script = Object.fromEntries(RATE_SOURCES.map((s) => [s.url, new Error('offline')]));
  const { service } = makeService(script, { t: 0 });
  await assert.rejects(service.getRate(), { status: 503, code: 'rate_unavailable' });
});

test('serves the cache within the TTL without refetching', async () => {
  const clock = { t: 0 };
  const { service, calls } = makeService(HEALTHY(), clock);
  await service.getRate();
  clock.t = 10_000;
  await service.getRate();
  assert.equal(calls.length, 1);
});

test('returns a flagged stale rate when refresh fails, and gives up past maxStale', async () => {
  const clock = { t: 0 };
  const script = HEALTHY();
  const { service } = makeService(script, clock);
  await service.getRate();

  clock.t = 30_000;
  for (const s of RATE_SOURCES) script[s.url] = new Error('offline');
  const stale = await service.getRate();
  assert.equal(stale.stale, true);
  assert.equal(stale.rate, 84.1);

  clock.t = 700_000;
  await assert.rejects(service.getRate(), { code: 'rate_unavailable' });
});
