import { canonicalize, contentHash, finalityCommitmentAddress, logicalToStorageProgramName } from '@kynesyslabs/dacs';
import { directAgreement } from '@kynesyslabs/dacs/negotiate';
import { resolveOwnedStorageProgram } from '@kynesyslabs/dacs/substrate';
import { classifyPurchase, parseRelay } from '@kynesyslabs/dacs/wire';
import { currentAuthorizationFor } from '../../devnet-demo/create-pass.mjs';
import { kitOperationAdmitted } from '../../kit-operation-guard.mjs';
import { boundedResolutionValue, resolveWithDeadline } from '../../util/bounded-resolution.mjs';
import { createAgentEffectSigner } from '../agent-effect-signer.mjs';
import { readRetainedBounded } from '../bounded-reads.mjs';
import { addressForClaim } from '../demos-claims.mjs';
import { isProvenUnsignedAbsence, PASSIVE_RETAINED_READ } from '../native-dem-delivery-consumer.mjs';
import { agreementTerms, contributionVerifier } from '../purchase-protocol.mjs';
import { readAdmissionCapability } from '../session-admission.mjs';
import { overSavedTalk } from './agreement-view.mjs';
import { createTalkCommitment } from './commitment.mjs';

const KIND = 'FinalityCommitmentRecord';
const resolveSaved = overSavedTalk(directAgreement);
const OS_PER_DEM = 1_000_000_000n;
// One storage step costs 1 DEM. A commitment always fits the first one, and a larger record is refused.
const STORAGE_STEP_BYTES = 10_240;
const REPLY_LIMITS = Object.freeze({ maxBytes: 1024 * 1024, timeoutMs: 10_000, maxValues: 50_000, maxDepth: 32, maxListEntries: 1000 });
const LOOKUP_LIMITS = Object.freeze({ timeoutMs: 30_000 });
const MAX_CANDIDATES = 32;
// A reading of the checks counts for a minute. The operator can take longer, so it is renewed while the approval is open.
const RENEW_EVERY_MS = 10_000;
const RENEW_LIMITS = Object.freeze({ timeoutMs: 15_000 });
const RECEIPT_FACTS = ['receiptVersion', 'substrate', 'finalityProfile', 'logicalAddress', 'nativeAddress', 'contentHash', 'writer', 'nonce',
  'state', 'observationDisposition', 'transactionRef', 'blockRef'];

const same = (left, right) => canonicalize(left ?? null) === canonicalize(right ?? null);
const unknown = () => ({ disposition: 'indeterminate' });
const incomplete = Object.freeze({ commitTalk: async () => ({ ok: false, code: kitOperationAdmitted() ? 'runtime' : 'kit_operation_guard_off' }) });
const wholeDem = value => {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('fee');
  return BigInt(value) * OS_PER_DEM;
};

// Every read of one record has its own observation time. The saved receipt stays while all its other facts are the same.
function withSavedReceipt(anchored, saved) {
  return saved && contentHash(saved.record) === contentHash(anchored.record) && same(saved.anchorTxRef, anchored.anchorTxRef)
    && RECEIPT_FACTS.every(name => same(saved.anchorReceipt[name], anchored.anchorReceipt[name]))
    ? { ...anchored, anchorReceipt: structuredClone(saved.anchorReceipt) } : anchored;
}

/**
 * The range commitment over the seller's real parts: its anchor and journal, its key behind the effect boundary, the live
 * fees and balance, and its approver. The approver gets the saved Agreement, the talk permission and the commitment check
 * from here; without them it holds the write. `commitTalk(jobId, request)` answers only the commitment, its receipt and the
 * seller receipt. A missing part refuses 'runtime'. The operator approves the exact write inside the anchor's publish.
 */
