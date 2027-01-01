import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { demosSignedTransactionProofHash } from '@kynesyslabs/dacs';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { nodeTransactionAnswer } from '../../../test/helpers/node-transaction-answer.mjs';
import * as session from '../src/devnet-demo/seller-wallet-session.mjs';
import { seller, NOW, JOB } from './helpers/protocol-fixture.mjs';
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { deriveStorageAddress } from '../src/dacs/wallet-transactions.mjs';
import { recordWrite, pins } from './helpers/seller-record-write.mjs';
import { signedHistory, signedTransaction } from './helpers/signed-history.mjs';

function proof(wallet, clock = { now: () => NOW, clockUncertaintyMs: 17, maxFutureSkewMs: 21 }) {
  return session.sellerRecordProof({ wallet, seller: seller.claim, clock, release: { finalResultFrom: 123 } });
}

test('the signed pre-send entry survives a wallet restart and only answers its own job, address and transaction', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'record-journals-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { key, intent, history, tx, owner, logicalAddress, storageAddress, programName } = recordWrite();
  for (const mode of ['create', 'open']) {
    const open = name => openDurableWalletJournal({ path: join(dir, name), mode });
    const journal = open('transport.sqlite'), artifactJournal = open('artifacts.sqlite');
    try {
      const port = proof({ address: owner, sourceCapability: { pins, journal }, artifactJournal });
      if (mode === 'create') {
        await artifactJournal.put(key, intent);
        assert.equal(await port.journalFor(JOB, logicalAddress, tx.hash), undefined);
        for (const [k, row] of history) await journal.put(k, row);
      }
      const entry = await port.journalFor(JOB, logicalAddress, tx.hash);
      assert.equal(entry.txRef, tx.hash);
      assert.equal(entry.nativeAddress, storageAddress);
      assert.equal(entry.programName, programName);
      assert.deepEqual(JSON.parse(entry.signedTransaction), tx);
      assert.equal(entry.signedTransactionHash, demosSignedTransactionProofHash(tx));
      assert.equal(await port.journalFor(JOB.slice(0, -1) + 'B', logicalAddress, tx.hash), undefined);
      assert.equal(await port.journalFor(JOB, logicalAddress + 'x', tx.hash), undefined);
      assert.equal(await port.journalFor(JOB, logicalAddress, 'b'.repeat(64)), undefined);
      if (mode === 'open') {
        await artifactJournal.put(key, { ...intent, hash: 'c'.repeat(64) });
        assert.equal(await port.journalFor(JOB, logicalAddress, tx.hash), undefined);
        await artifactJournal.put(key, intent);
        await journal.put(history[0][0], { ...history[0][1], bytes: 'AAAA' });
        assert.equal(await port.journalFor(JOB, logicalAddress, tx.hash), undefined);
      }
    } finally { await journal.close(); await artifactJournal.close(); }
  }
});

const HASH = 'e'.repeat(64);
function entryOf({ owner, key, logicalAddress, tx }, intent, history) {
  const rows = [[key, intent]];
  return proof({ address: owner, sourceCapability: { pins, journal: { entries: async () => history } },
    artifactJournal: { entries: async () => rows } }).journalFor(JOB, logicalAddress, tx.hash);
}

test('a replaced create answers only under the operation of its replacement', async () => {
  const write = recordWrite(), { key, intent, history, tx, owner } = write;
  const replaced = signedHistory(tx, { lane: nativeWalletLaneKey(pins, owner), operationId: 'demo/replacement/' + HASH });
  const superseding = { ...intent, hash: tx.hash, supersedes: { hash: HASH } };
  assert.equal((await entryOf(write, superseding, replaced)).txRef, tx.hash);
  assert.equal(await entryOf(write, superseding, history), undefined);
  assert.equal(await entryOf(write, intent, replaced), undefined);
  assert.equal((await entryOf(write, intent, signedHistory(tx, { lane: nativeWalletLaneKey(pins, owner), operationId: key }))).txRef, tx.hash);
});

test('a second signed transaction of the operation or another kept body leaves no journal entry', async () => {
  const write = recordWrite(), { key, intent, history, tx, owner } = write;
  const other = signedTransaction({ ...tx.content, timestamp: NOW + 1 });
  const lane = { lane: nativeWalletLaneKey(pins, owner), operationId: key, passId: 'p2' };
  assert.equal((await entryOf(write, intent, [...history, ...signedHistory(tx, lane)])).txRef, tx.hash);
  assert.equal(await entryOf(write, intent, [...history, ...signedHistory(other, lane)]), undefined);
  for (const field of ['signedTransaction', 'signedProjection']) {
    assert.equal((await entryOf(write, { ...intent, [field]: tx }, history)).txRef, tx.hash);
    assert.equal(await entryOf(write, { ...intent, [field]: other }, history), undefined);
  }
});

