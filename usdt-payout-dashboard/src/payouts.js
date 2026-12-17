import { randomUUID } from 'node:crypto';
import { AppError, badRequest } from './errors.js';
import { computeQuote, formatInr, formatUsdt, MICRO_PER_USDT, rupeesToPaise } from './money.js';
import { NETWORKS, validateAddress } from './networks.js';

const MAX_TOPUP_INR = 10_000_000;
const IDEMPOTENCY_KEY_LENGTH = { min: 8, max: 100 };

const iso = (ms) => new Date(ms).toISOString();
const firstRow = (rows) => rows[0] ?? null;

function serializeQuote(q) {
  return {
    id: q.id,
    network: q.network,
    networkLabel: NETWORKS[q.network].label,
    inrAmount: formatInr(q.inr_paise),
    rate: {
      market: q.market_rate.toFixed(4),
      effective: q.effective_rate.toFixed(4),
      source: q.rate_source,
      markupBps: q.markup_bps,
    },
    usdtGross: formatUsdt(q.usdt_gross_micro),
    networkFeeUsdt: formatUsdt(q.network_fee_micro),
    usdtNet: formatUsdt(q.usdt_net_micro),
    expiresAt: iso(q.expires_at),
  };
}

function serializeWithdrawal(w) {
  return {
    id: w.id,
    status: w.status,
    network: w.network,
    networkLabel: NETWORKS[w.network].label,
    address: w.address,
    inrAmount: formatInr(w.inr_paise),
    rate: w.effective_rate.toFixed(4),
    usdtGross: formatUsdt(w.usdt_gross_micro),
    networkFeeUsdt: formatUsdt(w.network_fee_micro),
    usdtNet: formatUsdt(w.usdt_net_micro),
    provider: w.provider,
    txHash: w.tx_hash,
    failureReason: w.failure_reason,
    createdAt: iso(w.created_at),
    updatedAt: iso(w.updated_at),
  };
}

function serializeLedger(e) {
  return {
    id: e.id,
    kind: e.kind,
    amountInr: `${e.amount_paise < 0 ? '-' : '+'}${formatInr(Math.abs(e.amount_paise))}`,
    memo: e.memo,
    withdrawalId: e.withdrawal_id,
    createdAt: iso(e.created_at),
  };
}

/**
 * Payout logic on top of Postgres. Every money movement runs in a transaction.
 * The ledger is append-only, and a merchant's balance is the sum of its ledger rows.
 */
