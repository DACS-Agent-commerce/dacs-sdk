// The packaged buyer talks to the delegated host with the seller key's own signing roles.
import assert from 'node:assert/strict';
import test from 'node:test';
import { contentHash, finalityCommitmentAddress, fixedPriceAgreementLogicalAddress } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_HEADER, DACS_SELLER_HTTP_PATHS as routes, DACS_SELLER_SESSION_PATHS as sessions,
  TP1_APPROVED_IDENTITY_RECORD, bindTp1Profile } from '@kynesyslabs/dacs/wire';

await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { countedKeyRoles } = await import('../../dacs-seller/test/helpers/counted-key-roles.mjs');
const { TEST_CONNECTION, authorityReader } = await import('../../dacs-seller/test/helpers/wire-authority-fixture.mjs');
const { delegatedBuyerWorld } = await import('./helpers/delegated-buyer-world.mjs');
const { assertReceiptHeld, assertUndecidedAnswer, plannedPaidPurchase, protocolOf, sentOn } = await import('./helpers/paid-receipt-steps.mjs');
const { placeOf, recheck } = await import('./helpers/paid-access-world.mjs');
const { protocolView } = await import('../src/dacs/protocol-purchases.mjs');
const { DEM_DELIVERY_CONTEXT_SOURCE } = await import('../src/dacs/dem-delivery-context-consumer.mjs');
const { sessionRequestKey } = await import('../src/dacs/seller-session-records.mjs');
const { createSellerSessionCommandClient } = await import('../src/dacs/seller-session-command-client.mjs');
const { commandExpectation, delegatedCommandBody } = await import('../src/dacs/delegated-commands.mjs');

const GAP = 5_000, MINUTE = 60_000, WINDOW = 30 * MINUTE;
const admission = (route) => [sessions.begin, sessions.bootstrap, sessions.identity].includes(route);
const requests = (b, route) => admission(route) ? b.sent(route).map(({ body }) => body.toString()) : sentOn(b, route);
const next = (b, p) => protocolView(b.stored(p.id), { now: b.now }).next;
const advanceTo = (b, time) => b.advanceBoth(time - b.now());

function effects(b, p) {
  return [b.signatures(), b.approvalSignatures(), b.host.counts.buyerTransfers,
    b.native.createsAt(fixedPriceAgreementLogicalAddress(p.jobId)), b.native.createsAt(finalityCommitmentAddress(p.jobId)),
    b.native.counts.walletSignatures, b.native.counts.walletBroadcasts];
}

