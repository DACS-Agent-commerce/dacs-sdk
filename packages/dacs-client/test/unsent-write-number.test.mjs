// A write that was signed and never sent keeps its account number: the next payment evidence is refused `signer_lane_busy` before anything
// is asked or signed, until the write's row holds the proof that it can never run.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { boundedCreateWorld } from './helpers/native-create-boundary.mjs';
import { JOB_IDS } from './helpers/native-create-world.mjs';
import { signedCreateContent, signedTransaction } from '../../../test/helpers/node-transaction-answer.mjs';
import { createEffectHistory, nativeWalletLaneKey } from '../src/wallet/effect-history.mjs';
import { claimEvidenceLane, keptNumber } from '../src/wallet/payment-evidence-intake.mjs';
import { keepsUnsentNumber } from '../src/wallet/native-dispatch-history.mjs';
import { openDurableWalletJournal } from '../src/wallet/durable-journal.mjs';
import { address, evidenceAdapter, evidenceChain, evidenceOf, memoryJournal, pins } from './helpers/evidence-write-chain.mjs';
import { outcome, unsentWriteWorld } from './helpers/unsent-write-world.mjs';
import { RC35_COMMIT, RC35_VERSION } from '../../../test/helpers/rc35-node-answer.mjs';

const { adapterWorld, evidenceInput, recordOf } = await import('./helpers/payment-evidence-adapter-world.mjs');
const { inPass } = await import('./helpers/effect-gate-world.mjs');

const sha = value => createHash('sha256').update(value).digest('hex');
const LANE = nativeWalletLaneKey(pins, address), BUSY = { code: 'signer_lane_busy' };

// A storage CREATE of `from` signed at `nonce` under block 100.
function signedCreate(from, nonce = 1) {
  const content = { type: 'storageProgram', from, to: `stor-${'7'.repeat(40)}`, amount: '0', data: ['storageProgram', { operation: 'CREATE_STORAGE_PROGRAM', storageAddress: `stor-${'7'.repeat(40)}` }],
    nonce, timestamp: 1, reference_block: 100 };
  return { hash: sha(JSON.stringify(content)), content, signature: { type: 'ed25519', data: `0x${'1'.repeat(128)}` } };
}
const signedRecord = (lane, tx, pinVersion) => ({ operationId: 'TEST-operation', lane, kind: 'create', paidWrite: true, debitOs: '0', pinVersion, artifactHash: sha(JSON.stringify(tx)),
  passId: 'p1', state: 'signed', bytes: Buffer.from(JSON.stringify(tx)).toString('base64') });

// One wallet's evidence adapter over a journal on disk, whose lane holds the signed CREATE `tx`: its history, and with `row` its two rows.
// With `later`, the history gets its records only by `w.sign()`.
async function unsentWorld(t, { row, tx = signedCreate(address), record = {}, later = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'unsent-write-number-')), path = join(directory, 'journal.sqlite');
  let journal = openDurableWalletJournal({ path, mode: 'create' });
  t.after(() => { journal.close(); rmSync(directory, { recursive: true, force: true }); });
  const history = createEffectHistory({ journal }), signed = { ...signedRecord(LANE, tx, pins.pinVersion), ...record };
  const w = { chain: evidenceChain({ reviewed: true }), tx,
    async sign() {
      await history.append(signed);
      await history.append({ ...signed, state: 'confirm-started' });
    },
    async write(change) {
      const value = { stage: 'failed', hash: tx.hash, nonce: tx.content.nonce, signedTransaction: tx, networkBinding: { TEST: 'binding' }, ...change };
      await journal.put(`devnet/native-transfer/${tx.hash}`, value);
      await journal.put(LANE, value);
    },
    open() { w.wallet = evidenceAdapter({ chain: w.chain, journal }); },
    restart() { journal.close(); journal = openDurableWalletJournal({ path, mode: 'open' }); w.open(); } };
  if (!later) await w.sign();
  if (row) await w.write(row);
  w.open();
  return w;
}

