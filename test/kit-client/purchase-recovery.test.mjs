import { withTransaction } from '../../packages/dacs-client/src/dacs/transfer-record.mjs';
// The buyer's payment recovery through the public protocolRecheck, over rows the product's own writers leave: a native
// purchase taken through the real approval, handoff and one-time wallet guard, the rows the native transport keeps when the
// wallet sends, and the portal's reports. Only the node, the seller endpoint and the listing and commitment readbacks are
// stand-ins (retained-native-lane-world.mjs). No seller port, host or completed buyer world is opened.
import test from 'node:test';
import assert from 'node:assert/strict';
import '../../packages/dacs-client/test/helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from '../../packages/dacs-client/test/helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld, transferContent, NOW } = await import('../../packages/dacs-client/test/helpers/retained-native-lane-world.mjs');
const { findIssuedNativeTransfer } = await import('../../packages/dacs-client/src/devnet-demo/issued-readback.mjs');
const { nativeWalletLaneKey } = await import('../../packages/dacs-client/src/wallet/devnet-native-transport.mjs');
const { createEffectHistory } = await import('../../packages/dacs-client/src/wallet/effect-history.mjs');
const { sha256Hex } = await import('@kynesyslabs/dacs');

const A = 'a1'.repeat(32), B = 'b2'.repeat(32), LATER = { timestamp: NOW + 1 }, OTHER_PAYER = `0x${'c3'.repeat(32)}`;
const code = (expected) => (error) => error?.code === expected;
const uncertain = code('payment_recovery_uncertain');
const ofType = (w, p, type) => w.history(p).filter((event) => event.type === type);
const guardEvents = (w, p) => ofType(w, p, 'protocol_native_wallet_guard_issued').length;
const laneRefusal = (w, p) => w.service.nativePaymentLane({ operationId: p.operationId, token: p.token, key: p.key });
const noReceipt = (w, p) => {
  const view = w.protocolStatus(p);
  assert.equal(Object.hasOwn(view, 'payment'), false);
  assert.equal(Object.hasOwn(view, 'paymentRecovery'), false);
};
const withReceipts = (w, p) => { const { payment, paymentRecovery } = w.protocolStatus(p); return { payment, paymentRecovery }; };

async function issued(t, key, options) {
  const w = await retainedLaneWorld(t, standIns, options);
  return { w, p: await w.issue(key) };
}

// A purchase whose wallet sent A and answered with an error that names it; the node holds A pending.
async function walletErrorPurchase(t, key) {
  const { w, p } = await issued(t, key);
  const payment = w.signedTransfer(p), { hash: A } = payment;
  await w.sendRecorded(p, payment);
  w.node.set(p, { ...payment, mode: 'pending' });
  const handedOff = w.history(p).length;
  await w.reportWalletError(p, A);
  return { w, p, handedOff, payment };
}

// A purchase whose wallet sent A and the portal reported it while the node held it pending.
async function reportedPurchase(t, key) {
  const { w, p } = await issued(t, key);
  const payment = w.signedTransfer(p), { hash: A } = payment;
  await w.sendRecorded(p, payment);
  w.node.set(p, { ...payment, mode: 'pending' });
  await w.reportPortal(p, A);
  return { w, p, payment };
}

const laneKeyOf = (w) => nativeWalletLaneKey(w.native.source.pins, w.wallet.address);
const intentKeyOf = (hash) => `devnet/native-transfer/${hash}`;
const cancel = (w, p) => w.service.cancel({ accountId: w.accountId, operationId: p.operationId });
const CONFIRMED = [['p1', 'signed'], ['p1', 'confirm-started'], ['p1', 'confirm-acknowledged']];
const WITHHELD = [['p2', 'signed'], ['p2', 'dispatch-started'], ['p2', 'dispatch-withheld']];

const recordPasses = (w, p, transaction, passes) => w.recordPasses(transaction, passes, { operationId: p.operationId });

// What the transport leaves when the last check refuses the purchase's broadcast of A: both rows finished as withheld, and a
// dispatch history whose one dispatch pass was withheld. The node does not know A. `passes` replaces that history. Returns the
// row as the send `started` it and as the refusal `finished` it.
async function withholdPayment(w, p, { payment = { hash: A }, passes = [...CONFIRMED, ...WITHHELD] } = {}) {
  const started = await w.sendRecorded(p, { stage: 'broadcast-started', ...payment });
  const finished = { ...started, stage: 'failed', failure: { withheld: true } };
  await w.durable.put(intentKeyOf(payment.hash), finished);
  await w.durable.put(laneKeyOf(w), finished);
  await recordPasses(w, p, finished.signedTransaction, passes);
  w.node.set(p, { ...payment, mode: 'not-found' });
  return { started, finished };
}

// The node's included observation and canonical body of A for the purchase's tuple, with the members `change` names replaced.
function cannedAnswer(w, p, change = {}) {
  const { from, target, amountOs, expectedNonce, reportedTxHash: A } = w.coordinates.get(p.operationId);
  const observed = { payer: from, payee: target, amountOs, ...change.observation };
  const content = { ...transferContent({ from: observed.payer, target: observed.payee, amountOs: observed.amountOs, expectedNonce }), ...change.content };
  const body = { hash: A, status: 'confirmed', blockNumber: 7, content, ...change.body };
  const observation = { status: 'included', execution: 'executed', nonce: body.content.nonce, txHash: A,
    blockNumber: 7, sourceDisposition: 'included', ...observed };
  return { observation: withTransaction(observation, body), body };
}

