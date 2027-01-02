// Through publish over the real seller session: the Listing artifact published by the production port's own anchor, its
// CREATE pass traced read by read and stop by stop, the authorized control, and each lane's current-authorization binding
// moved during the broadcast's last awaits.
import test, { describe } from 'node:test';
import { windowDeployment } from './helpers/asked-line-deployment.mjs';
import assert from 'node:assert/strict';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { T0, jsonResponse, ok, replayNode } from './helpers/seller-node-wallet-world.mjs';
import { GATED_PHASES, assertCalibratedTail, assertOwnRefusal } from './helpers/seller-publish-trace.mjs';
import { assertTransmittedOnce, authorizedControl, createOperationOf, listingWorld, publishListing } from './helpers/seller-publish-listing.mjs';
import { losingNode } from './helpers/lost-write-node.mjs';
import { dueDrop } from './helpers/dropped-create.mjs';
import { seedPendingCreate } from './helpers/seller-publish-seeder.mjs';

const { currentAuthorizationFor } = await import('../src/devnet-demo/create-pass.mjs');
const { OperationError } = await import('../src/operations.mjs');
const guard = await import('../src/kit-operation-guard.mjs');
const { fixtureListing } = await import('./fixtures/listings.mjs');
const { nativeWalletLaneKey } = await import('../../dacs-client/src/wallet/effect-history.mjs');

const countOf = (events, name) => events.filter((event) => event === name).length;
// The effects a recovery could make: a transaction or RPC-authentication signature and an execute stage.
const RECOVERY_EFFECTS = Object.freeze(['sign', 'rpc-sign', 'node:confirmTx', 'node:broadcastTx']);

// Asserts that after `since` the world made no kit read and none of the recovery's effects.
function assertNoRecovery(world, since) {
  const events = world.trace.events().slice(since);
  assert.deepEqual(['kit-read', ...RECOVERY_EFFECTS].map((name) => countOf(events, name)), [0, 0, 0, 0, 0], events.join(' '));
}

// A finalized traced world whose Listing CREATE is left pending, so its one resend is eligible. Resolves the world, its
// session, the Listing input, the CREATE's hash and the log index after the seeding.
async function pendingWorld(t) {
  const node = Object.assign(replayNode(), { version: '1.0.0-rc.35', room10: true });
  const opened = await listingWorld(t, { node, options: windowDeployment(t) });
  const seedingSince = opened.world.trace.baseline();
  const { hash } = await seedPendingCreate(opened.world, opened.listing);
  await dueDrop(opened.world, hash);
  return { ...opened, hash, seedingSince, since: opened.world.trace.baseline() };
}

// Turns the kit's operation guard off; the test's cleanup turns it back on.
function guardOff(t) {
  guard.setKitOperationGuardForTest('off');
  t.after(() => guard.setKitOperationGuardForTest('testnet-tp1'));
}

