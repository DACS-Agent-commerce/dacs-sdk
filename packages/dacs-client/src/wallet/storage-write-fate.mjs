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

export async function proveNeverExecuted(input) {
  try {
    return await proveStorageWriteNeverExecuted(input);
  } catch (error) {
    if (error?.code === FATE_UNPROVEN) throw new OperationError(FATE_UNPROVEN, FATE_UNPROVEN, undefined, { cause: error.cause });
    throw error;
  }
}
