// A delegated payment whose Deliverable CREATE the seller's wallet withheld before any broadcast, on a real delegated host whose
// Deliverable journal approves each signature and send: the payment command can stay pending, the ordinary payment route
// keeps its direct admission, a payment left open reconciles under the admission of its route, and a retained CREATE reaches the
// journal's recovery after a clean restart. The signed state answer names that CREATE in its resume hint, and the buyer's explicit
// resume is a new payment command carrying the hint as its scope pointer: it sends the kept bytes once. The wallet is a test double
// over the world's node; it withholds the way the production adapter does, by refusing the send approval (approval_required) with
// nothing sent.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { deserialize, serialize } from 'node:v8';
import { spawnSync } from 'node:child_process';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_HEADER, DACS_SELLER_HTTP_PATHS, DACS_SELLER_RESUME_HEADER } from '@kynesyslabs/dacs/wire';
import { createDeliverableWalletJournal } from '../src/index.mjs';
import { EXPLICIT_RESUME_SCOPE_HEADER } from '../src/dacs/explicit-resume.mjs';
import { DELEGATED_COMMANDS_PATH, REPLAY_ONLY_HEADER } from '../src/dacs/seller-delegated-commands.mjs';
import { createNativeDemDeliveryCapability } from '../src/dacs/native-dem-delivery-consumer.mjs';
import { openApprovalChannel } from '../src/cli/approval-channel.mjs';
import { currentCreateOperation } from '../src/devnet-demo/create-operation.mjs';
import { readDelegatedPaymentCreate, readPaymentCreateAdmission, withDelegatedPaymentCreate } from '../src/dacs/seller-payment-resume.mjs';
import { privateDirectory, watched } from './helpers/approval-channel-world.mjs';
import { withOwnKeyObject } from './helpers/agent-signing.mjs';
import { commandOf, commandRows } from './helpers/delegated-command-world.mjs';
import { seamedSellerHost, transportPath, withDatabase } from './helpers/delegated-custody-fixture.mjs';
import { paidDelegatedHostWorld } from './helpers/delegated-host.mjs';
import { fetchAsHost } from './helpers/listener-host.mjs';
import { nativePaymentWorld } from './helpers/native-payment-wire-fixture.mjs';
import { INACTIVE_FORK_NETWORK_INFO } from './helpers/network-info.mjs';
import { assertUndecided, assertUnsigned } from './helpers/undecided-answer.mjs';

const { proposals: PROPOSALS, commitments: COMMITMENTS, payments: PAYMENTS, state: STATE } = DACS_SELLER_HTTP_PATHS;
// The host's lease of an open wire attempt (the native payment world's).
const ATTEMPT_LEASE_MS = 300_000;
// How long the seller keeps a payment command waiting before it answers that the payment is in progress.
const PAYMENT_ANSWER_WAIT_MS = 10_000;
const declined = () => Object.assign(new Error('TEST the operator declined the send'), { code: 'approval_required' });

// The seller's Deliverable journal and the native delivery capability made from it, over the node of the world `holder.native`
// names once it exists. `grant.send` ('declined' or 'open') answers each send approval, and `grant.broadcast = 'lost'` makes each
// broadcast fail with no answer and nothing applied; `record` keeps every wallet step, the
// signature and broadcast counts, and the payment admission the journal saw on each call, and runs `record.atSignatureApproval()`,
// when set, while a signature approval is asked, `record.atSendApproval()`, when set, before a send approval asks its
// authorization, and `record.afterBroadcast()`, when set, once the node has the broadcast CREATE. `path` is the journal's file. `withJournal(built)` gives a host start
// the capability and the journal's resume; `reopen()` closes the journal so the next host start opens it again. The host writes delivery
// evidence only when `deliveryEvidenceEnabled` is true.
function journalWallet(t, holder, { deliveryEvidenceEnabled = false } = {}) {
  const dir = holder.walletDirectory ?? realpathSync(mkdtempSync(join(tmpdir(), 'TEST-delivery-journal-')));
  const grant = { send: 'declined' }, record = { steps: [], sign: 0, broadcast: 0, admissions: [] };
  let journal = null;
  t.after(() => { journal?.close(); if (!holder.walletDirectory) rmSync(dir, { recursive: true, force: true }); });
  const node = () => holder.native.node, key = () => holder.native.sellerKey;
  // The node's storage CREATE of the Deliverable, carrying its delivery binding, signed by the seller's wallet key.
  const signedDeliverable = ({ logicalAddress, artifact, artifactKind, deliveryBinding }) => {
    const { content } = node().create(key(), { logicalAddress, artifact, artifactKind });
    content.data[1].metadata.deliveryBinding = structuredClone(deliveryBinding);
    content.gcr_edits[1].context.data = { variables: structuredClone(content.data[1]), metadata: structuredClone(content.data[1].metadata) };
    const hash = sha256Hex(JSON.stringify(content));
    return { signedTransaction: JSON.stringify({ hash, content, signature: { type: 'ed25519', data: key().signWallet(hash) } }), txHash: hash, nonce: content.nonce };
  };
  const open = () => createDeliverableWalletJournal({ path: join(dir, 'deliverable.sqlite'), readTimeoutMs: 5000,
    readNetworkInfo: async () => { record.admissions.push({ admission: readPaymentCreateAdmission(), delegated: readDelegatedPaymentCreate() }); return INACTIVE_FORK_NETWORK_INFO; },
    approveAhead: async () => { record.steps.push('approveAhead'); await record.atSignatureApproval?.(); return { approval: { release: async () => { record.steps.push('releaseSignature'); } } }; },
    signCreate: async (input, { authorize }) => { assert.equal(authorize(), true); await record.beforeSignature?.(input); record.sign++; record.steps.push('sign'); return signedDeliverable(input); },
    approveSendAhead: async (retained, { authorize }) => {
      await record.atSendApproval?.();
      record.steps.push({ approveSendAhead: authorize() });
      if (grant.send === 'declined') throw declined();
      return { approval: { release: async () => {} } };
    },
    broadcast: async ({ signedTransaction }) => {
      record.broadcast++; record.steps.push('broadcast');
      if (record.duringBroadcast) return record.duringBroadcast(signedTransaction);
      if (grant.broadcast === 'lost') throw new Error('TEST the broadcast answer was lost');
      node().receive(signedTransaction);
      await record.afterBroadcast?.();
    },
    readAccountNonce: async () => ({ nonce: node().accountNonce(key().address), blockHeight: node().blockHeight() }),
    readTransactionState: async ({ txHash }) => {
      record.onRead?.(txHash);
      return { state: node().transactionState(txHash), checkedThroughBlock: node().blockHeight() };
    } });
  // The Deliverable as the node reads it back, authenticated against the exact signed CREATE the journal kept.
  const readBack = async ({ logicalAddress, deliveryBinding }) => {
    if (grant.read === 'unavailable') throw new Error('TEST the node cannot read the Deliverable');
    const signedProjection = await journal.readSignedProjection({ logicalAddress });
    if (signedProjection === null) return { status: 'absent', reason: 'TEST the journal keeps no Deliverable CREATE' };
    const read = await node().reader.read(logicalAddress, { expectedWriter: key().claim, expectedArtifactKind: 'Deliverable', signedProjection, expectedDeliveryBinding: deliveryBinding });
    return read.status === 'present' ? { status: 'present', artifact: read.artifact, receipt: read.receipt, signedProjection, demosEvidence: read.demosEvidence }
      : { status: 'absent', reason: 'TEST the Deliverable did not read back' };
  };
  const withJournal = (built) => {
    journal ??= open();
    const nativeDemDelivery = createNativeDemDeliveryCapability({ authority: 'TEST-delivery-journal', submitAuthorized: journal.submitAuthorized, read: readBack,
      reconcile: async (input) => { const read = await readBack(input); return read.status === 'present' ? { status: 'complete', reconciliationId: read.receipt.transactionRef.value, observedAt: read.receipt.observedAt } : read; },
      verifyReceipt: async ({ logicalAddress, report, receipt, receiptContentHash, deliveryBinding, signedProjection }) => node().reader.verifyReceipt({ receipt, logicalAddress, artifact: report,
        expectedWriter: key().claim, artifactKind: 'Deliverable', deliveryBinding, receiptContentHash, signedProjection: signedProjection ?? await journal.readSignedProjection({ logicalAddress }) }) });
    return { ...built, deliveryEvidenceEnabled, nativeDemDelivery, resumeDeliverableCreate: journal.resume };
  };
  const reopen = () => { journal.close(); journal = null; };
  return { grant, record, withJournal, reopen, journal: () => journal, path: join(dir, 'deliverable.sqlite') };
}

// The controlled delegated host: the real delegated host world, its Deliverable signed through the journal wallet above, whose
// send approval starts declined. `scopeOf(jobId)` is the journal's resume scope of the job's Deliverable CREATE. `keyed(built)` gives each
// host start its key object, the world's own by default.
async function controlledDelegatedPaymentWorld(t, { keyed = (built) => built, nativeOptions, dir, ...options } = {}) {
  const holder = { native: null, walletDirectory: dir ?? nativeOptions?.directories?.wallet }, wallet = journalWallet(t, holder, options);
  const w = await paidDelegatedHostWorld(t, { nativeOptions, capabilities: (built) => wallet.withJournal(keyed(built)) });
  holder.native = w.native;
  const scopeOf = (jobId) => wallet.journal().readWithheldCreateScope({ logicalAddress: `dacs4:deliverable:${jobId}`, jobId, expectedJournalId: wallet.journal().journalId });
  return { ...w, wallet, scopeOf, rows: () => commandRows({ path: transportPath(w.native.dataDirectory) }) };
}
// The same host of a seller that brings a key object of its own, which signs any answer. The cases in this world are about the buyer's
// explicit resume after a signed suspension: the key of this package signs none, and the command path reads one a seller's own key signed.
const ownKeyPaymentWorld = (t, options) => controlledDelegatedPaymentWorld(t, { ...options, keyed: withOwnKeyObject });

// The ordinary host: the native payment world, no delegated sessions, its Deliverable signed through the journal wallet above.
// `agent()` is the seller agent of the host started last.
async function controlledOrdinaryPaymentWorld(t) {
  const holder = { native: null, agent: null }, wallet = journalWallet(t, holder);
  const seamed = await seamedSellerHost(t, { handlerOptions: (agent, options) => { holder.agent = agent; return options; } });
  holder.native = await nativePaymentWorld(t, { startHost: ({ dataDirectory, buildCapabilities }) => seamed.startSellerHost({ dataDirectory,
    buildCapabilities: async (lease) => wallet.withJournal(await buildCapabilities(lease)) }) });
  return { native: holder.native, wallet, agent: () => holder.agent };
}

// Sends the world's body of `route` for session `s` under `requestId`.
const send = async (w, s, route, requestId = `TEST-${route.split('/').pop()}-${s.jobId}`) => w.command(s, { route, requestId, payload: await w.payload(s, route) });
// A session whose proposal and commitment were answered 200, and whose buyer made the transfer.
async function paidReady(w) {
  const s = await w.session();
  for (const route of [PROPOSALS, COMMITMENTS]) { const answer = await send(w, s, route); assert.equal(answer.status, 200, `${route}: ${answer.text}`); }
  w.paymentTransfer(s);
  return s;
}
const effects = (w) => ({ sign: w.wallet.record.sign, broadcast: w.wallet.record.broadcast, responseSignatures: w.counts.responseSignatures, ...w.counts.baseCalls });
const admitted = (w, jobId) => w.wallet.record.admissions.filter(({ admission }) => admission?.jobId === jobId);
// The payment command of `s` under `requestId` with `payload`, as the world sends it.
const paymentBody = (s, requestId, payload) => commandOf(s, { requestId, route: PAYMENTS, payload, scope: { agreementHash: s.agreementHash } });
// Sends the payment command of `s` under `requestId` again and asserts that the Base refuses the request it has seen before. That is an
// undecided answer, which is not signed: the order is as `before` and the row stays pending with no answer and no resume scope.
async function assertRepeatUndecided(w, s, { requestId, payload, before }, leg) {
  const kept = effects(w);
  await assertUndecided(w, { body: paymentBody(s, requestId, payload), answer: await w.command(s, { route: PAYMENTS, requestId, payload }), base: [409, 'peer_request_replayed'], before }, leg);
  const { state, text, scope } = rowOf(w, requestId);
  assert.deepEqual([state, text, scope], ['pending', null, null], leg);
  assert.deepEqual(effects(w), kept, `${leg}: dispatched to no Base method, and nothing is signed or sent`);
}
/**
 * A paid session `s` whose first payment command `requestId` met a send approval the operator declined. Its answer names the withheld
 * CREATE as its cause and decides nothing, so it is not signed: what is held for the order and the seller's wallet are as they were when
 * the approval was asked, the order is as the payment left it, and the row stays pending with no answer. Returns `{ s, requestId, body, scope, asked, order }`: the payload sent, the journal's
 * resume scope of the kept CREATE, what the key was asked to sign and the order's state.
 */
async function withheldPayment(w, ready) {
  const s = ready ?? await paidReady(w), requestId = `TEST-payment-${s.jobId}`, body = await w.payload(s, PAYMENTS);
  let approval = null;
  w.wallet.record.atSendApproval = () => { w.wallet.record.atSendApproval = null; approval = w.order(s.jobId); };
  const answer = await send(w, s, PAYMENTS, requestId), { state: order } = w.asked.at(-1);
  // The payment notes the declined approval in its own record before it answers; everything else is as it was.
  assert.deepEqual({ ...order, order: approval.order }, approval, 'what is held for the order and the seller\'s wallet');
  const asked = await assertUndecided(w, { body: paymentBody(s, requestId, body), answer, base: [503, 'seller_stopped'], before: order }, 'the withheld payment');
  assert.equal(asked.answer.cause, 'explicit_resume_required');
  const { state, text, scope: kept } = rowOf(w, requestId);
  assert.deepEqual([state, text, kept], ['pending', null, null], 'the row keeps no answer and no resume scope');
  return { s, requestId, body, scope: await w.scopeOf(s.jobId), asked, order };
}

// Run just the first payment in a fresh seller process over the buyer's existing session. Only the scripted node and
// counters cross back to the parent. The seller's command, wire attempt and signed bytes must all survive on disk.
if (process.argv[2] === 'stop-at-first-send') {
  const { dir, nativeOptions, command, snapshot } = deserialize(readFileSync(0));
  const w = await controlledDelegatedPaymentWorld({ mock, after() {} }, { dir, nativeOptions });
  w.wallet.record.atSendApproval = () => {
    const { sign, broadcast } = w.wallet.record;
    writeFileSync(snapshot, serialize({ sign, broadcast, node: w.native.node.retain() }));
    process.kill(process.pid, 'SIGKILL');
  };
  const post = fetchAsHost({ authority: new URL(w.native.listing.seller.publicEndpoint).host });
  const reply = await post(`${w.native.host().url}/dacs/v1/sessions/commands`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: canonicalize(command) });
  assert.fail(await reply.text());
}

// The explicit resume scope pointer of `scope` as its request header value, and as the header itself.
const scopeText = (scope) => Buffer.from(canonicalize(scope), 'utf8').toString('base64url');
const pointer = (scope) => ({ [EXPLICIT_RESUME_SCOPE_HEADER]: scopeText(scope) });
// A payment command of `s` under `requestId` with `body` (the session's payment body by default), carrying `scope`'s pointer unless
// `scope` is null: the buyer's explicit resume when it names the suspended CREATE.
const payWith = async (w, s, scope, requestId, body) => w.command(s, { route: PAYMENTS, requestId, payload: body ?? await w.payload(s, PAYMENTS),
  headers: scope === null ? {} : pointer(scope) });
const causeOf = (answer) => answer.json?.result?.answer?.cause;

// A signed Agreement state read of `s` under `requestId` for `identity` (the session's own transport identity by default), with `headers`.
const stateRead = async (w, s, requestId, { identity, headers } = {}) => w.command(s, { route: STATE, requestId,
  payload: { transportIdentity: identity ?? (await w.payload(s, PROPOSALS)).transportIdentity }, headers });
const rowOf = (w, requestId) => w.rows().find((row) => row.requestId === requestId);

// Both processes use the same rail authority and the same seller key policy.
function broadcastWorld(t, nativeOptions, initial) {
  return initial === 'pending' ? controlledDelegatedPaymentWorld(t, { nativeOptions }) : ownKeyPaymentWorld(t, { nativeOptions });
}

