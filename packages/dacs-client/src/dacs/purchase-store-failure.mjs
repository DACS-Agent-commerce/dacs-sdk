import { OperationError } from '../client-errors.mjs';

/** Error code reported when saving or reading the purchase store fails while closing or holding a payment. */
export const PURCHASE_STORE_FAILED_CODE = 'purchase_store_failed';
const PURCHASE_STORE_FAILED_MESSAGE = 'Saving the purchase state failed; the purchase and its wallet remain held.';

const storeFailures = new WeakSet();
const isObject = (value) => value !== null && (typeof value === 'object' || typeof value === 'function');

/** Returns whether `error` was marked as a purchase-store failure by this module. */
export const isPurchaseStoreFailure = (error) => isObject(error) && storeFailures.has(error);

/** Converts a purchase-store fault into a marked `purchase_store_failed` OperationError keeping `cause`. */
export function purchaseStoreFailure(cause) {
  if (isPurchaseStoreFailure(cause)) return cause;
  const error = new OperationError(PURCHASE_STORE_FAILED_CODE, PURCHASE_STORE_FAILED_MESSAGE, undefined, { cause });
  storeFailures.add(error);
  return error;
}

/** Runs a synchronous purchase-store call, marking any thrown error as a purchase-store failure. */
export function storeCall(run) {
  try { return run(); }
  catch (cause) { throw purchaseStoreFailure(cause); }
}

/** Runs `fn(check)` inside `transaction(db, ...)`, preserving check refusals thrown via `check` and marking store or commit faults. */
export function storeTransaction(transaction, db, fn) {
  const checkRefusals = new WeakSet();
  const check = (run) => {
    try { return run(); }
    catch (error) {
      if (!isPurchaseStoreFailure(error) && isObject(error)) checkRefusals.add(error);
      throw error;
    }
  };
  try {
    return transaction(db, () => fn(check));
  } catch (error) {
    if (isPurchaseStoreFailure(error) || checkRefusals.has(error)) throw error;
    throw purchaseStoreFailure(error);
  }
}
