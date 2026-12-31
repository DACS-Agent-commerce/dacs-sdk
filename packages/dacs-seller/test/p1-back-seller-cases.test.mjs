import test from 'node:test';
import DatabaseSync from 'better-sqlite3';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import fs, { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as core from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, completeWireEffect, inspectWireOperation, openWireRequestJournal } from '@kynesyslabs/dacs/wire';
import { journalStore, reserveEffect } from '../../../dist/wire/journal.js';
import { createAbandonedPurchaseState, operationStateForAbandonment, ABANDONED_PURCHASE_MS } from '../src/dacs/abandoned-purchase.mjs';
import { hasEveryPaymentRecord, missingDeliveryRecords } from '../src/dacs/payment-phase.mjs';
import { contributionVerifier, listingPin } from '../src/dacs/purchase-protocol.mjs';
import { createNativePaymentEvidenceConsumer, NATIVE_PAYMENT_EVIDENCE } from '../src/dacs/native-payment-evidence-consumer.mjs';
import { agreementCreateProjection as projection } from './helpers/agreement-create-projection.mjs';
import { scriptedDemosNode } from './helpers/native-payment-node.mjs';
import { readInactiveForkNetworkInfo } from './helpers/network-info.mjs';
import { JOB, NOW, buyer, seller, fixtureRecord } from './helpers/protocol-fixture.mjs';
import { loadRecoveryStart, RECOVERY_PROFILE } from './helpers/seller-recovery-profile.mjs';

await loadRecoveryStart();
const { refusedEarlyCommitment } = await import('./helpers/refused-early-commitment.mjs');
const { commitmentFixture: createCommitmentFixture } = await import('./helpers/commitment-fixture.mjs');
const { deliveryPaymentCheck } = await import('./helpers/delivery-payment-check.mjs');
const { createPaymentEvidenceWalletJournal } = await import('../src/dacs/payment-evidence-wallet-journal.mjs');
const { createOpenPaymentPass } = await import('../src/dacs/seller-open-payments.mjs');
const { SELLER_EFFECT_ROUTES } = await import('../src/dacs/seller-effect-routes.mjs');
const { createSellerDurableState, SELLER_STATE_SIGNING_DOMAIN } = await import('../src/dacs/seller-durable-state.mjs');

const JOB_PREFIX = JOB.slice(0, -1);
const OTHER_TX_HASH = 'f'.repeat(64);
const earlyInput = agreement => ({ jobId: agreement.jobId, agreement, signedProjection: projection(agreement) });
const wallet = key => ({ ...key, signWallet: bytes => '0x' + key.signBytes(Buffer.from(bytes)).toString('hex') });

async function nextEarlyOrder(f, agent, jobId) {
  f.local.controls.timestamp = f.config.now();
  const request = await f.proposal(agent, jobId);
  const response = await agent.receiveProposal(request);
  assert.equal(response.disposition, 'complete', response.reason);
  const agreement = await core.finalizeFixedPriceAgreementContributions(
    request.proposal.plan,
    [request.proposal.buyerContribution, response.contribution],
    contributionVerifier,
  );
  return earlyInput(agreement);
}

function abandonmentReader(agent, deadline, nowMs) {
  return commitmentStep => createAbandonedPurchaseState({
    admissionRecord: () => ({ state: 'settled', admittedAt: NOW }),
    operationState: ({ path }) => (path.startsWith('/dacs/v1/commitments') ? commitmentStep : 'completed'),
    retainsCommitmentWork: agent.retainsCommitmentWork,
    holdsPayment: () => false,
    retainsOrder: job => agent.stageOf(job) !== null,
    agreementDeadline: () => deadline,
    now: () => nowMs,
  });
}