if (process.argv[2] === 'stop-in-payment-broadcast') {
  await stopInPaymentBroadcast(deserialize(readFileSync(0)));
  assert.fail('the delegated command must reach its broadcast');
}

async function interruptedPayment(t, initial) {
  const directories = { data: privateDirectory(t), wallet: privateDirectory(t) };
  const nativeOptions = { directories, stewardTag: 'TEST-payment-broadcast' };
  const checkpoint = join(directories.wallet, 'broadcast.bin');
  const child = spawnSync(process.execPath, ['--experimental-vm-modules', fileURLToPath(import.meta.url), 'stop-in-payment-broadcast'],
    { input: serialize({ nativeOptions, checkpoint, initial }), encoding: 'utf8', timeout: 60000 });
  assert.ifError(child.error);
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const saved = deserialize(readFileSync(checkpoint));
  const w = await broadcastWorld(t, { ...nativeOptions, retained: saved.retained }, initial);
  return { w, saved };
}

test('a delegated HTTP payment killed inside broadcast reads back its CREATE after restart', async (t) => {
  const { w, saved } = await interruptedPayment(t, 'suspended');
  await paymentReadback(w, saved, 1);
  assert.deepEqual([saved.sign, saved.broadcast, w.wallet.record.sign, w.wallet.record.broadcast], [1, 1, 0, 0]);
  const contended = await interruptedPayment(t, 'contended');
  await paymentReadback(contended.w, contended.saved, 2);
  const { sign, broadcast } = contended.w.wallet.record;
  assert.deepEqual([contended.saved.sign, contended.saved.broadcast, sign, broadcast], [1, 1, 0, 0]);
});

test('a buyer resumes a pending payment by its saved ID after a broadcast interruption and reads back one delivery', async (t) => {
  const { w, saved } = await interruptedPayment(t, 'pending');
  const { session, scope, requestId, resumeId, body } = saved;
  const post = retainedCommand(w, session);
  const lookup = () => post(resumeId, PAYMENTS, body, { [REPLAY_ONLY_HEADER]: '1' });
  const original = rowOf(w, requestId), resume = rowOf(w, resumeId);
  assert.deepEqual([original.state, original.resumedBy, resume.state, resume.text], ['resuming', resumeId, 'pending', null]);
  assert.equal(resume.pointer, canonicalize(scope));
  sendingMarker(w, scope, session.jobId);
  w.wallet.grant.send = 'open';
  const replay = await post(resumeId, PAYMENTS, body, pointer(scope));
  assert.deepEqual([replay.status, refusalOf(replay), replay.peerHeader, replay.derivedHeader], [503, 'operation_uncertain', null, null]);
  const held = await lookup();
  assert.deepEqual([held.status, held.json.result?.answer], [200, { status: 'held', reason: 'payment_in_progress' }]);
  assert.deepEqual([rowOf(w, requestId), rowOf(w, resumeId)], [original, resume]);
  await paymentReadback(w, saved, 1);
  const result = await lookup(), delivery = result.json.result?.answer?.delivery;
  assert.deepEqual([result.status, result.json.request?.requestId, delivery?.status, delivery?.logicalAddress], [200, resumeId, 'delivery-ready', scope.lane]);
  assert.equal(delivery.anchorReceipt.transactionRef.value, scope.hash);
  assert.deepEqual([saved.sign, saved.broadcast, w.wallet.record.sign, w.wallet.record.broadcast], [1, 1, 0, 0]);
});

test('a withheld delegated payment gives a signed suspension', async (t) => {
  const w = await ownKeyPaymentWorld(t), s = await paidReady(w), requestId = `TEST-payment-${s.jobId}`;
  const answer = await send(w, s, PAYMENTS, requestId);
  assert.equal(answer.status, 503, answer.text);
  assert.deepEqual(Object.keys(answer.json.result.answer).sort(), ['cause', 'error', 'message'], answer.text);
  assert.deepEqual([answer.json.result.answer.error, answer.json.result.answer.cause], ['seller_stopped', 'explicit_resume_required']);
  await w.verifyPeer(answer.text, answer.peerHeader);
  assert.deepEqual([answer.json.request.jobId, answer.json.request.agreementHash, answer.json.request.route], [s.jobId, s.agreementHash, PAYMENTS], 'the answer names the Agreement it suspends');
  assert.equal(rowOf(w, requestId).state, 'suspended');
  await assertWithheldCreate(w, s, requestId, await w.scopeOf(s.jobId));
});

async function assertWithheldCreate(w, s, requestId, scope) {
  assert.deepEqual(w.wallet.record.steps, ['approveAhead', 'sign', 'releaseSignature', { approveSendAhead: true }],
    'one signature, kept, then the send approval refused while the seller\'s own authorization still holds; nothing broadcast');
  assert.deepEqual(admitted(w, s.jobId).map(({ admission, delegated }) => [admission.mode, delegated]), admitted(w, s.jobId).map(() => ['delegated', { jobId: s.jobId, explicitResumeScope: null }]),
    'the journal saw the delegated admission of this job on every call');
  const kept = await w.wallet.journal().readSignedProjection({ logicalAddress: `dacs4:deliverable:${s.jobId}` });
  assert.deepEqual(scope, { operationId: w.wallet.journal().journalId, lane: `dacs4:deliverable:${s.jobId}`, hash: kept.hash }, 'the journal keeps the CREATE and its resume scope');
  assert.equal(w.createsAt(`dacs4:deliverable:${s.jobId}`), 0, 'the node has no Deliverable');
  const others = w.rows().filter((row) => row.requestId !== requestId);
  assert.ok(others.length > 0 && others.every((row) => row.state === 'completed' && row.scope === null), 'a completed row keeps none');
}

test('a withheld delegated payment is an undecided answer, which is not signed, and its CREATE stays kept and unsent', async (t) => {
  const w = await controlledDelegatedPaymentWorld(t), { s, requestId, body, scope, asked, order } = await withheldPayment(w);
  assert.deepEqual(Object.keys(asked.answer).sort(), ['cause', 'error', 'message']);
  assert.deepEqual([asked.answer.error, asked.answer.cause], ['seller_stopped', 'explicit_resume_required']);
  assert.deepEqual([asked.request.jobId, asked.request.agreementHash, asked.request.route], [s.jobId, s.agreementHash, PAYMENTS], 'the Base\'s answer names the Agreement it suspends');
  await assertWithheldCreate(w, s, requestId, scope);

  const before = effects(w);
  await assertRepeatUndecided(w, s, { requestId, payload: body, before: order }, 'an unscoped retry');
  assert.deepEqual(await w.scopeOf(s.jobId), scope, 'a retry keeps the scope');

  // The ordinary payment route of a delegated host is refused before any agent call.
  const fetch = fetchAsHost({ authority: new URL(w.native.listing.seller.publicEndpoint).host });
  const direct = await fetch(`${w.native.host().url}${PAYMENTS}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(await w.payload(s, PAYMENTS)) });
  assert.deepEqual([direct.status, (await direct.json()).error], [403, 'seller_session_identity_required']);
  assert.deepEqual(effects(w), before, 'neither payment entry is called');
  assert.deepEqual([w.counts.baseCalls.submitPayment, w.counts.baseCalls.submitDelegatedPayment], [0, 1]);
});

test('a lookup of an ended payment with a withheld CREATE returns an unsigned stop', async (t) => {
  const w = await controlledDelegatedPaymentWorld(t), { s, requestId, body, scope, order } = await withheldPayment(w), before = effects(w), row = rowOf(w, requestId);
  const looked = await w.command(s, { route: PAYMENTS, requestId, payload: body, headers: { 'x-dacs-replay-only': '1' } });
  assert.deepEqual([looked.status, refusalOf(looked), looked.peerHeader, looked.derivedHeader], [503, 'seller_stopped', null, null]);
  assert.match(looked.json.message, /^explicit_resume_required:/);
  assert.deepEqual([effects(w), rowOf(w, requestId), w.order(s.jobId), await w.scopeOf(s.jobId)], [before, row, order, scope], 'the lookup changes nothing');
});

test('a payment command for another claim under a withheld CREATE meets the withheld suspension, an undecided answer that is not signed', async (t) => {
  const w = await controlledDelegatedPaymentWorld(t), s = await paidReady(w);
  // The job's first claim reaches the journal as a delegated payment and keeps its Deliverable CREATE withheld before any broadcast.
  const payload = await w.payload(s, PAYMENTS);
  const first = await withDelegatedPaymentCreate({ jobId: s.jobId, explicitResumeScope: null }, () => w.agent().submitDelegatedPayment(payload))
    .then((answer) => ({ answer }), (error) => ({ error }));
  const withheld = await w.scopeOf(s.jobId);
  assert.notEqual(withheld, null, `the first claim's CREATE is withheld: ${first.error?.code ?? 'no refusal'}`);
  // A delegated command for the same job naming another transaction is answered the withheld suspension, which names no resume scope.
  const requestId = `TEST-payment-conflict-${s.jobId}`, body = { ...(await w.payload(s, PAYMENTS)), txHash: 'ab'.repeat(32) }, before = w.order(s.jobId);
  const refusal = await w.command(s, { route: PAYMENTS, requestId, payload: body });
  const asked = await assertUndecided(w, { body: paymentBody(s, requestId, body), answer: refusal, base: [503, 'seller_stopped'], before, first: true }, 'another claim');
  assert.equal(asked.answer.cause, 'explicit_resume_required');
  const row = rowOf(w, requestId);
  assert.deepEqual([row.state, row.text, row.scope], ['pending', null, null], 'the command keeps no answer and no resume scope of its own');
  await assertRepeatUndecided(w, s, { requestId, payload: body, before: w.order(s.jobId) }, 'a repeat');
  assert.deepEqual(await w.scopeOf(s.jobId), withheld, 'the first claim\'s CREATE stays withheld');
});

test('a delegated payment whose reservation ended refuses before signing', async (t) => {
  const w = await controlledDelegatedPaymentWorld(t), s = await paidReady(w);
  // The attempt's lease ends while the signature approval is asked, after the command was admitted.
  w.wallet.record.atSignatureApproval = () => { w.wallet.record.atSignatureApproval = null; w.advance(ATTEMPT_LEASE_MS + 1); };
  const answer = await send(w, s, PAYMENTS);
  assert.notEqual(answer.status, 200, answer.text);
  assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [0, 0], 'nothing signed or sent');
  assert.equal(await w.wallet.journal().readSignedProjection({ logicalAddress: `dacs4:deliverable:${s.jobId}` }), null, 'no journal row');
  assert.deepEqual(w.wallet.record.steps, ['approveAhead', 'releaseSignature'], 'the unused signature approval is released');
});

test('a payment left open reconciles under the admission of its route', async (t) => {
  // Delegated: the withheld payment's attempt ended with no outcome; a second command for the same claim reconciles it inside its
  // own delegated admission, and the retained CREATE is still sent only on the buyer's explicit resume.
  const w = await ownKeyPaymentWorld(t), s = await paidReady(w);
  const first = await send(w, s, PAYMENTS);
  assert.equal(first.json.result.answer.cause, 'explicit_resume_required', first.text);
  w.wallet.grant.send = 'open';
  w.advance(ATTEMPT_LEASE_MS + 1);
  const seen = w.wallet.record.admissions.length, before = effects(w);
  const second = await send(w, s, PAYMENTS, `TEST-payment-again-${s.jobId}`);
  assert.deepEqual([second.status, second.json.result.answer.cause], [503, 'explicit_resume_required'], second.text);
  await w.verifyPeer(second.text, second.peerHeader);
  const reached = w.wallet.record.admissions.slice(seen);
  assert.ok(reached.length > 0, 'the reconciliation reached the journal');
  assert.deepEqual(reached, reached.map(() => ({ admission: { mode: 'delegated', jobId: s.jobId }, delegated: { jobId: s.jobId, explicitResumeScope: null } })));
  assert.deepEqual(effects(w), { ...before, responseSignatures: before.responseSignatures + 1 }, 'reconciled through the open attempt: no Base route call, signature or send');
  assert.notEqual(await w.scopeOf(s.jobId), null, 'the CREATE is still withheld');

  // Delegated, left open by a resume whose host died after the broadcast: once the open attempt's lease ends, a new command reconciles
  // it inside its own delegated admission with no scope, and reads the sent CREATE back.
  const lost = await controlledDelegatedPaymentWorld(t), cut = await pendingPayment(lost);
  await resumeCutByCrash(lost, cut, RESUME_CUTS.after);
  assert.deepEqual(wireAttempts(lost, cut.s.jobId), [ENDED_WITH_NO_OUTCOME, null], 'the resume\'s attempt is open');
  lost.advance(ATTEMPT_LEASE_MS + 1);
  const seenLost = lost.wallet.record.admissions.length;
  const readBack = await payWith(lost, cut.s, null, `TEST-payment-again-${cut.s.jobId}`, cut.body);
  assert.equal(readBack.status, 200, readBack.text);
  const reachedLost = lost.wallet.record.admissions.slice(seenLost);
  assert.deepEqual(reachedLost, reachedLost.map(() => ({ admission: { mode: 'delegated', jobId: cut.s.jobId }, delegated: { jobId: cut.s.jobId, explicitResumeScope: null } })));
  assert.deepEqual(wired(lost), { sign: 1, broadcast: 1, submitPayment: 0 }, 'read back, never signed or sent again');

  // Ordinary: a direct payment whose send approval was refused once is reconciled by the same request with no admission of its
  // own, which enters direct: the kept bytes are sent once with no second signature.
  const o = await controlledOrdinaryPaymentWorld(t), p = await o.native.purchase(), txHash = p.pay();
  const held = await p.claim(txHash).then((answer) => ({ answer }), (error) => ({ error }));
  assert.deepEqual([o.wallet.record.sign, o.wallet.record.broadcast], [1, 0], JSON.stringify(held));
  o.wallet.grant.send = 'open';
  o.native.advance(ATTEMPT_LEASE_MS + 1);
  const seenDirect = o.wallet.record.admissions.length;
  const resent = await p.claim(txHash);
  assert.deepEqual([resent.delivery?.status, resent.delivery?.reason], ['held', 'the kept signed Deliverable CREATE was answered rebroadcast; its readback is awaited'], JSON.stringify(resent));
  assert.deepEqual([o.wallet.record.sign, o.wallet.record.broadcast], [1, 1], 'the kept CREATE sent once, never signed again');
  const paid = await p.claim(txHash);
  assert.equal(paid.delivery?.status, 'delivery-ready', JSON.stringify(paid));
  assert.deepEqual([o.wallet.record.sign, o.wallet.record.broadcast], [1, 1], 'read back, not sent again');
  const direct = o.wallet.record.admissions.slice(seenDirect);
  assert.deepEqual(direct, direct.map(() => ({ admission: { mode: 'direct', jobId: p.jobId }, delegated: null })));
});

test('an ordinary paid route reaches the guarded Deliverable journal, also for a CREATE a delegated host withheld with an undecided answer that is not signed', async (t) => {
  const o = await controlledOrdinaryPaymentWorld(t), p = await o.native.purchase();
  o.wallet.grant.send = 'open';
  const paid = await p.claim(p.pay());
  assert.equal(paid.delivery?.status, 'delivery-ready', JSON.stringify(paid));
  assert.deepEqual([o.wallet.record.sign, o.wallet.record.broadcast], [1, 1]);
  const admissions = o.wallet.record.admissions.filter(({ admission }) => admission !== null);
  assert.ok(admissions.length > 0 && admissions.length === o.wallet.record.admissions.length, 'every journal call had an admission');
  assert.deepEqual(admissions, admissions.map(() => ({ admission: { mode: 'direct', jobId: p.jobId }, delegated: null })));
  const scope = await o.wallet.journal().readWithheldCreateScope({ logicalAddress: `dacs4:deliverable:${p.jobId}`, jobId: p.jobId, expectedJournalId: o.wallet.journal().journalId });
  assert.equal(scope, null, 'a direct CREATE keeps no delegated marker');

  // A CREATE a delegated host withheld, reopened on an ordinary host with no delegated sessions: the buyer's signed payment request to
  // the ordinary payment route reaches the marker gate and is held for the buyer's explicit resume, with nothing signed or sent.
  const w = await controlledDelegatedPaymentWorld(t), { s, scope: withheld } = await withheldPayment(w);
  w.wallet.reopen();
  await w.restartOrdinary();
  w.wallet.grant.send = 'open';
  const entry = await (await w.native.purchase({ resume: s.jobId })).claimOnWire(s.txHash);
  assert.deepEqual([entry.status, entry.body.delivery?.status, entry.body.delivery?.reason?.split(':')[0]], [200, 'held', 'explicit_resume_required'], entry.text);
  assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [1, 0], 'no new signature and nothing sent');
  assert.deepEqual(w.wallet.record.admissions.at(-1), { admission: { mode: 'direct', jobId: s.jobId }, delegated: null }, 'the direct payment entered the journal under its own admission');
  assert.deepEqual(await w.scopeOf(s.jobId), withheld, 'the CREATE is still withheld');
});

