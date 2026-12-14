// Retained purchase work while the seller drains: a request on the context, proposals, commitments or commitments/signature
// route signed under a `ready: false` discovery proof carries the wire's continuation capability only when the purchase's
// durable records grant it: a retry of a request that may have reached the seller (its dispatch history), or the next stage
// after a verified previous stage. The tests drive the real protocol service, seller client, request records, wire signer and
// verifier, and the SDK coordinator; the seller answers are signed with the wire's response signer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_HEADER, DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';
import { PATHS, bodyFor, nonce, storedWorld } from './helpers/stored-request-fixture.mjs';
import { T0 } from './helpers/wire-client-fixture.mjs';
import { presentReadBack } from './helpers/dem-delivery-readback-stub.mjs';
import { demContext, LOST_ANSWER, payloadOf, realProposal, refusal, retainedWorld, saveDemContext } from './helpers/retained-continuation-world.mjs';

const { MAX_DISPATCH_ATTEMPTS, MAX_DISPATCH_ROWS, readSellerWireDispatch } = await import('../src/dacs/seller-wire-dispatch-history.mjs');
const { createDemDeliveryContext, createDemDeliveryContextRouteCaller, demDeliveryContextReadBackSupplied, readBackDemDeliveryContext } = await import('../src/dacs/dem-delivery-context-consumer.mjs');
const { AGREEMENT_CONTEXT_SOURCE } = await import('../src/dacs/agreement-context-consumer.mjs');
const { obtainEndpointProof } = await import('../src/dacs/endpoint-proof.mjs');
const { createListingEligibilityReader } = await import('../src/dacs/listing-eligibility-reader.mjs');
const { admitTp1Authority } = await import('../src/wallet/node-wallet-session.mjs');

const STARTED = 'dispatch-started', UNKNOWN = 'dispatch-unknown', ACKNOWLEDGED = 'dispatch-acknowledged', WITHHELD = 'dispatch-withheld';
const MODES = [{ name: 'default', commitOnSignature: false }, { name: 'commit-on-signature', commitOnSignature: true }];
const settled = (promise) => promise.then(() => 'sent', (error) => error);
const states = (log) => log.rows.map((row) => row.state);
// The stored request rows and dispatch logs, which a refusal before signing leaves byte for byte unchanged.
const storedRows = (world) => JSON.stringify({ requests: world.row().state.protocol.sellerRequests ?? null, history: world.row().state.protocol.sellerDispatchHistory ?? null });

// Runs `drive` in a submitted (or, with `recheck`, rechecked) exchange and returns its seller request's outcome.
// A refusal the flow's own outcome save meets afterwards (a purchase cancelled meanwhile) does not replace the request's.
async function attempt(world, drive, { recheck = false } = {}) {
  let outcome;
  await world[recheck ? 'recheck' : 'submit'](async (seller) => { outcome = await settled(drive(seller)); }).catch((error) => { outcome ??= error; });
  return outcome;
}
const send = (path, body = bodyFor(path)) => (seller) => seller.request(path, body);
// The body of the last request the seller received on `path`.
const sentBody = (world, path) => JSON.parse(world.s.fetches.findLast((init) => payloadOf(init).path === path).body);

// Runs the real coordinator once under a ready proof: the seller accepts the proposal and contributes, the gate saves the
// verified result, and the anchor's wallet bridge leaves the outcome unknown.
async function savedResult(world) {
  const proposal = await realProposal(world);
  world.coordinate();
  await world.submit();
  assert.ok(world.row().state.protocol.proposalResult, 'the verified proposal result is saved');
  return proposal;
}

// A first request on `path` sent under a ready proof whose answer is lost; the world is then restarted under a not-ready proof.
async function lostThenDrained(t, path, options) {
  const world = await retainedWorld(t, options);
  world.answer[path] = LOST_ANSWER;
  let first;
  await world.submit(async (seller) => { first = await settled(seller.request(path, bodyFor(path))); });
  delete world.answer[path];
  world.restart();
  world.drain();
  return { world, first, sent: world.s.fetches.at(-1).body };
}

test('a context request first sent under a ready proof whose answer is lost is retried after a restart under a not-ready proof through the recorded history, while a new purchase is refused before signing', async (t) => {
  const { world, first, sent } = await lostThenDrained(t, PATHS.context);
  assert.equal(first.answerClass, 'unknown');
  const record = world.s.record(PATHS.context);
  assert.deepEqual({ attempts: record.attempts, lastClass: record.lastClass }, { attempts: 1, lastClass: 'unknown' });
  assert.deepEqual({ registered: world.log(PATHS.context).registered, states: states(world.log(PATHS.context)) }, { registered: 1, states: [STARTED, UNKNOWN] });
  assert.deepEqual(world.kinds, [null], 'the ready send carried no capability');
  const before = world.counts();
  await world.recheck(async (seller) => { await seller.request(PATHS.context, bodyFor(PATHS.context)); });
  assert.deepEqual(world.counts(), { keyCalls: before.keyCalls + 1, posts: before.posts + 1 });
  assert.equal(world.kinds.at(-1), 'retry');
  assert.equal(world.s.fetches.at(-1).body, sent, 'the stored bytes are sent again');
  assert.deepEqual({ registered: world.log(PATHS.context).registered, states: states(world.log(PATHS.context)) }, { registered: 2, states: [STARTED, UNKNOWN, STARTED, ACKNOWLEDGED] });
  // A purchase with no stored request gets no capability: the wire refuses it before any signature.
  const fresh = await retainedWorld(t);
  fresh.drain();
  let outcome;
  await fresh.submit(async (seller) => { outcome = await settled(seller.request(PATHS.context, bodyFor(PATHS.context))); });
  assert.ok(refusal('seller_not_ready')(outcome), String(outcome));
  assert.deepEqual(fresh.counts(), { keyCalls: 0, posts: 0 });
});

