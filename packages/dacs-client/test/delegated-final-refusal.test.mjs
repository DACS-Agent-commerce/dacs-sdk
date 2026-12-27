// A delegated seller's signed final refusal at the buyer, from a real host that signs with the seller's real key. The buyer takes it
// as final only after it has checked the seller's signature and that it answers the buyer's own request; anything else leaves the
// request open. A signed refusal never ends a purchase whose payment may have left, and never frees its wallet.
import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalize, contentHash, identityBundleHash, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, TP1_APPROVED_IDENTITY_RECORD, bindTp1Profile } from '@kynesyslabs/dacs/wire';

// Seller source loads after the kit guard fixture; the purchase fixture installs its admission double before any client source.
await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { storedWorld } = await import('./helpers/stored-request-fixture.mjs');
const { BROKEN_PROPOSALS, openPurchase, proposalCommand, realKeyWorld } = await import('../../dacs-seller/test/helpers/real-key-command-world.mjs');
const { countedKeyRoles } = await import('../../dacs-seller/test/helpers/counted-key-roles.mjs');
const { commandRows, effectCommand, mint, proposeAndAnchor, restart } = await import('../../dacs-seller/test/helpers/delegated-command-world.mjs');
const { transportPath } = await import('../../dacs-seller/test/helpers/delegated-custody-fixture.mjs');
const { fetchAsHost } = await import('../../dacs-seller/test/helpers/listener-host.mjs');
const { TEST_CONNECTION, authorityReader } = await import('../../dacs-seller/test/helpers/wire-authority-fixture.mjs');
const { FIXTURE_ENDPOINT } = await import('../../dacs-seller/test/helpers/wire-buyer.mjs');
const { SellerAgentError } = await import('../../dacs-seller/src/dacs/seller-agent.mjs');
const { createSellerHttpsConnector } = await import('../src/dacs/seller-https-connector.mjs');
const { createSellerSessionCommandClient } = await import('../src/dacs/seller-session-command-client.mjs');
const { answeredHandoffEntry, savedAnswer } = await import('../src/dacs/delegated-commands.mjs');
const { BLOCKS_PURCHASE } = await import('../src/purchases.mjs');
const { createCoordinateStore } = await import('../src/dacs/wallet-transactions.mjs');
const { startHttpsSeller } = await import('./helpers/seller-https-rig.mjs');
const { delegatedBuyerWorld, plannedPurchase } = await import('./helpers/delegated-buyer-world.mjs');
const { approvedPaidPurchase, entriesOn } = await import('./helpers/paid-receipt-steps.mjs');
const { resignedAnswer } = await import('./helpers/resigned-answer.mjs');

const { proposals: PROPOSALS, payments: PAYMENTS } = DACS_SELLER_HTTP_PATHS;
const PEER = 'x-dacs-seller-peer', DERIVED = 'x-dacs-derived-request', HOST = new URL(FIXTURE_ENDPOINT).hostname;
const FINAL = { ...BROKEN_PROPOSALS, 'a draft no signing plan accepts': { status: 422, error: 'peer_proposal_invalid', bound: true,
  broken: (request) => ({ ...request, proposal: { ...request.proposal, plan: { ...request.proposal.plan, draft: { TEST: 'no draft' } } } }) } };

/**
 * The buyer's session command client over its stored purchase row and the pinned connector, to a real-key host behind a TLS front.
 * `front.change(answer)`, while set, returns the answer the front relays in place of the host's; `front.sent` counts the requests.
 */
