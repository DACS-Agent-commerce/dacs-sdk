// Unshipped test helper: the Listing artifact published directly through the production port's own anchor in a traced
// world over the real session, and the unchanged authorized control every through-publish row runs in a fresh world.
import assert from 'node:assert/strict';
import { T0 } from './seller-node-wallet-world.mjs';
import { walletSessionWorld } from './seller-wallet-session-world.mjs';
import { assertCalibratedTail, assertReadsClassified } from './seller-publish-trace.mjs';
import { railAuthority } from './effect-path-controls.mjs';

const { fixtureListing } = await import('../fixtures/listings.mjs');
const { createDevnetDemoListingPublisher } = await import('../../src/devnet-demo/listing.mjs');

/** The real Listing publisher over the world's current port: its own anchor and issued runCreate, and the world's traced signer. */
export const listingPublisher = (world) => createDevnetDemoListingPublisher({ anchor: world.port.artifactAnchor, runCreate: world.port.runCreate,
  sign: (bytes) => world.signer.sign(bytes), scanOwnListings: async () => ({ status: 'ok', anchors: [] }), loadRailResolution: railAuthority });

/** The fixture Listing draft of the world's seller at T0, without its signature: the publisher signs it. */
export function listingDraft(world) {
  const draft = fixtureListing(world.signer, { now: T0 });
  delete draft.signature;
  return draft;
}

/** The Listing's logical address the rows publish to. */
export const LISTING_ADDRESS = 'dacs1:listing:fixture-report:1';

/**
 * A finalized traced world (`walletSessionWorld(t, { trace: true, ...options })`) and its Listing input, signed by the world's
 * seller key at T0. Resolves `{ world, session, effectBoundary, listing }`.
 */
export async function listingWorld(t, options = {}) {
  const world = await walletSessionWorld(t, { trace: true, ...options });
  const { session, effectBoundary } = await world.finalize();
  return { world, session, effectBoundary, listing: { logicalAddress: LISTING_ADDRESS, artifact: fixtureListing(world.signer, { now: T0 }), artifactKind: 'Listing' } };
}

/**
 * The world's direct publish of `listing` with `check` as the pass's current-authorization check, through the trace's wrapper,
 * and `authorize` as the anchor's caller check (an always-true one by default). Resolves the anchor's answer.
 */
export const publishListing = (world, listing, check, { authorize = () => true } = {}) => world.port.artifactAnchor.publish({ ...listing, authorize,
  authorizeSigning: () => true, operationClass: 'job-create', currentAuthorization: world.trace.wrapCheck(check) });

/** The operation id of the CREATE pass the log shows after `since`: the one its transaction signature ran under. */
export const createOperationOf = (trace, since) => trace.eventDetails()[trace.events().indexOf('sign', since)]?.operationId;

/**
 * The unchanged authorized control in a fresh world: it transmits once, with S = 1, F = 1 at each gated phase and the
 * calibrated tail. Resolves the world, its Listing input, the publish answer, the log index before it and the pass's windows.
 */
export async function authorizedControl(t) {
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

/** Asserts the control's effects after `since`: one transaction signature, one confirmTx, one broadcastTx and no RPC-authentication signature. */
export function assertTransmittedOnce(world, since) {
  const events = world.trace.events().slice(since);
  assert.deepEqual(['sign', 'node:confirmTx', 'node:broadcastTx', 'rpc-sign'].map((name) => events.filter((event) => event === name).length), [1, 1, 1, 0]);
}
