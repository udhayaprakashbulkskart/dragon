import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createSandboxProvider } from '../src/providers/sandbox.js';
import { EVM_ADDRESS, TRON_ADDRESS } from './helpers.js';

const START = Date.parse('2026-06-01T10:00:00Z');
const KEY = 'withdraw-key-0001';

function setup({ rate = 84, provider, env = {} } = {}) {
  const clock = { now: START };
  const config = loadConfig({
    DB_PATH: ':memory:',
    MERCHANT_EMAIL: 'merchant@example.com',
    MERCHANT_PASSWORD: 'test-password-123',
    SANDBOX_DELAY_MS: '0',
    ...env,
  });
  const rates = {
    getRate: async () => ({ rate, source: 'test-feed', label: 'Test feed', fetchedAt: clock.now, stale: false }),
  };
  const app = buildApp({
    config,
    rates,
    provider: provider ?? createSandboxProvider({ delayMs: 0 }),
    now: () => clock.now,
  });
  const { id: merchantId } = app.db.prepare('SELECT id FROM merchants').get();
  return { app, clock, merchantId };
}

async function expectError(fn, status, code) {
  await assert.rejects(async () => fn(), (err) => err.status === status && err.code === code);
}

test('converts INR to USDT with spread and network fee, then settles on the sandbox rail', async () => {
  const { app, merchantId } = setup();
  app.payouts.topUp(merchantId, { amountInr: 50_000 });

  const quote = await app.payouts.createQuote(merchantId, { amountInr: 10_000, network: 'TRC20' });
  // 84 INR/USDT plus a 0.5% spread is 84.42. 10,000 / 84.42 = 118.45 USDT, less the 1 USDT Tron fee.
  assert.equal(quote.rate.effective, '84.4200');
  assert.equal(quote.usdtGross, '118.45');
  assert.equal(quote.networkFeeUsdt, '1.00');
  assert.equal(quote.usdtNet, '117.45');
  assert.equal(quote.rateStale, false);

  const { withdrawal, replayed } = app.payouts.createWithdrawal(merchantId, {
    quoteId: quote.id,
    address: TRON_ADDRESS,
    idempotencyKey: KEY,
  });
  assert.equal(replayed, false);
  assert.equal(withdrawal.status, 'pending');
  assert.equal(app.payouts.getSummary(merchantId).balanceInr, '40000.00');

  assert.equal(await app.payouts.processPending(), 1);
  const [settled] = app.payouts.listWithdrawals(merchantId);
  assert.equal(settled.status, 'completed');
  assert.match(settled.txHash, /^[0-9a-f]{64}$/);

  const summary = app.payouts.getSummary(merchantId);
  assert.equal(summary.settledUsdt, '117.45');
  assert.equal(summary.settledCount, 1);
  assert.equal(summary.openCount, 0);
  assert.deepEqual(app.payouts.listLedger(merchantId).map((e) => e.kind), ['withdrawal_debit', 'topup']);
});

test('a repeated idempotency key replays the original withdrawal without a second debit', async () => {
  const { app, merchantId } = setup();
  app.payouts.topUp(merchantId, { amountInr: 50_000 });
  const quote = await app.payouts.createQuote(merchantId, { amountInr: 10_000, network: 'TRC20' });

  const first = app.payouts.createWithdrawal(merchantId, { quoteId: quote.id, address: TRON_ADDRESS, idempotencyKey: KEY });
  const second = app.payouts.createWithdrawal(merchantId, { quoteId: quote.id, address: TRON_ADDRESS, idempotencyKey: KEY });

  assert.equal(second.replayed, true);
  assert.equal(second.withdrawal.id, first.withdrawal.id);
  assert.equal(app.payouts.getSummary(merchantId).balanceInr, '40000.00');
});

test('a quote can be redeemed only once, even under a new idempotency key', async () => {
  const { app, merchantId } = setup();
  app.payouts.topUp(merchantId, { amountInr: 50_000 });
  const quote = await app.payouts.createQuote(merchantId, { amountInr: 10_000, network: 'TRC20' });
  app.payouts.createWithdrawal(merchantId, { quoteId: quote.id, address: TRON_ADDRESS, idempotencyKey: KEY });

  await expectError(
    () => app.payouts.createWithdrawal(merchantId, { quoteId: quote.id, address: TRON_ADDRESS, idempotencyKey: 'another-key-0002' }),
    409,
    'quote_already_used',
  );
});

