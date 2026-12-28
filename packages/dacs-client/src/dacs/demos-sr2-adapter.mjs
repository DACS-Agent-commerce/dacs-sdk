import { isSavedText } from '../util/saved-text.mjs';
import { checkStorageText } from './storage-text.mjs';
import { activeRig, committedRigInclusion, rememberNetwork } from '../util/network-selection.mjs';
// OFFLINE integration adapter, not a live Demos writer. Only marked literal
// loopback reads are permitted. The adapter has no key and never broadcasts.
// It plans immutable CREATEs, authenticates the exact wallet authorization,
// and authenticates SDK-wire fixture inclusion and native readback before
// projecting evidence with the pinned @kynesyslabs/dacs helpers.
//
// The original strict skeleton uses the local `sign` interface and a
// test-owned submitter. A separate explicit storage-anchor handoff may adopt
// the approved SDK envelope from the frozen wallet's injected journal; this
// does not loosen the strict skeleton or authorize any live send.
// The portable SDK receipt says "demos"; its enclosing result always says
// simulated-fixture, and its proof contains fixture validation data. Nothing
// here authenticates real validator signatures, consensus, fees or finality.
import {
  canonicalize, contentHash, isAnchorReceipt, logicalToStorageProgramName, sha256Hex,
  assertDemosWriteEvidence, decodeDemosAnchorReceiptProof,
  demosSignedTransactionProofHash, demosWriteEvidenceBindsReceiptContent,
  demosWriteEvidenceToAnchorReceipt,
} from '@kynesyslabs/dacs';
import { addressForClaim, verifyDemosSignature } from '../signatures.mjs';
import { canonicalSignature } from '../signatures.mjs';
import { buildStorageProgramCreatePayload, deriveStorageAddress } from './wallet-transactions.mjs';
import { BARE_HASH_DOMAIN, assertNoCallerSignatureDomain, inSignatureDomainPoolGrace, signatureDomainFromNetworkInfo, transactionSignatureMessage, verifyTransactionSignature } from './transaction-signature-domain.mjs';

// Supported public core helpers for the node's inclusion answer and the signed-to-executed content comparison.
import { decodeDemosCommittedInclusion, demosTransactionContentMatches, withSignedReferenceBlock } from '@kynesyslabs/dacs';
import { DemosSr2Error, createSr2ProgramLookup, demosSr2LookupCause, isLookupFailure, lookupFailure, reject } from './sr2-program-lookup.mjs';
import { isDevnetAgreementTransport } from '../wallet/devnet-native-transport.mjs';
import { RESPONSE_BYTE_LIMIT } from '../util/http.mjs';

export { DemosSr2Error, demosSr2LookupCause };
export const DEMOS_SR2_EVIDENCE_MODE = 'explicit-pinned-transport-single-node';
// The reply limit of each source read made under a caller's `signal`, enforced before the reply is decoded.
const SIGNALLED_REPLY_MAX_BYTES = 1048576;
// Plans with this version save and read back the issued stage before either handoff returns.
const HANDOFF_MARK = 1;
const PURCHASE_ENDED = 'purchase-ended-before-handoff';
// The handoff was issued to the host, whose own record proves the request never left it.
const PURCHASE_ENDED_UNFETCHED = 'purchase-ended-before-fetch';
// The request was fetched. The host's record, this journal and the chain prove that it was never signed and can never be included.
const PURCHASE_ENDED_UNSIGNED = 'purchase-ended-before-signature';
// Its purchase ended after the handoff, and the wallet's own row proved that its key was never called for it.
const PURCHASE_ENDED_KEY_NEVER_CALLED = 'purchase-ended-key-never-called';
// The wallet refused the write in the call that handed it over, before its key was called.
const REFUSED_BEFORE_SIGNATURE = 'refused-before-signature';
// Terminal stage for an unsigned plan retired after wallet denial or before handoff.
export const DENIED_UNSIGNED = 'denied-unsigned';
const NATIVE_ADDRESS = /^stor-[0-9a-f]{40}$/;
const EXACT_OWNER = /^0x[0-9a-f]{64}$/;
const HASH = /^[0-9a-f]{64}$/;
const LITERAL_LOOPBACK = new Set(['127.0.0.1', '[::1]']);
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const clone = (v) => structuredClone(v);
const exactHash = (v) => sha256Hex(canonicalize(v));
const integer = (v) => Number.isSafeInteger(v) && v >= 0;
const wireInteger = (v) => integer(v) ? v : typeof v === 'string' && /^(0|[1-9][0-9]*)$/.test(v) && integer(Number(v)) ? Number(v) : null;

/** Whether the signed content `c` is the CREATE of the retained `plan`: signer, address, nonce, time, amount 0, chain and data. The SDK adds the fees and four edits, whose values are not read here. */
export function signedCreateMatchesPlan(c, plan) {
  const initial = plan.payload.content;
  return c.from === plan.owner && c.from_ed25519_address === plan.owner && c.to === plan.nativeAddress && c.nonce === plan.nonce
    && c.timestamp === initial.timestamp && wireInteger(c.amount) === 0 && c.network === initial.network && c.chainIdentity === initial.chainIdentity
    && canonicalize(c.data) === canonicalize(initial.data) && Array.isArray(c.gcr_edits) && c.gcr_edits.length === 4;
}

// Node2's confirmed storageProgram projection can omit the two source-binding
// properties that remain present in the original signed CREATE. Restore that
// exact pair only in a fresh comparison copy, and only when an authentic
// projected/retained authorization binds the current source admission. Raw
// content is never a source of missing authorization and no input is mutated.
function sourceBoundStorageComparison({ sourceCapability, expectedIdentity, authenticContent, executedContent, authenticated }) {
  if (!sourceCapability || !authenticated || !object(authenticContent) || !object(executedContent)) return executedContent;
  const authenticBinding = typeof authenticContent.network === 'string' && authenticContent.network.length > 0
    && authenticContent.network === sourceCapability.pins.network
    && typeof authenticContent.chainIdentity === 'string' && authenticContent.chainIdentity.length > 0
    && authenticContent.chainIdentity === expectedIdentity;
  if (!authenticBinding) return executedContent;
  const hasNetwork = Object.hasOwn(executedContent, 'network');
  const hasChainIdentity = Object.hasOwn(executedContent, 'chainIdentity');
  return !hasNetwork && !hasChainIdentity
    ? { ...executedContent, network: authenticContent.network, chainIdentity: authenticContent.chainIdentity }
    : executedContent;
}

// Node2's public storage object can omit both creation-provenance properties.
// The omission is comparison-only: an independently retained/projected signed
// CREATE still supplies the hash, and the transaction plus containing block
// are authenticated below. Rich public projections remain byte-for-byte
// strict, while partial or present-invalid projections are never upgraded.
/**
 * Whether a storage program's creation provenance names the CREATE `txHash`: `createdByTx` is that hash and `interactionTxs`
 * lists it, both present. With neither member, returns `allowPairedAbsence`; one member alone is false.
 */
export function creationProvenanceMatches(native, txHash, allowPairedAbsence) {
  const hasCreatedByTx = Object.hasOwn(native, 'createdByTx');
  const hasInteractionTxs = Object.hasOwn(native, 'interactionTxs');
  if (!hasCreatedByTx && !hasInteractionTxs) return allowPairedAbsence;
  return hasCreatedByTx && hasInteractionTxs
    && native.createdByTx === txHash
    && Array.isArray(native.interactionTxs)
    && native.interactionTxs.includes(txHash);
}

