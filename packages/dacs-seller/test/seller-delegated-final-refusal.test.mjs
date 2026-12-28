// The final refusal of a delegated command on a real delegated host that signs with the seller's real key: saved on its command
// row, then signed in its one form; answered with the same bytes on every repeat, after a restart, by another process and after a stop
// at each step. Every refusal that may still change is answered unsigned and leaves its row pending.
import test from 'node:test';
import Database from 'better-sqlite3';
import { createDemDeliveryContext } from '../src/dacs/dem-delivery-context-consumer.mjs';
import { provenUnsignedAbsence } from '../src/dacs/native-dem-delivery-consumer.mjs';
import { KIT_TP1_VET_MODE } from '../src/host.mjs';
import { HOST_CONTEXT_CALLBACKS } from './helpers/host-context-callbacks.mjs';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { withRigProfile } from '@kynesyslabs/dacs/rig';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { BROKEN_PROPOSALS, openPurchase, proposalCommand, realKeyPaidWorld, realKeyWorld, refusalText } from './helpers/real-key-command-world.mjs';

const { commandRows, commandOf, contextCommand, derivedOf, effectCommand, peerVerifies, proposeAndAnchor, mint, refused, send } = await import('./helpers/delegated-command-world.mjs');
const { privateDirectory, transportPath, withDatabase } = await import('./helpers/delegated-custody-fixture.mjs');
const { fakeNode, silentStderr } = await import('./helpers/rig-test-fixture.mjs');
const { assertUndecided, assertUnsigned } = await import('./helpers/undecided-answer.mjs');
const { SellerAgentError } = await import('../src/dacs/seller-agent.mjs');
const { SellerTransportError } = await import('../src/dacs/seller-transport-auth.mjs');

const CHILD = fileURLToPath(new URL('./helpers/final-refusal-child.mjs', import.meta.url));
const MISMATCH = BROKEN_PROPOSALS['another proposal hash'];
const rowOf = (w, requestId = 'TEST-proposal') => commandRows(w).find((row) => row.requestId === requestId);
// Asserts that `answer` is the signed final refusal `error` with `status`: its one text over its derived request, and a verifying signature.
async function signedRefusal(w, answer, { status, error }, leg) {
  assert.equal(answer.status, status, `${leg}: ${answer.text}`);
  const { request } = derivedOf(answer);
  assert.equal(answer.text, refusalText(request, error, answer.json.result.answer.message), leg);
  assert.equal(request.agreementHash, null, leg);
  assert.equal((await peerVerifies(w, answer)).principal, w.seller, leg);
}
const sameAnswer = (again, first, leg) => assert.deepEqual([again.status, again.text, again.derived], [first.status, first.text, first.derived], leg);
// Asserts that the row keeps `answer`'s text, `state` and, while pending, no signature.
const keeps = (row, answer, state, leg) => assert.deepEqual([row.state, row.status, row.text, row.derivedHeader, row.peerHeader !== null], [state, answer.status, answer.text, answer.derived, state === 'completed'], leg);

// Start a context with a provider that stops at its first Vet. The store decides whether the admission can end.
async function stoppedContext(t, outcome) {
  const w = await realKeyWorld(t), { context, contextChallenge } = DACS_SELLER_HTTP_PATHS;
  let starts = 0;
  const resolveBuyer = async () => {
    starts++;
    throw Object.assign(new Error('TEST the first Vet stopped'), { vetWriteUnknown: outcome === 'possible' });
  };
  const demDeliveryContext = createDemDeliveryContext({ authority: 'TEST-admission', vetMode: KIT_TP1_VET_MODE, resolveBuyer, resolveSeller: resolveBuyer,
    ...HOST_CONTEXT_CALLBACKS, withheldVet: async () => outcome === 'withheld' });
  const artifactAnchor = { ...w.options.artifactAnchor, unsignedProof: async () => outcome === 'decline' ? provenUnsignedAbsence('TEST declined') : null,
    readRetained: async () => ({ status: 'indeterminate', reason: 'TEST Vet awaiting readback' }) };
  const restart = () => w.again({ demDeliveryContext, artifactAnchor });
  await restart();
  const s = await mint(w), command = contextCommand(s, context, 'TEST-context');
  assert.equal((await send(w, contextCommand(s, contextChallenge, 'TEST-challenge'))).status, 200);
  const admission = () => withDatabase(w.path, (db) => JSON.parse(db.prepare('SELECT record FROM kit_context_admissions WHERE jobId = ?').get(s.jobId).record));
  assertUnsigned(await send(w, command), 'the provider stopped');
  assert.equal(starts, 1);
  return { w, s, command, restart, admission, starts: () => starts };
}