test('an ordinary payment whose wallet journal answers pending keeps its progress answer', async (t) => {
  const o = await controlledOrdinaryPaymentWorld(t), p = await o.native.purchase(), txHash = p.pay();
  const held = await p.claim(txHash).then((answer) => ({ answer }), (error) => ({ error }));
  assert.deepEqual([o.wallet.record.sign, o.wallet.record.broadcast], [1, 0], JSON.stringify(held));
  // The kept CREATE is sent once and its broadcast answer is lost: the wallet journal answers pending for the same bytes.
  o.wallet.grant.send = 'open';
  o.wallet.grant.broadcast = 'lost';
  o.native.advance(ATTEMPT_LEASE_MS + 1);
  const pending = await p.claim(txHash);
  assert.deepEqual([pending.delivery?.status, pending.delivery?.reason?.split(':')[0]],
    ['held', 'the kept signed Deliverable CREATE was answered pending; its readback is awaited'], JSON.stringify(pending));
  assert.equal(Object.hasOwn(pending.delivery, 'sendUnresolved'), false, 'the ordinary answer keeps its progress shape');
  assert.deepEqual([o.wallet.record.sign, o.wallet.record.broadcast], [1, 1], 'the kept CREATE is sent once, never signed again');
});

test('a retained paid CREATE, withheld with an undecided answer that is not signed, reaches journal recovery after a clean restart', async (t) => {
  // Delegated: the withheld CREATE survives one clean restart of the host and its journal, and only its exact scope sends it.
  const w = await controlledDelegatedPaymentWorld(t), { s } = await withheldPayment(w), other = await w.session();
  w.wallet.reopen();
  await w.restart();
  const agent = w.agent(), body = await w.payload(s, PAYMENTS), scope = await w.scopeOf(s.jobId);
  const resumed = (jobId, resumeScope) => agent.withPaymentResume({ jobId, scope: resumeScope }, () => agent.submitDelegatedPayment(body));
  // The seller's own direct recovery reaches the withheld marker and is held for the buyer's explicit resume, sending nothing.
  w.wallet.grant.send = 'open';
  const direct = await agent.resume({ jobId: s.jobId });
  assert.deepEqual([direct.delivery?.status, direct.delivery?.reason?.split(':')[0]], ['held', 'explicit_resume_required'], JSON.stringify(direct.delivery));
  assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [1, 0], 'a direct recovery sends no withheld CREATE');
  assert.deepEqual(w.wallet.record.admissions.at(-1), { admission: { mode: 'direct', jobId: s.jobId }, delegated: null });
  Object.assign(w.wallet.grant, { send: 'open', broadcast: 'lost' });
  await assert.rejects(agent.submitDelegatedPayment(body), { code: 'session_scope_refused' }, 'no delegated admission');
  await assert.rejects(resumed(other.jobId, null), { code: 'session_scope_refused' }, 'the admission of another job');
  await assert.rejects(resumed(other.jobId, scope), { code: 'session_scope_refused' }, 'a scope of another job');
  assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [1, 0], 'nothing signed or sent for a refused admission');
  const sent = await resumed(s.jobId, scope);
  assert.equal(sent.delivery?.status, 'held', JSON.stringify(sent));
  assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [1, 1], 'the retained bytes sent once, with no second signature');
  assert.deepEqual(w.wallet.record.admissions.at(-1), { admission: { mode: 'delegated', jobId: s.jobId }, delegated: { jobId: s.jobId, explicitResumeScope: scope } });
  // That send's answer was lost: it may have reached the node, so it is read back only.
  assert.equal(await w.scopeOf(s.jobId), null);
  assert.equal((await resumed(s.jobId, null)).delivery?.status, 'held');
  await assert.rejects(resumed(s.jobId, scope), { code: 'session_scope_refused' }, 'the scope cannot send it again');
  assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [1, 1], 'read back only');

  // Direct: the seller's own recovery of a kept CREATE whose send approval was refused sends the same bytes once after a restart.
  const o = await controlledOrdinaryPaymentWorld(t), p = await o.native.purchase(), txHash = p.pay();
  await p.claim(txHash).catch(() => {});
  assert.deepEqual([o.wallet.record.sign, o.wallet.record.broadcast], [1, 0]);
  o.wallet.reopen();
  await o.native.restart();
  o.wallet.grant.send = 'open';
  await assert.rejects(withDelegatedPaymentCreate({ jobId: p.jobId, explicitResumeScope: null }, () => o.agent().resume({ jobId: p.jobId })), { code: 'session_scope_refused' },
    'the seller\'s recovery never runs inside a delegated admission');
  assert.equal(o.wallet.record.broadcast, 0);
  const recovered = await o.agent().resume({ jobId: p.jobId });
  assert.deepEqual([recovered.delivery?.status, o.wallet.record.sign, o.wallet.record.broadcast], ['held', 1, 1], JSON.stringify(recovered));
  assert.deepEqual(o.wallet.record.admissions.at(-1), { admission: { mode: 'direct', jobId: p.jobId }, delegated: null });
});

const refusalOf = (answer) => answer.json?.result?.answer?.error ?? answer.json?.error;
// Asserts the signed answer of a payment command that met its own payment's live attempt: the payment is in progress.
async function assertInProgress(w, answer) {
  assert.deepEqual([answer.status, answer.json.result?.answer], [200, { status: 'held', reason: 'payment_in_progress' }], answer.text);
  await w.verifyPeer(answer.text, answer.peerHeader);
}
// The payment reservations of `jobId` in the transport store, oldest first.
const paymentReservations = (w, jobId) => withDatabase(transportPath(w.native.dataDirectory), (db) => db.prepare('SELECT state FROM kit_reservations WHERE jobId = ? AND route = ? ORDER BY rowid')
  .all(jobId, PAYMENTS).map(({ state }) => state));
// The attempts of the job's payment operation in the host's wire journal, oldest first: null for an attempt still open, else its end
// record `{ superseded, outcome }` (outcome null when it ended with none).
function wireAttempts(w, jobId) {
  const directory = join(w.native.dataDirectory, 'wire-journal'), names = readdirSync(directory);
  const operationId = sha256Hex(canonicalize({ seller: w.native.listing.seller.identity.presentedBy, jobId, path: PAYMENTS }));
  const attempts = [];
  for (let n = 0; names.includes(`o-${operationId}-${n}`); n++) {
    const end = names.includes(`o-${operationId}-${n}.end`) ? JSON.parse(readFileSync(join(directory, `o-${operationId}-${n}.end`), 'utf8')) : null;
    attempts.push(end === null ? null : { superseded: end.superseded, outcome: end.outcome });
  }
  return attempts;
}
const ENDED_WITH_NO_OUTCOME = { superseded: false, outcome: null };
// A process that dies at this point writes nothing more. `crashHere(w)` makes the host's transport store and wire journal refuse every
// later write, and returns `back()`, which makes them writable again for the restarted host. The request in flight then fails with its
// effects so far in place, and nothing it would have saved after them is saved.
function crashHere(w) {
  const directories = [join(w.native.dataDirectory, 'transport'), join(w.native.dataDirectory, 'wire-journal')];
  const modes = (mode, fileMode) => { for (const directory of directories) { for (const name of readdirSync(directory)) chmodSync(join(directory, name), fileMode); chmodSync(directory, mode); } };
  modes(0o500, 0o400);
  return () => modes(0o700, 0o600);
}
// A paid session whose first payment command `requestId` was suspended: `{ s, requestId, answer, body, scope }`.
async function suspendedPayment(w, ready) {
  const s = ready ?? await paidReady(w), requestId = `TEST-payment-${s.jobId}`, body = await w.payload(s, PAYMENTS);
  const answer = await send(w, s, PAYMENTS, requestId);
  assert.deepEqual([answer.status, causeOf(answer)], [503, 'explicit_resume_required'], answer.text);
  return { s, requestId, answer, body, scope: await w.scopeOf(s.jobId) };
}
// Holds the next send approval until `release()`. `reachedBefore(work)` resolves true once the approval waits, or false when the
// promise `work` settles first.
function holdNextSendApproval(w) {
  let reach, release;
  const reached = new Promise((resolve) => { reach = resolve; }), released = new Promise((resolve) => { release = resolve; });
  w.wallet.record.atSendApproval = () => { w.wallet.record.atSendApproval = null; reach(); return released; };
  return { release, reachedBefore: (work) => Promise.race([reached.then(() => true), work.then(() => false, () => false)]) };
}

async function paymentHint(w, s) {
  const read = await stateRead(w, s, `TEST-state-resume-${s.jobId}`);
  assert.equal(read.status, 200, read.text);
  await w.verifyPeer(read.text, read.peerHeader);
  const { path, ...scope } = read.json.result.answer.resumeHint;
  assert.equal(path, PAYMENTS);
  assert.deepEqual(scope, await w.scopeOf(s.jobId));
  return scope;
}

async function pendingPayment(w) {
  const { s, requestId, body } = await withheldPayment(w);
  return { s, requestId, body, scope: await paymentHint(w, s) };
}

function assertPaidOnce(w, s) {
  assert.deepEqual([w.counts.buyerTransfers, w.wallet.record.sign, w.wallet.record.broadcast, w.createsAt(`dacs4:deliverable:${s.jobId}`)], [1, 1, 1, 1]);
}

test('a pending payment resumes the retained Deliverable from signed state', async (t) => {
  const w = await controlledDelegatedPaymentWorld(t), { s, body } = await withheldPayment(w);
  const scope = await paymentHint(w, s);
  w.wallet.grant.send = 'open';
  const resumed = await payWith(w, s, scope, `TEST-resume-${s.jobId}`, body);
  assert.equal(resumed.status, 200, resumed.text);
  await w.verifyPeer(resumed.text, resumed.peerHeader);
  const later = await payWith(w, s, null, `TEST-read-${s.jobId}`, body);
  assert.deepEqual([later.status, later.json.result?.answer.delivery?.status], [200, 'delivery-ready'], later.text);
  assertPaidOnce(w, s);
});

for (const step of ['a restart', 'the attempt lease', 'a second declined send']) {
  test(`a pending payment resumes once after ${step}`, async (t) => {
    const w = await controlledDelegatedPaymentWorld(t), { s, body } = await withheldPayment(w);
    if (step === 'a restart') { w.wallet.reopen(); await w.restart(); }
    if (step === 'the attempt lease') w.advance(ATTEMPT_LEASE_MS + 1);
    const scope = await paymentHint(w, s);
    if (step === 'a second declined send') {
      const id = `TEST-declined-${s.jobId}`, answer = await payWith(w, s, scope, id, body);
      assert.deepEqual([answer.status, refusalOf(answer), answer.peerHeader, rowOf(w, id).state], [503, 'operation_uncertain', null, 'pending']);
      // An unsigned decline leaves a live request owning the payment until expiry.
      const rows = w.rows(), early = await payWith(w, s, scope, 'TEST-before-expiry', body);
      assert.deepEqual([early.status, refusalOf(early)], [503, 'operation_uncertain'], early.text);
      assert.deepEqual(w.rows(), rows);
      w.advance(rowOf(w, id).expiresAt - w.native.clock() + 1);
    }
    assert.deepEqual([w.counts.buyerTransfers, w.wallet.record.sign, w.wallet.record.broadcast], [1, 1, 0]);
    w.wallet.grant.send = 'open';
    const sent = await payWith(w, s, scope, `TEST-send-${s.jobId}`, body);
    assert.equal(sent.status, 200, sent.text);
    await w.verifyPeer(sent.text, sent.peerHeader);
    assertPaidOnce(w, s);
  });
}

async function stoppedAtFirstApproval(t) {
  let w;
  t.after(() => w?.native.host().close());
  const nativeOptions = { directories: { data: privateDirectory(t), wallet: privateDirectory(t) }, stewardTag: 'TEST-first-approval' };
  w = await controlledDelegatedPaymentWorld(t, { nativeOptions });
  const s = await paidReady(w), dir = dirname(w.wallet.path);
  const requestId = 'TEST-first-payment', body = await w.payload(s, PAYMENTS), snapshot = join(dir, 'approval');
  await w.native.host().close();
  w.wallet.reopen();
  const child = spawnSync(process.execPath, ['--experimental-vm-modules', fileURLToPath(import.meta.url), 'stop-at-first-send'], {
    timeout: 60000, input: serialize({ dir, nativeOptions: { ...nativeOptions, retained: w.native.retain() }, command: paymentBody(s, requestId, body), snapshot }) });
  assert.ifError(child.error);
  assert.equal(child.signal, 'SIGKILL', child.stderr.toString());
  const { sign, broadcast, node } = deserialize(readFileSync(snapshot));
  assert.deepEqual([sign, broadcast], [1, 0]);
  // restore appends applied CREATEs. The parent already has the ones from before the payment.
  w.native.node.restore({ ...node, applied: node.applied.slice(w.native.node.applied.length) });
  await w.restart();
  assert.equal(rowOf(w, requestId).state, 'pending');
  assert.deepEqual(wireAttempts(w, s.jobId), [null]);
  w.advance(ATTEMPT_LEASE_MS + 1);
  w.wallet.grant.send = 'open';
  return { w, s, body, requestId, sign, broadcast };
}

async function resumeAfterFirstApproval(t, reports) {
  const { w, s, body, requestId, sign, broadcast } = await stoppedAtFirstApproval(t);
  let latest = requestId;
  for (let i = 1; i <= reports; i++) {
    if (i > 1) { w.wallet.reopen(); await w.restart(); }
    latest = `TEST-report-${i}`;
    const recovery = t.mock.method(w.agent(), 'reconcileTransport');
    const report = await payWith(w, s, null, latest, body);
    const outcome = await recovery.mock.calls[0].result;
    assert.deepEqual([outcome.status, outcome.value?.error, outcome.value?.cause], [503, 'seller_stopped', 'explicit_resume_required']);
    assert.deepEqual([report.status, refusalOf(report), report.peerHeader, report.derivedHeader], [503, 'operation_uncertain', null, null], report.text);
    const row = rowOf(w, latest);
    assert.deepEqual([row.state, row.text, row.scope, row.pointer], ['pending', null, null, null]);
    assert.deepEqual(wireAttempts(w, s.jobId).at(-1), ENDED_WITH_NO_OUTCOME);
    assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [0, 0]);
  }
  const scope = await paymentHint(w, s);
  const marker = withDatabase(w.wallet.path, (db) => db.prepare('SELECT value FROM journal_meta WHERE key = ?').get('payment-create:' + scope.lane));
  assert.deepEqual(JSON.parse(marker.value), { jobId: s.jobId, hash: scope.hash, disposition: 'prepared' });
  const sent = await payWith(w, s, scope, 'TEST-resume-first', body);
  assert.equal(sent.status, 200, sent.text);
  assert.equal(rowOf(w, latest).resumedBy, 'TEST-resume-first');
  await w.verifyPeer(sent.text, sent.peerHeader);
  const read = await payWith(w, s, null, 'TEST-read-first', body);
  assert.equal(read.json.result?.answer.delivery?.status, 'delivery-ready', read.text);
  assert.deepEqual([w.counts.buyerTransfers, sign + w.wallet.record.sign, broadcast + w.wallet.record.broadcast, w.createsAt(scope.lane)], [1, 1, 1, 1]);
}

test('a seller stopped at its first send approval resumes the prepared CREATE from signed state after the lease', (t) => resumeAfterFirstApproval(t, 0));
test('a prepared CREATE resumes after an ordinary payment report following lease expiry', (t) => resumeAfterFirstApproval(t, 1));
test('a prepared CREATE resumes after two ordinary payment reports with a restart between them', (t) => resumeAfterFirstApproval(t, 2));

