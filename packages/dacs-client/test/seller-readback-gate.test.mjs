// A signed effect route whose last outcome is unknown or suspended is held: an ordinary call is refused
// seller_request_readback_required before anything is signed, and only a readback replay (recheck, the commit answer replay or
// the plan step over an unknown context request) sends its stored bytes again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, contentHash, generateCanonicalJobId } from '@kynesyslabs/dacs';
import { DACS_SELLER_RESUME_HEADER } from '@kynesyslabs/dacs/wire';
import { storedWorld, PATHS, bodyFor, errorCode, nonce, sameBodies } from './helpers/stored-request-fixture.mjs';
import { keylessWorld, DEADLINE } from './helpers/keyless-boundary-world.mjs';
import { readOnlyBoundary } from './helpers/read-only-boundary.mjs';
import { sellerWorld, purchase, party, JOB, T0 } from './helpers/wire-client-fixture.mjs';
const { sellerFlow } = await import('./helpers/stored-request-flows.mjs');
const { createBuyerChainReadback } = await import('../src/dacs/buyer-chain-readback.mjs');
const { createDevnetAgreementTransport } = await import('../src/wallet/devnet-native-transport.mjs');
const { createSourceDemoSellerTransport } = await import('../src/dacs/source-demo-seller-transport.mjs');
const OTHER_JOB = generateCanonicalJobId({ timestamp: T0, entropy: Buffer.alloc(10, 0x22) });
const P = PATHS.proposals;
const HELD = 'seller_request_readback_required';
const COORDINATES = { verifiedAt: 'TEST-verified', reportedTxHash: 'a'.repeat(64), observation: { observation: { blockNumber: 1 } } };
const pending = (s) => (init) => s.reply(init, 503, { error: 'seller_effect_pending' });
const storedBody = (record) => JSON.parse(Buffer.from(record.bodyB64, 'base64url').toString());
// The seams of the running seller flow (stored-request-flows.mjs): its fetch, chain readback and payment evidence reader.
const flowState = () => globalThis[Symbol.for('TEST-stored-request-flows')];
// Writes `lastClass` on the route's stored record, as an earlier call that ended that way leaves it.
function recordWith(s, path, lastClass) {
  s.records().start(path, bodyFor(path));
  s.patch({ sellerRequests: { ...s.p.get().state.protocol.sellerRequests, [path]: { ...s.record(path), lastClass } } });
  s.restart();
}
// A connector that runs the request's last checks and counts the first byte before `answer(init)` answers or throws.
function guardedConnector(answer) {
  const sent = [];
  return { sent, async send({ headers, body, prepareTransmit, beforeTransmit }) {
    await prepareTransmit(); beforeTransmit();
    const init = { headers, body: Buffer.from(body).toString() };
    sent.push(init);
    const response = await answer(init);
    return { status: response.status, headers: Object.fromEntries(response.headers), body: new Uint8Array(await response.arrayBuffer()) };
  } };
}

test('an ordinary call on an effect route whose outcome is unknown is refused before signing, also after the store reopens, and changes nothing', async (t) => {
  const s = await storedWorld(t);
  await assert.rejects(s.client({ respond: pending(s) }).propose(bodyFor(P)), e => e.answerClass === 'unknown');
  const before = s.record(P);
  for (const reopen of [false, true]) {
    if (reopen) s.restart();
    await assert.rejects(s.client().propose(bodyFor(P)), e => e.code === HELD && e.details.path === P && e.details.attemptId === before.attemptId && e.details.lastClass === 'unknown');
    assert.deepEqual(s.record(P), before);
    assert.deepEqual([s.w.state.signs.length, s.fetches.length], [1, 1]);
  }
});