// What the wallet's process leaves when it stops right after it signed A: a history of one signed pass, and no row. The node does
// not know A.
async function signPayment(w, p) {
  await recordPasses(w, p, { hash: A, content: transferContent(w.coordinates.get(p.operationId)) }, CONFIRMED.slice(0, 1));
  w.node.set(p, { hash: A, mode: 'not-found' });
}

test('a wallet error that carries a hash keeps the portal-wallet-error source and shows no receipt, resend or second guard until bound readback proves it', async (t) => {
  const { w, p, handedOff, payment: { hash: A } } = await walletErrorPurchase(t, 'TEST-wallet-error');
  const approvals = w.table('approvals'), challenges = w.table('challenges');
  const added = w.history(p).slice(handedOff);
  assert.deepEqual(added.map((event) => event.type), ['wallet_error', 'payment_uncertain', 'broadcast_reported']);
  assert.deepEqual(added[2].data, { txHash: A, source: 'portal-wallet-error' });
  assert.equal(w.operation(p).status, 'broadcast_reported');
  noReceipt(w, p);
  await assert.rejects(laneRefusal(w, p), code('native_payment_lane_held'));
  assert.equal(w.sends(), 0);
  assert.equal(guardEvents(w, p), 1);
  assert.equal(w.table('approvals'), approvals);
  assert.equal(w.table('challenges'), challenges);
});

test('once bound readback proves the hash of a wallet error both receipts name it with the portal-wallet-error source', async (t) => {
  const { w, p, payment } = await walletErrorPurchase(t, 'TEST-wallet-error-proved');
  const { hash: A } = payment;
  w.node.set(p, payment);
  const { operation, verification } = await w.recheck(p);
  assert.equal(verification.outcome, 'verified');
  assert.equal(operation.status, 'settled_verified');
  assert.deepEqual(ofType(w, p, 'broadcast_reported').map((event) => event.data), [{ txHash: A, source: 'portal-wallet-error' }]);
  assert.deepEqual(withReceipts(w, p), w.receiptsFor(p, A, 'portal-wallet-error'));
});

test('a readback that does not find the hash of a wallet error keeps both receipts withheld and a resend refused', async (t) => {
  const { w, p, payment } = await walletErrorPurchase(t, 'TEST-wallet-error-unfound');
  w.node.set(p, { ...payment, mode: 'not-found' });
  const events = w.history(p).length;
  const { operation, verification } = await w.recheck(p);
  assert.equal(verification.outcome, 'awaiting_inclusion');
  assert.equal(operation.status, 'broadcast_reported');
  const coords = w.coordinates.get(p.operationId);
  assert.equal(coords.observation.txHash, payment.hash);
  assert.equal(coords.verifiedAt, null);
  assert.equal(w.history(p).length, events);
  noReceipt(w, p);
  await assert.rejects(laneRefusal(w, p), code('native_payment_lane_held'));
  assert.equal(w.sends(), 0);
});

test('recovery reads the journal and the node only and makes no signature, confirmation, broadcast, approval or guard call', async (t) => {
  const { w, p } = await issued(t, 'TEST-read-only-recovery');
  const payment = w.signedTransfer(p), { hash: A } = payment;
  await w.sendRecorded(p, payment);
  w.node.set(p, payment);
  const approvals = w.table('approvals'), challenges = w.table('challenges'), writes = w.native.writes.length;
  const { operation } = await w.recheck(p);
  assert.equal(operation.status, 'settled_verified');
  assert.equal(w.sends(), 0);
  const nativeWrites = w.native.writes.slice(writes);
  assert.deepEqual(nativeWrites.filter((key) => key.startsWith('devnet/native-transfer/') && key !== `devnet/native-transfer/${A}`), []);
  assert.deepEqual(nativeWrites.filter((key) => key.startsWith('devnet/transfer-claims/')), []);
  assert.equal(w.table('approvals'), approvals);
  assert.equal(w.table('challenges'), challenges);
  assert.equal(guardEvents(w, p), 1);
  await assert.rejects(laneRefusal(w, p), code('native_payment_lane_held'));
});

test('recovery verifies the original payer nonce amount and bound source before reporting payment', async (t) => {
  const pending = await reportedPurchase(t, 'TEST-tuple-pending');
  const approvals = pending.w.table('approvals');
  assert.equal((await pending.w.recheck(pending.p)).verification.outcome, 'awaiting_inclusion');
  assert.equal(pending.w.operation(pending.p).status, 'broadcast_reported');
  noReceipt(pending.w, pending.p);
  const legs = [
    ['included-only', { body: { status: 'pending' } }, 'awaiting_inclusion', 'broadcast_reported'],
    ['wrong payer', { observation: { payer: OTHER_PAYER }, content: { from: OTHER_PAYER, from_ed25519_address: OTHER_PAYER } }, 'pointer_rejected', 'payment_uncertain'],
    ['wrong nonce', { content: { nonce: pending.p.expectedNonce + 1 } }, 'pointer_rejected', 'payment_uncertain'],
    ['wrong amount', { observation: { amountOs: '2500000001' } }, ['mismatch', 'mismatch_unproven'], null],
  ];
  for (const [name, change, outcomes, status] of legs) {
    const { w, p, payment: { hash: A } } = await reportedPurchase(t, `TEST-tuple-${name}`);
    w.node.answer(A, cannedAnswer(w, p, change));
    const { operation, verification } = await w.recheck(p);
    assert.ok([outcomes].flat().includes(verification.outcome), `${name}: ${verification.outcome}`);
    if (status) assert.equal(operation.status, status, name);
    assert.notEqual(w.operation(p).status, 'settled_verified', name);
    if (verification.outcome === 'pointer_rejected') assert.equal(w.coordinates.get(p.operationId).reportedTxHash, null, name);
    noReceipt(w, p);
    assert.equal(w.sends(), 0, name);
  }
  pending.w.node.set(pending.p, pending.payment);
  assert.equal((await pending.w.recheck(pending.p)).verification.outcome, 'verified');
  assert.equal(ofType(pending.w, pending.p, 'broadcast_reported').length, 1);
  assert.equal(pending.w.table('approvals'), approvals);
  assert.equal(pending.w.sends(), 0);
});

