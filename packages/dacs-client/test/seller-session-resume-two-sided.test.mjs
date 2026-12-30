// A buyer's explicit resume of a delegated payment the seller withheld, against the real paid delegated host. The host's Deliverable
// wallet asks the test for each send approval; refusing the first one makes the seller keep its signed CREATE and answer the payment
// command with a signed suspension. The buyer's command client then names that CREATE in one scope header on a new payment command,
// sent through the real pinned connector, and the seller sends the kept CREATE once.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { canonicalize, contentHash } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_LIMITS, DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS, signWireResponse } from '@kynesyslabs/dacs/wire';
import { nodeTransactionAnswer } from '../../../test/helpers/node-transaction-answer.mjs';

// Seller source loads after the kit guard fixture; the buyer world installs its admission double before any client source.
await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { delegatedBuyerWorld } = await import('./helpers/delegated-buyer-world.mjs');
const { withOwnKeyObject } = await import('../../dacs-seller/test/helpers/agent-signing.mjs');
const { refuseResumedPayment } = await import('./helpers/approval-reader.mjs');
const { storedWorld } = await import('./helpers/stored-request-fixture.mjs');
const { startHttpsSeller } = await import('./helpers/seller-https-rig.mjs');
const { createSellerHttpsConnector, SellerHttpsConnectorError } = await import('../src/dacs/seller-https-connector.mjs');
const { createSellerSessionCommandClient } = await import('../src/dacs/seller-session-command-client.mjs');
const { SELLER_ANSWER_CLASS } = await import('../src/dacs/seller-response-class.mjs');
const { commandExpectation, delegatedCommandBody, routeEntries, savedCommandBody, selectedEffectEntry } = await import('../src/dacs/delegated-commands.mjs');
const { usesNativeAgreementPayment } = await import('../src/dacs/native-agreement-payment-consumer.mjs');
const { sellerSessionEnd } = await import('../src/dacs/protocol-purchases.mjs');
const { DEM_DELIVERY_CONTEXT_SOURCE } = await import('../src/dacs/dem-delivery-context-consumer.mjs');
const { createNativePaymentEvidenceConsumer } = await import('../../dacs-seller/src/dacs/native-payment-evidence-consumer.mjs');
const { createDemosSr2Adapter, createInMemoryDemosSr2Journal } = await import('../src/dacs/demos-sr2-adapter.mjs');

const { payments: PAYMENTS, state: STATE } = DACS_SELLER_HTTP_PATHS;
const COMMANDS = DACS_SELLER_SESSION_PATHS.commands;
const SCOPE_HEADER = 'x-dacs-explicit-resume-scope';
const LOOKUP_HEADER = 'x-dacs-replay-only';
const SUSPENDED_MODE = Object.freeze({ answerClass: 'suspended', cause: 'explicit_resume_required' });
const SUSPENDED_FINISH_REFUSED = 'the suspended finish needs the signed explicit_resume_required payment answer';
// The seller's expiry of a command it derives the request of, from its own clock.
const COMMAND_LIFETIME_MS = 30_000;
// How long the seller keeps a payment command waiting before it answers that the payment is in progress.
const PAYMENT_ANSWER_WAIT_MS = 10_000;
// A resume's deadline: the command's lifetime and five seconds, so a seller still waiting on its send approval answers on the call.
const RESUME_DEADLINE_MS = 35_000;
const HEADER_MAX = 4096;

const scopeText = (scope) => Buffer.from(canonicalize(scope), 'utf8').toString('base64url');
const json = (bytes) => JSON.parse(Buffer.from(bytes).toString('utf8'));
const answerOf = (relayedOrBytes) => json(relayedOrBytes.body ?? relayedOrBytes).result.answer;
const refused = (code) => (error) => error?.code === code;
const typeRefusal = (error) => error instanceof TypeError && error.message === SUSPENDED_FINISH_REFUSED;
/** The change of the host's next answer that replaces its answer with `refusal` under `status`, signed again with the seller's own key. */
const resignedRefusal = (w, refusal, status = 503) => async (answer) => {
  const derived = JSON.parse(Buffer.from(answer.headers['x-dacs-derived-request'], 'base64url').toString('utf8')), { binding } = w.admission, { sellerKey } = w.native;
  const text = canonicalize({ ...json(answer.body), result: { answer: refusal } });
  const peer = await signWireResponse(derived.envelope.payload, status, text, { signer: { claim: sellerKey.claim, sign: (bytes) => sellerKey.sign(bytes) }, binding,
    local: w.admission.currentLocal(), purchaseProfile: binding.profile, now: w.now() });
  return { status, headers: { ...answer.headers, 'x-dacs-seller-peer': peer }, body: Buffer.from(text) };
};

