// The node names the CREATE of a program only in the message `getStorageProgram`. The seller reads the buyer's check record with
// `GET /storage-program/<address>`, so it finds the CREATE in the buyer's storage history when neither field is there.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
import { signedTransaction } from '../../../test/helpers/node-transaction-answer.mjs';
import { deriveStorageAddress } from '../src/dacs/wallet-transactions.mjs';
import { JOB, seller as writer } from './helpers/protocol-fixture.mjs';
import { indexedPeer } from './helpers/seller-peer-index.mjs';

// The helper's default parties: the fixture's `seller` wallet writes the record, as the buyer of this order.

const LINE = 'two_sided_peer_record_unread: ';
const FIELDS = ['createdByTx', 'interactionTxs'];

// One buyer record on the chain, and the seller's open reader for it.
async function order(t) {
  const w = await indexedPeer(t);
  const record = await w.create(JOB), { signed, state: { native } } = w.fixture;
  w.open();
  assert.equal(FIELDS.some(field => Object.hasOwn(native, field)), false, 'the GET answer names no transaction');
  const found = async () => {
    w.calls.length = 0;
    const result = await w.receipt(record);
    assert.equal(result?.from, 'chain');
    assert.equal(result.receipt.transactionRef.value, signed.hash);
    assert.equal(w.verified.hash, signed.hash);
  };
  // No receipt, no storage check, and one line with the code alone.
  const waits = async code => {
    w.calls.length = w.checked.length = w.log.length = 0;
    assert.equal(await w.receipt(record), null);
    assert.deepEqual(w.checked, []);
    assert.deepEqual(w.log, [LINE + code]);
  };
  // Signs a further CREATE of the same writer and puts it on the chain.
  const create = change => {
    const c = structuredClone(signed.content);
    change(c, c.data[1]);
    const tx = signedTransaction(c, message => '0x' + writer.signBytes(Buffer.from(message)).toString('hex'));
    w.chain.appendTx(tx);
    return w.chain.getTxByHash(tx.hash);
  };
  return { w, record, native, signed, found, waits, create };
}

test('a record whose program names no CREATE is found by the history of its writer and its receipt is valid', async t => {
  const { w, found, record } = await order(t);
  await found();
  assert.deepEqual(w.requests('getTransactionHistory'), [[0, 50]].map(([start, limit]) =>
    ({ address: writer.address, type: 'storageProgram', start, limit })));
  assert.equal(w.checked.length, 1, 'the independent storage check ran');
  assert.deepEqual(w.checked[0].record, record);
  assert.deepEqual(w.log, []);
  await w.close();
  w.open();
  await found();
});

test('a field that is there but wrong, or only one of the two, is refused and no history is read', async t => {
  const { w, native, signed, found, waits } = await order(t);
  const { hash } = signed, wrong = 'e'.repeat(64);
  for (const [fields, code] of [
    [{ createdByTx: wrong, interactionTxs: [wrong] }, 'unknown'],
    [{ createdByTx: null, interactionTxs: [hash] }, 'unknown'], [{ createdByTx: '', interactionTxs: [] }, 'unknown'],
    [{ interactionTxs: [hash] }, 'unknown'], [{ interactionTxs: null }, 'unknown'], [{ createdByTx: null }, 'unknown'],
    [{ createdByTx: hash }, 'invalid'], [{ createdByTx: hash, interactionTxs: [] }, 'invalid'], [{ createdByTx: hash, interactionTxs: null }, 'invalid'],
  ]) {
    Object.assign(native, fields);
    await waits(code);
    assert.deepEqual(w.requests('getTransactionHistory'), [], JSON.stringify(Object.keys(fields)));
    for (const field of FIELDS) delete native[field];
  }
  Object.assign(native, { createdByTx: hash, interactionTxs: [hash] });
  await found();
  assert.deepEqual(w.requests('getTransactionHistory'), [], 'a program that names its CREATE needs no history');
});

test('a history that is empty, unreadable, ambiguous or changing leaves the order waiting, and the next good read goes on', async t => {
  const { w, native, found, waits } = await order(t), [tx] = w.history;
  for (const history of [[], [tx, { ...tx, hash: 'e'.repeat(64) }], [{ ...tx, status: 'failed' }]]) {
    w.history = history;
    await waits('indeterminate');
  }
  w.history = [tx];
  w.fail = 'getTransactionHistory';
  await waits('indeterminate');
  w.fail = null;
  // The program answers otherwise once its history was asked for.
  const { updatedAt } = native;
  w.onCall = message => { if (message === 'getTransactionHistory') native.updatedAt = 'changed'; };
  await waits('indeterminate');
  w.onCall = null;
  native.updatedAt = updatedAt;
  await found();
});

