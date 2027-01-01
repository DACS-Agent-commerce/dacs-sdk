import { types as nodeTypes } from "node:util";

import { canonicalize, sha256Hex } from "../canonical/index.js";
import { signedBytes } from "../crypto/index.js";
import type { AnchorReceipt } from "../artifacts/types.js";
import { ARTIFACT_SEPARATORS } from "../artifacts/registry.js";
import { signingBytesFor } from "../ingress/v1/signing/record-signing-bytes.js";
import { phaseOneWire } from "../wire/revision.js";
import {
  isAnchorReceipt,
  isAttestationRef,
  isSettlementEvidence,
} from "../artifacts/validators.js";
import { isComponentSignature } from "../artifacts/signatures.js";
import {
  isSellerFulfilmentHandoff,
  isValidSellerReceiptClaim,
  type SellerFulfilmentHandoff,
  type SellerPaymentAuthorization,
  type SellerReceiptClaim,
  type SellerReceiptInspectionResult,
  type SellerReceiptPermitResult,
} from "../seller/paymentIntake.js";
import {
  SELLER_FULFILMENT_AUDIT_SOURCE_COMMITMENT_SEPARATOR,
  DEFAULT_SELLER_FULFILMENT_VET_MODE,
  isSellerFulfilmentAuditSource,
  isSellerFulfilmentSessionRecord,
  sellerFulfilmentRetainedVetModeViolation,
  sellerFulfilmentVetModeOf,
  type SellerFulfilmentAuditArtifactsV1,
  type SellerFulfilmentSessionRecord,
} from "../seller/fulfilmentAuditSource.js";
import { deliveryBlockIsInOrder, deliveryReadsAgree } from "./deliveryBlockOrder.js";
import {
  ACCESS_TERM_UNSENT,
  VetModeMismatchError,
  accessTermEnd,
  runFulfilmentCore,
  sellerFulfilmentAuditSourceViolation,
  sellerFulfilmentId,
  type SellerAttestationRef,
  type SellerDeliveryReconciliation,
  type SellerDeliverySubmission,
  type SellerDeliveredArtifact,
  type SellerEvidenceAnchorResult,
  type SellerFulfilmentDeps,
  type SellerFulfilmentAgreement,
  type SellerFulfilmentListing,
  type SellerFulfilmentResolution,
  type SellerFulfilmentRequest,
  type SellerFulfilmentResult,
  type SellerResolvedDelivery,
  type SellerResolvedPayloadAttestation,
} from "./runFulfilmentCore.js";
import {
  FENCED_SESSION_STORE_VERSION,
  sessionPhaseMutationFailure,
  sessionReceiptKey,
  sessionRecordShapeViolation,
  type CheckpointValue,
  type SessionLeaseToken,
  type SessionPaymentAuthorizationBinding,
  type SessionRecord,
  type SessionReceipt,
  type FencedSessionStoreV2,
} from "./fencedSessionStore.js";
import {
  createTerminalBundlePlan,
  type TerminalBundleAuthority,
  type TerminalBundlePlan,
  type TerminalBundleSigningMode,
} from "./terminalBundleFinalization.js";

type PayloadAnchor = NonNullable<SellerFulfilmentDeps["anchorPayloadAttestation"]>;
type PayloadAnchorInput = Parameters<PayloadAnchor>[0];
type DeliverySubmitInput = Parameters<SellerFulfilmentDeps["submitDelivery"]>[0];
type DeliveryReconciliationInput = Parameters<
  SellerFulfilmentDeps["reconcileDelivery"]
>[0];
type EvidenceAnchorInput = Parameters<SellerFulfilmentDeps["anchorEvidence"]>[0];
type PayloadReadback = Awaited<ReturnType<
  NonNullable<SellerFulfilmentDeps["resolvePayloadAttestation"]>
>>;
type DeliveryReadback = Awaited<ReturnType<SellerFulfilmentDeps["resolveDelivery"]>>;
type EvidenceReadback = Awaited<ReturnType<SellerFulfilmentDeps["resolveEvidence"]>>;
type TerminalFulfilmentResult = Extract<
  SellerFulfilmentResult,
  { decision: "completed" | "failed" }
>;

/** Monotonic authority delivered to every irreversible application adapter. */
export interface SellerEffectFence extends SessionLeaseToken {
  /** Stable across restarts and lease generations. */
  idempotencyKey: string;
}

type Fenced<T> = T & { fence: Readonly<SellerEffectFence> };

/**
 * The `runFulfilmentCore` dependency surface with explicit owner+generation
 * fencing on every irreversible callback. Reversible resolvers and verifiers
 * keep their `runFulfilmentCore` signatures.
 */
export type DurableSellerFulfilmentDeps = Omit<
  SellerFulfilmentDeps,
  "submitDelivery" | "anchorPayloadAttestation" | "anchorEvidence"
> & {
  submitDelivery(input: Fenced<DeliverySubmitInput>): Promise<SellerDeliverySubmission>;
  anchorPayloadAttestation?: (
    input: Fenced<PayloadAnchorInput>,
  ) => Promise<SellerEvidenceAnchorResult>;
  anchorEvidence(input: Fenced<EvidenceAnchorInput>): Promise<SellerEvidenceAnchorResult>;
};

export type SellerFinalSessionReceiptResult =
  | { status: "recorded"; receipt: unknown }
  | { status: "rejected" | "indeterminate"; reason: string };

export interface SellerFinalSessionReceiptInput {
  fulfilmentId: string;
  authorizationBinding: SessionPaymentAuthorizationBinding;
  resultHash: string;
  result: Readonly<TerminalFulfilmentResult>;
}

/**
 * An authoritative idempotency-key read proving that an intent never committed
 * at the application boundary. The reconciler must atomically register the
 * supplied owner+generation as the minimum accepted fence before returning this
 * result, so an older in-flight generation cannot commit after the observation.
 * Only this result permits the new generation to invoke the exact retained input.
 */
export interface SellerEffectAuthoritativeAbsence {
  status: "absent";
  reason: string;
}

/** Recovery/readback adapters for WAL intents whose first response was lost. */
export interface SellerFulfilmentDurability {
  store: FencedSessionStoreV2;
  workerId: string;
  leaseTtlMs: number;
  /** Wall clock used only for leases and durable operational observations. */
  leaseNowMs?: () => number;
  reconcilePayloadAttestation(
    input: Fenced<PayloadAnchorInput>,
  ): Promise<SellerEvidenceAnchorResult | SellerEffectAuthoritativeAbsence>;
  reconcileDeliverySubmission(
    input: Fenced<DeliverySubmitInput>,
  ): Promise<SellerDeliverySubmission | SellerEffectAuthoritativeAbsence>;
  reconcileEvidencePublication(
    input: Fenced<EvidenceAnchorInput>,
  ): Promise<SellerEvidenceAnchorResult | SellerEffectAuthoritativeAbsence>;
  publishFinalSessionReceipt(
    input: Fenced<SellerFinalSessionReceiptInput>,
  ): Promise<SellerFinalSessionReceiptResult>;
  reconcileFinalSessionReceipt(
    input: Fenced<SellerFinalSessionReceiptInput>,
  ): Promise<SellerFinalSessionReceiptResult | SellerEffectAuthoritativeAbsence>;
}

export const sellerFulfilmentCheckpointKey = {
  handoff: (phaseIndex: number) => `seller:handoff:${phaseIndex}`,
  payloadPublication: (phaseIndex: number) => `seller:payload-publication:${phaseIndex}`,
  payloadReadback: (phaseIndex: number) => `seller:payload-readback:${phaseIndex}`,
  delivery: (phaseIndex: number) => `seller:delivery:${phaseIndex}`,
  deliveryReconciliation: (phaseIndex: number) =>
    `seller:delivery-reconciliation:${phaseIndex}`,
  /** Takes the place of a first read saved by an earlier version that the second read did not confirm. */
  deliveryReconciliationCorrected: (phaseIndex: number) =>
    `seller:delivery-reconciliation-corrected:${phaseIndex}`,
  deliveryReadback: (phaseIndex: number) => `seller:delivery-readback:${phaseIndex}`,
  dpaTerminalFailure: (phaseIndex: number) => `seller:dpa-terminal-failure:${phaseIndex}`,
  terminalFailureSource: (phaseIndex: number) =>
    `seller:terminal-failure-source:${phaseIndex}`,
  evidencePublication: (phaseIndex: number) => `seller:evidence-publication:${phaseIndex}`,
  deliveryReady: (phaseIndex: number) => `seller:delivery-ready:${phaseIndex}`,
  deliveryFinalisationStarted: (phaseIndex: number) =>
    `seller:delivery-finalisation-started:${phaseIndex}`,
  evidenceReadback: (phaseIndex: number) => `seller:evidence-readback:${phaseIndex}`,
  finalReceipt: (phaseIndex: number) => `seller:final-receipt:${phaseIndex}`,
  result: (phaseIndex: number) => `seller:result:${phaseIndex}`,
} as const;

export type SellerFulfilmentCheckpointState = "not-started" | "intent" | "outcome";

/** Authenticated deliverable returned only after the exact evidence intent is durable. */
export interface VerifiedDurableDeliverable {
  fulfilmentId: string;
  jobId: string;
  deliveryPhaseIndex: number;
  logicalAddress: string;
  artifact: SellerDeliveredArtifact;
  anchorReceipt: AnchorReceipt;
  evidence: Extract<
    SellerFulfilmentResult,
    { decision: "completed" }
  >["evidence"];
  evidenceHash: string;
  consumedPaymentAuthorization: SellerPaymentAuthorization;
}

/** Data-only pointer to the exact delivery-ready WAL boundary; it grants no authority. */
export interface DeliveryFinalisationHandle {
  finalisationVersion: "1";
  jobId: string;
  fulfilmentId: string;
  deliveryPhaseIndex: number;
  handoffBindingHash: string;
  evidenceHash: string;
}

export interface DeliveryReadyResult {
  status: "delivery-ready";
  result: VerifiedDurableDeliverable;
  finalisation: DeliveryFinalisationHandle;
}

export type DurableDeliveryReadyRunResult =
  | DeliveryReadyResult
  | { status: "not-ready"; result: SellerFulfilmentResult };

export type DeliveryFinalisationMilestone =
  | "not-ready"
  | "delivery-ready"
  | "delivery-evidence-published"
  | "fulfilment-finalised";

export type DeliveryFinalisationStatusLoad =
  | { status: "missing" }
  | { status: "corrupt"; reason: string }
  | { status: "unsupported"; version: number }
  | {
      status: "ok";
      jobId: string;
      phase: string;
      revision: number;
      milestone: DeliveryFinalisationMilestone;
      delivery: SellerFulfilmentCheckpointState;
      deliveryReady: SellerFulfilmentCheckpointState;
      publicationStarted: SellerFulfilmentCheckpointState;
      evidence: SellerFulfilmentCheckpointState;
      finalReceipt: SellerFulfilmentCheckpointState;
      result: SellerFulfilmentCheckpointState;
      updatedAt: number;
    };

export type SellerFulfilmentStatusLoad =
  | { status: "missing" }
  | { status: "corrupt"; reason: string }
  | { status: "unsupported"; version: number }
  | {
      status: "ok";
      jobId: string;
      phase: string;
      revision: number;
      lease?: { owner: string; generation: number; expiresAt: number };
      delivery: SellerFulfilmentCheckpointState;
      evidence: SellerFulfilmentCheckpointState;
      receipts: Record<string, string>;
      updatedAt: number;
    };

/** Read-only cryptographic dependencies for authenticating a persisted terminal result. */
export interface VerifyDurableSellerTerminalResultInput {
  record: unknown;
  suppliedResult: Extract<SellerFulfilmentResult, { decision: "completed" }>;
  /** Independently trusted identity expected to have written the delivery anchor. */
  expectedDeliveryWriter: {
    role: "seller";
    primaryClaim: string;
  };
  verifyEvidenceSignature: SellerFulfilmentDeps["verifyEvidenceSignature"];
  verifyAuditSourceCommitmentSignature:
    SellerFulfilmentDeps["verifyAuditSourceCommitmentSignature"];
  verifyAnchorReceipt: SellerFulfilmentDeps["verifyAnchorReceipt"];
}

/** Cryptographic verification seam held by a durable bundle coordinator. */
export type DurableSellerTerminalVerification = Pick<
  VerifyDurableSellerTerminalResultInput,
  | "verifyEvidenceSignature"
  | "verifyAuditSourceCommitmentSignature"
  | "verifyAnchorReceipt"
>;

/** Exact authority and hashes recovered from a fully authenticated durable completion. */
export interface VerifiedDurableSellerTerminalResult {
  result: Extract<SellerFulfilmentResult, { decision: "completed" }>;
  binding: SessionPaymentAuthorizationBinding;
  handoff: SellerFulfilmentHandoff;
  /** Exact delivery receipt recovered from and authenticated against the durable WAL. */
  deliveryAnchorReceipt: AnchorReceipt;
  resultHash: string;
  finalReceiptHash: string;
}

/** Read-only input for deriving finalizer-ready audit facts from one terminal WAL. */
export type ProjectDurableSellerAuditPendingInput = Omit<
  VerifyDurableSellerTerminalResultInput,
  "suppliedResult"
> & {
  /** Independently authenticated CA-7 Agreement view retained for bundle finalization. */
  verifiedAgreement: SellerFulfilmentAgreement;
  /** Independently authenticated exact Listing version pinned by that Agreement. */
  verifiedListing: SellerFulfilmentListing;
};

/**
 * Authenticated, caller-assembly-free input pair for seller bundle finalization.
 * This focused projection covers a terminal delivery only when it is the final
 * pinned pipeline step; suffix phases require their own authenticated WAL.
 * Durable seller bundle finalization builds this projection from its WAL and
 * refuses to finalize unless the finalizer's terminal result, session and
 * session artifacts equal the projected ones (vet entries are compared without
 * their `sourceJobId`).
 */
export interface VerifiedDurableSellerAuditPendingProjection {
  terminal: VerifiedDurableSellerTerminalResult;
  session: SellerFulfilmentSessionRecord & {
    state: "audit-pending";
    endedAt?: never;
  };
  sessionArtifacts: SellerFulfilmentAuditArtifactsV1;
}
interface ConsumedAuthority {
  claim: SellerReceiptClaim;
  handoff: SellerFulfilmentHandoff;
  handoffEncoded: string;
  binding: SessionPaymentAuthorizationBinding;
}

type DurableNode =
  | { t: "null" }
  | { t: "undefined" }
  | { t: "boolean"; v: boolean }
  | { t: "number"; v: number }
  | { t: "negative-zero" }
  | { t: "string"; v: string }
  | { t: "bytes"; v: string }
  | { t: "array"; v: DurableNode[] }
  | { t: "object"; v: Array<[string, DurableNode]> };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const isNonEmpty = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.trim() === value;
const isHash = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const isSafeUint = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 &&
  !Object.is(value, -0);
const clone = <T>(value: T): T => structuredClone(value);

function evidenceBytes(evidence: unknown, evidenceHash: string): Uint8Array {
  if (!phaseOneWire) return signedBytes(ARTIFACT_SEPARATORS.SettlementEvidence, evidenceHash);
  const input = signingBytesFor(evidence, "SettlementEvidence", isSettlementEvidence);
  if (!input.ok || input.value.recordHash !== evidenceHash) {
    throw new Error("durable evidence publication signature is not authenticated");
  }
  return input.value.bytes;
}

function hasExactJcsView(value: unknown, seen = new WeakSet<object>()): boolean {
  if (value === undefined || typeof value === "function" || typeof value === "symbol" ||
      typeof value === "bigint") return false;
  if (typeof value === "number") return Number.isFinite(value) && !Object.is(value, -0);
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value !== "object" || seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    if (Object.keys(value).length !== value.length) return false;
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(value, index) ||
          !hasExactJcsView(value[index], seen)) return false;
    }
    return true;
  }
  const prototype = Object.getPrototypeOf(value) as object | null;
  if (prototype !== Object.prototype && prototype !== null) return false;
  const keys = Reflect.ownKeys(value);
  if (keys.some((key) => typeof key !== "string")) return false;
  for (const key of keys as string[]) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !("value" in descriptor) ||
        !hasExactJcsView(descriptor.value, seen)) return false;
  }
  return true;
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const sortedExpected = [...expected].sort();
  return actual.length === sortedExpected.length &&
    actual.every((key, index) => key === sortedExpected[index]);
}

function exactEnumerableDataDescriptors(
  value: unknown,
  expected: readonly string[],
): PropertyDescriptorMap | null {
  if (!isRecord(value) || nodeTypes.isProxy(value)) return null;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return null;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== expected.length ||
      keys.some((key) => typeof key !== "string" || !expected.includes(key))) {
    return null;
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (expected.some((key) => {
    const descriptor = descriptors[key];
    return !descriptor || descriptor.enumerable !== true || !("value" in descriptor);
  })) return null;
  return descriptors;
}

function isDeliverySubmission(value: unknown): value is SellerDeliverySubmission {
  if (!isRecord(value) || typeof value.status !== "string") return false;
  if (value.status === "accepted") {
    return hasExactKeys(value, ["status", "reconciliationId"]) &&
      isNonEmpty(value.reconciliationId);
  }
  if (value.status === "rejected") {
    return hasExactKeys(value, ["status", "reason"]) && isNonEmpty(value.reason);
  }
  return value.status === "indeterminate" &&
    hasExactKeys(value, [
      "status",
      "reason",
      ...(value.reconciliationId === undefined ? [] : ["reconciliationId"]),
    ]) &&
    isNonEmpty(value.reason) &&
    (value.reconciliationId === undefined || isNonEmpty(value.reconciliationId));
}

function isDeliveryReconciliation(value: unknown): value is SellerDeliveryReconciliation {
  if (!isRecord(value) || typeof value.status !== "string") return false;
  if (value.status === "complete") {
    return hasExactKeys(value, [
      "status",
      "reconciliationId",
      "observedAt",
      ...(value.blockNumber === undefined ? [] : ["blockNumber"]),
      ...(value.contentHash === undefined ? [] : ["contentHash"]),
    ]) && isNonEmpty(value.reconciliationId) && isSafeUint(value.observedAt) &&
      (value.contentHash === undefined || isNonEmpty(value.contentHash)) &&
      (value.blockNumber === undefined || isSafeUint(value.blockNumber));
  }
  if (value.status === "failed") {
    return hasExactKeys(value, [
      "status",
      "reason",
      "observedAt",
      ...(value.reconciliationId === undefined ? [] : ["reconciliationId"]),
    ]) && isNonEmpty(value.reason) && isSafeUint(value.observedAt) &&
      (value.reconciliationId === undefined || isNonEmpty(value.reconciliationId));
  }
  if (value.status === "pending" || value.status === "indeterminate") {
    return hasExactKeys(value, [
      "status",
      "reason",
      ...(value.reconciliationId === undefined ? [] : ["reconciliationId"]),
    ]) && isNonEmpty(value.reason) &&
      (value.reconciliationId === undefined || isNonEmpty(value.reconciliationId));
  }
  return value.status === "absent" && hasExactKeys(value, ["status", "reason"]) &&
    isNonEmpty(value.reason);
}

function isEvidenceAnchorResult(value: unknown): value is SellerEvidenceAnchorResult {
  if (!isRecord(value) || typeof value.status !== "string") return false;
  if (value.status === "anchored") {
    return hasExactKeys(value, ["status", "ref", "anchorReceipt"]) &&
      isAttestationRef(value.ref) && isAnchorReceipt(value.anchorReceipt);
  }
  return (value.status === "rejected" || value.status === "indeterminate") &&
    hasExactKeys(value, ["status", "reason"]) && isNonEmpty(value.reason);
}

function hasDefinitiveAnchorBinding(
  value: Extract<SellerEvidenceAnchorResult, { status: "anchored" }>,
  expectedHash: string,
  expectedWriter: string,
): boolean {
  return value.ref.anchor.kind === "storage-program" &&
    value.ref.contentHash === expectedHash &&
    (value.ref.signer === undefined || value.ref.signer === expectedWriter) &&
    value.anchorReceipt.logicalAddress === value.ref.anchor.locator &&
    value.anchorReceipt.contentHash === expectedHash &&
    value.anchorReceipt.writer === expectedWriter &&
    value.anchorReceipt.observationDisposition === "established" &&
    (value.anchorReceipt.state === "included" ||
      value.anchorReceipt.state === "finalized");
}

function isDefinitivePayloadAnchorResult(
  value: unknown,
  input: Readonly<PayloadAnchorInput>,
): value is SellerEvidenceAnchorResult {
  if (!isEvidenceAnchorResult(value)) return false;
  if (value.status !== "anchored") return true;
  const signature = input.record.signature;
  return isComponentSignature(signature) &&
    exact(value.ref, input.ref) &&
    input.ref.contentHash === input.recordHash &&
    signedEvidenceHash(input.record) === input.recordHash &&
    hasDefinitiveAnchorBinding(value, input.recordHash, signature.signer);
}

function isDefinitiveEvidenceAnchorResult(
  value: unknown,
  input: Readonly<EvidenceAnchorInput>,
): value is SellerEvidenceAnchorResult {
  if (!isEvidenceAnchorResult(value)) return false;
  if (value.status !== "anchored") return true;
  if (!isSettlementEvidence(input.evidence) ||
      signedEvidenceHash(input.evidence) !== input.evidenceHash) {
    return false;
  }
  return hasDefinitiveAnchorBinding(
    value,
    input.evidenceHash,
    input.evidence.signature.signer,
  );
}

function isFinalSessionReceiptResult(
  value: unknown,
): value is SellerFinalSessionReceiptResult {
  if (!isRecord(value) || typeof value.status !== "string") return false;
  if (value.status === "recorded") {
    if (!hasExactKeys(value, ["status", "receipt"])) return false;
    try {
      encodeDurable(value.receipt);
      return true;
    } catch {
      return false;
    }
  }
  return (value.status === "rejected" || value.status === "indeterminate") &&
    hasExactKeys(value, ["status", "reason"]) && isNonEmpty(value.reason);
}

function isVerificationResult(value: unknown): value is
  | { disposition: "valid" }
  | { disposition: "invalid" | "indeterminate" | "error"; reason: string } {
  if (!isRecord(value) || typeof value.disposition !== "string") return false;
  return value.disposition === "valid"
    ? hasExactKeys(value, ["disposition"])
    : ["invalid", "indeterminate", "error"].includes(value.disposition) &&
      hasExactKeys(value, ["disposition", "reason"]) && isNonEmpty(value.reason);
}

function isAuthoritativeAbsence(value: unknown): value is SellerEffectAuthoritativeAbsence {
  return isRecord(value) && value.status === "absent" &&
    hasExactKeys(value, ["status", "reason"]) && isNonEmpty(value.reason);
}

function isFulfilmentResolution<T>(
  value: unknown,
  validateVerified: (candidate: unknown) => candidate is T,
): value is SellerFulfilmentResolution<T> {
  if (!isRecord(value) || typeof value.status !== "string") return false;
  if (value.status === "verified") {
    return hasExactKeys(value, ["status", "value"]) && validateVerified(value.value);
  }
  return (value.status === "rejected" || value.status === "indeterminate") &&
    hasExactKeys(value, ["status", "reason"]) && isNonEmpty(value.reason);
}

function isEstablishedIncludedReceipt(
  value: unknown,
  logicalAddress: string,
  contentHash?: string,
): value is AnchorReceipt {
  return isAnchorReceipt(value) && value.logicalAddress === logicalAddress &&
    (contentHash === undefined || value.contentHash === contentHash) &&
    value.observationDisposition === "established" &&
    (value.state === "included" || value.state === "finalized");
}

function isPayloadReadback(
  value: unknown,
  ref: Readonly<SellerAttestationRef>,
): value is PayloadReadback {
  return isFulfilmentResolution(value, (candidate): candidate is SellerResolvedPayloadAttestation =>
    isRecord(candidate) && hasExactKeys(candidate, ["record", "anchorReceipt"]) &&
    isRecord(candidate.record) &&
    isEstablishedIncludedReceipt(
      candidate.anchorReceipt,
      ref.anchor.locator,
      ref.contentHash,
    )
  );
}

function isDeliveryReadback(
  value: unknown,
  logicalAddress: string,
): value is DeliveryReadback {
  return isFulfilmentResolution(value, (candidate): candidate is SellerResolvedDelivery =>
    isRecord(candidate) && hasExactKeys(candidate, ["artifact", "anchorReceipt"]) &&
    isRecord(candidate.artifact) &&
    isEstablishedIncludedReceipt(candidate.anchorReceipt, logicalAddress)
  );
}

function isEvidenceReadback(
  value: unknown,
  ref: Readonly<SellerAttestationRef>,
): value is EvidenceReadback {
  return isFulfilmentResolution(value, (candidate): candidate is unknown =>
    isRecord(candidate) && isComponentSignature(candidate.signature) &&
    signedEvidenceHash(candidate) === ref.contentHash &&
    (ref.signer === undefined || candidate.signature.signer === ref.signer)
  );
}

function signedEvidenceHash(value: unknown): string | null {
  if (!isRecord(value) || !hasExactJcsView(value) ||
      !isComponentSignature(value.signature)) return null;
  const { signature: _signature, ...unsigned } = value;
  try {
    return sha256Hex(canonicalize(unsigned));
  } catch {
    return null;
  }
}

function retainedDeliverableBinding(
  handoff: SellerFulfilmentHandoff,
): { contentHash: string; attestationRef?: SellerAttestationRef } | null {
  if (handoff.candidate.status !== "prepared" ||
      !isRecord(handoff.candidate.delivery.artifact)) {
    return null;
  }
  const artifact = handoff.candidate.delivery.artifact;
  try {
    if (handoff.phase === "deliver-storage-program" &&
        artifact.kind === "deliver-storage-program") {
      return { contentHash: sha256Hex(canonicalize(artifact.cleartextPayload)) };
    }
    if (handoff.phase === "deliver-entitlement" &&
        artifact.kind === "deliver-entitlement") {
      const contentHash = signedEvidenceHash(artifact.cleartextPayload);
      return contentHash ? { contentHash } : null;
    }
    if (handoff.phase === "deliver-attested-payload" &&
        artifact.kind === "deliver-attested-payload" &&
        artifact.cleartextBytes instanceof Uint8Array &&
        isAttestationRef(artifact.attestationRef)) {
      return {
        contentHash: sha256Hex(artifact.cleartextBytes),
        attestationRef: clone(artifact.attestationRef),
      };
    }
  } catch {
    return null;
  }
  return null;
}

function retainedAnchoredContentHash(handoff: SellerFulfilmentHandoff): string | null {
  if (handoff.candidate.status !== "prepared" ||
      !isRecord(handoff.candidate.delivery.artifact)) return null;
  const artifact = handoff.candidate.delivery.artifact;
  try {
    if (handoff.phase === "deliver-storage-program" &&
        artifact.kind === "deliver-storage-program") {
      return sha256Hex(canonicalize(artifact.anchoredValue));
    }
    if (handoff.phase === "deliver-entitlement" &&
        artifact.kind === "deliver-entitlement") {
      return signedEvidenceHash(artifact.anchoredValue);
    }
    if (handoff.phase === "deliver-attested-payload" &&
        artifact.kind === "deliver-attested-payload" &&
        artifact.anchoredValue instanceof Uint8Array) {
      return sha256Hex(artifact.anchoredValue);
    }
  } catch {
    return null;
  }
  return null;
}

function toDurableNode(value: unknown, seen = new Set<object>(), depth = 0): DurableNode {
  if (depth > 96) throw new TypeError("durable value exceeds maximum nesting depth");
  if (value === null) return { t: "null" };
  if (value === undefined) return { t: "undefined" };
  if (typeof value === "boolean") return { t: "boolean", v: value };
  if (typeof value === "string") return { t: "string", v: value };
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError("durable numbers must be finite");
    }
    if (Object.is(value, -0)) return { t: "negative-zero" };
    return { t: "number", v: value };
  }
  if (value instanceof Uint8Array) {
    return { t: "bytes", v: Buffer.from(value).toString("base64url") };
  }
  if (typeof value !== "object") {
    throw new TypeError(`unsupported durable value type ${typeof value}`);
  }
  if (seen.has(value)) throw new TypeError("cyclic durable value");
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const expectedKeys = new Set<string>(["length"]);
      const items: DurableNode[] = [];
      for (let index = 0; index < value.length; index += 1) {
        const key = String(index);
        expectedKeys.add(key);
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !("value" in descriptor)) {
          throw new TypeError("durable arrays must be dense data-value arrays");
        }
        items.push(toDurableNode(descriptor.value, seen, depth + 1));
      }
      const ownKeys = Reflect.ownKeys(value);
      if (ownKeys.some((key) => typeof key !== "string" || !expectedKeys.has(key)) ||
          ownKeys.length !== expectedKeys.size) {
        throw new TypeError("durable arrays cannot have holes or extra properties");
      }
      return {
        t: "array",
        v: items,
      };
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError("durable objects must be plain records");
    }
    return {
      t: "object",
      v: Object.keys(value as Record<string, unknown>)
        .sort()
        .map((key) => [
          key,
          toDurableNode((value as Record<string, unknown>)[key], seen, depth + 1),
        ]),
    };
  } finally {
    seen.delete(value);
  }
}

function encodeDurable(value: unknown): string {
  return Buffer.from(JSON.stringify(toDurableNode(value)), "utf8").toString("base64url");
}

