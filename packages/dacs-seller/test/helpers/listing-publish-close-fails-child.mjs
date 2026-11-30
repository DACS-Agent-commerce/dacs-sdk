// Unshipped child for the reader-close failure: runs `listing publish --data-dir <argv[2]>` through the dispatcher, as the bin
// does but with the test identity double, while the passive Listing reader's close() fails. It prints
// `{ status, stdout, stderr }` as one JSON line and then stays alive, still holding whatever it holds, until its stdin ends.
import { registerListingConfirmationTraps } from './listing-confirmation-trap.mjs';

registerListingConfirmationTraps({ closeFails: true });
const world = await import('./listing-publish-world.mjs');
const { identityDouble } = await import('./init-identity-fixture.mjs');
const { main } = await import('../../src/cli/main.mjs');

const dataDirectory = process.argv[2];
const node = world.scriptedNode(world.publishedCreate(world.signedListing(world.completeConfig(dataDirectory)).listing));
globalThis.fetch = node.fetch;
const stdout = world.sink(), stderr = world.sink();
const status = await main(['listing', 'publish', '--data-dir', dataDirectory], { stdout, stderr, identity: identityDouble(world.SELLER_SEED) });
process.stdout.write(`${JSON.stringify({ status, stdout: stdout.text, stderr: stderr.text })}\n`);
process.stdin.on('end', () => process.exit(0));
process.stdin.resume();
