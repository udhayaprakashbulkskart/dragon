import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { hashPassword, verifyPassword } from '../src/auth.js';
import { loadConfig } from '../src/config.js';
import { createDatabase } from '../src/db.js';
import { createRuntime } from '../src/runtime.js';
import { createSandboxProvider } from '../src/providers/sandbox.js';
import { TRON_ADDRESS } from './helpers.js';

const PASSWORD = 'correct-horse-battery';
const EMAIL = 'ops@example.com';

async function start(overrides = {}) {
  const config = loadConfig({
    DATABASE_URL: 'memory://',
    MERCHANT_EMAIL: EMAIL,
    MERCHANT_PASSWORD: PASSWORD,
    SANDBOX_DELAY_MS: '0',
    ...overrides,
  });
  const rates = {
    getRate: async () => ({ rate: 84, source: 'test-feed', label: 'Test feed', fetchedAt: Date.now(), stale: false }),
  };
  const db = await createDatabase('memory://');
  const runtime = await createRuntime({}, { config, db, rates, provider: createSandboxProvider({ delayMs: 0 }) });
  const server = createServer(runtime.handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const close = async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await db.close();
  };
  return { payouts: runtime.payouts, base, close };
}

const postJson = (url, body, headers = {}) =>
  fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

test('password hashing round-trips and rejects wrong passwords', () => {
  const stored = hashPassword('s3cret-passphrase');
  assert.equal(verifyPassword('s3cret-passphrase', stored), true);
  assert.equal(verifyPassword('wrong-passphrase', stored), false);
});

test('signs in, tops up, quotes, withdraws, and tracks settlement over HTTP', async (t) => {
  const { payouts, base, close } = await start();
  t.after(close);

  assert.equal((await fetch(`${base}/api/summary`)).status, 401);

  const login = await postJson(`${base}/api/auth/login`, { email: EMAIL.toUpperCase(), password: PASSWORD });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  assert.match(cookie, /^sid=/);

  const authed = (path, init = {}) =>
    fetch(`${base}${path}`, {
      ...init,
      headers: { cookie, 'content-type': 'application/json', ...(init.headers ?? {}) },
    });

  assert.equal((await authed('/api/sandbox/topup', { method: 'POST', body: JSON.stringify({ amountInr: 50_000 }) })).status, 200);

  const quoteRes = await authed('/api/quotes', { method: 'POST', body: JSON.stringify({ amountInr: 10_000, network: 'TRC20' }) });
  assert.equal(quoteRes.status, 201);
  const quote = await quoteRes.json();

  const withdrawRes = await authed('/api/withdrawals', {
    method: 'POST',
    body: JSON.stringify({ quoteId: quote.id, address: TRON_ADDRESS, idempotencyKey: 'http-key-0001' }),
  });
  assert.equal(withdrawRes.status, 201);
  assert.equal((await withdrawRes.json()).withdrawal.status, 'pending');

  await payouts.processPending();

  const { withdrawals } = await (await authed('/api/withdrawals')).json();
  assert.equal(withdrawals[0].status, 'completed');
  assert.match(withdrawals[0].txHash, /^[0-9a-f]{64}$/);

  const summary = await (await authed('/api/summary')).json();
  assert.equal(summary.balanceInr, '40000.00');
  assert.equal(summary.settledUsdt, quote.usdtNet);

  const bad = await fetch(`${base}/api/quotes`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'text/plain' },
    body: '{}',
  });
  assert.equal(bad.status, 415);

  await authed('/api/auth/logout', { method: 'POST', body: JSON.stringify({}) });
  assert.equal((await authed('/api/summary')).status, 401);
});

test('blocks sign-in after repeated failed attempts', async (t) => {
  const { base, close } = await start();
  t.after(close);

  for (let i = 0; i < 10; i += 1) {
    assert.equal((await postJson(`${base}/api/auth/login`, { email: EMAIL, password: 'wrong' })).status, 401);
  }
  assert.equal((await postJson(`${base}/api/auth/login`, { email: EMAIL, password: PASSWORD })).status, 429);
});

test('serves the dashboard with security headers and does not serve files outside public/', async (t) => {
  const { base, close } = await start();
  t.after(close);

  const index = await fetch(`${base}/`);
  assert.equal(index.status, 200);
  assert.match(index.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal(index.headers.get('x-frame-options'), 'DENY');
  assert.match(await index.text(), /USDT Payouts/);

  const traversal = await fetch(`${base}/..%2Fpackage.json`);
  assert.equal(traversal.status, 404);
});

test('with LOGIN_REQUIRED=false the configured merchant is used without signing in', async (t) => {
  const { base, close } = await start({ LOGIN_REQUIRED: 'false' });
  t.after(close);

  const config = await (await fetch(`${base}/api/config`)).json();
  assert.equal(config.loginRequired, false);

  const me = await fetch(`${base}/api/auth/me`);
  assert.equal(me.status, 200);
  assert.equal((await me.json()).merchant.email, EMAIL);

  assert.equal((await fetch(`${base}/api/summary`)).status, 200);
  assert.equal((await postJson(`${base}/api/auth/login`, { email: EMAIL, password: PASSWORD })).status, 404);
});

test('exposes public config without authentication', async (t) => {
  const { base, close } = await start();
  t.after(close);

  const res = await fetch(`${base}/api/config`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.sandbox, true);
  assert.deepEqual(body.networks.map((n) => n.id), ['TRC20', 'BEP20', 'ERC20']);
  assert.equal(body.networks[0].feeUsdt, '1.00');
});
