import { isDeepStrictEqual as same } from 'node:util';
import { contentHash, createFixedPriceAgreementSigningPlan, finalityCommitmentAddress, fixedPriceAgreementSignedBytes } from '@kynesyslabs/dacs';
import { agreementTerms, contributionVerifier } from './purchase-protocol.mjs';
import { usesNativeAgreementPayment } from './native-agreement-payment-consumer.mjs';
import { assertHandoff, readRetainedNativeLaneProof } from './retained-native-lane-proof.mjs';
import { readIssuedArtifacts } from '../devnet-demo/issued-readback.mjs';
import { paymentKeyState, paymentLane } from '../wallet/payment-key-end.mjs';
import { checkPaymentEvents, noCopies } from '../wallet/payment-proof.mjs';
import { nativeTransferTerms } from '../wallet/devnet-native-transport.mjs';

const readers = new WeakMap();
export function shareIssuanceReader(wrapper, protocol) {
  readers.set(wrapper, readers.get(protocol));
}

export async function readPurchaseIssuance(request) {
  const reader = readers.get(request?.protocol);
  return reader ? reader(request.accountId, request.operationId) : null;
}

function signedOrder(operation, claim, intentFits) {
  const { terms, state: { protocol: p } } = operation;
  const { walletAnchor: intent, agreement: a } = p;
  if (!claim || p.walletAnchorFailure || contentHash(terms) !== operation.termsHash || contentHash(p.planned.draft) !== a.hash
    || (p.agreementBinding && p.agreementBinding.agreementHash !== a.hash)
    || p.planned.anchorAddress !== intent.logicalAddress || a.ref?.anchor?.kind !== 'storage-program'
    || !intentFits(operation, intent) || !same(a.artifact, intent.artifact)
    || a.hash !== intent.receiptContentHash || a.hash !== claim.agreementHash || intent.logicalAddress !== claim.logicalAddress
    || !same(a.terms, agreementTerms(a.artifact)) || a.ref?.contentHash !== a.hash || a.ref.anchor?.locator !== intent.logicalAddress
    || a.signedProjection?.hash !== a.anchorReceipt.transactionRef.value || a.anchorReceipt.nonce !== String(claim.nonce)) return false;
  const { signatures, ...draft } = a.artifact;
  const signedBytes = fixedPriceAgreementSignedBytes(createFixedPriceAgreementSigningPlan(draft));
  return signatures.length === 2 && [intent.writer, terms.seller.claim].every(party => {
    const sig = signatures.find(s => s.party === party);
    return sig && contributionVerifier({ ...sig, signedBytes }) === 'valid';
  });
}

// Before a guard, the original handoff still needs the wallet's nothing-signed decision.
// After a guard, only the retained closed key can prove non-issuance, for S1 alone.
async function handoffEvidence(context, operation, coords, events, approval, forPayment) {
  const { ops, coordinates, assertBuyerAccess, walletConfig: { sourceCapability: source } } = context;
  const { id, accountId, state: { protocol: p } } = operation;
  const { payload, expectedNonce, from, target, amountOs } = coords;
  const handoffs = events.filter(e => e.type === 'payment_handoff');
  if (coords.operationId !== id || coords.kind !== 'dem-transfer' || coords.handoffs !== 1 || coords.reportedAt || coords.verifiedAt
    || coords.reportedTxHash || coords.observation || handoffs.length !== 1 || expectedNonce <= Number(p.agreement.anchorReceipt.nonce)) return false;
  const terms = nativeTransferTerms(payload.content);
  if (terms.payer !== from || terms.to !== target || terms.amountOs !== amountOs || terms.nonce !== expectedNonce) return false;
  if (!Object.hasOwn(p, 'nativePaymentLaneIssued')) {
    if (Object.hasOwn(p, 'nativePaymentRequestHash') || events.some(e => e.type !== 'payment_handoff'
      && /^(payment_|protocol_native_wallet_guard_|handoff_|protocol_payment)/.test(e.type))) return false;
    assertHandoff(operation, coords, handoffs[0]);
    return { unclaimed: { coordinates: coords, events } };
  }
  if (forPayment || p.nativePaymentRequestHash !== coords.payloadHash || events.filter(e => e.type === 'protocol_native_wallet_guard_issued').length !== 1
    || !events.slice(events.findIndex(e => e.type === 'protocol_native_wallet_guard_issued') + 1).some(e => e.type === 'handoff_not_issued')) return false;
  const proof = readRetainedNativeLaneProof({ approvalFor: () => approval, ops, coordinates, assertBuyerAccess, accountId, id,
    sourcePins: { ...source.pins, transportBinding: source.transportBinding } });
  if (!same(proof.operation, operation) || expectedNonce <= proof.create.nonce) return false;
  const { key } = paymentLane(source, payload.content);
  const row = await source.journal.get(key);
  if (row?.stage !== 'key-closed' || paymentKeyState(row, operation, payload) !== 'uncalled') return false;
  checkPaymentEvents(source.journal, row, { coords, events: () => events });
  if (!await noCopies(source, payload, id)) return false;
  return { closedKey: { key, row } };
}