test('a lost commitment answer with possible dispatch is retried with the stored bytes and a retry capability', async (t) => {
  const { world, first, sent } = await lostThenDrained(t, PATHS.commitments);
  assert.equal(first.answerClass, 'unknown');
  const before = world.counts();
  assert.equal(await attempt(world, send(PATHS.commitments), { recheck: true }), 'sent');
  assert.deepEqual(world.counts(), { keyCalls: before.keyCalls + 1, posts: before.posts + 1 });
  assert.equal(world.kinds.at(-1), 'retry');
  assert.equal(world.s.fetches.at(-1).body, sent);
});

test('proposals after verified context and commitments after a verified saved result use next-stage capabilities in both commitment modes', async (t) => {
  for (const mode of MODES) {
    const context = demContext();
    const world = await retainedWorld(t, { commitOnSignature: mode.commitOnSignature, configPatch: { demDeliveryContext: context } });
    await savedResult(world);
    saveDemContext(world, context);
    world.restart();
    world.drain();
    // The stored proposal is the next stage of the verified context.
    assert.equal(await attempt(world, send(PATHS.proposals, sentBody(world, PATHS.proposals))), 'sent', mode.name);
    assert.equal(world.kinds.at(-1), 'next-stage', mode.name);
    // The mode's commitment request is the next stage of the saved result: the one the anchor fired, or a first commitment.
    const commitment = mode.commitOnSignature ? send(PATHS.commitmentSignature, sentBody(world, PATHS.commitmentSignature)) : send(PATHS.commitments);
    assert.equal(await attempt(world, commitment), 'sent', mode.name);
    assert.equal(world.kinds.at(-1), 'next-stage', mode.name);
  }
});

test('caller claims, job names, absent results and changed bytes grant no capability or stored change before signing', async (t) => {
  const world = await retainedWorld(t);
  world.drain();
  const cases = [
    ['a caller continuation claim', send(PATHS.proposals, { ...bodyFor(PATHS.proposals), continuation: 'retry' }), 'seller_not_ready'],
    ['another job named in the body', send(PATHS.commitments, { ...bodyFor(PATHS.commitments), jobId: 'TEST-another-job' }), 'peer_job_mismatch'],
    ['no saved proposal result', send(PATHS.commitments), 'seller_not_ready'],
    ['no verified context', send(PATHS.proposals), 'seller_not_ready'],
  ];
  for (const [name, drive, code] of cases) {
    const rows = storedRows(world), counts = world.counts();
    const outcome = await attempt(world, (seller) => drive(seller));
    assert.ok(refusal(code)(outcome), `${name}: ${outcome}`);
    assert.deepEqual({ rows: storedRows(world), counts: world.counts() }, { rows, counts }, name);
  }
  // A stored request that may have reached the seller is retried only with its own bytes.
  const lost = await lostThenDrained(t, PATHS.context);
  const rows = storedRows(lost.world), counts = lost.world.counts();
  const changed = { ...bodyFor(PATHS.context), scope: { ...bodyFor(PATHS.context).scope, generatedAt: 1 } };
  assert.ok(refusal('stored_request_mismatch')(await attempt(lost.world, send(PATHS.context, changed), { recheck: true })));
  assert.deepEqual({ rows: storedRows(lost.world), counts: lost.world.counts() }, { rows, counts });
});

test('a signed not-ready refusal for an actual continued request stays unknown and is retried with the stored bytes', async (t) => {
  const { world, sent } = await lostThenDrained(t, PATHS.context);
  world.answer[PATHS.context] = (_body, signed) => signed(503, { error: 'seller_not_ready' });
  const refused = await attempt(world, send(PATHS.context), { recheck: true });
  assert.equal(world.kinds.at(-1), 'retry');
  assert.equal(refused.answerClass, 'unknown', 'a request that carried a capability is never not started');
  assert.equal(world.s.record(PATHS.context).lastClass, 'unknown');
  delete world.answer[PATHS.context];
  assert.equal(await attempt(world, send(PATHS.context), { recheck: true }), 'sent');
  assert.equal(world.kinds.at(-1), 'retry');
  assert.deepEqual(world.s.fetches.slice(-2).map((init) => init.body), [sent, sent]);
});

