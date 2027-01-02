import { windowDeployment } from './helpers/asked-line-deployment.mjs';
// Check the seller's wait on the qualified build and the same order's recovery on a chain with an execution window.
import assert from 'node:assert/strict';
import test from 'node:test';
import { installFactoryStandIns } from './helpers/cli-start-factory-stand-ins.mjs';

// Registered before the composition module is first imported.
installFactoryStandIns();

const { jsonResponse, ok, refuseSignedConfirmation, setPurchaseAdmission } = await import('./helpers/seller-node-wallet-world.mjs');
const { TOO_OLD, addressOf, assertDelivered, brief, callOf, refusedConfirmation, startedSeller, transactionIn } = await import('./helpers/started-seller-orders.mjs');
const { nodeBroadcastAnswer, nodeTransactionAnswer } = await import('../../../test/helpers/node-transaction-answer.mjs');

const { closeAt, evidenceSeller, FIRST_BLOCK, overAt } = await import('./helpers/evidence-replacement-world.mjs');

const ROW_TIMEOUT_MS = 240_000;
// After the last block that can execute the first payment record, and confirmed before the second payment request.
const FAILED_BLOCK = 33;
const HELD = { paymentRecords: 0, deliverables: 0 };

function operatorNotice(t) {
  const messages = [], write = process.stderr.write;
  t.mock.method(process.stderr, 'write', function capture(text, ...rest) {
    if (String(text).startsWith('Seller wallet held.')) messages.push(String(text));
    return Reflect.apply(write, this, [text, ...rest]);
  });
  return () => assert.match(messages.join('\n'), /e6af8f4 has no last block.*Keep the data directory.*hash [a-f0-9]{64}.*qualified build/);
}

// The journal, approval ledger and signer reservation on a node that can prove the signed write over.
async function deliveredAfterProof(t, fault, sends, label = 'a') {
  const seller = await evidenceSeller(t), { chain } = seller;
  let at = Date.now();
  t.mock.method(Date, 'now', () => at);
  fault(chain);
  await seller.ask();
  assert.deepEqual(seller.counts(), { signatures: 1, sends, records: 0, deliveries: 0 });
  const closing = Math.max(closeAt(FIRST_BLOCK), chain.head);
  chain.head = closing;
  await seller.ask(label);
  assert.deepEqual(seller.counts(label), { signatures: 1, sends, records: 0, deliveries: 0 });
  await seller.restart();
  chain.head = overAt(closing);
  chain.onConfirm = () => {};
  chain.onBroadcast = () => {};
  await seller.ask(label);
  if (sends === 0 && label === 'a') {
    // The order's own record was refused at its confirmation. It is replaced only once that record's saved wait has ended.
    assert.equal(seller.order(label).error.code, 'outcome_unknown');
    assert.deepEqual(seller.counts(label), { signatures: 1, sends, records: 0, deliveries: 0 });
    at += 600_000;
    await seller.ask(label);
  }
  assert.equal(await seller.ask(label), 'recorded');
  assert.deepEqual(seller.counts(label), { signatures: 2, sends: sends + 1, records: 1, deliveries: 1 });
}

