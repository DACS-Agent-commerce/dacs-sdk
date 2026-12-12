// A buyer's explicit resume of a delegated payment the seller withheld, against the real paid delegated host. The host's Deliverable
// wallet asks the test for each send approval; refusing the first one makes the seller keep its signed CREATE and answer the payment
// command with a signed suspension. The buyer's command client then names that CREATE in one scope header on a new payment command,
// sent through the real pinned connector, and the seller sends the kept CREATE once.
import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS, signWireResponse } from '@kynesyslabs/dacs/wire';

// Seller source loads after the kit guard fixture; the buyer world installs its admission double before any client source.
await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { delegatedBuyerWorld } = await import('./helpers/delegated-buyer-world.mjs');
const { storedWorld } = await import('./helpers/stored-request-fixture.mjs');
const { startHttpsSeller } = await import('./helpers/seller-https-rig.mjs');
const { createSellerHttpsConnector, SellerHttpsConnectorError } = await import('../src/dacs/seller-https-connector.mjs');
const { createSellerSessionCommandClient } = await import('../src/dacs/seller-session-command-client.mjs');
const { SELLER_ANSWER_CLASS } = await import('../src/dacs/seller-response-class.mjs');
const { commandExpectation, delegatedCommandBody, routeEntries, savedCommandBody } = await import('../src/dacs/delegated-commands.mjs');
const { usesNativeAgreementPayment } = await import('../src/dacs/native-agreement-payment-consumer.mjs');
const { DEM_DELIVERY_CONTEXT_SOURCE } = await import('../src/dacs/dem-delivery-context-consumer.mjs');
const { createNativePaymentEvidenceConsumer } = await import('../../dacs-seller/src/dacs/native-payment-evidence-consumer.mjs');

const { payments: PAYMENTS, state: STATE } = DACS_SELLER_HTTP_PATHS;
const COMMANDS = DACS_SELLER_SESSION_PATHS.commands;
const SCOPE_HEADER = 'x-dacs-explicit-resume-scope';
const SUSPENDED_MODE = Object.freeze({ answerClass: 'suspended', cause: 'explicit_resume_required' });
const SUSPENDED_FINISH_REFUSED = 'the suspended finish needs the signed explicit_resume_required payment answer';
// The seller's expiry of a command it derives the request of, from its own clock.
const COMMAND_LIFETIME_MS = 30_000;
// A resume's deadline: the command's lifetime and five seconds, so a seller still waiting on its send approval answers on the call.
const RESUME_DEADLINE_MS = 35_000;
const HEADER_MAX = 4096;

const scopeText = (scope) => Buffer.from(canonicalize(scope), 'utf8').toString('base64url');
const json = (bytes) => JSON.parse(Buffer.from(bytes).toString('utf8'));
const answerOf = (relayedOrBytes) => json(relayedOrBytes.body ?? relayedOrBytes).result.answer;
const refused = (code) => (error) => error?.code === code;
const typeRefusal = (error) => error instanceof TypeError && error.message === SUSPENDED_FINISH_REFUSED;
/** The change of the host's next answer that replaces its answer with `refusal` under status 503, signed again with the seller's own key. */
const resignedRefusal = (w, refusal) => async (answer) => {
  const derived = JSON.parse(Buffer.from(answer.headers['x-dacs-derived-request'], 'base64url').toString('utf8')), { binding } = w.admission, { sellerKey } = w.native;
  const text = canonicalize({ ...json(answer.body), result: { answer: refusal } });
  const peer = await signWireResponse(derived.envelope.payload, 503, text, { signer: { claim: sellerKey.claim, sign: (bytes) => sellerKey.sign(bytes) }, binding,
    local: w.admission.currentLocal(), purchaseProfile: binding.profile, now: w.now() });
  return { status: 503, headers: { ...answer.headers, 'x-dacs-seller-peer': peer }, body: Buffer.from(text) };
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

/**
 * A paid purchase whose first payment command the seller withheld: the buyer approves and pays, the first send approval is refused,
 * and the reported transfer sends the payment command. It waits for the host's own answer to that command, which a loaded machine
 * may give after the buyer's call ended. Returns `{ p, requestId, entry, reported }`: the payment command's ID, its handoff entry and
 * what the public report call resolved.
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
    const w = await delegatedBuyerWorld(t, { paid: true, sendControl: true }), { p, requestId, entry, reported } = await withheldPurchase(w);
    const [relayed] = w.relayed(PAYMENTS), answer = answerOf(relayed.answer);
    assert.equal(relayed.answer.status, 503);
    assert.deepEqual(Object.keys(answer).sort(), ['cause', 'error', 'message']);
    assert.deepEqual([answer.error, answer.cause], ['seller_stopped', 'explicit_resume_required']);
    assert.equal(typeof relayed.answer.headers['x-dacs-seller-peer'], 'string', 'the answer is signed');
    // The buyer's adapter takes a refusal answer of two members only, so the public call resolves with the row held at the evidence
    // step, the payment command's entry pending with no answer, and no suspension.
    assert.equal(typeof reported, 'object');
    const protocol = w.stored(p.id).state.protocol, { step, outcome, reason } = protocol.attempts.at(-1);
    assert.deepEqual({ step, outcome, reason }, { step: 'native-evidence', outcome: 'held', reason: 'the seller command answer does not match the saved command' });
    assert.equal(w.events(p.id).filter(({ type }) => type === 'protocol_native-evidence').at(-1)?.data.code, 'seller_command_answer_invalid');
    assert.deepEqual([entry.stage, entry.answer], ['pending', undefined]);
    assert.equal(protocol.sellerSuspension, undefined);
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
    const w = await delegatedBuyerWorld(t, { paid: true, sendControl: true }), { p, requestId, entry } = await withheldPurchase(w);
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
    const w = await delegatedBuyerWorld(t, { paid: true, sendControl: true }), { p, entry } = await withheldPurchase(w);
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
    const w = await delegatedBuyerWorld(t, { paid: true, sendControl: true }), { p, entry } = await withheldPurchase(w);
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
    const w = await delegatedBuyerWorld(t, { paid: true, sendControl: true }), { p, entry } = await withheldPurchase(w);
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
