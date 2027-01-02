import assert from 'node:assert/strict';
import { join } from 'node:path';
import * as core from '@kynesyslabs/dacs';
import { createNativePaymentEvidenceConsumer, NATIVE_PAYMENT_EVIDENCE } from '../../src/dacs/native-payment-evidence-consumer.mjs';
import { agreementTerms, contributionVerifier, listingPin } from '../../src/dacs/purchase-protocol.mjs';
import { scriptedDemosNode } from './native-payment-node.mjs';
import { JOB, buyer, seller, fixtureRecord } from './protocol-fixture.mjs';
import { readInactiveForkNetworkInfo } from './network-info.mjs';
import { loadRecoveryStart, RECOVERY_PROFILE } from './seller-recovery-profile.mjs';
import { PUBLIC_PROFILE } from './wire-authority-fixture.mjs';

// The delivery capability imports the seller lock, which loads the startup reader.
await loadRecoveryStart();
const { createNativeDemDeliveryCapability } = await import('../../src/dacs/native-dem-delivery-consumer.mjs');
const { commitmentFixture } = await import('./commitment-fixture.mjs');
const { createDeliverableWalletJournal } = await import('../../src/dacs/deliverable-wallet-journal.mjs');
const { createPaymentEvidenceWalletJournal } = await import('../../src/dacs/payment-evidence-wallet-journal.mjs');
const { createSellerDurableState } = await import('../../src/dacs/seller-durable-state.mjs');

export const NEXT = JOB.slice(0, -1) + 'B';
const wallet = key => ({ ...key, signWallet: bytes => '0x' + key.signBytes(Buffer.from(bytes)).toString('hex') });

