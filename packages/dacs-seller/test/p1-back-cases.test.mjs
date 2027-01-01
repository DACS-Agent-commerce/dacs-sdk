import test from 'node:test';
import DatabaseSync from 'better-sqlite3';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as core from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, completeWireEffect, inspectWireOperation, openWireRequestJournal } from '@kynesyslabs/dacs/wire';
import { journalStore, reserveEffect } from '../../../dist/wire/journal.js';
import { hasEveryPaymentRecord, missingDeliveryRecords } from '../src/dacs/payment-phase.mjs';
import { contributionVerifier, listingPin } from '../src/dacs/purchase-protocol.mjs';
import { createNativePaymentEvidenceConsumer, NATIVE_PAYMENT_EVIDENCE } from '../src/dacs/native-payment-evidence-consumer.mjs';
import { scriptedDemosNode } from './helpers/native-payment-node.mjs';
import { fixtureRef, fixtureTxRef } from './helpers/local-anchor-fixture.mjs';
import { readInactiveForkNetworkInfo } from './helpers/network-info.mjs';
import { JOB, buyer, seller, fixtureRecord } from './helpers/protocol-fixture.mjs';
import { loadRecoveryStart, RECOVERY_PROFILE } from './helpers/seller-recovery-profile.mjs';

await loadRecoveryStart();
const { commitmentFixture: createCommitmentFixture } = await import('./helpers/commitment-fixture.mjs');
const { deliveryPaymentCheck } = await import('./helpers/delivery-payment-check.mjs');
const { createPaymentEvidenceWalletJournal } = await import('../src/dacs/payment-evidence-wallet-journal.mjs');
const { SELLER_EFFECT_ROUTES } = await import('../src/dacs/seller-effect-routes.mjs');
const { createSellerDurableState, SELLER_STATE_SIGNING_DOMAIN } = await import('../src/dacs/seller-durable-state.mjs');

const OTHER_JOB = `${JOB.slice(0, -1)}B`;
const wallet = key => ({ ...key, signWallet: bytes => '0x' + key.signBytes(Buffer.from(bytes)).toString('hex') });

