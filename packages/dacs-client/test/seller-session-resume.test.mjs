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
// The world moves `Date` and `performance` itself, so a case that waits in real time reads this clock.
const realMs = () => Number(process.hrtime.bigint() / 1_000_000n);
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

test('a command resume carries one canonical scope without changing its stored body', async (t) => {
  await t.test('a paid purchase on the world reaches settled_verified with one buyer transfer', async (t) => {
    const w = await delegatedBuyerWorld(t, { paid: true }), p = await agreedPurchase(w);
    const { agreement } = w.stored(p.id).state.protocol, created = w.native.node.applied.filter((entry) => entry.logicalAddress === agreement.anchorReceipt.logicalAddress);
    assert.deepEqual(created, [{ logicalAddress: agreement.anchorReceipt.logicalAddress, artifactKind: 'Agreement', hash: agreement.anchorReceipt.transactionRef.value }],
      'the Agreement receipt is the world\'s own for the buyer\'s one Agreement CREATE on the node');
    assert.equal(w.stored(p.id).status, 'awaiting_approval');
    await w.handOff(p);
    assert.equal(w.stored(p.id).status, 'payment_handoff');
    const nonce = w.native.node.accountNonce(w.address), txHash = w.buyerPays(p);
    assert.equal(w.native.node.accountNonce(w.address), nonce + 1, 'the buyer made exactly one transfer');
    await p.call('reportWalletResult', { txHash });
    await p.call('protocolRecheck');
    const row = w.stored(p.id);
    assert.equal(row.status, 'settled_verified');
    assert.equal(usesNativeAgreementPayment(row), true);
    assert.equal(w.coordinates(p.id).reportedTxHash, txHash);
    assert.equal(typeof w.coordinates(p.id).verifiedAt, 'string');
  });

  await t.test('the seller holds a withheld payment with a signed suspension and the buyer holds its row', async (t) => {
    const w = await ownKeyWorld(t), { p, requestId, entry, reported } = await withheldPurchase(w);
    const [relayed] = w.relayed(PAYMENTS), answer = answerOf(relayed.answer);
    assert.equal(relayed.answer.status, 503);
    assert.deepEqual(Object.keys(answer).sort(), ['cause', 'error', 'message']);
    assert.deepEqual([answer.error, answer.cause], ['seller_stopped', 'explicit_resume_required']);
    assert.equal(typeof relayed.answer.headers['x-dacs-seller-peer'], 'string', 'the answer is signed');
    // The buyer keeps the signed suspension on the payment command's entry and suspends the purchase until its explicit resume; the
    // public call resolves with the row held at the evidence step.
    assert.equal(typeof reported, 'object');
    const protocol = w.stored(p.id).state.protocol, { step, outcome, reason, causeCode } = protocol.attempts.at(-1);
    assert.deepEqual({ step, outcome, reason, causeCode }, { step: 'native-evidence', outcome: 'held', reason: UNAVAILABLE, causeCode: 'status-5xx' });
    assert.equal(heldEvent(w, p).data.causeCode, 'status-5xx');
    assert.deepEqual([entry.stage, entry.refusal], ['answered', { status: 503, error: 'seller_stopped', message: answer.message, cause: 'explicit_resume_required' }]);
    assert.deepEqual([protocol.sellerSuspension.cause, protocol.sellerSuspension.path], ['explicit_resume_required', PAYMENTS]);
    assert.equal(w.sellerCommandRows().find((r) => r.requestId === requestId)?.state, 'suspended');
    assert.deepEqual(deliverablesOn(w), [], 'nothing broadcast');
    assert.equal(w.approval.prepared.length, 1, 'one send approval was asked, and refused');
  });

  await t.test('a seller that cannot verify the transfer never holds a withheld payment', async (t) => {
    const unreachable = () => { throw new Error('TEST no payment evidence read'); };
    // The host's evidence consumer, reading an address nothing answers: the host keeps its own anchor, as the host requires.
    const capabilities = (built) => ({ ...built, nativePaymentEvidence: createNativePaymentEvidenceConsumer({ rpcUrl: 'http://127.0.0.1:1',
      anchorEvidence: built.nativePaymentEvidence.anchorEvidence, fetchImpl: unreachable }) });
    const w = await delegatedBuyerWorld(t, { paid: true, sendControl: { capabilities } }), { requestId } = await withheldPurchase(w);
    const [{ answer }] = w.relayed(PAYMENTS), cause = answer.status === 503 ? answerOf(answer)?.cause : undefined;
    assert.notEqual(cause, 'explicit_resume_required', 'the seller did not withhold');
    assert.notEqual(w.sellerCommandRows().find((r) => r.requestId === requestId)?.state, 'suspended');
    assert.equal(w.approval.prepared.length, 0, 'no Deliverable reached its send approval');
  });

  await t.test('the send control needs the paid world', async (t) => {
    await assert.rejects(delegatedBuyerWorld(t, { sendControl: true }), TypeError);
  });

  await t.test('a scoped resume reaches the seller through the real connector and is paid once', async (t) => {
    const w = await ownKeyWorld(t), { p, requestId, entry } = await withheldPurchase(w);
    const { client, sessionRecords } = await commandClient(t, w), scope = await w.withheldScope(p.jobId);
    assert.deepEqual(Object.keys(scope).sort(), ['hash', 'lane', 'operationId']);
    const before = w.now();
    w.advanceBoth(1000);
    assert.equal(w.now(), before + 1000, 'one move of the world clock moves the clock the seller signs with');
    const { body, expected } = paymentCommand(w, p, 'TEST-resume-1', savedCommandBody(entry).body.payload);
    assert.notEqual(body.requestId, requestId);
    assert.equal(canonicalize(body.body), canonicalize(savedCommandBody(entry).body), 'the inner payment body is the suspended one');
    const sentAt = w.now(), applied = deliverablesOn(w).length, prepared = w.approval.prepared.length;
    const resumed = await client.command({ body, expected, timeoutMs: RESUME_DEADLINE_MS, explicitResumeScope: scope });
    assert.equal(resumed.status, 200, Buffer.from(resumed.bodyBytes).toString('utf8'));
    assert.equal(resumed.replayed, false);
    assert.deepEqual([resumed.request.requestId, resumed.request.expiresAt], [body.requestId, sentAt + COMMAND_LIFETIME_MS], 'the seller derived the new command\'s expiry');
    assert.equal(typeof resumed.request.nonce, 'string');
    assert.deepEqual(scopeHeadersSent(w).filter((header) => header !== undefined), [scopeText(scope)], 'only the resume carried the scope, as its canonical text');
    assert.equal(w.approval.prepared.length, prepared + 1, 'the resume reached the send approval, which was given');
    assert.deepEqual(deliverablesOn(w).slice(applied).map(({ hash }) => hash), [scope.hash], 'the kept CREATE was sent once');
    const [, sent] = w.native.node.retain().transactions.find(([hash]) => hash === scope.hash), { transportBinding } = w.stored(p.id).terms.protocol;
    assert.deepEqual([sent.content.network, sent.content.data[1].metadata.networkBinding], ['testnet', transportBinding], 'the sent CREATE binds the buyer\'s source');
    const rows = w.sellerCommandRows();
    assert.deepEqual([rows.find((r) => r.requestId === requestId)?.state, rows.find((r) => r.requestId === body.requestId)?.state], ['resumed', 'completed']);
    assert.equal(routeEntries(w.stored(p.id).state.protocol, PAYMENTS).find(([id]) => id === requestId)[1].bodyB64, entry.bodyB64, 'the suspended entry is unchanged');

    // A signed ordinary answer keeps its snapshot: the same command again is answered from it, with nothing sent.
    resumed.finish();
    assert.equal(sessionRecords().find(([key]) => key === `session:${body.requestId}`)[1].lastClass, SELLER_ANSWER_CLASS.RESULT);
    const sends = w.sent(COMMANDS).length, again = await client.command({ body, expected, explicitResumeScope: scope });
    assert.deepEqual([again.replayed, again.status, Buffer.from(again.bodyBytes).equals(Buffer.from(resumed.bodyBytes))], [true, 200, true]);
    assert.equal(w.sent(COMMANDS).length, sends);
    assert.equal(deliverablesOn(w).length, applied + 1);
  });

  await t.test('a malformed scope or a scope on another route is refused before anything is reserved or sent', async (t) => {
    const w = await ownKeyWorld(t), { p, entry } = await withheldPurchase(w);
    const { client, sessionRecords } = await commandClient(t, w), scope = await w.withheldScope(p.jobId);
    const { body, expected } = paymentCommand(w, p, 'TEST-resume-invalid', savedCommandBody(entry).body.payload);
    const sends = w.sent(COMMANDS).length, records = sessionRecords().length;
    for (const [label, call] of [
      ['a scope with another member', { body, expected, explicitResumeScope: { ...scope, extra: 'x' } }],
      ['a scope without its hash', { body, expected, explicitResumeScope: { operationId: scope.operationId, lane: scope.lane } }],
      ['an empty operation ID', { body, expected, explicitResumeScope: { ...scope, operationId: '' } }],
      ['an empty lane', { body, expected, explicitResumeScope: { ...scope, lane: '' } }],
      ['an upper-case hash', { body, expected, explicitResumeScope: { ...scope, hash: scope.hash.toUpperCase() } }],
      ['a short hash', { body, expected, explicitResumeScope: { ...scope, hash: scope.hash.slice(1) } }],
      ['a number in place of the lane', { body, expected, explicitResumeScope: { ...scope, lane: 7 } }],
      ['null', { body, expected, explicitResumeScope: null }],
      ['the scope text in place of the scope', { body, expected, explicitResumeScope: scopeText(scope) }],
      ['a scope on the state route', { ...stateCommand(w, p, 'TEST-state-scoped'), explicitResumeScope: scope }],
    ]) await assert.rejects(client.command(call), refused('seller_request_invalid'), label);
    assert.equal(sessionRecords().length, records, 'nothing was reserved');
    assert.equal(w.sent(COMMANDS).length, sends, 'nothing was sent');

    // Without the argument the command goes out with no scope header.
    const plain = await client.command({ body, expected });
    assert.equal(answerOf(plain.bodyBytes).cause, 'explicit_resume_required');
    assert.deepEqual(scopeHeadersSent(w).slice(sends), [undefined]);
  });

  await t.test('a scope header at the 4096-character bound is sent and one over is refused before anything is reserved', async (t) => {
    const w = await delegatedBuyerWorld(t, { paid: true, sendControl: true }), { p, entry } = await withheldPurchase(w);
    const { client, sessionRecords } = await commandClient(t, w), scope = await w.withheldScope(p.jobId);
    // A lane that makes the canonical scope 3072 bytes long is 4096 base64url characters; one byte more is 4098.
    const padded = (extra) => ({ ...scope, lane: `${scope.lane}${'x'.repeat(3072 - Buffer.byteLength(canonicalize(scope)) + extra)}` });
    assert.deepEqual([scopeText(padded(0)).length, scopeText(padded(1)).length], [HEADER_MAX, HEADER_MAX + 2]);
    const over = paymentCommand(w, p, 'TEST-resume-over', savedCommandBody(entry).body.payload), sends = w.sent(COMMANDS).length, records = sessionRecords().length;
    await assert.rejects(client.command({ ...over, explicitResumeScope: padded(1) }), refused('seller_request_invalid'));
    assert.deepEqual([sessionRecords().length, w.sent(COMMANDS).length], [records, sends], 'nothing reserved or sent');
    // At the bound the header is sent; the seller holds no CREATE under that lane and refuses the pointer.
    const at = paymentCommand(w, p, 'TEST-resume-at', savedCommandBody(entry).body.payload);
    await assert.rejects(client.command({ ...at, explicitResumeScope: padded(0) }), refused('seller_command_answer_invalid'), 'the refusal is unsigned');
    assert.deepEqual(scopeHeadersSent(w).slice(sends), [scopeText(padded(0))]);
    const { answer } = w.relayed(PAYMENTS).at(-1);
    assert.deepEqual([answer.status, json(answer.body).error], [403, 'session_scope_refused'], 'the seller read the pointer and refused it');
    assert.deepEqual(deliverablesOn(w), [], 'nothing broadcast');
  });

  await t.test('the suspended finish records the withheld payment answer with no snapshot', async (t) => {
    const w = await ownKeyWorld(t), { p, entry } = await withheldPurchase(w);
    const { client, sessionRecords, store } = await commandClient(t, w), payload = savedCommandBody(entry).body.payload;
    const command = paymentCommand(w, p, 'TEST-payment-again', payload), recordOf = () => sessionRecords().find(([key]) => key === 'session:TEST-payment-again')[1];
    // The seller answers an unscoped payment command for the withheld CREATE with its signed suspension.
    const first = await client.command(command);
    assert.deepEqual([first.status, answerOf(first.bodyBytes).cause], [503, 'explicit_resume_required']);
    // Left unfinished, as after a stop before the save: the same command sends its stored bytes again and the seller answers the same.
    const second = await client.command(command);
    assert.deepEqual([second.replayed, Buffer.from(second.bodyBytes).equals(Buffer.from(first.bodyBytes))], [false, true]);
    assert.equal(recordOf().lastClass, SELLER_ANSWER_CLASS.UNKNOWN);
    second.finish(SUSPENDED_MODE);
    assert.deepEqual([recordOf().lastClass, recordOf().answer], [SELLER_ANSWER_CLASS.SUSPENDED, undefined], 'suspended, with no answer snapshot');
    assert.deepEqual([store.p.get().state.protocol.sellerSuspension?.cause], ['explicit_resume_required']);
    second.finish();
    assert.deepEqual([recordOf().lastClass, recordOf().answer], [SELLER_ANSWER_CLASS.SUSPENDED, undefined], 'a later finish stores nothing');
    assert.deepEqual(deliverablesOn(w), [], 'nothing broadcast');
  });

  await t.test('the suspended finish refuses any other answer and records nothing', async (t) => {
    const w = await ownKeyWorld(t), { p, entry } = await withheldPurchase(w);
    const { client, sessionRecords } = await commandClient(t, w), payload = savedCommandBody(entry).body.payload;
    const recordOf = (requestId) => sessionRecords().find(([key]) => key === `session:${requestId}`)[1];
    const withheld = await client.command(paymentCommand(w, p, 'TEST-payment-held', payload));
    for (const mode of [{ answerClass: 'suspended' }, { ...SUSPENDED_MODE, cause: 'operation_suspended' }, { ...SUSPENDED_MODE, answerClass: 'result' },
      { ...SUSPENDED_MODE, extra: true }, 'suspended', null]) {
      assert.throws(() => withheld.finish(mode), typeRefusal, JSON.stringify(mode));
    }
    assert.equal(recordOf('TEST-payment-held').lastClass, SELLER_ANSWER_CLASS.UNKNOWN, 'a refused mode records nothing');
    // A replayed answer: the ordinary finish keeps the withheld answer's snapshot, and its replay is not suspended again.
    withheld.finish();
    const replay = await client.command(paymentCommand(w, p, 'TEST-payment-held', payload));
    assert.equal(replay.replayed, true);
    assert.throws(() => replay.finish(SUSPENDED_MODE), typeRefusal);
    assert.equal(recordOf('TEST-payment-held').lastClass, SELLER_ANSWER_CLASS.RESULT);
    // Another route's signed answer.
    const read = await client.command(stateCommand(w, p, 'TEST-state-read'));
    assert.equal(read.status, 200);
    assert.throws(() => read.finish(SUSPENDED_MODE), typeRefusal);
    assert.equal(recordOf('TEST-state-read').lastClass, SELLER_ANSWER_CLASS.UNKNOWN);
    // The paid answer of the resume.
    const resumed = await client.command({ ...paymentCommand(w, p, 'TEST-resume-paid', payload), timeoutMs: RESUME_DEADLINE_MS, explicitResumeScope: await w.withheldScope(p.jobId) });
    assert.equal(resumed.status, 200);
    assert.throws(() => resumed.finish(SUSPENDED_MODE), typeRefusal);
    assert.equal(recordOf('TEST-resume-paid').lastClass, SELLER_ANSWER_CLASS.UNKNOWN);
    resumed.finish();
    assert.equal(recordOf('TEST-resume-paid').lastClass, SELLER_ANSWER_CLASS.RESULT, 'the ordinary finish still stores the paid answer');
    // Another signed refusal of the same route and status, signed with the seller's own key: it names another cause, so it suspends no
    // withheld CREATE, and the ordinary finish keeps its snapshot.
    w.changeNext(PAYMENTS, resignedRefusal(w, { error: 'seller_stopped', message: 'TEST the operation is suspended', cause: 'operation_suspended' }));
    const other = await client.command(paymentCommand(w, p, 'TEST-payment-other', payload));
    assert.deepEqual([other.status, answerOf(other.bodyBytes).cause], [503, 'operation_suspended'], 'a signed refusal with another cause');
    assert.throws(() => other.finish(SUSPENDED_MODE), typeRefusal);
    assert.equal(recordOf('TEST-payment-other').lastClass, SELLER_ANSWER_CLASS.UNKNOWN, 'a refused mode records nothing');
    other.finish();
    assert.deepEqual([recordOf('TEST-payment-other').lastClass, recordOf('TEST-payment-other').answer.status], [SELLER_ANSWER_CLASS.RESULT, 503], 'the ordinary finish keeps the refusal');
  });

  await t.test('the connector admits the scope header only on the commands path and only up to 4096 characters', async (t) => {
    let lookups = 0;
    const tls = await startHttpsSeller(t, (_req, res) => res.writeHead(200, { 'content-type': 'application/json' }).end('{}'));
    const port = Number(new URL(tls.origin).port), host = new URL(tls.origin).hostname;
    const connector = createSellerHttpsConnector({ resolveHost: async (...args) => { lookups++; return tls.resolveHost(...args); },
      request: (options, callback) => tls.request({ ...options, port, servername: host }, callback) });
    const send = (path, value) => connector.send({ origin: `https://${host}`, path, method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json', [SCOPE_HEADER]: value },
      body: Buffer.from('{}'), deadlineMs: 10_000, maxResponseBytes: 1024, maxResponseHeaderBytes: 16384 });
    const value = 'A'.repeat(HEADER_MAX);
    assert.equal((await send(COMMANDS, value)).status, 200);
    assert.deepEqual([tls.seen.requests.length, tls.seen.requests[0].headers[SCOPE_HEADER]], [1, value], 'the front received the value byte for byte');
    const admitRefusal = (error) => error instanceof SellerHttpsConnectorError && error.phase === 'admit' && error.dispatched === false;
    await assert.rejects(send(COMMANDS, `${value}A`), admitRefusal, 'one character over the bound');
    await assert.rejects(send(PAYMENTS, value), admitRefusal, 'the payment route');
    await assert.rejects(send(DACS_SELLER_SESSION_PATHS.begin, value), admitRefusal, 'the session begin route');
    assert.deepEqual([lookups, tls.seen.requests.length], [1, 1], 'no refused call looked up the seller or reached it');
  });
});