test('an aborted context stays closed across restart and answers its own command with a signed 409', async (t) => {
  const { w, s, command, restart, admission, starts } = await stoppedContext(t, 'decline');
  const aborted = admission();
  assert.deepEqual([aborted.state, aborted.compensation.proof], ['aborted', 'no-effect']);
  await restart();
  const answer = await send(w, command);
  await signedRefusal(w, answer, { status: 409, error: 'context_job_closed' }, 'the aborted context');
  keeps(rowOf(w, command.requestId), answer, 'completed');
  await restart();
  const replay = await send(w, command);
  sameAnswer(replay, answer, 'the saved refusal');
  assert.equal(replay.peer, answer.peer);
  const another = contextCommand(s, DACS_SELLER_HTTP_PATHS.context, 'TEST-next-context');
  await signedRefusal(w, await send(w, another), { status: 409, error: 'context_job_closed' }, 'a new request for the same job');
  assert.deepEqual(admission(), aborted);
  assert.equal(starts(), 1);
});

for (const outcome of ['decline', 'compensating']) {
  test(`three repeats after ${outcome} keep the same holds, signatures and writes`, async (t) => {
    const { w, s, command, admission, starts } = await stoppedContext(t, outcome);
    let signed = 0;
    w.key.signed = () => { signed++; };
    const first = await send(w, command);
    if (outcome === 'decline') await signedRefusal(w, first, { status: 409, error: 'context_job_closed' }, outcome);
    else assertUnsigned(first, outcome);
    assert.equal(signed, outcome === 'decline' ? 1 : 0);
    const counts = () => {
      const order = w.order(s.jobId);
      return [starts(), admission().holdId, order.hold.length, order.allocations, order.reservations.length, w.spy.signer.length,
        signed, order.writes.length, order.payments.length];
    };
    const before = counts();
    for (let repeat = 1; repeat <= 3; repeat++) {
      const again = await send(w, command);
      if (outcome === 'decline') assert.deepEqual([again.text, again.peer, again.derived], [first.text, first.peer, first.derived]);
      else assertUnsigned(again, outcome);
      assert.deepEqual(counts(), before, `repeat ${repeat}`);
    }
  });
}

test('the context command waits when the saved admission or either Vet proof cannot be read', async (t) => {
  const { w, command, admission } = await stoppedContext(t, 'decline');
  const record = admission(), prepare = Database.prototype.prepare;
  for (const fault of ['read failed', 'missing', 'buyer', 'seller']) {
    const read = t.mock.method(Database.prototype, 'prepare', function (sql) {
      if (!sql.startsWith('SELECT rev, record FROM kit_context_admissions')) return prepare.call(this, sql);
      return { get() {
        if (fault === 'read failed') throw new Error('TEST admission unavailable');
        if (fault === 'missing') return undefined;
        const copy = structuredClone(record);
        copy.compensation.evidence[fault === 'buyer' ? 0 : 1].kind = 'undetermined';
        return { rev: copy.rev, record: JSON.stringify(copy) };
      } };
    });
    try { assertUnsigned(await send(w, command), fault); } finally { read.mock.restore(); }
    const row = rowOf(w, command.requestId);
    assert.deepEqual([row.state, row.text, row.peerHeader], ['pending', null, null]);
  }
  await signedRefusal(w, await send(w, command), { status: 409, error: 'context_job_closed' }, 'both proofs');
});

for (const [outcome, state] of [['compensating', 'compensating'], ['withheld', 'running'], ['possible', 'running']]) {
  test(`a ${outcome} Vet keeps the context command unsigned and open`, async (t) => {
    const { w, command, admission, starts } = await stoppedContext(t, outcome);
    assert.equal(admission().state, state);
    assertUnsigned(await send(w, command), outcome);
    const row = rowOf(w, command.requestId);
    assert.deepEqual([admission().state, row.state, row.text, row.peerHeader, starts()], [state, 'pending', null, null, 1]);
    assert.equal(w.key.asked.includes('delegated-refusal'), false);
  });
}

for (const [name, { status, error, broken }] of Object.entries(BROKEN_PROPOSALS)) {
  test(`a proposal with ${name} is refused ${status} ${error}, signed, and every repeat gets the same bytes, also after a restart`, async (t) => {
    const w = await realKeyWorld(t), { s, request } = await openPurchase(w), command = proposalCommand(s, broken(request));
    w.reset();
    w.key.asked.length = 0;
    const first = await send(w, command);
    await signedRefusal(w, first, { status, error }, 'the first answer');
    keeps(rowOf(w), first, 'completed');
    assert.deepEqual([w.spy.dispatches, w.key.asked], [1, ['delegated-refusal']]);
    w.reset();
    const [again, twin] = await Promise.all([send(w, command), send(w, command)]);
    await w.again();
    const restarted = await send(w, command);
    for (const [leg, answer] of Object.entries({ again, twin, restarted })) {
      sameAnswer(answer, first, leg);
      assert.equal(answer.peer, first.peer, `${leg}: the stored signature`);
    }
    assert.equal(w.spy.dispatches, 0, 'the proposal is not run again');
    const good = await send(w, proposalCommand(s, request, 'TEST-good'));
    assert.equal(good.status, 200, `the job still takes its good proposal: ${good.text}`);
  });
}