test('a restart mints a capability again from durable records and revalidates a saved result before using it', async (t) => {
  const world = await retainedWorld(t);
  const { contribution } = await savedResult(world);
  world.restart();
  world.drain();
  assert.equal(await attempt(world, send(PATHS.commitments)), 'sent');
  assert.equal(world.kinds.at(-1), 'next-stage', 'minted from the saved result after the restart');
  // A saved result whose seller signature no longer verifies grants nothing, though its hashes still match.
  const saved = world.row().state.protocol.proposalResult;
  const forged = { ...contribution, signature: { ...contribution.signature, value: 'A'.repeat(86) } };
  world.s.patch({ proposalResult: { ...saved, sellerContribution: forged, answerBodyHash: sha256Hex(JSON.stringify({ contribution: forged, disposition: 'complete' })) } });
  world.restart();
  world.drain();
  const counts = world.counts();
  assert.ok(refusal('seller_not_ready')(await attempt(world, send(PATHS.commitmentSignature))));
  assert.deepEqual(world.counts(), counts);
});

test('attempt counts, unsigned text and withheld-only history grant no retry while an earlier possible pass survives a later withheld pass', async (t) => {
  const { world, sent } = await lostThenDrained(t, PATHS.context);
  const { bodyHash, attemptId } = world.s.record(PATHS.context);
  const row = (seq, pass, state) => ({ seq, passId: `${attemptId}#${pass}`, attemptId, state });
  const log = (rows, registered = 1) => ({ bodyHash, registered, nextSeq: rows.length, rows });
  const record = world.s.record(PATHS.context);
  const refusedLogs = [
    ['withheld only', log([row(0, 0, STARTED), row(1, 0, WITHHELD)]), {}],
    ['unsigned stored text', log([]), {}],
    ['attempt counts', log([]), { attempts: 5 }],
    ['a test-injected signed-held row', log([row(0, 0, 'signed-held')]), {}],
  ];
  for (const [name, history, counts] of refusedLogs) {
    world.s.patch({ sellerDispatchHistory: { [PATHS.context]: history }, sellerRequests: { [PATHS.context]: { ...record, ...counts } } });
    const before = world.counts();
    const outcome = await attempt(world, send(PATHS.context), { recheck: true });
    assert.ok(['seller_not_ready', 'seller_dispatch_history_unavailable'].some((code) => refusal(code)(outcome)), `${name}: ${outcome}`);
    assert.deepEqual(world.counts(), before, name);
  }
  world.s.patch({ sellerDispatchHistory: { [PATHS.context]: log([row(0, 0, STARTED), row(1, 0, UNKNOWN), row(2, 1, STARTED), row(3, 1, WITHHELD)], 2) }, sellerRequests: { [PATHS.context]: record } });
  assert.equal(await attempt(world, send(PATHS.context), { recheck: true }), 'sent');
  assert.equal(world.kinds.at(-1), 'retry');
  assert.equal(world.s.fetches.at(-1).body, sent);
});

// ------------------------------------------------------------------------------------------- the proposal result and the anchor

// The coordinator input changes of a process that stops at the anchor's first effect, after the gate let it through.
const stopsAtAnchor = (input) => ({ anchorAdapter: { reconcileAgreementAnchor: input.anchorAdapter.reconcileAgreementAnchor, verifyAnchorReceipt: input.anchorAdapter.verifyAnchorReceipt,
  anchorAgreement: async () => { throw new Error('TEST the process stopped at the anchor'); } } });
const signaturePosts = (world) => world.s.fetches.filter((init) => payloadOf(init).path === PATHS.commitmentSignature).length;
// What the anchor started: the retained wallet intent, the wallet bridge's anchor calls and commitments/signature requests.
const anchorEffects = (world) => ({ walletAnchor: Boolean(world.row().state.protocol.walletAnchor), bridgeAnchors: world.anchors.length, signaturePosts: signaturePosts(world) });
const NO_ANCHOR = { walletAnchor: false, bridgeAnchors: 0, signaturePosts: 0 };
// One write of another flow's request record: the row's revision moves and its progress does not.
function requestRecordWrite(s) {
  const row = s.p.get(), protocol = row.state.protocol;
  s.p.ops.transition(row.id, row.status, row.status, { state: { protocol: { ...protocol, revision: protocol.revision + 1, progressGeneration: protocol.progressGeneration ?? protocol.revision } }, event: 'test_request_record', data: {} });
}

test('a restart after the proposal result is saved reaches the real anchor in both commitment modes and an anchor alone grants no signature-stage capability', async (t) => {
  for (const mode of MODES) {
    const world = await retainedWorld(t, { commitOnSignature: mode.commitOnSignature });
    await realProposal(world);
    world.coordinate(stopsAtAnchor);
    await world.submit().catch(() => {});
    assert.ok(world.row().state.protocol.proposalResult, mode.name);
    assert.deepEqual(anchorEffects(world), NO_ANCHOR, mode.name);
    world.restart();
    world.coordinate();
    await world.submit();
    assert.deepEqual(anchorEffects(world), { walletAnchor: true, bridgeAnchors: 1, signaturePosts: mode.commitOnSignature ? 1 : 0 }, mode.name);
  }
  // The route flow's purchase holds an anchored Agreement and no saved proposal result.
  const anchored = await retainedWorld(t);
  assert.ok(anchored.row().state.protocol.agreement);
  anchored.drain();
  assert.ok(refusal('seller_not_ready')(await attempt(anchored, send(PATHS.commitmentSignature))));
  assert.deepEqual(anchored.counts(), { keyCalls: 0, posts: 0 });
});

