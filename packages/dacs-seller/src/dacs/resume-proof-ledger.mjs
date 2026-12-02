// The seller's durable one-use ledger of explicit resume proofs: one file per used proof at <dataDirectory>/resume-proofs/<key>,
// linked into place once and never removed, so a proof stays used across a restart, a refused pass and its own expiry.
import { join } from 'node:path';
import { DEFAULT_HISTORY_IO, initHistory } from './effect-history.mjs';

const PROOF_KEY = /^[0-9a-f]{64}$/;

/**
 * The wire verifier's `ExplicitResumeLedger` under `<dataDirectory>/resume-proofs/`, through `io` (the effect history's by default):
 * `init()` makes and syncs the directory and its parent (initHistory); `claim(key, expiresAt, time)` syncs them again, then resolves
 * true for a newly published file for `key`, false when one exists, even with the same contents. Throws a TypeError for a key that is
 * not 64 lower-case hex characters, and the filesystem's error for a failed create or sync; a file linked before a failed sync stays.
 */
export function createResumeProofLedger({ dataDirectory, io = DEFAULT_HISTORY_IO }) {
  const directory = join(dataDirectory, 'resume-proofs');
  return Object.freeze({
    init: () => initHistory(directory, io),
    async claim(key, expiresAt, time) {
      if (typeof key !== 'string' || !PROOF_KEY.test(key)) throw new TypeError('a resume proof key is 64 lower-case hex characters');
      await initHistory(directory, io);
      return io.publish(join(directory, key), JSON.stringify({ key, expiresAt, claimedAt: time }), io.sync);
    },
  });
}
