// Unshipped child for a crash during adoption: runs `listing publish --data-dir <argv[2]>` through the dispatcher, as the bin
// does but with the test identity double, against a scripted node holding the seller's signed Listing. The process ends with
// status 86 right after the adopted 5-published.json is published, before the stage barrier and the report.
import { registerListingConfirmationTraps } from './listing-confirmation-trap.mjs';

registerListingConfirmationTraps({ crashAfterStage5: true });
const world = await import('./listing-publish-world.mjs');
const { identityDouble } = await import('./init-identity-fixture.mjs');
const { main } = await import('../../src/cli/main.mjs');

const dataDirectory = process.argv[2];
const node = world.scriptedNode(world.publishedCreate(world.signedListing(world.completeConfig(dataDirectory)).listing));
globalThis.fetch = node.fetch;
const status = await main(['listing', 'publish', '--data-dir', dataDirectory], { stdout: process.stdout, stderr: process.stderr, identity: identityDouble(world.SELLER_SEED) });
process.exit(status);