test('a payment lookup carries one fixed header and is refused anywhere else before it is sent', async (t) => {
  await t.test('the client looks up only a payment command that resumes nothing, and reports the status of an unsigned answer', async (t) => {
    const w = await delegatedBuyerWorld(t, { paid: true, sendControl: true }), { p, entry } = await withheldPurchase(w);
    const { client, sessionRecords } = await commandClient(t, w), payment = paymentCommand(w, p, 'TEST-lookup', savedCommandBody(entry).body.payload);
    const sends = w.sent(COMMANDS).length, records = sessionRecords().length;
    for (const [label, call] of [['beside a resume scope', { ...payment, explicitResumeScope: await w.withheldScope(p.jobId) }], ['on the state route', stateCommand(w, p, 'TEST-state-lookup')]]) {
      await assert.rejects(client.command({ ...call, replayOnly: true }), refused('seller_request_invalid'), label);
    }
    assert.deepEqual([sessionRecords().length, w.sent(COMMANDS).length], [records, sends], 'nothing was reserved or sent');
    // The seller has no record of this command: it answers the lookup unsigned and keeps none.
    await assert.rejects(client.command({ ...payment, replayOnly: true }), (error) => error.code === 'seller_command_answer_invalid' && error.details.unsignedStatus === 503);
    assert.deepEqual(w.sent(COMMANDS).slice(sends).map(({ headers }) => headers[LOOKUP_HEADER]), ['1']);
    assert.equal(w.sellerCommandRows().some((row) => row.requestId === 'TEST-lookup'), false);
  });

  await t.test('the connector admits the lookup header only on the commands path and only as 1', async (t) => {
    const tls = await startHttpsSeller(t, (_req, res) => res.writeHead(200, { 'content-type': 'application/json' }).end('{}'));
    const port = Number(new URL(tls.origin).port), host = new URL(tls.origin).hostname;
    const connector = createSellerHttpsConnector({ resolveHost: tls.resolveHost, request: (options, callback) => tls.request({ ...options, port, servername: host }, callback) });
    const send = (path, value) => connector.send({ origin: `https://${host}`, path, method: 'POST', headers: { accept: 'application/json', [LOOKUP_HEADER]: value },
      body: Buffer.from('{}'), deadlineMs: 10_000, maxResponseBytes: 1024, maxResponseHeaderBytes: 16384 });
    assert.equal((await send(COMMANDS, '1')).status, 200);
    for (const [path, value] of [[COMMANDS, 'true'], [COMMANDS, ''], [PAYMENTS, '1'], [DACS_SELLER_SESSION_PATHS.begin, '1']]) {
      await assert.rejects(send(path, value), (error) => error instanceof SellerHttpsConnectorError && error.phase === 'admit' && error.dispatched === false, `${path} ${value}`);
    }
    assert.deepEqual(tls.seen.requests.map(({ headers }) => headers[LOOKUP_HEADER]), ['1']);
  });
});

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

