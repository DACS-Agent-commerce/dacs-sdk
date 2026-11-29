// Registers listing-confirmation-trap-hook.mjs for this process. Imported before any kit module loads, it turns the seller
// wallet session, the durable wallet journal and the artifact anchor factories into traps, so a Listing confirmation that
// reaches a wallet, a journal or the anchor's reads (which can write its journal and run recovery) fails and is recorded.
// With `closeFails`, the passive Listing reader's `close()` closes it and then rejects.
import { register } from 'node:module';

const source = (path) => new URL(`../../src/${path}`, import.meta.url).href;
const clientWallet = new URL(import.meta.resolve('@kynesyslabs/dacs-client/node-wallet'));
const TRAPPED = {
  [source('devnet-demo/seller-wallet-session.mjs')]: { createSellerWalletSession: 'trap' },
  [source('devnet-demo/artifact-anchor.mjs')]: { createDevnetDemoArtifactAnchor: 'trap' },
  [new URL('./durable-journal.mjs', clientWallet).href]: { openDurableWalletJournal: 'trap' },
};

/** Registers the traps; with `closeFails`, also the failing reader close. */
export function registerListingConfirmationTraps({ closeFails = false } = {}) {
  const substitutes = { ...TRAPPED };
  if (closeFails) substitutes[source('devnet-demo/passive-listing-reader.mjs')] = { createPassiveListingReader: 'close-fails' };
  register('./listing-confirmation-trap-hook.mjs', import.meta.url, { data: { substitutes } });
}

/** The names of the trapped factories called so far in this process. */
export const trappedCalls = () => [...(globalThis[Symbol.for('dacs.test.listingTraps')] ?? [])];