// The node refuses every confirmation of the first payment record of `order`: its reference block is too old by then. Any other
// CREATE, a newly signed record of the same order included, is confirmed.
function refuseFirstRecord(r, order) {
  const { paymentRecord } = r.addresses(order);
  let first = null;
  r.answerFirst((row) => {
    const transaction = transactionIn(row, 'confirmTx');
    if (addressOf(transaction) !== paymentRecord) return undefined;
    first ??= transaction.hash;
    return transaction.hash === first ? refusedConfirmation(transaction) : undefined;
  });
}
// The node takes the first payment record of `order` and never puts it in a block. It is too old when it is confirmed again.
function dropFirstRecord(r, order) {
  const { paymentRecord } = r.addresses(order);
  let dropped = null;
  r.answerFirst((row) => {
    const sent = transactionIn(row, 'broadcastTx'), confirmed = transactionIn(row, 'confirmTx');
    if (dropped !== null && confirmed?.hash === dropped) return refusedConfirmation(confirmed);
    if (addressOf(sent) !== paymentRecord || dropped !== null) return undefined;
    dropped = sent.hash;
    return jsonResponse(nodeBroadcastAnswer(sent.hash));
  });
}
// The node takes the first payment record of `order` and records it in a block as failed; it applied nothing, and its number is unused.
function failFirstRecord(r, order) {
  const { paymentRecord } = r.addresses(order);
  let failed = null;
  r.answerFirst((row) => {
    const call = callOf(row), sent = transactionIn(row, 'broadcastTx');
    if (failed === null && addressOf(sent) === paymentRecord) { failed = structuredClone(sent); return jsonResponse(nodeBroadcastAnswer(sent.hash)); }
    if (failed === null) return undefined;
    if (call?.message === 'getTransactionStatus' && call.data?.hash === failed.hash) return jsonResponse(ok({ state: 'failed', blockNumber: FAILED_BLOCK }));
    if (call?.message === 'getTxByHash' && call.data?.hash === failed.hash) return jsonResponse(ok(nodeTransactionAnswer(failed, { blockNumber: FAILED_BLOCK, status: 'failed', attrs: { ...TOO_OLD } })));
    if (transactionIn(row, 'confirmTx')?.hash === failed.hash) return refusedConfirmation(failed);
    return undefined;
  });
}

const refuse = (chain) => { chain.onConfirm = () => 'busy'; };
const drop = (chain) => { chain.onBroadcast = () => 'dropped'; };

test('a permanently dropped payment record is replaced once after closing, restart and the full window proof', { timeout: ROW_TIMEOUT_MS }, async t => {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  const seller = await evidenceSeller(t), { chain } = seller;
  const closing = closeAt(FIRST_BLOCK), end = overAt(closing);
  let at = Date.now();
  t.mock.method(Date, 'now', () => at);
  drop(chain);
  assert.equal(await seller.ask(), 'submitted');
  const held = { signatures: 1, sends: 1, records: 0, deliveries: 0 };
  assert.deepEqual(seller.counts(), held);
  const first = chain.broadcasts[0].hash, blocks = new Set();
  let checked = 0;
  chain.onBroadcast = () => {};
  chain.reply = (message, data) => {
    if (message === 'getBlockByNumber') blocks.add(data.blockNumber);
    if (message !== 'getTransactionStatus' || data.hash !== first) return undefined;
    if (blocks.has(end)) checked++;
    return { result: 200, response: { state: 'dropped' }, extra: null, require_reply: false };
  };
  const askAt = async height => {
    chain.head = height;
    at += 25 * 60 * 60_000;
    await seller.ask();
  };
  await askAt(closing);
  assert.deepEqual((await seller.wallet.reservation()).active.signed.closed, {
    block: { number: closing, hash: chain.blockHash(closing) }, build: '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a',
  });
  assert.deepEqual(seller.counts(), held);
  await seller.restart();
  await askAt(end - 1);
  assert.deepEqual(seller.counts(), held);
  blocks.clear();
  await askAt(end);
  for (let height = FIRST_BLOCK; height <= end; height++) assert.ok(blocks.has(height), `missing block ${height}`);
  assert.ok(checked >= 2, 'the proof and the locked check both ask about the first hash');
  assert.equal(await seller.ask(), 'recorded');
  assert.deepEqual(seller.counts(), { signatures: 2, sends: 2, records: 1, deliveries: 1 });
  assert.notEqual(chain.broadcasts[1].hash, first);
  assert.deepEqual(seller.records(), [chain.broadcasts[1].hash]);
});

