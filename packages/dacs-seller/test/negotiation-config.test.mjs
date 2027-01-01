import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parseRelay, TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import {
  assertSellerConfigComplete, listingTermsFromConfig, parseSellerConfig, parseSellerConfigForInstallation, SellerConfigError,
} from '../src/cli/config.mjs';

const { fixed, rules } = JSON.parse(readFileSync(new URL('./fixtures/negotiation-config/examples.json', import.meta.url)));
const relay = { origin: 'wss://relay.example.invalid', nodeKey: 'ab'.repeat(32), l2psUid: 'dacs-p2-testnet' };
const group = { relay, maxOpenTalks: 4, maxOpenPerBuyer: 2, settings: rules };
const pin = { chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, chainId: 1, relay };
const installation = { installedRelays: [pin], sellerRelay: parseRelay };
const bytes = negotiation => Buffer.from(JSON.stringify({ ...fixed, negotiation }));
const parse = (value, hooks = installation) => parseSellerConfigForInstallation(bytes(value), hooks);
const refused = field => error => {
  assert.ok(error instanceof SellerConfigError);
  assert.equal(error.message, 'seller_config_invalid{' + field + '}');
  assert.equal(error.field, field);
  return true;
};

test('Configuration keeps talks off without the group, one installed relay and a seller check', () => {
  const calls = [];
  const sellerRelay = value => { calls.push(value); return parseRelay(value); };
  const ordinary = parseSellerConfig(bytes());
  assert.equal(Object.hasOwn(ordinary, 'negotiation'), false);
  assert.deepEqual(parse(undefined, { ...installation, sellerRelay }), ordinary);
  assertSellerConfigComplete(ordinary);
  assert.throws(() => parseSellerConfig(bytes(group)), refused('$'));
  for (const installedRelays of [undefined, [], [pin, pin]]) {
    assert.throws(() => parse(group, { installedRelays, sellerRelay }), refused('$'));
  }
  assert.throws(() => parse(group, { installedRelays: [pin] }), refused('$'));
  assert.deepEqual(calls, []);
});

test('Configuration requires the four group members and closes both policy objects', () => {
  for (const key of Object.keys(group)) {
    assert.throws(() => parse({ ...group, [key]: undefined }), refused('negotiation.' + key));
  }
  for (const value of [null, [], false, { ...group, rpcUrl: fixed.rpcUrl }]) {
    assert.throws(() => parse(value), refused('negotiation'));
  }
  for (const settings of [null, [], { ...rules, extra: true }]) {
    assert.throws(() => parse({ ...group, settings }), refused('negotiation.settings'));
  }
  for (const answerMode of [undefined, null, 'manual', 'Ask', 1]) {
    assert.throws(() => parse({ ...group, settings: { answerMode } }), refused('negotiation.settings.answerMode'));
  }
});

test('Configuration requires positive safe places per buyer within the total, including exact JSON numbers', () => {
  for (const cap of [1, Number.MAX_SAFE_INTEGER]) {
    const value = { ...group, maxOpenTalks: cap, maxOpenPerBuyer: cap };
    assert.deepEqual(parse(value).negotiation, value);
  }
  for (const key of ['maxOpenTalks', 'maxOpenPerBuyer']) {
    const field = 'negotiation.' + key;
    for (const cap of [0, -1, 1.5, '2', true, null, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => parse({ ...group, [key]: cap }), refused(field));
    }
    const raw = token => parseSellerConfigForInstallation(
      Buffer.from(bytes({ ...group, [key]: 'cap' }).toString().replace('"cap"', token)), installation);
    for (const token of ['2.00000000000000001', '200000000000000001e-17', '1e1000']) {
      assert.throws(() => raw(token), refused(field));
    }
    assert.equal(raw('20e-1').negotiation[key], 2);
  }
  assert.throws(() => parse({ ...group, maxOpenPerBuyer: 5 }), refused('negotiation.maxOpenPerBuyer'));
});

test('Configuration accepts optional canonical DEM strings and keeps rejected prices out of errors', () => {
  for (const answerMode of ['ask', 'rules']) {
    for (const supplied of [{}, { lowestPrice: '0.000000001' }, { aimPrice: '999999999999999999.999999999' }, rules]) {
      const settings = { ...supplied, answerMode };
      const parsed = parse({ ...group, settings });
      assert.deepEqual(parsed.negotiation.settings, settings);
      assertSellerConfigComplete(parsed);
    }
    for (const key of ['lowestPrice', 'aimPrice']) {
      for (const price of [null, 8, [], '', '0', '-2', '02', '.1', '1.0', '8e2', ' 9', '0.0000000001', '1'.repeat(19), 'private']) {
        assert.throws(() => parse({ ...group, settings: { answerMode, [key]: price } }), error => {
          assert.equal(error.cause, undefined);
          return refused('negotiation.settings.' + key)(error);
        });
      }
    }
  }
});

test('Configuration binds the checked relay to the installed pin and contains relay errors', () => {
  const failure = refused('negotiation.relay');
  for (const change of [{ origin: 'wss://other.invalid' }, { origin: relay.origin + '/' }, { nodeKey: 'cd'.repeat(32) },
    { nodeKey: 'short' }, { l2psUid: 'other' }, { extra: true }, { origin: undefined }]) {
    assert.throws(() => parse({ ...group, relay: { ...relay, ...change } }), failure);
  }
  for (const sellerRelay of [() => null, () => true, () => ({ ...relay, origin: 'wss://other.invalid' }),
    () => { throw new Error('private'); }]) {
    assert.throws(() => parse(group, { ...installation, sellerRelay }), error => {
      assert.equal(error.cause, undefined);
      return failure(error);
    });
  }
});

test('Configuration rechecks completeness and leaves private policy out of listing terms', () => {
  const parsed = parse(group);
  assert.deepEqual(parsed.negotiation, group);
  const terms = config => listingTermsFromConfig(config, 'test-seller');
  assert.deepEqual(terms(parsed), terms(parseSellerConfig(bytes())));
  delete parsed.negotiation.settings.answerMode;
  assert.throws(() => assertSellerConfigComplete(parsed), refused('negotiation.settings.answerMode'));
});

test('Configuration supplies the approved chain root for a streamed relay check', async () => {
  const calls = [];
  const sellerRelay = value => { calls.push(value); return parseRelay(value); };
  const { rpcUrl, negotiation } = parse(group, { ...installation, sellerRelay });
  assert.deepEqual(calls, [relay]);
  assert.equal(rpcUrl, fixed.rpcUrl + '/');
  const signal = new AbortController().signal;
  for (const length of ['003', null]) {
    const data = Uint8Array.of(0, 128, 255);
    const upstream = new Response(data, { status: 503, headers: length === null ? {} : { 'Content-Length': length } });
    const config = {
      rpcUrl, relay: negotiation.relay, chainIdentity: pin.chainIdentity, now: () => 1, until: null,
      async read(body, requestSignal) {
        calls.push([rpcUrl, body, requestSignal]);
        return { status: upstream.status, contentLength: upstream.headers.get('content-length'), body: upstream.body };
      },
    };
    const result = await config.read('{}', signal);
    assert.deepEqual(calls.at(-1), [fixed.rpcUrl + '/', '{}', signal]);
    assert.equal(result.status, 503);
    assert.equal(result.contentLength, length);
    assert.equal(result.body, upstream.body);
    assert.deepEqual((await result.body.getReader().read()).value, data);
  }
});