// Rule (a): a signed CREATE that the node refused stays held at the margin.
// Its ONLY way out is the full window proof for exactly this transaction hash.
for (const vetMode of ['counterparty', 'tp1-g3-orchestrator']) {
  test(`(a) refused signed CREATE at margin ends only on exact-hash full window proof (vetMode=${vetMode})`, async t => {
    const { publisher, f, resends, agreement, use, over, refusedHash, refusedNonce } = await refusedEarlyCommitment(t, vetMode, vetMode === 'counterparty' ? RECOVERY_PROFILE : undefined);
    const { deadline } = agreement.terms;
    const baseBinding = publisher.source.binding;
    // Prepare the next purchase once so repeated blocked attempts do not hit the
    // buyer challenge issuance rate limit.
    let next;
    const assertStillHeld = async (agent, label) => {
      assert.equal(agent.retainsCommitmentWork(JOB), true, `${label}: remains held`);
      assert.equal(publisher.captured.length, 1, `${label}: no second wallet signature`);
      assert.deepEqual(resends, [], `${label}: no resend`);
      assert.equal(f.local.writes.length, 0, `${label}: no local write`);
      next ??= await nextEarlyOrder(f, agent, `${JOB_PREFIX}B`);
      await assert.rejects(agent.commitOnSignature(next), { code: 'seller_signature_buyer_unresolved' }, `${label}: next purchase stays blocked`);
      const reader = abandonmentReader(agent, deadline, Math.max(deadline, NOW + ABANDONED_PURCHASE_MS));
      assert.equal(reader('ended')({ jobId: JOB }), null, `${label}: not abandoned while held`);
    };

    // 1. Move to the signing margin: time alone does not end it.
    f.advance(deadline - f.config.now() - 59_999);
    let agent = await f.open();
    await assert.rejects(agent.commitOnSignature(earlyInput(agreement)), { code: 'commitment_failed' });
    await assertStillHeld(agent, 'at margin');

    f.advance(10_000);
    await assert.rejects(agent.commitOnSignature(earlyInput(agreement)), { code: 'commitment_failed' });
    await assertStillHeld(agent, 'time alone');

    // 2. A restart does not end it.
    agent.close();
    agent = await f.open();
    await assert.rejects(agent.commitOnSignature(earlyInput(agreement)), { code: 'commitment_failed' });
    await assertStillHeld(agent, 'after restart');

    // 3a. Proof that another transaction used the nonce does not end it.
    use(refusedNonce());
    await assert.rejects(agent.commitOnSignature(earlyInput(agreement)), { code: 'commitment_failed' });
    await assertStillHeld(agent, 'other tx used nonce');

    // 3b. A full window proof for another hash does not end it.
    publisher.source.binding = async query => (
      query.hash === refusedHash()
        ? { disposition: 'failed', hash: OTHER_TX_HASH, nonce: refusedNonce(), noResend: true, resolved: true, neverExecuted: true }
        : baseBinding(query)
    );
    await assert.rejects(agent.commitOnSignature(earlyInput(agreement)), { code: 'commitment_failed' });
    await assertStillHeld(agent, 'proof of another hash');

    // 4. An incomplete window proof for the exact hash does not end it.
    publisher.source.binding = async query => (
      query.hash === refusedHash()
        ? { disposition: 'failed', hash: refusedHash(), nonce: refusedNonce(), noResend: true, resolved: false, neverExecuted: false }
        : baseBinding(query)
    );
    await assert.rejects(agent.commitOnSignature(earlyInput(agreement)), { code: 'commitment_failed' });
    await assertStillHeld(agent, 'incomplete window');

    // A closing block with an unknown build cannot prove the last possible inclusion.
    publisher.source.binding = baseBinding;
    await over();
    const rows = (await publisher.sourceJournal.entries()).filter(([, row]) => row.hash === refusedHash() && row.closing);
    assert.ok(rows.length);
    for (const [key, row] of rows) {
      await publisher.sourceJournal.put(key, { ...row, closing: { ...row.closing, build: '0.9.8' } });
    }
    await assert.rejects(agent.commitOnSignature(earlyInput(agreement)), { code: 'commitment_failed' });
    await assertStillHeld(agent, 'unknown closing build');

    // 5. Full window proof for the exact hash ends it once.
    for (const [key, row] of rows) await publisher.sourceJournal.put(key, row);
    await assert.rejects(agent.commitOnSignature(earlyInput(agreement)), { code: 'agreement_deadline_passed' });
    assert.equal(agent.retainsCommitmentWork(JOB), false, 'exact-hash full window proof releases the hold');
    assert.equal(publisher.captured.length, 1, 'release signs nothing new');
    assert.deepEqual(resends, [], 'release sends nothing again');

    const sessionSignsAfterRelease = f.signed.filter(text => text.includes('"kind":"session"') && text.includes(JOB)).length;
    await assert.rejects(agent.commitOnSignature(earlyInput(agreement)), { code: 'agreement_deadline_passed' });
    assert.equal(agent.retainsCommitmentWork(JOB), false, 'remains released after repeat');
    assert.equal(
      f.signed.filter(text => text.includes('"kind":"session"') && text.includes(JOB)).length,
      sessionSignsAfterRelease,
      'ends once: repeat does not write another session release',
    );
    agent.close();

    // 6. After restart, the hold stays ended and the next purchase starts.
    agent = await f.open({ nativeArtifactAnchor: f.native });
    assert.equal(agent.retainsCommitmentWork(JOB), false, 'stays released across restart');
    const reader = abandonmentReader(agent, deadline, Math.max(deadline, NOW + ABANDONED_PURCHASE_MS));
    assert.equal(reader('ended')({ jobId: JOB }), 'aborted-by-self');
    assert.equal(reader('completed')({ jobId: JOB }), null, 'an answered commitment needs its saved proof');

    f.local.controls.timestamp = f.config.now();
    assert.equal((await agent.commitOnSignature(next)).status, 'commitment-held');
    assert.equal(f.local.writes.length, 1, 'next purchase writes one commitment');
    assert.equal(publisher.captured.length, 1, 'refused first CREATE was signed once');
    assert.deepEqual(resends, []);
  });
}

