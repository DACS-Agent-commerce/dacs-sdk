import test from 'node:test';
import assert from 'node:assert/strict';
import { contentHash } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD as record, TP1_BASE_REVISION, TP1_PROFILE_ID } from '@kynesyslabs/dacs/wire';
import { connect, START, world } from './helpers/payment-time-world.mjs';

const profile = { id: TP1_PROFILE_ID, revision: 'TP-1', base: TP1_BASE_REVISION,
  chainIdentity: record.chainIdentity, pinVersion: record.pinVersion };

// Phase 0 wrote neither the request mark nor a row about the other side. With `peer` the order has such a row and stays held as before.
function reopen(t, status, peer = false) {
  const saved = world(t, status, START + 3_600_000, false, profile);
  saved.db.exec("UPDATE operations SET state=json_remove(state,'$.protocol.paymentRequest')");
  if (peer) saved.db.exec("UPDATE operations SET state=json_set(state,'$.protocol.versionAdmission',json('{}'))");
  if (status === 'agreement_pending') saved.db.exec(`UPDATE operations SET state=json_set(
    json_remove(state,'$.protocol.commitment','$.protocol.agreement'),'$.protocol.stage','agreement-signing')`);
  const w = connect(saved.file, START, false, profile);
  t.after(() => w.db.close());
  w.request = w.auth(saved.request.operationId);
  return w;
}

// A two-sided order keeps its own profile, its mark and its request mark.
function reopenTwoSided(t, status) {
  const saved = world(t, status);
  const terms = JSON.parse(saved.db.prepare('SELECT terms FROM operations').get().terms);
  terms.protocol.partyCheck = 'two-sided';
  saved.db.prepare('UPDATE operations SET terms=?, terms_hash=?').run(JSON.stringify(terms), contentHash(terms));
  return saved;
}

