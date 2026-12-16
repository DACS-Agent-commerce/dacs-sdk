// The buyer's half of an explicit resume: only the explicit public resume of a CREATE the seller withheld signs a proof, over
// the retained scope the seller's signed Agreement state reports, bound to the request that carries it; ordinary calls,
// automatic retries and other suspensions never send one. These fixtures install their own purchase-admission double, so
// this is a separate file from native-withheld-reopen.test.mjs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as wire from '@kynesyslabs/dacs/wire';
import { code, T0, JOB, world as buyerWorld } from './helpers/wire-client-fixture.mjs';
import { storedWorld, PATHS, bodyFor } from './helpers/stored-request-fixture.mjs';
import { fetchClient, startHttpsSeller } from './helpers/seller-https-rig.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { fixtureListing } from './fixtures/listings.mjs';

const { createSellerHttpsClient } = await import('../src/dacs/seller-http.mjs');
const { claimForAddress } = await import('../src/signatures.mjs');
const { buildUnsignedIdentityBundle, attachIdentityPresentation } = await import('../src/dacs/listing.mjs');
const { planAgreement, exchangeAgreement } = await import('../src/dacs/purchase-protocol.mjs');
const { acceptingProposalResultGate } = await import('./helpers/accepting-proposal-result-gate.mjs');
const clientOverFetch = fetchClient(createSellerHttpsClient);
const RESUME = wire.DACS_SELLER_RESUME_HEADER;
const WITHHELD = 'explicit_resume_required';
const PLAN_HASH = 'd'.repeat(64), PROPOSAL_HASH = 'f'.repeat(64);
const SCOPE = Object.freeze({ operationId: 'TEST-retained-operation', lane: 'TEST-seller-wallet-lane', hash: 'e'.repeat(64) });
const HINT = Object.freeze({ path: PATHS.payments, ...SCOPE });
const COORDINATES = { verifiedAt: 'TEST-verified', reportedTxHash: 'a'.repeat(64), observation: { observation: { blockNumber: 1 } } };
const carriesProof = init => RESUME in init.headers;
const requestOf = init => JSON.parse(Buffer.from(init.headers[wire.DACS_SELLER_HTTP_HEADER], 'base64url')).payload;
const pathOf = init => requestOf(init).path;
const scopeOf = header => { const { operationId, lane, hash } = JSON.parse(Buffer.from(header, 'base64url')).payload; return { operationId, lane, hash }; };
const stateBody = resumeHint => ({ proposal: null, contribution: null, ...(resumeHint === undefined ? {} : { resumeHint }) });
// Requests a flow sent: Agreement state reads, effect requests and proof headers.
const sent = s => ({ reads: s.fetches.filter(init => pathOf(init) === PATHS.state).length, effects: s.fetches.filter(init => pathOf(init) !== PATHS.state).length, proofs: s.fetches.filter(carriesProof).length });

// A seller suspension on `path`, written as the suspension tests write one: a request-only change to the purchase row.
function suspend(s, path, cause = 'seller_stopped', id = 'TEST-suspension') {
  const row = s.p.get(), protocol = row.state.protocol;
  const sellerSuspension = { id, cause, path, at: new Date(s.w.state.time).toISOString() };
  return s.p.ops.transition(row.id, row.status, row.status, { state: { protocol: { ...protocol, sellerSuspension, revision: (protocol.revision ?? 0) + 1 } }, event: 'test_suspension', data: {} });
}
// The purchase's own proposal identity, saved as the Agreement exchange saves it, with the plan hash it names.
function keepIdentity(s) {
  const row = s.p.get(), { planned } = row.state.protocol;
  const identity = { jobId: row.terms.protocol.jobId, planHash: PLAN_HASH, agreementHash: planned.plan.agreementHash, buyer: claimForAddress(row.terms.buyer.wallet), seller: row.terms.seller.claim, proposalHash: PROPOSAL_HASH };
  s.patch({ planned: { ...planned, plan: { ...planned.plan, planHash: PLAN_HASH } }, agreementTransportIdentity: identity });
  return identity;
}
/**
 * A settled payment suspended with `cause` (by default a withheld CREATE), with the purchase's proposal identity kept unless
 * `identity` is false. The seller answers Agreement state reads with `state(s, init)`, by default the signed hint for the
 * payment route, and every other request with `effect(s, init)`, by default a signed 200. `configure(flowState)` adjusts the
 * flow's stand-ins.
 */