function fromDurableNode(node: unknown, depth = 0): unknown {
  if (depth > 96 || !isRecord(node) || !isNonEmpty(node.t)) {
    throw new TypeError("malformed durable value");
  }
  switch (node.t) {
    case "null":
      if (!hasExactKeys(node, ["t"])) throw new TypeError("malformed durable null");
      return null;
    case "undefined":
      if (!hasExactKeys(node, ["t"])) throw new TypeError("malformed durable undefined");
      return undefined;
    case "boolean":
      if (!hasExactKeys(node, ["t", "v"]) || typeof node.v !== "boolean") {
        throw new TypeError("malformed durable boolean");
      }
      return node.v;
    case "number":
      if (!hasExactKeys(node, ["t", "v"]) || typeof node.v !== "number" ||
          !Number.isFinite(node.v) || Object.is(node.v, -0)) {
        throw new TypeError("malformed durable number");
      }
      return node.v;
    case "negative-zero":
      if (!hasExactKeys(node, ["t"])) {
        throw new TypeError("malformed durable negative zero");
      }
      return -0;
    case "string":
      if (!hasExactKeys(node, ["t", "v"]) || typeof node.v !== "string") {
        throw new TypeError("malformed durable string");
      }
      return node.v;
    case "bytes": {
      if (!hasExactKeys(node, ["t", "v"]) || typeof node.v !== "string" ||
          node.v.length % 4 === 1 ||
          !/^[A-Za-z0-9_-]*$/.test(node.v)) {
        throw new TypeError("malformed durable bytes");
      }
      const bytes = Buffer.from(node.v, "base64url");
      if (bytes.toString("base64url") !== node.v) {
        throw new TypeError("non-canonical durable bytes");
      }
      return Uint8Array.from(bytes);
    }
    case "array":
      if (!hasExactKeys(node, ["t", "v"]) || !Array.isArray(node.v)) {
        throw new TypeError("malformed durable array");
      }
      return node.v.map((item) => fromDurableNode(item, depth + 1));
    case "object": {
      if (!hasExactKeys(node, ["t", "v"]) || !Array.isArray(node.v)) {
        throw new TypeError("malformed durable object");
      }
      const result: Record<string, unknown> = {};
      const keys = new Set<string>();
      for (const entry of node.v) {
        if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" ||
            keys.has(entry[0])) {
          throw new TypeError("malformed durable object entry");
        }
        keys.add(entry[0]);
        Object.defineProperty(result, entry[0], {
          value: fromDurableNode(entry[1], depth + 1),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return result;
    }
    default:
      throw new TypeError("unknown durable value tag");
  }
}

function decodeDurable<T>(encoded: string): T {
  if (!/^[A-Za-z0-9_-]+$/.test(encoded) || encoded.length % 4 === 1) {
    throw new TypeError("malformed durable encoding");
  }
  const bytes = Buffer.from(encoded, "base64url");
  if (bytes.toString("base64url") !== encoded) {
    throw new TypeError("non-canonical durable encoding");
  }
  const decoded = fromDurableNode(JSON.parse(bytes.toString("utf8"))) as T;
  if (encodeDurable(decoded) !== encoded) {
    throw new TypeError("non-canonical durable value encoding");
  }
  return decoded;
}

function durableHash(encoded: string): string {
  return sha256Hex(Buffer.from(encoded, "utf8"));
}

function exact(left: unknown, right: unknown): boolean {
  try {
    return encodeDurable(left) === encodeDurable(right);
  } catch {
    return false;
  }
}

function isCanonicalSettlementId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (/^demos:[0-9a-f]{64}$/.test(value)) return true;
  const match = /^evm:([1-9][0-9]*):([0-9a-f]{64}):(0|[1-9][0-9]*)$/.exec(value);
  if (!match) return false;
  const chainId = Number(match[1]);
  const logIndex = Number(match[3]);
  return Number.isSafeInteger(chainId) && chainId > 0 &&
    Number.isSafeInteger(logIndex) && logIndex >= 0;
}

function deriveConsumedAuthority(
  claimValue: unknown,
  handoffValue: unknown,
): ConsumedAuthority {
  const claim = clone(claimValue);
  const handoff = clone(handoffValue);
  if (!isValidSellerReceiptClaim(claim) || !isSellerFulfilmentHandoff(handoff)) {
    throw new TypeError("receipt store returned malformed consumed authority");
  }
  const authorization = claim.authorization;
  const authorizationHash = sha256Hex(canonicalize(authorization));
  const expectedFulfilmentId = sellerFulfilmentId({
    jobId: authorization.jobId,
    paymentPhaseIndex: authorization.phaseIndex,
    deliveryPhaseIndex: handoff.deliveryPhaseIndex,
    settlementId: authorization.settlementId,
    agreementHash: authorization.agreementHash,
    paymentEvidenceHash: authorization.evidenceHash,
  });
  if (
    handoff.jobId !== authorization.jobId ||
    handoff.agreementHash !== authorization.agreementHash ||
    handoff.authorizationHash !== authorizationHash ||
    handoff.fulfilmentId !== expectedFulfilmentId ||
    handoff.settlementId !== authorization.settlementId ||
    handoff.paymentEvidenceHash !== authorization.evidenceHash ||
    handoff.paymentPhaseIndex !== authorization.phaseIndex ||
    !isHash(handoff.authorizationHash) ||
    !isHash(handoff.fulfilmentId) ||
    !isHash(handoff.agreementHash) ||
    !isHash(handoff.paymentEvidenceHash) ||
    !isCanonicalSettlementId(handoff.settlementId) ||
    !isSafeUint(handoff.paymentPhaseIndex) ||
    !isSafeUint(handoff.deliveryPhaseIndex)
  ) {
    throw new TypeError("consumed handoff contradicts its retained payment authorization");
  }
  retainedEvidenceAuthority(handoff, authorization);
  const handoffEncoded = encodeDurable(handoff);
  return {
    claim,
    handoff,
    handoffEncoded,
    binding: {
      authorizationHash,
      fulfilmentId: handoff.fulfilmentId,
      handoffBindingHash: durableHash(handoffEncoded),
      agreementHash: handoff.agreementHash,
      paymentEvidenceHash: handoff.paymentEvidenceHash,
      settlementId: handoff.settlementId,
      paymentPhaseIndex: handoff.paymentPhaseIndex,
      deliveryPhaseIndex: handoff.deliveryPhaseIndex,
    },
  };
}

function retainedEvidenceAuthority(
  handoff: SellerFulfilmentHandoff,
  authorization: SellerPaymentAuthorization,
): string {
  const orchestrators = handoff.auditSource.session.parties.filter(
    (party) => party.role === "orchestrator",
  );
  if (orchestrators.length !== 1 ||
      handoff.evidenceAuthority.primaryClaim !== orchestrators[0]!.primaryClaim ||
      authorization.commitment.signer !== orchestrators[0]!.primaryClaim ||
      handoff.auditSourceCommitment.signature.signer !==
        handoff.evidenceAuthority.primaryClaim ||
      handoff.auditSourceCommitment.signature.algorithm !==
        handoff.evidenceAuthority.algorithm) {
    throw new Error(
      "durable audit source lacks its exact authenticated commitment orchestrator authority",
    );
  }
  return handoff.evidenceAuthority.primaryClaim;
}
function deriveCompletedAuthorityFromRecord(
  record: SessionRecord,
  suppliedResult: Extract<SellerFulfilmentResult, { decision: "completed" }>,
): ConsumedAuthority {
  if (!isRecord(suppliedResult) || suppliedResult.decision !== "completed" ||
      !isRecord(suppliedResult.consumedPaymentAuthorization) ||
      !isRecord(suppliedResult.bundleContribution) ||
      !isRecord(suppliedResult.bundleContribution.phaseSummary)) {
    throw new Error("supplied durable completion is malformed");
  }
  const authorization = clone(suppliedResult.consumedPaymentAuthorization);
  const claim: SellerReceiptClaim = {
    settlementId: authorization.settlementId,
    jobId: authorization.jobId,
    phaseIndex: authorization.phaseIndex,
    observedAt: authorization.evidenceInput?.observedAt,
    evidenceHash: authorization.evidenceHash,
    authorization,
  };
  if (!isValidSellerReceiptClaim(claim)) {
    throw new Error("supplied durable completion lacks a valid consumed authorization");
  }
  const deliveryPhaseIndex = suppliedResult.bundleContribution.phaseSummary.index;
  if (!isSafeUint(deliveryPhaseIndex)) {
    throw new Error("supplied durable completion has an invalid delivery phase index");
  }
  const authorizationHash = sha256Hex(canonicalize(authorization));
  const expectedFulfilmentId = sellerFulfilmentId({
    jobId: authorization.jobId,
    paymentPhaseIndex: authorization.phaseIndex,
    deliveryPhaseIndex,
    settlementId: authorization.settlementId,
    agreementHash: authorization.agreementHash,
    paymentEvidenceHash: authorization.evidenceHash,
  });
  if (suppliedResult.fulfilmentId !== expectedFulfilmentId ||
      record.jobId !== authorization.jobId ||
      record.agreementHash !== authorization.agreementHash) {
    throw new Error("supplied durable completion contradicts the persisted session identity");
  }
  const matchingBindings = record.paymentAuthorizations.filter((binding) =>
    binding.authorizationHash === authorizationHash &&
    binding.fulfilmentId === expectedFulfilmentId &&
    binding.agreementHash === authorization.agreementHash &&
    binding.paymentEvidenceHash === authorization.evidenceHash &&
    binding.settlementId === authorization.settlementId &&
    binding.paymentPhaseIndex === authorization.phaseIndex &&
    binding.deliveryPhaseIndex === deliveryPhaseIndex
  );
  if (matchingBindings.length !== 1) {
    throw new Error("durable session lacks the exact completed payment authorization binding");
  }
  const binding = matchingBindings[0]!;
  const handoffCheckpoint = latestCheckpoint(
    record,
    sellerFulfilmentCheckpointKey.handoff(deliveryPhaseIndex),
  );
  const handoffData = handoffCheckpoint?.data;
  if (handoffCheckpoint?.stage !== "outcome" || !handoffData ||
      !hasExactKeys(handoffData, ["fulfilmentId", "handoffBindingHash", "handoff"]) ||
      handoffData.fulfilmentId !== binding.fulfilmentId ||
      handoffData.handoffBindingHash !== binding.handoffBindingHash ||
      typeof handoffData.handoff !== "string" ||
      durableHash(handoffData.handoff) !== binding.handoffBindingHash) {
    throw new Error("durable completion lacks its exact consumed handoff outcome");
  }
  const handoff = decodeDurable<unknown>(handoffData.handoff);
  const authority = deriveConsumedAuthority(claim, handoff);
  if (!exact(authority.binding, binding) ||
      authority.handoffEncoded !== handoffData.handoff) {
    throw new Error("durable consumed handoff contradicts its payment authorization binding");
  }
  return authority;
}

function assertRequestBindsConsumedAuthority(
  request: SellerFulfilmentRequest,
  authority: ConsumedAuthority,
): void {
  const requestHasAdmission = Object.prototype.hasOwnProperty.call(
    request,
    "payloadVerificationProducerAdmission",
  );
  const retainedHasAdmission = Object.prototype.hasOwnProperty.call(
    authority.claim.authorization,
    "payloadVerificationProducerAdmission",
  );
  if (!hasExactKeys(request as unknown as Record<string, unknown>, [
    "agreementRef",
    "agreementHash",
    "commitmentRef",
    "deliveryPhaseIndex",
    "paymentPermitId",
    ...(requestHasAdmission ? ["payloadVerificationProducerAdmission"] : []),
  ]) || !isNonEmpty(request.paymentPermitId) ||
      !isNonEmpty(request.agreementRef) || !isHash(request.agreementHash) ||
      !isNonEmpty(request.commitmentRef) ||
      !isSafeUint(request.deliveryPhaseIndex) || request.deliveryPhaseIndex === 0 ||
      request.agreementRef !== authority.handoff.agreementRef ||
      request.agreementHash !== authority.handoff.agreementHash ||
      request.commitmentRef !== authority.handoff.commitmentRef ||
      request.deliveryPhaseIndex !== authority.handoff.deliveryPhaseIndex ||
      requestHasAdmission !== retainedHasAdmission ||
      (requestHasAdmission && !exact(
        request.payloadVerificationProducerAdmission,
        authority.claim.authorization.payloadVerificationProducerAdmission,
      ))) {
    throw new Error("current request contradicts the exact consumed fulfilment handoff");
  }
}

function bindCaptured<T>(callback: T, owner: unknown): T {
  return Function.prototype.bind.call(callback as unknown as Function, owner) as T;
}

function captureStore(source: FencedSessionStoreV2): FencedSessionStoreV2 {
  const apiVersion = source.apiVersion;
  const createSource = source.create;
  const loadSource = source.load;
  const transitionSource = source.transition;
  const claimCheckpointSource = source.claimCheckpoint;
  const acquireLeaseSource = source.acquireLease;
  const renewLeaseSource = source.renewLease;
  const bindSessionAuthorizationSource = source.bindSessionAuthorization;
  const bindHashSource = source.bindHash;
  const listSource = source.list;
  if (apiVersion !== FENCED_SESSION_STORE_VERSION) {
    throw new TypeError("seller durability requires an explicit generation-fenced store v2");
  }
  if ([
    createSource,
    loadSource,
    transitionSource,
    claimCheckpointSource,
    acquireLeaseSource,
    renewLeaseSource,
    bindSessionAuthorizationSource,
    bindHashSource,
    listSource,
  ].some((candidate) => typeof candidate !== "function")) {
    throw new TypeError("generation-fenced store v2 has a non-callable method");
  }
  const create = bindCaptured(createSource, source);
  const load = bindCaptured(loadSource, source);
  const transition = bindCaptured(transitionSource, source);
  const claimCheckpoint = bindCaptured(claimCheckpointSource, source);
  const acquireLease = bindCaptured(acquireLeaseSource, source);
  const renewLease = bindCaptured(renewLeaseSource, source);
  const bindSessionAuthorization = bindCaptured(bindSessionAuthorizationSource, source);
  const bindHash = bindCaptured(bindHashSource, source);
  const list = bindCaptured(listSource, source);
  const captured: FencedSessionStoreV2 = {
    apiVersion: FENCED_SESSION_STORE_VERSION,
    create: async (input) => clone(await create(clone(input))),
    load: async (jobId) => clone(await load(jobId)),
    transition: async (input) => clone(await transition(clone(input))),
    claimCheckpoint: async (input) => clone(await claimCheckpoint(clone(input))),
    acquireLease: async (input) => clone(await acquireLease(clone(input))),
    renewLease: async (input) => clone(await renewLease(clone(input))),
    bindSessionAuthorization: async (input) =>
      clone(await bindSessionAuthorization(clone(input))),
    bindHash: async (input) => clone(await bindHash(clone(input))),
    list: async (filter) => clone(await list(filter === undefined ? undefined : clone(filter))),
  };
  return Object.freeze(captured);
}

/** Most characters of a rejected Vet mode string that an error message repeats. */
const UNSUPPORTED_VET_MODE_QUOTE_LIMIT = 64;

/** The rejected Vet mode as error text: a string is cut and JSON-quoted, anything else is named by type. */
function describeUnsupportedVetMode(value: unknown): string {
  if (typeof value !== "string") return value === null ? "null" : `type ${typeof value}`;
  const quoted = JSON.stringify(value.slice(0, UNSUPPORTED_VET_MODE_QUOTE_LIMIT));
  return value.length > UNSUPPORTED_VET_MODE_QUOTE_LIMIT ? `${quoted}...` : quoted;
}

function captureDeps(source: DurableSellerFulfilmentDeps): DurableSellerFulfilmentDeps {
  const receiptStoreSource = source.receiptStore;
  const auditSourceProfile = source.auditSourceProfile;
  const acceptsPresenceOnlyVetRequirements = source.acceptsPresenceOnlyVetRequirements === true ? true : undefined;
  const vetMode = sellerFulfilmentVetModeOf(source.vetMode);
  const resolveAuditSourceSource = source.resolveAuditSource;
  const resolveAgreementSource = source.resolveAgreement;
  const resolveListingSource = source.resolveListing;
  const prepareDeliverySource = source.prepareDelivery;
  const submitDeliverySource = source.submitDelivery;
  const reconcileDeliverySource = source.reconcileDelivery;
  const resolveDeliverySource = source.resolveDelivery;
  const verifyAnchorReceiptSource = source.verifyAnchorReceipt;
  const verifyDeliverySchemaSource = source.verifyDeliverySchema;
  const verifyEncryptedDeliverySource = source.verifyEncryptedDelivery;
  const resolvePayloadAttestationSource = source.resolvePayloadAttestation;
  const anchorPayloadAttestationSource = source.anchorPayloadAttestation;
  const resolvePayloadVerificationCapabilitySource = source.resolvePayloadVerificationCapability;
  const verifyPayloadAttestationSignatureSource = source.verifyPayloadAttestationSignature;
  const verifyPayloadMethodProofSource = source.verifyPayloadMethodProof;
  const verifyEntitlementSignatureSource = source.verifyEntitlementSignature;
  const evidenceSignerSource = source.evidenceSigner;
  const auditSourceCommitmentSignerSource = source.auditSourceCommitmentSigner;
  const verifyEvidenceSignatureSource = source.verifyEvidenceSignature;
  const verifyAuditSourceCommitmentSignatureSource =
    source.verifyAuditSourceCommitmentSignature;
  const anchorEvidenceSource = source.anchorEvidence;
  const resolveEvidenceSource = source.resolveEvidence;
  const nowMsSource = source.nowMs;
  if (!receiptStoreSource || typeof receiptStoreSource !== "object" ||
      !evidenceSignerSource || typeof evidenceSignerSource !== "object" ||
      !auditSourceCommitmentSignerSource ||
      typeof auditSourceCommitmentSignerSource !== "object" ||
      auditSourceProfile !== "v2") {
    throw new TypeError("receipt store, audit profile, or fulfilment signer is unavailable");
  }
  if (vetMode === null) {
    throw new TypeError(
      `the durable fulfilment Vet mode is unsupported: ${describeUnsupportedVetMode(source.vetMode)}`,
    );
  }
  const claimSource = receiptStoreSource.claim;
  const inspectPermitSource = receiptStoreSource.inspectPermit;
  const consumePermitSource = receiptStoreSource.consumePermit;
  const evidenceAlgorithm = evidenceSignerSource.algorithm;
  const evidenceSignerClaim = evidenceSignerSource.signer;
  const evidenceSignSource = evidenceSignerSource.sign;
  const auditSourceCommitmentAlgorithm = auditSourceCommitmentSignerSource.algorithm;
  const auditSourceCommitmentSignerClaim = auditSourceCommitmentSignerSource.signer;
  const auditSourceCommitmentSignSource = auditSourceCommitmentSignerSource.sign;
  if ([
    resolveAuditSourceSource,
    resolveAgreementSource,
    resolveListingSource,
    prepareDeliverySource,
    submitDeliverySource,
    reconcileDeliverySource,
    resolveDeliverySource,
    verifyAnchorReceiptSource,
    verifyEvidenceSignatureSource,
    verifyAuditSourceCommitmentSignatureSource,
    anchorEvidenceSource,
    resolveEvidenceSource,
    nowMsSource,
    claimSource,
    inspectPermitSource,
    consumePermitSource,
    evidenceSignSource,
    auditSourceCommitmentSignSource,
  ].some((candidate) => typeof candidate !== "function")) {
    throw new TypeError("a required durable fulfilment dependency is not callable");
  }
  if ([
    verifyDeliverySchemaSource,
    verifyEncryptedDeliverySource,
    resolvePayloadAttestationSource,
    anchorPayloadAttestationSource,
    resolvePayloadVerificationCapabilitySource,
    verifyPayloadAttestationSignatureSource,
    verifyPayloadMethodProofSource,
    verifyEntitlementSignatureSource,
  ].some((candidate) => candidate !== undefined && typeof candidate !== "function")) {
    throw new TypeError("an optional durable fulfilment dependency is not callable");
  }
  const captured: DurableSellerFulfilmentDeps = Object.freeze({
    auditSourceProfile,
    acceptsPresenceOnlyVetRequirements,
    vetMode,
    receiptStore: Object.freeze({
      claim: bindCaptured(claimSource, receiptStoreSource),
      inspectPermit: bindCaptured(inspectPermitSource, receiptStoreSource),
      consumePermit: bindCaptured(consumePermitSource, receiptStoreSource),
    }),
    resolveAgreement: bindCaptured(resolveAgreementSource, source),
    resolveListing: bindCaptured(resolveListingSource, source),
    resolveAuditSource: bindCaptured(resolveAuditSourceSource, source),
    prepareDelivery: bindCaptured(prepareDeliverySource, source),
    submitDelivery: bindCaptured(submitDeliverySource, source),
    reconcileDelivery: bindCaptured(reconcileDeliverySource, source),
    resolveDelivery: bindCaptured(resolveDeliverySource, source),
    verifyAnchorReceipt: bindCaptured(verifyAnchorReceiptSource, source),
    ...(verifyDeliverySchemaSource
      ? { verifyDeliverySchema: bindCaptured(verifyDeliverySchemaSource, source) }
      : {}),
    ...(verifyEncryptedDeliverySource
      ? { verifyEncryptedDelivery: bindCaptured(verifyEncryptedDeliverySource, source) }
      : {}),
    ...(resolvePayloadAttestationSource
      ? { resolvePayloadAttestation: bindCaptured(resolvePayloadAttestationSource, source) }
      : {}),
    ...(anchorPayloadAttestationSource
      ? { anchorPayloadAttestation: bindCaptured(anchorPayloadAttestationSource, source) }
      : {}),
    ...(resolvePayloadVerificationCapabilitySource
      ? {
          resolvePayloadVerificationCapability:
            bindCaptured(resolvePayloadVerificationCapabilitySource, source),
        }
      : {}),
    ...(verifyPayloadAttestationSignatureSource
      ? {
          verifyPayloadAttestationSignature:
            bindCaptured(verifyPayloadAttestationSignatureSource, source),
        }
      : {}),
    ...(verifyPayloadMethodProofSource
      ? { verifyPayloadMethodProof: bindCaptured(verifyPayloadMethodProofSource, source) }
      : {}),
    ...(verifyEntitlementSignatureSource
      ? { verifyEntitlementSignature: bindCaptured(verifyEntitlementSignatureSource, source) }
      : {}),
    evidenceSigner: Object.freeze({
      algorithm: evidenceAlgorithm,
      signer: evidenceSignerClaim,
      sign: bindCaptured(evidenceSignSource, evidenceSignerSource),
    }),
    auditSourceCommitmentSigner: Object.freeze({
      algorithm: auditSourceCommitmentAlgorithm,
      signer: auditSourceCommitmentSignerClaim,
      sign: bindCaptured(
        auditSourceCommitmentSignSource,
        auditSourceCommitmentSignerSource,
      ),
    }),
    verifyEvidenceSignature: bindCaptured(verifyEvidenceSignatureSource, source),
    verifyAuditSourceCommitmentSignature: bindCaptured(
      verifyAuditSourceCommitmentSignatureSource,
      source,
    ),
    anchorEvidence: bindCaptured(anchorEvidenceSource, source),
    resolveEvidence: bindCaptured(resolveEvidenceSource, source),
    nowMs: bindCaptured(nowMsSource, source),
  });
  return captured;
}

function captureDurability(source: SellerFulfilmentDurability): SellerFulfilmentDurability {
  const storeSource = source.store;
  const workerId = source.workerId;
  const leaseTtlMs = source.leaseTtlMs;
  const leaseNowMsSource = source.leaseNowMs;
  const reconcilePayloadAttestationSource = source.reconcilePayloadAttestation;
  const reconcileDeliverySubmissionSource = source.reconcileDeliverySubmission;
  const reconcileEvidencePublicationSource = source.reconcileEvidencePublication;
  const publishFinalSessionReceiptSource = source.publishFinalSessionReceipt;
  const reconcileFinalSessionReceiptSource = source.reconcileFinalSessionReceipt;
  if (!isNonEmpty(workerId) || !Number.isFinite(leaseTtlMs) || leaseTtlMs <= 0) {
    throw new TypeError("durability requires a workerId and positive leaseTtlMs");
  }
  if (leaseNowMsSource !== undefined && typeof leaseNowMsSource !== "function") {
    throw new TypeError("durability lease clock is not callable");
  }
  if ([
    reconcilePayloadAttestationSource,
    reconcileDeliverySubmissionSource,
    reconcileEvidencePublicationSource,
    publishFinalSessionReceiptSource,
    reconcileFinalSessionReceiptSource,
  ].some((candidate) => typeof candidate !== "function")) {
    throw new TypeError("a required durability callback is not callable");
  }
  return Object.freeze({
    store: captureStore(storeSource),
    workerId,
    leaseTtlMs,
    ...(leaseNowMsSource
      ? { leaseNowMs: bindCaptured(leaseNowMsSource, source) }
      : {}),
    reconcilePayloadAttestation:
      bindCaptured(reconcilePayloadAttestationSource, source),
    reconcileDeliverySubmission:
      bindCaptured(reconcileDeliverySubmissionSource, source),
    reconcileEvidencePublication:
      bindCaptured(reconcileEvidencePublicationSource, source),
    publishFinalSessionReceipt:
      bindCaptured(publishFinalSessionReceiptSource, source),
    reconcileFinalSessionReceipt:
      bindCaptured(reconcileFinalSessionReceiptSource, source),
  });
}

function recordFromLoad(value: Awaited<ReturnType<FencedSessionStoreV2["load"]>>): SessionRecord {
  if (value.status !== "ok") {
    throw new Error(`durable session is ${value.status}`);
  }
  const violation = sessionRecordShapeViolation(value.record);
  if (violation) throw new Error(`durable session is corrupt: ${violation}`);
  return value.record;
}

interface SellerWalLineage {
  intentGeneration: number;
  outcomeGeneration?: number;
}

function sellerWalLineage(
  record: SessionRecord,
  checkpoint: SessionRecord["checkpoints"][number],
): SellerWalLineage | undefined {
  if (!checkpoint.key.startsWith("seller:")) return undefined;
  const data = checkpoint.data;
  const intentGeneration = data?.intentGeneration;
  const outcomeGeneration = data?.outcomeGeneration;
  if (!isSafeUint(intentGeneration) || intentGeneration === 0 ||
      intentGeneration > record.leaseGeneration) {
    throw new Error(
      `durable WAL ${checkpoint.key} lacks a valid intent generation`,
    );
  }
  if (checkpoint.stage === "intent") {
    if (outcomeGeneration !== undefined) {
      throw new Error(
        `durable WAL ${checkpoint.key} intent claims an outcome generation`,
      );
    }
    return { intentGeneration };
  }
  if (!isSafeUint(outcomeGeneration) || outcomeGeneration === 0 ||
      outcomeGeneration < intentGeneration ||
      outcomeGeneration > record.leaseGeneration) {
    throw new Error(
      `durable WAL ${checkpoint.key} lacks a valid takeover/outcome generation`,
    );
  }
  return { intentGeneration, outcomeGeneration };
}

function withoutSellerWalLineage(
  data: Record<string, CheckpointValue> | undefined,
): Record<string, CheckpointValue> | undefined {
  if (!data) return undefined;
  const {
    intentGeneration: _intentGeneration,
    outcomeGeneration: _outcomeGeneration,
    ...semantic
  } = data;
  return semantic;
}

function latestCheckpoint(record: SessionRecord, key: string) {
  const history = record.checkpoints.filter((checkpoint) => checkpoint.key === key);
  if (history.length === 0) return undefined;
  if (history.length > 2 || history[0]?.stage !== "intent" ||
      (history.length === 2 && history[1]?.stage !== "outcome")) {
    throw new Error(`durable WAL ${key} has an invalid intent/outcome history`);
  }
  for (const checkpoint of history) sellerWalLineage(record, checkpoint);
  if (history.length === 2) {
    const outcomeData = history[1]!.data ?? {};
    const permitsAuthoritativeAbsence =
      /^seller:(?:payload-publication|delivery):(0|[1-9][0-9]*)$/.test(key) &&
      outcomeData.authoritativeAbsence === true;
    const retainedIntentData = Object.fromEntries(
      Object.entries(outcomeData).filter(([field]) =>
        field !== "outputHash" && field !== "output" &&
        field !== "outcomeGeneration" &&
        !(permitsAuthoritativeAbsence && field === "authoritativeAbsence")
      ),
    );
    if (!exact(history[0]!.data ?? {}, retainedIntentData)) {
      throw new Error(`durable WAL ${key} outcome contradicts its retained intent`);
    }
  }
  const latest = history[history.length - 1];
  if (!latest || !key.startsWith("seller:")) return latest;
  return {
    ...latest,
    ...(latest.data
      ? { data: withoutSellerWalLineage(latest.data) }
      : {}),
  };
}

function checkpointState(record: SessionRecord, key: string): SellerFulfilmentCheckpointState {
  const checkpoint = latestCheckpoint(record, key);
  return checkpoint?.stage ?? "not-started";
}

function phase(
  state: "validation-pending" | "delivery-pending" | "delivery-recovery" |
    "evidence-pending" | "evidence-recovery" | "delivery-completed" |
    "delivery-failed" | "delivery-rejected",
  phaseIndex: number,
): string {
  return `seller:${state}:${phaseIndex}`;
}

const SELLER_DELIVERY_PHASE_RE =
  /^seller:(?:delivery-(?:pending|recovery|completed|failed|rejected)|evidence-(?:pending|recovery)|validation-pending):(0|[1-9][0-9]*)$/;

function terminalSellerPlan(
  record: SessionRecord,
): Readonly<TerminalBundlePlan> | undefined {
  const checkpoint = latestCheckpoint(record, "terminal:seller:authority");
  const data = checkpoint?.data;
  if (checkpoint?.stage !== "outcome" || !data || !hasExactKeys(data, [
    "authorityHash",
    "planHash",
    "plan",
    "planEncodingHash",
    "signerKeysHash",
    "localRole",
    "localClaim",
  ]) || data.localRole !== "seller" || !isHash(data.authorityHash) ||
      !isHash(data.planHash) || !isHash(data.planEncodingHash) ||
      !isHash(data.signerKeysHash) || typeof data.plan !== "string" ||
      !/^[A-Za-z0-9_-]+$/.test(data.plan) || data.plan.length % 4 === 1) {
    return undefined;
  }
  try {
    const bytes = Buffer.from(data.plan, "base64url");
    if (bytes.toString("base64url") !== data.plan) return undefined;
    const json = bytes.toString("utf8");
    if (!Buffer.from(json, "utf8").equals(bytes) ||
        sha256Hex(json) !== data.planEncodingHash) {
      return undefined;
    }
    const parsed = JSON.parse(json) as unknown;
    if (!isRecord(parsed) || canonicalize(parsed) !== json) return undefined;
    const plan = createTerminalBundlePlan(
      parsed.authority as TerminalBundleAuthority,
      parsed.signingMode as TerminalBundleSigningMode,
    );
    const localSigner = plan.requiredSigners.find((signer) => signer.role === "seller");
    if (!exact(plan, parsed) || plan.authorityHash !== data.authorityHash ||
        plan.planHash !== data.planHash || plan.authority.jobId !== record.jobId ||
        localSigner?.primaryClaim !== data.localClaim) {
      return undefined;
    }
    return plan;
  } catch {
    return undefined;
  }
}

function terminalSellerFailureRepresents(
  record: SessionRecord,
  result: Extract<SellerFulfilmentResult, { decision: "failed" }>,
  phaseIndex: number,
): boolean {
  const plan = terminalSellerPlan(record);
  if (!plan) return false;
  const authority = plan.authority;
  const source = result.bundleContribution.phaseSummary;
  const seller = authority.parties.find((party) => party.role === "seller");
  const terminalEntry = authority.phaseSummary.find(
    (entry) => entry.index === authority.terminalPhase.index,
  );
  return authority.terminalPhase.state === "failed" &&
    authority.terminalPhase.index === phaseIndex &&
    authority.terminalPhase.kind === source.kind &&
    authority.terminalPhase.errorClass === source.errorClass &&
    terminalEntry !== undefined && exact(terminalEntry, source) &&
    seller?.primaryClaim === result.evidence.signature.signer &&
    exact(authority.listingRef, result.consumedPaymentAuthorization.listingRef) &&
    authority.agreementRef?.anchor.locator ===
      result.consumedPaymentAuthorization.commitment.ref &&
    authority.agreementRef.contentHash ===
      result.consumedPaymentAuthorization.commitment.contentHash &&
    authority.settlementEvidence.some(
      (evidence) => exact(evidence, result.bundleContribution.settlementEvidence),
    );
}

function terminalPhaseStillRepresented(
  record: SessionRecord,
  result: TerminalFulfilmentResult,
  phaseIndex: number,
): boolean {
  const persistedPhase = record.phase;
  const exactPhase = result.decision === "completed"
    ? phase("delivery-completed", phaseIndex)
    : phase("delivery-failed", phaseIndex);
  if (persistedPhase === exactPhase) return true;
  if (persistedPhase === "seller:finalised") return true;
  if (result.decision === "completed" && [
    "seller:bundle-signing",
    "seller:bundle-anchor-pending",
    "seller:bundle-binding-signing",
    "seller:bundle-binding-publication-pending",
  ].includes(persistedPhase)) return true;
  // A failed delivery can advance only into the seller's terminal FAB
  // lifecycle. The exact, normatively re-derived authority plan must retain
  // this result's phase index, source entry, evidence, Listing, agreement, and
  // settlement reference; the role-local phase name alone proves nothing.
  if (result.decision !== "completed") {
    return persistedPhase.startsWith("terminal:seller:") &&
      terminalSellerFailureRepresents(record, result, phaseIndex);
  }
  // A successful earlier delivery remains an immutable replayable result while
  // the same job progresses through a strictly later delivery.
  const later = SELLER_DELIVERY_PHASE_RE.exec(persistedPhase);
  if (later === null) return false;
  const laterIndex = Number(later[1]);
  return Number.isSafeInteger(laterIndex) && laterIndex > phaseIndex;
}

interface ClaimedWal {
  state: "fresh" | "intent" | "outcome";
  record: SessionRecord;
  data: Record<string, CheckpointValue>;
}

interface RetainedDeliveryCheckpoint {
  stage: "intent" | "outcome";
  data: Record<string, CheckpointValue>;
  input: DeliverySubmitInput;
  output?: Exclude<SellerDeliverySubmission, { status: "indeterminate" }>;
  authoritativeAbsence?: true;
}

interface RetainedPayloadPublicationCheckpoint {
  stage: "intent" | "outcome";
  data: Record<string, CheckpointValue>;
  input: PayloadAnchorInput;
  output?: Exclude<SellerEvidenceAnchorResult, { status: "indeterminate" }>;
  authoritativeAbsence?: true;
}

interface TerminalSourceIdentity {
  decision: TerminalFulfilmentResult["decision"];
  effectSnapshotHash: string;
  failureSource: TerminalFailureSource | null;
}

interface RetainedEvidencePublicationCheckpoint {
  stage: "intent" | "outcome";
  data: Record<string, CheckpointValue>;
  input: EvidenceAnchorInput;
  terminalSource: TerminalSourceIdentity;
  output?: Extract<SellerEvidenceAnchorResult, { status: "anchored" }>;
}

type TerminalFailureSourceKind =
  | "dpa"
  | "preparation"
  | "delivery-reconciliation"
  | "delivery-readback-rejection"
  | "delivery-validation";

interface TerminalFailureSource {
  kind: TerminalFailureSourceKind;
  reason: string;
  observedAt: number;
  deliveryClosure:
    | "not-started"
    | "opening-reconciled-absent"
    | "submission-authoritatively-absent"
    | "reconciled-absent"
    | "reconciliation-failed"
    | "reconciliation-complete";
  payloadClosure:
    | "not-started"
    | "authoritatively-absent"
    | "rejected"
    | "anchored"
    | "legacy-readback";
}

const DPA_PAYLOAD_ABSENCE_REASON =
  "payload publication authoritatively absent before DPA terminalization";
const DPA_DELIVERY_ABSENCE_REASON =
  "delivery submission authoritatively absent before DPA terminalization";
const DPA_TERMINAL_REASON_PREFIX = "DPA terminal: ";
const NON_DPA_TERMINAL_REASON_PREFIX = "non-DPA terminal: ";

/** Keep the signed DPA reason namespace unambiguous without rejecting adapters. */
function nonDpaTerminalReason(reason: string): string {
  return reason.startsWith(DPA_TERMINAL_REASON_PREFIX)
    ? `${NON_DPA_TERMINAL_REASON_PREFIX}${reason}`
    : reason;
}

function nonDpaVerificationResult(value: unknown): unknown {
  if (isVerificationResult(value) && value.disposition === "invalid") {
    return {
      disposition: "invalid",
      reason: nonDpaTerminalReason(value.reason),
    };
  }
  return value;
}

/** The first read of the delivery as the session record keeps it, with the key it is saved under. */
interface SavedDeliveryRead {
  key: string;
  stage: "intent" | "outcome";
  data: Record<string, CheckpointValue>;
  deliveryStateAtObservation: "missing" | "intent" | "outcome";
  input: DeliveryReconciliationInput;
  output: Extract<SellerDeliveryReconciliation, { status: "complete" | "failed" }>;
}

class DurableCoordinator {
  /** This run's first read, kept in memory until the second read agrees. */
  #unsavedDeliveryRead: Pick<SavedDeliveryRead, "input" | "output"> | undefined;
  readonly #request: SellerFulfilmentRequest;
  readonly #deps: DurableSellerFulfilmentDeps;
  readonly #durability: SellerFulfilmentDurability;
  #authority?: ConsumedAuthority;
  #leaseToken?: SessionLeaseToken;
  #terminalReplay?: TerminalFulfilmentResult;
  #initializePromise?: Promise<void>;
  #lastApplicationNow?: number;
  accessTermStop?: Extract<SellerFulfilmentResult, { decision: "indeterminate" }>;

  static async verifyCompletedRecord(
    record: SessionRecord,
    suppliedResult: Extract<SellerFulfilmentResult, { decision: "completed" }>,
    authority: ConsumedAuthority,
    expectedDeliveryWriter: Readonly<{
      role: "seller";
      primaryClaim: string;
    }>,
    verification: DurableSellerTerminalVerification,
  ): Promise<VerifiedDurableSellerTerminalResult> {
    const request: SellerFulfilmentRequest = {
      agreementRef: authority.handoff.agreementRef,
      agreementHash: authority.handoff.agreementHash,
      commitmentRef: authority.handoff.commitmentRef,
      deliveryPhaseIndex: authority.binding.deliveryPhaseIndex,
      paymentPermitId: "durable-terminal-record-verification",
      ...(authority.claim.authorization.payloadVerificationProducerAdmission
        ? {
            payloadVerificationProducerAdmission: clone(
              authority.claim.authorization.payloadVerificationProducerAdmission,
            ),
          }
        : {}),
    };
    // The decoder/authenticator is read-only. Empty effect/store capabilities
    // make any future accidental authority expansion fail closed.
    const dependencies = Object.freeze({
      verifyEvidenceSignature: verification.verifyEvidenceSignature,
      verifyAuditSourceCommitmentSignature:
        verification.verifyAuditSourceCommitmentSignature,
      verifyAnchorReceipt: verification.verifyAnchorReceipt,
    }) as unknown as DurableSellerFulfilmentDeps;
    const coordinator = new DurableCoordinator(
      request,
      dependencies,
      Object.freeze({}) as unknown as SellerFulfilmentDurability,
    );
    coordinator.#authority = clone(authority);
    const decoded = coordinator.#decodeTerminal(record);
    if (!decoded || decoded.decision !== "completed" ||
        !exact(decoded, suppliedResult)) {
      throw new Error("supplied completion is not the exact durable terminal result");
    }
    await coordinator.#authenticateTerminalResult(decoded);
    const deliveryAnchorReceipt = await coordinator.#authenticateTerminalDeliveryReceipt(
      record,
      expectedDeliveryWriter,
    );
    const resultCheckpoint = latestCheckpoint(
      record,
      sellerFulfilmentCheckpointKey.result(authority.binding.deliveryPhaseIndex),
    );
    const resultHash = resultCheckpoint?.data?.resultHash;
    const finalReceiptHash = resultCheckpoint?.data?.finalReceiptHash;
    if (typeof resultHash !== "string" || typeof finalReceiptHash !== "string") {
      throw new Error("durable terminal result hashes disappeared after verification");
    }
    return {
      result: clone(decoded),
      binding: clone(authority.binding),
      handoff: clone(authority.handoff),
      deliveryAnchorReceipt: clone(deliveryAnchorReceipt),
      resultHash,
      finalReceiptHash,
    };
  }

  constructor(
    request: SellerFulfilmentRequest,
    deps: DurableSellerFulfilmentDeps,
    durability: SellerFulfilmentDurability,
  ) {
    this.#request = request;
    this.#deps = deps;
    this.#durability = durability;
  }

  #now(): number {
    const now = this.#durability.leaseNowMs?.() ?? Date.now();
    if (!isSafeUint(now)) throw new Error("durability clock returned an invalid time");
    return now;
  }

  applicationNow(): number {
    return this.#checkApplicationTime(this.#deps.nowMs());
  }

  #checkApplicationTime(now: number): number {
    if (isSafeUint(now)) {
      if (this.#lastApplicationNow !== undefined && now < this.#lastApplicationNow) {
        throw new Error("application clock moved backwards during durable fulfilment");
      }
      this.#lastApplicationNow = now;
    }
    return now;
  }

  async #load(): Promise<SessionRecord> {
    if (!this.#authority) throw new Error("consumed authority is unavailable");
    return recordFromLoad(await this.#durability.store.load(this.#authority.handoff.jobId));
  }

  async inspectInitialPermit(): Promise<void> {
    const inspection = clone(await this.#deps.receiptStore.inspectPermit(
      this.#request.paymentPermitId,
    ));
    if (inspection.status === "already-consumed") {
      await this.establish(inspection.claim, inspection.handoff);
    }
  }

  async establish(claim: unknown, handoff: unknown): Promise<void> {
    const authority = deriveConsumedAuthority(claim, handoff);
    assertRequestBindsConsumedAuthority(this.#request, authority);
    // Every replay, handle projection and resume runs after establishment, so one check here keeps
    // retained Vet provenance of the other mode from being continued.
    const vetModeViolation = sellerFulfilmentRetainedVetModeViolation(
      authority.handoff.auditSource, this.#deps.vetMode ?? DEFAULT_SELLER_FULFILMENT_VET_MODE);
    if (vetModeViolation) throw new VetModeMismatchError(vetModeViolation);
    if (this.#authority) {
      if (!exact(this.#authority.binding, authority.binding) ||
          this.#authority.handoffEncoded !== authority.handoffEncoded ||
          !exact(this.#authority.claim, authority.claim)) {
        throw new Error("receipt store changed the consumed authorization or handoff");
      }
      return this.#ensureInitialized();
    }
    this.#authority = authority;
    return this.#ensureInitialized();
  }

  async #ensureInitialized(): Promise<void> {
    if (this.#initializePromise) return this.#initializePromise;
    const pending = this.#initialize();
    this.#initializePromise = pending;
    try {
      await pending;
    } catch (error) {
      // A lost store response can leave a valid partial initialization behind.
      // Permit a same-process authoritative inspection to resume it instead of
      // caching a rejected promise forever.
      if (this.#initializePromise === pending) this.#initializePromise = undefined;
      throw error;
    }
  }

  async #initialize(): Promise<void> {
    const authority = this.#authority!;
    const store = this.#durability.store;
    let loaded = await store.load(authority.handoff.jobId);
    if (loaded.status === "missing") {
      try {
        await store.create({
          jobId: authority.handoff.jobId,
          agreementHash: authority.binding.agreementHash,
          phase: "created",
          now: this.#now(),
        });
      } catch {
        // A concurrent process may have created the same consumed session.
      }
      loaded = await store.load(authority.handoff.jobId);
    }
    let record = recordFromLoad(loaded);
    const existingBinding = record.paymentAuthorizations.find(
      (item) => item.deliveryPhaseIndex === authority.binding.deliveryPhaseIndex,
    );
    if (existingBinding && !exact(existingBinding, authority.binding)) {
      throw new Error("durable session binds another consumed authorization");
    }
    if (existingBinding) {
      // Exact re-binding is also the store's idempotent repair/check path for
      // its global agreement and settlement anti-replay markers. Run it before
      // terminal replay so a missing marker is restored and a corrupt or
      // conflicting marker can never be bypassed by an already-complete job.
      const verified = await store.bindSessionAuthorization({
        jobId: authority.handoff.jobId,
        binding: clone(authority.binding),
        now: this.#now(),
      });
      if (!verified.ok) {
        throw new Error(`consumed authorization marker verification failed: ${verified.reason}`);
      }
      // The binding call is serialized by the store and returns the latest
      // coherent session snapshot. A concurrent later-phase worker may have
      // legitimately advanced revision/phase since the preceding load, so
      // revalidate authority and decode from this snapshot rather than demanding
      // byte equality across two awaits.
      const verifiedBinding = verified.record.paymentAuthorizations.find(
        (item) => item.deliveryPhaseIndex === authority.binding.deliveryPhaseIndex,
      );
      if (!verifiedBinding || !exact(verifiedBinding, authority.binding)) {
        throw new Error("consumed authorization marker verification changed authority");
      }
      record = verified.record;
    }
    const terminal = this.#decodeTerminal(record);
    if (terminal) {
      if (!existingBinding) throw new Error("terminal result lacks its consumed authorization");
      await this.#authenticateTerminalResult(terminal);
      this.#leaseToken = undefined;
      this.#terminalReplay = terminal;
      return;
    }
    if (!this.#leaseToken) {
      const acquired = await store.acquireLease({
        jobId: authority.handoff.jobId,
        owner: this.#durability.workerId,
        ttlMs: this.#durability.leaseTtlMs,
        sellerPhaseIndex: authority.binding.deliveryPhaseIndex,
        now: this.#now(),
      });
      if (!acquired.ok) {
        throw new Error(`durable lease unavailable: ${acquired.reason}`);
      }
      this.#leaseToken = {
        owner: acquired.lease.owner,
        generation: acquired.lease.generation,
      };
    }
    const bound = await store.bindSessionAuthorization({
      jobId: authority.handoff.jobId,
      binding: clone(authority.binding),
      leaseToken: this.#leaseToken,
      now: this.#now(),
    });
    if (!bound.ok) {
      throw new Error(`consumed authorization binding failed: ${bound.reason}`);
    }
    const handoffKey = sellerFulfilmentCheckpointKey.handoff(
      authority.binding.deliveryPhaseIndex,
    );
    const handoffData = {
      fulfilmentId: authority.binding.fulfilmentId,
      handoffBindingHash: authority.binding.handoffBindingHash,
      handoff: authority.handoffEncoded,
    };
    const claimed = await this.#claim(
      handoffKey,
      handoffData,
      phase("validation-pending", authority.binding.deliveryPhaseIndex),
    );
    if (!exact(claimed.data, handoffData)) {
      throw new Error("durable handoff intent contradicts consumed authority");
    }
    if (claimed.state !== "outcome") {
      await this.#appendOutcome(handoffKey, handoffData, handoffData);
    }
    await this.#ensureReceipt({
      kind: "agreement",
      ref: authority.handoff.agreementRef,
    });
    await this.#ensureReceipt({
      kind: "settlement",
      ref: authority.binding.settlementId,
      phaseIndex: authority.binding.paymentPhaseIndex,
    });
    record = await this.#load();
    const persistedBinding = record.paymentAuthorizations.find(
      (item) => item.deliveryPhaseIndex === authority.binding.deliveryPhaseIndex,
    );
    const persistedHandoff = latestCheckpoint(record, handoffKey);
    const agreementReceipt = record.receipts.find(
      (receipt) => sessionReceiptKey(receipt) === "agreement",
    );
    const settlementReceipt = record.receipts.find(
      (receipt) => sessionReceiptKey(receipt) ===
        `settlement:${authority.binding.paymentPhaseIndex}`,
    );
    if (!persistedBinding || !exact(persistedBinding, authority.binding) ||
        persistedHandoff?.stage !== "outcome" ||
        persistedHandoff.data?.handoff !== authority.handoffEncoded ||
        persistedHandoff.data.handoffBindingHash !== authority.binding.handoffBindingHash ||
        agreementReceipt?.ref !== authority.handoff.agreementRef ||
        settlementReceipt?.ref !== authority.binding.settlementId) {
      throw new Error("consumed authorization/handoff failed durable readback");
    }
  }

  terminalReplay(): TerminalFulfilmentResult | undefined {
    return this.#terminalReplay ? clone(this.#terminalReplay) : undefined;
  }

  #assertTerminalResult(value: unknown): asserts value is TerminalFulfilmentResult {
    if (!this.#authority || !isRecord(value) ||
        (value.decision !== "completed" && value.decision !== "failed")) {
      throw new Error("durable terminal result has an invalid decision");
    }
    const expectedKeys = [
      "decision",
      "fulfilmentId",
      ...(value.decision === "failed" ? ["errorClass"] : []),
      "evidence",
      "evidenceHash",
      "evidenceRef",
      "evidenceAnchorReceipt",
      "bundleContribution",
      "consumedPaymentAuthorization",
    ];
    const evidence = value.evidence;
    const bundle = value.bundleContribution;
    const retainedDeliverable = retainedDeliverableBinding(this.#authority.handoff);
    const expectedEvidenceKeys = value.decision === "completed"
      ? [
          "evidenceVersion",
          "jobId",
          "phase",
          "outcome",
          "dacsSdkAuditSourceHash",
          "deliverableContentHash",
          "deliverableAnchor",
          ...(this.#authority.handoff.phase === "deliver-attested-payload"
            ? ["attestationRef"]
            : []),
          "observedAt",
          "signature",
        ]
      : [
          "evidenceVersion",
          "jobId",
          "phase",
          "outcome",
          "dacsSdkAuditSourceHash",
          "reason",
          "observedAt",
          "signature",
        ];
    if (!hasExactKeys(value, expectedKeys) || !isRecord(evidence) || !isRecord(bundle) ||
        !isRecord(bundle.phaseSummary) ||
        !isSettlementEvidence(evidence) ||
        !hasExactKeys(evidence, expectedEvidenceKeys) ||
        value.fulfilmentId !== this.#authority.binding.fulfilmentId ||
        !exact(value.consumedPaymentAuthorization, this.#authority.claim.authorization) ||
        !isHash(value.evidenceHash) ||
        signedEvidenceHash(evidence) !== value.evidenceHash ||
        evidence.jobId !== this.#authority.handoff.jobId ||
        evidence.phase !== this.#authority.handoff.phase ||
        evidence.dacsSdkAuditSourceHash !== this.#authority.handoff.auditSourceHash ||
        evidence.outcome !== (value.decision === "completed" ? "success" : "failure") ||
        !isSafeUint(evidence.observedAt) ||
        (value.decision === "completed" &&
          (!retainedDeliverable ||
            evidence.deliverableContentHash !== retainedDeliverable.contentHash ||
            !isRecord(evidence.deliverableAnchor) ||
            evidence.deliverableAnchor.kind !== "storage-program" ||
            evidence.deliverableAnchor.locator !== this.#authority.handoff.logicalAddress ||
            (this.#authority.handoff.phase === "deliver-attested-payload"
              ? !exact(evidence.attestationRef, retainedDeliverable.attestationRef)
              : evidence.attestationRef !== undefined))) ||
        !isAttestationRef(value.evidenceRef) ||
        value.evidenceRef.anchor.kind !== "storage-program" ||
        value.evidenceRef.contentHash !== value.evidenceHash ||
        !isAnchorReceipt(value.evidenceAnchorReceipt) ||
        value.evidenceAnchorReceipt.contentHash !== value.evidenceHash ||
        value.evidenceAnchorReceipt.logicalAddress !== value.evidenceRef.anchor.locator ||
        value.evidenceAnchorReceipt.observationDisposition !== "established" ||
        (value.evidenceAnchorReceipt.state !== "included" &&
          value.evidenceAnchorReceipt.state !== "finalized") ||
        !isComponentSignature(evidence.signature) ||
        value.evidenceAnchorReceipt.writer !== evidence.signature.signer ||
        (value.evidenceRef.signer !== undefined &&
          value.evidenceRef.signer !== evidence.signature.signer) ||
        !hasExactKeys(bundle, ["phaseSummary", "settlementEvidence"]) ||
        !hasExactKeys(bundle.phaseSummary, [
          "index",
          "kind",
          "outcome",
          ...(value.decision === "failed" ? ["errorClass"] : []),
          "attestationRef",
        ]) ||
        bundle.phaseSummary.index !== this.#authority.binding.deliveryPhaseIndex ||
        bundle.phaseSummary.kind !== this.#authority.handoff.phase ||
        bundle.phaseSummary.outcome !== (value.decision === "completed" ? "ok" : "fail") ||
        (value.decision === "failed" && bundle.phaseSummary.errorClass !== value.errorClass) ||
        !isAttestationRef(bundle.phaseSummary.attestationRef) ||
        !isAttestationRef(bundle.settlementEvidence) ||
        !exact(bundle.phaseSummary.attestationRef, value.evidenceRef) ||
        !exact(bundle.settlementEvidence, value.evidenceRef) ||
        !isRecord(evidence.signature) ||
        !hasExactKeys(evidence.signature, ["algorithm", "signer", "value"])) {
      throw new Error("durable terminal result contradicts consumed authority or evidence");
    }
    if (value.decision === "failed" && value.errorClass !== "permanent") {
      throw new Error("durable terminal result has a non-derivable error class");
    }
    try {
      encodeDurable(value);
    } catch {
      throw new Error("durable terminal result is not losslessly encodable");
    }
  }

  async #authenticateTerminalResult(result: TerminalFulfilmentResult): Promise<void> {
    if (!this.#authority) throw new Error("consumed authority is unavailable");
    await this.#authenticateAuditSourceCommitment();
    const expectedSigner = retainedEvidenceAuthority(
      this.#authority.handoff,
      this.#authority.claim.authorization,
    );
    if (result.evidence.signature.signer !== expectedSigner) {
      throw new Error(
        "durable terminal evidence is not signed by the retained phase authority",
      );
    }
    const signatureInput: Parameters<
      SellerFulfilmentDeps["verifyEvidenceSignature"]
    >[0] = {
      evidence: clone(result.evidence),
      signedBytes: evidenceBytes(result.evidence, result.evidenceHash),
      signature: clone(result.evidence.signature),
      expectedSigner,
    };
    const signatureInputBefore = encodeDurable(signatureInput);
    const signatureResult = clone(
      await this.#deps.verifyEvidenceSignature(signatureInput),
    );
    if (encodeDurable(signatureInput) !== signatureInputBefore ||
        !isVerificationResult(signatureResult) ||
        signatureResult.disposition !== "valid") {
      throw new Error(
        `durable terminal evidence signature is not authenticated${
          isVerificationResult(signatureResult) && signatureResult.disposition !== "valid"
            ? `: ${signatureResult.reason}`
            : ""
        }`,
      );
    }

    const receiptInput: Parameters<SellerFulfilmentDeps["verifyAnchorReceipt"]>[0] = {
      purpose: "settlement-evidence",
      expectedWriter: {
        role: "phase-orchestrator",
        primaryClaim: expectedSigner,
      },
      ref: clone(result.evidenceRef),
      receipt: clone(result.evidenceAnchorReceipt),
    };
    const receiptInputBefore = encodeDurable(receiptInput);
    const receiptResult = clone(await this.#deps.verifyAnchorReceipt(receiptInput));
    if (encodeDurable(receiptInput) !== receiptInputBefore ||
        !isVerificationResult(receiptResult) || receiptResult.disposition !== "valid") {
      throw new Error(
        `durable terminal evidence anchor is not authenticated${
          isVerificationResult(receiptResult) && receiptResult.disposition !== "valid"
            ? `: ${receiptResult.reason}`
            : ""
        }`,
      );
    }
  }

  async #authenticateAuditSourceCommitment(): Promise<void> {
    if (!this.#authority) throw new Error("consumed authority is unavailable");
    const commitment = clone(this.#authority.handoff.auditSourceCommitment);
    const expectedSigner = retainedEvidenceAuthority(
      this.#authority.handoff,
      this.#authority.claim.authorization,
    );
    if (commitment.signature.signer !== expectedSigner) {
      throw new Error("durable audit-source commitment signer is unauthorized");
    }
    const { signature: _signature, ...unsigned } = commitment;
    const input: Parameters<
      SellerFulfilmentDeps["verifyAuditSourceCommitmentSignature"]
    >[0] = {
      commitment: clone(commitment),
      signedBytes: signedBytes(
        SELLER_FULFILMENT_AUDIT_SOURCE_COMMITMENT_SEPARATOR,
        sha256Hex(canonicalize(unsigned)),
      ),
      signature: clone(commitment.signature),
      expectedSigner,
    };
    const before = encodeDurable(input);
    const result = clone(
      await this.#deps.verifyAuditSourceCommitmentSignature(input),
    );
    if (encodeDurable(input) !== before || !isVerificationResult(result) ||
        result.disposition !== "valid") {
      throw new Error(
        `durable audit-source commitment is not authenticated${
          isVerificationResult(result) && result.disposition !== "valid"
            ? `: ${result.reason}`
            : ""
        }`,
      );
    }
  }

  async #authenticateTerminalDeliveryReceipt(
    record: SessionRecord,
    expectedWriter: Readonly<{ role: "seller"; primaryClaim: string }>,
  ): Promise<AnchorReceipt> {
    if (!this.#authority) throw new Error("consumed authority is unavailable");
    const readback = this.#readTerminalDeliveryReadback(record);
    const expectedContentHash = retainedAnchoredContentHash(this.#authority.handoff);
    if (!readback || readback.output.status !== "verified" ||
        expectedContentHash === null) {
      throw new Error("durable terminal delivery receipt is unavailable");
    }
    const receipt = clone(readback.output.value.anchorReceipt);
    const retainedDelivery = this.#readDeliveryCheckpoint(record);
    const sourceSellers = this.#authority.handoff.auditSource.session.parties.filter(
      (party) => party.role === "seller",
    );
    if (!retainedDelivery || sourceSellers.length !== 1 ||
        sourceSellers[0]!.primaryClaim !== expectedWriter.primaryClaim ||
        retainedDelivery.input.agreement.seller.primaryClaim !==
          expectedWriter.primaryClaim) {
      throw new Error(
        "expected delivery writer contradicts the retained source/agreement seller",
      );
    }
    if (receipt.writer !== expectedWriter.primaryClaim ||
        receipt.logicalAddress !== this.#authority.handoff.logicalAddress ||
        receipt.contentHash !== expectedContentHash) {
      throw new Error("durable terminal delivery receipt is rebound to another writer or artifact");
    }
    const ref: SellerAttestationRef = {
      anchor: {
        kind: "storage-program",
        locator: this.#authority.handoff.logicalAddress,
      },
      contentHash: expectedContentHash,
    };
    const input: Parameters<SellerFulfilmentDeps["verifyAnchorReceipt"]>[0] = {
      purpose: "delivery",
      expectedWriter: clone(expectedWriter),
      ref,
      receipt: clone(receipt),
    };
    const before = encodeDurable(input);
    const result = clone(await this.#deps.verifyAnchorReceipt(input));
    if (encodeDurable(input) !== before || !isVerificationResult(result) ||
        result.disposition !== "valid") {
      throw new Error(
        `durable terminal delivery anchor is not authenticated${
          isVerificationResult(result) && result.disposition !== "valid"
            ? `: ${result.reason}`
            : ""
        }`,
      );
    }
    return receipt;
  }

  #readFinalReceiptCheckpoint(record: SessionRecord): {
    stage: "intent" | "outcome";
    input: SellerFinalSessionReceiptInput;
    output?: Extract<SellerFinalSessionReceiptResult, { status: "recorded" }>;
    outputEncoded?: string;
  } | undefined {
    if (!this.#authority) throw new Error("consumed authority is unavailable");
    const key = sellerFulfilmentCheckpointKey.finalReceipt(
      this.#authority.binding.deliveryPhaseIndex,
    );
    const checkpoint = latestCheckpoint(record, key);
    if (!checkpoint) return undefined;
    const data = checkpoint.data;
    const commonKeys = [
      "fulfilmentId",
      "idempotencyKey",
      "identityHash",
      "inputHash",
      "input",
    ];
    if (!data || !hasExactKeys(data, [
      ...commonKeys,
      ...(checkpoint.stage === "outcome" ? ["outputHash", "output"] : []),
    ]) ||
        data.fulfilmentId !== this.#authority.binding.fulfilmentId ||
        data.idempotencyKey !== `final:${this.#authority.binding.fulfilmentId}` ||
        typeof data.input !== "string" || !isHash(data.inputHash) ||
        durableHash(data.input) !== data.inputHash) {
      throw new Error("durable final-receipt checkpoint is malformed");
    }
    const input = decodeDurable<unknown>(data.input);
    if (!isRecord(input) || !hasExactKeys(input, [
      "fulfilmentId",
      "authorizationBinding",
      "resultHash",
      "result",
    ]) ||
        input.fulfilmentId !== this.#authority.binding.fulfilmentId ||
        !exact(input.authorizationBinding, this.#authority.binding) ||
        !isHash(input.resultHash)) {
      throw new Error("durable final-receipt input is malformed or rebound");
    }
    this.#assertTerminalResult(input.result);
    const encodedResult = encodeDurable(input.result);
    if (durableHash(encodedResult) !== input.resultHash ||
        data.identityHash !== durableHash(encodeDurable({
          fulfilmentId: input.fulfilmentId,
          authorizationBinding: input.authorizationBinding,
          resultHash: input.resultHash,
        }))) {
      throw new Error("durable final-receipt input hash is inconsistent");
    }
    const persistedInput: SellerFinalSessionReceiptInput = {
      fulfilmentId: this.#authority.binding.fulfilmentId,
      authorizationBinding: clone(this.#authority.binding),
      resultHash: input.resultHash,
      result: clone(input.result),
    };
    if (checkpoint.stage === "intent") {
      return { stage: "intent", input: persistedInput };
    }
    if (typeof data.output !== "string" || !isHash(data.outputHash) ||
        durableHash(data.output) !== data.outputHash) {
      throw new Error("durable final-receipt outcome is malformed");
    }
    const output = decodeDurable<unknown>(data.output);
    if (!isFinalSessionReceiptResult(output) || output.status !== "recorded") {
      throw new Error("durable final-receipt outcome is not a recorded receipt");
    }
    return {
      stage: "outcome",
      input: persistedInput,
      output: clone(output),
      outputEncoded: data.output,
    };
  }

  async resumePendingFinalReceipt(): Promise<SellerFulfilmentResult | undefined> {
    if (!this.#authority || !this.#leaseToken) return undefined;
    const persisted = this.#readFinalReceiptCheckpoint(await this.#load());
    if (!persisted) return undefined;
    return this.finalise(clone(persisted.input.result));
  }

  #deliveryReadyCheckpointData(
    input: Readonly<EvidenceAnchorInput>,
  ): Record<string, CheckpointValue> {
    if (!this.#authority) throw new Error("consumed authority is unavailable");
    return {
      fulfilmentId: this.#authority.binding.fulfilmentId,
      handoffBindingHash: this.#authority.binding.handoffBindingHash,
      evidenceHash: input.evidenceHash,
    };
  }

  #deliveryFinalisationCheckpointIsOutcome(
    record: SessionRecord,
    input: Readonly<EvidenceAnchorInput>,
    key: string,
    label: string,
  ): boolean {
    const checkpoint = latestCheckpoint(record, key);
    if (!checkpoint) return false;
    const expected = this.#deliveryReadyCheckpointData(input);
    if (!checkpoint.data || !hasExactKeys(checkpoint.data, [
      "fulfilmentId",
      "handoffBindingHash",
      "evidenceHash",
    ]) || !exact(checkpoint.data, expected)) {
      throw new Error(`durable ${label} checkpoint is malformed or rebound`);
    }
    return checkpoint.stage === "outcome";
  }

  #deliveryReadyCheckpointIsOutcome(
    record: SessionRecord,
    input: Readonly<EvidenceAnchorInput>,
  ): boolean {
    if (!this.#authority) throw new Error("consumed authority is unavailable");
    return this.#deliveryFinalisationCheckpointIsOutcome(
      record,
      input,
      sellerFulfilmentCheckpointKey.deliveryReady(
        this.#authority.binding.deliveryPhaseIndex,
      ),
      "delivery-ready",
    );
  }

  #deliveryFinalisationStartedIsOutcome(
    record: SessionRecord,
    input: Readonly<EvidenceAnchorInput>,
  ): boolean {
    if (!this.#authority) throw new Error("consumed authority is unavailable");
    return this.#deliveryFinalisationCheckpointIsOutcome(
      record,
      input,
      sellerFulfilmentCheckpointKey.deliveryFinalisationStarted(
        this.#authority.binding.deliveryPhaseIndex,
      ),
      "delivery finalisation activation",
    );
  }

  async #activateDeferredEvidenceFinalisation(
    input: Readonly<EvidenceAnchorInput>,
  ): Promise<boolean> {
    if (!this.#authority || !this.#leaseToken) {
      throw new Error("durable delivery finalisation lease is unavailable");
    }
    let record = await this.#load();
    if (!this.#deliveryReadyCheckpointIsOutcome(record, input)) return false;
    if (this.#deliveryFinalisationStartedIsOutcome(record, input)) return false;
    const data = this.#deliveryReadyCheckpointData(input);
    const key = sellerFulfilmentCheckpointKey.deliveryFinalisationStarted(
      this.#authority.binding.deliveryPhaseIndex,
    );
    const claimed = await this.#claim(
      key,
      data,
      phase("evidence-pending", this.#authority.binding.deliveryPhaseIndex),
      true,
    );
    if (!exact(claimed.data, data)) {
      throw new Error("durable delivery finalisation activation contradicts its handoff");
    }
    if (claimed.state !== "outcome") {
      record = await this.#appendOutcome(key, data, data);
    } else {
      record = claimed.record;
    }
    if (!this.#deliveryFinalisationStartedIsOutcome(record, input)) {
      throw new Error("durable delivery finalisation activation did not commit");
    }
    // True only for the generation that converted the deliberate deferral into
    // a real publication attempt. Every later generation must reconcile.
    return claimed.state !== "outcome";
  }

  async #deriveDeliveryReadyResult(
    record: SessionRecord,
    requireDeferredMarker: boolean,
  ): Promise<DeliveryReadyResult> {
    if (!this.#authority) throw new Error("consumed authority is unavailable");
    const retained = await this.#readEvidencePublicationCheckpoint(record);
    if (!retained || retained.input.evidence.outcome !== "success") {
      throw new Error("durable successful delivery evidence is unavailable");
    }
    if (retained.stage === "intent" && requireDeferredMarker &&
        !this.#deliveryReadyCheckpointIsOutcome(record, retained.input)) {
      throw new Error("durable delivery-ready handoff is not committed");
    }
    await this.#authenticateAuditSourceCommitment();
    this.#assertTerminalDeliverySpine(record, "completed", retained.input.evidence);
    const delivery = this.#readTerminalDeliveryReadback(record);
    if (!delivery || delivery.output.status !== "verified") {
      throw new Error("durable delivery-ready artifact readback is unavailable");
    }
    const sellers = this.#authority.handoff.auditSource.session.parties.filter(
      (party) => party.role === "seller",
    );
    if (sellers.length !== 1) {
      throw new Error("durable delivery-ready source has ambiguous seller authority");
    }
    const anchorReceipt = await this.#authenticateTerminalDeliveryReceipt(record, {
      role: "seller",
      primaryClaim: sellers[0]!.primaryClaim,
    });
    const finalisation: DeliveryFinalisationHandle = {
      finalisationVersion: "1",
      jobId: this.#authority.handoff.jobId,
      fulfilmentId: this.#authority.binding.fulfilmentId,
      deliveryPhaseIndex: this.#authority.binding.deliveryPhaseIndex,
      handoffBindingHash: this.#authority.binding.handoffBindingHash,
      evidenceHash: retained.input.evidenceHash,
    };
    return {
      status: "delivery-ready",
      result: {
        fulfilmentId: this.#authority.binding.fulfilmentId,
        jobId: this.#authority.handoff.jobId,
        deliveryPhaseIndex: this.#authority.binding.deliveryPhaseIndex,
        logicalAddress: this.#authority.handoff.logicalAddress,
        artifact: clone(delivery.output.value.artifact),
        anchorReceipt: clone(anchorReceipt),
        evidence: clone(retained.input.evidence) as VerifiedDurableDeliverable["evidence"],
        evidenceHash: retained.input.evidenceHash,
        consumedPaymentAuthorization: clone(this.#authority.claim.authorization),
      },
      finalisation,
    };
  }

  /** Commit the explicit no-publication handoff before returning to the host. */
  async commitDeliveryReady(): Promise<DeliveryReadyResult> {
    if (!this.#authority || !this.#leaseToken) {
      throw new Error("durable delivery-ready lease is unavailable");
    }
    let record = await this.#load();
    const retained = await this.#readEvidencePublicationCheckpoint(record);
    if (!retained || retained.input.evidence.outcome !== "success") {
      throw new Error("durable successful delivery evidence is unavailable");
    }
    if (retained.stage === "intent") {
      // Authenticate the complete delivery spine before marking the deliberate
      // no-op callback. Once this outcome exists, no older process can still be
      // inside a real evidence publisher: this worker awaited the no-op first.
      await this.#deriveDeliveryReadyResult(record, false);
      const data = this.#deliveryReadyCheckpointData(retained.input);
      const key = sellerFulfilmentCheckpointKey.deliveryReady(
        this.#authority.binding.deliveryPhaseIndex,
      );
      const claimed = await this.#claim(
        key,
        data,
        phase("evidence-pending", this.#authority.binding.deliveryPhaseIndex),
        true,
      );
      if (!exact(claimed.data, data)) {
        throw new Error("durable delivery-ready handoff contradicts its evidence intent");
      }
      if (claimed.state !== "outcome") {
        await this.#appendOutcome(key, data, data);
      }
      record = await this.#load();
    }
    return this.#deriveDeliveryReadyResult(record, true);
  }

  async projectDeliveryReady(): Promise<DeliveryReadyResult> {
    return this.#deriveDeliveryReadyResult(await this.#load(), true);
  }

  #pendingEvidenceRecovery(
    input: Readonly<EvidenceAnchorInput>,
    reason: string,
  ): SellerFulfilmentResult {
    if (!this.#authority) throw new Error("consumed authority is unavailable");
    return {
      decision: "indeterminate",
      code: "delivery-evidence-publication-pending",
      reasons: [reason],
      fulfilmentId: this.#authority.binding.fulfilmentId,
      safeToRetryDelivery: false,
      recovery: { action: "retry-evidence-publication" },
      evidence: clone(input.evidence),
      evidenceHash: input.evidenceHash,
      consumedPaymentAuthorization: clone(this.#authority.claim.authorization),
    };
  }

  #terminalResultFromEvidence(
    input: Readonly<EvidenceAnchorInput>,
    output: Readonly<Extract<SellerEvidenceAnchorResult, { status: "anchored" }>>,
  ): TerminalFulfilmentResult {
    if (!this.#authority) throw new Error("consumed authority is unavailable");
    const common = {
      fulfilmentId: this.#authority.binding.fulfilmentId,
      evidence: clone(input.evidence),
      evidenceHash: input.evidenceHash,
      evidenceRef: clone(output.ref),
      evidenceAnchorReceipt: clone(output.anchorReceipt),
      bundleContribution: {
        phaseSummary: {
          index: this.#authority.binding.deliveryPhaseIndex,
          kind: this.#authority.handoff.phase,
          outcome: input.evidence.outcome === "success" ? "ok" as const : "fail" as const,
          ...(input.evidence.outcome === "failure"
            ? { errorClass: "permanent" as const }
            : {}),
          attestationRef: clone(output.ref),
        },
        settlementEvidence: clone(output.ref),
      },
      consumedPaymentAuthorization: clone(this.#authority.claim.authorization),
    };
    return input.evidence.outcome === "success"
      ? { decision: "completed", ...common }
      : { decision: "failed", errorClass: "permanent", ...common };
  }

  /** Resume the first signed evidence intent before consulting mutable validators. */
  async resumePendingEvidence(): Promise<SellerFulfilmentResult | undefined> {
    if (!this.#authority || !this.#leaseToken) return undefined;
    const retained = await this.#readEvidencePublicationCheckpoint(await this.#load());
    if (!retained) return undefined;
    const publication = await this.evidencePublication(clone(retained.input));
    if (publication.status !== "anchored") {
      return this.#pendingEvidenceRecovery(retained.input, publication.reason);
    }
    const readback = await this.evidenceReadback(publication.ref);
    if (readback.status !== "verified") {
      return this.#pendingEvidenceRecovery(retained.input, readback.reason);
    }
    const result = this.#terminalResultFromEvidence(retained.input, publication);
    this.#assertTerminalResult(result);
    return this.finalise(result);
  }

  #readTerminalDeliveryReadback(record: SessionRecord):
    | {
        input: Parameters<SellerFulfilmentDeps["resolveDelivery"]>[0];
        output: Exclude<DeliveryReadback, { status: "indeterminate" }>;
      }
    | undefined {
    if (!this.#authority) throw new Error("consumed authority is unavailable");
    const checkpoint = latestCheckpoint(
      record,
      sellerFulfilmentCheckpointKey.deliveryReadback(
        this.#authority.binding.deliveryPhaseIndex,
      ),
    );
    if (!checkpoint) return undefined;
    const data = checkpoint.data;
    if (checkpoint.stage !== "outcome" || !data || !hasExactKeys(data, [
      "fulfilmentId",
      "inputHash",
      "identityHash",
      "input",
      "outputHash",
      "output",
    ]) || data.fulfilmentId !== this.#authority.binding.fulfilmentId ||
        typeof data.input !== "string" || !isHash(data.inputHash) ||
        durableHash(data.input) !== data.inputHash || !isHash(data.identityHash) ||
        typeof data.output !== "string" || !isHash(data.outputHash) ||
        durableHash(data.output) !== data.outputHash) {
      throw new Error("durable terminal delivery readback is malformed");
    }
    const input = decodeDurable<unknown>(data.input);
    if (!isRecord(input) || !hasExactKeys(input, [
      "logicalAddress",
      "jobId",
      "phaseIndex",
      "phase",
    ]) || input.logicalAddress !== this.#authority.handoff.logicalAddress ||
        input.jobId !== this.#authority.handoff.jobId ||
        input.phaseIndex !== this.#authority.binding.deliveryPhaseIndex ||
        input.phase !== this.#authority.handoff.phase ||
        data.identityHash !== durableHash(encodeDurable(input))) {
      throw new Error("durable terminal delivery readback input is rebound");
    }
    const output = decodeDurable<unknown>(data.output);
    if (!isDeliveryReadback(output, input.logicalAddress) ||
        output.status === "indeterminate") {
      throw new Error("durable terminal delivery readback is not definitive");
    }
    return {
      input: clone(input) as Parameters<SellerFulfilmentDeps["resolveDelivery"]>[0],
      output: clone(output),
    };
  }

  #assertTerminalPayloadSpine(
    record: SessionRecord,
    mode: "absent" | "verified-if-local" | "dpa",
    delivery: RetainedDeliveryCheckpoint | undefined,
    deliveryTerminalHistory = false,
  ): void {
    if (!this.#authority) throw new Error("consumed authority is unavailable");
    const publication = this.#readPayloadPublicationCheckpoint(record);
    const readback = this.#readTerminalPayloadReadback(
      record,
      publication,
      mode !== "dpa",
    );
    if (this.#authority.handoff.phase !== "deliver-attested-payload") {
      if (publication || readback) {
        throw new Error("non-attested terminal result has payload-attestation history");
      }
      return;
    }
    if (mode === "absent") {
      if (publication || readback) {
        throw new Error("pre-publication terminal failure has payload-attestation history");
      }
      return;
    }
    if (mode === "dpa") {
      const deliveryStarted = deliveryTerminalHistory ||
        (delivery !== undefined && !delivery.authoritativeAbsence);
      if (!publication) {
        if (!deliveryStarted) return;
        const retainedRecord = this.#authority.handoff.candidate.status === "prepared"
          ? this.#authority.handoff.candidate.delivery.payloadAttestationRecord
          : undefined;
        if (!readback || (readback.output.status === "verified" &&
            (!retainedRecord || !exact(readback.output.value.record, retainedRecord)))) {
          throw new Error("legacy attested delivery lacks its exact payload readback");
        }
        return;
      }
      if (publication.stage !== "outcome") {
        throw new Error("DPA failure retains an ambiguous payload publication");
      }
      if (publication.authoritativeAbsence) {
        if (deliveryStarted || readback) {
          throw new Error("absent payload publication has contradictory readback history");
        }
        return;
      }
      if (!deliveryStarted && publication.output?.status === "rejected") return;
      if (!deliveryStarted) {
        if (!readback) {
          throw new Error("anchored DPA publication lacks its definitive readback");
        }
        return;
      }
      if (!readback || (readback.output.status === "verified" &&
          !exact(readback.output.value.record, publication.input.record))) {
        throw new Error("delivered DPA failure lacks its exact payload readback");
      }
      return;
    }

    const requiresVerifiedHistory = delivery !== undefined ||
      publication !== undefined || readback !== undefined;
    if (!requiresVerifiedHistory) {
      // A consumed handoff imported from older, non-durable recovery may have an
      // externally terminal delivery without local payload WAL history.
      return;
    }
    if (!publication && delivery === undefined &&
        readback?.output.status === "verified") {
      // Imported older delivery: the exact raw record is bound directly to
      // the consumed handoff even though no local publication WAL exists.
      return;
    }
    if (!publication || publication.stage !== "outcome" ||
        publication.authoritativeAbsence || !readback ||
        readback.output.status !== "verified" ||
        !exact(readback.output.value.record, publication.input.record)) {
      throw new Error(
        "attested terminal delivery lacks its exact payload publication/readback spine",
      );
    }
  }

  #assertTerminalDeliverySpine(
    record: SessionRecord,
    decision: TerminalFulfilmentResult["decision"],
    evidence: TerminalFulfilmentResult["evidence"],
  ): TerminalFailureSource | undefined {
    if (!this.#authority) throw new Error("consumed authority is unavailable");
    const baseReconciliationInput: DeliveryReconciliationInput = {
      fulfilmentId: this.#authority.binding.fulfilmentId,
      jobId: this.#authority.handoff.jobId,
      phaseIndex: this.#authority.binding.deliveryPhaseIndex,
      phase: this.#authority.handoff.phase,
    };
    const dpaFailure = this.#readDpaTerminalFailure(record);
    const reconciliation = this.#readDeliveryReconciliationCheckpoint(
      record,
      baseReconciliationInput,
    );
    const delivery = this.#readDeliveryCheckpoint(record);
    const readback = this.#readTerminalDeliveryReadback(record);
    const candidate = this.#authority.handoff.candidate;
    const payloadPublication = this.#readPayloadPublicationCheckpoint(record);
    const payloadClosure = (): TerminalFailureSource["payloadClosure"] => {
      if (payloadPublication?.authoritativeAbsence) return "authoritatively-absent";
      if (payloadPublication?.output?.status === "rejected") return "rejected";
      if (payloadPublication?.output?.status === "anchored") return "anchored";
      return latestCheckpoint(
        record,
        sellerFulfilmentCheckpointKey.payloadReadback(
          this.#authority!.binding.deliveryPhaseIndex,
        ),
      )
        ? "legacy-readback"
        : "not-started";
    };
    const deliveryClosure = (): TerminalFailureSource["deliveryClosure"] => {
      if (reconciliation?.output.status === "complete") {
        return "reconciliation-complete";
      }
      if (reconciliation?.output.status === "failed") {
        return "reconciliation-failed";
      }
      if (delivery?.authoritativeAbsence) {
        return "submission-authoritatively-absent";
      }
      if (!delivery) return "opening-reconciled-absent";
      return "reconciled-absent";
    };

    const assertPreparedHistory = (): void => {
      if (candidate.status !== "prepared" || !reconciliation ||
          reconciliation.stage !== "outcome") {
        throw new Error("durable terminal result lacks its terminal delivery reconciliation");
      }
      if (delivery?.stage === "intent" ||
          (!delivery && reconciliation.input.reconciliationId !== undefined)) {
        throw new Error("durable terminal result lacks its exact delivery outcome");
      }
      this.#assertDeliveryCheckpointMatchesReconciliation(
        delivery,
        reconciliation.output,
        reconciliation.deliveryStateAtObservation,
      );
      if (reconciliation.output.status === "failed") {
        if (readback !== undefined) {
          throw new Error("failed reconciliation has a contradictory delivery readback");
        }
        return;
      }
      if (!readback) {
        throw new Error("complete reconciliation lacks its definitive delivery readback");
      }
    };

    if (dpaFailure) {
      if (dpaFailure.stage !== "outcome" || candidate.status !== "prepared" ||
          decision !== "failed" || evidence.outcome !== "failure" ||
          !evidence.reason.startsWith(DPA_TERMINAL_REASON_PREFIX) ||
          evidence.reason !== dpaFailure.data.reason ||
          evidence.observedAt !== dpaFailure.data.observedAt) {
        throw new Error("durable DPA terminal result has a contradictory delivery spine");
      }
      this.#assertTerminalPayloadSpine(
        record,
        "dpa",
        delivery,
        reconciliation !== undefined,
      );
      if (reconciliation === undefined) {
        if (delivery?.stage === "intent" ||
            delivery?.output?.status === "accepted" || readback !== undefined) {
          throw new Error("pre-delivery DPA failure has partial delivery history");
        }
      } else {
        assertPreparedHistory();
      }
      return {
        kind: "dpa",
        reason: dpaFailure.data.reason,
        observedAt: dpaFailure.data.observedAt,
        deliveryClosure: deliveryClosure(),
        payloadClosure: payloadClosure(),
      };
    }

    if (candidate.status === "prepared" && evidence.outcome === "failure" &&
        evidence.reason.startsWith(DPA_TERMINAL_REASON_PREFIX)) {
      throw new Error("reserved DPA failure evidence lacks its authenticated terminal fact");
    }

    if (candidate.status === "preparation-failed") {
      if ((reconciliation !== undefined &&
            (reconciliation.stage !== "outcome" ||
              reconciliation.output.status !== "failed" ||
              reconciliation.output.reason !== candidate.reason)) ||
          delivery !== undefined || readback !== undefined ||
          decision !== "failed" || evidence.outcome !== "failure" ||
          evidence.reason !== candidate.reason ||
          evidence.observedAt !== candidate.validatedAt) {
        throw new Error("durable preparation failure has a contradictory delivery spine");
      }
      this.#assertTerminalPayloadSpine(record, "absent", delivery);
      return {
        kind: "preparation",
        reason: candidate.reason,
        observedAt: candidate.validatedAt,
        deliveryClosure: "not-started",
        payloadClosure: "not-started",
      };
    }

    assertPreparedHistory();
    if (!reconciliation || reconciliation.stage !== "outcome") {
      throw new Error("durable terminal reconciliation disappeared");
    }
    const terminalObservation = reconciliation.output;
    this.#assertTerminalPayloadSpine(record, "verified-if-local", delivery);

    if (decision === "completed") {
      const anchoredContentHash = retainedAnchoredContentHash(this.#authority.handoff);
      if (terminalObservation.status !== "complete" ||
          evidence.outcome !== "success" ||
          terminalObservation.observedAt !== evidence.observedAt ||
          readback?.output.status !== "verified" ||
          !exact(readback.output.value.artifact, candidate.delivery.artifact) ||
          anchoredContentHash === null ||
          readback.output.value.anchorReceipt.contentHash !==
            anchoredContentHash ||
          evidence.deliverableAnchor.locator !==
            this.#authority.handoff.logicalAddress ||
          (delivery?.output?.status === "accepted" &&
            delivery.output.reconciliationId !==
              terminalObservation.reconciliationId)) {
        throw new Error("durable successful result contradicts its delivery history");
      }
      return undefined;
    }

    if (evidence.outcome !== "failure" ||
        terminalObservation.observedAt !== evidence.observedAt ||
        (terminalObservation.status === "failed"
          ? terminalObservation.reason !== evidence.reason || readback !== undefined
          : readback?.output.status === "rejected"
            ? readback.output.reason !== evidence.reason
            : readback?.output.status !== "verified")) {
      throw new Error("durable failed result contradicts its delivery history");
    }
    return {
      kind: terminalObservation.status === "failed"
        ? "delivery-reconciliation"
        : readback?.output.status === "rejected"
          ? "delivery-readback-rejection"
          : "delivery-validation",
      reason: evidence.reason,
      observedAt: evidence.observedAt,
      deliveryClosure: deliveryClosure(),
      payloadClosure: payloadClosure(),
    };
  }

  #terminalEffectSnapshotHash(record: SessionRecord): string {
    if (!this.#authority) throw new Error("consumed authority is unavailable");
    const phaseIndex = this.#authority.binding.deliveryPhaseIndex;
    const keys = new Set<string>([
      sellerFulfilmentCheckpointKey.payloadPublication(phaseIndex),
      sellerFulfilmentCheckpointKey.payloadReadback(phaseIndex),
      sellerFulfilmentCheckpointKey.delivery(phaseIndex),
      sellerFulfilmentCheckpointKey.deliveryReconciliation(phaseIndex),
      sellerFulfilmentCheckpointKey.deliveryReconciliationCorrected(phaseIndex),
      sellerFulfilmentCheckpointKey.deliveryReadback(phaseIndex),
      sellerFulfilmentCheckpointKey.dpaTerminalFailure(phaseIndex),
    ]);
    return durableHash(encodeDurable(record.checkpoints
      .filter((checkpoint) => keys.has(checkpoint.key))
      .map((checkpoint) => ({
        key: checkpoint.key,
        stage: checkpoint.stage,
        ...(checkpoint.data ? { data: checkpoint.data } : {}),
      }))));
  }

  #readTerminalFailureSource(record: SessionRecord):
    | {
        stage: "intent" | "outcome";
        data: Record<string, CheckpointValue>;
        source: TerminalFailureSource;
      }
    | undefined {
    if (!this.#authority) throw new Error("consumed authority is unavailable");
    const checkpoint = latestCheckpoint(
      record,
      sellerFulfilmentCheckpointKey.terminalFailureSource(
        this.#authority.binding.deliveryPhaseIndex,
      ),
    );
    if (!checkpoint) return undefined;
    const data = checkpoint.data;
    const kinds: readonly TerminalFailureSourceKind[] = [
      "dpa",
      "preparation",
      "delivery-reconciliation",
      "delivery-readback-rejection",
      "delivery-validation",
    ];
    if (!data || !hasExactKeys(data, [
      "fulfilmentId",
      "authorizationHash",
      "handoffBindingHash",
      "sourceKind",
      "reason",
      "observedAt",
      "deliveryClosure",
      "payloadClosure",
      "effectSnapshotHash",
    ]) || data.fulfilmentId !== this.#authority.binding.fulfilmentId ||
        data.authorizationHash !== this.#authority.binding.authorizationHash ||
        data.handoffBindingHash !== this.#authority.binding.handoffBindingHash ||
        typeof data.sourceKind !== "string" ||
        !kinds.includes(data.sourceKind as TerminalFailureSourceKind) ||
        !isNonEmpty(data.reason) || !isSafeUint(data.observedAt) ||
        ![
          "not-started",
          "opening-reconciled-absent",
          "submission-authoritatively-absent",
          "reconciled-absent",
          "reconciliation-failed",
          "reconciliation-complete",
        ].includes(String(data.deliveryClosure)) ||
        ![
          "not-started",
          "authoritatively-absent",
          "rejected",
          "anchored",
          "legacy-readback",
        ].includes(String(data.payloadClosure)) ||
        !isHash(data.effectSnapshotHash) ||
        data.effectSnapshotHash !== this.#terminalEffectSnapshotHash(record)) {
      throw new Error("durable terminal failure source is malformed or rebound");
    }
    return {
      stage: checkpoint.stage,
      data,
      source: {
        kind: data.sourceKind as TerminalFailureSourceKind,
        reason: data.reason,
        observedAt: data.observedAt,
        deliveryClosure: data.deliveryClosure as TerminalFailureSource["deliveryClosure"],
        payloadClosure: data.payloadClosure as TerminalFailureSource["payloadClosure"],
      },
    };
  }

  async #ensureTerminalFailureSource(
    source: TerminalFailureSource,
  ): Promise<void> {
    if (!this.#authority) throw new Error("consumed authority is unavailable");
    const key = sellerFulfilmentCheckpointKey.terminalFailureSource(
      this.#authority.binding.deliveryPhaseIndex,
    );
    const record = await this.#load();
    const data = {
      fulfilmentId: this.#authority.binding.fulfilmentId,
      authorizationHash: this.#authority.binding.authorizationHash,
      handoffBindingHash: this.#authority.binding.handoffBindingHash,
      sourceKind: source.kind,
      reason: source.reason,
      observedAt: source.observedAt,
      deliveryClosure: source.deliveryClosure,
      payloadClosure: source.payloadClosure,
      effectSnapshotHash: this.#terminalEffectSnapshotHash(record),
    };
    const claimed = await this.#claim(
      key,
      data,
      phase("evidence-pending", this.#authority.binding.deliveryPhaseIndex),
      true,
    );
    if (!exact(claimed.data, data)) {
      throw new Error("durable terminal failure source changed before evidence publication");
    }
    if (claimed.state !== "outcome") {
      await this.#appendOutcome(key, claimed.data, claimed.data);
    }
  }

  #evidenceTerminalSource(
    record: SessionRecord,
    input: Readonly<EvidenceAnchorInput>,
  ): TerminalSourceIdentity {
    if (!this.#authority || !this.#evidenceAnchorInputBindsAuthority(input)) {
      throw new Error("durable evidence publication input is rebound");
    }
    const decision: TerminalFulfilmentResult["decision"] =
      input.evidence.outcome === "success" ? "completed" : "failed";
    const expectedFailureSource = this.#assertTerminalDeliverySpine(
      record,
      decision,
      input.evidence,
    );
    const retainedFailureSource = this.#readTerminalFailureSource(record);
    if (expectedFailureSource) {
      if (retainedFailureSource &&
          !exact(retainedFailureSource.source, expectedFailureSource)) {
        throw new Error("durable evidence changed its terminal failure source");
      }
    } else if (retainedFailureSource) {
      throw new Error("successful evidence contradicts a retained terminal failure source");
    }
    return {
      decision,
      effectSnapshotHash: this.#terminalEffectSnapshotHash(record),
      failureSource: expectedFailureSource ?? null,
    };
  }

  async #commitEvidenceTerminalSource(
    input: Readonly<EvidenceAnchorInput>,
    expectedIdentity: Readonly<TerminalSourceIdentity>,
  ): Promise<void> {
    // #walEffect calls this only after the evidence intent is durably claimed.
    // That intent is therefore the commit point for the exact signed outcome;
    // a crash cannot leave a free-standing failure source that poisons a later
    // evidence choice.
    await this.#authenticateEvidenceAnchorInput(input);
    let record = await this.#load();
    let identity = this.#evidenceTerminalSource(record, input);
    if (!exact(identity, expectedIdentity)) {
      throw new Error("durable evidence terminal source changed after intent");
    }
    if (identity.failureSource) {
      await this.#ensureTerminalFailureSource(identity.failureSource);
      record = await this.#load();
      identity = this.#evidenceTerminalSource(record, input);
      const retained = this.#readTerminalFailureSource(record);
      if (retained?.stage !== "outcome" ||
          !exact(retained.source, identity.failureSource)) {
        throw new Error("durable terminal failure source did not commit before evidence");
      }
    }
    if (!exact(identity, expectedIdentity)) {
      throw new Error("durable evidence terminal source changed before publication");
    }
  }

  async #readEvidencePublicationCheckpoint(
    record: SessionRecord,
  ): Promise<RetainedEvidencePublicationCheckpoint | undefined> {
    if (!this.#authority) throw new Error("consumed authority is unavailable");
    const checkpoint = latestCheckpoint(
      record,
      sellerFulfilmentCheckpointKey.evidencePublication(
        this.#authority.binding.deliveryPhaseIndex,
      ),
    );
    if (!checkpoint) return undefined;
    const data = checkpoint.data;
    if (!data || !hasExactKeys(data, [
      "fulfilmentId",
      "idempotencyKey",
      "identityHash",
      "inputHash",
      "input",
      ...(checkpoint.stage === "outcome" ? ["outputHash", "output"] : []),
    ]) || data.fulfilmentId !== this.#authority.binding.fulfilmentId ||
        data.idempotencyKey !== `evidence:${this.#authority.binding.fulfilmentId}` ||
        !isHash(data.identityHash) || typeof data.input !== "string" ||
        !isHash(data.inputHash) || durableHash(data.input) !== data.inputHash) {
      throw new Error("durable evidence-publication checkpoint is malformed");
    }
    const input = decodeDurable<unknown>(data.input);
    if (!this.#evidenceAnchorInputBindsAuthority(input)) {
      throw new Error("durable evidence-publication input is rebound");
    }
    await this.#authenticateEvidenceAnchorInput(input);
    const terminalSource = this.#evidenceTerminalSource(record, input);
    if (data.identityHash !== durableHash(encodeDurable({
      fulfilmentId: input.fulfilmentId,
      evidenceHash: input.evidenceHash,
      terminalSource,
    }))) {
      throw new Error("durable evidence-publication identity is rebound");
    }
    const retainedSource = this.#readTerminalFailureSource(record);
    if (checkpoint.stage === "outcome" && terminalSource.failureSource &&
        (retainedSource?.stage !== "outcome" ||
          !exact(retainedSource.source, terminalSource.failureSource))) {
      throw new Error("durable evidence outcome lacks its committed failure source");
    }
    if (checkpoint.stage === "intent") {
      return {
        stage: "intent",
        data,
        input: clone(input),
        terminalSource,
      };
    }
    if (typeof data.output !== "string" || !isHash(data.outputHash) ||
        durableHash(data.output) !== data.outputHash) {
      throw new Error("durable evidence-publication outcome is malformed");
    }
    const output = decodeDurable<unknown>(data.output);
    if (!isDefinitiveEvidenceAnchorResult(output, input) ||
        output.status !== "anchored") {
      throw new Error("durable evidence-publication outcome is not anchored");
    }
    return {
      stage: "outcome",
      data,
      input: clone(input),
      terminalSource,
      output: clone(output),
    };
  }

  #assertTerminalEvidenceSpine(
    record: SessionRecord,
    result: TerminalFulfilmentResult,
  ): void {
    if (!this.#authority) throw new Error("consumed authority is unavailable");
    const expectedFailureSource = this.#assertTerminalDeliverySpine(
      record,
      result.decision,
      result.evidence,
    );
    const retainedFailureSource = this.#readTerminalFailureSource(record);
    if (expectedFailureSource) {
      if (retainedFailureSource?.stage !== "outcome" ||
          !exact(retainedFailureSource.source, expectedFailureSource)) {
        throw new Error("durable terminal failure lacks its exact source checkpoint");
      }
    } else if (retainedFailureSource) {
      throw new Error("durable successful result has a contradictory failure source");
    }
    const terminalSourceIdentity = {
      decision: result.decision,
      effectSnapshotHash: this.#terminalEffectSnapshotHash(record),
      failureSource: expectedFailureSource ?? null,
    };
    const phaseIndex = this.#authority.binding.deliveryPhaseIndex;
    const handoff = latestCheckpoint(
      record,
      sellerFulfilmentCheckpointKey.handoff(phaseIndex),
    );
    if (handoff?.stage !== "outcome" || !handoff.data ||
        !hasExactKeys(handoff.data, [
          "fulfilmentId",
          "handoffBindingHash",
          "handoff",
        ]) || handoff.data.fulfilmentId !== this.#authority.binding.fulfilmentId ||
        handoff.data.handoffBindingHash !== this.#authority.binding.handoffBindingHash ||
        handoff.data.handoff !== this.#authority.handoffEncoded) {
      throw new Error("durable terminal result lacks its exact consumed handoff");
    }
    const publication = latestCheckpoint(
      record,
      sellerFulfilmentCheckpointKey.evidencePublication(phaseIndex),
    );
    const publicationData = publication?.data;
    if (publication?.stage !== "outcome" || !publicationData ||
        !hasExactKeys(publicationData, [
          "fulfilmentId",
          "idempotencyKey",
          "identityHash",
          "inputHash",
          "input",
          "outputHash",
          "output",
        ]) || publicationData.fulfilmentId !== this.#authority.binding.fulfilmentId ||
        publicationData.idempotencyKey !==
          `evidence:${this.#authority.binding.fulfilmentId}` ||
        typeof publicationData.input !== "string" || !isHash(publicationData.inputHash) ||
        durableHash(publicationData.input) !== publicationData.inputHash ||
        typeof publicationData.output !== "string" || !isHash(publicationData.outputHash) ||
        durableHash(publicationData.output) !== publicationData.outputHash) {
      throw new Error("durable terminal result lacks its evidence publication outcome");
    }
    const publicationInput = decodeDurable<unknown>(publicationData.input);
    const expectedPublicationIdentityHash = isRecord(publicationInput)
      ? durableHash(encodeDurable({
          fulfilmentId: publicationInput.fulfilmentId,
          evidenceHash: publicationInput.evidenceHash,
          terminalSource: terminalSourceIdentity,
        }))
      : "";
    if (!isRecord(publicationInput) || !hasExactKeys(publicationInput, [
      "fulfilmentId",
      "evidence",
      "evidenceHash",
    ]) || publicationInput.fulfilmentId !== this.#authority.binding.fulfilmentId ||
        publicationInput.evidenceHash !== result.evidenceHash ||
        !exact(publicationInput.evidence, result.evidence) ||
        publicationData.identityHash !== expectedPublicationIdentityHash) {
      throw new Error("durable evidence publication input is rebound");
    }
    const publicationOutput = decodeDurable<unknown>(publicationData.output);
    if (!isEvidenceAnchorResult(publicationOutput) ||
        publicationOutput.status !== "anchored" ||
        !exact(publicationOutput.ref, result.evidenceRef) ||
        !exact(publicationOutput.anchorReceipt, result.evidenceAnchorReceipt)) {
      throw new Error("durable evidence publication output contradicts terminal evidence");
    }

    const readback = latestCheckpoint(
      record,
      sellerFulfilmentCheckpointKey.evidenceReadback(phaseIndex),
    );
    const readbackData = readback?.data;
    if (readback?.stage !== "outcome" || !readbackData ||
        !hasExactKeys(readbackData, [
          "fulfilmentId",
          "inputHash",
          "identityHash",
          "input",
          "outputHash",
          "output",
        ]) || readbackData.fulfilmentId !== this.#authority.binding.fulfilmentId ||
        typeof readbackData.input !== "string" || !isHash(readbackData.inputHash) ||
        durableHash(readbackData.input) !== readbackData.inputHash ||
        typeof readbackData.output !== "string" || !isHash(readbackData.outputHash) ||
        durableHash(readbackData.output) !== readbackData.outputHash) {
      throw new Error("durable terminal result lacks its evidence readback outcome");
    }
    const readbackInput = decodeDurable<unknown>(readbackData.input);
    if (!exact(readbackInput, result.evidenceRef) ||
        readbackData.identityHash !== durableHash(encodeDurable(result.evidenceRef))) {
      throw new Error("durable evidence readback input is rebound");
    }
    const readbackOutput = decodeDurable<unknown>(readbackData.output);
    if (!isEvidenceReadback(readbackOutput, result.evidenceRef) ||
        readbackOutput.status !== "verified" ||
        !exact(readbackOutput.value, result.evidence)) {
      throw new Error("durable evidence readback contradicts terminal evidence");
    }
  }

  #decodeTerminal(record: SessionRecord): TerminalFulfilmentResult | undefined {
    const key = sellerFulfilmentCheckpointKey.result(
      this.#authority!.binding.deliveryPhaseIndex,
    );
    const checkpoint = latestCheckpoint(record, key);
    if (!checkpoint || checkpoint.stage !== "outcome") return undefined;
    const data = checkpoint.data;
    if (!data || !hasExactKeys(data, [
      "fulfilmentId",
      "authorizationHash",
      "handoffBindingHash",
      "resultHash",
      "result",
      "finalOutputHash",
      "finalReceiptHash",
    ]) ||
        data.fulfilmentId !== this.#authority!.binding.fulfilmentId ||
        data.authorizationHash !== this.#authority!.binding.authorizationHash ||
        data.handoffBindingHash !== this.#authority!.binding.handoffBindingHash) {
      throw new Error("durable terminal result is malformed");
    }
    const encoded = data.result;
    const resultHash = data.resultHash;
    if (typeof encoded !== "string" || !isHash(resultHash) ||
        durableHash(encoded) !== resultHash || !isHash(data.finalOutputHash) ||
        !isHash(data.finalReceiptHash)) {
      throw new Error("durable terminal result hashes are malformed");
    }
    const result = decodeDurable<TerminalFulfilmentResult>(encoded);
    this.#assertTerminalResult(result);
    this.#assertTerminalEvidenceSpine(record, result);
    const finalReceipt = this.#readFinalReceiptCheckpoint(record);
    if (!finalReceipt || finalReceipt.stage !== "outcome" ||
        !finalReceipt.output || !finalReceipt.outputEncoded ||
        !exact(finalReceipt.input.result, result) ||
        finalReceipt.input.resultHash !== resultHash ||
        durableHash(finalReceipt.outputEncoded) !== data.finalOutputHash) {
      throw new Error("durable terminal result lacks its exact final receipt outcome");
    }
    const receiptHash = durableHash(encodeDurable(finalReceipt.output.receipt));
    const indexedReceipt = record.receipts.find(
      (receipt) => sessionReceiptKey(receipt) ===
        `fulfilment:${this.#authority!.binding.deliveryPhaseIndex}`,
    );
    const agreementReceipt = record.receipts.find(
      (receipt) => sessionReceiptKey(receipt) === "agreement",
    );
    const settlementReceipt = record.receipts.find(
      (receipt) => sessionReceiptKey(receipt) ===
        `settlement:${this.#authority!.binding.paymentPhaseIndex}`,
    );
    const deliveryReceipt = record.receipts.find(
      (receipt) => sessionReceiptKey(receipt) ===
        `delivery:${this.#authority!.binding.deliveryPhaseIndex}`,
    );
    if (receiptHash !== data.finalReceiptHash || indexedReceipt?.ref !== receiptHash ||
        agreementReceipt?.ref !== this.#authority!.handoff.agreementRef ||
        settlementReceipt?.ref !== this.#authority!.binding.settlementId ||
        deliveryReceipt?.ref !== result.evidenceRef.anchor.locator ||
        !terminalPhaseStillRepresented(
          record,
          result,
          this.#authority!.binding.deliveryPhaseIndex,
        )) {
      throw new Error("durable terminal result has a missing or rebound receipt/phase");
    }
    return result;
  }

  async #renew(): Promise<void> {
    if (!this.#authority || !this.#leaseToken) {
      throw new Error("durable lease authority is unavailable");
    }
    const renewed = await this.#durability.store.renewLease({
      jobId: this.#authority.handoff.jobId,
      leaseToken: this.#leaseToken,
      ttlMs: this.#durability.leaseTtlMs,
      now: this.#now(),
    });
    if (!renewed.ok) throw new Error(`durable lease is stale: ${renewed.reason}`);
  }

  async #claim(
    key: string,
    data: Record<string, CheckpointValue>,
    nextPhase: string,
    allowPhasePreservingFresh = false,
  ): Promise<ClaimedWal> {
    if (!this.#authority || !this.#leaseToken) throw new Error("durable lease is unavailable");
    await this.#renew();
    const current = await this.#load();
    if (this.#leaseToken.generation !== current.leaseGeneration ||
        current.lease?.owner !== this.#leaseToken.owner ||
        current.lease.generation !== this.#leaseToken.generation) {
      throw new Error(`durable WAL ${key} has no exact current lease generation`);
    }
    let claimPhase: string | undefined = nextPhase;
    if (sessionPhaseMutationFailure(current, nextPhase) && allowPhasePreservingFresh) {
      const currentMatch = SELLER_DELIVERY_PHASE_RE.exec(current.phase);
      const nextMatch = SELLER_DELIVERY_PHASE_RE.exec(nextPhase);
      const currentIndex = currentMatch ? Number(currentMatch[1]) : NaN;
      const nextIndex = nextMatch ? Number(nextMatch[1]) : NaN;
      if (!Number.isSafeInteger(currentIndex) || currentIndex !== nextIndex ||
          currentIndex !== this.#authority.binding.deliveryPhaseIndex) {
        throw new Error(`durable WAL ${key} cannot regress or escape its seller phase`);
      }
      // Recovery may discover an earlier effect/readback only after a later
      // stage was durably observed. Claim the missing checkpoint without
      // demoting the global phase; its indexed key and lease still fence it.
      claimPhase = undefined;
    }
    const result = await this.#durability.store.claimCheckpoint({
      jobId: this.#authority.handoff.jobId,
      key,
      data: clone({
        ...data,
        intentGeneration: this.#leaseToken.generation,
      }),
      ...(claimPhase === undefined ? {} : { phase: claimPhase }),
      leaseToken: this.#leaseToken,
      now: this.#now(),
    });
    if (result.ok) return { state: "fresh", record: result.record, data };
    if ((result.reason !== "held" && result.reason !== "completed") || !result.record) {
      throw new Error(`durable WAL claim ${key} failed: ${result.reason}`);
    }
    const checkpoint = latestCheckpoint(result.record, key);
    if (!checkpoint?.data || checkpoint.data.fulfilmentId !== data.fulfilmentId) {
      throw new Error(`durable WAL ${key} binds another fulfilment`);
    }
    return {
      state: result.reason === "completed" ? "outcome" : "intent",
      record: result.record,
      data: checkpoint.data,
    };
  }

  async #appendOutcome(
    key: string,
    expectedIntentData: Record<string, CheckpointValue>,
    outcomeData: Record<string, CheckpointValue>,
    options: { phase?: string; release?: boolean; receiptRef?: string } = {},
  ): Promise<SessionRecord> {
    if (!this.#authority || !this.#leaseToken) throw new Error("durable lease is unavailable");
    for (let attempt = 0; attempt < 16; attempt += 1) {
      await this.#renew();
      const record = await this.#load();
      if (this.#leaseToken.generation !== record.leaseGeneration ||
          record.lease?.owner !== this.#leaseToken.owner ||
          record.lease.generation !== this.#leaseToken.generation) {
        throw new Error(`durable WAL ${key} outcome has no exact current lease generation`);
      }
      const rawHistory = record.checkpoints.filter(
        (checkpoint) => checkpoint.key === key,
      );
      const rawCheckpoint = rawHistory[rawHistory.length - 1];
      if (rawCheckpoint) sellerWalLineage(record, rawCheckpoint);
      const checkpoint = latestCheckpoint(record, key);
      if (checkpoint?.stage === "outcome") {
        if (!exact(checkpoint.data, outcomeData)) {
          throw new Error(`durable WAL ${key} has a contradictory outcome`);
        }
        return record;
      }
      if (checkpoint?.stage !== "intent") {
        throw new Error(`durable WAL ${key} has no write-ahead intent`);
      }
      if (!exact(checkpoint.data ?? {}, expectedIntentData)) {
        throw new Error(`durable WAL ${key} intent changed before outcome`);
      }
      const intentGeneration = rawCheckpoint?.data?.intentGeneration;
      if (!isSafeUint(intentGeneration) || intentGeneration === 0 ||
          intentGeneration > this.#leaseToken.generation) {
        throw new Error(`durable WAL ${key} has invalid takeover lineage`);
      }
      const transitioned = await this.#durability.store.transition({
        jobId: this.#authority.handoff.jobId,
        expectedRevision: record.revision,
        leaseToken: this.#leaseToken,
        ...(options.phase ? { phase: options.phase } : {}),
        checkpoint: {
          key,
          stage: "outcome",
          data: clone({
            ...outcomeData,
            intentGeneration,
            outcomeGeneration: this.#leaseToken.generation,
          }),
        },
        ...(options.receiptRef
          ? {
              receipt: {
                kind: "fulfilment" as const,
                ref: options.receiptRef,
                phaseIndex: this.#authority.binding.deliveryPhaseIndex,
              },
            }
          : {}),
        ...(options.release ? { lease: null } : {}),
        now: this.#now(),
      });
      if (transitioned.ok) return transitioned.record;
      if (transitioned.reason !== "revision-mismatch") {
        throw new Error(`durable WAL outcome ${key} failed: ${transitioned.reason}`);
      }
    }
    throw new Error(`durable WAL outcome ${key} exceeded CAS retries`);
  }

  async #ensureReceipt(receipt: SessionReceipt): Promise<void> {
    if (!this.#authority || !this.#leaseToken) throw new Error("durable lease is unavailable");
    const expectedKey = sessionReceiptKey(receipt);
    for (let attempt = 0; attempt < 16; attempt += 1) {
      await this.#renew();
      const record = await this.#load();
      const existing = record.receipts.find(
        (candidate) => sessionReceiptKey(candidate) === expectedKey,
      );
      if (existing) {
        if (existing.ref !== receipt.ref) {
          throw new Error(`durable receipt ${expectedKey} is rebound`);
        }
        return;
      }
      const transitioned = await this.#durability.store.transition({
        jobId: this.#authority.handoff.jobId,
        expectedRevision: record.revision,
        leaseToken: this.#leaseToken,
        receipt: clone(receipt),
        now: this.#now(),
      });
      if (transitioned.ok) return;
      if (transitioned.reason !== "revision-mismatch") {
        throw new Error(`durable receipt ${expectedKey} failed: ${transitioned.reason}`);
      }
    }
    throw new Error(`durable receipt ${expectedKey} exceeded CAS retries`);
  }

  #fence(idempotencyKey: string): SellerEffectFence {
    if (!this.#leaseToken) throw new Error("durable lease is unavailable");
    return Object.freeze({ ...this.#leaseToken, idempotencyKey });
  }

  async #withHeartbeat<T>(operation: () => Promise<T>): Promise<T> {
    await this.#renew();
    let stopped = false;
    const noError = Symbol();
    let heartbeatError: unknown = noError;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const interval = Math.max(1, Math.floor(this.#durability.leaseTtlMs / 3));
    const tick = (): void => {
      timer = setTimeout(() => {
        void this.#renew()
          .catch((error) => { heartbeatError = error; })
          .finally(() => { if (!stopped && heartbeatError === noError) tick(); });
      }, interval);
    };
    tick();
    try {
      const value = await operation();
      if (heartbeatError !== noError) throw heartbeatError;
      await this.#renew();
      return value;
    } finally {
      stopped = true;
      if (timer) clearTimeout(timer);
    }
  }

  async #walEffect<I, O>(options: {
    key: string;
    stage: string;
    idempotencyKey: string;
    input: I;
    identity: unknown;
    deriveIdentity?: (input: Readonly<I>) => unknown;
    validatePersistedInput?: (input: unknown) => input is I;
    authenticatePersistedInput?: (input: Readonly<I>) => Promise<void>;
    requireExactInputOnResume?: boolean;
    invoke(input: Fenced<I>): Promise<O>;
    reconcile(input: Fenced<I>): Promise<O | SellerEffectAuthoritativeAbsence>;
    validate(output: unknown, input: Readonly<I>): output is O;
    indeterminate(output: O): boolean;
    onError(error: unknown): O;
  }): Promise<O> {
    if (!this.#authority) throw new Error("consumed authority is unavailable");
    const input = clone(options.input);
    const encodedInput = encodeDurable(input);
    const inputHash = durableHash(encodedInput);
    const identityEncoded = encodeDurable(options.identity);
    const identityHash = durableHash(identityEncoded);
    const intentData = {
      fulfilmentId: this.#authority.binding.fulfilmentId,
      idempotencyKey: options.idempotencyKey,
      identityHash,
      inputHash,
      input: encodedInput,
    };
    const claimed = await this.#claim(options.key, intentData, options.stage);
    if (
      claimed.data.idempotencyKey !== options.idempotencyKey ||
      claimed.data.identityHash !== identityHash ||
      typeof claimed.data.input !== "string" ||
      !isHash(claimed.data.inputHash) ||
      durableHash(claimed.data.input) !== claimed.data.inputHash ||
      (options.requireExactInputOnResume !== false && claimed.data.inputHash !== inputHash)
    ) {
      throw new Error(`durable WAL ${options.key} input binding mismatch`);
    }
    const persistedInput = decodeDurable<I>(claimed.data.input);
    if (options.validatePersistedInput &&
        !options.validatePersistedInput(persistedInput)) {
      throw new Error(`durable WAL ${options.key} retained a rebound input`);
    }
    const persistedIdentityHash = durableHash(encodeDurable(
      options.deriveIdentity
        ? options.deriveIdentity(persistedInput)
        : options.identity,
    ));
    if (persistedIdentityHash !== claimed.data.identityHash) {
      throw new Error(`durable WAL ${options.key} identity contradicts its input`);
    }
    if (options.authenticatePersistedInput) {
      await options.authenticatePersistedInput(persistedInput);
    }
    if (claimed.state === "outcome") {
      if (typeof claimed.data.output !== "string" || !isHash(claimed.data.outputHash) ||
          durableHash(claimed.data.output) !== claimed.data.outputHash) {
        throw new Error(`durable WAL ${options.key} outcome is malformed`);
      }
      const replay = decodeDurable<unknown>(claimed.data.output);
      if (!options.validate(replay, persistedInput)) {
        throw new Error(`durable WAL ${options.key} persisted a malformed output`);
      }
      return clone(replay);
    }
    if (!hasExactKeys(claimed.data, [
      "fulfilmentId",
      "idempotencyKey",
      "identityHash",
      "inputHash",
      "input",
    ])) {
      throw new Error(`durable WAL ${options.key} intent has unexpected fields`);
    }
    const fence = this.#fence(options.idempotencyKey);
    const callExact = async <T>(
      operation: (input: Fenced<I>) => Promise<T>,
      label: "invoke" | "reconcile",
    ): Promise<T> => {
      const adapterInput = Object.assign(clone(persistedInput) as object, { fence }) as Fenced<I>;
      const before = encodeDurable(adapterInput);
      const result = clone(await this.#withHeartbeat(() => operation(adapterInput)));
      if (encodeDurable(adapterInput) !== before) {
        throw new Error(
          `durable effect ${label} mutated ${options.key} input/fence`,
        );
      }
      return result;
    };
    let output: O;
    try {
      if (claimed.state === "fresh") {
        output = await callExact(options.invoke, "invoke");
      } else {
        const reconciled = await callExact(options.reconcile, "reconcile");
        if (isAuthoritativeAbsence(reconciled)) {
          // The old generation may have died after committing its intent but
          // before invoking. Exact authoritative absence plus adapter-side
          // owner/generation fencing makes one invocation by this generation safe.
          output = await callExact(options.invoke, "invoke");
        } else if (options.validate(reconciled, persistedInput)) {
          output = reconciled;
        } else {
          throw new TypeError(
            `durable effect ${options.key} reconciler returned a malformed output`,
          );
        }
      }
    } catch (error) {
      output = clone(options.onError(error));
    }
    if (!options.validate(output, persistedInput)) {
      output = clone(options.onError(
        new TypeError(`durable effect ${options.key} returned a malformed output`),
      ));
    }
    if (!options.validate(output, persistedInput)) {
      throw new Error(`durable effect ${options.key} error mapper is malformed`);
    }
    if (options.indeterminate(output)) return output;
    const encodedOutput = encodeDurable(output);
    await this.#appendOutcome(options.key, claimed.data, {
      ...claimed.data,
      outputHash: durableHash(encodedOutput),
      output: encodedOutput,
    });
    return clone(output);
  }

  async inspectPermit(permitId: string): Promise<SellerReceiptInspectionResult> {
    const result = clone(await this.#deps.receiptStore.inspectPermit(permitId));
    if (result.status === "already-consumed") {
      await this.establish(result.claim, result.handoff);
    }
    return result;
  }

  async consumePermit(
    permitId: string,
    handoff: Readonly<SellerFulfilmentHandoff>,
  ): Promise<SellerReceiptPermitResult> {
    try {
      const result = clone(await this.#deps.receiptStore.consumePermit(permitId, clone(handoff)));
      if (result.status === "consumed" || result.status === "already-consumed") {
        await this.establish(result.claim, result.handoff);
      }
      return result;
    } catch (error) {
      if (error instanceof VetModeMismatchError) throw error;
      // Consumption may have committed before its response was lost. Inspecting
      // and binding the store-retained handoff closes that crash window without
      // trusting the caller's proposed handoff.
      try {
        const inspection = clone(await this.#deps.receiptStore.inspectPermit(permitId));
        if (inspection.status === "already-consumed") {
          await this.establish(inspection.claim, inspection.handoff);
          // The authoritative store has proved both consumption and the exact
          // retained handoff. Return that proof so `runFulfilmentCore` can set its public
          // consumed-authorization context and continue in this same run.
          return inspection;
        }
      } catch (recoveryError) {
        if (recoveryError instanceof VetModeMismatchError) throw recoveryError;
        // Preserve the original ambiguous consumption error for `runFulfilmentCore`.
      }
      throw error;
    }
  }

  claimReceipt(input: Readonly<SellerReceiptClaim>) {
    return this.#deps.receiptStore.claim(clone(input));
  }

  hasAuthority(): boolean {
    return this.#authority !== undefined;
  }

  consumedPaymentAuthorization(): SellerPaymentAuthorization | undefined {
    return this.#authority
      ? clone(this.#authority.claim.authorization)
      : undefined;
  }

  async prepareDelivery(
    input: Parameters<SellerFulfilmentDeps["prepareDelivery"]>[0],
  ): Promise<Awaited<ReturnType<SellerFulfilmentDeps["prepareDelivery"]>>> {
    const output = clone(await this.#deps.prepareDelivery(input));
    if (isRecord(output) && output.status === "rejected" && isNonEmpty(output.reason)) {
      return {
        ...output,
        reason: nonDpaTerminalReason(output.reason),
      } as Awaited<ReturnType<SellerFulfilmentDeps["prepareDelivery"]>>;
    }
    return output;
  }

  async terminalNeedsDpaReplay(result: SellerFulfilmentResult): Promise<boolean> {
    if (!this.#authority) return false;
    const failure = this.#readDpaTerminalFailure(await this.#load());
    if (!failure) return false;
    return result.decision !== "failed" || result.evidence.outcome !== "failure" ||
      result.evidence.reason !== failure.data.reason ||
      result.evidence.observedAt !== failure.data.observedAt;
  }

  async payloadPublication(input: PayloadAnchorInput): Promise<SellerEvidenceAnchorResult> {
    if (!this.#authority || !this.#deps.anchorPayloadAttestation) {
      return { status: "rejected", reason: "payload publication is unavailable" };
    }
    return this.#walEffect({
      key: sellerFulfilmentCheckpointKey.payloadPublication(
        this.#authority.binding.deliveryPhaseIndex,
      ),
      stage: phase("delivery-pending", this.#authority.binding.deliveryPhaseIndex),
      idempotencyKey: `payload:${this.#authority.binding.fulfilmentId}`,
      input,
      identity: { recordHash: input.recordHash, ref: input.ref },
      invoke: (fenced) => this.#deps.anchorPayloadAttestation!(fenced),
      reconcile: (fenced) => this.#durability.reconcilePayloadAttestation(fenced),
      validate: isDefinitivePayloadAnchorResult,
      indeterminate: (output) => output.status !== "anchored",
      onError: (error) => ({ status: "indeterminate", reason: String(error) }),
    });
  }

  #readPayloadPublicationCheckpoint(
    record: SessionRecord,
  ): RetainedPayloadPublicationCheckpoint | undefined {
    if (!this.#authority) throw new Error("consumed authority is unavailable");
    const checkpoint = latestCheckpoint(
      record,
      sellerFulfilmentCheckpointKey.payloadPublication(
        this.#authority.binding.deliveryPhaseIndex,
      ),
    );
    if (!checkpoint) return undefined;
    const data = checkpoint.data;
    const hasAuthoritativeAbsence = checkpoint.stage === "outcome" &&
      data?.authoritativeAbsence === true;
    if (!data || !hasExactKeys(data, [
      "fulfilmentId",
      "idempotencyKey",
      "identityHash",
      "inputHash",
      "input",
      ...(checkpoint.stage === "outcome" ? ["outputHash", "output"] : []),
      ...(hasAuthoritativeAbsence ? ["authoritativeAbsence"] : []),
    ]) || data.fulfilmentId !== this.#authority.binding.fulfilmentId ||
        data.idempotencyKey !== `payload:${this.#authority.binding.fulfilmentId}` ||
        typeof data.input !== "string" || !isHash(data.inputHash) ||
        durableHash(data.input) !== data.inputHash || !isHash(data.identityHash)) {
      throw new Error("durable payload-publication checkpoint is malformed");
    }
    const input = decodeDurable<unknown>(data.input);
    const candidate = this.#authority.handoff.candidate;
    const artifact = candidate.status === "prepared"
      ? candidate.delivery.artifact
      : undefined;
    const retainedRecord = candidate.status === "prepared"
      ? candidate.delivery.payloadAttestationRecord
      : undefined;
    if (this.#authority.handoff.phase !== "deliver-attested-payload" ||
        candidate.status !== "prepared" || !isRecord(artifact) ||
        !isRecord(input) || !hasExactKeys(input, ["record", "recordHash", "ref"]) ||
        !isRecord(input.record) || !isHash(input.recordHash) ||
        !isAttestationRef(input.ref) || !exact(input.record, retainedRecord) ||
        !exact(input.ref, artifact.attestationRef) ||
        signedEvidenceHash(input.record) !== input.recordHash ||
        input.ref.contentHash !== input.recordHash ||
        data.identityHash !== durableHash(encodeDurable({
          recordHash: input.recordHash,
          ref: input.ref,
        }))) {
      throw new Error("durable payload-publication input contradicts consumed handoff");
    }
    const typedInput = clone(input) as PayloadAnchorInput;
    if (checkpoint.stage === "intent") {
      return { stage: "intent", data, input: typedInput };
    }
    if (typeof data.output !== "string" || !isHash(data.outputHash) ||
        durableHash(data.output) !== data.outputHash) {
      throw new Error("durable payload-publication outcome is malformed");
    }
    const output = decodeDurable<unknown>(data.output);
    if (!isDefinitivePayloadAnchorResult(output, typedInput) ||
        output.status === "indeterminate" ||
        (hasAuthoritativeAbsence &&
          (output.status !== "rejected" || output.reason !== DPA_PAYLOAD_ABSENCE_REASON))) {
      throw new Error("durable payload-publication outcome is not definitive");
    }
    return {
      stage: "outcome",
      data,
      input: typedInput,
      output: clone(output),
      ...(hasAuthoritativeAbsence ? { authoritativeAbsence: true as const } : {}),
    };
  }

  #readTerminalPayloadReadback(
    record: SessionRecord,
    publication = this.#readPayloadPublicationCheckpoint(record),
    requireExactRecord = true,
  ):
    | {
        input: SellerAttestationRef;
        output: Exclude<PayloadReadback, { status: "indeterminate" }>;
      }
    | undefined {
    if (!this.#authority) throw new Error("consumed authority is unavailable");
    const checkpoint = latestCheckpoint(
      record,
      sellerFulfilmentCheckpointKey.payloadReadback(
        this.#authority.binding.deliveryPhaseIndex,
      ),
    );
    if (!checkpoint) return undefined;
    const data = checkpoint.data;
    if (checkpoint.stage !== "outcome" || !data || !hasExactKeys(data, [
      "fulfilmentId",
      "inputHash",
      "identityHash",
      "input",
      "outputHash",
      "output",
    ]) || data.fulfilmentId !== this.#authority.binding.fulfilmentId ||
        typeof data.input !== "string" || !isHash(data.inputHash) ||
        durableHash(data.input) !== data.inputHash || !isHash(data.identityHash) ||
        typeof data.output !== "string" || !isHash(data.outputHash) ||
        durableHash(data.output) !== data.outputHash) {
      throw new Error("durable terminal payload readback is malformed");
    }
    const candidate = this.#authority.handoff.candidate;
    const ref = candidate.status === "prepared" &&
        this.#authority.handoff.phase === "deliver-attested-payload" &&
        isRecord(candidate.delivery.artifact) &&
        isAttestationRef(candidate.delivery.artifact.attestationRef)
      ? candidate.delivery.artifact.attestationRef
      : undefined;
    const input = decodeDurable<unknown>(data.input);
    if (!ref || !isAttestationRef(input) || !exact(input, ref) ||
        data.identityHash !== durableHash(encodeDurable(input))) {
      throw new Error("durable terminal payload readback input is rebound");
    }
    const output = decodeDurable<unknown>(data.output);
    const retainedRecord = publication?.input.record ??
      (candidate.status === "prepared"
        ? candidate.delivery.payloadAttestationRecord
        : undefined);
    if (!isPayloadReadback(output, input) || output.status === "indeterminate" ||
        (requireExactRecord && output.status === "verified" &&
          (!retainedRecord || !exact(output.value.record, retainedRecord)))) {
      throw new Error("durable terminal payload readback is not definitive or exact");
    }
    return {
      input: clone(input),
      output: clone(output),
    };
  }

  async #settlePayloadIntentForDpa(): Promise<boolean> {
    if (!this.#authority) return false;
    const checkpoint = this.#readPayloadPublicationCheckpoint(await this.#load());
    if (!checkpoint || checkpoint.stage === "outcome") return true;
    const fence = this.#fence(`payload:${this.#authority.binding.fulfilmentId}`);
    const callbackInput = Object.assign(clone(checkpoint.input) as object, { fence }) as
      Fenced<PayloadAnchorInput>;
    const before = encodeDurable(callbackInput);
    const reconciled = clone(await this.#withHeartbeat(() =>
      this.#durability.reconcilePayloadAttestation(callbackInput)
    ));
    if (encodeDurable(callbackInput) !== before) {
      throw new Error("payload reconciliation mutated the retained DPA input");
    }
    let outcome: SellerEvidenceAnchorResult;
    if (isAuthoritativeAbsence(reconciled)) {
      outcome = {
        status: "rejected",
        reason: DPA_PAYLOAD_ABSENCE_REASON,
      };
    } else if (isDefinitivePayloadAnchorResult(reconciled, checkpoint.input)) {
      if (reconciled.status === "indeterminate") return false;
      outcome = reconciled;
    } else {
      throw new Error("payload reconciliation returned a malformed DPA fence result");
    }
    const encodedOutput = encodeDurable(outcome);
    await this.#appendOutcome(
      sellerFulfilmentCheckpointKey.payloadPublication(
        this.#authority.binding.deliveryPhaseIndex,
      ),
      checkpoint.data,
      {
        ...checkpoint.data,
        outputHash: durableHash(encodedOutput),
        output: encodedOutput,
        ...(isAuthoritativeAbsence(reconciled)
          ? { authoritativeAbsence: true }
          : {}),
      },
    );
    return true;
  }

  /** Fixes the answer of a run whose local clock is outside the kept entitlement's term. The order stays open. */
  #stopOutsideTerm(beforeStart: boolean): string {
    const reason = beforeStart
      ? "the access term starts after the current clock"
      : "the access term passed while waiting";
    this.accessTermStop = {
      decision: "indeterminate", reasons: [reason],
      code: beforeStart ? "access-start-in-future" : "access-term-passed-while-waiting",
      fulfilmentId: this.#authority!.binding.fulfilmentId, safeToRetryDelivery: false,
    };
    return reason;
  }

  async deliverySubmission(input: DeliverySubmitInput): Promise<SellerDeliverySubmission> {
    if (!this.#authority) {
      return { status: "indeterminate", reason: "consumed authority is unavailable" };
    }
    if (!this.#deliverySubmissionInputBindsAuthority(input)) {
      return { status: "indeterminate", reason: "delivery input contradicts consumed handoff" };
    }
    return this.#walEffect({
      key: sellerFulfilmentCheckpointKey.delivery(
        this.#authority.binding.deliveryPhaseIndex,
      ),
      stage: phase("delivery-pending", this.#authority.binding.deliveryPhaseIndex),
      idempotencyKey: `delivery:${this.#authority.binding.fulfilmentId}`,
      input,
      identity: {
        fulfilmentId: input.fulfilmentId,
        artifactHash: input.artifactHash,
      },
      invoke: async (fenced): Promise<SellerDeliverySubmission> => {
        // TP-1 sends what was prepared. Only Phase 1 reads the clock again right before sending.
        if (phaseOneWire && fenced.artifact.kind === "deliver-entitlement") {
          const { startsAt, endsAt } = fenced.artifact.cleartextPayload as { startsAt: number; endsAt: number };
          const now = this.#deps.nowMs();
          if (!isSafeUint(now) || !isSafeUint(startsAt) || !isSafeUint(endsAt)) {
            throw new Error("delivery time is unavailable");
          }
          const beforeStart = now < startsAt;
          if (beforeStart || now >= endsAt) {
            return { status: "indeterminate", reason: this.#stopOutsideTerm(beforeStart) };
          }
          this.#checkApplicationTime(now);
        }
        return this.#deps.submitDelivery(fenced);
      },
      reconcile: (fenced) => this.#durability.reconcileDeliverySubmission(fenced),
      validate: isDeliverySubmission,
      indeterminate: (output) => output.status === "indeterminate",
      onError: (error) => ({ status: "indeterminate", reason: String(error) }),
    });
  }

  #deliverySubmissionInputBindsAuthority(value: unknown): value is DeliverySubmitInput {
    if (!this.#authority || this.#authority.handoff.candidate.status !== "prepared" ||
        !isRecord(value) || !hasExactKeys(value, [
          "fulfilmentId",
          "jobId",
          "phaseIndex",
          "phase",
          "logicalAddress",
          "agreement",
          "deliverable",
          "artifact",
          "artifactHash",
        ]) || !isRecord(value.agreement) || !isRecord(value.deliverable) ||
        !isRecord(value.artifact) || !isRecord(value.agreement.commitment) ||
        !isRecord(value.agreement.deliverableRef)) return false;
    const authorization = this.#authority.claim.authorization;
    try {
      return value.fulfilmentId === this.#authority.binding.fulfilmentId &&
        value.jobId === this.#authority.handoff.jobId &&
        value.phaseIndex === this.#authority.binding.deliveryPhaseIndex &&
        value.phase === this.#authority.handoff.phase &&
        value.logicalAddress === this.#authority.handoff.logicalAddress &&
        value.artifactHash === this.#authority.handoff.candidate.artifactHash &&
        exact(value.artifact, this.#authority.handoff.candidate.delivery.artifact) &&
        sha256Hex(canonicalize(value.deliverable)) ===
          this.#authority.handoff.deliverableSpecHash &&
        value.agreement.artifactKind === "payee-bound" &&
        value.agreement.ref === this.#authority.handoff.agreementRef &&
        value.agreement.contentHash === this.#authority.handoff.agreementHash &&
        value.agreement.jobId === this.#authority.handoff.jobId &&
        exact(value.agreement.listingPin, authorization.listingRef) &&
        value.agreement.deliverableRef.hash ===
          this.#authority.handoff.deliverableSpecHash &&
        value.agreement.commitment.status === "finalized" &&
        value.agreement.commitment.ref === this.#authority.handoff.commitmentRef &&
        value.agreement.commitment.agreementHash ===
          this.#authority.handoff.agreementHash &&
        value.agreement.commitment.recordContentHash ===
          authorization.commitment.contentHash &&
        value.agreement.commitment.finalizedAt ===
          authorization.commitment.finalizedAt;
    } catch {
      return false;
    }
  }

  async evidencePublication(input: EvidenceAnchorInput): Promise<SellerEvidenceAnchorResult> {
    if (!this.#authority || !this.#evidenceAnchorInputBindsAuthority(input)) {
      return { status: "indeterminate", reason: "evidence input contradicts consumed handoff" };
    }
    // Validate the source read-only, then claim the signed evidence intent.
    // The post-claim hook below commits any failure-source checkpoint before
    // the external anchor is reconciled or invoked.
    await this.#authenticateEvidenceAnchorInput(input);
    const terminalSourceIdentity = this.#evidenceTerminalSource(await this.#load(), input);
    return this.#walEffect({
      key: sellerFulfilmentCheckpointKey.evidencePublication(
        this.#authority.binding.deliveryPhaseIndex,
      ),
      stage: phase("evidence-pending", this.#authority.binding.deliveryPhaseIndex),
      idempotencyKey: `evidence:${this.#authority.binding.fulfilmentId}`,
      input,
      identity: {
        fulfilmentId: input.fulfilmentId,
        evidenceHash: input.evidenceHash,
        terminalSource: terminalSourceIdentity,
      },
      deriveIdentity: (persisted) => ({
        fulfilmentId: persisted.fulfilmentId,
        evidenceHash: persisted.evidenceHash,
        terminalSource: terminalSourceIdentity,
      }),
      validatePersistedInput: (persisted): persisted is EvidenceAnchorInput =>
        this.#evidenceAnchorInputBindsAuthority(persisted),
      authenticatePersistedInput: (persisted) =>
        this.#commitEvidenceTerminalSource(persisted, terminalSourceIdentity),
      // A signer may rotate after response loss. Reconciliation always receives
      // the exact first signed evidence retained in the intent.
      requireExactInputOnResume: false,
      invoke: (fenced) => this.#deps.anchorEvidence(fenced),
      reconcile: async (fenced) => {
        // `runDurableFulfilmentToDeliveryReady` deliberately uses a no-op
        // publisher and commits this marker only after that callback returns.
        // It is therefore stronger than an ordinary ambiguous intent: no old
        // generation can still publish it, so the next fenced generation may
        // invoke the real adapter without depending on index visibility.
        if (await this.#activateDeferredEvidenceFinalisation(fenced)) {
          return {
            status: "absent",
            reason: "delivery-ready handoff activated its single deferred publication",
          };
        }
        return this.#durability.reconcileEvidencePublication(fenced);
      },
      validate: isDefinitiveEvidenceAnchorResult,
      indeterminate: (output) => output.status !== "anchored",
      onError: (error) => ({ status: "indeterminate", reason: String(error) }),
    });
  }

  #evidenceAnchorInputBindsAuthority(value: unknown): value is EvidenceAnchorInput {
    if (!this.#authority || !isRecord(value) || !hasExactKeys(value, [
      "fulfilmentId",
      "evidence",
      "evidenceHash",
    ]) || value.fulfilmentId !== this.#authority.binding.fulfilmentId ||
        !isHash(value.evidenceHash) || !isSettlementEvidence(value.evidence) ||
        !isRecord(value.evidence.signature) ||
        !hasExactKeys(value.evidence.signature, ["algorithm", "signer", "value"]) ||
        value.evidence.signature.signer !==
          retainedEvidenceAuthority(
            this.#authority.handoff,
            this.#authority.claim.authorization,
          ) ||
        signedEvidenceHash(value.evidence) !== value.evidenceHash ||
        value.evidence.jobId !== this.#authority.handoff.jobId ||
        value.evidence.phase !== this.#authority.handoff.phase ||
        // `#evidenceTerminalSource` ties this time to the saved, checked one.
        !isSafeUint(value.evidence.observedAt)) {
      return false;
    }
    if (value.evidence.outcome === "failure") return true;
    const deliverable = retainedDeliverableBinding(this.#authority.handoff);
    return deliverable !== null &&
      value.evidence.deliverableContentHash === deliverable.contentHash &&
      isRecord(value.evidence.deliverableAnchor) &&
      value.evidence.deliverableAnchor.kind === "storage-program" &&
      value.evidence.deliverableAnchor.locator ===
        this.#authority.handoff.logicalAddress &&
      (this.#authority.handoff.phase === "deliver-attested-payload"
        ? exact(value.evidence.attestationRef, deliverable.attestationRef)
        : value.evidence.attestationRef === undefined);
  }

  async #authenticateEvidenceAnchorInput(
    input: Readonly<EvidenceAnchorInput>,
  ): Promise<void> {
    if (!this.#authority || !this.#evidenceAnchorInputBindsAuthority(input)) {
      throw new Error("durable evidence publication input is rebound");
    }
    const expectedSigner = retainedEvidenceAuthority(
      this.#authority.handoff,
      this.#authority.claim.authorization,
    );
    const verificationInput: Parameters<
      SellerFulfilmentDeps["verifyEvidenceSignature"]
    >[0] = {
      evidence: clone(input.evidence),
      signedBytes: evidenceBytes(input.evidence, input.evidenceHash),
      signature: clone(input.evidence.signature),
      expectedSigner,
    };
    const before = encodeDurable(verificationInput);
    const verification = clone(
      await this.#deps.verifyEvidenceSignature(verificationInput),
    );
    if (encodeDurable(verificationInput) !== before ||
        !isVerificationResult(verification) || verification.disposition !== "valid") {
      throw new Error("durable evidence publication signature is not authenticated");
    }
  }

  async #readback<I, O>(options: {
    key: string;
    stage: string;
    input: I;
    identity: unknown;
    invoke(input: I): Promise<O>;
    validate(output: unknown): output is O;
    persist(output: O): boolean;
  }): Promise<O> {
    if (!this.#authority) return clone(await options.invoke(clone(options.input)));
    const encodedInput = encodeDurable(options.input);
    const inputHash = durableHash(encodedInput);
    const identityHash = durableHash(encodeDurable(options.identity));
    const intentData = {
      fulfilmentId: this.#authority.binding.fulfilmentId,
      inputHash,
      identityHash,
      input: encodedInput,
    };
    const claimed = await this.#claim(options.key, intentData, options.stage, true);
    if (claimed.data.inputHash !== inputHash || claimed.data.identityHash !== identityHash ||
        claimed.data.input !== encodedInput) {
      throw new Error(`durable readback ${options.key} binds another input`);
    }
    if (claimed.state === "outcome") {
      if (typeof claimed.data.output !== "string" || !isHash(claimed.data.outputHash) ||
          durableHash(claimed.data.output) !== claimed.data.outputHash) {
        throw new Error(`durable readback ${options.key} outcome is malformed`);
      }
      const replay = decodeDurable<unknown>(claimed.data.output);
      if (!options.validate(replay)) {
        throw new Error(`durable readback ${options.key} persisted a malformed output`);
      }
      return clone(replay);
    }
    const callbackInput = clone(options.input);
    const before = encodeDurable(callbackInput);
    const output = clone(await options.invoke(callbackInput));
    if (encodeDurable(callbackInput) !== before) {
      throw new Error(`readback adapter mutated ${options.key} input`);
    }
    if (!options.validate(output)) {
      throw new TypeError(`readback adapter returned malformed ${options.key} output`);
    }
    if (options.persist(output)) {
      const encodedOutput = encodeDurable(output);
      await this.#appendOutcome(options.key, claimed.data, {
        ...claimed.data,
        outputHash: durableHash(encodedOutput),
        output: encodedOutput,
      });
    }
    return output;
  }

  async payloadReadback(
    ref: Readonly<SellerAttestationRef>,
  ): Promise<ReturnType<NonNullable<SellerFulfilmentDeps["resolvePayloadAttestation"]>> extends Promise<infer T> ? T : never> {
    if (!this.#deps.resolvePayloadAttestation) {
      throw new Error("payload attestation resolver is unavailable");
    }
    if (!this.#authority) return this.#deps.resolvePayloadAttestation(clone(ref)) as never;
    const result = await this.#readback({
      key: sellerFulfilmentCheckpointKey.payloadReadback(
        this.#authority.binding.deliveryPhaseIndex,
      ),
      stage: phase("delivery-pending", this.#authority.binding.deliveryPhaseIndex),
      input: clone(ref),
      identity: ref,
      invoke: (input) => this.#deps.resolvePayloadAttestation!(input),
      validate: (output): output is PayloadReadback => isPayloadReadback(output, ref),
      persist: (output) => isRecord(output) && output.status !== "indeterminate",
    });
    if (isRecord(result) && result.status === "rejected") {
      await this.persistDpaFailure(`payload readback rejected: ${String(result.reason)}`);
    }
    if (isRecord(result) && result.status === "verified" && isRecord(result.value)) {
      const publicationKey = sellerFulfilmentCheckpointKey.payloadPublication(
        this.#authority.binding.deliveryPhaseIndex,
      );
      const record = await this.#load();
      const publication = latestCheckpoint(record, publicationKey);
      if (publication?.stage === "intent" && typeof publication.data?.input === "string") {
        const persisted = decodeDurable<PayloadAnchorInput>(publication.data.input);
        if (!exact((result.value as SellerResolvedPayloadAttestation).record, persisted.record)) {
          // The independently resolved raw signed record is itself evidence. Fence
          // this contradiction before returning it to `runFulfilmentCore` so a later resolver or
          // verifier outage cannot demote the permanent DPA failure.
          await this.persistDpaFailure(
            "payload readback differs from the exact retained publication record",
          );
          return result as never;
        }
        if (isRecord(result.value) && "anchorReceipt" in result.value) {
          const anchored: SellerEvidenceAnchorResult = {
            status: "anchored",
            ref: clone(persisted.ref),
            anchorReceipt: clone((result.value as SellerResolvedPayloadAttestation).anchorReceipt),
          };
          if (!isEvidenceAnchorResult(anchored)) {
            throw new Error("payload readback cannot establish a valid publication outcome");
          }
          const encodedOutput = encodeDurable(anchored);
          await this.#appendOutcome(publicationKey, publication.data, {
            ...publication.data,
            outputHash: durableHash(encodedOutput),
            output: encodedOutput,
          });
        }
      }
    }
    return result as never;
  }

  async deliveryReadback(
    input: Parameters<SellerFulfilmentDeps["resolveDelivery"]>[0],
  ): Promise<Awaited<ReturnType<SellerFulfilmentDeps["resolveDelivery"]>>> {
    if (!this.#authority) return this.#deps.resolveDelivery(clone(input));
    const authority = this.#authority;
    const phaseIndex = authority.binding.deliveryPhaseIndex;
    const key = sellerFulfilmentCheckpointKey.deliveryReadback(phaseIndex);
    const resolve = async (value: typeof input): Promise<DeliveryReadback> => {
      const output = clone(await this.#deps.resolveDelivery(value));
      if (isRecord(output) && output.status === "rejected" &&
          isNonEmpty(output.reason)) {
        return {
          ...output,
          reason: nonDpaTerminalReason(output.reason),
        } as Awaited<ReturnType<SellerFulfilmentDeps["resolveDelivery"]>>;
      }
      return output;
    };
    const readback = (invoke: typeof resolve): Promise<DeliveryReadback> => this.#readback({
      key,
      stage: phase("delivery-recovery", phaseIndex),
      input,
      identity: input,
      invoke,
      validate: (output): output is DeliveryReadback =>
        isDeliveryReadback(output, input.logicalAddress),
      persist: (output) => output.status !== "indeterminate",
    });
    const record = await this.#load();
    const unsaved = this.#unsavedDeliveryRead;
    const retained = unsaved ? undefined : this.#readDeliveryReconciliationCheckpoint(record, {
      fulfilmentId: authority.binding.fulfilmentId,
      jobId: authority.handoff.jobId,
      phaseIndex,
      phase: authority.handoff.phase,
    });
    const first = (unsaved ?? retained)?.output;
    if (first?.status !== "complete" || first.blockNumber === undefined) return readback(resolve);

    // Neither read is saved before both name the same block, block time and content. A run that stops here reads both again.
    let output: DeliveryReadback;
    if (latestCheckpoint(record, key)?.stage === "outcome") {
      output = await readback(resolve);
    } else {
      const callbackInput = clone(input);
      const before = encodeDurable(callbackInput);
      output = await resolve(callbackInput);
      if (encodeDurable(callbackInput) !== before) {
        throw new Error("delivery resolver mutated its exact input");
      }
      if (!isDeliveryReadback(output, input.logicalAddress)) {
        throw new TypeError("delivery resolver returned a malformed result");
      }
    }
    if (output.status === "indeterminate") return output;
    if (output.status === "verified" && !deliveryReadsAgree(first, output.value.anchorReceipt)) {
      if (retained) await this.#correctSavedDeliveryRead(retained, output.value.anchorReceipt);
      return output;
    }
    if (unsaved) {
      await this.#saveDeliveryRead(unsaved.input, unsaved.output);
      this.#unsavedDeliveryRead = undefined;
    }
    const agreed = output;
    return readback(async () => clone(agreed));
  }

  async evidenceReadback(
    ref: Readonly<SellerAttestationRef>,
  ): Promise<Awaited<ReturnType<SellerFulfilmentDeps["resolveEvidence"]>>> {
    if (!this.#authority) return this.#deps.resolveEvidence(clone(ref));
    const publication = latestCheckpoint(
      await this.#load(),
      sellerFulfilmentCheckpointKey.evidencePublication(
        this.#authority.binding.deliveryPhaseIndex,
      ),
    );
    const publicationData = publication?.data;
    if (publication?.stage !== "outcome" || !publicationData ||
        !hasExactKeys(publicationData, [
          "fulfilmentId",
          "idempotencyKey",
          "identityHash",
          "inputHash",
          "input",
          "outputHash",
          "output",
        ]) || typeof publicationData.input !== "string" ||
        !isHash(publicationData.inputHash) ||
        durableHash(publicationData.input) !== publicationData.inputHash ||
        typeof publicationData.output !== "string" ||
        !isHash(publicationData.outputHash) ||
        durableHash(publicationData.output) !== publicationData.outputHash) {
      throw new Error("evidence readback lacks an exact durable publication outcome");
    }
    const retainedInput = decodeDurable<unknown>(publicationData.input);
    if (!isRecord(retainedInput) || !hasExactKeys(retainedInput, [
      "fulfilmentId",
      "evidence",
      "evidenceHash",
    ]) || retainedInput.fulfilmentId !== this.#authority.binding.fulfilmentId ||
        retainedInput.evidenceHash !== ref.contentHash ||
        !isSettlementEvidence(retainedInput.evidence) ||
        signedEvidenceHash(retainedInput.evidence) !== retainedInput.evidenceHash) {
      throw new Error("evidence readback publication input is malformed or rebound");
    }
    const retainedOutput = decodeDurable<unknown>(publicationData.output);
    if (!isDefinitiveEvidenceAnchorResult(retainedOutput, retainedInput as EvidenceAnchorInput) ||
        retainedOutput.status !== "anchored" || !exact(retainedOutput.ref, ref)) {
      throw new Error("evidence readback ref contradicts its durable publication");
    }
    const retainedEvidence = clone(retainedInput.evidence);
    return this.#readback({
      key: sellerFulfilmentCheckpointKey.evidenceReadback(
        this.#authority.binding.deliveryPhaseIndex,
      ),
      stage: phase("evidence-pending", this.#authority.binding.deliveryPhaseIndex),
      input: clone(ref),
      identity: ref,
      invoke: (value) => this.#deps.resolveEvidence(value),
      validate: (output): output is EvidenceReadback =>
        isEvidenceReadback(output, ref) &&
        (output.status !== "verified" || exact(output.value, retainedEvidence)),
      persist: (output) => output.status === "verified",
    });
  }

  #readDpaTerminalFailure(record: SessionRecord): {
    stage: "intent" | "outcome";
    data: Record<string, CheckpointValue> & { reason: string; observedAt: number };
  } | undefined {
    if (!this.#authority) throw new Error("consumed authority is unavailable");
    const checkpoint = latestCheckpoint(
      record,
      sellerFulfilmentCheckpointKey.dpaTerminalFailure(
        this.#authority.binding.deliveryPhaseIndex,
      ),
    );
    if (!checkpoint) return undefined;
    const data = checkpoint.data;
    if (!data || !hasExactKeys(data, [
      "fulfilmentId",
      "authorizationHash",
      "handoffBindingHash",
      "reason",
      "observedAt",
    ]) || data.fulfilmentId !== this.#authority.binding.fulfilmentId ||
        data.authorizationHash !== this.#authority.binding.authorizationHash ||
        data.handoffBindingHash !== this.#authority.binding.handoffBindingHash ||
        !isNonEmpty(data.reason) || !isSafeUint(data.observedAt) ||
        data.observedAt < this.#authority.handoff.candidate.validatedAt) {
      throw new Error("durable DPA terminal failure contradicts consumed authority");
    }
    return {
      stage: checkpoint.stage,
      data: data as Record<string, CheckpointValue> & { reason: string; observedAt: number },
    };
  }

  async persistDpaFailure(reason: string): Promise<void> {
    if (!this.#authority || !this.#leaseToken || !isNonEmpty(reason)) return;
    const terminalReason = reason.startsWith(DPA_TERMINAL_REASON_PREFIX)
      ? reason
      : `${DPA_TERMINAL_REASON_PREFIX}${reason}`;
    const key = sellerFulfilmentCheckpointKey.dpaTerminalFailure(
      this.#authority.binding.deliveryPhaseIndex,
    );
    const existing = this.#readDpaTerminalFailure(await this.#load());
    if (existing?.stage === "outcome") return;
    let data = existing?.data;
    if (!data) {
      const observedAt = this.applicationNow();
      const minimumObservationTime = Math.max(
        this.#authority.claim.authorization.commitment.finalizedAt,
        this.#authority.claim.authorization.evidenceInput.observedAt,
        this.#authority.handoff.candidate.validatedAt,
      );
      if (!isSafeUint(observedAt) || observedAt < minimumObservationTime) {
        throw new Error(
          "normative clock cannot timestamp the durable DPA terminal observation",
        );
      }
      data = {
        fulfilmentId: this.#authority.binding.fulfilmentId,
        authorizationHash: this.#authority.binding.authorizationHash,
        handoffBindingHash: this.#authority.binding.handoffBindingHash,
        reason: terminalReason,
        observedAt,
      };
    }
    if (!existing) {
      const claimed = await this.#claim(
        key,
        data,
        phase("delivery-recovery", this.#authority.binding.deliveryPhaseIndex),
        true,
      );
      if (!exact(claimed.data, data)) {
        throw new Error("durable DPA terminal failure claim changed authority");
      }
    }
    await this.#appendOutcome(key, data, data, {
      phase: phase("delivery-recovery", this.#authority.binding.deliveryPhaseIndex),
    });
  }

  #deliveryReconciliationInputBindsAuthority(
    value: unknown,
  ): value is DeliveryReconciliationInput {
    if (!this.#authority || !isRecord(value) || !hasExactKeys(value, [
      "fulfilmentId",
      "jobId",
      "phaseIndex",
      "phase",
      ...(value.reconciliationId === undefined ? [] : ["reconciliationId"]),
    ])) return false;
    return value.fulfilmentId === this.#authority.binding.fulfilmentId &&
      value.jobId === this.#authority.handoff.jobId &&
      value.phaseIndex === this.#authority.binding.deliveryPhaseIndex &&
      value.phase === this.#authority.handoff.phase &&
      (value.reconciliationId === undefined || isNonEmpty(value.reconciliationId));
  }

  #deliveryReconciliationIdentity(input: DeliveryReconciliationInput) {
    return {
      fulfilmentId: input.fulfilmentId,
      jobId: input.jobId,
      phaseIndex: input.phaseIndex,
      phase: input.phase,
    };
  }

  #deliveryReconciliationBindsInput(
    output: Extract<SellerDeliveryReconciliation, { status: "complete" | "failed" }>,
    input: DeliveryReconciliationInput,
  ): boolean {
    if (input.reconciliationId === undefined) return true;
    if (output.status === "complete") {
      return output.reconciliationId === input.reconciliationId;
    }
    return output.reconciliationId === undefined ||
      output.reconciliationId === input.reconciliationId;
  }

  #deliveryReconciliationTimeIsValid(
    output: Extract<SellerDeliveryReconciliation, { status: "complete" | "failed" }>,
    checkedAt: number,
  ): boolean {
    if (!this.#authority) return false;
    if (output.status === "complete" && output.blockNumber !== undefined) {
      return deliveryBlockIsInOrder(
        { blockNumber: output.blockNumber, observedAt: output.observedAt },
        this.#authority.claim.authorization,
        this.#authority.handoff.auditSource.session,
      );
    }
    const minimumDeliveryTime = Math.max(
      this.#authority.claim.authorization.commitment.finalizedAt,
      this.#authority.claim.authorization.evidenceInput.observedAt,
      this.#authority.handoff.candidate.validatedAt,
    );
    return isSafeUint(output.observedAt) &&
      output.observedAt >= minimumDeliveryTime && output.observedAt <= checkedAt;
  }

  #readDeliveryReconciliationCheckpoint(
    record: SessionRecord,
    requestedInput: DeliveryReconciliationInput,
  ): SavedDeliveryRead | undefined {
    if (!this.#authority) throw new Error("consumed authority is unavailable");
    const phaseIndex = this.#authority.binding.deliveryPhaseIndex;
    const checkpoint = latestCheckpoint(
      record,
      sellerFulfilmentCheckpointKey.deliveryReconciliationCorrected(phaseIndex),
    ) ?? latestCheckpoint(
      record,
      sellerFulfilmentCheckpointKey.deliveryReconciliation(phaseIndex),
    );
    if (!checkpoint) return undefined;
    const data = checkpoint.data;
    if (!data || !hasExactKeys(data, [
      "fulfilmentId",
      "inputHash",
      "identityHash",
      "input",
      "deliveryStateAtObservation",
      "deliveryCheckpointHash",
      "observationHash",
      "observation",
    ]) || data.fulfilmentId !== this.#authority.binding.fulfilmentId ||
        typeof data.input !== "string" || !isHash(data.inputHash) ||
        durableHash(data.input) !== data.inputHash || !isHash(data.identityHash) ||
        typeof data.observation !== "string" || !isHash(data.observationHash) ||
        durableHash(data.observation) !== data.observationHash) {
      throw new Error("durable delivery reconciliation checkpoint is malformed");
    }
    const retainedInput = decodeDurable<unknown>(data.input);
    if (!this.#deliveryReconciliationInputBindsAuthority(retainedInput) ||
        data.identityHash !== durableHash(encodeDurable(
          this.#deliveryReconciliationIdentity(retainedInput),
        ))) {
      throw new Error("durable delivery reconciliation input is rebound");
    }
    // The generic core intentionally polls without an id on restart. It may
    // replay an exact retained id, but a caller that supplies an id can never
    // switch to a different (or previously unbound) delivery operation.
    if (requestedInput.reconciliationId !== undefined &&
        retainedInput.reconciliationId !== requestedInput.reconciliationId) {
      throw new Error("durable delivery reconciliation id changed on resume");
    }
    const output = decodeDurable<unknown>(data.observation);
    if (!isDeliveryReconciliation(output) ||
        (output.status !== "complete" && output.status !== "failed") ||
        !this.#deliveryReconciliationBindsInput(output, retainedInput) ||
        !this.#deliveryReconciliationTimeIsValid(output, Number.MAX_SAFE_INTEGER)) {
      throw new Error("durable delivery reconciliation outcome is invalid or rebound");
    }
    this.#assertDeliveryObservationProvenance(
      record,
      data.deliveryStateAtObservation,
      data.deliveryCheckpointHash,
    );
    return {
      key: checkpoint.key,
      stage: checkpoint.stage,
      data,
      deliveryStateAtObservation: data.deliveryStateAtObservation as
        "missing" | "intent" | "outcome",
      input: clone(retainedInput),
      output: clone(output),
    };
  }

  #readDeliveryCheckpoint(record: SessionRecord): RetainedDeliveryCheckpoint | undefined {
    if (!this.#authority) throw new Error("consumed authority is unavailable");
    const checkpoint = latestCheckpoint(
      record,
      sellerFulfilmentCheckpointKey.delivery(
        this.#authority.binding.deliveryPhaseIndex,
      ),
    );
    if (!checkpoint) return undefined;
    const data = checkpoint.data;
    const hasAuthoritativeAbsence = checkpoint.stage === "outcome" &&
      data?.authoritativeAbsence === true;
    if (!data || !hasExactKeys(data, [
      "fulfilmentId",
      "idempotencyKey",
      "identityHash",
      "inputHash",
      "input",
      ...(checkpoint.stage === "outcome" ? ["outputHash", "output"] : []),
      ...(hasAuthoritativeAbsence ? ["authoritativeAbsence"] : []),
    ]) || data.fulfilmentId !== this.#authority.binding.fulfilmentId ||
        data.idempotencyKey !== `delivery:${this.#authority.binding.fulfilmentId}` ||
        typeof data.input !== "string" || !isHash(data.inputHash) ||
        durableHash(data.input) !== data.inputHash || !isHash(data.identityHash)) {
      throw new Error("durable delivery checkpoint is malformed");
    }
    const input = decodeDurable<unknown>(data.input);
    if (!this.#deliverySubmissionInputBindsAuthority(input) ||
        data.identityHash !== durableHash(encodeDurable({
          fulfilmentId: input.fulfilmentId,
          artifactHash: input.artifactHash,
        }))) {
      throw new Error("durable delivery checkpoint contradicts consumed handoff");
    }
    if (checkpoint.stage === "intent") {
      return { stage: "intent", data, input: clone(input) };
    }
    if (typeof data.output !== "string" || !isHash(data.outputHash) ||
        durableHash(data.output) !== data.outputHash) {
      throw new Error("durable delivery outcome is malformed");
    }
    const output = decodeDurable<unknown>(data.output);
    if (!isDeliverySubmission(output) || output.status === "indeterminate" ||
        (hasAuthoritativeAbsence &&
          (output.status !== "rejected" || output.reason !== DPA_DELIVERY_ABSENCE_REASON))) {
      throw new Error("durable delivery outcome is not definitive");
    }
    return {
      stage: "outcome",
      data,
      input: clone(input),
      output: clone(output),
      ...(hasAuthoritativeAbsence ? { authoritativeAbsence: true as const } : {}),
    };
  }

  #deliveryObservationProvenance(
    checkpoint: RetainedDeliveryCheckpoint | undefined,
  ): { state: "missing" | "intent" | "outcome"; hash: string } {
    if (!checkpoint) {
      return {
        state: "missing",
        hash: durableHash(encodeDurable({ stage: "missing" })),
      };
    }
    if (checkpoint.stage === "intent") {
      return {
        state: "intent",
        hash: durableHash(encodeDurable({
          stage: "intent",
          data: checkpoint.data,
        })),
      };
    }
    const intentData = Object.fromEntries(
      Object.entries(checkpoint.data).filter(([field]) =>
        field !== "outputHash" && field !== "output"
      ),
    );
    return {
      state: "outcome",
      hash: durableHash(encodeDurable({
        stage: "outcome",
        intentData,
        outcomeData: checkpoint.data,
      })),
    };
  }

  #assertDeliveryObservationProvenance(
    record: SessionRecord,
    state: unknown,
    hash: unknown,
  ): void {
    if ((state !== "missing" && state !== "intent" && state !== "outcome") ||
        !isHash(hash)) {
      throw new Error("durable delivery reconciliation provenance is malformed");
    }
    const current = this.#readDeliveryCheckpoint(record);
    if (state === "missing") {
      const expected = this.#deliveryObservationProvenance(undefined);
      if (current !== undefined || hash !== expected.hash) {
        throw new Error("durable reconciliation lost its missing-delivery provenance");
      }
      return;
    }
    if (!current || (state === "outcome" && current.stage !== "outcome")) {
      throw new Error("durable reconciliation lost its retained delivery checkpoint");
    }
    if (state === "intent") {
      const intentData = current.stage === "intent"
        ? current.data
        : Object.fromEntries(Object.entries(current.data).filter(([field]) =>
            field !== "outputHash" && field !== "output"
          ));
      const expectedHash = durableHash(encodeDurable({
        stage: "intent",
        data: intentData,
      }));
      if (hash !== expectedHash) {
        throw new Error("durable reconciliation intent provenance changed");
      }
      return;
    }
    if (hash !== this.#deliveryObservationProvenance(current).hash) {
      throw new Error("durable reconciliation outcome provenance changed");
    }
  }

  /**
   * Saves what became of a submission that was begun, and answers whether that is known. Without an `absenceReason`, a
   * submission that was never made is not saved as settled: the access term is over, and the order stays open.
   */
  async #settleDeliveryIntent(absenceReason?: string): Promise<boolean> {
    if (!this.#authority) return false;
    const checkpoint = this.#readDeliveryCheckpoint(await this.#load());
    if (!checkpoint || checkpoint.stage === "outcome") return true;
    const fence = this.#fence(`delivery:${this.#authority.binding.fulfilmentId}`);
    const callbackInput = Object.assign(clone(checkpoint.input) as object, { fence }) as
      Fenced<DeliverySubmitInput>;
    const before = encodeDurable(callbackInput);
    const reconciled = clone(await this.#withHeartbeat(() =>
      this.#durability.reconcileDeliverySubmission(callbackInput)
    ));
    if (encodeDurable(callbackInput) !== before) {
      throw new Error("delivery reconciliation mutated the retained DPA input");
    }
    let outcome: SellerDeliverySubmission;
    if (isAuthoritativeAbsence(reconciled)) {
      if (absenceReason === undefined) {
        this.#stopOutsideTerm(false);
        return false;
      }
      outcome = {
        status: "rejected",
        reason: absenceReason,
      };
    } else if (isDeliverySubmission(reconciled)) {
      if (reconciled.status === "indeterminate") return false;
      outcome = reconciled;
    } else {
      throw new Error("delivery reconciliation returned a malformed DPA fence result");
    }
    const encodedOutput = encodeDurable(outcome);
    await this.#appendOutcome(
      sellerFulfilmentCheckpointKey.delivery(
        this.#authority.binding.deliveryPhaseIndex,
      ),
      checkpoint.data,
      {
        ...checkpoint.data,
        outputHash: durableHash(encodedOutput),
        output: encodedOutput,
        ...(isAuthoritativeAbsence(reconciled)
          ? { authoritativeAbsence: true }
          : {}),
      },
    );
    return true;
  }

  async #dpaPayloadHistoryReady(deliveryStarted: boolean): Promise<boolean> {
    if (!this.#authority) return false;
    if (this.#authority.handoff.phase !== "deliver-attested-payload" ||
        this.#authority.handoff.candidate.status !== "prepared" ||
        !isRecord(this.#authority.handoff.candidate.delivery.artifact) ||
        !isAttestationRef(
          this.#authority.handoff.candidate.delivery.artifact.attestationRef,
        )) {
      throw new Error("DPA terminal failure lacks an attested-payload authority");
    }
    let record = await this.#load();
    const publication = this.#readPayloadPublicationCheckpoint(record);
    if (publication?.stage === "intent") return false;
    const readbackCheckpoint = latestCheckpoint(
      record,
      sellerFulfilmentCheckpointKey.payloadReadback(
        this.#authority.binding.deliveryPhaseIndex,
      ),
    );

    if (!deliveryStarted && !readbackCheckpoint &&
        (!publication || publication.authoritativeAbsence ||
          publication.output?.status === "rejected")) {
      // No delivery was attempted. A definitive publication acknowledgement
      // (including rejection/authoritative absence), or no publication at all,
      // closes every irreversible payload effect without requiring a new read.
      return true;
    }
    if (deliveryStarted && publication?.authoritativeAbsence) {
      throw new Error("delivery started after an authoritatively absent payload publication");
    }

    const ref = clone(
      this.#authority.handoff.candidate.delivery.artifact.attestationRef,
    );
    const resolved = await this.payloadReadback(ref);
    if (!isRecord(resolved) || resolved.status === "indeterminate") return false;
    record = await this.#load();
    const retainedPublication = this.#readPayloadPublicationCheckpoint(record);
    const readback = this.#readTerminalPayloadReadback(
      record,
      retainedPublication,
      deliveryStarted,
    );
    return readback !== undefined;
  }

  async #dpaTerminalReadiness(
    input: DeliveryReconciliationInput,
  ): Promise<"ready" | "pending"> {
    if (!this.#authority || !this.#deliveryReconciliationInputBindsAuthority(input)) {
      throw new Error("DPA reconciliation input contradicts consumed authority");
    }
    if (!await this.#settlePayloadIntentForDpa()) return "pending";
    const preexistingReconciliation = this.#readDeliveryReconciliationCheckpoint(
      await this.#load(),
      input,
    );
    if (preexistingReconciliation) {
      // Its intent already contains the complete terminal observation. Let it
      // derive/promote any delivery intent before consulting the lower-level
      // submission reconciler, whose absence result could otherwise conflict
      // with the stronger retained terminal fact.
      await this.#reconcileDeliveryEffect(input);
    } else if (!await this.#settleDeliveryIntent(DPA_DELIVERY_ABSENCE_REASON)) {
      return "pending";
    }
    let record = await this.#load();
    const delivery = this.#readDeliveryCheckpoint(record);
    if (delivery?.stage === "intent") return "pending";
    if (!delivery && !preexistingReconciliation) {
      // The DPA fact can only be recorded after `runFulfilmentCore`'s opening reconciliation
      // returned absent. With no durable delivery WAL, this generation never
      // started an effect; polling again could invent a later contradictory
      // observation instead of closing the already-observed pre-delivery fact.
      return await this.#dpaPayloadHistoryReady(false) ? "ready" : "pending";
    }
    if (delivery?.authoritativeAbsence) {
      if (this.#readDeliveryReconciliationCheckpoint(record, input) ||
          this.#readTerminalDeliveryReadback(record)) {
        throw new Error("authoritatively absent delivery has contradictory terminal history");
      }
      return await this.#dpaPayloadHistoryReady(false) ? "ready" : "pending";
    }

    const acceptedId = delivery?.output?.status === "accepted"
      ? delivery.output.reconciliationId
      : undefined;
    if (input.reconciliationId !== undefined && acceptedId !== undefined &&
        input.reconciliationId !== acceptedId) {
      throw new Error("DPA reconciliation id contradicts the retained delivery");
    }
    const authoritativeInput: DeliveryReconciliationInput = {
      fulfilmentId: this.#authority.binding.fulfilmentId,
      jobId: this.#authority.handoff.jobId,
      phaseIndex: this.#authority.binding.deliveryPhaseIndex,
      phase: this.#authority.handoff.phase,
      ...(acceptedId ? { reconciliationId: acceptedId } : {}),
    };
    const reconciled = await this.#reconcileDeliveryEffect(authoritativeInput);
    if (reconciled.status === "pending" || reconciled.status === "indeterminate") {
      return "pending";
    }
    if (reconciled.status === "absent") {
      if (delivery?.output?.status === "accepted") return "pending";
      if (this.#readTerminalDeliveryReadback(await this.#load())) {
        throw new Error("absent delivery reconciliation has a contradictory readback");
      }
      return await this.#dpaPayloadHistoryReady(delivery !== undefined)
        ? "ready"
        : "pending";
    }
    if (reconciled.status === "failed") {
      if (this.#readTerminalDeliveryReadback(await this.#load())) {
        throw new Error("failed delivery reconciliation has a contradictory readback");
      }
      return await this.#dpaPayloadHistoryReady(true) ? "ready" : "pending";
    }

    const readbackInput: Parameters<SellerFulfilmentDeps["resolveDelivery"]>[0] = {
      logicalAddress: this.#authority.handoff.logicalAddress,
      jobId: this.#authority.handoff.jobId,
      phaseIndex: this.#authority.binding.deliveryPhaseIndex,
      phase: this.#authority.handoff.phase,
    };
    const resolved = await this.deliveryReadback(readbackInput);
    if (resolved.status === "indeterminate") return "pending";
    if (!this.#readTerminalDeliveryReadback(await this.#load())) return "pending";
    return await this.#dpaPayloadHistoryReady(true) ? "ready" : "pending";
  }

  #assertDeliveryCheckpointMatchesReconciliation(
    checkpoint: RetainedDeliveryCheckpoint | undefined,
    reconciliation: Extract<
      SellerDeliveryReconciliation,
      { status: "complete" | "failed" }
    >,
    deliveryStateAtObservation?: "missing" | "intent" | "outcome",
  ): void {
    if (!checkpoint || checkpoint.stage !== "outcome") {
      if (deliveryStateAtObservation === "intent") {
        throw new Error("durable reconciliation did not promote its delivery intent");
      }
      return;
    }
    const submission = checkpoint.output!;
    if (deliveryStateAtObservation === "intent" &&
        (reconciliation.status === "complete"
          ? submission.status !== "accepted" ||
            submission.reconciliationId !== reconciliation.reconciliationId
          : submission.status !== "rejected" ||
            submission.reason !== reconciliation.reason)) {
      throw new Error("durable delivery intent has a non-derived terminal outcome");
    }
    if ((reconciliation.status === "complete" &&
        submission.status === "accepted" &&
        submission.reconciliationId !== reconciliation.reconciliationId) ||
        (reconciliation.status === "failed" && submission.status === "accepted" &&
          reconciliation.reconciliationId !== undefined &&
          submission.reconciliationId !== reconciliation.reconciliationId)) {
      throw new Error("durable delivery outcome contradicts terminal reconciliation");
    }
  }

  async #closeAmbiguousDeliveryIntent(
    reconciliation: Extract<
      SellerDeliveryReconciliation,
      { status: "complete" | "failed" }
    >,
    deliveryStateAtObservation?: "missing" | "intent" | "outcome",
  ): Promise<void> {
    if (!this.#authority) throw new Error("consumed authority is unavailable");
    const key = sellerFulfilmentCheckpointKey.delivery(
      this.#authority.binding.deliveryPhaseIndex,
    );
    const checkpoint = this.#readDeliveryCheckpoint(await this.#load());
    if (!checkpoint) return;
    if (checkpoint.stage === "outcome") {
      this.#assertDeliveryCheckpointMatchesReconciliation(
        checkpoint,
        reconciliation,
        deliveryStateAtObservation,
      );
      return;
    }
    const submission: SellerDeliverySubmission = reconciliation.status === "complete"
      ? { status: "accepted", reconciliationId: reconciliation.reconciliationId }
      : { status: "rejected", reason: reconciliation.reason };
    const encodedOutput = encodeDurable(submission);
    await this.#appendOutcome(key, checkpoint.data, {
      ...checkpoint.data,
      outputHash: durableHash(encodedOutput),
      output: encodedOutput,
    });
  }

  async reconcileDelivery(
    input: DeliveryReconciliationInput,
  ): Promise<SellerDeliveryReconciliation> {
    if (this.#authority) {
      const failure = this.#readDpaTerminalFailure(await this.#load());
      if (failure) {
        const readiness = await this.#dpaTerminalReadiness(input);
        if (readiness !== "ready") {
          return {
            status: "pending",
            reason: "durable DPA terminalization awaits authoritative effect reconciliation",
            ...(input.reconciliationId
              ? { reconciliationId: input.reconciliationId }
              : {}),
          };
        }
        if (failure.stage === "intent") {
          // The intent contains the complete authority-bound terminal fact and
          // is written only after an authenticated DPA contradiction. Promote
          // it generation-fencedly before consulting any now-unavailable
          // external reconciler.
          await this.#appendOutcome(
            sellerFulfilmentCheckpointKey.dpaTerminalFailure(
              this.#authority.binding.deliveryPhaseIndex,
            ),
            failure.data,
            failure.data,
            {
              phase: phase(
                "delivery-recovery",
                this.#authority.binding.deliveryPhaseIndex,
              ),
            },
          );
        }
        return {
          status: "failed",
          reason: failure.data.reason,
          observedAt: failure.data.observedAt,
          reconciliationId: `dpa:${this.#authority.binding.fulfilmentId}`,
        };
      }
    }
    return this.#reconcileDeliveryEffect(input);
  }

  /**
   * Turns the proof that nothing was sent into the order's fixed failure once the kept entitlement is over.
   * The caller saves it before anything is signed, so a later answer of the reconciler can't replace it.
   * A submission that was begun and has no outcome leaves the order open.
   */
  async #endedUnsent(
    absent: Extract<SellerDeliveryReconciliation, { status: "absent" }>,
    recordNow?: (now: number) => void,
  ): Promise<SellerDeliveryReconciliation> {
    const { candidate } = this.#authority!.handoff;
    const endsAt = candidate.status === "prepared"
      ? accessTermEnd(candidate.delivery.artifact)
      : undefined;
    if (endsAt === undefined) return absent;
    const now = this.applicationNow();
    if (!isSafeUint(now)) throw new Error("clock must return non-negative unix milliseconds");
    if (now < endsAt) return absent;
    recordNow?.(now);
    if (!await this.#settleDeliveryIntent() ||
        this.#readDeliveryCheckpoint(await this.#load())?.output?.status === "accepted") {
      return {
        status: "indeterminate",
        reason: "the access term ended while a submission is not proven unsent",
      };
    }
    return { status: "failed", reason: ACCESS_TERM_UNSENT, observedAt: endsAt };
  }

  async #reconcileDeliveryEffect(
    input: DeliveryReconciliationInput,
  ): Promise<SellerDeliveryReconciliation> {
    if (!this.#authority) {
      const callbackInput = clone(input);
      const before = encodeDurable(callbackInput);
      let result = clone(await this.#deps.reconcileDelivery(callbackInput));
      if (encodeDurable(callbackInput) !== before) {
        throw new Error("delivery reconciler mutated its exact input");
      }
      if (!isDeliveryReconciliation(result)) {
        throw new TypeError("delivery reconciler returned a malformed result");
      }
      if (result.status === "failed") {
        result = { ...result, reason: nonDpaTerminalReason(result.reason) };
      }
      return result;
    }
    if (!this.#deliveryReconciliationInputBindsAuthority(input)) {
      return {
        status: "indeterminate",
        reason: "delivery reconciliation input contradicts consumed handoff",
      };
    }

    this.#unsavedDeliveryRead = undefined;
    const retained = this.#readDeliveryReconciliationCheckpoint(
      await this.#load(),
      input,
    );
    if (retained) {
      if (retained.stage === "intent") {
        await this.#appendOutcome(retained.key, retained.data, retained.data);
      }
      await this.#closeAmbiguousDeliveryIntent(
        retained.output,
        retained.deliveryStateAtObservation,
      );
      return clone(retained.output);
    }

    const callbackInput = clone(input);
    const before = encodeDurable(callbackInput);
    let result = clone(await this.#deps.reconcileDelivery(callbackInput));
    if (encodeDurable(callbackInput) !== before) {
      throw new Error("delivery reconciler mutated its exact input");
    }
    if (!isDeliveryReconciliation(result)) {
      throw new TypeError("delivery reconciler returned a malformed result");
    }
    if (result.status === "failed") {
      result = { ...result, reason: nonDpaTerminalReason(result.reason) };
    }
    let endedAt: number | undefined;
    if (phaseOneWire && result.status === "absent") result = await this.#endedUnsent(result, (now) => { endedAt = now; });
    if (result.status !== "complete" && result.status !== "failed") return result;
    if (!this.#deliveryReconciliationBindsInput(result, callbackInput)) {
      throw new Error("delivery reconciliation changed its reconciliation identity");
    }

    // The generic `runFulfilmentCore` validates the same terminal observation after this
    // callback returns. Commit only a delivery whose block is not before the
    // commitment's and the payment's block. Without a block, commit only
    // observations that are already within a stronger lower bound: the exact
    // candidate was validated after the finalized agreement, payment
    // observation and SessionRecord timestamp. A transient early/future answer
    // therefore remains retryable and cannot poison this read-only recovery
    // checkpoint.
    let checkedAt: number;
    try {
      checkedAt = endedAt ?? this.applicationNow();
    } catch {
      return phaseOneWire && result.status === "failed"
        ? { status: "indeterminate", reason: "delivery reconciliation clock failed" }
        : result;
    }
    if (!isSafeUint(checkedAt) || !this.#deliveryReconciliationTimeIsValid(
      result,
      checkedAt,
    )) {
      return phaseOneWire && result.status === "failed"
        ? { status: "indeterminate", reason: "delivery reconciliation time is outside the current clock bounds" }
        : result;
    }
    if (result.status === "complete" && result.blockNumber !== undefined) {
      // A read that names its block is saved by `deliveryReadback`, together with the second read that agrees.
      this.#unsavedDeliveryRead = { input: callbackInput, output: result };
      return result;
    }
    return this.#saveDeliveryRead(callbackInput, result);
  }

  async #saveDeliveryRead(
    input: DeliveryReconciliationInput,
    result: Extract<SellerDeliveryReconciliation, { status: "complete" | "failed" }>,
  ): Promise<SellerDeliveryReconciliation> {
    if (!this.#authority) throw new Error("consumed authority is unavailable");
    const key = sellerFulfilmentCheckpointKey.deliveryReconciliation(
      this.#authority.binding.deliveryPhaseIndex,
    );
    const callbackInput = clone(input);
    // Reject a contradictory accepted id before retaining the observation.
    // A rejected acknowledgement is intentionally not contradictory:
    // `runFulfilmentCore` permits an authoritative complete/failed reconciliation to supersede it.
    const deliveryAtObservation = this.#readDeliveryCheckpoint(await this.#load());
    this.#assertDeliveryCheckpointMatchesReconciliation(
      deliveryAtObservation,
      result,
    );
    const deliveryProvenance = this.#deliveryObservationProvenance(
      deliveryAtObservation,
    );

    const encodedInput = encodeDurable(callbackInput);
    const encodedObservation = encodeDurable(result);
    const identity = this.#deliveryReconciliationIdentity(callbackInput);
    const intentData = {
      fulfilmentId: this.#authority.binding.fulfilmentId,
      inputHash: durableHash(encodedInput),
      identityHash: durableHash(encodeDurable(identity)),
      input: encodedInput,
      deliveryStateAtObservation: deliveryProvenance.state,
      deliveryCheckpointHash: deliveryProvenance.hash,
      observationHash: durableHash(encodedObservation),
      observation: encodedObservation,
    };
    const claimed = await this.#claim(
      key,
      intentData,
      phase("delivery-recovery", this.#authority.binding.deliveryPhaseIndex),
      true,
    );
    if (!exact(claimed.data, intentData)) {
      throw new Error("durable delivery reconciliation claim changed its exact observation");
    }
    if (claimed.state !== "fresh") {
      const replay = this.#readDeliveryReconciliationCheckpoint(
        claimed.record,
        input,
      );
      if (!replay) {
        throw new Error("durable delivery reconciliation checkpoint disappeared");
      }
      if (replay.stage === "intent") {
        await this.#appendOutcome(key, replay.data, replay.data);
      }
      await this.#closeAmbiguousDeliveryIntent(
        replay.output,
        replay.deliveryStateAtObservation,
      );
      return clone(replay.output);
    }
    await this.#appendOutcome(key, claimed.data, claimed.data);
    await this.#closeAmbiguousDeliveryIntent(result, deliveryProvenance.state);
    return result;
  }

  /**
   * The saved first read is not what the second read names. Reads the first one again and, when that agrees, saves it in
   * place of the old one for the next run. The write names the exact revision in which no evidence was saved, so a run
   * that saves signed evidence in between wins and nothing is replaced.
   */
  async #correctSavedDeliveryRead(
    retained: SavedDeliveryRead,
    receipt: unknown,
  ): Promise<void> {
    if (!this.#authority || !this.#leaseToken) throw new Error("durable lease is unavailable");
    const phaseIndex = this.#authority.binding.deliveryPhaseIndex;
    const key = sellerFulfilmentCheckpointKey.deliveryReconciliationCorrected(phaseIndex);
    const fresh = clone(await this.#deps.reconcileDelivery(clone(retained.input)));
    if (!isDeliveryReconciliation(fresh) || fresh.status !== "complete" ||
        retained.output.status !== "complete" || fresh.blockNumber === undefined ||
        fresh.reconciliationId !== retained.output.reconciliationId ||
        !deliveryReadsAgree(fresh, receipt) ||
        !this.#deliveryReconciliationTimeIsValid(fresh, Number.MAX_SAFE_INTEGER)) return;
    const record = await this.#load();
    if (latestCheckpoint(record, key) ||
        latestCheckpoint(record, sellerFulfilmentCheckpointKey.evidencePublication(phaseIndex))) return;
    const observation = encodeDurable(fresh);
    const data = { ...retained.data, observation, observationHash: durableHash(observation) };
    const written = await this.#durability.store.transition({
      jobId: this.#authority.handoff.jobId,
      expectedRevision: record.revision,
      leaseToken: this.#leaseToken,
      checkpoint: {
        key,
        stage: "intent",
        data: { ...data, intentGeneration: this.#leaseToken.generation },
      },
      now: this.#now(),
    });
    if (written.ok) await this.#appendOutcome(key, data, data);
  }

  async notePayloadVerification<I>(
    label: string,
    input: I,
    operation: () => Promise<unknown> | unknown,
  ): Promise<unknown> {
    let inputBefore: string | undefined;
    try {
      inputBefore = encodeDurable(input);
    } catch {
      // `runFulfilmentCore` owns malformed verifier-input classification. Never turn an input
      // we cannot snapshot exactly into a durable terminal contradiction.
    }
    const output = clone(await operation());
    let inputUnchanged = false;
    try {
      inputUnchanged = inputBefore !== undefined && encodeDurable(input) === inputBefore;
    } catch {
      inputUnchanged = false;
    }
    if (inputUnchanged && isVerificationResult(output) &&
        output.disposition === "invalid") {
      if (!this.hasAuthority()) return nonDpaVerificationResult(output);
      await this.persistDpaFailure(`${label}: ${output.reason}`);
      // Do not let `runFulfilmentCore` publish differently worded/timestamped failure evidence
      // in this pass. The outer durable runner immediately re-enters through
      // the retained DPA reconciliation fact.
      return {
        disposition: "indeterminate",
        reason: "durable DPA terminal fact recorded; exact replay required",
      };
    }
    return output;
  }

  async finalise(result: TerminalFulfilmentResult): Promise<SellerFulfilmentResult> {
    if (!this.#authority) return clone(result);
    this.#assertTerminalResult(result);
    await this.#authenticateTerminalResult(result);
    // A final receipt is irreversible. Validate the exact retained handoff,
    // evidence publication and authenticated readback before invoking or
    // replaying that effect, including the crash window where its outcome was
    // committed but the terminal result checkpoint was not.
    this.#assertTerminalEvidenceSpine(await this.#load(), result);
    await this.#ensureReceipt({
      kind: "delivery",
      ref: result.evidenceRef.anchor.locator,
      phaseIndex: this.#authority.binding.deliveryPhaseIndex,
    });
    const encodedResult = encodeDurable(result);
    const resultHash = durableHash(encodedResult);
    const finalInput: SellerFinalSessionReceiptInput = {
      fulfilmentId: this.#authority.binding.fulfilmentId,
      authorizationBinding: clone(this.#authority.binding),
      resultHash,
      result: clone(result),
    };
    const finalOutput = await this.#walEffect<
      SellerFinalSessionReceiptInput,
      SellerFinalSessionReceiptResult
    >({
      key: sellerFulfilmentCheckpointKey.finalReceipt(
        this.#authority.binding.deliveryPhaseIndex,
      ),
      stage: phase("evidence-pending", this.#authority.binding.deliveryPhaseIndex),
      idempotencyKey: `final:${this.#authority.binding.fulfilmentId}`,
      input: finalInput,
      identity: {
        fulfilmentId: finalInput.fulfilmentId,
        authorizationBinding: finalInput.authorizationBinding,
        resultHash,
      },
      invoke: (fenced) => this.#durability.publishFinalSessionReceipt(fenced),
      reconcile: (fenced) => this.#durability.reconcileFinalSessionReceipt(fenced),
      validate: isFinalSessionReceiptResult,
      indeterminate: (output) => output.status !== "recorded",
      onError: (error): SellerFinalSessionReceiptResult => ({
        status: "indeterminate",
        reason: String(error),
      }),
    });
    if (finalOutput.status !== "recorded") {
      await this.release();
      return {
        decision: "indeterminate",
        code: "durable-final-session-receipt-pending",
        reasons: [finalOutput.reason],
        fulfilmentId: this.#authority.binding.fulfilmentId,
        safeToRetryDelivery: false,
        recovery: { action: "reconcile-delivery" },
        evidence: clone(result.evidence),
        evidenceHash: result.evidenceHash,
        consumedPaymentAuthorization: clone(result.consumedPaymentAuthorization),
      };
    }
    const finalOutputEncoded = encodeDurable(finalOutput);
    const finalReceiptEncoded = encodeDurable(finalOutput.receipt);
    const resultKey = sellerFulfilmentCheckpointKey.result(
      this.#authority.binding.deliveryPhaseIndex,
    );
    const resultData = {
      fulfilmentId: this.#authority.binding.fulfilmentId,
      authorizationHash: this.#authority.binding.authorizationHash,
      handoffBindingHash: this.#authority.binding.handoffBindingHash,
      resultHash,
      result: encodedResult,
      finalOutputHash: durableHash(finalOutputEncoded),
      finalReceiptHash: durableHash(finalReceiptEncoded),
    };
    const claimed = await this.#claim(
      resultKey,
      resultData,
      phase("evidence-pending", this.#authority.binding.deliveryPhaseIndex),
    );
    if (!exact(claimed.data, resultData)) {
      throw new Error("durable terminal result intent contradicts the exact final result");
    }
    const terminalPhase = result.decision === "completed"
      ? phase("delivery-completed", this.#authority.binding.deliveryPhaseIndex)
      : phase("delivery-failed", this.#authority.binding.deliveryPhaseIndex);
    await this.#appendOutcome(resultKey, claimed.data, resultData, {
      phase: terminalPhase,
      release: true,
      receiptRef: durableHash(finalReceiptEncoded),
    });
    this.#leaseToken = undefined;
    this.#terminalReplay = clone(result);
    return clone(result);
  }

  async release(): Promise<void> {
    if (!this.#authority || !this.#leaseToken) return;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const record = await this.#load();
      const released = await this.#durability.store.transition({
        jobId: this.#authority.handoff.jobId,
        expectedRevision: record.revision,
        leaseToken: this.#leaseToken,
        lease: null,
        now: this.#now(),
      });
      if (released.ok) {
        this.#leaseToken = undefined;
        return;
      }
      if (released.reason !== "revision-mismatch") return;
    }
  }
}