test('two simultaneous ordinary calls on a route whose outcome is unknown are both refused', async (t) => {
  const s = await storedWorld(t);
  await assert.rejects(s.client({ respond: pending(s) }).propose(bodyFor(P)), e => e.answerClass === 'unknown');
  const before = s.record(P);
  const outcomes = await Promise.allSettled([s.client().propose(bodyFor(P)), s.client().propose(bodyFor(P))]);
  assert.deepEqual(outcomes.map(outcome => outcome.reason?.code), [HELD, HELD]);
  assert.deepEqual(s.record(P), before); assert.equal(s.fetches.length, 1);
});

test('a readback replay sends the stored bytes of a held route once with a fresh nonce and records its answer', async (t) => {
  const s = await storedWorld(t);
  await assert.rejects(s.client({ respond: pending(s) }).propose(bodyFor(P)), e => e.answerClass === 'unknown');
  await s.client({ readbackReplay: true }).propose(bodyFor(P));
  sameBodies(s.fetches); assert.equal(s.fetches.length, 2);
  assert.deepEqual([s.record(P).attempts, s.record(P).lastClass], [2, 'result']);
  await s.client().propose(bodyFor(P));
  assert.equal(s.fetches.length, 3, 'a settled route takes ordinary calls again');
});

for (const lastClass of ['unknown', 'suspended']) {
  test(`every signed effect route whose record is ${lastClass} is held, also through recheck, while the context challenge is not`, async (t) => {
    const s = await storedWorld(t);
    const held = [PATHS.context, P, PATHS.commitments, PATHS.commitmentSignature, PATHS.payments, PATHS.bundleRequest, PATHS.bundleCountersignature];
    for (const path of [...held, PATHS.contextChallenge]) recordWith(s, path, lastClass);
    const before = s.p.get().state.protocol.sellerRequests;
    for (const path of held) await assert.rejects(s.client().request(path, bodyFor(path)), errorCode(HELD), path);
    assert.deepEqual([s.w.state.signs.length, s.fetches.length], [0, 0]);
    await s.p.service.recheck(s.p.get());
    assert.equal(s.fetches.length, 0, 'no recheck step sends a bundle route');
    assert.deepEqual(s.p.get().state.protocol.sellerRequests, before);
    await s.client().request(PATHS.contextChallenge, bodyFor(PATHS.contextChallenge)).catch(error => assert.notEqual(error.code, HELD));
    assert.equal(s.fetches.length, 1, 'the context challenge is asked again');
  });
}

for (const [kind, answerFirst] of [['lost after the first byte', () => { throw Object.assign(new Error('TEST-answer-lost'), { code: 'ECONNRESET' }); }],
  ['answered seller_effect_pending', (s, init) => s.reply(init, 503, { error: 'seller_effect_pending' })]]) {
  test(`a paid purchase whose payment was ${kind} is held for ordinary calls, and recheck sends the stored payment once more and reads its evidence`, async (t) => {
    let sends = 0;
    const { s, service } = await sellerFlow(t, 'payment', (world, state) => {
      state.fetch = async (_url, init) => { world.fetches.push(init); return ++sends === 1 ? answerFirst(world, init) : world.reply(init); };
    });
    const record = s.record(PATHS.payments);
    assert.deepEqual([record.lastClass, s.fetches.length], ['unknown', 1]);
    s.holder.set(s.p.get());
    await assert.rejects(s.client().request(PATHS.payments, storedBody(record)), errorCode(HELD));
    assert.equal(s.fetches.length, 1);
    flowState().evidence.readEvidence = async () => ({ disposition: 'present', ref: { TEST: 'payment-ref' }, receipt: { TEST: 'payment-receipt' } });
    const result = await service.recheck(s.p.get(), COORDINATES);
    assert.equal(s.fetches.length, 2); sameBodies(s.fetches);
    assert.equal(s.record(PATHS.payments).lastClass, 'result');
    assert.equal(result.state.protocol.stage, 'payment-evidenced');
  });
}

