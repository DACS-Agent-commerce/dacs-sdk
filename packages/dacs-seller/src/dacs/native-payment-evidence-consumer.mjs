// Run-time port of http-mcp/src/dacs/native-payment-evidence-consumer.mjs at
// DACS-Agent-commerce/frontend 15fdf23: the whole file. Changed here:
// checkNativePaymentEvidence checks the shape of the seller-signed artifact
// before it reads any field, and readEvidence asks its own journal reader only
// when the projection it was given does not hold the signed bytes, or is signed
// over the hash alone in a block that takes the chain-bound form.
// Consumed, opt-in SOURCE/loopback capability. SDK intake's bft-final field
// describes the fixture node's included view, NOT independent consensus.
import { canonicalize, contentHash, createPayDemSellerObserver, paymentEvidenceAddress, sha256Hex, verifySettlementEvidence } from '@kynesyslabs/dacs';
import { demosAddressFromClaim, normalizeDemosNativeAddress } from '@kynesyslabs/dacs/rails';
import { createDemosSr2Adapter, createInMemoryDemosSr2Journal, DEMOS_SR2_REPLY_BYTES } from './demos-sr2-adapter.mjs';
import { agreementTerms, ed25519Deps } from './purchase-protocol.mjs';
import { requestChainCheck } from './request-chain-check.mjs';
import { isDevnetSettlementTransport } from './devnet-source.mjs';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';

export const NATIVE_PAYMENT_EVIDENCE = 'sdk-pay-dem-intake-native-evidence/loopback-v1';
const capabilities = new WeakSet();
export function nativePaymentEvidenceConfig(value) {
  if (value == null) return null;
  if (!capabilities.has(value)) throw new TypeError('nativePaymentEvidence requires an explicit constructed loopback consumer capability, not approval or verified-status flags');
  return value;
}
/** The observations of a native read that found nothing. A miss is no proof that nothing was executed. */
export const NATIVE_READ_MISSES = Object.freeze(['name-index-miss', 'native-address-miss']);
export const usesNativePaymentEvidence = (op) => op?.terms?.protocol?.nativePaymentEvidence === NATIVE_PAYMENT_EVIDENCE;

const isPlainObject = (value) => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;

// A signed CREATE projection is checked before the adapter clones it: a plain
// object whose JSON fits one node reply. A projection that cannot serialize is
// refused the same way.
function boundedProjection(projection) {
  if (!isPlainObject(projection)) return false;
  try { return Buffer.byteLength(JSON.stringify(projection)) <= DEMOS_SR2_REPLY_BYTES; } catch { return false; }
}
// Whether the projection still holds the signed bytes: its hash covers the key order of its content, which a saved copy can have lost.
const holdsSignedBytes = (projection) => boundedProjection(projection) && isPlainObject(projection.content) && sha256Hex(JSON.stringify(projection.content)) === projection.hash;

// No missing/malformed/unknown answer is interpreted as true absence. This
// classifier does not establish validity; present records still need all the
// independent native/signature/tuple checks below.
export function nativeEvidenceReadOutcome(record) {
  if (record?.status === 'present') return null;
  const nativeReadStatus = record?.status ?? 'missing';
  return { disposition: nativeReadStatus === 'absent' ? 'absent' : 'indeterminate',
    nativeReadStatus, reason: String(record?.reason ?? (nativeReadStatus === 'absent' ? 'native-payment-evidence-not-anchored' : 'native-payment-evidence-read-incomplete')).slice(0,240),
    ...(record?.code ? { code: record.code } : {}) };
}

// The one payment transaction reference of a seller-signed artifact, or null
// when paymentTxRefs is not an array of exactly one plain object.
function singlePaymentTxRef(artifact) {
  const refs = artifact.paymentTxRefs;
  return Array.isArray(refs) && refs.length === 1 && isPlainObject(refs[0]) ? refs[0] : null;
}

// The content hash of an artifact, or null when it is not canonical JSON.
function contentHashOrNull(artifact) {
  try { return contentHash(artifact); } catch { return null; }
}

