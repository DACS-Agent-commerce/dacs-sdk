import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
import { buyerNode } from './helpers/buyer-record-node.mjs';
import { recordStore } from './helpers/buyer-record-stop.mjs';

const first = '01K0000000000000000000000A';
const next = '01K0000000000000000000000B';

function agreementReplacement(order, suffix = 'e') {
  const hash = sha256Hex('agreement-' + order.jobId + suffix);
  const storageAddress = 'stor-' + suffix.repeat(40);
  const from = order.signed.content.from;
  const nonce = order.signed.content.nonce + 1;
  const signedTransaction = {
    hash,
    content: {
      type: 'storageProgram',
      from,
      to: storageAddress,
      nonce,
      chainIdentity: order.signed.content.chainIdentity,
      network: order.signed.content.network,
      data: ['storageProgram', { operation: 'CREATE_STORAGE_PROGRAM', storageAddress }],
    },
    signature: { type: 'ed25519', data: '0x' + '0'.repeat(128) },
  };
  return {
    row: { status: 'confirmed', hash, content: signedTransaction.content },
    lane: { approved: { logicalAddress: 'dacs://agreements/' + order.jobId }, hash, nonce, signedTransaction },
  };
}

async function ownProof(ports, order) {
  const { receiptOf } = await ports.records.fetch(order.jobId);
  const found = receiptOf(order.record);
  assert.ok(found?.receipt);
  assert.equal(found.receipt.transactionRef.value, order.hash);
  const proof = await ports.proofFor(order.jobId, order.record, found.receipt);
  assert.equal(proof.direction, 'own');
  assert.equal(await proof.verifyReceipt(found.receipt), 'valid');
  return { proof, receipt: found.receipt };
}

test('wallet row replaced by a later Agreement CREATE: own read and proof recover the authenticated CREATE across restart and next purchase', async () => {
  const { state, purchase, restart } = buyerNode();
  const order = purchase(first, true);
  const before = await ownProof(restart(), order);
  assert.deepEqual(state.pages, []);

  const agreement = agreementReplacement(order);
  state.lane = agreement.lane;
  state.history = [agreement.row, state.row];

  const after = await ownProof(restart(), order);
  assert.deepEqual(after.proof.journal, before.proof.journal);
  assert.deepEqual(after.receipt.transactionRef, before.receipt.transactionRef);
  assert.ok(state.pages.length > 0);
  assert.equal(state.pages[0].address, order.signed.content.from);

  // Repeat read after another restart returns the exact same authenticated journal entry.
  const again = await ownProof(restart(), order);
  assert.deepEqual(again.proof.journal, before.proof.journal);

  // Next purchase cannot reuse the first purchase's history CREATE.
  const prevRow = state.row;
  const later = purchase(next, true);
  const laterAgreement = agreementReplacement(later, 'd');
  state.lane = laterAgreement.lane;
  state.history = [laterAgreement.row, prevRow];
  await assert.rejects(restart().records.fetch(later.jobId), { code: 'indeterminate' });

  state.history = [laterAgreement.row, state.row];
  const laterProof = await ownProof(restart(), later);
  assert.equal(laterProof.proof.journal.txRef, later.hash);
});

test('wallet row still holding this record works without consulting history', async () => {
  const { state, purchase, restart } = buyerNode();
  const order = purchase(first, true);
  const { proof } = await ownProof(restart(), order);
  assert.equal(proof.journal.txRef, order.hash);
  assert.deepEqual(state.pages, []);
});

test('missing wallet row recovers from history, while damaged own wallet row refuses without fallback', async () => {
  const { state, purchase, restart } = buyerNode();
  const order = purchase(first, true);
  const goodLane = state.lane;

  state.lane = null;
  const recovered = await ownProof(restart(), order);
  assert.equal(recovered.proof.journal.txRef, order.hash);

  for (const damaged of [
    { ...goodLane, hash: '0'.repeat(64) },
    { ...goodLane, nonce: goodLane.nonce + 99 },
  ]) {
    state.lane = damaged;
    state.pages.length = 0;
    const ports = restart();
    const { receiptOf } = await ports.records.fetch(order.jobId);
    const { receipt } = receiptOf(order.record);
    await assert.rejects(ports.proofFor(order.jobId, order.record, receipt), { code: 'two_sided_journal_entry_required' });
    assert.deepEqual(state.pages, []);
  }
  state.lane = { ...goodLane, signedTransaction: undefined };
  state.pages.length = 0;
  await assert.rejects(restart().records.fetch(order.jobId), { code: 'invalid' });
  assert.deepEqual(state.pages, []);
});