test('a payment answered seller_stopped refuses an ordinary call while suspended, and recheck naming the suspension sends it once', async (t) => {
  let sends = 0;
  const { s, service } = await sellerFlow(t, 'payment', (world, state) => {
    state.fetch = async (_url, init) => { world.fetches.push(init); return ++sends === 1 ? world.reply(init, 503, { error: 'seller_stopped' }) : world.reply(init); };
  });
  const held = s.p.get().state.protocol.sellerSuspension, body = storedBody(s.record(PATHS.payments));
  assert.deepEqual([s.record(PATHS.payments).lastClass, held.cause], ['suspended', 'seller_stopped']);
  s.holder.set(s.p.get());
  await assert.rejects(s.client().request(PATHS.payments, body), errorCode('invalid_state'));
  await service.recheck(s.p.get(), COORDINATES, { resumeSuspensionId: held.id });
  assert.equal(s.fetches.length, 2); sameBodies(s.fetches);
  assert.equal(s.record(PATHS.payments).lastClass, 'result');
});

test('a held commit request is settled by recheck: a verified readback after the replay moves the stage, an indeterminate one leaves the hold and the stage', async (t) => {
  for (const readback of ['verified', 'indeterminate']) {
    let sends = 0;
    const { s, service, result } = await sellerFlow(t, 'commit', (world, state) => {
      state.fetch = async (_url, init) => { world.fetches.push(init); return ++sends === 1 || readback === 'indeterminate' ? world.reply(init, 503, { error: 'seller_effect_pending' }) : world.reply(init); };
    });
    assert.deepEqual([result.state.protocol.stage, s.record(PATHS.commitments).lastClass], ['agreement-anchored', 'unknown'], readback);
    if (readback === 'verified') flowState().chain.readCommitment = async () => ({ status: 'verified', ...s.made.summary, anchored: s.made.anchored });
    await service.recheck(s.p.get());
    assert.equal(s.fetches.length, 2, readback); sameBodies(s.fetches);
    const after = s.p.get().state.protocol;
    assert.equal(after.stage, readback === 'verified' ? 'seller-committed' : 'agreement-anchored', readback);
    assert.equal(after.sellerRequests[PATHS.commitments].lastClass, readback === 'verified' ? 'result' : 'unknown', readback);
  }
});

// The buyer's real chain readback, over a reader that returns `record` as the seller's authenticated commitment at the canonical
// address. The service offers no signed CREATE of its own after a pending answer, so the seller's pointer is supplied here.
function readbackOf(s, record, { writer = party(2).claim } = {}) {
  const sellerParty = party(2), address = `dacs3:commit:${JOB}`;
  const sourceCapability = createDevnetAgreementTransport({ boundary: readOnlyBoundary, expected: { network: 'testnet', chainIdentity: 'f'.repeat(64), pinVersion: 'TEST-1', endpoint: 'https://rpc.invalid/', transportAuthority: 'TEST-owner' },
    transportOwner: { getContext() { throw Error('unused'); }, acquireConnectionFence() { throw Error('unused'); } }, journal: { get: async () => null, put: async () => { throw Error('read only'); }, entries: async () => [], withWalletLock: (_key, work) => work() } });
  const projection = { hash: 'b'.repeat(64), content: { from: `0x${sellerParty.raw}`, to: s.made.anchored.nativeAddress, data: ['storageProgram', { metadata: { logicalAddress: address, artifactKind: 'FinalityCommitmentRecord' } }] }, signature: { type: 'ed25519', data: '00' } };
  const receipt = { ...s.made.anchored.anchorReceipt, contentHash: contentHash(record), writer, transactionRef: { kind: 'demos', value: projection.hash } };
  const reader = { read: async () => ({ status: 'present', artifact: record, artifactKind: 'FinalityCommitmentRecord', receipt }), verifyReceipt: async () => 'valid' };
  const chain = createBuyerChainReadback({ sourceCapability, reader });
  return (input) => chain.readCommitment({ ...input, fresh: true, signedProjection: projection });
}
// A commitment record that `signer` signs after `change` is made to the seller's own record for this purchase.
function commitmentBy(s, signer, change) {
  const unsigned = { ...s.made.anchored.record }; delete unsigned.signature;
  const changed = { ...unsigned, ...change };
  return { ...changed, signature: { algorithm: 'ed25519', signer: signer.claim, value: signer.sign(Buffer.from(`dacs-finality-commitment:v1:${contentHash(changed)}`)).toString('base64url') } };
}