test('released approval can be challenged, consumed and handed out just once', async t => {
  const w = reopen(t, 'awaiting_approval');
  const view = w.service.status(w.accountId, w.request.operationId);
  assert.ok(view.approvalUrl);
  assert.doesNotMatch(view.next, /do(n't| not) pay again/i);
  assert.doesNotMatch(view.protocol.next, /do(n't| not) pay again/i);
  const challenge = await w.service.issueApprovalChallenge({ ...w.request, address: w.wallet });
  const result = await w.service.approve({ ...w.request, ...challenge, signature: 'TEST-signature' });
  assert.ok(result.payload);
  assert.equal((await w.offer()).payload, null);
  assert.deepEqual([w.asks, w.consumed, w.count(), w.events().filter(e => e.type === 'payment_handoff').length], [1, 1, 1, 1]);
});

test('released approval saved before restart can pay', async t => {
  const w = reopen(t, 'approved');
  assert.ok((await w.offer()).payload);
  assert.equal(w.count(), 1);
});

for (const status of ['awaiting_approval', 'approved']) {
  test('released buyer can cancel from ' + status, async t => {
    const w = reopen(t, status);
    assert.ok((await w.service.cancel({ accountId: w.accountId, operationId: w.request.operationId })).cancelled);
    assert.deepEqual([w.row().status, w.count()], ['cancelled', 0]);
  });
}

test('released approval window expires on read and is saved on action', async t => {
  const w = reopen(t, 'awaiting_approval');
  w.time += 3_600_001;
  assert.equal(w.status(), 'expired');
  assert.equal(w.row().status, 'awaiting_approval');
  await assert.rejects(w.offer(), { code: 'invalid_state' });
  assert.equal(w.row().status, 'expired');
});

test('released buyer can close before payment', async t => {
  const w = reopen(t, 'approved');
  assert.ok((await w.close()).closed);
  assert.deepEqual([w.row().status, w.count()], ['cancelled', 0]);
});

test('a guard recorded after the challenge stops approval beside a peer row until coherent records are restored', async t => {
  const w = reopen(t, 'awaiting_approval', true);
  const challenge = await w.service.issueApprovalChallenge({ ...w.request, address: w.wallet });
  const approve = () => w.service.approve({ ...w.request, ...challenge, signature: 'TEST-signature' });
  w.ops.record(w.request.operationId, 'protocol_native_wallet_guard_issued', {});
  await assert.rejects(approve(), { code: 'payment_state_unknown' });
  assert.deepEqual([w.consumed, w.count()], [0, 0]);
  w.db.exec("DELETE FROM operation_events WHERE type='protocol_native_wallet_guard_issued'");
  assert.ok((await approve()).payload);
});

for (const peer of [true, false]) test('released approval ' + (peer ? 'beside a peer row checks the wallet again after an unreadable journal becomes available' : 'is handed out once without a wallet proof, as in phase 0'), async t => {
  const w = reopen(t, 'approved', peer);
  const { createProvenUnpaid } = await import('../src/dacs/unpaid-closing.mjs');
  let entries;
  const provenUnpaid = createProvenUnpaid({ db: w.db, now: () => w.time, claimsKey: () => 'TEST-claims',
    journal: { entriesSync: () => entries } });
  const service = w.serviceFor({ purchaseChecks: { provenUnpaid }, paymentInclusionMarginMs: 180_000 });
  if (peer) {
    assert.equal((await service.prepareHandoff(w.request)).refused, 'payment_state_unknown');
    assert.equal(w.count(), 0);
    entries = [];
  }
  assert.ok((await service.prepareHandoff(w.request)).payload);
  assert.equal((await service.prepareHandoff(w.request)).payload, null);
  assert.equal(w.count(), 1);
});

for (const event of [false, true]) test('a two-sided approval ' + (event ? 'with a payment event recorded during the handoff is not handed out' : 'without a payment event is handed out'), async t => {
  const { world: proofWorld } = await import('./helpers/payment-proof-world.mjs');
  const { paymentDirectory } = await import('./helpers/settlement-readback.mjs');
  const w = proofWorld(t, paymentDirectory(t)), id = w.approved('two-sided');
  if (event) w.protocol.nativePaymentTermsCancelled = () => { w.ops.record(id, 'payment_handoff', {}); return false; };
  const answer = await w.service().prepareHandoff(w.args(id));
  assert.deepEqual([Boolean(answer.payload), answer.refused, w.coordinates.get(id) !== null, w.get(id).status],
    event ? [false, 'payment_state_unknown', false, 'approved'] : [true, undefined, true, 'payment_handoff']);
});

test('released cancellation does not leave an unsigned plan held solely for a missing mark', async t => {
  const w = reopen(t, 'agreement_pending');
  assert.ok((await w.service.cancel({ accountId: w.accountId, operationId: w.request.operationId })).cancelled);
  const { createRetirementProof } = await import('../src/dacs/unpaid-closing.mjs');
  const proof = createRetirementProof({ db: w.db, now: () => w.time, claimsKey: () => 'TEST-claims',
    journal: { entriesSync: () => [] } });
  assert.equal(proof(w.row()), true);
  w.ops.record(w.request.operationId, 'payment_handoff', {});
  assert.equal(proof(w.row()), false);
});

const { PURCHASE_HELD, purchaseNext } = await import('../src/purchases.mjs');
const { OFFLINE_AGREEMENT_MODE, protocolView } = await import('../src/dacs/protocol-purchases.mjs');

for (const status of ['awaiting_approval', 'approved']) {
  for (const reason of ['missing reader', 'unreadable journal', 'payment event']) {
    test(`${status} with a peer row and ${reason} offers no approval on repeat or restart, an order of phase 0 does`, async t => {
      const first = reopen(t, status, true), ordinary = reopen(t, status);
      const { operationId } = first.request;
      const again = connect(first.file, START, false, profile);
      again.request = again.auth(operationId);
      t.after(() => again.db.close());
      for (const w of [ordinary, first, again]) {
        const { createProvenUnpaid } = await import('../src/dacs/unpaid-closing.mjs');
        const options = reason === 'missing reader' ? { protocol: null, purchaseChecks: null } :
          reason === 'unreadable journal' ? { purchaseChecks: { provenUnpaid: createProvenUnpaid({
            db: w.db, now: () => w.time, claimsKey: () => 'TEST-claims', journal: { entriesSync: () => undefined },
          }) } } : {};
        const service = w.serviceFor({ ...options, paymentInclusionMarginMs: 180_000 });
        if (w === ordinary) {
          const view = service.status(w.accountId, w.request.operationId);
          assert.ok(view.approvalUrl);
          for (const next of [view.next, purchaseNext(w.row()), protocolView(w.row()).next]) assert.notEqual(next, PURCHASE_HELD);
          continue;
        }
        if (reason === 'payment event') w.ops.record(operationId, 'broadcast_reported', {});
        for (let attempt = 0; attempt < 2; attempt++) {
          const statusView = service.status(w.accountId, operationId);
          assert.equal(statusView.approvalUrl, null);
          const portal = service.portalEvidence(w.request.operationId, w.request.token);
          assert.equal(portal.actionable, false);
          for (const view of [statusView, portal]) {
            assert.equal(view.next, PURCHASE_HELD);
            assert.equal(view.protocol.next, PURCHASE_HELD);
          }
          assert.equal(purchaseNext(w.row()), PURCHASE_HELD);
          assert.equal(protocolView(w.row()).next, PURCHASE_HELD);
          await assert.rejects(service.issueApprovalChallenge({ ...w.request, address: w.wallet }), { code: 'payment_state_unknown' });
          assert.equal((await service.prepareHandoff(w.request)).refused, 'payment_state_unknown');
          await assert.rejects(service.closeBeforePayment(w.request), { code: 'unresolved_payment' });
          await assert.rejects(w.next(), { code: 'unpaid_purchase_account_limit' });
          assert.deepEqual([w.asks, w.consumed, w.count(), w.row().status], [0, 0, 0, status]);
        }
        if (reason === 'payment event') w.db.exec("DELETE FROM operation_events WHERE type='broadcast_reported'");
      }
      assert.ok(again.service.status(again.accountId, operationId).approvalUrl);
      assert.deepEqual(await again.close(), { closed: true });
      assert.equal((await again.next()).created, true);
      assert.equal((await again.next()).created, false);
    });
  }
}

test('losing the unpaid reader after the challenge cannot consume it or save an approval beside a peer row', async t => {
  const w = reopen(t, 'awaiting_approval', true);
  const challenge = await w.service.issueApprovalChallenge({ ...w.request, address: w.wallet });
  const request = { ...w.request, ...challenge, signature: 'TEST-signature' };
  const missing = w.serviceFor({ protocol: null, purchaseChecks: null, paymentInclusionMarginMs: 180_000 });
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(missing.approve(request), { code: 'payment_state_unknown' });
    assert.equal(w.db.prepare('SELECT count(*) n FROM approvals').get().n, 0);
    assert.deepEqual([w.consumed, w.count(), w.row().status], [0, 0, 'awaiting_approval']);
  }
  assert.ok((await w.service.approve(request)).payload);
  assert.equal((await w.offer()).payload, null);
});

for (const status of ['agreement_pending', 'awaiting_approval']) {
  const end = START + 3_600_000;
  const next = (w, service) => service.prepare({ accountId: w.accountId, listingId: 'TEST-listing', version: 1, seller: 'TEST-seller',
    idempotencyKey: 'TEST-next', walletAddress: w.wallet, protocol: OFFLINE_AGREEMENT_MODE });
  const full = { code: 'unpaid_purchase_account_limit' };

  // Without a reader only an order in phase 0's form gives its place back.
  test(`${status} beside a peer row and without an unpaid reader does not free its place`, async t => {
    const w = reopen(t, status, true), missing = w.serviceFor({ purchaseChecks: null, paymentInclusionMarginMs: 180_000 });
    w.time = end + 1;
    await assert.rejects(next(w, missing), full);
  });

  test(`two-sided ${status} without an unpaid reader keeps its place past its time limit`, async t => {
    const first = reopenTwoSided(t, status), { operationId } = first.request;
    const again = connect(first.file, START);
    again.request = again.auth(operationId);
    t.after(() => again.db.close());
    for (const w of [first, again]) {
      const missing = w.serviceFor({ purchaseChecks: null, paymentInclusionMarginMs: 180_000 });
      for (const time of [end - 1, end, end + 1, end + 86_400_000]) {
        w.time = time;
        for (let attempt = 0; attempt < 2; attempt++) await assert.rejects(next(w, missing), full);
        assert.equal(w.row().status, status);
      }
      assert.equal(missing.status(w.accountId, operationId).operation.status, status);
    }
    // A service with its reader ends the hold. The old order is saved as expired, and the next one opens once.
    assert.equal(again.status(), 'expired');
    assert.equal((await next(again, again.service)).created, true);
    assert.equal((await next(again, again.service)).created, false);
    await assert.rejects(again.service.cancel({ accountId: again.accountId, operationId }), { code: 'invalid_state' });
    assert.equal(again.row().status, 'expired');
  });

  // Phase 0 has no unpaid reader, so an ordinary order needs none.
  for (const reader of [true, false]) test(`released ${status} ${reader ? 'with its' : 'without a'} reader frees its place exactly at its time limit`, async t => {
    const w = reopen(t, status), service = reader ? w.service : w.serviceFor({ purchaseChecks: null, paymentInclusionMarginMs: 180_000 });
    w.time = end - 1;
    await assert.rejects(next(w, service), full);
    w.time = end;
    assert.equal((await next(w, service)).created, true);
  });
}