async function world(t, { terminal, windowMs = WINDOW, commitmentDispatches } = {}) {
  const { effectSigner, integritySigner, readOnlyAnswerSigner, counts } = await countedKeyRoles(t);
  let stall, sessionAnswers = 0;
  const signer = { ...effectSigner, integritySigner, readOnlyAnswerSigner(request) {
    if (request.purpose === 'session-answer') sessionAnswers++;
    return readOnlyAnswerSigner(request);
  } };
  const capacity = terminal ? { maxJobs: 1, contextSessionState: ({ jobId }) => terminal.has(jobId) ? 'finalised' : null } : {};
  const capabilities = ({ walletSession, ...built }) => ({ ...built, signer, ...capacity,
    walletSession: { ...walletSession, connectionAuthority(scope) {
      if (!stall?.()) return walletSession.connectionAuthority(scope);
      stall = null;
      // Only the seller timer advances. The buyer clock is set separately at the two edges of the retry gap.
      queueMicrotask(() => { t.mock.timers.tick(10_000); t.mock.timers.reset(); });
      return new Promise(() => {});
    } } });
  const b = await delegatedBuyerWorld(t, { paid: true, connectionWaitFactor: 8, sessionLifetimeMs: windowMs,
    paidHost: { capabilities, commitmentDispatches, deadlineSecAfterCommit: 3_600, nativeOptions: { startAt: Math.ceil(Date.now() / 1000) * 1000 } } });
  const purchase = b.purchase;
  b.purchase = (options) => {
    const p = purchase(options), approvalExpiresAt = new Date(b.now() + windowMs).toISOString();
    const terms = { ...b.stored(p.id).terms, approvalExpiresAt };
    b.writeStore('UPDATE operations SET terms = ?, terms_hash = ?, expires_at = ? WHERE id = ?', JSON.stringify(terms), contentHash(terms), approvalExpiresAt, p.id);
    return p;
  };

  // A command is stopped at the read after the one that ends its internal signature: its signed request is stored by then, and the Base
  // route opens it. An answer read comes after dispatch.
  // A late report has no internal signature and takes its authority at the session answer.
  b.stall = (p, route, at = 'request') => {
    const snapshot = () => ({ order: b.host.order(p.jobId), effects: effects(b, p), signed: [counts.effect, counts.readOnly],
      delegated: b.host.counts.delegatedSignatures, responses: b.host.counts.responseSignatures });
    let before, after, stage, signedReads = 0;
    b.control.beforeTransmit = (path) => {
      if (path !== route) return;
      b.control.beforeTransmit = undefined;
      const signed = b.host.counts.delegatedSignatures, answers = b.host.asked.length, proofs = sessionAnswers;
      t.mock.timers.enable({ apis: ['setTimeout'] });
      stall = () => {
        if (at === 'late' && sessionAnswers === proofs) return false;
        if (at === 'answer' && b.host.asked.length === answers) return false;
        if (at === 'request' && !admission(route) && (b.host.counts.delegatedSignatures === signed || signedReads++ === 0)) return false;
        before = snapshot();
        const row = b.stored(p.id);
        stage = [row.status, row.state.protocol.stage];
        return true;
      };
    };
    b.changeNext(route, (answer) => {
      after = snapshot();
      if (stall) { t.mock.timers.reset(); stall = null; }
      return answer;
    });
    return () => {
      assert.ok(before, 'the host reached the selected authority read');
      assert.deepEqual(after, before, 'the timeout changes no order, reservation, wallet number, signature, write or transfer');
      const { answer } = b.relayed(route).at(-1);
      assert.deepEqual([answer.status, JSON.parse(answer.body).error, answer.headers[DACS_SELLER_HTTP_HEADER],
        answer.headers['x-dacs-derived-request'], answer.headers['x-dacs-session-answer']], [503, 'operation_uncertain', undefined, undefined, undefined]);
      const row = b.stored(p.id), protocol = protocolOf(b, p), { requestId } = JSON.parse(requests(b, route).at(-1));
      assert.deepEqual([row.status, protocol.stage], stage);
      const entry = protocol.delegatedCommandHandoffs?.[requestId];
      if (entry) assert.deepEqual([entry.stage, entry.refusal, entry.answer], ['pending', undefined, undefined]);
      const attempt = protocol.sellerRequests[sessionRequestKey(requestId)];
      assert.deepEqual([attempt.undecided, attempt.answer], [true, undefined]);
      const { next: view, resumeSuspensionId, sellerSuspension, agreement } = protocolView(row, { now: b.now });
      assert.doesNotMatch(view, /refused|failed|finished/i);
      if (route === routes.payments && at === 'request') {
        assert.equal(view, 'paid, delivery not confirmed yet; do not pay again (check again or call protocolRecheck with the displayed resumeSuspensionId to ask the seller to resume delivery)');
        assert.deepEqual([resumeSuspensionId, sellerSuspension, agreement.deadline], [requestId, undefined, protocol.agreement.artifact.terms.deadline]);
        return attempt.sentAt;
      }
      assert.match(view, /ask again/i);
      // Before payment the buyer can ask only within both the order and seller session windows.
      const { approvalSnapshot } = protocol.sessionBegin;
      const end = row.status === 'settled_verified' ? protocol.agreement.artifact.terms.deadline
        : Math.min(Date.parse(row.expiresAt), approvalSnapshot?.originalDeadline ?? Infinity, approvalSnapshot?.currentDeadline ?? Infinity,
          protocol.sessionBegin.scope.expiresAt, protocol.sessionCommandCapability?.expiresAt ?? Infinity,
          protocol.agreement?.artifact.terms.deadline ?? protocol.planned?.draft.terms.deadline ?? Infinity);
      assert.ok(view.includes(new Date(end).toISOString()), view);
      return attempt.sentAt;
    };
  };
  return b;
}