/**
 * Authenticate an already-completed fulfilment directly from its durable v2
 * record. This boundary is read-only and grants no store or effect capability.
 */
export async function verifyDurableSellerTerminalResult(
  input: VerifyDurableSellerTerminalResultInput,
): Promise<VerifiedDurableSellerTerminalResult> {
  const fields = [
    "record",
    "suppliedResult",
    "expectedDeliveryWriter",
    "verifyEvidenceSignature",
    "verifyAuditSourceCommitmentSignature",
    "verifyAnchorReceipt",
  ] as const;
  const descriptors = exactEnumerableDataDescriptors(input, fields);
  if (!descriptors) {
    throw new TypeError(
      "durable terminal verification input requires an exact data-property record",
    );
  }
  const recordInput = descriptors.record!.value as unknown;
  const suppliedResultInput = descriptors.suppliedResult!.value as unknown;
  const writerInput = descriptors.expectedDeliveryWriter!.value as unknown;
  const verifyEvidenceSource = descriptors.verifyEvidenceSignature!.value as unknown;
  const verifyAuditSource =
    descriptors.verifyAuditSourceCommitmentSignature!.value as unknown;
  const verifyReceiptSource = descriptors.verifyAnchorReceipt!.value as unknown;
  if (typeof verifyEvidenceSource !== "function" ||
      typeof verifyAuditSource !== "function" ||
      typeof verifyReceiptSource !== "function") {
    throw new TypeError("durable terminal verification callbacks must be callable");
  }
  const writerDescriptors = exactEnumerableDataDescriptors(
    writerInput,
    ["role", "primaryClaim"],
  );
  if (!writerDescriptors) {
    throw new TypeError("expected delivery writer is malformed");
  }
  const role = writerDescriptors.role;
  const primaryClaim = writerDescriptors.primaryClaim;
  if (!role || !("value" in role) || role.value !== "seller" ||
      !primaryClaim || !("value" in primaryClaim) ||
      !isNonEmpty(primaryClaim.value)) {
    throw new TypeError("expected delivery writer requires seller data properties");
  }
  const expectedDeliveryWriter = {
    role: "seller" as const,
    primaryClaim: primaryClaim.value as string,
  };
  const violation = sessionRecordShapeViolation(recordInput);
  if (violation) throw new Error(`durable session is corrupt: ${violation}`);
  const record = clone(recordInput) as SessionRecord;
  const suppliedResult = clone(suppliedResultInput) as Extract<
    SellerFulfilmentResult,
    { decision: "completed" }
  >;
  const snapshotViolation = sessionRecordShapeViolation(record);
  if (snapshotViolation) {
    throw new Error(`durable session snapshot is corrupt: ${snapshotViolation}`);
  }
  const verification: DurableSellerTerminalVerification = {
    verifyEvidenceSignature: bindCaptured(verifyEvidenceSource, input) as
      SellerFulfilmentDeps["verifyEvidenceSignature"],
    verifyAuditSourceCommitmentSignature: bindCaptured(verifyAuditSource, input) as
      SellerFulfilmentDeps["verifyAuditSourceCommitmentSignature"],
    verifyAnchorReceipt: bindCaptured(verifyReceiptSource, input) as
      SellerFulfilmentDeps["verifyAnchorReceipt"],
  };
  const authority = deriveCompletedAuthorityFromRecord(record, suppliedResult);
  return DurableCoordinator.verifyCompletedRecord(
    record,
    suppliedResult,
    authority,
    expectedDeliveryWriter,
    verification,
  );
}