const WITHHELD = { failure: { withheld: true } };
for (const [name, row] of [['was refused at the last check before its send', WITHHELD], ['stopped during its confirmation', undefined]]) {
  test(`the next evidence is refused before it is signed while a signed write that ${name} can still use its number, also after a restart`, async t => {
    const w = await unsentWorld(t, { row });
    for (const reopen of [false, true]) {
      if (reopen) w.restart();
      await assert.rejects(w.wallet.adapter.signCreate(evidenceOf('b')), BUSY);
      await assert.rejects(w.wallet.adapter.approveAhead(evidenceOf('b')), BUSY);
      assert.equal(w.wallet.signatures, 0);
      assert.equal(w.wallet.approval.prepared.length, 0);
      assert.equal(await w.wallet.reservation(), null);
    }
    const other = w.chain.spend();
    await assert.rejects(w.wallet.adapter.signCreate(evidenceOf('b')), BUSY);
    assert.equal(w.wallet.signatures, 0, 'a used account number frees nothing');
    await w.write({ failure: { blockNumber: 101, supersededByHash: other }, closing: { block: null } });
    w.restart();
    await assert.rejects(w.wallet.adapter.approveAhead(evidenceOf('b')), BUSY);
    assert.deepEqual([w.wallet.signatures, w.wallet.approval.prepared.length], [0, 0]);
    await w.write({ failure: { blockNumber: 111, nonceFence: 0 }, closing: { block: { number: 111, hash: w.chain.blockHash(111) } } });
    assert.equal((await w.wallet.adapter.signCreate(evidenceOf('b'))).nonce, 2);
    assert.equal(w.wallet.signatures, 1);
  });
}

test('a closed write keeps its number until its end is saved, and the next evidence then takes that number', async t => {
  const c = await boundedCreateWorld(t, { pins }), { wallet } = c.world;
  const chain = evidenceChain({ reviewed: true }), identity = pins.chainIdentity;
  chain.reply = (message, data) => message === 'getBlockByNumber' && data.blockNumber === 0
    ? { result: 200, response: { number: 0, status: 'confirmed', hash: identity, content: { ordered_transactions: [] } }, require_reply: false, extra: null } : undefined;
  c.answer = (_, call) => chain.handle({ method: call.extra ? 'execute' : 'nodeCall', params: [call] });
  const { content } = await c.world.makeCreate(JOB_IDS[0], 1);
  const sign = t.mock.fn(wallet.signHex), tx = signedTransaction(signedCreateContent(content, { referenceBlock: 100 }), sign);
  c.putFault = (_, row) => row?.stage === 'broadcast-started';
  const lease = await c.world.lease(), confirmation = await c.world.confirm(tx);
  await assert.rejects(c.world.broadcast(lease, confirmation, tx.hash), /TEST-journal-cut/);
  await c.world.release(lease);
  c.putFault = null;
  const evidence = evidenceAdapter({ chain, journal: c.journal, signer: wallet });
  const next = () => evidence.adapter.signCreate({ ...evidenceOf('b'), writer: wallet.claim });
  const counts = () => [sign.mock.callCount(), evidence.signatures, c.calls.confirmTx, c.calls.broadcastTx];
  await assert.rejects(next(), BUSY);
  assert.deepEqual(counts(), [1, 0, 1, 0]);
  chain.later(11);
  assert.equal((await c.world.readback(tx.hash)).disposition, 'pending');
  const intent = () => c.journal.get('devnet/native-transfer/' + tx.hash);
  assert.deepEqual((await intent()).closing, { build: `${RC35_VERSION}@${RC35_COMMIT}`, forks: { l2psSettlement: 0, referenceBlockRoom10: true }, block: { number: 111, hash: chain.blockHash(111) } });
  await assert.rejects(next(), BUSY);
  assert.deepEqual(counts(), [1, 0, 1, 0]);
  chain.later(16);
  assert.deepEqual(await c.world.readback(tx.hash), { disposition: 'failed', hash: tx.hash, nonce: 1, noResend: true, resolved: true, neverExecuted: true });
  assert.deepEqual((await intent()).failure, { blockNumber: 111, nonceFence: 0 });
  assert.equal((await next()).nonce, 1);
  assert.deepEqual(counts(), [1, 1, 1, 0]);
});