async function openAwaitingPaymentFixture(t, { deliveryEvidenceEnabled = true, wire = true, withOtherOrder = false, onEvidenceSign = null } = {}) {
  const f = await createCommitmentFixture(t, {
    vetMode: 'counterparty',
    recoveryProfile: RECOVERY_PROFILE,
    deferPaymentEvidence: true,
  });
  const sellerKey = wallet(seller);
  const node = scriptedDemosNode(f.config.now, { buyer: wallet(buyer), onApply: () => f.advance(2_000) });
  const signed = [], evidence = [], broadcasts = [];
  const directory = join(f.dir, '..');
  const wireDir = mkdtempSync(join(tmpdir(), 'TEST-p1-back-cases-wire-'));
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
      if (onEvidenceSign) await onEvidenceSign(input);
      const tx = node.create(sellerKey, input);
      evidence.push(tx.hash);
      return { signedTransaction: JSON.stringify(tx), txHash: tx.hash, nonce: tx.content.nonce };
    },
    broadcast: async ({ signedTransaction }) => {
      broadcasts.push(JSON.parse(signedTransaction).hash);
      node.receive(signedTransaction);
    },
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
  const agreements = new Map([[core.fixedPriceAgreementLogicalAddress(JOB), f.controls.agreement]]);
  const prevRead = f.controls.read;
  f.controls.read = query => {
    if (prevRead) return prevRead(query);
    const row = agreements.get(query.logicalAddress);
    if (!row) return { disposition: 'absent' };
    return {
      disposition: 'present',
      artifact: structuredClone(row.artifact),
      ref: fixtureRef(query.logicalAddress, core.contentHash(row.artifact)),
      native: { source: 'TEST-native-agreement', evidenceMode: 'TEST-writer-proof', nativeAddress: row.receipt.nativeAddress, txRef: fixtureTxRef(row.receipt) },
    };
  };
  assert.equal((await agent.commit({ jobId: JOB })).status, 'committed');

  const payFor = targetAgreement => {
    const [whole, fraction = ''] = targetAgreement.terms.price.amount.split('.');
    const txHash = node.pay({
      from: buyer.address,
      to: targetAgreement.terms.payoutBindings[0].payeeAddress,
      amountOs: (BigInt(whole) * 10n ** 9n + BigInt(fraction.padEnd(9, '0'))).toString(),
    });
    f.advance(node.latestBlockMs() - f.config.now());
    return { jobId: targetAgreement.jobId, txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE };
  };

  const prepareOtherOrder = async (current, jobId = OTHER_JOB) => {
    f.local.controls.timestamp = f.config.now();
    const request = await f.proposal(current, jobId);
    const response = await current.receiveProposal(request);
    assert.equal(response.disposition, 'complete', response.reason);
    const otherAgreement = await core.finalizeFixedPriceAgreementContributions(
      request.proposal.plan,
      [request.proposal.buyerContribution, response.contribution],
      contributionVerifier,
    );
    const record = fixtureRecord(core.fixedPriceAgreementLogicalAddress(jobId), otherAgreement, buyer);
    agreements.set(core.fixedPriceAgreementLogicalAddress(jobId), record);
    f.controls.agreement = record;
    assert.equal((await current.commit({ jobId })).status, 'committed');
    return otherAgreement;
  };

  // Both jobs must be committed by transfer inclusion or intake rejects the
  // second job on timing before it can check settlement ownership.
  const otherAgreement = withOtherOrder ? await prepareOtherOrder(agent) : null;
  const payment = payFor(agreement);

  const openDurable = () => createSellerDurableState({ dir: f.dir, integritySigner: f.config.signer, listingPin: listingPin(f.listing) });
  const contestWithOtherOrder = (jobId, otherJobId) => {
    const db = new DatabaseSync(join(f.dir, 'seller-state.sqlite'));
    try {
      const row = db.prepare('SELECT id, value FROM seller_settlements WHERE job = ?').get(jobId);
      assert.ok(row, `expected one settlement row for ${jobId}`);
      const { payload } = JSON.parse(row.value);
      assert.equal(payload.body.claims.length, 1);
      const first = payload.body.claims[0];
      const otherClaim = {
        jobId: otherJobId,
        phaseIndex: first.phaseIndex,
        claim: { ...first.claim, jobId: otherJobId },
      };
      payload.body = { ...payload.body, claims: [first, otherClaim], contested: true };
      const signature = seller.signBytes(Buffer.from(SELLER_STATE_SIGNING_DOMAIN + core.canonicalize(payload))).toString('base64url');
      db.prepare('UPDATE seller_settlements SET value = ? WHERE id = ?').run(JSON.stringify({ payload, signature }), row.id);
      return () => {
        const settleDb = new DatabaseSync(join(f.dir, 'seller-state.sqlite'));
        try {
          settleDb.prepare('UPDATE seller_settlements SET value = ? WHERE id = ?').run(row.value, row.id);
        } finally {
          settleDb.close();
        }
      };
    } finally {
      db.close();
    }
  };

  const completeWire = (path, outcome) => {
    const target = { jobId: JOB, seller: seller.claim, path };
    const effect = reserveEffect(journalStore(journal), {
      ...target,
      key: core.contentHash({ target }),
      binding: core.contentHash(target),
      requestHash: core.contentHash({ jobId: JOB, path }),
    });
    completeWireEffect(journal, effect, { status: 200, text: JSON.stringify(outcome) });
  };

  const counts = () => [signed.length, delivery.state.sends, evidence.length, broadcasts.length, node.applied.length];

  return {
    f,
    agent,
    agreement,
    node,
    journal,
    delivery,
    signed,
    evidence,
    broadcasts,
    payment,
    payFor,
    otherAgreement,
    openDurable,
    contestWithOtherOrder,
    completeWire,
    counts,
  };
}

