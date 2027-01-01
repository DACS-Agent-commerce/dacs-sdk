import test from 'node:test';
import assert from 'node:assert/strict';
import { logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs/canonical';
import { createDemosSource, expectedOwnWrite, nodeCanonicalJson, readStoredWrite, storageLimits } from '@kynesyslabs/dacs/evidence';
import { demosSignedTransactionProofHash } from '@kynesyslabs/dacs/substrate';
import { createProvenChain, PROVEN_NETWORK_BASE_TIMESTAMP_SEC } from './proven-chain.mjs';

function saved(hash) {
  const net = createProvenChain({ commitResults: true });
  const timestamp = (PROVEN_NETWORK_BASE_TIMESTAMP_SEC + 600) * 1000;
  const owner = '0x' + '12'.repeat(32), nativeAddress = 'stor-' + hash.slice(0, 40);
  const logicalName = 'dacs2:composite:01ARZ3NDEKTSV4RRFFQ69G5FAV:subject';
  const programName = logicalToStorageProgramName(logicalName), data = { overallDecision: 'pass' };
  const tx = { hash, signature: { type: 'ed25519', data: '0x' + '00'.repeat(64) }, content: {
    type: 'storageProgram', from: owner, to: nativeAddress, amount: '0', nonce: 1, timestamp,
    transaction_fee: { network_fee: '1000000000', rpc_fee: '0', additional_fee: '0', rpc_address: null },
    data: ['storageProgram', { operation: 'CREATE_STORAGE_PROGRAM', programName, storageAddress: nativeAddress,
      encoding: 'json', acl: { mode: 'public' }, storageLocation: 'onchain', data }],
  } };
  const finalResultFrom = net.appendTransactions([tx]);
  const chain = { genesisHash: net.genesisHash };
  const expected = expectedOwnWrite({
    kind: 'immutable', stage: 'broadcast-intent', generation: 1, writeId: 'local', operation: 'create',
    logicalName, owner, programName, nativeAddress, valueHash: sha256Hex(nodeCanonicalJson(data)), nonce: 1,
    txRef: hash, signedTransactionHash: demosSignedTransactionProofHash(tx), updatedAt: timestamp,
  }, { chain, kind: 'vet-receipt' });
  assert.ok(expected);
  const offline = net.createFetch(assert.fail);
  return fault => readStoredWrite({
    expected, finalResultFrom, maxFutureSkewMs: 0, clock: () => ({ evaluatedAtMs: timestamp, clockUncertaintyMs: 0 }),
    start: { chain, checkpoint: net.startBlock, signing: net.signing },
    readTransaction: () => ({ status: net.getTransactionStatus(hash), row: net.getTxByHash(hash) }),
    source: createDemosSource({ node: 'https://offline.invalid', limits: storageLimits(0), fetchImpl(url, init) {
      if (fault && init?.body && JSON.parse(init.body).params[0].message === 'getTransactionProof') return fault();
      return offline(url, init);
    } }),
  });
}

test('corrupt result bodies allow a read retry while missing commitments need a new check', async () => {
  for (const hash of ['aa', 'aa', 'bb']) {
    const read = saved(hash.repeat(32));
    assert.equal((await read()).state, 'stored');
    for (const status of [200, 404]) {
      const absent = () => Response.json({ result: 404, response: { error: 'no_result_commitment' } }, { status });
      assert.deepEqual(await read(absent), { state: 'unknown', reason: 'receipt-not-final', next: 'new-check' });
    }
    for (const body of ['{"result":', 'not json', '{}', '{"result":200,"response":{}}']) {
      assert.deepEqual(await read(() => new Response(body)), { state: 'unknown', reason: 'evidence-unavailable', next: 'read-again' });
      assert.equal((await read()).state, 'stored');
    }
  }
});
