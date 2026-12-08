# USDT Payout Dashboard

A merchant dashboard in the style of a payment gateway's payout console. A merchant holds an INR balance, requests a quote to convert part of it to USDT, and withdraws it to a Tron (TRC20), BNB Smart Chain (BEP20) or Ethereum (ERC20) wallet. The dashboard shows the balance, live rates, quote breakdowns, withdrawal status and a ledger.

It has no runtime dependencies. It runs on Node 22.13 or newer, using the built-in `node:sqlite`, `node:http` and `node:crypto`.

> **Sandbox by default.** The bundled payout provider does not broadcast anything to any chain. It simulates settlement and returns a random transaction hash. Real money movement needs a real provider. See [Going live](#going-live).

## Quick start

```bash
cd usdt-payout-dashboard
cp .env.example .env        # then set MERCHANT_PASSWORD
npm start                   # http://localhost:3000
```

If `MERCHANT_PASSWORD` is unset on first start, a random password is generated and printed once to the console.

Run the tests with `npm test`. They cover quote math, Tron Base58Check validation, rate-source fallback, the withdrawal lifecycle (idempotency, expiry, refund on failure) and the HTTP layer.

## What it does

| Area | Behaviour |
| --- | --- |
| Balance | An append-only ledger in INR (paise). Balance is the sum of entries. Top-ups are sandbox-only. |
| Live rate | INR per 1 USDT, from free public sources tried in order (see below). Cached for 20 seconds. Falls back to a cached rate, flagged stale, for up to 10 minutes. |
| Quote | Locks a rate for 90 seconds. Shows the INR debited, the spread, USDT converted (floored to 0.01), the network fee and the USDT received. |
| Withdrawal | Debits INR and records the request in one transaction. Requires an `idempotencyKey`, so a retried request cannot double-debit. A quote can be redeemed only once. |
| Settlement | A background worker sends queued withdrawals through the provider. On failure the INR is refunded in the same transaction that marks the withdrawal failed. |
| Address checks | Tron addresses are verified with the Base58Check checksum. EVM addresses are checked for format and non-zero value only (see [Limitations](#limitations)). |
| Auth | Email and password (scrypt). Server-side sessions with hashed tokens, HttpOnly SameSite=Strict cookies, 12-hour expiry. Sign-in is locked for 15 minutes after 10 failures per IP and email. |

## Live rate sources

Tried in this order. The first plausible result wins. A value outside `RATE_MIN_INR`..`RATE_MAX_INR` is discarded.

1. **CoinDCX** `GET https://api.coindcx.com/exchange/ticker`, market `USDTINR`, using the ask price. This is the price a buyer can actually acquire USDT at, and it is INR-native.
2. **CoinGecko** `GET https://api.coingecko.com/api/v3/simple/price?ids=tether&vs_currencies=inr`.
3. **Open Exchange Rates** `GET https://open.er-api.com/v6/latest/USD`, USD/INR, assuming 1 USDT = 1 USD. This is indicative only and the UI labels it as such.

All three are keyless. Check each provider's current terms before production use. Some require attribution, and rate limits apply.

The sandbox environment this was built in could not reach any of these hosts (the proxy returned 403), so **the live fetch path has not been exercised against the real endpoints**. Its behaviour is covered by unit tests using injected responses. Run the app where these hosts are reachable and confirm `GET /api/rate` returns a value.

## Pricing

```
effectiveRate = marketRate × (1 + FX_MARKUP_BPS / 10000)
usdtGross     = floor(inrAmount / effectiveRate, 0.01)
usdtNet       = usdtGross − networkFee[network]
```

Example at a market rate of ₹84.10, spread 50 bps, TRC20 fee 1 USDT: ₹10,000 gives an effective rate of ₹84.5205, USDT gross 118.31, USDT net 117.31.

## API

All `/api/*` routes except `GET /api/config` and `POST /api/auth/login` need the session cookie. Request bodies must be `application/json`. This blocks cross-site form posts (CSRF) without a CORS preflight.

| Method and path | Purpose |
| --- | --- |
| `GET /api/config` | Networks, fees, limits, sandbox flag. Public. |
| `POST /api/auth/login` | `{ email, password }` → sets session cookie |
| `POST /api/auth/logout` | Ends the session |
| `GET /api/auth/me` | Current merchant |
| `GET /api/summary` | Balance, settled USDT, in-progress count |
| `GET /api/rate` | Current INR per USDT and its source |
| `POST /api/quotes` | `{ amountInr, network }` → quote with `id` and `expiresAt` |
| `POST /api/withdrawals` | `{ quoteId, address, idempotencyKey }` → `201` new, `200` replayed |
| `GET /api/withdrawals` | Latest 50 withdrawals |
| `GET /api/ledger` | Latest 50 ledger entries |
| `POST /api/sandbox/topup` | `{ amountInr }`. Sandbox provider only. |

Errors are `{ "error": { "code", "message" } }`. Common codes: `invalid_amount`, `amount_out_of_range`, `below_minimum`, `insufficient_balance` (422), `invalid_address`, `quote_expired` (410), `quote_already_used` (409), `rate_unavailable` (503), `too_many_attempts` (429).

## Configuration

Set these as environment variables or in `.env`. All are optional except where noted.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `DB_PATH` | `./data/payouts.db` | SQLite file, created on first start |
| `MERCHANT_EMAIL` | `merchant@example.com` | Login email |
| `MERCHANT_PASSWORD` | generated once | If set, it becomes the password on every start |
| `COOKIE_SECURE` | `false` | Set `true` behind HTTPS |
| `FX_MARKUP_BPS` | `50` | Spread over the market rate, in basis points |
| `QUOTE_TTL_SECONDS` | `90` | Quote validity |
| `MIN_WITHDRAWAL_INR` / `MAX_WITHDRAWAL_INR` | `1000` / `500000` | Per-withdrawal limits |
| `MIN_NET_USDT` | `10` | Minimum USDT received after fees |
| `FEE_TRC20_USDT` / `FEE_BEP20_USDT` / `FEE_ERC20_USDT` | `1` / `0.5` / `5` | Flat network fees. Set them to what your provider actually charges. |
| `RATE_MIN_INR` / `RATE_MAX_INR` | `50` / `200` | Plausibility bounds for the rate |
| `WORKER_INTERVAL_MS` | `2000` | How often queued withdrawals are processed |
| `SANDBOX_DELAY_MS` | `3000` | Simulated settlement delay |

## Going live

The payout provider is the single seam between this app and real money. It is `src/providers/sandbox.js`, selected in `src/server.js`. A real provider must have this shape:

```js
export function createMyProvider(opts) {
  return {
    name: 'my-provider',
    // Resolve with { txHash } once the transfer is broadcast.
    async send({ withdrawalId, network, address, amountUsdtMicro }) {
      // amountUsdtMicro is an integer; divide by 1e6 for USDT.
      return { txHash: '...' };
    },
  };
}
```

Before turning this on with real funds, resolve these:

1. **Ambiguous failures.** The worker currently refunds the INR on any thrown error. That is only safe when the provider can prove the transfer was never broadcast. If a request might have gone out (a timeout, for example), refunding risks paying the merchant twice. Make such cases retry or reconcile, and throw only on definite rejection.
2. **Stuck `processing` rows.** If the process dies mid-send, the row stays in `processing`. It needs a reconciliation job or an operator review screen.
3. **Wallet and treasury.** The app does not hold keys or custody funds. Decide where USDT comes from and how the hot wallet is funded and monitored.
4. **Compliance.** KYC/AML, travel-rule data and withdrawal screening are not implemented here.
5. **Rate and pricing terms.** Confirm the rate sources allow commercial use, and set the spread and fees deliberately.
6. **Deployment.** Serve over HTTPS and set `COOKIE_SECURE=true`. Use a single writer for the SQLite file, or move to a server database before running more than one instance.

## Limitations

- Only one merchant login is seeded. The schema has `merchant_id` throughout, but there is no signup or user management.
- EVM addresses are not checksum-verified, since EIP-55 needs keccak256 and Node's `crypto` module does not provide it.
- The login rate limiter is in memory and resets on restart.
- Session and login state assumes a single process.
- The live rate path is untested against the real endpoints (see above).

## Layout

```
src/
  server.js          entry point: wires the app, starts the HTTP server and worker
  app.js             routes, JSON and cookie handling, static files, security headers
  payouts.js         quotes, withdrawals, idempotency, refunds, worker logic
  rates.js           rate sources, plausibility checks, cache and stale fallback
  money.js           integer money math and formatting
  networks.js        supported networks and address validators
  auth.js            merchant accounts, sessions, login rate limiter
  db.js              SQLite schema and transaction helper
  config.js          environment configuration
  providers/sandbox.js   simulated payout provider
public/              dashboard (vanilla HTML, CSS and JS, no build step)
test/                node:test suites
```