describe('through publish over the real seller session: the boundary\'s failure vectors refuse, a withheld broadcast is never sent again automatically, a pass without the private check is withheld, a replaced owner and a changed or expired revision refuse, and the unchanged authorized control transmits once', () => {
  test('the unchanged authorized control transmits once', async (t) => {
    const { world, listing, answer, since } = await authorizedControl(t);
    assert.equal(answer.status, 'present', JSON.stringify(answer));
    assertTransmittedOnce(world, since);
    const verdict = await world.port.artifactAnchor.verifyReceipt({ ...listing, receipt: answer.receipt, signedProjection: answer.signedProjection });
    assert.equal(verdict, 'valid', 'the finalized receipt authenticates');
  });

  test('the boundary\'s failure vectors through the kit composition', async (t) => {
    // Each vector is set by the anchor's caller check on its second ask, the last step before runCreate starts, so the
    // anchor's own reads and the approval, which runs before the pass, have already passed. The kit pre-check refuses.
    await authorizedControl(t);
    for (const vector of FENCE_VECTORS) {
      let stopAnswer = () => false, asked = 0;
      const { world, session, listing } = await listingWorld(t, { stopped: () => stopAnswer() });
      const since = world.trace.baseline();
      const authorize = () => { asked += 1; if (asked === 2) stopAnswer = vector.arrange({ t, world }) ?? stopAnswer; return true; };
      const outcome = await outcomeOf(publishListing(world, listing, () => true, { authorize }));
      guard.setKitOperationGuardForTest('testnet-tp1');
      const events = world.trace.events().slice(since);
      assertOwnRefusal(outcome, vector.refusal, { trace: world.trace, since });
      assert.deepEqual({ approvals: countOf(events, 'approve'), signs: countOf(events, 'sign'), kitReads: countOf(events, 'kit-read') }, { approvals: 1, signs: 0, kitReads: vector.kitReads },
        `${vector.name}: the approval was asked once, nothing was signed and S = ${vector.kitReads}`);
      assert.equal((await intentOf(session, listing))?.stage, 'intent', `${vector.name}: the intent stays askable`);
    }
  });

  test('a CREATE whose broadcast is dispatch-withheld makes zero automatic transmissions after the stop clears and after restart, and the next seller CREATE reports the held number', async (t) => {
    const control = await authorizedControl(t);
    const index = control.world.trace.clientFinalCheckIndex('broadcastTx');
    assert.ok(index < control.world.trace.finalStopIndex('broadcastTx'), 'the client\'s final check comes before the gate\'s final stop');

    let stopping = false;
    const { world, session, listing } = await listingWorld(t, { stopped: () => stopping });
    const since = world.trace.baseline();
    world.trace.stopAt('broadcastTx', () => { stopping = true; }, { index });
    const outcome = await outcomeOf(publishListing(world, listing, () => true));
    const states = await historyStates(session);
    assert.ok(!states.some(({ state }) => state === 'dispatch-unknown'), `no unknown dispatch: ${JSON.stringify(states)}`);
    const withheld = states.filter(({ state }) => state === 'dispatch-withheld');
    assert.equal(withheld.length, 1, `one withheld dispatch: ${JSON.stringify(states)}`);
    assertOwnRefusal(outcome, 'writes_stopped', { trace: world.trace, since, allow: { sign: 1, 'node:confirmTx': 1 }, historyCause: withheld[0].cause });

    // The intent and lane failed as withheld. Repairing the interrupted
    // lane cannot prove an end on the build without an execution window.
    const { transport } = session, laneKey = nativeWalletLaneKey(transport.pins, session.address);
    const intents = [...await transport.journal.entries()].filter(([key]) => key.startsWith('devnet/native-transfer/')).map(([, row]) => row);
    assert.equal(intents.length, 1, 'one transport intent');
    const { hash } = intents[0];
    for (const row of [intents[0], await transport.journal.get(laneKey)]) assert.deepEqual({ stage: row?.stage, failure: row?.failure }, { stage: 'failed', failure: { withheld: true } });
    const { failure, ...started } = await transport.journal.get(laneKey);
    await transport.journal.put(laneKey, { ...started, stage: 'broadcast-started' });
    const observed = await transport.binding({ phase: 'readback', address: session.address, hash });
    assert.deepEqual({ disposition: observed.disposition, resolved: observed.resolved, noResend: observed.noResend }, { disposition: 'failed', resolved: false, noResend: true });
    const repaired = await transport.journal.get(laneKey);
    assert.deepEqual({ stage: repaired?.stage, failure: repaired?.failure }, { stage: 'failed', failure }, 'readback repaired the interrupted lane write');

    stopping = false;
    const after = world.trace.baseline();
    for (const when of ['after the stop clears', 'after restart']) {
      if (when === 'after restart') await world.restart();
      const read = await world.port.artifactAnchor.read(listing);
      const again = await outcomeOf(publishListing(world, listing, () => true));
      for (const answer of [read, again]) assert.equal(answer.status, 'indeterminate', `${when}: ${JSON.stringify(answer)}`);
      assertNoTransmission(world, after, when);
    }
    const other = { logicalAddress: 'dacs1:listing:fixture-report-b:1', artifact: fixtureListing(world.signer, { now: T0, listingId: 'fixture-report-b' }), artifactKind: 'Listing' };
    const next = await outcomeOf(publishListing(world, other, () => true));
    assert.deepEqual([next.status, next.reason], ['indeterminate', `wallet-number-held: the unsent Listing ${hash} holds account number 1 and has not been proven unrun (failed); no approval was asked`],
      'the prior source lane\'s failed disposition refused it');
    assertOwnRefusal(next, 'wallet-number-held');
    assert.equal(next.noResend, true);
    assert.ok(next.reason.includes(hash));
    assert.match(next.reason, /holds account number 1 and has not been proven unrun \(failed\); no approval was asked/);
    assertNoTransmission(world, after, 'the next seller CREATE');
  });

  test('a pass without the private check is withheld', async (t) => {
    // The control's calibrated tail shows the kit's own check runs before the gate's: either one alone would refuse here.
    await authorizedControl(t);
    for (const [name, answer] of [['an answer of false', () => false], ['a promise of true', () => Promise.resolve(true)]]) {
      const { world, listing } = await listingWorld(t);
      const since = world.trace.baseline();
      // The anchor asks the check before it opens the pass, where no kit read has run yet, and is answered true: the pass's own check
      // is the one that must withhold.
      const check = () => (countOf(world.trace.events().slice(since), 'kit-read') === 0 ? true : answer());
      const outcome = await outcomeOf(publishListing(world, listing, check));
      assertOwnRefusal(outcome, 'context_authorization_refused', { trace: world.trace, since });
      assertSignPhaseRefusal(world, since, name);
    }
  });

  test('a check that does not answer true after the approval is refused under its own code before any pass opens, with nothing signed and the intent askable', async (t) => {
    for (const [name, answer, code] of [['an answer of false', () => false, 'not-authorized'], ['a promise of true', () => Promise.resolve(true), 'not-authorized'],
      ['a throw with its own code', () => { throw Object.assign(new Error('TEST-check-failed'), { code: 'TEST-check-failed' }); }, 'TEST-check-failed']]) {
      const { world, session, listing } = await listingWorld(t);
      const since = world.trace.baseline();
      // The ask ahead of the approval answers true; the anchor's ask after it, before the pass, does not.
      const check = () => (countOf(world.trace.events().slice(since), 'approve') === 0 ? true : answer());
      const outcome = await outcomeOf(publishListing(world, listing, check));
      assertOwnRefusal(outcome, code, { trace: world.trace, since });
      const events = world.trace.events().slice(since);
      assert.deepEqual({ approvals: countOf(events, 'approve'), signs: countOf(events, 'sign'), kitReads: countOf(events, 'kit-read') }, { approvals: 1, signs: 0, kitReads: 0 },
        `${name}: the approval was asked once, nothing was signed and no pass opened`);
      assert.equal((await intentOf(session, listing))?.stage, 'intent', `${name}: the intent stays askable`);
    }
  });

  test('a replaced owner and a changed or expired revision refuse before signing over the real session, with zero signatures and transmissions', async (t) => {
    const control = await authorizedControl(t);
    const index = control.world.trace.finalStopIndex('sign');
    for (const change of OWNER_AND_REVISION_CHANGES) {
      const { world, listing } = await listingWorld(t);
      let owned = true, current = 'TEST-revision-1';
      const held = () => { if (!owned) throw new OperationError('TEST-owner-replaced', 'TEST the job is held by another owner'); return true; };
      const check = currentAuthorizationFor({ held, revision: { expected: 'TEST-revision-1', current: () => current } });
      const since = world.trace.baseline();
      // The change lands inside the gate's final stop check of the sign phase; the checks right after it see it.
      world.trace.stopAt('sign', () => { if (change.owner) owned = false; else current = change.revision; }, { index });
      const outcome = await outcomeOf(publishListing(world, listing, check));
      assertOwnRefusal(outcome, change.refusal, { trace: world.trace, since });
      assertSignPhaseRefusal(world, since, change.refusal);
    }
  });
});