test('a failed proposal result save starts no wallet intent or commitment request in either mode', async (t) => {
  for (const mode of MODES) {
    const world = await retainedWorld(t, { commitOnSignature: mode.commitOnSignature });
    const { held } = await realProposal(world);
    // Another request record is written while each read of the seller's contribution is answered, so every compare-and-set
    // save of the flow's proposal result names a revision that is no longer the stored one.
    const read = world.answer[PATHS.state];
    let races = 0;
    world.answer[PATHS.state] = (body, signed) => { if (held.proposal) { races++; requestRecordWrite(world.s); } return read(body, signed); };
    world.coordinate();
    await world.submit();
    assert.ok(races > 0, mode.name);
    assert.equal(world.row().state.protocol.proposalResult, undefined, mode.name);
    assert.deepEqual(anchorEffects(world), NO_ANCHOR, mode.name);
    assert.equal(world.row().status, 'agreement_pending', mode.name);
  }
});

test('a saved proposal result that fails revalidation after restart grants no capability or wallet intent', async (t) => {
  const world = await retainedWorld(t);
  const { contribution, held } = await realProposal(world);
  world.coordinate(stopsAtAnchor);
  await world.submit().catch(() => {});
  const saved = world.row().state.protocol.proposalResult;
  // The hashes still match the stored proposal and the saved contribution, but the seller's signature does not verify.
  const forged = { ...contribution, signature: { ...contribution.signature, value: 'A'.repeat(86) } };
  const invalid = { ...saved, sellerContribution: forged, answerBodyHash: sha256Hex(JSON.stringify({ contribution: forged, disposition: 'complete' })) };
  world.s.patch({ proposalResult: invalid });
  world.restart();
  world.drain();
  const counts = world.counts();
  assert.ok(refusal('seller_not_ready')(await attempt(world, send(PATHS.commitments))));
  assert.deepEqual(world.counts(), counts, 'no capability: nothing signed or sent');
  world.s.w.state.discoveryReady = true;
  world.restart();
  world.coordinate();
  await world.submit();
  assert.deepEqual(anchorEffects(world), NO_ANCHOR, 'the invalid result is never used');
  assert.deepEqual(world.row().state.protocol.proposalResult, invalid, 'and never cleared');
  // A seller that holds the proposal no more is asked again: its verified complete answer replaces the invalid result by naming it.
  held.proposal = null;
  world.restart();
  world.coordinate();
  await world.submit();
  assert.deepEqual(world.row().state.protocol.proposalResult.sellerContribution, contribution);
  assert.deepEqual(anchorEffects(world), { walletAnchor: true, bridgeAnchors: 1, signaturePosts: 0 });
});

test('a lost complete proposal answer with no saved result stays pending with no wallet intent or commitment', async (t) => {
  for (const mode of MODES) {
    const world = await retainedWorld(t, { commitOnSignature: mode.commitOnSignature });
    const { held } = await realProposal(world);
    const accept = world.answer[PATHS.proposals];
    world.answer[PATHS.proposals] = (body) => { accept(body); return LOST_ANSWER(); };
    world.coordinate();
    await world.submit();
    assert.ok(held.proposal, 'the seller accepted the proposal');
    world.restart();
    world.coordinate();
    await world.submit();
    const p = world.row().state.protocol;
    assert.deepEqual({ status: world.row().status, proposalResult: p.proposalResult, effects: anchorEffects(world) }, { status: 'agreement_pending', proposalResult: undefined, effects: NO_ANCHOR }, mode.name);
  }
});

// A delegated purchase's proposal command saved the seller's complete answer in an earlier exchange, but that exchange saved no
// proposal result. A later exchange finds the seller's proposal and contribution through its state read and publishes nothing,
// so it captured no complete answer of its own: the earlier exchange's answer must not stand for one. The gate keeps its three
// approved members and the purchase stays pending with no wallet intent or commitment.
test('a complete proposal answer an earlier delegated exchange saved does not anchor an exchange that captured none', async (t) => {
  for (const mode of MODES) {
    const world = await retainedWorld(t, { commitOnSignature: mode.commitOnSignature });
    const { held, contribution } = await realProposal(world);
    const accept = world.answer[PATHS.proposals];
    world.answer[PATHS.proposals] = (body) => { accept(body); return LOST_ANSWER(); };
    world.coordinate();
    await world.submit();
    assert.ok(held.proposal, `${mode.name}: the seller accepted the proposal`);
    world.restart();
    // The earlier delegated exchange's durable records: the session, its answered proposals handoff and the stored command.
    const stored = world.row().state.protocol, requestId = 'TEST-proposal-command', key = `session:${requestId}`;
    // The session request record is keyed `session:<requestId>`; the handoff entry is keyed by the request ID itself.
    const text = JSON.stringify({ requestId, route: PATHS.proposals }), bytes = Buffer.from(text);
    const scope = { jobId: world.row().terms.protocol.jobId, buyer: 'TEST-session-buyer', seller: 'TEST-session-seller' };
    const requests = { ...(stored.sellerRequests ?? {}) };
    delete requests[PATHS.proposals];
    world.s.patch({
      sessionBegin: { scope },
      sellerRequests: { ...requests, [key]: { path: DACS_SELLER_SESSION_PATHS.commands, bodyB64: bytes.toString('base64url'), bodyHash: sha256Hex(bytes),
        attemptId: 'TEST-attempt', attempts: 1, clearAttempts: 0 } },
      delegatedCommandHandoffs: { [requestId]: { route: PATHS.proposals, ...scope, revision: 1, stage: 'answered',
        answer: { request: {}, result: { answer: { disposition: 'complete', contribution } } } } },
    });
    let gate;
    world.coordinate((input) => { gate = input.proposalResultGate; return {}; });
    await world.submit();
    const p = world.row().state.protocol;
    assert.deepEqual({ status: world.row().status, proposalResult: p.proposalResult, effects: anchorEffects(world) }, { status: 'agreement_pending', proposalResult: undefined, effects: NO_ANCHOR }, mode.name);
    assert.deepEqual(Object.keys(gate).sort(), ['revalidate', 'save', 'verify'], `${mode.name}: the approved gate members`);
  }
});