test('competing recovery pointers keep the first attached hash', async (t) => {
  // The same hash: two rechecks at once on two services over the same stores.
  const same = await issued(t, 'TEST-competing-same');
  const payment = same.w.signedTransfer(same.p), { hash: A } = payment;
  await same.w.sendRecorded(same.p, payment);
  same.w.node.set(same.p, payment);
  await Promise.all([same.w.recheck(same.p), same.w.recheck(same.p, same.w.compose().service)]);
  assert.deepEqual(ofType(same.w, same.p, 'broadcast_reported').map((event) => event.data), [{ txHash: A, source: 'retained-native-journal' }]);
  assert.equal(same.w.coordinates.get(same.p.operationId).reportedTxHash, A);
  assert.equal(same.w.operation(same.p).status, 'settled_verified');
  assert.equal(same.w.sends(), 0);
  // A report of B takes the pointer after the lookup found A and before A attaches.
  for (const mode of ['pending', 'executed']) {
    const { w, p } = await issued(t, `TEST-competing-${mode}`), { hash: A } = w.signedTransfer(p), { hash: B, content } = w.signedTransfer(p, LATER);
    await w.sendRecorded(p, { hash: A });
    const journalRows = async () => (await w.durable.entries()).filter(([key]) => key === `devnet/native-transfer/${A}` || key === nativeWalletLaneKey(w.native.source.pins, w.wallet.address));
    const rowsOfA = await journalRows();
    w.node.set(p, { hash: B, content, mode: 'pending' });
    const entries = w.counters.entries;
    const hold = w.holdEntries();
    const recheck = w.recheck(p);
    await Promise.race([hold.reached, recheck.then(() => assert.fail('the recheck finished without reading the journal'))]);
    assert.equal(w.counters.entries, entries + 1, mode);
    assert.equal(w.coordinates.get(p.operationId).reportedTxHash, null, mode);
    assert.equal(w.operation(p).status, 'payment_handoff', mode);
    await w.reportPortal(p, B);
    if (mode === 'executed') w.node.set(p, { hash: B, content, mode: 'executed' });
    hold.release();
    const { verification } = await recheck;
    assert.equal(verification.txHash, B, mode);
    if (mode === 'pending') {
      assert.equal(verification.outcome, 'awaiting_inclusion');
      assert.equal(w.operation(p).status, 'broadcast_reported');
      noReceipt(w, p);
    } else {
      assert.equal(verification.outcome, 'verified');
      assert.equal(w.operation(p).status, 'settled_verified');
      assert.deepEqual(withReceipts(w, p), w.receiptsFor(p, B, 'portal'));
    }
    const coords = w.coordinates.get(p.operationId);
    assert.equal(coords.reportedTxHash, B, mode);
    assert.equal(coords.observation.txHash, B, mode);
    assert.deepEqual(ofType(w, p, 'broadcast_reported').map((event) => event.data), [{ txHash: B, source: 'portal' }], mode);
    assert.deepEqual(w.history(p).filter((event) => event.data?.txHash === A || ['reported_hash_replaced', 'pointer_rejected'].includes(event.type)), [], mode);
    // Recovery writes nothing for A, also once B is verified at A's nonce: only A's own blocks end A.
    assert.deepEqual(await journalRows(), rowsOfA, mode);
    assert.equal(w.sends(), 0, mode);
  }
});