// Each vector set at the anchor's caller check, on its second ask. `arrange` changes the world there and may return the stop check's new answer;
// `refusal` is the kit pre-check's code and `kitReads` the admission reads it made.
const FENCE_VECTORS = Object.freeze([
  { name: 'the guard turned off', refusal: 'kit_operation_guard_off', kitReads: 0, arrange: ({ t }) => { guardOff(t); } },
  { name: 'stopped', refusal: 'seller_stopped', kitReads: 0, arrange: () => () => true },
  { name: 'a throwing stop check', refusal: 'stop_check_failed', kitReads: 0, arrange: () => () => { throw new Error('TEST-stop-check-failed'); } },
  { name: 'a stop check answering a string', refusal: 'stop_check_invalid', kitReads: 0, arrange: () => () => 'TEST-not-a-boolean' },
  // The approval hold reads the stop check synchronously, so after the approval an answer that is not exactly false ends it.
  { name: 'a stop check answering a promise of false', refusal: 'write-fee-cap', kitReads: 0, arrange: () => () => Promise.resolve(false) },
  { name: 'another chain\'s authority', refusal: 'tp1_connection_unverified', kitReads: 1, arrange: ({ world }) => { answerAsOtherChain(world.node); } },
]);

// The sign phase's changes made from the gate's final stop check: the job hold refusing, the bound revision moving, and the
// revision gone.
const OWNER_AND_REVISION_CHANGES = Object.freeze([
  { owner: true, refusal: 'TEST-owner-replaced' },
  { revision: 'TEST-revision-2', refusal: 'job_revision_changed' },
  { revision: null, refusal: 'job_revision_expired' },
]);