test('an expired quote is rejected at withdrawal time', async () => {
  const { app, clock, merchantId } = setup();
  app.payouts.topUp(merchantId, { amountInr: 50_000 });
  const quote = await app.payouts.createQuote(merchantId, { amountInr: 10_000, network: 'TRC20' });

  clock.now += 91_000;
  await expectError(
    () => app.payouts.createWithdrawal(merchantId, { quoteId: quote.id, address: TRON_ADDRESS, idempotencyKey: KEY }),
    410,
    'quote_expired',
  );
  assert.equal(app.payouts.getSummary(merchantId).balanceInr, '50000.00');
});

test('a failing payout refunds the INR and marks the withdrawal failed, exactly once', async () => {
  const failing = {
    name: 'sandbox',
    send: async () => {
      throw new Error('Provider rejected the transfer');
    },
  };
  const { app, merchantId } = setup({ provider: failing });
  app.payouts.topUp(merchantId, { amountInr: 50_000 });
  const quote = await app.payouts.createQuote(merchantId, { amountInr: 10_000, network: 'TRC20' });
  app.payouts.createWithdrawal(merchantId, { quoteId: quote.id, address: TRON_ADDRESS, idempotencyKey: KEY });

  await app.payouts.processPending();
  await app.payouts.processPending();

  const [failed] = app.payouts.listWithdrawals(merchantId);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.failureReason, 'Provider rejected the transfer');
  assert.equal(app.payouts.getSummary(merchantId).balanceInr, '50000.00');
  assert.deepEqual(app.payouts.listLedger(merchantId).map((e) => e.kind), [
    'withdrawal_refund',
    'withdrawal_debit',
    'topup',
  ]);
});

test('quotes are refused without enough balance', async () => {
  const { app, merchantId } = setup();
  await expectError(() => app.payouts.createQuote(merchantId, { amountInr: 10_000, network: 'TRC20' }), 422, 'insufficient_balance');
});

test('quotes below the minimum amount or the minimum net USDT are refused', async () => {
  const { app, merchantId } = setup();
  await expectError(() => app.payouts.createQuote(merchantId, { amountInr: 500, network: 'TRC20' }), 400, 'amount_out_of_range');

  const strict = setup({ env: { MIN_NET_USDT: '200' } });
  strict.app.payouts.topUp(strict.merchantId, { amountInr: 50_000 });
  await expectError(
    () => strict.app.payouts.createQuote(strict.merchantId, { amountInr: 10_000, network: 'TRC20' }),
    400,
    'below_minimum',
  );
});

test('bad amounts, networks, and addresses are rejected with specific codes', async () => {
  const { app, merchantId } = setup();
  app.payouts.topUp(merchantId, { amountInr: 50_000 });

  await expectError(() => app.payouts.createQuote(merchantId, { amountInr: '1000.005', network: 'TRC20' }), 400, 'invalid_amount');
  await expectError(() => app.payouts.createQuote(merchantId, { amountInr: 5000, network: 'SOL' }), 400, 'invalid_network');

  const quote = await app.payouts.createQuote(merchantId, { amountInr: 5000, network: 'TRC20' });
  await expectError(
    () => app.payouts.createWithdrawal(merchantId, { quoteId: quote.id, address: EVM_ADDRESS, idempotencyKey: KEY }),
    400,
    'invalid_address',
  );
  await expectError(
    () => app.payouts.createWithdrawal(merchantId, { quoteId: quote.id, address: TRON_ADDRESS, idempotencyKey: 'short' }),
    400,
    'invalid_idempotency_key',
  );
  await expectError(
    () => app.payouts.createWithdrawal(merchantId, { quoteId: 'missing', address: TRON_ADDRESS, idempotencyKey: KEY }),
    404,
    'quote_not_found',
  );
});

test('a top-up is refused when a non-sandbox provider is configured', () => {
  const live = { name: 'live-payouts', send: async () => ({ txHash: 'x' }) };
  const { app, merchantId } = setup({ provider: live });
  assert.throws(() => app.payouts.topUp(merchantId, { amountInr: 1000 }), { status: 403, code: 'not_available' });
});
