import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { inTransaction } from './helpers/sqlite-engine-floor.mjs';
import { mkdtempSync, rmSync } from 'node:fs';

// These orders are written by the private build, so it is chosen before the SDK is loaded.
await import('../../../test/wire/privateProfile.mjs');
const { createEphemeralWallet } = await import('./fixtures/wallet.mjs');
const { signedTransfer, walletPaymentContent } = await import('./helpers/signed-transfer.mjs');
const { withTransaction } = await import('../src/dacs/transfer-record.mjs');
const { nodeTransactionAnswer } = await import('../../../test/helpers/node-transaction-answer.mjs');
const { api, at, world: serviceWorld, handoutReads, interruptRead, refusalFor } = await import('./helpers/two-sided-service.mjs');

const parties = { buyer: createEphemeralWallet(), seller: createEphemeralWallet() };
const world = (t, path, options) => serviceWorld(t, path, { ...options, ...(!options?.single && { parties }) });

const names = w => w.calls.map(call => call[0]);
const count = (w, table = 'write_coordinates') => w.db.prepare('SELECT count(*) AS n FROM ' + table).get().n;
const refuse = code => ({ code });
const domain = { scheme: 'domain', verificationRequired: true, recipeVersion: 1, maxAge: 7776000, parameters: { verificationMethod: 'demos-gcr-domain' } };
const lei = { ...domain, scheme: 'lei', parameters: { verificationMethod: 'consensus-backed-proxy' } };
function requireClaims(w, until, members = [domain], groups) {
  w.requirement = { requirementVersion: '1', required: [{ scheme: 'did', verificationRequired: false }, ...members],
    preferredPresentation: 'any', primaryClaimSelector: 'did', ...(groups && { oneOf: groups }) };
  w.read = { notGiven: [], judgedAt: at - 1000,
    credentials: until.map((countsUntil, i) => ({ standing: 'checked', claim: 'domain:site' + i + '.example',
      decision: 'pass', reason: 'authenticated', controlled: true, verifiedAt: at - 2000, validUntil: at + 100000,
      limitSec: 7776000, countsUntil, fetchedAt: at - 1000, rules: { source: 'in-code', version: 1, signedBy: null } })) };
}

test('active two-sided services need every purchase check and share the payment clock', t => {
  const w = world(t);
  for (const purchaseChecks of [undefined, {}, ...Object.keys(w.checks).map(key => ({ ...w.checks, [key]: null }))]) {
    assert.throws(() => api.createPurchaseService({ ...w.options, purchaseChecks }), { name: 'TypeError', message: 'purchase_checks_required' });
  }
  assert.equal(typeof w.clock, 'function');
  const first = w.clock();
  w.time -= 10000;
  assert.ok(w.clock() >= first);
  const options = { ...w.options, purchaseChecks: undefined };
  assert.ok(api.createPublicPurchaseService({ ...options, passiveOnly: true }));
  assert.ok(api.createPurchaseService({ ...options, protocol: {} }));
});

test('prepare checks the mode privately and the own list before using a start', async t => {
  const w = world(t);
  for (const protocol of [undefined, null, 'unknown-private']) {
    await assert.rejects(w.prepare({ protocol }), { code: 'invalid_protocol', message: 'unknown purchase protocol ' + protocol });
    assert.equal(count(w, 'operations'), 0);
  }
  for (let i = 0; i < 6; i++) {
    w.remove();
    await assert.rejects(w.prepare(), refuse('admission_refused'));
    assert.equal(count(w, 'operations'), 0);
  }
  w.list.add(w.party, at);
  const first = await w.prepare();
  assert.ok(first.approvalUrl);
  w.remove();
  assert.equal((await w.prepare()).operation.id, first.operation.id);
  assert.equal(count(w, 'operations'), 1);
});

