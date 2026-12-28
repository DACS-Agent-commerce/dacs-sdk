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
const { storedWorld, PATHS, bodyFor, errorCode, nonce, sameBodies } = await import('./helpers/stored-request-fixture.mjs');
const { T0 } = await import('./helpers/wire-client-fixture.mjs');
const { testWallet } = await import('../../dacs-seller/test/helpers/protocol-fixture.mjs');
const { DEMOS_SR2_FIXTURE_CHAIN_IDENTITY } = await import('../../dacs-seller/src/dacs/demos-sr2-adapter.mjs');
const { delegatedBuyerWorld, plannedPurchase } = await import('./helpers/delegated-buyer-world.mjs');
const { delegatedStoredWorld } = await import('./helpers/stored-request-flows.mjs');
const { resignedAnswer } = await import('./helpers/resigned-answer.mjs');
const { createBuyerChainReadback } = await import('../src/dacs/buyer-chain-readback.mjs');
const OTHER_JOB = generateCanonicalJobId({ timestamp: T0, entropy: Buffer.alloc(10, 0x22) });
const P = PATHS.proposals;
const HELD = 'seller_request_readback_required';
const pending = (s) => (init) => s.reply(init, 503, { error: 'seller_effect_pending' });
// The seams of the running seller flow (stored-request-flows.mjs): its fetch, chain readback and payment evidence reader.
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

// Submits the wallet's Agreement signature. A proposal whose answer came after the buyer's own request deadline is asked for again.
const MAX_LATE_PROPOSALS = 5;
const proposalWasLate = (w, p) => /^proposal-publication: .*deadline expired$/.test(w.stored(p.id).state.protocol.attempts.at(-1)?.reason ?? '');
async function submitAgreement(w, p) {
  await p.call('agreementSubmit', { agreementSignature: w.walletSign(w.stored(p.id).state.protocol.planned.agreementMessage) });
  for (let asked = 0; asked < MAX_LATE_PROPOSALS && proposalWasLate(w, p); asked += 1) await p.call('protocolRecheck');
}

