import { createHash } from 'node:crypto';

/*
 * Supported payout networks and address validators.
 * Tron (TRC20) addresses are Base58Check encoded, so the checksum is verified.
 * EVM (BEP20, ERC20) addresses are checked for format only, because verifying
 * the EIP-55 mixed-case checksum needs keccak256, which Node's crypto module lacks.
 */

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_INDEX = new Map([...BASE58].map((ch, i) => [ch, BigInt(i)]));
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const EVM_ZERO_ADDRESS = /^0x0{40}$/;

const sha256 = (buf) => createHash('sha256').update(buf).digest();

function base58Decode(text) {
  let value = 0n;
  for (const ch of text) {
    const digit = BASE58_INDEX.get(ch);
    if (digit === undefined) return null;
    value = value * 58n + digit;
  }
  let hex = value.toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  const body = value === 0n ? Buffer.alloc(0) : Buffer.from(hex, 'hex');
  const leadingOnes = text.match(/^1*/)[0].length;
  return Buffer.concat([Buffer.alloc(leadingOnes), body]);
}

export function isValidTronAddress(address) {
  if (address.length !== 34 || !address.startsWith('T')) return false;
  const bytes = base58Decode(address);
  if (!bytes || bytes.length !== 25 || bytes[0] !== 0x41) return false;
  const payload = bytes.subarray(0, 21);
  const checksum = bytes.subarray(21);
  return sha256(sha256(payload)).subarray(0, 4).equals(checksum);
}

export function isValidEvmAddress(address) {
  return EVM_ADDRESS.test(address) && !EVM_ZERO_ADDRESS.test(address);
}

export const NETWORKS = {
  TRC20: {
    id: 'TRC20',
    label: 'Tron',
    addressHint: 'Tron address: starts with T, 34 characters',
    validate: isValidTronAddress,
  },
  BEP20: {
    id: 'BEP20',
    label: 'BNB Smart Chain',
    addressHint: 'BNB Smart Chain address: 0x followed by 40 hex characters',
    validate: isValidEvmAddress,
  },
  ERC20: {
    id: 'ERC20',
    label: 'Ethereum',
    addressHint: 'Ethereum address: 0x followed by 40 hex characters',
    validate: isValidEvmAddress,
  },
};

export function validateAddress(networkId, address) {
  const network = NETWORKS[networkId];
  return Boolean(network) && typeof address === 'string' && network.validate(address);
}
