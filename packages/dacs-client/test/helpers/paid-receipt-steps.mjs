// The steps of a paid purchase in the delegated buyer world and what it left behind, for the tests that follow a payment to its receipt.
// Load it after the world, whose fixtures must come before any seller or client source.
import assert from 'node:assert/strict';
import { paymentEvidenceAddress } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';

const { DEM_DELIVERY_CONTEXT_SOURCE } = await import('../../src/dacs/dem-delivery-context-consumer.mjs');
const { payments: PAYMENTS } = DACS_SELLER_HTTP_PATHS;

/** One of every effect of a purchase's payment: what each paid purchase must leave, however often its buyer asked. */
export const ONE_OF_EACH = Object.freeze({ transfers: 1, evidenceSigned: 1, evidenceSent: 1, evidence: 1, deliverable: 1, deliveryEvidence: 1 });

export const protocolOf = (b, p) => b.stored(p.id).state.protocol;
/** The purchase's saved command entries on `route`, oldest first, each `[requestId, entry]`. */
export const entriesOn = (b, p, route = PAYMENTS) => Object.entries(protocolOf(b, p).delegatedCommandHandoffs ?? {}).filter(([, entry]) => entry.route === route)
  .sort(([, older], [, newer]) => older.revision - newer.revision);

/** A purchase taken to its signed plan; `signature` is what `agreementSubmit` takes. */
export async function plannedPaidPurchase(b) {
  const p = b.purchase({ agreementContext: DEM_DELIVERY_CONTEXT_SOURCE });
  const begin = await p.call('agreementBeginRequest', { address: b.address });
  await p.call('agreementBeginAccept', { buyerProofSignature: b.walletSign(begin.message) });
  const identity = await p.call('agreementIdentity', { address: b.address });
  const delegation = await p.call('agreementDelegation', { delegationSignature: b.walletSign(identity.delegation.message) });
  const presentationSignature = b.walletSign(delegation.message);
  await p.call('agreementIdentityAccept', { presentationSignature });
  await p.call('agreementContextAccept');
  const { request } = await p.call('agreementPlan', { signature: presentationSignature });
  return { p, signature: { agreementSignature: b.walletSign(request.agreementMessage) } };
}

/** A committed purchase the buyer approved: it waits for the wallet's payment. */
export async function approvedPaidPurchase(b) {
  const { p, signature } = await plannedPaidPurchase(b);
  await p.call('agreementSubmit', signature);
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage], ['awaiting_approval', 'seller-committed'], 'the seller committed');
  await b.handOff(p);
  return p;
}

/** Every effect of purchase `p`'s payment so far: the buyer's transfers, the seller wallet's signatures and sends of the payment evidence, and the CREATEs at the job's three addresses. */
export function effectsOf(b, p) {
  const { railId, phaseIndex } = b.native.agreementOf(p.jobId).terms.payoutBindings[0], { counts, createsAt } = b.native;
  return { transfers: b.host.counts.buyerTransfers, evidenceSigned: counts.walletSignatures, evidenceSent: counts.walletBroadcasts,
    evidence: createsAt(paymentEvidenceAddress(p.jobId, railId, phaseIndex)), deliverable: createsAt(`dacs4:deliverable:${p.jobId}`), deliveryEvidence: createsAt(`dacs4:evidence:${p.jobId}`) };
}

/** Asserts that the buyer holds the verified receipt of purchase `p`, after exactly one of each effect and with the settlement credit held. */
export function assertReceiptHeld(b, p, label = '') {
  const { stage, delivery, nativeEvidence } = protocolOf(b, p);
  assert.deepEqual([b.stored(p.id).status, stage, delivery?.status, nativeEvidence?.nativeReadback], ['settled_verified', 'delivered', 'delivered', 'present'],
    `${label} the report, the payment evidence and the delivery evidence read back from the chain`);
  assert.deepEqual(effectsOf(b, p), ONE_OF_EACH, label);
  b.host.agent().assertSettlementCredit(p.jobId);
}