async function openCompletedPaymentFixture(t, { deliveryEvidenceEnabled = false, wire = true } = {}) {
  const f = await createCommitmentFixture(t, {
    vetMode: 'counterparty',
    recoveryProfile: RECOVERY_PROFILE,
    deferPaymentEvidence: true,
  });
  const sellerKey = wallet(seller);
  const node = scriptedDemosNode(f.config.now, { buyer: wallet(buyer), onApply: () => f.advance(2_000) });
  const signed = [];
  const evidence = [], broadcasts = [];
  const directory = join(f.dir, '..');
  const wireDir = mkdtempSync(join(tmpdir(), 'TEST-p1-back-wire-'));
  t.after(() => rmSync(wireDir, { recursive: true, force: true }));
  const journal = wire ? openWireRequestJournal(wireDir, { leaseMs: 300_000, clock: f.config.now }) : null;
  const delivery = deliveryPaymentCheck({
    phase: 'included',
    directory,
    current: () => ({ node, sellerKey }),
    signed,
    onKept() {},
  });
  const evidenceJournal = createPaymentEvidenceWalletJournal({
    path: join(directory, 'evidence.sqlite'),
    readNetworkInfo: readInactiveForkNetworkInfo,
    readAccountNonce: async () => ({ nonce: node.accountNonce(sellerKey.address), blockHeight: node.blockHeight() }),
    readTransactionState: async ({ txHash }) => ({ state: node.transactionState(txHash), checkedThroughBlock: node.blockHeight() }),
    signCreate: async input => {
      const tx = node.create(sellerKey, input);
      evidence.push(tx.hash);
      return { signedTransaction: JSON.stringify(tx), txHash: tx.hash, nonce: tx.content.nonce };
    },
    broadcast: async ({ signedTransaction }) => { broadcasts.push(JSON.parse(signedTransaction).hash); node.receive(signedTransaction); },
  });
  t.after(() => { evidenceJournal.close(); delivery.wallet.close(); });
  Object.assign(f.config, {
    deliveryEvidenceEnabled,
    nativeDemDelivery: delivery.capability('TEST-admission'),
    resumeDeliverableCreate: delivery.wallet.resume,
    nativePaymentEvidence: createNativePaymentEvidenceConsumer({
      rpcUrl: node.rpcUrl,
      fetchImpl: node.fetchImpl,
      anchorEvidence: evidenceJournal.anchorEvidence,
    }),
    reconcilePaymentEvidence: evidenceJournal.reconcilePaymentEvidence,
    twoSided: () => ({ beforeSigning() {}, commitmentStart: () => ({ height: 0 }), finalResultFrom: 'not-active', listed: async () => true }),
  });

  const { agent, agreement } = await f.prepare();
  assert.equal((await agent.commit({ jobId: JOB })).status, 'committed');

  const openDurable = () => createSellerDurableState({ dir: f.dir, integritySigner: f.config.signer, listingPin: listingPin(f.listing) });
  const snapshotSession = async () => {
    const state = await openDurable();
    try { return structuredClone(state.loadSession(JOB)); } finally { state.close(); }
  };
  const restoreSession = async session => {
    const state = await openDurable();
    try { await state.withJob(JOB, () => state.saveSession(session)); } finally { state.close(); }
  };

  const [whole, fraction = ''] = agreement.terms.price.amount.split('.');
  const txHash = node.pay({
    from: buyer.address,
    to: agreement.terms.payoutBindings[0].payeeAddress,
    amountOs: (BigInt(whole) * 10n ** 9n + BigInt(fraction.padEnd(9, '0'))).toString(),
  });
  f.advance(node.latestBlockMs() - f.config.now());
  const payment = { jobId: JOB, txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE };

  const target = path => ({ jobId: JOB, seller: seller.claim, path });
  const completeWire = (path, outcome) => {
    const t = target(path);
    const effect = reserveEffect(journalStore(journal), {
      ...t,
      key: core.contentHash({ t }),
      binding: core.contentHash(t),
      requestHash: core.contentHash({ jobId: JOB, path }),
    });
    completeWireEffect(journal, effect, { status: 200, text: JSON.stringify(outcome) });
  };
  const hostFinishedOrder = currentAgent => {
    const session = currentAgent.durableSessionOf(JOB);
    return session?.settlementBound === true && hasEveryPaymentRecord(session)
      && (!(deliveryEvidenceEnabled || session.deliveryEvidenceWork) || Boolean(session.deliveryEvidenceWork?.receipt));
  };
  const hostAbandonmentState = currentAgent => createAbandonedPurchaseState({
    admissionRecord: () => ({ state: 'settled', admittedAt: NOW, contextOutcome: 'success' }),
    now: () => Math.max(agreement.terms.deadline, NOW + ABANDONED_PURCHASE_MS),
    agreementDeadline: currentAgent.retainedAgreementDeadline,
    retainsCommitmentWork: currentAgent.retainsCommitmentWork,
    holdsPayment: jobId => currentAgent.retainsPaymentWork(jobId) || currentAgent.holdsRecordedPayment(jobId),
    retainsOrder: jobId => currentAgent.stageOf(jobId) !== null,
    operationState: ({ jobId, path }) => {
      const view = inspectWireOperation(journal, { jobId, seller: seller.claim, path });
      if (path === DACS_SELLER_HTTP_PATHS.payments && view.state === 'completed' && hostFinishedOrder(currentAgent)) {
        const session = currentAgent.durableSessionOf(jobId);
        if (session?.nativeEvidenceWork && session.deliveryReady && session.settlementCredit !== 'indeterminate') {
          return 'completed';
        }
      }
      return operationStateForAbandonment(path, view);
    },
  })({ jobId: JOB });

  return {
    f,
    agent,
    agreement,
    node,
    journal,
    delivery,
    signed,
    evidence, broadcasts,
    payment,
    snapshotSession,
    restoreSession,
    completeWire,
    hostFinishedOrder,
    hostAbandonmentState,
  };
}

