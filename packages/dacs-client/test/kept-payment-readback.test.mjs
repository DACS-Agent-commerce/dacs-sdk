import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
import { endedKeptPayments } from '../src/devnet-demo/issued-readback.mjs';
import { createEffectHistory, nativeWalletLaneKey } from '../src/wallet/effect-history.mjs';
import { buildNativeTransferPayload } from '../src/dacs/wallet-transactions.mjs';

test('a dispatch copy without an intent stays unknown until its own verified end', async () => {
  const pins = { network: 'testnet', chainIdentity: 'a'.repeat(64), pinVersion: 'test' };
  const from = '0x' + '1'.repeat(64), hash = 'b'.repeat(64);
  const payload = buildNativeTransferPayload({ from, to: '0x' + '2'.repeat(64), nonce: 3, amountOs: '1000000000', encoding: 'os-string', timestamp: 1000 });
  const rows = [], journal = {
    entries: async () => rows, withOwnedOrAcquiredLane: (_, work) => work(),
    appendUnderLock: (_, key, row) => rows.push([key, row]),
  };
  const text = JSON.stringify({ hash, content: payload.content });
  await createEffectHistory({ journal }).append({ lane: nativeWalletLaneKey(pins, from), artifactHash: sha256Hex(text),
    passId: 'pass', state: 'signed', bytes: Buffer.from(text).toString('base64'), operationId: 'purchase', pinVersion: pins.pinVersion });
  const reads = [];
  const read = error => endedKeptPayments({ operation: { id: 'purchase' }, coordinates: { from, payload }, other: 'c'.repeat(64),
    sourceCapability: { journal, pins, binding: async request => {
      reads.push(request);
      if (error) throw error;
      return { hash, disposition: 'failed', resolved: true, neverExecuted: true };
    } } });
  for (const code of ['not_issued', 'upstream_unavailable', 'network_binding_unavailable']) {
    assert.equal(await read(Object.assign(new Error(), { code })), null);
  }
  for (const code of ['writes_stopped', 'profile_not_admitted', 'journal-integrity']) {
    await assert.rejects(read(Object.assign(new Error(), { code })), { code });
  }
  assert.deepEqual(await read(), [hash]);
  assert.deepEqual(reads, Array(7).fill({ phase: 'readback', address: from, hash }));
});
