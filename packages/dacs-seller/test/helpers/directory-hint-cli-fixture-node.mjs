// Unshipped test helper for the Directory hint's command tests: a signed Listing, and the TP-1 node `listing publish` runs against,
// counting the chain writes it receives. The node either holds that Listing's genuinely signed CREATE already (a confirmed earlier
// publication or an adoption), or is the client's scripted node, which confirms, applies and serves what it is sent (a new or
// resumed publication) and answers the keyless history scan with an empty history.
import { ENDPOINT, replayNode } from './seller-node-wallet-world.mjs';

// Loaded after the node world above installs the client's purchase-hold hook, as every module that reaches the client must be.
const { adoptedStageFields, publishedCreate, scriptedNode, signedListing } = await import('./listing-publish-world.mjs');

const callOf = (init) => (init?.body === undefined ? null : JSON.parse(init.body).params?.[0] ?? null);
// The keyless history scan's reads: the chain identity check and the prefix search (an exact-name search is a readback's).
const isScanRead = (call) => call?.message === 'getChainIdentity' || (call?.message === 'searchStoragePrograms' && call.data?.options?.exactMatch === false);

/**
 * A Listing of the seller `identity` (`{ address, claim, signBytes }`), built and signed as the kit builds one from `listing`, the
 * seller.json it describes. Resolves `{ listing, signedCreate, claim, reference }`: the signed Listing, the seller's signed CREATE
 * of it as a node holds it, the seller's claim, and `{ nativeAddress, transactionRef }`, the reference the production passive
 * reader reads back for it.
 */
export async function makeSignedDirectoryHintListing({ identity, listing }) {
  const signed = signedListing(listing, { signer: identity }).listing;
  const created = publishedCreate(signed);
  const { reference } = await adoptedStageFields(scriptedNode(created), signed);
  return { listing: signed, signedCreate: created.projection, claim: identity.claim, reference };
}

/**
 * Starts the node and resolves `{ endpoint, fetch, chainWrites(), node }`: `fetch` answers like the node, and `chainWrites()` is the
 * number of broadcasts it has received since it started, however they were answered. With `signed` (a makeSignedDirectoryHintListing
 * result) the node already holds that Listing's CREATE, and a broadcast is refused; without it, `stateFile` is where the node keeps
 * its chain (nonce, applied transactions and broadcasts), so a later process that starts it again sees what an earlier one sent.
 */
export function startDirectoryHintCliFixtureNode(t, { signed = null, stateFile } = {}) {
  const held = signed === null ? null : scriptedNode(publishedCreate(signed.listing));
  const chain = held === null ? replayNode(stateFile) : null;
  const scan = scriptedNode(null);
  let writes = 0, closed = false;
  const fixture = { endpoint: ENDPOINT, node: held ?? chain, chainWrites: () => writes };
  fixture.fetch = async (url, init) => {
    if (closed) throw new TypeError('TEST the Directory hint fixture node is closed');
    const call = callOf(init);
    if (call?.extra === 'broadcastTx') writes += 1;
    if (held !== null) return held.fetch(url, init);
    return (isScanRead(call) ? scan : chain).fetch(url, init);
  };
  t.after(() => { closed = true; });
  return fixture;
}
