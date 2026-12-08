// Retained purchase work while the seller drains: a request on the context, proposals, commitments or commitments/signature
// route signed under a `ready: false` discovery proof carries the wire's continuation capability only when the purchase's
// durable records grant it: a retry of a request that may have reached the seller (its dispatch history), or the next stage
// after a verified previous stage. The tests drive the real protocol service, seller client, request records, wire signer and
// verifier, and the SDK coordinator; the seller answers are signed with the wire's response signer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
import { PATHS, bodyFor } from './helpers/stored-request-fixture.mjs';
import { demContext, LOST_ANSWER, payloadOf, realProposal, refusal, retainedWorld, saveDemContext } from './helpers/retained-continuation-world.mjs';

const STARTED = 'dispatch-started', UNKNOWN = 'dispatch-unknown', ACKNOWLEDGED = 'dispatch-acknowledged', WITHHELD = 'dispatch-withheld';
const MODES = [{ name: 'default', commitOnSignature: false }, { name: 'commit-on-signature', commitOnSignature: true }];
const settled = (promise) => promise.then(() => 'sent', (error) => error);
const states = (log) => log.rows.map((row) => row.state);
const flowState = () => globalThis[Symbol.for('TEST-stored-request-flows')];
// The stored request rows and dispatch logs, which a refusal before signing leaves byte for byte unchanged.
const storedRows = (world) => JSON.stringify({ requests: world.row().state.protocol.sellerRequests ?? null, history: world.row().state.protocol.sellerDispatchHistory ?? null });

// Runs `drive` in a submitted (or, with `recheck`, rechecked) exchange and returns its seller request's outcome.
async function attempt(world, drive, { recheck = false } = {}) {
  let outcome;
  await world[recheck ? 'recheck' : 'submit'](async (seller) => { outcome = await settled(drive(seller)); });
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