function assertAwaitingPaymentCheckpoint(session, deliveryEvidenceEnabled) {
  assert.equal(session.stage, 'delivery-ready');
  assert.ok(session.deliveryReady);
  assert.equal(session.deliveryEvidenceWork, undefined);
  assert.equal(session.nativeEvidenceWork.deliveryFirst, true);
  assert.equal(session.nativeEvidenceWork.nativeReceipt, undefined);
  assert.equal(session.nativeEvidenceWork.publicSignedProjectionJson, undefined);
  assert.equal(session.nativeEvidenceWork.publicSignedProjection, undefined);
  const phase = session.phaseResults?.[0]?.result;
  assert.ok(phase);
  assert.equal(Object.hasOwn(phase, 'anchorReceipt'), false);
  assert.equal(Object.hasOwn(phase, 'attestationRef'), false);
  assert.equal(hasEveryPaymentRecord(session), false);
  assert.deepEqual(
    missingDeliveryRecords(session, deliveryEvidenceEnabled),
    deliveryEvidenceEnabled ? ['payment receipt', 'deliveryEvidenceWork'] : ['payment receipt'],
  );
}

function assertConcurrentOutcomes(results, expectedFulfilmentId) {
  assert.equal(results.length, 2);
  const fulfilled = results.filter(r => r.status === 'fulfilled');
  const rejected = results.filter(r => r.status === 'rejected');
  assert.ok(fulfilled.length >= 1, `expected at least one fulfilled call: ${JSON.stringify(results)}`);
  for (const ok of fulfilled) {
    assert.equal(ok.value.status, 'payment-evidenced', ok.value.reason);
    assert.equal(ok.value.delivery.fulfilmentId, expectedFulfilmentId);
  }
  for (const fail of rejected) {
    assert.equal(fail.reason?.code, 'seller_state_busy');
  }
}

// (1a)/(1b): awaitingPayment after a real Deliverable CREATE and payment-evidence broadcast whose readback fails.
// Deciding line: packages/dacs-seller/src/dacs/seller-agent.mjs:3525 (awaitingPayment)
for (const deliveryEvidenceEnabled of [true, false]) {
  test(`awaitingPayment (1) unreadable payment evidence: stop, restart, repeat, and concurrent double call deliver once (deliveryEvidenceEnabled=${deliveryEvidenceEnabled})`, async t => {
    const fx = await openAwaitingPaymentFixture(t, { deliveryEvidenceEnabled });
    const { f, node, journal, payment, counts, completeWire } = fx;
    let current = fx.agent;
    const path = DACS_SELLER_HTTP_PATHS.payments;

    node.script.programRead = record => {
      if (record?.metadata?.artifactKind === 'SettlementEvidence') throw new Error('payment evidence read unavailable');
      return record;
    };
    let outcome;
    const first = await current.submitPayment(payment, {
      transport: { path, check() {}, settle(value) { outcome = value; } },
    });
    assert.equal(first.status, 'held');
    assert.equal(first.reason, 'payment_evidence_pending');
    assert.equal(SELLER_EFFECT_ROUTES[path].endAfter({ ...outcome, text: JSON.stringify(first) }, { retained: 'work' }).kind, 'open');
    const saved = current.durableSessionOf(JOB);
    assertAwaitingPaymentCheckpoint(saved, deliveryEvidenceEnabled);
    const fulfilmentId = saved.deliveryReady.fulfilmentId;
    assert.deepEqual(counts(), [1, 1, 1, 1, 2]);
    assert.deepEqual(node.applied.map(row => row.artifactKind), ['Deliverable', 'SettlementEvidence']);

    // Stop, restart, repeat while still unreadable: no second delivery or evidence write.
    current.close();
    current = await f.open();
    const stillHeld = await current.submitPayment(payment);
    assert.equal(stillHeld.status, 'held');
    assert.equal(stillHeld.reason, 'payment_evidence_pending');
    assertAwaitingPaymentCheckpoint(current.durableSessionOf(JOB), deliveryEvidenceEnabled);
    assert.deepEqual(counts(), [1, 1, 1, 1, 2]);

    // Stop, restart, restore readback, and send the same request twice at the same time.
    current.close();
    delete node.script.programRead;
    current = await f.open();
    const concurrent = await Promise.allSettled([
      current.submitPayment(payment),
      current.submitPayment(payment),
    ]);
    assertConcurrentOutcomes(concurrent, fulfilmentId);
    const done = current.durableSessionOf(JOB);
    assert.equal(hasEveryPaymentRecord(done), true);
    assert.equal(current.completedPaymentHold(JOB), null);
    assert.deepEqual(counts(), [1, 1, 1, 1, 2]);

    completeWire(DACS_SELLER_HTTP_PATHS.proposals, { disposition: 'complete' });
    completeWire(DACS_SELLER_HTTP_PATHS.commitments, { status: 'committed' });
    completeWire(path, concurrent.find(r => r.status === 'fulfilled').value);
    assert.equal(inspectWireOperation(journal, { jobId: JOB, seller: seller.claim, path }).state, 'completed');

    // Stop, restart, repeat after completion: still delivered once.
    current.close();
    current = await f.open();
    const repeat = await current.submitPayment(payment);
    assert.equal(repeat.status, 'payment-evidenced', repeat.reason);
    assert.equal(repeat.delivery.fulfilmentId, fulfilmentId);
    assert.deepEqual(counts(), [1, 1, 1, 1, 2]);
  });
}