test('corrupt duplicate or missing journal evidence refuses recovery without a send', async (t) => {
  const historyRecord = async (w, p, bytes) => {
    const lane = nativeWalletLaneKey(w.native.source.pins, w.wallet.address);
    await createEffectHistory({ journal: w.durable }).append({ lane, artifactHash: sha256Hex(bytes), passId: 'TEST-pass', state: 'signed', bytes, operationId: p.operationId, pinVersion: w.native.source.pins.pinVersion });
  };
  const transferBytes = (w, p) => Buffer.from(JSON.stringify({ hash: A, content: transferContent(w.coordinates.get(p.operationId)) })).toString('base64');
  const legs = [
    ['conflicting copies', async (w, p) => { await w.sendRecorded(p, { hash: A }); await w.sendRecorded(p, { hash: B }); }],
    ['lane row only', (w, p) => w.sendRecorded(p, { hash: A, laneOnly: true })],
    ['signed history only, of a transfer the node includes', (w, p) => historyRecord(w, p, transferBytes(w, p))],
    ['malformed signed history', (w, p) => historyRecord(w, p, 'TEST-not-a-transaction')],
    ...['{}', 'null', '{"content":null}', '{"content":"x"}', '{"content":[]}', '[]'].map((json) => [`signed history of valid JSON ${json}`, (w, p) => historyRecord(w, p, Buffer.from(json).toString('base64'))]),
    ['intent row with no transaction content', (w) => w.durable.put(`devnet/native-transfer/${A}`, { stage: 'broadcast-accepted', hash: A, signedTransaction: { hash: A, content: null } })],
    ['intent row with an array as transaction content', (w) => w.durable.put(`devnet/native-transfer/${A}`, { stage: 'broadcast-accepted', hash: A, signedTransaction: { hash: A, content: [] } })],
    ['payer lane row with an array as transaction content', (w) => w.durable.put(nativeWalletLaneKey(w.native.source.pins, w.wallet.address), { stage: 'broadcast-accepted', hash: A, signedTransaction: { hash: A, content: [] } })],
    ['payer lane row with no transaction content', (w) => w.durable.put(nativeWalletLaneKey(w.native.source.pins, w.wallet.address), { stage: 'broadcast-accepted', hash: A, signedTransaction: { hash: A } })],
    ['other pin version', async (w, p) => {
      const row = await w.sendRecorded(p, { hash: A });
      const retired = { ...row, networkBinding: { ...row.networkBinding, pinVersion: 'TEST-retired-pin' } };
      await w.durable.put(nativeWalletLaneKey(w.native.source.pins, w.wallet.address), retired);
      await w.durable.put(`devnet/native-transfer/${A}`, retired);
    }],
    ['failed journal read', (w) => w.failEntries()],
    ['live claim', async (w, p) => {
      await w.claimRow(p);
      const { from, payload } = w.coordinates.get(p.operationId);
      assert.equal(await w.native.source.nativeTransferClaimed(from, payload), 'signature-lease');
    }],
    ['closed source', (w) => w.native.source.close()],
  ];
  for (const [name, seed] of legs) {
    const { w, p } = await issued(t, `TEST-evidence-${name}`);
    await seed(w, p);
    const rows = w.rows();
    const error = await w.recheck(p).then(() => null, (refusal) => refusal);
    assert.ok(uncertain(error), `${name}: ${error?.code} ${error?.message}`);
    if (name === 'failed journal read') assert.equal(error.cause?.message, 'TEST-entries-failed');
    if (name === 'closed source') assert.equal(error.cause?.code, 'transport_closed');
    assert.equal(w.rows(), rows, name);
    assert.equal(w.sends(), 0, name);
  }
  // A malformed record on another payer's lane is not this payer's evidence.
  const { w, p } = await issued(t, 'TEST-evidence-other-lane');
  const otherLane = nativeWalletLaneKey(w.native.source.pins, OTHER_PAYER);
  await createEffectHistory({ journal: w.durable }).append({ lane: otherLane, artifactHash: B, passId: 'TEST-pass', state: 'signed', bytes: 'TEST-not-a-transaction' });
  assert.equal((await w.recheck(p)).verification.outcome, 'no_transaction_reported');
  // A claim stage answer, reachable only by a direct call: every answer but null is uncertain.
  for (const answer of ['broadcast-accepted', 'broadcast-started']) {
    const sourceCapability = { pins: w.native.source.pins, journal: w.durable, rpc() {}, nativeTransferClaimed: async () => answer };
    await assert.rejects(findIssuedNativeTransfer({ sourceCapability, operation: w.operation(p), coordinates: w.coordinates.get(p.operationId), events: w.history(p) }), uncertain, answer);
  }
});

test('a later higher-nonce transfer on the payer lane and a journal of over two thousand entries do not stop recovery of the original hash', async (t) => {
  const { w, p } = await issued(t, 'TEST-later-transfer');
  const payment = w.signedTransfer(p), { hash: A } = payment;
  await w.sendRecorded(p, payment);
  w.node.set(p, payment);
  await w.sendRecorded(p, { hash: B, nonce: p.expectedNonce + 1 });
  for (let index = 0; index < 2100; index++) await w.durable.put(`TEST-unrelated/${index}`, { index });
  assert.ok((await w.durable.entries()).length > 2100);
  const { operation } = await w.recheck(p);
  assert.equal(operation.status, 'settled_verified');
  assert.equal(w.coordinates.get(p.operationId).reportedTxHash, A);
  assert.deepEqual(ofType(w, p, 'broadcast_reported').map((event) => event.data), [{ txHash: A, source: 'retained-native-journal' }]);
  assert.deepEqual(w.history(p).filter((event) => event.data?.txHash === B), []);
  assert.equal(w.sends(), 0);
});

test('a recheck with no issued transfer and no saved hash leaves the row unchanged and sends nothing', async (t) => {
  const { w, p } = await issued(t, 'TEST-nothing-issued');
  const lane = nativeWalletLaneKey(w.native.source.pins, w.wallet.address);
  const keys = (await w.durable.entries()).map(([key]) => key);
  assert.deepEqual(keys.filter((key) => key.startsWith('devnet/transfer-claims/') || key.startsWith('devnet/native-transfer/') || key === lane), []);
  const rows = w.rows();
  const { verification } = await w.recheck(p);
  assert.equal(verification.outcome, 'no_transaction_reported');
  assert.equal(w.rows(), rows);
  assert.equal(w.sends(), 0);
  // Only a null claim answer reaches none.
  for (const answer of [false, '']) {
    const sourceCapability = { pins: w.native.source.pins, journal: w.durable, rpc() {}, nativeTransferClaimed: async () => answer };
    await assert.rejects(findIssuedNativeTransfer({ sourceCapability, operation: w.operation(p), coordinates: w.coordinates.get(p.operationId), events: w.history(p) }), uncertain, String(answer));
  }
});

test('a stopped host refuses the recovery recheck before any journal read', async (t) => {
  const { w, p } = await issued(t, 'TEST-stopped');
  const tables = ['write_coordinates', 'approvals', 'challenges'].map(w.table);
  const { entries, journalGets } = w.counters, calls = w.native.calls.length;
  w.stop = true;
  await assert.rejects(w.recheck(p), code('writes_stopped'));
  assert.deepEqual([w.counters.entries, w.counters.journalGets, w.native.calls.length], [entries, journalGets, calls]);
  assert.deepEqual(['write_coordinates', 'approvals', 'challenges'].map(w.table), tables);
  assert.ok(w.operation(p).state.protocol.sellerSuspension);
  assert.equal(ofType(w, p, 'seller_suspended').length, 1);
});