function onlyCompletedResultInRecord(
  record: SessionRecord,
): Extract<SellerFulfilmentResult, { decision: "completed" }> {
  const keys = new Set<string>();
  for (const checkpoint of record.checkpoints) {
    if (/^seller:result:(0|[1-9][0-9]*)$/.test(checkpoint.key)) {
      keys.add(checkpoint.key);
    }
  }
  if (keys.size !== 1) {
    throw new Error(
      "focused audit projection requires exactly one durable seller terminal delivery",
    );
  }
  const key = [...keys][0]!;
  const checkpoint = latestCheckpoint(record, key);
  const encoded = checkpoint?.data?.result;
  if (checkpoint?.stage !== "outcome" || typeof encoded !== "string") {
    throw new Error("durable seller terminal delivery is incomplete");
  }
  const result = decodeDurable<unknown>(encoded);
  if (!isRecord(result) || result.decision !== "completed") {
    throw new Error("focused audit projection requires a completed seller delivery");
  }
  return result as Extract<SellerFulfilmentResult, { decision: "completed" }>;
}

function assertFocusedProjectionClosure(
  record: SessionRecord,
  terminal: VerifiedDurableSellerTerminalResult,
): void {
  const phaseIndex = terminal.binding.deliveryPhaseIndex;
  if (record.lease !== undefined || record.leaseGeneration === 0) {
    throw new Error(
      "focused audit projection requires a quiescent generation-fenced terminal record",
    );
  }
  if (record.phase !== phase("delivery-completed", phaseIndex)) {
    throw new Error(
      "focused audit projection requires the exact authenticated delivery-completed phase",
    );
  }
  if (record.paymentAuthorizations.length !== 1 ||
      !exact(record.paymentAuthorizations[0], terminal.binding)) {
    throw new Error(
      "focused audit projection requires exactly one matching payment authorization",
    );
  }

  const expectedKeys = new Set<string>([
    sellerFulfilmentCheckpointKey.handoff(phaseIndex),
    sellerFulfilmentCheckpointKey.delivery(phaseIndex),
    sellerFulfilmentCheckpointKey.deliveryReconciliation(phaseIndex),
    sellerFulfilmentCheckpointKey.deliveryReadback(phaseIndex),
    sellerFulfilmentCheckpointKey.evidencePublication(phaseIndex),
    sellerFulfilmentCheckpointKey.evidenceReadback(phaseIndex),
    sellerFulfilmentCheckpointKey.finalReceipt(phaseIndex),
    sellerFulfilmentCheckpointKey.result(phaseIndex),
  ]);
  const deliveryReadyKey = sellerFulfilmentCheckpointKey.deliveryReady(phaseIndex);
  const finalisationStartedKey =
    sellerFulfilmentCheckpointKey.deliveryFinalisationStarted(phaseIndex);
  const hasDeferredFinalisation = record.checkpoints.some((checkpoint) =>
    checkpoint.key === deliveryReadyKey || checkpoint.key === finalisationStartedKey);
  if (hasDeferredFinalisation) {
    expectedKeys.add(deliveryReadyKey);
    expectedKeys.add(finalisationStartedKey);
  }
  const correctedKey = sellerFulfilmentCheckpointKey.deliveryReconciliationCorrected(phaseIndex);
  if (record.checkpoints.some((checkpoint) => checkpoint.key === correctedKey)) {
    expectedKeys.add(correctedKey);
  }
  if (terminal.handoff.phase === "deliver-attested-payload") {
    expectedKeys.add(sellerFulfilmentCheckpointKey.payloadPublication(phaseIndex));
    expectedKeys.add(sellerFulfilmentCheckpointKey.payloadReadback(phaseIndex));
  }
  const firstSellerCheckpoint = record.checkpoints.findIndex((checkpoint) =>
    checkpoint.key.startsWith("seller:"));
  if (firstSellerCheckpoint < 0 || record.checkpoints.some((checkpoint, index) =>
    index >= firstSellerCheckpoint && !checkpoint.key.startsWith("seller:"))) {
    throw new Error(
      "focused audit projection rejects interleaved or post-delivery non-seller checkpoints",
    );
  }
  const actualKeys = new Set(record.checkpoints
    .filter((checkpoint) => checkpoint.key.startsWith("seller:"))
    .map((checkpoint) => checkpoint.key));
  if (actualKeys.size !== expectedKeys.size ||
      [...actualKeys].some((key) => !expectedKeys.has(key)) ||
      [...expectedKeys].some((key) => !actualKeys.has(key))) {
    throw new Error(
      "focused audit projection rejects partial, unknown, failed, or cross-phase seller checkpoints",
    );
  }
  for (const key of expectedKeys) {
    const history = record.checkpoints.filter((checkpoint) => checkpoint.key === key);
    if (history.length !== 2 || history[0]?.stage !== "intent" ||
        history[1]?.stage !== "outcome") {
      throw new Error(`focused audit projection requires a complete ${key} WAL pair`);
    }
    sellerWalLineage(record, history[0]!);
    const outcomeLineage = sellerWalLineage(record, history[1]!);
    // latestCheckpoint also proves that the outcome retained the exact intent
    // fields and only added its operation-specific terminal fields.
    latestCheckpoint(record, key);
    if (key === sellerFulfilmentCheckpointKey.result(phaseIndex) &&
        outcomeLineage?.outcomeGeneration !== record.leaseGeneration) {
      throw new Error(
        "focused audit projection terminal result was not closed by the final lease generation",
      );
    }
  }

  if (hasDeferredFinalisation) {
    const evidenceKey = sellerFulfilmentCheckpointKey.evidencePublication(phaseIndex);
    const deferredLifecycle = record.checkpoints.filter((checkpoint) =>
      checkpoint.key === evidenceKey || checkpoint.key === deliveryReadyKey ||
        checkpoint.key === finalisationStartedKey);
    const expectedLifecycle = [
      [evidenceKey, "intent"],
      [deliveryReadyKey, "intent"],
      [deliveryReadyKey, "outcome"],
      [finalisationStartedKey, "intent"],
      [finalisationStartedKey, "outcome"],
      [evidenceKey, "outcome"],
    ] as const;
    if (deferredLifecycle.length !== expectedLifecycle.length ||
        deferredLifecycle.some((checkpoint, index) =>
          checkpoint.key !== expectedLifecycle[index]![0] ||
          checkpoint.stage !== expectedLifecycle[index]![1])) {
      throw new Error(
        "focused audit projection rejects a partial or reordered delivery-ready lifecycle",
      );
    }
    const expectedData = {
      fulfilmentId: terminal.binding.fulfilmentId,
      handoffBindingHash: terminal.binding.handoffBindingHash,
      evidenceHash: terminal.result.evidenceRef.contentHash,
    };
    for (const checkpoint of deferredLifecycle.filter((candidate) =>
      candidate.key !== evidenceKey)) {
      if (!checkpoint.data || !hasExactKeys(checkpoint.data, [
        "fulfilmentId",
        "handoffBindingHash",
        "evidenceHash",
        "intentGeneration",
        ...(checkpoint.stage === "outcome" ? ["outcomeGeneration"] : []),
      ]) || checkpoint.data.fulfilmentId !== expectedData.fulfilmentId ||
          checkpoint.data.handoffBindingHash !== expectedData.handoffBindingHash ||
          checkpoint.data.evidenceHash !== expectedData.evidenceHash) {
        throw new Error(
          "focused audit projection rejects a rebound delivery-ready lifecycle",
        );
      }
    }
  }

  const checkpointGroups: string[][] = [
    [sellerFulfilmentCheckpointKey.handoff(phaseIndex)],
    ...(terminal.handoff.phase === "deliver-attested-payload"
      ? [[
          sellerFulfilmentCheckpointKey.payloadPublication(phaseIndex),
          sellerFulfilmentCheckpointKey.payloadReadback(phaseIndex),
        ]]
      : []),
    [
      sellerFulfilmentCheckpointKey.delivery(phaseIndex),
      sellerFulfilmentCheckpointKey.deliveryReconciliation(phaseIndex),
    ],
    // An earlier version could save an open second read before the first one was corrected.
    [correctedKey, sellerFulfilmentCheckpointKey.deliveryReadback(phaseIndex)],
    hasDeferredFinalisation
      ? [
          sellerFulfilmentCheckpointKey.evidencePublication(phaseIndex),
          deliveryReadyKey,
          finalisationStartedKey,
        ]
      : [sellerFulfilmentCheckpointKey.evidencePublication(phaseIndex)],
    [sellerFulfilmentCheckpointKey.evidenceReadback(phaseIndex)],
    [sellerFulfilmentCheckpointKey.finalReceipt(phaseIndex)],
    [sellerFulfilmentCheckpointKey.result(phaseIndex)],
  ];
  let priorGroupEnd = -1;
  for (const group of checkpointGroups) {
    const positions = record.checkpoints.flatMap((checkpoint, index) =>
      group.includes(checkpoint.key) ? [index] : []);
    const groupStart = Math.min(...positions);
    const groupEnd = Math.max(...positions);
    if (positions.length === 0 || groupStart <= priorGroupEnd) {
      throw new Error(
        "focused audit projection rejects a reordered seller lifecycle WAL",
      );
    }
    priorGroupEnd = groupEnd;
  }
  if (priorGroupEnd !== record.checkpoints.length - 1) {
    throw new Error("focused audit projection terminal result is not the final WAL row");
  }

  const expectedReceipts = new Map<string, string>([
    ["agreement", terminal.handoff.agreementRef],
    [`settlement:${terminal.binding.paymentPhaseIndex}`, terminal.binding.settlementId],
    [
      `delivery:${phaseIndex}`,
      terminal.result.evidenceRef.anchor.locator,
    ],
    [`fulfilment:${phaseIndex}`, terminal.finalReceiptHash],
  ]);
  if (record.receipts.length !== expectedReceipts.size) {
    throw new Error(
      "focused audit projection rejects extra or missing lifecycle receipts",
    );
  }
  const expectedReceiptOrder = [
    "agreement",
    `settlement:${terminal.binding.paymentPhaseIndex}`,
    `delivery:${phaseIndex}`,
    `fulfilment:${phaseIndex}`,
  ];
  let priorRecordedAt: number | undefined;
  for (const receipt of record.receipts) {
    const key = sessionReceiptKey(receipt);
    if (key !== expectedReceiptOrder.shift() || expectedReceipts.get(key) !== receipt.ref ||
        (receipt.recordedAt !== undefined &&
          (!isSafeUint(receipt.recordedAt) || receipt.recordedAt < record.createdAt ||
            receipt.recordedAt > record.updatedAt ||
            (priorRecordedAt !== undefined && receipt.recordedAt < priorRecordedAt)))) {
      throw new Error(
        "focused audit projection rejects a rebound or malformed lifecycle receipt",
      );
    }
    if (receipt.recordedAt !== undefined) priorRecordedAt = receipt.recordedAt;
  }
}