// What the real readback does with a record that is not this purchase's commitment: a seller-signed record that binds another
// Agreement hash, job, Listing or party order, and a receipt that names another writer, are authenticated contradictions and end
// the purchase as rejected; a record signed by another party is no verdict, so the hold and the stage stay.
test('a held commit request is settled by the real readback: a matching record moves the stage, a record of another Agreement hash, job, Listing, parties or receipt writer rejects the Agreement, and a record signed by another seller leaves the hold and the stage', async (t) => {
  const seller = party(2), strangers = party(3), flip = s => [...s.made.anchored.record.parties].reverse();
  const cases = [
    ['the same commitment', s => [s.made.anchored.record, {}], 'seller-committed', 'result'],
    ['another Agreement hash', s => [commitmentBy(s, seller, { agreementHash: 'f'.repeat(64) }), {}], 'agreement-rejected', 'unknown'],
    ['another job', s => [commitmentBy(s, seller, { jobId: OTHER_JOB }), {}], 'agreement-rejected', 'unknown'],
    ['another Listing', s => [commitmentBy(s, seller, { listingRef: { ...s.made.pin, contentHash: 'f'.repeat(64) } }), {}], 'agreement-rejected', 'unknown'],
    ['another party order', s => [commitmentBy(s, seller, { parties: flip(s) }), {}], 'agreement-rejected', 'unknown'],
    ['a record signed by another seller', s => [commitmentBy(s, strangers, {}), {}], 'agreement-anchored', 'unknown'],
    ['a receipt written by another seller', s => [s.made.anchored.record, { writer: strangers.claim }], 'agreement-rejected', 'unknown'],
  ];
  for (const [name, make, stage, lastClass] of cases) {
    let sends = 0;
    const { s, service } = await sellerFlow(t, 'commit', (world, state) => {
      state.fetch = async (_url, init) => { world.fetches.push(init); return ++sends === 1 || lastClass === 'unknown' ? world.reply(init, 503, { error: 'seller_effect_pending' }) : world.reply(init); };
    });
    const [record, options] = make(s), read = readbackOf(s, record, options);
    flowState().chain.readCommitment = read;
    const probe = await read({ agreement: s.made.agreement, listing: s.made.listing, seller: seller.claim });
    assert.equal(probe.status, stage === 'seller-committed' ? 'verified' : stage === 'agreement-rejected' ? 'rejected' : 'indeterminate', `${name}: ${JSON.stringify(probe)}`);
    assert.equal(probe.authenticated === true, stage === 'agreement-rejected', name);
    const saved = s.p.get().state.protocol.commitment;
    await service.recheck(s.p.get());
    const after = s.p.get();
    assert.equal(s.fetches.length, 2, name); sameBodies(s.fetches);
    assert.equal(after.state.protocol.stage, stage, name);
    assert.equal(after.status === 'agreement_rejected', stage === 'agreement-rejected', name);
    if (stage !== 'seller-committed') assert.deepEqual(after.state.protocol.commitment, saved, name);
    assert.equal(after.state.protocol.sellerRequests[PATHS.commitments].lastClass, lastClass, name);
  }
});

// A host stop seen by verifyDeal records a suspension with no route, so its resume has no request to carry a proof.
test('on a keyless transport, recheck naming a host-stop suspension clears it, and nothing is signed or sent', async (t) => {
  const k = await keylessWorld(t, { purchaseId: null, base: await sellerWorld(t) });
  k.w.options.effectBoundary = k.boundary;
  const p = await purchase(t, k.w, { sessionSignerFor: (operation) => k.signer(operation) });
  await k.start(p.op.id);
  const row = p.get(), protocol = row.state.protocol;
  const sellerSuspension = { id: 'TEST-suspension', cause: 'writes_stopped', path: null, at: new Date(T0).toISOString() };
  p.ops.transition(row.id, row.status, row.status, { state: { protocol: { ...protocol, sellerSuspension, revision: (protocol.revision ?? 0) + 1 } }, event: 'test_suspension', data: {} });
  await p.service.recheck(p.get(), null, { resumeSuspensionId: sellerSuspension.id });
  assert.equal(p.get().state.protocol.sellerSuspension, undefined);
  assert.deepEqual([k.signatures, k.bytes], [0, 0]);
});

