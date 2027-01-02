// Consumed, opt-in SOURCE/loopback capability. SDK intake's bft-final field
// describes one node's included view, NOT independent consensus.
// Changed here: checkNativePaymentEvidence checks the shape of the seller-signed
// artifact before it reads any field.
import { retainedDeal } from './rfq-purchase-checks.mjs';
import { canonicalSellerSettlementId, contentHash, paymentEvidenceAddress, verifySettlementEvidence } from '@kynesyslabs/dacs';
import { createDemosSr2Adapter, createInMemoryDemosSr2Journal, demosSr2LookupCause, isDemosSr2Contradiction, verifyReceiptWithCause } from './demos-sr2-adapter.mjs';
import { agreementTerms, ed25519Deps } from './purchase-protocol.mjs';
import { isDevnetSettlementTransport } from '../wallet/devnet-native-transport.mjs';

export const NATIVE_PAYMENT_EVIDENCE = 'sdk-pay-dem-intake-native-evidence/loopback-v1';
const capabilities = new WeakSet();
export function nativePaymentEvidenceConfig(value) {
  if (value == null) return null;
  if (!capabilities.has(value)) throw new TypeError('nativePaymentEvidence requires an explicit constructed loopback consumer capability, not approval or verified-status flags');
  return value;
}
export const usesNativePaymentEvidence = (op) => op?.terms?.protocol?.nativePaymentEvidence === NATIVE_PAYMENT_EVIDENCE;

const isPlainObject = (value) => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;

// No missing/malformed/unknown answer is interpreted as true absence. This
// classifier does not establish validity; present records still need all the
// independent native/signature/tuple checks below.
export function nativeEvidenceReadOutcome(record) {
  if (record?.status === 'present') return null;
  const nativeReadStatus = record?.status ?? 'missing';
  return { disposition: nativeReadStatus === 'absent' ? 'absent' : ['invalid', 'rejected'].includes(nativeReadStatus) && record.authenticated === true ? 'rejected' : 'indeterminate',
    ...(record?.authenticated === true ? { authenticated: true } : {}),
    nativeReadStatus, reason: String(record?.reason ?? (nativeReadStatus === 'absent' ? 'native-payment-evidence-not-anchored' : 'native-payment-evidence-read-incomplete')).slice(0,240),
    ...(record?.code ? { code: record.code } : {}) };
}

// The one payment transaction reference of a seller-signed artifact, or null
// when paymentTxRefs is not an array of exactly one plain object.
function singlePaymentTxRef(artifact) {
  const refs = artifact.paymentTxRefs;
  return Array.isArray(refs) && refs.length === 1 && isPlainObject(refs[0]) ? refs[0] : null;
}

function evidenceTerms(agreement, purchase, txHash, blockNumber) {
  if (!purchase) return agreementTerms(agreement);
  const transfer = purchase.state?.protocol?.transfer;
  if (transfer && typeof txHash === 'string' && transfer.txHash === txHash && transfer.blockNumber === blockNumber
      && Number.isSafeInteger(blockNumber) && blockNumber >= 0 && canonicalSellerSettlementId({ kind: 'demos', txHash })) {
    return retainedDeal(purchase)?.terms;
  }
}

// The content hash of an artifact, or null when it is not canonical JSON.
function contentHashOrNull(artifact) {
  try { return contentHash(artifact); } catch { return null; }
}

