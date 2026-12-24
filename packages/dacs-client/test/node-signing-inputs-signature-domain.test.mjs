import test from 'node:test';
import assert from 'node:assert/strict';
import { ok } from './helpers/tp1-node-fixture.mjs';
import { spiedWorld } from './helpers/node-wallet-signing-spy.mjs';
import { BARE_HASH_DOMAIN, signatureDomainFromNetworkInfo } from '../src/dacs/transaction-signature-domain.mjs';
import { hasTransactionHashShape, signsTransactionHash } from '../src/wallet/node-signing-inputs.mjs';

const utf8 = (text) => new TextEncoder().encode(text);
const answerWith = (value) => new Response(JSON.stringify(ok(value)), { headers: { 'content-type': 'application/json' } });
const ACTIVE_INFO = Object.freeze({ forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight: 0 } }, chainId: 1337 });
const INACTIVE_INFO = Object.freeze({ forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } }, chainId: 1337 });
const setNetworkInfo = (w, infoOrFn) => {
  w.node.intercept = (row) => (row.body.method === 'nodeCall' && row.body.params?.[0]?.message === 'getNetworkInfo'
    ? answerWith(typeof infoOrFn === 'function' ? infoOrFn(row) : infoOrFn) : undefined);
};
const loadDemos = async () => (await (await import('../src/wallet/node-demos-loading.mjs')).loadNodeDemos()).Demos;

// Replaces the exact message handed to crypto.sign inside Demos.prototype.sign while keeping finalization unchanged.
const withSignedPreimage = (original, preimage) => function signWithPreimage(rawTx, options) {
  const outer = this;
  const cryptoProxy = new Proxy(outer.crypto, {
    get: (target, key) => (key === 'sign'
      ? (algorithm, messageBytes) => {
          const text = Buffer.from(messageBytes).toString('utf8');
          const hash = text.slice(-64);
          return target.sign(algorithm, utf8(preimage(hash)));
        }
      : Reflect.get(target, key)),
  });
  const shadow = Object.create(outer, { crypto: { value: cryptoProxy } });
  return Reflect.apply(original, shadow, [rawTx, options]);
};

test('signsTransactionHash accepts only the exact form of a verified domain and refuses unknown or mismatched domains; hasTransactionHashShape covers both shapes', () => {
  const hash = 'a'.repeat(64);
  const active = signatureDomainFromNetworkInfo(ACTIVE_INFO);
  const inactive = signatureDomainFromNetworkInfo(INACTIVE_INFO);

  assert.equal(signsTransactionHash(utf8(`demos-tx:v1:1337:${hash}`), hash, active), true);
  assert.equal(signsTransactionHash(utf8(hash), hash, active), false, 'active domain refuses bare hash');
  assert.equal(signsTransactionHash(utf8(`demos-tx:v1:999:${hash}`), hash, active), false, 'active domain refuses another chain id');

  assert.equal(signsTransactionHash(utf8(hash), hash, inactive), true);
  assert.equal(signsTransactionHash(utf8(hash), hash, BARE_HASH_DOMAIN), true);
  assert.equal(signsTransactionHash(utf8(`demos-tx:v1:1337:${hash}`), hash, inactive), false, 'inactive domain refuses chain form');

  for (const unknown of [undefined, null, { activated: true, chainId: 1337 }, { activated: false, chainId: null }]) {
    assert.equal(signsTransactionHash(utf8(hash), hash, unknown), false, 'unknown domain refuses bare hash');
    assert.equal(signsTransactionHash(utf8(`demos-tx:v1:1337:${hash}`), hash, unknown), false, 'unknown domain refuses chain form');
  }

  assert.equal(hasTransactionHashShape(utf8(hash)), true);
  assert.equal(hasTransactionHashShape(utf8(`demos-tx:v1:1337:${hash}`)), true);
  assert.equal(hasTransactionHashShape(utf8('dacs-agreement:v1:' + hash)), false);
});