async function finish(b, p) {
  if (b.stored(p.id).status === 'agreement_pending') await p.call('protocolRecheck');
  assert.equal(b.stored(p.id).status, 'awaiting_approval');
  await b.handOff(p);
  await p.call('reportWalletResult', { txHash: b.buyerPays(p) });
  assertReceiptHeld(b, p);
  assert.deepEqual(effects(b, p).slice(1), [1, 1, 1, 1, 1, 1]);
}

async function restart(b) {
  b.restart();
  await b.host.restart();
}

for (const [name, route] of Object.entries({ begin: sessions.begin, bootstrap: sessions.bootstrap, identity: sessions.identity, challenge: routes.contextChallenge, vet: routes.context })) {
  test(`the ${name} step retains its wallet proof and asks again after the authority timeout`, async (t) => {
    const b = await world(t), p = b.purchase({ agreementContext: DEM_DELIVERY_CONTEXT_SOURCE });
    async function step(path, method, args) {
      const ask = () => p.call(method, args);
      if (path !== route) return ask();
      const check = b.stall(p, route), signed = b.signatures();
      await assert.rejects(ask(), { code: 'seller_session_answer_invalid' });
      const sent = check(), [first] = requests(b, route);
      await restart(b);
      advanceTo(b, sent + GAP - 1);
      await assert.rejects(ask(), { code: 'seller_session_answer_invalid' });
      assert.deepEqual(requests(b, route), [first]);
      b.advanceBoth(1);
      const answer = await ask();
      assert.deepEqual(requests(b, route), [first, first]);
      assert.equal(b.signatures(), signed);
      return answer;
    }
    const begin = await p.call('agreementBeginRequest', { address: b.address });
    await step(sessions.begin, 'agreementBeginAccept', { buyerProofSignature: b.walletSign(begin.message) });
    const identity = await p.call('agreementIdentity', { address: b.address });
    const delegation = await step(sessions.bootstrap, 'agreementDelegation', { delegationSignature: b.walletSign(identity.delegation.message) });
    const signature = b.walletSign(delegation.message);
    async function contextStep(path, ask) {
      if (path !== route) return ask();
      const check = b.stall(p, path);
      const marked = b.whenWritten(({ state }) => Object.values(state?.protocol?.sellerRequests ?? {}).some((record) => record.undecided));
      const start = performance.now(), pending = ask();
      await Promise.race([marked, pending.then(() => assert.fail('the first answer must be undecided'))]);
      const sent = check(), signed = b.host.counts.delegatedSignatures;
      await pending;
      const [first, ...again] = requests(b, path);
      assert.deepEqual(again, [first]);
      assert.equal(b.host.counts.delegatedSignatures, signed);
      assert.equal(b.now(), sent);
      assert.ok(performance.now() - start >= GAP, 'the context step waited for the retry gap');
    }
    await contextStep(routes.contextChallenge, () => step(sessions.identity, 'agreementIdentityAccept', { presentationSignature: signature }));
    await contextStep(routes.context, () => p.call('agreementContextAccept'));
    const { request } = await p.call('agreementPlan', { signature });
    await p.call('agreementSubmit', { agreementSignature: b.walletSign(request.agreementMessage) });
    await finish(b, p);
  });
}