// -------------------------------------------------------------------------------------------------- the signing pass and its fence

// Runs `action` once inside the final authority read of the signing pass that follows the `n`-th Listing read from now: the
// wire's last await before the key call.
function duringFinalAuthorityRead(world, action, n = 2) {
  const verifier = world.s.p.factory.listingVerifier, verify = verifier.verify.bind(verifier);
  let seen = 0, armed = false;
  verifier.verify = async (query) => { const answer = await verify(query); if (++seen === n) armed = true; return answer; };
  world.s.w.state.gate = async (scope) => { if (armed && scope.participants.length === 2) { armed = false; await action(); } };
}

test('cancellation, expiry or suspension between preview and signing calls no signer and changes no stored request', async (t) => {
  const changes = {
    cancellation: (s) => s.patch({}, 'cancelled'),
    expiry: (s) => s.p.db.prepare('UPDATE operations SET expires_at = ? WHERE id = ?').run(new Date(s.w.state.time).toISOString(), s.p.op.id),
    suspension: (s) => s.patch({ sellerSuspension: { id: 'TEST-suspension', cause: 'writes_stopped', path: PATHS.context, at: new Date(0).toISOString() } }),
  };
  for (const [name, change] of Object.entries(changes)) {
    const { world } = await lostThenDrained(t, PATHS.context);
    const record = world.s.record(PATHS.context), log = world.log(PATHS.context), counts = world.counts();
    duringFinalAuthorityRead(world, () => change(world.s));
    const outcome = await attempt(world, send(PATHS.context), { recheck: true });
    assert.ok(outcome instanceof Error, name);
    assert.deepEqual({ counts: world.counts(), record: world.s.record(PATHS.context), log: world.log(PATHS.context) }, { counts, record, log }, name);
  }
});

test('of two unfinished sends on one route only the first reservation is a new purchase, and the other caller\'s re-signed pass registers its own attempt and sends the stored bytes', async (t) => {
  for (const path of [PATHS.context, PATHS.proposals, PATHS.commitments, PATHS.commitmentSignature]) {
    for (const reordered of [false, true]) await t.test(`${path}: ${reordered ? 'reordered' : 'identical'} bytes`, async (t) => {
      const s = await storedWorld(t, { accepted: false, paid: true }), operation = s.p.get();
      const session = await obtainEndpointProof({
        listing: { seller: operation.terms.seller.claim, publicEndpoint: operation.state.protocol.listing.seller.publicEndpoint, listingPin: operation.terms.listing },
        binding: s.w.binding, local: s.w.local, now: () => s.w.state.time,
        readListingEligibility: createListingEligibilityReader({ verifier: s.p.factory.listingVerifier, service: { kind: 'fixed-text' } }),
      });
      const auth = s.w.createSellerWireAuthentication({ ...s.w.options, job: { ...s.w.job, listingPin: operation.terms.listing }, proofForRoute: async () => ({ endpointProof: session.proof, session }) });
      const passes = [], reservations = [], previews = [], bothSigned = Promise.withResolvers();
      let winner;
      const authentication = { ...auth, async request(...args) {
        const signed = await auth.request(...args);
        const pass = passes.push({ text: args[2], signed });
        // Both initial signatures precede the first reservation. Then the losing pass waits for the winner's POST.
        if (pass === 1) await bothSigned.promise;
        if (pass === 2) { bothSigned.resolve(); await winner; }
        return signed;
      } };
      const client = () => {
        // Independent readback callers can resend a retained route whose first request is unresolved.
        const requestRecords = s.records({ get: () => s.p.get(), set() {} }, undefined, undefined, true);
        const { preview, reserve } = requestRecords;
        requestRecords.preview = (...args) => { const seen = preview(...args); previews.push(seen); return seen; };
        requestRecords.reserve = (...args) => {
          assert.ok(passes.length >= 2, 'both callers signed before either reserved');
          const reserved = reserve(...args); reservations.push(reserved); return reserved;
        };
        return s.client({ requestRecords, authentication });
      };
      const body = bodyFor(path), candidate = reordered ? Object.fromEntries(Object.entries(body).reverse()) : structuredClone(body);
      const text = JSON.stringify(body), candidateText = JSON.stringify(candidate);
      assert.equal(candidateText === text, !reordered);
      winner = client().request(path, body);
      await Promise.all([winner, client().request(path, candidate)]);
      assert.equal(previews.length, 2);
      assert.equal(previews[0].revision, previews[1].revision, 'both callers previewed the same purchase revision');
      assert.deepEqual(passes.map(pass => pass.text), [text, candidateText, text], 'the loser signs again over the winner bytes');
      assert.equal(s.w.state.signs.length, 3, 'all three passes reach the real key signer');
      const [won, lost, adopted] = reservations;
      assert.equal(reservations.length, 3);
      assert.equal(lost.conflict, true);
      assert.equal(lost.winner.text, won.text);
      assert.deepEqual([won.newPurchase, adopted.newPurchase], [path === PATHS.context, false]);
      assert.deepEqual([won.registered, adopted.registered, adopted.text], [true, true, text]);
      assert.notEqual(adopted.attemptId, won.attemptId);
      const record = s.record(path), log = s.p.get().state.protocol.sellerDispatchHistory[path];
      assert.equal(log.registered, 2);
      assert.equal(record.attemptId, adopted.attemptId);
      assert.equal(record.attempts, 2);
      assert.equal(Buffer.from(record.bodyB64, 'base64url').toString(), text);
      assert.equal(log.bodyHash, sha256Hex(text));
      assert.deepEqual(s.fetches.map(init => init.body), [text, text]);
      for (const init of s.fetches) assert.equal(nonce(init).bodyHash, sha256Hex(init.body));
      assert.deepEqual(s.fetches.map(init => init.headers[DACS_SELLER_HTTP_HEADER]), [passes[0].signed.header, passes[2].signed.header], 'the loser sends its second signature');
      assert.equal(new Set(passes.map(pass => pass.signed.header)).size, 3);
    });
  }
});