/**
 * `reader`'s receipt verdict for `input` as `{ verdict, cause? }`: `cause` is the error a failed source read threw,
 * from a reader with `verifyReceiptDiagnostic`; a reader with only `verifyReceipt` gives the verdict alone.
 */
export const verifyReceiptWithCause = async (reader, input) => (typeof reader.verifyReceiptDiagnostic === 'function'
  ? reader.verifyReceiptDiagnostic(input) : { verdict: await reader.verifyReceipt(input) });
// An authenticated contradiction: the exact writer's signed CREATE, named by
// the caller (not chosen by the node), verifies (its hash and signature, and
// its source binding) and its content contradicts what the caller pinned. Its
// code is `invalid` like every other refusal; the
// `contradiction` mark is what verifyReceipt answers `invalid` for, and what a
// purchase may end on (the source change). A node answer that does not authenticate, or is
// missing or unconfirmed, is refused unmarked: not established.
const contradict = (message) => { throw demosSr2Contradiction(message); };
export const demosSr2Contradiction = (message) => Object.assign(new DemosSr2Error('invalid', message), { contradiction: true });
export const isDemosSr2Contradiction = (error) => error instanceof DemosSr2Error && error.code === 'invalid' && error.contradiction === true;
// The signature domain a getNetworkInfo answer names, or null when it does not say.
function namedSignatureDomain(info) {
  try { return signatureDomainFromNetworkInfo(info); } catch { return null; }
}

// Offline journal only. Retaining the same journal across adapter instances,
// or restoring its serializable snapshot, preserves issued handoffs. A real
// deployment requires an atomic durable wallet journal, including ALL other
// wallet operations. This helper deliberately makes no durability claim.
export function createInMemoryDemosSr2Journal(initial = []) {
  const records = new Map(initial.map((r) => [r.planId, clone(r)]));
  const tails = new Map();
  return {
    get: (id) => records.has(id) ? clone(records.get(id)) : null,
    put: (r) => records.set(r.planId, clone(r)),
    records: () => [...records.values()].map(clone),
    async withWalletLock(key, work) {
      const previous = tails.get(key) ?? Promise.resolve();
      let unlock;
      const next = new Promise((resolve) => { unlock = resolve; });
      tails.set(key, next);
      await previous;
      try { return await work(); } finally {
        unlock();
        if (tails.get(key) === next) tails.delete(key);
      }
    },
  };
}

function descriptor(record) {
  const { planId, logicalAddress, nativeAddress, writer, nonce, hash, envelopeHash, stage, transactionHash } = record;
  return { planId, logicalAddress, nativeAddress, writer, nonce, contentHash: hash, envelopeHash, stage,
    ...(transactionHash ? { transactionHash } : {}), evidenceMode: record.evidenceMode ?? DEMOS_SR2_EVIDENCE_MODE };
}

function inputs({ logicalAddress, artifact, writer, artifactKind, deliveryBinding, receiptContentHash = contentHash(artifact) }) {
  if (typeof logicalAddress !== 'string' || !logicalAddress || logicalAddress.trim() !== logicalAddress) reject('invalid', 'logical address is required');
  const programName = logicalToStorageProgramName(logicalAddress);
  if (programName.length > 256) reject('invalid', 'program name exceeds the offline fixture limit');
  const value = JSON.parse(canonicalize(artifact));
  if (!object(value) || Buffer.byteLength(canonicalize(value)) > 64 * 1024) reject('invalid', 'artifact must be a bounded JSON object');
  if (!HASH.test(receiptContentHash)) reject('invalid', 'receipt content hash must be SHA-256 hex');
  const owner = addressForClaim(writer);
  const envelopeHash = exactHash(value);
  if (artifactKind !== undefined && (typeof artifactKind !== 'string' || !/^[A-Za-z][A-Za-z0-9-]{0,79}$/.test(artifactKind))) reject('invalid', 'explicit artifact kind is malformed');
  if (deliveryBinding !== undefined && (artifactKind !== 'Deliverable' || !object(deliveryBinding))) reject('invalid', 'delivery binding is admitted only for an explicit Deliverable');
  return { logicalAddress, artifact: value, writer, owner, programName, hash: receiptContentHash, envelopeHash,
    ...(artifactKind !== undefined ? { artifactKind } : {}), ...(deliveryBinding !== undefined ? { deliveryBinding:clone(deliveryBinding) } : {}),
    metadata: { logicalAddress, contentHash: receiptContentHash, envelopeHash, ...(artifactKind !== undefined ? { artifactKind } : {}),
      ...(deliveryBinding !== undefined ? { deliveryBinding:clone(deliveryBinding) } : {}) } };
}

export function demosSr2TxRef(receipt) {
  return { kind: 'storage-program', address: receipt.nativeAddress, writeTxHash: receipt.transactionRef.value };
}

/**
 * The SR-2 adapter over a registered source capability. Two optional inputs bound its reads. With `signal`, each source read
 * carries that signal joined with its own `timeoutMs` deadline and a 1 MiB reply limit, the binding observation carries
 * `{signal, timeoutMs}`, a read after the signal aborts refuses `source-read-timeout`, and a name index past its eight pages
 * refuses `source-read-over-limit`. Beside an authenticated known program at most 32 other programs are read, and a deadline that
 * ends while they are read keeps that program as the answer; the caller's own cancellation does not. With `readArtifactMaxBytes`,
 * a native readback whose `data` has more canonical bytes refuses `source-read-over-limit` before it is authenticated. A reply over
 * the source's byte limit refuses `source-read-over-limit`.
 */
