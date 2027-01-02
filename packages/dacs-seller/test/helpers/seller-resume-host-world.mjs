// Unshipped test helper: the production seller host (seller-session-host-world.mjs) over one scripted node and one pair of data
// directories that a restart reopens, on one clock the test advances. It withholds a job's commitment CREATE with the client's
// purchase hold re-applied as the node answers that CREATE's confirmation, sends signed requests with or without a buyer's
// explicit resume proof, and reads what the rows assert: the operation's dispatch history and classification, the node's
// confirmations and broadcasts, the proof ledger and the approval ledger.
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalize, finalityCommitmentAddress, identityBundleHash, sha256Hex } from '@kynesyslabs/dacs';
import { COMPOSITION_JOURNAL, ENDPOINT, T0, fixtureClaim, jsonResponse, ok, replayNode, sellerPublications, setPurchaseAdmission } from './seller-node-wallet-world.mjs';
import { buyer } from './protocol-fixture.mjs';
import { causeOf } from './refusal-body.mjs';
import { shippedEvidenceReader } from './shipped-build-evidence.mjs';

const { DACS_SELLER_HTTP_PATHS: PATHS, DACS_SELLER_RESUME_HEADER, signExplicitCreateResume, wireRequestHash } = await import('@kynesyslabs/dacs/wire');
const { createSellerSessionHostWorld, paidState } = await import('./seller-session-host-world.mjs');
const { withOwnKeyObject } = await import('./agent-signing.mjs');
const { NATIVE_PAYMENT_EVIDENCE } = await import('../../src/dacs/native-payment-evidence-consumer.mjs');
const { railSteward } = await import('./rail-authority-fixture.mjs');
const { APPROVAL_LEDGER, manualApprovalFor, approvalLedgerLines } = await import('./seller-wallet-session-world.mjs');
const { composeSellerApproval, createExactOperatorApproval } = await import('../../src/devnet-demo/operator-approval.mjs');
const { classifyDispatchHistory, createEffectHistoryReader } = await import('@kynesyslabs/dacs-client/wallet/effect-history');
const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
const { classifySellerAnswer } = await import('../../../dacs-client/src/dacs/seller-response-class.mjs');

/** The kit host's attempt lease (host.mjs KIT_JOURNAL_LEASE_MS) and one millisecond: a resume is admitted only after it. */
export const PAST_LEASE_MS = 300_001;
// The wire's longest signed lifetime of a proof.
const PROOF_LIFETIME_MS = 30_000;
// The buyer signs with a fresh discovery proof once its last one is this old (the fixture discovery lives 10 minutes).
const BUYER_RENEW_MS = 300_000;
const JOB_STEM = '01J8N4YV7YVYQ4DB7M8T';
// One rail steward for every process that opens the same files, so a restarted host gets the same rail authority.
const RAIL_STEWARD = 'TEST-resume-host';
const CRASH_CHILD = fileURLToPath(new URL('./seller-resume-crash-child.mjs', import.meta.url));
const CLAIM_PREFIX = 'did:demos:agent:';
// The policy's operator cap and the Listing's payment and delivery phases, as the kit's policy fixtures set them.
const POLICY_MAX_TOTAL_OS = '50000000000';
const PAYMENT_PHASE_INDEX = 2;
const DELIVERY_PHASE_INDEX = 3;
// Proof nonces are unique per process too, so a child's proofs and the test process's never share a ledger key.
let proofs = 0;

// A private directory whose removal is registered now, so it runs after any close registered before it.
function directoryFor(t) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-seller-resume-')));
  chmodSync(directory, 0o700);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

const isCreateAt = (logicalAddress) => (transaction) => transaction?.content?.data?.[1]?.metadata?.logicalAddress === logicalAddress;
const proofKey = (payload) => sha256Hex(canonicalize({ buyer: payload.buyer, seller: payload.seller, profile: payload.profile, nonce: payload.nonce }));

