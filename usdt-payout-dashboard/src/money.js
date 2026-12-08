import { badRequest } from './errors.js';

/** 1 USDT = 1,000,000 micro-USDT. All USDT math is done in integers. */
export const MICRO_PER_USDT = 1_000_000;
const MICRO_PER_CENT = 10_000;

/** Parses a rupee amount (number or string, commas allowed) into integer paise. */
export function rupeesToPaise(input) {
  const value =
    typeof input === 'string' && input.trim() !== '' ? Number(input.replace(/,/g, '')) : input;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw badRequest('invalid_amount', 'Enter an amount greater than zero');
  }
  const paise = Math.round(value * 100);
  if (Math.abs(paise - value * 100) > 1e-6) {
    throw badRequest('invalid_amount', 'Amount can have at most two decimal places');
  }
  return paise;
}

/**
 * Prices a withdrawal. `marketRate` is INR per 1 USDT (the price to buy USDT).
 * The spread moves the rate against the merchant, USDT is floored to 0.01,
 * and the flat network fee is deducted from the USDT that gets sent.
 */
export function computeQuote({ inrPaise, marketRate, markupBps, networkFeeUsdt }) {
  const effectiveRate = marketRate * (1 + markupBps / 10_000);
  const rawGrossMicro = (inrPaise / 100 / effectiveRate) * MICRO_PER_USDT;
  const usdtGrossMicro = Math.floor(rawGrossMicro / MICRO_PER_CENT + 1e-9) * MICRO_PER_CENT;
  const networkFeeMicro = Math.round(networkFeeUsdt * MICRO_PER_USDT);
  return {
    effectiveRate,
    usdtGrossMicro,
    networkFeeMicro,
    usdtNetMicro: usdtGrossMicro - networkFeeMicro,
  };
}

/** Paise to a two-decimal rupee string, e.g. 1050000 -> "10500.00". */
export function formatInr(paise) {
  return (paise / 100).toFixed(2);
}

/** Micro-USDT to a decimal string with at least two places, e.g. 117450000 -> "117.45". */
export function formatUsdt(micro) {
  const trimmed = (micro / MICRO_PER_USDT).toFixed(6).replace(/0+$/, '');
  const [whole, fraction = ''] = trimmed.split('.');
  return `${whole}.${fraction.padEnd(2, '0')}`;
}
