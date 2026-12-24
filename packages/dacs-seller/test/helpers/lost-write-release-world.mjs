// Unshipped test helper: a Listing world over the production wallet session, transport and journals, whose node loses writes and whose
// account numbers another program may use, on a clock the test moves. seller-node-wallet-world.mjs comes first: it installs the purchase
// hold before any wallet module loads.
import { T0 } from './seller-node-wallet-world.mjs';
import { losingNode, spendNumber } from './lost-write-node.mjs';
import { LISTING_ADDRESS, listingWorld, publishListing } from './seller-publish-listing.mjs';

const { fixtureListing } = await import('../fixtures/listings.mjs');
const { readHeldWrite } = await import('../../src/cli/held-write-report.mjs');

export const GAP = 10 * 60_000;
/** The options of a read that may send again and may release. */
export const active = { resend: true, authorizeResend: () => true };

/**
 * The world `w` of a Listing `w.listing` and the next write of another job, with `w.control` (losingNode) and `w.clock.time`.
 * `publish()` and `publishNext()` publish them, `read(options)` reads the Listing's kept CREATE, `lose()` publishes the Listing to a
 * node that loses it and resolves the signed write, and `spend()` lets another transaction use the wallet's next account number.
 * `effects()` counts the signatures and the broadcasts, `approvals()` the approvals asked; `rows(hash)` are the transport's rows of a
 * write, `signedAs(operation)` counts the transactions an operation id signed, `recovery(hash)` is a write's recovery row, `intent()` the Listing's intent, `held()` what the status command reads, and
 * `programs()` are the storage writes the chain holds. `options` go to listingWorld.
 */
export async function lostWorld(t, { next, notFound, options = {}, ...world } = {}) {
  const clock = { time: T0 }, made = await listingWorld(t, { ...world, options: { clock: { now: () => clock.time }, ...options } });
  const { world: base, listing } = made, { node } = base, control = losingNode(base, { ...(next ? { next } : {}), ...(notFound ? { notFound } : {}) });
  const nextInput = { logicalAddress: 'dacs1:listing:fixture-next:1', artifact: fixtureListing(base.signer, { now: T0, listingId: 'fixture-next' }), artifactKind: 'Listing' };
  const count = (name) => base.trace.events().filter((event) => event === name).length;
  const w = { world: base, node, control, clock, listing, address: `0x${base.signer.claim.slice('did:demos:agent:'.length)}`,
    publish: (options) => publishListing(base, listing, () => true, options),
    publishNext: () => publishListing(base, nextInput, () => true),
    read: (options = {}) => base.port.artifactAnchor.readRetained(listing, options),
    spend: () => spendNumber(node, w.address),
    effects: () => [count('sign'), node.broadcasts.length],
    approvals: () => count('approve'),
    rows: async (hash) => (await base.session.transport.journal.entries()).filter(([key, row]) => !key.startsWith('eb/') && row?.hash === hash).map(([, row]) => row),
    signedAs: async (operation) => new Set((await base.session.transport.journal.entries()).filter(([key, row]) => key.startsWith('eb/') && row?.state === 'signed' && row.operationId === operation).map(([, row]) => row.artifactHash)).size,
    recovery: (hash) => base.session.artifactJournal.get(`demo/recovery/${hash}`),
    intent: async () => [...await base.session.artifactJournal.entries()].map(([, row]) => row).find((row) => row?.input?.logicalAddress === LISTING_ADDRESS),
    held: () => readHeldWrite(base.directory),
    programs: () => [...node.applied.values()].filter((tx) => tx.content.type === 'storageProgram').map((tx) => tx.hash),
    async lose() {
      await w.publish();
      return structuredClone(node.broadcasts.at(-1));
    } };
  return w;
}
