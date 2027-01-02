// A delayed close can span many turns. Each checkpoint belongs to one signed
// commitment, its confirmed heights, the observed chain and the closing block.
// A checkpoint covers only the blocks read so far. It never ends a hold.
import { StorageWriteFateError, onStorageWriteChain, progressRoute } from '@kynesyslabs/dacs/substrate';
import { activeRig } from '@kynesyslabs/dacs/rig';

const PER_TURN = 200, BATCH = 20;
const HASH = /^[0-9a-f]{64}$/;
// A window over 200 blocks rests on a saved prefix bound to network, chain identity, build, commitment hash, reference and closing block, every block linked to the one before; under the locks the last saved block, the closing block, the final window and the transaction's status and body are read again.
export const longWindow = (reference, close) => close.number - reference > PER_TURN;

export async function checkCommitmentBlocks({ reads, hash, reference, referenceBlock, closingBlock, start, needed,
  checked, checkpoint, build, pins, verify, signal, inspect }) {
  const scopeFor = (...route) => JSON.stringify(['linked-v2', pins.network, pins.chainIdentity, build, hash, reference, referenceBlock, closingBlock.number, closingBlock.hash, start.number, start.hash, ...route]);
  const scope = scopeFor(progressRoute(pins.endpoint, pins.chainIdentity));
  const read = async number => {
    const block = await reads.node('getBlockByNumber', { blockNumber: number });
    signal.throwIfAborted();
    if (block?.number !== number || block.status !== 'confirmed' || typeof block.hash !== 'string' || !HASH.test(block.hash)
      || !Array.isArray(block.content?.ordered_transactions)
      || !onStorageWriteChain(block, pins) || !onStorageWriteChain(block.content, pins)) throw new StorageWriteFateError(`block ${number} cannot be read`);
    for (const tx of block.content.ordered_transactions) {
      if (typeof tx !== 'string' || !/^(?:0x)?[0-9a-f]{64}$/i.test(tx)) throw new StorageWriteFateError(`block ${number} cannot be read`);
      if (tx.slice(-64).toLowerCase() === hash) throw new StorageWriteFateError(`block ${number} lists the commitment`);
      await inspect?.(tx.slice(-64).toLowerCase(), number);
    }
    if ((number === closingBlock.number && block.hash !== closingBlock.hash) || (number === start.number && block.hash !== start.hash)) {
      throw new StorageWriteFateError('the closing block changed');
    }
    return block;
  };

  let parent;
  if ((checked?.scope === scope || (!activeRig() && checked?.scope === scopeFor())) && Number.isSafeInteger(checked.number) && checked.number >= reference
    && checked.number <= closingBlock.number && HASH.test(checked.hash)) {
    const anchor = await read(checked.number);
    // A pre-route anchor can identify the restart block. It cannot certify
    // earlier reads on this endpoint. Rebuild under the normal per-turn cap.
    if (anchor.hash === checked.hash && checked.scope === scope) parent = anchor;
  }
  // Under the publication locks only a complete prefix can be used. Recheck
  // its closing hash and the whole final window before reading the hash again.
  if (!checkpoint && parent?.number !== closingBlock.number) return false;
  const first = parent ? parent.number + 1 : reference;
  const last = Math.min(closingBlock.number, first + PER_TURN - 1);
  const through = last === closingBlock.number ? needed : last;
  // Keep the normal one save per turn. On slow reads leave time for the
  // next batch, chain verification and the lock before the proof expires.
  let mark, savedAt = performance.now();
  for (let from = first; from <= through; from += BATCH) {
    const count = Math.min(BATCH, through - from + 1);
    const blocks = await Promise.all(Array.from({ length: count }, (_, i) => read(from + i)));
    for (const block of blocks) {
      if (parent && block.content.previousHash !== parent.hash) {
        throw new StorageWriteFateError(`block ${block.number} does not follow its predecessor`);
      }
      parent = block;
      if (block.number === last) mark = { scope, number: last, hash: block.hash };
    }
    // A slow turn may expire before all 200 heights. Keep only a verified
    // batch, under the same recheck as the final checkpoint of this turn.
    if (checkpoint && parent.number < last && performance.now() - savedAt >= 5000) {
      await verify();
      signal.throwIfAborted();
      await checkpoint({ scope, number: parent.number, hash: parent.hash });
      savedAt = performance.now();
    }
  }
  await verify();
  if (mark) await checkpoint(mark);
  return through === needed;
}
