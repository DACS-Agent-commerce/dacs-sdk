// The buyer's payment recovery through the public protocolRecheck, over rows the product's own writers leave: a native
// purchase taken through the real approval, handoff and one-time wallet guard, the rows the native transport keeps when the
// wallet sends, and the portal's reports. Only the node, the seller endpoint and the listing and commitment readbacks are
// stand-ins (retained-native-lane-world.mjs). No seller port, host or completed buyer world is opened.
import test from 'node:test';
import assert from 'node:assert/strict';
import '../../packages/dacs-client/test/helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from '../../packages/dacs-client/test/helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld, transferContent } = await import('../../packages/dacs-client/test/helpers/retained-native-lane-world.mjs');
const { findIssuedNativeTransfer } = await import('../../packages/dacs-client/src/devnet-demo/issued-readback.mjs');
const { nativeWalletLaneKey } = await import('../../packages/dacs-client/src/wallet/devnet-native-transport.mjs');
const { createEffectHistory } = await import('../../packages/dacs-client/src/wallet/effect-history.mjs');
const { sha256Hex } = await import('@kynesyslabs/dacs');

const A = 'a1'.repeat(32), B = 'b2'.repeat(32), OTHER_PAYER = `0x${'c3'.repeat(32)}`;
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
  await w.sendRecorded(p, { hash: A });
  w.node.set(p, { hash: A, mode: 'pending' });
  const handedOff = w.history(p).length;
  await w.reportWalletError(p, A);
  return { w, p, handedOff };
}

// A purchase whose wallet sent A and the portal reported it while the node held it pending.
async function reportedPurchase(t, key) {
  const { w, p } = await issued(t, key);
  await w.sendRecorded(p, { hash: A });
  w.node.set(p, { hash: A, mode: 'pending' });
  await w.reportPortal(p, A);
  return { w, p };
}

// The node's included observation and canonical body of A for the purchase's tuple, with the members `change` names replaced.
function cannedAnswer(w, p, change = {}) {
  const { from, target, amountOs, expectedNonce } = w.coordinates.get(p.operationId);
  const observation = { status: 'included', txHash: A, payer: from, payee: target, amountOs, blockNumber: 7, sourceDisposition: 'included', ...change.observation };
  const content = { from, from_ed25519_address: from, nonce: expectedNonce, ...change.content };
  return { observation, body: { hash: A, status: 'confirmed', blockNumber: 7, content, ...change.body } };
}

test('a wallet error that carries a hash keeps the portal-wallet-error source and shows no receipt, resend or second guard until bound readback proves it', async (t) => {
  const { w, p, handedOff } = await walletErrorPurchase(t, 'TEST-wallet-error');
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
  const { w, p } = await walletErrorPurchase(t, 'TEST-wallet-error-proved');
  w.node.set(p, { hash: A, mode: 'executed' });
  const { operation, verification } = await w.recheck(p);
  assert.equal(verification.outcome, 'verified');
  assert.equal(operation.status, 'settled_verified');
  assert.deepEqual(ofType(w, p, 'broadcast_reported').map((event) => event.data), [{ txHash: A, source: 'portal-wallet-error' }]);
  assert.deepEqual(withReceipts(w, p), w.receiptsFor(p, A, 'portal-wallet-error'));
});

test('a readback that does not find the hash of a wallet error keeps both receipts withheld and a resend refused', async (t) => {
  const { w, p } = await walletErrorPurchase(t, 'TEST-wallet-error-unfound');
  w.node.set(p, { hash: A, mode: 'not-found' });
  const events = w.history(p).length;
  const { operation, verification } = await w.recheck(p);
  assert.equal(verification.outcome, 'awaiting_inclusion');
  assert.equal(operation.status, 'broadcast_reported');
  const coords = w.coordinates.get(p.operationId);
  assert.equal(coords.observation.txHash, A);
  assert.equal(coords.verifiedAt, null);
  assert.equal(w.history(p).length, events);
  noReceipt(w, p);
  await assert.rejects(laneRefusal(w, p), code('native_payment_lane_held'));
  assert.equal(w.sends(), 0);
});

