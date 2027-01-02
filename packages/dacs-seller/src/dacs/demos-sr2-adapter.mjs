// Offline SR-2 fixture readback authenticates exact CREATE authorization,
// confirmed inclusion and native contents. Literal marked loopback replies
// establish simulated-fixture evidence only, never real consensus or finality:
// their receipts carry the DEMOS_SR2_FIXTURE_RECEIPT labels, not Demos ones,
// and the demosEvidence a fixture read returns carries the same state and
// finality labels, which the core receipt converter refuses.
// The adapter owns no key and never broadcasts.
import { AsyncLocalStorage } from 'node:async_hooks';
import { checkStorageText } from './storage-text.mjs';
import {
  attestationBundleHash, canonicalize, contentHash, identityBundleHash,
  canonicalDemosAgentPublicKey, compositeVerificationAddress, isCanonicalJobId, sameCanonicalClaimIdentity,
  isAnchorReceipt, logicalToStorageProgramName, sha256Hex,
  assertDemosWriteEvidence, decodeDemosAnchorReceiptProof, demosReceiptMatchesProjection,
  demosSignedTransactionProofHash, demosWriteEvidenceBindsReceiptContent,
  demosWriteEvidenceToAnchorReceipt,
} from '@kynesyslabs/dacs';
import { activeRig, networkIdentityDigests } from '@kynesyslabs/dacs/rig';
import { rememberNetwork, selectedNodeEndpoint, selectedRig, TP1_PROFILE_REVISION, TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES } from '@kynesyslabs/dacs/wire';
import { fetchBoundedJson, OutboundError } from '../util/http.mjs';
import { addressForClaim, verifyDemosSignature } from './demos-claims.mjs';
import { assertNoCallerSignatureDomain, BARE_HASH_DOMAIN, inSignatureDomainPoolGrace, signatureDomainFromNetworkInfo, transactionSignatureMessage } from './signature-domain.mjs';
import { liveExpectedIdentity, sameSharedTuple } from './sr2-live-identity.mjs';
import { STORAGE_HISTORY_PAGE_BYTES, findStorageCreateHash } from './storage-create-history.mjs';
import { verifyTransactionSignature } from './transaction-signature.mjs';
import { identityForRequest } from './request-chain-check.mjs';
import { deriveStorageAddress } from './wallet-transactions.mjs';

// Import the pure signed-to-executed projection from the core public root and
// the shared owner-first storage lookup from the substrate subpath.
import { decodeDemosCommittedInclusion, demosTransactionContentMatches, rebuildDemosSignedTransaction, withSignedReferenceBlock } from '@kynesyslabs/dacs';
import { resolveOwnedStorageProgram } from '@kynesyslabs/dacs/substrate';
import { isDevnetAgreementTransport, readOwnerPrograms } from './devnet-source.mjs';

// Internal to the two-sided seller. Ordinary reads supply no peer lookup.
export const READ_PEER_CREATE = Symbol('readPeerCreate');

export const DEMOS_SR2_EVIDENCE_MODE = 'simulated-fixture';
/** Labels on every receipt a marked loopback fixture issues: simulated inclusion only, never Demos BFT finality. */
export const DEMOS_SR2_FIXTURE_RECEIPT = Object.freeze({
  substrate: 'demos-sr2-simulated-fixture', finalityProfile: 'simulated-fixture-inclusion-only', state: 'included', evidenceKind: 'demos-sr2-simulated-fixture-proof-v1',
});
const DEMOS_FINALITY_RECEIPT = Object.freeze({
  substrate: 'demos', finalityProfile: 'demos-bft-confirmed-native-read', state: 'finalized', evidenceKind: 'demos-bft-write-proof-v1',
});
const labelReceipt = (receipt, labels) => ({ ...receipt, substrate: labels.substrate, finalityProfile: labels.finalityProfile,
  state: labels.state, evidence: { kind: labels.evidenceKind, value: receipt.evidence.value } });
const hasReceiptLabels = (receipt, labels) => receipt.substrate === labels.substrate && receipt.finalityProfile === labels.finalityProfile
  && receipt.state === labels.state && receipt.evidence.kind === labels.evidenceKind;
export const DEMOS_SR2_FIXTURE_CHAIN_IDENTITY = sha256Hex('dacs-chatgpt-plugin/demos-sr2-sdk-wire-fixture/v1');
/** Byte cap on one node reply; callers also bound their own inputs by it. */
export const DEMOS_SR2_REPLY_BYTES = 1024 * 1024;
const NATIVE_ADDRESS = /^stor-[0-9a-f]{40}$/;
const EXACT_OWNER = /^0x[0-9a-f]{64}$/;
/** Cap on same-name programs read from the name index, whoever owns them. */
const MAX_FOREIGN_NATIVE_READS = 32;
const HASH = /^[0-9a-f]{64}$/;
const LITERAL_LOOPBACK = new Set(['127.0.0.1', '[::1]']);
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const clone = (v) => structuredClone(v);
const exactHash = (v) => sha256Hex(canonicalize(v));
// Local consistency of a previously verified CREATE, for read-only startup.
// As in receiptProof, decode only after checking the original labels.
export function storedCreateMatches(receipt, writer, address, hash, artifact) {
  if (!isAnchorReceipt(receipt) || receipt.writer !== writer || receipt.logicalAddress !== address || receipt.contentHash !== hash ||
      !(hasReceiptLabels(receipt, DEMOS_FINALITY_RECEIPT) || hasReceiptLabels(receipt, DEMOS_SR2_FIXTURE_RECEIPT))) return false;
  const proof = decodeDemosAnchorReceiptProof(labelReceipt(receipt, DEMOS_FINALITY_RECEIPT));
  return proof.operation === 'create' && proof.nativeRead.valueHash === exactHash(artifact) &&
    receipt.nativeAddress === deriveStorageAddress(addressForClaim(writer), logicalToStorageProgramName(address), Number(receipt.nonce), '');
}