test('a re-hold or host stop after the signer is called and before reservation sends no bytes, records the suspension and leaves attempt counts unchanged', async (t) => {
  const stop = { on: false };
  const world = await retainedWorld(t, { factoryOptions: { stopped: () => stop.on } });
  const signs = world.s.w.state.signs;
  signs.push = (...entries) => { stop.on = true; return Array.prototype.push.apply(signs, entries); };
  const outcome = await attempt(world, send(PATHS.proposals));
  assert.ok(refusal('writes_stopped')(outcome), String(outcome));
  assert.deepEqual({ keyCalls: world.counts().keyCalls, posts: world.counts().posts }, { keyCalls: 1, posts: 0 });
  assert.equal(world.row().state.protocol.sellerSuspension?.cause, 'writes_stopped');
  assert.equal(world.s.record(PATHS.proposals), undefined, 'no attempt was counted');
});

test('the connector records the exact route and body before the first byte, keeps possible dispatch across restart and sends no bytes after a failed start write', async (t) => {
  const world = await retainedWorld(t);
  let atFirstByte;
  world.answer[PATHS.context] = () => { const log = world.log(PATHS.context); atFirstByte = { states: states(log), bodyHash: log.bodyHash, sent: sha256Hex(world.s.fetches.at(-1).body) }; return LOST_ANSWER(); };
  await attempt(world, send(PATHS.context));
  assert.deepEqual(atFirstByte.states, [STARTED]);
  assert.equal(atFirstByte.bodyHash, atFirstByte.sent, 'the log names the exact body that was sent');
  world.restart();
  const operation = world.row();
  assert.equal(readSellerWireDispatch({ operation, path: PATHS.context, storedRequest: operation.state.protocol.sellerRequests[PATHS.context] }).classification.status, 'earlier-possible');
  // A progress write right before the start row makes that write stale: the request is refused before its first byte.
  const posts = world.counts().posts, rows = world.log(PATHS.commitments)?.rows ?? [];
  const outcome = await attempt(world, (seller) => seller.request(PATHS.commitments, bodyFor(PATHS.commitments), { beforeTransmit: () => world.s.patch({}) }));
  // The attempt's own not-sent write meets the same newer row, and that refusal is what the caller sees.
  assert.ok(refusal('protocol_check_stale')(outcome), String(outcome));
  assert.equal(world.counts().posts, posts);
  assert.deepEqual(world.log(PATHS.commitments).rows, rows, 'no start row was written');
});

// ---------------------------------------------------------------------------------------- the DEM delivery and operator contexts

// A world with DEM delivery context `context`, saved as the plan's context and drained before any request.
async function drainedWithContext(t, context, options = {}) {
  const world = await retainedWorld(t, { ...options, configPatch: { demDeliveryContext: context } });
  saveDemContext(world, context);
  world.drain();
  return world;
}

