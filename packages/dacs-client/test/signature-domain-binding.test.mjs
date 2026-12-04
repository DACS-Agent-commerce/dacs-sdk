// The message a native-transport relay accepts once signatureDomain is active:
// `demos-tx:v1:<chain id>:<hash>`. A bare hash binds only while the fork is inactive.
// A signature over another chain id does not verify. No node and no funds.
import { generateKeyPairSync, sign } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyDemosSignature } from '../src/signatures.mjs';
import { boundSignatureBytes, signatureDomainChainId, signatureMessageBinds, transactionSignatureMessage } from '../src/public/portal/embedded-wallet/sdk-provider.mjs';

const HASH = 'ab'.repeat(32);
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const address = `0x${Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex')}`;
const signatureOver = message => sign(null, Buffer.from(message), privateKey).toString('hex');
const bytes = text => new TextEncoder().encode(text);

test('an active domain signature verifies over demos-tx:v1:<chain id>:<hash>, including chain id 0', () => {
  for (const chainId of [7, 0]) {
    const message = transactionSignatureMessage(HASH, chainId);
    assert.equal(message, `demos-tx:v1:${chainId}:${HASH}`);
    const signature = signatureOver(message);
    assert.equal(signatureMessageBinds(message, HASH, chainId), true);
    assert.equal(signatureMessageBinds(bytes(message), HASH, chainId), true);
    assert.equal(verifyDemosSignature({ address, message, signature }), true);
  }
  assert.equal(signatureDomainChainId({ forks: { signatureDomain: { activated: true, activationHeight: 0 } }, chainId: 7 }), 7);
});

test('a signature over another chain id does not bind the active domain', () => {
  const signature = signatureOver(`demos-tx:v1:7:${HASH}`);
  assert.equal(signatureMessageBinds(`demos-tx:v1:8:${HASH}`, HASH, 7), false);
  assert.equal(signatureMessageBinds(`demos-tx:v1:07:${HASH}`, HASH, 7), false);
  assert.equal(verifyDemosSignature({ address, message: `demos-tx:v1:7:${HASH}`, signature }), true);
  assert.equal(verifyDemosSignature({ address, message: `demos-tx:v1:8:${HASH}`, signature }), false);
  assert.equal(boundSignatureBytes(bytes(`demos-tx:v1:8:${HASH}`), HASH, 7), null);
});

test('a bare-hash signature does not bind when the domain is active, and does bind while the fork is inactive', () => {
  const bare = signatureOver(HASH);
  assert.equal(signatureMessageBinds(HASH, HASH, 7), false);
  assert.equal(verifyDemosSignature({ address, message: `demos-tx:v1:7:${HASH}`, signature: bare }), false);
  assert.equal(Buffer.from(boundSignatureBytes(bytes(HASH), HASH, 7)).toString('utf8'), `demos-tx:v1:7:${HASH}`);
  assert.equal(signatureMessageBinds(HASH, HASH, null), true);
  assert.equal(verifyDemosSignature({ address, message: HASH, signature: bare }), true);
  assert.equal(Buffer.from(boundSignatureBytes(bytes(HASH), HASH, null)).toString('utf8'), HASH);
  assert.equal(signatureDomainChainId({ forks: { signatureDomain: { activated: false } }, chainId: 7 }), null);
  assert.equal(signatureDomainChainId({ forks: { signatureDomain: { activated: true } } }), undefined);
  assert.equal(signatureDomainChainId({ forks: {} }), undefined);
});
