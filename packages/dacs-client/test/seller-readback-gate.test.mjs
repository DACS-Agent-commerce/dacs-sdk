// A signed effect route whose last outcome is unknown or suspended is held: an ordinary call is refused
// seller_request_readback_required before anything is signed, and only a readback replay (recheck, the commit answer replay or
// the plan step over an unknown context request) sends its stored bytes again.
import test from 'node:test';
import assert from 'node:assert/strict';
// Seller source loads after the kit guard fixture; every other module loads after both.
await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
await import('./helpers/delegated-commitment-readback.mjs');
const { armCommitmentReadback } = await import('./helpers/delegated-commitment-readback.mjs');
const { canonicalize, contentHash, demosSignedTransactionProofHash, finalityCommitmentAddress, generateCanonicalJobId, logicalToStorageProgramName, sha256Hex } = await import('@kynesyslabs/dacs');
const wire = await import('@kynesyslabs/dacs/wire');
const { DACS_SELLER_RESUME_HEADER } = wire;
const { storedWorld, PATHS, bodyFor, errorCode, nonce, sameBodies } = await import('./helpers/stored-request-fixture.mjs');
const { keylessWorld, DEADLINE } = await import('./helpers/keyless-boundary-world.mjs');
const { sellerWorld, purchase, T0 } = await import('./helpers/wire-client-fixture.mjs');
const { testWallet } = await import('../../dacs-seller/test/helpers/protocol-fixture.mjs');
const { DEMOS_SR2_FIXTURE_CHAIN_IDENTITY } = await import('../../dacs-seller/src/dacs/demos-sr2-adapter.mjs');
const { sellerFlow } = await import('./helpers/stored-request-flows.mjs');
const { delegatedBuyerWorld, plannedPurchase } = await import('./helpers/delegated-buyer-world.mjs');
const { resignedAnswer } = await import('./helpers/resigned-answer.mjs');
const { createBuyerChainReadback } = await import('../src/dacs/buyer-chain-readback.mjs');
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

// The last handoff entry of `p` on `route`, and the seller request record of the command it stands for.
const handoffOf = (w, p, route) => Object.entries(w.stored(p.id).state.protocol.delegatedCommandHandoffs ?? {}).filter(([, entry]) => entry.route === route).at(-1);
const recordOfRoute = (w, p, route) => {
  const handoff = handoffOf(w, p, route);
  return handoff === undefined ? undefined : w.stored(p.id).state.protocol.sellerRequests?.[`session:${handoff[0]}`];
};
// The commitments command of `p`: submitted once; recheck reuses its saved answer without sending it again.
const sentCommitments = (w) => w.sent(wire.DACS_SELLER_SESSION_PATHS.commands).map((request) => Buffer.from(request.body)).filter((body) => JSON.parse(body.toString('utf8')).body.route === PATHS.commitments);
// The front change that answers the commitments command with the seller's signed 503; `again` keeps arming it for every send.
const pendingCommitments = (w, again) => {
  const change = (answer) => {
    if (again) w.changeNext(PATHS.commitments, change);
    return resignedAnswer(w, () => ({ error: 'seller_effect_pending', message: 'TEST the seller effect is pending' }), 503)(answer);
  };
  return change;
};

test('a saved held commit answer is replayed by recheck without sending the command again', async (t) => {
  for (const readback of ['verified', 'indeterminate']) {
    const w = await delegatedBuyerWorld(t, { paid: true }), { p } = await plannedPurchase(w);
    w.changeNext(PATHS.commitments, pendingCommitments(w, readback === 'indeterminate'));
    const { agreementMessage } = w.stored(p.id).state.protocol.planned;
    await p.call('agreementSubmit', { agreementSignature: w.walletSign(agreementMessage) });
    assert.deepEqual([w.stored(p.id).state.protocol.stage, recordOfRoute(w, p, PATHS.commitments)?.lastClass], ['agreement-anchored', 'result'], readback);
    const saved = structuredClone(recordOfRoute(w, p, PATHS.commitments));
    await w.internalProtocol.recheck(w.stored(p.id), null);
    assert.equal(sentCommitments(w).length, 1, readback);
    assert.equal(new Set(sentCommitments(w).map((body) => body.toString('utf8'))).size, 1, 'only the original command was sent');
    const after = w.stored(p.id).state.protocol;
    assert.equal(after.stage, 'agreement-anchored', readback);
    assert.deepEqual(recordOfRoute(w, p, PATHS.commitments), saved, 'the authenticated answer snapshot stays unchanged');
    assert.equal(recordOfRoute(w, p, PATHS.commitments)?.lastClass, 'result', readback);
  }
});

