// The explicit resume of a seller CREATE whose first broadcast was withheld at its last check, before it could reach the node.
// It is the one path from the artifact anchor to the wallet's withheld-broadcast reopen, and it sends only the retained bytes.
import { canonicalize } from '@kynesyslabs/dacs';
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { isResumeAction, resumeRouteKinds } from '../dacs/explicit-resume.mjs';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';
import { signedContentDebitOs } from './operator-approval.mjs';
import { classifyStorageWriteSubmission } from './storage-write-recovery.mjs';

/**
 * The value only the Listing publication resume passes as `explicit` to the anchor's `resumeRetained`. It grants nothing
 * without the composed anchor, whose resume still checks the retained row, its history and the caller's authorization.
 */
export const LISTING_RESUME_ACTION = Object.freeze({});

const refuse = (code, message, fields = {}, cause = undefined) => { throw Object.assign(new Error(message, cause === undefined ? undefined : { cause }), { code, ...fields }); };
// The kinds whose Agreement scope is not a field of the artifact: the caller's lane passes the hash it holds as `expectedAgreementHash`.
const LANE_SCOPED_KINDS = new Set(['Deliverable', 'SettlementEvidence', 'CompositeVerificationRecord']);
// The errors a resume raised before it asked the wallet to register its reopen: nothing was registered or sent for them.
const beforeRegister = new WeakSet();

/** True when `error` left `resumeRetained` before the wallet's reopen was registered, so nothing was sent; else false. */
export const refusedBeforeRegister = (error) => beforeRegister.has(error);

/**
 * The anchor's `resumeRetained({ logicalAddress, artifactKind, explicit, currentAuthorization, expectedAgreementHash,
 * expectedDeliveryBinding, awaitInclusion, authorize })`, over `anchor`, the artifact anchor's own parts: `journal`,
 * `keyFor`, `claim`, `owner`, `pins`, `kinds`, `signRpc`, `underPublicationLocks`, `authorizeRetained`, `retainedValidInVetMode`,
 * `signedNothing`, `retainedHash`, `publicProjection`, `projectionAuthentic`, `createBinding`, `qualify`, `withheldReopen`,
 * `runCreate`, `observe`, `lateWriteWatch`, `now`, `approvedCreateRequests`, `approveRecorded` and `approvalQueue`.
 * Only `explicit === LISTING_RESUME_ACTION` with a Listing, or a verified action whose route and job are the CREATE's, is accepted.
 * Under the publication locks it requires the retained row (in scope, signed, not denied, closing or verified), its unique
 * authenticated signed CREATE bound to the row's input, a qualified node, a history the client classifies 'never-transmitted' and
 * `currentAuthorization()` answering true. A row that kept no signed bytes (an intent only, as when a process was killed while the
 * node held the first confirmation request) is refused `not_resumable`: only the anchor's own retained signed CREATE is sent. Then, in one
 * runCreate pass ('job-resume'), the wallet's reopen sends the identical retained transaction once.
 * An action must also name that CREATE's job, Agreement, operation id, lane and hash, be the job's only such CREATE of its route, and
 * match one recorded approval (assertApprovedCreate), which only names the request: the first attempt's hold ended with its pass, so the
 * resume asks for a new approval of it (a new APPROVE or policy decision in the ledger), and its pass carries that hold and the CREATE's
 * debit. The pass's `resume` names the operation and carries the action's `requestHash` (the Listing command: the retained
 * CREATE's hash as `retainedHash`), and the boundary clears that operation's suspension only when the reopen resolved with the
 * node's accepted storage submission of that CREATE. A hold the pass leaves with nothing sent is released; one whose
 * pass the transport proved included is spent; one whose send is uncertain stays held.
 * A commitment's Agreement is its record's own field; a Deliverable's, delivery SettlementEvidence's or Vet's is the caller's required
 * `expectedAgreementHash`, and a Deliverable's retained delivery binding must also equal the caller's `expectedDeliveryBinding`.
 * With `awaitInclusion` and `authorize`, the readback waits for the sent CREATE as publish's late-write wait does, from now.
 * Resolves what the passive readback (`observe`) resolves. Every refusal before the pass is thrown with its `code`
 * (kit_operation_guard_off, invalid, not-authorized, explicit_resume_mismatch, not_resumable, rejected, indeterminate, approval_bytes_mismatch, approval_required (no new approval was given), deployment_unqualified,
 * resume_not_eligible with `eligibility`) and sends nothing (approval decisions and recovered completions may be recorded in the approval ledger); the eligibility read's own rejection, the lock's, the pass's and
 * the reopen's errors pass through unchanged.
 */
