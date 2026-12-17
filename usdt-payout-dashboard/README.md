# USDT Payout Dashboard

A merchant dashboard in the style of a payment gateway's payout console. A merchant holds an INR balance, requests a quote to convert part of it to USDT, and withdraws it to a Tron (TRC20), BNB Smart Chain (BEP20) or Ethereum (ERC20) wallet. The dashboard shows the balance, the live rate, quote breakdowns, withdrawal status and a ledger.

It runs on **Neon Postgres** and deploys to **Vercel**. It has one runtime dependency (`pg`).

> **Sandbox by default.** The bundled payout provider does not broadcast anything to any chain. It accepts each withdrawal and leaves it in Processing, so nothing is ever marked Completed. Real money movement needs a real provider and a funded wallet. See [Going live](#going-live).

## Run it locally

```bash
cd usdt-payout-dashboard
npm install
cp .env.example .env          # set DATABASE_URL (Neon pooled URL, or memory:// for a throwaway DB)
npm start                     # http://localhost:3000
```

With `DATABASE_URL=memory://` the app uses an in-process Postgres (PGlite). Nothing persists across restarts, which makes it handy for trying the UI.

Run the tests with `npm test`. They use in-memory Postgres and cover quote math, Tron Base58Check validation, rate-source fallback, the withdrawal lifecycle (idempotency, expiry, refund on failure), sign-in throttling and the HTTP layer.

## Deploy on Neon and Vercel

1. **Create a Neon project** at console.neon.tech. Copy the **pooled** connection string (the host contains `-pooler`). Serverless functions open many short connections, and the pooler handles them.
2. **Create a Vercel project** from this repository. Set the *Root Directory* to `usdt-payout-dashboard`. Vercel detects `public/` as the static output and `api/` as the serverless functions.
3. **Set environment variables** in the Vercel project settings (mark secrets as *Sensitive*):

   | Variable | Value |
   | --- | --- |
   | `DATABASE_URL` | Neon pooled connection string |
   | `MERCHANT_EMAIL` | Your login email |
   | `MERCHANT_PASSWORD` | A long passphrase. Required on Vercel unless `LOGIN_REQUIRED=false`. |
   | `LOGIN_REQUIRED` | `false` for single-user use with no sign-in page (see Configuration). Leave unset to keep sign-in. |
   | `CRON_SECRET` | A random string, for example `openssl rand -hex 32` |
   | `SANDBOX_DELAY_MS` | `0` for no delay before the sandbox accepts a withdrawal |

   `VERCEL=1` is set by the platform. It turns on Secure cookies and inline settlement.
4. **Deploy.** The schema is created on the first cold start (idempotent, guarded by an advisory lock). The merchant login is seeded from `MERCHANT_EMAIL`.

### How it runs on Vercel

- `public/` is served from Vercel's CDN.
- `api/[...route].js` handles every `/api/*` request. The runtime (database pool, migrations, merchant seed) is built once per warm instance.
- Queued withdrawals settle inside the request that creates them (`INLINE_WORKER`). Serverless instances can be frozen once a response is sent, so there is no background loop.
- `api/cron/process.js` settles anything still queued. It runs once a day (`vercel.json`) because Vercel's Hobby plan allows only daily cron jobs. It requires `Authorization: Bearer $CRON_SECRET`.
- Sign-in throttling is stored in Postgres (`login_failures`), so every instance enforces the same limit.

## What it does

| Area | Behaviour |
| --- | --- |
| Balance | An append-only ledger in INR (paise). Balance is the sum of entries. Top-ups are sandbox-only. |
| Live rate | INR per 1 USDT, from free public sources tried in order (see below). Cached for 20 seconds. Falls back to a cached rate, flagged stale, for up to 10 minutes. |
| Quote | Locks a rate for `QUOTE_TTL_SECONDS` (default 90). Shows the INR debited, the spread, the USDT converted (floored to 0.01), the network fee and the USDT received. |
| Withdrawal | Debits INR and records the request in one transaction. The merchant row is locked for the duration, so concurrent requests cannot overdraw. Requires an `idempotencyKey`, so a retried request cannot double-debit. A quote can be redeemed only once. |
| Settlement | Queued withdrawals are claimed atomically and sent through the provider. A provider that returns `{ settled: false }` leaves the withdrawal in Processing (the sandbox does this). On failure the INR is refunded in the same transaction that marks the withdrawal failed. |
| Address checks | Tron addresses are verified with the Base58Check checksum. EVM addresses are checked for format and non-zero value only (see [Limitations](#limitations)). |
| Auth | Email and password (scrypt). Server-side sessions with hashed tokens, HttpOnly SameSite=Strict cookies, 12-hour expiry. Sign-in is locked for 15 minutes after 10 failures per IP and email. Set `LOGIN_REQUIRED=false` to skip sign-in entirely (single-user use). |

## Live rate sources

Tried in this order. The first plausible result wins. A value outside `RATE_MIN_INR`..`RATE_MAX_INR` is discarded.

1. **CoinDCX** `GET https://api.coindcx.com/exchange/ticker`, market `USDTINR`, using the ask price. This is the price a buyer can actually acquire USDT at, and it is INR-native.
2. **CoinGecko** `GET https://api.coingecko.com/api/v3/simple/price?ids=tether&vs_currencies=inr`.
3. **Open Exchange Rates** `GET https://open.er-api.com/v6/latest/USD`, USD/INR, assuming 1 USDT = 1 USD. This is indicative only and the UI labels it as such.

All three are keyless. Check each provider's current terms before production use. Some require attribution, and rate limits apply.

The sandbox environment this was built in could not reach any of these hosts (the proxy returned 403), so **the live fetch path has not been exercised against the real endpoints**. Its behaviour is covered by unit tests using injected responses. Confirm `GET /api/rate` returns a value on your deployment before relying on it.

## Pricing

```
effectiveRate = marketRate × (1 + FX_MARKUP_BPS / 10000)
usdtGross     = floor(inrAmount / effectiveRate, 0.01)
usdtNet       = usdtGross − networkFee[network]
```

Example at a market rate of ₹84.10, spread 50 bps, TRC20 fee 1 USDT: ₹10,000 gives an effective rate of ₹84.5205, USDT gross 118.31, USDT net 117.31.

## API

All `/api/*` routes except `GET /api/config`, `POST /api/login` and the cron route need the session cookie. Request bodies must be `application/json`. This blocks cross-site form posts (CSRF) without a CORS preflight.

| Method and path | Purpose |
| --- | --- |
| `GET /api/config` | Networks, fees, limits, sandbox flag. Public. |
| `POST /api/login` | `{ email, password }` → sets session cookie |
| `POST /api/logout` | Ends the session |
| `GET /api/me` | Current merchant |
| `GET /api/summary` | Balance, settled USDT, in-progress count |
| `GET /api/rate` | Current INR per USDT and its source |
| `POST /api/quotes` | `{ amountInr, network }` → quote with `id` and `expiresAt` |
| `POST /api/withdrawals` | `{ quoteId, address, idempotencyKey }` → `201` new, `200` replayed |
| `GET /api/withdrawals` | Latest 50 withdrawals |
| `GET /api/ledger` | Latest 50 ledger entries |
| `POST /api/topup` | `{ amountInr }`. Sandbox provider only. |
| `GET /api/cron/process` | Settles queued withdrawals. Vercel Cron only: needs `Authorization: Bearer $CRON_SECRET`. |

Errors are `{ "error": { "code", "message" } }`. Common codes: `invalid_amount`, `amount_out_of_range`, `below_minimum`, `insufficient_balance` (422), `invalid_address`, `quote_expired` (410), `quote_already_used` (409), `rate_unavailable` (503), `too_many_attempts` (429).

## Configuration

Set these as environment variables, or in `.env` locally. Only `DATABASE_URL` is required.

| Variable | Default | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | none (required) | Postgres URL. Neon pooled URL, or `memory://` for a throwaway local database. |
| `PORT` | `3000` | HTTP port for local runs |
| `MERCHANT_EMAIL` | `merchant@example.com` | Login email |
| `MERCHANT_PASSWORD` | generated once locally | Becomes the password on every start. Required on Vercel unless `LOGIN_REQUIRED=false`. |
| `LOGIN_REQUIRED` | `true` | `false` removes the sign-in page. Every request then acts as `MERCHANT_EMAIL`. Anyone who can reach the URL can use the dashboard, so keep the deployment behind Vercel Deployment Protection or another gate. |
| `CRON_SECRET` | none | Bearer secret for `/api/cron/process`. The cron route refuses every call without it. |
| `COOKIE_SECURE` | `true` on Vercel, else `false` | Secure flag on the session cookie |
| `INLINE_WORKER` | `true` on Vercel, else `false` | Settle queued withdrawals inside the creating request |
| `FX_MARKUP_BPS` | `50` | Spread over the market rate, in basis points |
| `QUOTE_TTL_SECONDS` | `90` | Quote validity |
| `MIN_WITHDRAWAL_INR` / `MAX_WITHDRAWAL_INR` | `1000` / `500000` | Per-withdrawal limits |
| `MIN_NET_USDT` | `10` | Minimum USDT received after fees |
| `FEE_TRC20_USDT` / `FEE_BEP20_USDT` / `FEE_ERC20_USDT` | `1` / `0.5` / `5` | Flat network fees. Set them to what your provider actually charges. |
| `RATE_MIN_INR` / `RATE_MAX_INR` | `50` / `200` | Plausibility bounds for the rate |
| `WORKER_INTERVAL_MS` | `2000` | Local background worker tick (not used on Vercel) |
| `SANDBOX_DELAY_MS` | `3000` | Delay before the sandbox accepts a withdrawal |

## Going live

The payout provider is the single seam between this app and real money. It is `src/providers/sandbox.js`, selected in `src/runtime.js`. A real provider must have this shape:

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

1. **Ambiguous failures.** The worker refunds the INR on any thrown error. That is only safe when the provider can prove the transfer was never broadcast. If a request might have gone out (a timeout, for example), refunding risks paying the merchant twice. Make such cases retry or reconcile, and throw only on definite rejection.
2. **Stuck `processing` rows.** If a function dies mid-send, the row stays in `processing`. It needs a reconciliation job or an operator review screen.
3. **Funding source.** The sandbox top-up credits the ledger with no money behind it. Real payouts must be funded by a verified inflow (for example, a bank transfer you can prove), and the ledger must never be credited from the sandbox path in production. The app currently disables top-ups whenever the provider is not the sandbox.
4. **Wallet and treasury.** The app does not hold keys or custody funds. Decide where the USDT comes from, who controls the hot wallet key, and how it is funded and monitored. Do not put a private key in environment variables on a shared platform without a key-management plan.
5. **Compliance.** KYC/AML, travel-rule data, withdrawal screening, and tax treatment (TDS and VDA rules in India) are not implemented here.
6. **Rate and pricing terms.** Confirm the rate sources allow commercial use, and set the spread and fees deliberately.

## Limitations

- Only one merchant login is seeded from the environment. The schema has `merchant_id` throughout, but there is no signup or user management.
- EVM addresses are not checksum-verified, since EIP-55 needs keccak256 and this code does not include it.
- The live rate path is untested against the real endpoints (see above).
- Vercel Hobby cron runs once a day, so the cron route is only a backstop. Queued withdrawals normally settle inline.

## Layout

```
api/
  [...route].js      Vercel function: every /api/* route except the cron route
  cron/process.js    Vercel function: settles queued withdrawals (CRON_SECRET)
src/
  server.js          local entry point: HTTP server and background worker
  runtime.js         builds config, database (migrated), provider, rates and handler
  app.js             routes, JSON and cookie handling, static files, security headers
  payouts.js         quotes, withdrawals, idempotency, refunds, settlement
  auth.js            merchant accounts, sessions, Postgres-backed login limiter
  rates.js           rate sources, plausibility checks, cache and stale fallback
  money.js           integer money math and formatting
  networks.js        supported networks and address validators
  db.js              Postgres client (Neon via pg, or PGlite for memory://) and migrations
  schema.js          table definitions
  config.js          environment configuration
  providers/sandbox.js   simulated payout provider
public/              dashboard (vanilla HTML, CSS and JS, no build step)
test/                node:test suites (in-memory Postgres)
vercel.json          static output directory and the daily cron schedule
```
