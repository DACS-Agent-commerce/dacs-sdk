// Unshipped test helper: the seller's production wallet session over the client's scripted node, with the real policy ledger in the
// same directory and an operator the test answers for. It publishes a job's records through the port's own artifact anchor and its
// payment evidence through the session's own journal, so each sign line is the one a running seller writes. The files and the node's
// state outlive a killed process, and a world built over them again is that seller's next start.
import { bindCommitmentWindow } from '../../src/devnet-demo/commitment-window.mjs';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { canonicalize } from '@kynesyslabs/dacs';
// First, since it installs the journal's test limits before the client's journal loads.
import assert from 'node:assert/strict';
import { losingNode, passWindow } from './lost-write-node.mjs';
import { jobRecords, journalRows, publish, roomWorld } from './wallet-journal-room-world.mjs';
import { T0, privateDataDirectory, replayNode, sellerPublications } from './seller-node-wallet-world.mjs';
import { APPROVAL_LEDGER, approvalLedgerLines, mnemonicSigner } from './seller-wallet-session-world.mjs';

const { evidenceInputFor } = await import('./seller-node-wallet-ledger-world.mjs');
const { JOBS, PAYMENT_TX_REF, sourceBinding: buyerBindingBase } = await import('./d5-policy-fixtures.mjs');
const { buyer } = await import('./protocol-fixture.mjs');
const { composeSellerApproval, createExactOperatorApproval, parsePolicyLedger } = await import('../../src/devnet-demo/operator-approval.mjs');

export { JOBS, T0, approvalLedgerLines };
const CHILD = new URL('./open-sign-line-child.mjs', import.meta.url);
const WINDOW_DEPLOYMENT = new URL('./asked-line-deployment.mjs', import.meta.url).href;
const CLAIM_PREFIX = 'did:demos:agent:';
const OPERATOR_MAX_TOTAL_OS = '50000000000';
const SHARED_BINDING_MEMBERS = ['network', 'chainIdentity', 'pinVersion', 'bindingVersion'];
const SIGN_FORMAT = 'dacs-node2-seller-policy-sign-authorization/v1';
const ASKED_FORMAT = 'dacs-node2-seller-policy-wallet-asked/v1';
const demToOs = (amount) => `${amount}000000000`;

/** Options of a seller whose operator is asked about the first job's delivery, a report large enough to cost more than the fee cap of one small
 * record (3 DEM on the scripted node), while the hour has room for one write. */
export const LATE_YES = Object.freeze({ limits: { maxWriteTotalOs: demToOs(3), maxWritesPerHour: 1 }, reports: { [JOBS[0]]: 'x'.repeat(12_000) } });

/** The files of one seller: its data directory and the scripted node's state file, both removed after the test. */
export const sellerFiles = (t) => ({ directory: privateDataDirectory(t), stateFile: join(privateDataDirectory(t), 'TEST-node-state.json') });

/** The ledger's sign lines, wallet-asked lines and completions in `directory`, in ledger order. */
export function signLines(directory) {
  const lines = approvalLedgerLines(directory);
  return { signed: lines.filter(({ format }) => format === SIGN_FORMAT), asked: lines.filter(({ format }) => format === ASKED_FORMAT),
    ended: lines.filter((line) => line.reservationId && line.outcome).map(({ reservationId, outcome, reason }) => ({ reservationId, outcome, reason })) };
}

/** The open sign lines of the ledger in `directory`, as the policy reads them. */
export const openLines = (directory) => parsePolicyLedger(approvalLedgerLines(directory).map((line) => JSON.stringify(line)).join('\n')).rows
  .filter((row) => row.signAuthorized && row.outcome === null);

