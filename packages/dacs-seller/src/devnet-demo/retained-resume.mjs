// The wallet reopens an unsent CREATE under its recorded scope and a current approval.
import { continuationProjection, reserveConfirmation } from './job-create-continuation.mjs';
import { canonicalize } from '@kynesyslabs/dacs';
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { signatureDomainFromSavedRecord } from '../dacs/signature-domain.mjs';
import { isResumeAction, resumeRouteKinds } from '../dacs/explicit-resume.mjs';
import { provenUnsignedAbsence } from '../dacs/native-dem-delivery-consumer.mjs';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';
import { markClosedCommitment } from './commitment-close.mjs';
import { commitmentWindow } from './commitment-window.mjs';
import { announceWalletAsk, recordWalletAsk } from './wallet-asks.mjs';
import { runAheadOperation } from './create-operation.mjs';
import { OPERATOR_CLOSING, signedContentDebitOs } from './operator-approval.mjs';
import { NEVER_ASKED, operationOf } from './retained-create-recovery.mjs';
import { endedVetWrite, onlyVetIntent } from './unsigned-vet.mjs';
import { retiredVet } from './wallet-lane-hold.mjs';
import { classifyStorageWriteSubmission } from './storage-write-recovery.mjs';

/**
 * The value only the Listing publication resume passes as `explicit` to the anchor's `resumeRetained`. It grants nothing
 * without the composed anchor, whose resume still checks the retained row, its history and the caller's authorization.
 */
export const LISTING_RESUME_ACTION = Object.freeze({});

const refusal = (code, message, fields = {}, cause = undefined) => Object.assign(new Error(message, cause === undefined ? undefined : { cause }), { code, ...fields });
const refuse = (...args) => { throw refusal(...args); };
// The refusals for a source that could not be read, as against one that read differently. The recheck after the answer keeps these as
// they are, with their cause, where it turns a difference into approval_request_changed.
const unreadSources = new WeakSet();
// The errors thrown by the checks of who may act on the job (the caller's current authorization and the anchor's buyer admission):
// they withdraw authorization by throwing, and the recheck after the answer turns that into approval_request_changed like any
// other withdrawal.
const authorizationErrors = new WeakSet();
function authorizing(check) {
  try { return check(); } catch (error) { if (error !== null && typeof error === 'object') authorizationErrors.add(error); throw error; }
}
const refuseUnread = (...args) => { const error = refusal(...args); unreadSources.add(error); throw error; };
// The kinds whose Agreement scope is not a field of the artifact: the caller's lane passes the hash it holds as `expectedAgreementHash`.
const LANE_SCOPED_KINDS = new Set(['Deliverable', 'SettlementEvidence', 'CompositeVerificationRecord']);
// The errors a resume raised before it asked the wallet to register its reopen: nothing was registered or sent for them.
const beforeRegister = new WeakSet();
// The resumes running in this process, each by its wallet's approval queue and its operation: a second resume of one operation
// refuses while the first runs, so one resume at a time can ask, recheck and send. The seller's state lock keeps a second
// host off the same data directory.
const resumesInFlight = new Set();

/** True when `error` left `resumeRetained` before the wallet's reopen was registered, so nothing was sent; else false. */
export const refusedBeforeRegister = (error) => beforeRegister.has(error);

