// Unshipped test child: builds the production wallet-session port in the directory given as the first argument, over the scripted
// node kept in the state file given as the second, and kills itself with SIGKILL at the cut given as the third:
// - 'deciding': when the kit's manual approval asks the operator about the Listing CREATE the child publishes;
// - 'approved': as soon as the policy approved the job's commitment CREATE (its sign line appended), before its create pass.
import { replayNode, T0 } from './seller-node-wallet-world.mjs';
import { walletSessionWorld } from './seller-wallet-session-world.mjs';

const [directory, stateFile, cut] = process.argv.slice(2);
// The child is killed, so the worlds' cleanups never run: a test context whose after() keeps nothing.
const noCleanup = { after() {} };
const killNow = () => process.kill(process.pid, 'SIGKILL');

if (cut === 'deciding') {
  const { railAuthority } = await import('./effect-path-controls.mjs');
  const { createDevnetDemoListingPublisher } = await import('../../src/devnet-demo/listing.mjs');
  const { fixtureListing } = await import('../fixtures/listings.mjs');
  const world = await walletSessionWorld(noCleanup, { directory, node: replayNode(stateFile), manualOperator: killNow });
  await world.finalize();
  const publish = createDevnetDemoListingPublisher({ anchor: world.port.artifactAnchor, sign: (bytes) => world.signer.signBytes(bytes),
    scanOwnListings: async () => ({ status: 'ok', anchors: [] }), loadRailResolution: railAuthority, runCreate: world.port.runCreate });
  const draft = fixtureListing(world.signer, { now: T0 });
  delete draft.signature;
  await publish(draft);
} else if (cut === 'approved') {
  const { jobCallerWorld } = await import('./seller-job-caller-world.mjs');
  const job = await jobCallerWorld(noCleanup, { directory, onDecided: (accepted) => { if (accepted === true) killNow(); }, world: { node: replayNode(stateFile) } });
  await job.commit();
} else throw new TypeError(`unknown cut ${cut}`);