/**
 * The resume world. `approval` is 'manual' (the kit's manual approval over the real ledger in the data directory, every ask
 * answered by `operator`, yes by default),'policy' (the kit's policy approval over the real ledger there, policyApprovalOver), or a function
 * `(dataDirectory) => ({ approve, approvalMode })`. `files` (`{ dataDirectory, vetDirectory }`) and
 * `stateFile` (the scripted node's state) open a world over what another process left, `manualAuthorize` (policy mode: the answer to each hold the
 * policy refers to the operator, `(record) => Promise<boolean>`; yes by default), `prePaymentOpen` (true, or null as the shipped
 * purchase source records it) is the policy's view of the buyer's cancellation, and `kept` (an earlier world's
 * `snapshot()`) gives it that world's clock, driven jobs, anchored Agreements and paid transfers; the host then starts over the
 * existing files.
 * Resolves:
 * - `world` (the current host world), `clock` (`{ now(), advance(ms) }`), `node`, `files`; `restart()` closes the host and its port
 *   and starts them again over the same files and node; `snapshot()` is what another process needs to open this world again;
 * - `commit(jobId, { withhold, onSignature, resume, header })`: a first call drives a new job to its commitment request (with
 *   `onSignature`, its early commit request on the signature route), a later one sends a fresh commitment request; `withhold` withholds the commitment CREATE with the re-applied purchase hold; `resume` (`true`, or changes to
 *   the proof payload) adds a newly signed proof over the job's retained scope, `header` a raw header value instead, and `lifetimeMs`
 *   signs the request with that lifetime instead of the buyer's default. Resolves
 *   `{ status, body, signed, buyerClass, proof, header, requestHash }`: `buyerClass` is the shipped buyer's class, `proof` the proof's
 *   ledger key, `requestHash` the wire hash of the signed request;
 * - `agree(jobId)`: drives a new job to its anchored Agreement and sends no commit request; `withholding(jobId, work)` runs `work()`
 *   with that job's commitment CREATE withheld as `withhold` withholds it;
 * - `send(path, jobId, body, options)`: the same for any route; `state(jobId, options)`: the signed Agreement state read;
 * - `pay(jobId, { withhold, sharing, resume })`: drives a new job (and each new job of `sharing`) to committed, includes one transfer for them
 *   all and sends the first job's first payments request (with `resume`, the changes to a newly signed proof's payload, as `send`
 *   adds it), with the CREATE at the logical address `withhold` (the Deliverable or
 *   delivery evidence) withheld as `withholding` withholds it; resolves that request's answer; `payment(jobId, options)`: a fresh
 *   payments request for a paid job, as `send` sends it;
 * - `firstContext(jobId, { withhold })`: a challenge and the first context request of a new job (with the CREATE at `withhold`
 *   withheld), resolving `{ answer, body }`; `send(PATHS.context, jobId, body, options)` then sends that accepted request again;
 * - `onCalls(count, hook)`: runs `hook(record)` at the `count`th node request from now; `calls()`: node requests so far;
 * - `history(jobId, address)`, `eligibility(jobId, address)`, `scope(jobId, address)`: the dispatch records, the client's
 *   classification and `{ operationId, lane, hash }` of the job's CREATE at `address` (its commitment by default);
 *   `withheldTransaction(jobId, address)` (the signed CREATE the node confirmed), `broadcasts(jobId, address)` and `confirms(jobId, address)`,
 *   and `signatures(jobId, address)` (the transaction signatures so far, `{ total, resumed }`: all, and those of that CREATE). `send`'s `address`
 *   names the CREATE whose scope a proof signs, and `withholding(jobId, work, address)` the CREATE it withholds;
 * - `ledgerHas(key)`, `ledgerFiles()`, `effects()` (confirmTx and broadcastTx counts), `approvals()` (the manual ledger's lines).
 * `vetResume: true` composes the host's context capability with the provider's Vet resume members, and a function
 * `(provider) => resumeWithheldVet` composes its resume member as that function returns it. `afterFinalize(input, members)`, when
 * given, is the host world's own hook (seller-session-host-world.mjs): it sees the finalized session in `input` and returns `members`.
 * `contextSessionState` and `newOrdersUntil`, when given, are the host's own options; `producedText()` gives the report text at each call.
 * `keyed`, when given, is the host world's own option.
 * `deployment` (asked-line-deployment.mjs `windowDeployment(t)`), when given, is the endpoint and evidence reader of a node that reports
 * 1.0.0-rc.35 with the referenceBlockRoom10 fork from its start; without it the node reports the recorded testnet version.
 */