function projectionVerifiedViewsViolation(
  agreement: SellerFulfilmentAgreement,
  listing: SellerFulfilmentListing,
  terminal: VerifiedDurableSellerTerminalResult,
  expectedDeliveryWriter: Readonly<{ role: "seller"; primaryClaim: string }>,
): string | null {
  if (!isRecord(agreement) || !hasExactJcsView(agreement) ||
      !isRecord(listing) || !hasExactJcsView(listing)) {
    return "verified Agreement or Listing is not an exact data-only JCS view";
  }
  const authorization = terminal.result.consumedPaymentAuthorization;
  const handoff = terminal.handoff;
  const candidateHasPayloadRecord = handoff.candidate.status === "prepared" &&
    Object.prototype.hasOwnProperty.call(
      handoff.candidate.delivery,
      "payloadAttestationRecord",
    );
  if (handoff.candidate.status !== "prepared" ||
      !isRecord(handoff.candidate.delivery.artifact) ||
      handoff.candidate.delivery.artifact.kind !== handoff.phase ||
      candidateHasPayloadRecord !== (handoff.phase === "deliver-attested-payload") ||
      handoff.candidate.validatedAt < authorization.commitment.finalizedAt ||
      handoff.candidate.validatedAt < authorization.evidenceInput.observedAt ||
      handoff.candidate.validatedAt < handoff.auditSource.session.lastUpdatedAt ||
      handoff.candidate.validatedAt < handoff.deliveryInvokedAt) {
    return "retained prepared candidate precedes its authenticated causal floor";
  }
  let deliverableSpecHash: string;
  try {
    deliverableSpecHash = sha256Hex(canonicalize(listing.deliverable));
  } catch {
    return "verified Listing deliverable is not canonicalizable";
  }
  if (agreement.artifactKind !== "payee-bound" ||
      agreement.ref !== handoff.agreementRef ||
      agreement.contentHash !== handoff.agreementHash ||
      agreement.contentHash !== authorization.agreementHash ||
      agreement.jobId !== handoff.jobId ||
      !exact(agreement.listingPin, authorization.listingRef) ||
      agreement.commitment.status !== "finalized" ||
      agreement.commitment.ref !== handoff.commitmentRef ||
      agreement.commitment.ref !== authorization.commitment.ref ||
      agreement.commitment.agreementHash !== handoff.agreementHash ||
      agreement.commitment.recordContentHash !== authorization.commitment.contentHash ||
      agreement.commitment.finalizedAt !== authorization.commitment.finalizedAt ||
      agreement.commitment.signer !== authorization.commitment.signer) {
    return "verified Agreement does not bind the exact authorization and finalized commitment";
  }
  if (!exact(listing.pin, authorization.listingRef) ||
      listing.sellerPrimaryClaim !== agreement.seller.primaryClaim ||
      agreement.seller.primaryClaim !== expectedDeliveryWriter.primaryClaim ||
      agreement.deliverableRef.hash !== deliverableSpecHash ||
      handoff.deliverableSpecHash !== deliverableSpecHash ||
      agreement.deliverableRef.deliverableType !== listing.deliverable.kind ||
      agreement.deliverableRef.schemaUrl !==
        (listing.deliverable.kind === "storage-program"
          ? listing.deliverable.schemaUrl
          : undefined) ||
      !exact(listing.pipeline, handoff.auditSource.session.pipeline)) {
    return "verified Listing/Agreement does not bind the exact seller, pipeline, or deliverable";
  }
  const deliverySteps = listing.pipeline.filter((step) => step.kind.startsWith("deliver-"));
  const paymentSteps = listing.pipeline.filter((step) => step.kind.startsWith("pay-"));
  const expectedLogicalAddress = handoff.phase === "deliver-entitlement"
    ? `dacs4:entitlement:${handoff.jobId}:0`
    : `dacs4:deliverable:${handoff.jobId}`;
  if (handoff.deliveryPhaseIndex !== listing.pipeline.length - 1) {
    return "focused audit projection rejects post-delivery suffix phases";
  }
  if (deliverySteps.length !== 1 || paymentSteps.length !== 1 ||
      handoff.logicalAddress !== expectedLogicalAddress ||
      listing.pipeline[handoff.deliveryPhaseIndex]?.kind !== handoff.phase ||
      authorization.phaseIndex >= handoff.deliveryPhaseIndex ||
      listing.pipeline[authorization.phaseIndex]?.kind !== authorization.evidenceInput.phase ||
      listing.pipeline[authorization.phaseIndex]?.parameters?.rail !== authorization.railId) {
    return "verified pipeline is not the focused one-payment, final-delivery profile";
  }
  return sellerFulfilmentAuditSourceViolation(
    handoff.auditSource,
    authorization,
    agreement,
    listing,
    {
      agreementRef: handoff.agreementRef,
      agreementHash: handoff.agreementHash,
      commitmentRef: handoff.commitmentRef,
      deliveryPhaseIndex: handoff.deliveryPhaseIndex,
      paymentPermitId: "durable-audit-projection",
      ...(authorization.payloadVerificationProducerAdmission
        ? {
            payloadVerificationProducerAdmission: clone(
              authorization.payloadVerificationProducerAdmission,
            ),
          }
        : {}),
    },
    handoff.deliveryPhaseIndex,
    handoff.commitmentRef,
  );
}