test('a pending Agreement shows its link and offers no approval', async t => {
  const w = world(t);
  w.seed('agreement_pending');
  assert.ok(w.status().approvalUrl);
  // The link opens the page for the Agreement step; an approval is still refused.
  assert.equal(w.portal().actionable, true);
  await assert.rejects(w.issue(), refuse('invalid_state'));
  await assert.rejects(w.service.approve(w.request), refuse('invalid_state'));
  assert.equal(count(w, 'challenges'), 0);
});

test('the Pay challenge uses the latest status inside the two-sided step', async t => {
  const w = world(t);
  const row = w.seed('awaiting_approval');
  w.beforeIssue = () => w.ops.transition(row.id, row.status, 'cancelled');
  await assert.rejects(w.issue(), refuse('invalid_state'));
  assert.equal(w.challenges.length, 0);
  assert.equal(w.get().status, 'cancelled');
});

test('the Pay challenge follows refresh and the gate with the original binding', async t => {
  for (const single of [true, false]) {
    const w = world(t, ':memory:', { single });
    const row = w.seed('awaiting_approval');
    w.refresh = async () => { await Promise.resolve(); w.calls.push(['refreshed']); };
    await w.issue();
    assert.deepEqual(names(w), single ? ['issue'] : ['refresh', 'refreshed', 'step', 'proof', 'list', 'credentials', 'issue']);
    assert.equal(w.calls.at(-1)[1], !single);
    assert.deepEqual(w.challenges[0].binding, api.approvalBinding(row));
  }
});

test('a missing gate and an incomplete Vet issue no challenges', async t => {
  const w = world(t);
  w.seed('awaiting_approval');
  w.vetRefusal = 'vet_not_passed';
  await assert.rejects(w.issue(), refuse('vet_not_passed'));
  const service = api.createPurchaseService({ ...w.options, protocol: { ...w.protocol, vetStep: undefined } });
  await assert.rejects(service.issueApprovalChallenge(w.request), refuse('two_sided_check_off'));
  assert.equal(w.challenges.length, 0);
});

test('Pay ends a proven unpaid order when admission or required standing ends', async t => {
  for (const reason of ['admission-ended', 'credential-ended']) {
    const w = world(t);
    if (reason === 'credential-ended') requireClaims(w, [at - 1]);
    w.seed('awaiting_approval');
    if (reason === 'admission-ended') w.remove();
    await assert.rejects(w.issue(), refuse(reason));
    assert.equal(count(w, 'challenges'), 0);
    assert.equal(w.get().status, 'cancelled');
    assert.equal(w.status().next, 'This purchase was cancelled because no payment was sent or because its payment transaction can no longer execute.');
    assert.equal(count(w), 0);
  }
});

test('a pending CREATE holds the account and wallet across its deadline', async t => {
  for (const anchor of [{ job: 'open' }, null, undefined]) {
    const w = world(t);
    const row = w.seed('agreement_pending', { end: at, anchor });
    assert.equal(w.status().operation.status, anchor ? row.status : 'expired');
    assert.equal(w.service.portalOperation(row.id, w.request.token).status, anchor ? row.status : 'expired');
    if (!anchor) assert.ok((await w.prepare()).created);
    else {
      await assert.rejects(w.prepare(), refuse('unpaid_purchase_account_limit'));
      await assert.rejects(w.prepare({ accountId: 'second' }), refuse('unpaid_purchase_wallet_limit'));
    }
  }
});

test('a held purchase stays open, non-actionable and counted at every unpaid stage', async t => {
  for (const status of ['agreement_pending', 'awaiting_approval', 'approved']) {
    for (const proof of [false, 'throw', undefined, true]) {
      const w = world(t);
      const row = w.seed(status, { end: at });
      if (proof === undefined) delete w.checks.provenUnpaid;
      else w.proof = proof;
      if (proof === true) {
        assert.equal(w.status().operation.status, 'expired');
        assert.ok((await w.prepare({ accountId: 'second' })).created);
        continue;
      }
      for (const view of [w.status(), w.portal()]) {
        assert.deepEqual([view.next, view.held, view.actionable], [api.PURCHASE_HELD, true, false]);
      }
      assert.equal(w.service.portalOperation(row.id, w.request.token).status, status);
      await assert.rejects(w.prepare(), refuse('unpaid_purchase_account_limit'));
      assert.equal(w.get().status, status);
    }
  }
});