test('foreign CREATE, other content, empty history, and unfinalized CREATE are refused without a write', async () => {
  const { state, purchase, restart } = buyerNode();
  const order = purchase(first, true);
  const agreement = agreementReplacement(order);
  const { row, native, block, status } = state;
  state.lane = agreement.lane;

  // Empty history
  state.history = [];
  await assert.rejects(restart().records.fetch(order.jobId), { code: 'indeterminate' });

  // Foreign CREATE at the same address (different sender)
  const foreign = structuredClone(row);
  foreign.content.from = '0x' + '1'.repeat(64);
  state.history = [agreement.row, foreign];
  await assert.rejects(restart().records.fetch(order.jobId), { code: 'indeterminate' });

  // Foreign signature over the same bytes
  state.history = [agreement.row, row];
  state.row = { ...row, signature: { type: 'ed25519', data: '0x' + '0'.repeat(128) } };
  await assert.rejects(restart().records.fetch(order.jobId), { code: 'invalid' });
  state.row = row;

  // Foreign chain/network binding
  state.row = { ...row, content: { ...row.content, data: ['storageProgram', {
    ...row.content.data[1], metadata: { ...row.content.data[1].metadata, networkBinding: { network: 'other' } },
  }] } };
  await assert.rejects(restart().records.fetch(order.jobId), { code: 'indeterminate' });
  state.row = row;

  // Other content / tampered metadata / wrong artifact kind
  for (const badNative of [
    { ...native, metadata: { ...native.metadata, contentHash: sha256Hex('other-content') } },
    { ...native, metadata: { ...native.metadata, artifactKind: 'Agreement' } },
    { ...native, data: { ...native.data, overallDecision: 'fail' } },
  ]) {
    state.native = badNative;
    await assert.rejects(restart().records.fetch(order.jobId), { code: 'invalid' });
  }
  state.native = native;

  // Pending / unfinalized CREATE or missing block inclusion
  state.history = [agreement.row, { ...row, status: 'pending' }];
  await assert.rejects(restart().records.fetch(order.jobId), { code: 'indeterminate' });
  state.history = [agreement.row, row];
  for (const bad of [
    { status: { state: 'unknown' } },
    { status: { state: 'included', blockNumber: 7, checkedThroughBlock: 7, resultCommittedInBlock: null } },
    { block: { ...block, content: { ...block.content, ordered_transactions: [] } } },
  ]) {
    Object.assign(state, bad);
    await assert.rejects(restart().records.fetch(order.jobId));
    Object.assign(state, { block, status });
  }

  // Wrong record or forged/copied receipt passed to proofFor is refused
  const ports = restart();
  const { receiptOf } = await ports.records.fetch(order.jobId);
  const { receipt } = receiptOf(order.record);
  assert.equal(await ports.proofFor(order.jobId, { ...order.record, overallDecision: 'fail' }, receipt), null);
  await assert.rejects(ports.proofFor(order.jobId, order.record, structuredClone(receipt)),
    { code: 'two_sided_journal_entry_required' });
});

test('unreadable wallet journal refuses without falling back to history', async () => {
  const { state, purchase, walletAgreement } = buyerNode();
  const order = purchase(first, true);
  const agreement = agreementReplacement(order);
  state.lane = agreement.lane;
  state.history = [agreement.row, state.row];
  const { recordPorts } = await import('../src/host/two-sided-composition.mjs');
  const failing = {
    ...walletAgreement,
    journal: { ...walletAgreement.journal, get: async () => { throw new Error('disk unreadable'); } },
  };
  const ports = recordPorts({
    ...recordStore(),
    operationFor: () => ({
      terms: { buyer: { wallet: order.signed.content.from }, seller: { claim: order.record.evaluatedParty },
        protocol: { jobId: order.jobId, partyCheck: 'two-sided' } },
      state: { protocol: { versionAdmission: { jobId: order.jobId, role: 'seller', party: order.record.evaluatedParty, admittedAt: 1 } } },
    }),
    walletAgreement: failing,
    now: () => 1790000020000,
  });
  await assert.rejects(ports.records.fetch(order.jobId), /disk unreadable/);
  assert.deepEqual(state.pages, []);
});