async function clientWorld(t) {
  const w = await realKeyWorld(t), store = await storedWorld(t), front = { change: null, sent: 0 }, forward = fetchAsHost();
  const binding = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local: TEST_CONNECTION, readAuthority: authorityReader() });
  const relay = async (res, record) => {
    front.sent++;
    const reply = await forward(`${w.running().url}${record.path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: record.body });
    const host = { status: reply.status, headers: Object.fromEntries(['content-type', PEER, DERIVED].filter((name) => reply.headers.has(name)).map((name) => [name, reply.headers.get(name)])),
      body: Buffer.from(await reply.arrayBuffer()) };
    const answer = front.change === null ? host : front.change(host);
    res.writeHead(answer.status, answer.headers).end(answer.body);
  };
  const tls = await startHttpsSeller(t, (_req, res, record) => { relay(res, record).catch(() => res.destroy()); }, { host: HOST });
  const port = Number(new URL(tls.origin).port), records = store.records();
  const connector = createSellerHttpsConnector({ resolveHost: tls.resolveHost, request: (options, callback) => tls.request({ ...options, port, servername: HOST }, callback) });
  const client = createSellerSessionCommandClient({ endpoint: FIXTURE_ENDPOINT, seller: w.seller, connector, requestRecords: records,
    admission: { binding, currentLocal: () => TEST_CONNECTION }, assertNotStopped: records.assertNotStopped, now: () => w.clock.time });
  return { w, front, client, record: (requestId) => store.record(`session:${requestId}`) };
}
/** What the buyer expects of proposal command `body` of session `s`: the members it knows, and the planned Agreement hash `h`. */
const expectedOf = (w, s, body, h) => ({ delegation: s.delegation, contextAgreementHash: sha256Hex(canonicalize({ ...s.begin.challengeScope, buyerBundleHash: identityBundleHash(s.bundle) })),
  request: { requestId: body.requestId, method: 'POST', path: PROPOSALS, route: PROPOSALS, bodyHash: body.bodyHash, wireBodyHash: null, jobId: s.jobId, buyer: s.scope.buyer, seller: w.seller,
    listingPin: s.scope.listingPin, contextScopeHash: s.scope.contextScopeHash, agreementHash: [null, h], nonce: null, expiresAt: null, generation: s.minted.generation } });
const pendingEntry = () => ({ route: PROPOSALS, stage: 'pending' });

for (const [name, { status, error, bound, broken }] of Object.entries(FINAL)) {
  test(`the buyer verifies the seller's signed refusal of a proposal with ${name} and keeps it as ${status} ${error}`, async (t) => {
    const { w, front, client, record } = await clientWorld(t);
    const opened = bound ? await mint(w).then(async (s) => ({ s, ...await proposeAndAnchor(w, s) })) : await openPurchase(w), { s, request } = opened;
    const h = contentHash(request.proposal.plan.draft), body = bound ? effectCommand(s, PROPOSALS, 'TEST-refused', broken(request), h) : proposalCommand(s, broken(request), 'TEST-refused');
    const ask = () => client.command({ body, expected: expectedOf(w, s, body, h) }), answer = await ask();
    const entry = answeredHandoffEntry(pendingEntry(), answer.request, answer.bodyBytes, answer.status), { message } = entry.refusal;
    assert.deepEqual([entry.stage, entry.refusal, entry.answer.result.answer, entry.answerClass], ['answered', { status, error, message }, { error, message }, 'definite']);
    assert.throws(() => savedAnswer(entry), { code: error, message, details: { status } });
    answer.finish();
    await restart(w, { signer: w.signer });
    const again = await ask();
    assert.deepEqual([again.replayed, again.status, Buffer.from(again.bodyBytes), front.sent], [true, status, Buffer.from(answer.bodyBytes), 1], 'the kept answer, with nothing sent');
    assert.equal(record('TEST-refused').attempts, 1);
  });
}

