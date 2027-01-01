// A seller's signed listing in a directory and on a node, read by the shipped listing verifier. `node` can be changed at any time.
import { registerHooks } from 'node:module';
import { contentHash } from '@kynesyslabs/dacs';
import { fixtureListing, fixtureLocator, summaryFor } from '../fixtures/listings.mjs';
const { createDirectoryClient } = await import('../../src/dacs/directory.mjs');
const { createDemosChainReader } = await import('../../src/dacs/chain.mjs');

// The shipped verifier refuses every payment rail while purchases are switched off. This copy alone reads the rail as the shipped
// display reader does, without that hold; its checks and reads are the shipped ones.
const src = (path) => new URL(`../../src/dacs/${path}`, import.meta.url).href;
const OPEN_VERIFIER = src('verification.mjs?listing-on-node');
const OPEN_LISTING = `export * from '${src('listing.mjs')}';
  import { validateListing as read, displayRailResolution } from '${src('listing-read-only.mjs')}';
  export const validateListing = (listing, options) => read(listing, { ...options, loadRailResolution: displayRailResolution });`;
registerHooks({ resolve: (specifier, context, next) => (context.parentURL === OPEN_VERIFIER && specifier === './listing.mjs'
  ? { url: `data:text/javascript,${encodeURIComponent(OPEN_LISTING)}`, shortCircuit: true } : next(specifier, context)) });
const { createListingVerifier } = await import(OPEN_VERIFIER);

/**
 * `node.answers` are the node's next answers to the storage read, one each; after them it gives `node.answer`, or the stored
 * listing when that is null. An answer is a function that returns a Response or throws. `node.reads` counts the storage reads,
 * `node.listed` is false for a listing the directory does not have, and `node.now` is the reader's time. `stored(change)` is the
 * node's normal answer with `change` applied.
 */
export function listingOnNode(seller, now, { listingId = 'TEST-listing' } = {}) {
  const listing = fixtureListing(seller, { listingId, now });
  return { ...storedListingOnNode(listing, seller.address, now),
    changedListing: fixtureListing(seller, { listingId, now, title: 'TEST changed' }) };
}

export function storedListingOnNode(listing, owner, now) {
  const { listingId } = listing;
  const node = { answers: [], answer: null, reads: 0, listed: true, now };
  const summary = summaryFor(listing, fixtureLocator(listingId), { observedAt: now });
  const directory = createDirectoryClient({ origin: 'https://directory.example.test', fetchImpl: async (url) => Response.json(
    !new URL(url).pathname.endsWith('/listings') ? listing : node.listed ? { listings: [summary], total: 1 } : { listings: [], total: 0 }) });
  const stored = (change = {}) => () => Response.json({ success: true, data: listing, owner, programName: listingId, ...change });
  const chain = createDemosChainReader({ rpcUrl: 'https://rpc.example.test', network: 'testnet',
    fetchImpl: async () => { node.reads += 1; return (node.answers.shift() ?? node.answer ?? stored())(); } });
  return { node, stored, listing, contentHash: contentHash(listing),
    verify: createListingVerifier({ directory, chain, now: () => node.now }).verify };
}