for (const [name, route, at] of [['Agreement proposal', routes.proposals], ['commitment', routes.commitments], ['commitment answer', routes.commitments, 'answer']]) {
  test(`the ${name} stays open across an authority timeout and a restart of both parties`, async (t) => {
    const dispatches = at === 'answer' ? [] : undefined;
    const b = await world(t, { commitmentDispatches: dispatches }), { p, signature } = await plannedPaidPurchase(b), check = b.stall(p, route, at);
    await p.call('agreementSubmit', signature);
    const sent = check(), before = effects(b, p), [first] = requests(b, route);
    assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage], ['agreement_pending', route === routes.proposals ? 'agreement-signing' : 'agreement-anchored']);
    assert.equal(before[4], at === 'answer' ? 1 : 0);
    await restart(b);
    advanceTo(b, sent + GAP - 1);
    await p.call('protocolRecheck');
    assert.deepEqual(requests(b, route), [first]);
    assert.deepEqual(effects(b, p), before);
    const beforeAsks = b.host.asked.length;
    b.advanceBoth(1);
    await p.call('protocolRecheck');
    assert.equal(requests(b, route)[1], first);
    if (at === 'answer') {
      assertUndecidedAnswer(b, p, route, /^409 peer_request_replayed$/, { dispatches });
      const id = JSON.parse(first).requestId, retry = protocolOf(b, p).sellerRequests[sessionRequestKey(id)];
      assert.equal(dispatches.at(-1).request.requestId, id);
      // Rechecking the Agreement also asks the key about other commands. No commitment or replay may reach it.
      const asked = b.host.asked.slice(beforeAsks);
      assert.deepEqual(asked.filter(({ request }) => request.route === route || request.requestId === id), [],
        'the replay stopped before another signing request for the commitment');
      assert.deepEqual([retry.undecided, retry.sentAt], [true, sent + GAP]);
      advanceTo(b, retry.sentAt + GAP - 1);
      await p.call('protocolRecheck');
      assert.deepEqual(requests(b, route), [first, first]);
      assert.deepEqual([b.stored(p.id).status, effects(b, p)], ['agreement_pending', before]);
      b.advanceBoth(1);
      await p.call('protocolRecheck');
      const asks = requests(b, route), last = JSON.parse(asks[2]).requestId;
      assert.equal(asks.length, 3);
      assert.notEqual(last, id);
      assert.equal(protocolOf(b, p).delegatedCommandHandoffs[last].reaskOf, id);
      assert.deepEqual([b.stored(p.id).status, effects(b, p)], ['awaiting_approval', before]);
    }
    await finish(b, p);
  });
}

test('three payment timeouts preserve one transfer and the paid order through its deadline', async (t) => {
  const b = await world(t), { p, signature } = await plannedPaidPurchase(b);
  await p.call('agreementSubmit', signature);
  await b.handOff(p);
  const txHash = b.buyerPays(p), before = effects(b, p), ids = [];
  for (let n = 0; n < 3; n++) {
    const check = b.stall(p, routes.payments);
    if (n === 0) await p.call('reportWalletResult', { txHash });
    else await p.call('protocolRecheck');
    const sent = check();
    ids.push(b.commandSends(routes.payments).at(-1).requestId);
    assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage], ['settled_verified', 'payment-observed']);
    await restart(b);
    advanceTo(b, sent + GAP - 1);
    await p.call('protocolRecheck');
    assert.equal(requests(b, routes.payments).length, n + 1);
    assert.deepEqual(effects(b, p), before);
    b.advanceBoth(1);
  }
  assert.equal(new Set(ids).size, 3);
  const deadline = protocolOf(b, p).agreement.artifact.terms.deadline;
  advanceTo(b, deadline);
  await restart(b);
  assert.match(next(b, p), /^paid, delivery not confirmed yet; do not pay again .*ask again/i);
  assert.equal(b.stored(p.id).status, 'settled_verified');
  b.advanceBoth(1);
  await recheck(b, p);
  assertReceiptHeld(b, p);
});

test('a late payment whose session answer times out keeps its completed work for the next report', async (t) => {
  const b = await world(t), { p, signature } = await plannedPaidPurchase(b);
  await p.call('agreementSubmit', signature);
  await b.handOff(p);
  const txHash = b.buyerPays(p);
  b.advanceBoth(WINDOW + MINUTE);
  const check = b.stall(p, routes.payments, 'late');
  await p.call('reportWalletResult', { txHash });
  const sent = check(), before = effects(b, p);
  assert.equal(before[2], 1);
  const { received, pause, lookup } = protocolOf(b, p).paymentProgress;
  assert.ok(received >= sent);
  assert.deepEqual([pause, lookup], [GAP, false]);
  await restart(b);
  // Blocks written during delivery can advance both clocks before the answer arrives.
  advanceTo(b, received + GAP - 1);
  await p.call('protocolRecheck');
  assert.equal(requests(b, routes.payments).length, 1);
  assert.deepEqual(effects(b, p), before);
  b.advanceBoth(1);
  await recheck(b, p);
  assertReceiptHeld(b, p);
});