test('an early payment answer with an unavailable credit check leaves the running command pending', async (t) => {
  const w = await controlledDelegatedPaymentWorld(t), s = await paidReady(w), id = 'TEST-early-credit';
  const approval = holdNextSendApproval(w), payment = t.mock.method(w.agent(), 'submitDelegatedPayment');
  w.wallet.grant.send = 'open';
  const first = send(w, s, PAYMENTS, id);
  try {
    assert.equal(await approval.reachedBefore(first), true);
    assert.deepEqual(wireAttempts(w, s.jobId), [null]);
    const credit = t.mock.method(w.agent(), 'assertSettlementCredit', () => { throw new Error('TEST credit unavailable'); }, { times: 1 });
    // Let the dispatch timer and the wire clock both reach the answer deadline with approval still held.
    w.advance(PAYMENT_ANSWER_WAIT_MS);
    const answer = await first, row = rowOf(w, id);
    assert.deepEqual(credit.mock.calls.map((call) => call.arguments), [[s.jobId]]);
    assert.deepEqual(wireAttempts(w, s.jobId), [null]);
    assertUnsigned(answer, 'credit unavailable');
    assert.deepEqual([answer.status, refusalOf(answer)], [503, 'operation_uncertain'], answer.text);
    assert.deepEqual([row.state, row.text, row.scope, w.wallet.record.broadcast], ['pending', null, null, 0]);
  } finally {
    approval.release();
    await payment.mock.calls[0]?.result;
  }
  assertPaidOnce(w, s);
  assert.equal(rowOf(w, id).state, 'pending');
});

test('a late report holds a prepared CREATE during unavailable readback and sends its kept bytes once', async (t) => {
  const { w, s, body, sign, broadcast } = await stoppedAtFirstApproval(t);
  const scope = await w.scopeOf(s.jobId);
  w.advance(s.scope.expiresAt - w.native.clock() + 1);
  const report = () => payWith(w, s, null, 'TEST-late-report', body);
  const creates = () => [sign + w.wallet.record.sign, broadcast + w.wallet.record.broadcast, w.createsAt(scope.lane)];
  w.wallet.grant.read = 'unavailable';
  const held = await report();
  assert.deepEqual([held.status, held.json.result?.answer.delivery?.status], [200, 'held'], held.text);
  assert.deepEqual(creates(), [1, 0, 0]);
  assert.deepEqual(await w.scopeOf(s.jobId), scope);
  assert.equal(w.wallet.journal().withheldMarkerOf({ logicalAddress: scope.lane, jobId: s.jobId }), 'prepared');
  w.wallet.grant.read = 'open';
  const sent = await report();
  assert.deepEqual([sent.status, sent.json.result?.answer.delivery?.status], [200, 'held'], sent.text);
  assert.deepEqual(creates(), [1, 1, 1]);
  const ready = await report();
  assert.deepEqual([ready.status, ready.json.result?.answer.delivery?.status], [200, 'delivery-ready'], ready.text);
  assert.deepEqual(creates(), [1, 1, 1]);
});

test('a live payment attempt refuses a resume and a late first approval leaves a withheld CREATE for the resume', async (t) => {
  const w = await controlledDelegatedPaymentWorld(t), s = await paidReady(w), body = await w.payload(s, PAYMENTS);
  const id = 'TEST-first-approval', resumeId = 'TEST-takeover', approval = holdNextSendApproval(w);
  w.wallet.grant.send = 'open';
  const payment = t.mock.method(w.agent(), 'submitDelegatedPayment');
  const first = payWith(w, s, null, id, body);
  try {
    assert.equal(await approval.reachedBefore(first), true);
    const scope = await paymentHint(w, s);
    const snapshot = () => [w.rows(), w.order(s.jobId), effects(w), w.counts.delegatedSignatures, wireAttempts(w, s.jobId)];
    const before = snapshot(), early = await payWith(w, s, scope, resumeId, body);
    assert.deepEqual([early.status, refusalOf(early)], [503, 'operation_uncertain'], early.text);
    assert.deepEqual(snapshot(), before);
    assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [1, 0]);
    w.advance(ATTEMPT_LEASE_MS + 1);
    // The host waits on both clocks. Its expired command must return before
    // another ID can claim the payment, while the approval itself stays open.
    const expired = await first;
    assert.deepEqual([expired.status, refusalOf(expired)], [408, 'peer_expired'], expired.text);
    assert.deepEqual([rowOf(w, id).state, w.wallet.record.broadcast], ['pending', 0]);
    const agent = w.agent(), run = agent.withPaymentResume;
    let claimed, sentByFirst, afterFirst;
    t.mock.method(agent, 'withPaymentResume', async function (input, work) {
      const row = rowOf(w, id);
      claimed = [row.state, row.resumedBy];
      approval.release();
      await Promise.allSettled([payment.mock.calls[0].result]);
      await nextTurn();
      sentByFirst = w.wallet.record.broadcast;
      afterFirst = w.wallet.journal().withheldMarkerOf({ logicalAddress: scope.lane, jobId: s.jobId });
      return run.call(this, input, work);
    }, { times: 1 });
    const sent = await payWith(w, s, scope, resumeId, body);
    assert.deepEqual(claimed, ['resuming', resumeId]);
    assert.equal(sentByFirst, 0);
    assert.equal(afterFirst, 'withheld');
    assert.equal(sent.status, 200, sent.text);
    assertPaidOnce(w, s);
  } finally { approval.release(); await first; }
});

test('a resume matches the journal, payment claim and pending wire request before signing', async (t) => {
  const w = await controlledDelegatedPaymentWorld(t), { s, requestId, body } = await withheldPayment(w);
  const scope = await paymentHint(w, s), original = rowOf(w, requestId);
  w.wallet.grant.send = 'open';
  const refused = async (label, pointed = scope, payload = body) => {
    const before = [w.rows(), w.order(s.jobId), effects(w), w.counts.delegatedSignatures];
    const answer = await payWith(w, s, pointed, `TEST-reject-${label}`, payload);
    assert.deepEqual([answer.status, refusalOf(answer)], [403, 'session_scope_refused'], answer.text);
    assert.deepEqual([w.rows(), w.order(s.jobId), effects(w), w.counts.delegatedSignatures], before, label);
  };
  await refused('operation', { ...scope, operationId: scope.operationId + 'x' });
  await refused('lane', { ...scope, lane: scope.lane + 'x' });
  await refused('hash', { ...scope, hash: '0'.repeat(64) });
  await refused('body', scope, { ...body, extra: true });
  const claim = t.mock.method(w.agent(), 'retainsPaymentClaim', () => false);
  try { await refused('claim'); } finally { claim.mock.restore(); }
  // Keep the payment body hash and change only the request nonce to isolate the wire request hash.
  const state = rowOf(w, `TEST-state-resume-${s.jobId}`), otherRequest = JSON.parse(original.envelope);
  assert.notEqual(otherRequest.payload.nonce, state.nonce);
  otherRequest.payload.nonce = state.nonce;
  assert.equal(otherRequest.payload.bodyHash, original.wireBodyHash);
  // Each field of the stored row must match even when the buyer supplies the exact signed hint.
  for (const [field, other] of [['capabilityDigest', 'other'], ['jobId', 'other'], ['route', STATE],
    ['text', canonicalize({ error: 'session_scope_refused' })], ['state', 'completed'],
    ['envelope', state.envelope], ['envelope', canonicalize(otherRequest)]]) {
    const write = (value) => withDatabase(transportPath(w.native.dataDirectory), (db) =>
      db.prepare(`UPDATE delegated_command_requests SET ${field} = ? WHERE requestId = ?`).run(value, requestId));
    write(other);
    try { await refused(field); } finally { write(original[field]); }
  }
  const key = 'payment-create:' + scope.lane;
  const marker = withDatabase(w.wallet.path, (db) => db.prepare('SELECT value FROM journal_meta WHERE key = ?').get(key).value);
  const mark = (value) => withDatabase(w.wallet.path, (db) => db.prepare('UPDATE journal_meta SET value = ? WHERE key = ?').run(value, key));
  for (const disposition of ['sending', 'applied']) {
    mark(JSON.stringify({ ...JSON.parse(marker), disposition }));
    try { await refused(disposition); } finally { mark(marker); }
  }
  assert.deepEqual(wireAttempts(w, s.jobId), [ENDED_WITH_NO_OUTCOME]);
  mark(JSON.stringify({ ...JSON.parse(marker), disposition: 'prepared' }));
  const sent = await payWith(w, s, scope, `TEST-send-${s.jobId}`, body);
  assert.equal(sent.status, 200, sent.text);
  const replay = await payWith(w, s, null, requestId, body);
  assert.deepEqual([replay.status, refusalOf(replay), replay.peerHeader, replay.derivedHeader], [503, 'operation_uncertain', null, null]);
  await refused('sent');
  assertPaidOnce(w, s);
});

test('a payment reported without a pointer recovers an expired resume stopped between claim and dispatch', async (t) => {
  const w = await controlledDelegatedPaymentWorld(t), { s, requestId, body, scope } = await withheldPayment(w);
  const id = 'TEST-claimed';
  t.mock.method(w.agent(), 'withPaymentResume', () => { throw new Error('TEST stop before dispatch'); }, { times: 1 });
  const stopped = await payWith(w, s, scope, id, body);
  assert.equal(stopped.peerHeader, null);
  assert.deepEqual([rowOf(w, requestId).state, rowOf(w, requestId).resumedBy, rowOf(w, id).state], ['resuming', id, 'pending']);
  assert.deepEqual(wireAttempts(w, s.jobId), [ENDED_WITH_NO_OUTCOME]);
  w.wallet.reopen();
  await w.restart();
  const rows = w.rows(), other = await payWith(w, s, scope, 'TEST-new-claim', body);
  assert.deepEqual([other.status, refusalOf(other)], [503, 'operation_uncertain'], other.text);
  assert.deepEqual(w.rows(), rows);
  w.advance(30_001);
  const expired = await payWith(w, s, scope, id, body);
  assert.deepEqual([expired.status, refusalOf(expired)], [408, 'peer_expired'], expired.text);
  assert.deepEqual(w.rows(), rows);
  assert.deepEqual(wireAttempts(w, s.jobId), [ENDED_WITH_NO_OUTCOME]);

  w.wallet.grant.send = 'open';
  const report = await payWith(w, s, null, 'TEST-report-again', body);
  assert.deepEqual([report.status, refusalOf(report), report.peerHeader], [503, 'operation_uncertain', null], report.text);
  assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [1, 0]);
  const hint = await paymentHint(w, s);
  assert.deepEqual(hint, scope);
  // The new report is the last wire attempt. It cannot authorize a takeover
  // if either it or the original payment lacks the matching reservation.
  const path = transportPath(w.native.dataDirectory);
  const attempts = withDatabase(path, db => db.prepare('SELECT key, binding FROM kit_payment_attempts ORDER BY attempt').all());
  assert.equal(attempts.length, 2);
  for (const { key, binding } of attempts) {
    const setBinding = value => withDatabase(path, db => db.prepare('UPDATE kit_payment_attempts SET binding = ? WHERE key = ?').run(value, key));
    const before = [w.rows(), effects(w), w.counts.delegatedSignatures];
    setBinding('TEST-other');
    try {
      const refused = await payWith(w, s, hint, 'TEST-resume-report', body);
      assert.deepEqual([refused.status, refusalOf(refused)], [403, 'session_scope_refused']);
      assert.deepEqual([w.rows(), effects(w), w.counts.delegatedSignatures], before);
    } finally { setBinding(binding); }
  }
  const sent = await payWith(w, s, hint, 'TEST-resume-report', body);
  assert.equal(sent.status, 200, sent.text);
  await w.verifyPeer(sent.text, sent.peerHeader);
  assertPaidOnce(w, s);
});

test('two resumes after restart share one CREATE when the holder expired before dispatch', async (t) => {
  const w = await controlledDelegatedPaymentWorld(t), { s, requestId, body, scope } = await withheldPayment(w);
  t.mock.method(w.agent(), 'withPaymentResume', () => { throw new Error('TEST stop before dispatch'); }, { times: 1 });
  await payWith(w, s, scope, 'TEST-holder', body);
  assert.deepEqual([rowOf(w, requestId).resumedBy, wireAttempts(w, s.jobId)], ['TEST-holder', [ENDED_WITH_NO_OUTCOME]]);
  w.wallet.reopen();
  await w.restart();
  w.advance(30_001);
  w.wallet.grant.send = 'open';
  const approval = holdNextSendApproval(w), pending = payWith(w, s, scope, 'TEST-take', body);
  try {
    assert.equal(await approval.reachedBefore(pending), true);
    const rival = await payWith(w, s, scope, 'TEST-rival', body);
    assert.deepEqual([rival.status, refusalOf(rival), rowOf(w, requestId).resumedBy], [503, 'operation_uncertain', 'TEST-take']);
  } finally { approval.release(); }
  assert.equal((await pending).status, 200);
  assertPaidOnce(w, s);
});

test('a completed replay refusal permits a resume after restart and the end of the wire lease', async (t) => {
  const { w, suspended } = await pendingBeforeSignedReplay(t), { s, requestId, body, scope } = suspended;
  const id = await resumeCutByCrash(w, suspended, RESUME_CUTS.before);
  const replay = await payWith(w, s, scope, id, body);
  assert.deepEqual([replay.status, rowOf(w, id).state], [409, 'completed']);
  w.wallet.reopen();
  await w.restart();
  w.advance(ATTEMPT_LEASE_MS + 1);
  const sent = await payWith(w, s, scope, 'TEST-after-lease', body);
  assert.deepEqual([sent.status, rowOf(w, requestId).resumedBy], [200, 'TEST-after-lease'], sent.text);
  assertPaidOnce(w, s);
});

test('two processes sharing the pending payment admit one resume before dispatch', async (t) => {
  const w = await controlledDelegatedPaymentWorld(t), { s, requestId, body } = await withheldPayment(w);
  const scope = await paymentHint(w, s), original = rowOf(w, requestId), agent = w.agent(), run = agent.withPaymentResume;
  const contender = fileURLToPath(new URL('./helpers/payment-resume-contender.mjs', import.meta.url));
  let child;
  t.mock.method(agent, 'withPaymentResume', function (input, work) {
    const before = w.rows();
    child = spawnSync(process.execPath, [contender], { encoding: 'utf8', timeout: 60000,
      input: JSON.stringify({ directory: w.native.dataDirectory, wallet: w.wallet.path, body: paymentBody(s, 'TEST-competing', body),
        pointer: scope, original, at: w.native.clock(), endpoint: w.native.listing.seller.publicEndpoint }) });
    assert.deepEqual(w.rows(), before, 'a competing resume made no change');
    return run.call(this, input, work);
  }, { times: 1 });
  w.wallet.grant.send = 'open';
  const approval = holdNextSendApproval(w), pending = payWith(w, s, scope, 'TEST-first-resume', body);
  try {
    assert.equal(await approval.reachedBefore(pending), true);
    assert.equal(child.status, 0, child.stderr);
    const rows = w.rows(), second = await payWith(w, s, scope, 'TEST-next-resume', body);
    assert.deepEqual([second.status, refusalOf(second)], [503, 'operation_uncertain'], second.text);
    assert.deepEqual(w.rows(), rows);
  } finally { approval.release(); }
  const sent = await pending;
  assert.equal(sent.status, 200, sent.text);
  assertPaidOnce(w, s);
});

test('a second handle past the holder expiry stays refused while the wire lease is live', async (t) => {
  const w = await controlledDelegatedPaymentWorld(t), { s, requestId, body, scope } = await pendingPayment(w);
  const original = rowOf(w, requestId);
  const contender = fileURLToPath(new URL('./helpers/payment-resume-contender.mjs', import.meta.url));
  w.wallet.grant.send = 'open';
  const approval = holdNextSendApproval(w), pending = payWith(w, s, scope, 'TEST-live-lease', body);
  try {
    assert.equal(await approval.reachedBefore(pending), true);
    const holder = rowOf(w, 'TEST-live-lease'), before = w.rows();
    const child = spawnSync(process.execPath, [contender], { encoding: 'utf8', timeout: 60000,
      input: JSON.stringify({ directory: w.native.dataDirectory, wallet: w.wallet.path, body: paymentBody(s, 'TEST-second-handle', body),
        pointer: scope, original, at: holder.expiresAt + 1, endpoint: w.native.listing.seller.publicEndpoint }) });
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(w.rows(), before, 'a live wire lease blocks takeover by a handle with an ahead clock');
    assert.equal(rowOf(w, requestId).resumedBy, 'TEST-live-lease');
  } finally { approval.release(); }
  assert.equal((await pending).status, 200);
  assertPaidOnce(w, s);
});

