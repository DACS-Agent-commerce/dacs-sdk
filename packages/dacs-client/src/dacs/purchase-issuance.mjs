import { validStart } from './payment-inclusion.mjs';
import { isDeepStrictEqual as same } from 'node:util';
import { contentHash, createFixedPriceAgreementSigningPlan, finalityCommitmentAddress, fixedPriceAgreementSignedBytes } from '@kynesyslabs/dacs';
import { agreementTerms, contributionVerifier } from './purchase-protocol.mjs';
import { usesNativeAgreementPayment } from './native-agreement-payment-consumer.mjs';
import { assertHandoff, readRetainedNativeLaneProof } from './retained-native-lane-proof.mjs';
import { readIssuedArtifacts } from '../devnet-demo/issued-readback.mjs';
import { PAYMENT_SIGN_MIN_LEFT_MS } from '../wallet/approval-hold.mjs';
import { paymentKeyState, paymentLane, REFUSED } from '../wallet/payment-key-end.mjs';
import { hasRfqPaymentTerms } from './rfq-payment-record.mjs';
import { canRepeatPayment } from '../wallet/rfq-payment-reuse.mjs';
import { checkPaymentEvents, noCopies, paymentProofStores } from '../wallet/payment-proof.mjs';
import { nativeTransferTerms } from '../wallet/devnet-native-transport.mjs';

import { bindPaymentLane, paymentStoreBound } from '../wallet/payment-proof-lane.mjs';
import { bindPaymentStore } from '../wallet/payment-time.mjs';
import { OperationError } from '../client-errors.mjs';
import { twoSidedOrder } from '../host/purchase-ops.mjs';

// Registered writers still need the store for two-sided payments kept across restarts.
export function bindIssuanceLane(protocol, source, db, passiveOnly, checksBothSides) {
  bindPaymentLane(protocol, source, db, passiveOnly || !checksBothSides);
  if (!passiveOnly && paymentStoreBound(source) && source.journal) bindPaymentStore(source.journal, db);
}

// The ordinary guard runs synchronously. A two-sided guard also needs the live request and cancellation check.
export function paymentLaneRequest(current, coordinates, source) {
  if (current?.state.protocol.nativePaymentLaneIssued) throw new OperationError('native_payment_already_issued', 'the wallet guard was delivered once; readback only, never resend');
  if (!current || !twoSidedOrder(current)) {
    if (current?.status !== 'payment_handoff') throw new OperationError('native_payment_lane_held', 'a normal approved, one-time native handoff is required; CREATE authority is not payment authority');
    return null;
  }
  return checkedRequest(current, coordinates.get(current.id), source, coordinates);
}

async function checkedRequest(current, coords, source, coordinates) {
  const cancelled = current.status === 'payment_handoff' && coords && source
    ? await source.nativeTransferCancelled(current.terms.buyer.wallet, coords.payload) : false;
  if (current.status !== 'payment_handoff' || !coords || (cancelled !== false && !(cancelled === true && hasRfqPaymentTerms(current)
    && await canRepeatPayment(source, paymentProofStores(source.journal, coordinates), current, coords.payload)))) {
    throw new OperationError('native_payment_lane_held', 'a normal approved, one-time native handoff is required, CREATE authority is not payment authority');
  }
  return coords;
}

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

// purchases.prepareHandoffCore records these before it saves any coordinates.
const recheckRefusals = new Set(['approval_scope_changed', 'commitment_required', 'agreement_unverified',
  'commitment_unverified', 'agreement_terms_mismatch']);
const directRefusals = new Set(['listing_recheck_unavailable', 'network_identity_unverified', 'network_identity_unpinned',
  'dacs_protocol_unavailable', 'buyer_access_closed', 'seller_receipt_reservation_insufficient', 'payment_time_too_short']);

function refusedBeforeHandoff(data, previous, createNonce) {
  const { reason, expectedNonce } = data;
  if (reason === 'payment_terms_cancelled') {
    return Number.isSafeInteger(expectedNonce) && expectedNonce > createNonce && same(data, { reason, expectedNonce });
  }
  if (!same(data, { reason })) return false;
  return directRefusals.has(reason) || (recheckRefusals.has(reason) && previous.type === 'commitment_recheck_refused'
    && same(previous.data, { stage: 'handoff', reason }));
}

// reportWalletResult saves the page's error before waiting for the lookup.
// Only its exact no-hash shape is informational, even before a handoff.
function walletError(data) {
  const { message, code } = data;
  if (typeof message !== 'string' || message.length > 200
    || (code !== undefined && (typeof code !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(code)))) return false;
  return same(data, code === undefined ? { message } : { message, code });
}