/**
 * Derive the exact finalizer-ready `audit-pending` session and artifact
 * inventory from one authenticated V2 pre-delivery source plus its terminal
 * durable WAL. Caller-supplied phase rows or artifact arrays are not accepted.
 */
export async function projectDurableSellerAuditPending(
  input: ProjectDurableSellerAuditPendingInput,
): Promise<VerifiedDurableSellerAuditPendingProjection> {
  const fields = [
    "record",
    "verifiedAgreement",
    "verifiedListing",
    "expectedDeliveryWriter",
    "verifyEvidenceSignature",
    "verifyAuditSourceCommitmentSignature",
    "verifyAnchorReceipt",
  ] as const;
  const descriptors = exactEnumerableDataDescriptors(input, fields);
  if (!descriptors) {
    throw new TypeError(
      "durable audit projection input requires an exact data-property record",
    );
  }
  const recordInput = descriptors.record!.value as unknown;
  const agreementInput = descriptors.verifiedAgreement!.value as unknown;
  const listingInput = descriptors.verifiedListing!.value as unknown;
  if (!isRecord(agreementInput) || !hasExactJcsView(agreementInput) ||
      !isRecord(listingInput) || !hasExactJcsView(listingInput)) {
    throw new TypeError(
      "durable audit projection requires exact data-only verified Agreement and Listing views",
    );
  }
  const violation = sessionRecordShapeViolation(recordInput);
  if (violation) throw new Error(`durable session is corrupt: ${violation}`);
  const record = clone(recordInput) as SessionRecord;
  const snapshotViolation = sessionRecordShapeViolation(record);
  if (snapshotViolation) {
    throw new Error(`durable session snapshot is corrupt: ${snapshotViolation}`);
  }
  const suppliedResult = onlyCompletedResultInRecord(record);
  const writerInput = descriptors.expectedDeliveryWriter!.value as unknown;
  const writerDescriptors = exactEnumerableDataDescriptors(
    writerInput,
    ["role", "primaryClaim"],
  );
  const writerRole = writerDescriptors?.role;
  const writerClaim = writerDescriptors?.primaryClaim;
  if (!writerDescriptors || !writerRole || !("value" in writerRole) ||
      writerRole.value !== "seller" || !writerClaim || !("value" in writerClaim) ||
      !isNonEmpty(writerClaim.value)) {
    throw new TypeError("expected delivery writer is malformed");
  }
  const expectedDeliveryWriter = {
    role: "seller" as const,
    primaryClaim: writerClaim.value as string,
  };
  const terminal = await verifyDurableSellerTerminalResult({
    record,
    suppliedResult,
    expectedDeliveryWriter,
    verifyEvidenceSignature: bindCaptured(
      descriptors.verifyEvidenceSignature!.value,
      input,
    ) as SellerFulfilmentDeps["verifyEvidenceSignature"],
    verifyAuditSourceCommitmentSignature: bindCaptured(
      descriptors.verifyAuditSourceCommitmentSignature!.value,
      input,
    ) as SellerFulfilmentDeps["verifyAuditSourceCommitmentSignature"],
    verifyAnchorReceipt: bindCaptured(
      descriptors.verifyAnchorReceipt!.value,
      input,
    ) as SellerFulfilmentDeps["verifyAnchorReceipt"],
  });
  assertFocusedProjectionClosure(record, terminal);
  const verifiedAgreement = clone(agreementInput) as unknown as SellerFulfilmentAgreement;
  const verifiedListing = clone(listingInput) as unknown as SellerFulfilmentListing;
  const sourceViolation = projectionVerifiedViewsViolation(
    verifiedAgreement,
    verifiedListing,
    terminal,
    expectedDeliveryWriter,
  );
  if (sourceViolation) {
    throw new Error(`durable audit source is not projection-authoritative: ${sourceViolation}`);
  }
  const source = clone(terminal.handoff.auditSource);
  if (!isSellerFulfilmentAuditSource(source)) {
    throw new Error("authenticated durable handoff lost its V2 audit source");
  }
  const deliveryIndex = terminal.binding.deliveryPhaseIndex;
  const evidence = terminal.result.evidence;
  const deliveryStep = source.session.pipeline[deliveryIndex];
  if (source.session.phaseResults.length !== deliveryIndex || !deliveryStep ||
      deliveryIndex !== source.session.pipeline.length - 1) {
    throw new Error(
      "focused audit projection rejects missing, repeated, or post-delivery suffix phases",
    );
  }
  if (!deliveryStep.kind.startsWith("deliver-") ||
      deliveryStep.kind !== terminal.result.bundleContribution.phaseSummary.kind ||
      deliveryStep.kind !== evidence.phase || evidence.outcome !== "success" ||
      terminal.handoff.deliveryInvokedAt < source.session.lastUpdatedAt) {
    throw new Error("terminal delivery cannot extend the retained phase history exactly");
  }
  if (source.session.endedAt !== undefined) {
    throw new Error("pre-delivery audit source is already terminal");
  }
  const existingEvidence = source.artifacts.settlementEvidence;
  if (existingEvidence.some((ref) =>
    ref.contentHash === terminal.result.evidenceRef.contentHash)) {
    throw new Error("terminal delivery evidence aliases the retained settlement inventory");
  }
  const contextDelta: Record<string, unknown> = {};
  const { endedAt: _endedAt, ...preDeliverySession } = clone(source.session);
  const session = {
    ...preDeliverySession,
    state: "audit-pending" as const,
    phaseResults: [
      ...clone(source.session.phaseResults),
      {
        index: deliveryIndex,
        step: clone(deliveryStep),
        invokedAt: terminal.handoff.deliveryInvokedAt,
        result: {
          ok: true,
          attestationRef: clone(terminal.result.evidenceRef),
          anchorReceipt: clone(terminal.deliveryAnchorReceipt),
          contextDelta: clone(contextDelta),
        },
        contextDelta,
      },
    ],
    // The delivery's block can carry an earlier time than the seller's check. The session never goes back.
    lastUpdatedAt: Math.max(terminal.handoff.deliveryInvokedAt, evidence.observedAt),
  };
  if (!isSellerFulfilmentSessionRecord(session) ||
      session.state !== "audit-pending" ||
      Object.prototype.hasOwnProperty.call(session, "endedAt") ||
      session.phaseResults.length !== session.pipeline.length) {
    throw new Error("derived audit-pending SessionRecord is malformed");
  }
  const sessionArtifacts: SellerFulfilmentAuditArtifactsV1 = {
    ...clone(source.artifacts),
    settlementEvidence: [
      ...clone(existingEvidence),
      clone(terminal.result.evidenceRef),
    ],
  };
  return {
    terminal: clone(terminal),
    session: clone(session),
    sessionArtifacts: clone(sessionArtifacts),
  };
}
function durableIndeterminate(
  code: string,
  reason: string,
  consumedPaymentAuthorization?: SellerPaymentAuthorization,
): SellerFulfilmentResult {
  return {
    decision: "indeterminate",
    code,
    reasons: [reason],
    safeToRetryDelivery: false,
    ...(consumedPaymentAuthorization
      ? { consumedPaymentAuthorization: clone(consumedPaymentAuthorization) }
      : {}),
  };
}

