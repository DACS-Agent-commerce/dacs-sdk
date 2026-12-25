import { deepFreeze } from "../../internal/deepFreeze.js";
import type { DemosWriteEvidence, ExpectedDemosChainIdentity } from "../SubstrateAdapter.js";

export const EVIDENCE_CONTRACT_VERSION = "1" as const;

/** The one profile revision that evidence is read under. `null`: none is set, and every revision is refused. */
export const PHASE1_PROFILE_REVISION: string | null = null;

/** The block at height H plus this offset commits the state of block H. */
export const STATE_COMMIT_OFFSET_BLOCKS = 1 as const;

export const EVIDENCE_HARD_LIMITS = deepFreeze({
  maxInputBytes: 1_048_576,
  maxJsonDepth: 32,
  maxCollectionMembers: 1024,
  maxSelectedKeys: 64,
  maxHistoryBlocks: 256,
  maxHistoryWalks: 40,
  maxRosterEntries: 256,
  maxRosterTransitions: 16,
} as const);

export const SUPPORTED_EVIDENCE_KINDS = Object.freeze([
  "account-identity",
  "identity",
  "listing",
  "rail-definition",
  "vet-receipt",
  "storage-write",
] as const);
export type SupportedEvidenceKind = (typeof SUPPORTED_EVIDENCE_KINDS)[number];

export const EVIDENCE_READ_MODES = Object.freeze([
  "ordinary-read",
  "write-receipt",
] as const);
export type EvidenceReadMode = (typeof EVIDENCE_READ_MODES)[number];

export const EVIDENCE_VERDICTS = Object.freeze([
  "present",
  "absent",
  "unknown",
  "invalid",
  "unsupported",
] as const);
export type EvidenceVerdict = (typeof EVIDENCE_VERDICTS)[number];

export const EVIDENCE_REASONS = Object.freeze([
  "unsupported-kind",
  "unsupported-profile",
  "unsupported-capability",
  "input-too-large",
  "input-malformed",
  "scope-invalid",
  "wrong-chain",
  "address-invalid",
  "history-too-long",
  "ancestry-broken",
  "validator-list-changed",
  "validator-pool-unverified",
  "freshness-unverified",
  "evidence-too-old",
  "evidence-future-skew",
  "hash-without-value",
  "coverage-mismatch",
  "evidence-contradictory",
  "write-limit-exceeded",
  "nonce-mismatch",
  "tx-hash-mismatch",
  "execution-mismatch",
  "execution-failed",
  "receipt-not-final",
  "proof-unverified",
  "evidence-unavailable",
  "visibility-denied",
] as const);
export type EvidenceReason = (typeof EVIDENCE_REASONS)[number];

export const EVIDENCE_RECEIPT_STAGES = Object.freeze([
  "accepted",
  "included",
  "final",
  "failed",
  "rejected",
  "expired",
  "replaced",
  "unknown",
] as const);
export type EvidenceReceiptStage = (typeof EVIDENCE_RECEIPT_STAGES)[number];

export const EVIDENCE_VISIBILITIES = Object.freeze([
  "public",
  "entitled",
  "denied",
  "unavailable",
  "unknown",
] as const);
export type EvidenceVisibility = (typeof EVIDENCE_VISIBILITIES)[number];

export const PERMISSIBLE_EFFECTS = Object.freeze([
  "none",
  "retain-evidence",
  "reobserve-readonly",
  "allow-consumer-check",
] as const);
export type PermissibleEffect = (typeof PERMISSIBLE_EFFECTS)[number];
export type NonDefinitiveEffect = Exclude<PermissibleEffect, "allow-consumer-check">;

export interface BaseExpect {
  readonly contractVersion: typeof EVIDENCE_CONTRACT_VERSION;
  readonly profileRevision: string;
  readonly chain: Readonly<ExpectedDemosChainIdentity>;
  readonly purpose: string;
  readonly logicalAddress: string;
  readonly nativeAddress?: string;
  readonly expectedOwner: string;
  readonly expectedProgramName?: string;
  /** The native storage addresses (`stor-…`), one for each cell or absence proof. For an identity record: the account, once. */
  readonly selectedKeys: readonly string[];
  readonly requireInlineValue: boolean;
  readonly requirePublicVisibility: boolean;
  readonly expectedContentHash?: string;
  readonly jobId?: string;
}

/** Asks for the identity record that the chain keeps for one account. */
export interface AccountIdentityExpect extends BaseExpect {
  readonly mode: "ordinary-read";
  readonly kind: "account-identity";
  readonly requireInlineValue: true;
  readonly nativeAddress?: undefined;
  readonly expectedProgramName?: undefined;
}

export interface OrdinaryReadExpect extends BaseExpect {
  readonly mode: "ordinary-read";
  readonly kind: Exclude<SupportedEvidenceKind, "account-identity"> | (string & {});
}