test('an ordinary fixed price skips the two-sided handoff check', async t => {
  const w = world(t, ':memory:', { single: true });
  w.seed();
  w.vetRefusal = 'vet_not_passed';
  assert.ok((await w.handout()).payload);
  assert.equal(names(w).includes('step'), false);
  assert.equal(count(w), 1);
});

test('retrying the checks cannot extend an unpaid fixed price beyond 30 minutes', async t => {
  t.mock.method(performance, 'now', () => 0);
  const w = world(t);
  const { expiresAt } = w.seed('awaiting_approval');
  assert.equal(api.PURCHASE_APPROVAL_TTL_MS, 30 * 60 * 1000);
  w.vetRefusal = 'vet_not_passed';
  await assert.rejects(w.issue(), refuse('vet_not_passed'));
  w.time = at + api.PURCHASE_APPROVAL_TTL_MS - 1;
  assert.equal(w.status().operation.status, 'awaiting_approval');
  assert.equal(w.get().expiresAt, expiresAt);
  w.time++;
  assert.equal(w.status().operation.status, 'expired');
  assert.equal(count(w), 0);
});

test('approval expiry frees both places at the earlier deadline unless coordinates exist', async t => {
  t.mock.method(performance, 'now', () => 0);
  for (const end of [at + 50000, at + 1800000]) {
    const w = world(t);
    const row = w.seed('approved', { end });
    w.time = Math.min(end, at + 900000) - 1;
    assert.equal(w.status().operation.status, 'approved');
    await assert.rejects(w.prepare({ accountId: 'second' }), refuse('unpaid_purchase_wallet_limit'));
    w.time++;
    assert.equal(w.status().operation.status, 'expired');
    assert.equal(w.get().status, 'approved');
    assert.ok((await w.prepare({ accountId: 'second' })).created);
    w.service.portalOperation(row.id, w.request.token);
    assert.equal(w.ops.history(row.id).at(-1).data.reason, 'payment time over');
  }
  const w = world(t);
  w.seed();
  w.verify = () => { w.time += 900000; };
  assert.equal((await w.handout()).refused, 'pay_time_over');
  assert.equal(count(w), 0);
});

test('the transaction reads admission after verification and closes only with proof', async t => {
  for (const timing of ['before', 'during', 'declined']) {
    const w = world(t);
    w.seed();
    if (timing === 'before') w.remove();
    else w.verify = w.remove;
    w.decline = timing === 'declined';
    const result = await w.handout();
    assert.deepEqual([result.refused, result.payload, result.refusal], ['admission_ended', null, w.decline ? api.PURCHASE_HELD : 'Nothing was paid.']);
    assert.equal(w.get().status, w.decline ? 'approved' : 'cancelled');
    assert.equal(count(w), 0);
    assert.deepEqual(w.calls.slice(-4), ['proof', 'list', 'journal', 'admission-ended'].map(name => [name, true]));
    w.verify = null;
    w.list.add(w.party, at);
    if (!w.decline) assert.ok((await w.prepare()).created);
  }
});

test('unreadable admission can recover at the challenge and the handout', async t => {
  const w = world(t);
  w.seed('awaiting_approval');
  w.admission = 'unknown';
  await assert.rejects(w.issue(), refuse('admission_unknown'));
  assert.equal(w.challenges.length, 0);
  w.admission = null;
  const challengeId = await w.issue();
  w.admission = 'unknown';
  const refused = await w.service.approve({ ...w.request, challengeId, signature: 'test' });
  assert.deepEqual([refused.refused, refused.payload, refused.refusal], ['admission_unknown', null, api.OWN_LIST_UNREADABLE]);
  assert.equal(count(w), 0);
  assert.equal(w.get().status, 'approved');
  w.admission = null;
  assert.ok((await w.handout()).payload);
});