async function withheldPayment(t, { cause = WITHHELD, identity = true, state = (s, init) => s.reply(init, 200, stateBody(HINT)), effect = (s, init) => s.reply(init), configure = () => {} } = {}) {
  t.mock.method(Date, 'now', () => T0);
  // Loaded here, as the suspension tests do: the helper's resolve hooks apply to every module imported after it.
  const { sellerFlow } = await import('./helpers/stored-request-flows.mjs');
  let kept;
  const { s, service } = await sellerFlow(t, 'payment', (flow, flowState) => {
    if (identity) kept = keepIdentity(flow);
    suspend(flow, PATHS.payments, cause);
    flowState.fetch = async (_url, init) => { flow.fetches.push(init); return pathOf(init) === PATHS.state ? state(flow, init) : effect(flow, init); };
    configure(flowState);
  });
  assert.equal(s.fetches.length, 0, 'the flow rechecked once without a resume: it stays suspended and sends nothing');
  return { s, service, kept, held: s.p.get().state.protocol.sellerSuspension };
}
// An Agreement state answer signed by the seller for another request than the one it answers.
async function stateForAnotherRequest(s, init) {
  const payload = requestOf(init), nonce = Buffer.from(payload.nonce, 'base64url'), text = JSON.stringify(stateBody(HINT));
  nonce[0] ^= 1;
  const header = await wire.signWireResponse({ ...payload, nonce: nonce.toString('base64url') }, 200, text, { signer: s.w.seller, binding: s.w.binding, local: s.w.local, purchaseProfile: s.w.binding.profile, now: s.w.state.time });
  return new Response(text, { status: 200, headers: { 'content-type': 'application/json', [wire.DACS_SELLER_HTTP_HEADER]: header } });
}
// An Agreement state answer whose body is not the one its signature covers.
async function stateWithChangedBody(s, init) {
  const signed = await s.reply(init, 200, stateBody(HINT));
  return new Response(JSON.stringify(stateBody({ ...HINT, operationId: 'TEST-forged-operation' })), { status: 200, headers: signed.headers });
}
// The real Agreement exchange for a fresh plan of job JOB, over the purchase's own seller client and its identity callback.
function realExchange({ seller, anchorAdapter, retainTransportIdentity }) {
  const wallet = createEphemeralWallet(), sellerWallet = createEphemeralWallet();
  const listing = fixtureListing(sellerWallet, { listingId: 'withheld-resume-exchange', price: '1', now: T0 });
  const unsigned = buildUnsignedIdentityBundle({ address: wallet.address, presentedAt: T0, sessionNonce: 'e'.repeat(64) });
  const buyerBundle = attachIdentityPresentation(unsigned, wallet.signHex(unsigned.message));
  const planned = planAgreement({ jobId: JOB, listing, buyerBundle, generatedAt: T0 });
  const agreementSignature = wallet.signHex(planned.agreementMessage);
  return exchangeAgreement({ plan: planned.plan, draft: planned.draft, buyerClaim: wallet.claim, buyerBundle,
    agreementSignature, seller, anchorAdapter, retainTransportIdentity, proposalResultGate: acceptingProposalResultGate({ plan: planned.plan, agreementSignature }) });
}