test('a refusal that is unsigned, signed by another key, changed, or signed for another request is not taken as final', async (t) => {
  const { w, front, client, record } = await clientWorld(t), { s, request } = await openPurchase(w), { broken, error } = FINAL['another proposal hash'];
  const h = contentHash(request.proposal.plan.draft), command = (requestId) => proposalCommand(s, broken(request), requestId);
  const ask = (requestId) => { const body = command(requestId); return client.command({ body, expected: expectedOf(w, s, body, h) }); };
  let other = null;
  front.change = (answer) => { other = answer; return answer; };
  (await ask('TEST-other')).finish();
  const without = (headers, name) => Object.fromEntries(Object.entries(headers).filter(([key]) => key !== name));
  const flipped = (header) => { const value = JSON.parse(Buffer.from(header, 'base64url').toString('utf8')), signature = Buffer.from(value.signature, 'base64url'); signature[0] ^= 1;
    return Buffer.from(canonicalize({ ...value, signature: signature.toString('base64url') })).toString('base64url'); };
  const legs = {
    'no signature': (answer) => ({ ...answer, headers: without(answer.headers, PEER) }),
    'a changed signature': (answer) => ({ ...answer, headers: { ...answer.headers, [PEER]: flipped(answer.headers[PEER]) } }),
    'another code': (answer) => ({ ...answer, body: Buffer.from(answer.body.toString('utf8').replaceAll(error, 'peer_job_mismatch')) }),
    'another status': (answer) => ({ ...answer, status: 422 }),
    'the signed refusal of the buyer\'s other request': () => other,
    'the other refusal\'s body and signature under this request': (answer) => ({ ...answer, headers: { ...answer.headers, [PEER]: other.headers[PEER] }, body: other.body }),
  };
  for (const [leg, change] of Object.entries(legs)) {
    front.change = change;
    await assert.rejects(ask('TEST-refused'), leg);
    assert.equal(record('TEST-refused').answer, undefined, `${leg}: nothing is kept as the answer`);
  }
  front.change = null;
  const answer = await ask('TEST-refused');
  assert.equal(answeredHandoffEntry(pendingEntry(), answer.request, answer.bodyBytes, answer.status).refusal.error, error, 'the seller\'s own answer is taken');
});

// ---- The refusal in the buyer's purchase ----
const protocolOf = (b, p) => b.stored(p.id).state.protocol;
const proposalEntries = (b, p) => Object.entries(protocolOf(b, p).delegatedCommandHandoffs).filter(([, entry]) => entry.route === PROPOSALS);
const lastAgreement = (b, p) => protocolOf(b, p).attempts.filter((attempt) => attempt.step === 'agreement').at(-1);
/** A buyer world whose seller signs with its real key. While `key.old` is set the key knows no delegated refusal, as a key of an earlier version. */
async function buyerWorld(t, options = {}) {
  const roles = await countedKeyRoles(t), key = { old: false };
  const signer = { claim: roles.key.claim, sign: roles.key.sign, integritySigner: roles.key.integritySigner,
    readOnlyAnswerSigner: async (request) => { if (key.old && request.purpose === 'delegated-refusal') throw new Error('TEST unknown purpose'); return roles.key.readOnlyAnswerSigner(request); } };
  const b = await delegatedBuyerWorld(t, { ...options, paidHost: { capabilities: (built) => { assert.equal(built.signer.claim, signer.claim); return { ...built, signer }; } } });
  return Object.assign(b, { key });
}
/** A planned purchase and the Agreement signature `agreementSubmit` takes. */
async function planned(b) {
  const { p } = await plannedPurchase(b);
  return { p, signature: { agreementSignature: b.walletSign(protocolOf(b, p).planned.agreementMessage) } };
}
/** Breaks the signature of the identity bundle purchase `p` keeps, which its proposal then carries. */
function breakBundle(b, p) {
  const { buyerBundle } = protocolOf(b, p), flip = (text) => `${text[0] === 'A' ? 'B' : 'A'}${text.slice(1)}`;
  const signatures = buyerBundle.presentation.signatures.map((entry) => ({ ...entry, signature: flip(entry.signature) }));
  b.seedProtocol(p.id, { buyerBundle: { ...buyerBundle, presentation: { ...buyerBundle.presentation, signatures } } });
}
/** Asserts that `p` has one proposal, answered with the seller's final refusal, is open and unpaid, and returns the entry's text. */
function assertRefused(b, p, leg) {
  const entries = proposalEntries(b, p), [[, entry]] = entries, { message } = entry.refusal ?? {};
  assert.deepEqual([entries.length, entry.stage, entry.refusal], [1, 'answered', { status: 422, error: 'buyer_bundle_unauthenticated', message }], leg);
  assert.deepEqual([b.stored(p.id).status, lastAgreement(b, p).outcome, protocolOf(b, p).agreement, protocolOf(b, p).agreementBinding], ['agreement_pending', 'indeterminate', undefined, undefined], leg);
  return canonicalize(entry);
}
/** Asserts that none of the `count` proposal commands of `p` has an answer the buyer took as final, and that `p` is open. */
function assertOpen(b, p, count, leg) {
  assert.deepEqual(proposalEntries(b, p).map(([, entry]) => [entry.stage, entry.refusal, entry.answer]), Array(count).fill(['pending', undefined, undefined]), leg);
  assert.equal(b.stored(p.id).status, 'agreement_pending', leg);
}
const lastRelayed = (b) => { const { host: { status, headers } } = b.relayed(PROPOSALS).at(-1); return [status, headers[PEER] !== undefined]; };