test('a proposal whose draft no signing plan accepts, for a job that has its Agreement, is refused 422 peer_proposal_invalid, signed', async (t) => {
  const w = await realKeyWorld(t), s = await mint(w), { request, h } = await proposeAndAnchor(w, s);
  const proposal = { ...request.proposal, plan: { ...request.proposal.plan, draft: { TEST: 'no draft' } } };
  const command = effectCommand(s, DACS_SELLER_HTTP_PATHS.proposals, 'TEST-proposal', { ...request, proposal }, h);
  const first = await send(w, command);
  await signedRefusal(w, first, { status: 422, error: 'peer_proposal_invalid' }, 'the first answer');
  sameAnswer(await send(w, command), first, 'the repeat');
});

test('the refusal is on its row before the key is asked for a signature, and the row is complete only with one', async (t) => {
  const w = await realKeyWorld(t), { s, request } = await openPurchase(w);
  const seen = [];
  w.key.stop = () => seen.push(rowOf(w));
  w.key.signed = () => seen.push(rowOf(w));
  const answer = await send(w, proposalCommand(s, MISMATCH.broken(request)));
  await signedRefusal(w, answer, MISMATCH, 'the answer');
  assert.equal(seen.length, 2);
  for (const row of seen) keeps(row, answer, 'pending');
  keeps(rowOf(w), answer, 'completed');
});

// Each stop by name: where it is made, whether the refusal is already on its row, and so how often the retry runs the proposal.
const STOPS = [
  ['before the refusal is saved', { transaction: 4, saved: false }],
  ['between the save and the signature', { stop: true, saved: true }],
  ['between the signature and the completion of the row', { transaction: 5, saved: true }],
];
for (const [name, { transaction, stop, saved }] of STOPS) {
  test(`a stop ${name}: nothing signed is sent, and the next start signs ${saved ? 'exactly the saved bytes' : 'the refusal it then saves'}`, async (t) => {
    const w = await realKeyWorld(t), { s, request } = await openPurchase(w), command = proposalCommand(s, MISMATCH.broken(request));
    w.reset();
    if (stop) w.key.stop = () => { throw new Error('TEST the process stops'); };
    else w.faults.transaction = (n) => { if (n === transaction) throw new Error('TEST the process stops'); };
    const stopped = await send(w, command);
    assert.deepEqual([stopped.status, stopped.peer, stopped.derived], [503, null, null], stopped.text);
    const kept = rowOf(w);
    assert.deepEqual([kept.state, kept.text !== null, kept.peerHeader], ['pending', saved, null]);
    w.key.stop = null;
    w.faults.transaction = null;
    await w.again();
    w.reset();
    const answer = await send(w, command);
    await signedRefusal(w, answer, MISMATCH, 'after the restart');
    if (saved) assert.deepEqual([answer.text, answer.derived], [kept.text, kept.derivedHeader], 'the saved bytes');
    assert.equal(w.spy.dispatches, saved ? 0 : 1);
    keeps(rowOf(w), answer, 'completed');
    sameAnswer(await send(w, command), answer, 'the repeat');
  });
}

test('a seller process killed between the save and the signature: another process over the same files signs exactly the saved bytes', async (t) => {
  const dataDirectory = privateDirectory(t), file = join(privateDirectory(t), 'command.json');
  const child = spawnSync(process.execPath, [CHILD, dataDirectory, file], { encoding: 'utf8', env: process.env, timeout: 60000 });
  assert.deepEqual([child.signal, existsSync(file)], ['SIGKILL', true], child.stderr);
  const command = JSON.parse(readFileSync(file, 'utf8'));
  const [kept] = withDatabase(join(dataDirectory, 'transport', 'transport.sqlite'), (db) => db.prepare('SELECT * FROM delegated_command_requests WHERE requestId = ?').all(command.requestId));
  assert.deepEqual([kept.state, kept.status, kept.peerHeader], ['pending', 409, null]);
  const w = await realKeyWorld(t, { dataDirectory });
  w.reset();
  const answer = await send(w, command);
  await signedRefusal(w, answer, MISMATCH, 'the other process');
  assert.deepEqual([answer.text, answer.derived, w.spy.dispatches], [kept.text, kept.derivedHeader, 0]);
  sameAnswer(await send(w, command), answer, 'the repeat');
});

