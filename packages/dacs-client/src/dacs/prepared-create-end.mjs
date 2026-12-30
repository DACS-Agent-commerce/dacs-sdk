// A retirement mark names the request. It cannot identify a signed transaction.
import { OperationError } from '../client-errors.mjs';

const awaiting = new WeakMap();
/** Whether `error` says only that the proof is not complete. The hold stays, and the next submission asks for the proof again. */
export const awaitsProof = (error) => awaiting.has(error);

export const awaitsDelivery = (error) => awaiting.get(error) === 'delivery';

export function pendingDelivery(error) {
  awaiting.set(error, 'delivery');
  return error;
}

export function hold(missing, cause) {
  const error = new OperationError('agreement_delivery_unproven', `The wallet stays held: the host retired this request, but ${missing}`, undefined, { cause });
  awaiting.set(error, 'retirement');
  throw error;
}

// Keep the host's decision across retries. A block or an older account-number proof is not a transaction hash.
export async function provePreparedEnd(plan, { requestHash, persist, recheck }) {
  if (plan.closing === undefined) await persist({ ...plan, closing: { requestHash } });
  else if (plan.closing?.requestHash !== requestHash) hold('its saved closing block is unreadable or belongs to another request.');
  await recheck();
  hold('its transaction hash is unknown. The wallet needs proof that its key was never called.');
}

/**
 * What the host's `delivery` answer lacks to free a plan that is still prepared: null for no row, undefined for an answer that is missing
 * or unreadable. `requestHash` is the hash the purchase claimed.
 */
export function missingDelivery(delivery, requestHash) {
  const missing = delivery === null ? 'the host has no row for this Agreement request.'
    : delivery === undefined ? "the host's record of this Agreement request is missing or unreadable."
      : delivery.requestHash !== requestHash ? "the host's record names another request hash."
        : delivery.state === 'issued' ? 'the host retired this request before and now reports it as issued.'
          : "the host's record does not say that this Agreement request was retired.";
  return `The wallet stays held: ${missing}`;
}