/** A paid purchase run through the public service up to its submitted Agreement: the row then waits for the buyer's approval. */
async function agreedPurchase(w) {
  const p = w.purchase({ agreementContext: DEM_DELIVERY_CONTEXT_SOURCE });
  const begin = await p.call('agreementBeginRequest', { address: w.address });
  await p.call('agreementBeginAccept', { buyerProofSignature: w.walletSign(begin.message) });
  const identity = await p.call('agreementIdentity', { address: w.address });
  const delegation = await p.call('agreementDelegation', { delegationSignature: w.walletSign(identity.delegation.message) });
  const presentationSignature = w.walletSign(delegation.message);
  await p.call('agreementIdentityAccept', { presentationSignature });
  await p.call('agreementContextAccept');
  const { request } = await p.call('agreementPlan', { signature: presentationSignature });
  await p.call('agreementSubmit', { agreementSignature: w.walletSign(request.agreementMessage) });
  return p;
}

// The cases with this world run with a seller's own key object, which signs any answer: the key of the seller package signs no suspension,
// and the buyer reads one a seller's own key signed.
const ownKeyWorld = (t, options) => delegatedBuyerWorld(t, { paid: true, sendControl: { capabilities: withOwnKeyObject }, ...options });

/**
 * A paid purchase whose first payment command the seller withheld: the buyer approves and pays, the first send approval is refused,
 * and the reported transfer sends the payment command. It waits for the host's own answer to that command, which a loaded machine
 * may give after the buyer's call ended; the buyer then sends the same command once more on a recheck and the seller answers it
 * from its suspended row. Returns `{ p, requestId, entry, reported }`: the payment command's ID, its handoff entry and what the
 * public report call resolved.
 */
async function withheldPurchase(w) {
  const p = await agreedPurchase(w);
  await w.handOff(p);
  w.approval.script.push('refuse');
  let answered;
  const hostAnswered = new Promise((resolve) => { answered = resolve; });
  w.changeNext(PAYMENTS, (answer) => { answered(); return answer; });
  const reported = await p.call('reportWalletResult', { txHash: w.buyerPays(p) });
  await hostAnswered;
  if (!w.stored(p.id).state.protocol.sellerSuspension) await p.call('protocolRecheck');
  const [[requestId, entry]] = routeEntries(w.stored(p.id).state.protocol, PAYMENTS);
  return { p, requestId, entry, reported };
}

/**
 * The buyer's command client for world `w`'s seller over the world's pinned connector. Its requests are kept in a separate stored
 * purchase row, so the purchase under test records nothing for them; `sessionRecords()` lists that row's session records.
 */
async function commandClient(t, w) {
  const store = await storedWorld(t), requestRecords = store.records();
  const { seller } = w.native.listing;
  const client = createSellerSessionCommandClient({ endpoint: seller.publicEndpoint, seller: seller.identity.presentedBy, connector: w.connector, requestRecords,
    admission: w.admission, assertNotStopped: requestRecords.assertNotStopped, now: w.now });
  const sessionRecords = () => Object.entries(store.p.get().state.protocol.sellerRequests ?? {}).filter(([key]) => key.startsWith('session:'));
  return { client, sessionRecords, store };
}

/** The command of purchase `p` on `route` under `requestId` with `payload`, and what the buyer expects of the seller's answer to it. */
function routeCommand(w, p, requestId, route, payload) {
  const protocol = w.stored(p.id).state.protocol, body = delegatedCommandBody(protocol, requestId, route, payload);
  return { body, expected: commandExpectation(protocol, body) };
}
const paymentCommand = (w, p, requestId, payload) => routeCommand(w, p, requestId, PAYMENTS, payload);
/** The signed Agreement state read of purchase `p` under `requestId`. */
const stateCommand = (w, p, requestId) => routeCommand(w, p, requestId, STATE, { transportIdentity: w.stored(p.id).state.protocol.agreementTransportIdentity });

// The held attempt's reason when the seller answered with a classified suspension or another unauthenticated outcome.
const UNAVAILABLE = 'paid, delivery not confirmed yet; do not pay again (seller agent response is unavailable or unauthenticated; the operation outcome may be unknown)';
/** The last evidence-step event of purchase `p`: a held row's code or cause is kept in its data. */
const heldEvent = (w, p) => w.events(p.id).filter(({ type }) => type === 'protocol_native-evidence').at(-1);
const deliverablesOn = (w) => w.native.node.applied.filter((entry) => entry.artifactKind === 'Deliverable');
const scopeHeadersSent = (w) => w.sent(COMMANDS).map((request) => request.headers[SCOPE_HEADER]);