/** Stable, clone-isolated projection over the durable session state. */
export async function getSellerFulfilmentStatus(
  store: FencedSessionStoreV2,
  jobId: string,
  deliveryPhaseIndex: number,
): Promise<SellerFulfilmentStatusLoad> {
  if (!isSafeUint(deliveryPhaseIndex)) {
    return { status: "corrupt", reason: "delivery phase index must be a safe unsigned integer" };
  }
  const loaded = clone(await store.load(jobId));
  if (loaded.status !== "ok") return loaded;
  const violation = sessionRecordShapeViolation(loaded.record);
  if (violation) return { status: "corrupt", reason: violation };
  const receipts: Record<string, string> = {};
  for (const receipt of loaded.record.receipts) {
    receipts[sessionReceiptKey(receipt)] = receipt.ref;
  }
  return {
    status: "ok",
    jobId: loaded.record.jobId,
    phase: loaded.record.phase,
    revision: loaded.record.revision,
    ...(loaded.record.lease
      ? {
          lease: {
            owner: loaded.record.lease.owner,
            generation: loaded.record.lease.generation,
            expiresAt: loaded.record.lease.expiresAt,
          },
        }
      : {}),
    delivery: checkpointState(
      loaded.record,
      sellerFulfilmentCheckpointKey.delivery(deliveryPhaseIndex),
    ),
    evidence: checkpointState(
      loaded.record,
      sellerFulfilmentCheckpointKey.evidencePublication(deliveryPhaseIndex),
    ),
    receipts,
    updatedAt: loaded.record.updatedAt,
  };
}