test('missing payment proof and conflicting coordinates hold without a list read', async t => {
  for (const proof of [false, 'throw', 'saved']) {
    const w = world(t);
    const row = w.seed();
    if (proof === 'saved') {
      await w.handout();
      w.db.prepare("UPDATE operations SET status = 'approved' WHERE id = ?").run(row.id);
      w.calls.length = 0;
    } else w.proof = proof;
    w.remove();
    const result = await w.handout();
    assert.deepEqual([result.refused, result.refusal, result.payload], ['payment_state_unknown', api.PURCHASE_HELD, null]);
    assert.equal(names(w).includes('list'), false);
    assert.equal(count(w), proof === 'saved' ? 1 : 0);
    w.time += 1800001;
    assert.equal(w.status().operation.status, 'approved');
  }
});

test('required standing uses the shared clock, inclusive end and group decisions', async t => {
  t.mock.method(performance, 'now', () => 0);
  const good = at + 1, old = at - 1;
  for (const [ends, members, groups, expected] of [
    [[good]], [[at]], [[old], [domain], null, 'credential_out_of_date'], [[], [domain], null, 'credential_state_unknown'],
    [[old], []], [[], []], [[], [{ scheme: 'cci-web2', verificationRequired: false }]], [[old, good]],
    [[old], [lei, domain], null, 'credential_state_unknown'], [[old], [domain, lei], null, 'credential_state_unknown'],
    [[old], [], [[domain, lei]], 'credential_state_unknown'], [[good], [], [[domain, lei]]],
    [null, [domain], null, 'credential_state_unknown'],
  ]) {
    const w = world(t);
    requireClaims(w, ends ?? [good], members, groups);
    if (!ends) w.read.judgedAt = at + 1;
    w.seed();
    const result = await w.handout();
    assert.equal(w.judged, at);
    assert.equal(result.refused, expected, JSON.stringify([ends, members, groups]));
    assert.equal(count(w), expected ? 0 : 1);
    assert.equal(w.get().status, !expected ? 'payment_handoff' : expected === 'credential_out_of_date' ? 'cancelled' : 'approved');
    if (expected) assert.equal(result.payload, null);
  }
});

test('another connection cannot remove the seller between admission and the saved handout', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'purchase-checks-'));
  const file = join(dir, 'purchase.db');
  const w = world(t, file);
  const observer = new DatabaseSync(file);
  t.after(() => { observer.close(); rmSync(dir, { recursive: true }); });
  w.seed();
  w.duringRead = () => assert.throws(() => observer.exec('DELETE FROM own_list'), /locked/);
  assert.ok((await w.handout()).payload);
  assert.deepEqual(w.calls.slice(-5), ['proof', 'list', 'credentials', 'receipt', 'proof'].map(name => [name, true]));
  assert.equal(observer.prepare('SELECT status FROM operations JOIN write_coordinates ON operation_id=id').get().status, 'payment_handoff');
  observer.exec('DELETE FROM own_list');
  w.calls.length = 0;
  assert.equal((await w.handout()).payload, null);
  assert.equal(w.status().operation.status, 'payment_handoff');
  assert.ok(w.portal().actionable);
  assert.deepEqual(w.calls, []);
  assert.equal(count(w), 1);
});