// `prepare(f)` can change the fixture's config, its Listing included, before anything is opened.
export async function readySeller(t, { journal = false, evidence = true, prepare = null } = {}) {
  const f = await commitmentFixture(t, { vetMode: 'counterparty',
    recoveryProfile: RECOVERY_PROFILE, deferPaymentEvidence: true });
  const dir = f.dir;
  const node = scriptedDemosNode(f.config.now, { buyer: wallet(buyer), onApply: () => f.advance(2000) });
  const key = wallet(seller), signatures = [], sends = [], projections = new Map();
  const sign = input => {
    const tx = node.create(key, input);
    signatures.push(tx.hash);
    projections.set(input.logicalAddress, tx);
    return { signedTransaction: JSON.stringify(tx), txHash: tx.hash, nonce: tx.content.nonce };
  };
  const broadcast = ({ signedTransaction }) => {
    sends.push(JSON.parse(signedTransaction).hash);
    assert.equal(node.receive(signedTransaction), true);
  };
  const options = name => ({
    path: join(f.dir, '..', name + '.sqlite'), readNetworkInfo: readInactiveForkNetworkInfo,
    readAccountNonce: async () => ({ nonce: node.accountNonce(key.address), blockHeight: node.blockHeight() }),
    readTransactionState: async ({ txHash }) => ({ state: node.transactionState(txHash), checkedThroughBlock: node.blockHeight() }),
    signCreate: sign, broadcast,
  });
  const payments = createPaymentEvidenceWalletJournal(options('evidence'));
  const delivery = journal ? createDeliverableWalletJournal(options('delivery')) : null;
  t.after(() => { payments.close(); delivery?.close(); });
  // This capability has no Deliverable journal, even behind its submit function.
  const submit = async ({ logicalAddress, report, deliveryBinding }, authorize) => {
    assert.equal(authorize('signing'), true);
    const tx = sign({ logicalAddress, artifact: report, artifactKind: 'Deliverable', deliveryBinding });
    broadcast(tx);
    return { status: 'accepted', reconciliationId: tx.txHash };
  };
  const read = async ({ logicalAddress, deliveryBinding }) => {
    const signedProjection = projections.get(logicalAddress);
    if (!signedProjection) return { status: 'absent', reason: 'not included' };
    const result = await node.reader.read(logicalAddress, { expectedWriter: seller.claim, expectedArtifactKind: 'Deliverable',
      expectedDeliveryBinding: deliveryBinding, signedProjection });
    return { ...result, signedProjection };
  };
  Object.assign(f.config, {
    deliveryEvidenceEnabled: evidence,
    nativeDemDelivery: createNativeDemDeliveryCapability({
      authority: 'TEST-admission', submitAuthorized: delivery?.submitAuthorized ?? submit, read,
      reconcile: async input => {
        const result = await read(input);
        return result.status === 'present' ? { status: 'complete', reconciliationId: result.receipt.transactionRef.value,
          observedAt: result.receipt.observedAt } : result;
      },
      verifyReceipt: ({ logicalAddress, report, receipt, receiptContentHash, deliveryBinding, signedProjection }) =>
        node.reader.verifyReceipt({ logicalAddress, artifact: report, receipt, receiptContentHash, deliveryBinding,
          signedProjection: signedProjection ?? projections.get(logicalAddress), expectedWriter: seller.claim, artifactKind: 'Deliverable' }),
    }),
    ...(journal && { resumeDeliverableCreate: delivery.resume }),
    nativePaymentEvidence: createNativePaymentEvidenceConsumer({
      rpcUrl: node.rpcUrl, fetchImpl: node.fetchImpl, anchorEvidence: payments.anchorEvidence,
    }),
    reconcilePaymentEvidence: payments.reconcilePaymentEvidence,
    twoSided: () => ({ beforeSigning() {}, commitmentStart: () => ({ height: 0 }), finalResultFrom: 'not-active', listed: async () => true }),
  });
  await prepare?.(f);
  const state = await createSellerDurableState({ dir, integritySigner: f.config.signer, listingPin: listingPin(f.config.listing) });
  t.after(() => state.close());
  let agent = await f.open();
  async function purchase(jobId = JOB, ordinary = false) {
    f.local.controls.timestamp = f.config.now();
    // The ordinary TP-1 seller verifies both parties. Use the same signed challenge ledger,
    // seller database, native node and wallet for the two orders.
    if (ordinary) f.profiles.set(jobId, PUBLIC_PROFILE);
    const sellerRecord = ordinary ? { verifier: { claim: seller.claim, sign: seller.signBytes } } : {};
    const request = await f.proposal(agent, jobId, { sellerRecord });
    if (ordinary) f.contexts.get(jobId).vetRequirements[1].verifier = seller.claim;
    const response = await agent.receiveProposal(request);
    assert.equal(response.disposition, 'complete', response.reason);
    const agreement = await core.finalizeFixedPriceAgreementContributions(request.proposal.plan,
      [request.proposal.buyerContribution, response.contribution], contributionVerifier);
    f.controls.agreement = fixtureRecord(core.fixedPriceAgreementLogicalAddress(jobId), agreement, buyer);
    assert.equal((await agent.commit({ jobId })).status, 'committed');
    const [whole, fraction = ''] = agreement.terms.price.amount.split('.');
    const txHash = node.pay({ from: buyer.address, to: agreement.terms.payoutBindings[0].payeeAddress,
      amountOs: (BigInt(whole) * 10n ** 9n + BigInt(fraction.padEnd(9, '0'))).toString() });
    f.advance(node.latestBlockMs() - f.config.now());
    return { jobId, txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE };
  }
  function checkCreates(...kinds) {
    assert.deepEqual(node.applied.map(row => row.artifactKind), kinds);
    assert.deepEqual(signatures, node.applied.map(row => row.hash));
    assert.deepEqual(sends, signatures);
  }
  return {
    f, dir, state, node, local: f.local, purchase, checkCreates, get agent() { return agent; },
    async restart(overrides) { agent.close(); agent = await f.open(overrides); },
    async ordinaryPurchase() {
      const firstAgreement = f.controls.agreement;
      const vetMode = 'tp1-g3-orchestrator';
      const options = { vetMode, demDeliveryContext: f.capability(vetMode), twoSided: null };
      await this.restart(options);
      const next = await purchase(NEXT, true);
      const answer = await agent.submitPayment(next);
      assert.equal(answer.status, 'payment-evidenced', answer.reason);
      assert.equal(answer.delivery.status, 'delivered', answer.delivery.reason);
      assert.equal(state.loadSession(NEXT).nativeEvidenceWork.deliveryFirst, false);
      await this.restart(options);
      const repeat = await agent.submitPayment(next);
      assert.equal(repeat.status, 'payment-evidenced', repeat.reason);
      assert.equal(repeat.delivery.fulfilmentId, answer.delivery.fulfilmentId);
      f.controls.agreement = firstAgreement;
      await this.restart();
      return next;
    },
    save: session => state.withJob(session.jobId, () => state.saveSession(session)),
    async interrupt() {
      const payment = await purchase();
      node.script.programRead = record => {
        if (record?.metadata?.artifactKind === 'SettlementEvidence') throw new Error('payment evidence unavailable');
        return record;
      };
      const held = await agent.submitPayment(payment);
      assert.equal(held.status, 'held');
      assert.equal(held.reason, 'payment_evidence_pending');
      const saved = state.loadSession(JOB);
      assert.equal(saved.stage, 'delivery-ready');
      assert.equal(saved.nativeEvidenceWork.deliveryFirst, true);
      assert.equal(saved.nativeEvidenceWork.nativeReceipt, undefined);
      assert.equal(saved.nativeEvidenceWork.publicSignedProjectionJson, undefined);
      assert.equal(saved.nativeEvidenceWork.publicSignedProjection, undefined);
      assert.equal(saved.deliveryWalletJournal, delivery?.journalId);
      assert.equal(saved.deliveryEvidenceWork, undefined);
      const { paymentPhaseIndex } = agreementTerms(saved.agreement);
      const { result } = saved.phaseResults[paymentPhaseIndex];
      assert.ok(!Object.hasOwn(result, 'anchorReceipt') && !Object.hasOwn(result, 'attestationRef'));
      checkCreates('Deliverable', 'SettlementEvidence');
      delete node.script.programRead;
      return { payment, saved, paymentPhaseIndex, id: saved.deliveryReady.fulfilmentId };
    },
  };
}