export function openTalkCommitment({ talk, lifecycle, rows, current, renew, now, talkAllowed, wire, effectBoundary,
  session, anchor, agent, listing, approver, readCapabilityJob }) {
  if (!session || !anchor || !agent || !approver || !renew || !readCapabilityJob) return incomplete;
  const { claim } = wire.signer, startWall = now(), projections = new Map();
  const sign = createAgentEffectSigner({ effectBoundary, effectSigner: wire.signer, pinVersion: wire.binding.profile.pinVersion });
  const allowed = jobId => talkAllowed(jobId) === true;
  // Bounded: another reader of the same job may be waiting for the lock this commitment holds.
  const fresh = jobId => resolveWithDeadline(() => renew(jobId), RENEW_LIMITS).catch(() => false);

  function readEnds(jobId) {
    const row = rows(jobId), capability = readCapabilityJob(jobId);
    if (!row?.purchase || capability?.agreementHash !== row.purchase.agreementHash) return {};
    return { session: row.binding.session.expiresAt, delegation: capability.delegationExpiresAt, command: capability.expiresAt };
  }
  function maySend(jobId) {
    const { session: end, delegation, command } = readEnds(jobId);
    return allowed(jobId) && now() < Math.min(end, delegation, command);
  }

  // The seller's own CREATE as the chain holds it now. Nothing is sent again from here.
  async function readOwn(logicalAddress) {
    const read = await readRetainedBounded(anchor, { logicalAddress, artifactKind: KIND, proofOfNoIntent: true, fresh: true }, PASSIVE_RETAINED_READ);
    if (read.status !== 'present') return { unsigned: isProvenUnsignedAbsence(read) };
    projections.set(logicalAddress, read.signedProjection);
    return { anchored: { record: read.artifact, nativeAddress: read.receipt.nativeAddress, anchorTxRef: read.txRef, anchorReceipt: read.receipt } };
  }
  const verifyAnchorReceipt = ({ record, anchorReceipt }) => readAdmissionCapability(anchor, 'verifyReceipt', {
    logicalAddress: anchorReceipt.logicalAddress, artifact: record, artifactKind: KIND, receipt: anchorReceipt,
    signedProjection: projections.get(anchorReceipt.logicalAddress), fresh: true });

  const nodeRead = async (path, body, signal) => boundedResolutionValue(await session.transport.readRpc(path, body, { ...REPLY_LIMITS, signal }), REPLY_LIMITS);
  // True only when the name index ended, every candidate was read and none belongs to this seller.
  const chainHoldsNone = logicalAddress => resolveWithDeadline(async ({ signal }) => {
    const programName = logicalToStorageProgramName(logicalAddress);
    const found = await resolveOwnedStorageProgram({ logicalAddress, programName, expectedOwner: addressForClaim(claim), cancelSignal: signal,
      maxIndexedCandidates: MAX_CANDIDATES,
      async readListPage(offset, limit) {
        const reply = await nodeRead('/', { method: 'nodeCall', params: [{ message: 'searchStoragePrograms',
          data: { query: programName, options: { exactMatch: true, limit, offset } } }] }, signal);
        if (reply?.result !== 200) throw new Error('name index');
        return reply.response;
      },
      readProgram: address => nodeRead(`/storage-program/${address}`, undefined, signal) });
    return found.status === 'absent' && found.complete === true;
  }, LOOKUP_LIMITS);

  async function readSource(logicalAddress) {
    const jobId = logicalAddress.split(':')[2], { anchored, unsigned } = await readOwn(logicalAddress);
    if (anchored) {
      const saved = rows(jobId)?.commitmentIntent?.finalized ?? agent.durableSessionOf(jobId)?.commitment;
      return { disposition: 'present', anchored: withSavedReceipt(anchored, saved) };
    }
    return unsigned && await chainHoldsNone(logicalAddress)
      ? { disposition: 'absent', complete: true, unreadCandidates: 0, ownedRecord: false } : unknown();
  }
  // The journal proves both facts at once: no CREATE of this address was signed, and none was issued.
  async function readJournal({ logicalAddress }) {
    const unsigned = isProvenUnsignedAbsence(await anchor.unsignedProof({ logicalAddress, artifactKind: KIND }));
    const priorIntent = await anchor.hasIntent(logicalAddress);
    return { clear: unsigned && !priorIntent, priorIntent, priorSignature: !unsigned, priorIssue: !unsigned, signingNeverBegan: unsigned };
  }

  async function readPublishGates(jobId, { agreement, sellerReceipt }) {
    const [{ balanceOs }, parameters] = await resolveWithDeadline(({ signal }) => Promise.all([session.readBalance(),
      session.observer.readNodeInfo('getNetworkParameters', { signal })]), REPLY_LIMITS);
    const network = wholeDem(parameters?.networkFee) + wholeDem(parameters?.rpcFee);
    return { writeFeeOs: String(network + OS_PER_DEM), writeGasOs: String(OS_PER_DEM), maxWriteTotalOs: approver.maxWriteTotalOs, balanceOs,
      principalOs: agreementTerms(agreement).price.amountOs, livePayFeeOs: String(network + OS_PER_DEM), reservedMaximumOs: sellerReceipt.reservedMaximumOs,
      // The buyer's own ceiling never reaches the seller. The saved one of this seller stands for it, and the buyer checks its own.
      buyerPayFeeCeilingOs: rows(jobId)?.binding.payFeeCeilingOs };
  }

  async function submit(logicalAddress, record) {
    const { jobId, agreementHash } = record;
    if (Buffer.byteLength(JSON.stringify(record)) > STORAGE_STEP_BYTES) throw new Error('size');
    const renewing = setInterval(() => { void fresh(jobId); }, RENEW_EVERY_MS);
    try {
      const sent = await anchor.publish({ logicalAddress, artifact: record, artifactKind: KIND,
        authorize: async () => { await fresh(jobId); return maySend(jobId); }, authorizeSigning: () => maySend(jobId), operationClass: 'job-create',
        currentAuthorization: currentAuthorizationFor({ held: () => maySend(jobId),
          revision: { expected: agreementHash, current: () => rows(jobId)?.purchase?.agreementHash } }) });
      if (sent.status !== 'present') throw new Error('commitment');
      projections.set(logicalAddress, sent.signedProjection);
      return { record, nativeAddress: sent.receipt.nativeAddress, anchorTxRef: sent.txRef, anchorReceipt: sent.receipt };
    } finally { clearInterval(renewing); }
  }

  // An open talk has no Agreement yet. A saved purchase whose Agreement cannot be resolved throws, which holds the write.
  async function savedDeal(jobId) {
    const { status, record: row } = await talk.load('seller', jobId);
    if (status === 'missing' || (status === 'ok' && !row.purchase)) return null;
    if (status !== 'ok') throw new Error('store');
    const { agreementHash } = row.purchase;
    const resolved = await resolveSaved({ role: 'seller', lifecycle, talk: { load: talk.load, parseRelay, classifyPurchase },
      nowMs: () => Math.max(row.lastClock, now()), talkAllowed: () => false, verifyAgreementContribution: contributionVerifier }, jobId, 'resolve', { agreementHash });
    if (!resolved.ok) throw new Error(resolved.code);
    return { agreement: resolved.value.agreement, agreementHash, chainIdentity: row.binding.chain, rfqSession: resolved.value.rfqSession, closedAt: row.closedAt };
  }
  async function resolveLocalAgreement(jobId) {
    const deal = await savedDeal(jobId);
    return deal && { agreement: deal.agreement, agreementHash: deal.agreementHash, chainIdentity: deal.chainIdentity };
  }
  // The same saved deal with its talk, for the delivery of this seller. Nothing of the talk leaves this process.
  async function resolveAgreement(jobId, agreementHash) {
    const value = await savedDeal(jobId);
    return value?.agreementHash === agreementHash ? { ok: true, value } : { ok: false, code: 'missing' };
  }
  // The saved commitment read back now, on the chain its own signed CREATE names.
  async function verifyCommitment({ jobId, agreementHash, commitment }) {
    const { logicalAddress, record } = commitment;
    if (logicalAddress !== finalityCommitmentAddress(jobId) || record.jobId !== jobId || record.agreementHash !== agreementHash) return { valid: false };
    const { anchored } = await readOwn(logicalAddress);
    const kept = anchored && withSavedReceipt(anchored, commitment);
    if (!kept || !same(kept.anchorReceipt, commitment.anchorReceipt) || await verifyAnchorReceipt(kept) !== 'valid') return { valid: false };
    return { valid: true, chainIdentity: projections.get(logicalAddress).content.chainIdentity };
  }
  approver.bind({ resolveLocalAgreement, talkAllowed: allowed, verifyCommitment });

  const made = createTalkCommitment({ talk, lifecycle, directAgreement: resolveSaved, agent, verifyAgreementContribution: contributionVerifier,
    provider: { readSource, verifyAnchorReceipt, submit }, readEnds, talkAllowed: allowed, readJournal, readPublishGates,
    signBytes: (bytes, { jobId }) => sign(bytes, { jobId, lane: `talk-${jobId}`, recheck: () => { if (!maySend(jobId)) throw new Error('denied'); } }),
    readListing(jobId) {
      const { listingPin, listingBytes } = rows(jobId)?.binding ?? {};
      return same(listingPin, agent.listingPin) && listingBytes === canonicalize(listing) ? { disposition: 'verified', listing, pin: listingPin } : null;
    },
    readStop: jobId => current(jobId).value?.stop, readPurchaseStop: jobId => current(jobId).value?.purchaseStop,
    approveWrite: (_address, { jobId, agreementHash }) => approver.ready(jobId, agreementHash),
    readCeilings: jobId => ({ payFeeCeilingOs: rows(jobId)?.binding.payFeeCeilingOs }),
    // The anchor picks the account number under its own lock.
    readNonce: () => null, wall: wire.now, elapsed: () => now() - startWall, startWall });
  return !made.ok ? incomplete : Object.freeze({ ready: true, verifyCommitment, resolveAgreement, async commitTalk(jobId, request) {
    if (kitOperationAdmitted()) await fresh(jobId);
    return made.value.commitTalk(jobId, request);
  } });
}
