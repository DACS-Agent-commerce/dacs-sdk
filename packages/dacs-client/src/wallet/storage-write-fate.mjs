// Thin caller over the shared proof in `@kynesyslabs/dacs/substrate`, preserving the client's OperationError refusal shape.
import {
  EXECUTION_WINDOW_BLOCKS,
  FATE_UNPROVEN,
  SAFETY_MARGIN_BLOCKS,
  includedInBlock,
  proveNeverExecuted as proveStorageWriteNeverExecuted,
  usedAccountNumber,
  writesSameLogicalAddress,
} from '@kynesyslabs/dacs/substrate';
import { OperationError } from '../client-errors.mjs';

export { EXECUTION_WINDOW_BLOCKS, FATE_UNPROVEN, SAFETY_MARGIN_BLOCKS, includedInBlock, usedAccountNumber, writesSameLogicalAddress };

// Why the write of a pending answer is still held, in the words of the proof. The answer itself keeps its members.
const reasons = new WeakMap();
export function noteHeld(answer, error) {
  if (error?.code === FATE_UNPROVEN && typeof error.cause?.message === 'string') reasons.set(answer, error.cause.message);
  return answer;
}
export const heldReason = answer => reasons.get(answer);

/**
 * The shared proof for one signed write of the client, a payment or a CREATE: its exact `hash`, the reference block signed with it
 * (`signedReference`), the highest one a confirmation named (`referenceBlock`) and the saved `closingBlock`. Bytes that name no reference
 * block and a write whose hash is not known stay unproven; the account number is never read, so it neither ends nor holds a write.
 */
export async function proveNeverExecuted(input) {
  try {
    return await proveStorageWriteNeverExecuted({ ...input, hash: input.hash ?? null, signedReference: input.signedReference ?? null });
  } catch (error) {
    if (error?.code === FATE_UNPROVEN) throw new OperationError(FATE_UNPROVEN, FATE_UNPROVEN, undefined, { cause: error.cause });
    throw error;
  }
}

/**
 * What stands at `storageAddress`, the address of the storage CREATE `hash`, once that CREATE is proven over. `read()` resolves the
 * node's program there and rejects with the kind `not-found` without one. Resolves `{numberUsedBy: null, sameLogicalAddress: false}`
 * for no program. A program there is another write's record of the same address: `sameLogicalAddress` is true and `numberUsedBy` the hash
 * the node names as its creation, or null when it names none. Any other answer rejects FATE_UNPROVEN.
 */
export async function writeAtAddress(read, { hash, storageAddress }) {
  const unclear = cause => new OperationError(FATE_UNPROVEN, FATE_UNPROVEN, undefined, { cause });
  let program;
  try { program = await read(); } catch (error) {
    if (error?.kind === 'not-found') return { numberUsedBy: null, sameLogicalAddress: false };
    throw unclear(error);
  }
  const creator = program?.createdByTx;
  if (program?.success !== true || program.storageAddress !== storageAddress
    || (typeof creator === 'string' && creator.toLowerCase() === hash)) {
    throw unclear(new Error(`the storage address of the signed write ${hash} has no clear answer`));
  }
  return { numberUsedBy: typeof creator === 'string' && /^[0-9a-f]{64}$/.test(creator) ? creator : null, sameLogicalAddress: true };
}