// A restart with a saved Vet signature still has a live reservation. Let the
// policy prove that hash through its full window before cleanup can retire it.
export async function proveSavedVetUnused(seller, line) {
  const { node, policy, world: { directory } } = seller;
  const { history } = journalRows(directory);
  assert.deepEqual(history.map(({ value }) => value.state), ['signed']);
  const tx = JSON.parse(Buffer.from(history[0].value.bytes, 'base64'));
  assert.equal(history[0].value.operationId, line.operationId);
  assert.equal(tx.content.reference_block, line.referenceBlock);
  assert.equal(line.walletAsked, true);
  assert.equal(tx.content.data[1].metadata.logicalAddress, line.request.content.logicalAddress);
  losingNode({ node }, { next: 'lands', unsent: tx.hash });
  const held = async () => {
    const decision = await policy.reconcile();
    assert.deepEqual(decision.held.map(row => row.reservationId), [line.reservationId]);
    assert.deepEqual(signLines(directory).ended, []);
  };
  await held();
  await passWindow(node, held);
  node.head--;
  await held();
  node.head++;
  const decision = await policy.reconcile();
  assert.deepEqual(decision.released.map(row => row.reservationId), [line.reservationId]);
  assert.deepEqual([node.confirms, node.broadcasts], [[], []]);
}

/**
 * Starts the seller over `files` (sellerFiles); `open` opens the journals an earlier start created. `limits` are the policy's and
 * `now` its clock, `reports` the text of a job's purchased report where it is not the short one,
 * `operator(request)` answers its holds (a hold fails the start's test when none is given), `decided(accepted)` runs after each
 * decision, payment evidence's included, before the wallet hears it, `gateAnswered(request)` once the sign gate has answered an operator's
 * answer, `script(node)` runs on the scripted node before the wallet session reads it, and `stopped` is the host's stop check. Resolves
 * `{ world, session, node, policy, records(job), agree(job), pay(job), publish(record, options), payEvidence(job), sent(), stop() }`:
 * `agree` and `pay` set the purchase the policy reads for a job, `payEvidence(job)` pays it and writes its payment evidence, `sent()` lists
 * the artifact kind of each CREATE the node was sent, and `stop()` closes the seller and gives its lock back, for a later start in this test.
 */
export async function openSignLineWorld(t, files, { open = false, deliveryEvidence = false, deployment = null, limits = {}, now = () => T0, reports = {}, operator = () => { throw new Error('TEST the operator was asked'); }, decided = null, gateAnswered = null, script = null, stopped } = {}) {
  const signer = await mnemonicSigner(), purchases = new Map(), state = { pin: null };
  const delivered = new Map();
  const inputs = { address: `0x${signer.claim.slice(CLAIM_PREFIX.length)}`, seller: signer.claim, sourceBinding: { ...buyerBindingBase },
    artifactAuthority: sellerPublications().demoArtifactPublication.authority, listingPin: () => state.pin, paymentPhaseIndex: () => 2, deliveryPhaseIndex: () => 3,
    deliveredPayloadHash: (jobId) => delivered.get(jobId) ?? null, resolvePurchase: async (jobId) => purchases.get(jobId) ?? null };
  const policy = createExactOperatorApproval({ maxTotalOs: OPERATOR_MAX_TOTAL_OS, evidencePath: join(files.directory, APPROVAL_LEDGER), now,
    sellerApproval: { mode: 'policy', ...limits }, policy: inputs });
  t.after(() => policy.stop());
  const { authorizeHeld } = policy;
  if (gateAnswered) policy.authorizeHeld = (request, accepted) => authorizeHeld(request, accepted).finally(() => gateAnswered(request));
  // The operator's answer to a Listing is asked only of an approval that keeps a record of it.
  const composed = composeSellerApproval({ mode: 'policy', policy, manual: Object.assign(async (request) => operator(request), { approvedCreateRequests: async () => [] }) });
  const thenDecided = (work) => async (...args) => { const accepted = await work(...args); await decided?.(accepted); return accepted; };
  const approve = Object.assign(thenDecided(composed), composed, { retained: { ...composed.retained, prepare: thenDecided(composed.retained.prepare) } });
  const node = replayNode(files.stateFile);
  script?.(node);
  const world = await roomWorld(t, { directory: files.directory, deliveryEvidence, node, ...(stopped ? { stopped } : {}),
    options: { ...deployment, approve, approvalMode: 'policy', clock: { now }, journalMode: open ? 'open' : 'create' } });
  const finalize = world.finalize;
  world.finalize = async (...args) => {
    const finalized = await finalize(...args);
    bindCommitmentWindow(finalized.session.artifactJournal, (job) => {
      const purchase = purchases.get(job);
      return purchase && { agreementHash: purchase.agreementHash, agreement: { terms: { deadline: T0 + 86_400_000 } } };
    }, now);
    return finalized;
  };
  const { session } = await world.finalize();
  inputs.sourceBinding = JSON.parse(canonicalize(session.transport.transportBinding));
  const buyerBinding = { ...buyerBindingBase, ...Object.fromEntries(SHARED_BINDING_MEMBERS.map((key) => [key, inputs.sourceBinding[key]])) };
  const records = (job) => jobRecords(signer, job, { report: reports[job] ?? 'Fixture report' });
  const agree = async (job, amount) => {
    const { delivery } = await records(job), { deliveryBinding } = delivery;
    state.pin = deliveryBinding.listing;
    purchases.set(job, { jobId: job, seller: signer.claim, buyer: buyer.claim, listingPin: state.pin, sourceBinding: buyerBinding, verifiedAgreementBinding: { ...buyerBinding },
      agreementHash: deliveryBinding.agreementHash, amountOs: demToOs(amount ?? deliveryBinding.purchaseAmount.amount), paymentObserved: false, paymentTxRef: null, prePaymentOpen: true });
  };
  const pay = async (job, amount) => {
    await agree(job, amount);
    if (deliveryEvidence) delivered.set(job, (await records(job)).delivery.deliveryBinding.payloadHash);
    Object.assign(purchases.get(job), { paymentObserved: true, paymentTxRef: { ...PAYMENT_TX_REF }, prePaymentOpen: false });
  };
  const payEvidence = async (job) => {
    await pay(job, '1');
    const journal = session.paymentEvidence;
    return journal.ensureEvidence({ ...evidenceInputFor(signer.claim, job), expectedJournalId: journal.journalId, authorize: () => true });
  };
  return { world, session, node, policy, records, agree, pay, payEvidence, publish: (record, options) => publish(world, record, options),
    sent: () => node.broadcasts.map((tx) => tx.content.data[1].metadata.artifactKind), stop: async () => { await world.stages.close(); world.lock.release(); } };
}