/**
 * The anchor's `resumeRetained({ logicalAddress, artifactKind, explicit, currentAuthorization, expectedAgreementHash,
 * expectedDeliveryBinding, awaitInclusion, authorize })`, over `anchor`, the artifact anchor's own parts: `journal`,
 * `keyFor`, `claim`, `owner`, `pins`, `kinds`, `signRpc`, `underPublicationLocks`, `authorizeRetained`, `retainedValidInVetMode`,
 * `signedNothing`, `snapshot`, `retainedHash`, `publicProjection`, `projectionAuthentic`, `createBinding`, `qualify`, `withheldReopen`,
 * `runCreate`, `observe`, `lateWriteWatch`, `now`, `approvedCreateRequests`, `approveRecorded`, `releaseRecordedUnsent`, `resumeGateKey`
 * and `approvalQueue`.
 * A Listing needs its explicit command. A job needs a verified action for its route and job or the anchor's
 * authenticated continuation. Only the action or the matching paid recovery can resume a suspended job.
 * While one resume of an operation runs in this process, another of the same operation refuses `resume_in_progress` before it
 * reads, asks or releases anything. A resume runs in three steps:
 * 1. Under the approval queue and the publication locks it requires the retained row (in scope, signed, not denied, closing or
 *    verified), its unique authenticated signed CREATE bound to the row's input, a qualified node, a history the client classifies
 *    'never-transmitted' and `currentAuthorization()` answering true. The operation history can supply the signed bytes
 *    before the wallet has a public projection. An intent alone, a closing line or a proof of non-execution cannot reopen.
 *    A continuation reserves its next confirmation time here. An asked sign line keeps its number and debit.
 * 2. With no lock held, it asks for a new approval of that request as an ahead ask of the operation, so the operator may take
 *    minutes while other writes go on. An ask that ends undecided refuses `approval_ask_expired` (it expired) or `operation_closed`
 *    (the seller stopped, or the operation closed, as when `currentAuthorization()` stops answering true while it waits).
 * 3. Under the locks again it repeats every step-1 check and requires the hold to be current and for exactly the recorded request.
 *    A refusal, an authorization check that throws or a difference from what step 1 read refuses `approval_request_changed`; an approval ledger, a node qualification or a
 *    dispatch history that cannot be read keeps its own refusal and cause. Then, in one runCreate pass ('job-resume'), the wallet's reopen sends
 *    the identical retained transaction once.
 * An action must also name that CREATE's job, Agreement, operation id, lane and hash, be the job's only such CREATE of its route, and
 * match one recorded approval. A current decision covers exactly those bytes. Policy counts a held reservation once.
 * An ordinary continuation has no suspension authority. A verified action carries its request hash, and a Listing command
 * or paid recovery carries the retained hash. A suspension clears on an accepted submission for that hash.
 * A reservation for bytes given to the node stays open until inclusion or proof of non-execution.
 * A commitment's Agreement is its record's own field; a Deliverable's, delivery SettlementEvidence's or Vet's is the caller's required
 * `expectedAgreementHash`, and a Deliverable's retained delivery binding must also equal the caller's `expectedDeliveryBinding`.
 * With `awaitInclusion` and `authorize`, the readback waits for the sent CREATE as publish's late-write wait does, from now.
 * Resolves what the passive readback (`observe`) resolves. Every refusal before the pass is thrown with its `code`
 * (kit_operation_guard_off, invalid, not-authorized, explicit_resume_mismatch, resume_in_progress, not_resumable, rejected, indeterminate, approval_bytes_mismatch, approval_required (no new approval was given),
 * approval_ask_expired, operation_closed, approval_request_changed, agreement_deadline_passed, deployment_unqualified, resume_not_eligible with `eligibility`) and sends nothing (approval decisions and recovered completions may be recorded in the approval ledger); the eligibility read's own rejection, the lock's, the pass's and
 * the reopen's errors pass through unchanged.
 */
export async function resumeRetainedCreate(anchor, request = {}) {
  let registering = false;
  try { return await resumeOnce(anchor, request, () => { registering = true; }); } catch (error) {
    if (!registering && error !== null && typeof error === 'object') beforeRegister.add(error);
    throw error;
  }
}