test('once the stored signature has run out, the same saved refusal is signed again, before and after the row is complete', async (t) => {
  const w = await realKeyWorld(t), { s, request } = await openPurchase(w), command = proposalCommand(s, MISMATCH.broken(request));
  w.key.stop = () => { throw new Error('TEST the process stops'); };
  assert.equal((await send(w, command)).status, 503);
  w.key.stop = null;
  const kept = rowOf(w);
  w.clock.time += 31_000;
  w.reset();
  const first = await send(w, command);
  await signedRefusal(w, first, MISMATCH, 'the pending row, past its request\'s expiry');
  assert.equal(first.text, kept.text);
  w.clock.time += 31_000;
  const renewed = await send(w, command);
  await signedRefusal(w, renewed, MISMATCH, 'the completed row, past its signature\'s expiry');
  sameAnswer(renewed, first, 'the same refusal');
  assert.notEqual(renewed.peer, first.peer);
  assert.equal(w.spy.dispatches, 0);
});

test('a saved text that is not the final refusal of its own signed request is never signed', async (t) => {
  const w = await realKeyWorld(t), { s, request } = await openPurchase(w), command = proposalCommand(s, MISMATCH.broken(request));
  w.key.stop = () => { throw new Error('TEST the process stops'); };
  assert.equal((await send(w, command)).status, 503);
  w.key.stop = null;
  const kept = rowOf(w), carried = derivedOf({ derived: kept.derivedHeader }).request;
  const save = (text) => withDatabase(w.path, (db) => db.prepare('UPDATE delegated_command_requests SET text = ? WHERE requestId = ?').run(text, kept.requestId));
  for (const [leg, status, text] of [
    ['another request ID', 403, refusalText({ ...carried, requestId: 'TEST-another' }, MISMATCH.error, MISMATCH.error)],
    ['a refusal that may still change', 503, refusalText(carried, 'operation_uncertain', 'operation_uncertain')],
    ['one space more', 503, `${kept.text} `],
  ]) {
    save(text);
    const answer = await send(w, command);
    assert.deepEqual([answer.status, answer.peer, answer.derived, rowOf(w).state], [status, null, null, 'pending'], leg);
  }
  save(kept.text);
  await signedRefusal(w, await send(w, command), MISMATCH, 'the saved text');
});

// The refusal `input` gives the mount to sign, with `hash` as the context scope hash of its text and derived header.
function textWithScopeHash(input, hash) {
  const { request, result } = JSON.parse(input.text), { envelope } = derivedOf({ derived: input.refusal.derivedHeader }), changed = { ...request, contextScopeHash: hash };
  if (hash === undefined) delete changed.contextScopeHash;
  const derivedHeader = Buffer.from(canonicalize({ envelope, request: changed }), 'utf8').toString('base64url');
  return { ...input, text: canonicalize({ request: changed, result }), refusal: { ...input.refusal, derivedHeader } };
}
const heldScopeHash = (input, hash) => ({ ...input, refusal: { ...input.refusal, contextScopeHash: hash } });

for (const [name, hash] of [['another', 'e'.repeat(64)], ['a malformed', 'none'], ['no', undefined]]) {
  test(`with ${name} context scope hash nothing is signed: for a new refusal, for one saved before, and once a stored signature has run out`, async (t) => {
    const w = await realKeyWorld(t), { s, request } = await openPurchase(w), command = proposalCommand(s, MISMATCH.broken(request));
    let signatures = 0;
    w.key.signed = () => { signatures++; };
    const changes = [['in the text', textWithScopeHash], ['held by the seller', heldScopeHash]];
    if (name !== 'another') changes.push(['in both', (input) => heldScopeHash(textWithScopeHash(input, hash), hash)]);
    // Sends the command once per change; each time the key signs nothing, the answer is unsigned and the row stays as it is.
    const unsigned = async (path, statusOf = () => 503) => {
      for (const [where, change] of changes) {
        const before = rowOf(w), made = signatures;
        w.faults.answer = (input) => change(input, hash);
        const answer = await send(w, command);
        w.faults.answer = null;
        assert.deepEqual([answer.status, answer.peer, answer.derived, signatures], [statusOf(where), null, null, made], `${path}, ${where}: ${answer.text}`);
        if (before !== undefined) assert.deepEqual(rowOf(w), before, `${path}, ${where}`);
      }
    };
    w.reset();
    await unsigned('the first send and its repeats');
    const kept = rowOf(w);
    assert.deepEqual([kept.state, kept.status, kept.peerHeader, w.spy.dispatches], ['pending', MISMATCH.status, null, 1]);
    const first = await send(w, command);
    await signedRefusal(w, first, MISMATCH, 'the saved refusal');
    assert.deepEqual([first.text, signatures], [kept.text, 1]);
    w.clock.time += 31_000;
    // The archived signature of the completed row is over its text, so another text is refused before the key is asked.
    await unsigned('the completed row', (where) => (where === 'held by the seller' ? 503 : 403));
    sameAnswer(await send(w, command), first, 'the completed row, signed again');
    assert.deepEqual([signatures, w.spy.dispatches], [2, 1]);
  });
}

