// Builds the exact bytes a signature of one captured record covers, for a fixed list of record types and domains.
import { ARTIFACT_SEPARATORS } from "../../../artifacts/registry.js";
import type { IdentityBundle } from "../../../artifacts/types.js";
import { contentHash } from "../../../canonical/hash.js";
import { signedBytes, type CompositeDomainSeparator, type DomainSeparator } from "../../../crypto/signedBytes.js";
import { DacsError } from "../../../errors.js";
import { identityBundleHash } from "../../../identity/bundle.js";
import { deepFreeze } from "../../../internal/deepFreeze.js";
import { isRecord } from "../../../internal/isRecord.js";
import { refusal, type Captured } from "../bytes/capture.js";
import type { Result } from "../contract/types.js";

/**
 * The pairs of record type and signature domain for which signingBytes builds bytes. Every label comes from the closed
 * domain registry; a label outside the registry, or one that covers two values, does not compile. signingBytes refuses
 * every pair that is not in this list. Other functions of this package that sign or check a signature do not read it.
 */
export const SIGNING_PAIRS = deepFreeze([
  { recordType: "Listing", domain: ARTIFACT_SEPARATORS.Listing },
  { recordType: "RevocationMarker", domain: "dacs-revocation:v1:" },
  { recordType: "IdentityBundle", domain: "dacs-bundle-presentation:v1:" },
  { recordType: "CompositeVerificationRecord", domain: ARTIFACT_SEPARATORS.CompositeVerificationRecord },
  { recordType: "RailDefinition", domain: "dacs-rail:v1:" },
  { recordType: "PayeeBoundAgreementDocument", domain: ARTIFACT_SEPARATORS.PayeeBoundAgreementDocument },
  { recordType: "FinalityCommitmentRecord", domain: "dacs-finality-commitment:v1:" },
  { recordType: "SettlementEvidence", domain: ARTIFACT_SEPARATORS.SettlementEvidence },
  { recordType: "VerifyResult", domain: "dacs-verifyresult:v1:" },
  { recordType: "RecipeDescriptor", domain: "dacs-recipe:v1:" },
] as const satisfies readonly { recordType: string; domain: Exclude<DomainSeparator, CompositeDomainSeparator> }[]);

export type SigningPair = (typeof SIGNING_PAIRS)[number];

export interface SigningInput {
  readonly pair: SigningPair;
  /**
   * SHA-256 hex of the record's canonical form without what its type leaves out of a signature:
   * signature and signatures, or for an identity bundle its presentation.
   */
  readonly recordHash: string;
  /** The exact bytes to sign or to check a signature against: the domain, then the hash as text. A fresh array each time, not frozen. */
  readonly bytes: Uint8Array;
}

/**
 * The exact bytes a signature of this record covers, or a refusal. For an IdentityBundle only its member `presentation`
 * is left out of them; for each of the other nine record types, its members `signature` and `signatures`. Every other
 * member stays in, also one that is unknown. The labels in COMPOSITE_DOMAIN_SEPARATORS cover two values, not one record
 * hash, so they are refused here; sessionBindingBytes and autoAcceptInstanceBytes build their bytes.
 */
export function signingBytes(record: Captured, domain: string, recordType: string): Result<SigningInput> {
  const pair = SIGNING_PAIRS.find((row) => row.domain === domain && row.recordType === recordType);
  if (!pair) return refusal("SIGNING-PAIR-NOT-LISTED");
  const { value } = record;
  if (!isRecord(value)) return refusal("SIGNING-RECORD-INVALID");
  let recordHash: string;
  try {
    recordHash = pair.recordType === "IdentityBundle"
      ? identityBundleHash(value as unknown as IdentityBundle)
      : contentHash(value);
  } catch (error) {
    if (error instanceof DacsError) return refusal("SIGNING-RECORD-INVALID");
    throw error;
  }
  const bytes = signedBytes(pair.domain, recordHash);
  return deepFreeze({ ok: true, value: { pair, recordHash, bytes } });
}