async function resumeOnce(anchor, request, registers) {
  const { logicalAddress, artifactKind, explicit, currentAuthorization } = request;
  assertKitOperationAdmitted('resumeRetained');
  if (!anchor.kinds.has(artifactKind) || typeof currentAuthorization !== 'function' || !anchor.signRpc) refuse('invalid', 'a resume needs a published kind, the caller\'s current-authorization check and an RPC signer; nothing was read or sent');
  const action = isResumeAction(explicit);
  if (!anchor.continuation && !action && (explicit !== LISTING_RESUME_ACTION || artifactKind !== 'Listing')) refuse('not-authorized', 'only an explicit resume may send a retained CREATE again; nothing was read or sent');
  if (action && (!resumeRouteKinds(explicit.path).includes(artifactKind) || String(logicalAddress).split(':')[2] !== explicit.jobId)) refuse('explicit_resume_mismatch', 'the explicit resume names another route or job; nothing was read or sent');
  const gate = JSON.stringify([anchor.resumeGateKey, anchor.keyFor(logicalAddress)]);
  if (resumesInFlight.has(gate)) refuse('resume_in_progress', 'another resume of this retained CREATE is running; nothing was asked or sent');
  resumesInFlight.add(gate);
  try {
    const locked = (work) => anchor.approvalQueue(() => anchor.underPublicationLocks(logicalAddress, work));
    const admitted = await locked(async () => {
      const state = await admittedState(anchor, request, action);
      if (typeof anchor.approveRecorded !== 'function') refuse('approval_required', 'this seller cannot ask for a new approval; nothing was sent');
      // Reserve a due attempt before asking. Only an unused sign line can be released here.
      await reserveConfirmation(anchor, state);
      await anchor.releaseRecordedUnsent?.(state.recorded);
      return state;
    });
    const window = admitted.window;
    window?.check();
    const authorized = window ? () => window.check() && currentAuthorization() : currentAuthorization;
    const hold = await approveRecordedAhead(anchor, admitted, authorized);
    let passStarted = false;
    try {
      return await locked(async () => {
        await assertUnchanged(anchor, request, action, admitted, hold);
        passStarted = true;
        return await sendRetained(anchor, { ...request, currentAuthorization: authorized }, action, admitted, hold, registers);
      });
    } finally { if (!passStarted) await hold.release(); }
  } finally { resumesInFlight.delete(gate); }
}

// Every check the resume makes on the state it reads, under the publication locks: the retained row, its authenticated signed
// CREATE, the explicit action's scope, the recorded approval, the node's qualification, the dispatch history, other withheld
// CREATEs of the job and the caller's current authorization. Resolves what those checks read.
async function admittedState(anchor, { logicalAddress, artifactKind, explicit, currentAuthorization, expectedAgreementHash, expectedDeliveryBinding }, action) {
  const retained = await resumableRow(anchor, logicalAddress, artifactKind);
  const operation = { operationId: operationOf(anchor.keyFor(logicalAddress), retained.supersedes).operationId, lane: nativeWalletLaneKey(anchor.pins, anchor.owner) };
  const continued = anchor.continuation ? await continuationProjection(anchor, retained) : null;
  const savedHash = continued?.hash ?? await anchor.retainedHash(retained.input, retained);
  const local = action && savedHash === undefined ? await continuationProjection(anchor, retained) : null;
  const hash = local?.hash ?? savedHash, projection = continued ?? local ?? (hash ? await anchor.publicProjection(hash) : null);
  if (hash === undefined) refuse('not_resumable', 'the wallet kept no signed bytes of the retained CREATE; nothing was sent');
  if (!projection || (!continued && !anchor.projectionAuthentic(projection, { transactionRef: { value: hash } }))) refuse('indeterminate', 'the retained CREATE has no unique authenticated signed projection; nothing was sent');
  if (projection.content.from !== anchor.owner || canonicalize(anchor.createBinding(projection)) !== canonicalize(anchor.createBinding(retained.transaction))
    || canonicalize(projection.content.data?.[1]?.data) !== canonicalize(retained.input.artifact)) refuse('invalid', 'the retained signed CREATE differs from its intent; nothing was sent');
  if (retained.signedTransaction && JSON.stringify(retained.signedTransaction) !== JSON.stringify(projection)) {
    refuse('not_resumable', 'the saved signed CREATE differs from the wallet bytes');
  }
  const scope = { ...operation, hash };
  if (action) assertRetainedScope(anchor, explicit, scope, retained, projection, { expectedAgreementHash, expectedDeliveryBinding });
  const window = artifactKind === 'FinalityCommitmentRecord' ? commitmentWindow(anchor.journal, retained.input.artifact) : null;
  if (retained.commitmentClose) refuse('agreement_deadline_passed', 'the commitment is closed to transmission');
  if (window && window.remaining() <= 0) {
    await markClosedCommitment(anchor.journal, anchor.keyFor(logicalAddress));
    refuse('agreement_deadline_passed', 'the commitment is closed to transmission');
  }
  const { request: recorded, approvalHash } = await assertApprovedCreate(anchor, retained, projection);
  await anchor.reconcileApprovals?.(scope.operationId);
  // Read again, as the reconciliation may have ended the approval just now.
  assertMayRun(await approvalsOf(anchor, retained, projection), projection);
  let generation;
  try { generation = await anchor.qualify({ phase: 'recovery' }); } catch (cause) { (QUALIFICATION_READ_FAILURES.has(cause?.details) ? refuseUnread : refuse)('deployment_unqualified', 'the node is not qualified for this resume; nothing was sent', {}, cause); }
  const { status, cause } = await anchor.withheldReopen.eligibility(scope);
  if (status !== 'never-transmitted') (status === 'unavailable' && cause !== undefined ? refuseUnread : refuse)('resume_not_eligible', `the retained CREATE is not proven withheld (${status}); nothing was sent`, { eligibility: status }, cause);
  const another = (other) => other.operationId !== scope.operationId && resumeRouteKinds(explicit.path).includes(other.artifactKind);
  if (action && (await withheldCreatesOf(anchor, { jobId: explicit.jobId })).some(another)) refuse('indeterminate', 'another withheld CREATE of this job and route is retained; nothing was sent');
  if (authorizing(currentAuthorization) !== true) refuse('not-authorized', 'the caller withdrew this resume; nothing was sent', { reason: 'authorization-withdrawn' });
  window?.check();
  return { retained, scope, projection, recorded, approvalHash, generation, window };
}