test('the key gets the context scope hash of the seller\'s own capability row, on the first signature and on every later one', async (t) => {
  const w = await realKeyWorld(t), { s, request } = await openPurchase(w), command = proposalCommand(s, MISMATCH.broken(request));
  const held = { capabilityDigest: sha256Hex(command.capability), contextScopeHash: s.scope.contextScopeHash };
  const row = withDatabase(w.path, (db) => db.prepare('SELECT scope FROM seller_delegated_capabilities WHERE capabilityDigest = ?').get(held.capabilityDigest));
  assert.equal(JSON.parse(row.scope).contextScopeHash, held.contextScopeHash);
  w.key.stop = () => { throw new Error('TEST the process stops'); };
  assert.equal((await send(w, command)).status, 503, 'the new refusal');
  w.key.stop = null;
  const kept = rowOf(w), save = ({ text, derivedHeader }) => withDatabase(w.path, (db) => db.prepare('UPDATE delegated_command_requests SET text = ?, derivedHeader = ? WHERE requestId = ?').run(text, derivedHeader, kept.requestId));
  const changed = textWithScopeHash({ text: kept.text, refusal: kept }, 'e'.repeat(64));
  save({ text: changed.text, derivedHeader: changed.refusal.derivedHeader });
  refused(await send(w, command), 503, 'operation_uncertain', 'the pending row with another hash in its text');
  save(kept);
  await signedRefusal(w, await send(w, command), MISMATCH, 'the pending row');
  w.clock.time += 31_000;
  await signedRefusal(w, await send(w, command), MISMATCH, 'the completed row');
  assert.deepEqual(w.key.evidence, [held, held, held, held]);
});

test('a final refusal is not signed once its live check fails, as under another network, and its row keeps it for the next request', async (t) => {
  const w = await realKeyWorld(t), { s, request } = await openPurchase(w), command = proposalCommand(s, MISMATCH.broken(request)), node = await fakeNode(t);
  // Runs its argument as work that was started under the profile of another network.
  const underAnotherNetwork = await withRigProfile(node.options.out, () => AsyncLocalStorage.snapshot(), silentStderr());
  let signatures = 0;
  w.key.signed = () => { signatures++; };
  const unsigned = async (path, made) => {
    for (const [leg, live] of [['a check that answers false', () => false], ['the host\'s own check under another network', (own) => underAnotherNetwork(own)]]) {
      let asked = 0;
      w.key.live = (own) => { asked++; return live(own); };
      const answer = await send(w, command);
      w.key.live = null;
      assert.deepEqual([answer.status, answer.peer, answer.derived, asked, signatures], [503, null, null, 1, made], `${path}, ${leg}: ${answer.text}`);
    }
  };
  w.reset();
  await unsigned('the new refusal and the saved one', 0);
  const kept = rowOf(w);
  assert.deepEqual([kept.state, kept.status, kept.peerHeader], ['pending', MISMATCH.status, null]);
  const first = await send(w, command);
  await signedRefusal(w, first, MISMATCH, 'the seller\'s own network');
  assert.equal(first.text, kept.text);
  w.clock.time += 31_000;
  await unsigned('the completed row, past its signature\'s expiry', 1);
  sameAnswer(await send(w, command), first, 'the seller\'s own network again');
  assert.deepEqual([signatures, w.spy.dispatches], [2, 1]);
});

const agentError = (code, status) => new SellerAgentError(code, 'TEST refusal', status);
// Sends the good proposal of a job of its own per `[leg, error]` to an agent that throws `error`, asserts the unsigned answer and the
// pending row, a repeat included, then runs `after({ leg, s, request, n })` with the agent's own proposal run back in place.
async function temporaryRefusals(w, legs, after) {
  for (const [index, [leg, error]] of legs.entries()) {
    const n = index + 1, { s, request } = await openPurchase(w, n), command = proposalCommand(s, request, `TEST-${n}`);
    const receive = w.base.agent.receiveProposal;
    w.base.agent.receiveProposal = async () => { throw error; };
    try {
      for (const time of ['first', 'repeat']) {
        const answer = await send(w, command), row = rowOf(w, `TEST-${n}`);
        assert.deepEqual([answer.status >= 400, answer.peer, answer.derived], [true, null, null], `${leg}, ${time}: ${answer.text}`);
        assert.deepEqual([row.state, row.text, row.peerHeader], ['pending', null, null], `${leg}, ${time}`);
      }
    } finally { w.base.agent.receiveProposal = receive; }
    await after({ leg, s, request, n });
  }
  assert.equal(w.key.asked.includes('delegated-refusal'), false, 'no final refusal is asked of the key');
}

