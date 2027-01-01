import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { openDurableWalletJournal } from '../../src/wallet/durable-journal.mjs';
import { retireKeyCall } from '../../src/wallet/key-calls.mjs';
import { EXECUTION_WINDOW_BLOCKS, SAFETY_MARGIN_BLOCKS } from '../../src/wallet/storage-write-fate.mjs';
import { pins } from './paid-create-nonce.mjs';
import { block, blockHash } from './used-number-node.mjs';

// The request names block 1: `first` is the last block that can run it, and `end` ends the proof whose closing block is `first`.
export const first = 1 + EXECUTION_WINDOW_BLOCKS;
export const end = first + EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;
export const held = message => ({ code: 'agreement_handoff_issued', message });
const answer = response => ({ result: 200, response, require_reply: false, extra: null });
const hashAt = number => number === end ? 'a'.repeat(64) : blockHash(number);

let connection = 0;
export async function fixture(journal) {
  const [[key, row]] = await journal.entries();
  const content = JSON.parse(row.contentJson);
  const request = { ...content, requestHash: row.requestHash, matches: candidate => candidate.to === content.to };
  const node = { head: first, nonce: 0, currentStatus: true, version: '1.0.0-rc.35', reads: [], connectionId: 'test-retirement-' + ++connection };
  const source = { pins, rpc: assert.fail,
    // As the wallet transport without a signed profile: it names the connection that is there now. Set `node.connectionId` for another one.
    checkRoute: async () => node.connectionId,
    observeBinding: async () => ({ ...pins, connectionId: node.connectionId }),
    async readRpc(path, body) {
      assert.ok((await journal.get(key)).closing);
      assert.equal(path, '/');
      const { message, data } = body.params[0];
      node.reads.push(message);
      if (node.fail === message) throw new Error('read unavailable');
      if (message === 'getLastBlockNumber') return answer(node.head);
      if (message === 'getBlockByNumber') return answer(block(data.blockNumber, [], hashAt));
      if (message === 'getNetworkInfo') return answer({ nodeVersion: node.version === '1.0.0-rc.35' ? { version: '1.0.0-rc.35', commit: '6efbaae1d337adc89009955b59585dc25bee568a', dirty: false } : { version: node.version }, forks: node.forks ?? { l2psSettlement: { activated: true, activationHeight: 0 }, l2psGate: { activated: true, activationHeight: 0 }, referenceBlockRoom10: { activated: true } } });
      if (message === 'getTransactionStatus') return node.currentStatus
        ? { result: 404, response: { state: 'unknown', checkedThroughBlock: node.through ?? node.head }, extra: { reason: 'not_found' }, require_reply: false }
        : answer({ state: 'unknown' });
      if (message === 'getTxByHash') return { result: 404, response: null, require_reply: false, extra: { reason: 'not_found', checkedThroughBlock: node.head } };
      if (message === 'getAddressNonce') return answer(node.nonce);
      if (message === 'getTransactionHistory') return { ...answer(null), result: 503 };
      assert.fail(message);
    } };
  const retire = () => retireKeyCall(journal, source, key, request, async () => Boolean(node.signed));
  return { journal, node, key, row, source, request, retire };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const journal = openDurableWalletJournal({ path: process.argv[2], mode: 'open' });
  try {
    const { node, retire } = await fixture(journal);
    await assert.rejects(retire(), held(/closing block is saved/));
    node.head = end;
    assert.deepEqual(await retire(), { numberUsedBy: null, sameLogicalAddress: false });
  } finally { journal.close(); }
}