// The new approval of the recorded request, asked with no lock held, as an ahead ask of the resumed operation. Resolves its
// hold; an ask that ended undecided refuses approval_ask_expired or operation_closed, and any other answer approval_required.
// The ask ends with the caller's authorization. In a payment claim it waits for no turn: only this order can send these bytes.
async function approveRecordedAhead(anchor, { scope, recorded, window }, currentAuthorization) {
  const { approval, answer } = await runAheadOperation({ operationId: scope.operationId, operationClass: 'job-resume', currentAuthorization, askWindowMs: window?.remaining ?? (() => Infinity) },
    () => anchor.approveRecorded(recorded, { preReleased: true }));
  if (approval) return approval;
  const ended = answer?.error?.code === OPERATOR_CLOSING ? ASK_ENDINGS[answer.error.detail] : undefined;
  if (ended) refuse(ended, 'the operator\'s answer was not given before the ask ended; nothing was sent', {}, answer.error);
  refuse('approval_required', 'the retained CREATE was given no new approval; nothing was sent', {}, answer?.error);
}

// After the answer, under the locks again: the hold must still be current and for exactly the recorded request, and every check
// must pass on state equal to what phase 1 admitted. A refusal or a difference is approval_request_changed; a source that could
// not be read keeps its own refusal.
async function assertUnchanged(anchor, request, action, admitted, hold) {
  if (hold.revision() === null || hold.requestText !== JSON.stringify(admitted.recorded)) changed();
  let current;
  try { current = await admittedState(anchor, request, action); } catch (error) {
    if (error === null || typeof error !== 'object' || unreadSources.has(error)) throw error;
    if (authorizationErrors.has(error) || GUARD_REFUSALS.has(error.code)) changed(error);
    throw error;
  }
  const compared = (state) => canonicalize({ row: ['stage', 'input', 'transaction', 'inputHash', 'confirmationTries'].map((name) => state.retained[name] ?? null),
    scope: state.scope, projection: state.projection, recorded: state.recorded, approvalHash: state.approvalHash, generation: state.generation ?? null });
  if (compared(current) !== compared(admitted)) changed();
}

const changed = (cause) => refuse('approval_request_changed', 'the retained CREATE, its approval or its checks changed while the operator answered; nothing was sent', {}, cause);
// The refusals admittedState throws for the state it reads, one for a retained session that is no longer the verified one included.
const GUARD_REFUSALS = new Set(['not_resumable', 'rejected', 'invalid', 'indeterminate', 'explicit_resume_mismatch', 'approval_bytes_mismatch', 'deployment_unqualified', 'resume_not_eligible', 'not-authorized', 'seller_state_unverified']);
// Qualification refusals for an evidence read that did not answer: the node's state is unknown, not changed.
const QUALIFICATION_READ_FAILURES = new Set(['node_build_unavailable', 'node_build_timeout']);
// The refusal for each detail of an ask that ended undecided.
const ASK_ENDINGS = Object.freeze({ approval_ask_expired: 'approval_ask_expired', stopped: 'operation_closed', operation_closed: 'operation_closed' });

