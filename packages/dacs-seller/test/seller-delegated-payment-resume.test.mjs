// A delegated payment whose Deliverable CREATE the seller's wallet withheld before any broadcast, on a real delegated host whose
// Deliverable journal approves each signature and send: the payment command answers a signed suspension, the ordinary payment route
// keeps its direct admission, a payment left open reconciles under the admission of its route, and a retained CREATE reaches the
// journal's recovery after a clean restart. The signed state answer names that CREATE in its resume hint, and the buyer's explicit
// resume is a new payment command carrying the hint as its scope pointer: it sends the kept bytes once. The wallet is a test double
// over the world's node; it withholds the way the production adapter does, by refusing the send approval (approval_required) with
// nothing sent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, DACS_SELLER_RESUME_HEADER } from '@kynesyslabs/dacs/wire';
import { createDeliverableWalletJournal } from '../src/index.mjs';
import { EXPLICIT_RESUME_SCOPE_HEADER } from '../src/dacs/explicit-resume.mjs';
import { REPLAY_ONLY_HEADER } from '../src/dacs/seller-delegated-commands.mjs';
import { createNativeDemDeliveryCapability } from '../src/dacs/native-dem-delivery-consumer.mjs';
import { openApprovalChannel } from '../src/cli/approval-channel.mjs';
import { currentCreateOperation } from '../src/devnet-demo/create-operation.mjs';
import { readDelegatedPaymentCreate, readPaymentCreateAdmission, withDelegatedPaymentCreate } from '../src/dacs/seller-payment-resume.mjs';
import { privateDirectory, watched } from './helpers/approval-channel-world.mjs';
import { commandRows } from './helpers/delegated-command-world.mjs';
import { seamedSellerHost, transportPath, withDatabase } from './helpers/delegated-custody-fixture.mjs';
import { paidDelegatedHostWorld } from './helpers/delegated-host.mjs';
import { fetchAsHost } from './helpers/listener-host.mjs';
import { nativePaymentWorld } from './helpers/native-payment-wire-fixture.mjs';
import { INACTIVE_FORK_NETWORK_INFO } from './helpers/network-info.mjs';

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
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-delivery-journal-')));
  const grant = { send: 'declined' }, record = { steps: [], sign: 0, broadcast: 0, admissions: [] };
  let journal = null;
  t.after(() => { journal?.close(); rmSync(dir, { recursive: true, force: true }); });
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
    signCreate: async (input, { authorize }) => { assert.equal(authorize(), true); record.sign++; record.steps.push('sign'); return signedDeliverable(input); },
    approveSendAhead: async (retained, { authorize }) => {
      await record.atSendApproval?.();
      record.steps.push({ approveSendAhead: authorize() });
      if (grant.send === 'declined') throw declined();
      return { approval: { release: async () => {} } };
    },
    broadcast: async ({ signedTransaction }) => {
      record.broadcast++; record.steps.push('broadcast');
      if (grant.broadcast === 'lost') throw new Error('TEST the broadcast answer was lost');
      node().receive(signedTransaction);
      await record.afterBroadcast?.();
    },
    readAccountNonce: async () => ({ nonce: node().accountNonce(key().address), blockHeight: node().blockHeight() }),
    readTransactionState: async ({ txHash }) => ({ state: node().transactionState(txHash), checkedThroughBlock: node().blockHeight() }) });
  // The Deliverable as the node reads it back, authenticated against the exact signed CREATE the journal kept.
  const readBack = async ({ logicalAddress, deliveryBinding }) => {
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
// send approval starts declined. `scopeOf(jobId)` is the journal's resume scope of the job's Deliverable CREATE.
async function controlledDelegatedPaymentWorld(t, options) {
  const holder = { native: null }, wallet = journalWallet(t, holder, options);
  const w = await paidDelegatedHostWorld(t, { capabilities: wallet.withJournal });
  holder.native = w.native;
  const scopeOf = (jobId) => wallet.journal().readWithheldCreateScope({ logicalAddress: `dacs4:deliverable:${jobId}`, jobId, expectedJournalId: wallet.journal().journalId });
  return { ...w, wallet, scopeOf, rows: () => commandRows({ path: transportPath(w.native.dataDirectory) }) };
}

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

test('a withheld delegated payment gives a signed suspension', async (t) => {
  const w = await controlledDelegatedPaymentWorld(t), s = await paidReady(w), requestId = `TEST-payment-${s.jobId}`;
  const answer = await send(w, s, PAYMENTS, requestId);
  assert.equal(answer.status, 503, answer.text);
  assert.deepEqual(Object.keys(answer.json.result.answer).sort(), ['cause', 'error', 'message'], answer.text);
  assert.deepEqual([answer.json.result.answer.error, answer.json.result.answer.cause], ['seller_stopped', 'explicit_resume_required']);
  await w.verifyPeer(answer.text, answer.peerHeader);
  assert.deepEqual([answer.json.request.jobId, answer.json.request.agreementHash, answer.json.request.route], [s.jobId, s.agreementHash, PAYMENTS], 'the answer names the Agreement it suspends');
  assert.deepEqual(w.wallet.record.steps, ['approveAhead', 'sign', 'releaseSignature', { approveSendAhead: true }],
    'one signature, kept, then the send approval refused while the seller\'s own authorization still holds; nothing broadcast');
  assert.deepEqual(admitted(w, s.jobId).map(({ admission, delegated }) => [admission.mode, delegated]), admitted(w, s.jobId).map(() => ['delegated', { jobId: s.jobId, explicitResumeScope: null }]),
    'the journal saw the delegated admission of this job on every call');
  const scope = await w.scopeOf(s.jobId), kept = await w.wallet.journal().readSignedProjection({ logicalAddress: `dacs4:deliverable:${s.jobId}` });
  assert.deepEqual(scope, { operationId: w.wallet.journal().journalId, lane: `dacs4:deliverable:${s.jobId}`, hash: kept.hash }, 'the retained CREATE is resumable');
  const suspended = w.rows().find((row) => row.requestId === requestId);
  assert.deepEqual([suspended.state, suspended.scope], ['suspended', canonicalize(scope)], 'the suspended row keeps the retained resume scope');
  const others = w.rows().filter((row) => row.requestId !== requestId);
  assert.ok(others.length > 0 && others.every((row) => row.state === 'completed' && row.scope === null), 'a completed row keeps none');

  const before = effects(w);
  const again = await send(w, s, PAYMENTS, requestId);
  assert.deepEqual([again.status, again.text, again.peerHeader, again.derivedHeader], [answer.status, answer.text, answer.peerHeader, answer.derivedHeader], 'the same signed suspension');
  assert.equal(w.rows().find((row) => row.requestId === requestId).scope, canonicalize(scope), 'a replay keeps the scope');
  assert.deepEqual(effects(w), before, 'an unscoped retry dispatches, signs and sends nothing');

  // The ordinary payment route of a delegated host is refused before any agent call.
  const fetch = fetchAsHost({ authority: new URL(w.native.listing.seller.publicEndpoint).host });
  const direct = await fetch(`${w.native.host().url}${PAYMENTS}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(await w.payload(s, PAYMENTS)) });
  assert.deepEqual([direct.status, (await direct.json()).error], [403, 'seller_session_identity_required']);
  assert.deepEqual(effects(w), before, 'neither payment entry is called');
  assert.deepEqual([w.counts.baseCalls.submitPayment, w.counts.baseCalls.submitDelegatedPayment], [0, 1]);
});

test('a lookup of a suspended payment repeats its signed suspension', async (t) => {
  const w = await controlledDelegatedPaymentWorld(t), { s, requestId, answer, body } = await suspendedPayment(w), before = effects(w);
  const looked = await w.command(s, { route: PAYMENTS, requestId, payload: body, headers: { 'x-dacs-replay-only': '1' } });
  assert.deepEqual([looked.status, looked.text, looked.derivedHeader, looked.peerHeader], [503, answer.text, answer.derivedHeader, answer.peerHeader]);
  assert.deepEqual([effects(w), rowOf(w, requestId).state], [before, 'suspended']);
});

test('a payment command for another claim under a withheld CREATE answers the withheld suspension', async (t) => {
  const w = await controlledDelegatedPaymentWorld(t), s = await paidReady(w);
  // The job's first claim reaches the journal as a delegated payment and keeps its Deliverable CREATE withheld before any broadcast.
  const payload = await w.payload(s, PAYMENTS);
  const first = await withDelegatedPaymentCreate({ jobId: s.jobId, explicitResumeScope: null }, () => w.agent().submitDelegatedPayment(payload))
    .then((answer) => ({ answer }), (error) => ({ error }));
  const withheld = await w.scopeOf(s.jobId);
  assert.notEqual(withheld, null, `the first claim's CREATE is withheld: ${first.error?.code ?? 'no refusal'}`);
  // A delegated command for the same job naming another transaction is answered the withheld suspension, which names no resume scope.
  const requestId = `TEST-payment-conflict-${s.jobId}`, body = { ...(await w.payload(s, PAYMENTS)), txHash: 'ab'.repeat(32) };
  const command = () => w.command(s, { route: PAYMENTS, requestId, payload: body });
  const refusal = await command();
  assert.deepEqual([refusal.status, refusal.json.result.answer.error, refusal.json.result.answer.cause],
    [503, 'seller_stopped', 'explicit_resume_required'], refusal.text);
  await w.verifyPeer(refusal.text, refusal.peerHeader);
  const row = w.rows().find((candidate) => candidate.requestId === requestId);
  assert.deepEqual([row.state, row.scope], ['suspended', null], 'the command is suspended and keeps no resume scope of its own');
  assert.equal(JSON.parse(row.text).result.answer.cause, 'explicit_resume_required', 'the stored answer is the suspension');
  const before = effects(w);
  const again = await command();
  assert.deepEqual([again.status, again.text, again.peerHeader, again.derivedHeader], [refusal.status, refusal.text, refusal.peerHeader, refusal.derivedHeader], 'the same suspension on repeat');
  assert.deepEqual(effects(w), before, 'a repeat dispatches, signs and sends nothing');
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
  const w = await controlledDelegatedPaymentWorld(t), s = await paidReady(w);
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
  const lost = await controlledDelegatedPaymentWorld(t), cut = await suspendedPayment(lost);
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

test('an ordinary paid route reaches the guarded Deliverable journal', async (t) => {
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
  const w = await controlledDelegatedPaymentWorld(t), s = await paidReady(w);
  assert.equal((await send(w, s, PAYMENTS)).json.result.answer.cause, 'explicit_resume_required');
  const withheld = await w.scopeOf(s.jobId);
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

test('a retained paid CREATE reaches journal recovery after a clean restart', async (t) => {
  // Delegated: the withheld CREATE survives one clean restart of the host and its journal, and only its exact scope sends it.
  const w = await controlledDelegatedPaymentWorld(t), s = await paidReady(w), other = await w.session();
  assert.equal((await send(w, s, PAYMENTS)).json.result.answer.cause, 'explicit_resume_required');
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

// The explicit resume scope pointer of `scope` as its request header value, and as the header itself.
const scopeText = (scope) => Buffer.from(canonicalize(scope), 'utf8').toString('base64url');
const pointer = (scope) => ({ [EXPLICIT_RESUME_SCOPE_HEADER]: scopeText(scope) });
// A payment command of `s` under `requestId` with `body` (the session's payment body by default), carrying `scope`'s pointer unless
// `scope` is null: the buyer's explicit resume when it names the suspended CREATE.
const payWith = async (w, s, scope, requestId, body) => w.command(s, { route: PAYMENTS, requestId, payload: body ?? await w.payload(s, PAYMENTS),
  headers: scope === null ? {} : pointer(scope) });
// A signed Agreement state read of `s` under `requestId` for `identity` (the session's own transport identity by default), with `headers`.
const stateRead = async (w, s, requestId, { identity, headers } = {}) => w.command(s, { route: STATE, requestId,
  payload: { transportIdentity: identity ?? (await w.payload(s, PROPOSALS)).transportIdentity }, headers });
const rowOf = (w, requestId) => w.rows().find((row) => row.requestId === requestId);
const refusalOf = (answer) => answer.json?.result?.answer?.error ?? answer.json?.error;
const causeOf = (answer) => answer.json?.result?.answer?.cause;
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
async function suspendedPayment(w) {
  const s = await paidReady(w), requestId = `TEST-payment-${s.jobId}`, body = await w.payload(s, PAYMENTS);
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

test('a fresh signed state read reports only a proved retained payment', async (t) => {
  const w = await controlledDelegatedPaymentWorld(t), s = await paidReady(w);
  const absent = await stateRead(w, s, `TEST-state-absent-${s.jobId}`);
  assert.equal(absent.status, 200, absent.text);
  assert.equal(Object.hasOwn(absent.json.result.answer, 'resumeHint'), false, 'no CREATE is kept yet');

  assert.equal(causeOf(await send(w, s, PAYMENTS)), 'explicit_resume_required');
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

test('the command mount rejects invalid resume headers before dispatch', async (t) => {
  const w = await controlledDelegatedPaymentWorld(t), { s, body, scope } = await suspendedPayment(w);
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
  const w = await controlledDelegatedPaymentWorld(t, { deliveryEvidenceEnabled: true }), payment = await suspendedPayment(w);
  assert.deepEqual(await resumeWithSilentOperator(t, w, payment),
    [{ status: 200, error: undefined, evidence: undefined, asks: 0, attempt: ENDED_WITH_NO_OUTCOME }, OUTLASTED]);
  assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [1, 1]);
  await finishesOnceApproved(w, payment);
  assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [1, 1]);
});

test('an explicit resume that finds its CREATE on the node leaves the ask for the new write to the next payment command', async (t) => {
  const w = await controlledDelegatedPaymentWorld(t, { deliveryEvidenceEnabled: true }), payment = await suspendedPayment(w);
  w.native.node.receive(JSON.stringify(await w.wallet.journal().readSignedProjection({ logicalAddress: `dacs4:deliverable:${payment.s.jobId}` })));
  const [resumed, next] = await resumeWithSilentOperator(t, w, payment);
  assert.deepEqual([resumed.asks, next], [0, OUTLASTED]);
  assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [1, 0]);
  await finishesOnceApproved(w, payment);
  assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [1, 0]);
});

test('matching suspended payment resumes once while conflicting scopes make no effect', async (t) => {
  const w = await controlledDelegatedPaymentWorld(t);
  // In progress, before the suspension is saved: no row can match a pointer, and an unscoped repeat meets the live attempt and is
  // answered that the payment is in progress; that answer is no suspension, so no row of it could ever be resumed.
  const s = await paidReady(w), requestId = `TEST-payment-${s.jobId}`, body = await w.payload(s, PAYMENTS);
  const early = holdNextSendApproval(w), first = send(w, s, PAYMENTS, requestId);
  try {
    assert.equal(await early.reachedBefore(first), true, 'the first payment reached its send approval');
    const before = effects(w), pointed = await w.scopeOf(s.jobId);
    const scoped = await payWith(w, s, pointed, `TEST-resume-early-${s.jobId}`, body);
    assert.deepEqual([scoped.status, refusalOf(scoped)], [403, 'session_scope_refused'], scoped.text);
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
    const other = await payWith(w, s, scope, `TEST-resume-second-${s.jobId}`, body);
    assert.deepEqual([other.status, refusalOf(other)], [403, 'session_scope_refused'], other.text);
    assert.equal(rowOf(w, requestId).state, 'resuming');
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
  const replayed = await send(w, s, PAYMENTS, requestId);
  assert.deepEqual([replayed.text, replayed.peerHeader], [suspended.text, suspended.peerHeader], 'the suspended ID replays its signed suspension');
  const pointedReplay = await payWith(w, s, scope, requestId, body);
  assert.deepEqual([pointedReplay.text, pointedReplay.peerHeader], [suspended.text, suspended.peerHeader], 'also with a pointer');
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
  assert.deepEqual((await send(w, s, PAYMENTS, requestId)).text, suspended.text, 'after a restart the suspended ID still replays');
  assert.deepEqual([w.wallet.record.sign, w.wallet.record.broadcast], [1, 1], 'and nothing is sent again');
});

test('a resume refused before its broadcast answers a signed suspension and may be resumed again', async (t) => {
  const w = await controlledDelegatedPaymentWorld(t), { s, requestId, answer: suspended, body, scope } = await suspendedPayment(w);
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
  const w = await controlledDelegatedPaymentWorld(t), { s, requestId, body, scope } = await suspendedPayment(w);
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
  const w = await controlledDelegatedPaymentWorld(t), { s, requestId, body, scope } = await suspendedPayment(w), resumeId = `TEST-resume-slow-${s.jobId}`;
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
  const w = await controlledDelegatedPaymentWorld(t), { s, requestId, answer: suspended, body, scope } = await suspendedPayment(w);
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
  const w = await controlledDelegatedPaymentWorld(t), { s, requestId, body, scope } = await suspendedPayment(w);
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

test('a payment resume cut by a crash while its dispatch still runs keeps the wire\'s replay and a later resume sends the CREATE once', async (t) => {
  const w = await controlledDelegatedPaymentWorld(t), suspended = await suspendedPayment(w), { s, requestId, body, scope } = suspended;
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
  assert.deepEqual([second.status, refusalOf(second)], [403, 'session_scope_refused'], second.text);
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
  const w = await controlledDelegatedPaymentWorld(t), suspended = await suspendedPayment(w), { s, requestId, body, scope } = suspended;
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
    const w = await controlledDelegatedPaymentWorld(t), suspended = await suspendedPayment(w), { s, requestId, body, scope } = suspended;
    const resumeId = await resumeCutByCrash(w, suspended, cut);
    w.advance(30_001);
    const expired = await payWith(w, s, scope, resumeId, body);
    assert.deepEqual([expired.status, refusalOf(expired)], [408, 'peer_expired'], expired.text);
    assert.deepEqual(wired(w), { sign: 1, broadcast: broadcasts, submitPayment: 0 }, 'nothing signed or sent');
    assert.deepEqual([rowOf(w, resumeId).state, rowOf(w, requestId).state], ['pending', 'resuming'], 'the rows are unchanged');
  });
}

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