// Payloads retain every member; signed artifacts use their normative scope.
function artifactContentHash(artifact, kind) {
  if (kind === undefined || kind === 'Deliverable') return exactHash(artifact);
  if (kind === 'IdentityBundle') return identityBundleHash(artifact);
  if (['AttestationBundle', 'FaultAttestationBundle', 'EvidenceBoundFaultAttestationBundle'].includes(kind)) return attestationBundleHash(artifact);
  return contentHash(artifact);
}
const integer = (v) => Number.isSafeInteger(v) && v >= 0;
const wireInteger = (v) => integer(v) ? v : typeof v === 'string' && /^(0|[1-9][0-9]*)$/.test(v) && integer(Number(v)) ? Number(v) : null;

// Node2's confirmed storageProgram projection can omit the two source-binding
// properties that remain present in the original signed CREATE. Restore that
// exact pair only in a fresh comparison copy, and only when an authentic
// projected/retained authorization binds the expected `network` (the source
// pin's, or the passive identity record's) and chain. Fixture reads pass no
// network. Raw content is never a source of missing authorization and no input is mutated.
function sourceBoundStorageComparison({ network, expectedIdentity, authenticContent, executedContent, authenticated }) {
  if (!network || !authenticated || !object(authenticContent) || !object(executedContent)) return executedContent;
  const authenticBinding = typeof authenticContent.network === 'string' && authenticContent.network.length > 0
    && authenticContent.network === network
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
function creationProvenanceMatches(native, txHash, allowPairedAbsence) {
  const hasCreatedByTx = Object.hasOwn(native, 'createdByTx');
  const hasInteractionTxs = Object.hasOwn(native, 'interactionTxs');
  if (!hasCreatedByTx && !hasInteractionTxs) return allowPairedAbsence;
  return hasCreatedByTx && hasInteractionTxs
    && native.createdByTx === txHash
    && Array.isArray(native.interactionTxs)
    && native.interactionTxs.includes(txHash);
}

// receiptOf supplies the buyer from this job's admission and the address for this seller.
// The record must match both before a live read can look for its CREATE in history.
function matchesBuyerVerification(record, logicalAddress, buyer, seller) {
  return canonicalDemosAgentPublicKey(seller) !== null && !sameCanonicalClaimIdentity(buyer, seller)
    && record?.signature?.signer === buyer && record.evaluatedParty === seller
    && isCanonicalJobId(record.jobId) && logicalAddress === compositeVerificationAddress(record.jobId, seller);
}

export class DemosSr2Error extends Error {
  constructor(code, message, options) { super(message, options); this.code = code; if (options?.status !== undefined) this.status = options.status; }
}
const reject = (code, message, options) => { throw new DemosSr2Error(code, message, options); };
const rejectUnprovenBlock = (message) => { throw Object.assign(new DemosSr2Error('indeterminate', message), { observation: 'reference-block-unproven' }); };

/**
 * Refuses (`indeterminate`) a node reply that carries the simulation marker and cancels its body, so a passive read never takes
 * fixture evidence for a live answer. Resolves for a reply without the marker.
 */
export async function refuseSimulatedReply(response) {
  if (!response.headers.has('x-dacs-simulation')) return;
  await response.body?.cancel().catch(() => {});
  reject('indeterminate', 'a passive SR-2 response must not carry the simulation marker');
}

// The chain identity of a passive adapter: `identityRecord.chainIdentity`, once the record is one the SDK approved (its canonical
// digest is listed) and names no simulated fixture chain. A caller's record never extends the approved list.
function passiveExpectedIdentity(identityRecord) {
  if (TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES.includes(identityRecord?.chainIdentity)) reject('tp1_identity_fixture', 'the simulated fixture chain is not a live chain identity');
  let digest = null;
  try { digest = exactHash(identityRecord); } catch { /* an uncanonical record is not approved */ }
  if (!networkIdentityDigests().includes(digest)) reject('tp1_identity_unapproved', 'the identity record is not an SDK-approved record');
  return identityRecord.chainIdentity;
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

/** The receipt a verified row keeps: its own while the block only gained signatures, the fresh one otherwise. */
export function originalReceipt(retained, { receipt, demosEvidence }) {
  const kinds = ['demos-bft-write-proof-v1', DEMOS_SR2_FIXTURE_RECEIPT.evidenceKind];
  if (retained.stage !== 'verified' || !retained.receipt || !demosEvidence?.finalityProofHash || !kinds.includes(receipt.evidence.kind)) return receipt;
  const { finalityProofHash } = JSON.parse(Buffer.from(retained.receipt.evidence.value, 'base64url').toString('utf8'));
  if (typeof finalityProofHash !== 'string' || finalityProofHash === demosEvidence.finalityProofHash) return receipt;
  return demosReceiptMatchesProjection(retained.receipt, receipt, finalityProofHash, demosEvidence.finalityProof) ? retained.receipt : receipt;
}

/** Transaction reference for an authenticated receipt: its native address and CREATE hash. */
export function demosSr2TxRef(receipt) {
  return { kind: 'storage-program', address: receipt.nativeAddress, writeTxHash: receipt.transactionRef.value };
}

/**
 * The SR-2 readback over one node. The transaction signature it accepts follows the
 * node's own `getNetworkInfo` answer, read on each authentication: the bare hash while
 * the signature-domain fork is inactive, `demos-tx:v1:<chain id>:<hash>` once it is
 * active. An answer that cannot be read is `indeterminate` and authenticates nothing.
 * A read or receipt check given `isKept` with its `signedProjection` (resolves whether the
 * writer's own wallet journal keeps exactly those bytes) reads kept bytes signed over the
 * bare hash in that form, whatever block lists them. `isKept` is told whether that block is
 * in the activation window, so a caller can keep its answer to those blocks.
 *
 * With a `sourceCapability` the adapter is live. It then takes its chain identity from `binding`, the `bindTp1Profile` binding the
 * host holds, and needs `observeIdentity({ signal, timeoutMs })`, the host's connection decision on the chain identity: it resolves
 * the identity the shared reader observes now, `undefined` for a connection it cannot authenticate, and rejects with its own error
 * when it cannot read. An observation is only compared with `binding`; it never authorizes a record. A record whose writer is
 * `ownWriter` must carry the source's own binding exactly; a record of any other writer needs the shared tuple only. Without
 * `ownWriter` every record is held to the exact binding. In the two-sided build a live read of the buyer's verification of this seller can also
 * recover a missing CREATE from history as below. It returns the authenticated projection for the subsequent receipt check.
 *
 * With an `identityRecord` and no `sourceCapability` the adapter is passive: it reads a published record over a node it neither
 * writes to nor recovers through. `identityRecord` must be an SDK-approved TP-1 identity record. The canonical root `rpcUrl` can use HTTPS
 * or HTTP on the approved testnet. Other endpoints refuse `offline-only` before a read. Supply `observeIdentity` as above. Its reads refuse an answer that carries
 * the simulation marker, an authenticated result carries `finality: 'not-established'` and `signedProjection`, the signed CREATE it was
 * proved by, and its receipts keep the Demos labels. A read without `signedProjection` whose program answer names no creating
 * transaction finds the CREATE in the writer's storage history and rebuilds it from the answer to its hash; then the same checks apply.
 * Throws TypeError for a `signatureChainId` option, for a passive adapter without a `fetchImpl` function (it has no default), or for a
 * live or passive adapter without `observeIdentity` or a live one without `binding`, and an error with code `tp1_identity_fixture` or `invalid-chain` when the source's pin is a fixture chain or disagrees
 * with `binding`. A passive adapter refuses `tp1_identity_fixture`, `tp1_identity_unapproved` or `offline-only` for its record or endpoint.
 *
 * `chainCheck` (optional, live only) is asked at each read for the object that stands for the running request (requestChainCheck),
 * or undefined. Reads on the same connection can reuse a live request's chain check and host observation for up to 60 seconds.
 * An approval's payment reading uses a separate check.
 */
export function createDemosSr2Adapter({ rpcUrl, journal, fetchImpl: suppliedFetch, timeoutMs = 10000, now = () => Date.now(), sourceCapability = null, binding: boundProfile, observeIdentity, ownWriter, signatureChainId, identityRecord, chainCheck = () => undefined }) {
  assertNoCallerSignatureDomain({ signatureChainId });
  const passive = sourceCapability === null && identityRecord !== undefined;
  if(sourceCapability !== null && (!isDevnetAgreementTransport(sourceCapability)||typeof sourceCapability.observeBinding!=='function')) reject('source-held','an opaque independently supplied Agreement transport is required');
  if((sourceCapability !== null || passive) && typeof observeIdentity !== 'function') throw new TypeError('a live or passive adapter needs observeIdentity');
  if (passive && typeof suppliedFetch !== 'function') throw new TypeError('a passive adapter needs fetchImpl');
  const fetchImpl = suppliedFetch ?? globalThis.fetch;
  const network = rememberNetwork();
  const passiveIdentity = passive ? passiveExpectedIdentity(identityRecord) : null;
  if (passive && selectedNodeEndpoint(rpcUrl, { chainIdentity: passiveIdentity }) === null)
    reject('offline-only', 'passive SR-2 requires a canonical HTTPS or approved testnet HTTP root endpoint');
  const endpoint = new URL(rpcUrl);
  if (!passive && (sourceCapability ? rpcUrl !== sourceCapability.pins.endpoint : (endpoint.protocol !== 'http:' || !LITERAL_LOOPBACK.has(endpoint.hostname) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== '/'))) {
    reject('offline-only', 'Demos SR-2 requires a literal HTTP loopback root endpoint');
  }
  if (!journal || ['records'].some((k) => typeof journal[k] !== 'function')) reject('journal-required', 'an explicit readback journal is required');
  const base = endpoint.origin;
  // Live and passive reads hold chain evidence; only fixture reads are simulated.
  const live = sourceCapability !== null || passive;
  const expectedIdentity=sourceCapability ? liveExpectedIdentity({ binding: boundProfile, sourceCapability }) : passive ? passiveIdentity : DEMOS_SR2_FIXTURE_CHAIN_IDENTITY;
  const expectedNetwork = sourceCapability ? sourceCapability.pins.network : passive ? identityRecord.network : null;
  const mode=sourceCapability ? 'explicit-pinned-transport-single-node' : passive ? 'passive-pinned-record-single-node' : DEMOS_SR2_EVIDENCE_MODE;
  const receiptLabels = live ? DEMOS_FINALITY_RECEIPT : DEMOS_SR2_FIXTURE_RECEIPT;
  const scope = canonicalize([base, expectedIdentity,...(sourceCapability?[sourceCapability.transportBinding.bindingId]:[])]);
  const ownRecords = async () => (await journal.records()).filter((r) => r.scope === scope);
  const retained = async (logicalAddress, writer) => (await ownRecords()).find((r) => r.logicalAddress === logicalAddress && r.writer === writer);
  // One aggregate deadline per resolution: its signal and the moment it ends, which every read inside it shares. A caller's
  // aborted `signal` refuses with its reason before any read, and an abort during the resolution ends it with that reason.
  const readBudget = new AsyncLocalStorage();
  async function boundedRead(work, signal) {
    if (readBudget.getStore()) return work();
    signal?.throwIfAborted();
    const controller = new AbortController();
    const cause = new DOMException('SR-2 aggregate read deadline exceeded', 'TimeoutError');
    let timer, onAbort, listController = null, onListDeadline = null, deadlinePassed = false;
    const stopped = new Promise((_, fail) => {
      timer = setTimeout(() => {
        deadlinePassed = true;
        if (listController) {
          listController.abort(cause);
          onListDeadline?.(cause);
        } else {
          controller.abort(cause);
          fail(new DemosSr2Error('indeterminate', cause.message, { cause }));
        }
      }, timeoutMs);
      onAbort = () => {
        listController?.abort(signal.reason);
        controller.abort(signal.reason);
        fail(signal.reason);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    const budget = {
      get signal() { return listController ? listController.signal : controller.signal; },
      callerSignal: signal,
      endsAt: performance.now() + timeoutMs,
      isDeadlinePassed: () => deadlinePassed,
      async runPostKnownList(fn) {
        if (deadlinePassed) return;
        listController = new AbortController();
        const listStopped = new Promise((_, fail) => { onListDeadline = fail; });
        const pending = fn();
        pending.catch(() => {});
        try {
          await Promise.race([pending, listStopped]);
        } catch (error) {
          if (signal?.aborted) throw error;
          if (!deadlinePassed) throw error;
        } finally {
          listController.abort();
          listController = null;
          onListDeadline = null;
        }
      },
    };
    try { return await readBudget.run(budget, () => Promise.race([work(), stopped])); }
    finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); listController?.abort(); controller.abort(); }
  }
  // The whole milliseconds left of the current resolution's deadline (at least 1), or the full deadline outside one.
  const remainingMs = () => {
    const budget = readBudget.getStore();
    return budget ? Math.min(timeoutMs, Math.max(1, Math.ceil(budget.endsAt - performance.now()))) : timeoutMs;
  };

  async function call(path, body, maxBytes = DEMOS_SR2_REPLY_BYTES, { onBytes, excluded } = {}) {
    try {
      const signal = readBudget.getStore()?.signal; signal?.throwIfAborted();
      if(sourceCapability) return await sourceCapability.readRpc(path,body,{signal,maxBytes,timeoutMs:remainingMs(),chainCheck:chainCheck(),connectionId:readBudget.getStore()?.connectionId,excluded});
      return await fetchBoundedJson(`${base}${path}`, {
        method: body === undefined ? 'GET' : 'POST', body, timeoutMs, maxBytes, expectedOrigin: base, onBytes,
        fetchImpl: async (url, options) => {
          const signal = readBudget.getStore()?.signal; signal?.throwIfAborted();
          const response = await fetchImpl(url, { ...options, signal: signal ? AbortSignal.any([signal, options.signal]) : options.signal });
          signal?.throwIfAborted();
          // Fixture replies must carry the simulation marker; a passive read refuses one, so fixture evidence never reads as live.
          if (passive) await refuseSimulatedReply(response);
          else if (response.headers.get('x-dacs-simulation') !== 'fixture') {
            await response.body?.cancel().catch(() => {});
            reject('indeterminate', 'every SR-2 response must carry the simulation marker');
          }
          return response;
        },
      });
    } catch (error) {
      if (error instanceof DemosSr2Error) throw error;
      reject('indeterminate', `SR-2 observation unavailable: ${error.message ?? error.kind ?? 'transport'}`, { cause: error, status: error.status });
    }
  }
  async function nodeCall(message, data, maxBytes, options) {
    const answer = await call('/', { method: 'nodeCall', params: [{ message, data }] }, maxBytes, options);
    if (!object(answer) || answer.result !== 200 || !Object.hasOwn(answer, 'response')) reject('indeterminate', 'malformed nodeCall result');
    return answer.response;
  }
  async function requireCommittedCreate(hash, blockNumber) {
    // The record counts only once the network's result for its block is recorded too. Until then the caller asks again.
    const inclusion = decodeDemosCommittedInclusion(await nodeCall('getTransactionStatus', { hash }));
    if (inclusion?.blockNumber !== blockNumber) reject('indeterminate', 'the transaction status does not establish its inclusion');
    if (inclusion.state === 'pending') reject('indeterminate', 'the result of the including block is not recorded yet');
  }
  async function signatureDomain() {
    const info = await nodeCall('getNetworkInfo', activeRig() ? {} : undefined);
    try { return signatureDomainFromNetworkInfo(info); }
    catch (cause) { reject('indeterminate', cause.message, { cause }); }
  }
  // A resolution compares the host's observed identity with the binding. Eligible resolutions in one request can share
  // that observation. Each record still has to authenticate by itself.
  async function observedIdentityMatches(signal, connectionId) {
    const budget = readBudget.getStore();
    if (budget?.identityObserved) return;
    let observed;
    try { observed = await identityForRequest({ request: chainCheck(), observer: observeIdentity, connectionId, expected: expectedIdentity, observe: () => observeIdentity({ signal, timeoutMs: remainingMs() }) }); }
    catch (error) { reject('indeterminate', `chain identity observation unavailable: ${error?.message ?? 'transport'}`, { cause: error, status: error?.status }); }
    if (observed !== expectedIdentity) reject('invalid-chain', 'the observed chain identity is not the bound one');
    if (budget) budget.identityObserved = true;
  }
  async function chainIdentity() {
    const signal = readBudget.getStore()?.signal; signal?.throwIfAborted();
    if(sourceCapability){
      let binding;
      try{binding=await sourceCapability.observeBinding({signal,timeoutMs:remainingMs(),chainCheck:chainCheck()});}
      catch(error){reject('indeterminate',`source-bound chain identity observation unavailable: ${error?.message??'transport'}`,{cause:error,status:error?.status});}
      const keys=['bindingId','bindingVersion','chainIdentity','connectionId','endpoint','expiresAt','network','observedAt','pinVersion','source','transportAuthority'];
      if(!object(binding)||JSON.stringify(Object.keys(binding).sort())!==JSON.stringify(keys)
        ||typeof binding.connectionId!=='string'||!binding.connectionId||!object(binding.source)||!integer(binding.observedAt)||!integer(binding.expiresAt)||binding.expiresAt<=binding.observedAt) reject('indeterminate','source-bound chain identity observation is malformed');
      const declaration=sourceCapability.transportBinding;
      if(['bindingVersion','bindingId','network','chainIdentity','pinVersion','endpoint','transportAuthority'].some((key)=>binding[key]!==declaration[key])
        ||binding.chainIdentity!==expectedIdentity) reject('invalid-chain','source-bound chain identity differs');
      const budget = readBudget.getStore();
      if (budget) budget.connectionId ??= binding.connectionId;
      await observedIdentityMatches(signal, binding.connectionId);
      return binding.chainIdentity;
    }
    if (passive) {
      await observedIdentityMatches(signal);
      return expectedIdentity;
    }
    const genesis = await nodeCall('getBlockByNumber', { blockNumber: 0 });
    if (genesis?.number !== 0 || genesis.status !== 'confirmed' || genesis.hash !== expectedIdentity) reject('invalid-chain', 'source-bound chain identity differs');
    return genesis.hash;
  }
  // Only a reply from the program itself can leave an unclear namesake. The source checks this after binding.
  const programReply = ({ cause }) => sourceCapability ? cause?.storageProgramReply === true
    : cause instanceof OutboundError && (cause.status === 404 || cause.status === 500 || (cause.kind === 'invalid' && cause.status === undefined));
  async function rawNativeRead(address, known = true) {
    if (!NATIVE_ADDRESS.test(address)) reject('invalid', 'malformed native address');
    try { return await call(`/storage-program/${address}`); } catch (error) {
      if (known && error?.status === 404 && programReply(error)) error.observation = 'native-address-miss';
      throw error;
    }
  }

  async function nativeRead(address) {
    const value = await rawNativeRead(address);
    if (!object(value) || value.success !== true || value.storageAddress !== address
      || typeof value.owner !== 'string' || !EXACT_OWNER.test(value.owner) || typeof value.programName !== 'string') {
      reject('indeterminate', 'native readback lacks an exact address, owner, data or metadata');
    }
    return value;
  }

  // The pinned source aggregates under its connection checks. The loopback fixture uses the same pager.
  async function ownerList(owner, excluded) {
    if (sourceCapability) return nodeCall('getStorageProgramsByOwner', { owner }, DEMOS_SR2_REPLY_BYTES, { excluded });
    const result = await readOwnerPrograms(owner, DEMOS_SR2_REPLY_BYTES, async (data, remaining) => {
      let bytes;
      const body = { method: 'nodeCall', params: [{ message: 'getStorageProgramsByOwner', data }] };
      const answer = await call('/', body, remaining, { onBytes: size => { bytes = size; } });
      return { answer, bytes };
    }, [], excluded);
    return result.response;
  }

  // Read known addresses first, check each candidate's exact owner before its
  // payload, then scan bounded name-index pages (up to MAX_FOREIGN_NATIVE_READS
  // indexed candidates) to detect duplicate owned programs.
  async function resolve(logicalAddress, expectedWriter, known = [], afterKnownFound) {
    const owner = addressForClaim(expectedWriter);
    const programName = logicalToStorageProgramName(logicalAddress);
    await chainIdentity();
    for (const address of known) {
      if (address !== undefined && !NATIVE_ADDRESS.test(address)) reject('invalid', 'malformed supplied native address');
    }
    const saved = await retained(logicalAddress, expectedWriter);
    const budget = readBudget.getStore();
    const addresses = [...known, saved?.nativeAddress];
    const outcome = await resolveOwnedStorageProgram({
      logicalAddress,
      programName,
      expectedOwner: owner,
      knownAddresses: addresses,
      cancelSignal: budget?.callerSignal,
      isDeadlineReached: () => Boolean(budget?.isDeadlinePassed()),
      pageSize: 50,
      maxPages: 8,
      maxIndexedCandidates: MAX_FOREIGN_NATIVE_READS,
      readListPage: (offset, limit) => nodeCall('searchStoragePrograms', { query: programName, options: { exactMatch: true, limit, offset } }),
      readProgram: address => rawNativeRead(address, addresses.includes(address)),
      isProgramReply: programReply,
      // Passive endpoints do not supply a connection fence.
      readOwnerList: passive ? undefined : excluded => ownerList(owner, excluded),
      afterKnownFound: afterKnownFound === undefined ? undefined : async (native, runListCheck) => {
        await afterKnownFound(native);
        if (budget) await budget.runPostKnownList(runListCheck);
        else await runListCheck();
      },
    });
    if (outcome.status === 'present') return outcome.program;
    if (outcome.status === 'absent') {
      if (saved) reject('indeterminate', 'retained handoff has no authenticated native readback');
      // A `name-index-miss` lets a caller write, so an unresolved listed address is no miss.
      if (!outcome.complete) reject('indeterminate', 'the name index does not prove the program absent');
      return null;
    }
    if (outcome.status === 'multiple-owned') reject('indeterminate', 'multiple programs belong to this logical address and writer');
    if (outcome.status === 'invalid') {
      if (outcome.reason === 'malformed-known-address') reject('invalid', 'malformed supplied native address');
      if (outcome.reason === 'program-name-mismatch') reject('invalid', 'name index and native program name differ; only SDK-derived program names are supported');
      if (outcome.reason === 'logical-address-mismatch') reject('invalid', 'native metadata names another logical address');
      reject('invalid', 'owned native record lacks DACS payload or metadata');
    }
    if (outcome.cause instanceof DemosSr2Error) throw outcome.cause;
    if (outcome.reason === 'list-candidate-limit') reject('indeterminate', 'native candidate budget exceeded');
    if (outcome.reason === 'list-pagination-limit') reject('indeterminate', 'name index exceeds the bounded pagination limit');
    if (outcome.reason === 'list-page-malformed') reject('indeterminate', 'malformed name-index page');
    if (outcome.reason === 'list-row-malformed') reject('indeterminate', 'malformed name-index candidate');
    // Only a failed read carries a cause; it is kept for diagnosis and never chooses the code.
    reject('indeterminate', 'native readback lacks an exact address, owner, data or metadata', outcome.cause === undefined ? undefined : { cause: outcome.cause });
  }

  // The seller's own records carry the source's binding exactly. Another writer's carry its own endpoint, so they need the shared tuple only.
  const bindsSourcePin = (recorded, writer) => ownWriter === undefined || writer === ownWriter
    ? canonicalize(recorded) === canonicalize(sourceCapability.transportBinding)
    : sameSharedTuple(recorded, sourceCapability.transportBinding);

  // `isKept` (optional) tells whether the writer's own wallet journal keeps exactly the given `signedProjection`.
  async function authenticate(logicalAddress, expectedWriter, native, txHash, saved = null, signedProjection, isKept, savedAgreement) {
    const identity = await chainIdentity();
    if (!HASH.test(txHash)) reject('invalid', 'transaction hash must be SHA-256 hex');
    // Preserve the historical fail-closed ordering for a rich projection: a
    // changed receipt pointer must be rejected before attempting to fetch it.
    // The paired-absent case proceeds only because its authority is supplied
    // independently and authenticated below.
    if ((Object.hasOwn(native, 'createdByTx') || Object.hasOwn(native, 'interactionTxs'))
      && !creationProvenanceMatches(native, txHash, false)) {
      const createdByAnother = typeof native.createdByTx === 'string' && HASH.test(native.createdByTx) &&
        creationProvenanceMatches(native, native.createdByTx, false);
      if (TP1_PROFILE_REVISION !== 'TP-1' && !createdByAnother) reject('invalid', 'native creation provenance is incomplete');
      // The released profile has one text for both. The mark tells a complete answer about another transaction from an incomplete one.
      throw Object.assign(new DemosSr2Error('invalid', 'native creation provenance names another transaction'), { createdByAnother });
    }
    const tx = await nodeCall('getTxByHash', { hash: txHash });
    if (!object(tx) || tx.status !== 'confirmed' || !integer(tx.blockNumber) || tx.blockNumber < 1) reject('indeterminate', 'transaction inclusion is not established');
    await requireCommittedCreate(txHash, tx.blockNumber);
    const c = tx.content;
    const op = c?.data?.[1];
    const owner = addressForClaim(expectedWriter);
    const domain = await signatureDomain();
    const embedded = saved?.authorizationProfile === 'embedded-storage-anchor-create';
    // Public evidence is data, never a retained wallet authorization. A caller
    // may supply the original signed CREATE when RPC normalizes executed fields;
    // it must pass the same signature, projection and fresh native checks.
    const projected = signedProjection !== undefined;
    const signed = projected ? signedProjection : embedded ? saved.authorizedTransaction : { hash: tx.hash, content: c, signature: tx.signature };
    if (!object(signed) || !object(signed.content) || tx.hash !== txHash || !object(c) || signed.hash !== txHash
      || sha256Hex(JSON.stringify(signed.content)) !== txHash || signed.signature?.type !== 'ed25519' || !object(tx.signature) || canonicalize(tx.signature) !== canonicalize(signed.signature)
      || signed.content.from !== owner || c.from !== owner || c.from_ed25519_address !== owner) reject('invalid', 'transaction lacks the exact writer authorization');
    // The signature is read in the form of the including block. Bytes the writer's own journal keeps, signed over the hash alone, are read
    // in that one form in any block.
    const signedIn = (form, blockNumber) => verifyTransactionSignature({ address: owner, hash: txHash, signature: tx.signature.data, domain: form, blockNumber });
    let signedMessage = transactionSignatureMessage(domain, txHash, tx.blockNumber);
    if (!signedIn(domain, tx.blockNumber)) {
      if (projected && signedIn(BARE_HASH_DOMAIN) && await isKept?.(inSignatureDomainPoolGrace(domain, tx.blockNumber))) signedMessage = transactionSignatureMessage(BARE_HASH_DOMAIN, txHash);
      else {
        // Of any other CREATE, a signature over the hash alone in a block of the activation window says nothing for or against it.
        if (inSignatureDomainPoolGrace(domain, tx.blockNumber) && verifyDemosSignature({ address: owner, message: txHash, signature: tx.signature.data })) reject('indeterminate', 'a signature over the hash alone in a block of the activation window cannot be decided from here');
        reject('invalid', 'transaction lacks the exact writer authorization');
      }
    }
    if (!creationProvenanceMatches(native, txHash, live && (embedded || projected))) {
      reject('invalid', 'native creation provenance does not bind the authenticated transaction');
    }
    try { checkStorageText(native, op, signed.content.data?.[1], savedAgreement, saved?.artifact); }
    catch { reject('invalid', 'native record exceeds combining-mark limit'); }
    // A reference block the node returns in `attrs` is compared as part of the content once the hash and signature prove it signed.
    // An answer in which only that block is missing or different does not prove it, and says nothing against the signed CREATE.
    // A CREATE signed without this network and chain is refused below, whatever the node proves about its block.
    const served = sourceBoundStorageComparison({ network: expectedNetwork, expectedIdentity, authenticContent: signed.content, executedContent: c, authenticated: embedded || projected });
    const comparison = await withSignedReferenceBlock({ hash: txHash, sender: owner, signedContent: signed.content, transaction: tx, content: served,
      signedMessage: () => signedMessage });
    if (comparison === null) rejectUnprovenBlock('executed transaction names two reference blocks');
    const signedForSource = !expectedNetwork || (signed.content.network === expectedNetwork && signed.content.chainIdentity === expectedIdentity);
    if (signedForSource && signed.content.reference_block !== undefined && !demosTransactionContentMatches(signed.content, comparison, txHash)
      && demosTransactionContentMatches(signed.content, { ...served, reference_block: signed.content.reference_block }, txHash)) rejectUnprovenBlock('the node does not prove the signed reference block');
    // Retain the raw mismatch as a repeatable guard witness: only the narrow
    // authenticated comparison projection may turn that mismatch into a pass.
    if (embedded && !demosTransactionContentMatches(signed.content, c, txHash)
      && !demosTransactionContentMatches(signed.content, comparison, txHash)) reject('invalid', 'executed transaction differs from the approved signed projection');
    if (projected && !demosTransactionContentMatches(signed.content, comparison, txHash)) reject('invalid', 'executed transaction differs from the public signed projection');
    if (embedded && projected && canonicalize(signed) !== canonicalize(saved.authorizedTransaction)) reject('invalid', 'public projection differs from the retained wallet authorization');
    const nonce = embedded || projected ? wireInteger(c.nonce) : c.nonce;
    if (c.type !== 'storageProgram' || c.data?.length !== 2 || c.data[0] !== 'storageProgram' || op?.operation !== 'CREATE_STORAGE_PROGRAM'
      || !integer(nonce) || nonce < 1 || op.salt !== '' || op.encoding !== 'json' || op.programName !== logicalToStorageProgramName(logicalAddress)
      || c.to !== native.storageAddress || op.storageAddress !== native.storageAddress || deriveStorageAddress(owner, op.programName, nonce, '') !== native.storageAddress
      || native.owner !== owner || native.programName !== op.programName || canonicalize(native.data) !== canonicalize(op.data)
      || canonicalize(native.metadata) !== canonicalize(op.metadata) || op.metadata?.logicalAddress !== logicalAddress
      || op.metadata?.envelopeHash !== exactHash(native.data) || !HASH.test(op.metadata?.contentHash)) reject('invalid', 'transaction does not bind the logical address, native address and exact readback');
    if (op.metadata.contentHash !== artifactContentHash(native.data, op.metadata.artifactKind)) reject('invalid', 'native artifact content hash differs from the signed metadata');
    if(sourceCapability && (comparison.network!==sourceCapability.pins.network || comparison.chainIdentity!==expectedIdentity || !bindsSourcePin(op.metadata.networkBinding, expectedWriter))) reject('invalid','signed Agreement metadata does not bind the exact source pin');
    // A passive read accepts any writer's record on the approved chain: its endpoint and transport authority are the writer's own.
    if (passive && (comparison.network !== expectedNetwork || comparison.chainIdentity !== expectedIdentity || !sameSharedTuple(op.metadata.networkBinding, identityRecord))) {
      reject('invalid', 'signed CREATE does not bind the approved identity record');
    }
    if (saved && ((!embedded && canonicalize(c) !== canonicalize(saved.payload.content)) || txHash !== saved.authorizationMessage
      || exactHash(native.data) !== saved.envelopeHash || op.metadata.contentHash !== saved.hash || op.metadata.artifactKind !== saved.artifactKind)) reject('invalid', 'transaction differs from the retained wallet plan');
    const block = await nodeCall('getBlockByNumber', { blockNumber: tx.blockNumber });
    if (!object(block)) reject('indeterminate', 'the including block cannot be read');
    if (block.status !== 'confirmed' || block.number !== tx.blockNumber || !HASH.test(block.hash)
      || !integer(block.content?.timestamp) || !Array.isArray(block.content?.ordered_transactions) || !block.content.ordered_transactions.includes(txHash)
      || (live ? (!object(block.validation_data) || Object.keys(block.validation_data).length===0 || (block.validation_data.chainIdentity!==undefined && block.validation_data.chainIdentity!==identity)) : (block.validation_data?.simulated !== true || block.validation_data.chainIdentity !== identity))) reject('invalid', 'observed block does not establish source-bound inclusion');
    const rig = selectedRig();
    if (rig) {
      const answer = await call('/', { method: 'nodeCall', params: [{ message: 'getTransactionStatus', data: { hash: txHash } }] });
      if (!rig.validStatusReply(answer) || !rig.committedInclusion(answer.response, tx.blockNumber)) {
        reject('indeterminate', 'the storage CREATE result commitment is unverified');
      }
    } else {
      await requireCommittedCreate(txHash, tx.blockNumber);
    }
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
    const receipt = labelReceipt(demosWriteEvidenceToAnchorReceipt({ logicalAddress, contentHash: op.metadata.contentHash, writer: expectedWriter, evidence }), receiptLabels);
    return { status: 'present', artifact: clone(native.data), ...(native.metadata.artifactKind !== undefined ? { artifactKind: native.metadata.artifactKind } : {}), receipt, demosEvidence: evidence, evidenceMode: mode,...(sourceCapability?{networkBinding:clone(sourceCapability.transportBinding)}:{}),...(live?{finality:'not-established'}:{}),...(passive?{signedProjection:clone(signed)}:{}) };
  }

  // The CREATE of a program whose answer names no creating transaction: its hash is found in the writer's storage history and
  // `readCreate(hash)` reads it. The program must be unchanged afterwards. The hash is only a pointer; nothing here authenticates it.
  // `sender` is the record's writer and is given only for the peer lookup (see findStorageCreateHash).
  async function createFromHistory(native, readCreate, sender) {
    const { storageAddress: nativeAddress, owner: address } = native;
    const hash = await findStorageCreateHash({ nativeAddress, sender, reject,
      readRows: (page) => nodeCall('getTransactionHistory', { address, type: 'storageProgram', ...page }, STORAGE_HISTORY_PAGE_BYTES) });
    const create = await readCreate(hash);
    if (canonicalize(await nativeRead(nativeAddress)) !== canonicalize(native)) reject('indeterminate', 'the program changed while its history was read');
    return create;
  }

  // That CREATE rebuilt into the bytes that were signed. The caller compares it as a signed projection.
  const signedCreateFromHistory = (native) => createFromHistory(native, async (hash) => {
    const transaction = await nodeCall('getTxByHash', { hash });
    if (!object(transaction)) reject('indeterminate', 'transaction inclusion is not established');
    const signed = rebuildDemosSignedTransaction({ hash, transaction, network: expectedNetwork, chainIdentity: expectedIdentity });
    // Nothing here tells a changed answer from one that leaves out the signed reference block, so it stays unknown.
    if (signed === null) reject('indeterminate', 'the signed CREATE cannot be rebuilt from the transaction the node returned');
    return signed;
  });

  async function readCurrent(logicalAddress, { expectedWriter, expectedArtifactKind, expectedDeliveryBinding, signedProjection, isKept, nativeAddress, savedAgreement,
    [READ_PEER_CREATE]: readPeerCreate } = {}) {
    network.assertSame();
    const projection = signedProjection === undefined ? undefined : clone(signedProjection);
    if (!expectedWriter) reject('writer-required', 'logical readback requires the independently expected writer');
    const finishOwn = async (native) => {
      if (expectedArtifactKind !== undefined && native.metadata.artifactKind !== expectedArtifactKind) reject('invalid', 'native readback binds another artifact kind');
      if (expectedDeliveryBinding !== undefined) {
        if (native.metadata.deliveryBinding === undefined) reject('invalid', 'native readback binds no delivery scope');
        if (canonicalize(native.metadata.deliveryBinding) !== canonicalize(expectedDeliveryBinding)) reject('invalid', 'native readback binds another delivery scope');
      }
      const saved = await retained(logicalAddress, expectedWriter);
      // Never replace a wallet plan, supplied projection or receipt pointer with a live history search.
      // A caller with its own peer lookup reads the CREATE itself. It gets the hash the program names. Only for a program with neither
      // field does the hash come from the writer's history; a field that is there but wrong, or only one of the two, stays refused.
      const peerLookup = sourceCapability && readPeerCreate && projection === undefined;
      const namesNoCreate = !Object.hasOwn(native, 'createdByTx') && !Object.hasOwn(native, 'interactionTxs');
      const readPeer = (hash) => readPeerCreate(hash, native.storageAddress, readBudget.getStore().signal);
      const fromHistory = !peerLookup && projection === undefined && namesNoCreate
        && (passive || (TP1_PROFILE_REVISION !== 'TP-1' && sourceCapability !== null && saved === undefined && nativeAddress === undefined && isKept === undefined
          && expectedArtifactKind === 'CompositeVerificationRecord'
          && matchesBuyerVerification(native.data, logicalAddress, expectedWriter, ownWriter)));
      const currentProjection = peerLookup ? await (namesNoCreate ? createFromHistory(native, readPeer, addressForClaim(expectedWriter)) : readPeer(native.createdByTx))
        : fromHistory ? await signedCreateFromHistory(native) : projection;
      // An explicit projection never falls back to mutable public provenance. A
      // wallet-adopted record uses its exact retained authorization message.
      // Fixture/default reads keep their historical rich-projection path.
      const expectedHash = currentProjection !== undefined ? currentProjection?.hash
        : saved?.authorizationProfile === 'embedded-storage-anchor-create' ? saved.authorizationMessage
        : native.createdByTx;
      const result = await authenticate(logicalAddress, expectedWriter, native, expectedHash, saved, currentProjection, isKept, savedAgreement);
      return fromHistory && !passive ? { ...result, signedProjection: clone(currentProjection) } : result;
    };
    let authenticated = null;
    const native = await resolve(logicalAddress, expectedWriter, [nativeAddress, projection?.content?.to], async (knownNative) => {
      authenticated = await finishOwn(knownNative);
    });
    if (!native) throw Object.assign(new DemosSr2Error('indeterminate', 'name-index visibility does not establish authenticated absence'), { observation: 'name-index-miss', connectionId: readBudget.getStore()?.connectionId });
    return authenticated ?? finishOwn(native);
  }

  // `read` also takes the caller's `signal` (see boundedRead).
  const readAuthenticated = (logicalAddress, { signal, ...options } = {}) => boundedRead(() => readCurrent(logicalAddress, options), signal);

  // Fixture evidence leaves this adapter only with the fixture labels, so the
  // core converter and verifier refuse it as chain evidence. Receipt checks
  // below use the unmarked read, which stays internal.
  const markFixtureEvidence = (record) => live ? record
    : { ...record, demosEvidence: { ...record.demosEvidence, state: DEMOS_SR2_FIXTURE_RECEIPT.state, finalityProfile: DEMOS_SR2_FIXTURE_RECEIPT.finalityProfile } };
  const read = async (logicalAddress, options) => markFixtureEvidence(await readAuthenticated(logicalAddress, options));

  // A receipt is decoded only after it carries this adapter's labels; the
  // proof codec reads Demos labels, so it gets a relabelled copy.
  function receiptProof(receipt, expectedWriter, signedProjection) {
    if (!isAnchorReceipt(receipt) || !expectedWriter || receipt.writer !== expectedWriter) reject('invalid', 'an exact writer-bound receipt is required');
    if (!hasReceiptLabels(receipt, receiptLabels)) reject('invalid', `receipt does not carry the ${mode} labels`);
    const proof = decodeDemosAnchorReceiptProof(labelReceipt(receipt, DEMOS_FINALITY_RECEIPT));
    if (proof.chainIdentity !== expectedIdentity || (signedProjection !== undefined && signedProjection?.hash !== receipt.transactionRef.value)) reject('invalid', 'receipt binds another chain or projection');
    return proof;
  }

  // Keep the original observation time and require every labelled field to match except for later block signatures.
  async function reauthenticate(receipt, proof, { expectedWriter, signedProjection, ...readOptions }) {
    const fresh = await readAuthenticated(receipt.logicalAddress, { ...readOptions, expectedWriter, signedProjection, nativeAddress: receipt.nativeAddress });
    fresh.demosEvidence.nativeRead.observedAt = receipt.observedAt;
    if (!demosWriteEvidenceBindsReceiptContent(fresh.demosEvidence, receipt.logicalAddress, receipt.contentHash)) reject('invalid', 'receipt content hash differs');
    const expected = labelReceipt(demosWriteEvidenceToAnchorReceipt({ logicalAddress: receipt.logicalAddress, contentHash: receipt.contentHash, writer: expectedWriter, evidence: fresh.demosEvidence }), receiptLabels);
    if (!demosReceiptMatchesProjection(receipt, expected, proof.finalityProofHash, fresh.demosEvidence.finalityProof)) reject('invalid', 'receipt differs from current authenticated evidence');
    return { ...fresh, receipt };
  }

  async function recheck(receipt, { expectedWriter, signedProjection, savedAgreement } = {}) {
    network.assertSame();
    return boundedRead(async () => {
      const proof = receiptProof(receipt, expectedWriter, signedProjection);
      await reauthenticate(receipt, proof, { expectedWriter, signedProjection, ...(savedAgreement === undefined ? {} : { savedAgreement }) });
      return { status: 'present', evidenceMode: mode };
    });
  }

  /**
   * Check that `receipt` anchors exactly `artifact` for `expectedWriter`, through
   * the same reauthentication as `recheck`. The artifact's content hash uses
   * its kind's signed scope unless `receiptContentHash` is given. Returns
   * 'valid', 'invalid', or 'indeterminate' when the chain could not be observed
   * or its answer does not prove the signed reference block; never throws.
   * `onIndeterminate(error)` (optional) is given the error behind an 'indeterminate' answer; it must not throw.
   */
  async function verifyReceipt(input, options) {
    const onIndeterminate = options?.onIndeterminate;
    try {
      const { receipt, logicalAddress, artifact, expectedWriter, artifactKind, deliveryBinding, receiptContentHash, signedProjection, isKept } = input;
      return await boundedRead(async () => {
        const hash = receiptContentHash === undefined ? artifactContentHash(artifact, artifactKind) : receiptContentHash;
        if (!isAnchorReceipt(receipt) || receipt.logicalAddress !== logicalAddress || receipt.contentHash !== hash
          || hash !== artifactContentHash(artifact, artifactKind)) return 'invalid';
        const proof = receiptProof(receipt, expectedWriter, signedProjection);
        const derived = deriveStorageAddress(addressForClaim(expectedWriter), logicalToStorageProgramName(logicalAddress), Number(receipt.nonce), '');
        if (derived !== receipt.nativeAddress || proof.nativeRead.valueHash !== exactHash(artifact)) return 'invalid';
        const fresh = await reauthenticate(receipt, proof, { expectedWriter, signedProjection, isKept, expectedArtifactKind: artifactKind, expectedDeliveryBinding: deliveryBinding, savedAgreement: artifact });
        return exactHash(fresh.artifact) === exactHash(artifact) ? 'valid' : 'invalid';
      });
    } catch (error) {
      if (error?.code !== 'indeterminate') return 'invalid';
      onIndeterminate?.(error);
      return 'indeterminate';
    }
  }

  return { read, recheck, verifyReceipt };
}
