// A real seller agent of a price range over its real stores, wallet journal and a scripted node. The order is saved as the talk and its
// commitment leave it; the ports of the talk host are stand-ins the test can change. The keys are test keys and nothing reaches a network.
import * as core from '@kynesyslabs/dacs';
import { deriveRfqAgreement } from '@kynesyslabs/dacs/negotiate';
import { NATIVE_PAYMENT_EVIDENCE } from '../../src/dacs/native-payment-evidence-consumer.mjs';
import { commitmentSession, commitmentVerifier, listingPin } from '../../src/dacs/purchase-protocol.mjs';
import { readySeller } from './delivery-ready-seller.mjs';
import { JOB, NOW, buyer, seller } from './protocol-fixture.mjs';

// Loaded after the ready seller, which first loads the start check with the revision list of its fixture.
const { addressForClaim } = await import('../../src/dacs/demos-claims.mjs');
const { DEM_RAIL } = await import('../../src/dacs/listing.mjs');
const { railAuthorityConfig } = await import('../../src/dacs/rail-authority.mjs');
const { SELLER_REQUIREMENT } = await import('../../src/devnet-demo/agreement-context.mjs');
const { createPrivateDeal } = await import('../../src/dacs/negotiation/private-delivery.mjs');
const { buildFinalizedSession } = await import('../../src/dacs/negotiation/commitment-checks.mjs');
const { buildSessionRecord } = await import('../../src/dacs/negotiation/purchase-checks.mjs');
const { contentHash, sha256Hex, canonicalize } = core;
const pricing = { kind: 'negotiable', bandCenter: { amount: '2.5', currency: 'DEM' }, minPct: 20, maxPct: 10 };
export const CHAIN = 'a'.repeat(64);