// (1c)/(1d): awaitingPayment after a real Deliverable CREATE, before payment evidence is even signed in walletJournal.
// Deciding line: packages/dacs-seller/src/dacs/seller-agent.mjs:3525 (awaitingPayment)
for (const deliveryEvidenceEnabled of [true, false]) {
  test(`awaitingPayment (1) unsigned payment evidence: stop, restart, and concurrent double call deliver once (deliveryEvidenceEnabled=${deliveryEvidenceEnabled})`, async t => {
    let blockEvidenceSign = true;
    const fx = await openAwaitingPaymentFixture(t, {
      deliveryEvidenceEnabled,
      wire: false,
      onEvidenceSign: async () => {
        if (blockEvidenceSign) {
          blockEvidenceSign = false;
          throw new Error('wallet unavailable before payment evidence signature');
        }
      },
    });
    const { f, node, payment, counts } = fx;
    let current = fx.agent;

    const first = await current.submitPayment(payment);
    assert.equal(first.status, 'held');
    assert.equal(first.reason, 'payment_evidence_pending');
    const saved = current.durableSessionOf(JOB);
    assertAwaitingPaymentCheckpoint(saved, deliveryEvidenceEnabled);
    const fulfilmentId = saved.deliveryReady.fulfilmentId;
    assert.deepEqual(counts(), [1, 1, 0, 0, 1]);
    assert.deepEqual(node.applied.map(row => row.artifactKind), ['Deliverable']);

    // Stop and restart with wallet restored; send the same request twice at the same time.
    current.close();
    current = await f.open();
    const concurrent = await Promise.allSettled([
      current.submitPayment(payment),
      current.submitPayment(payment),
    ]);
    assertConcurrentOutcomes(concurrent, fulfilmentId);
    const done = current.durableSessionOf(JOB);
    assert.equal(hasEveryPaymentRecord(done), true);
    assert.equal(current.completedPaymentHold(JOB), null);
    assert.deepEqual(counts(), [1, 1, 1, 1, 2]);

    // Repeat after another restart: still delivered once.
    current.close();
    current = await f.open();
    const repeat = await current.submitPayment(payment);
    assert.equal(repeat.status, 'payment-evidenced', repeat.reason);
    assert.equal(repeat.delivery.fulfilmentId, fulfilmentId);
    assert.deepEqual(counts(), [1, 1, 1, 1, 2]);
  });
}

