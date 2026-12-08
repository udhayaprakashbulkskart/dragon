import { randomBytes } from 'node:crypto';

/**
 * Sandbox payout provider. Nothing is broadcast to any chain. After `delayMs`
 * it returns a random 32-byte transaction hash, so the full lifecycle
 * (queued -> processing -> completed) runs end to end without moving funds.
 *
 * To go live, add a provider in this folder with the same shape:
 *   { name, send({ withdrawalId, network, address, amountUsdtMicro }) => { txHash } }
 * and select it in src/app.js. See the README for the contract it must follow.
 */
export function createSandboxProvider({ delayMs = 0 } = {}) {
  return {
    name: 'sandbox',
    async send() {
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      return { txHash: randomBytes(32).toString('hex') };
    },
  };
}
