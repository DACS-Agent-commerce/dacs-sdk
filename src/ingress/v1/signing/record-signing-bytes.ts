// Puts a whole record through the check its caller names, then builds the exact bytes a signature of it covers.
import { canonicalize } from "../../../canonical/jcs.js";
import { snapshotCanonicalJsonRead } from "../../../canonical/snapshot.js";
import { DacsError } from "../../../errors.js";
import { deepFreeze } from "../../../internal/deepFreeze.js";
import { capture, refusal } from "../bytes/capture.js";
import type { Result } from "../contract/types.js";
import { SIGNING_PAIRS, signingBytes, type SigningInput, type SigningPair } from "./signing-bytes.js";

/** Stands in for the signature while a record that is not signed yet goes through its own check: 64 zero bytes. */
export const PLACEHOLDER_SIGNATURE_VALUE = "A".repeat(86);

export interface SigningRecordInput extends SigningInput {
  /** The captured record that `bytes` and `recordHash` cover, frozen at every level. */
  readonly record: unknown;
}

/**
 * The bytes that a signature of this record covers, and the frozen captured `record`, for a caller that holds the record and not its text.
 * `passes` is the check that this caller requires of the record. The record is read before it is asked: it gets a copy,
 * spelled as the record was given, and what it does to the copy reaches neither the record nor the bytes. Only the
 * answer `true` lets the record through; an error it throws goes to the caller.
 * A refusal means: neither sign the record nor accept its signature.
 */
export function signingBytesFor(
  record: unknown,
  recordType: SigningPair["recordType"],
  passes: (record: unknown) => boolean,
): Result<SigningRecordInput> {
  const pair = SIGNING_PAIRS.find((row) => row.recordType === recordType);
  if (pair === undefined) return refusal("SIGNING-PAIR-NOT-LISTED");
  let copy: unknown;
  let text: string;
  try {
    // As contentHash does, every type but the identity bundle refuses a value that canonical form would change
    // (-0, undefined). The identity bundle's own hash does not.
    if (recordType === "IdentityBundle") canonicalize(record);
    else snapshotCanonicalJsonRead(record, recordType);
    copy = structuredClone(record);
    text = canonicalize(copy);
  } catch (error) {
    // structuredClone refuses a Proxy, which can answer each reading differently, with a DOMException.
    if (error instanceof DacsError || error instanceof DOMException) return refusal("SIGNING-RECORD-INVALID");
    throw error;
  }
  if (passes(copy) !== true) return refusal("SIGNING-RECORD-INVALID");
  const captured = capture(new TextEncoder().encode(text));
  if (!captured.ok) return captured;
  const result = signingBytes(captured.value, pair.domain, recordType);
  return result.ok ? deepFreeze({ ok: true, value: { ...result.value, record: captured.value.value } }) : result;
}