export async function resumeRetainedCreate(anchor, request = {}) {
  let registering = false;
  try { return await resumeOnce(anchor, request, () => { registering = true; }); } catch (error) {
    if (!registering && error !== null && typeof error === 'object') beforeRegister.add(error);
    throw error;
  }
}

async function resumeOnce(anchor, { logicalAddress, artifactKind, explicit, currentAuthorization, expectedAgreementHash, expectedDeliveryBinding, awaitInclusion = false, authorize } = {}, registers) {
  assertKitOperationAdmitted('resumeRetained');
  if (!anchor.kinds.has(artifactKind) || typeof currentAuthorization !== 'function' || !anchor.signRpc) refuse('invalid', 'a resume needs a published kind, the caller\'s current-authorization check and an RPC signer; nothing was read or sent');
  const action = isResumeAction(explicit);
  if (!action && (explicit !== LISTING_RESUME_ACTION || artifactKind !== 'Listing')) refuse('not-authorized', 'only an explicit resume may send a retained CREATE again; nothing was read or sent');
  if (action && (!resumeRouteKinds(explicit.path).includes(artifactKind) || String(logicalAddress).split(':')[2] !== explicit.jobId)) refuse('explicit_resume_mismatch', 'the explicit resume names another route or job; nothing was read or sent');
  const underLocks = () => anchor.underPublicationLocks(logicalAddress, async () => {
    const retained = await resumableRow(anchor, logicalAddress, artifactKind);
    const operation = { operationId: anchor.keyFor(logicalAddress), lane: nativeWalletLaneKey(anchor.pins, anchor.owner) };
    const hash = await anchor.retainedHash(retained.input, retained), projection = hash ? await anchor.publicProjection(hash) : null;
    if (!projection || !anchor.projectionAuthentic(projection, { transactionRef: { value: hash } })) refuse('indeterminate', 'the retained CREATE has no unique authenticated signed projection; nothing was sent');
    if (projection.content.from !== anchor.owner || canonicalize(anchor.createBinding(projection)) !== canonicalize(anchor.createBinding(retained.transaction))
      || canonicalize(projection.content.data?.[1]?.data) !== canonicalize(retained.input.artifact)) refuse('invalid', 'the retained signed CREATE differs from its intent; nothing was sent');
    const scope = { ...operation, hash };
    if (action) assertRetainedScope(anchor, explicit, scope, retained, projection, { expectedAgreementHash, expectedDeliveryBinding });
    const recorded = await assertApprovedCreate(anchor, retained, projection);
    await anchor.reconcileApprovals?.();
    try { await anchor.qualify({ phase: 'recovery' }); } catch (cause) { refuse('deployment_unqualified', 'the node is not qualified for this resume; nothing was sent', {}, cause); }
    const { status, cause } = await anchor.withheldReopen.eligibility(scope);
    if (status !== 'never-transmitted') refuse('resume_not_eligible', `the retained CREATE is not proven withheld (${status}); nothing was sent`, { eligibility: status }, cause);
    const another = (other) => other.operationId !== scope.operationId && resumeRouteKinds(explicit.path).includes(other.artifactKind);
    if (action && (await withheldCreatesOf(anchor, { jobId: explicit.jobId })).some(another)) refuse('indeterminate', 'another withheld CREATE of this job and route is retained; nothing was sent');
    const approval = await approveAgain(anchor, recorded, projection);
    let reopened;
    try {
      if (currentAuthorization() !== true) refuse('not-authorized', 'the caller withdrew this resume; nothing was sent', { reason: 'authorization-withdrawn' });
      // The pass names the operation it resumes and what asked for it; the boundary clears that operation's suspension only when
      // the node accepted the reopened broadcast.
      const resume = { operationId: scope.operationId, ...(action ? { requestHash: explicit.requestHash } : { retainedHash: scope.hash }), acknowledged: reopenAccepted(scope.hash) };
      const paid = action ? { debitOs: approval.debitOs } : {};
      reopened = await anchor.runCreate({ operationId: scope.operationId, lane: anchor.lane, operationClass: 'job-resume', currentAuthorization, approvalRef: approval.hold, resume, ...paid }, ({ guardedSigner }) => {
        registers();
        const capability = anchor.withheldReopen.register({ ...scope, operationClass: 'job-resume', currentAuthorization });
        return anchor.withheldReopen.reopen({ capability, signRpc: guardedSigner(anchor.signRpc) });
      });
      await approval.hold.finish({ data: { writeProof: includedProof(reopened, hash) } });
    } finally { await releaseIfUnsent(anchor, approval.hold, scope); }
    const watch = awaitInclusion && typeof authorize === 'function' ? { watch: anchor.lateWriteWatch(anchor.now(), authorize) } : {};
    return anchor.observe(structuredClone(retained.input), { ...retained, hash }, reopened?.writeProof, { fresh: true, ...watch });
  });
  return anchor.approvalQueue(underLocks);
}