// Rule (b), way out 1: a payment answer "completed" without local delivery records
// stays open, never aborted-by-self; delivery and payment are read from journal and
// chain, then the order is finished without sending, signing or delivering twice.
for (const restart of [false, true]) {
  test(`(b1) completed payment without local delivery records finishes from journal and chain (restart=${restart})`, async t => {
    const fx = await openCompletedPaymentFixture(t);
    const { f, agreement, node, journal, delivery, signed, evidence, payment, snapshotSession, restoreSession, completeWire, hostFinishedOrder, hostAbandonmentState } = fx;
    let current = fx.agent;
    const prePayment = await snapshotSession();
    assert.equal(prePayment.deliveryReady, undefined);
    assert.equal(prePayment.nativeEvidenceWork, undefined);

    // First complete the real delivery + payment evidence + wire journal entries.
    const path = DACS_SELLER_HTTP_PATHS.payments;
    const delivered = await current.submitPayment(payment);
    assert.equal(delivered.status, 'payment-evidenced');
    assert.equal(hasEveryPaymentRecord(current.durableSessionOf(JOB)), true);
    assert.deepEqual([signed.length, delivery.state.sends, evidence.length, node.applied.length], [1, 1, 1, 2]);
    completeWire(DACS_SELLER_HTTP_PATHS.proposals, { disposition: 'complete' });
    completeWire(DACS_SELLER_HTTP_PATHS.commitments, { status: 'committed' });
    completeWire(path, delivered);
    assert.equal(inspectWireOperation(journal, { jobId: JOB, seller: seller.claim, path }).state, 'completed');

    // Simulate an older local snapshot that lost local delivery records while the wire
    // journal, wallet journals and chain still hold the completed payment and delivery.
    current.close();
    await restoreSession(prePayment);
    current = await f.open();
    assert.equal(current.durableSessionOf(JOB).deliveryReady, undefined);
    assert.equal(current.durableSessionOf(JOB).nativeEvidenceWork, undefined);
    assert.equal(hostFinishedOrder(current), false);
    assert.equal(hostAbandonmentState(current), null, 'stays open without local delivery records');
    assert.notEqual(hostAbandonmentState(current), 'aborted-by-self');

    if (restart) {
      current.close();
      current = await f.open();
      assert.equal(hostAbandonmentState(current), null, 'stays open across restart');
      assert.notEqual(hostAbandonmentState(current), 'aborted-by-self');
    }

    // Re-read delivery and payment from journal and chain to finish the order.
    let outcome;
    const recovered = await current.submitPayment(payment, { transport: {
      path, check() {}, settle(value) { outcome = value; },
    } });
    assert.equal(recovered.status, 'payment-evidenced', recovered.reason);
    assert.equal(hasEveryPaymentRecord(current.durableSessionOf(JOB)), true);
    assert.equal(hostFinishedOrder(current), true);
    assert.equal(hostAbandonmentState(current), 'finalised');
    const answer = { ...outcome, text: JSON.stringify(recovered) };
    const final = outcome.status === 200 && !outcome.retry && !outcome.noEffect; // seller-http routeEvidence
    assert.equal(SELLER_EFFECT_ROUTES[path].endAfter(answer, { retained: 'work' }).kind, 'open');
    assert.equal(SELLER_EFFECT_ROUTES[path].endAfter(answer, { retained: 'work', final }).kind, 'outcome');
    assert.deepEqual(
      [signed.length, delivery.state.sends, evidence.length, node.applied.length],
      [1, 1, 1, 2],
      'nothing sent, signed or delivered twice',
    );
    assert.equal(agreement.jobId, JOB);
  });
}