test('only the authenticated suspended payment leaves its request unfinished', async (t) => {
  await t.test('the signed withheld answer is saved, then its session record is suspended with no snapshot and the suspension names the payment route', async (t) => {
    const w = await ownKeyWorld(t), { p, requestId, entry } = await withheldPurchase(w);
    assert.deepEqual([entry.stage, entry.refusal.cause, entry.answer.result.answer.cause], ['answered', 'explicit_resume_required', 'explicit_resume_required']);
    const record = sessionRecord(w, p, requestId);
    assert.deepEqual([record.lastClass, record.answer], [SELLER_ANSWER_CLASS.SUSPENDED, undefined], 'the record keeps its session key and no answer snapshot');
    assert.deepEqual([suspensionOf(w, p).cause, suspensionOf(w, p).path], ['explicit_resume_required', PAYMENTS]);
    assert.deepEqual([w.stored(p.id).state.protocol.attempts.at(-1).outcome, heldEvent(w, p).data.causeCode], ['held', 'status-5xx']);
    // An automatic recheck and a restart answer from the suspension, with nothing sent.
    const sends = w.sent(COMMANDS).length;
    await p.call('protocolRecheck');
    w.restart();
    await p.call('protocolRecheck');
    assert.equal(w.sent(COMMANDS).length, sends);
  });

  await t.test('a withheld answer whose bytes were changed after signing keeps nothing and suspends nothing', async (t) => {
    const w = await ownKeyWorld(t), p = await agreedPurchase(w);
    await w.handOff(p);
    w.approval.script.push('refuse');
    const mutated = (answer) => ({ ...answer, body: Buffer.from(answer.body.toString('utf8').replace('explicit_resume_required', 'explicit_resume_altered')) });
    w.changeNext(PAYMENTS, mutated);
    await p.call('reportWalletResult', { txHash: w.buyerPays(p) });
    const [[, entry]] = routeEntries(w.stored(p.id).state.protocol, PAYMENTS);
    assert.deepEqual([entry.stage, entry.answer, suspensionOf(w, p)], ['pending', undefined, undefined]);
    assert.equal(w.stored(p.id).state.protocol.attempts.at(-1).outcome, 'held');
  });

  await t.test('a stop between the answer save and the suspended finish records the suspension from the saved answer on the next recheck', async (t) => {
    const w = await ownKeyWorld(t), p = await agreedPurchase(w);
    await w.handOff(p);
    w.approval.script.push('refuse');
    w.failWrites((write) => write?.event === 'seller_suspended');
    await p.call('reportWalletResult', { txHash: w.buyerPays(p) });
    const [[requestId, entry]] = routeEntries(w.stored(p.id).state.protocol, PAYMENTS);
    assert.deepEqual([entry.refusal.cause, suspensionOf(w, p)], ['explicit_resume_required', undefined], 'the answer is saved and the finish never ran');
    w.failWrites(null);
    w.restart();
    const sends = w.sent(COMMANDS).length;
    await p.call('protocolRecheck');
    assert.deepEqual([suspensionOf(w, p).cause, suspensionOf(w, p).path], ['explicit_resume_required', PAYMENTS]);
    assert.equal(sessionRecord(w, p, requestId).answer, undefined, 'no answer snapshot');
    assert.equal(w.sent(COMMANDS).length, sends, 'the saved answer was replayed with nothing sent');
  });

  await t.test('the resume\'s state read reaches the seller under its own ID while the suspension is still stored', async (t) => {
    const w = await ownKeyWorld(t), { p } = await withheldPurchase(w);
    const suspension = suspensionOf(w, p), held = w.holdNext(STATE), acting = act(p, suspension.id);
    await held.reached;
    const [[readId, read]] = routeEntries(w.stored(p.id).state.protocol, STATE).filter(([, entry]) => entry.resumeOf === suspension.id);
    assert.deepEqual([read.stage, suspensionOf(w, p)?.id], ['pending', suspension.id], 'the state read is saved and sent before the suspension clears');
    assert.equal(w.commandSends(STATE).filter((sent) => sent.requestId === readId).length, 1);
    held.release();
    await acting;
    assert.equal(routeEntries(w.stored(p.id).state.protocol, STATE).find(([id]) => id === readId)[1].stage, 'answered');
    const [[resumeId]] = resumeEntries(w, p);
    assert.equal(sessionRecord(w, p, resumeId).lastClass, SELLER_ANSWER_CLASS.RESULT, 'the paid answer keeps its snapshot');
  });
});