export type Expect =
  | AccountIdentityExpect
  | OrdinaryReadExpect
  | (BaseExpect & { readonly mode: EvidenceReadMode; readonly kind: string });

export interface BlockHeaderRef {
  readonly height: number;
  readonly hash: string;
  readonly parentHash: string;
  readonly stateRoot: string;
  readonly timestampMs: number;
  readonly validatorSetHash: string;
}

/** The block whose state is read, the block that commits it, and the blocks from `checkpoint` to there. */
export interface StatePoint {
  readonly chain: Readonly<ExpectedDemosChainIdentity>;
  readonly stateBlock: BlockHeaderRef;
  readonly anchorBlock: BlockHeaderRef;
  /** What the packet claims to start at. A check starts at `TrustedStart.checkpoint`. */
  readonly checkpoint: Pick<BlockHeaderRef, "height" | "hash" | "validatorSetHash">;
  readonly history: readonly BlockHeaderRef[];
  readonly finalityProofHash: string;
}

export interface ValidatorMember {
  readonly id: string;
  readonly publicKey: string;
  readonly weight: number;
}

export interface ValidatorSet {
  readonly setHash: string;
  readonly quorumWeight: number;
  readonly members: readonly ValidatorMember[];
}

export interface ValidatorSetTransition {
  readonly fromSetHash: string;
  readonly toSetHash: string;
  /** The height of the first block that names the new list. */
  readonly atHeight: number;
  readonly proofHash: string;
}

export interface ValidatorEvidence {
  readonly pinnedRoster: ValidatorSet;
  readonly activeRoster: ValidatorSet;
  readonly transitions: readonly ValidatorSetTransition[];
}

export interface StateCell {
  readonly key: string;
  readonly valueHash: string;
  readonly valueBytes?: Uint8Array;
  readonly metadataHash?: string;
  readonly owner: string;
  readonly programName: string;
  readonly nativeAddress: string;
  readonly createdByTx?: string;
  readonly latestMutationTx?: string;
  readonly visibility: EvidenceVisibility;
}

export interface AbsenceProof {
  readonly key: string;
  readonly logicalAddress: string;
  readonly nativeAddress?: string;
  readonly stateRoot: string;
  readonly proofKind: string;
  readonly proofHash: string;
}

/** What a reader claims to have seen. A claim proves neither presence nor absence. */
export type ObservedValue =
  | { readonly status: "present"; readonly cells: readonly StateCell[] }
  | { readonly status: "absent"; readonly proofs: readonly AbsenceProof[] }
  | {
      readonly status: "unavailable";
      readonly visibility: EvidenceVisibility;
      readonly detail: "missing" | "pruned" | "inaccessible" | "search-miss" | "unanchored";
    };

export interface TrustedClockReading {
  readonly evaluatedAtMs: number;
  readonly clockUncertaintyMs: number;
  readonly floorHeight: number;
  readonly floorHash: string;
}

export interface FreshnessPolicy {
  readonly maxAgeMs: number;
  readonly maxFutureSkewMs: number;
}

export interface AgeAssessment {
  readonly pointTimestampMs: number;
  readonly evaluatedAtMs: number;
  readonly clockUncertaintyMs: number;
  readonly ageMs: number;
  readonly effectiveAgeMs: number;
  readonly futureSkewMs: number;
  readonly floorHeight: number;
  readonly floorHash: string;
  readonly floorOnHistory: boolean;
  readonly floorForkConflict: boolean;
  readonly pointHeight: number;
  readonly withinAgeLimit: boolean;
  readonly withinFutureSkew: boolean;
}

export interface ExpectedWrite {
  readonly contractVersion: typeof EVIDENCE_CONTRACT_VERSION;
  readonly profileRevision: string;
  readonly chain: Readonly<ExpectedDemosChainIdentity>;
  readonly kind: string;
  readonly operation: DemosWriteEvidence["operation"];
  readonly writer: string;
  readonly logicalAddress: string;
  readonly nativeAddress: string;
  readonly expectedProgramName: string;
  /** SHA-256 of the exact stored JSON, its signature included. */
  readonly contentHash: string;
  readonly metadataHash?: string;
  readonly nonce: number;
  readonly transactionHash: string;
  readonly signedTransactionHash?: string;
  /** The write's place in the checked block's list. Not known before the write is in a block. */
  readonly expectedResultIndex?: number;
}

