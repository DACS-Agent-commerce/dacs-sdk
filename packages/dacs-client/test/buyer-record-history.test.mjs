import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
import { createAuthenticatedReceiptReader } from '../src/dacs/sr2-receipts.mjs';
import { buyerNode } from './helpers/buyer-record-node.mjs';

const first = '01K0000000000000000000000A', next = '01K0000000000000000000000B';
const unrelated = (from, i) => ({ status: 'confirmed', hash: sha256Hex(String(i)),
  content: { type: 'storageProgram', from, to: 'stor-' + sha256Hex('other' + i).slice(0, 40) } });

async function found(ports, order) {
  const { copies, receiptOf } = await ports.records.fetch(order.jobId);
  assert.deepEqual([...copies], [{ from: 'chain', record: order.record }]);
  const { receipt } = receiptOf(order.record);
  assert.equal(receipt.transactionRef.value, order.hash);
  const proof = await ports.proofFor(order.jobId, order.record, receipt);
  assert.equal(proof.direction, 'peer');
  assert.equal(await proof.verifyReceipt(receipt), 'valid');
  return { proof, receipt };
}

async function held(ports, order) {
  const { copies, receiptOf } = await ports.records.fetch(order.jobId);
  assert.throws(() => [...copies], { code: 'two_sided_peer_unreadable' });
  assert.equal(receiptOf(order.record), null);
}

test('buyer finds the unique peer CREATE beyond page one and reauthenticates its receipt', async () => {
  const { state, purchase, restart } = buyerNode();
  const order = purchase(first, false), address = order.signed.content.from;
  state.history.unshift(...Array.from({ length: 50 }, (_, i) => unrelated(address, i)));
  await found(restart(), order);
  assert.deepEqual(state.pages, [[0, 50], [50, 50]].map(([start, limit]) =>
    ({ address, type: 'storageProgram', start, limit })));
});

test('missing, duplicate, foreign, malformed and conflicting histories hold until the writer proves one CREATE, and nothing after its page is read', async () => {
  const { state, purchase, restart } = buyerNode();
  const order = purchase(first, false), ports = restart(), row = state.row;
  const changed = structuredClone(row);
  changed.content.data[1].operation = 'UPDATE_STORAGE_PROGRAM';
  const foreign = structuredClone(row);
  foreign.content.from = '0x' + '1'.repeat(64);
  for (const history of [[], [row, { ...row, hash: sha256Hex('another') }], [row, row], [foreign], [changed],
    [row, changed], [row, { status: 'confirmed' }], [row, { ...row, status: 'pending' }], [null], [row, { ...row, hash: 'bad' }]]) {
    state.history = history;
    await held(ports, order);
  }
  const changedHead = { ...row, hash: sha256Hex('newest') };
  for (const page of [() => null, () => { throw new Error('unreadable'); }, () => Array(51).fill(row)]) {
    state.page = page;
    await held(ports, order);
  }
  for (const page of [({ start }) => start ? [row] : [row], ({ start, limit }) => start ? [] : limit === 1 ? [changedHead] : [row]]) {
    state.page = page;
    const before = state.pages.length;
    await found(ports, order);
    assert.deepEqual(state.pages.slice(before).map(({ start, limit }) => [start, limit]), [[0, 50]]);
  }
  delete state.page;
  state.history = [row];
  await found(ports, order);
  state.history = [];
  await held(ports, order);
  await held(restart(), order);
  state.history = [row];
  await found(restart(), order);
  const later = purchase(next, false);
  state.history = [row];
  await held(ports, later);
  state.history = [state.row];
  await found(ports, later);
});

test('an old CREATE behind 2000 other rows is found, and one unproven on chain remains unreadable', async () => {
  const { state, purchase, restart } = buyerNode();
  const order = purchase(first, false), ports = restart();
  state.page = ({ start, limit }) => start === 2000 ? [state.row]
    : Array.from({ length: limit }, (_, i) => unrelated(state.row.content.from, start + i));
  await found(ports, order);
  assert.equal(state.pages.length, 41);
  assert.deepEqual(state.pages.at(-1), { address: state.row.content.from, type: 'storageProgram', start: 2000, limit: 50 });
  delete state.page;
  const { row, native, block, status } = state;
  for (const bad of [{ status: { state: 'unknown' } }, { row: { ...row, hash: sha256Hex('wrong') } },
    { row: { ...row, signature: { type: 'ed25519', data: '0x' + '0'.repeat(128) } } },
    { row: { ...row, attrs: {} } }, { block: { ...block, content: { ...block.content, ordered_transactions: [] } } },
    { native: { ...native, metadata: { ...native.metadata, contentHash: sha256Hex('damaged') } } }]) {
    Object.assign(state, bad);
    await held(ports, order);
    Object.assign(state, { row, native, block, status });
  }
  let reads = 0;
  state.readNative = () => ++reads === 1 ? native : { ...native, updatedAt: 'changed' };
  await held(ports, order);
  delete state.readNative;
  const { proof, receipt } = await found(ports, order);
  state.status = { state: 'unknown' };
  assert.notEqual(await proof.verifyReceipt(receipt), 'valid');
});

test('ordinary reads, explicit projections and incomplete native provenance never use history', async () => {
  const { state, purchase, restart, walletAgreement } = buyerNode();
  const order = purchase(first, false), ports = restart();
  const reader = createAuthenticatedReceiptReader({ ...walletAgreement, journal: undefined });
  const input = { expectedWriter: order.writer, expectedArtifactKind: 'CompositeVerificationRecord' };
  await assert.rejects(reader.read(order.logicalAddress, input), { code: 'invalid' });
  await assert.rejects(reader.read(order.logicalAddress, { ...input, signedProjection: { ...order.signed, hash: 'bad' } }));
  assert.equal((await reader.read(order.logicalAddress, { ...input, signedProjection: order.signed })).status, 'present');
  const native = state.native;
  for (const partial of [{ createdByTx: order.hash }, { interactionTxs: [order.hash] },
    { createdByTx: null, interactionTxs: null }, { createdByTx: order.hash, interactionTxs: [] }]) {
    state.native = { ...native, ...partial };
    await held(ports, order);
  }
  assert.deepEqual(state.pages, []);
});
