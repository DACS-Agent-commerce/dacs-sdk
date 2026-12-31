import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isSellerFulfilmentHandoff } from '@kynesyslabs/dacs';
import { readEvidence } from '@kynesyslabs/dacs/rig';
import { TP1_PROFILE_REVISION } from '@kynesyslabs/dacs/wire';
import { createSellerAgent } from '../src/dacs/seller-agent.mjs';
import { sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { checkSellerStart } from '../src/dacs/seller-start.mjs';
import { NATIVE_PAYMENT_EVIDENCE } from '../src/dacs/native-payment-evidence-consumer.mjs';
import { createNativeDemDeliveryCapability, nativeDemDeliverySubmitsOf, readNativeDemDelivery,
  reconcileNativeDemDelivery, verifyNativeDemDeliveryReceipt } from '../src/dacs/native-dem-delivery-consumer.mjs';
import { KIT_TP1_VET_MODE } from '../src/host.mjs';
import { agentSigning } from './helpers/agent-signing.mjs';
import { createSellerTransportStore, keepPurchaseProfileIfMissing } from './helpers/bound-transport-store.mjs';
import { nativePaymentWorld, T0 } from './helpers/native-payment-wire-fixture.mjs';
import { demToOs } from './helpers/party-identity.mjs';
import { phaseOneReader } from './helpers/phase-one-seller-reader.mjs';
import { proposalAdmissionFixture, proposalForInput } from './helpers/proposal-admission-fixture.mjs';
import { JOB, NOW, buyer } from './helpers/protocol-fixture.mjs';
import { PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';

function loseDeliveryReply(delivery) {
  return createNativeDemDeliveryCapability({
    authority: delivery.authority,
    async submitAuthorized(...args) {
      const sent = await nativeDemDeliverySubmitsOf(delivery).submitAuthorized(...args);
      assert.equal(sent.status, 'accepted');
      return { status: 'indeterminate', reason: 'reply lost after submission' };
    },
    read: (...args) => readNativeDemDelivery(delivery, ...args),
    reconcile: input => reconcileNativeDemDelivery(delivery, input),
    verifyReceipt: input => verifyNativeDemDeliveryReceipt(delivery, input),
  });
}

test('a TP-1 seller resumes the same open TP-1 order after payment handoff, and a later start check leaves that order alone', async t => {
  assert.equal(TP1_PROFILE_REVISION, 'TP-1');
  assert.equal(KIT_TP1_VET_MODE, 'tp1-g3-orchestrator');
  const later = await phaseOneReader('../../src/dacs/seller-start.mjs');
  let starts = 0;
  // Use the agent and stores directly, as in helpers/open-payment-process.mjs.
  const world = await nativePaymentWorld(t, { async startHost({ dataDirectory, buildCapabilities }) {
    const built = await buildCapabilities();
    if (++starts === 1) {
      mkdirSync(join(dataDirectory, 'transport'), { recursive: true, mode: 0o700 });
      built.nativeDemDelivery = loseDeliveryReply(built.nativeDemDelivery);
    } else {
      // The first seller and wallet have closed. Both readers see the same files.
      // The later one leaves an ordinary order to its own reader, so it does not stop there.
      assert.doesNotThrow(() => later.checkSellerStart(dataDirectory));
      assert.doesNotThrow(() => checkSellerStart(dataDirectory));
    }
    const store = createSellerTransportStore({ path: join(dataDirectory, 'transport', 'transport.sqlite'), now: built.now });
    const agent = await createSellerAgent({ ...built, ...agentSigning(built.signer, { historyDirectory: dataDirectory }),
      durableDirectory: join(dataDirectory, 'seller'), nativeArtifactAnchor: built.artifactAnchor, vetMode: KIT_TP1_VET_MODE,
      challengeLedger: store.challenges, closedBootstrapGate: () => null });
    if (starts === 1) sellerStoreInternals(store.boundStore).transaction(() =>
      keepPurchaseProfileIfMissing(store.boundStore, JOB, PUBLIC_PROFILE, built.now()));
    return { agent, ledger: store.challenges, close() { agent.close(); store.close(); } };
  } });
  const { agent, ledger } = world.host();
  const f = await proposalAdmissionFixture(t, { ledger: () => ledger });
  f.advance(T0 - NOW);
  world.takeBuyerBundle(JOB, (await f.input(agent, JOB)).buyerIdentityBundle);
  const request = await proposalForInput(await world.inputOf(JOB));
  const { contribution } = await agent.receiveProposal(request);
  const agreement = await world.takeAgreement(JOB, request.proposal.plan, [request.proposal.buyerContribution, contribution]);
  assert.equal((await agent.commit({ jobId: JOB })).status, 'committed');
  const order = { jobId: JOB, payout: agreement.terms.payoutBindings[0] };
  const txHash = world.node.pay({ from: buyer.address, to: order.payout.payeeAddress, amountOs: demToOs(agreement.terms.price.amount) });
  const payment = { jobId: JOB, txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE };
  await assert.rejects(agent.submitPayment(payment), { code: 'native_delivery_reconciliation_required' });
  const receipt = () => Object.values(readEvidence(JSON.parse(readFileSync(world.receiptsFile, 'utf8'))).records)[0].consumed;
  const consumed = receipt();
  assert.ok(isSellerFulfilmentHandoff(consumed.handoff));
  assert.equal(consumed.permitId, agent.durableSessionOf(JOB).nativeEvidenceWork.intake.permitId);
  const writes = () => [world.grantedReceipts(), world.counts.walletSignatures, world.counts.walletBroadcasts,
    world.evidenceCreates(order), world.deliverableWrites(order), world.deliveryEvidenceWrites(order)];
  assert.deepEqual(writes(), [1, 1, 1, 1, 1, 0]);

  world.advance(61_000);
  await world.restart();
  assert.equal(starts, 2);
  const next = world.host().agent;
  const result = await next.submitPayment(payment);
  assert.equal(result.delivery?.status, 'delivered');
  assert.deepEqual((await next.submitPayment(payment)).delivery, result.delivery);
  assert.deepEqual(receipt(), consumed);
  assert.deepEqual(writes(), [1, 1, 1, 1, 1, 1]);
});