// Native delivery holds bundle finalization. Exercise its delegated wire routes on the same committed job with the
// session client. The pending request carries no proof of completion and authorizes no payment.
for (const [name, route] of Object.entries({ state: routes.state, bundle: routes.bundleRequest, receipt: routes.bundleCountersignature, buyerCopy: routes.bundleBuyerCopy })) {
  test(`the signed ${name} route leaves its request and order open on an authority timeout`, async (t) => {
    const b = await world(t), { p, signature } = await plannedPaidPurchase(b);
    await p.call('agreementSubmit', signature);
    const row = b.stored(p.id), protocol = protocolOf(b, p), { transportIdentity } = JSON.parse(sentOn(b, routes.proposals)[0]).body.payload;
    const payload = route === routes.state ? { transportIdentity } : { jobId: p.jobId, ...(route === routes.bundleCountersignature ? { buyerSignature: 'TEST-buyer-countersignature' } : {}) };
    const body = delegatedCommandBody(protocol, 'TEST-read', route, payload), expected = commandExpectation(protocol, body);
    const binding = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local: TEST_CONNECTION, readAuthority: authorityReader() });
    const requestRecords = b.requestRecords(p.id);
    const client = createSellerSessionCommandClient({ endpoint: row.terms.protocol.sellerAgent, seller: row.terms.seller.claim, connector: b.connector,
      requestRecords, admission: { binding, currentLocal: () => TEST_CONNECTION }, assertNotStopped: requestRecords.assertNotStopped, now: b.now });
    const check = b.stall(p, route), ask = () => client.command({ body, expected }), count = requests(b, route).length;
    await assert.rejects(ask(), { code: 'seller_command_answer_invalid' });
    const sent = check();
    advanceTo(b, sent + GAP - 1);
    await assert.rejects(ask(), { code: 'seller_command_answer_invalid' });
    assert.equal(requests(b, route).length, count + 1);
    b.advanceBoth(1);
    if (route === routes.state) (await ask()).finish();
    else await assert.rejects(ask(), { code: 'seller_command_answer_invalid' });
    const sentAgain = requests(b, route).slice(count);
    assert.deepEqual(sentAgain, [sentAgain[0], sentAgain[0]]);
    await finish(b, p);
  });
}

test('the unpaid approval expires at its deadline and a terminal observation returns the seller place', async (t) => {
  const terminal = new Set(), b = await world(t, { terminal, windowMs: 60 * MINUTE }), { p, signature } = await plannedPaidPurchase(b);
  const check = b.stall(p, routes.commitments);
  await p.call('agreementSubmit', signature);
  advanceTo(b, check() + GAP);
  const repeated = b.stall(p, routes.commitments, 'repeat');
  await p.call('protocolRecheck');
  repeated();
  assert.equal(requests(b, routes.commitments).length, 2);
  const end = Date.parse(b.stored(p.id).expiresAt), before = effects(b, p), held = b.host.order(p.jobId);
  assert.ok(held.allocations.length > 0);
  advanceTo(b, end - 1);
  assert.equal(b.stored(p.id).status, 'agreement_pending');
  b.advanceBoth(1);
  await p.call('protocolRecheck');
  assert.equal(b.stored(p.id).status, 'expired');
  assert.match(next(b, p), /expired.*unpaid/i);
  assert.deepEqual(effects(b, p), before);
  assert.deepEqual([b.coordinates(p.id), b.host.counts.buyerTransfers], [null, 0]);
  assert.deepEqual(b.host.order(p.jobId), held, 'the clock supplies no terminal observation');
  assert.deepEqual(placeOf(b, p.jobId), { units: 'live', retired: 0, details: true });
  assert.equal(b.host.agent().retainsCommitmentWork(p.jobId), false);
  assert.equal(before[4], 0);
  terminal.add(p.jobId);
  await restart(b);
  const closed = b.host.order(p.jobId);
  assert.deepEqual(placeOf(b, p.jobId), { units: 'released', retired: 1, details: false });
  assert.deepEqual(closed.wallet, held.wallet);
  assert.deepEqual(closed.closures.map(({ state }) => state), ['finalised']);
  const again = await plannedPaidPurchase(b);
  await again.p.call('agreementSubmit', again.signature);
  await finish(b, again.p);
});
