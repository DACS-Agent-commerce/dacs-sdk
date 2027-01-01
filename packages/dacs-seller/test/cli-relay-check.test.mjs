import assert from 'node:assert/strict';
import test from 'node:test';
import { parseSellerConfig, sellerRelay } from '../src/cli/config.mjs';
import { privateModule } from './helpers/private-module.mjs';

const pin = Object.freeze({ origin: 'wss://talk.example.invalid', nodeKey: 'ab'.repeat(32), l2psUid: 'dacs-p2-testnet' });
const invalidGroup = { code: 'seller_config_invalid', field: 'negotiation' };
const invalidRelay = { code: 'seller_config_invalid', field: 'negotiation.relay' };

test('Group returns null for an absent negotiation group', () => {
  assert.equal(sellerRelay(), null);
});

test('Group requires a plain negotiation object', () => {
  for (const value of [[], null, false, 1, 'relay', new Date(0), Object.create({ relay: pin }), new Proxy({}, {})]) {
    assert.throws(() => sellerRelay(value), invalidGroup);
  }
});

test('Group returns a frozen copy of a valid relay independently of installation', () => {
  for (const relay of [{ ...pin }, { ...pin, origin: 'wss://other.example.invalid' }, { ...pin, nodeKey: 'ef'.repeat(32) }]) {
    const result = sellerRelay({ relay });
    assert.deepEqual(result, relay);
    assert.notEqual(result, relay);
    assert.ok(Object.isFrozen(result));
  }
});

test('Group reads only the relay from a null-prototype negotiation object', () => {
  const relay = { ...pin };
  const result = sellerRelay(Object.assign(Object.create(null), { relay, extra: true }));
  assert.deepEqual(result, pin);
  assert.notEqual(result, relay);
  assert.notEqual(result, pin);
  assert.ok(Object.isFrozen(result));
});

test('Group requires its own relay data', () => {
  assert.throws(() => sellerRelay({}), invalidRelay);
  assert.throws(() => sellerRelay({ get relay() { return assert.fail('relay getter ran'); } }), invalidRelay);
});

test('Group requires exact relay fields with a valid origin, node key and subnet', () => {
  for (const relay of [null, [], {}, { ...pin, extra: true }, { ...pin, origin: 'https://talk.example.invalid' },
    { ...pin, nodeKey: 'ef' }, { ...pin, l2psUid: 'other' }]) {
    assert.throws(() => sellerRelay({ relay }), invalidRelay);
  }
});

test('The seller config template omits negotiation and the parser refuses a relay-only group', async () => {
  const { configTemplateText } = await privateModule(new URL('../src/cli/init.mjs', import.meta.url), ['configTemplateText']);
  const template = configTemplateText('/seller');
  const config = JSON.parse(template);
  assert.equal(Object.hasOwn(config, 'negotiation'), false);
  assert.doesNotThrow(() => parseSellerConfig(Buffer.from(template)));
  config.negotiation = { relay: pin };
  assert.throws(() => parseSellerConfig(Buffer.from(JSON.stringify(config))), { code: 'seller_config_invalid', field: '$' });
});

for (const command of ['main', 'doctor']) {
  test(`${command} diagnostics name only the negotiation group and its relay`, async () => {
    const { safeConfigField } = await privateModule(new URL(`../src/cli/${command}.mjs`, import.meta.url), ['safeConfigField']);
    for (const field of ['negotiation', 'negotiation.relay']) assert.equal(safeConfigField('seller_config_invalid', field), field);
    assert.equal(safeConfigField('seller_config_invalid', 'negotiation.other'), '$');
  });
}
