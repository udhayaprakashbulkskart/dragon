import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { createDatabase } from '../src/db.js';
import { createRuntime } from '../src/runtime.js';
import { createSandboxProvider } from '../src/providers/sandbox.js';
import { EVM_ADDRESS, TRON_ADDRESS } from './helpers.js';

const START = Date.parse('2026-06-01T10:00:00Z');
const KEY = 'withdraw-key-0001';

/** Each call gets a fresh in-memory Postgres (PGlite), so tests cannot leak state into each other. */
async function setup({ rate = 84, provider, env = {} } = {}) {
  const clock = { now: START };
  const config = loadConfig({
    DATABASE_URL: 'memory://',
    MERCHANT_EMAIL: 'merchant@example.com',
    MERCHANT_PASSWORD: 'test-password-123',
    SANDBOX_DELAY_MS: '0',
    ...env,
  });
  const rates = {
    getRate: async () => ({ rate, source: 'test-feed', label: 'Test feed', fetchedAt: clock.now, stale: false }),
  };
  const db = await createDatabase('memory://');
  const runtime = await createRuntime(
    {},
    {
      config,
      db,
      rates,
      provider: provider ?? createSandboxProvider({ delayMs: 0 }),
      now: () => clock.now,
    },
  );
  const [{ id: merchantId }] = await db.query('SELECT id FROM merchants');
  return { payouts: runtime.payouts, clock, merchantId, close: () => db.close() };
}

async function expectError(fn, status, code) {
  await assert.rejects(fn, (err) => err.status === status && err.code === code);
}

test('converts INR to USDT with spread and network fee, then settles on the sandbox rail', async (t) => {
  const { payouts, merchantId, close } = await setup();
  t.after(close);
  await payouts.topUp(merchantId, { amountInr: 50_000 });

  const quote = await payouts.createQuote(merchantId, { amountInr: 10_000, network: 'TRC20' });
  // 84 INR/USDT plus a 0.5% spread is 84.42. 10,000 / 84.42 = 118.45 USDT, less the 1 USDT Tron fee.
  assert.equal(quote.rate.effective, '84.4200');
  assert.equal(quote.usdtGross, '118.45');
  assert.equal(quote.networkFeeUsdt, '1.00');
  assert.equal(quote.usdtNet, '117.45');
  assert.equal(quote.rateStale, false);

  const { withdrawal, replayed } = await payouts.createWithdrawal(merchantId, {
    quoteId: quote.id,
    address: TRON_ADDRESS,
    idempotencyKey: KEY,
  });
  assert.equal(replayed, false);
  assert.equal(withdrawal.status, 'pending');
  assert.equal((await payouts.getSummary(merchantId)).balanceInr, '40000.00');

  assert.equal(await payouts.processPending(), 1);
  const [held] = await payouts.listWithdrawals(merchantId);
  assert.equal(held.status, 'processing');
  assert.equal(held.provider, 'sandbox');
  assert.equal(await payouts.processPending(), 0, 'a processing withdrawal is not sent again');

  const summary = await payouts.getSummary(merchantId);
  assert.equal(summary.settledUsdt, '0.00');
  assert.equal(summary.settledCount, 0);
  assert.equal(summary.openCount, 1);
  assert.deepEqual((await payouts.listLedger(merchantId)).map((e) => e.kind), ['withdrawal_debit', 'topup']);
});

test('a repeated idempotency key replays the original withdrawal without a second debit', async (t) => {
  const { payouts, merchantId, close } = await setup();
  t.after(close);
  await payouts.topUp(merchantId, { amountInr: 50_000 });
  const quote = await payouts.createQuote(merchantId, { amountInr: 10_000, network: 'TRC20' });

  const first = await payouts.createWithdrawal(merchantId, { quoteId: quote.id, address: TRON_ADDRESS, idempotencyKey: KEY });
  const second = await payouts.createWithdrawal(merchantId, { quoteId: quote.id, address: TRON_ADDRESS, idempotencyKey: KEY });

  assert.equal(second.replayed, true);
  assert.equal(second.withdrawal.id, first.withdrawal.id);
  assert.equal((await payouts.getSummary(merchantId)).balanceInr, '40000.00');
});

test('a quote can be redeemed only once, even under a new idempotency key', async (t) => {
  const { payouts, merchantId, close } = await setup();
  t.after(close);
  await payouts.topUp(merchantId, { amountInr: 50_000 });
  const quote = await payouts.createQuote(merchantId, { amountInr: 10_000, network: 'TRC20' });
  await payouts.createWithdrawal(merchantId, { quoteId: quote.id, address: TRON_ADDRESS, idempotencyKey: KEY });

  await expectError(
    () => payouts.createWithdrawal(merchantId, { quoteId: quote.id, address: TRON_ADDRESS, idempotencyKey: 'another-key-0002' }),
    409,
    'quote_already_used',
  );
});