// Independently derive the verifier context from the retained signed Agreement
// and the buyer's observed tuple; the seller's HTTP answer is not a verdict.
// A malformed artifact (not a plain object, not hashable, or not carrying exactly
// one plain-object payment reference) fails on scope; it never throws.
export async function checkNativePaymentEvidence({ artifact, agreement, writer, txHash, blockNumber }) {
  const terms = agreementTerms(agreement);
  const address = paymentEvidenceAddress(agreement.jobId, terms.rail, terms.paymentPhaseIndex);
  const scopeMismatch = { decision: 'fail', reasons: ['native-payment-evidence-scope-mismatch'] };
  if (!isPlainObject(artifact)) return scopeMismatch;
  const paymentTxRef = singlePaymentTxRef(artifact);
  if (writer !== terms.seller || artifact.jobId !== agreement.jobId || artifact.phase !== 'pay-dem'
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

/**
 * Whether an observed included transfer is the Agreement's payment, for both settlement profiles: the node attests its execution, the
 * transaction `txHash`, the buyer as payer, the seller as payee (the payout address must be the seller's own), the exact price and an
 * inclusion time from `committedAt` up to the deadline. `terms` is `agreementTerms(agreement)`. Returns false for anything else, including
 * an address that is not a Demos address and an inclusion without confirmed execution.
 */
export function observedTransferMatches(observed, { txHash, terms, committedAt }) {
  const buyer = demosAddressFromClaim(terms.buyer), seller = demosAddressFromClaim(terms.seller);
  return Number.isSafeInteger(committedAt) && buyer !== null && seller !== null && normalizeDemosNativeAddress(terms.payee) === seller
    && observed.execution === 'executed' && observed.txHash === txHash && normalizeDemosNativeAddress(observed.payer) === buyer && normalizeDemosNativeAddress(observed.payee) === seller
    && observed.amountOs === terms.price.amountOs && observed.includedAt >= committedAt && observed.includedAt <= terms.deadline;
}

// `anchorEvidence` is a narrow operator-owned wallet boundary, never a buyer
// key or Boolean authority. Tests call the unchanged packaged wallet bridge.
// Reader and observer always use the actual pinned SDK/adapter on this origin.
// In source mode `binding` and `observeIdentity` are the live adapter's identity inputs (see createDemosSr2Adapter).
export function createNativePaymentEvidenceConsumer({ rpcUrl, sourceCapability = null, binding, observeIdentity, anchorEvidence, readSignedProjection, fetchImpl = globalThis.fetch, now = () => Date.now(), signatureChainId }) {
  if (anchorEvidence !== undefined) assertKitOperationAdmitted('createNativePaymentEvidenceConsumer');
  const rpc = new URL(rpcUrl);
  const source = sourceCapability !== null;
  if (source && (!isDevnetSettlementTransport(sourceCapability) || rpc.href !== sourceCapability.pins.endpoint)) throw new TypeError('native payment evidence requires the exact opaque SettlementEvidence source capability');
  if ((!source && (rpc.protocol !== 'http:' || rpc.hostname !== '127.0.0.1')) || rpc.username || rpc.password || rpc.pathname !== '/' || rpc.search || rpc.hash) throw new TypeError('native payment evidence requires owned literal loopback or the exact opaque source');
  if (anchorEvidence !== undefined && typeof anchorEvidence !== 'function') throw new TypeError('anchorEvidence must be a wallet capability');
  if (readSignedProjection !== undefined && typeof readSignedProjection !== 'function') throw new TypeError('readSignedProjection must be an explicit read-only public seller journal capability');
  const fixtureFetch = async (url, init) => {
    const response = await fetchImpl(url, { ...init, redirect: 'error' });
    if (!source && response.headers.get('x-dacs-simulation') !== 'fixture') throw new Error('native evidence requires the owned simulation marker');
    return response;
  };
  const sourceReader = source ? sourceCapability.chainReader({ chainCheck: requestChainCheck }) : null;
  const observer = source ? { observeDemosTransfer: (hash) => sourceReader.observeTransfer(hash) } : createPayDemSellerObserver({ rpc: rpc.href, fetchImpl: fixtureFetch });
  const memory = createInMemoryDemosSr2Journal();
  const adapter = createDemosSr2Adapter({ rpcUrl: rpc.href, sourceCapability, binding, observeIdentity, now, fetchImpl: fixtureFetch, signatureChainId, chainCheck: requestChainCheck,
    journal: { ...memory, put: async () => { throw new Error('native evidence reader cannot write'); } } });
  async function journalKeeps(projection, scope, answerProjectionOnly) {
    if (!readSignedProjection || answerProjectionOnly) return false;
    const signed = await readSignedProjection(scope);
    return Boolean(signed) && canonicalize(signed) === canonicalize(projection);
  }
  const capability = Object.freeze({ source: NATIVE_PAYMENT_EVIDENCE, rpcOrigin: rpc.origin,
    observeDemosTransfer: observer.observeDemosTransfer,
    anchorEvidence,
    // answerProjectionOnly (DACS_BUYER_CHAIN_READBACK=on): the buyer never asks
    // the seller's wallet journal. Only the bytes it was given (its own retained
    // ones or the seller answer's) are authenticated; with none it is unknown.
    async readEvidence({ agreement, writer, txHash, blockNumber, committedAt, signedProjection, retainedReceipt, answerProjectionOnly = false }) {
      const terms = agreementTerms(agreement);
      const address = paymentEvidenceAddress(agreement.jobId, terms.rail, terms.paymentPhaseIndex);
      try {
        // Only public signed CREATE bytes are recovered. A retained wallet
        // status is not evidence and this callback cannot grant another send.
        // Proof evidence canonicalizes JSON for its own hash. That text is
        // NOT a lossless projection of SDK JSON.stringify(content) signing
        // order. Recover the original public transaction from the explicit
        // scoped journal where available; never rewrite content or its hash.
        // A given projection that still holds those bytes is used as it is.
        const retainedProjection = readSignedProjection && !answerProjectionOnly && !holdsSignedBytes(signedProjection) ? await readSignedProjection({ jobId: agreement.jobId, logicalAddress: address, writer }) : undefined;
        const projection = retainedProjection ?? signedProjection;
        if (answerProjectionOnly && !projection) return { disposition: 'indeterminate', nativeReadStatus: 'public-projection-missing', reason: 'original-public-signed-create-projection-unavailable' };
        if (projection && !boundedProjection(projection)) return { disposition: 'indeterminate', nativeReadStatus: 'public-projection-malformed', reason: 'signed-create-projection-not-a-bounded-plain-object' };
        // Whether the seller's journal keeps exactly these bytes. The adapter asks only when they are signed over the hash alone and the
        // including block takes another form; the journal is read at most once. Bytes that only came with an answer never count as kept.
        let kept = retainedProjection ? Promise.resolve(true) : undefined;
        const isKept = () => (kept ??= journalKeeps(projection, { jobId: agreement.jobId, logicalAddress: address, writer }, answerProjectionOnly));
        const proof = projection ? { signedProjection: projection, isKept } : {};
        const record = await adapter.read(address, { expectedWriter: writer, expectedArtifactKind: 'SettlementEvidence', ...proof });
        const incomplete = nativeEvidenceReadOutcome(record);
        if (incomplete) return answerProjectionOnly && incomplete.disposition === 'absent' ? { ...incomplete, disposition: 'indeterminate' } : incomplete;
        // answerProjectionOnly: the bytes it was given have now authenticated on
        // chain, so a rejection from here on is about what they read back.
        const decided = (result) => answerProjectionOnly && result.disposition === 'rejected' ? { ...result, authenticated: true } : result;
        const validity = await adapter.verifyReceipt({ receipt: record.receipt, logicalAddress: address, artifact: record.artifact, expectedWriter: writer, artifactKind: 'SettlementEvidence', ...proof });
        if (validity !== 'valid') return { disposition: 'indeterminate', nativeReadStatus: `receipt-${validity}`, reason: `native-payment-evidence-receipt-${validity}` };
        // The check answers `invalid` for a receipt that differs and for a block that does not confirm it yet, so the reason names both.
        if(retainedReceipt!==undefined){const retainedValidity=await adapter.verifyReceipt({receipt:retainedReceipt,logicalAddress:address,artifact:record.artifact,expectedWriter:writer,artifactKind:'SettlementEvidence',...proof});if(retainedValidity!=='valid')return{disposition:'indeterminate',reason:'native-retained-receipt-'+(retainedValidity==='invalid'?'unconfirmed-or-different':retainedValidity)};}
        const check = await checkNativePaymentEvidence({ artifact: record.artifact, agreement, writer, txHash, blockNumber });
        if (check.decision !== 'pass') return decided({ disposition: 'rejected', reason: check.reasons.join('; ') });
        const observed = await observer.observeDemosTransfer(txHash);
        if (observed.status !== 'included') return { disposition: 'indeterminate', nativeReadStatus: `payment-${observed.status ?? 'missing'}`, reason: observed.reason ?? 'native-payment-observation-not-included' };
        if (!observedTransferMatches(observed, { txHash, terms, committedAt }) || observed.blockNumber !== blockNumber || record.artifact.observedAt !== observed.includedAt
            || record.artifact.settlementFinality.finalityObservedAt !== observed.includedAt) return { disposition: 'indeterminate', reason: 'native-evidence-observed-tuple-time-or-commitment-mismatch' };
        if (!projection) return { disposition:'indeterminate',nativeReadStatus:'public-projection-missing',reason:'original-public-signed-create-projection-unavailable' };
        return { disposition: 'present', artifact: record.artifact, ref: { anchor: { kind: 'storage-program', locator: address }, contentHash: contentHash(record.artifact) }, receipt: retainedReceipt ?? record.receipt,
          signedProjection: JSON.parse(JSON.stringify(projection)),
          evidenceMode: source ? 'explicit-pinned-source; one-node-included-view; not-independent-finality' : 'simulated-fixture; one-node-included-view; not-independent-finality' };
      } catch (error) { return { disposition: 'indeterminate', nativeReadStatus: error.code ?? 'error',
        ...(error.observation === 'name-index-miss' && error.connectionId ? { connectionId: error.connectionId } : {}),
        ...(error.createdByAnother === true ? { createdByAnother: true } : {}),
        ...(error.code ? { code:error.code } : {}), ...(NATIVE_READ_MISSES.includes(error.observation)?{nativeObservation:error.observation}:{}), reason: String(error.message).slice(0,240) }; }
    } });
  capabilities.add(capability);
  return capability;
}