export async function resumeHostWorld(t, { approval = 'manual', operator = async () => true, files: given = null, stateFile = undefined, kept = null, vetResume = false, prePaymentOpen = true,
  priceDem, deadlineSecAfterCommit, deadlineBlock = null, startHost = undefined, afterFinalize = null, manualAuthorize = null, contextSessionState = undefined, newOrdersUntil = undefined, producedText = undefined, keyed = undefined, deployment = null } = {}) {
  // `r` is the world returned below; a reopened host may read an Agreement back while it starts, before `r` is made.
  let world = null, at = kept?.at ?? T0, r = null;
  t.after(() => world?.close());
  const files = given ?? { dataDirectory: directoryFor(t), vetDirectory: directoryFor(t) };
  const node = replayNode(stateFile), clock = { now: () => at, advance: (ms) => { at += ms; } };
  if (deployment) Object.assign(node, { version: '1.0.0-rc.35', room10: true });
  if (deadlineBlock) Object.assign(node, deadlineBlock);
  // The buyer's anchored Agreements, which the host reads back; `onAgreementRead` (when set) runs as each one is read.
  const anchored = new (class extends Map { get(key) { r?.onAgreementRead?.(); return super.get(key); } })(kept?.anchored ?? []);
  // In policy mode, the ledger-backed policy of the host started last; it resolves each job's purchase from the buyer's own view.
  const sellerClaim = approval === 'policy' ? await fixtureClaim() : null;
  let decider = null;
  const chosen = approval === 'manual'
    ? (dataDirectory) => ({ approve: manualApprovalFor({ t, directory: dataDirectory, operator, now: clock.now }).approve, approvalMode: 'manual' })
    : approval === 'policy' ? (dataDirectory) => {
      const composed = policyApprovalOver({ t, dataDirectory, claim: sellerClaim, now: clock.now, purchaseOf: (jobId, sourceBinding) => purchaseOf(world?.driver.state(jobId)?.agreement ? world.driver.state(jobId) : jobs.get(jobId), jobId, sellerClaim, sourceBinding, prePaymentOpen), manualAuthorize });
      decider = composed.decider;
      return { approve: composed.approve, approvalMode: 'policy' };
    } : approval;
  const endpoint = deployment?.endpoint ?? ENDPOINT, readDeploymentEvidence = deployment?.readDeploymentEvidence ?? shippedEvidenceReader({ endpoint, clock }), railAuthority = railSteward(RAIL_STEWARD).railAuthority();
  let renewedAt = at;
  const paid = paidState(kept?.paid);
  const start = async (journalMode) => {
    world = await createSellerSessionHostWorld(t, { startHost, node, endpoint, now: clock.now, movingPortClock: true, priceDem, deadlineSecAfterCommit, files: { ...files, journalMode }, approval: chosen, anchored, readDeploymentEvidence, railAuthority, paid, vetResume, afterFinalize, producedText, contextSessionState, keyed, ...(newOrdersUntil === undefined ? {} : { newOrdersUntil }) });
    renewedAt = clock.now();
  };
  // `jobs`: each driven job's Agreement hash and transport identity, kept across restarts for its later requests.
  const scopes = new Map(), jobs = new Map(kept?.jobs ?? []);
  await start(kept ? 'open' : 'create');
  const renewStaleBuyer = async () => { if (clock.now() - renewedAt >= BUYER_RENEW_MS) { await world.renewBuyer(); renewedAt = clock.now(); } };
  // Drives a new job to its commitment lane with the driver's `options`, keeps its Agreement hash and transport identity, and resolves
  // the lane request's answer (null with `agreeOnly`).
  const drive = async (jobId, options) => {
    await renewStaleBuyer();
    const { outcome } = await world.job.runTo('commitment', { jobId, ...options });
    const { agreementHash, transportIdentity, agreement, amountOs } = world.driver.state(jobId);
    jobs.set(jobId, { agreementHash, transportIdentity, agreement, amountOs });
    return outcome;
  };
  r = {
    get world() { return world; }, clock, node, files, onAgreementRead: null,
    async restart() { await world.close(); await start('open'); },
    snapshot: () => ({ at, jobs: [...jobs], anchored: [...Map.prototype.entries.call(anchored)], paid: paid.saved() }),
    // In policy mode, the policy ledger's own approval object of the host started last (its `reconcile()` lists held reservations).
    policy: () => decider,
    async commit(jobId, { withhold = false, onSignature = false, ...options } = {}) {
      const commitOnce = async () => {
        if (jobs.has(jobId)) return r.send(PATHS.commitments, jobId, { jobId }, options);
        const outcome = await drive(jobId, { onSignature });
        return answerOf(outcome, onSignature ? PATHS.commitmentSignature : PATHS.commitments);
      };
      return withhold ? r.withholding(jobId, commitOnce) : commitOnce();
    },
    // Drives a new job to its anchored Agreement without a commit request; resolves the buyer's `{ agreementHash, transportIdentity,
    // agreement }` of it.
    async agree(jobId) {
      await drive(jobId, { agreeOnly: true });
      return world.driver.state(jobId);
    },
    // Runs `work()` with the job's CREATE at `address` withheld: the client's purchase hold is re-applied as the node answers that
    // CREATE's confirmation, and admitted again once `work` settles.
    async withholding(jobId, work, address = finalityCommitmentAddress(jobId)) {
      const remove = world.addReply((row) => {
        const call = row.body?.params?.[0];
        if (call?.extra === 'confirmTx' && isCreateAt(address)(call.data)) setPurchaseAdmission('held');
        return undefined;
      });
      try { return await work(); } finally { remove(); setPurchaseAdmission('testnet-tp1'); }
    },
    async pay(jobId, { withhold = null, sharing = [], resume = null } = {}) {
      await renewStaleBuyer();
      const driven = [];
      for (const id of [jobId, ...sharing]) driven.push((await world.job.runTo('commitment', { jobId: id })).job);
      const { txHash } = await world.payShared(driven);
      for (const id of [jobId, ...sharing]) {
        const { agreementHash, transportIdentity } = world.driver.state(id);
        jobs.set(id, { agreementHash, transportIdentity, txHash });
      }
      const payOnce = async () => (resume === null ? answerOf(await driven[0].runTo('deliverable'), PATHS.payments) : r.payment(jobId, { resume }));
      return withhold === null ? payOnce() : r.withholding(jobId, payOnce, withhold);
    },
    payment: (jobId, options) => r.send(PATHS.payments, jobId, { jobId, txHash: jobs.get(jobId).txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE }, options),
    async firstContext(jobId, { withhold = null } = {}) {
      await renewStaleBuyer();
      const { http } = world.driver, issued = await http.challenge(jobId);
      assert.equal(issued.status, 200, `the challenge of ${jobId} is issued: ${issued.text}`);
      const ask = () => http.context(jobId, issued.body.sessionNonce);
      const answered = withhold === null ? await ask() : await r.withholding(jobId, ask, withhold);
      const body = { scope: { ...http.scopeFor(jobId), buyerBundleHash: identityBundleHash(answered.bundle) }, buyerIdentityBundle: answered.bundle };
      jobs.set(jobId, { agreementHash: sha256Hex(canonicalize(body.scope)) });
      return { answer: answerOf(answered, PATHS.context), body };
    },
    async send(path, jobId, body, { resume = null, header = null, afterSign = null, lifetimeMs = undefined, address = finalityCommitmentAddress(jobId) } = {}) {
      await renewStaleBuyer();
      const { http, wire } = world.driver;
      const signed = await wire.signRequest(path, body, { jobId, agreementHash: jobs.get(jobId).agreementHash, lifetimeMs });
      let resumeHeader = header, proof = null;
      if (resume !== null) {
        const payload = { version: '1', kind: 'explicit-create-resume', buyer: buyer.claim, seller: world.signer.claim, listingPin: signed.payload.listingPin, jobId, path,
          agreementHash: signed.payload.agreementHash, requestHash: wireRequestHash(signed.payload), nonce: Buffer.from(sha256Hex(`TEST-proof-${process.pid}-${++proofs}`).slice(0, 32), 'hex').toString('base64url'),
          expiresAt: clock.now() + PROOF_LIFETIME_MS, profile: wire.binding.profile, ...(resume.operationId ? {} : await r.scope(jobId, address)), ...(resume === true ? {} : resume) };
        resumeHeader = await signExplicitCreateResume(payload, { signer: { claim: buyer.claim, sign: buyer.signBytes }, binding: wire.binding, local: wire.connection(), now: clock.now() });
        proof = proofKey(payload);
      }
      afterSign?.();
      const answer = await http.post(path, signed, { headers: resumeHeader === null ? {} : { [DACS_SELLER_RESUME_HEADER]: resumeHeader } });
      return { ...answerOf(answer, path), proof, header: resumeHeader, requestHash: wireRequestHash(signed.payload) };
    },
    state: (jobId, options) => r.send(PATHS.state, jobId, { transportIdentity: jobs.get(jobId).transportIdentity }, options),
    // The job's `{ agreementHash, transportIdentity }` as the buyer drove it.
    job: (jobId) => jobs.get(jobId),
    // Runs `hook(row)` as the node answers the `count`th request from now, before its answer.
    onCalls(count, hook) {
      let seen = 0;
      const remove = world.addReply((row) => { if (++seen === count) { remove(); hook(row); } return undefined; });
    },
    // Records, for each node request from now, its message and whether the job's CREATE at `address` (its commitment by default) had a
    // dispatch-started record when the node answered it. Returns `{ calls, stop() }`.
    traceDispatch(jobId, address) {
      const calls = [];
      const stop = world.addReply(async (row) => {
        const call = row.body?.params?.[0];
        calls.push({ message: call?.message || call?.extra, dispatched: (await r.history(jobId, address)).some((record) => record.state === 'dispatch-started') });
        return undefined;
      });
      return { calls, stop };
    },
    async history(jobId, address = finalityCommitmentAddress(jobId)) {
      const { operationId, lane } = await r.scope(jobId, address);
      const journal = openDurableWalletJournal({ path: join(files.dataDirectory, COMPOSITION_JOURNAL), mode: 'open' });
      try { return await createEffectHistoryReader(journal).readOperation({ lane, operationId }); } finally { journal.close(); }
    },
    eligibility: async (jobId, address) => classifyDispatchHistory(await r.history(jobId, address)).status,
    // The scope of the job's CREATE at `address`, as the anchor first listed it withheld.
    async scope(jobId, address = finalityCommitmentAddress(jobId)) {
      const key = `${jobId} ${address}`;
      if (!scopes.has(key)) {
        const candidates = (await world.port.artifactAnchor.withheldCreates({ jobId })).filter((candidate) => candidate.logicalAddress === address);
        assert.equal(candidates.length, 1, `job ${jobId} holds one withheld CREATE at ${address}`);
        const [{ operationId, lane, hash }] = candidates;
        scopes.set(key, { operationId, lane, hash });
      }
      return scopes.get(key);
    },
    withheldTransaction: (jobId, address = finalityCommitmentAddress(jobId)) => node.confirms.find(isCreateAt(address)),
    broadcasts: (jobId, address = finalityCommitmentAddress(jobId)) => node.broadcasts.filter(isCreateAt(address)),
    confirms: (jobId, address = finalityCommitmentAddress(jobId)) => node.confirms.filter(isCreateAt(address)),
    // The transaction signatures made so far: all of them, and those of the job's CREATE at `address`.
    async signatures(jobId, address = finalityCommitmentAddress(jobId)) {
      const { operationId } = await r.scope(jobId, address), events = world.trace.events(), details = world.trace.eventDetails();
      const signed = events.flatMap((event, index) => (event === 'sign' ? [details[index]?.operationId ?? null] : []));
      return { total: signed.length, resumed: signed.filter((id) => id === operationId).length };
    },
    ledgerHas: (key) => existsSync(join(files.dataDirectory, 'resume-proofs', key)),
    ledgerFiles: () => readdirSync(join(files.dataDirectory, 'resume-proofs')),
    effects: () => ({ confirmTx: node.confirms.length, broadcastTx: node.broadcasts.length }),
    approvals: () => approvalLedgerLines(files.dataDirectory),
  };
  return r;
}