export function createDemosSr2Adapter({ rpcUrl, journal, fetchImpl = globalThis.fetch, timeoutMs = 10000, now = () => Date.now(), sourceCapability = null, signal, readArtifactMaxBytes }) {
  if(!isDevnetAgreementTransport(sourceCapability)||typeof sourceCapability.observeBinding!=='function') reject('source-held','an opaque independently supplied Agreement transport is required');
  const endpoint = new URL(rpcUrl);
  if (rpcUrl !== sourceCapability.pins.endpoint) {
    reject('offline-only', 'Demos SR-2 requires a literal HTTP loopback root endpoint');
  }
  if (!journal || ['get', 'put', 'records', 'withWalletLock'].some((k) => typeof journal[k] !== 'function')) reject('journal-required', 'an explicit offline write journal is required');
  const base = endpoint.origin;
  const network = rememberNetwork();
  const expectedIdentity=sourceCapability.pins.chainIdentity;
  const mode='explicit-pinned-transport-single-node';
  const scope = canonicalize([base, expectedIdentity,...([sourceCapability.transportBinding.bindingId])]);
  const sourceInputs=(raw)=>{const i=inputs(raw);i.metadata.networkBinding=clone(sourceCapability.transportBinding);return i;};
  const walletKey = (writer) => canonicalize([scope, writer]);
  const ownRecords = async () => (await journal.records()).filter((r) => r.scope === scope);
  const holdsLane = (record, writer) => record.writer === writer && !['verified', DENIED_UNSIGNED].includes(record.stage);
  const retained = async (logicalAddress, writer) => (await ownRecords()).find((r) => r.logicalAddress === logicalAddress && r.writer === writer);
  async function persist(record) {
    network.assertWrite();
    await journal.put(record);
    const readback = await journal.get(record.planId);
    if (!readback || canonicalize(readback) !== canonicalize(record)) reject('journal-error', 'the exact adapter stage was not durably retained');
  }

  const readOptions = () => (signal === undefined ? undefined
    : { signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]), maxBytes: SIGNALLED_REPLY_MAX_BYTES });
  async function call(path, body) {
    network.assertSame();
    const options = readOptions();
    try {
      options?.signal.throwIfAborted();
      return await sourceCapability.readRpc(path, body, options);
    } catch (error) {
      if (error instanceof DemosSr2Error) throw error;
      if (error?.code === RESPONSE_BYTE_LIMIT) lookupFailure('source-read-over-limit', 'SR-2 observation exceeds its byte limit', error);
      if (options?.signal.aborted) lookupFailure('source-read-timeout', 'SR-2 observation passed its deadline', error);
      lookupFailure('indeterminate', `SR-2 observation unavailable: ${error?.kind ?? 'transport'}`, error);
    }
  }
  async function nodeCall(message, data) {
    const answer = await call('/', { method: 'nodeCall', params: [{ message, data }] });
    if (!object(answer) || answer.result !== 200 || !Object.hasOwn(answer, 'response')) reject('indeterminate', 'malformed nodeCall result');
    return answer.response;
  }
  async function requireCommittedCreate(hash, blockNumber) {
    if (activeRig() && !committedRigInclusion(await nodeCall('getTransactionStatus', { hash }), blockNumber)) {
      reject('indeterminate', 'the storage CREATE result commitment is unverified');
    }
  }
  async function chainIdentity() {
    {
      let binding;
      try{binding=await sourceCapability.observeBinding(signal === undefined ? undefined : { signal, timeoutMs });}
      catch(error){lookupFailure(signal?.aborted?'source-read-timeout':'indeterminate',`source-bound chain identity observation unavailable: ${error?.code??'transport'}`,error);}
      const keys=['bindingId','bindingVersion','chainIdentity','connectionId','endpoint','expiresAt','network','observedAt','pinVersion','source','transportAuthority'];
      if(!object(binding)||JSON.stringify(Object.keys(binding).sort())!==JSON.stringify(keys)
        ||typeof binding.connectionId!=='string'||!binding.connectionId||!object(binding.source)||!integer(binding.observedAt)||!integer(binding.expiresAt)||binding.expiresAt<=binding.observedAt) reject('indeterminate','source-bound chain identity observation is malformed');
      const declaration=sourceCapability.transportBinding;
      if(['bindingVersion','bindingId','network','chainIdentity','pinVersion','endpoint','transportAuthority'].some((key)=>binding[key]!==declaration[key])
        ||binding.chainIdentity!==expectedIdentity) reject('invalid-chain','source-bound chain identity differs');
      return binding.chainIdentity;
    }
  }

  async function rawNativeRead(address) {
    if (!NATIVE_ADDRESS.test(address)) reject('invalid', 'malformed native address');
    return call(`/storage-program/${address}`);
  }

  function validateOwnArtifactSize(value) {
    if (readArtifactMaxBytes !== undefined && Buffer.byteLength(canonicalize(value.data)) > readArtifactMaxBytes) {
      reject('source-read-over-limit', 'native readback artifact exceeds its byte limit');
    }
  }

  async function nativeRead(address) {
    const value = await rawNativeRead(address);
    if (!object(value) || value.success !== true || value.storageAddress !== address || !object(value.data)
      || typeof value.owner !== 'string' || !EXACT_OWNER.test(value.owner) || typeof value.programName !== 'string' || !object(value.metadata)) {
      reject('indeterminate', 'native readback lacks an exact address, owner, data or metadata');
    }
    validateOwnArtifactSize(value);
    return value;
  }

  const { resolve, assertNoneListed, indexListsNone } = createSr2ProgramLookup({ signal, chainIdentity, retained, nodeCall, readProgram: rawNativeRead,
    validateOwnProgram: validateOwnArtifactSize });

  // pinned: the caller named txHash (a projection, a retained embedded plan, a
  // receipt or a write pointer). Otherwise the node chose it (createdByTx), and
  // a writer-signed CREATE it names is not the writer's claim about this
  // address: its content is refused unmarked, never a contradiction (the source change).
  async function authenticate(logicalAddress, expectedWriter, native, txHash, saved = null, signedProjection, pinned = true, savedAgreement) {
    const identity = await chainIdentity();
    if (!HASH.test(txHash)) reject('invalid', 'transaction hash must be SHA-256 hex');
    // Preserve the historical fail-closed ordering for a rich projection: a
    // changed receipt pointer must be rejected before attempting to fetch it.
    // The paired-absent case proceeds only because its authority is supplied
    // independently and authenticated below.
    // Every refusal keeps its code for read/write callers. Only a contradiction
    // in the authenticated signed CREATE is also marked (contradict): node
    // data (native readback, executed content, block) and a signature or hash
    // that does not verify establish nothing and contradict nothing.
    if ((Object.hasOwn(native, 'createdByTx') || Object.hasOwn(native, 'interactionTxs'))
      && !creationProvenanceMatches(native, txHash, false)) {
      reject('invalid', 'native creation provenance names another transaction');
    }
    const tx = await nodeCall('getTxByHash', { hash: txHash });
    if (!object(tx) || tx.status !== 'confirmed' || !integer(tx.blockNumber) || tx.blockNumber < 1) reject('indeterminate', 'transaction inclusion is not established');
    // The record counts only once the network's result for its block is recorded too. Until then the caller asks again.
    const inclusion = decodeDemosCommittedInclusion(await nodeCall('getTransactionStatus', { hash: txHash }));
    if (inclusion?.blockNumber !== tx.blockNumber) reject('indeterminate', 'the transaction status does not establish its inclusion');
    if (inclusion.state === 'pending') reject('indeterminate', 'the result of the including block is not recorded yet');
    const c = tx.content;
    const op = c?.data?.[1];
    const owner = addressForClaim(expectedWriter);
    const embedded = saved?.authorizationProfile === 'embedded-storage-anchor-create';
    // Public evidence is data, never a retained wallet authorization. A caller
    // may supply the original signed CREATE when RPC normalizes executed fields;
    // it must pass the same signature, projection and fresh native checks.
    const projected = signedProjection !== undefined;
    const signed = projected ? signedProjection : embedded ? saved.authorizedTransaction : { hash: tx.hash, content: c, signature: tx.signature };
    // Authenticate before judging content: signed bytes that hash to txHash, the
    // exact writer's signature over that hash, and the node's transaction under
    // it. An answer that fails this (no content, other bytes, a signature that
    // does not verify) establishes nothing, so it contradicts nothing either.
    // The signature covers the hash in the signature domain in force at the
    // block that included it, by the fork state this node reports, read once
    // here; an unreadable domain verifies nothing. A signature over the hash
    // alone in a block of the activation window cannot be decided from here.
    if (!object(signed) || !object(signed.content) || tx.hash !== txHash || !object(c) || signed.hash !== txHash
      || sha256Hex(JSON.stringify(signed.content)) !== txHash || signed.signature?.type !== 'ed25519' || !object(tx.signature) || canonicalize(tx.signature) !== canonicalize(signed.signature)) reject('invalid', 'transaction lacks the exact writer authorization');
    const domain = namedSignatureDomain(await nodeCall('getNetworkInfo', {})), signedMessage = transactionSignatureMessage(domain, txHash, tx.blockNumber);
    if (signedMessage === null) reject('indeterminate', 'the node does not report a usable transaction signature domain');
    const signedOver = (message) => verifyDemosSignature({ address: owner, message, signature: tx.signature.data });
    if (!signedOver(signedMessage)) {
      if (inSignatureDomainPoolGrace(domain, tx.blockNumber) && signedOver(txHash)) reject('indeterminate', 'a signature over the hash alone in a block of the activation window cannot be decided from here');
      reject('invalid', 'transaction lacks the exact writer authorization');
    }
    // Without a projection or retained authorization, the executed content is
    // the signed content itself; otherwise it is the node's rendering of it.
    const executedIsSigned = !embedded && !projected;
    const unmarked = (message) => reject('invalid', message);
    const mark = pinned ? contradict : unmarked;
    if (signed.content.from !== owner) mark('transaction lacks the exact writer authorization');
    if (c.from !== owner || c.from_ed25519_address !== owner) (executedIsSigned ? mark : unmarked)('transaction lacks the exact writer authorization');
    try { checkStorageText(native, op, signed.content.data?.[1], savedAgreement, saved?.artifact); }
    catch { reject('invalid', 'native record exceeds combining-mark limit'); }
    // A reference block the node returns in `attrs` is compared as part of the content once the hash and signature prove it signed.
    const comparison = await withSignedReferenceBlock({ hash: txHash, sender: owner, signedContent: signed.content, transaction: tx,
      content: sourceBoundStorageComparison({ sourceCapability, expectedIdentity, authenticContent: signed.content, executedContent: c, authenticated: embedded || projected }),
      signedMessage: () => signedMessage });
    if (comparison === null) reject('invalid', 'executed transaction names two reference blocks');
    // Retain the raw mismatch as a repeatable guard witness: only the narrow
    // authenticated comparison projection may turn that mismatch into a pass.
    if (embedded && !demosTransactionContentMatches(signed.content, c, txHash)
      && !demosTransactionContentMatches(signed.content, comparison, txHash)) reject('invalid', 'executed transaction differs from the approved signed projection');
    if (projected && !demosTransactionContentMatches(signed.content, comparison, txHash)) reject('invalid', 'executed transaction differs from the public signed projection');
    if (embedded && projected && canonicalize(signed) !== canonicalize(saved.authorizedTransaction)) reject('invalid', 'public projection differs from the retained wallet authorization');
    // The source binding is part of authentication: a CREATE bound to another
    // network, chain or pin version is not this chain's record. Its endpoint and
    // transport authority belong to the writer's own connection, so they are not
    // compared. A CREATE with no metadata binding is refused the same way.
    if(sourceCapability && (comparison.network!==sourceCapability.pins.network || comparison.chainIdentity!==expectedIdentity
      || ['network','chainIdentity','pinVersion'].some(key=>op?.metadata?.networkBinding?.[key]!==sourceCapability.pins[key]))) reject('invalid','signed Agreement metadata does not bind the exact source pin');
    // Authenticated from here. The signed CREATE itself contradicts the logical
    // address, its own native address or its own envelope: the writer's fault.
    const nonce = embedded || projected ? wireInteger(c.nonce) : c.nonce;
    if (c.type !== 'storageProgram' || c.data?.length !== 2 || c.data[0] !== 'storageProgram' || op?.operation !== 'CREATE_STORAGE_PROGRAM'
      || !integer(nonce) || nonce < 1 || op.salt !== '' || op.encoding !== 'json' || op.programName !== logicalToStorageProgramName(logicalAddress)
      || c.to !== op.storageAddress || deriveStorageAddress(owner, op.programName, nonce, '') !== op.storageAddress
      || op.metadata?.logicalAddress !== logicalAddress || op.metadata?.envelopeHash !== exactHash(op.data) || !HASH.test(op.metadata?.contentHash)) mark('transaction does not bind the logical address, native address and exact readback');
    // The native readback must show exactly that CREATE; if it does not, the
    // node's answer is not established (refused, not a contradiction).
    if (!creationProvenanceMatches(native, txHash, Boolean(sourceCapability) && (embedded || projected))) {
      reject('invalid', 'native creation provenance does not bind the authenticated transaction');
    }
    if (native.storageAddress !== op.storageAddress || native.owner !== owner || native.programName !== op.programName
      || canonicalize(native.data) !== canonicalize(op.data) || canonicalize(native.metadata) !== canonicalize(op.metadata)) reject('invalid', 'transaction does not bind the logical address, native address and exact readback');
    if (saved && ((!embedded && canonicalize(c) !== canonicalize(saved.payload.content)) || txHash !== saved.authorizationMessage
      || exactHash(native.data) !== saved.envelopeHash || op.metadata.contentHash !== saved.hash || op.metadata.artifactKind !== saved.artifactKind)) reject('invalid', 'transaction differs from the retained wallet plan');
    // Block facts are node data too: a missing, unconfirmed or inconsistent
    // block does not establish inclusion (refused, not a contradiction).
    const block = await nodeCall('getBlockByNumber', { blockNumber: tx.blockNumber });
    if (!object(block) || block.status !== 'confirmed' || block.number !== tx.blockNumber || !HASH.test(block.hash)
      || !integer(block.content?.timestamp) || !Array.isArray(block.content?.ordered_transactions) || !block.content.ordered_transactions.includes(txHash)
      || ((!object(block.validation_data) || Object.keys(block.validation_data).length===0 || (block.validation_data.chainIdentity!==undefined && block.validation_data.chainIdentity!==identity)))) reject('invalid', 'observed block does not establish source-bound inclusion');
    await requireCommittedCreate(txHash, tx.blockNumber);
    const observedAt = now();
    if (!integer(observedAt)) reject('invalid', 'observation timestamp must be a nonnegative integer');
    const finalityProof = canonicalize(block.validation_data);
    const evidence = {
      evidenceVersion: '1', chainIdentity: identity, writer: owner, logicalName: logicalAddress, nativeAddress: native.storageAddress,
      operation: 'create', nonce, transactionRef: txHash, signedTransaction: canonicalize(signed), signedTransactionHash: demosSignedTransactionProofHash(signed),
      blockNumber: tx.blockNumber, blockHash: block.hash, blockTimestamp: block.content.timestamp * 1000,
      finalityProof, finalityProofHash: sha256Hex(finalityProof),
      nativeRead: { owner, programName: native.programName, valueHash: exactHash(native.data), metadataHash: exactHash(native.metadata), observedAt },
    };
    assertDemosWriteEvidence(evidence);
    const receipt = demosWriteEvidenceToAnchorReceipt({ logicalAddress, contentHash: op.metadata.contentHash, writer: expectedWriter, evidence });
    return { status: 'present', artifact: clone(native.data), ...(native.metadata.artifactKind !== undefined ? { artifactKind: native.metadata.artifactKind } : {}), receipt, demosEvidence: evidence, evidenceMode: mode,...({networkBinding:clone(sourceCapability.transportBinding),finality:'not-established'}) };
  }

  async function read(logicalAddress, { expectedWriter, expectedArtifactKind, expectedDeliveryBinding, signedProjection, savedAgreement } = {}) {
    const projection = signedProjection === undefined ? undefined : clone(signedProjection);
    if (!expectedWriter) reject('writer-required', 'logical readback requires the independently expected writer');
    const projectedTo = typeof projection?.content?.to === 'string' && NATIVE_ADDRESS.test(projection.content.to) ? projection.content.to : undefined;
    const authenticatedRecord = async (native, saved, agreement = savedAgreement) => {
      // An explicit projection never falls back to mutable public provenance. A
      // wallet-adopted record uses its exact retained authorization message.
      // Fixture/default reads keep their historical rich-projection path.
      const embedded = saved?.authorizationProfile === 'embedded-storage-anchor-create';
      const expectedHash = projection !== undefined ? projection?.hash
        : embedded ? saved.authorizationMessage
        : native.createdByTx;
      const pinned = projection !== undefined || embedded;
      const record = await authenticate(logicalAddress, expectedWriter, native, expectedHash, saved, projection, pinned, agreement);
      // The metadata now equals the authenticated CREATE's: another kind or
      // delivery scope there is the writer's contradiction, when the caller
      // pinned that CREATE (a node-chosen one is refused unmarked).
      const mark = pinned ? contradict : (message) => reject('invalid', message);
      if (expectedArtifactKind !== undefined && native.metadata.artifactKind !== expectedArtifactKind) mark('native readback binds another artifact kind');
      if (expectedDeliveryBinding !== undefined && canonicalize(native.metadata.deliveryBinding) !== canonicalize(expectedDeliveryBinding)) mark('native readback binds another delivery scope');
      return record;
    };
    // A signed Agreement matching the wallet's plan names exactly one address. Before adoption the signature comes from dispatch history.
    const plan = expectedArtifactKind === 'Agreement' && await retained(logicalAddress, expectedWriter);
    const signed = projection ?? plan?.authorizedTransaction;
    if (plan?.artifactKind === 'Agreement' && plan.authorizationProfile === 'embedded-storage-anchor-create' && signed?.content) {
      if (!signedCreateMatchesPlan(signed.content, plan)) reject('invalid', 'the signed CREATE differs from the retained Agreement');
      await chainIdentity();
      const native = await nativeRead(signed.content.to);
      if (plan.stage === 'handoff-issued' && !plan.authorizedTransaction) {
        // The handoff retains the Agreement text. Only the projected CREATE can prove authorization here.
        const op = signed.content.data[1];
        if (!object(plan.artifact) || !isSavedText(op.data, plan.artifact) || plan.envelopeHash !== exactHash(plan.artifact)
          || plan.hash !== op.metadata?.contentHash || (savedAgreement !== undefined && !isSavedText(plan.artifact, savedAgreement))) {
          reject('invalid', 'the Agreement differs from the retained handoff');
        }
        return authenticatedRecord(native, null, plan.artifact);
      }
      return authenticatedRecord(native, plan);
    }
    const authenticateListed = async (native) => authenticatedRecord(native, await retained(logicalAddress, expectedWriter));
    // A known program is authenticated before the search for others, so a deadline in that search cannot discard it. Its record, or
    // the refusal, is the answer only after the search.
    let known;
    const native = await resolve(logicalAddress, expectedWriter, [projectedTo], async (own) => {
      known = authenticateListed(own);
      await known.catch(() => {});
    });
    if (!native) return { status: 'absent', evidenceMode: mode };
    return known ?? authenticateListed(native);
  }

  // Current-state half of `read` for a receipt this adapter already
  // authenticated: the name-index search, native GET, and the data, metadata,
  // owner and creation-provenance comparison. It skips only the transaction and
  // block authentication pinned by the receipt's block hash, so it cannot see
  // a reorg that leaves this exact program in place. `resolve` pins the
  // owner, program name and logical address; the metadata hash pins the kind.
  async function recheck(receipt, { expectedWriter, signedProjection } = {}) {
    const proof = decodeDemosAnchorReceiptProof(receipt);
    const txHash = receipt.transactionRef.value;
    const projected = signedProjection !== undefined;
    if (proof.chainIdentity !== expectedIdentity || (projected && signedProjection?.hash !== txHash)) reject('invalid', 'receipt binds another chain or projection');
    const receiptAddr = typeof receipt.nativeAddress === 'string' && NATIVE_ADDRESS.test(receipt.nativeAddress) ? receipt.nativeAddress : undefined;
    const projectedTo = typeof signedProjection?.content?.to === 'string' && NATIVE_ADDRESS.test(signedProjection.content.to) ? signedProjection.content.to : undefined;
    const native = await resolve(receipt.logicalAddress, expectedWriter, [receiptAddr, projectedTo]);
    if (!native) return { status: 'absent', evidenceMode: mode };
    if (native.storageAddress !== receipt.nativeAddress
      || exactHash(native.data) !== proof.nativeRead.valueHash || exactHash(native.metadata) !== proof.nativeRead.metadataHash
      || !creationProvenanceMatches(native, txHash, Boolean(sourceCapability) && projected)) reject('invalid', 'current native readback differs from the authenticated receipt');
    await requireCommittedCreate(txHash, Number(receipt.blockRef.height));
    return { status: 'present', evidenceMode: mode };
  }

  async function planWrite(input) {
    const requested = sourceInputs(input);
    return journal.withWalletLock(walletKey(requested.writer), async () => {
      const saved = await retained(requested.logicalAddress, requested.writer);
      if (saved) {
        if (saved.envelopeHash !== requested.envelopeHash || saved.hash !== requested.hash || saved.artifactKind !== requested.artifactKind) reject('conflict', 'immutable logical address already has different content or kind');
        return descriptor(saved);
      }
      const existing = await read(requested.logicalAddress, { expectedWriter: requested.writer, savedAgreement: requested.artifact });
      if (existing.status === 'present') {
        if (exactHash(existing.artifact) !== requested.envelopeHash || existing.receipt.contentHash !== requested.hash) reject('conflict', 'immutable native record already has different content');
        const complete = { ...requested, scope, planId: exactHash([scope, requested.writer, requested.logicalAddress]), nativeAddress: existing.receipt.nativeAddress,
          nonce: Number(existing.receipt.nonce), stage: 'verified', transactionHash: existing.receipt.transactionRef.value,
          payload: { content: JSON.parse(existing.demosEvidence.signedTransaction).content }, authorizationMessage: existing.receipt.transactionRef.value };
        await persist(complete);
        return descriptor(complete);
      }
      if ((await ownRecords()).some((r) => holdsLane(r, requested.writer))) reject('wallet-fenced', 'another unresolved wallet handoff owns the nonce lane');
      const current = await nodeCall('getAddressNonce', { address: requested.owner });
      if (!integer(current) || !Number.isSafeInteger(current + 1)) reject('indeterminate', 'account nonce is unavailable or exhausted');
      const nonce = current + 1;
      const nativeAddress = deriveStorageAddress(requested.owner, requested.programName, nonce, '');
      const timestamp = now();
      if (!integer(timestamp)) reject('invalid', 'plan timestamp must be a nonnegative integer');
      const payload = buildStorageProgramCreatePayload({ from: requested.owner, storageAddress: nativeAddress, programName: requested.programName,
        logicalAddress: requested.logicalAddress, signedListing: requested.artifact, nonce, timestamp });
      payload.content.data[1].metadata = clone(requested.metadata);
      payload.content.from_ed25519_address = requested.owner;
      const authorizationMessage = sha256Hex(JSON.stringify(payload.content));
      const record = { ...requested, scope, planId: exactHash([scope, requested.writer, requested.logicalAddress]), nativeAddress, nonce,
        stage: 'prepared', handoffMark: HANDOFF_MARK, payload, authorizationMessage,...({evidenceMode:mode}) };
      await persist(record);
      return descriptor(record);
    });
  }

  // Under the handoff lock, record non-issuance before releasing the lane. A retry can finish either step.
  // With `hostRecord`, `recordNotIssued` gets the plan of an issued handoff and must throw unless the host's record proves it unfetched. It
  // saves nothing and answers false for a fetched one that the host proves unsigned; then it is called again after assertNeverIncluded.
  // A plan its own refused call already retired is kept as it is; the answer still needs every other condition, on each call.
  // With `keyCallRow`, the wallet's own row of an issued handoff is asked before the host. A row for this plan decides alone: it frees only when the key was
  // never called and `signedInHistory` finds no signed copy. The row is closed before the plan is freed, so no permit signs afterwards.
  async function retireUnsentPlan({ writer, logicalAddress, agreementHash, walletRecord, signedInJournal, recordNotIssued, hostRecord = false, keyCallRow, signedInHistory }) {
    return journal.withWalletLock(walletKey(writer), async () => {
      const planId = exactHash([scope, writer, logicalAddress]);
      const current = await journal.get(planId);
      if (!current || current.scope !== scope || current.planId !== planId || current.writer !== writer
        || current.owner !== addressForClaim(writer) || current.logicalAddress !== logicalAddress
        || current.artifactKind !== 'Agreement' || current.hash !== agreementHash
        || !object(current.artifact) || contentHash(current.artifact) !== agreementHash) {
        reject('agreement_plan_missing', 'no matching Agreement plan for this wallet');
      }
      if (current.stage === DENIED_UNSIGNED && [PURCHASE_ENDED, PURCHASE_ENDED_UNFETCHED, PURCHASE_ENDED_UNSIGNED, PURCHASE_ENDED_KEY_NEVER_CALLED].includes(current.retirement?.reason)) return { retired: true };
      const issued = current.stage === 'handoff-issued' && current.authorizationProfile === 'embedded-storage-anchor-create'
        && !('authorizedTransaction' in current);
      const row = issued && keyCallRow ? await keyCallRow.read(current) : 'none';
      if (row === 'unknown') reject('agreement_handoff_unproven', 'the key-call row of this wallet has another shape');
      const neverCalled = ['never-called', 'closed'].includes(row) && !await signedInHistory(current), heldByHost = hostRecord && issued && row === 'none';
      const refused = current.stage === DENIED_UNSIGNED && current.retirement?.reason === REFUSED_BEFORE_SIGNATURE && !('authorizedTransaction' in current);
      if (!neverCalled && !heldByHost && !refused && (['handoff-issued', 'authorization-issued', 'verified', DENIED_UNSIGNED].includes(current.stage)
        || 'authorizationProfile' in current || 'authorizedTransaction' in current)) {
        reject('agreement_handoff_issued', 'the Agreement handoff has already been issued');
      }
      if ((!neverCalled && !heldByHost && !refused && current.stage !== 'prepared') || current.handoffMark !== HANDOFF_MARK) {
        reject('agreement_handoff_unproven', 'the saved plan cannot prove that no handoff was issued');
      }
      const record = await walletRecord(current.owner);
      if (record?.approved?.logicalAddress === logicalAddress || record?.signedTransaction?.content?.to === current.nativeAddress) {
        reject('agreement_signed_record_present', 'the wallet holds a record for this Agreement');
      }
      const open = async () => (await ownRecords()).filter(plan => holdsLane(plan, writer));
      if ((await open()).some(plan => plan.planId !== planId)) reject('agreement_lane_held', 'another plan holds the wallet lane');
      if (neverCalled) await keyCallRow.close(current);
      const heldPlan = heldByHost || (hostRecord && row === 'closed') ? clone(current) : undefined, unsigned = refused || neverCalled, fetched = recordNotIssued(heldPlan, unsigned) === false;
      if (fetched) {
        await assertNeverIncluded(current, signedInJournal);
        recordNotIssued(heldPlan, unsigned, true);
      }
      // Closed only after the chain's answers: a retry finds the row `closed` and reads the chain again only for a request the host retired.
      if (heldByHost) await keyCallRow?.close(current);
      const reason = fetched ? PURCHASE_ENDED_UNSIGNED : neverCalled ? PURCHASE_ENDED_KEY_NEVER_CALLED : heldByHost ? PURCHASE_ENDED_UNFETCHED : PURCHASE_ENDED;
      if (!refused) await persist({ ...current, stage: DENIED_UNSIGNED, retirement: { reason } });
      if ((await open()).length) reject('journal-error', 'the wallet lane is still occupied after retirement');
      return { retired: true };
    });
  }

  async function takeWalletHandoff({ planId, walletAddress }) {
    const saved = await journal.get(planId);
    if (!saved || saved.scope !== scope) reject('invalid', 'unknown wallet plan');
    return journal.withWalletLock(walletKey(saved.writer), async () => {
      const current = await journal.get(planId);
      if (walletAddress !== current.owner) reject('wrong-writer', 'handoff belongs to another wallet');
      if (current.stage !== 'prepared') reject('handoff-already-issued', 'this plan cannot issue another wallet handoff');
      await chainIdentity();
      const nonce = await nodeCall('getAddressNonce', { address: current.owner });
      if (!integer(nonce)) reject('indeterminate', 'account nonce is unavailable');
      if (nonce + 1 !== current.nonce) reject('stale-plan', 'wallet nonce changed after planning');
      // Change HANDOFF_MARK if this write and readback ever stop preceding the handoff.
      current.stage = 'handoff-issued';
      await persist(current);
      return { ...descriptor(current), request: { method: 'sign', params: [current.authorizationMessage] },
        unsignedTransaction: clone(current.payload), integration: 'local-sign-only; embedded-sendTransaction-held' };
    });
  }

  async function authorizeWrite({ planId, walletAddress, writerSignature }) {
    const saved = await journal.get(planId);
    if (!saved || saved.scope !== scope) reject('invalid', 'unknown wallet plan');
    return journal.withWalletLock(walletKey(saved.writer), async () => {
      const current = await journal.get(planId);
      if (walletAddress !== current.owner || !verifyDemosSignature({ address: current.owner, message: current.authorizationMessage, signature: writerSignature })) reject('wrong-writer', 'wallet did not authorize these exact bytes');
      if (current.stage !== 'handoff-issued') reject('authorization-already-issued', 'the signed envelope cannot be issued again');
      const signedTransaction = clone(current.payload);
      signedTransaction.hash = current.authorizationMessage;
      signedTransaction.signature = { type: 'ed25519', data: `0x${Buffer.from(canonicalSignature(writerSignature), 'base64url').toString('hex')}` };
      current.stage = 'authorization-issued';
      await persist(current);
      return { ...descriptor(current), signedTransaction };
    });
  }

  // Consume a pointer, never submit a transaction. A missing/uncertain read
  // throws indeterminate and keeps the wallet lane and original plan fenced.
  async function write({ logicalAddress, artifact, writer, artifactKind, deliveryBinding, transactionHash, receiptContentHash = contentHash(artifact) }) {
    const requested = sourceInputs({ logicalAddress, artifact, writer, artifactKind, deliveryBinding, receiptContentHash });
    return journal.withWalletLock(walletKey(writer), async () => {
      const saved = await retained(logicalAddress, writer);
      if (!saved || saved.envelopeHash !== requested.envelopeHash || saved.hash !== requested.hash || saved.artifactKind !== requested.artifactKind) reject('conflict', 'write requires the exact retained wallet plan');
      if (!['authorization-issued', 'verified'].includes(saved.stage)) reject('authorization-required', 'exact wallet authorization has not been established');
      if (saved.transactionHash && saved.transactionHash !== transactionHash) reject('invalid', 'verified transaction pointer cannot change');
      const native = await nativeRead(saved.nativeAddress);
      const record = await authenticate(logicalAddress, writer, native, transactionHash, saved);
      saved.stage = 'verified';
      saved.transactionHash = transactionHash;
      await persist(saved);
      return record.receipt;
    });
  }

  // One receipt check behind three entries. A receipt whose shape or pointers
  // do not describe this artifact, or whose observation time is malformed, is
  // `indeterminate` before any read: an unauthenticated offer contradicts
  // nothing. `invalid` only for an authenticated contradiction: the exact
  // writer's signed CREATE named by this receipt verifies and contradicts the
  // artifact, its kind, delivery scope or content hash. Anything else that
  // depends on a node answer is `indeterminate`: a node answer that does not
  // authenticate or is missing or unconfirmed, another chain identity, block
  // facts that differ from the receipt, a local fault, or any foreign error.
  async function checkReceipt({ receipt, logicalAddress, artifact, expectedWriter, artifactKind, deliveryBinding, receiptContentHash = contentHash(artifact), signedProjection }) {
    const unestablished = { verdict: 'indeterminate' };
    const projection = signedProjection === undefined ? undefined : clone(signedProjection);
    if (!isAnchorReceipt(receipt) || !integer(receipt.observedAt) || receipt.logicalAddress !== logicalAddress || receipt.writer !== expectedWriter || receipt.contentHash !== receiptContentHash) return unestablished;
    const proof = decodeDemosAnchorReceiptProof(receipt);
    if (proof.chainIdentity !== expectedIdentity || proof.operation !== 'create') return unestablished;
    const derived = deriveStorageAddress(addressForClaim(expectedWriter), logicalToStorageProgramName(logicalAddress), Number(receipt.nonce), '');
    if (derived !== receipt.nativeAddress || proof.nativeRead.valueHash !== exactHash(artifact)) return unestablished;
    const native = await nativeRead(receipt.nativeAddress);
    const record = await authenticate(logicalAddress, expectedWriter, native, receipt.transactionRef.value, await retained(logicalAddress, expectedWriter), projection, true, artifact);
    // Authenticated: the native metadata and data equal the signed CREATE's.
    if (artifactKind !== undefined && native.metadata.artifactKind !== artifactKind) contradict('the authenticated CREATE binds another artifact kind');
    if (deliveryBinding !== undefined && canonicalize(native.metadata.deliveryBinding) !== canonicalize(deliveryBinding)) contradict('the authenticated CREATE binds another delivery scope');
    if (exactHash(artifact) !== exactHash(record.artifact)) contradict('the authenticated CREATE holds another artifact');
    // observedAt is the original observation, not this reauthentication's
    // wall clock: only a copy's observation time changes. Every other field
    // must match fresh inclusion/native facts. It is the reader's own clock,
    // which can be behind the chain, so it is not compared with the block's time.
    const evidence = { ...record.demosEvidence, nativeRead: { ...record.demosEvidence.nativeRead, observedAt: receipt.observedAt } };
    if (!demosWriteEvidenceBindsReceiptContent(evidence, logicalAddress, receiptContentHash)) contradict('the authenticated CREATE binds another content hash');
    // The rest of the receipt (block, proof hashes, nonce) is compared with
    // fresh node facts that are not signed: a difference is not established.
    const reprojection = demosWriteEvidenceToAnchorReceipt({ logicalAddress, contentHash: receiptContentHash, writer: expectedWriter, evidence });
    return canonicalize(reprojection) === canonicalize(receipt) && record.receipt.nativeAddress === receipt.nativeAddress
      ? { verdict: 'valid', nativeAddress: record.receipt.nativeAddress, txHash: record.receipt.transactionRef.value, artifactHash: contentHash(record.artifact) }
      : unestablished;
  }
  const refusedVerdict = (error) => (isDemosSr2Contradiction(error) ? 'invalid' : 'indeterminate');
  // The verdict only: valid, invalid or indeterminate.
  async function verifyReceipt(input) {
    try { return (await checkReceipt(input)).verdict; } catch (error) { return refusedVerdict(error); }
  }
  // The verdict, with the error a failed source read threw as `cause`.
  async function verifyReceiptDiagnostic(input) {
    try { return { verdict: (await checkReceipt(input)).verdict }; } catch (error) {
      const cause = demosSr2LookupCause(error);
      return { verdict: refusedVerdict(error), ...(cause === undefined ? {} : { cause }) };
    }
  }
  // An offered receipt: a failed source read rejects with its refusal (whose
  // cause is the read's error); `valid` carries the freshly authenticated
  // native address, transaction hash and artifact content hash.
  async function verifyOfferedCommitment(input) {
    try { return await checkReceipt(input); } catch (error) {
      if (isLookupFailure(error)) throw error;
      return { verdict: refusedVerdict(error) };
    }
  }

  // Separate handoff for the frozen explicit wallet kind. The old skeleton
  // authorizer is unchanged; it never accepts SDK-added fields implicitly.
  // With `issue` false it is a read-only preview: the same checks and payload,
  // nothing persisted, and the plan stays prepared.
  // `claim(handoff)`, when given, is the caller's synchronous last decision on
  // the exact handoff, under the lane lock and after every other check: a throw
  // there issues nothing.
  async function storageAnchorHandoff({ planId, walletAddress, network }, issue, claim) {
    if (typeof network !== 'string' || !/^[a-z0-9._-]{1,64}$/.test(network)) reject('invalid', 'an explicit fixture network label is required');
    const saved = await journal.get(planId);
    if (!saved || saved.scope !== scope) reject('invalid', 'unknown wallet plan');
    return journal.withWalletLock(walletKey(saved.writer), async () => {
      const current = clone(await journal.get(planId));
      if (walletAddress !== current.owner) reject('wrong-writer', 'handoff belongs to another wallet');
      if (current.stage !== 'prepared') reject('handoff-already-issued', 'this plan cannot issue another wallet handoff');
      await chainIdentity();
      const nonce = await nodeCall('getAddressNonce', { address: current.owner });
      if (!integer(nonce) || nonce + 1 !== current.nonce) reject('stale-plan', 'wallet nonce differs from the retained plan');
      current.payload.content.network = network;
      if(sourceCapability && network!==sourceCapability.pins.network) reject('invalid-chain','the CREATE network differs from the opaque source capability');
      current.payload.content.chainIdentity = expectedIdentity;
      current.authorizationProfile = 'embedded-storage-anchor-create';
      const handoff = () => ({ ...descriptor(current), unsignedTransaction: clone(current.payload) });
      if (issue) {
        claim?.(handoff());
        // Change HANDOFF_MARK if this write and readback ever stop preceding the handoff.
        current.stage = 'handoff-issued';
        await persist(current);
      }
      return handoff();
    });
  }
  const takeStorageAnchorHandoff = (request, claim) => storageAnchorHandoff(request, true, claim);
  const previewStorageAnchorHandoff = (request) => storageAnchorHandoff(request, false);

  // The caller must supply the exact signed/approved envelope retained by the
  // injected wallet journal, not an RPC body or an untrusted hash pointer.
  async function adoptWalletAuthorization(request) {
    assertNoCallerSignatureDomain(request);
    network.assertWrite();
    const { planId, walletRecord, domain = BARE_HASH_DOMAIN } = request ?? {};
    const saved = await journal.get(planId);
    if (!saved || saved.scope !== scope) reject('invalid', 'unknown wallet plan');
    return journal.withWalletLock(walletKey(saved.writer), async () => {
      const current = await journal.get(planId);
      const signed = walletRecord?.signedTransaction;
      const approved = walletRecord?.approved;
      const c = signed?.content;
      if (current.authorizationProfile !== 'embedded-storage-anchor-create' || !['handoff-issued', 'authorization-issued', 'verified'].includes(current.stage)) reject('authorization-required', 'no explicit embedded wallet handoff was retained');
      if (!['broadcast-started', 'sr2-readback-pending', 'broadcast-accepted'].includes(walletRecord?.stage)
        || !object(approved) || !object(approved.transaction?.content) || !object(c) || approved.owner !== current.writer || approved.logicalAddress !== current.logicalAddress
        || approved.contentHash !== current.hash || approved.envelopeHash !== current.envelopeHash || (current.artifactKind !== undefined && approved.artifactKind !== current.artifactKind)
        || canonicalize(approved.transaction?.content) !== canonicalize(current.payload.content)
        || signed.hash !== walletRecord.hash || !HASH.test(signed.hash) || sha256Hex(JSON.stringify(c)) !== signed.hash
        || signed.signature?.type !== 'ed25519' || !verifyTransactionSignature({ address: current.owner, hash: signed.hash, signature: signed.signature.data, domain })) reject('authorization-required', 'the exact approved wallet signature and journal record are required');
      if (!signedCreateMatchesPlan(c, current)) reject('invalid', 'the signed SDK CREATE differs from its retained scope or coordinate');
      if (current.authorizedTransaction && canonicalize(current.authorizedTransaction) !== canonicalize(signed)) reject('invalid', 'retained wallet authorization cannot change');
      current.authorizedTransaction = clone(signed);
      current.authorizationMessage = signed.hash;
      if (current.stage !== 'verified') current.stage = 'authorization-issued';
      await persist(current);
      return descriptor(current);
    });
  }

  // Passes only when no signed record names `plan`, the account nonce is above the planned one and the node shows no program of this CREATE.
  // The nonce is read first, so a CREATE included meanwhile is still seen. The node's 404 proves no absence alone; it counts only beside
  // that nonce and the host's record.
  async function assertNeverIncluded(plan, signedInJournal) {
    let signed, open;
    try {
      signed = await signedInJournal(plan);
      if (!signed) {
        await chainIdentity();
        const nonce = await nodeCall('getAddressNonce', { address: plan.owner });
        if (!integer(nonce)) reject('indeterminate', 'account nonce is unavailable');
        const missing = () => nativeRead(plan.nativeAddress).then(() => false, (error) => { if (error.cause?.kind === 'not-found') return true; throw error; });
        open = nonce <= plan.nonce || !await missing() || !await indexListsNone(plan);
      }
    } catch (cause) {
      throw new DemosSr2Error('agreement_delivery_unproven', 'the wallet journal or the chain could not be read to confirm the host\'s delivery record', { cause });
    }
    if (signed) reject('agreement_signed_record_present', 'the wallet journal holds a signed write for this Agreement');
    if (open) reject('agreement_handoff_issued', 'the chain does not show that the fetched Agreement request can never be included');
  }

  // Terminal retirement of one explicitly denied, never-authorized embedded handoff; `refusedInCall` says that the call which issued it saw the
  // refusal. Under the writer's lane lock it requires: the exact retained plan at `handoff-issued` with no adopted authorization, the caller's
  // proof that no signed wallet record exists for it (read inside this lock), a `keyCallRow` that shows no key call for it, an exact name index
  // of at most 32 programs, each read and none of this owner, and an account nonce that has not consumed the plan's nonce (a later plan reuses
  // that nonce, so the two can never both apply). Any other state, or any unavailable observation, rejects and stays fenced. The record is
  // kept (never deleted) and can never issue, adopt or write again.
  async function retireDeniedHandoff({ logicalAddress, writer, walletAddress, provesUnsigned, refusedInCall = false, keyCallRow }) {
    if (typeof provesUnsigned !== 'function') reject('invalid', 'an unsigned-lane proof is required');
    return journal.withWalletLock(walletKey(writer), async () => {
      const current = await retained(logicalAddress, writer);
      if (!current || walletAddress !== current.owner) reject('invalid', 'no exact retained plan for this writer');
      if (current.stage === DENIED_UNSIGNED) return descriptor(current);
      if (current.stage !== 'handoff-issued' || current.authorizationProfile !== 'embedded-storage-anchor-create' || current.authorizedTransaction) reject('authorization-required', 'only an unauthorized issued handoff can be retired');
      if (await provesUnsigned(clone(current)) !== true) reject('authorization-required', 'a signed wallet record may exist for this handoff');
      if (keyCallRow && ['called', 'unknown'].includes(await keyCallRow.read(current))) reject('authorization-required', 'the key may have been called for this handoff');
      await chainIdentity();
      await assertNoneListed(current);
      const nonce = await nodeCall('getAddressNonce', { address: current.owner });
      if (!integer(nonce) || nonce + 1 !== current.nonce) reject('indeterminate', 'account nonce does not prove the handoff unconsumed');
      // Closed only after the node's answers. A used nonce or a present program is a sign that the CREATE was sent, and where there was no row,
      // a closed one would then free this plan after the purchase ended.
      await keyCallRow?.close(current);
      current.stage = DENIED_UNSIGNED;
      current.retirement = { reason: refusedInCall ? REFUSED_BEFORE_SIGNATURE : 'explicit-wallet-denial-without-signed-record', observedAccountNonce: nonce };
      await persist(current);
      return descriptor(current);
    });
  }

  // The retained plan `planId` when it is exactly this CREATE, or null. It never plans.
  async function retainedPlan(planId, input) {
    const wanted = { ...sourceInputs(input), scope }, saved = await journal.get(planId);
    return saved && ['scope', 'writer', 'logicalAddress', 'hash', 'envelopeHash', 'artifactKind'].every((name) => saved[name] === wanted[name]) ? descriptor(saved) : null;
  }

  // This writer's Agreement plans still prepared, as they stand under the lane lock. Whether one may be retired is retireUnsentPlan's decision.
  const preparedPlans = (writer) => journal.withWalletLock(walletKey(writer), async () =>
    (await ownRecords()).filter((plan) => plan.writer === writer && plan.artifactKind === 'Agreement' && plan.stage === 'prepared').map(clone));

  return { rpcOrigin: base, evidenceMode: DEMOS_SR2_EVIDENCE_MODE, planWrite, takeWalletHandoff, authorizeWrite, previewStorageAnchorHandoff, takeStorageAnchorHandoff, adoptWalletAuthorization, retireDeniedHandoff, retireUnsentPlan, preparedPlans, retainedPlan, read, recheck, write, verifyReceipt,
    verifyReceiptDiagnostic, verifyOfferedCommitment };
}