test('a second resume stays refused while the first takeover is live even when the original report sorts first', async (t) => {
  const w = await controlledDelegatedPaymentWorld(t), { s, requestId, body, scope } = await withheldPayment(w);
  const firstId = await resumeCutByCrash(w, { s, requestId, body, scope }, RESUME_CUTS.before);
  assert.ok(requestId < firstId, 'the original report sorts before the first resume');
  w.advance(ATTEMPT_LEASE_MS + 1);
  w.wallet.grant.send = 'open';
  const stopped = rowOf(w, firstId);
  const takeId = 'TEST-z2-take', rivalId = 'TEST-z3-rival';
  const agent = w.agent(), run = agent.withPaymentResume;
  let reached, release;
  const gate = new Promise((resolve) => { release = resolve; });
  const entered = new Promise((resolve) => { reached = resolve; });
  t.mock.method(agent, 'withPaymentResume', async function (input, work) {
    reached(true);
    await gate;
    return run.call(this, input, work);
  }, { times: 1 });
  const take = payWith(w, s, scope, takeId, body);
  try {
    assert.equal(await Promise.race([entered, take]), true, 'the takeover reached payment dispatch');
    assert.deepEqual([rowOf(w, requestId).state, rowOf(w, requestId).resumedBy], ['resuming', takeId]);
    assert.deepEqual(rowOf(w, firstId), stopped, 'the expired owner keeps its own signed request');
    const before = w.rows(), rival = await payWith(w, s, scope, rivalId, body);
    assert.deepEqual([rival.status, refusalOf(rival)], [503, 'operation_uncertain'], rival.text);
    assert.deepEqual(w.rows(), before);
  } finally { release(); }
  assert.equal((await take).status, 200);
  assertPaidOnce(w, s);
});

test('a fresh signed state read reports only a proved retained payment', async (t) => {
  const w = await controlledDelegatedPaymentWorld(t), s = await paidReady(w);
  const absent = await stateRead(w, s, `TEST-state-absent-${s.jobId}`);
  assert.equal(absent.status, 200, absent.text);
  assert.equal(Object.hasOwn(absent.json.result.answer, 'resumeHint'), false, 'no CREATE is kept yet');

  assert.equal((await withheldPayment(w, s)).asked.answer.cause, 'explicit_resume_required');
  const scope = await w.scopeOf(s.jobId), readId = `TEST-state-hint-${s.jobId}`;
  const hinted = await stateRead(w, s, readId);
  assert.equal(hinted.status, 200, hinted.text);
  await w.verifyPeer(hinted.text, hinted.peerHeader);
  assert.deepEqual(hinted.json.result.answer.resumeHint, { path: PAYMENTS, ...scope }, 'the hint names the kept payment CREATE');
  const again = await stateRead(w, s, readId);
  assert.deepEqual([again.text, again.peerHeader], [hinted.text, hinted.peerHeader], 'the same state command replays its signed bytes');
  const identity = { ...(await w.payload(s, PROPOSALS)).transportIdentity, proposalHash: '0'.repeat(64) };
  const stranger = await stateRead(w, s, `TEST-state-other-${s.jobId}`, { identity });
  assert.deepEqual(stranger.json.result.answer, { proposal: null, contribution: null }, 'another identity reads nothing and no hint');

  // An unreadable marker gives no hint, and the CREATE is hinted again once it reads.
  const key = `payment-create:dacs4:deliverable:${s.jobId}`;
  const kept = withDatabase(w.wallet.path, (db) => db.prepare('SELECT value FROM journal_meta WHERE key = ?').get(key).value);
  withDatabase(w.wallet.path, (db) => db.prepare('UPDATE journal_meta SET value = ? WHERE key = ?').run('{"TEST":"unreadable"}', key));
  assert.equal(Object.hasOwn((await stateRead(w, s, `TEST-state-corrupt-${s.jobId}`)).json.result.answer, 'resumeHint'), false, 'a corrupt marker');
  const unknown = JSON.stringify({ ...JSON.parse(kept), disposition: 'sending' });
  withDatabase(w.wallet.path, (db) => db.prepare('UPDATE journal_meta SET value = ? WHERE key = ?').run(unknown, key));
  assert.equal(Object.hasOwn((await stateRead(w, s, `TEST-state-unknown-${s.jobId}`)).json.result.answer, 'resumeHint'), false, 'a CREATE whose send may have reached the node');
  withDatabase(w.wallet.path, (db) => db.prepare('UPDATE journal_meta SET value = ? WHERE key = ?').run(kept, key));
  assert.deepEqual((await stateRead(w, s, `TEST-state-readable-${s.jobId}`)).json.result.answer.resumeHint, { path: PAYMENTS, ...scope });

  // Once the resume sent the CREATE, its fate is read back only: no hint, whether it was applied or not.
  w.wallet.grant.send = 'open';
  assert.equal((await payWith(w, s, scope, `TEST-resume-${s.jobId}`)).status, 200);
  assert.equal(w.wallet.record.broadcast, 1);
  assert.equal(Object.hasOwn((await stateRead(w, s, `TEST-state-sent-${s.jobId}`)).json.result.answer, 'resumeHint'), false, 'a sent CREATE');

  // An ordinary host's direct payment keeps no delegated marker, so its state hint names no payment.
  const o = await controlledOrdinaryPaymentWorld(t), p = await o.native.purchase();
  await p.claim(p.pay()).catch(() => {});
  assert.deepEqual([o.wallet.record.sign, o.wallet.record.broadcast], [1, 0], 'the direct CREATE was kept and not sent');
  assert.equal(await o.agent().resumeHint({ jobId: p.jobId }), null);
});

test('the command mount rejects invalid resume headers before dispatch, under a withheld payment whose undecided answer is not signed', async (t) => {
  const w = await controlledDelegatedPaymentWorld(t), { s, body, scope } = await withheldPayment(w);
  let n = 0;
  const attempt = (headers) => w.command(s, { route: PAYMENTS, requestId: `TEST-header-${++n}`, payload: body, headers });
  const refusedBeforeCommand = async (headers, [status, code], label) => {
    const calls = w.counts.commandScopes.length, before = effects(w);
    const answer = await attempt(headers);
    assert.deepEqual([answer.status, answer.json.error, answer.peerHeader], [status, code, null], `${label}: ${answer.text}`);
    assert.equal(w.counts.commandScopes.length, calls, `${label}: the command never ran`);
    assert.deepEqual(effects(w), before, `${label}: no effect`);
  };
  const reachesCommand = async (headers, expected, label) => {
    const calls = w.counts.commandScopes.length;
    await attempt(headers);
    assert.deepEqual(w.counts.commandScopes.slice(calls), [expected], `${label}: the command received the pointer`);
    assert.equal(Object.isFrozen(w.counts.commandScopes.at(-1)), true, label);
  };
  const encoded = (text) => Buffer.from(text, 'utf8').toString('base64url');
  const header = (value) => ({ [EXPLICIT_RESUME_SCOPE_HEADER]: value });
  // The canonical scope of a one-character lane, with that character replaced by a byte no UTF-8 text holds.
  const invalidUtf8 = Buffer.from(canonicalize({ ...scope, lane: 'L' }), 'utf8');
  invalidUtf8[invalidUtf8.indexOf('"lane":"L"') + '"lane":"'.length] = 0xff;

  await reachesCommand({}, null, 'absent');
  await reachesCommand(pointer(scope), scope, 'valid');
  // The longest accepted pointer is 4096 characters (3072 bytes of JSON).
  const filler = 3072 - canonicalize({ hash: scope.hash, lane: '', operationId: scope.operationId }).length;
  const longest = { ...scope, lane: 'L'.repeat(filler) };
  assert.equal(scopeText(longest).length, 4096);
  await reachesCommand(pointer(longest), longest, '4096 characters');

  const BAD = [400, 'bad_request'];
  for (const [label, value] of [
    ['4097 characters', 'A'.repeat(4097)], ['over the bound once decoded', scopeText({ ...scope, lane: 'L'.repeat(filler + 1) })],
    ['padded', `${scopeText(scope)}=`], ['standard base64', Buffer.from(canonicalize(scope), 'utf8').toString('base64').replace(/[A-Za-z0-9]$/, '+')],
    ['not canonical JSON', encoded(JSON.stringify({ operationId: scope.operationId, lane: scope.lane, hash: scope.hash }))],
    ['spaced JSON', encoded(canonicalize(scope).replace(':', ': '))], ['not JSON', encoded('TEST')], ['an array', encoded('[]')],
    ['a missing member', encoded(canonicalize({ hash: scope.hash, lane: scope.lane }))], ['an extra member', encoded(canonicalize({ ...scope, extra: 'TEST' }))],
    ['an upper-case hash', scopeText({ ...scope, hash: scope.hash.toUpperCase() })], ['a short hash', scopeText({ ...scope, hash: scope.hash.slice(1) })],
    ['an empty operation', scopeText({ ...scope, operationId: '' })], ['an empty lane', scopeText({ ...scope, lane: '' })],
    ['a number lane', encoded(canonicalize({ ...scope, lane: 7 }))], ['invalid UTF-8', invalidUtf8.toString('base64url')], ['empty', ''],
    // A JSON escape of a lone surrogate is valid UTF-8 text that no canonical form can carry.
    ['a lone surrogate lane', encoded(`{"hash":"${scope.hash}","lane":"\\ud800","operationId":"${scope.operationId}"}`)],
    ['a lone surrogate operation', encoded(`{"hash":"${scope.hash}","lane":"L","operationId":"\\udc00"}`)],
  ]) await refusedBeforeCommand(header(value), BAD, label);
  await refusedBeforeCommand(header([scopeText(scope), scopeText(scope)]), [400, 'duplicate_header'], 'repeated');
  await refusedBeforeCommand({ [REPLAY_ONLY_HEADER]: ['1', '1'] }, [400, 'duplicate_header'], 'a repeated lookup header');
  await refusedBeforeCommand({ [DACS_SELLER_RESUME_HEADER]: 'AAAA' }, [409, 'explicit_resume_mismatch'], 'a signed resume proof on the commands path');
  await refusedBeforeCommand({ [DACS_SELLER_RESUME_HEADER]: 'not base64url!' }, [401, 'explicit_resume_invalid'], 'a malformed signed resume proof');

  // The host's limit on all request headers together still holds with the longest pointer.
  const fetch = fetchAsHost({ authority: new URL(w.native.listing.seller.publicEndpoint).host }), calls = w.counts.commandScopes.length;
  const oversized = await fetch(`${w.native.host().url}/dacs/v1/sessions/commands`, { method: 'POST',
    headers: { 'content-type': 'application/json', ...pointer(longest), 'x-test-padding': 'P'.repeat(13_000) }, body: '{}' });
  assert.equal(oversized.status, 431);
  assert.equal(w.counts.commandScopes.length, calls, 'the command never ran');
  // A repeated pointer on an ordinary route is refused the same way.
  const ordinary = await fetch(`${w.native.host().url}${PAYMENTS}`, { method: 'POST', headers: { 'content-type': 'application/json', ...header([scopeText(scope), scopeText(scope)]) }, body: '{}' });
  assert.deepEqual([ordinary.status, (await ordinary.json()).error], [400, 'duplicate_header']);
});

// Sends the explicit resume of a suspended payment and then the next payment command, with the delivery evidence CREATE answered by the
// operator's approval channel, where an ask that opens stays unanswered: the clock moves on until it ends. Resolves with what each of
// the two did: `{ status, error, evidence, asks, attempt }`, its status, the error it was refused with, the evidence publication it
// answered, the asks it opened and how its attempt ended.
async function resumeWithSilentOperator(t, w, { s, body, scope }) {
  let elapsed = 0, poll, opened = 0;
  const channel = await openApprovalChannel({ dataDirectory: privateDirectory(t), signal: new AbortController().signal, clock: { wall: () => elapsed, monotonic: () => elapsed },
    timer: { every: (ms, run) => { poll = run; return () => {}; } } });
  t.after(() => channel.close());
  w.native.anchors.controls.approval = async (request) => {
    const asked = watched(channel.authorize({ approvalHash: sha256Hex(JSON.stringify(request)), operation: currentCreateOperation() }));
    await new Promise((resolve) => setImmediate(resolve));
    if (!asked.settled) opened++;
    while (!asked.settled) { elapsed += 10_000; w.advance(10_000); await poll(); }
    await asked.done;
    if (asked.error) throw asked.error;
  };
  w.wallet.grant.send = 'open';
  const did = [];
  for (const [requestId, pointed] of [['TEST-resume', scope], ['TEST-payment-next', null]]) {
    const before = opened, answer = await payWith(w, s, pointed, `${requestId}-${s.jobId}`, body);
    did.push({ status: answer.status, error: answer.json.error, evidence: answer.json.result?.answer.delivery?.evidencePublication, asks: opened - before, attempt: wireAttempts(w, s.jobId).at(-1) });
  }
  return did;
}
// The unanswered ask outlasted the payment command that opened it, so that command is refused as expired, unsigned.
const OUTLASTED = { status: 408, error: 'peer_expired', evidence: undefined, asks: 1, attempt: ENDED_WITH_NO_OUTCOME };
// After the unanswered ask nothing of the delivery evidence was written. Once the operator answers, a fresh payment command writes it
// once and has the finished delivery.
async function finishesOnceApproved(w, { s, body }) {
  const evidence = `dacs4:evidence:${s.jobId}`;
  assert.equal(w.createsAt(evidence), 0, 'no delivery evidence without the approval');
  w.native.anchors.controls.approval = async () => {};
  const answer = await payWith(w, s, null, `TEST-payment-approved-${s.jobId}`, body), { delivery } = answer.json.result?.answer ?? {};
  assert.deepEqual([answer.status, delivery?.status, delivery?.evidencePublication], [200, 'delivered', 'native-read-back'], answer.text);
  await w.verifyPeer(answer.text, answer.peerHeader);
  assert.equal(w.createsAt(evidence), 1, 'the delivery evidence was written once');
}

test('an explicit resume sends the withheld CREATE once, and the next payment command asks the operator for the new write', async (t) => {
  const w = await controlledDelegatedPaymentWorld(t, { deliveryEvidenceEnabled: true }), payment = await pendingPayment(w);
  assert.deepEqual(await resumeWithSilentOperator(t, w, payment),
    [{ status: 200, error: undefined, evidence: undefined, asks: 0, attempt: ENDED_WITH_NO_OUTCOME }, OUTLASTED]);
  assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [1, 1]);
  await finishesOnceApproved(w, payment);
  assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [1, 1]);
});

test('an explicit resume that finds its CREATE on the node leaves the ask for the new write to the next payment command', async (t) => {
  const w = await controlledDelegatedPaymentWorld(t, { deliveryEvidenceEnabled: true }), payment = await pendingPayment(w);
  w.native.node.receive(JSON.stringify(await w.wallet.journal().readSignedProjection({ logicalAddress: `dacs4:deliverable:${payment.s.jobId}` })));
  const [resumed, next] = await resumeWithSilentOperator(t, w, payment);
  assert.deepEqual([resumed.asks, next], [0, OUTLASTED]);
  assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [1, 0]);
  await finishesOnceApproved(w, payment);
  assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [1, 0]);
});

