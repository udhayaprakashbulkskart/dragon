import assert from 'node:assert/strict';
import { test } from 'node:test';
import { computeQuote, formatInr, formatUsdt, rupeesToPaise } from '../src/money.js';

test('rupeesToPaise accepts plain numbers and comma-formatted strings', () => {
  assert.equal(rupeesToPaise(1000), 100_000);
  assert.equal(rupeesToPaise('1,250.50'), 125_050);
  assert.equal(rupeesToPaise(' 75 '), 7_500);
});

test('rupeesToPaise rejects zero, garbage, and sub-paise precision', () => {
  for (const bad of [0, -5, '', 'abc', NaN, 10.005, '10.005']) {
    assert.throws(() => rupeesToPaise(bad), { code: 'invalid_amount' });
  }
});

test('computeQuote applies the spread, floors USDT to the cent, and deducts the network fee', () => {
  const quote = computeQuote({ inrPaise: 1_000_000, marketRate: 84, markupBps: 50, networkFeeUsdt: 1 });
  assert.ok(Math.abs(quote.effectiveRate - 84.42) < 1e-9);
  assert.equal(quote.usdtGrossMicro, 118_450_000);
  assert.equal(quote.networkFeeMicro, 1_000_000);
  assert.equal(quote.usdtNetMicro, 117_450_000);
});

test('formatting keeps at least two decimals for USDT and trims trailing zeros', () => {
  assert.equal(formatUsdt(117_450_000), '117.45');
  assert.equal(formatUsdt(1_000_000), '1.00');
  assert.equal(formatUsdt(123_456), '0.123456');
  assert.equal(formatInr(-150), '-1.50');
  assert.equal(formatInr(1_000_000), '10000.00');
});