async function checkNextPurchase(fx, current, previousId) {
  const { f, node, otherAgreement, payment, payFor, signed, counts } = fx;
  const next = payFor(otherAgreement);
  assert.notEqual(next.txHash, payment.txHash);
  assert.deepEqual(counts(), [1, 1, 1, 1, 2]);
  // deliveryPaymentCheck compares broadcasts to signed[0] for the current
  // order. Keep the first digest separately until the second order finishes.
  const firstDigest = signed.shift();
  const answer = await current.submitPayment(next);
  assert.equal(answer.status, 'payment-evidenced', answer.reason);
  assert.equal(answer.delivery.status, 'delivered');
  assert.notEqual(answer.delivery.fulfilmentId, previousId);
  assert.equal(hasEveryPaymentRecord(current.durableSessionOf(OTHER_JOB)), true);
  assert.equal(current.completedPaymentHold(OTHER_JOB), null);
  assert.equal(signed.length, 1);
  assert.notEqual(signed[0], firstDigest);
  signed.unshift(firstDigest);
  assert.deepEqual(counts(), [2, 2, 2, 2, 4]);
  assert.deepEqual(node.applied.filter(row => row.artifactKind === 'Deliverable').map(row => row.logicalAddress),
    [`dacs4:deliverable:${JOB}`, `dacs4:deliverable:${OTHER_JOB}`]);

  current.close();
  const restarted = await f.open();
  const repeat = await restarted.submitPayment(next);
  assert.equal(repeat.status, 'payment-evidenced', repeat.reason);
  assert.equal(repeat.delivery.fulfilmentId, answer.delivery.fulfilmentId);
  assert.deepEqual(counts(), [2, 2, 2, 2, 4]);
}

