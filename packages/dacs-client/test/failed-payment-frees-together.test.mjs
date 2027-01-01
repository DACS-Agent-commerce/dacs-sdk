// A reported payment that failed on the chain. The full proof shows that this exact transfer failed for good and explains the payer
// number it used: then the order and the wallet's lane are freed by one cancel. Without that proof both stay held.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/wire-client-fixture.mjs';
import { networkInfoBeforeNonceFork, networkInfoWithoutHashRule } from './helpers/network-info.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';
import { buildNativeTransferPayload } from '../src/dacs/wallet-transactions.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world-two-sided.mjs');
const { checkpoint } = await import('./helpers/payment-proof-world.mjs');
const { CANCELLED_FAILED, paymentLaneHeld } = await import('../src/wallet/payment-proof-lane.mjs');
const { nativeWalletLaneKey } = await import('../src/wallet/devnet-native-transport.mjs');
const { unpaidProofOf } = await import('../src/dacs/protocol-purchases.mjs');
const { walletFactsSync } = await import('../src/dacs/unpaid-closing.mjs');

// The order was handed to the wallet at number 2, its transfer was sent and the node calls it failed. With `intent: false` the wallet
// stopped while the node was confirming it, so only its signed records are kept.
async function failed(t, { twoSided, intent = true }) {
  const w = await retainedLaneWorld(t, standIns);
  const p = await w.seedCommitted('TEST-failed-payment', { status: 'approved', twoSided, createNonce: 1 });
  const { operationId: id } = p, { buyer, seller, price, network } = w.operation(p).terms;
  const from = buyer.wallet, target = seller.payee, { amountOs } = price;
  const payload = buildNativeTransferPayload({ from, to: target, amountOs, nonce: 2, timestamp: w.clock, encoding: 'os-string' });
  const { payloadHash } = w.coordinates.save({ operationId: id, kind: 'dem-transfer', network, from, target, amountOs, nonceFence: 1, expectedNonce: 2, payload });
  w.ops.transition(id, 'approved', 'payment_handoff', { data: { nonceFence: 1, expectedNonce: 2, payloadHash, ...(twoSided && { proofStart: checkpoint(0) }) } });
  const signed = w.signedTransfer(p), txHash = signed.hash;
  if (intent) await w.sendRecorded(p, { hash: txHash });
  else await w.recordPasses({ ...signed, status: '', blockNumber: null }, [['p1', 'signed'], ['p1', 'confirm-started']]);
  w.node.set(p, { ...signed, mode: 'failed' });
  w.coordinates.reportHash(id, txHash);
  w.ops.transition(id, 'payment_handoff', 'payment_uncertain', { data: { txHash } });
  const source = w.native.source;
  return { w, p, txHash, signed,
    cancel: () => w.service.cancel({ accountId: w.accountId, operationId: id }),
    laneHeld: () => paymentLaneHeld(source, from, 2),
    laneStage: async () => (await w.durable.get(nativeWalletLaneKey(source.pins, from))).stage,
    events: type => w.history(p).filter(event => event.type === type).map(event => event.data) };
}

// Another approved two-sided order of the same wallet, and whether the service's own proof lets it go on.
async function nextOrder({ w }) {
  const next = await w.seedCommitted('TEST-next', { status: 'approved', twoSided: true, createNonce: 1 });
  w.chainNonce = 2; // seeding the order moved it back
  return { next, mayGoOn: () => unpaidProofOf(w.protocol)(w.operation(next)) };
}

test('two-sided: a payment proven failed lets the wallet start its next two-sided purchase, also when read again', async t => {
  const f = await failed(t, { twoSided: true }), { w, txHash } = f, { next, mayGoOn } = await nextOrder(f);
  assert.equal(mayGoOn(), false, 'a sent payment holds the wallet');
  const full = w.networkInfo;
  w.networkInfo = networkInfoWithoutHashRule();
  assert.deepEqual([(await f.cancel()).cancelled, mayGoOn()], [false, false], 'a node without the rule proves nothing');
  w.networkInfo = full;
  assert.equal((await f.cancel()).cancelled, true);
  const saved = await w.durable.get(`devnet/native-transfer/${txHash}`);
  assert.deepEqual(await w.durable.get(nativeWalletLaneKey(w.native.source.pins, saved.signedTransaction.content.from)), saved);
  assert.deepEqual(saved.closing.block, { number: saved.failure.blockNumber, hash: saved.failure.blockHash });
  assert.deepEqual([mayGoOn(), mayGoOn()], [true, true]);
  assert.equal(w.operation(next).status, 'approved');
});