test('a host stop that lands after the recheck began suspends the purchase once and reads no journal', async (t) => {
  const { w, p } = await issued(t, 'TEST-stop-during-recheck');
  await w.sendRecorded(p, { hash: A });
  const coordinates = w.table('write_coordinates'), { entries, buyerAccess } = w.counters;
  Object.defineProperty(w, 'stop', { get: () => w.counters.buyerAccess > buyerAccess });
  await assert.rejects(w.recheck(p), code('writes_stopped'));
  assert.ok(w.counters.buyerAccess > buyerAccess);
  assert.equal(w.counters.entries, entries);
  assert.equal(w.table('write_coordinates'), coordinates);
  assert.ok(w.operation(p).state.protocol.sellerSuspension);
  assert.equal(ofType(w, p, 'seller_suspended').length, 1);
  assert.deepEqual(ofType(w, p, 'broadcast_reported'), []);
  assert.equal(w.sends(), 0);
});

test('a hash whose pointer the readback rejected is not attached again by recovery and nothing is written', async (t) => {
  const { w, p, payment: { hash: A } } = await reportedPurchase(t, 'TEST-rejected-pointer');
  w.node.answer(A, cannedAnswer(w, p, { observation: { payer: OTHER_PAYER }, content: { from: OTHER_PAYER, from_ed25519_address: OTHER_PAYER } }));
  const first = await w.recheck(p);
  assert.equal(first.verification.outcome, 'pointer_rejected');
  assert.deepEqual(ofType(w, p, 'pointer_rejected').map((event) => event.data.txHash), [A]);
  assert.equal(w.coordinates.get(p.operationId).reportedTxHash, null);
  assert.equal(w.operation(p).status, 'payment_uncertain');
  const history = JSON.stringify(w.history(p));
  await assert.rejects(w.recheck(p), uncertain);
  assert.equal(JSON.stringify(w.history(p)), history);
  assert.equal(ofType(w, p, 'broadcast_reported').length, 1);
  assert.equal(w.coordinates.get(p.operationId).reportedTxHash, null);
  assert.equal(w.operation(p).status, 'payment_uncertain');
  assert.equal(w.sends(), 0);
});

for (const restarts of [false, true]) {
  test(`a payment withheld before its send is found by a recheck, blocks the next purchase and settles once it lands, restarts between the steps: ${restarts}`, async (t) => {
    const { w, p } = await issued(t, 'TEST-withheld', { fileBacked: true });
    const step = async () => { if (restarts) await w.restart(); };
    const payment = w.signedTransfer(p), { hash: A } = payment;
    await withholdPayment(w, p, { payment });
    await step();
    const journal = await w.durable.entries();
    for (let repeat = 0; repeat < 2; repeat++) {
      const { operation, verification } = await w.recheck(p);
      assert.deepEqual([operation.status, verification.outcome, verification.txHash], ['broadcast_reported', 'awaiting_inclusion', A]);
    }
    assert.deepEqual((await w.durable.entries()).filter(([key]) => key.startsWith('devnet/native-')), journal.filter(([key]) => key.startsWith('devnet/native-')));
    await step();
    await assert.rejects(w.handOff('TEST-withheld-too-early', { createNonce: p.createNonce }), code('unresolved_payment'));
    const { from, payload } = w.coordinates.get(p.operationId);
    await assert.rejects(cancel(w, p), code('invalid_state'));
    assert.equal(await w.native.source.nativeTransferCancelled(from, payload), false);
    await step();
    // The node was asked to confirm the withheld bytes, so it can still include them.
    w.node.set(p, payment);
    assert.equal((await w.recheck(p)).operation.status, 'settled_verified');
    const next = await w.issue('TEST-withheld-next', { createNonce: p.expectedNonce }, p);
    assert.equal(w.operation(next).status, 'payment_handoff');
    assert.equal(w.sends(), 0);
  });
}

test('a payment withheld once and sent later is found by the recheck at every stage of that send and is never cancelled', async (t) => {
  const resend = [['p3', 'signed'], ['p3', 'dispatch-started']];
  const legs = [
    ['started', 'broadcast-started', resend, 'pending'],
    ['accepted', 'broadcast-accepted', [...resend, ['p3', 'dispatch-acknowledged']], 'pending'],
    ['unknown', 'broadcast-started', [...resend, ['p3', 'dispatch-unknown']], 'not-found'],
  ];
  for (const [name, stage, passes, mode] of legs) {
    const { w, p } = await issued(t, `TEST-resent-${name}`, { fileBacked: true });
    const payment = w.signedTransfer(p);
    const { finished } = await withholdPayment(w, p, { payment });
    assert.equal((await w.recheck(p)).verification.outcome, 'awaiting_inclusion', name);
    await w.sendRecorded(p, { ...payment, stage });
    await recordPasses(w, p, finished.signedTransaction, passes);
    w.node.set(p, { ...payment, mode });
    await w.restart();
    const { operation, verification } = await w.recheck(p);
    assert.deepEqual([operation.status, verification.outcome], ['broadcast_reported', 'awaiting_inclusion'], name);
    await assert.rejects(cancel(w, p), code('invalid_state'), name);
    await assert.rejects(w.handOff(`TEST-resent-next-${name}`, { createNonce: p.createNonce }), code('unresolved_payment'), name);
    w.node.set(p, payment);
    assert.equal((await w.recheck(p)).verification.outcome, 'verified', name);
    assert.equal(w.sends(), 0, name);
  }
});