test('a signed body with another data tag or a negative number leaves no journal entry', async () => {
  const entry = change => {
    const write = recordWrite(seller, undefined, JOB, change);
    return entryOf(write, write.intent, write.history);
  };
  assert.ok(await entry());
  assert.equal(await entry(content => { content.data[0] = 'other'; }), undefined);
  assert.equal(await entry(content => {
    content.nonce = -1;
    content.to = content.data[1].storageAddress = deriveStorageAddress(content.from, content.data[1].programName, -1);
  }), undefined);
});

test('a proof port without a release names no activation height, which the host refuses by code', () => {
  const port = session.sellerRecordProof({ wallet: {}, seller: seller.claim, clock: { now: () => NOW } });
  assert.equal(port.finalResultFrom, undefined);
});

test('a transaction answer of another network, reference block or envelope is refused', async () => {
  const { tx } = recordWrite();
  const read = (row, change = {}, over = {}) => proof({ sourceCapability: { pins: { ...pins, ...over }, readRpc: (_path, body) =>
    ({ result: 200, response: body.params[0].message === 'getTransactionStatus' ? { state: 'included', blockNumber: 1 } : row, ...change }) } })
    .readTransaction(tx.hash);
  assert.equal((await read(nodeTransactionAnswer(tx))).row.hash, tx.hash);
  await assert.rejects(read(nodeTransactionAnswer(tx), {}, { network: 'other' }), /unverified transaction projection/);
  await assert.rejects(read(nodeTransactionAnswer(tx), {}, { chainIdentity: HASH }), /unverified transaction projection/);
  await assert.rejects(read(nodeTransactionAnswer(tx, { attrs: { reference_block: 7 } })), /unverified transaction projection/);
  await assert.rejects(read(nodeTransactionAnswer(tx, { hash: HASH })), /unverified transaction projection/);
  await assert.rejects(read(nodeTransactionAnswer(tx), { result: 500 }), /missing transaction answer/);
  const silent = proof({ sourceCapability: { pins, readRpc: () => ({ result: 200 }) } });
  await assert.rejects(silent.readTransaction(tx.hash), /missing transaction answer/);
});

test('both transaction lookups share one 15 second deadline that also stops the open read', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const signals = [];
  let opened;
  const asked = new Promise(resolve => { opened = resolve; });
  const port = proof({ sourceCapability: { pins, readRpc(_path, _body, { signal }) { signals.push(signal); opened(); return new Promise(() => {}); } } });
  const read = port.readTransaction(HASH);
  await asked;
  t.mock.timers.tick(14_999);
  assert.equal(signals[0].aborted, false);
  t.mock.timers.tick(1);
  await assert.rejects(read);
  assert.equal(signals[0].aborted, true);
  assert.equal(signals.length, 1);
});

test('the local clock and release stay separate from the two bounded transaction answers', async () => {
  const { tx } = recordWrite();
  const status = { state: 'included', blockNumber: 1 }, row = nodeTransactionAnswer(tx);
  const calls = [], stop = new AbortController();
  const port = proof({ sourceCapability: { pins, readRpc(path, body, options) {
    const { message, data } = body.params[0];
    assert.equal(path, '/');
    assert.equal(data.hash, tx.hash);
    assert.ok(options.maxBytes > 0 && options.maxBytes <= 1048576);
    assert.ok(options.signal && !options.signal.aborted);
    assert.deepEqual(Object.keys(options).sort(), ['maxBytes', 'signal'], 'the transport reads no other option');
    calls.push(message);
    return { result: 200, response: message === 'getTransactionStatus' ? status : row };
  } } });
  assert.deepEqual(port.clock(), { evaluatedAtMs: NOW, clockUncertaintyMs: 17 });
  assert.equal(port.maxFutureSkewMs, 21);
  assert.equal(port.finalResultFrom, 123);
  const read = await port.readTransaction(tx.hash, stop.signal);
  assert.deepEqual(read.status, status);
  assert.equal(demosSignedTransactionProofHash(read.row), demosSignedTransactionProofHash(tx));
  assert.deepEqual(calls, ['getTransactionStatus', 'getTxByHash']);
  row.content.nonce = '4';
  await assert.rejects(port.readTransaction(tx.hash, stop.signal));
  stop.abort();
  await assert.rejects(port.readTransaction(tx.hash, stop.signal));
  assert.equal(calls.length, 4);
});

test('a stopped status lookup never continues to the transaction row', async () => {
  const stop = new AbortController();
  const calls = [];
  const port = proof({ sourceCapability: { pins, readRpc(path, body, { signal }) {
    calls.push(body.params[0].message);
    stop.abort();
    assert.equal(signal.aborted, true);
    return { result: 200, response: { state: 'included', blockNumber: 1 } };
  } } });
  await assert.rejects(port.readTransaction('a'.repeat(64), stop.signal), { name: 'AbortError' });
  assert.deepEqual(calls, ['getTransactionStatus']);
});