test('a saved suspended handoff requires its matching buyer act across crash and conflict', async (t) => {
  await t.test('a matching act sends one new resume command and is paid once; a repeat or a restart sends nothing more', async (t) => {
    const w = await ownKeyWorld(t), { p, requestId, entry } = await withheldPurchase(w);
    const suspension = suspensionOf(w, p), sends = w.commandSends(PAYMENTS).length, scope = await w.withheldScope(p.jobId);
    await act(p, 'TEST-another-suspension');
    assert.deepEqual([w.commandSends(PAYMENTS).length, suspensionOf(w, p)], [sends, suspension], 'a wrong suspension ID sends and clears nothing');
    assert.equal((await laneRead(w, scope.lane)).status, 'absent', 'nothing is at the Deliverable lane before the resume');
    await act(p, suspension.id);
    // The node's copy of the sent CREATE does not authenticate as it is; rebuilt with the node-filled hashes reset, it reads back.
    const tx = (await w.chainSource.readRpc('/', { method: 'nodeCall', params: [{ message: 'getTxByHash', data: { hash: scope.hash } }] }, { signal: AbortSignal.timeout(10_000) })).response;
    await assert.rejects(laneRead(w, scope.lane), refused('invalid'));
    const rebuilt = { hash: tx.hash, content: { ...tx.content, gcr_edits: tx.content.gcr_edits.map((edit) => ({ ...edit, txhash: edit.txhash === scope.hash ? '' : edit.txhash })) }, signature: tx.signature };
    const read = await laneRead(w, scope.lane, rebuilt);
    assert.deepEqual([read.status, read.receipt.transactionRef.value], ['present', scope.hash]);
    const [[resumeId, resumed], ...more] = resumeEntries(w, p);
    assert.deepEqual(more, []);
    assert.notEqual(resumeId, requestId);
    assert.deepEqual([resumed.resumeOf, resumed.resumeSuspension.id, resumed.stage, resumed.inFlight, resumed.refusal], [requestId, suspension.id, 'answered', undefined, undefined]);
    assert.equal(canonicalize(savedCommandBody(resumed).body), canonicalize(savedCommandBody(entry).body), 'the inner payment body is the suspended one');
    assert.deepEqual(resumed.explicitResumeScope, scope, 'the scope is the seller\'s retained CREATE, read from its signed hint');
    assert.deepEqual(w.commandSends(PAYMENTS).slice(sends).map((sent) => sent.requestId), [resumeId], 'one new command, and the suspended ID is not sent again');
    assert.deepEqual(scopeHeadersSent(w).filter(Boolean), [scopeText(resumed.explicitResumeScope)]);
    assert.equal(deliverablesOn(w).length, 1, 'the kept CREATE was broadcast once');
    assertPaidResume(w, p);
    // A repeat act and a restart send nothing more. An automatic recheck of the resume's held delivery asks the seller again
    // under a new command ID with the same payload, which is what delivers it.
    const after = w.sent(COMMANDS).length;
    await act(p, suspension.id);
    assert.equal(w.commandSends(PAYMENTS).length, sends + 1, 'a repeat act sends nothing');
    await p.call('protocolRecheck');
    const [[reaskId, reask]] = routeEntries(w.stored(p.id).state.protocol, PAYMENTS);
    assert.deepEqual([reaskId === resumeId, reask.stage, reask.reaskOf, canonicalize(savedCommandBody(reask).body.payload), reask.answer.result.answer.delivery.status],
      [false, 'answered', resumeId, canonicalize(savedCommandBody(resumed).body.payload), 'delivery-ready'], 'the recheck re-asks with the same payload and delivers');
    w.restart();
    await p.call('protocolRecheck');
    assert.equal(w.commandSends(PAYMENTS).length, sends + 2);
    assert.equal(deliverablesOn(w).length, 1);
    assert.ok(w.sent(COMMANDS).length >= after);
    assert.deepEqual(resumeEntries(w, p).map(([id]) => id), [resumeId], 'no second resume ID');
  });

  await t.test('a resume refused before broadcast closes and keeps its suspension across a restart; each later act makes one new ID until one is paid', async (t) => {
    const w = await ownKeyWorld(t), { p, requestId, entry } = await withheldPurchase(w);
    const { id } = suspensionOf(w, p), payload = savedCommandBody(entry).body.payload;
    // The seller refuses resume A before broadcast; the process stops at the suspended finish's write.
    w.approval.script.push('refuse');
    w.failWrites((write) => write?.event === 'seller_suspended');
    await act(p, id);
    w.failWrites(null);
    const [[a, refusedA]] = resumeEntries(w, p);
    assert.deepEqual([refusedA.stage, refusedA.refusedUnsent, refusedA.refusal.cause, refusedA.retryOf, refusedA.inFlight], ['answered', true, 'explicit_resume_required', undefined, undefined]);
    assert.deepEqual([suspensionOf(w, p).id, heldEvent(w, p).data.causeCode, deliverablesOn(w).length], [id, 'status-5xx', 0]);
    assert.equal(selectedEffectEntry(w.stored(p.id).state.protocol, PAYMENTS, payload), requestId, 'an ordinary call takes the withheld entry, never the refused one');
    w.restart();
    const reads = txReads(w, refusedA.explicitResumeScope.hash), sends = w.sent(COMMANDS).length, states = w.commandSends(STATE).length;
    await p.call('protocolRecheck');
    assert.deepEqual([suspensionOf(w, p).id, w.sent(COMMANDS).length, reads()], [id, sends, 0], 'the same suspension stands, and an automatic recheck sends and reads nothing');
    // Two acts at once make one new ID B, which the seller refuses the same way.
    w.approval.script.push('refuse');
    await Promise.all([act(p, id), act(p, id)]);
    const [[b, refusedB]] = resumeEntries(w, p);
    assert.deepEqual([resumeEntries(w, p).length, refusedB.retryOf, refusedB.resumeOf, refusedB.refusedUnsent, suspensionOf(w, p).id], [2, a, requestId, true, id]);
    // The approval is given: the next act makes one new ID C, which is paid.
    await act(p, id);
    const [[c, paid]] = resumeEntries(w, p);
    assert.deepEqual([resumeEntries(w, p).length, paid.retryOf, paid.explicitResumeScope], [3, b, refusedA.explicitResumeScope]);
    assert.equal(canonicalize(savedCommandBody(paid).body), canonicalize(savedCommandBody(entry).body));
    assert.equal(w.commandSends(STATE).length, states, 'every act after the first reused its state read');
    assert.deepEqual([a, b, c].map((sent) => w.commandSends(PAYMENTS).filter(({ requestId: rid }) => rid === sent).length), [1, 1, 1], 'a refused ID is never sent again');
    assert.equal(deliverablesOn(w).length, 1);
    assertPaidResume(w, p);
  });

  await t.test('after the window a refused resume\'s act is refused locally with nothing sent', async (t) => {
    const w = await ownKeyWorld(t), { p } = await withheldPurchase(w), { id } = suspensionOf(w, p);
    w.approval.script.push('refuse');
    await act(p, id);
    closeWindow(w, p);
    const sends = w.sent(COMMANDS).length;
    await assert.rejects(act(p, id), refusedWith('explicit_resume_unavailable',
      'the resume window has closed; the seller refused the last resume before broadcasting the payment; the purchase stays suspended and nothing more is sent'));
    assert.deepEqual([w.sent(COMMANDS).length, suspensionOf(w, p).id, resumeEntries(w, p).length], [sends, id, 1]);
  });

  await t.test('a window that closes between the state read and the resume leaves the resume unresolved and the purchase suspended', async (t) => {
    const w = await ownKeyWorld(t), { p } = await withheldPurchase(w), { id } = suspensionOf(w, p);
    const held = w.holdNext(PAYMENTS), acting = act(p, id);
    await held.reached;
    closeWindow(w, p);
    held.release();
    await acting;
    const [[, head]] = resumeEntries(w, p), { reason } = w.stored(p.id).state.protocol.attempts.at(-1);
    assert.deepEqual([head.stage, head.answer, head.unresolved, suspensionOf(w, p).id], ['pending', undefined, true, id]);
    assert.equal(heldEvent(w, p).data.code, 'explicit_resume_unavailable');
    assert.match(reason, /the resume window has closed; a resume was saved for sending and its outcome is unknown/);
    assert.doesNotMatch(reason, /nothing was sent/);
    // The seller never broadcast: the readback finds nothing, and a repeat act is refused with nothing sent.
    const sends = w.sent(COMMANDS).length;
    await assert.rejects(act(p, id), refusedWith('explicit_resume_unavailable'));
    assert.deepEqual([w.sent(COMMANDS).length, deliverablesOn(w).length, suspensionOf(w, p).id], [sends, 0, id]);
  });

  await t.test('a lost answer to a broadcast resume is read back from the chain and never sent again; the next act gets the receipt', async (t) => {
    const w = await ownKeyWorld(t), { p } = await withheldPurchase(w), { id } = suspensionOf(w, p), node = w.native.node;
    w.gate(PAYMENTS, 'lose-answer');
    await act(p, id);
    const [[, head]] = resumeEntries(w, p), { hash } = head.explicitResumeScope;
    assert.deepEqual([head.stage, head.unresolved, head.inFlight, suspensionOf(w, p).id, deliverablesOn(w).length], ['pending', true, undefined, id, 1]);
    const executed = (await (await node.fetchImpl(node.rpcUrl, { method: 'POST', body: JSON.stringify({ params: [{ message: 'getTxByHash', data: { hash } }] }) })).json()).response;
    assert.deepEqual(executed.content.gcr_edits.map((edit) => edit.txhash), [hash, hash, hash, hash], 'the node fills each edit\'s hash it executed');
    const reads = txReads(w, hash), sends = w.sent(COMMANDS).length, unchanged = () => {
      assert.deepEqual([w.sent(COMMANDS).length, deliverablesOn(w).length, suspensionOf(w, p).id, resumeEntries(w, p)[0][1].resumeReadback], [sends, 1, id, undefined]);
    };
    // One byte of the node's copy differs: the rebuilt CREATE does not authenticate, and nothing is saved.
    node.script.transferRead = (read, record, message) => (read === hash && message === 'getTxByHash'
      ? { ...record, content: { ...record.content, from: `${record.content.from.slice(0, -1)}${record.content.from.endsWith('0') ? '1' : '0'}` } } : record);
    let revision = w.stored(p.id).state.protocol.revision;
    await p.call('protocolRecheck');
    assert.deepEqual([reads() > 0, w.stored(p.id).state.protocol.revision], [true, revision]);
    unchanged();
    // The node does not find the CREATE: unknown, and nothing is saved.
    node.script.transferRead = (read, record, message) => (read === hash && message === 'getTxByHash' ? null : record);
    revision = w.stored(p.id).state.protocol.revision;
    await p.call('protocolRecheck');
    assert.equal(w.stored(p.id).state.protocol.revision, revision);
    unchanged();
    // A recheck reads the CREATE back and saves that it was broadcast; the purchase stays suspended with nothing sent.
    node.script.transferRead = null;
    const before = reads();
    await p.call('protocolRecheck');
    assert.ok(reads() > before);
    const [, read] = resumeEntries(w, p)[0];
    assert.deepEqual([read.stage, read.answer, read.resumeReadback, suspensionOf(w, p)?.id, w.sent(COMMANDS).length, deliverablesOn(w).length], ['pending', undefined, 'included', id, sends, 1]);
    // A later automatic recheck reads nothing more. The next act asks for the seller's stored result.
    const after = reads();
    await p.call('protocolRecheck');
    assert.deepEqual([reads(), w.sent(COMMANDS).length], [after, sends]);
    await assertReceiptByAct(w, p, id);
  });

  await t.test('a broadcast resume whose answer was lost is read back from a node that returns a transaction in its own form, and not once a value of it differs', async (t) => {
    const w = await ownKeyWorld(t), { p } = await withheldPurchase(w), { id } = suspensionOf(w, p), node = w.native.node;
    w.gate(PAYMENTS, 'lose-answer');
    await act(p, id);
    const [[, head]] = resumeEntries(w, p), { hash } = head.explicitResumeScope, sends = w.sent(COMMANDS).length;
    // Nonce and timestamp as text, the amount and fees as numbers, and no network or chain identity.
    const served = ({ content, signature, blockNumber, status }) => nodeTransactionAnswer({ hash, content, signature }, { blockNumber, ...(status ? { status } : {}) });
    const forms = [], serve = (change) => { node.script.transferRead = (read, record, message) => {
      if (read !== hash || message !== 'getTxByHash') return record;
      forms.push(change(served(record)));
      return forms.at(-1);
    }; };
    serve((answer) => ({ ...answer, content: { ...answer.content, timestamp: String(Number(answer.content.timestamp) + 1) } }));
    await p.call('protocolRecheck');
    assert.deepEqual([forms.length > 0, resumeEntries(w, p)[0][1].resumeReadback], [true, undefined], 'another timestamp is not the signed CREATE');
    serve((answer) => answer);
    await p.call('protocolRecheck');
    const { content } = forms.at(-1);
    assert.deepEqual([typeof content.nonce, typeof content.timestamp, Object.hasOwn(content, 'network'), Object.hasOwn(content, 'chainIdentity')], ['string', 'string', false, false]);
    assert.deepEqual([resumeEntries(w, p)[0][1].resumeReadback, suspensionOf(w, p)?.id, w.sent(COMMANDS).length, deliverablesOn(w).length], ['included', id, sends, 1]);
    // The seller of this world reads its Deliverable without a pinned network, so its node answers in the signed form again.
    node.script.transferRead = null;
    await assertReceiptByAct(w, p, id);
  });

  await t.test('after the window the act on a broadcast resume whose answer was lost looks the seller\'s stored result up and reports the payment once more, and nothing else is sent', async (t) => {
    const w = await ownKeyWorld(t), { p } = await withheldPurchase(w), { id } = suspensionOf(w, p);
    w.gate(PAYMENTS, 'lose-answer');
    await act(p, id);
    closeWindow(w, p);
    await assertReceiptByAct(w, p, id, { ended: true });
  });

  await t.test('after a stop before the answer save, a recheck reads the broadcast resume back once its mark has passed', async (t) => {
    const w = await ownKeyWorld(t), { p } = await withheldPurchase(w), { id } = suspensionOf(w, p);
    w.failWrites((write) => write?.event === 'protocol_seller_command_answered' && write.data.route === PAYMENTS);
    await act(p, id);
    w.failWrites(null);
    w.restart();
    const [[resumeId, head]] = resumeEntries(w, p);
    assert.deepEqual([head.stage, typeof head.inFlight.until, suspensionOf(w, p), deliverablesOn(w).length], ['pending', 'number', undefined, 1], 'the stopped act left its mark and no suspension');
    w.advanceBoth(40_001);
    const reads = txReads(w, head.explicitResumeScope.hash), sends = w.sent(COMMANDS).length;
    await p.call('protocolRecheck');
    assert.ok(reads() > 0);
    assert.deepEqual(suspensionOf(w, p), head.resumeSuspension, 'the original suspension is written back with the readback');
    assert.equal(resumeEntries(w, p)[0][1].resumeReadback, 'included');
    const after = reads();
    await p.call('protocolRecheck');
    assert.deepEqual([reads(), w.sent(COMMANDS).length, deliverablesOn(w).length], [after, sends, 1]);
    assert.equal(w.sellerCommandRows().find((row) => row.requestId === resumeId)?.state, 'completed');
    await assertReceiptByAct(w, p, id);
  });

  await t.test('a stalled node read of a sent resume ends at the reader\'s own deadline with nothing saved', async (t) => {
    const w = await ownKeyWorld(t, { chainReadTimeoutMs: 60_000 }), { p } = await withheldPurchase(w), { id } = suspensionOf(w, p);
    w.gate(PAYMENTS, 'lose-answer');
    await act(p, id);
    const [[, head]] = resumeEntries(w, p), { hash } = head.explicitResumeScope;
    const stalledRecheck = async () => {
      const started = realMs(), revision = w.stored(p.id).state.protocol.revision;
      await p.call('protocolRecheck');
      const elapsed = realMs() - started;
      assert.ok(elapsed >= 9_000 && elapsed < 20_000, `the read ended after ${elapsed} ms`);
      assert.deepEqual([w.stored(p.id).state.protocol.revision, suspensionOf(w, p).id, resumeEntries(w, p)[0][1].resumeReadback], [revision, id, undefined]);
    };
    // The node answers the transaction read and then stalls the SR-2 read.
    w.native.node.script.onRead = (read) => { if (read.message === 'getTxByHash' && read.hash === hash) w.stallNode(true); };
    await stalledRecheck();
    w.native.node.script.onRead = null;
    // The node stalls from the start, so the transaction read itself waits.
    await stalledRecheck();
    w.stallNode(false);
  });

  await t.test('the resume\'s records are checked at the real bounds before the state read, and a race for the last slot sends nothing it cannot keep', async (t) => {
    const w = await ownKeyWorld(t), { p, entry } = await withheldPurchase(w), { id } = suspensionOf(w, p);
    const payload = savedCommandBody(entry).body.payload, fillers = fillRecords(w, p, 1023), sends = w.sent(COMMANDS).length;
    assert.equal(w.records(p.id).length, 1023);
    const refusedUnsent = async (label) => {
      await assert.rejects(act(p, id), refusedWith('seller_request_limit'), label);
      const resumeReads = routeEntries(w.stored(p.id).state.protocol, STATE).filter(([, read]) => read.resumeOf === id);
      assert.deepEqual([w.sent(COMMANDS).length, resumeReads.length, resumeEntries(w, p).length, suspensionOf(w, p).id], [sends, 0, 0, id], label);
    };
    await refusedUnsent('1023 records leave no room for two');
    const kept = { ...w.stored(p.id).state.protocol.sellerRequests };
    delete kept[fillers.at(-1)];
    w.seedProtocol(p.id, { sellerRequests: kept });
    // 1022 records: the request strings one code unit past 16 MiB, then the handoff total one past its bound.
    const strings = Object.entries(kept).filter(([key]) => key.startsWith('session:')).reduce((sum, [, record]) => sum + record.bodyB64.length, 0);
    const bodyLength = (body) => Buffer.from(canonicalize(body)).toString('base64url').length;
    const room = 16 * 1024 * 1024 - strings - bodyLength(stateFiller(w, p)()) - bodyLength(delegatedCommandBody(w.stored(p.id).state.protocol, randomUUID(), PAYMENTS, payload));
    w.seedProtocol(p.id, { sellerRequests: { ...kept, [fillers[0]]: { ...kept[fillers[0]], bodyB64: `${kept[fillers[0]].bodyB64}${'A'.repeat(room + 1)}` } } });
    await refusedUnsent('the request strings would pass 16 MiB');
    w.seedProtocol(p.id, { sellerRequests: kept, delegatedCommandHandoffs: handoffFiller(w, p, payload, 1) });
    await refusedUnsent('the handoff total would pass 64 MiB');
    // Exactly at both bounds: the stored request strings plus this resume's two reach 16 MiB, and the handoff total reaches 64 MiB.
    w.seedProtocol(p.id, { sellerRequests: { ...kept, [fillers[0]]: { ...kept[fillers[0]], bodyB64: `${kept[fillers[0]].bodyB64}${'A'.repeat(room)}` } },
      delegatedCommandHandoffs: handoffFiller(w, p, payload, 0) });
    const payments = w.commandSends(PAYMENTS).length, held = w.holdNext(PAYMENTS), acting = act(p, id);
    await held.reached;
    assert.equal(w.records(p.id).length, 1024);
    assert.throws(() => w.requestRecords(p.id).start(COMMANDS, stateFiller(w, p)()), refusedWith('seller_request_limit'));
    held.release();
    await acting;
    assert.deepEqual([w.records(p.id).length, w.commandSends(PAYMENTS).length, deliverablesOn(w).length], [1024, payments + 1, 1]);
    assertPaidResume(w, p);
  });

  await t.test('a competitor that takes the last slot after the state read leaves no resume, and after the window the act is refused before anything else', async (t) => {
    const w = await ownKeyWorld(t), { p } = await withheldPurchase(w), { id } = suspensionOf(w, p);
    fillRecords(w, p, 1022);
    const payments = w.commandSends(PAYMENTS).length, held = w.holdNext(STATE), acting = act(p, id);
    await held.reached;
    assert.equal(w.records(p.id).length, 1023, 'the state read is admitted');
    w.requestRecords(p.id).start(COMMANDS, stateFiller(w, p)());
    held.release();
    await assert.rejects(acting, refusedWith('seller_request_limit'));
    assert.deepEqual([resumeEntries(w, p).length, w.records(p.id).length, w.commandSends(PAYMENTS).length, suspensionOf(w, p).id], [0, 1024, payments, id]);
    closeWindow(w, p);
    const sends = w.sent(COMMANDS).length;
    await assert.rejects(act(p, id), refusedWith('explicit_resume_unavailable', 'the resume window has closed; the withheld CREATE stays suspended and nothing was sent'));
    assert.deepEqual([w.sent(COMMANDS).length, suspensionOf(w, p).id], [sends, id]);
  });

  await t.test('a stop after each committed write of an act leaves the suspension or a resume that stands for it, and the act then pays once', async (t) => {
    const w = await ownKeyWorld(t), { p } = await withheldPurchase(w), { id } = suspensionOf(w, p);
    // The checkpoint's write commits and every store write after it fails, as a process stopped there.
    const stopAfter = async (isCheckpoint) => {
      const cut = {}, sent = w.sent(COMMANDS).length;
      w.failWrites((write) => { if (cut.revision !== undefined) return true; if (isCheckpoint(write)) cut.revision = write.state.protocol.revision; return false; });
      await act(p, id).catch((error) => { cut.error = error; });
      w.failWrites(null);
      assert.equal(w.stored(p.id).state.protocol.revision, cut.revision, 'nothing after the checkpoint was stored');
      cut.sentAfter = w.sent(COMMANDS).length - sent;
      w.restart();
      return cut;
    };
    const stateEntry = () => routeEntries(w.stored(p.id).state.protocol, STATE).find(([, read]) => read.resumeOf === id)?.[1];
    const hintPending = await stopAfter((write) => write.event === 'protocol_seller_command_saved' && write.data.route === STATE);
    assert.deepEqual([stateEntry().stage, suspensionOf(w, p)?.id, hintPending.sentAfter], ['pending', id, 0]);
    const hintAnswered = await stopAfter((write) => write.event === 'protocol_seller_command_answered' && write.data.route === STATE);
    assert.deepEqual([stateEntry().stage, suspensionOf(w, p)?.id, resumeEntries(w, p).length, hintAnswered.sentAfter], ['answered', id, 0, 1]);
    const admitted = await stopAfter((write) => write.event === 'seller_resumed');
    const [[resumeId, head]] = resumeEntries(w, p);
    assert.deepEqual([head.stage, typeof head.inFlight.act, suspensionOf(w, p), admitted.sentAfter], ['pending', 'string', undefined, 0]);
    // While the stopped act's mark lasts, a recheck restores and reads nothing and a matching act ends with nothing written.
    const reads = txReads(w, head.explicitResumeScope.hash), revision = w.stored(p.id).state.protocol.revision, sends = w.sent(COMMANDS).length;
    await p.call('protocolRecheck');
    await act(p, id);
    assert.deepEqual([w.stored(p.id).state.protocol.revision, suspensionOf(w, p), reads(), w.sent(COMMANDS).length], [revision, undefined, 0, sends]);
    // Once it has passed, a recheck restores the suspension; the act then sends the one saved resume, which is paid.
    w.advanceBoth(40_001);
    await p.call('protocolRecheck');
    assert.deepEqual([suspensionOf(w, p).id, w.sent(COMMANDS).length], [id, sends]);
    await act(p, id);
    assert.deepEqual([resumeEntries(w, p).map(([rid]) => rid), w.commandSends(PAYMENTS).filter(({ requestId }) => requestId === resumeId).length, deliverablesOn(w).length], [[resumeId], 1, 1]);
    assertPaidResume(w, p);
  });

  await t.test('while an act sends its resume no recheck or second act restores, reads or sends; a late paid answer still ends the suspension', async (t) => {
    await t.test('during the send approval', async (t) => {
      const w = await ownKeyWorld(t), { p } = await withheldPurchase(w), { id } = suspensionOf(w, p), second = w.secondService();
      const hold = holdApproval(w), acting = act(p, id);
      await hold.reached;
      const [[, head]] = resumeEntries(w, p), marked = () => [resumeEntries(w, p)[0][1].inFlight?.act, suspensionOf(w, p)];
      assert.deepEqual(marked(), [head.inFlight.act, undefined]);
      const reads = txReads(w, head.explicitResumeScope.hash), sends = w.sent(COMMANDS).length, revision = w.stored(p.id).state.protocol.revision;
      await second.service.protocolRecheck({ operationId: p.id, token: p.token });
      assert.deepEqual([second.protocolRechecks(), marked()], [1, [head.inFlight.act, undefined]], 'the second connection\'s recheck reached the protocol and stopped at the mark');
      await act(p, id);
      assert.deepEqual([marked(), reads(), w.sent(COMMANDS).length, w.stored(p.id).state.protocol.revision], [[head.inFlight.act, undefined], 0, sends, revision]);
      hold.release();
      await acting;
      assert.equal(deliverablesOn(w).length, 1);
      assertPaidResume(w, p);
    });

    await t.test('after the mark passed and a readback restored the suspension', async (t) => {
      const w = await ownKeyWorld(t), { p } = await withheldPurchase(w), { id } = suspensionOf(w, p);
      let arrived, releaseAnswer;
      const answerArrived = new Promise((resolve) => { arrived = resolve; }), answerHeld = new Promise((resolve) => { releaseAnswer = resolve; });
      w.changeNext(PAYMENTS, async (answer) => { arrived(answer); await answerHeld; return answer; });
      const hold = holdApproval(w), acting = act(p, id);
      await hold.reached;
      const { until } = resumeEntries(w, p)[0][1].inFlight;
      w.advanceBoth(20_000);
      hold.release();
      const answer = await answerArrived;
      w.advanceBoth(20_001);
      assert.ok(w.now() > until);
      const sends = w.sent(COMMANDS).length;
      await p.call('protocolRecheck');
      assert.deepEqual([resumeEntries(w, p)[0][1].resumeReadback, suspensionOf(w, p)?.id, w.sent(COMMANDS).length], ['included', id, sends]);
      const signed = JSON.parse(Buffer.from(answer.headers['x-dacs-seller-peer'], 'base64url').toString('utf8')).payload;
      assert.ok(signed.expiresAt > w.now(), 'the held answer is still inside its signed lifetime');
      releaseAnswer();
      await acting;
      const [[, head]] = resumeEntries(w, p);
      assert.deepEqual([head.stage, head.resumeReadback, head.inFlight, suspensionOf(w, p), deliverablesOn(w).length], ['answered', 'included', undefined, undefined, 1]);
    });
  });

  await t.test('a suspended purchase with an unanswered resume is read back on the public recheck only once its mark passed, and the next act sends that resume again', async (t) => {
    const w = await ownKeyWorld(t), { p } = await withheldPurchase(w), { id } = suspensionOf(w, p);
    w.gate(PAYMENTS, 'lose-request');
    await act(p, id);
    const [[resumeId, head]] = resumeEntries(w, p), states = w.commandSends(STATE).length;
    assert.deepEqual([head.stage, head.unresolved, head.inFlight, suspensionOf(w, p).id, deliverablesOn(w).length], ['pending', true, undefined, id, 0]);
    w.seedProtocol(p.id, { delegatedCommandHandoffs: { ...w.stored(p.id).state.protocol.delegatedCommandHandoffs, [resumeId]: { ...head, inFlight: { act: 'TEST-act', until: w.now() + 40_000 } } } });
    const second = w.secondService(), reads = txReads(w, head.explicitResumeScope.hash), sends = w.sent(COMMANDS).length;
    await second.service.protocolRecheck({ operationId: p.id, token: p.token });
    assert.deepEqual([second.protocolRechecks(), reads(), w.sent(COMMANDS).length], [0, 0, sends], 'before the mark passes the service returns the stored row');
    w.advanceBoth(40_001);
    const revision = w.stored(p.id).state.protocol.revision;
    await second.service.protocolRecheck({ operationId: p.id, token: p.token });
    assert.deepEqual([second.protocolRechecks(), reads() > 0, w.stored(p.id).state.protocol.revision, suspensionOf(w, p).id, w.sent(COMMANDS).length], [1, true, revision, id, sends]);
    // The outcome is unknown: the act sends the same resume ID again, with no new state read or ID, and it is paid once.
    await act(p, id);
    assert.deepEqual([resumeEntries(w, p).map(([rid]) => rid), w.commandSends(STATE).length, deliverablesOn(w).length], [[resumeId], states, 1]);
    assertPaidResume(w, p);
  });

  await t.test('an unscoped payment command sent while the resume is held is suspended by the seller, and the released resume is paid once', async (t) => {
    const w = await ownKeyWorld(t), { p, requestId, entry } = await withheldPurchase(w), { id } = suspensionOf(w, p);
    const { client } = await commandClient(t, w), payload = savedCommandBody(entry).body.payload, prepared = w.approval.prepared.length;
    const held = w.holdNext(PAYMENTS), acting = act(p, id);
    await held.reached;
    const [[resumeId, head]] = resumeEntries(w, p), unscoped = paymentCommand(w, p, randomUUID(), payload);
    const answered = await client.command(unscoped);
    assert.deepEqual([answered.status, answerOf(answered.bodyBytes).error, answerOf(answered.bodyBytes).cause], [503, 'seller_stopped', 'explicit_resume_required']);
    const rowOf = (rid) => w.sellerCommandRows().find((row) => row.requestId === rid)?.state;
    assert.deepEqual([rowOf(unscoped.body.requestId), rowOf(requestId), deliverablesOn(w).length, w.approval.prepared.length], ['suspended', 'suspended', 0, prepared]);
    assert.deepEqual([head.stage, head.resumeOf, typeof head.inFlight.act, suspensionOf(w, p)], ['pending', requestId, 'string', undefined]);
    assert.equal(w.relayed(PAYMENTS).filter(({ answer }) => json(answer.body).request?.requestId === resumeId).length, 0, 'the host has had nothing under the resume ID');
    held.release();
    await acting;
    assert.deepEqual([deliverablesOn(w).length, w.approval.prepared.length], [1, prepared + 1]);
    assert.deepEqual([rowOf(requestId), rowOf(unscoped.body.requestId), rowOf(resumeId)], ['resumed', 'resumed', 'completed']);
    assertPaidResume(w, p);
    // Once paid, the same unscoped command is no longer held for the withheld CREATE, and nothing more is broadcast.
    const control = await client.command(paymentCommand(w, p, randomUUID(), payload));
    assert.notEqual(control.status === 503 ? answerOf(control.bodyBytes).cause : undefined, 'explicit_resume_required');
    assert.equal(deliverablesOn(w).length, 1);
  });

  // The seller answers a resume whose send approval is still open after 10 seconds, that its payment is in progress. That answer never
  // reaches the buyer here, so the resume ends at its own deadline; by the next act its signature has run out.
  for (const declined of [true, false]) await t.test(`a resume that got no answer while its send approval was open ends at the 35-second deadline as unknown; once the approval is ${declined ? 'declined the buyer\'s next act looks the resume up and gets the seller\'s new refusal, and the act after it' : 'given the next act'} is paid`, HELD, async (t) => {
    let hold, dropAnswer;
    t.after(() => { hold?.release(); dropAnswer?.(); });
    const w = await ownKeyWorld(t), { p } = await withheldPurchase(w), { id } = suspensionOf(w, p);
    let sentAt;
    hold = holdApproval(w, { declined });
    w.changeNext(PAYMENTS, (answer) => new Promise((resolve) => { dropAnswer = () => resolve(answer); }));
    // The state read's answer arms the hook, so it times the resume's own connect, just before its bytes leave.
    w.changeNext(STATE, (answer) => { w.beforeConnect(() => { sentAt = realMs(); }); return answer; });
    const acting = act(p, id);
    await hold.reached;
    w.advanceBoth(PAYMENT_ANSWER_WAIT_MS);
    await acting;
    assert.ok(dropAnswer, 'the seller\'s answer was dropped');
    const elapsed = realMs() - sentAt, [[a, head]] = resumeEntries(w, p);
    assert.ok(elapsed >= RESUME_DEADLINE_MS && elapsed < RESUME_DEADLINE_MS + 10_000, `the resume call ended after ${elapsed} ms`);
    assert.deepEqual([head.stage, head.unresolved, suspensionOf(w, p).id, w.deadlines(PAYMENTS).at(-1)], ['pending', true, id, RESUME_DEADLINE_MS]);
    // A saved scope that differs from the one the seller is resuming is refused unsigned and resolves nothing.
    const wrong = { ...head.explicitResumeScope, operationId: `${head.explicitResumeScope.operationId}-TEST` };
    w.seedProtocol(p.id, { delegatedCommandHandoffs: { ...w.stored(p.id).state.protocol.delegatedCommandHandoffs, [a]: { ...head, explicitResumeScope: wrong } } });
    await act(p, id);
    assert.deepEqual([resumeEntries(w, p).length, resumeEntries(w, p)[0][1].stage, resumeEntries(w, p)[0][1].answer, suspensionOf(w, p).id], [1, 'pending', undefined, id]);
    w.seedProtocol(p.id, { delegatedCommandHandoffs: { ...w.stored(p.id).state.protocol.delegatedCommandHandoffs, [a]: { ...resumeEntries(w, p)[0][1], explicitResumeScope: head.explicitResumeScope } } });
    // The accepted resume outlasts its request: nothing more is answered on it, and it does what the approval says.
    w.advanceBoth(COMMAND_LIFETIME_MS + 1);
    hold.release();
    if (!declined) {
      await until(() => deliverablesOn(w).length === 1);
      return assertReceiptByAct(w, p, id);
    }
    // The act sends the resume once more, cannot verify the seller's old answer, looks the command up and asks on with ordinary commands.
    await act(p, id);
    const [[same, looked]] = resumeEntries(w, p), next = suspensionOf(w, p), [[, refusal]] = routeEntries(w.stored(p.id).state.protocol, PAYMENTS);
    assert.deepEqual([same, looked.stage, looked.answer.result.answer.reason, refusal.reaskOf, refusal.refusal.cause], [a, 'answered', 'payment_in_progress', a, 'explicit_resume_required']);
    assert.notEqual(next.id, id, 'the seller withheld the payment again: a new suspension');
    assert.equal(deliverablesOn(w).length, 0);
    await act(p, next.id);
    const [[b, paid]] = resumeEntries(w, p);
    assert.notEqual(b, a);
    assert.deepEqual([paid.stage, deliverablesOn(w).length], ['answered', 1]);
    assertResumedReports(w, p, head);
    assertPaidResume(w, p);
  });

  await t.test('a resume whose 30-second request expires while its send approval is asked is still sent once and gets no signed answer; the next act is paid', async (t) => {
    const w = await ownKeyWorld(t), { p } = await withheldPurchase(w), { id } = suspensionOf(w, p);
    const hold = holdApproval(w), acting = act(p, id);
    await hold.reached;
    // The host's clock passes the resume command's expiry while its send approval is pending; the buyer keeps its real 35-second deadline.
    w.advanceBoth(COMMAND_LIFETIME_MS + 1);
    hold.release();
    await acting;
    const [[a, head]] = resumeEntries(w, p), { status, headers } = w.relayed(PAYMENTS).at(-1).host;
    assert.deepEqual([status, headers['x-dacs-seller-peer']], [408, undefined], 'nothing is signed for the expired request');
    assert.deepEqual([head.stage, head.answer, head.unresolved, head.inFlight, suspensionOf(w, p).id, w.deadlines(PAYMENTS).at(-1), deliverablesOn(w).length],
      ['pending', undefined, true, undefined, id, RESUME_DEADLINE_MS, 1], 'the seller sent the kept CREATE for the resume it had accepted');
    await assertReceiptByAct(w, p, id);
    assert.equal(w.commandSends(PAYMENTS).filter(({ requestId }) => requestId === a).length, 1);
  });

  await t.test('a resume declined after its request expired gets no signed answer; the next act looks it up and gets the seller\'s new refusal, and the act after it is paid', async (t) => {
    const w = await ownKeyWorld(t), { p } = await withheldPurchase(w), { id } = suspensionOf(w, p);
    const hold = holdApproval(w, { declined: true }), acting = act(p, id);
    await hold.reached;
    w.advanceBoth(COMMAND_LIFETIME_MS + 1);
    hold.release();
    await acting;
    const [[a, head]] = resumeEntries(w, p);
    assert.deepEqual([head.stage, head.unresolved, suspensionOf(w, p).id, deliverablesOn(w).length], ['pending', true, id, 0]);
    await act(p, id);
    const next = suspensionOf(w, p);
    assert.deepEqual([resumeEntries(w, p).map(([requestId, entry]) => [requestId, entry.answer.result.answer.reason]), deliverablesOn(w).length], [[[a, 'payment_in_progress']], 0]);
    assert.notEqual(next.id, id);
    await act(p, next.id);
    assert.equal(deliverablesOn(w).length, 1);
    assertResumedReports(w, p, head);
    assertPaidResume(w, p);
  });

  await t.test('a refused resume whose finish committed keeps its suspension across a restart, and the next act makes one new ID and is paid', async (t) => {
    const w = await ownKeyWorld(t), { p, requestId, entry } = await withheldPurchase(w), { id } = suspensionOf(w, p);
    w.approval.script.push('refuse');
    await act(p, id);
    const [[a, refused]] = resumeEntries(w, p);
    assert.deepEqual([refused.refusedUnsent, suspensionOf(w, p).id, sessionRecord(w, p, requestId).lastClass], [true, id, SELLER_ANSWER_CLASS.SUSPENDED]);
    w.restart();
    const sends = w.sent(COMMANDS).length, reads = txReads(w, refused.explicitResumeScope.hash);
    await p.call('protocolRecheck');
    assert.deepEqual([suspensionOf(w, p).id, resumeEntries(w, p).map(([rid]) => rid), w.sent(COMMANDS).length, reads()], [id, [a], sends, 0]);
    assert.equal(selectedEffectEntry(w.stored(p.id).state.protocol, PAYMENTS, savedCommandBody(entry).body.payload), requestId, 'an ordinary call still takes the withheld entry');
    await act(p, id);
    const [[b, paid]] = resumeEntries(w, p);
    assert.deepEqual([resumeEntries(w, p).length, paid.retryOf, deliverablesOn(w).length], [2, a, 1]);
    assert.notEqual(b, a);
    assertPaidResume(w, p);
  });

  await t.test('after a refusal before broadcast the next act needs room for one record: 1023 records admit its ID, 1024 refuse it and keep the suspension across a restart', async (t) => {
    const w = await ownKeyWorld(t), { p } = await withheldPurchase(w), { id } = suspensionOf(w, p);
    w.approval.script.push('refuse');
    await act(p, id);
    const [[a]] = resumeEntries(w, p), fillers = fillRecords(w, p, 1024), sends = w.sent(COMMANDS).length;
    assert.equal(w.records(p.id).length, 1024);
    await assert.rejects(act(p, id), refusedWith('seller_request_limit'));
    assert.deepEqual([w.sent(COMMANDS).length, resumeEntries(w, p).map(([rid]) => rid), w.records(p.id).length, suspensionOf(w, p).id], [sends, [a], 1024, id], 'nothing was saved or sent');
    w.restart();
    assert.deepEqual([suspensionOf(w, p).id, resumeEntries(w, p).map(([rid]) => rid)], [id, [a]], 'the restored suspension and its ID are intact after reopen');
    const kept = { ...w.stored(p.id).state.protocol.sellerRequests };
    delete kept[fillers.at(-1)];
    w.seedProtocol(p.id, { sellerRequests: kept });
    assert.equal(w.records(p.id).length, 1023);
    await act(p, id);
    const [[b, paid]] = resumeEntries(w, p);
    assert.deepEqual([paid.retryOf, resumeEntries(w, p).length, w.records(p.id).length, deliverablesOn(w).length], [a, 2, 1024, 1]);
    assert.notEqual(b, a);
    assertPaidResume(w, p);
  });

  await t.test('a chain of eight resumes the seller refused before broadcast is not capped: the ninth act sends and is paid', async (t) => {
    const w = await ownKeyWorld(t), { p } = await withheldPurchase(w), { id } = suspensionOf(w, p), chain = [];
    for (let refusals = 0; refusals < 8; refusals++) {
      w.approval.script.push('refuse');
      await act(p, id);
      chain.push(resumeEntries(w, p)[0]);
    }
    assert.deepEqual([new Set(chain.map(([rid]) => rid)).size, chain.every(([, entry]) => entry.refusedUnsent), chain.slice(1).every(([, entry], index) => entry.retryOf === chain[index][0])], [8, true, true]);
    const states = w.commandSends(STATE).length, sends = w.commandSends(PAYMENTS).length;
    await act(p, id);
    const [[ninth, paid]] = resumeEntries(w, p);
    assert.deepEqual([resumeEntries(w, p).length, paid.retryOf, w.commandSends(PAYMENTS).length, w.commandSends(STATE).length, deliverablesOn(w).length], [9, chain[7][0], sends + 1, states, 1]);
    assert.ok(!chain.some(([rid]) => rid === ninth));
    assertPaidResume(w, p);
  });

  await t.test('a signed peer_request_replayed answer to a resume leaves its outcome unknown: the entry stays unresolved and the suspension is restored', async (t) => {
    const w = await ownKeyWorld(t), { p } = await withheldPurchase(w), { id } = suspensionOf(w, p);
    w.changeNext(PAYMENTS, resignedRefusal(w, { error: 'peer_request_replayed', message: 'TEST the request was already seen' }, 409));
    await act(p, id);
    const [[resumeId, head]] = resumeEntries(w, p);
    assert.deepEqual([head.stage, head.answer, head.refusal, head.refusedUnsent, head.unresolved, head.inFlight, suspensionOf(w, p).id], ['pending', undefined, undefined, undefined, true, undefined, id]);
    // The seller did run the resume; the chain read finds its CREATE and the act is not sent again.
    const sends = w.sent(COMMANDS).length;
    await p.call('protocolRecheck');
    assert.deepEqual([resumeEntries(w, p)[0][1].resumeReadback, w.sent(COMMANDS).length, w.commandSends(PAYMENTS).filter(({ requestId }) => requestId === resumeId).length, deliverablesOn(w).length], ['included', sends, 1, 1]);
    await assertReceiptByAct(w, p, id);
  });

  await t.test('once a resume entry is answered an ordinary call for the payment selects it, and the withheld entry is no longer taken', async (t) => {
    const w = await ownKeyWorld(t), { p, requestId, entry } = await withheldPurchase(w), { id } = suspensionOf(w, p);
    const payload = savedCommandBody(entry).body.payload, selected = () => selectedEffectEntry(w.stored(p.id).state.protocol, PAYMENTS, payload);
    assert.equal(selected(), requestId);
    await act(p, id);
    const [[resumeId]] = resumeEntries(w, p);
    assert.equal(selected(), resumeId);
  });

  await t.test('two callers that both read a sent resume back as included save it once: the matching act then gets the receipt and nothing is written twice', async (t) => {
    const w = await ownKeyWorld(t), { p } = await withheldPurchase(w), { id } = suspensionOf(w, p);
    w.gate(PAYMENTS, 'lose-answer');
    await act(p, id);
    const [[resumeId, head]] = resumeEntries(w, p), sends = w.sent(COMMANDS).length, missed = () => w.events(p.id).filter(({ type }) => type === 'protocol_check_not_saved').length;
    const before = missed();
    // The automatic recheck starts first and saves; the act read the same row and meets that save.
    const automatic = p.call('protocolRecheck'), acting = act(p, id);
    await acting;
    await automatic;
    assert.deepEqual([w.events(p.id).filter(({ type }) => type === 'protocol_seller_resume_included').length, suspensionOf(w, p), missed() - before, deliverablesOn(w).length], [1, undefined, 0, 1]);
    assert.deepEqual([w.sent(COMMANDS).length, w.commandSends(PAYMENTS).filter(({ requestId }) => requestId === resumeId).length], [sends + 1, 1], 'one new ordinary command asked for the result');
    assert.equal(w.stored(p.id).state.protocol.delegatedCommandHandoffs[resumeId].explicitResumeScope.hash, head.explicitResumeScope.hash);
    assert.deepEqual([w.stored(p.id).status, w.stored(p.id).state.protocol.nativeEvidence.nativeReadback], ['settled_verified', 'present']);
  });

  await t.test('a readback whose row moves while the chain is read is saved over the stored row, not left unsaved; the matching act then gets the receipt', async (t) => {
    const w = await ownKeyWorld(t), { p } = await withheldPurchase(w), { id } = suspensionOf(w, p);
    w.failWrites((write) => write?.event === 'protocol_seller_command_answered' && write.data.route === PAYMENTS);
    await act(p, id);
    w.failWrites(null);
    w.restart();
    const [[, head]] = resumeEntries(w, p);
    w.advanceBoth(40_001);
    const sends = w.sent(COMMANDS).length, missed = () => w.events(p.id).filter(({ type }) => type === 'protocol_check_not_saved').length, before = missed();
    // Another call restores the suspension while the automatic recheck's chain read is out: the row it read is no longer the stored one.
    let moved = false;
    const prior = w.native.node.script.onRead;
    w.native.node.script.onRead = (read) => {
      prior?.(read);
      if (moved || read.message !== 'getTxByHash' || read.hash !== head.explicitResumeScope.hash) return;
      moved = true;
      const { protocol } = w.stored(p.id).state;
      w.seedProtocol(p.id, { sellerSuspension: head.resumeSuspension, progressGeneration: (protocol.progressGeneration ?? protocol.revision) + 1 });
    };
    await p.call('protocolRecheck');
    assert.ok(moved, 'the row moved during the chain read');
    assert.deepEqual([resumeEntries(w, p)[0][1].resumeReadback, suspensionOf(w, p).id, missed() - before, w.sent(COMMANDS).length], ['included', id, 0, sends]);
    await assertReceiptByAct(w, p, id);
  });

  await t.test('a window that closes while the resume\'s state read is in flight is refused as closed, with the suspension kept and nothing sent', async (t) => {
    const w = await ownKeyWorld(t), { p } = await withheldPurchase(w), { id } = suspensionOf(w, p);
    const sends = w.commandSends(PAYMENTS).length, held = w.holdNext(STATE), acting = act(p, id);
    await held.reached;
    closeWindow(w, p);
    held.release();
    await assert.rejects(acting, refusedWith('explicit_resume_unavailable', 'the resume window has closed; the withheld CREATE stays suspended and nothing was sent'));
    assert.deepEqual([resumeEntries(w, p).length, w.commandSends(PAYMENTS).length, suspensionOf(w, p).id, deliverablesOn(w).length], [0, sends, id, 0]);
  });
});

