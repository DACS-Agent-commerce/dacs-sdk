import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
import { createProvenChain } from '../../../test/kit-client/proven-chain.mjs';
import { signedTransaction } from '../../../test/helpers/node-transaction-answer.mjs';
import { deriveStorageAddress } from '../src/dacs/wallet-transactions.mjs';
import { JOB, buyer, seller } from './helpers/protocol-fixture.mjs';
import { indexedPeer } from './helpers/seller-peer-index.mjs';

const nextJob = JOB.slice(0, -1) + 'B';

function unrelated(w, own, i) {
  const { from, timestamp } = w.fixture.signed.content;
  const to = own ? 'stor-' + sha256Hex(String(i)).slice(0, 40) : from;
  const op = { operation: 'CREATE_STORAGE_PROGRAM', storageAddress: to, programName: 'other-' + i };
  return { hash: sha256Hex('other-' + i), status: 'confirmed',
    content: { from: own ? from : buyer.address, to, timestamp: timestamp + i + 1, type: 'storageProgram', data: ['storageProgram', op] } };
}

async function proven(w, record) {
  const result = await w.receipt(record);
  assert.equal(result?.from, 'chain');
  assert.equal(result.receipt.transactionRef.value, w.fixture.signed.hash);
  assert.equal(w.verified.hash, w.fixture.signed.hash);
  assert.equal(w.requests('getTransactionHistory').length, 0);
}

test('malformed incoming storage cannot hold a peer CREATE', async t => {
  const w = await indexedPeer(t);
  const a = await w.create(JOB);
  const incoming = unrelated(w, false, 1);
  incoming.content.data = [];
  w.history.push(incoming);
  w.open();
  await proven(w, a);
  const { programName } = w.fixture.state.native;
  assert.deepEqual(w.requests('searchStoragePrograms'), Array(2).fill({ query: programName, options: { exactMatch: true, limit: 50, offset: 0 } }));
  await proven(w, a);
  await w.close();
  w.open();
  await proven(w, a);
  await proven(w, await w.create(nextJob));
});

test('pending incoming writes and short pages of 2,100 newer stranger or own writes do not matter', async t => {
  const w = await indexedPeer(t);
  const a = await w.create(JOB);
  const [tx] = w.history;
  w.open();
  w.history.push({ ...unrelated(w, false, 1), status: 'pending' });
  await proven(w, a);
  for (const own of [false, true]) {
    w.history = [tx, ...Array.from({ length: 2100 }, (_, i) => unrelated(w, own, i))];
    await proven(w, a);
  }
});

test('same-name strangers use the reader limits and owner fallback, including after a failed list', async t => {
  const w = await indexedPeer(t);
  const a = await w.create(JOB);
  const native = w.fixture.state.native;
  w.open();
  for (let i = 1; i <= 32; ++i) {
    const storageAddress = 'stor-' + sha256Hex(String(i)).slice(0, 40);
    w.programs.set(storageAddress, { ...native, owner: buyer.address, storageAddress, data: null });
    if (i === 1 || i === 31) await proven(w, a);
  }
  assert.deepEqual(w.requests('getStorageProgramsByOwner'), []);
  w.fail = 'getStorageProgramsByOwner';
  assert.equal(await w.receipt(a), null);
  w.fail = null;
  await proven(w, a);
  assert.deepEqual(w.requests('getStorageProgramsByOwner'), [{ owner: seller.address }, { owner: seller.address }]);
});

test('a missing program, missing pointer and failed reads wait, then retry after reopening', async t => {
  const w = await indexedPeer(t);
  const a = await w.create(JOB);
  const native = w.fixture.state.native;
  w.open();
  w.programs.clear();
  assert.equal(await w.receipt(a), null);
  w.programs.set(native.storageAddress, native);
  delete native.createdByTx;
  delete native.interactionTxs;
  assert.equal(await w.receipt(a), null);
  assert.deepEqual(w.requests('getTxByHash'), []);
  native.createdByTx = w.fixture.signed.hash;
  native.interactionTxs = [native.createdByTx];
  for (const method of ['searchStoragePrograms', 'getTxByHash']) {
    w.fail = method;
    assert.equal(await w.receipt(a), null);
  }
  assert.equal(w.checked.length, 0);
  await w.close();
  w.fail = null;
  w.open();
  await proven(w, a);
  await proven(w, await w.create(nextJob));
});

test('createdByTx is only a pointer, even for signed transactions with inclusion', async t => {
  const w = await indexedPeer(t);
  const a = await w.create(JOB);
  const { signed, state: { native } } = w.fixture;
  w.open();
  const point = hash => Object.assign(native, { createdByTx: hash, interactionTxs: [hash] });
  const refuse = async hash => {
    point(hash);
    w.calls.length = 0;
    assert.equal(await w.receipt(a), null);
    assert.deepEqual(w.requests('getTxByHash')[0], { hash });
    assert.equal(w.checked.length, 0);
  };
  for (const fault of ['writer', 'network', 'failed', 'signature']) {
    const c = structuredClone(signed.content);
    const wallet = fault === 'writer' ? buyer : seller;
    c.from = c.from_ed25519_address = c.gcr_edits[0].account = wallet.address;
    if (fault === 'network') c.network = 'another-test-network';
    if (fault === 'failed') c.timestamp++;
    if (fault === 'signature') c.timestamp += 2;
    const tx = signedTransaction(c, message => '0x' + wallet.signBytes(Buffer.from(message)).toString('hex'));
    if (fault === 'signature') tx.signature.data = '0x' + '0'.repeat(128);
    // Keep the correct native reply but serve the indicated transaction
    // and its own inclusion. A wrong writer must not fail just as a duplicate.
    w.transactionSource = createProvenChain({ startHeight: 120330 });
    if (fault === 'failed') w.transactionSource.appendFailedTx(tx);
    else w.transactionSource.appendTx(tx);
    assert.equal(w.transactionSource.getTxByHash(tx.hash).status, fault === 'failed' ? 'failed' : 'confirmed');
    await refuse(tx.hash);
  }
  w.transactionSource = null;
  const b = await w.create(nextJob);
  await refuse(w.fixture.signed.hash);
  point(signed.hash);
  await proven(w, b);
});

test('two owned CREATEs are ambiguous only for their own name', async t => {
  const w = await indexedPeer(t);
  const a = await w.create(JOB);
  const { signed } = w.fixture;
  const c = structuredClone(signed.content), op = c.data[1];
  c.to = op.storageAddress = deriveStorageAddress(c.from, op.programName, ++c.nonce);
  const tx = signedTransaction(c, message => '0x' + seller.signBytes(Buffer.from(message)).toString('hex'));
  w.chain.appendTx(tx);
  w.programs.set(c.to, { ...w.chain.getStorageProgram(c.to), createdByTx: tx.hash, interactionTxs: [tx.hash] });
  w.open();
  assert.equal(await w.receipt(a), null);
  assert.deepEqual(w.requests('getTxByHash'), []);
  await w.close();
  w.open();
  assert.equal(await w.receipt(a), null);
  await proven(w, await w.create(nextJob));
});