test('a refusal after which the same proposal can still be accepted is answered unsigned and leaves its row pending', async (t) => {
  const w = await realKeyWorld(t);
  await temporaryRefusals(w, [
    ['no room for another job', agentError('peer_job_capacity', 429)],
    ['the seller\'s own settings', agentError('session_not_admitted', 409)],
    ['a job another buyer holds', agentError('job_taken', 409)],
    ['an admission that cannot be read', agentError('session_admission_unavailable', 503)],
  ], async ({ leg, s, request, n }) => {
    const accepted = await send(w, proposalCommand(s, request, `TEST-new-${n}`));
    assert.equal(accepted.status, 200, `${leg}: ${accepted.text}`);
  });
});

test('a proposal whose outcome is unknown is answered unsigned and leaves its row pending', async (t) => {
  const w = await realKeyWorld(t);
  await temporaryRefusals(w, [
    ['a stop', agentError('seller_stopped', 503)],
    ['a code the seller does not know', agentError('TEST_unknown', 409)],
    ['a refusal in the middle of the work', new SellerTransportError('peer_proposal_mismatch', 409)],
    ['an error with no code', new Error('TEST unreadable')],
  ], async () => {});
});

test('a refusal settled at the seller and stopped before it is saved stays unsigned for its request, and a new request gets it signed', async (t) => {
  const { status, error, broken } = BROKEN_PROPOSALS['a bundle another key signed'];
  const w = await realKeyWorld(t), { s, request } = await openPurchase(w), command = proposalCommand(s, broken(request));
  w.reset();
  w.faults.transaction = (n) => { if (n === 4) throw new Error('TEST the process stops'); };
  assert.equal((await send(w, command)).status, 503);
  w.faults.transaction = null;
  await w.again();
  const answer = await send(w, command);
  assert.deepEqual([answer.status, answer.peer, answer.derived, rowOf(w).state, rowOf(w).text], [503, null, null, 'pending', null], answer.text);
  await signedRefusal(w, await send(w, proposalCommand(s, broken(request), 'TEST-new')), { status, error }, 'the new request');
});

test('a broken proposal whose request runs out before its refusal is saved is answered 408, unsigned, and stays pending', async (t) => {
  const w = await realKeyWorld(t), { s, request } = await openPurchase(w), command = proposalCommand(s, MISMATCH.broken(request));
  w.reset();
  w.faults.transaction = (n) => { if (n === 4) throw new Error('TEST the process stops'); };
  assert.equal((await send(w, command)).status, 503);
  w.faults.transaction = null;
  w.clock.time += 31_000;
  for (const leg of ['the retry', 'the next one']) {
    const answer = await send(w, command);
    assert.deepEqual([answer.status >= 400, answer.peer, answer.derived], [true, null, null], `${leg}: ${answer.text}`);
    assert.deepEqual([rowOf(w).state, rowOf(w).text], ['pending', null], leg);
  }
});

test('a permanent body mismatch is signed while a command awaiting its commitment stays open', async (t) => {
  const w = await realKeyWorld(t), s = await mint(w), { request, h } = await proposeAndAnchor(w, s);
  const { commitments, payments, state, bundleRequest } = DACS_SELLER_HTTP_PATHS, payment = { jobId: s.jobId, txHash: 'a'.repeat(64) };
  w.key.asked.length = 0;
  // The last member is the row's state: a command whose Agreement has no commitment yet is refused before its request is signed.
  for (const [leg, command, left, error] of [
    ['a commitment for another job', effectCommand(s, commitments, 'TEST-commit', { jobId: s.jobId.replace(/.$/, 'Z') }, h), 'completed', 'peer_job_mismatch'],
    ['a state read for another Agreement', commandOf(s, { requestId: 'TEST-state', route: state, scope: { agreementHash: h },
      payload: { transportIdentity: { ...request.transportIdentity, agreementHash: 'f'.repeat(64) } } }), 'completed', 'peer_agreement_mismatch'],
    ['a payment before its commitment', effectCommand(s, payments, 'TEST-pay', { ...payment, payerPayingKey: s.scope.buyer }, h), 'prepared'],
    ['a payment that names another payer', effectCommand(s, payments, 'TEST-payer', { ...payment, payerPayingKey: w.seller }, h), 'prepared'],
    ['a bundle request with a member more', effectCommand(s, bundleRequest, 'TEST-bundle', { jobId: s.jobId, TEST: 1 }, h), 'prepared'],
  ]) {
    const answer = await send(w, command), row = rowOf(w, command.requestId);
    if (error) {
      assert.deepEqual([answer.status, answer.json.result.answer.error, derivedOf(answer).request.agreementHash], [409, error, h], leg);
      assert.equal((await peerVerifies(w, answer)).principal, w.seller, leg);
      keeps(row, answer, left, leg);
      const again = await send(w, command);
      sameAnswer(again, answer, leg);
      assert.equal(again.peer, answer.peer, leg);
    } else {
      assert.deepEqual([answer.status >= 400, answer.peer, answer.derived], [true, null, null], `${leg}: ${answer.text}`);
      assert.deepEqual([row.state, row.text], [left, null], leg);
    }
  }
  assert.equal(w.key.asked.includes('delegated-refusal'), false);
});