// A chain identity no approved record names.
const OTHER_CHAIN = 'd'.repeat(64);

// From now on the node answers every block read as another chain's node, and passes every other request on.
function answerAsOtherChain(node) {
  const previous = node.reply;
  node.reply = (row) => {
    const call = row.body?.params?.[0];
    if (call?.message !== 'getBlockByNumber') return previous?.(row);
    return jsonResponse(ok({ number: call.data.blockNumber, status: 'confirmed', hash: OTHER_CHAIN, content: { previousHash: OTHER_CHAIN } }));
  };
}

// The settled outcome of `promise`: its answer, or the error it rejected with.
const outcomeOf = (promise) => promise.then((answer) => answer, (error) => error);

// The anchor's retained intent of `listing`'s address in `session`'s artifact journal.
async function intentOf(session, listing) {
  const rows = [...await session.artifactJournal.entries()].map(([, row]) => row);
  return rows.find((row) => row?.input?.logicalAddress === listing.logicalAddress);
}

// The state and cause code of each record the client's effect history keeps in `session`'s transport journal.
async function historyStates(session) {
  const rows = [...await session.transport.journal.entries()].map(([, row]) => row);
  return rows.filter((row) => typeof row?.state === 'string').map(({ state, cause }) => ({ state, cause: cause?.code ?? null }));
}

// Asserts that after `since` the world asked no approval and made no signature or execute stage.
function assertNoTransmission(world, since, when) {
  const events = world.trace.events().slice(since);
  assert.deepEqual(['approve', ...RECOVERY_EFFECTS].map((name) => countOf(events, name)), [0, 0, 0, 0, 0], `${when}: ${events.join(' ')}`);
}

// Asserts that the CREATE after `since` refused in its sign phase's synchronous run: S = 1, F(sign) = 1, no signature. The
// pass carries the approval hold, so its final stop check is followed by the hold's own check before the kit's.
function assertSignPhaseRefusal(world, since, name) {
  const events = world.trace.events().slice(since), read = events.lastIndexOf('kit-read');
  assert.equal(countOf(events, 'kit-read'), 2, `${name}: S = 1 and F(sign) = 1`);
  assert.deepEqual(events.slice(read + 1).filter((event) => ['stop', 'ca', 'sign'].includes(event)).slice(0, 3), ['stop', 'stop', 'ca'],
    `${name}: the kit's check right after the final stop check refused: ${events.join(' ')}`);
}

// Each job lane's current-authorization binding, built the way its caller builds it over a test hold and revision. `bind()`
// resolves `{ check, move }`: the pass check and the move of the bound fact that makes it refuse.
const LANE_BINDINGS = Object.freeze([
  { name: 'delivery SettlementEvidence', refusal: 'settlement_collision', moved: 'the settlement credit collides', cuts: ['stop'], bind() {
    let collided = false;
    const held = () => { if (collided) throw new OperationError('settlement_collision', 'TEST settlement credit is bound to another settlement'); return true; };
    return { check: currentAuthorizationFor({ held, revision: null }), move: () => { collided = true; } };
  } },
  { name: 'commitment', refusal: 'job_revision_changed', moved: 'the bound revision moves', cuts: ['authority', 'stop'], bind() {
    let current = 'TEST-revision-1';
    return { check: currentAuthorizationFor({ held: () => true, revision: { expected: 'TEST-revision-1', current: () => current } }), move: () => { current = 'TEST-revision-2'; } };
  } },
  ...['seller-role Vet', 'buyer-role Vet'].map((name) => ({ name, refusal: 'not-pending', moved: 'the purchase-open check answers false', cuts: ['authority', 'stop'], bind() {
    let open = true;
    const held = () => { if (open !== true) throw new OperationError('not-pending', 'TEST the purchase is no longer pending'); return true; };
    return { check: currentAuthorizationFor({ held, revision: null }), move: () => { open = false; } };
  } })),
]);