test('recovery reads the journal and the node only and makes no signature, confirmation, broadcast, approval or guard call', async (t) => {
  const { w, p } = await issued(t, 'TEST-read-only-recovery');
  await w.sendRecorded(p, { hash: A });
  w.node.set(p, { hash: A, mode: 'executed' });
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
    const { w, p } = await reportedPurchase(t, `TEST-tuple-${name}`);
    w.node.answer(A, cannedAnswer(w, p, change));
    const { operation, verification } = await w.recheck(p);
    assert.ok([outcomes].flat().includes(verification.outcome), `${name}: ${verification.outcome}`);
    if (status) assert.equal(operation.status, status, name);
    assert.notEqual(w.operation(p).status, 'settled_verified', name);
    if (verification.outcome === 'pointer_rejected') assert.equal(w.coordinates.get(p.operationId).reportedTxHash, null, name);
    noReceipt(w, p);
    assert.equal(w.sends(), 0, name);
  }
  pending.w.node.set(pending.p, { hash: A, mode: 'executed' });
  assert.equal((await pending.w.recheck(pending.p)).verification.outcome, 'verified');
  assert.equal(ofType(pending.w, pending.p, 'broadcast_reported').length, 1);
  assert.equal(pending.w.table('approvals'), approvals);
  assert.equal(pending.w.sends(), 0);
});

test('competing recovery pointers keep the first attached hash', async (t) => {
  // The same hash: two rechecks at once on two services over the same stores.
  const same = await issued(t, 'TEST-competing-same');
  await same.w.sendRecorded(same.p, { hash: A });
  same.w.node.set(same.p, { hash: A, mode: 'executed' });
  await Promise.all([same.w.recheck(same.p), same.w.recheck(same.p, same.w.compose().service)]);
  assert.deepEqual(ofType(same.w, same.p, 'broadcast_reported').map((event) => event.data), [{ txHash: A, source: 'retained-native-journal' }]);
  assert.equal(same.w.coordinates.get(same.p.operationId).reportedTxHash, A);
  assert.equal(same.w.operation(same.p).status, 'settled_verified');
  assert.equal(same.w.sends(), 0);
  // A report of B takes the pointer after the lookup found A and before A attaches.
  for (const mode of ['pending', 'executed']) {
    const { w, p } = await issued(t, `TEST-competing-${mode}`);
    await w.sendRecorded(p, { hash: A });
    const journalRows = async () => (await w.durable.entries()).filter(([key]) => key === `devnet/native-transfer/${A}` || key === nativeWalletLaneKey(w.native.source.pins, w.wallet.address));
    const rowsOfA = await journalRows();
    w.node.set(p, { hash: B, mode: 'pending' });
    const entries = w.counters.entries;
    const hold = w.holdEntries();
    const recheck = w.recheck(p);
    await Promise.race([hold.reached, recheck.then(() => assert.fail('the recheck finished without reading the journal'))]);
    assert.equal(w.counters.entries, entries + 1, mode);
    assert.equal(w.coordinates.get(p.operationId).reportedTxHash, null, mode);
    assert.equal(w.operation(p).status, 'payment_handoff', mode);
    await w.reportPortal(p, B);
    if (mode === 'executed') w.node.set(p, { hash: B, mode: 'executed' });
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
    // Recovery writes nothing for A; once B is verified at A's nonce, the source's own readback finishes A as superseded by B.
    const superseded = rowsOfA.map(([key, row]) => [key, { ...row, stage: 'failed', failure: { supersededByHash: B, blockNumber: 7 } }]);
    assert.deepEqual(await journalRows(), mode === 'pending' ? rowsOfA : superseded, mode);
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
    ['signed history only', (w, p) => historyRecord(w, p, transferBytes(w, p))],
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
    const sourceCapability = { pins: w.native.source.pins, journal: w.durable, nativeTransferClaimed: async () => answer };
    await assert.rejects(findIssuedNativeTransfer({ sourceCapability, operation: w.operation(p), coordinates: w.coordinates.get(p.operationId) }), uncertain, answer);
  }
});

test('a later higher-nonce transfer on the payer lane and a journal of over two thousand entries do not stop recovery of the original hash', async (t) => {
  const { w, p } = await issued(t, 'TEST-later-transfer');
  await w.sendRecorded(p, { hash: A });
  w.node.set(p, { hash: A, mode: 'executed' });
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
    const sourceCapability = { pins: w.native.source.pins, journal: w.durable, nativeTransferClaimed: async () => answer };
    await assert.rejects(findIssuedNativeTransfer({ sourceCapability, operation: w.operation(p), coordinates: w.coordinates.get(p.operationId) }), uncertain, String(answer));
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
  const { w, p } = await reportedPurchase(t, 'TEST-rejected-pointer');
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