test('signed bytes that cannot be read keep the wallet, and a node that does not answer the number frees nothing', async t => {
  const unreadable = await unsentWorld(t, { record: { bytes: Buffer.from('TEST-not-a-transaction').toString('base64') } });
  unreadable.chain.number = 5;
  await assert.rejects(unreadable.wallet.adapter.signCreate(evidenceOf('b')), BUSY);
  const silent = await unsentWorld(t);
  silent.chain.reply = message => { if (message === 'getAddressNonce') throw new Error('TEST-no answer'); };
  await assert.rejects(silent.wallet.adapter.signCreate(evidenceOf('b')));
  assert.deepEqual([unreadable.wallet.signatures, silent.wallet.signatures], [0, 0]);
});

test('evidence that is already signed is answered with its stored bytes while another write was signed at its number', async t => {
  const w = await unsentWorld(t, { tx: signedCreate(address, 3), later: true });
  w.chain.number = 2;
  const signed = await w.wallet.adapter.signCreate(evidenceOf('a'));
  assert.equal(signed.nonce, 3);
  await w.sign();
  w.chain.number = 1;
  assert.deepEqual(await w.wallet.adapter.signCreate(evidenceOf('a')), signed);
  assert.equal(w.wallet.signatures, 1);
});

test('a write of the wallet whose confirmation got no answer keeps its number from the next evidence until its execution window is proven', async t => {
  const w = await adapterWorld(t);
  w.node.intercept = row => { if (row.body?.params[0].extra === 'confirmTx') throw new Error('TEST-no answer'); };
  assert.equal((await inPass(w, () => w.send())).success, false);
  assert.equal((await w.journal().entries()).some(([key]) => key.startsWith('devnet/native-')), false, 'no row names the write');
  w.node.intercept = null;
  const before = w.signsInsideSign;
  await assert.rejects(inPass(w, () => w.adapter.signCreate(evidenceInput(w))), BUSY);
  assert.equal(w.signsInsideSign, before);
  assert.equal(await recordOf(w), null);
  assert.equal(w.node.broadcasts.length, 0);
  w.node.nonce = 1;
  await assert.rejects(inPass(w, () => w.adapter.signCreate(evidenceInput(w))), BUSY);
  assert.equal(w.signsInsideSign, before);
  assert.equal(await recordOf(w), null);
});

test('a signed storage write that no row names ends like a payment: closed when its last block has passed, over once the chain proves it never ran', async t => {
  const w = await unsentWriteWorld(t), lane = `devnet/native-wallet/${JSON.stringify(['testnet', 'c'.repeat(64), w.address])}`, tx = signedCreate(w.address);
  await w.history.append(signedRecord(lane, tx, 'TEST-earlier-pins'));
  w.chain.later(10);
  assert.equal(await outcome(w.read(tx)), 'not_issued');
  w.chain.later(1);
  assert.deepEqual(await outcome(w.read(tx)), { disposition: 'pending', hash: tx.hash, nonce: 1, noResend: true });
  w.chain.later(16);
  assert.deepEqual(await outcome(w.read(tx)), { disposition: 'failed', hash: tx.hash, nonce: 1, noResend: true, resolved: true, neverExecuted: true });
  assert.deepEqual([w.chain.confirms, w.chain.broadcasts], [[], []]);
});

for (const state of ['confirm-started', 'dispatch-started', 'dispatch-acknowledged']) {
  test(`a ${state} record without its signed bytes keeps the number through restart`, async t => {
    const w = await unsentWorld(t, { record: { state } });
    w.chain.number = 5;
    w.restart();
    await assert.rejects(w.wallet.adapter.signCreate(evidenceOf('b')), BUSY);
    await assert.rejects(w.wallet.adapter.approveAhead(evidenceOf('b')), BUSY);
    assert.deepEqual([w.wallet.signatures, w.wallet.approval.prepared.length, await w.wallet.reservation()], [0, 0, null]);
  });
}

