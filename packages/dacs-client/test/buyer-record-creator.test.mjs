import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
import { buyerNode } from './helpers/buyer-record-node.mjs';

const first = '01K0000000000000000000000A', next = '01K0000000000000000000000B';
const other = sha256Hex('other');
const replacement = { approved: { logicalAddress: 'dacs://agreements/' + first }, hash: other };

async function prove(ports, order, own, state, named) {
  state.requested.length = 0;
  const { copies, receiptOf } = await ports.records.fetch(order.jobId);
  if (named) {
    assert.deepEqual(state.requested, [order.hash]);
    assert.deepEqual(state.pages, []);
  } else assert.equal(state.pages.at(-1).address, order.signed.content.from);
  if (!own) assert.deepEqual([...copies], [{ from: 'chain', record: order.record }]);
  const { receipt } = receiptOf(order.record);
  assert.equal(receipt.transactionRef.value, order.hash);
  const proof = await ports.proofFor(order.jobId, order.record, receipt);
  assert.equal(proof.direction, own ? 'own' : 'peer');
  if (own) {
    assert.equal(proof.journal.txRef, order.hash);
    await assert.rejects(ports.proofFor(order.jobId, order.record, structuredClone(receipt)),
      { code: 'two_sided_journal_entry_required' });
  }
  assert.equal(await ports.proofFor(order.jobId, { ...order.record, overallDecision: 'fail' }, receipt), null);
  assert.equal(await proof.verifyReceipt(receipt), 'valid');
  if (named) assert.deepEqual(state.pages, []);
  return proof.journal;
}

async function refused(ports, order, own, code) {
  if (own) return assert.rejects(ports.records.fetch(order.jobId), { code });
  const { copies, receiptOf } = await ports.records.fetch(order.jobId);
  assert.throws(() => [...copies], { code: 'two_sided_peer_unreadable' });
  assert.equal(receiptOf(order.record), null);
}

for (const named of [true, false]) {
  const source = named ? 'named creator' : 'writer history';
  for (const own of [true, false]) {
    const label = source + (own ? ' / own' : ' / peer');

    test(label + ' recovers after Agreement replacement, repeat, restart and next order', async () => {
      const { state, purchase, restart } = buyerNode({ named });
      const order = purchase(first, own), ports = restart();
      state.lane = replacement;
      if (named) state.history = [];
      const journal = await prove(ports, order, own, state, named);
      assert.deepEqual(await prove(ports, order, own, state, named), journal);
      state.lane = null;
      assert.deepEqual(await prove(restart(), order, own, state, named), journal);

      const previous = state.row, later = purchase(next, own);
      state.lane = replacement;
      const current = state.row;
      if (named) state.row = previous;
      else state.history = [previous];
      await refused(restart(), later, own, 'indeterminate');
      state.row = current;
      state.history = [current];
      await prove(restart(), later, own, state, named);
    });

    test(label + ' refuses missing, foreign, changed or unconfirmed evidence until a clean read', async () => {
      const { state, purchase, restart } = buyerNode({ named });
      const order = purchase(first, own), ports = restart();
      state.lane = replacement;
      const { row, native, block, status } = state;
      const foreign = { ...row, content: { ...row.content, from: '0x' + '1'.repeat(64) } };
      const op = row.content.data[1];
      const changed = { ...op, metadata: { ...op.metadata, networkBinding: { network: 'other' } } };
      for (const bad of [null, foreign, { ...row, hash: other }, { ...row, status: 'pending' },
        { ...row, content: { ...row.content, data: ['storageProgram', changed] } }]) {
        state.row = bad;
        await refused(ports, order, own, 'indeterminate');
      }
      state.row = { ...row, signature: { type: 'ed25519', data: '0x' + '0'.repeat(128) } };
      await refused(ports, order, own, 'invalid');
      state.row = row;
      for (const change of [{ metadata: { ...native.metadata, contentHash: other } },
        { metadata: { ...native.metadata, artifactKind: 'Agreement' } }, { data: { ...native.data, overallDecision: 'fail' } }]) {
        state.native = { ...native, ...change };
        await refused(ports, order, own, 'invalid');
      }
      state.native = native;
      for (const bad of [{ state: 'unknown' }, { state: 'included', blockNumber: 7, checkedThroughBlock: 7, resultCommittedInBlock: null }]) {
        state.status = bad;
        await refused(ports, order, own, 'indeterminate');
      }
      state.status = status;
      state.block = { ...block, content: { ...block.content, ordered_transactions: [] } };
      await refused(ports, order, own, 'invalid');
      state.block = block;
      let reads = 0;
      state.readNative = () => ++reads === 1 ? native : { ...native, updatedAt: 'changed' };
      await refused(ports, order, own, 'indeterminate');
      delete state.readNative;
      await prove(ports, order, own, state, named);
    });

    test(label + ' checks the signed chain, kind, content hash and CREATE operation', async () => {
      for (const change of [{ metadata: { networkBinding: { network: 'other' } } },
        { metadata: { artifactKind: 'Agreement' } }, { metadata: { contentHash: other } },
        { operation: 'UPDATE_STORAGE_PROGRAM' }, { storageAddress: 'stor-' + '0'.repeat(40) }]) {
        const { state, purchase, restart } = buyerNode({ named });
        const order = purchase(first, own, op => {
          if (change.metadata) Object.assign(op.metadata, change.metadata);
          else Object.assign(op, change);
        });
        state.lane = replacement;
        // History refuses an ambiguous write before fetching the transaction.
        await refused(restart(), order, own, !named && !change.metadata ? 'indeterminate' : 'invalid');
        if (named) assert.deepEqual(state.pages, []);
      }
    });
  }

  test(source + ' cannot replace damaged or unreadable local evidence for this order', async () => {
    const { state, purchase, restart, walletAgreement } = buyerNode({ named });
    const order = purchase(first, true), good = state.lane;
    for (const damage of [{ hash: other }, { nonce: good.nonce + 1 }]) {
      state.lane = { ...good, ...damage };
      const ports = restart(), { receiptOf } = await ports.records.fetch(order.jobId);
      await assert.rejects(ports.proofFor(order.jobId, order.record, receiptOf(order.record).receipt),
        { code: 'two_sided_journal_entry_required' });
    }
    state.lane = { ...good, signedTransaction: undefined };
    await refused(restart(), order, true, 'invalid');
    walletAgreement.journal = { ...walletAgreement.journal, get: async () => { throw new Error('disk unreadable'); } };
    await assert.rejects(restart().records.fetch(order.jobId), /disk unreadable/);
    assert.deepEqual(state.pages, []);
  });
}

test('partial, inconsistent or ambiguous creator fields never select history or another interaction', async () => {
  for (const own of [true, false]) {
    const { state, purchase, restart } = buyerNode({ named: true });
    const order = purchase(first, own), ports = restart(), { hash } = order;
    state.lane = replacement;
    const { createdByTx, interactionTxs, ...bare } = state.native;
    for (const fields of [{ createdByTx }, { interactionTxs }, { createdByTx: null, interactionTxs },
      { createdByTx, interactionTxs: [] }, { createdByTx, interactionTxs: [other] },
      { createdByTx, interactionTxs: [hash, hash] }, { createdByTx, interactionTxs: [hash, other] }]) {
      state.native = { ...bare, ...fields };
      await refused(ports, order, own, 'invalid');
    }
    assert.deepEqual(state.requested, []);
    state.native = { ...bare, createdByTx: other, interactionTxs: [other] };
    await refused(ports, order, own, 'indeterminate');
    assert.deepEqual(state.requested, [other]);
    assert.deepEqual(state.pages, []);
  }
});