// (2a): awaitingPayment after a real Deliverable CREATE, then another order names the same transfer and contests the claim (indeterminate).
// Deciding lines: packages/dacs-seller/src/dacs/seller-durable-state.mjs:628 (settlementJob),
//                 packages/dacs-seller/src/dacs/seller-agent.mjs:2815 (checkNativePaymentWork),
//                 packages/dacs-seller/src/dacs/seller-agent.mjs:1029 (sessionFor -> assertSettlementCredit).
test('awaitingPayment (2) contested settlement claim after real Deliverable CREATE: nothing further delivered before or after restart, goes on once when settled', async t => {
  let blockEvidenceSign = true;
  const fx = await openAwaitingPaymentFixture(t, {
    deliveryEvidenceEnabled: true,
    wire: false,
    withOtherOrder: true,
    onEvidenceSign: async () => {
      if (blockEvidenceSign) {
        blockEvidenceSign = false;
        throw new Error('wallet unavailable before payment evidence signature');
      }
    },
  });
  const { f, node, payment, counts, contestWithOtherOrder } = fx;
  let current = fx.agent;

  const first = await current.submitPayment(payment);
  assert.equal(first.status, 'held');
  assert.equal(first.reason, 'payment_evidence_pending');
  const saved = current.durableSessionOf(JOB);
  assertAwaitingPaymentCheckpoint(saved, true);
  const fulfilmentId = saved.deliveryReady.fulfilmentId;
  assert.deepEqual(counts(), [1, 1, 0, 0, 1]);

  // Contest the settlement only after the first delivery.
  const settle = contestWithOtherOrder(JOB, OTHER_JOB);

  // Before restart: claim is indeterminate, nothing further is delivered.
  const viewBefore = current.durableSessionOf(JOB);
  assert.equal(viewBefore.settlementCredit, 'indeterminate');
  assert.equal(viewBefore.stage, 'settlement-indeterminate');
  await assert.rejects(current.submitPayment(payment), { code: 'settlement_collision' });
  assert.deepEqual(counts(), [1, 1, 0, 0, 1]);

  // Stop and restart: still contested, nothing further is delivered.
  current.close();
  current = await f.open();
  const viewAfter = current.durableSessionOf(JOB);
  assert.equal(viewAfter.settlementCredit, 'indeterminate');
  assert.equal(viewAfter.stage, 'settlement-indeterminate');
  await assert.rejects(current.submitPayment(payment), { code: 'settlement_collision' });
  assert.match(current.completedPaymentHold(JOB), /txHash=unavailable.*settlement/);
  assert.deepEqual(counts(), [1, 1, 0, 0, 1]);

  const contested = await Promise.allSettled([current.submitPayment(payment), current.submitPayment(payment)]);
  assert.ok(contested.some(r => r.status === 'rejected' && r.reason.code === 'settlement_collision'));
  for (const result of contested) {
    assert.equal(result.status, 'rejected');
    assert.ok(['settlement_collision', 'seller_state_busy'].includes(result.reason.code));
  }
  assert.deepEqual(counts(), [1, 1, 0, 0, 1]);

  // The other order naming the same transfer delivers nothing while contested.
  const otherAnswer = await current.submitPayment({ ...payment, jobId: OTHER_JOB });
  assert.equal(otherAnswer.status, 'rejected');
  assert.equal(otherAnswer.reason, 'payment_belongs_to_another_order');
  assert.equal(otherAnswer.otherJobId, JOB);
  assert.equal(current.durableSessionOf(OTHER_JOB).deliveryReady, undefined);
  assert.deepEqual(counts(), [1, 1, 0, 0, 1]);

  // Settle the claim back to JOB: goes on once and completes with no second delivery.
  settle();
  const resumed = await current.submitPayment(payment);
  assert.equal(resumed.status, 'payment-evidenced', resumed.reason);
  assert.equal(resumed.delivery.status, 'delivered');
  assert.equal(resumed.delivery.fulfilmentId, fulfilmentId);
  assert.equal(hasEveryPaymentRecord(current.durableSessionOf(JOB)), true);
  assert.equal(current.completedPaymentHold(JOB), null);
  assert.deepEqual(counts(), [1, 1, 1, 1, 2]);
  assert.deepEqual(node.applied.map(row => row.artifactKind), ['Deliverable', 'SettlementEvidence']);

  // Stop, restart, repeat twice concurrently: still delivered once.
  current.close();
  current = await f.open();
  const concurrent = await Promise.allSettled([
    current.submitPayment(payment),
    current.submitPayment(payment),
  ]);
  assertConcurrentOutcomes(concurrent, fulfilmentId);
  assert.deepEqual(counts(), [1, 1, 1, 1, 2]);
  await checkNextPurchase(fx, current, fulfilmentId);
});