test('a refused payment resume keeps the suspension and sends no payment', async t => {
  for (const closed of [false, true]) await t.test(closed ? 'withdrawn approval' : 'missing pair', async t => {
    const w = await ownKeyWorld(t);
    const { p } = await withheldPurchase(w), suspension = suspensionOf(w, p);
    const effects = () => [w.commandSends(PAYMENTS).length, w.approval.prepared.length, w.signatures(), deliverablesOn(w).length];
    const before = effects(), seen = refuseResumedPayment(w, closed);
    await act(p, suspension.id);
    assert.deepEqual(seen, { routes: [STATE, PAYMENTS], checks: 1 });
    assert.equal(heldEvent(w, p).data.code, closed ? 'approval_withdrawn' : 'approval_scope_changed');
    assert.deepEqual(suspensionOf(w, p), suspension);
    assert.deepEqual(effects(), before);
    w.control.change = w.control.beforeTransmit = null;
    await p.call('protocolRecheck');
    assert.deepEqual(effects(), before);
    assert.deepEqual(suspensionOf(w, p), suspension);
  });
});

test('the seller capability ends with the approval at the latest, and a paid order sends its saved resume until that end', async (t) => {
  // The buyer starts with ten and a half of the approval's thirty minutes left and takes over a minute for the first wallet message, so
  // ten minutes of the seller's challenge would reach past the approval.
  const APPROVAL_MS = 30 * 60_000, BEGIN_AFTER_MS = 19.5 * 60_000, WALLET_MS = 1.2 * 60_000;
  function lateBegin(w) {
    // The purchase service also reads the wall clock, so the world's clock starts from it.
    w.advanceBoth(Math.ceil((Date.now() + 60_000) / 1000) * 1000 - w.now());
    let waits = 1;
    return Object.create(w, {
      walletSign: { value: (message) => { if (waits-- > 0) w.advanceBoth(WALLET_MS); return w.walletSign(message); } },
      purchase: { value: (options) => {
        const p = w.purchase(options), approvalExpiresAt = new Date(w.now() + APPROVAL_MS).toISOString(), terms = { ...w.stored(p.id).terms, approvalExpiresAt };
        w.writeStore('UPDATE operations SET terms = ?, terms_hash = ?, expires_at = ? WHERE id = ?', JSON.stringify(terms), contentHash(terms), approvalExpiresAt, p.id);
        w.advanceBoth(BEGIN_AFTER_MS);
        return p;
      } },
    });
  }
  /** A paid purchase whose saved resume never reached the seller, moved to `left` milliseconds before its end. */
  async function lostResume(t, left) {
    const w = lateBegin(await ownKeyWorld(t)), { p } = await withheldPurchase(w), { id } = suspensionOf(w, p);
    w.gate(PAYMENTS, 'lose-request');
    await act(p, id);
    const { protocol } = w.stored(p.id).state, end = protocol.sessionCommandCapability.expiresAt;
    assert.deepEqual([end, sellerSessionEnd(protocol)], Array(2).fill(Date.parse(w.stored(p.id).terms.approvalExpiresAt)));
    w.advanceBoth(end - w.now() - left);
    const [[resumeId, head]] = resumeEntries(w, p);
    assert.deepEqual([head.stage, head.unresolved, suspensionOf(w, p).id, deliverablesOn(w).length], ['pending', true, id, 0]);
    return { w, p, id, resumeId, head, signed: () => [w.signatures(), w.approvalSignatures(), w.commandSends(STATE).length] };
  }

  await t.test('before the end it goes out again, byte for byte, and is delivered once with no wallet signature', async (t) => {
    const { w, p, id, resumeId, head, signed } = await lostResume(t, 60_000), before = signed(), { transfer } = w.stored(p.id).state.protocol;
    await act(p, id);
    assert.deepEqual(resumeEntries(w, p).map(([requestId, entry]) => [requestId, entry.bodyB64]), [[resumeId, head.bodyB64]]);
    assert.deepEqual([signed(), w.stored(p.id).state.protocol.transfer, deliverablesOn(w).length], [before, transfer, 1]);
    assertPaidResume(w, p);
    await p.call('protocolRecheck');
    assert.deepEqual([signed(), deliverablesOn(w).length], [before, 1]);
  });

  await t.test('from the end on nothing is sent and the order stays suspended', async (t) => {
    const { w, p, id, signed } = await lostResume(t, 0), before = signed(), sends = w.sent(COMMANDS).length;
    await assert.rejects(act(p, id), refusedWith('explicit_resume_unavailable'));
    assert.deepEqual([signed(), w.sent(COMMANDS).length, suspensionOf(w, p).id, deliverablesOn(w).length], [before, sends, id, 0]);
  });

  await t.test('an order that was never paid sends no command after the end', async (t) => {
    const w = lateBegin(await delegatedBuyerWorld(t, { paid: true, sendControl: true })), p = await agreedPurchase(w);
    await w.handOff(p);
    w.advanceBoth(sellerSessionEnd(w.stored(p.id).state.protocol) - w.now());
    const sends = w.sent(COMMANDS).length, signed = [w.signatures(), w.approvalSignatures()];
    await act(p, randomUUID()).catch(() => {});
    await p.call('protocolRecheck').catch(() => {});
    assert.notEqual(w.stored(p.id).status, 'settled_verified');
    assert.deepEqual([w.sent(COMMANDS).length, [w.signatures(), w.approvalSignatures()], deliverablesOn(w).length], [sends, signed, 0]);
  });
});