test('matching suspended payment resumes once while conflicting scopes make no effect', async (t) => {
  const w = await ownKeyPaymentWorld(t);
  // In progress, before the suspension is saved: no row can match a pointer, and an unscoped repeat meets the live attempt and is
  // answered that the payment is in progress; that answer is no suspension, so no row of it could ever be resumed.
  const s = await paidReady(w), requestId = `TEST-payment-${s.jobId}`, body = await w.payload(s, PAYMENTS);
  const early = holdNextSendApproval(w), first = send(w, s, PAYMENTS, requestId);
  try {
    assert.equal(await early.reachedBefore(first), true, 'the first payment reached its send approval');
    const before = effects(w), pointed = await w.scopeOf(s.jobId);
    const scoped = await payWith(w, s, pointed, `TEST-resume-early-${s.jobId}`, body);
    assert.deepEqual([scoped.status, refusalOf(scoped)], [503, 'operation_uncertain'], scoped.text);
    assert.deepEqual(effects(w), before, 'the scoped command dispatched nothing');
    const unscoped = await payWith(w, s, null, `TEST-payment-early-${s.jobId}`, body);
    await assertInProgress(w, unscoped);
    // Another transaction meets the same live attempt and is refused by name.
    const another = await payWith(w, s, null, `TEST-payment-other-${s.jobId}`, { ...body, txHash: '1'.repeat(64) });
    assert.deepEqual([another.status, refusalOf(another)], [409, 'payment_already_recorded'], another.text);
    assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast, w.counts.baseCalls.submitDelegatedPayment], [before.sign, before.broadcast, before.submitDelegatedPayment],
      'both were answered before the agent ran');
    assert.deepEqual(w.rows().filter((row) => row.state === 'suspended'), [], 'nothing is suspended while the first payment runs');
    assert.deepEqual([rowOf(w, `TEST-payment-early-${s.jobId}`).state, rowOf(w, `TEST-payment-early-${s.jobId}`).scope], ['completed', null], 'the answer suspends nothing');
    assert.deepEqual(wireAttempts(w, s.jobId), [null], 'the first attempt is still open');
  } finally { early.release(); }
  const suspended = await first;
  assert.deepEqual([suspended.status, causeOf(suspended)], [503, 'explicit_resume_required'], suspended.text);
  const scope = await w.scopeOf(s.jobId);
  const assertWaiting = (answer) => {
    assert.deepEqual([answer.status, answer.json.error, answer.peerHeader, answer.derivedHeader], [503, 'operation_uncertain', null, null], answer.text);
    assert.equal(causeOf(answer), undefined);
  };

  // The suspension ended the first attempt with no outcome: the resume's reservation recovers it at once.
  assert.equal(rowOf(w, requestId).state, 'suspended');
  assert.deepEqual(wireAttempts(w, s.jobId), [ENDED_WITH_NO_OUTCOME], 'the first attempt ended with no outcome, not superseded');
  const reservedBefore = paymentReservations(w, s.jobId);

  // Conflicts dispatch nothing.
  w.wallet.grant.send = 'open';
  const conflicts = effects(w);
  for (const [label, answer] of [
    ['a scope of another CREATE', await payWith(w, s, { ...scope, hash: '0'.repeat(64) }, `TEST-resume-wrong-${s.jobId}`, body)],
    ['a scope on the state route', await stateRead(w, s, `TEST-state-pointed-${s.jobId}`, { headers: pointer(scope) })],
    ['another payment body', await payWith(w, s, scope, `TEST-resume-body-${s.jobId}`, { ...body, txHash: '1'.repeat(64) })],
  ]) assert.deepEqual([answer.status, refusalOf(answer)], [403, 'session_scope_refused'], `${label}: ${answer.text}`);
  assert.deepEqual(effects(w), conflicts, 'no conflicting scope dispatched, signed or sent');

  // The matching resume: one executor for two identical calls, and a second resume ID meanwhile is refused.
  const resumeId = `TEST-resume-${s.jobId}`, seen = w.wallet.record.admissions.length;
  const during = holdNextSendApproval(w), pair = Promise.all([payWith(w, s, scope, resumeId, body), payWith(w, s, scope, resumeId, body)]);
  try {
    assert.equal(await during.reachedBefore(pair), true, 'the resume reached its send approval');
    const held = w.rows();
    const other = await payWith(w, s, scope, `TEST-resume-second-${s.jobId}`, body);
    assert.deepEqual([other.status, refusalOf(other)], [503, 'operation_uncertain'], other.text);
    assertUnsigned(other, 'the matching resume is still running');
    assert.deepEqual(w.rows(), held);
    assert.equal(rowOf(w, requestId).state, 'resuming');
    assertWaiting(await w.command(s, { route: PAYMENTS, requestId, payload: body, headers: { 'x-dacs-replay-only': '1' } }));
    // An unscoped command meanwhile meets the running resume's attempt while the CREATE still reads as withheld: in progress, not suspended.
    const meanwhile = await payWith(w, s, null, `TEST-payment-during-${s.jobId}`, body);
    await assertInProgress(w, meanwhile);
    assert.deepEqual([rowOf(w, `TEST-payment-during-${s.jobId}`).state, rowOf(w, requestId).state], ['completed', 'resuming'], 'no suspension was saved, and the held row stays held');
  } finally { during.release(); }
  const [resumed, twin] = await pair;
  assert.equal(resumed.status, 200, resumed.text);
  assert.deepEqual([twin.text, twin.peerHeader], [resumed.text, resumed.peerHeader], 'identical resumes share one result');
  await w.verifyPeer(resumed.text, resumed.peerHeader);
  assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [1, 1], 'the kept bytes sent once, never signed again');
  assert.deepEqual(paymentReservations(w, s.jobId).slice(reservedBefore.length).at(-1), 'recover', 'the resume reserved the operation\'s next attempt as a recovery');
  const reached = w.wallet.record.admissions.slice(seen);
  assert.ok(reached.length > 0);
  assert.deepEqual(reached, reached.map(() => ({ admission: { mode: 'delegated', jobId: s.jobId }, delegated: { jobId: s.jobId, explicitResumeScope: scope } })));
  assert.deepEqual([w.counts.baseCalls.submitDelegatedPayment, w.counts.baseCalls.submitPayment], [conflicts.submitDelegatedPayment, 0], 'the resume reconciled; no payment entry was called');
  assert.deepEqual([rowOf(w, requestId).state, rowOf(w, `TEST-payment-early-${s.jobId}`).state, rowOf(w, resumeId).state], ['resumed', 'completed', 'completed'],
    'the suspended row of the CREATE is resumed; the early command keeps its own answer');
  // A later unscoped command reads the sent CREATE back; it sends nothing.
  const later = await payWith(w, s, null, `TEST-payment-later-${s.jobId}`, body);
  assert.notEqual(causeOf(later), 'explicit_resume_required', later.text);
  assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [1, 1]);

  // Replays and pointer rules write nothing and dispatch nothing.
  const settled = effects(w), rows = w.rows();
  assertWaiting(await send(w, s, PAYMENTS, requestId));
  assertWaiting(await payWith(w, s, scope, requestId, body));
  for (const [label, answer] of [
    ['the resume ID without its pointer', await payWith(w, s, null, resumeId, body)],
    ['the resume ID with another pointer', await payWith(w, s, { ...scope, hash: '0'.repeat(64) }, resumeId, body)],
    ['an unscoped command ID with a pointer added', await payWith(w, s, scope, `TEST-payment-later-${s.jobId}`, body)],
  ]) assert.deepEqual([answer.status, refusalOf(answer)], [409, 'explicit_resume_mismatch'], `${label}: ${answer.text}`);
  const changed = await payWith(w, s, scope, resumeId, { ...body, txHash: '1'.repeat(64) });
  assert.deepEqual([changed.status, refusalOf(changed)], [409, 'seller_session_request_conflict'], changed.text);
  assert.notEqual((await payWith(w, s, scope, resumeId, body)).status, 200, 'a completed payment answer is not replayed as final');
  assert.deepEqual([effects(w).sign, effects(w).broadcast, effects(w).submitDelegatedPayment, effects(w).submitPayment], [settled.sign, settled.broadcast, settled.submitDelegatedPayment, 0]);
  assert.deepEqual(w.rows(), rows, 'no row changed');
  w.wallet.reopen();
  await w.restart();
  assertWaiting(await send(w, s, PAYMENTS, requestId));
  assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [1, 1], 'and nothing is sent again');
});

test('a resume refused before its broadcast answers a signed suspension and may be resumed again', async (t) => {
  const w = await ownKeyPaymentWorld(t), { s, requestId, answer: suspended, body, scope } = await suspendedPayment(w);
  // The first attempt ended with no outcome when it was suspended: it is the one reservation, and ended, not superseded.
  assert.deepEqual(paymentReservations(w, s.jobId).length, 1);
  assert.deepEqual(wireAttempts(w, s.jobId), [ENDED_WITH_NO_OUTCOME]);
  const unscoped = await payWith(w, s, null, `TEST-payment-again-${s.jobId}`, body);
  assert.deepEqual([unscoped.status, causeOf(unscoped)], [503, 'explicit_resume_required'], 'an unscoped repeat reconciles at once and is held for the explicit resume');
  assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [1, 0]);
  assert.equal(paymentReservations(w, s.jobId).at(-1), 'recover', 'the repeat recovered the ended attempt at once, with no lease wait');
  assert.equal(rowOf(w, `TEST-payment-again-${s.jobId}`).state, 'suspended');

  // The approval stays withdrawn during two resumes.
  for (const label of ['declined', 'declined again']) {
    const id = `TEST-resume-${label.replace(' ', '-')}-${s.jobId}`, answer = await payWith(w, s, scope, id, body);
    assert.deepEqual([answer.status, refusalOf(answer), causeOf(answer)], [503, 'seller_stopped', 'explicit_resume_required'], `${label}: ${answer.text}`);
    await w.verifyPeer(answer.text, answer.peerHeader);
    assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [1, 0], `${label}: nothing sent`);
    assert.ok(wireAttempts(w, s.jobId).every((attempt) => attempt !== null && attempt.outcome === null), `${label}: every attempt, the refused resume's too, ended with no outcome: ${JSON.stringify(wireAttempts(w, s.jobId))}`);
    assert.deepEqual([rowOf(w, requestId).state, rowOf(w, requestId).text], ['suspended', suspended.text], `${label}: the suspended row is suspended again, unchanged`);
    const before = effects(w), again = await payWith(w, s, scope, id, body);
    assert.deepEqual([again.text, again.peerHeader], [answer.text, answer.peerHeader], `${label}: the refused resume replays its answer`);
    assert.deepEqual(effects(w), before, `${label}: with nothing dispatched`);
  }
  assert.notEqual(await w.scopeOf(s.jobId), null, 'the CREATE is still withheld');

  // With the approval restored, a new resume ID recovers at once and sends the kept bytes once.
  w.wallet.grant.send = 'open';
  const resumed = await payWith(w, s, scope, `TEST-resume-${s.jobId}`, body);
  assert.equal(resumed.status, 200, resumed.text);
  assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [1, 1]);
  assert.deepEqual([rowOf(w, requestId).state, rowOf(w, `TEST-payment-again-${s.jobId}`).state], ['resumed', 'resumed'], 'every suspended row of the CREATE');

  // After the delegated capability's life, a resume is refused by its capability gate and nothing changes.
  w.wallet.grant.send = 'declined';
  const late = await suspendedPayment(w);
  w.wallet.grant.send = 'open';
  w.advance(10 * 60_000 + 1);
  for (const id of ['late', 'later']) {
    const answer = await payWith(w, late.s, late.scope, `TEST-resume-${id}-${late.s.jobId}`, late.body);
    assert.equal(refusalOf(answer), 'seller_session_capability_expired', answer.text);
  }
  assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [2, 1]);
  assert.equal(rowOf(w, late.requestId).state, 'suspended');
  assert.deepEqual(await w.scopeOf(late.s.jobId), late.scope, 'the marker stays withheld');
});

test('a resume whose request expires while its send approval is asked still sends the kept CREATE once and answers no expired request', async (t) => {
  const w = await controlledDelegatedPaymentWorld(t), { s, requestId, body, scope } = await pendingPayment(w);
  w.wallet.grant.send = 'open';
  w.wallet.record.atSendApproval = () => { w.wallet.record.atSendApproval = null; w.advance(30_001); };
  const resumeId = `TEST-resume-expired-${s.jobId}`, signatures = w.counts.responseSignatures;
  const expired = await payWith(w, s, scope, resumeId, body);
  assert.deepEqual([expired.status, expired.json.error, expired.peerHeader, expired.derivedHeader], [408, 'peer_expired', null, null], expired.text);
  assert.equal(w.counts.responseSignatures, signatures, 'nothing was signed for the expired request');
  assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [1, 1], 'the accepted resume sent the kept bytes once');
  assert.deepEqual([rowOf(w, resumeId).state, rowOf(w, requestId).state], ['pending', 'resuming'], 'the resume has no saved answer');
  // A new short command reads the stored outcome back; nothing is signed by the wallet or sent again.
  const later = await payWith(w, s, null, `TEST-payment-later-${s.jobId}`, body);
  assert.deepEqual([later.status, later.json.result.answer.delivery?.status], [200, 'delivery-ready'], later.text);
  await w.verifyPeer(later.text, later.peerHeader);
  assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [1, 1]);
});

test('a resume answered in progress keeps the suspended payment it resumes held, and the payment still sends the kept CREATE once', { timeout: 90_000 }, async (t) => {
  let asked = null;
  // Registered before the world, so a failed test lets the held resume finish before the world closes its host.
  t.after(() => asked?.release());
  const w = await controlledDelegatedPaymentWorld(t), { s, requestId, body, scope } = await pendingPayment(w), resumeId = `TEST-resume-slow-${s.jobId}`;
  w.wallet.grant.send = 'open';
  asked = holdNextSendApproval(w);
  const resume = payWith(w, s, scope, resumeId, body);
  assert.equal(await asked.reachedBefore(resume), true, 'the resume reached its send approval');
  w.advance(PAYMENT_ANSWER_WAIT_MS);
  await assertInProgress(w, await resume);
  assert.deepEqual([rowOf(w, resumeId).state, rowOf(w, requestId).state], ['completed', 'resuming'], 'nothing is resumed yet');
  asked.release();
  for (let turn = 0; wireAttempts(w, s.jobId).at(-1) === null; turn++) {
    assert.ok(turn < 400, 'the resumed payment ended');
    await new Promise((resolve) => { setTimeout(resolve, 25); });
  }
  const later = await payWith(w, s, null, `TEST-payment-later-${s.jobId}`, body);
  assert.deepEqual([later.status, later.json.result.answer.delivery?.status], [200, 'delivery-ready'], later.text);
  assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [1, 1]);
});

test('a crashed payment resume stays bound to its retained CREATE and authority', async (t) => {
  const w = await ownKeyPaymentWorld(t), { s, requestId, answer: suspended, body, scope } = await suspendedPayment(w);
  // A crash after the suspended save: the restarted host still replays the suspension and sends nothing.
  w.wallet.reopen();
  await w.restart();
  assert.equal((await send(w, s, PAYMENTS, requestId)).text, suspended.text);
  assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [1, 0]);

  // The resume's broadcast answer is lost: its CREATE may have reached the node. The unresolved send is not stored as a final
  // answer; the resume attempt stays open and the suspended row stays resuming.
  Object.assign(w.wallet.grant, { send: 'open', broadcast: 'lost' });
  const resumeId = `TEST-resume-${s.jobId}`;
  const lost = await payWith(w, s, scope, resumeId, body);
  assert.deepEqual([lost.status, refusalOf(lost)], [503, 'operation_uncertain'], lost.text);
  assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [1, 1]);
  assert.equal(await w.scopeOf(s.jobId), null, 'no longer resumable');
  assert.deepEqual([rowOf(w, resumeId).state, rowOf(w, requestId).state], ['pending', 'resuming'], 'the lost answer left the resume unresolved and the suspended row held');
  assert.deepEqual(wireAttempts(w, s.jobId), [ENDED_WITH_NO_OUTCOME, null], 'the resume\'s attempt stays open');
  const before = effects(w);
  const replayed = await payWith(w, s, scope, resumeId, body);
  assert.deepEqual([replayed.status, refusalOf(replayed)], [409, 'peer_request_replayed'], 'the same resume again: the wire refuses its signed request as a replay');
  await w.verifyPeer(replayed.text, replayed.peerHeader);
  assert.deepEqual([effects(w).sign, effects(w).broadcast, effects(w).submitDelegatedPayment], [before.sign, before.broadcast, before.submitDelegatedPayment]);
  assert.deepEqual([rowOf(w, resumeId).state, rowOf(w, requestId).state], ['completed', 'resuming'], 'the replay answer completes the resume row; the suspended row stays held');
  const second = await payWith(w, s, scope, `TEST-resume-second-${s.jobId}`, body);
  assert.deepEqual([second.status, refusalOf(second)], [403, 'session_scope_refused'], `a second resume ID: ${second.text}`);
  assert.deepEqual([effects(w).sign, effects(w).broadcast, effects(w).submitDelegatedPayment], [before.sign, before.broadcast, before.submitDelegatedPayment],
    'the second resume dispatched, signed and sent nothing');

  // A new unscoped command reconciles inside its own delegated admission with a null scope: read back, never sent again.
  w.advance(ATTEMPT_LEASE_MS + 1);
  const seen = w.wallet.record.admissions.length;
  const readback = await payWith(w, s, null, `TEST-payment-readback-${s.jobId}`, body);
  assert.notEqual(refusalOf(readback), 'seller_state_busy', readback.text);
  assert.notEqual(refusalOf(readback), 'session_scope_refused', readback.text);
  const reached = w.wallet.record.admissions.slice(seen);
  assert.ok(reached.length > 0, 'the reconciliation reached the journal');
  assert.deepEqual(reached, reached.map(() => ({ admission: { mode: 'delegated', jobId: s.jobId }, delegated: { jobId: s.jobId, explicitResumeScope: null } })));
  assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast, w.counts.baseCalls.submitDelegatedPayment], [1, 1, before.submitDelegatedPayment], 'readback only');
});

