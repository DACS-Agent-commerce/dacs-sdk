// Check the signed CREATE from its own reference block through the window
// after the higher of its signed and kept confirmation heights.
import { decodeDemosUnknownTransactionStatus } from '@kynesyslabs/dacs';
import { activeRig } from '@kynesyslabs/dacs/rig';
import { EXECUTION_WINDOW_BLOCKS, QUALIFIED_LEGACY_ROOM1_COMMIT, rpcEnvelope } from '@kynesyslabs/dacs/substrate';
import { boundedResolutionValue, resolveWithDeadline } from '../util/bounded-resolution.mjs';

/** Only a clean, writable legacy profile returns null. A numeric search span alone gives no proof of expiry. */
export function executionWindow() {
  const rig = activeRig(), build = rig?.readOnly === false ? rig.deployment.payload : undefined;
  return build?.dirty === false && build.commit === QUALIFIED_LEGACY_ROOM1_COMMIT ? null : EXECUTION_WINDOW_BLOCKS;
}

// Each node reply has a byte cap the source applies before decoding, a deadline,
// and decoded JSON budgets enforced here. A block lists at most this many hashes.
const BLOCK_READ_LIMITS = Object.freeze({ maxBytes: 1024 * 1024, timeoutMs: 10_000, maxValues: 65_536, maxDepth: 16, maxListEntries: 16_384 });
const STATUS_READ_LIMITS = Object.freeze({ maxBytes: 4096, timeoutMs: 10_000, maxValues: 64, maxDepth: 8, maxListEntries: 16 });
const INFO_READ_LIMITS = Object.freeze({ ...STATUS_READ_LIMITS, maxBytes: 16 * 1024, maxValues: 320, maxListEntries: 64 });

async function nodeEnvelope(readRpc, message, data, limits) {
  return boundedResolutionValue(await resolveWithDeadline((bounds) => readRpc('/', { method: 'nodeCall', params: [{ message, data }] }, bounds), limits), limits);
}

async function nodeRead(readRpc, message, data, limits) {
  const answer = await nodeEnvelope(readRpc, message, data, limits);
  return rpcEnvelope(answer, 200, extra => extra === null || extra === '') ? answer.response : null;
}

// The watch checks the reported rule once at the start of each scan.
// The separate proof compares fork states and activation heights at both ends.
async function reportsWindow(readRpc) {
  const info = await nodeRead(readRpc, 'getNetworkInfo', {}, INFO_READ_LIMITS);
  const forks = info?.forks;
  return typeof forks?.referenceBlockRoom10?.activated === 'boolean'
    && !Object.keys(forks).some(name => name.startsWith('referenceBlockRoom') && name !== 'referenceBlockRoom10');
}

// The hashes a confirmed block lists, or null when the node has no confirmed block at that number.
async function confirmedBlockHashes(readRpc, number) {
  const block = await nodeRead(readRpc, 'getBlockByNumber', { blockNumber: number }, BLOCK_READ_LIMITS);
  const listed = block?.content?.ordered_transactions;
  return block?.number === number && block.status === 'confirmed' && Array.isArray(listed) && listed.every((hash) => typeof hash === 'string') ? listed : null;
}

const forgotten = (envelope, through) => {
  const unknown = decodeDemosUnknownTransactionStatus(envelope);
  return unknown !== null && (unknown.checkedThroughBlock === null || unknown.checkedThroughBlock >= through);
};

/**
 * Checks one CREATE by hash, nonce and signed reference block. The pending readback must name that hash and carry
 * the kept confirmation height. The node must report the reference block rule and confirm the last block of the
 * window after the higher height. No block from the signed height through that last block may list the hash.
 * The account nonce must be lower and the final status unknown. A numbered search must reach that last block.
 * A listing, a used nonce or an included or failed status keeps the check pending for the rest of the watch.
 * A failed or malformed read proves nothing. Only a separate saved proof ends the hold.
 */
export function createWriteExclusionRule({ hash, nonce, signedReference, readRpc, readAccountNonce }) {
  let mayBeIncluded = false;
  return async (readback) => {
    const reference = readback?.hash === hash ? readback.referenceBlock : null, window = executionWindow();
    if (window === null || mayBeIncluded || !Number.isSafeInteger(nonce) || !Number.isSafeInteger(reference) || reference < 0) return null;
    if (!Number.isSafeInteger(signedReference) || signedReference < 0) return null;
    const last = Math.max(signedReference, reference) + window;
    if (!Number.isSafeInteger(last)) return null;
    try {
      if (!await reportsWindow(readRpc)) return null;
      // Read the last block before scanning the rest of the window.
      for (let number = last; number >= signedReference; number--) {
        const hashes = await confirmedBlockHashes(readRpc, number);
        if (hashes === null) return null;
        if (hashes.includes(hash)) { mayBeIncluded = true; return null; }
        // Keep the passive scan bounded. Disjoint windows need the transport's full proof.
        if (reference > signedReference + window) return null;
      }
      const account = await readAccountNonce();
      if (account.nonce >= nonce) { mayBeIncluded = true; return null; }
      if (account.blockHeight !== null && account.blockHeight < last) return null;
      const statusAnswer = await nodeEnvelope(readRpc, 'getTransactionStatus', { hash }, STATUS_READ_LIMITS);
      const status = statusAnswer?.result === 200 ? statusAnswer.response : null;
      if (status?.state === 'included' || status?.state === 'failed') { mayBeIncluded = true; return null; }
      if (!forgotten(statusAnswer, last)) return null;
      return `blocks ${signedReference} to ${last} do not list it, the account nonce ${account.nonce} has not reached its nonce ${nonce} and the status is unknown. The write remains held for readback`;
    } catch {
      return null;
    }
  };
}
