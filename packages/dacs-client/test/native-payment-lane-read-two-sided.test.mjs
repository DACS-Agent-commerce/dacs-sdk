// The passive readback of a native purchase's wallet lane after its one-time guard was issued: the public purchase
// service's nativePaymentLaneRead and the public protocol's readRetainedNativePaymentLane. Each purchase reaches its
// issued guard through the real approval, handoff and active lane read (helpers/retained-native-lane-world-two-sided.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { setPurchaseAdmission } from './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld, NOW, IDENTITY } = await import('./helpers/retained-native-lane-world-two-sided.mjs');
const { openDurableWalletJournal } = await import('../src/wallet/durable-journal.mjs');
const { readRetainedNativeLaneProof, sellerCommitmentWitness } = await import('../src/dacs/retained-native-lane-proof.mjs');
const { PAYMENT_SIGN_MIN_LEFT_MS } = await import('../src/wallet/approval-hold.mjs');
const { checkBuyerSignature } = await import('../src/wallet/buyer-signature.mjs');
const { walletLane } = await import('../src/wallet/wallet-lane.mjs');

const OTHER = 'a'.repeat(64);
const code = (expected) => (error) => error?.code === expected;
const iso = (ms) => new Date(ms).toISOString();
// Direct protocol reads use the same live fixture clock as the purchase service.
const payLeft = (w, row) => () => Math.min(Date.parse(row.expiresAt), row.state.protocol.agreement.artifact.terms.deadline) - w.clock;
const envelopeOf = (p) => ({ readback: true, retained: { stage: 'broadcast-accepted', hash: p.txHash, nonce: p.createNonce } });
const PASSIVE_SERVICE = ['nativePaymentLaneRead', 'planRunning', 'portalEvidence', 'portalOperation', 'readApprovalPrompt', 'readSavedDelivery', 'status', 'verifyDeal', 'verifyDealPassive'];
const PASSIVE_PROTOCOL = ['assertBuyerAccess', 'assertSellerReceiptReservation', 'observeReportedPayment', 'readClaimedCreate', 'readIssued', 'readIssuedPayment', 'readRetainedNativePaymentLane', 'supportsMode'];
const functionNames = (object) => Object.keys(object).filter((name) => typeof object[name] === 'function').sort();

async function issuedWorld(t, options) {
  const w = await retainedLaneWorld(t, standIns, options);
  return { w, p: await w.issue('TEST-issued') };
}
const serviceRecord = (w, p, service = w.service) => async (key = p.key) => (await service.nativePaymentLaneRead({ operationId: p.operationId, token: p.token, key })).record;
const protocolRecord = (w, p, protocol = w.protocol) => (key = p.key) => protocol.readRetainedNativePaymentLane(w.ops.get(w.accountId, p.operationId), key);
const bothEntries = (w, p) => [['service', serviceRecord(w, p)], ['protocol', protocolRecord(w, p)]];

