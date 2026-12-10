// A delegated payment whose Deliverable CREATE the seller's wallet withheld before any broadcast, on a real delegated host whose
// Deliverable journal approves each signature and send: the payment command answers a signed suspension, the ordinary payment route
// keeps its direct admission, a payment left open reconciles under the admission of its route, and a retained CREATE reaches the
// journal's recovery after a clean restart. The wallet is a test double over the world's node; it withholds the way the production
// adapter does, by refusing the send approval (approval_required) with nothing sent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { createDeliverableWalletJournal } from '../src/index.mjs';
import { createNativeDemDeliveryCapability } from '../src/dacs/native-dem-delivery-consumer.mjs';
import { readDelegatedPaymentCreate, readPaymentCreateAdmission, withDelegatedPaymentCreate } from '../src/dacs/seller-payment-resume.mjs';
import { commandRows } from './helpers/delegated-command-world.mjs';
import { seamedSellerHost, transportPath } from './helpers/delegated-custody-fixture.mjs';
import { paidDelegatedHostWorld } from './helpers/delegated-host.mjs';
import { fetchAsHost } from './helpers/listener-host.mjs';
import { nativePaymentWorld } from './helpers/native-payment-wire-fixture.mjs';
import { INACTIVE_FORK_NETWORK_INFO } from './helpers/network-info.mjs';

const { proposals: PROPOSALS, commitments: COMMITMENTS, payments: PAYMENTS } = DACS_SELLER_HTTP_PATHS;
// The host's lease of an open wire attempt (the native payment world's).
const ATTEMPT_LEASE_MS = 300_000;
const declined = () => Object.assign(new Error('TEST the operator declined the send'), { code: 'approval_required' });

// The seller's Deliverable journal and the native delivery capability made from it, over the node of the world `holder.native`
// names once it exists. `grant.send` ('declined' or 'open') answers each send approval, and `grant.broadcast = 'lost'` makes each
// broadcast fail with no answer and nothing applied; `record` keeps every wallet step, the
// signature and broadcast counts, and the payment admission the journal saw on each call, and runs `record.atSignatureApproval()`,
// when set, while a signature approval is asked. `withJournal(built)` gives a host start
// the capability and the journal's resume; `reopen()` closes the journal so the next host start opens it again.
function journalWallet(t, holder) {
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
      record.steps.push({ approveSendAhead: authorize() });
      if (grant.send === 'declined') throw declined();
      return { approval: { release: async () => {} } };
    },
    broadcast: async ({ signedTransaction }) => {
      record.broadcast++; record.steps.push('broadcast');
      if (grant.broadcast === 'lost') throw new Error('TEST the broadcast answer was lost');
      node().receive(signedTransaction);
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
    return { ...built, deliveryEvidenceEnabled: false, nativeDemDelivery, resumeDeliverableCreate: journal.resume };
  };
  const reopen = () => { journal.close(); journal = null; };
  return { grant, record, withJournal, reopen, journal: () => journal };
}

// The controlled delegated host: the real delegated host world, its Deliverable signed through the journal wallet above, whose
// send approval starts declined. `scopeOf(jobId)` is the journal's resume scope of the job's Deliverable CREATE.
async function controlledDelegatedPaymentWorld(t) {
  const holder = { native: null }, wallet = journalWallet(t, holder);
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
  assert.deepEqual([suspended.state, suspended.resumeScope], ['suspended', canonicalize(scope)], 'the suspended row keeps the retained resume scope');
  const others = w.rows().filter((row) => row.requestId !== requestId);
  assert.ok(others.length > 0 && others.every((row) => row.state === 'completed' && row.resumeScope === null), 'a completed row keeps none');

  const before = effects(w);
  const again = await send(w, s, PAYMENTS, requestId);
  assert.deepEqual([again.status, again.text, again.peerHeader, again.derivedHeader], [answer.status, answer.text, answer.peerHeader, answer.derivedHeader], 'the same signed suspension');
  assert.equal(w.rows().find((row) => row.requestId === requestId).resumeScope, canonicalize(scope), 'a replay keeps the scope');
  assert.deepEqual(effects(w), before, 'an unscoped retry dispatches, signs and sends nothing');

  // The ordinary payment route of a delegated host is refused before any agent call.
  const fetch = fetchAsHost({ authority: new URL(w.native.listing.seller.publicEndpoint).host });
  const direct = await fetch(`${w.native.host().url}${PAYMENTS}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(await w.payload(s, PAYMENTS)) });
  assert.deepEqual([direct.status, (await direct.json()).error], [403, 'seller_session_identity_required']);
  assert.deepEqual(effects(w), before, 'neither payment entry is called');
  assert.deepEqual([w.counts.baseCalls.submitPayment, w.counts.baseCalls.submitDelegatedPayment], [0, 1]);
});

test('a payment claim the route refuses keeps its refusal, not the withheld suspension', async (t) => {
  const w = await controlledDelegatedPaymentWorld(t), s = await paidReady(w);
  // The job's first claim reaches the journal as a delegated payment and keeps its Deliverable CREATE withheld before any broadcast.
  const payload = await w.payload(s, PAYMENTS);
  const first = await withDelegatedPaymentCreate({ jobId: s.jobId, explicitResumeScope: null }, () => w.agent().submitDelegatedPayment(payload))
    .then((answer) => ({ answer }), (error) => ({ error }));
  const withheld = await w.scopeOf(s.jobId);
  assert.notEqual(withheld, null, `the first claim's CREATE is withheld: ${first.error?.code ?? 'no refusal'}`);
  // A delegated command for the same job naming another transaction is refused 409 by the Base route and keeps that answer.
  const requestId = `TEST-payment-conflict-${s.jobId}`, body = { ...(await w.payload(s, PAYMENTS)), txHash: 'ab'.repeat(32) };
  const command = () => w.command(s, { route: PAYMENTS, requestId, payload: body });
  const refusal = await command();
  assert.deepEqual([refusal.status, refusal.json.result.answer.error], [409, 'seller_native_evidence_conflict'], refusal.text);
  assert.equal(refusal.json.result.answer.cause, undefined, 'the conflict keeps its own answer');
  await w.verifyPeer(refusal.text, refusal.peerHeader);
  const row = w.rows().find((candidate) => candidate.requestId === requestId);
  assert.deepEqual([row.state, row.resumeScope], ['completed', null], 'the conflict is stored as a completed answer');
  assert.equal(JSON.parse(row.text).result.answer.error, 'seller_native_evidence_conflict', 'the stored answer is the conflict');
  const before = effects(w);
  const again = await command();
  assert.deepEqual([again.status, again.text, again.peerHeader, again.derivedHeader], [refusal.status, refusal.text, refusal.peerHeader, refusal.derivedHeader], 'the same conflict on repeat');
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
  // Delegated: the withheld payment leaves its attempt open; a second command for the same claim reconciles it inside its own
  // delegated admission, and the retained CREATE is still sent only on the buyer's explicit resume.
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