test('a dropped payment record still named in wallet history holds the paid order across restart', async t => {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  const seller = await evidenceSeller(t), { chain } = seller;
  const closing = closeAt(FIRST_BLOCK);
  let at = Date.now(), searches = 0;
  t.mock.method(Date, 'now', () => at);
  drop(chain);
  assert.equal(await seller.ask(), 'submitted');
  const { hash } = chain.broadcasts[0];
  chain.onBroadcast = () => {};
  chain.reply = (message, data) => {
    if (message === 'getTransactionStatus' && data.hash === hash)
      return { result: 200, response: { state: 'dropped' }, extra: null, require_reply: false };
    if (message === 'getTransactionHistory') {
      searches++;
      return { result: 200, response: [{ hash, status: 'dropped' }], extra: null, require_reply: false };
    }
  };
  chain.head = closing;
  at += 25 * 60 * 60_000;
  await seller.ask();
  assert.equal((await seller.wallet.reservation()).active.signed.closed.block.number, closing);
  chain.head = overAt(closing);
  for (let attempt = 0; attempt < 2; attempt++) {
    const before = searches;
    at += 25 * 60 * 60_000;
    await seller.ask();
    assert.ok(searches > before);
    assert.deepEqual(seller.counts(), { signatures: 1, sends: 1, records: 0, deliveries: 0 });
    assert.equal(chain.broadcasts[0].hash, hash);
    if (!attempt) await seller.restart();
  }
});

const fail = (chain) => { chain.onBroadcast = () => 'fails'; chain.failedState = 'failed'; };
const WAYS = [
  { title: 'was refused at its confirmation', fault: refuseFirstRecord, bounded: refuse, sends: 0 },
  { title: 'was accepted, never put in a block and is too old to send again', fault: dropFirstRecord, bounded: drop, sends: 1 },
  { title: 'was recorded in a block as failed', fault: failFirstRecord, bounded: fail, sends: 1 },
];
for (const { title, fault, bounded, sends } of WAYS) {
  test(`a paid order whose payment record ${title} waits for confirmation or its own proof`, { timeout: ROW_TIMEOUT_MS }, async (t) => {
    const r = await startedSeller(t), order = await r.committed();
    const checkNotice = operatorNotice(t);
    fault(r, order);
    const { paymentRecord } = r.addresses(order), first = await r.pay(order);
    assert.notEqual(first.body?.status, 'payment-evidenced', `the payment is not recorded yet: ${brief(first)}`);
    assert.equal(r.broadcasts(paymentRecord).length, sends, 'how often the record was sent');
    await r.pay(order);
    await r.restart();
    const held = await r.pay(order);
    assert.equal(held.body?.status, 'held', brief(held));
    assert.match(held.body.anchorError?.message, /e6af8f4 has no last block/);
    checkNotice();
    assert.deepEqual(r.executed(order), HELD);
    assert.equal(r.broadcasts(paymentRecord).length, sends);
    await deliveredAfterProof(t, bounded, sends);
  });
}

test('another paid order waits while the first record still needs confirmation', { timeout: ROW_TIMEOUT_MS }, async (t) => {
  const r = await startedSeller(t), stuck = await r.committed(), other = await r.committed();
  const checkNotice = operatorNotice(t);
  refuseFirstRecord(r, stuck);
  await r.pay(stuck);
  await r.restart();
  const closing = await r.pay(other);
  assert.notEqual(closing.body?.status, 'payment-evidenced', `closing the stuck record alone frees nothing: ${brief(closing)}`);
  const held = await r.pay(other);
  assert.equal(held.body?.status, 'held', brief(held));
  assert.equal(held.body.anchorError?.code, 'signer_lane_busy');
  checkNotice();
  assert.deepEqual(r.executed(stuck), HELD);
  assert.deepEqual(r.executed(other), HELD);
  await deliveredAfterProof(t, refuse, 0, 'b');
});

