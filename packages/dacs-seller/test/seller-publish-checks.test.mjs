// Through publish over the real seller session: the Listing artifact published by the production port's own anchor, its
// CREATE pass traced read by read and stop by stop, the authorized control, and each lane's current-authorization binding
// moved during the broadcast's last awaits.
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { GATED_PHASES, assertCalibratedTail, assertOwnRefusal } from './helpers/seller-publish-trace.mjs';
import { assertTransmittedOnce, authorizedControl, createOperationOf, listingWorld, publishListing } from './helpers/seller-publish-listing.mjs';
import { seedPendingCreate } from './helpers/seller-publish-seeder.mjs';

const { currentAuthorizationFor } = await import('../src/devnet-demo/create-pass.mjs');
const { OperationError } = await import('../src/operations.mjs');
const guard = await import('../src/kit-operation-guard.mjs');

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
  const opened = await listingWorld(t);
  const seedingSince = opened.world.trace.baseline();
  const { hash } = await seedPendingCreate(opened.world, opened.listing);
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
});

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

  test('a guard turned off after resend eligibility refuses kit_operation_guard_off before any recovery read, and the one resend stays unused', async (t) => {
    const { world, session, listing, hash } = await pendingWorld(t);
    let flippedAt = null;
    const authorize = () => { guardOff(t); flippedAt = world.trace.baseline(); return true; };
    const outcome = await publishListing(world, listing, () => true, { authorize }).then((answer) => answer, (error) => error);
    assert.notEqual(flippedAt, null, 'the resend check was asked and turned the guard off');
    assertOwnRefusal(outcome, 'kit_operation_guard_off');
    assert.equal(await session.artifactJournal.get(`demo/recovery/${hash}`), undefined, 'no recovery row: the one resend is unused');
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

    // The one resend of the same input runs inside runCreate: its RPC-authentication signature precedes its confirmation.
    const recovery = `demo/recovery/${hash}`;
    await publishListing(world, listing, () => true);
    const events = world.trace.events().slice(since), details = world.trace.eventDetails().slice(since);
    assert.deepEqual(RECOVERY_EFFECTS.map((name) => countOf(events, name)), [0, 2, 1, 1], 'two RPC-authentication signatures, one confirmTx and one broadcastTx');
    const firstSign = events.indexOf('rpc-sign');
    assert.equal(details[firstSign].operationId, recovery, 'the RPC-authentication signature runs in the recovery\'s pass');
    assert.ok(firstSign < events.indexOf('node:confirmTx'), 'it comes before the recovery\'s confirmTx');
    const windows = world.trace.recoveryWindows(recovery, { since });
    assert.deepEqual(['S', 'confirm', 'resend'].map((window) => countOf(windows[window], 'kit-read')), [1, 1, 1], 'S = 1, F(confirm) = 1, F(resend) = 1');
    assert.equal((await session.artifactJournal.get(recovery))?.stage, 'issued', 'the recovery row ends issued');
  });
});
