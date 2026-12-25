// The one accepted spelling of a job id, a claim reference, a logical address, an amount and an account.
// A value in another spelling is refused. It is never corrected.
import { assertPositiveAmount, baseUnits } from "../../../canonical/decimal.js";
import { DacsError } from "../../../errors.js";
import { isCanonicalClaimReference } from "../../../identity/claimReference.js";
import { deepFreeze } from "../../../internal/deepFreeze.js";
import { isCanonicalJobId } from "../../../negotiate/jobId.js";
import { refusal } from "../contract/refusals.js";
import type { Result } from "../contract/types.js";

/** The longest amount text: as many characters as the largest 256-bit unsigned integer has digits. */
export const MAX_AMOUNT_BYTES = 78;

const accepted = (value: string): Result<string> => deepFreeze({ ok: true, value });

export function checkJobId(value: unknown): Result<string> {
  if (!isCanonicalJobId(value)) return refusal("job.id_noncanonical");
  return accepted(value);
}

export function checkClaim(value: unknown): Result<string> {
  if (!isCanonicalClaimReference(value)) return refusal("identity.claim_reference_noncanonical");
  return accepted(value);
}

/** `build` makes the only accepted address from parts the caller has already checked. */
export function checkAddress(value: unknown, build: () => string): Result<string> {
  let expected: string;
  try {
    expected = build();
  } catch {
    return refusal("binding.logical_address_invalid");
  }
  if (value !== expected) return refusal("binding.logical_address_invalid");
  return accepted(expected);
}

/**
 * Accept only an amount above zero in its canonical spelling.
 * `decimals` is the asset's own number of decimals, when the asset is known.
 */
export function checkAmount(value: unknown, decimals?: number): Result<string> {
  if (typeof value !== "string") return refusal("canonical.decimal_invalid");
  if (value.length > MAX_AMOUNT_BYTES) return refusal("AMOUNT-LIMIT-EXCEEDED");
  try {
    const canonical = assertPositiveAmount(value);
    if (value !== canonical) return refusal("AMOUNT-NONCANONICAL");
    if (decimals !== undefined) baseUnits(value, decimals);
  } catch (error) {
    if (error instanceof DacsError && error.code) return refusal(error.code);
    throw error;
  }
  return accepted(value);
}

/** True only for the one accepted spelling of an account: `0x` and 64 lower-case hex characters. */
export function isAccount(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (!/^0x[0-9a-f]{64}$/.test(value)) return false;
  return true;
}