// Independently derive the verifier context from the retained signed Agreement
// and the buyer's observed tuple; the seller's HTTP answer is not a verdict.
// A malformed artifact (not a plain object, not hashable, or not carrying exactly
// one plain-object payment reference) fails on scope; it never throws.
export async function checkNativePaymentEvidence({ artifact, agreement, purchase, writer, txHash, blockNumber }) {
  const terms = evidenceTerms(agreement, purchase, txHash, blockNumber);
  const scopeMismatch = { decision: 'fail', reasons: ['native-payment-evidence-scope-mismatch'] };
  if (!terms || !isPlainObject(artifact)) return scopeMismatch;
  const address = paymentEvidenceAddress(terms.jobId, terms.rail, terms.paymentPhaseIndex);
  const paymentTxRef = singlePaymentTxRef(artifact);
  if (writer !== terms.seller || artifact.jobId !== terms.jobId || artifact.phase !== 'pay-dem'
      || artifact.outcome !== 'success' || paymentTxRef === null
      || paymentTxRef.kind !== 'demos' || paymentTxRef.txHash !== txHash
      || paymentTxRef.blockNumber !== blockNumber || artifact.paymentAmount?.amount !== terms.price.amount
      || artifact.paymentAmount?.currency !== 'DEM' || artifact.settlementFinality?.model !== 'bft-final'
      || artifact.signature?.signer !== writer) return scopeMismatch;
  const artifactHash = contentHashOrNull(artifact);
  if (artifactHash === null) return scopeMismatch;
  const ref = { anchor: { kind: 'storage-program', locator: address }, contentHash: artifactHash };
  return verifySettlementEvidence(artifact, { orchestrator: writer,
    agreement: { amount: terms.price.amount, currency: terms.price.currency },
    rail: { railId: terms.rail, railType: 'demos-native', asset: 'DEM', assetSpec: { kind: 'native-dem' }, network: 'demos', networkSpec: { kind: 'demos' }, handler: 'pay-dem' },
    attestationRef: ref, result: { ok: true, txRefs: [{ kind: 'demos', txHash, blockNumber }] },
    paymentAddress: { railId: terms.rail, phaseIndex: terms.paymentPhaseIndex } }, ed25519Deps);
}