// The seller's own commitment CREATE for `p`, read from the host answer the front relayed before it changed it: the record at the
// canonical commitment address, its native address and the finalized receipt the node's own block gives it.
function sellerCommitment(w, p) {
  const [relayed] = w.relayed(PATHS.commitments), answer = JSON.parse(Buffer.from(relayed.host.body).toString('utf8')).result.answer;
  const address = finalityCommitmentAddress(w.stored(p.id).terms.protocol.jobId), signed = JSON.parse(answer.publicSignedCreates[address]);
  const writer = w.native.listing.seller.identity.presentedBy, { blockNumber, includedAt } = w.native.node.inclusion(signed.hash), operation = signed.content.data[1];
  const proof = { proofVersion: '1', chainIdentity: DEMOS_SR2_FIXTURE_CHAIN_IDENTITY, writer, operation: 'create', signedTransactionHash: demosSignedTransactionProofHash(signed),
    finalityProofHash: sha256Hex(`TEST-final:${signed.hash}`), nativeRead: { programName: logicalToStorageProgramName(address), valueHash: sha256Hex(`TEST-value:${signed.hash}`), observedAt: includedAt } };
  const receipt = { receiptVersion: '1', substrate: 'demos', finalityProfile: 'demos-bft-confirmed-native-read', state: 'finalized', observationDisposition: 'established',
    logicalAddress: address, nativeAddress: operation.storageAddress, contentHash: contentHash(operation.data), transactionRef: { kind: 'demos-storage-program', value: signed.hash },
    writer, nonce: String(signed.content.nonce), observedAt: includedAt,
    blockRef: { id: sha256Hex(`TEST-block:${blockNumber}:${signed.hash}`), height: String(blockNumber), timestamp: includedAt },
    evidence: { kind: 'demos-bft-write-proof-v1', value: Buffer.from(canonicalize(proof)).toString('base64url') } };
  return { address, nativeAddress: operation.storageAddress, record: operation.data, receipt, writer };
}
// The buyer's real chain readback, over a reader that returns `record` as the seller's authenticated commitment at the canonical
// address. The seller's pointer the protocol supplies is replaced by one that names that record's writer, address and kind.
function readbackOf(w, commitment, record, { writer = commitment.writer } = {}) {
  const projection = { hash: 'b'.repeat(64), content: { from: w.native.sellerKey.address, to: commitment.nativeAddress,
    data: ['storageProgram', { metadata: { logicalAddress: commitment.address, artifactKind: 'FinalityCommitmentRecord' } }] }, signature: { type: 'ed25519', data: '00' } };
  const receipt = { ...commitment.receipt, contentHash: contentHash(record), writer, transactionRef: { kind: 'demos', value: projection.hash } };
  const reader = { read: async () => ({ status: 'present', artifact: record, artifactKind: 'FinalityCommitmentRecord', receipt }), verifyReceipt: async () => 'valid' };
  const chain = createBuyerChainReadback({ sourceCapability: w.chainSource, reader });
  return (input) => chain.readCommitment({ ...input, fresh: true, signedProjection: projection });
}
// A commitment record that `signer` signs after `change` is made to the seller's own record for this purchase.
function commitmentBy(record, signer, change) {
  const unsigned = { ...record }; delete unsigned.signature;
  const changed = { ...unsigned, ...change };
  return { ...changed, signature: { algorithm: 'ed25519', signer: signer.claim, value: (signer.sign ?? signer.signBytes)(Buffer.from(`dacs-finality-commitment:v1:${contentHash(changed)}`)).toString('base64url') } };
}

