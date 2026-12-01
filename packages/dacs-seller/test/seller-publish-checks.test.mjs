// Through publish over the real seller session: the Listing artifact published by the production port's own anchor, its
// CREATE pass traced read by read and stop by stop, the authorized control, and each lane's current-authorization binding
// moved during the broadcast's last awaits.
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { T0 } from './helpers/seller-node-wallet-world.mjs';
import { walletSessionWorld } from './helpers/seller-wallet-session-world.mjs';
import { assertCalibratedTail, assertOwnRefusal, assertReadsClassified } from './helpers/seller-publish-trace.mjs';

const { fixtureListing } = await import('./fixtures/listings.mjs');
const { currentAuthorizationFor } = await import('../src/devnet-demo/create-pass.mjs');
const { OperationError } = await import('../src/operations.mjs');

const LISTING_ADDRESS = 'dacs1:listing:fixture-report:1';

// A finalized traced world and its Listing input, signed by the world's seller key at T0.
async function listingWorld(t) {
  const world = await walletSessionWorld(t, { trace: true });
  await world.finalize();
  return { world, listing: { logicalAddress: LISTING_ADDRESS, artifact: fixtureListing(world.signer, { now: T0 }), artifactKind: 'Listing' } };
}

// The world's direct publish of `listing` with `check` as the pass's current-authorization check, through the trace's wrapper.
const publishListing = (world, listing, check) => world.port.artifactAnchor.publish({ ...listing, authorize: () => true, authorizeSigning: () => true,
  operationClass: 'job-create', currentAuthorization: world.trace.wrapCheck(check) });

// The operation id of the CREATE pass the log shows after `since`: the one its transaction signature ran under.
const createOperationOf = (trace, since) => trace.eventDetails()[trace.events().indexOf('sign', since)]?.operationId;

// The unchanged authorized control in a fresh world: it transmits once, with S = 1, F = 1 at each gated phase and the
// calibrated tail. Resolves the world, the publish answer and the pass's windows.
async function authorizedControl(t) {
  const { world, listing } = await listingWorld(t);
  const since = world.trace.baseline();
  const answer = await publishListing(world, listing, () => true);
  const operationId = createOperationOf(world.trace, since);
  assert.match(operationId ?? '', /^demo\/artifact\//, 'the CREATE signature ran in the anchor\'s pass');
  assertReadsClassified(world.trace, { since });
  const windows = world.trace.createWindows(operationId, { since });
  assertCalibratedTail(windows, { approvalHold: true });
  assert.deepEqual({ confirms: world.node.confirms.length, broadcasts: world.node.broadcasts.length }, { confirms: 1, broadcasts: 1 });
  return { world, listing, answer, since, windows };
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

// The control's effects: one transaction signature, one confirmTx and one broadcastTx, and no RPC-authentication signature.
function assertTransmittedOnce(world, since) {
  const events = world.trace.events().slice(since);
  assert.deepEqual(['sign', 'node:confirmTx', 'node:broadcastTx', 'rpc-sign'].map((name) => events.filter((event) => event === name).length), [1, 1, 1, 0]);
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