const suspensionOf = (w, p) => w.stored(p.id).state.protocol.sellerSuspension;
/** The resume entries `[requestId, entry]` of purchase `p`, the latest first. */
const resumeEntries = (w, p) => routeEntries(w.stored(p.id).state.protocol, PAYMENTS).filter(([, entry]) => entry.resumeOf);
/** The buyer's explicit act: the public recheck naming suspension `id`. */
const act = (p, id) => p.call('protocolRecheck', { resumeSuspensionId: id });
/** Counts the node's reads of transaction `hash` from now on, as the buyer's resume readback makes them. */
function txReads(w, hash) {
  const seen = [], prior = w.native.node.script.onRead;
  w.native.node.script.onRead = (read) => { prior?.(read); if (read.message === 'getTxByHash' && read.hash === hash) seen.push(read); };
  return () => seen.length;
}
const sessionRecord = (w, p, requestId) => w.records(p.id).find(([key]) => key === `session:${requestId}`)?.[1];
/** One read of `lane` through a fresh read-only SR-2 adapter over the buyer's chain source, as the resume readback builds it. */
const laneRead = (w, lane, signedProjection) => createDemosSr2Adapter({ rpcUrl: w.chainSource.pins.endpoint, sourceCapability: w.chainSource, now: w.now,
  signal: AbortSignal.timeout(10_000), journal: { ...createInMemoryDemosSr2Journal(), put: async () => { throw new Error('TEST the reader is read-only'); } } })
  .read(lane, { expectedWriter: w.native.listing.seller.identity.presentedBy, ...(signedProjection ? { signedProjection } : {}) });
/**
 * Asserts that purchase `p` was paid by its resume and is no longer suspended: its payment evidence read back from the chain. The
 * seller answers a resumed payment with its Deliverable held until its own readback, so the purchase stays payment-evidenced.
 */
/** Holds the host's next send approval until `release()`, then gives it, or refuses it when `declined`; `reached` resolves when the host asks for it. */
function holdApproval(w, { declined = false } = {}) {
  let arrived, release;
  const reached = new Promise((resolve) => { arrived = resolve; }), released = new Promise((resolve) => { release = resolve; });
  w.approval.script.push(async (_request, grant) => {
    arrived();
    await released;
    if (!declined) return;
    grant.outcome = 'released';
    throw Object.assign(new Error('TEST the operator refused the send'), { code: 'approval_required' });
  });
  return { reached, release };
}
// A test that holds the seller's approval past the resume's 35-second deadline fails instead of waiting for ever.
const HELD = { timeout: 200_000 };
/** Resolves once `condition()` holds, checking it as the event loop turns, within ten seconds. */
async function until(condition) {
  for (let turns = 0; !condition(); turns++) {
    if (turns > 500) throw new Error('TEST the condition never held');
    await new Promise((resolve) => { setTimeout(resolve, 20); });
  }
}
/** Moves the world clock past the end of purchase `p`'s seller capability: its resume window. */
const closeWindow = (w, p) => w.advanceBoth(w.stored(p.id).state.protocol.sessionCommandCapability.expiresAt - w.now() + 1);
const refusedWith = (code, message) => (error) => error?.code === code && (message === undefined || error.message === message);
/** A state read command of purchase `p` under a fresh ID, in the resume's state read form, and the real request records of `p`. */
function stateFiller(w, p) {
  const protocol = w.stored(p.id).state.protocol;
  return () => delegatedCommandBody(protocol, randomUUID(), STATE, { transportIdentity: protocol.agreementTransportIdentity });
}
/** Stores session request records on purchase `p` through its real request records until it holds `total`; returns their keys. */
function fillRecords(w, p, total) {
  const records = w.requestRecords(p.id), next = stateFiller(w, p), keys = [];
  for (let count = w.records(p.id).length; count < total; count++) {
    const body = next();
    records.start(COMMANDS, body);
    keys.push(`session:${body.requestId}`);
  }
  return keys;
}
/** The handoff entry that brings purchase `p`'s handoff total to `over` code units past what a first resume needs, counted as the adapter counts. */
function handoffFiller(w, p, payload, over) {
  const protocol = w.stored(p.id).state.protocol, reserve = DACS_SELLER_HTTP_LIMITS.maxResponseBodyBytes;
  const length = (body) => Buffer.from(canonicalize(body)).toString('base64url').length + reserve;
  const saved = Object.entries(protocol.delegatedCommandHandoffs).filter(([id]) => id !== 'TEST-filler')
    .reduce((sum, [, entry]) => sum + entry.bodyB64.length + (entry.answer === undefined ? reserve : canonicalize(entry.answer).length), 0);
  const needed = saved + 4096 + length(stateFiller(w, p)()) + length(delegatedCommandBody(protocol, randomUUID(), PAYMENTS, payload));
  const answer = {}, bodyB64 = 'A'.repeat(64 * 1024 * 1024 - needed - canonicalize(answer).length + over);
  return { ...protocol.delegatedCommandHandoffs, 'TEST-filler': { route: DACS_SELLER_HTTP_PATHS.contextChallenge, stage: 'answered', bodyB64, answer } };
}
function assertResumedReports(w, p, previous) {
  const [[requestId, retry]] = resumeEntries(w, p);
  assert.notEqual(retry.resumeOf, previous.resumeOf);
  assert.deepEqual(retry.explicitResumeScope, previous.explicitResumeScope);
  const rows = w.sellerCommandRows();
  for (const id of [previous.resumeOf, retry.resumeOf]) {
    const report = rows.find(row => row.requestId === id);
    assert.deepEqual([report.state, report.resumedBy, report.scope], ['resumed', requestId, canonicalize(retry.explicitResumeScope)]);
  }
  assert.deepEqual(deliverablesOn(w).map(entry => entry.hash), [retry.explicitResumeScope.hash]);
}
function assertPaidResume(w, p) {
  const row = w.stored(p.id), [[, head]] = resumeEntries(w, p);
  assert.deepEqual([row.status, row.state.protocol.stage, row.state.protocol.nativeEvidence.nativeReadback, row.state.protocol.sellerSuspension], ['settled_verified', 'payment-evidenced', 'present', undefined]);
  assert.deepEqual([head.stage, head.refusal, head.inFlight, head.answer.result.answer.delivery.status], ['answered', undefined, undefined, 'held']);
}