test('two-sided: a failed payment with no saved intent ends only by its full proof, after the used number is saved', async t => {
  const f = await failed(t, { twoSided: true, intent: false }), { w, p, txHash, signed, cancel, laneHeld, events } = f;
  const { address } = w.wallet, key = `devnet/native-transfer/${txHash}`;
  let history = [];
  w.readNode = async (message, data) => {
    const answers = { getNetworkInfo: () => w.networkInfo, getAddressNonce: () => w.chainNonce, getTransactionHistory: () => history.slice(data.start) };
    return answers[message] && Response.json({ result: 200, response: answers[message]() });
  };
  const own = { hash: txHash, status: 'failed', content: signed.content };
  const read = (more) => w.native.source.binding({ phase: 'readback', address, hash: txHash, failedNonceFence: 1, ...more });
  const untouched = async () => assert.deepEqual([await w.durable.get(key), laneHeld(), w.operation(p).status], [undefined, true, 'payment_uncertain']);

  history = [own];
  const plain = await read();
  assert.deepEqual([plain.disposition, plain.resolved], ['pending', undefined], 'a reader that cannot save the used number ends nothing');
  await untouched();
  await assert.rejects(read({ keepUsed: async () => { throw new Error('TEST-not-saved'); } }), /TEST-not-saved/);
  await untouched();
  assert.deepEqual(events('cancel_deferred'), []);

  // Another write of this wallet at the same number: the number is used, and not proven to be used by this failure alone.
  history = [own, { hash: 'c'.repeat(64), status: 'confirmed', content: signed.content }];
  assert.equal((await cancel()).cancelled, false);
  assert.deepEqual(events('cancel_deferred').map(data => data.usedNonce), [2], 'the used number stays on record');
  await untouched();

  history = [own];
  const answer = await cancel();
  assert.deepEqual([answer.cancelled, w.operation(p).status, laneHeld()], [true, 'cancelled', false], JSON.stringify(answer.message));
  const saved = await w.durable.get(key);
  assert.deepEqual([saved.stage, saved.failure.usedByFailure, saved.failure.nonceFence], ['failed', true, 1]);
  assert.deepEqual(events('payment_failure_checked'), [{ txHash, nonceFence: 1, numberExplained: true }]);
  assert.equal(events('cancelled').length, 1);
  assert.equal(w.sends(), 0);
});

test('two-sided: any other saved form of the failed payment keeps the wallet held', async t => {
  const f = await failed(t, { twoSided: true }), { w, txHash } = f, { next } = await nextOrder(f);
  assert.equal((await f.cancel()).cancelled, true);
  const wallet = w.wallet.address, key = `devnet/native-transfer/${txHash}`, row = await w.durable.get(key);
  const { closing, failure } = row, { block, build } = closing, other = 'a'.repeat(64);
  const signed = (rows) => walletFactsSync({ entriesSync: () => rows }, { wallet, claimsKey: 'no-claims', now: w.clock }).signed;
  const read = (change) => signed([[key, { ...structuredClone(row), ...change }]]);
  const without = (value, name) => { const copy = { ...value }; delete copy[name]; return copy; };
  assert.equal(read({}), 'none', 'the exact form');
  assert.equal(read({ closing: { ...closing, stage: 'broadcast-accepted' } }), 'none', 'found while a window proof was open');
  for (const head of [block.number - 1, block.number + 1]) assert.equal(read({ closing: { ...closing, head } }), 'none', 'found after an unanswered confirmation started closing');
  for (const [why, change] of [
    ['sent but not found: the end of a window', { failure: { blockNumber: block.number, nonceFence: failure.nonceFence } }],
    ['only a used number', { failure: { blockNumber: block.number, supersededByHash: other }, closing: { ...closing, failure } }],
    ['a used number beside the failure', { closing: { ...closing, failure } }],
    ['never sent', { failure: { unsent: true } }],
    ['no build', { closing: { block } }],
    ['an unknown build', { closing: { block, build: 'unknown' } }],
    ['no closing block', { closing: { block: null } }],
    ['no closing', { closing: undefined }],
    ['another closing block number', { closing: { build, block: { ...block, number: block.number + 1 } } }],
    ['another closing block hash', { closing: { build, block: { ...block, hash: other } } }],
    ['a closing with another member', { closing: { ...closing, extra: true } }],
    ['an unreadable first head', { closing: { ...closing, head: -1 } }],
    ['a first head beside a dispatch stage', { closing: { ...closing, head: block.number, stage: 'broadcast-accepted' } }],
    ...Object.keys(failure).map(name => [`no ${name}`, { failure: without(failure, name) }]),
    ['another number', { failure: { ...failure, nonceFence: failure.nonceFence + 1 } }],
    ['another hash', { hash: other }],
    ['another transaction', { signedTransaction: { ...row.signedTransaction, hash: other } }],
    ['not failed', { stage: 'broadcast-accepted' }],
  ]) assert.notEqual(read(change), 'none', why);
  // The lane still names the payment as sent: the end was not saved on both rows.
  const sent = without(without({ ...row, stage: 'broadcast-accepted' }, 'failure'), 'closing');
  assert.equal(signed([[key, row], [nativeWalletLaneKey(w.native.source.pins, wallet), sent]]), 'present');
  assert.equal(w.operation(next).status, 'approved');
});

