// The passive readback of a native purchase's wallet lane after its one-time guard was issued: the public purchase
// service's nativePaymentLaneRead and the public protocol's readRetainedNativePaymentLane. Each purchase reaches its
// issued guard through the real approval, handoff and active lane read (helpers/retained-native-lane-world-two-sided.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';

import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld, NOW, IDENTITY } = await import('./helpers/retained-native-lane-world-two-sided.mjs');

const { timedLane } = await import('./helpers/two-sided-order.mjs');
const { PAYMENT_SIGN_MIN_LEFT_MS } = await import('../src/wallet/approval-hold.mjs');
const { checkBuyerSignature } = await import('../src/wallet/buyer-signature.mjs');

const OTHER = 'a'.repeat(64);
const code = (expected) => (error) => error?.code === expected;
const iso = (ms) => new Date(ms).toISOString();
// Direct protocol reads use the same live fixture clock as the purchase service.
const payLeft = (w, row) => () => Math.min(Date.parse(row.expiresAt), row.state.protocol.agreement.artifact.terms.deadline) - w.clock;
const envelopeOf = (p) => ({ readback: true, retained: { stage: 'broadcast-accepted', hash: p.txHash, nonce: p.createNonce } });

const serviceRecord = (w, p, service = w.service) => async (key = p.key) => (await service.nativePaymentLaneRead({ operationId: p.operationId, token: p.token, key })).record;

// Each change edits one stored row through the world's database and returns its undo.
function changeColumn(w, table, column, where, args, next) {
  const { value } = w.db.prepare(`SELECT ${column} AS value FROM ${table} WHERE ${where}`).get(...args);
  const update = w.db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${where}`);
  update.run(typeof next === 'function' ? next(value) : next, ...args);
  return () => update.run(value, ...args);
}

const json = (edit) => (text) => { const value = JSON.parse(text); edit(value); return JSON.stringify(value); };
const state = (edit) => (w, p) => changeColumn(w, 'operations', 'state', 'id = ?', [p.operationId], json(edit));
const terms = (edit) => (w, p) => changeColumn(w, 'operations', 'terms', 'id = ?', [p.operationId], json(edit));
const approval = (column, value) => (w, p) => changeColumn(w, 'approvals', column, 'operation_id = ?', [p.operationId], value);
const coordinate = (column, value) => (w, p) => changeColumn(w, 'write_coordinates', column, 'operation_id = ?', [p.operationId], value);
const event = (type, column, next) => (w, p) => changeColumn(w, 'operation_events', column, 'operation_id = ? AND type = ?', [p.operationId, type], next);
const eventData = (type, edit) => event(type, 'data', json(edit));

const receipt = (edit) => state((s) => edit(s.protocol.agreement.anchorReceipt));

// Applies each change alone; `read` must refuse with the leg's code (before any journal read unless `journal`), then the change is undone.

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
  const w = await timedLane(await retainedLaneWorld(t, standIns));
  const member = { calls: 0, during: null };
  const controlled = { available: true,
    assertBuyerAccess(wallet) { if (wallet !== w.wallet.address) throw new Error('TEST unknown buyer'); },
    async readRetainedNativePaymentLane() { member.calls++; await member.during?.(); return envelopeOf(p); } };
  // A buyer that does not keep this two-sided revision must stop on restart,
  // even when its protocol is unavailable for reading the lane.
  const active = protocol => w.serviceWith(w.twoSidedHost.attach(protocol), {
    withStop: false, purchaseChecks: w.twoSidedHost.checks,
  });
  const service = active(controlled);
  const unavailable = active({ available: false });
  const p = await w.issue('TEST-issued'), read = serviceRecord(w, p, service);
  w.purchase = p;
  assert.throws(() => active(controlled), { code: 'previous_purchase_open' });
  assert.throws(() => active({ available: false }), { code: 'previous_purchase_open' });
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
