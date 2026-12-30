// The one policy record of an installation, and the records allowed for live use.
import type { BundleRequirement } from "../../../artifacts/types.js";
import { sha256Hex } from "../../../canonical/hash.js";
import { canonicalize } from "../../../canonical/jcs.js";
import { deepFreeze } from "../../../internal/deepFreeze.js";
import { isRecord } from "../../../internal/isRecord.js";
import { PHASE1_POLICY, type ProfilePolicy } from "../profile/policy.js";
import { refusalsOf, type RefusalWords } from "./refusals.js";
import type { Result } from "./types.js";

/** A null top-level policy member means the choice is pending and the record is for trials only.
 * A null signing.widePoolFrom means the wider validator pool is never active. */
export interface Policy {
  /** The profile and the module versions this record was made for. */
  readonly versions: ProfilePolicy["active"];
  /** The rule for job ids in CORE B.1, which `isCanonicalJobId` checks. */
  readonly jobIds: "JID-1";
  /** What every purchase asks of a seller: one identity with proof of control, copied here as data. A choice for one purchase adds members and never changes this record. */
  readonly sellerRequirement: Readonly<BundleRequirement>;
  /** How far this machine's clock may be wrong in either direction, in whole milliseconds. */
  readonly maxClockError: number | null;
  /** How far a block's time may lie in the future of this machine's clock, in whole milliseconds. */
  readonly maxFutureSkewMs: number | null;
  /** `commitLock`: blocks are signed over `demos-precommit:<height>:<round>:<hash>`. The network must also have `finalityProofs` active; a block without `validator_set_hash` is refused by finality verification. */
  readonly signing: Readonly<{
    shardSize: number;
    commitLock: boolean;
    /** First height for the wider pool at multiples of 720. Null means never, omission means unknown. */
    widePoolFrom?: number | null;
  }> | null;
  /** The largest complete write the network is known to take, in bytes. */
  readonly maxEncodedWriteBytes: number | null;
  /** The first block height with the network's final-result rule, or that the rule isn't active. */
  readonly finalResultFrom: number | "not-active" | null;
}

/** The ages a person may choose for a credential check, in days. A fixed list, so that the other side can find a requirement by its hash. */
export const CREDENTIAL_AGE_DAYS = Object.freeze([1, 7, 30, 90, 180, 365] as const);
export type CredentialAgeDays = (typeof CREDENTIAL_AGE_DAYS)[number];
/** Used on both sides when nobody chose: 90 days, which is 7,776,000 seconds. */
export const DEFAULT_CREDENTIAL_AGE_DAYS: CredentialAgeDays = 90;
export const DAY_SEC = 86_400;

/** The policy record of this installation and the SHA-256 of its canonical form. */
export interface LocalPolicy { readonly policy: Policy; readonly digest: string }

export const POLICY_REFUSALS: RefusalWords = deepFreeze({
  "POLICY-MISSING": ["missing", "stop"], // this installation has no policy record
  "POLICY-SECOND": ["conflict", "stop"], // this installation has more than one policy record
  "POLICY-OTHER-VERSIONS": ["conflict", "stop"], // made for other versions than this program runs
  "POLICY-NOT-APPROVED": ["unsupported", "stop"], // not approved for live use, or a member is not chosen yet
});
const policyRefusal = refusalsOf(POLICY_REFUSALS);

/** The digest of each policy record that a release of this SDK allows for live use. Held only here. */
export const APPROVED_POLICY_DIGESTS: readonly string[] = Object.freeze([]);

/** The policy record, from every place of this installation that holds one. An equal second one is refused too. */
export function onePolicy(found: readonly Policy[]): Result<LocalPolicy> {
  for (let i = 0; i < found.length; i += 1) {
    if (!Object.hasOwn(found, i) || !isRecord(found[i])) return policyRefusal("POLICY-MISSING");
  }
  const [policy, second] = found;
  if (policy === undefined) return policyRefusal("POLICY-MISSING");
  if (second !== undefined) return policyRefusal("POLICY-SECOND");
  if (canonicalize(policy.versions) !== canonicalize(PHASE1_POLICY.active)) return policyRefusal("POLICY-OTHER-VERSIONS");
  return { ok: true, value: { policy, digest: sha256Hex(canonicalize(policy)) } };
}

/** Whether a purchase may run under this record. Asked before every step that can lead to a payment. */
export function approvedPolicy(local: LocalPolicy): Result<LocalPolicy> { return policyIn(APPROVED_POLICY_DIGESTS, local); }

/** The same question against a given list. Used by unit tests; never exported from the package. */
export function policyIn(approved: readonly string[], local: LocalPolicy): Result<LocalPolicy> {
  if (!isRecord(local)) return policyRefusal("POLICY-NOT-APPROVED");
  const policy = local.policy;
  const digest = local.digest;
  if (!isRecord(policy) || typeof digest !== "string") return policyRefusal("POLICY-NOT-APPROVED");
  let canonical: string;
  try {
    canonical = canonicalize(policy);
  } catch {
    return policyRefusal("POLICY-NOT-APPROVED");
  }
  const computed = sha256Hex(canonical);
  if (computed !== digest) return policyRefusal("POLICY-NOT-APPROVED");
  if (Object.values(JSON.parse(canonical) as Record<string, unknown>).includes(null)) {
    return policyRefusal("POLICY-NOT-APPROVED");
  }
  if (!approved.includes(computed)) return policyRefusal("POLICY-NOT-APPROVED");
  return { ok: true, value: local };
}