// Rule (b), way out 2: a payment answer "completed" without local delivery records
// (and without delivery/payment readable on journal and chain) stays open, is NEVER
// aborted-by-self, and is named to the operator by the host's open-payment pass.
for (const restart of [false, true]) {
  test(`(b2) completed payment without recoverable delivery stays open and is named to operator (restart=${restart})`, async t => {
    const fx = await openCompletedPaymentFixture(t);
    const { f, node, journal, delivery, signed, evidence, completeWire, hostFinishedOrder, hostAbandonmentState } = fx;
    let current = fx.agent;
    const path = DACS_SELLER_HTTP_PATHS.payments;
    completeWire(DACS_SELLER_HTTP_PATHS.proposals, { disposition: 'complete' });
    completeWire(DACS_SELLER_HTTP_PATHS.commitments, { status: 'committed' });
    completeWire(path, { status: 'delivered' });
    assert.equal(inspectWireOperation(journal, { jobId: JOB, seller: seller.claim, path }).state, 'completed');
    assert.equal(hostFinishedOrder(current), false);
    assert.equal(hostAbandonmentState(current), null, 'stays open without local delivery records');
    assert.notEqual(hostAbandonmentState(current), 'aborted-by-self');

    if (restart) {
      current.close();
      current = await f.open();
      assert.equal(hostFinishedOrder(current), false);
      assert.equal(hostAbandonmentState(current), null, 'stays open across restart');
      assert.notEqual(hostAbandonmentState(current), 'aborted-by-self');
    }

    const lines = [];
    t.after(captureDiagnostics(lines));

    const tracked = [];
    const runPass = createOpenPaymentPass({
      agent: current,
      wire: { signer: { claim: seller.claim }, journal, now: f.config.now, ready: () => true, stopped: () => false },
      commands: { jobs: () => [JOB], ofJob: () => [], sessionEnded: () => true },
      finishAccepted: async () => { assert.fail('must not finish without verified delivery and payment'); },
      trackWork: fn => { const work = fn(); tracked.push(work); return work; },
      releaseUnits: () => { assert.fail('must not release units without verified delivery and payment'); },
    });
    await runPass();
    await Promise.all(tracked);

    assert.equal(hostAbandonmentState(current), null, 'still open after open-payment pass');
    assert.notEqual(hostAbandonmentState(current), 'aborted-by-self');
    assert.deepEqual(
      [signed.length, delivery.state.sends, evidence.length, node.applied.length],
      [0, 0, 0, 0],
      'nothing sent, signed or delivered',
    );
    assert.ok(
      lines.some(line => line.includes(JOB)),
      `operator diagnostics must name job ${JOB}; observed: ${JSON.stringify(lines)}`,
    );
  });
}

// The original b2 wire answer has no local payment claim at all. Here a real
// synthetic payment has been consumed and both CREATEs have been included.
// seller-diagnostics writes directly to fd 2 and serializes via the callback.
function captureDiagnostics(lines) {
  const write = fs.write;
  fs.write = (fd, line, ...args) => {
    if (fd !== 2) return write(fd, line, ...args);
    lines.push(String(line));
    args.at(-1)(null, Buffer.byteLength(line));
  };
  return () => { fs.write = write; };
}

async function heldDiagnostics(current, { journal, f }) {
  const lines = [], restore = captureDiagnostics(lines);
  const forbidden = () => assert.fail('a completed wire attempt cannot authorize another effect');
  try {
    const sweep = createOpenPaymentPass({
      agent: current,
      wire: { signer: { claim: seller.claim }, journal, now: f.config.now, ready: () => true, stopped: () => false },
      commands: { jobs: () => [JOB], ofJob: () => [], sessionEnded: () => true },
      finishAccepted: forbidden, releaseUnits: forbidden, trackWork: fn => fn(),
    });
    await sweep();
    await sweep();
  } finally { restore(); }
  return lines.filter(line => line.includes(JOB));
}

async function nextPaidPurchase(current, fx, priorDeliveries = 1) {
  const { f, node, signed, payment } = fx;
  const jobId = JOB_PREFIX + 'B';
  const { agreement } = await nextEarlyOrder(f, current, jobId);
  f.controls.agreement = fixtureRecord(core.fixedPriceAgreementLogicalAddress(jobId), agreement, buyer);
  assert.equal((await current.commit({ jobId })).status, 'committed');
  const [whole, fraction = ''] = agreement.terms.price.amount.split('.');
  const txHash = node.pay({ from: buyer.address, to: agreement.terms.payoutBindings[0].payeeAddress,
    amountOs: (BigInt(whole) * 10n ** 9n + BigInt(fraction.padEnd(9, '0'))).toString() });
  f.advance(node.latestBlockMs() - f.config.now());
  signed.length = 0; // the delivery fixture compares a broadcast to its first signature
  const answer = await current.submitPayment({ ...payment, jobId, txHash });
  assert.equal(answer.status, 'payment-evidenced', answer.reason);
  assert.ok(hasEveryPaymentRecord(current.durableSessionOf(jobId)));
  assert.equal(signed.length, 1);
  assert.equal(fx.delivery.state.sends, priorDeliveries + 1);
  assert.equal(node.applied.length, 2 * (priorDeliveries + 1));
}