/**
 * Writes the record `kind` of `job` in `seller` (openSignLineWorld): 'commitment' and 'delivery' through the artifact anchor, with
 * `options` as publish's, 'paymentEvidence' through the session's payment-evidence journal. Resolves the write's answer.
 */
export async function writeKind(seller, kind, job = JOBS[0], options = {}) {
  if (kind === 'paymentEvidence') return seller.payEvidence(job);
  await (kind === 'delivery' || kind === 'evidence' ? seller.pay(job) : seller.agree(job));
  return seller.publish((await seller.records(job))[kind], options);
}

/**
 * Forks open-sign-line-child.mjs as another seller process over `files`, writing the record `kind`; it stops as `cut` says (see the
 * child). Resolves the child process, killed after the test when it still runs; `exited` is its exit's `[code, signal]`, and `heard(name)`
 * resolves the message `{ name, ... }` it sends. With `windowed` its node reports the listed build with an execution window
 * (asked-line-deployment.mjs, loaded before the child's wallet); without it nothing changes.
 */
export function sellerProcess(t, files, cut, kind, { windowed = false } = {}) {
  const child = fork(CHILD, [files.directory, files.stateFile, cut, kind, ...(windowed ? ['windowed'] : [])], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    ...(windowed ? { execArgv: [...process.execArgv, `--import=${WINDOW_DEPLOYMENT}`] } : {}) });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const messages = [], waiting = [];
  child.stderrText = '';
  child.stderr.on('data', (chunk) => { child.stderrText += chunk; });
  child.exited = once(child, 'exit');
  child.on('message', (message) => { messages.push(message); for (const check of waiting.splice(0)) check(); });
  child.heard = (name) => new Promise((resolve, reject) => {
    const check = () => { const found = messages.find((message) => message.name === name); if (found) resolve(found); else waiting.push(check); };
    check();
    void child.exited.then(() => reject(new Error(`the child ended before it said ${name}: ${child.stderrText}`)));
  });
  return child;
}

/** Runs a seller process that writes `kind` until it kills itself at `cut`; fails with its stderr when it ends any other way. */
export async function killedSeller(t, files, cut, kind, options) {
  const child = sellerProcess(t, files, cut, kind, options),[code, signal] = await child.exited;
  if (code !== null || signal !== 'SIGKILL') throw new Error(`the child did not die at ${cut} (${code}, ${signal}): ${child.stderrText}`);
}
