// What a signed Demos write costs, and the fee limit bound to one purchase write.
// This module imports nothing, so the wallet transport can read a fee without loading the purchase hold.
const OS_PER_DEM = 1_000_000_000n;
/** Gas charged by the SDK for one signed transaction in OS. */
export const SDK_GAS_OS = OS_PER_DEM;
const STORAGE_FEE_CHUNK_BYTES = 10_240;
/** The storage fee of a program holding `data`, in OS: 1 DEM for each started 10,240 bytes. */
export const storageFeeOs = (data) => BigInt(Math.max(1, Math.ceil(Buffer.byteLength(JSON.stringify(data), 'utf8') / STORAGE_FEE_CHUNK_BYTES))) * OS_PER_DEM;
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

/** Returns gas plus the signed fees in OS, without storage, or null if a fee is unreadable. */
export function signedGasAndFeesOs(transactionFee) {
  const fees = signedFeesOs(transactionFee);
  return fees === null ? null : fees + SDK_GAS_OS;
}

// The limit of one request object. A wallet that is handed the request can refuse when the host dropped the limit.
const requestLimits = new WeakMap();

/** Binds the gas and fee limit of one purchase write to its request object without changing the bytes sent to the wallet. */
export function bindRequestFeeCeiling(request, feeCeilingOs) {
  requestLimits.set(request, feeCeilingOs);
}

/** Returns the limit bound to this exact request object, or undefined. */
export const requestFeeCeilingOf = (request) => requestLimits.get(request);