for (const fault of ['contested', 'two claims', 'lost between reads']) {
  test(`completed payment needs one proven settlement (${fault})`, async t => {
    const fx = await openCompletedPaymentFixture(t, { wire: false });
    const { f, payment } = fx;
    let current = fx.agent;
    const answer = await current.submitPayment(payment);
    assert.equal(answer.status, 'payment-evidenced');
    const complete = await fx.snapshotSession();
    const partial = structuredClone(complete);
    delete partial.deliveryAdapter;
    await fx.restoreSession(partial);
    assert.ok(current.completedPaymentHold(JOB).includes(payment.txHash));

    const db = new DatabaseSync(join(f.dir, 'seller-state.sqlite'));
    t.after(() => db.close());
    const row = db.prepare('SELECT * FROM seller_settlements WHERE job=?').get(JOB);
    const put = value => db.prepare('INSERT OR REPLACE INTO seller_settlements VALUES (?,?,?)').run(row.id, JOB, value);
    if (fault === 'lost between reads') {
      const prepare = DatabaseSync.prototype.prepare;
      const remove = db.prepare('DELETE FROM seller_settlements WHERE id=?');
      const hook = t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
        if (sql === 'SELECT * FROM seller_settlements WHERE id=?') {
          hook.mock.restore();
          remove.run(row.id);
        }
        return prepare.call(this, sql);
      });
    } else {
      // Isolate each guard with an authenticated fixture, even though a
      // second phase normally sets the flag and appends the claim together.
      const { payload } = JSON.parse(row.value);
      if (fault === 'contested') payload.body.contested = true;
      else {
        const second = structuredClone(payload.body.claims[0]);
        second.phaseIndex = ++second.claim.phaseIndex;
        payload.body.claims.push(second);
      }
      const signature = seller.signBytes(Buffer.from(SELLER_STATE_SIGNING_DOMAIN + core.canonicalize(payload))).toString('base64url');
      put(JSON.stringify({ payload, signature }));
    }
    const reason = current.completedPaymentHold(JOB);
    assert.match(reason, /txHash=unavailable.*settlement.*deliveryAdapter.*submitPayment/);
    assert.ok(!reason.includes(payment.txHash));
    assert.equal(current.completedPaymentHold(JOB), reason);
    assert.equal(current.firstDiagnostic(JOB, reason), true);
    current.close();
    current = await f.open();
    assert.equal(current.completedPaymentHold(JOB), reason);
    assert.equal(current.firstDiagnostic(JOB, reason), false);
    await fx.restoreSession(complete);
    assert.match(current.completedPaymentHold(JOB), /txHash=unavailable.*settlement/);
    // Return the test database to its original uncontested snapshot.
    put(row.value);
    assert.equal(current.completedPaymentHold(JOB), null);
    assert.deepEqual([fx.signed.length, fx.delivery.state.sends, fx.evidence.length, fx.broadcasts.length], [1, 1, 1, 1]);
    await nextPaidPurchase(current, fx);
  });
}

test('delivery-ready names the required publication and an empty submission list', () => {
  const session = {
    stage: 'delivery-ready', nativeEvidenceWork: { deliveryFirst: true, deliveryEvidenceRecord: 1, nativeReceipt: {} },
    deliveryWalletJournal: 'wallet', deliverySentReport: {}, deliverySubmitted: ['id'],
    deliveryAdapter: {}, deliveryEvidenceSigning: {}, deliveryReady: {},
  };
  assert.deepEqual(missingDeliveryRecords(session), []);
  assert.equal(hasEveryPaymentRecord(session), true);
  assert.deepEqual(missingDeliveryRecords(session, true), ['deliveryEvidenceWork']);
  session.nativeEvidenceWork.deliveryEvidenceRequired = true;
  assert.deepEqual(missingDeliveryRecords(session), ['deliveryEvidenceWork']);
  session.deliveryEvidenceWork = {};
  session.deliverySubmitted = [];
  assert.deepEqual(missingDeliveryRecords(session), ['deliverySubmitted', 'deliveryEvidenceWork']);
  session.deliveryEvidenceWork.receipt = {};
  session.stage = 'delivered';
  assert.equal(hasEveryPaymentRecord(session), false);
  assert.deepEqual(missingDeliveryRecords(session), ['deliverySubmitted']);
  session.deliverySubmitted = ['id'];
  assert.equal(hasEveryPaymentRecord(session), true);
});