test('owner cancellation keeps the operator proof only when the payment can never run', async t => {
  for (const outcome of ['cancelled', 'consumed', 'unknown']) {
    const w = world(t);
    const row = w.seed();
    await w.handout();
    w.cancelled = outcome === 'cancelled';
    const consumed = outcome === 'consumed';
    if (consumed) {
      w.nonce++;
      w.refused = { consumer: { hash: 'd'.repeat(64), sameTerms: false } };
    }
    const result = await w.cancel();
    assert.equal(result.operation.status, { unknown: 'payment_uncertain', consumed: 'payment_handoff', cancelled: 'cancelled' }[outcome]);
    assert.equal(result.cancelled, outcome === 'cancelled');
    const { payloadHash, nonceFence, expectedNonce } = w.coordinates.get(row.id);
    const last = w.ops.history(row.id).at(-1);
    assert.deepEqual(last.data.sourceCancelProof, outcome !== 'cancelled' ? undefined : {
      kind: 'operator-source-cancelled', payloadHash, nonceFence, expectedNonce, chainNonce: w.nonce,
    });
    // Another write used the number. That alone does not show that this payment can never run.
    if (consumed) assert.deepEqual([last.type, last.data.consumedBy, last.data.nonce], ['cancel_deferred', 'd'.repeat(64), w.nonce]);
  }
});

test('a payment included after removal from the own list settles once', async t => {
  const w = world(t);
  const row = w.seed();
  const blockNumber = 103;
  w.checks.finalResultFrom = 101;
  const { payload } = await w.handout();
  const signed = signedTransfer(walletPaymentContent(payload.content), parties.buyer);
  const { hash: txHash } = signed;
  const { from, target, amountOs } = w.coordinates.get(row.id);
  w.remove();
  w.calls.length = 0;
  w.chain.observeTransfer = () => ({ status: 'pending', txHash });
  await w.service.reportWalletResult({ ...w.request, txHash });
  const body = nodeTransactionAnswer(signed, { blockNumber });
  w.chain.observeTransfer = () => withTransaction({ status: 'included', execution: 'executed', nonce: signed.content.nonce,
    txHash, blockNumber, includedAt: at + 1000, payer: from, payee: target, amountOs }, body);
  w.chain.getTransaction = () => structuredClone(body);
  w.issuedPayment = (_op, hash) => (hash === txHash ? { status: 'issued', hash: txHash, signedTransaction: signed } : { status: 'unknown' });
  w.checks.provePayment = query => query.txHash === txHash && query.blockNumber === blockNumber && query.proofStart.height === 100
    ? { state: 'listed', txHash, block: { height: blockNumber, hash: 'c'.repeat(64) } } : null;
  await w.service.verifyDeal({ accountId: row.accountId, operationId: row.id });
  assert.equal(w.status().operation.status, 'settled_verified');
  assert.deepEqual(w.calls, []);
  assert.equal(w.ops.history(row.id).filter(event => event.type === 'settled_verified').length, 1);
});

test('unknown payment state keeps an owner cancellation and a changed listing open', async t => {
  const w = world(t);
  w.seed();
  w.proof = false;
  const rows = () => ['operations', 'operation_events', 'approvals', 'write_coordinates', 'wallet_nonce_consumptions']
    .map(table => [table, w.db.prepare(`SELECT * FROM ${table}`).all()]);
  const before = rows();
  await assert.rejects(w.cancel(), { code: 'unresolved_payment', message: 'Payment status is unknown. Keep this purchase open and check again.' });
  assert.equal(w.get().status, 'approved');
  assert.deepEqual(rows(), before);
  assert.deepEqual([names(w), w.challenges.length, w.options.accounts.listWallets()], [['proof'], 0, [{ address: w.wallet }]]);
  w.options.verifier.verify = () => ({ transactable: true, contentHash: 'changed' });
  assert.equal((await w.handout()).payload, null);
  assert.equal(w.get().status, 'approved');
});

