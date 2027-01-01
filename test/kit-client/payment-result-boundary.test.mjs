import test from 'node:test';
import assert from 'node:assert/strict';
import { EVIDENCE_HARD_LIMITS, paymentInCheckedBlock } from '@kynesyslabs/dacs/evidence';
import { createProvenChain } from './proven-chain.mjs';

function payment(txHash) {
  const net = createProvenChain({ startHeight: 5, commitResults: true });
  const blockNumber = net.appendTransactions([{ hash: txHash, content: { type: 'native', data: ['native', {}] } }]);
  const raw = { blocks: net.blocks, validatorLists: [net.validatorRows], refreshBlocks: [] };
  const trust = { chain: { genesisHash: net.genesisHash }, checkpoint: net.startBlock, signing: net.signing };
  const bytes = Buffer.from(JSON.stringify(net.handleNodeCall('getTransactionProof', { hash: txHash })));
  const room = EVIDENCE_HARD_LIMITS.maxInputBytes - Buffer.byteLength(JSON.stringify(raw));
  const pad = size => Buffer.concat([bytes, Buffer.alloc(size - bytes.length, 32)]);
  const read = async (httpStatus = 200, body = bytes) => paymentInCheckedBlock({ raw, trust, txHash, blockNumber }, {
    source: { async fetch() {
      if (body instanceof Error) throw body;
      return { complete: true, replies: [{ httpStatus, bytes: body }] };
    } },
  });
  return { read, pad, room };
}

for (const fault of ['status', 'over budget', 'truncated', 'unavailable']) {
  test('direct result reads hold on ' + fault + ' and recover independently', async () => {
    for (const hash of ['a', 'a', 'b']) {
      const { read, pad, room } = payment(hash.repeat(64));
      for (let i = 0; i < 2; i++) {
        const failed = await (fault === 'status' ? read(503)
          : read(200, fault === 'over budget' ? pad(room + 1) : fault === 'truncated' ? Buffer.from('{') : new Error('offline')));
        assert.equal(failed.state, 'not-checked');
        if (fault === 'over budget') assert.equal(failed.reason, 'input-too-large');
      }
      assert.equal((await read(200, pad(room))).state, 'listed');
    }
  });
}