// These tests prove the pass plumbing: the session pass's last synchronous check runs after the broadcast's final await and
// sees a change made during it. The check is built here, not by a real caller; the callers' own checks are tested elsewhere.
for (const lane of LANE_BINDINGS) {
  for (const cut of lane.cuts) {
    test(`over the real session the ${lane.name} binding from currentAuthorizationFor refuses ${lane.refusal} with zero broadcasts when ${lane.moved} during the broadcast's final ${cut} await`, async (t) => {
      const control = await authorizedControl(t);
      assert.equal(control.answer.status, 'present', JSON.stringify(control.answer));
      const index = control.world.trace.finalStopIndex('broadcastTx');

      const { world, listing } = await listingWorld(t);
      const { check, move } = lane.bind();
      const refusals = [];
      const observed = () => { try { return check(); } catch (error) { refusals.push(error.code); throw error; } };
      const since = world.trace.baseline();
      let outcome;
      if (cut === 'authority') {
        const hold = world.trace.holdKitRead('broadcastTx');
        const publishing = publishListing(world, listing, observed);
        await hold.reached;
        move();
        hold.release();
        outcome = await publishing;
      } else {
        world.trace.stopAt('broadcastTx', move, { index });
        outcome = await publishListing(world, listing, observed);
      }
      const operationId = createOperationOf(world.trace, since);
      const windows = world.trace.createWindows(operationId, { since });
      assertCalibratedTail(windows, { phases: ['sign', 'confirmTx'], approvalHold: true });
      const broadcastPhase = windows.broadcastTx.filter((event) => !event.startsWith('node:'));
      assert.equal(broadcastPhase.filter((event) => event === 'kit-read').length, 1, 'F(broadcastTx) = 1');
      // After the final stop check, the kit's synchronous check reads the stop once for the approval hold, then its own check refuses.
      assert.deepEqual(broadcastPhase.slice(broadcastPhase.indexOf('kit-read') + 1), ['stop', 'stop', 'ca'], 'the check right after the final stop check refused');
      assert.deepEqual(refusals, [lane.refusal], 'the lane\'s binding refused once, in the broadcast\'s synchronous run');
      // The broadcast phase's refusal reaches the anchor as the client's own code for a dispatch that did not complete.
      assertOwnRefusal(outcome, 'outcome_unknown', { trace: world.trace, since, allow: { sign: 1, 'node:confirmTx': 1 } });
    });
  }
}

// With the guard off the anchor still reads a retained CREATE back, passively; only a recovery's execution is refused.
describe('with the guard off, passive retained readback remains available and every CREATE or recovery execution refuses before its effect', () => {
  test('with the guard off, a resend-enabled read and a resend-enabled retained read of a pending retained CREATE read it back only: no recovery stage, no RPC-authentication signature and no runCreate read', async (t) => {
    const { world, session, listing, hash, since } = await pendingWorld(t);
    guardOff(t);
    let asked = 0;
    const authorizeResend = () => { asked += 1; return true; };
    const answers = [await world.port.artifactAnchor.read(listing, { resend: true, authorizeResend }),
      await world.port.artifactAnchor.readRetained({ logicalAddress: listing.logicalAddress, artifactKind: 'Listing' }, { resend: true, authorizeResend })];
    for (const answer of answers) assert.equal(answer.status, 'indeterminate', `the CREATE reads back as still pending: ${JSON.stringify(answer)}`);
    assert.equal(asked, 0, 'the resend check was never asked');
    assert.equal(await session.artifactJournal.get(`demo/recovery/${hash}`), undefined, 'no recovery row');
    assertNoRecovery(world, since);
  });

  test('a guard turned off after resend eligibility refuses kit_operation_guard_off before any recovery read, and no try is counted', async (t) => {
    const { world, session, listing, hash } = await pendingWorld(t);
    let flippedAt = null;
    const authorize = () => { guardOff(t); flippedAt = world.trace.baseline(); return true; };
    const outcome = await publishListing(world, listing, () => true, { authorize }).then((answer) => answer, (error) => error);
    assert.notEqual(flippedAt, null, 'the resend check was asked and turned the guard off');
    assertOwnRefusal(outcome, 'kit_operation_guard_off');
    assert.equal(await session.artifactJournal.get(`demo/recovery/${hash}`), undefined, 'no recovery row');
    assert.equal((await session.transport.journal.get(`devnet/native-transfer/${hash}`)).storageWriteTries.count, 0, 'no try is counted');
    assertNoRecovery(world, flippedAt);
  });
});