test('a purchase whose proposal the seller refuses for good keeps the signed refusal and sends nothing more, also after a restart and from a second process', async (t) => {
  const b = await buyerWorld(t), { p, signature } = await planned(b);
  breakBundle(b, p);
  await p.call('agreementSubmit', signature);
  const kept = assertRefused(b, p, 'the first call');
  const second = b.secondService().service, legs = { 'the same process': () => p.call('agreementSubmit'), 'another process': () => second.agreementSubmit({ operationId: p.id, token: p.token }),
    'after both restarted': async () => { b.restart(); await b.host.restart(); await p.call('agreementSubmit'); } };
  for (const [leg, run] of Object.entries(legs)) {
    await run();
    assert.equal(assertRefused(b, p, leg), kept, `${leg}: the kept refusal is unchanged`);
    assert.deepEqual([b.commandSends(PROPOSALS).length, b.host.counts.baseCalls.receiveProposal], [1, 1], `${leg}: nothing is sent or run again`);
  }
});

test('a buyer that lost the signed refusal asks the same request again and gets the same saved bytes from the restarted seller', async (t) => {
  const b = await buyerWorld(t), { p, signature } = await planned(b), saved = () => commandRows({ path: transportPath(b.host.native.dataDirectory) }).find((row) => row.route === PROPOSALS);
  breakBundle(b, p);
  b.gate(PROPOSALS, 'lose-answer');
  await p.call('agreementSubmit', signature);
  assertOpen(b, p, 1, 'the answer is lost');
  const { state, text } = saved();
  await b.host.restart();
  await p.call('agreementSubmit');
  assertRefused(b, p, 'the second ask');
  const [first, again, ...more] = b.commandSends(PROPOSALS);
  assert.deepEqual([again.requestId, more.length, b.host.counts.baseCalls.receiveProposal], [first.requestId, 0, 1], 'the same request, run once at the seller');
  assert.deepEqual([state, saved().text, b.relayed(PROPOSALS).at(-1).host.body.toString('utf8')], ['completed', text, text]);
});

test('a seller that saved the refusal and could not sign it answers unsigned; the same request then gets the saved refusal signed', async (t) => {
  const b = await buyerWorld(t), { p, signature } = await planned(b);
  breakBundle(b, p);
  b.key.old = true;
  await p.call('agreementSubmit', signature);
  assertOpen(b, p, 1, 'unsigned');
  assert.deepEqual(lastRelayed(b), [503, false]);
  b.key.old = false;
  await b.host.restart();
  b.advanceBoth(5_000);
  await p.call('agreementSubmit');
  assertRefused(b, p, 'signed');
  assert.deepEqual([lastRelayed(b), b.host.counts.baseCalls.receiveProposal], [[422, true], 1]);
});