test('on a build without a last block the seller confirms the unsent record after restart and delivers both orders once', { timeout: ROW_TIMEOUT_MS }, async (t) => {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  const seller = await evidenceSeller(t), { chain } = seller;
  let at = Date.now();
  t.mock.method(Date, 'now', () => at);
  chain.rule = 'old';
  chain.onConfirm = () => 'busy';
  await seller.ask();
  const first = (await seller.wallet.reservation()).active.signed;
  assert.deepEqual(seller.counts(), { signatures: 1, sends: 0, records: 0, deliveries: 0 });
  await seller.restart();
  chain.head = overAt(closeAt(FIRST_BLOCK));
  await seller.ask('b');
  assert.equal(seller.order('b').error.code, 'signer_lane_busy');
  assert.equal((await seller.wallet.reservation()).active.signed.closed, undefined);
  chain.onConfirm = () => {};
  at += 600_000;
  await seller.ask();
  assert.equal(await seller.ask(), 'recorded');
  assert.deepEqual(seller.records(), [first.txHash]);
  assert.deepEqual(seller.counts(), { signatures: 1, sends: 1, records: 1, deliveries: 1 });
  await seller.ask('b');
  assert.equal(await seller.ask('b'), 'recorded');
  assert.deepEqual(seller.counts('b'), { signatures: 2, sends: 2, records: 1, deliveries: 1 });
});

test('the first late confirmation consumes the unsent mark before dispatch, also across restart', async (t) => {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  const seller = await evidenceSeller(t), { chain } = seller;
  let at = Date.now();
  t.mock.method(Date, 'now', () => at);
  chain.rule = 'old';
  chain.onConfirm = () => 'busy';
  await seller.ask();
  const first = (await seller.wallet.reservation()).active.signed;
  chain.head = overAt(closeAt(FIRST_BLOCK));
  chain.onConfirm = () => {};
  at += 600_000;
  chain.onBroadcast = () => 'dropped';
  await seller.ask();
  assert.deepEqual(chain.broadcasts, [JSON.parse(first.projectionText)]);
  await seller.restart();
  await seller.ask();
  await seller.ask('b');
  assert.equal(seller.order('b').error.code, 'signer_lane_busy');
  assert.deepEqual(seller.counts(), { signatures: 1, sends: 1, records: 0, deliveries: 0 });
});

const ONCE = { paymentRecords: 1, deliverables: 1 };
for (const { title, fault, sends } of WAYS) {
  test(`a paid order whose payment record ${title} is delivered at a later request`, { timeout: ROW_TIMEOUT_MS }, async (t) => {
    const r = await startedSeller(t, { deployment: windowDeployment(t) }), order = await r.committed();
    fault(r, order);
    const { paymentRecord } = r.addresses(order), first = await r.pay(order);
    assert.notEqual(first.body?.status, 'payment-evidenced', `the payment is not recorded yet: ${brief(first)}`);
    assert.equal(r.broadcasts(paymentRecord).length, sends, 'how often the record was sent');
    await r.pay(order);
    await r.restart();
    if (sends === 0) {
      // A record refused at its confirmation is replaced only once its saved wait has ended.
      const held = await r.pay(order);
      assert.equal(held.body?.status, 'held', brief(held));
      assert.deepEqual([r.executed(order), r.broadcasts(paymentRecord).length], [HELD, sends]);
      await r.later(600_000);
    }
    assertDelivered(await r.pay(order), 'after a restart');
    assert.deepEqual(r.executed(order), ONCE, 'what the chain executed for the order');
  });
}

test('an order whose payment record was refused at its confirmation does not keep the seller from delivering another paid order', { timeout: ROW_TIMEOUT_MS }, async (t) => {
  const r = await startedSeller(t, { deployment: windowDeployment(t) }), stuck = await r.committed(), other = await r.committed();
  refuseFirstRecord(r, stuck);
  await r.pay(stuck);
  await r.restart();
  const closing = await r.pay(other);
  assert.notEqual(closing.body?.status, 'payment-evidenced', `closing the stuck record alone frees nothing: ${brief(closing)}`);
  assertDelivered(await r.pay(other), 'the other order once the margin after closing has passed');
  assert.deepEqual(r.executed(other), ONCE, 'what the chain executed for the other order');
});

const { deliverableAddress } = await import('../src/dacs/purchase-protocol.mjs');
const { journalRows } = await import('./helpers/wallet-journal-room-world.mjs');