test('an expired quote is rejected at withdrawal time', async (t) => {
  const { payouts, clock, merchantId, close } = await setup();
  t.after(close);
  await payouts.topUp(merchantId, { amountInr: 50_000 });
  const quote = await payouts.createQuote(merchantId, { amountInr: 10_000, network: 'TRC20' });

  clock.now += 91_000;
  await expectError(
    () => payouts.createWithdrawal(merchantId, { quoteId: quote.id, address: TRON_ADDRESS, idempotencyKey: KEY }),
    410,
    'quote_expired',
  );
  assert.equal((await payouts.getSummary(merchantId)).balanceInr, '50000.00');
});

test('a failing payout refunds the INR and marks the withdrawal failed, exactly once', async (t) => {
  const failing = {
    name: 'sandbox',
    send: async () => {
      throw new Error('Provider rejected the transfer');
    },
  };
  const { payouts, merchantId, close } = await setup({ provider: failing });
  t.after(close);
  await payouts.topUp(merchantId, { amountInr: 50_000 });
  const quote = await payouts.createQuote(merchantId, { amountInr: 10_000, network: 'TRC20' });
  await payouts.createWithdrawal(merchantId, { quoteId: quote.id, address: TRON_ADDRESS, idempotencyKey: KEY });

  await payouts.processPending();
  await payouts.processPending();

  const [failed] = await payouts.listWithdrawals(merchantId);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.failureReason, 'Provider rejected the transfer');
  assert.equal((await payouts.getSummary(merchantId)).balanceInr, '50000.00');
  assert.deepEqual((await payouts.listLedger(merchantId)).map((e) => e.kind), [
    'withdrawal_refund',
    'withdrawal_debit',
    'topup',
  ]);
});

test('quotes are refused without enough balance', async (t) => {
  const { payouts, merchantId, close } = await setup();
  t.after(close);
  await expectError(() => payouts.createQuote(merchantId, { amountInr: 10_000, network: 'TRC20' }), 422, 'insufficient_balance');
});

test('quotes below the minimum amount or the minimum net USDT are refused', async (t) => {
  const { payouts, merchantId, close } = await setup();
  t.after(close);
  await expectError(() => payouts.createQuote(merchantId, { amountInr: 500, network: 'TRC20' }), 400, 'amount_out_of_range');

  const strict = await setup({ env: { MIN_NET_USDT: '200' } });
  t.after(strict.close);
  await strict.payouts.topUp(strict.merchantId, { amountInr: 50_000 });
  await expectError(
    () => strict.payouts.createQuote(strict.merchantId, { amountInr: 10_000, network: 'TRC20' }),
    400,
    'below_minimum',
  );
});

test('bad amounts, networks, and addresses are rejected with specific codes', async (t) => {
  const { payouts, merchantId, close } = await setup();
  t.after(close);
  await payouts.topUp(merchantId, { amountInr: 50_000 });

  await expectError(() => payouts.createQuote(merchantId, { amountInr: '1000.005', network: 'TRC20' }), 400, 'invalid_amount');
  await expectError(() => payouts.createQuote(merchantId, { amountInr: 5000, network: 'SOL' }), 400, 'invalid_network');

  const quote = await payouts.createQuote(merchantId, { amountInr: 5000, network: 'TRC20' });
  await expectError(
    () => payouts.createWithdrawal(merchantId, { quoteId: quote.id, address: EVM_ADDRESS, idempotencyKey: KEY }),
    400,
    'invalid_address',
  );
  await expectError(
    () => payouts.createWithdrawal(merchantId, { quoteId: quote.id, address: TRON_ADDRESS, idempotencyKey: 'short' }),
    400,
    'invalid_idempotency_key',
  );
  await expectError(
    () => payouts.createWithdrawal(merchantId, { quoteId: 'missing', address: TRON_ADDRESS, idempotencyKey: KEY }),
    404,
    'quote_not_found',
  );
});

test('a top-up is refused when a non-sandbox provider is configured', async (t) => {
  const live = { name: 'live-payouts', send: async () => ({ txHash: 'x' }) };
  const { payouts, merchantId, close } = await setup({ provider: live });
  t.after(close);
  await expectError(() => payouts.topUp(merchantId, { amountInr: 1000 }), 403, 'not_available');
});