// Each change edits one stored row through the world's database and returns its undo.
function changeColumn(w, table, column, where, args, next) {
  const { value } = w.db.prepare(`SELECT ${column} AS value FROM ${table} WHERE ${where}`).get(...args);
  const update = w.db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${where}`);
  update.run(typeof next === 'function' ? next(value) : next, ...args);
  return () => update.run(value, ...args);
}
function removeRows(w, table, where, args) {
  const rows = w.db.prepare(`SELECT * FROM ${table} WHERE ${where}`).all(...args);
  w.db.prepare(`DELETE FROM ${table} WHERE ${where}`).run(...args);
  return () => { for (const row of rows) w.db.prepare(`INSERT INTO ${table} (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`).run(...Object.values(row)); };
}
const json = (edit) => (text) => { const value = JSON.parse(text); edit(value); return JSON.stringify(value); };
const state = (edit) => (w, p) => changeColumn(w, 'operations', 'state', 'id = ?', [p.operationId], json(edit));
const terms = (edit) => (w, p) => changeColumn(w, 'operations', 'terms', 'id = ?', [p.operationId], json(edit));
const approval = (column, value) => (w, p) => changeColumn(w, 'approvals', column, 'operation_id = ?', [p.operationId], value);
const coordinate = (column, value) => (w, p) => changeColumn(w, 'write_coordinates', column, 'operation_id = ?', [p.operationId], value);
const event = (type, column, next) => (w, p) => changeColumn(w, 'operation_events', column, 'operation_id = ? AND type = ?', [p.operationId, type], next);
const eventData = (type, edit) => event(type, 'data', json(edit));
const removeEvent = (type) => (w, p) => removeRows(w, 'operation_events', 'operation_id = ? AND type = ?', [p.operationId, type]);
const receipt = (edit) => state((s) => edit(s.protocol.agreement.anchorReceipt));
const lane = (edit) => async (w, p) => {
  const key = `sr2/wallet/${p.key}`, before = await w.durable.get(key);
  await w.durable.put(key, edit(structuredClone(before)));
  return () => w.durable.put(key, before);
};

// Applies each change alone; `read` must refuse with the leg's code (before any journal read unless `journal`), then the change is undone.
async function refusesEach(w, legs, read, { journal = false } = {}) {
  for (const [label, change, expected] of legs) {
    const undo = await change(w, w.purchase), gets = w.counters.journalGets;
    await assert.rejects(read(), code(expected), label);
    if (!journal) assert.equal(w.counters.journalGets, gets, `${label}: refused before the journal read`);
    await undo();
  }
  assert.deepEqual(await read(), envelopeOf(w.purchase), 'the restored rows read back');
}
const noRefresh = (w, before) => assert.deepEqual([standIns.reads.agreement, standIns.reads.commitment, w.counters.sellerLookups, w.counters.broadcasts, w.native.writes.length],
  [before.agreementReads, before.commitmentReads, before.sellerLookups, before.broadcasts, before.journalWrites], 'no recheck, seller call, broadcast or journal write');

for (const boundary of ['host stop', 'approval expiry', 'Agreement deadline']) {
  test(`${boundary} during the final journal read keeps the wallet guard unissued`, async (t) => {
    const w = await retainedLaneWorld(t, standIns);
    const deadline = NOW + 1_200_000;
    const p = await w.handOff('TEST-window', boundary === 'Agreement deadline' ? { deadline } : {});
    const before = w.rows(), handoff = w.operation(p);
    let signatures = 0;
    const ask = async () => {
      const guard = await w.protocol.readNativePaymentLane(handoff, p.key, payLeft(w, handoff));
      signatures++;
      return guard;
    };
    const readiness = w.holdJournalGet(), pending = ask();
    await readiness.reached;
    const last = w.holdJournalGet();
    readiness.release();
    await last.reached;
    if (boundary === 'host stop') w.stop = true;
    else w.clock = boundary === 'approval expiry' ? Date.parse(handoff.expiresAt) : deadline;
    last.release();
    await assert.rejects(pending, code(w.stop ? 'writes_stopped' : 'payment_window_elapsed'));
    assert.equal(w.rows(), before);
    assert.equal(signatures, 0);
    assert.equal(w.sends(), 0);
    if (w.stop) {
      w.stop = false;
      assert.equal((await ask()).hash, p.txHash);
      await assert.rejects(ask(), code('native_payment_already_issued'));
      assert.equal(signatures, 1);
    }
  });
}

// The five row kinds a pending journal read must see unchanged; each change is made while the read waits.
const PENDING_CHANGES = [['operation state member', state((s) => { s.protocol.TEST = 'changed'; })], ['approval row', approval('approved_at', iso(NOW + 1))],
  ['coordinate row', coordinate('handoffs', 5)], ['handoff event data, same seq', eventData('payment_handoff', (d) => { d.TEST = 'changed'; })],
  ['issuance event data, same seq', eventData('protocol_native_wallet_guard_issued', (d) => { d.TEST = 'changed'; })]];

test('the public service rejects each invalid retained predicate before a controlled protocol member runs', async (t) => {
  const w = await retainedLaneWorld(t, standIns);
  const member = { calls: 0, during: null };
  const controlled = { available: true,
    assertBuyerAccess(wallet) { if (wallet !== w.wallet.address) throw new Error('TEST unknown buyer'); },
    async readRetainedNativePaymentLane() { member.calls++; await member.during?.(); return envelopeOf(p); } };
  // Open the active services before the payment guard is issued. An active restart must hold the open purchase.
  const service = w.serviceWith(controlled, { withStop: false });
  const unavailable = w.serviceWith(null, { withStop: false });
  const p = await w.issue('TEST-issued'), read = serviceRecord(w, p, service);
  w.purchase = p;
  assert.throws(() => w.serviceWith(controlled, { withStop: false }), { code: 'previous_purchase_open' });
  assert.throws(() => w.serviceWith(null, { withStop: false }), { code: 'previous_purchase_open' });
  assert.deepEqual(await read(), envelopeOf(p));
  assert.equal(member.calls, 1, 'the valid control calls the member once');
  const unverified = 'native_payment_lane_unverified';
  const legs = [['approval signer', approval('signer_address', w.seller.address), 'native_payment_lane_held'],
    ['approval terms hash', approval('terms_hash', OTHER), 'native_payment_lane_held'],
    ['native profile', terms((t) => { t.protocol.nativePayment = 'TEST-other'; }), 'native_payment_lane_held'],
    ['coordinate network', coordinate('network', 'devnet'), unverified], ['coordinate sender', coordinate('from_address', w.seller.address), unverified],
    ['coordinate target', coordinate('target', w.wallet.address), unverified], ['coordinate amount', coordinate('amount_os', '1'), unverified],
    ['coordinate payload', coordinate('payload', json((payload) => { payload.TEST = 'changed'; })), unverified],
    ['coordinate nonce', coordinate('expected_nonce', p.expectedNonce + 1), unverified],
    ['handoff commitment', eventData('payment_handoff', (d) => { d.commitment = OTHER; }), unverified],
    ['handoff witness', eventData('payment_handoff', (d) => { d.sellerCommitmentWitness = OTHER; }), unverified],
    ['handoff recheck', eventData('payment_handoff', (d) => { d.recheck = 'simulated-fixture'; }), unverified],
    ['retained chain mode', state((s) => { s.preparedVerification.evidence.chainMode = 'simulated-fixture'; }), unverified],
    ['issued bit', state((s) => { s.protocol.nativePaymentLaneIssued = false; }), 'native_payment_lane_held'],
    ['issuance hash', eventData('protocol_native_wallet_guard_issued', (d) => { d.createHash = OTHER; }), unverified],
    ['issuance nonce', eventData('protocol_native_wallet_guard_issued', (d) => { d.createNonce += 1; }), unverified],
    ['receipt hash', receipt((r) => { r.transactionRef.value = OTHER; }), unverified],
    ['declared binding network', terms((t) => { t.protocol.transportBinding.network = 'devnet'; }), unverified],
    ['declared binding identity', terms((t) => { t.protocol.transportBinding.chainIdentity = OTHER; }), unverified],
    ['live identity', () => { w.observedIdentity = OTHER; return () => { w.observedIdentity = IDENTITY; }; }, 'network_identity_mismatch']];
  for (const [label, change, expected] of legs) {
    const undo = change(w, p), calls = member.calls;
    await assert.rejects(read(), code(expected), label);
    assert.equal(member.calls, calls, `${label}: the member never ran`);
    undo();
  }
  // Each row the member could see change is read again by the service before it returns.
  for (const [label, change] of PENDING_CHANGES) {
    let undo;
    member.during = () => { undo = change(w, p); };
    await assert.rejects(read(), code(unverified), label);
    member.during = null;
    undo();
  }
  assert.deepEqual(await read(), envelopeOf(p));
  const gets = w.counters.journalGets, buyerAccess = w.counters.buyerAccess;
  await assert.rejects(serviceRecord(w, p, unavailable)(), code('dacs_protocol_unavailable'));
  assert.deepEqual([w.counters.journalGets, w.counters.buyerAccess], [gets, buyerAccess], 'no retained read without a protocol');
});

for (const boundary of ['approval expiry', 'Agreement deadline']) {
  for (const [secsLeft, allowed] of [[121, true], [120, true], [119, false]]) {
    test(`the native payment guard with ${secsLeft}s left before ${boundary} ${allowed ? 'issues once' : 'refuses without issuing'}`, async (t) => {
      assert.equal(PAYMENT_SIGN_MIN_LEFT_MS, 120_000);
      const w = await retainedLaneWorld(t, standIns);
      const deadline = NOW + 1_200_000;
      const p = await w.handOff('TEST-guard-window', boundary === 'Agreement deadline' ? { deadline } : {});
      const handoff = w.operation(p), end = boundary === 'Agreement deadline' ? deadline : Date.parse(handoff.expiresAt);
      const before = w.rows();
      const readiness = w.holdJournalGet(), pending = w.protocol.readNativePaymentLane(handoff, p.key, payLeft(w, handoff));
      await readiness.reached;
      const last = w.holdJournalGet();
      readiness.release();
      await last.reached;
      w.clock = end - secsLeft * 1000;
      last.release();
      if (allowed) {
        assert.equal((await pending).hash, p.txHash);
        assert.equal(w.operation(p).state.protocol.nativePaymentLaneIssued, true);
        await assert.rejects(w.protocol.readNativePaymentLane(w.operation(p), p.key), code('native_payment_already_issued'));
      } else {
        await assert.rejects(pending, {
          code: 'payment_time_too_short',
          message: 'Less than 2 minutes remain before the earliest applicable deadline for this payment. This payment was already handed out and may have been sent: do not pay again.',
        });
        assert.equal(w.rows(), before);
        assert.equal(w.operation(p).state.protocol.nativePaymentLaneIssued, undefined);
        assert.equal(w.sends(), 0);
      }
    });
  }
}

test('waiting past the two-minute cutoff between guard issuance and signature refuses signing and keeps the wallet held until cancel proves nothing was signed', async (t) => {
  const w = await retainedLaneWorld(t, standIns);
  const deadline = NOW + 1_200_000;
  const p = await w.handOff('TEST-wait-between', { deadline });
  const handoff = w.operation(p);
  const readiness = w.holdJournalGet(), pending = w.protocol.readNativePaymentLane(handoff, p.key, payLeft(w, handoff));
  await readiness.reached;
  const last = w.holdJournalGet();
  readiness.release();
  await last.reached;
  w.clock = deadline - 125_000;
  last.release();
  assert.equal((await pending).hash, p.txHash);
  assert.equal(w.operation(p).state.protocol.nativePaymentLaneIssued, true);
  // Person waits until 119 seconds remain before signing.
  w.clock = deadline - 119_000;
  const coords = w.coordinates.get(p.operationId);
  const row = structuredClone(w.operation(p));
  row.state.protocol.agreement.terms.deadline = deadline;
  const retained = {
    hash: p.txHash,
    signedTransaction: {
      hash: p.txHash,
      content: { data: [null, { metadata: { artifactKind: 'Agreement' }, data: { jobId: row.terms.protocol.jobId, terms: { deadline, payoutBindings: [{ payeeAddress: coords.target }] } } }] },
    },
  };
  const content = { type: 'native', from: coords.from, to: coords.target };
  assert.throws(
    () => checkBuyerSignature({ stopped: () => false, purchases: { findByJobId: () => row } }, content, { retained }, { now: () => w.clock }),
    (error) => error?.code === 'payment_time_too_short' && /nothing was signed or sent, and nothing was paid.*prepare a new purchase/i.test(error.message),
  );
  // No second guard or handoff can follow from this purchase.
  await assert.rejects(w.protocol.readNativePaymentLane(w.operation(p), p.key), code('native_payment_already_issued'));
  const repeat = await w.service.prepareHandoff({ operationId: p.operationId, token: p.token });
  assert.deepEqual([repeat.refused, repeat.payload], ['native_payment_already_issued', null]);
  // Cancel proves nothing was signed from the saved rows and ends the purchase cleanly.
  const cancelled = await w.service.cancel({ accountId: w.accountId, operationId: p.operationId });
  assert.deepEqual([cancelled.cancelled, cancelled.operation.status], [true, 'cancelled']);
});
