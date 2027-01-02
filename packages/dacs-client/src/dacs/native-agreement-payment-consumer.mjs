import { setPaymentTime } from '../wallet/payment-time.mjs';
import { nativePayloadDigest } from '../wallet/payload-helpers.mjs';
import { sameIncludedFact } from '../util/purchase-readback-cache.mjs';
import { createImmutableReadbacks } from '../util/immutable-readbacks.mjs';
// Bounded consumer capability, not a new protocol/wallet profile. The normal
// wallet still approves/signs/confirms the native transfer. Coordinates retain
// a one-time handoff; the existing public SR-2 journal serializes CREATE plans.
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { isDevnetAgreementTransport } from '../wallet/devnet-native-transport.mjs';
import { bindPaymentProof } from '../wallet/payment-proof.mjs';
import { paymentJournalLock } from './payment-close-journal.mjs';
import { armPayment, retainedRefusal } from '../wallet/payment-key.mjs';
import { walletLane, walletLaneKey } from '../wallet/wallet-lane.mjs';
import { holdsLane } from './sr2-plan.mjs';
import { createDemosSr2Adapter } from './demos-sr2-adapter.mjs';
import { paymentSoFar } from './delegated-commands.mjs';
import { hasRfqPaymentTerms, rfqPaymentRecord } from './rfq-payment-record.mjs';
import { HANDED_TO_WALLET } from './unpaid-closing.mjs';
import { createSellerSr2AgreementAnchor, SELLER_SR2_PUBLIC_PROJECTION } from './seller-sr2-agreement-consumer.mjs';
import { claimForAddress } from '../signatures.mjs';
import { OperationError } from '../client-errors.mjs';

export const NATIVE_AGREEMENT_PAYMENT = 'native-dem-once-after-public-agreement-and-fixture-commitment';
const nativeTerms = op => op?.terms?.protocol?.profile === 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1'
  && op.terms.protocol.nativePayment === NATIVE_AGREEMENT_PAYMENT;
// The terms select the recovery path even before a wallet guard has been issued.
export function usesNativeAgreementPaymentProfile(op) {
  return nativeTerms(op) && (hasRfqPaymentTerms(op) || op.terms.protocol.sellerAgreementProjection === SELLER_SR2_PUBLIC_PROJECTION);
}