test('a withheld suspension retains the exact proposal identity, authenticates and freezes one matching state hint before clearing, and sends the scoped proof once; refused preflights keep the suspension and send nothing', async t => {
  await t.test('the Agreement exchange saves its proposal identity before its first state read, which carries that stored identity, and the row keeps it after a reload', async t => {
    t.mock.method(Date, 'now', () => T0);
    const { sellerFlow } = await import('./helpers/stored-request-flows.mjs');
    const { s } = await sellerFlow(t, 'agreement', (_flow, flowState) => { flowState.exchange = realExchange; });
    const stored = s.p.get().state.protocol.agreementTransportIdentity;
    assert.deepEqual(Object.keys(stored).sort(), ['agreementHash', 'buyer', 'jobId', 'planHash', 'proposalHash', 'seller']);
    assert.equal(pathOf(s.fetches[0]), PATHS.state, 'the exchange first reads Agreement state');
    assert.deepEqual(JSON.parse(s.fetches[0].body).transportIdentity, stored, 'that read carries the exact stored identity, proposalHash included');
    assert.deepEqual(JSON.parse(s.fetches[1].body).transportIdentity, stored, 'so does the proposal publication');
    s.restart();
    assert.deepEqual(s.p.get().state.protocol.agreementTransportIdentity, stored, 'the reloaded row keeps it');
  });
  await t.test('an identity save that loses the purchase revision race publishes no proposal and reads no state', async t => {
    t.mock.method(Date, 'now', () => T0);
    const { sellerFlow } = await import('./helpers/stored-request-flows.mjs');
    const { s } = await sellerFlow(t, 'agreement', (flow, flowState) => {
      flowState.exchange = input => { flow.patch({ stage: 'agreement-signing' }); return realExchange(input); };
    });
    assert.equal(s.fetches.length, 0);
    assert.equal(s.p.get().state.protocol.agreementTransportIdentity, undefined);
  });
  await t.test('the same identity again writes nothing, and another identity for the purchase is refused before anything is sent', async t => {
    t.mock.method(Date, 'now', () => T0);
    const { sellerFlow } = await import('./helpers/stored-request-flows.mjs');
    const outcomes = [];
    let kept;
    const { s } = await sellerFlow(t, 'agreement', (flow, flowState) => {
      kept = keepIdentity(flow);
      flowState.exchange = async ({ retainTransportIdentity }) => {
        const before = flow.p.get().state.protocol.revision;
        await retainTransportIdentity({ ...kept });
        outcomes.push(flow.p.get().state.protocol.revision === before ? 'unchanged' : 'written');
        await assert.rejects(Promise.resolve().then(() => retainTransportIdentity({ ...kept, proposalHash: 'c'.repeat(64) })), code('agreement_identity_changed'));
        return { disposition: 'indeterminate', stage: 'proposal', reason: 'TEST-retained' };
      };
    });
    assert.deepEqual(outcomes, ['unchanged']);
    assert.deepEqual(s.p.get().state.protocol.agreementTransportIdentity, kept);
    assert.equal(s.fetches.length, 0);
  });
  await t.test('the explicit recheck reads the signed hint with the stored identity before clearing and sends one proof over its frozen scope', async t => {
    let hint = HINT;
    const { s, service, kept, held } = await withheldPayment(t, { state: (flow, init) => {
      const answer = flow.reply(init, 200, stateBody(hint));
      hint = { ...hint, operationId: 'TEST-changed-operation', hash: 'c'.repeat(64) };
      return answer;
    } });
    await service.recheck(s.p.get(), COORDINATES, { resumeSuspensionId: held.id });
    const [read, ...effects] = s.fetches;
    assert.deepEqual([pathOf(read), carriesProof(read)], [PATHS.state, false]);
    assert.deepEqual(JSON.parse(read.body).transportIdentity, kept, 'the state read carries the exact stored identity');
    assert.deepEqual([pathOf(effects[0]), carriesProof(effects[0])], [PATHS.payments, true]);
    assert.equal(sent(s).proofs, 1);
    assert.deepEqual(scopeOf(effects[0].headers[RESUME]), SCOPE, 'the proof signs the scope frozen from the hint that was read');
    const delegation = s.p.get().state.protocol.sessionDelegation.payload;
    const opened = await wire.verifyExplicitCreateResume(effects[0].headers[RESUME], { binding: s.w.binding, local: s.w.local, delegation, time: s.w.state.time, ledger: wire.createExplicitResumeLedger(), request: requestOf(effects[0]) });
    assert.equal(opened.requestHash, wire.wireRequestHash(requestOf(effects[0])));
    assert.equal(s.p.get().state.protocol.sellerSuspension, undefined, 'the suspension is cleared');
    await service.recheck(s.p.get(), COORDINATES);
    assert.equal(sent(s).proofs, 1, 'a later ordinary recheck sends no proof, and the changed hint changes nothing');
  });
  const noHint = code('explicit_resume_unavailable');
  const unavailable = causeCode => error => error.code === 'seller_unavailable' && error.causeCode === causeCode;
  const refusals = [
    ['a null hint', (s, init) => s.reply(init, 200, stateBody(null)), noHint],
    ['a missing hint', (s, init) => s.reply(init, 200, stateBody()), noHint],
    ['a hint for a changed proposalHash, which the seller answers with nothing', (s, init) => s.reply(init, 200, JSON.parse(init.body).transportIdentity.proposalHash === 'c'.repeat(64) ? stateBody(HINT) : stateBody(null)), noHint],
    ['a malformed hash', (s, init) => s.reply(init, 200, stateBody({ ...HINT, hash: 'E'.repeat(64) })), noHint],
    ['an empty operation id', (s, init) => s.reply(init, 200, stateBody({ ...HINT, operationId: '' })), noHint],
    ['an empty lane', (s, init) => s.reply(init, 200, stateBody({ ...HINT, lane: '' })), noHint],
    ['an extra hint member', (s, init) => s.reply(init, 200, stateBody({ ...HINT, nonce: 'TEST-extra' })), noHint],
    ['a list of hints', (s, init) => s.reply(init, 200, stateBody([HINT])), noHint],
    ['a hint for another route', (s, init) => s.reply(init, 200, stateBody({ ...HINT, path: PATHS.commitments })), noHint],
    ['a state read the seller cannot answer', (s, init) => s.reply(init, 503, { error: 'seller_effect_pending' }), unavailable('status-5xx')],
    ['an invalid response signature', stateWithChangedBody, unavailable('response-auth')],
    ['a response signed for another request', stateForAnotherRequest, unavailable('response-auth')],
  ];
  for (const [name, state, refusal] of refusals) {
    await t.test(`${name} refuses before clearing, keeps the suspension and sends no proof or effect, then and on an ordinary recheck`, async t => {
      const { s, service, held } = await withheldPayment(t, { state });
      await assert.rejects(service.recheck(s.p.get(), COORDINATES, { resumeSuspensionId: held.id }), refusal);
      assert.deepEqual(s.p.get().state.protocol.sellerSuspension, held);
      assert.deepEqual([sent(s).reads, sent(s).effects, sent(s).proofs], [1, 0, 0]);
      await service.recheck(s.p.get(), COORDINATES);
      assert.deepEqual([sent(s).effects, sent(s).proofs], [0, 0], 'an ordinary recheck still sends nothing');
    });
  }
  await t.test('a purchase without its own proposal identity refuses before any state read', async t => {
    const { s, service, held } = await withheldPayment(t, { identity: false });
    await assert.rejects(service.recheck(s.p.get(), COORDINATES, { resumeSuspensionId: held.id }), code('explicit_resume_unavailable'));
    assert.deepEqual(s.p.get().state.protocol.sellerSuspension, held);
    assert.equal(s.fetches.length, 0);
  });
  const changes = [
    ['a suspension replaced', s => suspend(s, PATHS.payments, WITHHELD, 'TEST-newer-suspension'), 'TEST-newer-suspension'],
    ['a purchase moved on', s => s.patch({}), 'TEST-suspension'],
  ];
  for (const [name, change, storedId] of changes) {
    await t.test(`${name} during the state read is not cleared by the compare-and-set, and nothing is sent`, async t => {
      const { s, service, held } = await withheldPayment(t, { state: (flow, init) => { change(flow); return flow.reply(init, 200, stateBody(HINT)); } });
      await service.recheck(s.p.get(), COORDINATES, { resumeSuspensionId: held.id });
      assert.equal(s.p.get().state.protocol.sellerSuspension?.id, storedId);
      assert.deepEqual([sent(s).reads, sent(s).effects, sent(s).proofs], [1, 0, 0]);
      await service.recheck(s.p.get(), COORDINATES);
      assert.deepEqual([sent(s).effects, sent(s).proofs], [0, 0], 'an ordinary recheck still sends nothing');
    });
  }
  await t.test('a call that ends between the clear and the resumed send keeps no scope: the next ordinary send carries no proof, the seller withholds it again, and a new explicit resume sends the proof once', async t => {
    let ended = false;
    const { s, service, held } = await withheldPayment(t, {
      effect: (flow, init) => (carriesProof(init) ? flow.reply(init) : flow.reply(init, 503, { error: 'seller_stopped', cause: WITHHELD })),
      configure: flowState => { flowState.payment.verifyAgreement = async () => { if (!ended) { ended = true; throw new Error('TEST-call-ended-after-clear'); } }; },
    });
    // The call ends at the step after the clear, before any request is made; how it reports that is not what this checks.
    await service.recheck(s.p.get(), COORDINATES, { resumeSuspensionId: held.id }).catch(() => {});
    assert.equal(s.p.get().state.protocol.sellerSuspension, undefined, 'the clear was committed');
    assert.deepEqual([sent(s).effects, sent(s).proofs], [0, 0], 'nothing was sent after the clear');
    const payments = () => s.fetches.filter(init => pathOf(init) === PATHS.payments).map(carriesProof);
    await service.recheck(s.p.get(), COORDINATES);
    assert.deepEqual(payments(), [false], 'the ordinary send carries no proof');
    const again = s.p.get().state.protocol.sellerSuspension;
    assert.equal(again?.cause, WITHHELD, 'the seller withholds it again and the purchase records that');
    await service.recheck(s.p.get(), COORDINATES, { resumeSuspensionId: again.id });
    assert.deepEqual(payments(), [false, true], 'the new explicit resume sends the proof once');
  });
  for (const cause of ['writes_stopped', 'profile_not_admitted', 'seller_stopped']) {
    await t.test(`a ${cause} suspension clears on its named resume and sends its first request without a proof or a hint read`, async t => {
      const { s, service, held } = await withheldPayment(t, { cause });
      await service.recheck(s.p.get(), COORDINATES, { resumeSuspensionId: held.id });
      assert.equal(s.p.get().state.protocol.sellerSuspension, undefined);
      assert.deepEqual([pathOf(s.fetches[0]), carriesProof(s.fetches[0])], [PATHS.payments, false]);
      assert.deepEqual([sent(s).reads, sent(s).proofs], [0, 0]);
    });
  }
});