test('a saved held commit answer is replayed by recheck without sending the command again', async (t) => {
  for (const readback of ['verified', 'indeterminate']) {
    const w = await delegatedBuyerWorld(t, { paid: true }), { p } = await plannedPurchase(w);
    w.changeNext(PATHS.commitments, pendingCommitments(w, readback === 'indeterminate'));
    await submitAgreement(w, p);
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

// The commitments command whose answer never reached the buyer stays pending: recheck sends it again under its own ID and bytes
// once, and the real readback then decides the stage.
test('a commitment answer that was lost is replayed once by recheck: a verified readback moves the stage and an indeterminate one keeps the hold', async (t) => {
  const stranger = testWallet(4);
  for (const [name, stage] of [['verified', 'seller-committed'], ['indeterminate', 'agreement-anchored']]) {
    armCommitmentReadback(t, null);
    const w = await delegatedBuyerWorld(t, { paid: true }), { p } = await plannedPurchase(w);
    w.gate(PATHS.commitments, 'lose-answer');
    await submitAgreement(w, p);
    const [id, entry] = handoffOf(w, p, PATHS.commitments);
    assert.deepEqual([entry.stage, sentCommitments(w).length, w.stored(p.id).state.protocol.stage], ['pending', 1, 'agreement-anchored'], name);
    const commitment = sellerCommitment(w, p);
    const record = name === 'verified' ? commitment.record : commitmentBy(commitment.record, stranger, {});
    armCommitmentReadback(t, readbackOf(w, commitment, record));
    await w.internalProtocol.recheck(w.stored(p.id), null);
    assert.equal(sentCommitments(w).length, 2, `${name}: the pending command was sent once more`);
    assert.equal(new Set(sentCommitments(w).map((body) => body.toString('utf8'))).size, 1, `${name}: under the same ID and bytes`);
    assert.equal(handoffOf(w, p, PATHS.commitments)[0], id, name);
    assert.equal(handoffOf(w, p, PATHS.commitments)[1].stage, 'answered', name);
    assert.equal(w.stored(p.id).state.protocol.stage, stage, name);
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
    await submitAgreement(w, p);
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

test('on a delegated transport, a recheck naming a host-stop suspension clears it without command sends', async (t) => {
  const s = await delegatedStoredWorld(t), { w, p } = s;
  const sellerSuspension = { id: 'TEST-suspension', cause: 'writes_stopped', path: null, at: new Date(w.now()).toISOString() };
  s.patch({ sellerSuspension });
  const records = p.get().state.protocol.sellerRequests;
  const result = await s.purchase.call('protocolRecheck', { resumeSuspensionId: sellerSuspension.id });
  assert.equal(p.get().state.protocol.sellerSuspension, undefined);
  assert.equal(result.operation.state.protocol.sellerSuspension, undefined);
  assert.deepEqual(s.commandSends(), []);
  assert.deepEqual(p.get().state.protocol.sellerRequests, records);
});

const COMMANDS = wire.DACS_SELLER_SESSION_PATHS.commands;
/** Resolves once `done()` is true; it is asked again after each turn of the event loop. */
const until = async (done) => { while (!done()) await new Promise((resolve) => { setTimeout(resolve, 5); }); };

test('a proposal command repeated while the seller still works on it gets that run\'s answer, and one repeated after the answer is refused', async (t) => {
  let hold = null;
  const onAgent = (agent) => {
    const { receiveProposal } = agent;
    agent.receiveProposal = async (...args) => { await hold?.(); return receiveProposal.apply(agent, args); };
  };
  const w = await delegatedBuyerWorld(t, { paid: true, paidHost: { onAgent } }), { p } = await plannedPurchase(w), { counts } = w.host;
  // The buyer's own command, which the front drops before the seller sees it.
  w.gate(PATHS.proposals, 'lose-request');
  await submitAgreement(w, p);
  const { body } = w.sent(COMMANDS).at(-1);
  assert.equal(JSON.parse(body.toString('utf8')).body.route, PATHS.proposals);
  const ask = async () => { const answer = await w.post(COMMANDS, body); return { status: answer.status, peer: answer.headers.get(wire.DACS_SELLER_HTTP_HEADER), text: await answer.text() }; };
  const entered = counts.commandScopes.length, signed = [counts.delegatedSignatures, counts.responseSignatures];
  const effects = () => ({ proposals: counts.baseCalls.receiveProposal, signatures: [counts.delegatedSignatures - signed[0], counts.responseSignatures - signed[1]],
    records: w.sellerCommandRows().filter((row) => row.route === PATHS.proposals).length });

  let reach, release;
  const reached = new Promise((resolve) => { reach = resolve; }), released = new Promise((resolve) => { release = resolve; });
  hold = () => { reach(); return released; };
  t.after(() => release());
  const first = ask();
  await reached;
  const repeat = ask();
  await until(() => counts.commandScopes.length === entered + 2);
  release();
  const [answer, repeated] = await Promise.all([first, repeat]);
  assert.equal(answer.status, 200, answer.text);
  assert.ok(answer.peer, 'the seller signed the answer');
  assert.deepEqual(repeated, answer, 'both requests get the one run\'s signed answer');
  assert.deepEqual(effects(), { proposals: 1, signatures: [1, 1], records: 1 });

  const late = await ask();
  assert.deepEqual([late.status, JSON.parse(late.text).error], [403, 'session_scope_refused']);
  assert.deepEqual(effects(), { proposals: 1, signatures: [1, 1], records: 1 });
});

test('a delegated request with a lost answer keeps its identity across readback and reopen', async (t) => {
  const w = await delegatedBuyerWorld(t, { paid: true }), { p } = await plannedPurchase(w);
  const commands = () => w.sent(COMMANDS).map((request) => JSON.parse(request.body.toString('utf8')));
  const signature = () => w.walletSign(w.stored(p.id).state.protocol.planned.agreementMessage);
  const pending = () => Object.entries(w.stored(p.id).state.protocol.delegatedCommandHandoffs ?? {}).find(([, entry]) => entry.route === PATHS.proposals);
  w.gate(PATHS.proposals, 'lose-answer');
  const before = commands().length;
  await p.call('agreementSubmit', { agreementSignature: signature() });
  const [lostId, lost] = pending();
  assert.equal(lost.stage, 'pending', 'the lost answer leaves the handoff pending');
  const sent = commands().slice(before).find((command) => command.requestId === lostId);
  assert.deepEqual([sent.body.route, lost.bodyB64], [PATHS.proposals, Buffer.from(canonicalize(sent)).toString('base64url')], 'the saved body is the exact sent command');
  assert.equal(w.host.counts.baseCalls.receiveProposal, 1, 'the seller ran the proposal once');
  const saved = lost.bodyB64;
  const proposalAnswers = () => w.relayed(PATHS.proposals).map(({ host }) => [host.status, JSON.parse(host.body.toString('utf8')).error]);
  // The buyer stops waiting at its own request deadline; the repeat below is the one sent after the seller answered.
  await until(() => proposalAnswers().length === 1);
  const repeatAnswersFrom = proposalAnswers().length;
  const repeatFrom = commands().length;
  w.gate(PATHS.proposals, 'lose-answer');
  await p.call('agreementSubmit', { agreementSignature: signature() });
  const repeated = w.sent(COMMANDS).slice(repeatFrom).filter((request) => JSON.parse(request.body.toString('utf8')).requestId === lostId);
  assert.equal(repeated.length, 1, 'the immediate repeat resends the pending command once');
  assert.equal(Buffer.from(repeated[0].body).toString('base64url'), saved);
  assert.deepEqual(proposalAnswers().slice(repeatAnswersFrom), [[403, 'session_scope_refused']], 'the seller refuses the repeated command');
  assert.equal(w.host.counts.baseCalls.receiveProposal, 1);
  const reopenFrom = commands().length, reopenAnswersFrom = proposalAnswers().length;
  w.restart();
  assert.equal(w.stored(p.id).state.protocol.delegatedCommandHandoffs[lostId].bodyB64, saved, 'the reopened row keeps the same request ID and body');
  await w.service.status(w.stored(p.id).accountId, p.id, p.token);
  assert.equal(commands().length, reopenFrom, 'a public read sends no command');
  const answered = await p.call('protocolRecheck');
  const resent = w.sent(COMMANDS).slice(reopenFrom).filter((request) => JSON.parse(request.body.toString('utf8')).requestId === lostId);
  assert.equal(resent.length, 1, 'exactly one post-reopen resend has the lost request ID');
  assert.equal(Buffer.from(resent[0].body).toString('base64url'), saved, 'the resend carries all the saved command bytes');
  assert.deepEqual(proposalAnswers()[reopenAnswersFrom], [403, 'session_scope_refused'], 'the seller refuses the saved command after reopen');
  const fresh = commands().slice(reopenFrom).filter((command) => command.body.route === PATHS.proposals && command.requestId !== lostId);
  assert.equal(fresh.length, 1, 'exactly one fresh proposals command follows the refused resend');
  const freshId = fresh[0].requestId, kept = w.stored(p.id).state.protocol.delegatedCommandHandoffs[freshId];
  assert.equal(kept.stage, 'answered');
  assert.deepEqual([w.host.counts.baseCalls.receiveProposal, answered.operation.status], [1, 'awaiting_approval'], 'one seller effect, and the flow then completes');
  const replayFrom = commands().length;
  await p.call('protocolRecheck');
  assert.equal(commands().length, replayFrom, 'a later recheck sends no answered command again');
  assert.deepEqual(w.stored(p.id).state.protocol.delegatedCommandHandoffs[freshId], kept);

});

test('a readback replay of an unknown payment route sends the stored bytes once through the signer with a fresh nonce', async (t) => {
  const s = await storedWorld(t, { status: 'settled_verified', stage: 'payment-observed' });
  const signs = () => s.w.state.signs.length;
  const lost = guardedConnector(() => { throw Object.assign(new Error('TEST-answer-lost'), { code: 'ECONNRESET' }); });
  await assert.rejects(s.client({ authentication: s.auth, connector: lost }).request(PATHS.payments, bodyFor(PATHS.payments)), e => e.answerClass === 'unknown');
  await assert.rejects(s.client({ authentication: s.auth, connector: lost }).request(PATHS.payments, bodyFor(PATHS.payments)), errorCode(HELD));
  assert.deepEqual([signs(), lost.sent.length], [1, 1]);
  const answered = guardedConnector((init) => s.reply(init));
  await s.client({ authentication: s.auth, connector: answered, readbackReplay: true }).request(PATHS.payments, bodyFor(PATHS.payments));
  assert.deepEqual([signs(), answered.sent.length], [2, 1]);
  assert.equal(answered.sent[0].body, lost.sent[0].body);
  assert.notEqual(nonce(answered.sent[0]).nonce, nonce(lost.sent[0]).nonce);
  assert.equal(s.record(PATHS.payments).lastClass, 'result');
});