// The kit's policy approval over the real ledger in `dataDirectory`, as an operator composes it for this host: the seller's claim and
// wallet address, the session's source binding (taken from the first request the approval is asked about, the host's Listing), the
// kit's demo publication authority and each job's purchase as `purchaseOf(jobId, sourceBinding)` answers it. The manual operator
// answers yes to each hold the policy refers to it (the Vet record before an Agreement exists).
function policyApprovalOver({ t, dataDirectory, claim, now, purchaseOf, manualAuthorize }) {
  const sourceBinding = {};
  let listingPin = null;
  const decider = createExactOperatorApproval({ maxTotalOs: POLICY_MAX_TOTAL_OS, evidencePath: join(dataDirectory, APPROVAL_LEDGER), now, sellerApproval: { mode: 'policy' },
    policy: { address: `0x${claim.slice(CLAIM_PREFIX.length)}`, seller: claim, sourceBinding, artifactAuthority: sellerPublications().demoArtifactPublication.authority,
      listingPin: () => listingPin, paymentPhaseIndex: () => PAYMENT_PHASE_INDEX, deliveryPhaseIndex: () => DELIVERY_PHASE_INDEX, deliveredPayloadHash: () => null,
      resolvePurchase: async (jobId) => {
        const purchase = purchaseOf(jobId, sourceBinding);
        if (purchase) listingPin = purchase.listingPin;
        return purchase;
      } } });
  t.after(() => decider.stop());
  // With `manualAuthorize`, the manual approval is the kit's, over the same ledger, and asks it; else it answers yes.
  const manual = manualAuthorize ? createExactOperatorApproval({ maxTotalOs: POLICY_MAX_TOTAL_OS, evidencePath: join(dataDirectory, APPROVAL_LEDGER), now, sellerApproval: { mode: 'manual' }, authorize: manualAuthorize }) : async () => true;
  if (manualAuthorize) t.after(() => manual.stop());
  const composed = composeSellerApproval({ mode: 'policy', policy: decider, manual });
  const approve = Object.assign(async (request) => {
    if (Object.keys(sourceBinding).length === 0) Object.assign(sourceBinding, request.content.networkBinding);
    return composed(request);
  }, composed);
  return { approve, decider };
}