test('later calls omit the resume proof; the explicit public resume alone signs the bound proof, which verifies once and only for its own request; the ordinary call stays a positive control', async t => {
  await t.test('a readback replay after the explicit call omits the proof', async t => {
    t.mock.method(Date, 'now', () => T0);
    const s = await storedWorld(t, { paid: true });
    let armed = true;
    const explicitResume = path => (armed && path === PATHS.proposals && !(armed = false) ? SCOPE : null);
    const respond = init => s.reply(init, 503, { error: 'seller_effect_pending' });
    await assert.rejects(s.client({ explicitResume, respond }).propose(bodyFor(PATHS.proposals)), error => error.answerClass === 'unknown');
    await assert.rejects(s.client({ explicitResume, respond, readbackReplay: true }).propose(bodyFor(PATHS.proposals)), error => error.answerClass === 'unknown');
    assert.deepEqual(s.fetches.map(carriesProof), [true, false], 'the explicit call carries the proof, the replay omits it');
  });
  await t.test('through the purchase service only the explicit recheck sends a proof, once; ordinary rechecks never do', async t => {
    const { s, service, held } = await withheldPayment(t);
    await service.recheck(s.p.get(), COORDINATES);
    assert.equal(s.fetches.length, 0, 'an ordinary recheck stays suspended and sends nothing');
    await service.recheck(s.p.get(), COORDINATES, { resumeSuspensionId: held.id });
    assert.equal(sent(s).proofs, 1, 'the explicit recheck sends one proof');
    await service.recheck(s.p.get(), COORDINATES);
    assert.equal(sent(s).proofs, 1, 'a later ordinary recheck sends none');
  });
  // Both calls wait inside the same verification step after the explicit one cleared the suspension, then finish one after the other.
  // Their requests differ by transaction hash, so each fetch is attributed to its own call.
  for (const order of ['ordinary call first', 'explicit call first']) {
    await t.test(`an ordinary recheck racing the explicit one neither takes nor clears its proof (${order})`, async t => {
      const hashes = { explicit: 'a'.repeat(64), ordinary: 'b'.repeat(64) };
      const coordinates = hash => ({ ...COORDINATES, reportedTxHash: hash });
      const parked = [];
      const waiting = until => new Promise(resolve => { const poll = () => (until() ? resolve() : setImmediate(poll)); poll(); });
      const { s, service, held } = await withheldPayment(t, { configure: flowState => {
        flowState.payment.verifyAgreement = () => (parked.length < 2 ? new Promise(release => parked.push(release)) : Promise.resolve());
      } });
      const explicit = service.recheck(s.p.get(), coordinates(hashes.explicit), { resumeSuspensionId: held.id });
      await waiting(() => parked.length === 1);
      const ordinary = service.recheck(s.p.get(), coordinates(hashes.ordinary));
      await waiting(() => parked.length === 2);
      const [first, second] = order === 'ordinary call first' ? [[1, ordinary], [0, explicit]] : [[0, explicit], [1, ordinary]];
      for (const [index, call] of [first, second]) { parked[index](); await call; }
      const carried = who => s.fetches.filter(init => init.body.includes(hashes[who]) && carriesProof(init)).length;
      assert.equal(carried('ordinary'), 0, 'the ordinary call sends none');
      // When the ordinary call finishes first it moves the purchase on, and the explicit call then sends nothing: its proof is not lent out.
      assert.equal(carried('explicit'), order === 'explicit call first' ? 1 : 0, 'only the explicit call can send its proof');
      assert.equal(sent(s).proofs, carried('explicit'), 'no other request carries a proof');
      await service.recheck(s.p.get(), coordinates(hashes.ordinary));
      assert.equal(sent(s).proofs, carried('explicit'), 'a later ordinary recheck finds no proof either');
    });
  }
  await t.test('through the real HTTPS connector, a signed withheld seller_stopped answer suspends the payment and the explicit recheck carries its scoped proof to the seller and the purchase continues', async t => {
    // The loopback seller's certificate is issued against the real clock, so it starts before the purchase clock is pinned.
    let flow, stopped = true;
    const seller = await startHttpsSeller(t, (_req, res, record) => {
      const { payload } = JSON.parse(Buffer.from(record.headers[wire.DACS_SELLER_HTTP_HEADER], 'base64url'));
      const [status, answer] = payload.path === PATHS.state ? [200, stateBody(HINT)] : stopped ? [503, { error: 'seller_stopped', cause: WITHHELD }] : [200, { status: 'complete' }];
      const text = JSON.stringify(answer);
      wire.signWireResponse(payload, status, text, { signer: flow.w.seller, binding: flow.w.binding, local: flow.w.local, purchaseProfile: flow.w.binding.profile, now: flow.w.state.time })
        .then(header => { res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), [wire.DACS_SELLER_HTTP_HEADER]: header }); res.end(text); }, () => res.destroy());
    });
    t.mock.method(Date, 'now', () => T0);
    const { sellerFlow } = await import('./helpers/stored-request-flows.mjs');
    // The real connector with the loopback rig's resolver and CA; only the purchase's port-less origin is pointed at the rig's port.
    const { s, service } = await sellerFlow(t, 'payment', (world, state) => {
      flow = world;
      keepIdentity(world);
      state.connector = { send: options => seller.connector.send({ ...options, origin: seller.origin }) };
    });
    const received = () => seller.seen.requests.map(record => [record.path, RESUME in record.headers]);
    const held = s.p.get().state.protocol.sellerSuspension;
    assert.equal(held?.cause, WITHHELD, 'the signed withheld seller_stopped answer is recorded with its cause');
    assert.deepEqual(received(), [[PATHS.payments, false]]);
    await service.recheck(s.p.get(), COORDINATES);
    assert.deepEqual(received(), [[PATHS.payments, false]], 'an ordinary recheck stays suspended and sends nothing');
    stopped = false;
    await service.recheck(s.p.get(), COORDINATES, { resumeSuspensionId: held.id });
    assert.deepEqual(received(), [[PATHS.payments, false], [PATHS.state, false], [PATHS.payments, true]], 'the explicit recheck reads the hint, then reaches the seller with the proof');
    const resumed = seller.seen.requests[2], { payload } = JSON.parse(Buffer.from(resumed.headers[wire.DACS_SELLER_HTTP_HEADER], 'base64url'));
    const scope = { binding: s.w.binding, local: s.w.local, delegation: s.p.get().state.protocol.sessionDelegation.payload, time: s.w.state.time, ledger: wire.createExplicitResumeLedger() };
    const opened = await wire.verifyExplicitCreateResume(resumed.headers[RESUME], { ...scope, request: payload });
    assert.equal(opened.requestHash, wire.wireRequestHash(payload), 'the seller can verify the proof against the request that carried it');
    assert.deepEqual({ operationId: opened.operationId, lane: opened.lane, hash: opened.hash }, SCOPE);
    const after = s.p.get().state.protocol;
    assert.equal(after.sellerSuspension, undefined, 'the suspension is cleared');
    assert.deepEqual([after.sellerRequests[PATHS.payments].attempts, after.sellerRequests[PATHS.payments].lastClass], [2, 'result'], 'the seller accepted the resumed payment');
    // The purchase moves on to the payment evidence readback, which this flow's source leaves pending.
    assert.equal(after.stage, 'native-payment-evidence-held');
  });
  await t.test('two explicit rechecks naming one withheld suspension send one scoped proof between them', async t => {
    const { s, service, held } = await withheldPayment(t);
    const row = s.p.get();
    await Promise.all([service.recheck(row, COORDINATES, { resumeSuspensionId: held.id }), service.recheck(row, COORDINATES, { resumeSuspensionId: held.id })]);
    assert.equal(sent(s).proofs, 1, 'one proof is sent');
  });
  await t.test('only the explicit call signs and sends a proof bound to its request; ordinary calls and automatic retries never carry one', async t => {
    const w = await buyerWorld(t), seen = [];
    const path = wire.DACS_SELLER_HTTP_PATHS.commitments, fetchImpl = async (_url, init) => { seen.push(init.headers); throw Error('TEST-response-lost'); };
    let armed = true;
    const explicitResume = requested => (armed && requested === path && !(armed = false) ? SCOPE : null);
    const client = clientOverFetch({ url: w.publicEndpoint, authentication: w.auth, explicitResume, fetchImpl });
    await assert.rejects(client.request(path, { jobId: w.payload.jobId }));
    await assert.rejects(client.request(path, { jobId: w.payload.jobId }));
    await assert.rejects(clientOverFetch({ url: w.publicEndpoint, authentication: w.auth, fetchImpl }).request(path, { jobId: w.payload.jobId }));
    assert.deepEqual(seen.map(headers => RESUME in headers), [true, false, false], 'only the one-shot first call carries a proof');
    const header = seen[0][RESUME];
    assert.ok(header.length <= wire.DACS_SELLER_HTTP_LIMITS.maxHeaderLength);
    assert.deepEqual(scopeOf(header), SCOPE, 'the proof signs the scope the taker gave');
    const signed = await w.auth.request(path, { jobId: w.payload.jobId }, JSON.stringify({ jobId: w.payload.jobId }));
    const scope = { binding: w.binding, local: w.local, delegation: w.delegation.payload, time: w.state.time, ledger: wire.createExplicitResumeLedger() };
    const own = await w.auth.resumeProof(signed, { scope: SCOPE });
    const opened = await wire.verifyExplicitCreateResume(own, { ...scope, request: signed.payload });
    assert.equal(opened.requestHash, wire.wireRequestHash(signed.payload));
    await assert.rejects(wire.verifyExplicitCreateResume(own, { ...scope, request: signed.payload }), code('explicit_resume_used'));
    await assert.rejects(wire.verifyExplicitCreateResume(header, { ...scope, request: signed.payload }), code('explicit_resume_mismatch'));
    await assert.rejects(w.auth.resumeProof({ payload: { ...signed.payload, path: wire.DACS_SELLER_HTTP_PATHS.state } }, { scope: SCOPE }));
    await assert.rejects(w.auth.resumeProof(signed), code('explicit_resume_invalid'), 'a proof without a scope is refused');
  });
});