function unpaidEvents(operation, events, coords, committed, approved) {
  const { status, terms, state: { protocol: p } } = operation;
  const handed = status === 'payment_handoff', createNonce = Number(p.agreement.anchorReceipt.nonce);
  const pending = new Map();
  let approval = false, handoff = false, guard = false, recheckWallet = false;
  let interruptedRefusal = false;
  for (let i = 0; i < events.length; i++) {
    const { type, data } = events[i];
    switch (type) {
      case 'approved':
        if (!approved || approval || i <= committed || data.signer !== terms.buyer.wallet) return false;
        approval = true;
        break;
      case 'handoff_refused':
        if (!approval || handoff || !refusedBeforeHandoff(data, events[i - 1], createNonce)
          || ['transfer', 'claim', 'nativeEvidence', 'paymentEvidence', 'paymentProgress'].some(key => Object.hasOwn(p, key))) return false;
        break;
      case 'payment_handoff':
        // assertHandoff below verifies the recheck and both commitments.
        if (!approval || !handed || handoff) return false;
        if (Object.hasOwn(data, 'proofStart')) {
          if (terms.protocol?.partyCheck !== 'two-sided' || !validStart(data.proofStart) || Object.keys(data).length !== 7) return false;
        } else if (Object.keys(data).length !== 6) return false;
        handoff = true;
        break;
      case 'handoff_readback_only':
        if (!handoff || !same(data, { reason: 'native payment delivery already issued', payloadHash: coords.payloadHash })) return false;
        break;
      case 'wallet_error': {
        if (!walletError(data)) return false;
        const { code } = data, next = events[i + 1];
        if (handoff && next?.type === 'handoff_not_issued' && same(next.data, code === undefined ? {} : { code })) {
          if (guard && code === REFUSED) interruptedRefusal = false;
          i++;
          break;
        }
        recheckWallet = true;
        // After a guard, only a later completed refusal report can cover
        // an interruption. The matching closed key is checked separately.
        if (Object.hasOwn(p, 'nativePaymentLaneIssued')) {
          if (!handoff || code !== REFUSED) return false;
          interruptedRefusal = true;
          break;
        }
        if (handoff) pending.set(code, (pending.get(code) ?? 0) + 1);
        break;
      }
      case 'protocol_native_wallet_guard_issued': {
        const issued = { createHash: p.agreement.anchorReceipt.transactionRef.value, createNonce };
        if (!handoff || guard || p.nativePaymentLaneIssued !== true
          || !(same(data, issued) || same(data, { stage: p.stage, ...issued }))) return false;
        guard = true;
        break;
      }
      case 'handoff_not_issued': {
        const { code } = data, count = pending.get(code);
        if (count && same(data, code === undefined ? {} : { code })) {
          pending.set(code, count - 1);
          break;
        }
        // Only the guarded path can also prove this code directly from a
        // retained key-closed row. That path never answers Pay.
        if (!guard || !same(data, { code: REFUSED })) return false;
        break;
      }
      default:
        // Unknown wallet or payment events remain held.
        if (typeof type !== 'string' || /^(payment_|protocol_native_wallet_guard_|handoff_|protocol_payment|wallet_)/.test(type)) return false;
    }
  }
  return !interruptedRefusal && approved === approval && handed === handoff && { recheckWallet };
}

// Before a guard, the original handoff still needs the wallet's nothing-signed decision.
// After a guard, readPurchaseIssuance needs the retained closed key to prove non-issuance. Payment stays blocked.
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
    if (Object.hasOwn(p, 'nativePaymentRequestHash')) return false;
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
  return { closedKey: { key, row, payment: { coordinates: coords, events } } };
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
      if (approved ? approval?.signer_address !== terms.buyer.wallet || approval.terms_hash !== operation.termsHash : approval != null) return null;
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
      if (!handed && (coords !== null || Object.hasOwn(p, 'nativePaymentLaneIssued') || Object.hasOwn(p, 'nativePaymentRequestHash'))) return null;
      const history = unpaidEvents(operation, events, coords, committed, approved);
      if (!history) return null;
      const evidence = handed && await handoffEvidence(context, operation, coords, events, approval, forPayment);
      if (handed && !evidence) return null;
      const result = await readIssuedArtifacts({ sourceCapability, writer: p.walletAnchor.writer, jobId: terms.protocol.jobId, forPayment,
        issuance: { walletConfig, operation, claim, signedLane, recheckWallet: history.recheckWallet, ...evidence, now } });
      if (!result || !same(snapshot(), before) || (forPayment && !same(operation, requested))) return null;
      if (forPayment) {
        const time = now(), deadline = p.agreement.artifact.terms.deadline;
        if (!(time < deadline)) return null;
        if (handed) {
          const ends = [context.approvalEnd(operation), deadline], begin = p.sessionBegin, saved = begin?.approvalSnapshot;
          if (terms.protocol.sellerTransport?.delegation || begin || p.sessionDelegation || p.sessionCommandCapability) {
            ends.push(saved?.originalDeadline, saved?.currentDeadline, saved?.expiresAt,
              begin?.scope?.expiresAt, p.sessionDelegation?.payload?.expiresAt);
          }
          if (![time, ...ends].every(value => Number.isSafeInteger(value) && value > 0)
            || Math.min(...ends) - time < PAYMENT_SIGN_MIN_LEFT_MS) return null;
        }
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