export function registerIssuanceReader(protocol, context) {
  const { db, ops, coordinates, assertBuyerAccess, walletConfig, nativePayment, sourceTerms, intentFits, createClaim, signedLane,
    paymentHandedOut, assertSellerReceiptReservation, readAnchorReservedWriteId, now } = context;
  const sourceCapability = walletConfig?.sourceCapability;
  async function read(accountId, operationId, requested) {
    try {
      if (!nativePayment || !sourceCapability || !accountId || !operationId) return null;
      const snapshot = () => {
        const operation = ops.get(accountId, operationId);
        if (operation?.kind !== 'purchase' || operation.id !== operationId || operation.accountId !== accountId
          || operation.terms.buyer.accountId !== accountId || !usesNativeAgreementPayment(operation) || !sourceTerms(operation)) throw Error();
        assertBuyerAccess(operation.terms.buyer.wallet, operation);
        return structuredClone({ operation, events: ops.history(operationId), coords: coordinates.get(operationId),
          approval: db.prepare('SELECT * FROM approvals WHERE operation_id = ?').get(operationId), claim: createClaim.soleClaimOf(operation) });
      };
      const before = snapshot(), { operation, events, coords, approval, claim } = before;
      const { status, terms, state: { protocol: p } } = operation, { pins } = sourceCapability;
      const forPayment = requested !== undefined, handed = status === 'payment_handoff';
      if ((forPayment && !same(operation, requested)) || terms.network !== pins.network
        || terms.domain.mode !== 'public-chain-read' || terms.domain.chainIdentity !== pins.chainIdentity
        || terms.domain.network !== terms.network || terms.domain.rail !== terms.rail || !signedOrder(operation, claim, intentFits)) return null;
      if (p.anchorWrite !== undefined) readAnchorReservedWriteId(operation);
      const approved = status === 'approved' || handed;
      if (approved ? approval?.signer_address !== terms.buyer.wallet || approval.terms_hash !== operation.termsHash
        || !events.some(e => e.type === 'approved' && e.data.signer === terms.buyer.wallet) : approval != null) return null;
      const claimed = events.findIndex(e => e.type === 'protocol_wallet_anchor_claimed');
      const anchored = events.findIndex(e => e.type === 'protocol_agreement' && e.data.outcome === 'anchored');
      const committed = events.findIndex(e => e.type === 'protocol_commitment' && e.data.outcome === 'verified');
      const intent = events.slice(0, claimed).findLast(e => e.type === 'protocol_wallet_anchor_intent');
      if (intent?.data.logicalAddress !== claim.logicalAddress || intent.data.agreementHash !== claim.agreementHash) return null;
      if (events.some((e, i) => e.seq !== i + 1) || events.slice(claimed).some(e =>
        ['protocol_wallet_anchor_failed', 'protocol_wallet_anchor_not_issued'].includes(e.type))) return null;
      if (events[0]?.type !== 'created' || claimed < 1 || anchored <= claimed || events.some(e => e.data?.usedNonce !== undefined
        || e.data?.txHash || e.data?.hashNamed || ['payment_uncertain', 'broadcast_reported', 'settled_verified', 'cancelled',
          'protocol_native_transfer_observed', 'reported_hash_replaced'].includes(e.type))) return null;
      if (status === 'agreement_pending') {
        if (forPayment || p.stage !== 'agreement-anchored' || p.sellerReceipt || p.commitment || committed >= 0) return null;
      } else {
        const c = p.commitment, address = finalityCommitmentAddress(terms.protocol.jobId);
        if ((!handed && !['awaiting_approval', 'approved'].includes(status)) || p.stage !== 'seller-committed'
          || committed <= anchored || c?.signer !== terms.seller.claim || !/^[0-9a-f]{64}$/.test(c.contentHash)
          || c.address !== address || c.ref?.anchor?.locator !== address || c.ref.anchor.kind !== 'storage-program'
          || c.ref.signer !== c.signer || c.ref.contentHash !== c.contentHash || !Number.isFinite(Date.parse(c.verifiedAt))) return null;
        if (p.sellerReceipt?.agreementHash !== undefined && p.sellerReceipt.agreementHash !== p.agreement.hash) return null;
        if (forPayment) assertSellerReceiptReservation(operation, 0n);
      }
      if (paymentHandedOut(handed ? { ...p, nativePaymentLaneIssued: false } : p)) return null;
      const evidence = handed && await handoffEvidence(context, operation, coords, events, approval, forPayment);
      if (handed && !evidence) return null;
      if (!handed && (coords !== null || p.nativePaymentRequestHash !== undefined || events.some(e =>
        e.type !== 'handoff_refused' && /^(payment_|protocol_native_wallet_guard_|handoff_|protocol_payment)/.test(e.type)))) return null;
      const result = await readIssuedArtifacts({ sourceCapability, writer: p.walletAnchor.writer, jobId: terms.protocol.jobId, forPayment,
        issuance: { walletConfig, operation, claim, signedLane, ...evidence, now } });
      if (!result || !same(snapshot(), before) || (forPayment && !same(operation, requested))) return null;
      if (forPayment) {
        if (!(now() < p.agreement.artifact.terms.deadline)) return null;
        if (handed) context.requirePaymentTime(operation, now());
        assertSellerReceiptReservation(operation, 0n);
      }
      return result;
    } catch { return null; }
  }
  readers.set(protocol, read);
}

export function readForPayment(protocol, operation) {
  return operation ? readers.get(protocol)(operation.accountId, operation.id, operation) : null;
}