test('a signed operation_suspended suspension requires the authenticated retained scope hint and first-attempt resume proof; missing or changed hints leave the suspension and send nothing, while bare seller_stopped resumes without a hint or proof', async t => {
  const SUSPENDED = 'operation_suspended';
  await t.test('the named resume reads the hint before clearing and sends one proof over its frozen scope', async t => {
    const { s, service, held } = await withheldPayment(t, { cause: SUSPENDED });
    await service.recheck(s.p.get(), COORDINATES, { resumeSuspensionId: held.id });
    const [read, effect, ...rest] = s.fetches;
    assert.deepEqual([pathOf(read), pathOf(effect), carriesProof(effect), rest.length], [PATHS.state, PATHS.payments, true, 0]);
    assert.deepEqual(scopeOf(effect.headers[RESUME]), SCOPE);
    assert.equal(s.p.get().state.protocol.sellerSuspension, undefined);
  });
  for (const [name, hint] of [['no hint', null], ['a hint for another route', { ...HINT, path: PATHS.commitments }], ['a malformed hint hash', { ...HINT, hash: 'E'.repeat(64) }]]) {
    await t.test(`${name} refuses before clearing, keeps the suspension and sends no effect or proof`, async t => {
      const { s, service, held } = await withheldPayment(t, { cause: SUSPENDED, state: (flow, init) => flow.reply(init, 200, stateBody(hint)) });
      await assert.rejects(service.recheck(s.p.get(), COORDINATES, { resumeSuspensionId: held.id }), code('explicit_resume_unavailable'));
      assert.deepEqual(s.p.get().state.protocol.sellerSuspension, held);
      assert.deepEqual([sent(s).reads, sent(s).effects, sent(s).proofs], [1, 0, 0]);
      await service.recheck(s.p.get(), COORDINATES);
      assert.deepEqual([sent(s).effects, sent(s).proofs], [0, 0], 'an ordinary recheck still sends nothing');
    });
  }
  await t.test('a bare seller_stopped resumes with no hint read or proof; when the seller then signs operation_suspended the purchase keeps that cause and the next named resume needs the hint and proof', async t => {
    const { s, service, held } = await withheldPayment(t, { cause: 'seller_stopped',
      effect: (flow, init) => (carriesProof(init) ? flow.reply(init) : flow.reply(init, 503, { error: 'seller_stopped', cause: SUSPENDED })) });
    await service.recheck(s.p.get(), COORDINATES, { resumeSuspensionId: held.id }).catch(() => {});
    assert.deepEqual([sent(s).reads, sent(s).effects, sent(s).proofs], [0, 1, 0], 'one ordinary attempt, with no hint read and no proof');
    const again = s.p.get().state.protocol.sellerSuspension;
    assert.equal(again?.cause, SUSPENDED, 'the narrower signed cause is stored');
    await service.recheck(s.p.get(), COORDINATES, { resumeSuspensionId: again.id });
    assert.deepEqual([sent(s).reads, sent(s).effects, sent(s).proofs], [1, 2, 1], 'the next named resume reads the hint and sends one proof');
    assert.equal(s.p.get().state.protocol.sellerSuspension, undefined);
  });
});
