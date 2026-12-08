import { createHash } from 'node:crypto';

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const sha256 = (buf) => createHash('sha256').update(buf).digest();

export function base58Encode(bytes) {
  let n = BigInt(`0x${Buffer.from(bytes).toString('hex')}`);
  let out = '';
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const byte of bytes) {
    if (byte !== 0) break;
    out = `1${out}`;
  }
  return out;
}

/** Builds a valid Tron address (0x41 prefix plus Base58Check) from a 20-byte payload. */
export function tronAddress(payload20) {
  const body = Buffer.concat([Buffer.from([0x41]), payload20]);
  return base58Encode(Buffer.concat([body, sha256(sha256(body)).subarray(0, 4)]));
}

export const TRON_ADDRESS = tronAddress(Buffer.alloc(20, 0x11));
export const EVM_ADDRESS = `0x${'ab'.repeat(20)}`;