test('on every command route only a final refusal is signed by the seller\'s real key, and the order, what is held for it and the wallet number stay as they are', async (t) => {
  const { contextChallenge, context, proposals, state, commitments, commitmentSignature, bundleRequest, bundleCountersignature, bundleBuyerCopy, payments } = DACS_SELLER_HTTP_PATHS;
  const w = await realKeyPaidWorld(t, { commitOnSignature: true }), s = await w.session(), covered = [], idOf = (kind, route) => `TEST-${kind}-${route.split('/').pop()}`;
  const done = async (route, payload) => {
    const answer = await w.command(s, { route, requestId: idOf('done', route), payload: payload ?? await w.payload(s, route) });
    assert.equal(answer.status, 200, `${route}: ${answer.text}`);
  };
  // Sends a command of `route` twice under one request ID, with `payload` or the world's own; `base` is the Base's answer to the first. A
  // request the seller admits is refused as seen before when it comes again; with `admitted` false it is refused, both times alike, before that.
  const undecided = async (route, base, { payload, admitted = true } = {}) => {
    const sent = { route, requestId: idOf('undecided', route), payload: payload ?? await w.payload(s, route) }, body = commandOf(s, { ...sent, scope: { agreementHash: s.agreementHash } });
    let before = w.order(s.jobId);
    for (const [leg, expected, first] of [['the first send', base, admitted], ['the same request again', admitted ? [409, 'peer_request_replayed'] : base, false]]) {
      w.key.asked.length = w.key.signed.length = 0;
      await assertUndecided(w, { body, answer: await w.command(s, sent), base: expected, before, first }, `${route}, ${leg}`);
      assert.deepEqual([w.key.asked.filter((purpose) => purpose !== 'discovery'), w.key.signed.filter((purpose) => purpose !== 'discovery')], [['refusal'], []], `${route}, ${leg}: the key is asked once and signs nothing`);
      const row = commandRows({ path: transportPath(w.native.dataDirectory) }).find(({ requestId }) => requestId === sent.requestId);
      assert.deepEqual([row.state, row.text, row.peerHeader], ['pending', null, null], `${route}, ${leg}`);
      before = w.order(s.jobId);
    }
    covered.push(route);
  };
  // A refused request whose body can never be accepted is settled before reservation.
  const final = async (route, error, payload) => {
    const sent = { route, requestId: idOf('final', route), payload }, before = w.order(s.jobId);
    w.key.asked.length = w.key.signed.length = 0;
    const first = await w.command(s, sent);
    for (const answer of [first, await w.command(s, sent)]) {
      assert.deepEqual([answer.status, answer.json.result.answer.error], [409, error], route);
      await w.verifyPeer(answer.text, answer.peerHeader);
      assert.deepEqual([answer.text, answer.peerHeader, answer.derivedHeader], [first.text, first.peerHeader, first.derivedHeader], route);
      assert.deepEqual(w.order(s.jobId), before, route);
    }
    const row = commandRows({ path: transportPath(w.native.dataDirectory) }).find(({ requestId }) => requestId === sent.requestId);
    assert.deepEqual([row.state, row.text, row.peerHeader], ['completed', first.text, first.peerHeader], route);
    for (const purposes of [w.key.asked, w.key.signed]) assert.deepEqual(purposes.filter(purpose => purpose !== 'discovery'), ['refusal'], route);
    covered.push(route);
  };
  await done(contextChallenge, {});
  await done(context, {});
  await final(contextChallenge, 'context_job_closed', {});
  await undecided(context, [503, 'seller_source_unavailable'], { payload: {}, admitted: false });
  w.interceptNextBaseCall('receiveProposal', async () => { throw agentError('session_not_admitted', 409); });
  await undecided(proposals, [409, 'session_not_admitted']);
  await done(proposals);
  const { transportIdentity } = await w.payload(s, proposals);
  await final(state, 'peer_agreement_mismatch', { transportIdentity: { ...transportIdentity, agreementHash: 'f'.repeat(64) } });
  const jobId = s.jobId.replace(/.$/, 'Z');
  await final(commitments, 'peer_job_mismatch', { jobId });
  await final(commitmentSignature, 'peer_job_mismatch', { ...await w.payload(s, commitmentSignature), jobId });
  await done(commitments);
  w.paymentTransfer(s);
  await undecided(bundleRequest, [422, 'not_delivered']);
  await undecided(bundleCountersignature, [503, 'bundle_finalization_unavailable']);
  await undecided(bundleBuyerCopy, [422, 'no_seller_copy'], { admitted: false });
  w.interceptNextBaseCall('submitDelegatedPayment', async () => { throw new Error('TEST the payment cannot be read'); });
  await undecided(payments, [503, 'operation_uncertain']);
  assert.deepEqual(covered.sort(), Object.values(DACS_SELLER_HTTP_PATHS).sort(), 'every command route');
});