export async function rangeSeller(t) {
  const host = {}, talks = new Map(), bound = new Map(), deals = new Map();
  const seen = { verified: 0 };
  const s = await readySeller(t, { journal: true, async prepare(f) {
    const draft = structuredClone(f.listing);
    delete draft.signature;
    Object.assign(draft, { pricing, acceptedRails: [DEM_RAIL], pipeline: [{ kind: 'negotiate-rfq', parameters: { maxTurns: 4, timeoutSec: 300, rfqInitiator: 'buyer' } },
      { kind: 'commit-payee-bound-agreement' }, { kind: 'pay-dem', parameters: { rail: DEM_RAIL.railId } }, { kind: 'deliver-storage-program' }] });
    draft.terms.deadlineSecAfterCommit = 21_600;
    draft.seller.publicEndpoint = 'https://seller.example';
    f.config.listing = await core.signComponentArtifact(structuredClone(draft), core.ARTIFACT_SEPARATORS.Listing, { signer: seller.claim, algorithm: 'ed25519', sign: seller.signBytes });
    Object.assign(host, {
      liveBinding: () => CHAIN, readKill: () => false, boundAgreementHashOf: jobId => bound.get(jobId) ?? null, readTalk: async jobId => talks.get(jobId) ?? null,
      // Reads the commitment at its address again, as the port of a host does.
      verifyCommitment: async ({ jobId, commitment }) => {
        seen.verified++;
        const read = await f.native.readRetained({ logicalAddress: core.finalityCommitmentAddress(jobId) });
        return { valid: read.status === 'present' && contentHash(read.artifact) === contentHash(commitment.record), chainIdentity: CHAIN };
      },
    });
    Object.assign(f.config, { negotiationMode: 'rfq', rangePayment: () => host.absent ? undefined : host,
      privateDeal: () => host.dealAbsent ? null : createPrivateDeal({ boundAgreementHashOf: host.boundAgreementHashOf,
        resolveAgreement: async jobId => deals.has(jobId) ? { ok: true, value: deals.get(jobId) } : { ok: false, code: 'missing' } }),
      twoSided: () => ({ beforeSigning() {}, commitmentStart: () => ({ height: 0 }), listed: async () => true, finalResultFrom: 0 }) });
  } });
  const { f, node, state } = s, { listing } = f.config, pin = listingPin(listing);

  /** The finalized order of a talk that ended at `amount`, saved in the seller's own state. */
  async function order({ jobId = JOB, amount = '2.3' } = {}) {
    const { buyerIdentityBundle } = await f.input(s.agent, jobId), sellerBundle = listing.seller.identity;
    const vetCheckpoint = { buyer: await f.admission.vetRecord(jobId, buyer.claim, buyerIdentityBundle, { requirement: listing.buyerRequirement }),
      seller: await f.admission.vetRecord(jobId, seller.claim, sellerBundle, { requirement: SELLER_REQUIREMENT }) };
    const party = (wallet, identityBundle, vetRecordRef) => ({ input: { identityBundle, vetRecordRef },
      binding: { primaryClaim: wallet.claim, vetRecordRef, bundleHash: core.identityBundleHash(identityBundle) } });
    const parties = { buyer: party(buyer, buyerIdentityBundle, vetCheckpoint.buyer), seller: party(seller, sellerBundle, vetCheckpoint.seller) };
    const generatedAt = f.config.now(), channelId = sha256Hex('TEST-channel ' + jobId), lastMessageHash = sha256Hex('TEST-accept ' + jobId);
    const rfqSession = { rfqSessionVersion: '1', status: 'accepted', jobId, channelId, listingPin: pin, buyer: parties.buyer.binding, seller: parties.seller.binding,
      pricing, initiator: 'buyer', maxTurns: 4, timeoutMs: 300_000, startedAt: generatedAt - 1000, awaitingSince: generatedAt - 1, expectedSender: buyer.claim,
      turnCount: 2, lastSequence: 3, lastMessageHash, standingProposal: { rfqProposalVersion: '1', price: { amount, currency: 'DEM' }, proposer: seller.claim, sequence: 2 },
      agreed: { amount, currency: 'DEM', sequence: 3, messageHash: lastMessageHash } };
    const verifiedListing = { disposition: 'verified', listing, pin };
    const input = { jobId, verifiedListing, buyer: parties.buyer.input, seller: parties.seller.input, selectedRail: DEM_RAIL,
      payoutBindings: [{ railId: DEM_RAIL.railId, phaseIndex: 2, payeeAddress: addressForClaim(seller.claim) }] };
    const draft = deriveRfqAgreement({ ...input, session: rfqSession, generatedAt });
    const agreement = signedAgreement(draft), agreementHash = contentHash({ ...agreement });
    f.local.controls.timestamp = generatedAt;
    const finalized = await core.commitRfqAgreement({ agreement, verifiedListing, session: commitmentSession(agreement), rfqSession, createdAt: generatedAt,
      commitmentSigner: { algorithm: 'ed25519', signer: seller.claim, sign: async bytes => seller.signBytes(bytes) } },
    { resolve: async () => ({ disposition: 'absent' }), verifyAnchorReceipt: async () => 'valid', submit: async (logicalAddress, record) => {
      const made = await f.native.publish({ logicalAddress, artifact: record });
      return { record, nativeAddress: made.receipt.nativeAddress, anchorTxRef: made.txRef, anchorReceipt: made.receipt };
    } }, commitmentVerifier);
    const profile = f.store.challenges.purchaseProfile(jobId);
    const session = { ...buildSessionRecord(jobId, buyerIdentityBundle, parties.buyer.binding.bundleHash, railAuthorityConfig(f.config.railAuthority).pin()),
      agreementHash, vetCheckpoint, twoSidedProfile: sha256Hex(canonicalize(profile)), proofStart: { height: 0 } };
    const saved = buildFinalizedSession({ session, agreement, finalized, rfqSession, arrivedAt: generatedAt, listing });
    if (!saved.ok) throw new Error('TEST session: ' + saved.code);
    // The context the talk's checks left, which also names the buyer the operator admitted.
    f.contexts.set(jobId, structuredClone({ input, vetRequirements: [['buyer', buyer.claim, seller.claim, listing.buyerRequirement], ['seller', seller.claim, buyer.claim, SELLER_REQUIREMENT]]
      .map(([role, evaluatedParty, verifier, requirement]) => ({ vetRecordRef: vetCheckpoint[role], evaluatedParty, verifier, requirement, freshness: [], dealSpecific: [] })) }));
    deals.set(jobId, { agreement, agreementHash, rfqSession, closedAt: generatedAt });
    bound.set(jobId, agreementHash);
    talks.set(jobId, { jobId, closedAt: generatedAt, purchase: { jobId, operationId: jobId, agreementHash } });
    await s.save(saved.value);
    return { jobId, agreement, agreementHash };
  }
  /** Sends a transfer to the payee of the order and answers the claim of it for `jobId`. */
  function pay({ jobId, agreement }, amountOs = '2300000000') {
    const txHash = node.pay({ from: buyer.address, to: agreement.terms.payoutBindings[0].payeeAddress, amountOs });
    f.advance(node.latestBlockMs() - f.config.now());
    return { jobId, txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE };
  }
  const change = (jobId, edit) => state.withJob(jobId, session => { edit(session); return state.saveSession(session); });
  return { ...s, get agent() { return s.agent; }, host, talks, bound, deals, seen, order, pay, change, generatedAt: NOW, session: jobId => state.loadSession(jobId ?? JOB) };
}

/** The Agreement with a valid signature of both parties over its present content. */
export function signedAgreement({ ...body }) {
  delete body.signatures;
  const bytes = core.signedBytes('dacs-payee-bound-agreement:v1:', contentHash(body)), wallets = [buyer, seller];
  return structuredClone({ ...body, signatures: wallets.map(wallet => ({ party: wallet.claim, algorithm: 'ed25519', value: Buffer.from(wallet.signBytes(bytes)).toString('base64url') })) });
}