// The one bounded pass that reopens the retained CREATE on the hold, and the readback after it.
async function sendRetained(anchor, { explicit, currentAuthorization, awaitInclusion = false, authorize }, action, { retained, scope, projection, recorded }, hold, registers) {
  let reopened, attempted = false;
  try {
    // A continuation without paid recovery authority must pass the ordinary suspension check.
    const resume = anchor.continuation && !anchor.continuation.paidResume ? null : { operationId: scope.operationId, ...(action ? { requestHash: explicit.requestHash } : { retainedHash: scope.hash }), acknowledged: reopenAccepted(scope.hash) };
    const paid = action || anchor.continuation ? { debitOs: signedContentDebitOs(projection.content, recorded) } : {};
    reopened = await anchor.runCreate({ ...operationOf(anchor.keyFor(retained.input.logicalAddress), retained.supersedes), lane: anchor.lane, operationClass: 'job-resume', currentAuthorization, approvalRef: hold, resume, ...paid }, ({ guardedSigner }) => {
      if (anchor.continuation || action) recordWalletAsk(recorded, { nonce: projection.content.nonce, referenceBlock: projection.content.reference_block });
      attempted = true;
      registers();
      const capability = anchor.withheldReopen.register({ ...scope, operationClass: anchor.continuation ? 'job-create' : 'job-resume', currentAuthorization });
      return anchor.withheldReopen.reopen({ capability, signRpc: guardedSigner(anchor.signRpc) });
    });
    await hold.finish({ data: { writeProof: includedProof(reopened, scope.hash) } });
  } finally {
    if (attempted && (anchor.continuation || action)) {
      await hold.finish();
      announceWalletAsk(recorded);
    } else await (attempted ? releaseIfUnsent(anchor, hold, scope) : hold.release());
  }
  if (anchor.continuation && reopenAccepted(scope.hash)(reopened)) {
    retained = { ...retained, stage: 'issued', hash: scope.hash, issuedAt: anchor.now() };
    await anchor.journal.put(anchor.keyFor(retained.input.logicalAddress), retained);
  }
  const watch = awaitInclusion && typeof authorize === 'function' ? { watch: anchor.lateWriteWatch(anchor.now(), authorize) } : {};
  return anchor.observe(structuredClone(retained.input), { ...retained, hash: scope.hash }, reopened?.writeProof, { fresh: true, ...watch });
}

// The reopen's proof when its transport proved inclusion of exactly this CREATE, else undefined: the pass that sent then spends its
// hold, and any other outcome leaves it held.
function includedProof(reopened, hash) {
  const proof = reopened?.writeProof;
  return proof?.disposition === 'included' && proof.receipt?.hash === hash ? proof : undefined;
}

// A Listing command releases its unused hold only on a complete unsent history.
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
// fees); identical lines count once, and none, different ones or an unreadable ledger refuse approval_bytes_mismatch. Resolves
// { request, approvalHash } of that approval.
export async function assertApprovedCreate(anchor, retained, projection) {
  const matches = await approvalsOf(anchor, retained, projection);
  if (matches.length === 0) approvalMismatch('no recorded approval is of exactly this signed CREATE and its fees');
  if (new Set(matches.map(({ approvalHash }) => approvalHash)).size !== 1) approvalMismatch('the recorded approvals of this signed CREATE differ');
  return { request: matches[0].request, approvalHash: matches[0].approvalHash,
    ...(matches.some((approval) => approval.confirmed) ? { confirmed: true } : {}),
    ...(matches.some((approval) => neverRunsFor(approval, projection)) ? { neverRuns: true } : {}) };
}

const approvalMismatch = (message) => refuse('approval_bytes_mismatch', `${message}; nothing was sent`);

// The recorded approvals of exactly this signed CREATE.
export async function approvalsOf(anchor, retained, projection) {
  if (typeof anchor.approvedCreateRequests !== 'function') approvalMismatch('this seller has no record of approved CREATE requests');
  let approved;
  try { approved = await anchor.approvedCreateRequests(); } catch (cause) { refuseUnread('approval_bytes_mismatch', 'the recorded approvals cannot be read; nothing was sent', {}, cause); }
  return approved.filter(({ request }) => approvedRequestMatches(anchor, request, retained, projection))
    .map(line => line.neverRuns && !neverRunsFor(line, projection) ? { ...line, neverRuns: false } : line);
}