for (const twoSided of [true, false]) {
  const kind = twoSided ? 'two-sided' : 'one-sided';
  test(`${kind}: with the full proof one cancel frees the order and the wallet, also after a used number was read`, async t => {
    const { w, p, txHash, cancel, laneHeld, laneStage, events } = await failed(t, { twoSided });
    assert.equal(laneHeld(), twoSided, 'only a two-sided handoff holds the lane for its proof');
    const answer = await cancel();
    assert.deepEqual([answer.cancelled, w.operation(p).status], [true, 'cancelled'], JSON.stringify(answer.message));
    assert.deepEqual(events('cancelled'), [{ reason: CANCELLED_FAILED, txHash, nonceFence: 1 }], 'the reason is the constant the lane looks for');
    assert.deepEqual([laneHeld(), await laneStage()], [false, 'failed']);
    if (twoSided) {
      assert.deepEqual(events('cancel_deferred').map(data => data.usedNonce), [2], 'the used number was read and saved');
      assert.deepEqual(events('payment_failure_checked'), [{ txHash, nonceFence: 1, numberExplained: true }]);
    }
  });

  test(`${kind}: without the full proof the order and the wallet stay held, and a later full proof frees both`, async t => {
    const { w, p, cancel, laneHeld, events } = await failed(t, { twoSided });
    const full = w.networkInfo;
    // The first node cannot prove that the hash is never applied again. The second leaves the number of a failed transfer unused, so the
    // used number has another cause.
    for (const info of twoSided ? [networkInfoWithoutHashRule(), networkInfoBeforeNonceFork()] : [networkInfoWithoutHashRule()]) {
      w.networkInfo = info;
      const answer = await cancel();
      assert.deepEqual([answer.cancelled, w.operation(p).status, laneHeld()], [false, 'payment_uncertain', twoSided]);
      assert.deepEqual([events('cancelled'), events('payment_failure_checked')], [[], []]);
    }
    w.networkInfo = full;
    assert.equal((await cancel()).cancelled, true);
    assert.deepEqual([w.operation(p).status, laneHeld()], ['cancelled', false]);
  });

  test(`${kind}: a failed hash that another operation names, before or after the proof, ends nothing`, async t => {
    for (const when of ['before the proof', 'after the proof']) {
      const { w, p, txHash, cancel, laneHeld, events } = await failed(t, { twoSided });
      const other = await w.seedCommitted('TEST-other', { createNonce: 1 });
      w.chainNonce = 2; // seeding the other order moved it back
      let named = false;
      const name = () => {
        named = true;
        w.db.prepare("INSERT INTO operation_events (operation_id, seq, at, type, data) VALUES (?, 900, ?, 'TEST-named', ?)")
          .run(other.operationId, new Date(w.clock).toISOString(), JSON.stringify({ txHash }));
      };
      const { journal } = w.native, { put } = journal;
      if (when === 'before the proof') name();
      // Once the source has the full proof it keeps the cancelled transfer. The order's end reads the names again after that.
      else journal.put = async (key, value) => {
        const saved = await put.call(journal, key, value);
        if (!named && key.startsWith('devnet/cancelled-payments/')) name();
        return saved;
      };
      const answer = await cancel();
      assert.deepEqual([named, answer.cancelled, w.operation(p).status, laneHeld()], [true, false, 'payment_uncertain', twoSided], `${when}: ${answer.message}`);
      assert.deepEqual([events('cancelled'), events('payment_failure_checked')], [[], []], when);
      if (when === 'before the proof') continue;
      w.db.prepare('DELETE FROM operation_events WHERE seq = 900').run();
      const again = await cancel();
      assert.equal(again.cancelled, true, `only the name held it: ${again.message}`);
    }
  });
}