// The buyer's view of `jobId` (`state`, as the driver last held it, which a restart keeps) as the policy's purchase projection: agreed and
// unpaid, with buyer cancellation known open (`prePaymentOpen` true) or unknown (null, as the shipped purchase source records it), or
// null before the buyer holds an Agreement.
function purchaseOf(state, jobId, sellerClaim, sourceBinding, prePaymentOpen) {
  if (!state?.agreement) return null;
  const { listingId, version, contentHash } = state.agreement.listingRef;
  return { jobId, seller: sellerClaim, buyer: buyer.claim, listingPin: { listingId, version, contentHash }, sourceBinding: { ...sourceBinding },
    verifiedAgreementBinding: { ...sourceBinding }, agreementHash: state.agreementHash,
    amountOs: state.amountOs, paymentObserved: false, paymentTxRef: null, prePaymentOpen };
}

// Project the verified commitment notice as the buyer reads it, checking its signed cause against the refusal format.
function answerOf({ status, body, signed }, path) {
  const { answerClass, cause } = classifySellerAnswer({ signed, status, body }, { dispatched: true, path });
  if (cause !== undefined) assert.equal(causeOf(body), cause);
  return { status, body: cause === undefined ? body : { ...body, cause }, signed, buyerClass: answerClass };
}

/** The world of a seller that brings a key object of its own, which also signs the undecided answer of a withheld CREATE. */
export const ownKeyWorld = (t, options) => resumeHostWorld(t, { ...options, keyed: withOwnKeyObject });