// `anchorEvidence` is a narrow operator-owned wallet boundary, never a buyer
// key or Boolean authority. Tests call the unchanged packaged wallet bridge.
// Reader and observer always use the actual pinned SDK/adapter on this origin.
export function createNativePaymentEvidenceConsumer({ rpcUrl, sourceCapability = null, anchorEvidence, fetchImpl = globalThis.fetch, now = () => Date.now() }) {
  const rpc = new URL(rpcUrl);
  if (!sourceCapability) throw new TypeError('native payment evidence requires its source capability');
  if ((!isDevnetSettlementTransport(sourceCapability) || rpc.href !== sourceCapability.pins.endpoint)) throw new TypeError('native payment evidence requires the exact opaque SettlementEvidence source capability');
  if (rpc.username || rpc.password || rpc.pathname !== '/' || rpc.search || rpc.hash) throw new TypeError('native payment evidence requires the exact opaque source');
  if (anchorEvidence !== undefined && typeof anchorEvidence !== 'function') throw new TypeError('anchorEvidence must be a wallet capability');
  const sourceReader = sourceCapability.chainReader();
  const observer = { observeDemosTransfer: (hash) => sourceReader.observeTransfer(hash) };
  const memory = createInMemoryDemosSr2Journal();
  const adapter = createDemosSr2Adapter({ rpcUrl: rpc.href, sourceCapability, now, fetchImpl,
    journal: { ...memory, put: async () => { throw new Error('native evidence reader cannot write'); } } });
  const capability = Object.freeze({ source: NATIVE_PAYMENT_EVIDENCE, rpcOrigin: rpc.origin,
    observeDemosTransfer: observer.observeDemosTransfer,
    anchorEvidence,
    // Chain readback: the buyer never asks
    // the seller's wallet journal. Only the bytes it was given (its own retained
    // ones or the seller answer's) are authenticated; with none it is unknown.
    // `projectionAttribution` names where the caller got those bytes; it and a
    // failed source read's error (`cause`) are diagnostics on a result that is
    // not present, and never change its disposition.
    async readEvidence({ agreement, purchase, writer, txHash, blockNumber, committedAt, signedProjection, projectionAttribution }) {
      const terms = evidenceTerms(agreement, purchase, txHash, blockNumber);
      if (!terms || (purchase && (purchase.state.protocol.commitment.committedAt !== committedAt || writer !== terms.seller))) {
        return { disposition: 'indeterminate', reason: 'native-payment-evidence-scope-mismatch' };
      }
      const address = paymentEvidenceAddress(terms.jobId, terms.rail, terms.paymentPhaseIndex);
      const diagnosed = (result, cause) => ({ ...result, ...(projectionAttribution === undefined ? {} : { projectionAttribution }), ...(cause === undefined ? {} : { cause }) });
      try {
        // Only public signed CREATE bytes are recovered. A retained wallet
        // status is not evidence and this callback cannot grant another send.
        // Proof evidence canonicalizes JSON for its own hash. That text is
        // NOT a lossless projection of SDK JSON.stringify(content) signing
        // order. Recover the original public transaction from the explicit
        // scoped journal where available; never rewrite content or its hash.
        const projection = signedProjection;
        if (!projection) return { disposition: 'indeterminate', nativeReadStatus: 'public-projection-missing', reason: 'original-public-signed-create-projection-unavailable' };
        const record = await adapter.read(address, { expectedWriter: writer, expectedArtifactKind: 'SettlementEvidence', signedProjection: projection });
        const incomplete = nativeEvidenceReadOutcome(record);
        if (incomplete) return incomplete.disposition === 'absent' ? { ...incomplete, disposition: 'indeterminate' } : incomplete;
        // Receipt and artifact contradictions concern authenticated bytes.
        // A separate fresh transfer response still has one-node authority only.
        const decided = (result) => result.disposition === 'rejected' ? { ...result, authenticated: true } : result;
        const { verdict: validity, cause } = await verifyReceiptWithCause(adapter, { receipt: record.receipt, logicalAddress: address, artifact: record.artifact, expectedWriter: writer, artifactKind: 'SettlementEvidence', signedProjection: projection });
        if (validity !== 'valid') return decided(diagnosed({ disposition: validity === 'invalid' ? 'rejected' : 'indeterminate', nativeReadStatus: `receipt-${validity}`, reason: `native-payment-evidence-receipt-${validity}` }, cause));
        const check = await checkNativePaymentEvidence({ artifact: record.artifact, agreement, purchase, writer, txHash, blockNumber });
        if (check.decision !== 'pass') return decided({ disposition: 'rejected', reason: check.reasons.join('; ') });
        const observed = await observer.observeDemosTransfer(txHash);
        const raw = (claim) => claim.replace(/^did:demos:agent:/, '').replace(/^0x/, '').toLowerCase();
        if (observed.status !== 'included') return { disposition: 'indeterminate', nativeReadStatus: `payment-${observed.status ?? 'missing'}`, reason: observed.reason ?? 'native-payment-observation-not-included' };
        if (!Number.isSafeInteger(committedAt) || observed.txHash !== txHash || observed.blockNumber !== blockNumber
            || observed.payer !== raw(terms.buyer) || observed.payee !== raw(terms.payee) || observed.amountOs !== terms.price.amountOs
            || observed.includedAt < committedAt || observed.includedAt > terms.deadline || record.artifact.observedAt !== observed.includedAt
            || record.artifact.settlementFinality.finalityObservedAt !== observed.includedAt) return { disposition: 'indeterminate', nativeReadStatus: 'payment-tuple-unconfirmed', reason: 'native-evidence-observed-tuple-time-or-commitment-mismatch' };
        return { disposition: 'present', artifact: record.artifact, ref: { anchor: { kind: 'storage-program', locator: address }, contentHash: contentHash(record.artifact) }, receipt: record.receipt,
          signedProjection: JSON.parse(JSON.stringify(projection)),
          evidenceMode: 'explicit-pinned-source; one-node-included-view; not-independent-finality' };
      } catch (error) {
        // Only the adapter's own authenticated contradiction is terminal.
        const authenticated = isDemosSr2Contradiction(error);
        return diagnosed({ disposition: authenticated ? 'rejected' : 'indeterminate', nativeReadStatus: error?.code ?? 'error',
          ...(authenticated ? { authenticated: true } : {}),
          ...(error?.code ? { code:error.code } : {}), reason: String(error?.message ?? error).slice(0,240) }, demosSr2LookupCause(error)); }
    } });
  capabilities.add(capability);
  return capability;
}
