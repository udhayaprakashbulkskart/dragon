import { AppError } from './errors.js';

/*
 * Free, keyless public sources for the INR price of 1 USDT, tried in order.
 * Each `pick` pulls the number out of the response body.
 * Check each provider's terms before using them in production. Some require attribution.
 */
export const RATE_SOURCES = [
  {
    name: 'coindcx',
    label: 'CoinDCX USDT/INR',
    url: 'https://api.coindcx.com/exchange/ticker',
    // The ask is the price at which a buyer can actually acquire USDT.
    pick: (body) => {
      const row = Array.isArray(body) ? body.find((r) => r?.market === 'USDTINR') : undefined;
      return row ? Number(row.ask) || Number(row.last_price) : NaN;
    },
  },
  {
    name: 'coingecko',
    label: 'CoinGecko USDT/INR',
    url: 'https://api.coingecko.com/api/v3/simple/price?ids=tether&vs_currencies=inr',
    pick: (body) => body?.tether?.inr,
  },
  {
    name: 'open-er-api',
    label: 'Open Exchange Rates USD/INR (indicative)',
    url: 'https://open.er-api.com/v6/latest/USD',
    // Fiat only. Assumes 1 USDT = 1 USD, so it is a last-resort estimate.
    pick: (body) => body?.rates?.INR,
  },
];

/**
 * Returns { rate, source, label, fetchedAt, stale } where rate is INR per 1 USDT.
 * Results are cached for `ttlMs`. If every source is down, a cached rate up to
 * `maxStaleMs` old is returned with stale: true. Beyond that the call fails.
 */
export function createRateService({
  sources = RATE_SOURCES,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  ttlMs = 20_000,
  maxStaleMs = 10 * 60_000,
  minInr = 50,
  maxInr = 200,
  timeoutMs = 5_000,
  log = console.warn,
} = {}) {
  let cached = null;
  let inflight = null;

  async function fetchSource(source) {
    const res = await fetchImpl(source.url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const rate = Number(source.pick(await res.json()));
    if (!Number.isFinite(rate) || rate < minInr || rate > maxInr) {
      throw new Error(`implausible rate ${rate}`);
    }
    return rate;
  }

  async function refresh() {
    const failures = [];
    for (const source of sources) {
      try {
        const rate = await fetchSource(source);
        cached = { rate, source: source.name, label: source.label, fetchedAt: now() };
        return cached;
      } catch (err) {
        failures.push(`${source.name}: ${err.message}`);
      }
    }
    log(`[rates] all sources failed: ${failures.join('; ')}`);
    const error = new AppError(
      503,
      'rate_unavailable',
      'The live USDT rate is unavailable right now. Please try again shortly.',
    );
    error.details = failures;
    throw error;
  }

  async function getRate() {
    if (cached && now() - cached.fetchedAt < ttlMs) return { ...cached, stale: false };
    inflight ??= refresh().finally(() => {
      inflight = null;
    });
    try {
      return { ...(await inflight), stale: false };
    } catch (err) {
      if (cached && now() - cached.fetchedAt <= maxStaleMs) return { ...cached, stale: true };
      throw err;
    }
  }

  return { getRate };
}
