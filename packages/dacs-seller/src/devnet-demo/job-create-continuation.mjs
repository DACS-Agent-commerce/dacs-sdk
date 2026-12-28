// A job read can identify a continuation. Only the publisher or the job holding its current authority can run it.
// The object identity stays local, including across the two bounded read adapters.
import { AsyncLocalStorage } from 'node:async_hooks';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { classifyDispatchHistory, createEffectHistoryReader, nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { confirmationTiming } from '../dacs/confirmation-wait.mjs';
import { deliverySweep } from './delivery-sweep.mjs';
import { executionWindow } from './write-exclusion.mjs';
import { rpcEnvelope } from '@kynesyslabs/dacs/substrate';
import { activeRig } from '@kynesyslabs/dacs/rig';
import { boundedResolutionValue, resolveWithDeadline } from '../util/bounded-resolution.mjs';
import { markClosedCommitment } from './commitment-close.mjs';
import { commitmentWindow } from './commitment-window.mjs';
import { unsentUntilBlock } from './kept-unsent-number.mjs';
import { MAX_LISTING_CREATES, operationOf, signedHashOf } from './retained-create-recovery.mjs';
import { judgeSigned, SIGNED } from './signed-judge.mjs';
import { signedContentDebitOs } from './operator-approval.mjs';

const continuations = new WeakMap();
// Passive checks may route a closing operation to its publisher. It has no grant to reopen.
const proofReads = new WeakSet();
const paid = new AsyncLocalStorage();
const paidKinds = new Set(['Deliverable', 'SettlementEvidence']);
const jobKinds = new Set([...paidKinds, 'FinalityCommitmentRecord', 'CompositeVerificationRecord']);
const statusKinds = new Set([...jobKinds, 'Listing']);
const missingReference = 'No signed reference block. Operator review required.';
const held = (reason) => ({ status: 'indeterminate', reason, noResend: true });
const refused = (reason) => { throw Object.assign(new Error(reason), { code: 'indeterminate' }); };

/** A verified late claim or the seller's own recovery may continue a stopped write of this paid job. */
export const continuingPayment = (jobId, work) => paid.run(jobId, work);
export const canContinueCreate = (answer) => continuations.has(answer) || proofReads.has(answer);

// Only an eligible first transmission of the exact signed report can enter the payment pass.
export function unsentDeliverableHash(answer, query) {
  const saved = continuations.get(answer);
  if (!saved || saved.restart || saved.withheld || saved.paidResume) return null;
  const { input } = saved.retained;
  if (input.artifactKind !== 'Deliverable' || input.logicalAddress !== query.logicalAddress ||
      input.receiptContentHash !== query.receiptContentHash || input.artifact.jobId !== query.jobId ||
      canonicalize(input.artifact) !== canonicalize(query.report) ||
      canonicalize(input.deliveryBinding ?? null) !== canonicalize(query.deliveryBinding)) return null;
  return saved.scope.hash;
}

export function checkedContinuation(original, copy) {
  if (copy?.status === 'indeterminate') {
    if (proofReads.has(original)) proofReads.add(copy);
    if (continuations.has(original)) continuations.set(copy, continuations.get(original));
  }
  return copy;
}

// Read only the transaction authenticated by the judge for this operation. The wallet checks the entire dispatch
// history, pin and lane again when registering and immediately before dispatch.
async function signedJob(anchor, state, operationId) {
  const lane = nativeWalletLaneKey(anchor.pins, anchor.owner);
  const rows = anchor.historyOf(state);
  const hash = await signedHashOf({ entries: async () => rows }, { pins: anchor.pins, owner: anchor.owner, operationId });
  const records = await createEffectHistoryReader({ entries: async () => state.sourceRows }).readOperation({ operationId, lane });
  const signed = records.find((record) => record.state === 'signed');
  const bytes = Buffer.from(signed.bytes, 'base64').toString('utf8'), projection = JSON.parse(bytes);
  if (JSON.stringify(projection) !== bytes || projection.hash !== hash) refused('the signed CREATE bytes differ from the history');
  return { projection, records, scope: { hash: projection.hash, lane, operationId } };
}

function checkIntent(anchor, retained, projection) {
  const { transaction, input } = retained, { content, hash } = projection;
  if (retained.inputHash !== sha256Hex(canonicalize(input)) || input.writer !== anchor.claim
      || content.nonce !== transaction.content.nonce || content.timestamp !== transaction.content.timestamp
      || canonicalize(content.data) !== canonicalize(transaction.content.data)
      || content.data[1].metadata.logicalAddress !== input.logicalAddress || content.data[1].metadata.artifactKind !== input.artifactKind
      || canonicalize(content.data[1].data) !== canonicalize(input.artifact)
      || canonicalize(content.data[1].metadata.deliveryBinding ?? null) !== canonicalize(input.deliveryBinding ?? null)
      || !anchor.projectionAuthentic(projection, { transactionRef: { value: hash } }, { domain: anchor.domainFromRow(retained, hash) })) {
    refused('the signed job CREATE does not authenticate for its publication');
  }
}

// A proof of non-execution in the approval ledger belongs to exactly one recorded request, including its number,
// timestamp, CREATE bytes and debit. Re-read it at both nonce checks of a replacement.
export async function checkReleasedApproval(anchor, prior) {
  const address = prior.transaction.content.data[1].metadata.logicalAddress;
  const state = await anchor.snapshot();
  if (state.sourceRows.some(([key]) => key === `devnet/native-transfer/${prior.hash}`)) {
    refused('the recorded proof that the original CREATE can never run is unavailable');
  }
  const { projection, records } = await signedJob(anchor, state, anchor.keyFor(address));
  const approvals = await anchor.approvedCreateRequests();
  if (projection.hash !== prior.hash || projection.content.nonce !== prior.transaction.content.nonce || classifyDispatchHistory(records).status !== 'never-transmitted'
      || canonicalize(projection.content.data) !== canonicalize(prior.transaction.content.data)
      || !approvals.some(({ approvalHash, neverRuns, referenceBlock, request }) => neverRuns === true && approvalHash === prior.approvalHash
        && (referenceBlock == null || referenceBlock === projection.content.reference_block)
        && request.content.logicalAddress === address && signedContentDebitOs(projection.content, request) !== null)) {
    refused('the recorded proof that the original CREATE can never run is unavailable');
  }
}

// A missing transport row does not establish that the node still accepts the signed block.
// Use the bound head for admission only. Only a recorded chain proof can release the number.
async function expiredReference(anchor, projection) {
  const window = executionWindow();
  if (window === null) return null;
  const limits = { maxBytes: 4096, timeoutMs: 10_000 };
  const reply = boundedResolutionValue(await resolveWithDeadline((budget) => anchor.readRpc('/', {
    method: 'nodeCall', params: [{ message: 'getLastBlockNumber', data: {} }],
  }, budget), limits), { ...limits, maxValues: 64, maxDepth: 8, maxListEntries: 16 });
  const head = reply?.response, reference = projection.content.reference_block;
  if (!Number.isSafeInteger(reference) || reference < 0) refused(`CREATE ${projection.hash} stays held. ${missingReference}`);
  if (!rpcEnvelope(reply, 200, activeRig() ? (extra) => extra === null || extra === '' : null)
      || !Number.isSafeInteger(head) || head < reference) {
    refused(`the signed reference block of CREATE ${projection.hash} cannot be checked`);
  }
  return head - reference >= window;
}

const atReplacementLimit = prior => Array.isArray(prior?.earlier) && prior.earlier.length + 2 >= MAX_LISTING_CREATES;
const limitReached = () => ({ answer: { status: 'rejected', reason: 'the seller CREATE replacement limit is reached', noResend: true } });

async function transportEnd(anchor, retained, projection) {
  const { hash, content: { nonce } } = projection;
  const waiting = { answer: held(`the signed CREATE ${hash} awaits chain proof of non-execution on a node with a bounded execution window`) };
  if (!Number.isSafeInteger(projection.content.reference_block) || projection.content.reference_block < 0) return { answer: held(`CREATE ${hash} stays held. ${missingReference}`) };
  let proof;
  try { proof = await anchor.observeSource(hash, projection); }
  catch (error) {
    if (error?.code === 'not_issued') return waiting;
    throw error;
  }
  // A replacement ends by the same proof when its row names every CREATE before it: the publisher proves each of them again.
  const prior = retained.supersedes, earlier = prior ? prior.earlier : [];
  if (proof?.disposition !== 'failed' || proof.resolved !== true || proof.hash !== hash || proof.nonce !== nonce
      || proof.neverExecuted !== true || proof.noResend !== true || proof.consumedByHash !== undefined
      || !(await anchor.snapshot()).unused?.has(hash)) return waiting;
  if (!Array.isArray(earlier)) return { answer: held('another replacement requires a complete list of earlier CREATE hashes') };
  if (atReplacementLimit(prior)) return limitReached();
  // Require a readable account before resuming. The publisher checks its next number against this proof.
  await anchor.accountNonce();
  return { released: { hash, transaction: structuredClone(retained.transaction), earlier: prior ? [...earlier, prior.hash] : [] } };
}

// As for storageWriteTries, count attempts after the first and double the ten-minute wait up to one day.
// The signed timestamp is the first attempt's lower bound for journals without an explicit mark.
function nextConfirmation(retained, projection, at) {
  const mark = retained.confirmationTries === undefined ? { count: 0, lastAt: projection.content.timestamp } : retained.confirmationTries;
  if (!Number.isSafeInteger(at) || at < 0) return null;
  if (retained.confirmationTries !== undefined && (!Number.isSafeInteger(mark?.count) || mark.count < 0
      || !Number.isSafeInteger(mark.lastAt) || mark.lastAt < 0 || Object.keys(mark).length !== 2)) {
    return { timing: 'repair', confirmationTries: { count: 0, lastAt: at } };
  }
  const timing = confirmationTiming(mark, at);
  if (!timing) return null;
  const count = timing === 'reset' ? mark.count : Math.min(Number.MAX_SAFE_INTEGER, mark.count + 1);
  return { timing, confirmationTries: { count, lastAt: at } };
}

// A saved interval follows the signed bytes through both an explicit and a paid resume.
export async function reserveConfirmation(anchor, state) {
  const { retained, projection } = state;
  const { logicalAddress, artifactKind } = retained.input;
  if (!anchor.continuation && retained.confirmationTries === undefined && !jobKinds.has(artifactKind)) return;
  const next = nextConfirmation(retained, projection, anchor.now());
  if (!next) refused('the next confirmation is not due');
  if (next.timing === 'due' && anchor.continuation) anchor.journalRoom?.checkPublication({
    operationId: anchor.keyFor(logicalAddress), artifactKind, jobId: anchor.createBinding(projection).jobId });
  const marked = { ...retained, confirmationTries: next.confirmationTries };
  await anchor.journal.put(anchor.keyFor(logicalAddress), marked);
  if (next.timing !== 'due') refused('the next confirmation is not due');
  state.retained = marked;
  if (anchor.continuation) anchor.continuation.retained = marked;
}

export function confirmationDue(retained, at) {
  return retained.confirmationTries === undefined || nextConfirmation(retained, null, at)?.timing === 'due';
}

// Resume the original suspended operation once its end is proven again.
function resumeClosedOperation(anchor, operationId, retainedHash, proof, currentAuthorization) {
  const resume = { operationId, retainedHash, acknowledged: (value) => value === proof };
  return anchor.runCreate({
    operationId, lane: anchor.lane, operationClass: 'job-resume', currentAuthorization, resume, addsNoRow: true,
  }, () => proof);
}

/**
 * When an ordinary claim saved an unsigned replacement row after a stop, a paid continuation of the same job
 * proves the original operation's end again and clears its suspension through the same resume pass.
 */
export async function resumeSupersededOriginal(anchor, retained, currentAuthorization) {
  const { logicalAddress, artifactKind } = retained?.input ?? {};
  if (!retained?.supersedes || !paidKinds.has(artifactKind)) return;
  if (deliverySweep.active()) {
    // The locked number check has just proved every signed predecessor. Only the first owns the publication id.
    const { input, supersedes } = retained;
    deliverySweep.checkPublication(input, supersedes);
    const original = supersedes.earlier[0] ?? supersedes.hash;
    return resumeClosedOperation(anchor, anchor.keyFor(logicalAddress), original, supersedes, currentAuthorization);
  }
  if (!paid.getStore()) return;
  const operationId = anchor.keyFor(logicalAddress), state = await anchor.snapshot();
  const { projection, records } = await signedJob(anchor, state, operationId);
  if (paid.getStore() !== anchor.createBinding(projection).jobId) return;
  const priorHash = retained.supersedes.hash;
  if (projection.hash !== priorHash || projection.content.nonce !== retained.supersedes.transaction?.content?.nonce
      || classifyDispatchHistory(records).status !== 'never-transmitted') return;
  const { input } = retained, { content } = projection;
  if (input.writer !== anchor.claim || retained.inputHash !== sha256Hex(canonicalize(input))
      || content.data[1].metadata.logicalAddress !== input.logicalAddress || content.data[1].metadata.artifactKind !== input.artifactKind
      || canonicalize(content.data[1].data) !== canonicalize(input.artifact)
      || canonicalize(content.data[1].metadata.deliveryBinding ?? null) !== canonicalize(input.deliveryBinding ?? null)
      || !anchor.projectionAuthentic(projection, { transactionRef: { value: priorHash } }, { domain: anchor.domainFromRow(retained, priorHash) })) {
    refused('the signed job CREATE does not authenticate for its publication');
  }
  let proof;
  if (retained.supersedes.approvalHash !== undefined && !state.sourceRows.some(([key]) => key === `devnet/native-transfer/${priorHash}`)) {
    await checkReleasedApproval(anchor, retained.supersedes);
    proof = retained.supersedes;
  } else {
    const end = await transportEnd(anchor, { ...retained, supersedes: undefined }, projection);
    if (end.released?.hash !== priorHash) return;
    proof = end.released;
  }
  await resumeClosedOperation(anchor, operationId, priorHash, proof, currentAuthorization);
}

// A passive read returns the held result. A publisher checks the same history under the publication locks, and
// carries its answer outside them for the recorded approval. A send that may have started stays on readback.
export async function retainedJobCreate(anchor, retained, options = {}) {
  try { return await inspectJobCreate(anchor, retained, options); }
  catch (error) {
    if (options.publish || options.resend || anchor.continuation || error?.code === 'seller_wallet_journal_full') throw error;
    return { answer: held('the signed CREATE or its approval could not be verified') };
  }
}

async function inspectJobCreate(anchor, retained, { state, publish = false, resend = false }) {
  const { logicalAddress, artifactKind } = retained.input;
  // The deadline closed this commitment to every send. Its close proves the end of its number.
  if (!jobKinds.has(artifactKind) || retained.commitmentClose || ['verified', 'denied', 'closing'].includes(retained.stage)) return null;
  const operation = operationOf(anchor.keyFor(logicalAddress), retained.supersedes);
  const lane = nativeWalletLaneKey(anchor.pins, anchor.owner);
  state ??= await anchor.snapshot();
  const history = state.sourceRows.filter(([key, row]) => key.startsWith('eb/') && row?.lane === lane && row?.operationId === operation.operationId).map(([, row]) => row);
  if (!history.some((row) => row.state === 'signed') || classifyDispatchHistory(history).status !== 'never-transmitted') return null;
  const { projection, scope, records } = await signedJob(anchor, state, operation.operationId);
  if (classifyDispatchHistory(records).status !== 'never-transmitted') return null;
  // A signature without a job CREATE still blocks signing through the publisher's original or replacement check.
  if (publish && !jobKinds.has(projection.content.data?.[1]?.metadata?.artifactKind) && state.classify(logicalAddress, retained) === 'unsigned') return null;
  const { hash } = projection;
  const hashes = state.addressHashes.get(logicalAddress);
  if ((retained.hash && retained.hash !== hash) || (hashes && (hashes.size !== 1 || !hashes.has(hash)))
      || ((hashes || retained.signedTransaction) && JSON.stringify(state.projection(hash)) !== JSON.stringify(projection))) {
    refused('the job has conflicting signed CREATEs');
  }
  const source = state.sourceRows.find(([key]) => key === `devnet/native-transfer/${hash}`)?.[1];
  const closing = source?.closing !== undefined;
  const withheld = (Boolean(hashes) && !closing) || records.some(({ state: stage }) => ['dispatch-withheld', 'confirm-withheld', 'confirm-acknowledged'].includes(stage));
  const paidResume = paidKinds.has(artifactKind) && Boolean(paid.getStore()) && paid.getStore() === anchor.createBinding(projection).jobId;
  if (withheld && !paidResume) return null;
  checkIntent(anchor, retained, projection);
  // Only the publisher holds all the locks needed to mark the close. A read leaves it to the sweep.
  if (artifactKind === 'FinalityCommitmentRecord' && commitmentWindow(anchor.journal, retained.input.artifact).remaining() <= 0) {
    if (publish) await markClosedCommitment(anchor.journal, anchor.keyFor(logicalAddress));
    return { answer: held('the commitment is closed to transmission') };
  }
  const initial = nextConfirmation(retained, projection, anchor.now());
  const restart = initial?.timing === 'repair' || initial?.timing === 'reset';
  const active = publish || resend || anchor.continuation;
  if (restart && active) {
    await anchor.journal.put(anchor.keyFor(logicalAddress), { ...retained, confirmationTries: initial.confirmationTries });
  }
  if (publish || resend) await anchor.reconcileApprovals?.(scope.operationId);
  const matches = await anchor.approvals(retained, projection);
  const ended = matches.find(({ neverRuns }) => neverRuns === true);
  // A replacement also checks the original operation's suspension. Only this paid job may
  // acknowledge its original's proven end, under the same stop and authorization checks.
  const released = (prior) => {
    if (!publish) return { released: prior, projection };
    if (!paidResume) return { released: prior };
    const { operationId } = scope;
    return { released: prior, resumeClosed: (currentAuthorization) => resumeClosedOperation(anchor, operationId, hash, prior, currentAuthorization) };
  };
  const replacingCommitment = publish && !restart && artifactKind === 'FinalityCommitmentRecord' && ended && closing && state.unused?.has(hash);
  if ((ended || closing) && !replacingCommitment && !confirmationDue(retained, anchor.now())) {
    return { answer: held('the next confirmation of the signed CREATE is not due') };
  }
  if (ended && !hashes) {
    if (atReplacementLimit(retained.supersedes)) return limitReached();
    if (retained.supersedes) return { answer: held('the replacement CREATE can never run and is not replaced again') };
    return released({ hash, transaction: structuredClone(retained.transaction), approvalHash: ended.approvalHash });
  }
  if (matches.length === 0) return { answer: held('the signed CREATE has no matching recorded approval') };
  if (matches.some((line) => line.closing)) {
    const answer = held(`the signed CREATE ${hash} is closing and awaits chain proof`);
    if (!publish && !resend) proofReads.add(answer);
    return { answer };
  }
  const checkEnd = closing || ended || await anchor.accountNonce() >= projection.content.nonce || await expiredReference(anchor, projection);
  if (checkEnd === null) return { answer: held(`the signed CREATE ${hash} awaits chain proof of non-execution on a node with a bounded execution window`) };
  if (checkEnd) {
    const end = await transportEnd(anchor, retained, projection);
    if (end.released && !replacingCommitment && !confirmationDue(retained, anchor.now())) return { answer: held('the next confirmation is not due') };
    return end.released ? released(end.released) : end;
  }
  if (restart) {
    const answer = held(initial.timing === 'repair'
      ? 'the saved confirmation time cannot be read. The signed CREATE needs a full confirmation interval'
      : 'the next confirmation of the signed CREATE is not due');
    // A passive read may refer the job to its publisher. Only an active claim can save the interval.
    if (!active) continuations.set(answer, { anchor, retained, scope, projection, restart: true });
    return { answer };
  }
  if (!anchor.continuation && !initial) {
    return { answer: held('the next confirmation of the signed CREATE is not due') };
  }
  const eligible = await anchor.withheldReopen.eligibility(scope);
  if (eligible.status !== 'never-transmitted') return hashes ? null : { answer: held('the signed CREATE has no proof that it was never transmitted') };
  const answer = held(`the signed ${artifactKind} ${hash} awaits confirmation before its first send`);
  const saved = { anchor, retained, projection, scope, withheld, paidResume };
  continuations.set(answer, saved);
  return { answer };
}

/** Run one approved pass over the kept bytes. No retry is made within this call. */
export async function continueJobCreate(answer, currentAuthorization, { authorize, awaitInclusion, expectedAgreementHash } = {}) {
  const saved = continuations.get(answer);
  if (!saved) return answer;
  const { anchor, retained, scope } = saved, { logicalAddress, artifactKind } = retained.input;
  if (expectedAgreementHash !== undefined && expectedAgreementHash !== (retained.input.deliveryBinding ?? retained.input.artifact).agreementHash) {
    return held('the retained CREATE belongs to another Agreement');
  }
  if (authorize && await authorize() !== true) return held('the caller withdrew this CREATE');
  if (anchor.stopped() === true) return held('the seller is stopped before the signed CREATE can be sent');
  try {
    if (saved.restart) {
      return await anchor.approvalQueue(() => anchor.underPublicationLocks(logicalAddress, async () => {
        const key = anchor.keyFor(logicalAddress), current = await anchor.journal.get(key);
        if (!current || canonicalize(current) !== canonicalize(retained)) refused('the retained CREATE changed');
        const next = nextConfirmation(current, saved.projection, anchor.now());
        if (next && next.timing !== 'due') await anchor.journal.put(key, { ...current, confirmationTries: next.confirmationTries });
        return answer;
      }));
    }
    return await anchor.resume({ ...anchor, continuation: saved }, { logicalAddress, artifactKind, currentAuthorization, awaitInclusion, authorize });
  } catch (error) {
    if (error?.code === 'seller_wallet_journal_full') throw error;
    return held(`${artifactKind} ${scope.hash} held at confirmation or dispatch (${error?.code ?? 'indeterminate'}): ${error?.message ?? 'no answer'}`.slice(0, 240));
  }
}

/** Recheck the retained operation on either side of the approval, while holding all publication locks. */
export async function continuationProjection(anchor, retained) {
  const saved = anchor.continuation;
  // A scoped action can name a stop recorded before the wallet stored its public projection.
  if (!saved) {
    if (!jobKinds.has(retained.input.artifactKind) || !anchor.snapshot) return null;
    const state = await anchor.snapshot(), address = retained.input.logicalAddress;
    const { operationId } = operationOf(anchor.keyFor(address), retained.supersedes);
    if (retained.hash || retained.signedTransaction || state.addressHashes.has(address)
        || !state.sourceRows.some(([key, row]) => key.startsWith('eb/') && row?.operationId === operationId
          && ['confirm-withheld', 'confirm-unknown', 'confirm-started'].includes(row.state))) return null;
    const { projection, records } = await signedJob(anchor, state, operationId);
    if (classifyDispatchHistory(records).status !== 'never-transmitted') return null;
    checkIntent(anchor, retained, projection);
    return projection;
  }
  if (canonicalize(retained) !== canonicalize(saved.retained)) refused('the retained CREATE changed');
  const current = continuations.get((await retainedJobCreate(anchor, retained))?.answer);
  if (!current || current.scope.operationId !== saved.scope.operationId || current.withheld !== saved.withheld || current.paidResume !== saved.paidResume
      || JSON.stringify(current.projection) !== JSON.stringify(saved.projection)) refused('the signed CREATE or its dispatch history changed');
  return current.projection;
}

/** Read-only status for a signed CREATE (including an unsent Listing) that has no transport row yet. */
export async function heldConfirmation(sourceRows, artifactRows, readApprovals, noteSigned = () => {}) {
  let pending = null;
  const operations = new Map(sourceRows.filter(([key, row]) => key.startsWith('eb/') && row?.state === 'signed')
    .map(([, row]) => [row.operationId, row]));
  for (const [key, row] of artifactRows) {
    const listing = row?.input?.artifactKind === 'Listing';
    if (!key.startsWith('demo/artifact/') || !statusKinds.has(row?.input?.artifactKind) || row.commitmentClose
        || row.stage === 'verified' || (!listing && (row?.hash || ['denied', 'closing'].includes(row.stage)))) continue;
    const { operationId } = operationOf(key, row.supersedes), signed = operations.get(operationId);
    const address = row.transaction?.content?.from;
    if (!signed || !address) continue;
    const lane = signed.lane;
    const records = await createEffectHistoryReader({ entries: async () => sourceRows }).readOperation({ operationId, lane });
    const historyStatus = classifyDispatchHistory(records).status;
    const judged = await judgeSigned([...sourceRows, ...artifactRows], { operationId, lane, address });
    if (judged.verdict !== SIGNED) throw Object.assign(new Error(judged.reason || 'the signed CREATE history cannot be verified'), { code: 'history-unreadable' });
    const [projection] = judged.transactions, { hash, content } = projection;
    noteSigned(row, hash);
    if (sourceRows.some(([, entry]) => entry?.hash === hash)) continue;
    if ((await readApprovals(row, projection)).some((line) => line.neverRuns && line.operationId === operationId
      && (line.referenceBlock == null || line.referenceBlock === content.reference_block) && signedContentDebitOs(content, line.request) !== null)) continue;
    let confirmedHeight = null;
    for (const record of records) {
      if (record.state !== 'confirm-acknowledged') continue;
      const block = record.confirmation?.response?.data?.reference_block;
      if (Number.isSafeInteger(block) && block >= 0 && (confirmedHeight === null || block > confirmedHeight)) confirmedHeight = block;
    }
    const bound = listing ? unsentUntilBlock({ tx: { content }, confirmedHeight }) : null;
    const reason = !Number.isSafeInteger(content.reference_block) || content.reference_block < 0 ? missingReference
      : historyStatus !== 'never-transmitted' ? (listing ? 'stopped_before_send' : 'awaiting_chain_proof')
      : row.error === 'confirm_rejected' ? 'confirmation_refused' : 'confirmation_pending';
    pending ??= { state: 'held', write: { hash, nonce: content.nonce, kind: row.input.artifactKind, reason,
      ...(bound ? { untilBlock: bound.until } : {}) } };
  }
  return pending;
}