// A negotiated payment also needs its retained record for issue.
export function usesNativeAgreementPayment(op) {
  return usesNativeAgreementPaymentProfile(op) && (!hasRfqPaymentTerms(op) || Boolean(rfqPaymentRecord(op)));
}
// The end of a refusal for a purchase whose payment was handed out: that it may have been sent. Before that a refusal says nothing about it.
const soFar = (op) => { const said = paymentSoFar(op, ''); return said && `; ${said}`; };
/** Returns a retained Agreement CREATE receipt's nonce, a canonical decimal string, as a safe integer of at least 1, or null for any other value. */
export function createNonceOf(value) {
  if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value)) return null;
  const nonce = Number(value);
  return Number.isSafeInteger(nonce) ? nonce : null;
}
export function nativeAgreementPaymentConfig(value, { walletConfig, sellerSr2Commitment, db, ops, coordinates, fetchImpl, now, readbackCache = null }) {
  if (value === undefined || value === null) return null;
  const sourceCapability = isDevnetAgreementTransport(value) ? value : null;
  if (!sourceCapability) throw new TypeError('native Agreement transport capability required');
  const rpc = new URL(walletConfig?.rpcUrl ?? 'https://held.invalid');
  if ((walletConfig.sourceCapability !== sourceCapability || rpc.href !== sourceCapability.pins.endpoint) || !sellerSr2Commitment?.publicProjection
    || !walletConfig?.journal || !coordinates || !ops) throw new TypeError('native Agreement payment requires the existing loopback wallet, public projection, fixture commitment, durable coordinates and the purchase history');
  const journal = walletConfig.journal;
  const immutable=createImmutableReadbacks();
  const reader = createSellerSr2AgreementAnchor({ reader:createDemosSr2Adapter({rpcUrl:rpc.href,sourceCapability,journal:{get:()=>null,put:()=>{throw new Error('read-only source observer');},records:()=>[],withWalletLock:(_k,work)=>work()},fetchImpl,now}) });
  const workflowKey = (op) => `plugin/native-payment/${JSON.stringify([op.terms.network, op.terms.buyer.wallet])}`;
  const lane = (op) => walletLane({ network: op.terms.network, chainIdentity: sourceCapability.pins.chainIdentity, address: op.terms.buyer.wallet });
  const laneKey = (op) => walletLaneKey(lane(op));
  function assertSourceBound(op) {
    if(op.terms.domain.mode !== 'public-chain-read' || op.terms.domain.chainIdentity !== sourceCapability.pins.chainIdentity || op.terms.network !== sourceCapability.pins.network || canonicalize(op.terms.protocol.transportBinding) !== canonicalize(sourceCapability.transportBinding)) throw new OperationError('network_identity_mismatch',`these terms do not carry the exact source capability binding${soFar(op)}`);
  }
  function negotiatedRecord(op) {
    assertSourceBound(op);
    const record = nativeTerms(op) && rfqPaymentRecord(op);
    if (!record) throw new OperationError('agreement_unverified', `the negotiated purchase and seller commitment must match${soFar(op)}`);
    return record;
  }
  function assertHandoff(op, issued) {
    const p = op.state?.protocol ?? {};
    const matches = issued ? p.nativePaymentLaneIssued === true
      : op.status === 'payment_handoff' && p.nativePaymentLaneIssued === undefined;
    if (!matches || p.stage !== 'seller-committed' || p.paymentRequest !== HANDED_TO_WALLET) {
      throw new OperationError('native_payment_lane_held', `the negotiated payment handoff must match the wallet guard${soFar(op)}`);
    }
  }
  function unresolved(op) {
    assertSourceBound(op);
    const pending = coordinates.unresolvedForSender(op.terms.buyer.wallet, op.id, ['payment_handoff', 'broadcast_reported', 'payment_uncertain', 'publication_handoff']);
    if (pending.length) throw new OperationError('unresolved_payment', `the shared wallet nonce lane has an unresolved handoff; no CREATE or payment may be issued${soFar(op)}`);
  }
  async function assertReady(op) {
    unresolved(op);
    const records = await journal.entries();
    // An approved order was never handed out, so a wallet payment row with its name means that the purchase file is older. A bare
    // 'key-called' row comes from a payment without an order; any other row without an order cannot be read.
    if (op.status === 'approved' && records.some(([key, row]) => key.startsWith('devnet/payment-key/') && (typeof row?.operationId === 'string'
      ? row.operationId === op.id : row?.stage !== 'key-called' || Object.keys(row).length > 1))) {
      throw new OperationError('unresolved_payment', 'Do not pay again: the wallet\'s own records name a payment for this order or cannot be read, while the purchase file shows none, so that file looks like an older copy; no payment was handed out, signed or sent now. Put its newest copy back and run buy again, or ask for help.');
    }
    const writer = claimForAddress(op.terms.buyer.wallet);
    for (const [key, plan] of records) if (key.startsWith('sr2/adapter/') && await holdsLane(plan, writer, journal, sourceCapability)) {
      throw new OperationError('wallet_fenced', `an existing CREATE intent occupies the shared wallet lane; read it back first${soFar(op)}`);
    }
    const lane = await journal.get(laneKey(op));
    if (lane && lane.stage !== 'broadcast-accepted') throw new OperationError('wallet_fenced', `the shared CREATE journal has an unresolved wallet outcome${soFar(op)}`);
  }
  // The payment handoff gate and the wallet guard read always re-read the
  // chain's current Agreement state. Only callers off the payment path
  // (pre-approval gate, post-payment evidence) pass reuseVerified to accept
  // this purchase's own verified proof within the short TTL. A fresh read that
  // no longer verifies evicts that proof. With the purchase cache on, a hit at
  // a payment gate still re-runs the storage search, native GET and exact
  // data/metadata/owner/provenance comparison; it skips only the transaction
  // and block authentication pinned by the cached block hash.
  async function verifyAgreement(op, { reuseVerified = false } = {}) {
    if (hasRfqPaymentTerms(op)) {
      negotiatedRecord(op);
      await sourceCapability.observeBinding();
      return;
    }
    const a = op.state.protocol.agreement;
    const cacheKey={purchaseId:op.id,locator:a.ref.anchor.locator,contentHash:a.hash,scope:{agreement:a,writer:op.terms.buyer.wallet,binding:op.terms.protocol.transportBinding}};
    // With the purchase cache on, the short TTL also keys the exact scope bytes (Demos signs JSON.stringify bytes).
    const ttlKey=readbackCache?{...cacheKey,scope:{...cacheKey.scope,bytes:sha256Hex(JSON.stringify(cacheKey.scope))}}:cacheKey;
    if(sourceCapability&&reuseVerified&&immutable.get(ttlKey)){await sourceCapability.observeBinding();return;}
    const request = { logicalAddress: a.ref.anchor.locator, writer: claimForAddress(op.terms.buyer.wallet), agreementHash: a.hash, signedProjection: a.signedProjection, savedAgreement: a.artifact };
    const readVerified = () => reader.readAgreement(request);
    const checkCurrent = !reuseVerified ? async (hit) => { const current = await reader.recheckAgreement({ ...request, receipt: hit.native.receipt }); return current.disposition === 'present' ? undefined : current; }
      : async () => { await sourceCapability.observeBinding(); };
    const result = readbackCache ? await readbackCache.read({ purchaseId: op.id, receipt: a.anchorReceipt, scope: cacheKey.scope }, readVerified, checkCurrent) : await readVerified();
    if (result.disposition !== 'present' || (readbackCache && !sameIncludedFact(a.anchorReceipt, result.native?.receipt)) || result.native.nativeAddress !== a.anchorReceipt.nativeAddress
      || result.native.txRef.writeTxHash !== a.anchorReceipt.transactionRef.value) {
      immutable.delete(ttlKey);
      // The payment gate carries the reader's authentication mark. An
      // unmarked failure cannot lower an already verified delivery.
      throw Object.assign(new OperationError('agreement_unverified', `fresh native Agreement/projection readback did not verify; ${paymentSoFar(op, 'no payment is issued')}`),
        { readbackDisposition: result.disposition === 'present' || (result.disposition === 'rejected' && result.authenticated === true) ? 'rejected' : 'indeterminate',
          readbackAuthenticated: result.disposition === 'present' || result.authenticated === true });
    }
    immutable.put(ttlKey,true);
  }
  bindPaymentProof(sourceCapability.journal, ops, coordinates, journal, db);
  return { withWorkflow: (op, work) => paymentJournalLock(journal, workflowKey(op), work),
    withPaymentLane: (op, work) => paymentJournalLock(journal, laneKey(op), work), unresolved, assertReady, verifyAgreement,
    async paymentTime(op, payload, payLeft) {
      const digest = await nativePayloadDigest(payload.content);
      return () => setPaymentTime(sourceCapability.journal, op.terms.buyer.wallet, digest, payLeft);
    },
    async readLane(op, key) {
      if (key !== lane(op)) throw new OperationError('wallet_lane_mismatch', 'only this purchase wallet lane may be read');
      if (hasRfqPaymentTerms(op)) {
        assertHandoff(op, false);
        const record = negotiatedRecord(op);
        await assertReady(op);
        await sourceCapability.observeBinding();
        assertHandoff(op, false);
        if (key !== lane(op) || canonicalize(record) !== canonicalize(negotiatedRecord(op))) {
          throw new OperationError('native_payment_lane_held', 'the negotiated payment changed during the wallet check');
        }
        return record;
      }
      await assertReady(op); await verifyAgreement(op);
      const record = await journal.get(laneKey(op));
      if (!record || record.stage !== 'broadcast-accepted' || record.hash !== op.state.protocol.agreement.anchorReceipt.transactionRef.value) throw new OperationError('wallet_fenced', `the retained verified CREATE lane differs from this Agreement${soFar(op)}`);
      return { stage: record.stage, hash: record.hash, nonce: record.nonce };
    },
    armPayment: op => armPayment(sourceCapability, journal, op, coordinates.get(op.id), { ops, coordinates }),
    // Return the retained CREATE nonce and any payment refusal verified under the payer and key locks.
    // This read does not issue a guard, refresh the Agreement or change a journal record.
    async readRetainedLane(op, key, events) {
      if (key !== lane(op)) throw new OperationError('wallet_lane_mismatch', 'only this purchase wallet lane may be read');
      if (hasRfqPaymentTerms(op)) {
        assertHandoff(op, true);
        const retained = negotiatedRecord(op);
        const refusal = op.state.protocol.nativePaymentRequestHash && await retainedRefusal(sourceCapability, op, coordinates.get(op.id), events);
        return { readback: true, retained, ...(refusal ? { refusal } : {}) };
      }
      assertSourceBound(op);
      const receipt = op.state.protocol.agreement.anchorReceipt, nonce = createNonceOf(receipt.nonce);
      const record = await journal.get(laneKey(op));
      if (nonce === null || !record || record.stage !== 'broadcast-accepted' || record.hash !== receipt.transactionRef.value || record.nonce !== nonce) {
        throw new OperationError('wallet_fenced', `the retained CREATE lane differs from this Agreement${soFar(op)}`);
      }
      const refusal = op.state.protocol.nativePaymentRequestHash && await retainedRefusal(sourceCapability, op, coordinates.get(op.id), events);
      return { readback: true, retained: { stage: record.stage, hash: record.hash, nonce: record.nonce }, ...(refusal ? { refusal } : {}) };
    } };
}