test('delivery-ready gaps and empty submissions stay open until proven', async t => {
  const fx = await openCompletedPaymentFixture(t, { deliveryEvidenceEnabled: true, wire: false });
  const { f, payment, node } = fx;
  let current = fx.agent;
  const delivered = await current.submitPayment(payment);
  assert.equal(delivered.delivery.status, 'delivered');
  const complete = await fx.snapshotSession();
  const counts = () => [fx.signed.length, fx.delivery.state.sends, fx.evidence.length, fx.broadcasts.length,
    node.applied.length, f.local.writes.length, f.signed.filter(text => !text.startsWith(SELLER_STATE_SIGNING_DOMAIN)).length];
  const once = counts();
  const cases = [
    ['deliveryEvidenceWork', 'absent', session => {
      session.stage = 'delivery-ready';
      delete session.deliveryEvidenceWork;
    }],
    ['deliveryEvidenceWork', 'receipt absent', session => {
      session.stage = 'delivery-ready';
      delete session.deliveryEvidenceWork.receipt;
    }],
    ['payment receipt', 'absent', session => { delete session.nativeEvidenceWork.nativeReceipt; }],
    ...['delivered', 'delivery-ready'].flatMap(stage => ['deliveryAdapter', 'deliveryEvidenceWork'].map(field => [
      field, `and both payment records absent at ${stage}`, session => {
        session.stage = stage;
        delete session.nativeEvidenceWork.nativeReceipt;
        delete session.nativeEvidenceWork.publicSignedProjectionJson;
        delete session[field];
      },
    ])),
    ['deliverySubmitted', 'empty', session => { session.deliverySubmitted = []; }],
  ];
  for (const [field, label, remove] of cases) await t.test(`${field} ${label}`, async () => {
    const partial = structuredClone(complete);
    remove(partial);
    await fx.restoreSession(partial);
    const reason = current.completedPaymentHold(JOB);
    assert.ok(reason?.includes(field), reason ?? 'no hold');
    assert.equal(hasEveryPaymentRecord(partial), false);
    assert.ok(reason.includes(payment.txHash));
    assert.equal(current.completedPaymentHold(JOB), reason);
    node.script.programRead = record => {
      if (record?.metadata?.artifactKind === 'Deliverable') throw new Error('delivery unavailable');
      return record;
    };
    try {
      for (const restart of [false, true]) {
        if (restart) { current.close(); current = await f.open(); }
        let checked = false;
        node.script.transferRead = (hash, record) => {
          if (hash === payment.txHash) checked = true;
          return record;
        };
        const held = await current.submitPayment(payment);
        assert.equal(checked, true, 'passive recovery must check the original transfer');
        assert.equal(held.status, 'held', held.reason);
        assert.equal(current.completedPaymentHold(JOB), reason);
        assert.equal(fx.hostFinishedOrder(current), false);
        assert.deepEqual(counts(), once);
      }
    } finally { node.script.programRead = null; node.script.transferRead = null; }
    await assert.rejects(current.revalidateCompletedAnswer({ jobId: JOB, path: DACS_SELLER_HTTP_PATHS.payments,
      outcome: { status: 200, text: JSON.stringify(delivered) } }), { code: 'seller_source_unavailable' });
    if (partial.deliverySubmitted?.length === 0) {
      // An explicit list which does not include this id is still conflicting evidence.
      assert.equal((await current.submitPayment(payment)).reason, 'delivery binding differs');
      await fx.restoreSession({ ...partial, deliverySubmitted: complete.deliverySubmitted });
    }
    const answer = await current.submitPayment(payment);
    assert.equal(answer.status, 'payment-evidenced', answer.reason);
    assert.equal(answer.delivery.status, 'delivered');
    assert.equal(answer.delivery.fulfilmentId, delivered.delivery.fulfilmentId);
    assert.equal(current.completedPaymentHold(JOB), null);
    assert.equal(fx.hostFinishedOrder(current), true);
    assert.deepEqual(counts(), once);
  });
  await nextPaidPurchase(current, fx);
});