test('complete signed bytes on the lane do not stand in for another artifact', async t => {
  const w = await unsentWriteWorld(t), tx = signedCreate(w.address);
  const lane = nativeWalletLaneKey({ network: 'testnet', chainIdentity: 'c'.repeat(64) }, w.address);
  await w.history.append(signedRecord(lane, tx, 'TEST-earlier-pins'));
  const other = signedRecord(lane, signedCreate(w.address, 2), 'TEST-earlier-pins');
  await w.history.append({ ...other, operationId: 'TEST-other', state: 'confirm-started' });
  await w.restart();
  for (const blocks of [11, 16]) {
    w.chain.later(blocks);
    assert.equal(await outcome(w.read(tx)), 'not_issued');
    assert.deepEqual(await w.rows(), []);
  }
});

test('evidence checks closing on both rows under the wallet and reservation locks', async () => {
  const chain = evidenceChain({ reviewed: true }), journal = memoryJournal(), locks = new Set(), run = journal.withWalletLock;
  journal.withWalletLock = (key, work) => run(key, async () => {
    locks.add(key);
    try { return await work(); } finally { locks.delete(key); }
  });
  const held = [];
  const wallet = evidenceAdapter({ chain, journal, fetchImpl: async (url, init) => {
    const call = JSON.parse(init.body).params[0];
    if (call.extra) held.push([call.extra, locks.has(LANE), locks.size]);
    return chain.fetchImpl(url, init);
  } });
  const kept = await wallet.adapter.signCreate(evidenceOf('a'));
  const key = `devnet/native-transfer/${kept.txHash}`;
  for (const target of [LANE, key]) {
    await journal.put(target, { hash: kept.txHash, stage: 'broadcast-started', closing: { block: null } });
    await assert.rejects(wallet.adapter.broadcast(kept), { code: 'retained_transaction_invalid' });
    assert.deepEqual(held, []);
    journal.rows.delete(target);
  }
  assert.equal((await wallet.adapter.broadcast(kept)).status, 'accepted');
  assert.deepEqual(held, [['confirmTx', true, 2], ['broadcastTx', true, 2]]);
  assert.equal(wallet.signatures, 1);
});

for (const state of ['confirm-unknown', 'signed-held']) {
  test(`an evidence request reads the blocking CREATE through closure (${state})`, async t => {
    const w = await adapterWorld(t);
    const from = w.session.wallet.getPublicAccount().address;
    const tx = signedCreate(from), lane = nativeWalletLaneKey(pins, from);
    const history = createEffectHistory({ journal: w.journal() }), signed = signedRecord(lane, tx, pins.pinVersion);
    await history.append(signed);
    if (state === 'confirm-unknown') await history.append({ ...signed, state: 'confirm-started' });
    await history.append({ ...signed, state });
    const key = `devnet/native-transfer/${tx.hash}`;
    Object.assign(w.node, { head: 111, version: RC35_VERSION, room10: true });
    const answered = (result, response) => Response.json({ result, response, extra: null, require_reply: false });
    w.node.intercept = row => {
      const { message, data } = row.body?.params[0] ?? {};
      if (message === 'getTransactionStatus') return Response.json({ result: 404, require_reply: false,
        response: { state: 'unknown', checkedThroughBlock: w.node.head }, extra: { reason: 'not_found' } });
      if (message === 'getTxByHash') return Response.json({ result: 404, require_reply: false,
        response: null, extra: { reason: 'not_found', checkedThroughBlock: w.node.head } });
      // Each block names the one before it, as the chain's own blocks do.
      if (message === 'getBlockByNumber' && data.blockNumber > 1) return answered(200, { number: data.blockNumber, status: 'confirmed',
        hash: sha(`block ${data.blockNumber}`), content: { previousHash: sha(`block ${data.blockNumber - 1}`), ordered_transactions: [] } });
      return undefined;
    };
    await assert.rejects(w.adapter.approveAhead(evidenceInput(w)), error => error.code === BUSY.code && error.message.includes(tx.hash));
    assert.equal((await w.journal().get(key)).closing.block.number, 111);
    assert.equal(await recordOf(w), null);
    w.node.head += 16;
    assert.equal((await inPass(w, () => w.adapter.signCreate(evidenceInput(w)))).nonce, 1);
    assert.equal((await w.journal().get(key)).failure.nonceFence, 0);
    assert.deepEqual([w.node.confirms, w.node.broadcasts], [[], []]);
  });
}