const put = (w, key, row) => w.durable.put(key, row);
const putBoth = async (w, row) => { await put(w, intentKeyOf(A), row); await put(w, laneKeyOf(w), row); };
for (const [name, seed] of [
  ['only the intent row withheld', async (w, p) => { const { started } = await withholdPayment(w, p); await put(w, laneKeyOf(w), started); }],
  ['only the lane row withheld', async (w, p) => { const { started } = await withholdPayment(w, p); await put(w, intentKeyOf(A), started); }],
  ['a lane row that names a later transfer', async (w, p) => { await withholdPayment(w, p); await w.sendRecorded(p, { hash: B, nonce: p.expectedNonce + 1 }); }],
  ['rows that failed for another reason', async (w, p) => { const { finished } = await withholdPayment(w, p); await putBoth(w, { ...finished, failure: { blockNumber: 7, nonceFence: p.expectedNonce - 1 } }); }],
  ['rows that hold a receipt', async (w, p) => { const { finished } = await withholdPayment(w, p); await putBoth(w, { ...finished, receipt: { blockNumber: 7 } }); }],
  ['no dispatch history', (w, p) => withholdPayment(w, p, { passes: [] })],
  ['no withheld dispatch in the history', (w, p) => withholdPayment(w, p, { passes: CONFIRMED })],
  ['a dispatch with no recorded end', (w, p) => withholdPayment(w, p, { passes: [...CONFIRMED, ...WITHHELD.slice(0, 2)] })],
  ['another dispatch the node answered', (w, p) => withholdPayment(w, p, { passes: [...CONFIRMED, ...WITHHELD, ['p3', 'signed'], ['p3', 'dispatch-started'], ['p3', 'dispatch-acknowledged']] })],
  ['an unreadable history', async (w, p) => { await withholdPayment(w, p); await put(w, `eb/${encodeURIComponent(laneKeyOf(w))}/TEST-not-a-record`, {}); }],
  ['other signed bytes of the same transfer', async (w, p) => { const { started } = await withholdPayment(w, p); await recordPasses(w, p, { ...started.signedTransaction, hash: B }, CONFIRMED); }],
  ['another broadcast row of the same transfer', async (w, p) => { const { started } = await withholdPayment(w, p); await put(w, intentKeyOf(B), { ...started, stage: 'broadcast-accepted', hash: B, signedTransaction: { ...started.signedTransaction, hash: B } }); }],
  ['the transfer pending at the node', async (w, p) => { await withholdPayment(w, p); w.node.set(p, { hash: A, mode: 'pending' }); }],
  ['the transfer included by the node', async (w, p) => { await withholdPayment(w, p); w.node.set(p, { hash: A, mode: 'executed' }); }],
  ['a status answer that says more than unknown', async (w, p) => { await withholdPayment(w, p); w.native.statusAnswer = { state: 'unknown', blockNumber: 7 }; }],
  ['its nonce already used', async (w, p) => { await withholdPayment(w, p); w.chainNonce = p.expectedNonce; }],
  ['a live claim', async (w, p) => { await withholdPayment(w, p); await w.claimRow(p); }],
  ['a wallet error that names its hash', async (w, p) => { await withholdPayment(w, p); await w.reportWalletError(p, A); }],
  ['a saved hash with no stored report', async (w, p) => { await withholdPayment(w, p); assert.ok(w.coordinates.reportHash(p.operationId, A)); }],
]) {
  test(`a withheld payment is not answered as unsent, cancelled or free to pay again with ${name}`, async (t) => {
    const { w, p } = await issued(t, 'TEST-doubt');
    await seed(w, p);
    const answer = await w.recheck(p).then(({ verification }) => verification.outcome, (error) => { assert.ok(uncertain(error), `${error.code} ${error.message}`); return error.code; });
    assert.notEqual(answer, 'no_transaction_reported');
    const cancelled = await cancel(w, p).then((result) => result.cancelled, (error) => { assert.equal(error.code, 'invalid_state'); return false; });
    assert.equal(cancelled, false);
    assert.notEqual(w.operation(p).status, 'cancelled');
    if (w.operation(p).status !== 'settled_verified') await assert.rejects(w.handOff('TEST-doubt-next', { createNonce: w.chainNonce }), code('unresolved_payment'));
    assert.equal(w.sends(), 0);
  });
}

test('a claim, or an unreadable nonce or status, refuses the recheck of a payment that was only signed with its cause, writes nothing and leaves the next recheck to decide', async (t) => {
  const { w, p } = await issued(t, 'TEST-signed-ask-again');
  await signPayment(w, p);
  const rows = w.rows(), nonce = w.chainNonce;
  w.chainNonce = 'TEST-malformed';
  await assert.rejects(w.recheck(p), (error) => uncertain(error) && error.cause?.message === 'nonce response is malformed');
  w.chainNonce = nonce;
  const { statusAnswer } = w.native;
  Object.defineProperty(w.native, 'statusAnswer', { configurable: true, get() { throw new Error('TEST-dropped-read'); } });
  await assert.rejects(w.recheck(p), (error) => uncertain(error) && error.cause instanceof Error);
  Object.defineProperty(w.native, 'statusAnswer', { configurable: true, writable: true, value: null });
  await assert.rejects(w.recheck(p), uncertain);
  w.native.statusAnswer = {};
  await assert.rejects(w.recheck(p), uncertain);
  w.native.statusAnswer = statusAnswer;
  await w.claimRow(p);
  await assert.rejects(w.recheck(p), uncertain);
  await w.claimRow(p, { expiresInMs: 0 });
  assert.equal(w.rows(), rows);
  assert.equal((await w.recheck(p)).verification.outcome, 'no_transaction_reported');
  assert.equal(w.rows(), rows);
  assert.equal((await cancel(w, p)).cancelled, true);
  assert.equal(w.sends(), 0);
});