for (const restart of [false, true]) {
  test(`paid delivery record loss and passive recovery (restart=${restart})`, async t => {
    const fx = await openCompletedPaymentFixture(t, { deliveryEvidenceEnabled: true });
    const { f, payment, completeWire, snapshotSession, restoreSession, node, hostFinishedOrder, hostAbandonmentState } = fx;
    let current = fx.agent;
    const before = await snapshotSession();
    const delivered = await current.submitPayment(payment);
    assert.equal(delivered.delivery.status, 'delivered');
    const complete = await snapshotSession();
    completeWire(DACS_SELLER_HTTP_PATHS.proposals, { disposition: 'complete' });
    completeWire(DACS_SELLER_HTTP_PATHS.commitments, { status: 'committed' });
    completeWire(DACS_SELLER_HTTP_PATHS.payments, delivered);
    const fields = ['nativeEvidenceWork', 'deliveryWalletJournal', 'deliverySentReport', 'deliverySubmitted',
      'deliveryAdapter', 'deliveryEvidenceSigning', 'deliveryReady', 'deliveryEvidenceWork'];
    assert.deepEqual(Object.keys(complete).filter(k => !(k in before)).sort(), fields.slice().sort());
    const counts = () => [fx.signed.length, fx.delivery.state.sends, fx.evidence.length, fx.broadcasts.length,
      node.applied.length, f.local.writes.length, f.signed.filter(text => !text.startsWith(SELLER_STATE_SIGNING_DOMAIN)).length];
    const once = counts();
    assert.deepEqual(once.slice(0, 6), [1, 1, 1, 1, 2, 2]);

    for (const missing of ['all', ...fields]) await t.test(missing, async () => {
      node.script.programRead = null;
      const partial = structuredClone(missing === 'all' ? before : complete);
      if (missing !== 'all') delete partial[missing];
      if (restart) current.close();
      await restoreSession(partial);
      if (restart) current = await f.open();
      // No process restart in the other variant. The job fence reloads the
      // externally restored authenticated snapshot on the next payment call.
      node.script.programRead = record => {
        if (record?.metadata?.artifactKind === 'Deliverable') throw new Error('delivery unavailable');
        return record;
      };
      let outcome;
      const path = DACS_SELLER_HTTP_PATHS.payments;
      const held = await current.submitPayment(payment, { transport: {
        path, check() {}, settle(value) { outcome = value; },
      } });
      assert.equal(SELLER_EFFECT_ROUTES[path].endAfter({ ...outcome, text: JSON.stringify(held) },
        { retained: 'work', final: outcome.status === 200 && !outcome.retry && !outcome.noEffect }).kind, 'open');
      assert.ok(held.status === 'held' || held.delivery?.status === 'held', held.reason ?? held.status);
      assert.equal(hostFinishedOrder(current), false);
      assert.equal(hostAbandonmentState(current), null);
      const lines = await heldDiagnostics(current, fx);
      assert.equal(lines.length, 1, JSON.stringify(lines));
      assert.ok(lines[0].includes(payment.txHash));
      assert.equal(lines[0].split('retry the same payment').length, 2);
      assert.deepEqual(counts(), once);
      node.script.programRead = null;

      // A cached wire answer does not repair local state even when the node returns.
      await assert.rejects(current.revalidateCompletedAnswer({ jobId: JOB, path,
        outcome: { status: 200, text: JSON.stringify(delivered) } }), { code: 'seller_source_unavailable' });
      if (missing === 'deliveryAdapter') {
        node.script.transferRead = (hash, record) => hash === payment.txHash ? null : record;
        try {
          assert.equal((await current.submitPayment(payment)).status, 'held');
          assert.equal(hostAbandonmentState(current), null);
          assert.deepEqual(counts(), once);
        } finally { node.script.transferRead = null; }
      }
      const recovered = await current.submitPayment(payment);
      assert.equal(recovered.status, 'payment-evidenced', recovered.reason);
      assert.equal(recovered.delivery.status, 'delivered', recovered.delivery.reason);
      assert.equal(recovered.delivery.fulfilmentId, delivered.delivery.fulfilmentId);
      assert.equal(hostFinishedOrder(current), true);
      assert.equal(hostAbandonmentState(current), 'finalised');
      assert.deepEqual(await heldDiagnostics(current, fx), []);
      for (const field of fields) assert.ok(current.durableSessionOf(JOB)[field], field);
      assert.deepEqual(counts(), once, 'no second signature, publication or delivery');
    });
    node.script.programRead = null;
    await nextPaidPurchase(current, fx);
  });
}

// These are journal inputs. Today's HTTP route normally ends a no-effect refusal without an outcome.
for (const reason of ['demos-transfer-failed', 'payment-after-deadline', 'payer-paying-key-not-in-bundle']) {
  test(`a completed refusal for ${reason} needs no payment proof, even after restart`, async t => {
    const fx = await openCompletedPaymentFixture(t, { deliveryEvidenceEnabled: true });
    const { f, completeWire } = fx;
    completeWire(DACS_SELLER_HTTP_PATHS.payments, { status: 'rejected', reason });
    let current = fx.agent;
    for (const restart of [false, true]) {
      if (restart) { current.close(); current = await f.open(); }
      assert.equal(current.holdsRecordedPayment(JOB), false);
      let checks = 0;
      const check = current.holdsRecordedPayment;
      const counted = { ...current, holdsRecordedPayment(id) { checks++; return check(id); } };
      assert.deepEqual(await heldDiagnostics(counted, fx), []);
      assert.equal(checks, 1, 'the second sweep skips a finished refusal');
      assert.deepEqual([fx.signed.length, fx.delivery.state.sends, fx.evidence.length], [0, 0, 0]);
    }
    await nextPaidPurchase(current, fx, 0);
  });
}