// A keyless boundary signs no resume proof, so the explicit resume replays the held route's stored bytes without one.
test('on a keyless transport, recheck naming the suspension of a payment answered seller_stopped clears it and sends the stored payment once more with no resume proof', async (t) => {
  let sends = 0, k;
  const keylessTransport = async (s) => {
    k = await keylessWorld(t, { purchaseId: null, base: s.w });
    await k.start(s.p.op.id);
    return { sellerTransport: createSourceDemoSellerTransport({ authority: 'TEST-wire', sessionSignerFor: (operation) => k.signer(operation),
      sessionPolicyFor: () => ({ expiresAt: DEADLINE }), endpointProofFor: () => s.w.endpointProof, effectBoundary: k.boundary }) };
  };
  const { s, service } = await sellerFlow(t, 'payment', (world, state) => {
    world.patch({ sessionDelegation: k.delegation });
    state.fetch = async (_url, init) => { world.fetches.push(init); return ++sends === 1 ? world.reply(init, 503, { error: 'seller_stopped' }) : world.reply(init); };
  }, keylessTransport);
  const held = s.p.get().state.protocol.sellerSuspension;
  assert.deepEqual([s.record(PATHS.payments).lastClass, held.cause, held.path], ['suspended', 'seller_stopped', PATHS.payments]);
  await service.recheck(s.p.get(), COORDINATES, { resumeSuspensionId: held.id });
  assert.equal(s.p.get().state.protocol.sellerSuspension, undefined);
  assert.equal(s.fetches.length, 2); sameBodies(s.fetches);
  assert.deepEqual(s.fetches.map(init => init.headers[DACS_SELLER_RESUME_HEADER]), [undefined, undefined]);
  assert.equal(s.record(PATHS.payments).lastClass, 'result');
});

test('on a keyless transport, a readback replay of an unknown payment route sends the stored bytes once through the guarded signer with a fresh nonce', async (t) => {
  const s = await storedWorld(t, { status: 'settled_verified', stage: 'payment-observed' }), k = await keylessWorld(t, { base: s.w });
  const bytes = value => Buffer.from(canonicalize(value));
  k.evidence = { commitment: bytes(s.made.anchored), agreement: bytes(s.made.agreement), signedListing: bytes(s.made.listing) };
  const lost = guardedConnector(() => { throw Object.assign(new Error('TEST-answer-lost'), { code: 'ECONNRESET' }); });
  await assert.rejects(s.client({ authentication: k.wire({ evidence: true }), connector: lost }).request(PATHS.payments, bodyFor(PATHS.payments)), e => e.answerClass === 'unknown');
  await assert.rejects(s.client({ authentication: k.wire({ evidence: true }), connector: lost }).request(PATHS.payments, bodyFor(PATHS.payments)), errorCode(HELD));
  assert.deepEqual([k.signatures, lost.sent.length], [1, 1]);
  const answered = guardedConnector((init) => s.reply(init));
  await s.client({ authentication: k.wire({ evidence: true }), connector: answered, readbackReplay: true }).request(PATHS.payments, bodyFor(PATHS.payments));
  assert.deepEqual([k.signatures, answered.sent.length], [2, 1]);
  assert.equal(answered.sent[0].body, lost.sent[0].body);
  assert.notEqual(nonce(answered.sent[0]).nonce, nonce(lost.sent[0]).nonce);
  assert.equal(s.record(PATHS.payments).lastClass, 'result');
});