// The new approval of the recorded request: resolves its hold and the CREATE's debit, or refuses approval_required.
async function approveAgain(anchor, request, projection) {
  if (typeof anchor.approveRecorded !== 'function') refuse('approval_required', 'this seller cannot ask for a new approval; nothing was sent');
  const { approval, answer } = await anchor.approveRecorded(request);
  if (!approval) refuse('approval_required', 'the retained CREATE was given no new approval; nothing was sent', {}, answer?.error);
  return { hold: approval, debitOs: signedContentDebitOs(projection.content, request) };
}

// The reopen's proof when its transport proved inclusion of exactly this CREATE, else undefined: the pass that sent then spends its
// hold, and any other outcome leaves it held.
function includedProof(reopened, hash) {
  const proof = reopened?.writeProof;
  return proof?.disposition === 'included' && proof.receipt?.hash === hash ? proof : undefined;
}

// A pass that sent nothing releases its hold; one that may have sent keeps it.
async function releaseIfUnsent(anchor, hold, scope) {
  try { if ((await anchor.withheldReopen.eligibility(scope)).status === 'never-transmitted') await hold.release(); } catch { /* the hold stays held */ }
}

// The node's own members of a reopened broadcast's transport result. The transport adds `referenceBlock` and sometimes
// `writeProof`; neither is evidence that the node took the write.
const NODE_ANSWER_MEMBERS = ['result', 'response', 'require_reply', 'extra'];

// Whether `reopened`, what the wallet's reopen resolved with, shows the node accepted the storage CREATE `hash`: its four node
// members, copied alone, are a 200 answer the transport's storage classifier takes as an accepted submission of that hash. A
// refused broadcast, a 200 answer with a failed body or another hash, or a missing member is not accepted.
const reopenAccepted = (hash) => (reopened) => {
  if (reopened === null || typeof reopened !== 'object' || Array.isArray(reopened) || !NODE_ANSWER_MEMBERS.every((name) => Object.hasOwn(reopened, name))) return false;
  const nodeAnswer = Object.fromEntries(NODE_ANSWER_MEMBERS.map((name) => [name, reopened[name]]));
  return nodeAnswer.result === 200 && classifyStorageWriteSubmission(nodeAnswer, hash) === 'accepted';
};

// The action's signed job, Agreement, operation id, seller lane and hash must be those of the one selected retained CREATE. The
// Agreement of a lane-scoped kind is the one its lane holds, and a Deliverable's retained binding must be its lane's current one.
function assertRetainedScope(anchor, explicit, scope, retained, projection, { expectedAgreementHash, expectedDeliveryBinding }) {
  const { artifact, artifactKind } = retained.input, laneScoped = LANE_SCOPED_KINDS.has(artifactKind);
  const agreementHash = laneScoped ? expectedAgreementHash : artifact.agreementHash;
  const bindingDiffers = artifactKind === 'Deliverable' && (expectedDeliveryBinding == null || canonicalize(retained.input.deliveryBinding ?? null) !== canonicalize(expectedDeliveryBinding));
  if (typeof agreementHash !== 'string' || agreementHash === '' || bindingDiffers || explicit.agreementHash !== agreementHash
    || explicit.jobId !== anchor.createBinding(projection).jobId || (!laneScoped && explicit.jobId !== artifact.jobId)
    || explicit.operationId !== scope.operationId || explicit.lane !== scope.lane || explicit.hash !== scope.hash) {
    refuse('explicit_resume_mismatch', 'the explicit resume names another retained CREATE than the one this seller holds; nothing was sent');
  }
}

// The retained signed CREATE must be one recorded approval's (a hash-checked wallet request of exactly its CREATE, coordinates and
// fees); identical lines count once, and none, different ones or an unreadable ledger refuse approval_bytes_mismatch. Resolves that request.
async function assertApprovedCreate(anchor, retained, projection) {
  const mismatch = (message, cause) => refuse('approval_bytes_mismatch', `${message}; nothing was sent`, {}, cause);
  if (typeof anchor.approvedCreateRequests !== 'function') mismatch('this seller has no record of approved CREATE requests');
  let approved;
  try { approved = await anchor.approvedCreateRequests(); } catch (cause) { mismatch('the recorded approvals cannot be read', cause); }
  const matches = approved.filter(({ request }) => approvedRequestMatches(anchor, request, retained, projection));
  if (matches.length === 0) mismatch('no recorded approval is of exactly this signed CREATE and its fees');
  if (new Set(matches.map(({ approvalHash }) => approvalHash)).size !== 1) mismatch('the recorded approvals of this signed CREATE differ');
  return matches[0].request;
}

