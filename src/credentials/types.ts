import type { VerificationDecision } from "../artifacts/types.js";
import type { LeiCredential } from "./lei.js";

/** Why a checked credential has its result. No reason carries any text from outside. */
export const CREDENTIAL_REASONS = Object.freeze([
  "authenticated", // everything was proven
  "record-not-provable", // the node gives no proof that others can check
  "record-unavailable", // no node answered, or the record couldn't be resolved
  "no-longer-recorded", // the account's record doesn't have this domain any more
  "record-differs", // the proven record names another domain, account, address, transaction or time
  "other-account", // the link is real, but another Demos account signed the bundle
  "other-validation-rule", // the network accepted the link under another rule
  "proof-out-of-date", // older than the recipe allows: the single result is a fail
  "older-than-limit", // a pass, but older than this purchase allows. Only `credentialAt` says it
  "claim-malformed", // the claim or its metadata has a wrong form
  "recipe-not-usable", // the recipe is missing, not signed or not live
  "too-many-claims", // over the limit of this program
  "check-failed", // our own check broke off
] as const);
export type CredentialReason = (typeof CREDENTIAL_REASONS)[number];

/** Why a checked LEI credential has its result. No reason carries any text from outside. */
export const LEI_REASONS = Object.freeze([
  "current", // ISSUED
  "not-current", // LAPSED, RETIRED, PENDING_TRANSFER, PENDING_ARCHIVAL
  "invalid-or-replaced", // ANNULLED, DUPLICATE, MERGED, CANCELLED
  "not-in-register", // the register answered 404
  "status-unknown", // a status that the table doesn't have
  "register-unavailable", // another answer than 200 or 404, or no answer
  "answer-unreadable", // not JSON, or an `errors` answer
  "read-not-provable", // the network's read can't be proven
  "recipe-not-usable",
] as const);
export type LeiReason = (typeof LEI_REASONS)[number];

/** How old a check may be in this purchase, in seconds. Saved with the purchase. */
export interface AgeLimits {
  readonly domain: number;
  readonly lei: number;
}

/** What one Demos node says about a linked account. It is a note and never a result. */
export type NodeNote = "listed" | "not-listed" | "not-read";

export interface CheckedCredential {
  readonly standing: "checked";
  /** The verification method of a controlled pass, when recorded. */
  readonly method?: string;
  /** The claim in its one canonical spelling, such as `domain:example.com`. */
  readonly claim: string;
  /** The single result, as it was when the source was read. The buyer's limit never changes it. */
  readonly decision: VerificationDecision;
  readonly reason: CredentialReason;
  /** True only for a pass whose link was made by the account that signed the bundle. */
  readonly controlled: boolean;
  /** When the link was recorded, and until when the recipe lets it count, in Unix milliseconds. Set for a pass and for
   *  `proof-out-of-date`, otherwise null. */
  readonly verifiedAt: number | null;
  readonly validUntil: number | null;
  /** The limit of this purchase in seconds, and the last instant at which this credential counts in it:
   *  the earlier of `validUntil` and `verifiedAt + limitSec * 1000`. Null when `verifiedAt` is null. */
  readonly limitSec: number;
  readonly countsUntil: number | null;
  /** When a program read the source, and for which purchase. Another job than this one: a saved pass was used. */
  readonly fetchedAt: number;
  readonly readFor: string;
  /** The rules of this check, as they were then: where they came from, their version, and the public key whose good
   *  signature they carry, 64 lower-case hex digits, or null while nobody has signed them. */
  readonly rules: Readonly<{
    source: "in-code" | "signed";
    version: number;
    signedBy: string | null;
  }>;
}

export interface ClaimedCredential {
  readonly standing: "claimed";
  readonly claim: string;
  readonly note: NodeNote;
}

export type Credential = CheckedCredential | ClaimedCredential | LeiCredential;

/** What is saved with the purchase. */
export interface CredentialRead {
  readonly jobId: string;
  /** SHA-256 of the exact bundle that was read. */
  readonly bundleHash: string;
  readonly credentials: readonly Credential[];
  /** Kinds that the bundle doesn't have. */
  readonly notGiven: readonly ("domain" | "social" | "lei")[];
  /** When the ages were judged. */
  readonly judgedAt: number;
}

/** A pass kept for later purchases. Nothing but a pass is ever kept. */
export interface SavedPass {
  /** The identity of the party whose program checked, `did:demos:agent:<key>`. */
  readonly checkedBy: string;
  readonly claim: string;
  readonly method: string;
  readonly recipeVersion: number;
  readonly recipeSource: "in-code" | "signed";
  /** Domain: the account of the proven record, which also signed the bundle, 64 lower-case hex digits. Null for an LEI:
   *  its check says nothing about any account. */
  readonly account: string | null;
  /** The proven data: `demosGcrDomain` for a domain, the register's answer for an LEI. */
  readonly data: Readonly<Record<string, unknown>>;
  readonly verifiedAt: number;
  readonly validUntil: number;
  readonly fetchedAt: number;
  readonly readFor: string;
  /** Address and hash of the signed result, or null for a check that only served the screen. */
  readonly result: Readonly<{ address: string; contentHash: string }> | null;
}
