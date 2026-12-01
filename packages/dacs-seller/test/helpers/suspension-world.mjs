// Unshipped test helper for operation suspensions: a Listing published through the production port's own anchor over the real
// seller session, finalized over the real KILL check of its data directory, with KILL, restart and effect counters; and the
// store's reads and the `seller-suspension:` stderr lines a test asserts on.
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { privateDataDirectory } from './seller-node-wallet-world.mjs';
import { listingWorld, publishListing } from './seller-publish-listing.mjs';

const { createStopCheck } = await import('../../src/kill-switch.mjs');
const { createOperationSuspensions, suspensionState } = await import('../../src/dacs/operation-suspension.mjs');

const SUSPENSION_LINE = 'seller-suspension: ';

/** The store over `dataDirectory`, for reading lanes back as a restarted host does; its clock is never read by a read. */
export const storeOver = (dataDirectory) => createOperationSuspensions({ dataDirectory, now: () => 0 });

/** The `suspensionState` items of `dataDirectory` for `operationId`. */
export const itemsFor = async (dataDirectory, operationId) => (await suspensionState(dataDirectory)).filter((item) => item.operationId === operationId);

/**
 * Captures process.stderr while the test runs and resolves the `seller-suspension:` diagnostics written so far as parsed objects.
 * The original writer is restored when the test ends.
 */
export function suspensionLines(t) {
  const lines = [];
  const write = process.stderr.write;
  process.stderr.write = (chunk, ...rest) => {
    for (const line of String(chunk).split('\n')) if (line.startsWith(SUSPENSION_LINE)) lines.push(JSON.parse(line.slice(SUSPENSION_LINE.length)));
    return write.call(process.stderr, chunk, ...rest);
  };
  t.after(() => { process.stderr.write = write; });
  return lines;
}

/**
 * A Listing published through the port's own anchor over the real session (`listingWorld`, traced), in a private data directory
 * whose KILL entry the host's stop check reads. Resolves `{ world, listing, directory, kill(), unkill(), publish(), effects() }`:
 * `publish({ beforePass })` runs the anchor's publish with an always-true check and settles to `{ value }` or `{ error }`;
 * `beforePass()` runs inside the caller check the anchor asks last, right before it opens the CREATE pass. `effects()` counts
 * the log's transaction signatures, confirmTx and broadcastTx so far. `world.restart()` restarts the host's stages over the
 * same directory, with the same stop check.
 */
export async function killableListingWorld(t) {
  const directory = privateDataDirectory(t);
  const opened = await listingWorld(t, { directory, stopped: createStopCheck(directory) });
  const kill = join(directory, 'KILL');
  const effects = () => ['sign', 'node:confirmTx', 'node:broadcastTx'].map((name) => opened.world.trace.events().filter((event) => event === name).length);
  return { ...opened, directory, effects,
    kill: () => writeFileSync(kill, ''),
    unkill: () => rmSync(kill, { force: true }),
    publish({ beforePass = null } = {}) {
      // The anchor asks the caller's check before it stores the intent and again, last, before the pass opens.
      let asked = 0;
      const authorize = () => { asked += 1; if (asked === 2) beforePass?.(); return true; };
      return publishListing(opened.world, opened.listing, () => true, { authorize }).then((value) => ({ value }), (error) => ({ error }));
    } };
}