// What the real readback does with a record that is not this purchase's commitment: a seller-signed record that binds another
// Agreement hash, job, Listing or party order, and a receipt that names another writer, are authenticated contradictions and end
// the purchase as rejected; a record signed by another party is no verdict, so the hold and the stage stay.
test('a held commit request is settled by the real readback: a matching record moves the stage, a record of another Agreement hash, job, Listing, parties or receipt writer rejects the Agreement, and a record signed by another seller leaves the hold and the stage', async (t) => {
  const strangers = testWallet(4), flip = (record) => [...record.parties].reverse();
  const cases = [
    ['the same commitment', (c) => [c.record, {}], 'seller-committed'],
    ['another Agreement hash', (c) => [commitmentBy(c.record, c.seller, { agreementHash: 'f'.repeat(64) }), {}], 'agreement-rejected'],
    ['another job', (c) => [commitmentBy(c.record, c.seller, { jobId: OTHER_JOB }), {}], 'agreement-rejected'],
    ['another Listing', (c) => [commitmentBy(c.record, c.seller, { listingRef: { ...c.pin, contentHash: 'f'.repeat(64) } }), {}], 'agreement-rejected'],
    ['another party order', (c) => [commitmentBy(c.record, c.seller, { parties: flip(c.record) }), {}], 'agreement-rejected'],
    ['a record signed by another seller', (c) => [commitmentBy(c.record, strangers, {}), {}], 'agreement-anchored'],
    ['a receipt written by another seller', (c) => [c.record, { writer: strangers.claim }], 'agreement-rejected'],
  ];
  for (const [name, make, stage] of cases) {
    armCommitmentReadback(t, null);
    const w = await delegatedBuyerWorld(t, { paid: true }), { p } = await plannedPurchase(w);
    // The seller's first commitment answer leaves the outcome unknown; recheck reuses it and reads the record back.
    w.changeNext(PATHS.commitments, resignedAnswer(w, () => ({ error: 'seller_effect_pending', message: 'TEST the seller effect is pending' }), 503));
    const { agreementMessage } = w.stored(p.id).state.protocol.planned;
    await p.call('agreementSubmit', { agreementSignature: w.walletSign(agreementMessage) });
    const commitment = sellerCommitment(w, p), saved = w.stored(p.id).state.protocol.commitment;
    const [record, options] = make({ ...commitment, seller: { claim: w.native.sellerKey.claim, sign: (bytes) => w.native.sellerKey.sign(bytes) }, pin: w.stored(p.id).terms.listing });
    const read = readbackOf(w, commitment, record, options);
    const probe = await read({ agreement: w.stored(p.id).state.protocol.agreement.artifact, listing: w.stored(p.id).state.protocol.listing, seller: commitment.writer });
    assert.equal(probe.status, stage === 'seller-committed' ? 'verified' : stage === 'agreement-rejected' ? 'rejected' : 'indeterminate', `${name}: ${JSON.stringify(probe)}`);
    assert.equal(probe.authenticated === true, stage === 'agreement-rejected', name);
    armCommitmentReadback(t, read);
    const commitments = () => w.sent(wire.DACS_SELLER_SESSION_PATHS.commands).filter((request) => JSON.parse(request.body.toString('utf8')).body.route === PATHS.commitments).length;
    assert.equal(commitments(), 1, name);
    await w.internalProtocol.recheck(w.stored(p.id), null);
    const after = w.stored(p.id);
    assert.equal(commitments(), 1, name);
    assert.equal(after.state.protocol.stage, stage, name);
    assert.equal(after.status === 'agreement_rejected', stage === 'agreement-rejected', name);
    if (stage !== 'seller-committed') assert.deepEqual(after.state.protocol.commitment, saved, name);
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