// (2b): Second real order submits the exact same transfer while the first is in awaitingPayment (no SQLite tampering).
// Deciding line: packages/dacs-seller/src/dacs/seller-durable-state.mjs:612 (bindSettlement)
test('awaitingPayment (2) second real order naming the same transfer is refused before and after restart', async t => {
  let blockEvidenceSign = true;
  const fx = await openAwaitingPaymentFixture(t, {
    deliveryEvidenceEnabled: true,
    wire: false,
    withOtherOrder: true,
    onEvidenceSign: async () => {
      if (blockEvidenceSign) {
        blockEvidenceSign = false;
        throw new Error('wallet unavailable before payment evidence signature');
      }
    },
  });
  const { f, payment, counts } = fx;
  let current = fx.agent;

  const first = await current.submitPayment(payment);
  assert.equal(first.status, 'held');
  assert.equal(first.reason, 'payment_evidence_pending');
  assertAwaitingPaymentCheckpoint(current.durableSessionOf(JOB), true);
  const fulfilmentId = current.durableSessionOf(JOB).deliveryReady.fulfilmentId;
  assert.deepEqual(counts(), [1, 1, 0, 0, 1]);

  const refusedBefore = await current.submitPayment({ ...payment, jobId: OTHER_JOB });
  assert.equal(refusedBefore.status, 'rejected');
  assert.equal(refusedBefore.reason, 'payment_belongs_to_another_order');
  assert.equal(refusedBefore.otherJobId, JOB);
  assert.equal(current.durableSessionOf(OTHER_JOB).deliveryReady, undefined);
  assert.deepEqual(counts(), [1, 1, 0, 0, 1]);

  current.close();
  current = await f.open();
  const refusedAfter = await current.submitPayment({ ...payment, jobId: OTHER_JOB });
  assert.equal(refusedAfter.status, 'rejected');
  assert.equal(refusedAfter.reason, 'payment_belongs_to_another_order');
  assert.equal(refusedAfter.otherJobId, JOB);
  assert.equal(current.durableSessionOf(OTHER_JOB).deliveryReady, undefined);
  assert.deepEqual(counts(), [1, 1, 0, 0, 1]);

  const finished = await current.submitPayment(payment);
  assert.equal(finished.status, 'payment-evidenced', finished.reason);
  assert.equal(finished.delivery.fulfilmentId, fulfilmentId);
  assert.equal(hasEveryPaymentRecord(current.durableSessionOf(JOB)), true);
  assert.deepEqual(counts(), [1, 1, 1, 1, 2]);
  await checkNextPurchase(fx, current, fulfilmentId);
});

// Exercise the seller directly, independently of wire operation completion.
// The payment wallet has already sent the CREATE when its readback fails.
for (const deliveryEvidenceEnabled of [true, false]) {
  test(`awaitingPayment seller retry while payment evidence is unreadable (deliveryEvidenceEnabled=${deliveryEvidenceEnabled})`, async t => {
    const { f, agent, node, payment, counts, evidence, broadcasts } =
      await openAwaitingPaymentFixture(t, { deliveryEvidenceEnabled, wire: false });
    node.script.programRead = record => {
      if (record?.metadata?.artifactKind === 'SettlementEvidence') throw new Error('payment evidence read unavailable');
      return record;
    };
    const checkPending = async current => {
      const answer = await current.submitPayment(payment);
      assert.equal(answer.status, 'held');
      assert.equal(answer.reason, 'payment_evidence_pending');
      const saved = current.durableSessionOf(JOB);
      assertAwaitingPaymentCheckpoint(saved, deliveryEvidenceEnabled);
      assert.deepEqual(counts(), [1, 1, 1, 1, 2]);
      assert.deepEqual(node.applied.map(row => row.artifactKind), ['Deliverable', 'SettlementEvidence']);
      assert.deepEqual(broadcasts, evidence);
      assert.equal(node.applied[1].hash, evidence[0]);
      return saved.deliveryReady.fulfilmentId;
    };
    const id = await checkPending(agent);
    agent.close();
    const restarted = await f.open();
    assert.equal(await checkPending(restarted), id);

    delete node.script.programRead;
    assertConcurrentOutcomes(await Promise.allSettled([
      restarted.submitPayment(payment), restarted.submitPayment(payment),
    ]), id);
    assert.equal(hasEveryPaymentRecord(restarted.durableSessionOf(JOB)), true);
    assert.equal(restarted.completedPaymentHold(JOB), null);
    assert.deepEqual(counts(), [1, 1, 1, 1, 2]);
    restarted.close();
    const again = await f.open();
    const repeat = await again.submitPayment(payment);
    assert.equal(repeat.status, 'payment-evidenced', repeat.reason);
    assert.equal(repeat.delivery.fulfilmentId, id);
    assert.deepEqual(counts(), [1, 1, 1, 1, 2]);
  });
}