test('a changed or missing DEM delivery readback refuses a proposals capability before any signer call', async (t) => {
  const answer = { disposition: 'present' };
  const world = await drainedWithContext(t, demContext(() => answer));
  answer.disposition = 'absent';
  assert.ok(refusal('retained_context_unverified')(await attempt(world, send(PATHS.proposals))), 'a readback that no longer answers present');
  answer.disposition = 'present';
  const saved = world.row().state.protocol.agreementContext;
  world.s.patch({ agreementContext: { ...saved, authority: 'TEST-another-context' } });
  assert.ok(refusal('retained_context_unverified')(await attempt(world, send(PATHS.proposals))), 'a saved context another capability gave');
  assert.deepEqual(world.counts(), { keyCalls: 0, posts: 0 });
  world.s.patch({ agreementContext: saved });
  assert.equal(await attempt(world, send(PATHS.proposals)), 'sent', 'the same purchase with its context read back');
  assert.equal(world.kinds.at(-1), 'next-stage');
});

test('createProtocolPurchases refuses a DEM delivery context that has no readback, whether its authority is a token or a TEST label', async (t) => {
  const world = await retainedWorld(t), { w } = world.s;
  const token = await admitTp1Authority({ binding: w.binding, currentLocal: w.admission.currentLocal });
  for (const authority of [token, 'TEST-hookless-context']) {
    const hookless = createDemDeliveryContext({ authority, binding: w.binding, resolveBuyer: async () => null, resolveSeller: async () => null });
    assert.throws(() => world.flow.rebuild({ demDeliveryContext: hookless }), { name: 'TypeError', message: 'demDeliveryContext requires readBack' }, typeof authority);
    const hooked = createDemDeliveryContext({ authority, binding: w.binding, resolveBuyer: async () => null, resolveSeller: async () => null, readBack: presentReadBack });
    assert.doesNotThrow(() => world.flow.rebuild({ demDeliveryContext: hooked }), typeof authority);
  }
});

test('a route-caller DEM delivery context constructs with its own readback, answers indeterminate, gets no next-stage capability and makes no signer call under a not-ready proof', async (t) => {
  const routeCaller = createDemDeliveryContextRouteCaller({ authority: 'TEST-route-context' });
  assert.equal(demDeliveryContextReadBackSupplied(routeCaller), true);
  assert.deepEqual(await readBackDemDeliveryContext(routeCaller, { jobId: 'TEST-job', buyer: 'TEST-buyer' }), { disposition: 'indeterminate', reason: 'DEM delivery context has no readback' });
  const world = await drainedWithContext(t, routeCaller);
  assert.ok(refusal('retained_context_unverified')(await attempt(world, send(PATHS.proposals))));
  assert.deepEqual(world.counts(), { keyCalls: 0, posts: 0 });
});

test('under a not-ready proof a purchase with the operator Agreement context is refused as operator_context_drain_refused before any signer call, and under a ready proof it proceeds', async (t) => {
  const operator = { source: AGREEMENT_CONTEXT_SOURCE, authority: 'TEST-operator-context', scopeHash: 'c'.repeat(64), resolvedAt: new Date(0).toISOString() };
  const drained = await retainedWorld(t);
  drained.s.patch({ agreementContext: operator });
  drained.drain();
  assert.ok(refusal('operator_context_drain_refused')(await attempt(drained, send(PATHS.proposals))));
  // The refusal comes before the dispatch history is read: a malformed log does not change it.
  drained.s.patch({ sellerDispatchHistory: { [PATHS.proposals]: 'TEST-malformed' } });
  assert.ok(refusal('operator_context_drain_refused')(await attempt(drained, send(PATHS.proposals))));
  assert.deepEqual(drained.counts(), { keyCalls: 0, posts: 0 });
  const ready = await retainedWorld(t);
  ready.s.patch({ agreementContext: operator });
  assert.equal(await attempt(ready, send(PATHS.proposals)), 'sent');
  assert.deepEqual({ counts: ready.counts(), kind: ready.kinds.at(-1) }, { counts: { keyCalls: 1, posts: 1 }, kind: null });
});

// ------------------------------------------------------------------------------------------------------ the dispatch history bounds

test('a full dispatch history refuses a capability signature before the signer, lets a ready send continue without a new row, and does not block payments', async (t) => {
  const { world } = await lostThenDrained(t, PATHS.context);
  const full = { ...world.log(PATHS.context), registered: MAX_DISPATCH_ATTEMPTS };
  world.s.patch({ sellerDispatchHistory: { [PATHS.context]: full } });
  const counts = world.counts();
  assert.ok(refusal('seller_dispatch_history_full')(await attempt(world, send(PATHS.context), { recheck: true })));
  assert.deepEqual(world.counts(), counts, 'no capability is made and no signer is called');
  // A reservation for a pass that carried a capability is refused the same way, with nothing written.
  const replay = world.s.records({ get: () => world.row(), set() {} }, undefined, undefined, true);
  const rows = storedRows(world);
  assert.throws(() => replay.reserve(PATHS.context, bodyFor(PATHS.context), replay.preview(PATHS.context, bodyFor(PATHS.context)), { signedWith: 'retry' }), { code: 'seller_dispatch_history_full' });
  assert.equal(storedRows(world), rows);
  // A payment keeps no dispatch history: a full log on every retained route does not hold it.
  const payment = replay.reserve(PATHS.payments, bodyFor(PATHS.payments), replay.preview(PATHS.payments, bodyFor(PATHS.payments)), { signedWith: 'retry' });
  assert.equal(payment.registered, false);
  assert.equal(world.log(PATHS.payments), undefined);
  // Under a ready proof the ordinary send goes out as before, unregistered and with no new row.
  world.s.w.state.discoveryReady = true;
  world.restart();
  assert.equal(await attempt(world, send(PATHS.context), { recheck: true }), 'sent');
  assert.deepEqual({ counts: world.counts(), log: world.log(PATHS.context) }, { counts: { keyCalls: counts.keyCalls + 1, posts: counts.posts + 1 }, log: full });
});

