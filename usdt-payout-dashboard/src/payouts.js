import { randomUUID } from 'node:crypto';
import { tx } from './db.js';
import { AppError, badRequest } from './errors.js';
import { computeQuote, formatInr, formatUsdt, MICRO_PER_USDT, rupeesToPaise } from './money.js';
import { NETWORKS, validateAddress } from './networks.js';

const MAX_TOPUP_INR = 10_000_000;
const IDEMPOTENCY_KEY_LENGTH = { min: 8, max: 100 };

const iso = (ms) => new Date(ms).toISOString();
const isUniqueViolation = (err) => /UNIQUE constraint failed/.test(err?.message ?? '');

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

export function createPayoutService({ db, config, rates, provider, now = () => Date.now() }) {
  const balanceOf = (merchantId) =>
    db.prepare('SELECT COALESCE(SUM(amount_paise), 0) AS balance FROM ledger WHERE merchant_id = ?').get(merchantId)
      .balance;

  const findByKey = (merchantId, key) =>
    db.prepare('SELECT * FROM withdrawals WHERE merchant_id = ? AND idempotency_key = ?').get(merchantId, key);

  /** Marks a processing withdrawal failed and credits the INR back, in one transaction. */
  function failAndRefund(w, reason) {
    tx(db, () => {
      const res = db
        .prepare(
          "UPDATE withdrawals SET status = 'failed', failure_reason = ?, updated_at = ? WHERE id = ? AND status = 'processing'",
        )
        .run(String(reason).slice(0, 300), now(), w.id);
      if (res.changes !== 1) return;
      db.prepare(
        "INSERT INTO ledger (merchant_id, kind, amount_paise, withdrawal_id, memo, created_at) VALUES (?, 'withdrawal_refund', ?, ?, 'Refund for failed USDT withdrawal', ?)",
      ).run(w.merchant_id, w.inr_paise, w.id, now());
    });
  }

  return {
    balanceOf,

    getSummary(merchantId) {
      const settled = db
        .prepare(
          "SELECT COALESCE(SUM(usdt_net_micro), 0) AS usdt, COUNT(*) AS n FROM withdrawals WHERE merchant_id = ? AND status = 'completed'",
        )
        .get(merchantId);
      const open = db
        .prepare(
          "SELECT COUNT(*) AS n, COALESCE(SUM(inr_paise), 0) AS inr FROM withdrawals WHERE merchant_id = ? AND status IN ('pending', 'processing')",
        )
        .get(merchantId);
      return {
        balanceInr: formatInr(balanceOf(merchantId)),
        settledUsdt: formatUsdt(settled.usdt),
        settledCount: settled.n,
        openCount: open.n,
        openInr: formatInr(open.inr),
      };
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
      if (balanceOf(merchantId) < inrPaise) {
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
      db.prepare(
        `INSERT INTO quotes (id, merchant_id, network, inr_paise, market_rate, rate_source, effective_rate, markup_bps,
           usdt_gross_micro, network_fee_micro, usdt_net_micro, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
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
      );
      return { ...serializeQuote(row), rateStale: rate.stale };
    },

    /**
     * Turns a quote into a withdrawal. Debits INR and records the request in one transaction.
     * Repeating an idempotencyKey returns the original withdrawal (replayed: true) and does not debit twice.
     */
    createWithdrawal(merchantId, body = {}) {
      const idempotencyKey = typeof body.idempotencyKey === 'string' ? body.idempotencyKey.trim() : '';
      if (idempotencyKey.length < IDEMPOTENCY_KEY_LENGTH.min || idempotencyKey.length > IDEMPOTENCY_KEY_LENGTH.max) {
        throw badRequest(
          'invalid_idempotency_key',
          `idempotencyKey must be ${IDEMPOTENCY_KEY_LENGTH.min}-${IDEMPOTENCY_KEY_LENGTH.max} characters`,
        );
      }
      const replay = findByKey(merchantId, idempotencyKey);
      if (replay) return { withdrawal: serializeWithdrawal(replay), replayed: true };

      const quote = db
        .prepare('SELECT * FROM quotes WHERE id = ? AND merchant_id = ?')
        .get(String(body.quoteId ?? ''), merchantId);
      if (!quote) throw new AppError(404, 'quote_not_found', 'Quote not found. Request a new quote.');

      const address = typeof body.address === 'string' ? body.address.trim() : '';
      if (!validateAddress(quote.network, address)) {
        throw badRequest('invalid_address', `That is not a valid ${NETWORKS[quote.network].label} (${quote.network}) address`);
      }
      if (now() > quote.expires_at) {
        throw new AppError(410, 'quote_expired', 'This quote has expired. Request a new one.');
      }
      if (db.prepare('SELECT 1 FROM withdrawals WHERE quote_id = ?').get(quote.id)) {
        throw new AppError(409, 'quote_already_used', 'This quote has already been used.');
      }

      try {
        const created = tx(db, () => {
          if (balanceOf(merchantId) < quote.inr_paise) {
            throw new AppError(422, 'insufficient_balance', 'Insufficient balance for this withdrawal');
          }
          const id = randomUUID();
          const ts = now();
          db.prepare(
            `INSERT INTO withdrawals (id, merchant_id, quote_id, idempotency_key, network, address, inr_paise, effective_rate,
               usdt_gross_micro, network_fee_micro, usdt_net_micro, status, provider, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
          ).run(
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
            ts,
          );
          db.prepare(
            "INSERT INTO ledger (merchant_id, kind, amount_paise, withdrawal_id, memo, created_at) VALUES (?, 'withdrawal_debit', ?, ?, ?, ?)",
          ).run(merchantId, -quote.inr_paise, id, `USDT withdrawal (${quote.network})`, ts);
          return db.prepare('SELECT * FROM withdrawals WHERE id = ?').get(id);
        });
        return { withdrawal: serializeWithdrawal(created), replayed: false };
      } catch (err) {
        if (isUniqueViolation(err)) {
          const again = findByKey(merchantId, idempotencyKey);
          if (again) return { withdrawal: serializeWithdrawal(again), replayed: true };
          throw new AppError(409, 'quote_already_used', 'This quote has already been used.');
        }
        throw err;
      }
    },

    listWithdrawals(merchantId, limit = 50) {
      return db
        .prepare('SELECT * FROM withdrawals WHERE merchant_id = ? ORDER BY rowid DESC LIMIT ?')
        .all(merchantId, limit)
        .map(serializeWithdrawal);
    },

    listLedger(merchantId, limit = 50) {
      return db
        .prepare('SELECT * FROM ledger WHERE merchant_id = ? ORDER BY id DESC LIMIT ?')
        .all(merchantId, limit)
        .map(serializeLedger);
    },

    /** Adds INR to the balance. Only available when the sandbox provider is active. */
    topUp(merchantId, body = {}) {
      if (provider.name !== 'sandbox') {
        throw new AppError(403, 'not_available', 'Top-ups are only available in sandbox mode');
      }
      const paise = rupeesToPaise(body.amountInr);
      if (paise / 100 > MAX_TOPUP_INR) {
        throw badRequest('amount_out_of_range', `A top-up cannot exceed ₹${MAX_TOPUP_INR}`);
      }
      db.prepare(
        "INSERT INTO ledger (merchant_id, kind, amount_paise, withdrawal_id, memo, created_at) VALUES (?, 'topup', ?, NULL, 'Sandbox top-up', ?)",
      ).run(merchantId, paise, now());
      return { balanceInr: formatInr(balanceOf(merchantId)) };
    },

    /** Sends queued withdrawals through the provider, oldest first. Called by the background worker. */
    async processPending({ limit = 10 } = {}) {
      const queued = db
        .prepare("SELECT * FROM withdrawals WHERE status = 'pending' ORDER BY rowid ASC LIMIT ?")
        .all(limit);
      let processed = 0;
      for (const w of queued) {
        const claim = db
          .prepare("UPDATE withdrawals SET status = 'processing', updated_at = ? WHERE id = ? AND status = 'pending'")
          .run(now(), w.id);
        if (claim.changes !== 1) continue;
        processed += 1;
        try {
          const result = await provider.send({
            withdrawalId: w.id,
            network: w.network,
            address: w.address,
            amountUsdtMicro: w.usdt_net_micro,
          });
          db.prepare(
            "UPDATE withdrawals SET status = 'completed', tx_hash = ?, provider = ?, updated_at = ? WHERE id = ? AND status = 'processing'",
          ).run(result.txHash, provider.name, now(), w.id);
        } catch (err) {
          failAndRefund(w, err.message || 'Payout provider error');
        }
      }
      return processed;
    },
  };
}
