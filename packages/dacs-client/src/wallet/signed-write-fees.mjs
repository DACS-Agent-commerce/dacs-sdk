// What a signed Demos write costs, and the limit bound to one purchase CREATE request.
// This module imports nothing, so the wallet transport can read a fee without loading the purchase hold.
const OS_PER_DEM = 1_000_000_000n;
/** Gas charged by the SDK for one signed transaction in OS. */
export const SDK_GAS_OS = OS_PER_DEM;
/** The three signed fees also reported in a confirmation's gas operation. */
export const FEE_MEMBERS = Object.freeze(['network_fee', 'rpc_fee', 'additional_fee']);

/** Returns canonical OS text for a signed OS string or whole DEM number, or null for an unreadable amount. */
export function signedFeeOs(value) {
  if (typeof value === 'string' && /^(?:0|[1-9][0-9]*)$/.test(value)) return value;
  return Number.isSafeInteger(value) && value >= 0 ? String(BigInt(value) * OS_PER_DEM) : null;
}

/** Returns the signed fees in OS without gas, or null if a member is unreadable. */
export function signedFeesOs(transactionFee) {
  const fees = FEE_MEMBERS.map((member) => signedFeeOs(transactionFee?.[member]));
  return fees.includes(null) ? null : fees.reduce((sum, fee) => sum + BigInt(fee), 0n);
}

// Bind the storage reservation to this bridge request only. An ordinary CREATE still checks its full debit.
const createLimits = new WeakMap();

/** Records the gas and fee limit for a purchase CREATE without changing the bytes sent to the wallet. */
export function bindCreateFeeCeiling(request, feeCeilingOs) {
  createLimits.set(request, feeCeilingOs);
}

/** Returns the limit bound to this exact request object, or undefined. */
export const createFeeCeilingOf = (request) => createLimits.get(request);