test('a command refused before its request is signed gets an unsigned refusal and no row', async (t) => {
  const w = await realKeyWorld(t), { s, request } = await openPurchase(w);
  const noDraft = { ...request, proposal: { ...request.proposal, plan: { ...request.proposal.plan, draft: { TEST: 'no draft' } } } };
  refused(await send(w, proposalCommand(s, noDraft)), 422, 'peer_proposal_invalid', 'a first proposal with no draft');
  refused(await send(w, { ...proposalCommand(s, request), bodyHash: 'f'.repeat(64) }), 400, 'bad_request', 'another body hash');
  assert.equal(rowOf(w), undefined);
});

test('a completed closed context renews only the signature on its saved answer', async t => {
  const { w, command, starts } = await stoppedContext(t, 'decline');
  const first = await send(w, command);
  const closed = { status: 409, error: 'context_job_closed' };
  await signedRefusal(w, first, closed, 'the saved answer');
  w.clock.time += 31_000;
  w.reset();
  const renewed = await send(w, command);
  sameAnswer(renewed, first, 'the saved context outcome');
  assert.notEqual(renewed.peer, first.peer);
  await signedRefusal(w, renewed, closed, 'the renewed answer');
  assert.deepEqual([starts(), w.spy.dispatches], [1, 0]);
});

test('a completed closed context needs its abort proof even while the signature is current', async t => {
  const { w, command } = await stoppedContext(t, 'decline');
  const first = await send(w, command);
  await signedRefusal(w, first, { status: 409, error: 'context_job_closed' }, 'the saved answer');
  const prepare = Database.prototype.prepare;
  const missing = t.mock.method(Database.prototype, 'prepare', function (sql) {
    return sql.startsWith('SELECT rev, record FROM kit_context_admissions') ? { get: () => undefined } : prepare.call(this, sql);
  });
  try { assertUnsigned(await send(w, command), 'no admission'); } finally { missing.mock.restore(); }
  keeps(rowOf(w, command.requestId), first, 'completed');
  assert.equal((await send(w, command)).peer, first.peer);
});

test('a proposal keeps its command Agreement on a session refusal and uses the outcome for success and final refusal', async t => {
  const w = await realKeyWorld(t), s = await mint(w), { request, h, answer } = await proposeAndAnchor(w, s);
  const proposal = (id, body) => effectCommand(s, DACS_SELLER_HTTP_PATHS.proposals, id, body, h);
  assert.equal(derivedOf(answer).request.agreementHash, h);
  const invalid = { ...request.proposal, plan: { ...request.proposal.plan, draft: { TEST: 'no draft' } } };
  const final = await send(w, proposal('TEST-final', { ...request, proposal: invalid }));
  await signedRefusal(w, final, { status: 422, error: 'peer_proposal_invalid' }, 'the final refusal');
  const command = proposal('TEST-session', request);
  // The wire already holds this proposal. Its session can refuse the cached answer at revalidation.
  const check = t.mock.method(w.base.agent, 'revalidateCompletedAnswer', async () => { throw new SellerTransportError('context_session_terminal', 409); });
  const first = await send(w, command);
  check.mock.restore();
  assert.equal(check.mock.callCount(), 1);
  assert.deepEqual([first.status, first.json.result.answer.error], [409, 'context_session_terminal']);
  assert.equal(derivedOf(first).request.agreementHash, h);
  assert.equal(first.json.request.agreementHash, h);
  assert.equal((await peerVerifies(w, first)).principal, w.seller);
  sameAnswer(await send(w, command), first, 'the saved session refusal');
});