/**
 * The buyer's act on purchase `p`, suspended under `id`, once the chain showed the Deliverable of its resume whose answer was lost. It
 * asks for the seller's stored result with one ordinary command under a new ID (`ended`: with a read-only lookup, and as that result is
 * still held, with a report of the same command, saving no new one). It never sends the resume again, and the seller sends nothing
 * more: the buyer holds that result and is no longer suspended.
 */
async function assertReceiptByAct(w, p, id, { ended = false } = {}) {
  const [[resumeId]] = resumeEntries(w, p), payments = () => w.commandSends(PAYMENTS), before = payments().length, scoped = scopeHeadersSent(w).filter(Boolean).length;
  const entriesOf = () => routeEntries(w.stored(p.id).state.protocol, PAYMENTS), known = entriesOf().map(([requestId]) => requestId), approvals = w.approval.prepared.length;
  await act(p, id);
  const added = entriesOf().filter(([requestId]) => !known.includes(requestId)), asked = payments().slice(before).map(({ requestId }) => requestId);
  const lookups = w.sent(COMMANDS).slice(-2).map(({ headers }) => headers[LOOKUP_HEADER]);
  if (ended) assert.deepEqual([asked, added, lookups], [[resumeId, resumeId], [], ['1', undefined]], 'the act looked the resume up and reported its payment once');
  else assert.deepEqual([asked, added.map(([, entry]) => [entry.reaskOf, entry.resumeOf, entry.stage])], [added.map(([requestId]) => requestId), [[resumeId, undefined, 'answered']]], 'the act asked once, under a new ID');
  assert.equal(scopeHeadersSent(w).filter(Boolean).length, scoped, 'the resume was not sent again');
  const { status, state: { protocol } } = w.stored(p.id), head = protocol.delegatedCommandHandoffs[resumeId];
  assert.deepEqual([status, protocol.nativeEvidence.nativeReadback, protocol.sellerSuspension, head.stage, head.answer, head.resumeReadback],
    ['settled_verified', 'present', undefined, 'pending', undefined, 'included']);
  assert.deepEqual([deliverablesOn(w).length, w.approval.prepared.length], [1, approvals], 'the seller asked for no send and sent nothing more');
  // Either way the seller read its Deliverable back.
  // The wallet of this world publishes no signed Deliverable, so the buyer's own last read stays open here (paid-receipt-recovery has it).
  assert.equal(protocol.nativeEvidence.delivery, 'delivery-ready');
  await p.call('protocolRecheck');
  assert.deepEqual([w.stored(p.id).status, suspensionOf(w, p), deliverablesOn(w).length], ['settled_verified', undefined, 1], 'nothing suspends the purchase again');
}



