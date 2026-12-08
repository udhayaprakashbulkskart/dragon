import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EVM_ADDRESS, TRON_ADDRESS, tronAddress } from './helpers.js';
import { validateAddress } from '../src/networks.js';

test('accepts a well-formed Tron address with a valid Base58Check checksum', () => {
  assert.equal(TRON_ADDRESS.length, 34);
  assert.equal(TRON_ADDRESS[0], 'T');
  assert.equal(validateAddress('TRC20', TRON_ADDRESS), true);
  assert.equal(validateAddress('TRC20', tronAddress(Buffer.alloc(20, 0x42))), true);
});

test('rejects a Tron address whose checksum was altered', () => {
  const last = TRON_ADDRESS.at(-1);
  const tampered = TRON_ADDRESS.slice(0, -1) + (last === 'z' ? 'y' : 'z');
  assert.equal(validateAddress('TRC20', tampered), false);
});

test('rejects Tron-shaped strings of the wrong length or prefix', () => {
  assert.equal(validateAddress('TRC20', `T${'a'.repeat(10)}`), false);
  assert.equal(validateAddress('TRC20', EVM_ADDRESS), false);
});

test('accepts EVM addresses on BEP20 and ERC20 and rejects malformed or zero addresses', () => {
  assert.equal(validateAddress('BEP20', EVM_ADDRESS), true);
  assert.equal(validateAddress('ERC20', EVM_ADDRESS), true);
  assert.equal(validateAddress('ERC20', `0x${'0'.repeat(40)}`), false);
  assert.equal(validateAddress('ERC20', EVM_ADDRESS.slice(0, -2)), false);
  assert.equal(validateAddress('ERC20', EVM_ADDRESS.slice(2)), false);
});

test('rejects unknown networks and non-string addresses', () => {
  assert.equal(validateAddress('SOL', EVM_ADDRESS), false);
  assert.equal(validateAddress('ERC20', undefined), false);
});