test('a held signature followed by confirmation or dispatch keeps its hold', async t => {
  for (const state of ['confirm-started', 'dispatch-started']) {
    const w = await unsentWriteWorld(t), tx = signedCreate(w.address);
    const signed = signedRecord(nativeWalletLaneKey({ network: 'testnet', chainIdentity: 'c'.repeat(64) }, w.address), tx, 'TEST-pin');
    for (const record of [signed, { ...signed, state: 'signed-held' }, { ...signed, passId: 'p2' }, { ...signed, passId: 'p2', state }]) await w.history.append(record);
    w.chain.later(27);
    assert.equal(await outcome(w.read(tx)), 'not_issued');
    assert.deepEqual(await w.rows(), []);
  }
});

test('no chain number releases a withheld number, and none is read', async () => {
  const journal = memoryJournal();
  await journal.put(LANE, { ...WITHHELD, stage: 'failed', hash: 'b'.repeat(64), nonce: 1 });
  for (const used of [null, Infinity, '1', 1.5, -1, Number.MAX_SAFE_INTEGER + 1, 1, 2]) {
    let reads = 0;
    assert.equal(await keepsUnsentNumber({ journal, lane: LANE, readNonce: async () => { reads += 1; return used; } }), 'b'.repeat(64));
    assert.equal(reads, 0);
  }
});

test('each held hash gets its own readback before an evidence claim is refused', async () => {
  const first = 'a'.repeat(64), second = 'b'.repeat(64), reads = [];
  const reserve = async () => { throw keptNumber(reads.length ? second : first); };
  const transport = { async binding({ hash }) {
    reads.push(hash);
    return hash === first ? { hash, disposition: 'failed', resolved: true, neverExecuted: true } : { hash, disposition: 'pending' };
  } };
  await assert.rejects(claimEvidenceLane(reserve, transport, address, new AbortController().signal),
    error => error.code === BUSY.code && error.message.includes(second));
  assert.deepEqual(reads, [first, second]);
});

test('a retained CREATE waits for every block of its window across restart and records one final proof', async t => {
  const w = await unsentWriteWorld(t), tx = signedCreate(w.address);
  const lane = nativeWalletLaneKey({ network: 'testnet', chainIdentity: 'c'.repeat(64) }, w.address);
  await w.history.append(signedRecord(lane, tx, 'TEST-earlier-pins'));
  const other = w.chain.spend();
  assert.notEqual(other, tx.hash);
  assert.equal(w.chain.number, tx.content.nonce);
  w.chain.later(10);
  const pending = { disposition: 'pending', hash: tx.hash, nonce: 1, noResend: true };
  assert.deepEqual(await w.read(tx), pending);
  await w.restart();
  w.chain.later(16);
  const prior = w.chain.reply;
  w.chain.reply = (message, data) => message === 'getBlockByNumber' && data.blockNumber === 105
    ? { result: 400, response: 'error', extra: null, require_reply: false } : prior(message, data);
  assert.deepEqual(await w.read(tx), { ...pending, referenceBlock: null });
  assert.equal(await keepsUnsentNumber({ journal: w.journal(), lane }), tx.hash);
  w.chain.reply = prior;
  const end = { disposition: 'failed', hash: tx.hash, nonce: 1, noResend: true, resolved: true, neverExecuted: true };
  assert.deepEqual(await w.read(tx), end);
  const rows = await w.rows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0][1].closing.block.number, 111);
  await w.restart();
  assert.deepEqual(await w.read(tx), end);
  assert.deepEqual(await w.rows(), rows);
  assert.equal(await keepsUnsentNumber({ journal: w.journal(), lane }), false);
  assert.deepEqual([w.chain.confirms, w.chain.broadcasts], [[], []]);
});

test('the evidence claim waits for the retained hash before retrying its reservation', async () => {
  const hash = 'a'.repeat(64), other = 'b'.repeat(64);
  let attempts = 0;
  const reserve = async () => { if (++attempts === 1) throw keptNumber(hash); return 'reserved'; };
  const read = proof => ({ binding: async () => ({ disposition: 'failed', resolved: true, noResend: true, hash, ...proof }) });
  const signal = new AbortController().signal;
  await assert.rejects(claimEvidenceLane(reserve, read({ consumedByHash: other }), address, signal), BUSY);
  assert.equal(attempts, 1);
  attempts = 0;
  assert.equal(await claimEvidenceLane(reserve, read({ neverExecuted: true }), address, signal), 'reserved');
  assert.equal(attempts, 2);
});