describe('zero signatures and transmissions on the CREATE lanes and recovery for a mainnet-labelled, self-approved or approved-but-refused record; the approved record signs and transmits once on each', () => {
  test('the approved record signs and transmits once on the Listing CREATE and on the CREATE recovery', async (t) => {
    const { world, session, listing, hash, seedingSince, since } = await pendingWorld(t);
    const { profile } = world.stages.binding;
    assert.deepEqual({ chainIdentity: profile.chainIdentity, pinVersion: profile.pinVersion },
      { chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, pinVersion: TP1_APPROVED_IDENTITY_RECORD.pinVersion }, 'the stages are bound over the approved record');
    // The seeded CREATE: one admission read and one refresh read per gated phase, signed and transmitted once.
    const seeding = world.trace.events().slice(seedingSince, since);
    assert.deepEqual(['sign', 'node:confirmTx', 'node:broadcastTx', 'rpc-sign'].map((name) => countOf(seeding, name)), [1, 1, 1, 0], 'the seeding transmitted once');
    const seeded = world.trace.createWindows(createOperationOf(world.trace, seedingSince), { since: seedingSince });
    assert.deepEqual(['S', ...GATED_PHASES].map((window) => countOf(seeded[window], 'kit-read')), [1, 1, 1, 1], 'S = 1 and F = 1 at each gated phase');
    const { networkBinding } = (await session.transport.journal.get(`devnet/native-transfer/${hash}`)).signedTransaction.content.data[1].metadata;
    assert.deepEqual({ network: networkBinding.network, chainIdentity: networkBinding.chainIdentity, pinVersion: networkBinding.pinVersion },
      { network: TP1_APPROVED_IDENTITY_RECORD.network, chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, pinVersion: TP1_APPROVED_IDENTITY_RECORD.pinVersion },
      'the signed CREATE carries the approved record\'s network binding');

    // The resend of the same input runs inside runCreate: its RPC-authentication signature precedes its confirmation.
    const recovery = `demo/recovery/${hash}`;
    const { node } = world, dropped = node.reply;
    node.reply = row => row.body?.params?.[0]?.extra === 'broadcastTx'
      ? jsonResponse({ result: 200, response: null, require_reply: false,
        extra: { confirmationBlock: 2, lastBlockNumber: 1, published: true, hash, disposition: 'mempool' } })
      : dropped(row);
    await publishListing(world, listing, () => true);
    const events = world.trace.events().slice(since), details = world.trace.eventDetails().slice(since);
    assert.deepEqual(RECOVERY_EFFECTS.map((name) => countOf(events, name)), [0, 2, 1, 1], 'two RPC-authentication signatures, one confirmTx and one broadcastTx');
    const firstSign = events.indexOf('rpc-sign');
    assert.equal(details[firstSign].operationId, recovery, 'the RPC-authentication signature runs in the recovery\'s pass');
    assert.ok(firstSign < events.indexOf('node:confirmTx'), 'it comes before the recovery\'s confirmTx');
    const windows = world.trace.recoveryWindows(recovery, { since });
    assert.deepEqual(['S', 'confirm', 'resend'].map((window) => countOf(windows[window], 'kit-read')), [1, 1, 1], 'S = 1, F(confirm) = 1, F(resend) = 1');
    assert.equal((await session.artifactJournal.get(recovery))?.stage, 'issued', 'the recovery row ends issued');
    const [original] = node.broadcasts;
    assert.deepEqual(node.broadcasts, [original, original]);

    // Losing the single authorized resend does not authorize another. The
    // approved path now needs the complete proof and one fresh CREATE.
    node.reply = undefined;
    losingNode(world, { next: 'lands' });
    const publish = () => publishListing(world, listing, () => true);
    for (node.head of [12, 27]) {
      assert.equal((await publish()).status, 'indeterminate');
      assert.deepEqual(node.broadcasts, [original, original]);
      assert.equal(countOf(world.trace.events().slice(since), 'sign'), 0);
    }
    node.head = 28;
    const replaced = await publish();
    assert.equal(replaced.status, 'present', replaced.reason);
    assert.equal((await publish()).status, 'present');
    assert.equal(countOf(world.trace.events().slice(since), 'sign'), 1);
    assert.equal(node.broadcasts.length, 3);
    const replacement = node.broadcasts.at(-1);
    assert.notEqual(replacement.hash, hash);
    assert.equal(replacement.content.nonce, original.content.nonce);
    assert.deepEqual(replacement.content.data, original.content.data);
    assert.deepEqual([...node.applied.keys()], [replacement.hash]);
  });
});