test('a seller whose key signs no delegated refusal never ends the purchase of this buyer, however often it asks', async (t) => {
  const b = await buyerWorld(t), { p, signature } = await planned(b);
  breakBundle(b, p);
  b.key.old = true;
  // The buyer asks with the saved request first, then with the planned Agreement hash after the next wait.
  for (const [index, count] of [1, 1, 2, 2].entries()) {
    if (index) b.advanceBoth(5_000);
    await p.call('agreementSubmit', ...(index === 0 ? [signature] : []));
    assertOpen(b, p, count, `ask ${index + 1}`);
    if (index === 1) {
      const [first, retry] = b.commandSends(PROPOSALS);
      assert.equal(retry.requestId, first.requestId);
    }
    assert.equal(lastRelayed(b)[1], false, `ask ${index + 1}: unsigned`);
  }
  assert.equal(b.host.counts.baseCalls.receiveProposal, 1);
});

test('a refusal the seller may still change reaches the buyer unsigned and leaves its request open', async (t) => {
  const b = await buyerWorld(t), { p, signature } = await planned(b);
  b.host.interceptNextBaseCall('receiveProposal', async () => { throw new SellerAgentError('session_not_admitted', 'TEST not admitted now', 409); });
  await p.call('agreementSubmit', signature);
  assertOpen(b, p, 1, 'the refusal');
  assert.equal(lastRelayed(b)[1], false);
});

for (const [status, error] of [[409, 'peer_job_mismatch'], [422, 'buyer_bundle_unauthenticated'], [409, 'payment_already_recorded']]) {
  test(`once the wallet was asked to pay, a signed ${status} ${error} neither ends the purchase nor frees its wallet`, async (t) => {
    const b = await delegatedBuyerWorld(t, { paid: true }), p = await approvedPaidPurchase(b), message = `TEST ${error}`;
    const holding = () => createCoordinateStore({ db: b.db, now: b.now }).unresolvedForSender(b.address, '', BLOCKS_PURCHASE).map(({ operationId }) => operationId);
    b.changeNext(PAYMENTS, resignedAnswer(b, () => ({ error, message }), status));
    const txHash = b.buyerPays(p);
    await p.call('protocolRecheck');
    assert.deepEqual([b.stored(p.id).status, holding(), b.commandSends(PAYMENTS).length], ['payment_handoff', [p.id], 0], 'the wallet waits for the chain, not for the seller');
    await p.call('reportWalletResult', { txHash });
    const state = () => { const { status: at } = b.stored(p.id), { reportedTxHash, observation, verifiedAt } = b.coordinates(p.id); return canonicalize({ at, stage: protocolOf(b, p).stage, reportedTxHash, observation, verifiedAt }); };
    const after = state(), sends = b.commandSends(PAYMENTS).length;
    for (const leg of ['the refusal', 'the next check', 'after a restart']) {
      if (leg === 'after a restart') b.restart();
      if (leg !== 'the refusal') await p.call('protocolRecheck');
      const [[, entry], ...more] = entriesOn(b, p), { status: at } = b.stored(p.id);
      assert.deepEqual([entry.stage, entry.refusal, more.length], ['answered', { status, error, message }, 0], `${leg}: the verified refusal is kept`);
      assert.deepEqual([at, protocolOf(b, p).stage, b.coordinates(p.id).reportedTxHash], ['settled_verified', 'payment-observed', txHash], `${leg}: the paid purchase stands`);
      assert.deepEqual([state(), b.commandSends(PAYMENTS).length, b.host.counts.buyerTransfers], [after, sends, 1], `${leg}: nothing changes, is sent or is paid again`);
      await assert.rejects(b.service.cancel({ accountId: b.stored(p.id).accountId, operationId: p.id }), { code: 'invalid_state' }, leg);
    }
  });
}