export function createPayoutService({ db, config, rates, provider, now = () => Date.now() }) {
  // `q` is either the database or an open transaction. Both expose query(text, params).
  // SUM over BIGINT yields NUMERIC, which pg returns as a string, so cast back to BIGINT.
  const balanceOf = async (q, merchantId) =>
    Number(
      firstRow(
        await q.query(
          'SELECT COALESCE(SUM(amount_paise), 0)::bigint AS balance FROM ledger WHERE merchant_id = $1',
          [merchantId],
        ),
      ).balance,
    );

  /** Marks a processing withdrawal failed and credits the INR back, in one transaction. */
  async function failAndRefund(w, reason) {
    await db.transaction(async (tx) => {
      const failed = await tx.query(
        `UPDATE withdrawals SET status = 'failed', failure_reason = $1, updated_at = $2
         WHERE id = $3 AND status = 'processing' RETURNING id`,
        [String(reason).slice(0, 300), now(), w.id],
      );
      if (failed.length !== 1) return;
      await tx.query(
        `INSERT INTO ledger (merchant_id, kind, amount_paise, withdrawal_id, memo, created_at)
         VALUES ($1, 'withdrawal_refund', $2, $3, 'Refund for failed USDT withdrawal', $4)`,
        [w.merchant_id, w.inr_paise, w.id, now()],
      );
    });
  }

  return {
    balanceOf: (merchantId) => balanceOf(db, merchantId),

    async getSummary(merchantId) {
      const settled = firstRow(
        await db.query(
          `SELECT COALESCE(SUM(usdt_net_micro), 0)::bigint AS usdt, COUNT(*)::bigint AS n
           FROM withdrawals WHERE merchant_id = $1 AND status = 'completed'`,
          [merchantId],
        ),
      );
      const open = firstRow(
        await db.query(
          `SELECT COUNT(*)::bigint AS n, COALESCE(SUM(inr_paise), 0)::bigint AS inr
           FROM withdrawals WHERE merchant_id = $1 AND status IN ('pending', 'processing')`,
          [merchantId],
        ),
      );
      return {
        balanceInr: formatInr(await balanceOf(db, merchantId)),
        settledUsdt: formatUsdt(settled.usdt),
        settledCount: Number(settled.n),
        openCount: Number(open.n),
        openInr: formatInr(Number(open.inr)),
      };
    },

    async getWithdrawal(merchantId, id) {
      const row = firstRow(
        await db.query('SELECT * FROM withdrawals WHERE id = $1 AND merchant_id = $2', [id, merchantId]),
      );
      return row ? serializeWithdrawal(row) : null;
    },

    async createQuote(merchantId, body = {}) {
      const network = typeof body.network === 'string' ? body.network : '';
      if (!NETWORKS[network]) throw badRequest('invalid_network', 'Choose TRC20, BEP20 or ERC20');

      const inrPaise = rupeesToPaise(body.amountInr);
      const inr = inrPaise / 100;
      if (inr < config.minWithdrawalInr || inr > config.maxWithdrawalInr) {
        throw badRequest(
          'amount_out_of_range',
          `Amount must be between ₹${config.minWithdrawalInr} and ₹${config.maxWithdrawalInr}`,
        );
      }
      if ((await balanceOf(db, merchantId)) < inrPaise) {
        throw new AppError(422, 'insufficient_balance', 'Insufficient balance for this amount');
      }

      const rate = await rates.getRate();
      const priced = computeQuote({
        inrPaise,
        marketRate: rate.rate,
        markupBps: config.markupBps,
        networkFeeUsdt: config.networkFeesUsdt[network],
      });
      if (priced.usdtNetMicro < config.minNetUsdt * MICRO_PER_USDT) {
        throw badRequest(
          'below_minimum',
          `After network fees you would receive less than ${config.minNetUsdt} USDT. Increase the amount.`,
        );
      }

      const ts = now();
      const row = {
        id: randomUUID(),
        merchant_id: merchantId,
        network,
        inr_paise: inrPaise,
        market_rate: rate.rate,
        rate_source: rate.source,
        effective_rate: priced.effectiveRate,
        markup_bps: config.markupBps,
        usdt_gross_micro: priced.usdtGrossMicro,
        network_fee_micro: priced.networkFeeMicro,
        usdt_net_micro: priced.usdtNetMicro,
        expires_at: ts + config.quoteTtlSeconds * 1000,
        created_at: ts,
      };
      await db.query(
        `INSERT INTO quotes (id, merchant_id, network, inr_paise, market_rate, rate_source, effective_rate, markup_bps,
           usdt_gross_micro, network_fee_micro, usdt_net_micro, expires_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [
          row.id,
          row.merchant_id,
          row.network,
          row.inr_paise,
          row.market_rate,
          row.rate_source,
          row.effective_rate,
          row.markup_bps,
          row.usdt_gross_micro,
          row.network_fee_micro,
          row.usdt_net_micro,
          row.expires_at,
          row.created_at,
        ],
      );
      return { ...serializeQuote(row), rateStale: rate.stale };
    },

    /**
     * Turns a quote into a withdrawal. Debits INR and records the request in one transaction.
     * Repeating an idempotencyKey returns the original withdrawal (replayed: true) and does not debit twice.
     *
     * The merchant row is locked first, so concurrent requests for one merchant run one at a time.
     * Without the lock, two withdrawals could both pass the balance check and overdraw the account.
     */
    async createWithdrawal(merchantId, body = {}) {
      const idempotencyKey = typeof body.idempotencyKey === 'string' ? body.idempotencyKey.trim() : '';
      if (idempotencyKey.length < IDEMPOTENCY_KEY_LENGTH.min || idempotencyKey.length > IDEMPOTENCY_KEY_LENGTH.max) {
        throw badRequest(
          'invalid_idempotency_key',
          `idempotencyKey must be ${IDEMPOTENCY_KEY_LENGTH.min}-${IDEMPOTENCY_KEY_LENGTH.max} characters`,
        );
      }
      const quoteId = String(body.quoteId ?? '');
      const address = typeof body.address === 'string' ? body.address.trim() : '';

      return db.transaction(async (tx) => {
        await tx.query('SELECT id FROM merchants WHERE id = $1 FOR UPDATE', [merchantId]);

        const replay = firstRow(
          await tx.query('SELECT * FROM withdrawals WHERE merchant_id = $1 AND idempotency_key = $2', [
            merchantId,
            idempotencyKey,
          ]),
        );
        if (replay) return { withdrawal: serializeWithdrawal(replay), replayed: true };

        const quote = firstRow(
          await tx.query('SELECT * FROM quotes WHERE id = $1 AND merchant_id = $2', [quoteId, merchantId]),
        );
        if (!quote) throw new AppError(404, 'quote_not_found', 'Quote not found. Request a new quote.');

        if (!validateAddress(quote.network, address)) {
          throw badRequest(
            'invalid_address',
            `That is not a valid ${NETWORKS[quote.network].label} (${quote.network}) address`,
          );
        }
        if (now() > quote.expires_at) {
          throw new AppError(410, 'quote_expired', 'This quote has expired. Request a new one.');
        }
        if (firstRow(await tx.query('SELECT 1 FROM withdrawals WHERE quote_id = $1', [quote.id]))) {
          throw new AppError(409, 'quote_already_used', 'This quote has already been used.');
        }
        if ((await balanceOf(tx, merchantId)) < quote.inr_paise) {
          throw new AppError(422, 'insufficient_balance', 'Insufficient balance for this withdrawal');
        }

        const id = randomUUID();
        const ts = now();
        const [row] = await tx.query(
          `INSERT INTO withdrawals (id, merchant_id, quote_id, idempotency_key, network, address, inr_paise, effective_rate,
             usdt_gross_micro, network_fee_micro, usdt_net_micro, status, provider, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'pending', $12, $13, $13)
           RETURNING *`,
          [
            id,
            merchantId,
            quote.id,
            idempotencyKey,
            quote.network,
            address,
            quote.inr_paise,
            quote.effective_rate,
            quote.usdt_gross_micro,
            quote.network_fee_micro,
            quote.usdt_net_micro,
            provider.name,
            ts,
          ],
        );
        await tx.query(
          `INSERT INTO ledger (merchant_id, kind, amount_paise, withdrawal_id, memo, created_at)
           VALUES ($1, 'withdrawal_debit', $2, $3, $4, $5)`,
          [merchantId, -quote.inr_paise, id, `USDT withdrawal (${quote.network})`, ts],
        );
        return { withdrawal: serializeWithdrawal(row), replayed: false };
      });
    },

    async listWithdrawals(merchantId, limit = 50) {
      const rows = await db.query('SELECT * FROM withdrawals WHERE merchant_id = $1 ORDER BY seq DESC LIMIT $2', [
        merchantId,
        limit,
      ]);
      return rows.map(serializeWithdrawal);
    },

    async listLedger(merchantId, limit = 50) {
      const rows = await db.query('SELECT * FROM ledger WHERE merchant_id = $1 ORDER BY id DESC LIMIT $2', [
        merchantId,
        limit,
      ]);
      return rows.map(serializeLedger);
    },

    /** Adds INR to the balance. Only available when the sandbox provider is active. */
    async topUp(merchantId, body = {}) {
      if (provider.name !== 'sandbox') {
        throw new AppError(403, 'not_available', 'Top-ups are only available in sandbox mode');
      }
      const paise = rupeesToPaise(body.amountInr);
      if (paise / 100 > MAX_TOPUP_INR) {
        throw badRequest('amount_out_of_range', `A top-up cannot exceed ₹${MAX_TOPUP_INR}`);
      }
      return db.transaction(async (tx) => {
        await tx.query(
          `INSERT INTO ledger (merchant_id, kind, amount_paise, withdrawal_id, memo, created_at)
           VALUES ($1, 'topup', $2, NULL, 'Sandbox top-up', $3)`,
          [merchantId, paise, now()],
        );
        return { balanceInr: formatInr(await balanceOf(tx, merchantId)) };
      });
    },

    /**
     * Sends queued withdrawals through the provider, oldest first. Called by the local worker,
     * inline after a withdrawal on serverless, and by the cron route. Claiming a row is atomic,
     * so overlapping runs never send the same withdrawal twice.
     */
    async processPending({ limit = 10 } = {}) {
      const queued = await db.query("SELECT id FROM withdrawals WHERE status = 'pending' ORDER BY seq ASC LIMIT $1", [
        limit,
      ]);
      let processed = 0;
      for (const { id } of queued) {
        const claimed = firstRow(
          await db.query(
            "UPDATE withdrawals SET status = 'processing', updated_at = $1 WHERE id = $2 AND status = 'pending' RETURNING *",
            [now(), id],
          ),
        );
        if (!claimed) continue;
        processed += 1;
        try {
          const result = await provider.send({
            withdrawalId: claimed.id,
            network: claimed.network,
            address: claimed.address,
            amountUsdtMicro: claimed.usdt_net_micro,
          });
          if (result.settled === false) {
            // Accepted but not settled: the row stays in processing until something reconciles it.
            await db.query(
              "UPDATE withdrawals SET provider = $1, updated_at = $2 WHERE id = $3 AND status = 'processing'",
              [provider.name, now(), claimed.id],
            );
            continue;
          }
          await db.query(
            "UPDATE withdrawals SET status = 'completed', tx_hash = $1, provider = $2, updated_at = $3 WHERE id = $4 AND status = 'processing'",
            [result.txHash, provider.name, now(), claimed.id],
          );
        } catch (err) {
          await failAndRefund(claimed, err.message || 'Payout provider error');
        }
      }
      return processed;
    },
  };
}