for (const port of handoutReads) {
  test(`an inconclusive ${port} keeps the approval and records a refusal`, async t => {
    const more = {
      walletFactsSync: [{ signed: 'unknown', claim: 'none' }, { signed: 'none', claim: 'present' }, { signed: 'none' }],
      closeUnpaid: ['after write', { closed: true }, { closed: 1 }],
      getAddressNonce: [null, -1, 0.1, Number.MAX_SAFE_INTEGER],
      nativePaymentTermsCancelled: [null, 0],
    };
    const [code, text] = refusalFor(port);
    for (const answer of ['throw', 'unreadable', 'late', ...(more[port] ?? [])]) {
      const w = world(t), { id } = w.seed();
      interruptRead(w, port, answer);
      const result = await w.handout();
      w.finish?.();
      await Promise.resolve();
      assert.equal(w.interrupted, true);
      assert.deepEqual([result.refused, result.refusal, result.payload], [code, text, null], JSON.stringify(answer));
      assert.equal(result.operation.status, 'approved');
      assert.equal(w.get().status, 'approved');
      assert.deepEqual(w.ops.history(id).map(e => e.type), ['created', 'handoff_refused']);
      assert.deepEqual(w.ops.history(id).at(-1).data, { reason: code });
      assert.equal(count(w), 0);
      assert.equal(w.challenges.length, 0);
      if (port === 'walletFactsSync') assert.ok(!names(w).includes('admission-ended'));
    }
  });
}

test('rejected asynchronous checks leave the purchase open', async t => {
  for (const port of handoutReads.slice(0, 10)) {
    const w = world(t);
    w.seed();
    interruptRead(w, port, 'reject');
    const result = await w.handout();
    assert.deepEqual([result.refused, result.refusal], refusalFor(port));
    assert.equal(w.get().status, 'approved');
    assert.equal(count(w), 0);
  }
});

test('a late receipt hands out nothing and ends the unpaid approval at its deadline', async t => {
  const w = world(t);
  w.seed();
  w.protocol.assertSellerReceiptReservation = () => { if (inTransaction(w.db)) w.time += 900000; };
  const result = await w.handout();
  assert.deepEqual([result.refused, result.payload, result.operation.status], ['pay_time_over', null, 'expired']);
  assert.equal(count(w), 0);
  // Without the proof that nothing was paid the purchase stays held.
  const held = world(t);
  held.seed();
  held.protocol.assertSellerReceiptReservation = () => { if (inTransaction(held.db)) { held.time += 900000; held.proof = false; } };
  const kept = await held.handout();
  assert.deepEqual([kept.refused, kept.payload, kept.operation.status], ['payment_state_unknown', null, 'approved']);
  assert.equal(count(held), 0);
});

test('a payment stays open until the wallet and its nonce give matching cancellation evidence', async t => {
  for (const [port, answers] of [
    ['getAddressNonce', ['throw', 'late', -1, 'unreadable', 6]],
    ['nativePaymentClaimed', ['throw', 'late', undefined]],
    ['cancelNativePayment', ['throw', { cancelled: 'unknown' }, { cancelled: true, claimed: true }]],
    ['nativePaymentRefused', ['throw', 'late', { consumer: { hash: 'unknown', sameTerms: false } }]],
  ]) {
    for (const answer of answers) {
      const w = world(t), { id } = w.seed();
      assert.ok((await w.handout()).payload);
      w.cancelled = port !== 'nativePaymentRefused';
      if (!w.cancelled) w.nonce++;
      interruptRead(w, port, answer);
      // A read that fails is told as that failure. The purchase stays held either way.
      const result = await w.cancel().catch(error => ({ cancelled: false, error }));
      w.finish?.();
      assert.equal(w.interrupted, true);
      assert.equal(result.cancelled, false);
      if (result.error) assert.ok(['throw', 'late'].includes(answer), result.error.stack);
      assert.ok(['payment_handoff', 'payment_uncertain'].includes(w.get().status));
      assert.ok(!w.ops.history(id).some(e => e.data.sourceCancelProof));
      assert.equal(count(w), 1);
    }
  }
});

test('the inactive route keeps the missing Agreement mode refusal', async t => {
  const w = world(t, ':memory:', { single: true });
  const service = api.createPurchaseService({ ...w.options, protocol: { ...w.protocol, vetStep: undefined } });
  await assert.rejects(service.prepare({ accountId: 'owner', listingId: 'item', idempotencyKey: 'one' }), refuse('agreement_required'));
  assert.equal(count(w, 'operations'), 0);
});