test('evidence waits for the signed payment and retries once its end is saved', async t => {
  const w = await unsentWriteWorld(t), lease = await w.lease(), tx = await w.payment(1);
  await w.confirm(tx);
  await w.release(lease.leaseId);
  const [{ lane }] = await w.records(tx), key = `devnet/native-transfer/${tx.hash}`;
  const claim = () => claimEvidenceLane(async () => {
    const hash = await keepsUnsentNumber({ journal: w.journal(), lane });
    if (hash) throw keptNumber(hash);
    return 'reserved';
  }, w.transport(), w.address, new AbortController().signal);
  const other = w.chain.spend();
  await assert.rejects(claim(), BUSY);
  w.chain.later(10);
  await assert.rejects(claim(), BUSY);
  const row = await w.journal().get(key);
  assert.equal(row.closing.block.number, 111);
  assert.deepEqual(row.failure, { unsent: true });
  await w.plant(key, { ...row, failure: { blockNumber: 101, supersededByHash: other } });
  await w.restart();
  w.chain.later(15);
  await assert.rejects(claim(), BUSY);
  w.chain.later(1);
  assert.equal(await claim(), 'reserved');
  assert.deepEqual((await w.journal().get(key)).failure, { blockNumber: 111, nonceFence: 0 });
  assert.equal(await keepsUnsentNumber({ journal: w.journal(), lane }), false);
  assert.deepEqual([w.chain.confirms.length, w.chain.broadcasts], [1, []]);
});

test('a retained CREATE with only a signed record closes at its last execution block on a later read', async t => {
  const w = await unsentWriteWorld(t), tx = signedCreate(w.address);
  const lane = nativeWalletLaneKey({ network: 'testnet', chainIdentity: 'c'.repeat(64) }, w.address);
  await w.history.append(signedRecord(lane, tx, 'TEST-earlier-pins'));
  w.chain.spend();
  w.chain.later(3000);
  assert.equal((await w.read(tx)).disposition, 'pending');
  assert.equal((await w.rows())[0][1].closing.block.number, 111);
  await w.restart();
  const prior = w.chain.reply, blocks = [];
  w.chain.reply = (message, data) => {
    if (message === 'getBlockByNumber' && data.blockNumber >= 100) blocks.push(data.blockNumber);
    return prior(message, data);
  };
  assert.deepEqual(await w.read(tx), { disposition: 'failed', hash: tx.hash, nonce: 1, noResend: true, resolved: true, neverExecuted: true });
  assert.deepEqual([...new Set(blocks)].sort((a, b) => a - b), Array.from({ length: 28 }, (_, i) => 100 + i));
  assert.equal(await keepsUnsentNumber({ journal: w.journal(), lane }), false);
  assert.deepEqual([w.chain.confirms, w.chain.broadcasts], [[], []]);
});

test('unsent evidence waits for the height rule and keeps its first confirmation across restart', async () => {
  const chain = evidenceChain({ rule: 'old' }), journal = memoryJournal();
  const wallet = evidenceAdapter({ chain, journal });
  const kept = await wallet.adapter.signCreate(evidenceOf('a'));
  chain.head += 40;
  let missed = 0;
  chain.reply = message => {
    if (message === 'getNetworkInfo' && missed++ === 0) return { result: 500, response: null, require_reply: false, extra: null };
  };
  assert.deepEqual(await wallet.adapter.readTransactionState(kept), { state: 'pending' });
  assert.equal(missed, 1);
  const { active } = await wallet.reservation();
  assert.equal(active.unsentHash, kept.txHash);
  assert.equal(active.signed.closed, undefined);
  const next = evidenceAdapter({ chain, journal, approval: wallet.approval });
  assert.equal((await next.adapter.broadcast(kept)).status, 'accepted');
  assert.deepEqual(await next.adapter.readTransactionState(kept), { state: 'applied' });
  assert.deepEqual(chain.broadcasts, [JSON.parse(kept.signedTransaction)]);
  assert.equal(wallet.signatures + next.signatures, 1);
});