test('pre-key gate enforces the exact node signature domain: mismatches produce 0 key calls and 0 sends, right form produces 1 signature in both active and inactive states', async (t) => {
  const Demos = await loadDemos(), original = Demos.prototype.sign;
  t.mock.method(Demos.prototype, 'sign', original);

  // Active (chainId 1337): bare hash -> 0 key calls
  {
    const w = await spiedWorld(t);
    setNetworkInfo(w, ACTIVE_INFO);
    Demos.prototype.sign.mock.mockImplementation(withSignedPreimage(original, (hash) => hash));
    const result = await w.send();
    assert.equal(result.error?.code, 'payload_mismatch', JSON.stringify(result));
    assert.equal(w.signsInsideSign, 0, 'active + bare hash: 0 key calls');
    assert.equal(w.node.confirms.length, 0);
    assert.equal(w.node.broadcasts.length, 0);
  }

  // Active (chainId 1337): another chainId -> 0 key calls
  {
    const w = await spiedWorld(t);
    setNetworkInfo(w, ACTIVE_INFO);
    Demos.prototype.sign.mock.mockImplementation(withSignedPreimage(original, (hash) => `demos-tx:v1:999:${hash}`));
    const result = await w.send();
    assert.equal(result.error?.code, 'payload_mismatch', JSON.stringify(result));
    assert.equal(w.signsInsideSign, 0, 'active + wrong chainId: 0 key calls');
    assert.equal(w.node.confirms.length, 0);
    assert.equal(w.node.broadcasts.length, 0);
  }

  // Inactive: chain form -> 0 key calls
  {
    const w = await spiedWorld(t);
    setNetworkInfo(w, INACTIVE_INFO);
    Demos.prototype.sign.mock.mockImplementation(withSignedPreimage(original, (hash) => `demos-tx:v1:1337:${hash}`));
    const result = await w.send();
    assert.equal(result.error?.code, 'payload_mismatch', JSON.stringify(result));
    assert.equal(w.signsInsideSign, 0, 'inactive + chain form: 0 key calls');
    assert.equal(w.node.confirms.length, 0);
    assert.equal(w.node.broadcasts.length, 0);
  }

  // Active (chainId 1337): right form -> 1 signature
  {
    const w = await spiedWorld(t);
    setNetworkInfo(w, ACTIVE_INFO);
    Demos.prototype.sign.mock.mockImplementation(withSignedPreimage(original, (hash) => `demos-tx:v1:1337:${hash}`));
    const result = await w.send();
    assert.equal(result.success, true, JSON.stringify(result));
    assert.equal(w.signsInsideSign, 1, 'active + right form: 1 signature');
    assert.ok(w.innerSigns.some((m) => /^demos-tx:v1:1337:[0-9a-f]{64}$/.test(Buffer.from(m).toString('utf8'))));
  }

  // Inactive: right form -> 1 signature
  {
    const w = await spiedWorld(t);
    setNetworkInfo(w, INACTIVE_INFO);
    Demos.prototype.sign.mock.mockImplementation(withSignedPreimage(original, (hash) => hash));
    const result = await w.send();
    assert.equal(result.success, true, JSON.stringify(result));
    assert.equal(w.signsInsideSign, 1, 'inactive + right form: 1 signature');
    assert.ok(w.innerSigns.some((m) => /^[0-9a-f]{64}$/.test(Buffer.from(m).toString('utf8'))));
  }
});

test('approved under one signature form and signed under the other refuses with 0 key calls and 0 sends in both directions', async (t) => {
  const Demos = await loadDemos(), original = Demos.prototype.sign;
  t.mock.method(Demos.prototype, 'sign', original);

  // Direction 1: approved inactive -> node flips to active during signing (SDK attempts chain form)
  {
    const w = await spiedWorld(t);
    let reads = 0;
    setNetworkInfo(w, () => (++reads <= 2 ? INACTIVE_INFO : ACTIVE_INFO));
    Demos.prototype.sign.mock.mockImplementation(withSignedPreimage(original, (hash) => `demos-tx:v1:1337:${hash}`));
    const result = await w.send();
    assert.equal(result.error?.code, 'payload_mismatch', JSON.stringify(result));
    assert.equal(w.signsInsideSign, 0, 'approved inactive, signed active: 0 key calls');
    assert.equal(w.node.confirms.length, 0);
    assert.equal(w.node.broadcasts.length, 0);
  }

  // Direction 2: approved active -> node flips to inactive during signing (SDK attempts bare form)
  {
    const w = await spiedWorld(t);
    let reads = 0;
    setNetworkInfo(w, () => (++reads <= 2 ? ACTIVE_INFO : INACTIVE_INFO));
    Demos.prototype.sign.mock.mockImplementation(withSignedPreimage(original, (hash) => hash));
    const result = await w.send();
    assert.equal(result.error?.code, 'payload_mismatch', JSON.stringify(result));
    assert.equal(w.signsInsideSign, 0, 'approved active, signed inactive: 0 key calls');
    assert.equal(w.node.confirms.length, 0);
    assert.equal(w.node.broadcasts.length, 0);
  }

  // Also test flip between approval read (1st) and pre-sign recheck read (2nd), both directions
  for (const [label, first, second] of [['inactive->active', INACTIVE_INFO, ACTIVE_INFO], ['active->inactive', ACTIVE_INFO, INACTIVE_INFO]]) {
    const w = await spiedWorld(t);
    let reads = 0;
    setNetworkInfo(w, () => (++reads === 1 ? first : second));
    Demos.prototype.sign.mock.mockImplementation(original);
    const result = await w.send();
    assert.equal(result.error?.code, 'payload_mismatch', label + ': ' + JSON.stringify(result));
    assert.equal(w.signsInsideSign, 0, label + ': 0 key calls');
    assert.equal(w.node.confirms.length, 0);
    assert.equal(w.node.broadcasts.length, 0);
  }
});