test('a hash from the history is only a pointer: a transaction to another address is refused', async t => {
  const { w, native, found, waits, create } = await order(t), [tx] = w.history;
  const other = create((c, op) => { c.to = op.storageAddress = deriveStorageAddress(c.from, op.programName, ++c.nonce); });
  assert.notEqual(other.content.to, native.storageAddress);
  // The history row claims this program. The transaction under its hash made another one.
  w.history = [{ ...other, content: tx.content }];
  await waits('unknown');
  assert.deepEqual(w.requests('getTxByHash')[0], { hash: other.hash });
  w.history = [tx];
  await found();
});

// A busy history: the seller reads from the newest row to the first write to this program, and no further.
const stranger = '0x' + '7'.repeat(64);
async function busy(t) {
  const o = await order(t), { w } = o, [tx] = w.history;
  const address = n => 'stor-' + sha256Hex('TEST-row:' + n).slice(0, 40);
  // A storage write of the record's writer, `n` after its CREATE (before it when negative).
  const row = (n, content = {}, members = {}) => {
    const to = content.to ?? address(n), operation = 'CREATE_STORAGE_PROGRAM';
    return { hash: sha256Hex('TEST-row:' + n), status: 'confirmed', ...members, content: { type: 'storageProgram', from: writer.address, to,
      timestamp: Number(tx.content.timestamp) + n, data: ['storageProgram', { operation, storageAddress: to }], ...content } };
  };
  const starts = () => w.requests('getTransactionHistory').map(({ start, limit }) => [start, limit]);
  return { ...o, tx, row, starts };
}

test('2,100 older rows are not read: the CREATE on the first page is found with one history call', async t => {
  const { w, tx, row, starts, found } = await busy(t);
  w.history = [tx, ...Array.from({ length: 2100 }, (_, n) => row(-1 - n))];
  await found();
  assert.deepEqual(starts(), [[0, 50]]);
});

test('the page of the first write to the program must hold exactly one, and it must be the CREATE', async t => {
  const { w, tx, row, starts, found, waits, native } = await busy(t), to = native.storageAddress;
  const write = { to, data: ['storageProgram', { operation: 'WRITE_STORAGE', storageAddress: to }] };
  for (const history of [[row(1, write), tx], [tx, row(-1, { to })]]) {
    w.history = history;
    await waits('indeterminate');
    assert.deepEqual(starts(), [[0, 50]]);
  }
  // The CREATE is on a later page, behind a write that is none.
  w.history = [row(100, write), ...Array.from({ length: 90 }, (_, n) => row(1 + n)), tx];
  await waits('indeterminate');
  assert.deepEqual(starts(), [[0, 50]]);
  w.history = [tx];
  await found();
});

test('an own row that is pending or malformed before the CREATE leaves the order waiting', async t => {
  const { w, tx, row, found, waits } = await busy(t), to = writer.address;
  for (const own of [row(1, {}, { status: 'pending' }), row(1, {}, { hash: 'not a hash' }),
    row(1, { from: undefined, to }), row(1, { from: writer.address.toUpperCase(), to })]) {
    w.history = [own, tx];
    await waits('indeterminate');
  }
  w.history = [row(1, {}, { status: 'failed' }), tx];
  await found();
});

test('a history without the CREATE is read to its empty page and leaves the order waiting', async t => {
  const { w, tx, row, starts, found, waits } = await busy(t);
  w.history = [row(1), row(2)];
  await waits('indeterminate');
  assert.deepEqual(starts(), [[0, 50], [2, 50]]);
  w.history.push(tx);
  await found();
});

test('a row of a stranger is skipped, also one that names the address of the program', async t => {
  const { w, tx, row, found, native } = await busy(t), from = stranger, to = writer.address;
  const data = ['storageProgram', { operation: 'CREATE_STORAGE_PROGRAM', storageAddress: native.storageAddress }];
  for (const other of [row(1, { from, to, data }), row(1, { from, to }, { status: 'pending' }), row(1, { from, to }, { hash: 'not a hash' })]) {
    w.history = [other, tx];
    await found();
  }
});

test('the log line holds the code of the error and nothing of the record', async t => {
  const { w, record, native, signed, waits } = await order(t);
  w.history = [];
  await waits('indeterminate');
  const secret = [record.jobId, signed.hash, signed.signature.data, native.storageAddress, writer.address, writer.claim].join(' ');
  for (const [error, code] of [
    [Object.assign(new Error(secret), { code: 'node_busy' }), 'node_busy'], [new Error(secret), 'unknown'],
    [Object.assign(new Error('x'), { code: secret }), 'unknown'], [Object.assign(new Error('x'), { code: signed.hash }), 'unknown'],
    [Object.assign(new Error('x'), { code: 'a'.repeat(64) }), 'unknown'], [Object.assign(new Error('x'), { code: native.storageAddress }), 'unknown'],
    [Object.assign(new Error('x'), { code: 20 }), 'unknown'], [null, 'unknown'],
  ]) {
    w.readError = { error };
    await waits(code);
    for (const part of secret.split(' ')) assert.equal(w.log[0].includes(part), false);
  }
});
