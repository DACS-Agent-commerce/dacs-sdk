import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contentHash, sha256Hex } from '@kynesyslabs/dacs';
import * as readback from '../src/devnet-demo/issued-readback.mjs';
import { buildNativeTransferPayload, payloadHash } from '../src/dacs/wallet-transactions.mjs';
import { openDurableWalletJournal } from '../src/wallet/durable-journal.mjs';
import { createEffectHistory, nativeWalletLaneKey } from '../src/wallet/effect-history.mjs';
import { paymentLane } from '../src/wallet/payment-key-end.mjs';

const pins = { network: 'testnet', chainIdentity: 'a'.repeat(64), pinVersion: 'test' };
const transportBinding = { network: pins.network, chainIdentity: pins.chainIdentity };
const from = '0x' + '1'.repeat(64), target = '0x' + '2'.repeat(64), amountOs = '1000000000';
function saved(id, expectedNonce, twoSided = true) {
  const terms = { network: pins.network, domain: { mode: 'public-chain-read', ...transportBinding },
    buyer: { wallet: from }, seller: { payee: target }, price: { amountOs },
    protocol: { jobId: id, transportBinding, ...(twoSided ? { partyCheck: 'two-sided' } : {}) } };
  const operation = { id, kind: 'purchase', terms, termsHash: contentHash(terms), status: 'payment_handoff', state: { protocol: {} } };
  const payload = buildNativeTransferPayload({ from, to: target, amountOs, nonce: expectedNonce, timestamp: 1000, encoding: 'os-string' });
  const data = { nonceFence: expectedNonce - 1, expectedNonce, payloadHash: payloadHash(payload) };
  const coordinates = { operationId: id, kind: 'dem-transfer', network: pins.network, from, target, amountOs, payload,
    ...data, reportedTxHash: null, observation: null };
  return { operation, coordinates, events: [{ type: 'payment_handoff', seq: 1, data }] };
}

test('a refused two-sided handoff can prove no local signature independently of a different write at its nonce', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'refused-proof-')), path = join(dir, 'journal.sqlite');
  let journal = openDurableWalletJournal({ path, mode: 'create' });
  t.after(() => { journal.close(); rmSync(dir, { recursive: true, force: true }); });
  const first = saved('first', 3), other = saved('other', 3, false);
  const hash = 'b'.repeat(64);
  const content = buildNativeTransferPayload({ from, to: from, amountOs, nonce: 3, timestamp: 1200, encoding: 'os-string' }).content;
  await journal.put('devnet/native-transfer/' + hash, { stage: 'observed', nonce: 3, networkBinding: pins,
    signedTransaction: { content, hash }, hash });
  const before = await journal.entries();
  let claim = null;
  const read = row => readback.refusedPaymentProof?.({ ...row, sourceCapability: {
    // Like the real source, it sends each payment itself. The proof reads nothing over it.
    rpc: () => assert.fail('the proof sends nothing'),
    journal, pins, transportBinding, nativeTransferClaimed: async () => claim,
  } });
  const proof = { proof: 'nothing-signed' };
  const uncertain = { code: 'payment_recovery_uncertain' };
  assert.deepEqual(await read(first), proof);
  assert.deepEqual(await read(first), proof);
  assert.equal(await read(other), null);
  assert.equal(await read({ ...first, coordinates: other.coordinates }), null);
  const damaged = structuredClone(first);
  damaged.coordinates.payload.content.nonce++;
  assert.equal(await read(damaged), null);
  assert.equal(await read({ ...first, events: [] }), null);
  assert.equal(await read({ ...first, coordinates: { ...first.coordinates, reportedTxHash: hash } }), null);
  claim = true;
  await assert.rejects(read(first), uncertain);
  claim = null;
  assert.deepEqual(await read(first), proof);
  assert.deepEqual(await journal.entries(), before);
  journal.close();
  journal = openDurableWalletJournal({ path, mode: 'open' });
  assert.deepEqual(await read(structuredClone(first)), proof);
  const text = JSON.stringify({ hash: 'c'.repeat(64), content: first.coordinates.payload.content });
  await createEffectHistory({ journal }).append({ lane: nativeWalletLaneKey(pins, from), artifactHash: sha256Hex(text),
    passId: 'pass', state: 'signed', bytes: Buffer.from(text).toString('base64'), operationId: 'first', pinVersion: pins.pinVersion });
  await assert.rejects(read(first), uncertain);
  const next = saved('next', 4);
  assert.deepEqual(await read(next), proof);
  await journal.put(paymentLane({ pins }, next.coordinates.payload.content).key, { stage: 'key-called' });
  await assert.rejects(read(next), uncertain);
  assert.equal(await read(other), null);
});