// Whether an approval's neverRuns proof applies to the signed CREATE `projection`: a proof that names a reference block
// covers only a signature made at that block; one without a block covers every matching signature.
const neverRunsFor = (approval, projection) => approval.neverRuns === true
  && (approval.referenceBlock == null || approval.referenceBlock === projection.content?.reference_block);

// The ledger line that ends an approval as never executed frees its account number and refuses that signature here, in every process
// that opens the directory. A replacement can sign again with the same account number and timestamp, so a mark carrying a reference
// block refuses only a signature made at that block; a mark without one refuses every matching signature.
function assertMayRun(approvals, projection) {
  if (approvals.some(({ closing }) => closing)) refuse('not_resumable', 'the approval has a closing block and awaits chain proof');
  if (approvals.some((approval) => neverRunsFor(approval, projection))) refuse('not_resumable', 'the chain proved that the retained CREATE can never run, and its account number is free; nothing was sent', { reason: 'never-executed' });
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

/** The anchor's passive `withheldCreates({ jobId })`, over resumeRetainedCreate's parts: the job's open, unverified retained CREATEs (by their
 * signed binding) with one authenticated projection and a 'never-transmitted' history, each frozen `{ logicalAddress, artifactKind,
 * operationId, lane, hash }`. With `history: 'earlier-possible'` it lists the ones that may have left instead. A Vet whose end is saved is in
 * neither list. No lock, no write; rejects with the journal's or the eligibility read's own error. */
export async function withheldCreatesOf(anchor, { jobId, history = 'never-transmitted' }) {
  const found = [];
  for (const [key, row] of await anchor.journal.entries()) {
    if (!key.startsWith('demo/artifact/') || row?.stage === 'verified' || row?.commitmentClose || retiredVet(row) || anchor.createBinding(row?.transaction).jobId !== jobId || typeof row.input?.logicalAddress !== 'string') continue;
    const retained = await anchor.retainedHash(row.input, row);
    const local = retained === undefined ? await continuationProjection(anchor, row) : null;
    const hash = local?.hash ?? retained, projection = local ?? (hash ? await anchor.publicProjection(hash) : null);
    if (!projection || !anchor.projectionAuthentic(projection, { transactionRef: { value: hash } })) continue;
    const scope = { operationId: operationOf(key, row.supersedes).operationId, lane: nativeWalletLaneKey(anchor.pins, anchor.owner), hash };
    if ((await anchor.withheldReopen.eligibility(scope)).status === history) found.push(Object.freeze({ logicalAddress: row.input.logicalAddress, artifactKind: row.input.artifactKind, ...scope }));
  }
  return found;
}

// Whether the key may have been asked for a write to `logicalAddress`, kept in the row `retained` (null without one). An approval in the ledger
// that names the address, or names none that can be read, may be of that write. Without a row, any decision or dispatch record that names the
// address shows that its row is gone. For a retained commitment the ledger must name the address, even when the
// publication row says the attempt ended unsigned. Other orders' decisions say nothing about this one.
function mayHaveBeenAsked(decisions, { sourceRows, walletRows }, operationId, logicalAddress, retained) {
  const commitment = retained?.input?.artifactKind === 'FinalityCommitmentRecord';
  if (commitment && !decisions?.some(({ request }) => request?.content?.logicalAddress === logicalAddress)) {
    process.stderr.write('Seller commitment held until the approval ledger records a decision for this order.\n');
    return true;
  }
  if (decisions === null) return sourceRows.length + walletRows.length > 0;
  if (!retained && sourceRows.some(([, record]) => record?.operationId === operationId)) return true;
  return decisions.some(({ request, approved = true, pending }) => {
    const named = request?.content?.logicalAddress;
    return named === logicalAddress ? approved || pending || !retained : approved && typeof named !== 'string';
  });
}

/**
 * The anchor's `unsignedProof({ logicalAddress, artifactKind })`, over resumeRetainedCreate's parts and the journals' `snapshot`: the seller's
 * own reading of its journals and its approval ledger, for ending an order whose admission names no buyer. Resolves with the proven absence
 * (`isProvenUnsignedAbsence`) when nothing was signed or saved for the address, and with null for every other address, telling nothing of what
 * is kept there. Proven is an address whose journals and wallet history name no signed CREATE, that has no row or only its first intent, and
 * that the key was not asked for. A failed start can also prove a closed Vet decision. It takes the address's lock, reads no node, writes and sends
 * nothing, and asks no buyer access, so nothing it answers may go to a buyer. Rejects when a journal or the ledger cannot be read, or the wallet's history has a gap.
 * `authorize(artifactKind, jobId)`, when given, is asked before the lock and again under it and throws for a job this proof may not answer.
 * Only its answer `true` says that the job's start failed.
 */
export async function unsignedProofOf(anchor, { logicalAddress, artifactKind }, authorize = () => false) {
  const key = anchor.keyFor(logicalAddress), jobId = logicalAddress.split(':')[2];
  authorize(artifactKind, jobId);
  return anchor.journal.withWalletLock(key, async () => {
    const retained = await anchor.journal.get(key);
    const failedStart = authorize(artifactKind, jobId);
    const firstIntentAtMost = !retained || (retained.input?.artifactKind === artifactKind && retained.input.writer === anchor.claim
      && retained.input.logicalAddress === logicalAddress && retained.supersedes === undefined && anchor.retainedValidInVetMode(retained));
    const vet = artifactKind === 'CompositeVerificationRecord';
    const denied = vet && retained?.stage === 'denied';
    // A nonce change can follow approval even when the saved stage is unsigned.
    const needsVetEnd = denied || (vet && retained?.stage === 'unsigned' && retained.error === 'nonce-lane-changed');
    if (!firstIntentAtMost) return null;
    const decisions = await anchor.approvedCreateRequests?.({ writesTo: logicalAddress, asked: needsVetEnd || retained?.stage === 'intent' || retained?.input?.artifactKind === 'FinalityCommitmentRecord' }) ?? null;
    const state = await anchor.snapshot();
    if (vet && !onlyVetIntent(state, key, logicalAddress, retained)) return null;
    // A final refusal must have reached the denied save. A denial cannot explain an approval.
    if (vet && decisions?.some(line => line.request?.content?.logicalAddress === logicalAddress
      && (denied ? line.approved : line.vetEnd === 'refused'))) return null;
    if (needsVetEnd || mayHaveBeenAsked(decisions, state, key, logicalAddress, retained)) {
      if (!retained || !vet || failedStart !== true) return null;
      signatureDomainFromSavedRecord(retained.signatureDomain);
      if (state.classify(logicalAddress, retained, { reaskDenied: true }) !== 'unsigned'
        || await anchor.hasOperationHistory(key)
        || !endedVetWrite(decisions, retained, key, anchor.owner, canonicalize)) return null;
    }
    if (!denied && !await anchor.signedNothing(logicalAddress, retained, async () => NEVER_ASKED)) return null;
    return provenUnsignedAbsence('nothing was signed for this address');
  });
}

// The retained row a resume may send, read as the anchor's retained read reads it; a row that is absent, out of scope, kept
// under the other Vet mode, proven unsigned, denied, closing or already verified is refused, and nothing is written.
async function resumableRow(anchor, logicalAddress, artifactKind) {
  const retained = await anchor.journal.get(anchor.keyFor(logicalAddress));
  if (!retained) refuse('not_resumable', 'no seller-owned demo CREATE intent');
  if (retained.input?.artifactKind !== artifactKind || retained.input?.writer !== anchor.claim || retained.input?.logicalAddress !== logicalAddress) refuse('rejected', 'retained demo CREATE scope differs');
  authorizing(() => anchor.authorizeRetained(retained));
  if (!anchor.retainedValidInVetMode(retained)) refuse('rejected', 'retained demo CREATE is not valid in this anchor\'s Vet mode');
  if (!anchor.continuation && (await anchor.signedNothing(logicalAddress, retained) || ['closing', 'denied'].includes(retained.stage) || (retained.stage === 'unsigned' && artifactKind === 'Listing'))) refuse('not_resumable', 'the retained CREATE signed nothing or was refused before signing');
  if (retained.stage === 'verified') refuse('not_resumable', 'the retained CREATE is already verified; nothing was sent', { reason: 'already-verified' });
  return retained;
}