test('a stored route keeps its body-match and stage checks: a different body refuses stored_request_mismatch before signing and a moved stage refuses as stale', async (t) => {
  const { world } = await lostThenDrained(t, PATHS.context);
  const counts = world.counts(), rows = storedRows(world);
  const changed = { ...bodyFor(PATHS.context), scope: { ...bodyFor(PATHS.context).scope, generatedAt: 2 } };
  assert.ok(refusal('stored_request_mismatch')(await attempt(world, send(PATHS.context, changed), { recheck: true })));
  assert.deepEqual({ counts: world.counts(), rows: storedRows(world) }, { counts, rows });
  // The stored request's stage is not the purchase's any more, and the route is not replayed at that stage.
  world.s.patch({ stage: 'identity' });
  const records = world.s.records({ get: () => world.row(), set() {} }, undefined, undefined, true);
  assert.throws(() => records.preview(PATHS.context, bodyFor(PATHS.context)), { code: 'protocol_check_stale' });
});

test('a refusal while signing before reservation is recorded as the suspension and sends no bytes', async (t) => {
  const stop = { on: false };
  const world = await retainedWorld(t, { factoryOptions: { stopped: () => stop.on } });
  duringFinalAuthorityRead(world, () => { stop.on = true; });
  const outcome = await attempt(world, send(PATHS.proposals));
  assert.ok(refusal('writes_stopped')(outcome), String(outcome));
  assert.deepEqual(world.counts(), { keyCalls: 0, posts: 0 });
  assert.equal(world.row().state.protocol.sellerSuspension?.cause, 'writes_stopped');
  assert.equal(world.s.record(PATHS.proposals), undefined);
});

test('a purchase row with every history log full and a saved proposal result saves and reads back whole', async (t) => {
  const world = await retainedWorld(t);
  const { contribution } = await realProposal(world);
  const fullLog = (bodyHash) => ({ bodyHash, registered: MAX_DISPATCH_ATTEMPTS, nextSeq: MAX_DISPATCH_ROWS, rows: Array.from({ length: MAX_DISPATCH_ROWS }, (_, seq) => {
    const attemptId = randomUUID();
    return { seq, passId: `${attemptId}#0`, attemptId, state: seq % 2 ? UNKNOWN : STARTED };
  }) });
  const retained = [PATHS.context, PATHS.proposals, PATHS.commitments, PATHS.commitmentSignature];
  const history = Object.fromEntries(retained.map((path) => [path, fullLog(sha256Hex(path))]));
  const proposalResult = { acceptedRequestHash: 'a'.repeat(64), answerBodyHash: 'b'.repeat(64), sellerContribution: contribution };
  world.s.patch({ sellerDispatchHistory: history, proposalResult });
  world.restart();
  const operation = world.row();
  assert.deepEqual({ history: operation.state.protocol.sellerDispatchHistory, proposalResult: operation.state.protocol.proposalResult }, { history, proposalResult });
  for (const path of retained) assert.equal(readSellerWireDispatch({ operation, path, storedRequest: { bodyHash: sha256Hex(path), attempts: MAX_DISPATCH_ATTEMPTS } }).full, true, path);
});

test('a retained retry or next-stage request whose Listing window ends during the last authority read before signing calls no signer and sends nothing', async (t) => {
  const listingValidity = { notBefore: T0 - 3_600_000, notAfter: T0 + 20_000 };
  const legs = {
    retry: async (close) => {
      const { world } = await lostThenDrained(t, PATHS.context, { listingValidity });
      return { world, drive: send(PATHS.context), recheck: true, close };
    },
    'next-stage': async (close) => ({ world: await drainedWithContext(t, demContext(), { listingValidity }), drive: send(PATHS.proposals), recheck: false, close }),
  };
  for (const [kind, open] of Object.entries(legs)) {
    for (const close of [true, false]) {
      const { world, drive, recheck } = await open(close);
      const counts = world.counts(), rows = storedRows(world);
      duringFinalAuthorityRead(world, () => { if (close) world.s.w.state.time = listingValidity.notAfter + 1; });
      const outcome = await attempt(world, drive, { recheck });
      if (close) {
        assert.ok(outcome.answerClass === 'not-sent' && refusal('listing_unsupported')(outcome), `${kind}: ${outcome}`);
        assert.deepEqual({ counts: world.counts(), rows: storedRows(world) }, { counts, rows }, kind);
      } else {
        assert.equal(outcome, 'sent', kind);
        assert.deepEqual({ counts: world.counts(), kind: world.kinds.at(-1) }, { counts: { keyCalls: counts.keyCalls + 1, posts: counts.posts + 1 }, kind }, kind);
      }
    }
  }
});