function approvedRequestMatches(anchor, request, retained, projection) {
  const { content } = projection, create = content.data[1], metadata = create.metadata ?? {}, c = request.content;
  // A Listing belongs to no job: its request names `listing:<listingId>` as the publication does.
  const jobId = anchor.createBinding(projection).jobId ?? `listing:${retained.input.artifact.listingId}`;
  return request.method === 'sendTransaction' && c.artifactKind === retained.input.artifactKind && c.jobId === jobId
      && c.logicalAddress === retained.input.logicalAddress && c.owner === anchor.claim && c.wallet === anchor.owner && c.programName === create.programName
      && c.contentHash === metadata.contentHash && c.envelopeHash === metadata.envelopeHash && c.exactStorageBytes === JSON.stringify(create.data)
      && canonicalize(c.deliveryBinding ?? null) === canonicalize(metadata.deliveryBinding ?? null) && signedContentDebitOs(content, request) !== null;
}

/** Proves an approval's retained CREATE included, without sending or trusting a saved success. Unreadable evidence rejects. */
export async function retainedApprovalIncluded(anchor, request) {
  const { logicalAddress, artifactKind } = request.content;
  if (!anchor.kinds.has(artifactKind)) return false;
  const retained = await anchor.journal.get(anchor.keyFor(logicalAddress));
  if (retained?.input?.logicalAddress !== logicalAddress || retained.input.writer !== anchor.claim || retained.input.artifactKind !== artifactKind) return false;
  const hash = await anchor.retainedHash(retained.input, retained), projection = hash ? await anchor.publicProjection(hash) : null;
  if (!projection || !anchor.projectionAuthentic(projection, { transactionRef: { value: hash } })
    || !approvedRequestMatches(anchor, request, retained, projection)) return false;
  return includedProof({ writeProof: await anchor.observeSource(hash, projection) }, hash) !== undefined;
}

/** The anchor's passive `withheldCreates({ jobId })`, over resumeRetainedCreate's parts: the job's unverified retained CREATEs (by their
 * signed binding) with one authenticated projection and a 'never-transmitted' history, each frozen `{ logicalAddress, artifactKind,
 * operationId, lane, hash }`. No lock, no write; rejects with the journal's or the eligibility read's own error. */
export async function withheldCreatesOf(anchor, { jobId }) {
  const found = [];
  for (const [key, row] of await anchor.journal.entries()) {
    if (!key.startsWith('demo/artifact/') || row?.stage === 'verified' || anchor.createBinding(row?.transaction).jobId !== jobId || typeof row.input?.logicalAddress !== 'string') continue;
    const hash = await anchor.retainedHash(row.input, row), projection = hash ? await anchor.publicProjection(hash) : null;
    if (!projection || !anchor.projectionAuthentic(projection, { transactionRef: { value: hash } })) continue;
    const scope = { operationId: key, lane: nativeWalletLaneKey(anchor.pins, anchor.owner), hash };
    if ((await anchor.withheldReopen.eligibility(scope)).status === 'never-transmitted') found.push(Object.freeze({ logicalAddress: row.input.logicalAddress, artifactKind: row.input.artifactKind, ...scope }));
  }
  return found;
}

// The retained row a resume may send, read as the anchor's retained read reads it; a row that is absent, out of scope, kept
// under the other Vet mode, proven unsigned, denied, closing or already verified is refused, and nothing is written.
async function resumableRow(anchor, logicalAddress, artifactKind) {
  const retained = await anchor.journal.get(anchor.keyFor(logicalAddress));
  if (!retained) refuse('not_resumable', 'no seller-owned demo CREATE intent');
  if (retained.input?.artifactKind !== artifactKind || retained.input?.writer !== anchor.claim || retained.input?.logicalAddress !== logicalAddress) refuse('rejected', 'retained demo CREATE scope differs');
  anchor.authorizeRetained(retained);
  if (!anchor.retainedValidInVetMode(retained)) refuse('rejected', 'retained demo CREATE is not valid in this anchor\'s Vet mode');
  if (await anchor.signedNothing(logicalAddress, retained) || ['closing', 'denied', 'unsigned'].includes(retained.stage)) refuse('not_resumable', 'the retained CREATE signed nothing or was refused before signing');
  if (retained.stage === 'verified') refuse('not_resumable', 'the retained CREATE is already verified; nothing was sent', { reason: 'already-verified' });
  return retained;
}