const otherHash = 'ab12'.repeat(16);
const resumeRefusal = { error: 'TEST-session-123', message: `TEST-session-123 ${otherHash}` };
const views = async (w, p) => {
  const { protocolView, diagnosticProtocolView } = await import('../src/dacs/protocol-purchases.mjs');
  const row = w.stored(p.id);
  return [protocolView(row), diagnosticProtocolView(row), w.events(p.id)];
};


test('a refused payment shows the reported transaction hash after reopening', async (t) => {
  const w = await delegatedBuyerWorld(t, { paid: true }), p = await agreedPurchase(w);
  await w.handOff(p);
  const txHash = w.buyerPays(p);
  w.changeNext(PAYMENTS, resignedRefusal(w, { error: 'job_closed', message: otherHash }, 409));
  await p.call('reportWalletResult', { txHash });
  w.restart();
  const shown = await views(w, p);
  assert.equal(heldEvent(w, p).data.code, 'job_closed');
  assert.equal(shown[0].lastAttempt.txHash, txHash);
  assert.ok(!JSON.stringify(shown).includes(otherHash));
});

test('a refused resumed payment keeps its full answer privately and stays pending after reopening', async (t) => {
  const w = await delegatedBuyerWorld(t, { paid: true, sendControl: true }), { p } = await withheldPurchase(w), { id } = suspensionOf(w, p);
  let answer;
  w.changeNext(PAYMENTS, async (original) => {
    const changed = await resignedRefusal(w, resumeRefusal)(original);
    answer = json(changed.body);
    return changed;
  });
  const result = await act(p, id), sends = w.commandSends(PAYMENTS).length;
  w.restart();
  const [[, head]] = resumeEntries(w, p);
  assert.ok(answer);
  assert.deepEqual(head.refusedAnswer, { status: 503, answer });
  assert.deepEqual([head.stage, head.unresolved, head.answer, head.refusal, suspensionOf(w, p).id], ['pending', true, undefined, undefined, id]);
  const shown = JSON.stringify([result, await views(w, p)]);
  for (const text of [resumeRefusal.error, otherHash]) assert.ok(!shown.includes(text));
  await p.call('protocolRecheck');
  assert.equal(w.commandSends(PAYMENTS).length, sends);
});

test('a resumed payment refusal uses a plain error and the saved command hash', async (t) => {
  const { OperationError } = await import('../src/client-errors.mjs');
  const w = await delegatedBuyerWorld(t, { paid: true, sendControl: true }), { p } = await withheldPurchase(w), { id } = suspensionOf(w, p);
  w.changeNext(PAYMENTS, resignedRefusal(w, resumeRefusal));
  // The payment step catches the error to record a held attempt. Observe it at that check.
  let refusal;
  Object.defineProperty(OperationError, Symbol.hasInstance, { configurable: true, value(error) {
    const matches = Function.prototype[Symbol.hasInstance].call(this, error);
    if (matches && error.details?.status === 503) refusal = error;
    return matches;
  } });
  try { await act(p, id); } finally { delete OperationError[Symbol.hasInstance]; }
  const [[, head]] = resumeEntries(w, p), { txHash } = savedCommandBody(head).body.payload;
  assert.equal(txHash, w.coordinates(p.id).reportedTxHash);
  assert.equal(refusal.code, 'seller_refusal_invalid');
  assert.equal(refusal.message, 'the seller refused this request: seller_refusal_invalid');
  assert.deepEqual(refusal.details, { status: 503, txHash });
});

test('a refused state read keeps the suspension and reports the buyer transaction hash', async (t) => {
  const w = await delegatedBuyerWorld(t, { paid: true, sendControl: true }), { p } = await withheldPurchase(w), suspension = suspensionOf(w, p);
  const sends = w.commandSends(PAYMENTS).length, txHash = w.coordinates(p.id).reportedTxHash;
  w.changeNext(STATE, resignedRefusal(w, { error: 'job_closed', message: otherHash }, 409));
  await assert.rejects(act(p, suspension.id), { code: 'job_closed', details: { status: 409, txHash } });
  assert.deepEqual(suspensionOf(w, p), suspension);
  assert.deepEqual([w.commandSends(PAYMENTS).length, resumeEntries(w, p).length], [sends, 0]);
});