/** Asserts a withheld starting state: the withheld answer, which the shipped buyer classes suspended, nothing of the CREATE at
 * `address` (the job's commitment by default) broadcast, and an acknowledged confirmation of it in a history the client classifies
 * never-transmitted (the re-applied hold refuses the broadcast pass before it records a dispatch). Returns the withheld signed CREATE. */
export async function assertWithheld(r, jobId, answer, address = undefined) {
  assert.deepEqual([answer.status, answer.body.error, answer.body.cause, answer.buyerClass], [503, 'seller_stopped', 'explicit_resume_required', 'suspended'], JSON.stringify(answer.body));
  assert.match(answer.body.message, /^explicit_resume_required: .*once this attempt's lease has ended/);
  return assertNeverTransmitted(r, jobId, address);
}

// The dispatch history stays withheld even after the policy line can no longer be resumed.
export async function assertNeverTransmitted(r, jobId, address = undefined) {
  assert.deepEqual(r.broadcasts(jobId, address), [], 'the withheld CREATE was not broadcast');
  const states = (await r.history(jobId, address)).map((record) => record.state);
  assert.ok(states.includes('confirm-acknowledged') && !states.includes('broadcast-started'), `the withheld history: ${states}`);
  assert.equal(states.filter((state) => state === 'dispatch-started').length, states.filter((state) => state === 'dispatch-withheld').length, `every dispatch was withheld: ${states}`);
  assert.equal(await r.eligibility(jobId, address), 'never-transmitted');
  return r.withheldTransaction(jobId, address);
}

/** Asserts a resume refused before registration: the refusal answer with `code` as its cause, which the shipped buyer classes
 * suspended, the proof used up (`consumed: false` for one left unused), nothing confirmed or broadcast, and the CREATE at `address`
 * still never-transmitted. */
export async function assertRefusedBeforeRegister(r, jobId, answer, code, before, { address = undefined, consumed = true } = {}) {
  assert.deepEqual([answer.status, answer.body.error, answer.body.cause, answer.buyerClass], [503, 'seller_stopped', code, 'suspended'], JSON.stringify(answer.body));
  assert.ok(answer.body.message.startsWith(`explicit_resume_refused: ${code}`), answer.body.message);
  assert.equal(r.ledgerHas(answer.proof), consumed, consumed ? 'the proof was used up' : 'the proof was not used');
  assert.deepEqual(r.effects(), before, 'nothing was confirmed or broadcast');
  assert.equal(await r.eligibility(jobId, address), 'never-transmitted');
}

/** New data and Vet directories and a scripted node state file that a child process and the test process both open. */
export function sharedFiles(t) {
  const state = directoryFor(t);
  return { files: { dataDirectory: directoryFor(t), vetDirectory: directoryFor(t) }, stateFile: join(state, 'node.json'), reportFile: join(state, 'report.json') };
}

/** Runs seller-resume-crash-child.mjs in `mode` over `shared` (sharedFiles) with `input`, and resolves `{ code, signal, stderr, report }`
 * once it exited; a child still running when the test ends is killed. */
export async function forkResumeChild(t, mode, { files, stateFile, reportFile }, input) {
  const child = fork(CRASH_CHILD, [mode, files.dataDirectory, files.vetDirectory, stateFile, reportFile, JSON.stringify(input)], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const [code, signal] = await once(child, 'exit');
  return { code, signal, stderr, report: existsSync(reportFile) ? JSON.parse(readFileSync(reportFile, 'utf8')) : null };
}

/** Answers the host of `r` started last with `chain.head` as the node's last block. */
export const answerLastBlock = (r, chain) => r.world.addReply((row) => (row.body?.params?.[0]?.message === 'getLastBlockNumber' ? jsonResponse(ok(chain.head)) : undefined));

/** A canonical job id ending in the six-digit `suffix`. */
export const resumeJob = (suffix) => `${JOB_STEM}${String(suffix).padStart(6, '0')}`;

/** The approved lines of `r`'s approval ledger for the CREATE at the logical `address`, in ledger order. */
export const approvedLines = (r, address) => r.approvals().filter((line) => line.decision === 'approved' && line.requestBytes && JSON.parse(line.requestBytes).content?.logicalAddress === address);

/** Every decision line (approved or not) of `r`'s approval ledger for the CREATE at the logical `address`, in ledger order. */
export const decisionLines = (r, address) => r.approvals().filter((line) => line.requestBytes && JSON.parse(line.requestBytes).content?.logicalAddress === address);

/** What a successful resume is measured against: taken just before the request that resumes the CREATE at `address`. */
export async function resumeSnapshot(r, jobId, address) {
  return { confirms: r.confirms(jobId, address).length, signatures: await r.signatures(jobId, address), decisions: decisionLines(r, address), recorded: approvedLines(r, address)[0] };
}

/** Asserts what every successful resume of the retained CREATE at `address` did since `snapshot` (resumeSnapshot): one broadcast of
 * the identical retained bytes, no new confirmation of that CREATE, no new signature of it (`signedAfter` is the number of signatures the
 * artifact the resume leads to makes), and exactly one new approval decision, an approved ledger line for the exact bytes of the approval
 * recorded for the withheld attempt. */
export async function assertResumeSent(r, jobId, address, retained, snapshot, { signedAfter = 0 } = {}) {
  assert.deepEqual(r.broadcasts(jobId, address), [retained], 'one broadcast of the identical retained CREATE');
  assert.equal(r.confirms(jobId, address).length, snapshot.confirms, 'the resume made no new confirmation of the CREATE');
  const signatures = await r.signatures(jobId, address);
  assert.equal(signatures.resumed, snapshot.signatures.resumed, 'the resumed CREATE was not signed again');
  assert.equal(signatures.total - snapshot.signatures.total, signedAfter, 'only the artifact the resume leads to was signed');
  const decisions = decisionLines(r, address), added = decisions.slice(snapshot.decisions.length);
  assert.equal(added.length, 1, 'exactly one new approval decision');
  assert.equal(added[0].decision, 'approved', 'and it is an approved ledger line');
  assert.ok(snapshot.recorded, 'the withheld attempt has a recorded approval');
  assert.deepEqual([added[0].requestBytes, added[0].approvalHash], [snapshot.recorded.requestBytes, snapshot.recorded.approvalHash], 'it matches the approval recorded for the withheld attempt');
}

/** Hands the production host's next explicit-resume hand-off (the one a request with a resume header makes to its route's lane hook)
 * the admission `admit` in place of the request's own, so the lane hook runs with the action `admit` answers: a verified action
 * for another scope than the one the request carries. Returns `{ swapped(), restore() }`; `swapped()` counts the hand-offs replaced. */
export function swapNextAdmission(t, admit) {
  const run = AsyncLocalStorage.prototype.run;
  let swapped = 0;
  const mocked = t.mock.method(AsyncLocalStorage.prototype, 'run', function (store, ...rest) {
    if (swapped === 0 && typeof store?.admit === 'function' && typeof store.check === 'function' && typeof store.path === 'string') { swapped++; store.admit = admit; }
    return run.call(this, store, ...rest);
  });
  return { swapped: () => swapped, restore: () => mocked.mock.restore() };
}

/** Two points of a reopen pass, both after its capability was registered and before its broadcast: 'reopen' is the first node request
 * after the pass recorded its dispatch-started, and 'authority' the kit's final authority read of that pass, the getBlockByNumber
 * right after its last getNetworkInfo, which the pass awaits before its last check and the broadcast. */
export const REOPEN_POINTS = Object.freeze(['reopen', 'authority']);

/** Runs `hook()` once, at `point` (REOPEN_POINTS) of the next reopen pass of the job's CREATE at `address`; the node answers that
 * request only after `hook()` settles. Resolves `{ fired(), remove() }`. */
export async function atReopen(r, jobId, address, point, hook) {
  const started = async () => (await r.history(jobId, address)).filter((record) => record.state === 'dispatch-started').length;
  const before = await started();
  let fired = false, previous = null;
  const remove = r.world.addReply(async (row) => {
    const message = row.body?.params?.[0]?.message, last = previous;
    previous = message;
    if (fired || (await started()) === before) return undefined;
    if (point === 'authority' && !(message === 'getBlockByNumber' && last === 'getNetworkInfo')) return undefined;
    fired = true;
    remove();
    await hook();
    return undefined;
  });
  return { fired: () => fired, remove };
}