for (const [name, start] of [
  ['a lease is claimed', (w, p) => w.claimRow(p)],
  ['the same bytes are sent', (w, p, networkBinding) => putBoth(w, { stage: 'broadcast-accepted', hash: A, nonce: p.expectedNonce, networkBinding,
    signedTransaction: { hash: A, content: transferContent(w.coordinates.get(p.operationId)) } })],
]) {
  test(`a payment that was only signed is not answered as unsent when ${name} during the recheck's node reads`, async (t) => {
    const { w, p } = await issued(t, 'TEST-signed-race');
    await signPayment(w, p);
    const networkBinding = await w.native.source.observeBinding();
    const rows = w.rows(), hold = w.holdNodeRead();
    const recheck = w.recheck(p);
    await hold.reached;
    await start(w, p, networkBinding);
    hold.release();
    await assert.rejects(recheck, uncertain);
    assert.equal(w.rows(), rows);
    assert.equal(w.operation(p).status, 'payment_handoff');
    assert.equal((await cancel(w, p)).cancelled, false);
    assert.equal(w.sends(), 0);
  });
}

test('a withheld payment whose hash is already attached stays refused to cancel and settles only once the same bytes are sent', async (t) => {
  const { w, p } = await issued(t, 'TEST-withheld-attached');
  const payment = w.signedTransfer(p), { hash: A } = payment;
  const { finished } = await withholdPayment(w, p, { payment });
  assert.ok(w.coordinates.reportHash(p.operationId, A));
  w.ops.transition(p.operationId, 'payment_handoff', 'broadcast_reported', { data: { txHash: A, source: 'retained-native-journal' } });
  assert.equal((await w.recheck(p)).verification.outcome, 'awaiting_inclusion');
  await assert.rejects(cancel(w, p), code('invalid_state'));
  await assert.rejects(w.handOff('TEST-withheld-attached-next', { createNonce: p.createNonce }), code('unresolved_payment'));
  await w.sendRecorded(p, payment);
  await recordPasses(w, p, finished.signedTransaction, [['p3', 'signed'], ['p3', 'dispatch-started'], ['p3', 'dispatch-acknowledged']]);
  w.node.set(p, payment);
  const { operation, verification } = await w.recheck(p);
  assert.deepEqual([operation.status, verification.outcome, verification.txHash], ['settled_verified', 'verified', A]);
  assert.equal(w.sends(), 0);
});

// A wallet error with no hash. The page's word decides nothing: the buyer's own records do.
for (const [name, seed] of [
  ['the buyer declined or the payment was refused before the source saw it', async () => {}],
  ['its bytes were only signed', signPayment],
]) {
  test(`after a wallet error a purchase stays cancellable when ${name}, blocks the wallet until it is cancelled, and then frees it, also after a restart`, async (t) => {
    const { w, p } = await issued(t, 'TEST-wallet-error-unsent', { fileBacked: true });
    await seed(w, p);
    const { operation, verification } = await w.reportWalletError(p);
    assert.deepEqual([operation.status, verification.outcome], ['payment_handoff', 'no_transaction_reported']);
    assert.equal(ofType(w, p, 'handoff_not_issued').length, 1);
    assert.equal(ofType(w, p, 'payment_uncertain').length, 0);
    await assert.rejects(w.handOff('TEST-wallet-error-too-early', { createNonce: p.createNonce }), code('unresolved_payment'));
    assert.equal((await w.service.prepareHandoff({ operationId: p.operationId, token: p.token })).payload, null, 'the payment is never handed out again');
    await w.restart();
    assert.equal((await cancel(w, p)).cancelled, true);
    const coords = w.coordinates.get(p.operationId);
    assert.ok(await w.native.source.nativeTransferRefused(coords.from, coords.payload), 'the source refuses the cancelled transfer');
    const next = await w.issue('TEST-wallet-error-next', { createNonce: p.expectedNonce }, p);
    assert.equal(w.operation(next).status, 'payment_handoff');
    assert.equal(w.sends(), 0);
  });
}

for (const [name, seed] of [
  ['the transfer was sent', (w, p) => w.sendRecorded(p, { hash: A })],
  ['its send started', (w, p) => w.sendRecorded(p, { stage: 'broadcast-started', hash: A })],
  ['a live lease claims the transfer', (w, p) => w.claimRow(p)],
  ['signed bytes of it exist with no intent row', async (w, p) => {
    const { from, expectedNonce, target, amountOs } = w.coordinates.get(p.operationId);
    await recordPasses(w, p, { hash: A, content: transferContent({ from, expectedNonce, target, amountOs }) }, CONFIRMED);
  }],
  ['the dispatch history cannot be read', (w) => put(w, `eb/${encodeURIComponent(laneKeyOf(w))}/TEST-not-a-record`, {})],
  ['the send was withheld', (w, p) => withholdPayment(w, p)],
  ['a withheld payment is known to the node', async (w, p) => { await withholdPayment(w, p); w.node.set(p, { hash: A, mode: 'pending' }); }],
  ['the node cannot be read for a withheld payment', async (w, p) => { await withholdPayment(w, p); w.native.statusAnswer = null; }],
]) {
  test(`after a wallet error a purchase is uncertain, cannot be cancelled and keeps the wallet blocked when ${name}`, async (t) => {
    const { w, p } = await issued(t, 'TEST-wallet-error-doubt');
    await seed(w, p);
    assert.equal((await w.reportWalletError(p)).operation.status, 'payment_uncertain');
    assert.equal((await cancel(w, p)).cancelled, false);
    await assert.rejects(w.handOff('TEST-wallet-error-doubt-next', { createNonce: p.createNonce }), code('unresolved_payment'));
    assert.equal(w.sends(), 0);
  });
}