// The first confirmation fails. The next one succeeds, but the node accepts the write into its pool and loses it.
// Keep asking about the original payment over HTTP. Neither the seller nor the buyer receives a resume instruction.
for (const kind of ['Deliverable', 'payment evidence']) for (const restart of [false, true]) {
  test(`a paid order loses the first send of its ${kind} after refusal, ${restart ? 'with' : 'without'} restart`, { timeout: ROW_TIMEOUT_MS }, async (t) => {
    const signed = [], confirms = [];
    const r = await startedSeller(t, { deployment: windowDeployment(t), onSigned: (tx) => signed.push(tx) });
    const order = await r.committed(), delivery = deliverableAddress(order), { paymentRecord } = r.addresses(order);
    // The fixture Listing uses another connection. Its two Vet writes and commitment
    // needed manual approval before this payment. Recovery must ask for none.
    const beforePayment = r.asks;
    assert.equal(beforePayment, 3);
    const address = kind === 'Deliverable' ? delivery : paymentRecord;
    const signatures = () => signed.filter(tx => addressOf(tx) === address);
    const sends = () => r.broadcasts(address);
    const held = { paymentRecords: Number(address === delivery), deliverables: 0 };
    let lost, endWait = false, missing = null, blocked = false;
    r.answerFirst(row => {
      const confirm = transactionIn(row, 'confirmTx'), sent = transactionIn(row, 'broadcastTx'), call = callOf(row);
      if (addressOf(confirm) === address && confirms.push(confirm) === 1) {
        return refuseSignedConfirmation(confirm);
      }
      if (!lost && addressOf(sent) === address) {
        lost = sent;
        endWait = true;
        return jsonResponse(nodeBroadcastAnswer(sent.hash));
      }
      // As lost-write-node.mjs does: fail the first status read after the accepted broadcast so the
      // transport's 120 s real-time inclusion poll ends at once instead of stalling the test.
      if (endWait && call?.message === 'getTransactionStatus' && call.data?.hash === lost.hash) {
        endWait = false;
        return jsonResponse({ result: 503, response: 'TEST-unavailable', require_reply: false, extra: null });
      }
      if (call?.message === 'getBlockByNumber' && call.data.blockNumber === missing) {
        blocked = true;
        return jsonResponse(ok(null));
      }
      return undefined;
    });
    const askHeld = async blocks => {
      const answer = await r.pay(order, blocks);
      if (answer.status === 503) assert.equal(address, delivery, brief(answer));
      else assert.equal(answer.body?.delivery?.status ?? answer.body?.status, 'held', brief(answer));
      assert.deepEqual(r.executed(order), held);
      assert.equal(signatures().length, 1);
      assert.equal(r.payments, 1);
    };
    await askHeld(100);
    assert.deepEqual([confirms.length, sends().length], [1, 0]);
    await r.later(600_000);
    await askHeld(0);
    assert.deepEqual(sends(), [confirms[0]]);
    assert.deepEqual(confirms, [lost, lost]);
    const { native } = journalRows(r.dataDirectory);
    if (address === delivery) assert.ok(native.some(({ value }) => value.hash === lost.hash && value.storageWriteReopened));
    else assert.ok(native.some(({ value }) => value.active?.finalDispatch === lost.hash));
    if (restart) await r.restart();

    const close = closeAt(lost.content.reference_block), over = overAt(close);
    await r.later(1_200_000);
    await askHeld(0);
    await askHeld(close - 101);
    await askHeld(over - close - 1);
    // Even at the proof height one missing block keeps this exact write open.
    missing = close + 2;
    await askHeld(1);
    assert.equal(blocked, true);
    assert.deepEqual(sends(), [lost]);
    missing = null;
    await r.later(600_000);
    const delivered = await r.pay(order, 0);
    assertDelivered(delivered, 'the complete proof');
    const again = await r.pay(order, 0);
    assertDelivered(again, 'a repeated claim');
    assert.deepEqual(again.body.delivery, delivered.body.delivery);
    assert.deepEqual([r.payments, r.asks - beforePayment, r.executed(order)], [1, 0, ONCE]);
    assert.deepEqual([signatures().length, sends().length], [2, 2]);
    assert.equal(sends()[0].hash, lost.hash);
    assert.notEqual(sends()[1].hash, lost.hash);
    assert.equal(r.broadcasts(address === delivery ? paymentRecord : delivery).length, 1);
  });
}