/**
 * Stable operational projection for hosts scheduling finalisation work. This
 * reports durable WAL progress; callers use the delivery-ready result itself,
 * not this status projection, as cryptographic proof of the deliverable.
 */
export async function getDeliveryFinalisationStatus(
  store: FencedSessionStoreV2,
  jobId: string,
  deliveryPhaseIndex: number,
): Promise<DeliveryFinalisationStatusLoad> {
  if (!isSafeUint(deliveryPhaseIndex)) {
    return { status: "corrupt", reason: "delivery phase index must be a safe unsigned integer" };
  }
  const loaded = clone(await store.load(jobId));
  if (loaded.status !== "ok") return loaded;
  const violation = sessionRecordShapeViolation(loaded.record);
  if (violation) return { status: "corrupt", reason: violation };
  try {
    const delivery = checkpointState(
      loaded.record,
      sellerFulfilmentCheckpointKey.delivery(deliveryPhaseIndex),
    );
    const deliveryReady = checkpointState(
      loaded.record,
      sellerFulfilmentCheckpointKey.deliveryReady(deliveryPhaseIndex),
    );
    const publicationStarted = checkpointState(
      loaded.record,
      sellerFulfilmentCheckpointKey.deliveryFinalisationStarted(deliveryPhaseIndex),
    );
    const evidence = checkpointState(
      loaded.record,
      sellerFulfilmentCheckpointKey.evidencePublication(deliveryPhaseIndex),
    );
    const finalReceipt = checkpointState(
      loaded.record,
      sellerFulfilmentCheckpointKey.finalReceipt(deliveryPhaseIndex),
    );
    const result = checkpointState(
      loaded.record,
      sellerFulfilmentCheckpointKey.result(deliveryPhaseIndex),
    );
    const milestone: DeliveryFinalisationMilestone =
      result === "outcome" && finalReceipt === "outcome"
        ? "fulfilment-finalised"
        : evidence === "outcome"
          ? "delivery-evidence-published"
          : deliveryReady === "outcome" && evidence === "intent"
            ? "delivery-ready"
            : "not-ready";
    return {
      status: "ok",
      jobId: loaded.record.jobId,
      phase: loaded.record.phase,
      revision: loaded.record.revision,
      milestone,
      delivery,
      deliveryReady,
      publicationStarted,
      evidence,
      finalReceipt,
      result,
      updatedAt: loaded.record.updatedAt,
    };
  } catch (error) {
    return { status: "corrupt", reason: String(error) };
  }
}

interface DurableFulfilmentRunOptions {
  deferEvidencePublication?: boolean;
  expectedFinalisationHandle?: Readonly<DeliveryFinalisationHandle>;
  expectedJobId?: string;
}

interface DurableFulfilmentRunOutput {
  result: SellerFulfilmentResult;
  deliveryReady?: DeliveryReadyResult;
}

const DELIVERY_READY_DEFERRED_REASON =
  "delivery evidence publication deliberately deferred to the durable finaliser";

async function runDurableFulfilmentInternal(
  request: SellerFulfilmentRequest,
  deps: DurableSellerFulfilmentDeps,
  durability: SellerFulfilmentDurability,
  options: Readonly<DurableFulfilmentRunOptions> = {},
): Promise<DurableFulfilmentRunOutput> {
  let requestSnapshot: SellerFulfilmentRequest;
  let capturedDeps: DurableSellerFulfilmentDeps;
  let capturedDurability: SellerFulfilmentDurability;
  try {
    requestSnapshot = clone(request);
    // Capture every executable authority synchronously before the first await.
    capturedDeps = captureDeps(deps);
    capturedDurability = captureDurability(durability);
  } catch (error) {
    return { result: durableIndeterminate("durable-dependencies-invalid", String(error)) };
  }

  const effectiveDeps: DurableSellerFulfilmentDeps = options.deferEvidencePublication
    ? Object.freeze({
        ...capturedDeps,
        // Phase 0 defers all evidence. Phase 1 publishes that of a failed delivery at once.
        anchorEvidence: async (input: Fenced<EvidenceAnchorInput>) =>
          !phaseOneWire || input.evidence.outcome === "success"
            ? { status: "indeterminate" as const, reason: DELIVERY_READY_DEFERRED_REASON }
            : capturedDeps.anchorEvidence(input),
      })
    : capturedDeps;

  const coordinator = new DurableCoordinator(
    requestSnapshot,
    effectiveDeps,
    capturedDurability,
  );
  const output = async (
    result: SellerFulfilmentResult,
    commitDeliveryReady = false,
  ): Promise<DurableFulfilmentRunOutput> => {
    if (!options.deferEvidencePublication || !coordinator.hasAuthority()) {
      return { result: clone(result) };
    }
    const canProject = result.decision === "completed" ||
      (result.decision === "indeterminate" &&
        result.code === "delivery-evidence-publication-pending" &&
        (!phaseOneWire || result.evidence?.outcome === "success"));
    if (!canProject) return { result: clone(result) };
    try {
      const deliveryReady = commitDeliveryReady
        ? await coordinator.commitDeliveryReady()
        : await coordinator.projectDeliveryReady();
      return { result: clone(result), deliveryReady: clone(deliveryReady) };
    } catch (error) {
      return {
        result: durableIndeterminate(
          "durable-delivery-ready-projection-failed",
          String(error),
          coordinator.consumedPaymentAuthorization(),
        ),
      };
    }
  };
  try {
    await coordinator.inspectInitialPermit();
  } catch (error) {
    await coordinator.release().catch(() => {});
    return {
      result: durableIndeterminate(
        error instanceof VetModeMismatchError
          ? "durable-vet-mode-mismatch"
          : "durable-permit-inspection-failed",
        String(error),
        coordinator.consumedPaymentAuthorization(),
      ),
    };
  }
  if (options.expectedFinalisationHandle || options.expectedJobId !== undefined) {
    try {
      const projected = await coordinator.projectDeliveryReady();
      if (options.expectedFinalisationHandle &&
          !exact(projected.finalisation, options.expectedFinalisationHandle)) {
        throw new Error("delivery finalisation handle is malformed or rebound");
      }
      if (options.expectedJobId !== undefined &&
          projected.finalisation.jobId !== options.expectedJobId) {
        throw new Error("delivery finalisation job id is rebound");
      }
    } catch (error) {
      await coordinator.release().catch(() => {});
      return {
        result: durableIndeterminate(
          "durable-finalisation-authority-invalid",
          String(error),
          coordinator.consumedPaymentAuthorization(),
        ),
      };
    }
  }
  const replay = coordinator.terminalReplay();
  if (replay) return output(replay);
  try {
    const pendingFinalReceipt = await coordinator.resumePendingFinalReceipt();
    if (pendingFinalReceipt) return output(pendingFinalReceipt);
  } catch (error) {
    await coordinator.release().catch(() => {});
    return {
      result: durableIndeterminate(
        "durable-final-session-receipt-recovery-failed",
        String(error),
        coordinator.consumedPaymentAuthorization(),
      ),
    };
  }
  try {
    const pendingEvidence = await coordinator.resumePendingEvidence();
    if (pendingEvidence) {
      const projected = await output(
        pendingEvidence,
        pendingEvidence.decision === "indeterminate" &&
          pendingEvidence.code === "delivery-evidence-publication-pending",
      );
      if (pendingEvidence.decision === "indeterminate") {
        await coordinator.release();
      }
      return projected;
    }
  } catch (error) {
    await coordinator.release().catch(() => {});
    return {
      result: durableIndeterminate(
        "durable-evidence-recovery-failed",
        String(error),
        coordinator.consumedPaymentAuthorization(),
      ),
    };
  }

  const wrapped: SellerFulfilmentDeps = {
    ...(capturedDeps as unknown as SellerFulfilmentDeps),
    nowMs: () => coordinator.applicationNow(),
    receiptStore: {
      claim: (input) => coordinator.claimReceipt(input),
      inspectPermit: (permitId) => coordinator.inspectPermit(permitId),
      consumePermit: (permitId, handoff) => coordinator.consumePermit(permitId, handoff),
    },
    prepareDelivery: (input) => coordinator.prepareDelivery(input),
    submitDelivery: (input) => coordinator.deliverySubmission(input),
    reconcileDelivery: (input) => coordinator.reconcileDelivery(input),
    resolveDelivery: (input) => coordinator.deliveryReadback(input),
    ...(capturedDeps.anchorPayloadAttestation
      ? { anchorPayloadAttestation: (input) => coordinator.payloadPublication(input) }
      : {}),
    ...(capturedDeps.resolvePayloadAttestation
      ? { resolvePayloadAttestation: (ref) => coordinator.payloadReadback(ref) }
      : {}),
    ...(capturedDeps.verifyPayloadAttestationSignature
      ? {
          verifyPayloadAttestationSignature: (input) =>
            coordinator.notePayloadVerification(
              "payload signature contradiction",
              input,
              () => capturedDeps.verifyPayloadAttestationSignature!(input),
            ) as ReturnType<NonNullable<SellerFulfilmentDeps["verifyPayloadAttestationSignature"]>>,
        }
      : {}),
    ...(capturedDeps.verifyPayloadMethodProof
      ? {
          verifyPayloadMethodProof: (input) =>
            coordinator.notePayloadVerification(
              "payload method-proof contradiction",
              input,
              () => capturedDeps.verifyPayloadMethodProof!(input),
            ) as ReturnType<NonNullable<SellerFulfilmentDeps["verifyPayloadMethodProof"]>>,
        }
      : {}),
    verifyAnchorReceipt: async (input) => {
      let inputBefore: string | undefined;
      try {
        inputBefore = encodeDurable(input);
      } catch {
        // Let `runFulfilmentCore` classify malformed verifier inputs without persisting them.
      }
      const output = clone(await capturedDeps.verifyAnchorReceipt(input));
      let inputUnchanged = false;
      try {
        inputUnchanged = inputBefore !== undefined && encodeDurable(input) === inputBefore;
      } catch {
        inputUnchanged = false;
      }
      if (inputUnchanged && input.purpose === "payload-attestation" &&
          isVerificationResult(output) && output.disposition === "invalid" &&
          coordinator.hasAuthority()) {
        await coordinator.persistDpaFailure(
          `payload anchor-receipt contradiction: ${output.reason}`,
        );
        return {
          disposition: "indeterminate",
          reason: "durable DPA terminal fact recorded; exact replay required",
        };
      }
      return nonDpaVerificationResult(output) as typeof output;
    },
    ...(capturedDeps.verifyDeliverySchema
      ? {
          verifyDeliverySchema: async (input) => nonDpaVerificationResult(
            clone(await capturedDeps.verifyDeliverySchema!(input)),
          ) as ReturnType<NonNullable<SellerFulfilmentDeps["verifyDeliverySchema"]>>,
        }
      : {}),
    ...(capturedDeps.verifyEncryptedDelivery
      ? {
          verifyEncryptedDelivery: async (input) => nonDpaVerificationResult(
            clone(await capturedDeps.verifyEncryptedDelivery!(input)),
          ) as ReturnType<NonNullable<SellerFulfilmentDeps["verifyEncryptedDelivery"]>>,
        }
      : {}),
    ...(capturedDeps.verifyEntitlementSignature
      ? {
          verifyEntitlementSignature: async (input) => nonDpaVerificationResult(
            clone(await capturedDeps.verifyEntitlementSignature!(input)),
          ) as ReturnType<NonNullable<SellerFulfilmentDeps["verifyEntitlementSignature"]>>,
        }
      : {}),
    anchorEvidence: (input) => coordinator.evidencePublication(input),
    resolveEvidence: (ref) => coordinator.evidenceReadback(ref),
  };

  let result: SellerFulfilmentResult;
  try {
    result = await runFulfilmentCore(requestSnapshot, wrapped);
    if (result.decision === "rejected" && coordinator.hasAuthority()) {
      result = durableIndeterminate(
        "durable-consumed-fulfilment-rejected",
        `${result.code}: ${result.reasons.join("; ")}`,
        coordinator.consumedPaymentAuthorization(),
      );
    }
    if (result.decision === "indeterminate" && coordinator.hasAuthority()) {
      result = {
        // Only the local clock check at invocation can establish this stop.
        ...clone(coordinator.accessTermStop ?? result),
        safeToRetryDelivery: false,
        consumedPaymentAuthorization: coordinator.consumedPaymentAuthorization(),
      };
    }
    if (
      result.decision === "indeterminate" &&
      result.code === "payload-attestation-publication-invalid" &&
      coordinator.hasAuthority()
    ) {
      await coordinator.persistDpaFailure(result.reasons.join("; "));
    }
    if (await coordinator.terminalNeedsDpaReplay(result)) {
      // `runFulfilmentCore` reconciles before candidate verifiers, so the exact durable fact
      // produces one consistently worded/timestamped DPA-7 failure without
      // allowing the first pass to publish a competing evidence record.
      result = await runFulfilmentCore(requestSnapshot, wrapped);
      if (await coordinator.terminalNeedsDpaReplay(result)) {
        if (result.decision !== "indeterminate") {
          throw new Error("durable DPA terminal fact did not control exact replay");
        }
        // Authoritative effect reconciliation/readback may remain temporarily
        // unavailable. Preserve the nonterminal recovery result; no evidence
        // publication has been allowed through the source-spine gate.
      }
    }
    if (result.decision === "completed" || result.decision === "failed") {
      return output(await coordinator.finalise(result));
    }
    const projected = await output(
      result,
      result.code === "delivery-evidence-publication-pending",
    );
    await coordinator.release();
    return projected;
  } catch (error) {
    await coordinator.release().catch(() => {});
    return {
      result: durableIndeterminate(
        "durable-fulfilment-failed",
        String(error),
        coordinator.consumedPaymentAuthorization(),
      ),
    };
  }
}

/**
 * Restart-safe seller fulfilment. Durable identity is established only from an
 * already-consumed seller receipt-store handoff; an available permit cannot create
 * session state. All irreversible adapters share one generation-fenced WAL.
 */
export async function runDurableFulfilmentCore(
  request: SellerFulfilmentRequest,
  deps: DurableSellerFulfilmentDeps,
  durability: SellerFulfilmentDurability,
): Promise<SellerFulfilmentResult> {
  return (await runDurableFulfilmentInternal(request, deps, durability)).result;
}

/**
 * Stop after an authenticated deliverable and exact signed evidence intent are
 * durable. No background promise is started; the returned handle is resumed by
 * an explicit host call.
 */
export async function runDurableFulfilmentToDeliveryReady(
  request: SellerFulfilmentRequest,
  deps: DurableSellerFulfilmentDeps,
  durability: SellerFulfilmentDurability,
): Promise<DurableDeliveryReadyRunResult> {
  const output = await runDurableFulfilmentInternal(request, deps, durability, {
    deferEvidencePublication: true,
  });
  return output.deliveryReady ?? { status: "not-ready", result: output.result };
}

/** Advance the exact handle through evidence publication and final receipt closure. */
export async function advanceDeliveryFinalisation(
  handle: Readonly<DeliveryFinalisationHandle>,
  request: SellerFulfilmentRequest,
  deps: DurableSellerFulfilmentDeps,
  durability: SellerFulfilmentDurability,
): Promise<SellerFulfilmentResult> {
  let expected: DeliveryFinalisationHandle;
  try {
    expected = clone(handle);
  } catch (error) {
    return durableIndeterminate("durable-finalisation-handle-invalid", String(error));
  }
  return (await runDurableFulfilmentInternal(request, deps, durability, {
    expectedFinalisationHandle: expected,
  })).result;
}

/** Resume a host-owned finalisation job after process restart. */
export async function resumeDeliveryFinalisation(
  jobId: string,
  request: SellerFulfilmentRequest,
  deps: DurableSellerFulfilmentDeps,
  durability: SellerFulfilmentDurability,
): Promise<SellerFulfilmentResult> {
  return (await runDurableFulfilmentInternal(request, deps, durability, {
    expectedJobId: jobId,
  })).result;
}
