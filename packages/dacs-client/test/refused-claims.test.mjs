import assert from 'node:assert/strict';
import test from 'node:test';
import { transferClaimsKey } from '../src/wallet/devnet-native-transport.mjs';
import { nativePayloadDigest } from '../src/wallet/payload-helpers.mjs';
import { proofWorld, handoff, from, pins, unsigned, doubt } from './helpers/refused-proof-world.mjs';

test('expiry and malformed claims cannot prove the signature never happened', async t => {
  const { read, restart, source } = proofWorld(t);
  const { payload, amountOs, target, expectedNonce } = handoff().coordinates;
  const claim = { nonce: expectedNonce, to: target, amountOs, payloadDigest: await nativePayloadDigest(payload.content),
    leaseId: 'old', expiresAt: new Date(0).toISOString() };
  const key = transferClaimsKey(pins, from);
  const list = { transferClaims: 'dacs-chatgpt-plugin/native-transfer-claims/v1', claims: [claim] };
  for (const bad of [list, { ...list, claims: [{ ...claim, nonce: 2 }] }, { ...list, transferClaims: '?' },
    { ...list, claims: [{ ...claim, nonce: '3x' }] }, { ...list, claims: [{ ...claim, expiresAt: '?' }] }]) {
    await source.journal.put(key, bad);
    await assert.rejects(read(), doubt);
    restart();
    await assert.rejects(read(), doubt);
  }
  await source.journal.put(key, list);
  assert.deepEqual(await read(handoff('next', 4)), unsigned);
  await source.journal.put(key, { ...list, claims: [] });
  assert.deepEqual(await read(), unsigned);
});