export interface ObservedWriteReceipt {
  readonly stage: EvidenceReceiptStage;
  readonly chain: Readonly<ExpectedDemosChainIdentity>;
  readonly writer: string;
  readonly logicalAddress: string;
  readonly nativeAddress: string;
  readonly programName: string;
  readonly operation: DemosWriteEvidence["operation"];
  readonly nonce: number;
  readonly transactionHash: string;
  readonly signedTransactionHash?: string;
  readonly contentHash: string;
  readonly metadataHash?: string;
  readonly executionBlockHeight?: number;
  readonly observedResultIndex?: number;
  readonly createdByTx?: string;
  /** The transaction that the stored record names as its last change. */
  readonly latestMutationTx?: string;
  readonly replacementTransactionHash?: string;
  readonly visibility: EvidenceVisibility;
  readonly point?: StatePoint;
  readonly validators?: ValidatorEvidence;
  readonly packetBytes?: number;
}

export interface EvidencePolicyLimits {
  readonly maxPacketBytes: number;
  readonly maxHistoryBlocks: number;
  readonly maxRosterTransitions: number;
  readonly maxSelectedKeys: number;
  readonly freshness: FreshnessPolicy;
}

export interface EvidencePacket {
  readonly contractVersion: typeof EVIDENCE_CONTRACT_VERSION;
  readonly profileRevision: string;
  readonly mode: EvidenceReadMode;
  readonly receivedAtMs: number;
  /** The raw replies of this one question, in bytes. */
  readonly byteLength: number;
  readonly point?: StatePoint;
  readonly validators?: ValidatorEvidence;
  readonly value: ObservedValue;
  readonly contradictory?: boolean;
}

export interface StateEvidenceEvaluationInput {
  readonly expect: Expect;
  readonly packet: EvidencePacket;
  readonly limits: EvidencePolicyLimits;
  readonly clock?: TrustedClockReading;
}

export interface WriteReceiptEvaluationInput {
  readonly expected: ExpectedWrite;
  readonly observed: ObservedWriteReceipt;
  readonly limits: EvidencePolicyLimits;
  readonly clock?: TrustedClockReading;
}

export type WriteCapacityDecision =
  | {
      readonly status: "within-limit";
      readonly encodedWriteBytes: number;
      readonly maxEncodedWriteBytes: number;
      readonly permitsCapacity: true;
      readonly effects: readonly ["none"];
    }
  | {
      readonly status: "invalid";
      readonly reason: "input-malformed" | "write-limit-exceeded";
      readonly permitsCapacity: false;
      readonly effects: readonly ["none"];
    }
  | {
      readonly status: "unsupported";
      readonly reason: "unsupported-capability";
      readonly permitsCapacity: false;
      readonly effects: readonly ["none"];
    };

export type EvidenceDecision =
  | {
      readonly verdict: "present";
      readonly stage?: "final";
      readonly visibility: EvidenceVisibility;
      readonly age?: AgeAssessment;
      readonly effects: readonly PermissibleEffect[];
    }
  | {
      readonly verdict: "absent";
      readonly visibility: EvidenceVisibility;
      readonly age: AgeAssessment;
      readonly effects: readonly PermissibleEffect[];
    }
  | {
      readonly verdict: "unknown";
      readonly reason: EvidenceReason;
      readonly stage?: Exclude<EvidenceReceiptStage, "final">;
      readonly visibility: EvidenceVisibility;
      readonly age?: AgeAssessment;
      readonly effects: readonly NonDefinitiveEffect[];
    }
  | {
      readonly verdict: "invalid";
      readonly reason: EvidenceReason;
      readonly stage?: Exclude<EvidenceReceiptStage, "final">;
      readonly visibility: EvidenceVisibility;
      readonly age?: AgeAssessment;
      readonly effects: readonly NonDefinitiveEffect[];
    }
  | {
      readonly verdict: "unsupported";
      readonly reason: "unsupported-kind" | "unsupported-profile" | "unsupported-capability";
      readonly visibility: EvidenceVisibility;
      readonly effects: readonly NonDefinitiveEffect[];
    };

export type NonDefinitiveEvidenceDecision = Extract<
  EvidenceDecision,
  { readonly verdict: "unknown" | "invalid" | "unsupported" }
>;

/** How the validators sign a block. */
export interface SigningRules {
  readonly shardSize: number;
  readonly commitLock: boolean;
  /** Height from which every 720th block uses the wider validator pool, or `null` when never active. */
  readonly widePoolFrom?: number | null;
}

/** What a check starts from. It comes from the local side, never from a packet or a node's reply. */
export interface TrustedStart {
  readonly chain: Readonly<ExpectedDemosChainIdentity>;
  /** The block to start at: the one written into this release, or the last one this installation has checked itself. `null`: none is held. */
  readonly checkpoint: Readonly<{ height: number; hash: string }> | null;
  readonly signing: Readonly<SigningRules>;
  /** Up to three trusted height and hash pairs for the last multiples of 720 at or below `checkpoint`. */
  readonly refreshBlocks?: readonly Readonly<{ height: number; hash: string }>[];
}