const CLOSED_DOORS = [
  ['a wallet error arrives', (w, p) => w.reportWalletError(p)],
  ['a cancel is refused', async (w, p) => { const refused = await cancel(w, p); assert.equal(refused.cancelled, false); return refused; }],
];
for (const [name, seed] of [
  ['nothing was issued', async () => {}],
  ['its bytes were only signed', signPayment],
]) {
  for (const [door, close] of CLOSED_DOORS) {
    test(`when ${door} while a lease still claims the transfer the purchase is uncertain, and once the claim has ended and ${name} it can be cancelled`, async (t) => {
      const { w, p } = await issued(t, 'TEST-late-claim', { fileBacked: true });
      await seed(w, p);
      await w.claimRow(p);
      assert.equal((await close(w, p)).operation.status, 'payment_uncertain');
      assert.equal((await cancel(w, p)).cancelled, false, 'the claim still decides');
      await w.claimRow(p, { expiresInMs: 0 });
      await w.restart();
      assert.equal((await w.recheck(p)).verification.outcome, 'no_transaction_reported');
      await assert.rejects(w.handOff('TEST-late-claim-early', { createNonce: p.createNonce }), code('unresolved_payment'));
      assert.equal((await cancel(w, p)).cancelled, true);
      assert.equal(w.operation(await w.issue('TEST-late-claim-next', { createNonce: p.expectedNonce }, p)).status, 'payment_handoff');
      assert.equal(w.sends(), 0);
    });
  }
}

for (const [door, close] of CLOSED_DOORS) {
  test(`when ${door} while a lease still claims the transfer and its send was withheld, the purchase stays uncertain after the claim has ended and keeps the wallet blocked`, async (t) => {
    const { w, p } = await issued(t, 'TEST-late-claim-withheld', { fileBacked: true });
    await withholdPayment(w, p);
    await w.claimRow(p);
    assert.equal((await close(w, p)).operation.status, 'payment_uncertain');
    await w.claimRow(p, { expiresInMs: 0 });
    await w.restart();
    assert.equal((await cancel(w, p)).cancelled, false);
    assert.equal((await w.recheck(p)).verification.outcome, 'awaiting_inclusion');
    await assert.rejects(cancel(w, p), code('invalid_state'));
    await assert.rejects(w.handOff('TEST-late-claim-withheld-next', { createNonce: p.createNonce }), code('unresolved_payment'));
    assert.equal(w.sends(), 0);
  });
}

test('an uncertain purchase whose claimed transfer was sent after all is found by the recheck and never cancelled', async (t) => {
  const { w, p } = await issued(t, 'TEST-late-claim-sent');
  await w.claimRow(p);
  assert.equal((await w.reportWalletError(p)).operation.status, 'payment_uncertain');
  const payment = w.signedTransfer(p);
  await w.sendRecorded(p, payment);
  w.node.set(p, { ...payment, mode: 'pending' });
  await w.claimRow(p, { expiresInMs: 0 });
  assert.equal((await cancel(w, p)).cancelled, false);
  assert.equal((await w.recheck(p)).operation.status, 'broadcast_reported');
  w.node.set(p, payment);
  assert.equal((await w.recheck(p)).verification.outcome, 'verified');
});

test('a wallet error with nothing issued does not free the wallet once the payment nonce was used by something else', async (t) => {
  const { w, p } = await issued(t, 'TEST-wallet-error-nonce');
  w.chainNonce = p.expectedNonce;
  assert.equal((await w.reportWalletError(p)).operation.status, 'payment_handoff');
  const cancelled = await cancel(w, p);
  assert.deepEqual([cancelled.cancelled, cancelled.operation.status], [false, 'payment_uncertain']);
  assert.equal(cancelled.message, `Not cancelled: nothing shows that this payment was never sent. ${p.operationId} is read back only (get_purchase_status, verify_deal); nothing is ever resent.`);
});

test('a retained transfer stays held beside another one at its number, whatever account the node names as the owner of that one', async (t) => {
  const { w, p } = await issued(t, 'TEST-competing-owner'), { hash: A } = w.signedTransfer(p);
  await w.sendRecorded(p, { hash: A });
  // The node knows nothing of A. Each other transfer is signed with its true hash, whatever owner it names.
  w.readNode = (message, data) => (data?.hash !== A ? undefined
    : Response.json({ ...(message === 'getTransactionStatus' ? { result: 200, response: { state: 'unknown' } } : { result: 400, response: 'error' }), require_reply: false, extra: null }));
  const finish = (owner) => {
    const other = w.signedTransfer(p, { ...LATER, ...owner });
    w.node.set(p, { hash: other.hash, content: other.content, mode: 'executed' });
    return w.native.source.binding({ phase: 'readback', address: w.wallet.address, hash: A, consumedByHash: other.hash });
  };
  const row = () => w.durable.get(intentKeyOf(A)), before = await row();
  for (const owner of [undefined, null, '', OTHER_PAYER].map((answer) => ({ from_ed25519_address: answer })).concat({})) {
    const answer = await finish(owner), name = JSON.stringify(owner);
    assert.deepEqual([answer.disposition, answer.hash, answer.consumedByHash], ['pending', A, undefined], name);
    assert.deepEqual(await row(), before, name);
  }
  assert.equal(w.sends(), 0);
});
