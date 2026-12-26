// Every word a refusal may carry, each with its one cause and next step, and the one way to build a refusal.
import { deepFreeze } from "../../../internal/deepFreeze.js";
import { is, object, oneOf, optional, string } from "../../../internal/schema.js";
import { CAUSES, EFFECTS, NEXT_STEPS, type Cause, type NextStep, type Problem, type Refusal, type Result } from "./types.js";

export type RefusalWords = Readonly<Record<string, readonly [Cause, NextStep]>>;

/** A word is never renamed, removed or given another meaning. */
export const REFUSALS: RefusalWords = deepFreeze({
  // Bytes and JSON
  "BYTE-INPUT-REQUIRED": ["invalid", "stop"], // not a real byte array
  "BYTE-LIMIT-EXCEEDED": ["invalid", "stop"],
  "INPUT-CHANGED": ["invalid", "stop"], // not the bytes recorded earlier
  "BOM": ["invalid", "stop"],
  "INVALID-UTF8": ["invalid", "stop"],
  "JSON-NESTING-TOO-DEEP": ["invalid", "stop"],
  "INVALID-JSON": ["invalid", "stop"],
  "NON-JSON-CONSTANT": ["invalid", "stop"], // such as NaN
  "TRAILING-DATA": ["invalid", "stop"],
  "INVALID-UNICODE": ["invalid", "stop"], // half of a surrogate pair
  "DUPLICATE-MEMBER": ["invalid", "stop"],
  "NUMBER-NOT-BINARY64": ["invalid", "stop"],
  "NUMBER-OUTSIDE-DACS-MAGNITUDE": ["invalid", "stop"],
  // Single values
  "job.id_noncanonical": ["invalid", "stop"],
  "identity.claim_reference_noncanonical": ["invalid", "stop"],
  "binding.logical_address_invalid": ["invalid", "stop"], // not exactly the address its parts make
  "canonical.decimal_invalid": ["invalid", "stop"],
  "canonical.token_decimals_invalid": ["invalid", "stop"],
  "payment.amount_nonpositive": ["invalid", "stop"],
  "payment.amount_precision_exceeded": ["invalid", "stop"], // more decimals than the asset
  "AMOUNT-LIMIT-EXCEEDED": ["invalid", "stop"], // more characters than an amount may have
  "AMOUNT-NONCANONICAL": ["invalid", "stop"], // a number, but not in its one canonical spelling
  // Signing
  "SIGNING-PAIR-NOT-LISTED": ["invalid", "stop"], // this record type is not signed under this label
  "SIGNING-RECORD-INVALID": ["invalid", "stop"], // not an object, without a canonical form, or refused by the record's own check
  // The approval text a buyer signs, and its Listing
  "PROMPT-UNREADABLE": ["invalid", "stop"], // not plain readable text
  "PROMPT-FORM": ["invalid", "stop"], // not the form this page knows
  "PROMPT-ORIGIN": ["invalid", "stop"], // made for another website or purpose
  "PROMPT-WALLET": ["invalid", "stop"], // names another wallet
  "PROMPT-NETWORK": ["invalid", "stop"], // names another network or payment rail
  "PROMPT-TIME": ["invalid", "stop"], // run out, or its times are not possible
  "PROMPT-LISTING": ["invalid", "stop"], // does not match the signed Listing
  "PROMPT-TERMS": ["invalid", "stop"], // does not match the purchase terms
  "PROMPT-PROFILE": ["invalid", "stop"], // names a kind of purchase this page does not know
  "LISTING-SIGNATURE": ["invalid", "stop"], // the seller's signature could not be confirmed
  // The profile of this program, of the other side and of the job
  "PROFILE-LOCAL-MISSING": ["missing", "operator"], // no own profile, or no digest of the local policy
  "PROFILE-LOCAL-UNKNOWN": ["unsupported", "operator"],
  "PROFILE-LOCAL-OLDER": ["conflict", "operator"],
  "PROFILE-LOCAL-NEWER": ["unsupported", "operator"],
  "PROFILE-LOCAL-CONTRADICTORY": ["conflict", "operator"],
  "PROFILE-PARTIES-INVALID": ["invalid", "stop"], // buyer and seller are the same
  "PROFILE-PEER-MISSING": ["missing", "stop"],
  "PROFILE-PEER-REVISION-OLD": ["unsupported", "stop"], // a revision that never opens a job
  "PROFILE-PEER-OLDER": ["conflict", "stop"],
  "PROFILE-PEER-NEWER": ["unsupported", "stop"],
  "PROFILE-PEER-CONTRADICTORY": ["conflict", "stop"], // older and newer versions mixed
  "PROFILE-PEER-UNKNOWN": ["unsupported", "stop"], // not known, malformed or not in the one written form
  "PROFILE-CHAIN-MISMATCH": ["conflict", "stop"],
  "PROFILE-JOB-MISSING": ["missing", "new-unpaid-job"], // unpaid, and its signed request was not saved
  "PROFILE-JOB-CONTRADICTORY": ["conflict", "new-unpaid-job"], // unpaid, and the saved request is another job's or malformed
  "PROFILE-JOB-POLICY-CHANGED": ["conflict", "new-unpaid-job"], // unpaid, and program or policy changed since
  "PROFILE-JOB-HELD": ["unsupported", "operator"], // paid or not known: kept, and never ended or paid again
  "PROFILE-CANDIDATE-NOT-ENABLED": ["denied", "stop"], // the profile is not declared for live use
  "PROFILE-NO-NEW-PURCHASE": ["denied", "read-only"], // the job is or may be paid
  "PROFILE-ACT-NOT-ALLOWED": ["denied", "read-only"], // not one of the acts a paid job still needs
  // Refusals that are read back
  "UNKNOWN-WORD": ["invalid", "stop"], // an unknown cause, effect or next step, or another form
});

/**
 * The one builder for one closed list of words. The refused step had no effect yet. It throws for a word that is not
 * in that list. A `reason` is made of fixed text and of names and versions this program knows, never of the input.
 */
export const refusalsOf = (words: RefusalWords) => (code: string, reason?: string): Refusal => {
  const [cause, next] = words[code]!;
  const refused: Refusal = { ok: false, error: { code, cause, effect: "none", next, ...(reason === undefined ? {} : { reason }) } };
  return deepFreeze(refused);
};

export const refusal = refusalsOf(REFUSALS);

/** 256 bits need 43 characters in base64url and 64 in hex, so no hash or session code passes as a code or as one word of a reason. */
const CODE = /^[A-Za-z][A-Za-z0-9._-]{0,41}$/;
const REASON = /^(?!.*[^ ]{43})[ -~]{1,400}$/;
const PROBLEM = object({
  code: string({ pattern: CODE }), cause: oneOf(CAUSES), effect: oneOf(EFFECTS), next: oneOf(NEXT_STEPS),
  reason: optional(string({ pattern: REASON })),
});

/** A refusal read back from a record or another program. Its code may be newer than this list; the other words may not. */
export function readProblem(value: unknown): Result<Problem> {
  return is(PROBLEM, value) ? { ok: true, value } : refusal("UNKNOWN-WORD");
}
