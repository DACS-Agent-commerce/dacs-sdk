// Enforces that wallets sign transactions only when the target node reports
// `forks.osDenomination.activated === true` and every signed amount, fee and
// balance edit is canonical decimal OS text.

/** Refusal code when the node does not report the OS denomination fork active or signed amounts are not canonical OS text. */
export const OS_DENOMINATION_REQUIRED = 'os_denomination_required';

/** Canonical non-negative integer decimal OS string (no leading zeros, signs or whitespace). */
export const OS_AMOUNT_TEXT = /^(?:0|[1-9][0-9]*)$/;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function defaultError(message, cause) {
  return Object.assign(new Error(message, cause === undefined ? undefined : { cause }), { code: OS_DENOMINATION_REQUIRED });
}

/** True when `value` is canonical non-negative decimal OS text. */
export const isCanonicalOsText = (value) => typeof value === 'string' && OS_AMOUNT_TEXT.test(value);

/** True only when a `getNetworkInfo` reply explicitly reports `forks.osDenomination.activated === true`. */
export const isOsDenominationActive = (info) => isObject(info) && isObject(info.forks) && isObject(info.forks.osDenomination) && info.forks.osDenomination.activated === true;

/**
 * Throws `os_denomination_required` unless `info` reports `forks.osDenomination.activated === true`.
 * Uses `errorFactory(message, cause)` when supplied so callers keep their own error class.
 */
export function assertOsDenominationActive(info, { errorFactory = defaultError, cause } = {}) {
  if (!isOsDenominationActive(info)) {
    throw errorFactory('the node does not report the OS denomination fork as active; nothing was signed', cause);
  }
  return info;
}

/**
 * Awaits `readNetworkInfo()` and verifies `forks.osDenomination.activated === true`.
 * Any error, timeout, missing field, malformed value or `false` flag rejects with
 * `os_denomination_required`, keeping the original error as `cause`.
 */
export async function requireOsDenominationActive(readNetworkInfo, { errorFactory = defaultError } = {}) {
  let info;
  try {
    info = await readNetworkInfo();
  } catch (cause) {
    throw errorFactory('the node could not confirm that the OS denomination fork is active; nothing was signed', cause);
  }
  return assertOsDenominationActive(info, { errorFactory });
}

/**
 * True only when finalized transaction `content` carries canonical decimal OS text
 * for `amount`, all three `transaction_fee` components (`network_fee`, `rpc_fee`,
 * `additional_fee`), and every `balance` edit in `gcr_edits`.
 */
export function hasCanonicalOsSignedContent(content) {
  if (!isObject(content) || !isCanonicalOsText(content.amount)) return false;
  const fee = content.transaction_fee;
  if (!isObject(fee) || !isCanonicalOsText(fee.network_fee) || !isCanonicalOsText(fee.rpc_fee) || !isCanonicalOsText(fee.additional_fee)) return false;
  if (!Array.isArray(content.gcr_edits)) return false;
  return content.gcr_edits.every((edit) => isObject(edit) && (edit.type !== 'balance' || isCanonicalOsText(edit.amount)));
}

/**
 * Throws `os_denomination_required` unless finalized transaction `content` carries
 * canonical decimal OS text for its amount, fees and balance edits.
 */
export function assertCanonicalOsSignedContent(content, { errorFactory = defaultError } = {}) {
  if (!hasCanonicalOsSignedContent(content)) {
    throw errorFactory('signed transaction amounts, fees and balance edits must be canonical decimal OS text; nothing was signed');
  }
}