test('a resume whose broadcast answer is lost is refused as expired after its request expires', async (t) => {
  const w = await controlledDelegatedPaymentWorld(t), { s, requestId, body, scope } = await pendingPayment(w);
  Object.assign(w.wallet.grant, { send: 'open', broadcast: 'lost' });
  const resumeId = `TEST-resume-${s.jobId}`;
  await payWith(w, s, scope, resumeId, body);
  assert.deepEqual([rowOf(w, resumeId).state, rowOf(w, requestId).state], ['pending', 'resuming'], 'the lost answer left the resume unresolved and the suspended row held');
  w.advance(30_001);
  const expired = await payWith(w, s, scope, resumeId, body);
  assert.deepEqual([expired.status, refusalOf(expired)], [408, 'peer_expired'], expired.text);
  assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [1, 1], 'nothing signed or sent');
  assert.deepEqual([rowOf(w, resumeId).state, rowOf(w, requestId).state], ['pending', 'resuming'], 'the rows are unchanged');
});

// The two cuts of a resume's own dispatch at which the host dies: `arm(w, crash)` sets the wallet step at which `crash()` runs, and
// `broadcasts` is how many times the kept CREATE has been sent when it does.
const RESUME_CUTS = {
  // While the dispatch still runs, before the broadcast: the send approval is where the host dies.
  before: { arm: (w, crash) => { w.wallet.record.atSendApproval = () => { w.wallet.record.atSendApproval = null; crash(); throw declined(); }; } },
  // After the broadcast reached the node and before the resume's answer is saved.
  after: { arm: (w, crash) => { w.wallet.record.afterBroadcast = () => { w.wallet.record.afterBroadcast = null; crash(); }; } },
};
// Sends the buyer's explicit resume of the suspended payment `{ s, body, scope }` and kills the host at `cut`, then starts the host
// again over the same stores. Resolves with the resume's request ID.
async function resumeCutByCrash(w, { s, body, scope }, cut) {
  w.wallet.grant.send = 'open';
  let back = null;
  cut.arm(w, () => { back = crashHere(w); });
  const resumeId = `TEST-resume-${s.jobId}`;
  try { await payWith(w, s, scope, resumeId, body); } finally { back?.(); }
  w.wallet.reopen();
  await w.restart();
  return resumeId;
}
// What the kept CREATE has cost so far: signatures and broadcasts of the wallet, and calls of the ordinary payment entry.
const wired = (w) => ({ sign: w.wallet.record.sign, broadcast: w.wallet.record.broadcast, submitPayment: w.counts.baseCalls.submitPayment });

// The first process uses the package key. The restarted seller supplies a key object that signs refusals.
async function pendingBeforeSignedReplay(t) {
  let replay = false;
  const w = await controlledDelegatedPaymentWorld(t, { keyed: (built) => replay ? withOwnKeyObject(built) : built });
  const suspended = await pendingPayment(w);
  replay = true;
  return { w, suspended };
}

test('a signed resume decline returns the unanswered payment to pending and keeps the signed suspension', async (t) => {
  const { w, suspended: { s, requestId, body, scope } } = await pendingBeforeSignedReplay(t);
  w.wallet.reopen();
  await w.restart();
  const id = 'TEST-signed-decline', refusal = await payWith(w, s, scope, id, body);
  assert.deepEqual([refusal.status, refusalOf(refusal), causeOf(refusal)], [503, 'seller_stopped', 'explicit_resume_required'], refusal.text);
  await w.verifyPeer(refusal.text, refusal.peerHeader);
  const origin = rowOf(w, requestId), declinedRow = rowOf(w, id);
  assert.deepEqual([origin.state, origin.resumedBy, origin.text, origin.peerHeader, origin.scope], ['pending', null, null, null, null]);
  assert.deepEqual([declinedRow.state, declinedRow.text, declinedRow.scope], ['suspended', refusal.text, canonicalize(scope)]);
  const replay = await payWith(w, s, scope, id, body);
  assert.deepEqual([replay.text, replay.peerHeader], [refusal.text, refusal.peerHeader]);
  assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [1, 0]);
  w.wallet.grant.send = 'open';
  const sent = await payWith(w, s, scope, 'TEST-resume-signed-decline', body);
  assert.equal(sent.status, 200, sent.text);
  assertPaidOnce(w, s);
});

for (const [when, cut] of Object.entries(RESUME_CUTS)) {
  test(`a pending payment stopped ${when} broadcast completes with one delivery write`, async (t) => {
    const w = await controlledDelegatedPaymentWorld(t), payment = await pendingPayment(w), { s, scope, body } = payment;
    await resumeCutByCrash(w, payment, cut);
    assert.deepEqual(wireAttempts(w, s.jobId), [ENDED_WITH_NO_OUTCOME, null]);
    assert.deepEqual([w.counts.buyerTransfers, w.wallet.record.broadcast], [1, when === 'before' ? 0 : 1]);
    const rows = w.rows(), early = await payWith(w, s, scope, 'TEST-too-early', body);
    assert.deepEqual([early.status, refusalOf(early)], when === 'before' ? [503, 'operation_uncertain'] : [403, 'session_scope_refused']);
    assert.deepEqual(w.rows(), rows);
    w.advance(ATTEMPT_LEASE_MS + 1);
    if (when === 'before') {
      const sent = await payWith(w, s, scope, 'TEST-after-stop', body);
      assert.equal(sent.status, 200, sent.text);
    }
    const read = await payWith(w, s, null, 'TEST-read-after-stop', body);
    assert.deepEqual([read.status, read.json.result?.answer.delivery?.status], [200, 'delivery-ready'], read.text);
    assertPaidOnce(w, s);
  });
}

test('a pending payment reads back the one delivery write when the broadcast answer is lost', async (t) => {
  const w = await controlledDelegatedPaymentWorld(t), { s, body, scope } = await pendingPayment(w);
  w.wallet.grant.send = 'open';
  w.wallet.record.afterBroadcast = () => { throw new Error('TEST no answer'); };
  const lost = await payWith(w, s, scope, 'TEST-lost', body);
  assert.deepEqual([lost.status, refusalOf(lost), lost.peerHeader, lost.derivedHeader], [503, 'operation_uncertain', null, null], lost.text);
  assert.equal(await w.scopeOf(s.jobId), null);
  w.wallet.reopen();
  await w.restart();
  w.advance(ATTEMPT_LEASE_MS + 1);
  const retry = await payWith(w, s, scope, 'TEST-repeat', body);
  assert.deepEqual([retry.status, refusalOf(retry)], [403, 'session_scope_refused'], retry.text);
  const read = await payWith(w, s, null, 'TEST-read', body);
  assert.deepEqual([read.status, read.json.result?.answer.delivery?.status], [200, 'delivery-ready'], read.text);
  assertPaidOnce(w, s);
});

test('a payment resume cut by a crash while its dispatch still runs keeps the wire\'s replay and a later resume sends the CREATE once', async (t) => {
  const { w, suspended } = await pendingBeforeSignedReplay(t), { s, requestId, body, scope } = suspended;
  const resumeId = await resumeCutByCrash(w, suspended, RESUME_CUTS.before);
  assert.deepEqual(wired(w), { sign: 1, broadcast: 0, submitPayment: 0 }, 'the host died before the broadcast');
  assert.deepEqual([rowOf(w, resumeId).state, rowOf(w, requestId).state], ['pending', 'resuming'], 'the crash left the resume unanswered and the suspended row held');
  assert.deepEqual(wireAttempts(w, s.jobId), [ENDED_WITH_NO_OUTCOME, null], 'the resume\'s attempt never ended');

  // The same resume again is the same signed request, which the wire refuses as a replay: the answer is kept as the route wrote it
  // and the held row stays held, while the CREATE is still resumable.
  const again = await payWith(w, s, scope, resumeId, body);
  assert.deepEqual([again.status, refusalOf(again), causeOf(again)], [409, 'peer_request_replayed', undefined], again.text);
  await w.verifyPeer(again.text, again.peerHeader);
  assert.deepEqual(wired(w), { sign: 1, broadcast: 0, submitPayment: 0 }, 'nothing signed or sent');
  assert.deepEqual([rowOf(w, resumeId).state, rowOf(w, requestId).state], ['completed', 'resuming'], 'the replay answer is kept and the held row stays');
  assert.deepEqual(await w.scopeOf(s.jobId), scope, 'the CREATE is still withheld');
  // Before the open attempt's lease ends another resume is refused, and an unscoped command is answered in progress.
  const second = await payWith(w, s, scope, `TEST-resume-second-${s.jobId}`, body);
  assert.deepEqual([second.status, refusalOf(second)], [503, 'operation_uncertain'], second.text);
  await assertInProgress(w, await payWith(w, s, null, `TEST-payment-early-${s.jobId}`, body));
  assert.deepEqual(wired(w), { sign: 1, broadcast: 0, submitPayment: 0 }, 'answered with nothing signed or sent');

  // After the lease an unscoped command recovers the open attempt and holds the CREATE again; a new resume then sends it once.
  w.advance(ATTEMPT_LEASE_MS + 1);
  const held = await payWith(w, s, null, `TEST-payment-after-${s.jobId}`, body);
  assert.deepEqual([held.status, causeOf(held)], [503, 'explicit_resume_required'], held.text);
  assert.deepEqual(wireAttempts(w, s.jobId)[1], { superseded: true, outcome: null }, 'the crashed attempt was closed by the recovery');
  assert.deepEqual(wired(w), { sign: 1, broadcast: 0, submitPayment: 0 });
  const resumed = await payWith(w, s, scope, `TEST-resume-third-${s.jobId}`, body);
  assert.equal(resumed.status, 200, resumed.text);
  assert.deepEqual(wired(w), { sign: 1, broadcast: 1, submitPayment: 0 }, 'the kept CREATE was sent once, never signed again');
});

test('a payment resume cut by a crash after its broadcast is replayed and read back, never sent again', async (t) => {
  const { w, suspended } = await pendingBeforeSignedReplay(t), { s, requestId, body, scope } = suspended;
  const resumeId = await resumeCutByCrash(w, suspended, RESUME_CUTS.after);
  assert.deepEqual(wired(w), { sign: 1, broadcast: 1, submitPayment: 0 }, 'the host died after the CREATE reached the node');
  assert.deepEqual([rowOf(w, resumeId).state, rowOf(w, requestId).state], ['pending', 'resuming'], 'the crash left the resume unanswered and the suspended row held');
  assert.deepEqual(wireAttempts(w, s.jobId), [ENDED_WITH_NO_OUTCOME, null], 'the resume\'s attempt never ended');
  assert.equal(await w.scopeOf(s.jobId), null, 'a sent CREATE is no longer resumable');
  const unchanged = (what) => {
    assert.deepEqual(wired(w), { sign: 1, broadcast: 1, submitPayment: 0 }, `${what}: nothing signed or sent`);
    assert.equal(rowOf(w, requestId).state, 'resuming', `${what}: the suspended row is unchanged`);
  };

  // The same request again is the same signed request, which the wire refuses as a replay.
  const replayed = await payWith(w, s, scope, resumeId, body);
  assert.deepEqual([replayed.status, refusalOf(replayed)], [409, 'peer_request_replayed'], replayed.text);
  await w.verifyPeer(replayed.text, replayed.peerHeader);
  unchanged('the same resume again');
  // Before the open attempt's lease ends, a new unscoped command is answered in progress, and a second resume is refused.
  await assertInProgress(w, await payWith(w, s, null, `TEST-payment-early-${s.jobId}`, body));
  const second = await payWith(w, s, scope, `TEST-resume-second-${s.jobId}`, body);
  assert.deepEqual([second.status, refusalOf(second)], [403, 'session_scope_refused'], second.text);
  unchanged('before the lease ends');

  // After the lease a new unscoped command reads the sent CREATE back; the held row stays held.
  w.advance(ATTEMPT_LEASE_MS + 1);
  const readback = await payWith(w, s, null, `TEST-payment-after-${s.jobId}`, body);
  assert.equal(readback.status, 200, readback.text);
  unchanged('after the lease');
  const attempts = wireAttempts(w, s.jobId);
  assert.deepEqual([attempts.length, attempts.slice(0, 2).every((attempt) => attempt?.outcome === null), attempts[2]?.outcome?.status], [3, true, 200], 'the open attempt ended with no outcome; the readback has the outcome');
});

for (const [label, cut, broadcasts] of [['while its dispatch still runs', RESUME_CUTS.before, 0], ['after its broadcast', RESUME_CUTS.after, 1]]) {
  test(`a payment resume cut by a crash ${label} is refused as expired once its request expired`, async (t) => {
    const w = await controlledDelegatedPaymentWorld(t), suspended = await pendingPayment(w), { s, requestId, body, scope } = suspended;
    const resumeId = await resumeCutByCrash(w, suspended, cut);
    w.advance(30_001);
    const expired = await payWith(w, s, scope, resumeId, body);
    assert.deepEqual([expired.status, refusalOf(expired)], [408, 'peer_expired'], expired.text);
    assert.deepEqual(wired(w), { sign: 1, broadcast: broadcasts, submitPayment: 0 }, 'nothing signed or sent');
    assert.deepEqual([rowOf(w, resumeId).state, rowOf(w, requestId).state], ['pending', 'resuming'], 'the rows are unchanged');
  });
}

// A paid session whose first payment command kept its Deliverable CREATE withheld and has no saved answer: its request expired while the
// send approval was asked. Resolves with `{ s, requestId, body, scope }`.
async function unansweredPayment(w) {
  const s = await paidReady(w), requestId = `TEST-payment-${s.jobId}`, body = await w.payload(s, PAYMENTS);
  w.wallet.record.atSendApproval = () => { w.wallet.record.atSendApproval = null; w.advance(30_001); };
  const answer = await send(w, s, PAYMENTS, requestId);
  assert.deepEqual([answer.status, refusalOf(answer)], [408, 'peer_expired'], answer.text);
  // On a slow server the command is refused while the payment still ends in the background.
  for (let turn = 0; wireAttempts(w, s.jobId).at(-1) === null; turn++) {
    assert.ok(turn < 400, 'the payment ended');
    await new Promise((resolve) => { setTimeout(resolve, 25); });
  }
  return { s, requestId, body, scope: await w.scopeOf(s.jobId) };
}

test('an explicit resume sends the withheld CREATE of a payment whose request expired without a saved answer, once', async (t) => {
  const w = await controlledDelegatedPaymentWorld(t), { s, requestId, body, scope } = await unansweredPayment(w);
  assert.deepEqual([rowOf(w, requestId).state, wireAttempts(w, s.jobId)], ['pending', [ENDED_WITH_NO_OUTCOME]], 'the payment ended, and its row holds no answer');
  assert.deepEqual((await stateRead(w, s, `TEST-state-${s.jobId}`)).json.result.answer.resumeHint, { path: PAYMENTS, ...scope }, 'the seller names the withheld CREATE');
  w.wallet.grant.send = 'open';

  // Another CREATE, another payment body and a marker that cannot be read dispatch nothing and leave the row as it is.
  const before = effects(w), refused = async (label, named, payload) => {
    const answer = await payWith(w, s, named, `TEST-resume-${label}-${s.jobId}`, payload);
    assert.deepEqual([answer.status, refusalOf(answer)], [403, 'session_scope_refused'], `${label}: ${answer.text}`);
  };
  await refused('create', { ...scope, hash: '0'.repeat(64) }, body);
  await refused('body', scope, { ...body, txHash: '1'.repeat(64) });
  const key = `payment-create:dacs4:deliverable:${s.jobId}`, marker = (value) => withDatabase(w.wallet.path, (db) => db.prepare('UPDATE journal_meta SET value = ? WHERE key = ?').run(value, key));
  const kept = withDatabase(w.wallet.path, (db) => db.prepare('SELECT value FROM journal_meta WHERE key = ?').get(key).value);
  marker('{"TEST":"unreadable"}');
  // A storage failure leaves the scope undecided. No command may claim the payment.
  const rows = w.rows(), signatures = w.counts.delegatedSignatures;
  const unreadable = await payWith(w, s, scope, `TEST-resume-unreadable-${s.jobId}`, body);
  assert.deepEqual([unreadable.status, refusalOf(unreadable)], [503, 'operation_uncertain'], unreadable.text);
  assertUnsigned(unreadable, 'the journal cannot establish the scope');
  assert.deepEqual([w.rows(), w.counts.delegatedSignatures], [rows, signatures]);
  marker(kept);
  assert.deepEqual([effects(w), rowOf(w, requestId).state, rowOf(w, requestId).scope], [before, 'pending', null]);

  const resumed = await payWith(w, s, scope, `TEST-resume-${s.jobId}`, body);
  assert.equal(resumed.status, 200, resumed.text);
  await w.verifyPeer(resumed.text, resumed.peerHeader);
  assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [1, 1], 'the kept bytes sent once, never signed again');
  assert.deepEqual([rowOf(w, requestId).state, rowOf(w, requestId).scope, rowOf(w, requestId).resumedBy], ['pending', canonicalize(scope), `TEST-resume-${s.jobId}`],
    'the payment\'s row keeps the scope and the resume that used it');
  await refused('again', scope, body);
  const late = await send(w, s, PAYMENTS, requestId);
  assert.deepEqual([late.status, refusalOf(late)], [408, 'peer_expired'], 'the expired command itself stays refused');
  const later = await payWith(w, s, null, `TEST-payment-later-${s.jobId}`, body);
  assert.deepEqual([later.status, later.json.result.answer.delivery?.status], [200, 'delivery-ready'], later.text);
  assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [1, 1]);
});

test('a resume declined again after an unanswered payment is suspended and may be resumed again', async (t) => {
  const w = await ownKeyPaymentWorld(t), { s, body, scope } = await unansweredPayment(w);
  const declinedAgain = await payWith(w, s, scope, `TEST-resume-declined-${s.jobId}`, body);
  assert.deepEqual([declinedAgain.status, causeOf(declinedAgain)], [503, 'explicit_resume_required'], declinedAgain.text);
  await w.verifyPeer(declinedAgain.text, declinedAgain.peerHeader);
  assert.equal(rowOf(w, `TEST-resume-declined-${s.jobId}`).state, 'suspended');
  assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [1, 0]);
  w.wallet.grant.send = 'open';
  const resumed = await payWith(w, s, scope, `TEST-resume-${s.jobId}`, body);
  assert.equal(resumed.status, 200, resumed.text);
  assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [1, 1]);
  assertPaidOnce(w, s);
});

test('a first payment cut by a crash at its send approval is resumed once its open attempt has ended', async (t) => {
  const w = await controlledDelegatedPaymentWorld(t), s = await paidReady(w), requestId = `TEST-payment-${s.jobId}`, body = await w.payload(s, PAYMENTS);
  let back = null;
  w.wallet.record.atSendApproval = () => { w.wallet.record.atSendApproval = null; back = crashHere(w); throw declined(); };
  try { await send(w, s, PAYMENTS, requestId); } finally { back?.(); }
  w.wallet.reopen();
  await w.restart();
  w.wallet.grant.send = 'open';
  const scope = await w.scopeOf(s.jobId);
  const held = w.rows();
  // While the attempt is open the payment may still run.
  const early = await payWith(w, s, scope, `TEST-resume-early-${s.jobId}`, body);
  assert.deepEqual([early.status, refusalOf(early)], [503, 'operation_uncertain'], early.text);
  assertUnsigned(early, 'the first payment still has its lease');
  assert.deepEqual(w.rows(), held);
  assert.deepEqual(wired(w), { sign: 1, broadcast: 0, submitPayment: 0 });
  w.advance(ATTEMPT_LEASE_MS + 1);
  const resumed = await payWith(w, s, scope, `TEST-resume-${s.jobId}`, body);
  assert.equal(resumed.status, 200, resumed.text);
  assert.deepEqual(wired(w), { sign: 1, broadcast: 1, submitPayment: 0 }, 'the kept CREATE was sent once, never signed again');
});

test('a first payment cut by a crash at its send approval is refused as expired once its request expired', async (t) => {
  const w = await controlledDelegatedPaymentWorld(t), s = await paidReady(w), requestId = `TEST-payment-${s.jobId}`;
  let back = null;
  w.wallet.record.atSendApproval = () => { w.wallet.record.atSendApproval = null; back = crashHere(w); throw declined(); };
  try { await send(w, s, PAYMENTS, requestId); } finally { back?.(); }
  w.wallet.reopen();
  await w.restart();
  assert.equal(rowOf(w, requestId).state, 'pending', 'the crash left the payment unanswered');
  w.advance(30_001);
  const expired = await send(w, s, PAYMENTS, requestId);
  assert.deepEqual([expired.status, refusalOf(expired)], [408, 'peer_expired'], expired.text);
  assert.deepEqual(wired(w), { sign: 1, broadcast: 0, submitPayment: 0 }, 'nothing was sent');
  assert.equal(rowOf(w, requestId).state, 'pending', 'the row is unchanged');
});

// A second connection can see the exact marker even while the sending process still awaits the node.
function sendingMarker(w, scope, jobId) {
  const marker = withDatabase(w.wallet.path, (db) => JSON.parse(db.prepare('SELECT value FROM journal_meta WHERE key = ?').get(`payment-create:${scope.lane}`).value));
  assert.deepEqual(marker, { jobId, hash: scope.hash, disposition: 'sending' });
}

async function stopInPaymentBroadcast({ nativeOptions, checkpoint, initial }) {
  // The parent owns these directories. This process ends with the HTTP request still in flight.
  const w = await broadcastWorld({ mock, after() {} }, nativeOptions, initial);
  if (initial === 'contended') return interruptPayment(w, { checkpoint });
  const { s, requestId, scope, body } = initial === 'pending' ? await pendingPayment(w) : await suspendedPayment(w);
  const resumeId = 'TEST-payment-interrupted';
  const identity = (await w.payload(s, PROPOSALS)).transportIdentity;
  const { record, grant } = w.wallet;
  grant.send = 'open';
  record.duringBroadcast = (bytes) => {
    sendingMarker(w, scope, s.jobId);
    writeFileSync(checkpoint, serialize({ retained: w.native.retain(), bytes, scope, body, identity, requestId, resumeId,
      session: { jobId: s.jobId, capability: s.capability, scope: s.scope, delegation: s.delegation, agreementHash: s.agreementHash },
      sign: record.sign, broadcast: record.broadcast }), { mode: 0o600 });
    process.kill(process.pid, 'SIGKILL');
  };
  await payWith(w, s, scope, resumeId, body);
}

// Send the buyer's retained session to the restarted command mount without opening another session.
function retainedCommand(w, session) {
  const { agreementHash } = session;
  const fetch = fetchAsHost({ authority: new URL(w.native.listing.seller.publicEndpoint).host });
  return async (requestId, route, payload, headers = {}) => {
    const command = commandOf(session, { requestId, route, payload, scope: { agreementHash } });
    const response = await fetch(`${w.native.host().url}${DELEGATED_COMMANDS_PATH}`, { method: 'POST',
      headers: { 'content-type': 'application/json', ...headers }, body: canonicalize(command) });
    const json = await response.json();
    if (response.status === 200) assert.ok(response.headers.get(DACS_SELLER_HTTP_HEADER), JSON.stringify(json));
    return { status: response.status, json, peerHeader: response.headers.get(DACS_SELLER_HTTP_HEADER), derivedHeader: response.headers.get('x-dacs-derived-request') };
  };
}

async function paymentReadback(w, { session, scope, body, identity, bytes }, transfers) {
  const { jobId } = session, post = retainedCommand(w, session);
  const { grant, record } = w.wallet, steps = record.steps.length, reads = [];
  record.onRead = (hash) => reads.push(hash);
  grant.send = 'open';
  assert.equal(JSON.parse(bytes).hash, scope.hash);
  assert.equal(w.wallet.journal().journalId, scope.operationId);
  sendingMarker(w, scope, jobId);
  assert.equal(await w.scopeOf(jobId), null);
  const state = await post('TEST-state-sending', STATE, { transportIdentity: identity });
  assert.equal(state.status, 200, JSON.stringify(state.json));
  assert.equal(Object.hasOwn(state.json.result.answer, 'resumeHint'), false);
  const denied = await post('TEST-resume-sending', PAYMENTS, body, pointer(scope));
  assert.deepEqual([denied.status, refusalOf(denied)], [403, 'session_scope_refused'], JSON.stringify(denied.json));
  w.advance(ATTEMPT_LEASE_MS + 1);
  reads.length = 0;
  const held = await post('TEST-payment-pending', PAYMENTS, body);
  assert.deepEqual([held.status, held.json.result?.answer?.delivery?.status], [200, 'held'], JSON.stringify(held.json));
  assert.equal(reads[0], scope.hash, 'the journal reads the sent CREATE');
  sendingMarker(w, scope, jobId);
  assert.equal(await w.scopeOf(jobId), null);
  assert.equal(w.createsAt(scope.lane), 0);
  assert.equal(w.native.node.receive(bytes), true, 'the node includes the original bytes');
  const settled = await post('TEST-payment-applied', PAYMENTS, body);
  const delivery = settled.json.result?.answer?.delivery;
  assert.deepEqual([settled.status, delivery?.status, delivery?.logicalAddress], [200, 'delivery-ready', scope.lane], JSON.stringify(settled.json));
  assert.equal(w.createsAt(scope.lane), 1);
  assert.equal(w.native.node.transactionState(scope.hash), 'applied');
  assert.equal(await w.scopeOf(jobId), null);
  assert.equal(w.counts.buyerTransfers, transfers);
  assert.deepEqual(record.steps.slice(steps), [], 'recovery asked for no signature or broadcast');
}

test('another delegated HTTP payment can fail to sign while a broadcast awaits its answer', async (t) => {
  await interruptPayment(await ownKeyPaymentWorld(t), { signDuringBroadcast: true });
});

// Finish the second payment's evidence writes before the first Deliverable takes its account number.
// Then hold the second signature under the writer lock through the first order's send approval.
async function interruptPayment(w, { checkpoint, signDuringBroadcast = false } = {}) {
  const other = await paidReady(w), ready = await paidReady(w);
  const { record, grant } = w.wallet;
  const waiting = Promise.withResolvers(), proceed = Promise.withResolvers();
  record.atSignatureApproval = () => { record.atSignatureApproval = null; waiting.resolve(true); return proceed.promise; };
  const second = send(w, other, PAYMENTS);
  const entered = Promise.withResolvers(), answer = Promise.withResolvers(), refused = [];
  const signing = Promise.withResolvers(), refuse = Promise.withResolvers();
  let approval;
  try {
    assert.equal(await Promise.race([waiting.promise, second]), true);
    const { s, scope, body } = await suspendedPayment(w, ready);
    const identity = (await w.payload(s, PROPOSALS)).transportIdentity;
    grant.send = 'open';
    approval = holdNextSendApproval(w);
    record.duringBroadcast = (bytes) => {
      if (checkpoint) {
        sendingMarker(w, scope, s.jobId);
        writeFileSync(checkpoint, serialize({ retained: w.native.retain(), bytes, scope, body, identity,
          session: { jobId: s.jobId, capability: s.capability, scope: s.scope, delegation: s.delegation, agreementHash: s.agreementHash },
          sign: record.sign, broadcast: record.broadcast }), { mode: 0o600 });
        process.kill(process.pid, 'SIGKILL');
      }
      entered.resolve(bytes);
      return answer.promise;
    };
    record.beforeSignature = async ({ jobId }) => {
      signing.resolve(jobId);
      await refuse.promise;
      refused.push(jobId);
      throw new Error('TEST second signature refused');
    };
    const first = payWith(w, s, scope, 'TEST-payment-interrupted', body);
    assert.equal(await approval.reachedBefore(first), true);
    if (signDuringBroadcast) {
      approval.release();
      assert.equal(typeof await Promise.race([entered.promise, first]), 'string');
    }
    proceed.resolve();
    assert.equal(await Promise.race([signing.promise, second, first]), other.jobId);
    if (!signDuringBroadcast) {
      approval.release();
      await nextTurn();
      assert.deepEqual(record.steps.at(-1), { approveSendAhead: true });
      assert.equal(record.broadcast, 0, 'the open signature holds the writer');
    }
    refuse.resolve();
    const bytes = await Promise.race([entered.promise, first]);
    assert.equal(typeof bytes, 'string');
    sendingMarker(w, scope, s.jobId);
    assert.equal(await Promise.race([second.then(() => true), first.then(() => false)]), true, 'the second request ended inside broadcast');
    assert.deepEqual(refused, [other.jobId]);
    assert.equal(await w.wallet.journal().readSignedProjection({ logicalAddress: `dacs4:deliverable:${other.jobId}` }), null);
    sendingMarker(w, scope, s.jobId);
    answer.reject(new Error('TEST no broadcast answer'));
    const lost = await first;
    assert.deepEqual([lost.status, refusalOf(lost)], [503, 'operation_uncertain'], lost.text);
    sendingMarker(w, scope, s.jobId);
    record.beforeSignature = null;
    record.duringBroadcast = null;
    w.wallet.reopen();
    await w.restart();
    await paymentReadback(w, { session: s, scope, body, identity, bytes }, 2);
    assert.deepEqual([record.sign, record.broadcast], [1, 1]);
  } finally { proceed.resolve(); approval?.release(); refuse.resolve(); answer.resolve(); }
}

test('a delegated HTTP payment waits for another signature to fail and recovers its CREATE', async (t) => {
  await interruptPayment(await ownKeyPaymentWorld(t));
});

test('a lookup after the wire lease returns an unsigned stop for the retained prepared CREATE', async (t) => {
  const { w, s, body, requestId } = await stoppedAtFirstApproval(t);
  const original = rowOf(w, requestId), before = wireAttempts(w, s.jobId);
  const answer = await w.command(s, { route: PAYMENTS, requestId, payload: body, headers: { [REPLAY_ONLY_HEADER]: '1' } });
  assert.deepEqual([answer.status, refusalOf(answer), answer.peerHeader, answer.derivedHeader], [503, 'seller_stopped', null, null]);
  assert.match(answer.json.message, /^explicit_resume_required:/);
  assert.deepEqual([rowOf(w, requestId), wireAttempts(w, s.jobId), w.wallet.record.broadcast], [original, before, 0]);
});

test('a sweep leaves the held Deliverable to the buyer while resume approval is open', async (t) => {
  let approval;
  t.after(() => approval?.release());
  const w = await ownKeyPaymentWorld(t), { s, scope, body } = await suspendedPayment(w);
  const pass = w.agent().newPaymentPass();
  const before = structuredClone(w.wallet.record.steps);
  await pass();
  assert.deepEqual(w.wallet.record.steps, before);
  w.wallet.grant.send = 'open';
  approval = holdNextSendApproval(w);
  const resume = payWith(w, s, scope, `TEST-resume-sweep-${s.jobId}`, body);
  assert.equal(await approval.reachedBefore(resume), true);
  await pass();
  assert.deepEqual(w.wallet.record.steps, before);
  assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [1, 0]);
  approval.release();
  const answer = await resume;
  assert.equal(answer.status, 200, answer.text);
  await w.restart();
  await w.agent().newPaymentPass()();
  assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [1, 1]);
  assertPaidOnce(w, s);
});
