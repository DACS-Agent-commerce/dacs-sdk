import { vi } from "vitest";
import type { AnchorReceipt } from "../../src/artifacts/index.js";
import { canonicalize, contentHash, sha256Hex } from "../../src/canonical/index.js";
import {
  ed25519Sign,
  ed25519Verify,
  privateKeyFromSeed,
  publicKeyFromSeed,
  signedBytes,
} from "../../src/crypto/index.js";
import {
  sellerFulfilmentId,
  type SellerDeliveredArtifact,
  type SellerDeliverableSpec,
  type SellerFulfilmentAgreement,
  type SellerFulfilmentDeps,
  type SellerFulfilmentListing,
  type SellerFulfilmentRequest,
  type SellerFulfilmentSessionRecord,
  type SellerPayloadAttestationRecord,
} from "../../src/agent/runFulfilmentCore.js";
import {
  type DurableSellerFulfilmentDeps,
  type SellerEffectFence,
  type SellerFinalSessionReceiptResult,
  type SellerFulfilmentDurability,
} from "../../src/agent/runDurableFulfilmentCore.js";
import { createInMemoryFencedSessionStore, type FencedSessionStoreV2 } from "../../src/agent/fencedSessionStore.js";
import type {
  SellerFulfilmentHandoff,
  SellerFulfilmentReceiptStore,
  SellerPaymentAuthorization,
  SellerPaymentEvidenceInput,
  SellerReceiptClaim,
} from "../../src/seller/paymentIntake.js";
import { sellerFulfilmentCandidateHash } from "../../src/seller/paymentIntake.js";
import {
  sellerFulfilmentAuditSourceHash,
  type SellerFulfilmentAuditSourceV1,
} from "../../src/seller/fulfilmentAuditSource.js";

/** The seller's durable delivery run with simulated chain answers, shared by the core's tests and dacs-node's. */
export const NOW = 1_780_000_000_000;
export const SELLER = "did:demos:seller";
export const BUYER = "did:demos:buyer";
export const ORCHESTRATOR = "did:demos:orchestrator";
export const SELLER_SEED = new Uint8Array(32).fill(17);
export const ROTATED_SELLER_SEED = new Uint8Array(32).fill(23);
export const H = {
  agreement: "a".repeat(64),
  commitment: "b".repeat(64),
  listing: "c".repeat(64),
  buyerBundle: "d".repeat(64),
  sellerBundle: "e".repeat(64),
  paymentTx: "f".repeat(64),
  attestation: "1".repeat(64),
};
export const BUYER_REQUIREMENT = {
  requirementVersion: "1" as const,
  required: [{ scheme: "did", verificationRequired: true }],
};
export const COMMITMENT_ADDRESS = "dacs3:commit:01J8ME0SXKQ4T9V2RC5HJ6WX7D";
export const AUDIT_SOURCE_COMMITMENT_SEPARATOR =
  "dacs-x-seller-fulfilment-audit-source:v1:";

export function anchorReceipt(
  logicalAddress: string,
  hash: string,
  state: AnchorReceipt["state"] = "included",
): AnchorReceipt {
  return {
    receiptVersion: "1",
    substrate: "test-sr2",
    finalityProfile: "test-final",
    logicalAddress,
    nativeAddress: `native:${logicalAddress}`,
    contentHash: hash,
    transactionRef: { kind: "test", value: `tx:${hash}` },
    writer: SELLER,
    state,
    observationDisposition: "established",
    observedAt: NOW,
    ...(state === "included" || state === "finalized"
      ? { blockRef: { id: `block:${hash}`, height: "100", timestamp: NOW } }
      : {}),
    evidence: { kind: "test-proof", value: `proof:${hash}` },
  };
}

export function paymentAuthorization(): SellerPaymentAuthorization {
  const evidenceInput: SellerPaymentEvidenceInput = {
    evidenceVersion: "1",
    jobId: "01J8ME0SXKQ4T9V2RC5HJ6WX7D",
    phase: "pay-x402",
    paymentTxRefs: [{
      kind: "x402",
      httpResource: "https://seller.example/pay",
      paymentReceiptHash: "9".repeat(64),
      settlementTxHash: H.paymentTx,
      chainId: 8453,
      protocolVersion: "2",
    }],
    observedAt: NOW - 2_000,
    outcome: "success",
    paymentAmount: { amount: "10", currency: "USDC" },
    settlementFinality: {
      model: "block-depth",
      finalityBlocks: 12,
      finalityObservedAt: NOW - 2_000,
    },
  };
  return {
    jobId: "01J8ME0SXKQ4T9V2RC5HJ6WX7D",
    phaseIndex: 1,
    agreementHash: H.agreement,
    listingRef: { listingId: "listing-17", version: 4, contentHash: H.listing },
    railId: "x402-test",
    railRegistryVersion: 7,
    commitment: {
      ref: COMMITMENT_ADDRESS,
      contentHash: H.commitment,
      finalizedAt: NOW - 3_000,
      signer: SELLER,
    },
    settlementIdentity: {
      kind: "evm",
      chainId: 8453,
      txHash: H.paymentTx,
      logIndex: 0,
      includedAt: NOW - 2_500,
    },
    settlementId: `evm:8453:${H.paymentTx}:0`,
    evidenceInput,
    evidenceHash: sha256Hex(canonicalize(evidenceInput)),
    payoutBindingTier: 1,
    sessionBinding: "established",
  };
}

/** The same payment made in DEM, included in the given block of the chain that also holds the commitment. */
export function demPaymentAuthorization(blockNumber: number): SellerPaymentAuthorization {
  const base = paymentAuthorization();
  const includedAt = base.evidenceInput.observedAt;
  const evidenceInput: SellerPaymentEvidenceInput = {
    ...base.evidenceInput,
    phase: "pay-dem",
    paymentTxRefs: [{ kind: "demos", txHash: H.paymentTx, blockNumber }],
    paymentAmount: { amount: "10", currency: "DEM" },
    settlementFinality: { model: "bft-final", finalityObservedAt: includedAt },
  };
  return {
    ...base,
    railId: "dem-test",
    settlementIdentity: { kind: "demos", txHash: H.paymentTx, blockNumber, includedAt },
    settlementId: `demos:${H.paymentTx}`,
    evidenceInput,
    evidenceHash: sha256Hex(canonicalize(evidenceInput)),
  };
}

export function receiptClaim(authorization = paymentAuthorization()): SellerReceiptClaim {
  return {
    settlementId: authorization.settlementId,
    jobId: authorization.jobId,
    phaseIndex: authorization.phaseIndex,
    observedAt: authorization.evidenceInput.observedAt,
    evidenceHash: authorization.evidenceHash,
    authorization,
  };
}

export interface ControlledStore extends SellerFulfilmentReceiptStore {
  consumed: boolean;
  claimValue: SellerReceiptClaim;
  handoffValue?: SellerFulfilmentHandoff;
}

export function controlledStore(
  claimValue = receiptClaim(),
  initiallyConsumed = false,
): ControlledStore {
  return {
    consumed: initiallyConsumed,
    claimValue,
    async claim(input) {
      return { status: "claimed", permitId: "permit-17", claim: input };
    },
    async inspectPermit(permitId) {
      if (permitId !== "permit-17") return { status: "invalid" };
      if (!this.consumed) {
        return { status: "available", claim: structuredClone(this.claimValue) };
      }
      if (!this.handoffValue) throw new Error("consumed fixture lacks handoff");
      return {
        status: "already-consumed",
        claim: structuredClone(this.claimValue),
        handoff: structuredClone(this.handoffValue),
      };
    },
    async consumePermit(permitId, handoff) {
      if (permitId !== "permit-17") return { status: "invalid" };
      if (this.consumed) {
        if (!this.handoffValue) throw new Error("consumed fixture lacks handoff");
        return {
          status: "already-consumed",
          claim: structuredClone(this.claimValue),
          handoff: structuredClone(this.handoffValue),
        };
      }
      this.handoffValue = structuredClone(handoff);
      this.consumed = true;
      return {
        status: "consumed",
        claim: structuredClone(this.claimValue),
        handoff: structuredClone(this.handoffValue),
      };
    },
  };
}

export function payloadAttestationRecord(
  spec: Extract<SellerDeliverableSpec, { kind: "attested-payload" }>,
  bytes: Uint8Array,
): SellerPayloadAttestationRecord {
  const methodHash = sha256Hex(canonicalize(spec.verificationMethod!));
  return {
    payloadAttestationVersion: "1",
    jobId: "01J8ME0SXKQ4T9V2RC5HJ6WX7D",
    agreementHash: H.agreement,
    deliverableSpecHash: sha256Hex(canonicalize(spec)),
    payloadFormat: spec.payloadFormat,
    payloadContentHash: sha256Hex(bytes),
    verificationMethod: spec.verificationMethod!.kind,
    verificationMethodHash: methodHash,
    attempt: 0,
    decision: "pass",
    reason: "method proof verified",
    methodEvidenceRef: {
      anchor: { kind: "https", locator: "https://proof.example/evidence" },
      contentHash: H.attestation,
    },
    verifiedAt: NOW - 500,
    signature: { algorithm: "ed25519", signer: SELLER, value: "c2ln" },
  };
}

export function defaultArtifact(spec: SellerDeliverableSpec): SellerDeliveredArtifact {
  if (spec.kind === "entitlement") {
    const record = {
      entitlementVersion: "1",
      jobId: "01J8ME0SXKQ4T9V2RC5HJ6WX7D",
      grantee: BUYER,
      grantor: SELLER,
      startsAt: NOW - 1_000,
      endsAt: NOW - 1_000 + spec.durationSec * 1_000,
      scope: { service: "analysis", tier: "pro", quotas: { calls: 100 } },
      serviceEndpoint: "https://seller.example/use",
      renewable: spec.renewable,
      renewalSeq: 0,
      signature: { algorithm: "ed25519" as const, signer: SELLER, value: "c2ln" },
    };
    return {
      kind: "deliver-entitlement",
      cleartextPayload: record,
      anchoredValue: structuredClone(record),
    };
  }
  if (spec.kind === "attested-payload") {
    const bytes = Uint8Array.from(Buffer.from('{"result":"attested"}', "utf8"));
    const record = payloadAttestationRecord(spec, bytes);
    const methodHash = sha256Hex(canonicalize(spec.verificationMethod!));
    return {
      kind: "deliver-attested-payload",
      cleartextBytes: bytes,
      anchoredValue: bytes.slice(),
      attestationRef: {
        anchor: {
          kind: "storage-program",
          locator: `dacs4:payload-attestation:01J8ME0SXKQ4T9V2RC5HJ6WX7D:${methodHash}:0`,
        },
        contentHash: contentHash(record as unknown as Record<string, unknown>),
      },
    };
  }
  const payload = { answer: 42 };
  const access = spec.accessModel === "buyer-only"
    ? { model: "buyer-only" as const, allowed: ["demos-address-buyer"] }
    : spec.accessModel === "encrypt-to-buyer"
      ? {
          model: "encrypt-to-buyer" as const,
          encryptionRecipient: "demos-encryption-key-buyer",
        }
      : { model: "public" as const };
  return {
    kind: "deliver-storage-program",
    cleartextPayload: payload,
    anchoredValue: structuredClone(payload),
    access,
  };
}

export function handoffArtifactHash(artifact: SellerDeliveredArtifact): string {
  if (artifact.kind !== "deliver-attested-payload") {
    return sha256Hex(canonicalize(artifact));
  }
  const cleartextBytes = artifact.cleartextBytes!;
  const anchoredValue = artifact.anchoredValue as Uint8Array;
  return sha256Hex(canonicalize({
    kind: artifact.kind,
    cleartextBytes: {
      length: cleartextBytes.byteLength,
      sha256: sha256Hex(cleartextBytes),
    },
    anchoredValue: {
      length: anchoredValue.byteLength,
      sha256: sha256Hex(anchoredValue),
    },
    attestationRef: artifact.attestationRef,
  }));
}

export interface Fixture {
  authorization: SellerPaymentAuthorization;
  claim: SellerReceiptClaim;
  store: ControlledStore;
  agreement: SellerFulfilmentAgreement;
  listing: SellerFulfilmentListing;
  session: SellerFulfilmentSessionRecord;
  auditSource: SellerFulfilmentAuditSourceV1;
  artifact: SellerDeliveredArtifact;
  request: SellerFulfilmentRequest;
  deps: SellerFulfilmentDeps;
}

export function fixture(
  spec: SellerDeliverableSpec = { kind: "storage-program", accessModel: "public" },
  initiallyConsumed = false,
  authorization = paymentAuthorization(),
): Fixture {
  const phase = spec.kind === "storage-program"
    ? "deliver-storage-program"
    : spec.kind === "entitlement"
      ? "deliver-entitlement"
      : "deliver-attested-payload";
  if (spec.kind === "attested-payload") {
    authorization.payloadVerificationProducerAdmission = {
      operation: "produce",
      disposition: "supported",
      listingRef: structuredClone(authorization.listingRef),
      verificationMethodKind: spec.verificationMethod!.kind,
      verificationMethodHash: sha256Hex(canonicalize(spec.verificationMethod!)),
      deliverableSpecHash: sha256Hex(canonicalize(spec)),
      admittedAt: authorization.commitment.finalizedAt,
    };
  }
  const claim = receiptClaim(authorization);
  const store = controlledStore(claim, false);
  const buyerVetRef = {
    anchor: {
      kind: "storage-program" as const,
      locator: "dacs2:composite:01J8ME0SXKQ4T9V2RC5HJ6WX7D:did%3Ademos%3Abuyer",
    },
    contentHash: "2".repeat(64),
  };
  const sellerVetRef = {
    anchor: {
      kind: "storage-program" as const,
      locator: "dacs2:composite:01J8ME0SXKQ4T9V2RC5HJ6WX7D:did%3Ademos%3Aseller",
    },
    contentHash: "3".repeat(64),
  };
  const commitmentRef = {
    anchor: { kind: "storage-program" as const, locator: COMMITMENT_ADDRESS },
    contentHash: H.commitment,
  };
  const listing: SellerFulfilmentListing = {
    pin: { ...authorization.listingRef },
    sellerPrimaryClaim: SELLER,
    buyerRequirement: structuredClone(BUYER_REQUIREMENT),
    pipeline: [
      { kind: "commit-payee-bound-agreement" },
      { kind: authorization.evidenceInput.phase, parameters: { rail: authorization.railId } },
      { kind: phase },
    ],
    deliverable: spec,
  };
  const agreement: SellerFulfilmentAgreement = {
    artifactKind: "payee-bound",
    ref: "agreement:01J8ME0SXKQ4T9V2RC5HJ6WX7D",
    contentHash: H.agreement,
    jobId: authorization.jobId,
    listingPin: { ...authorization.listingRef },
    buyer: {
      primaryClaim: BUYER,
      bundleHash: H.buyerBundle,
      vetRecordRef: structuredClone(buyerVetRef),
      storageAddress: "demos-address-buyer",
      encryptionKey: "demos-encryption-key-buyer",
    },
    seller: {
      primaryClaim: SELLER,
      bundleHash: H.sellerBundle,
      vetRecordRef: structuredClone(sellerVetRef),
    },
    deliverableRef: {
      deliverableType: spec.kind,
      hash: sha256Hex(canonicalize(spec)),
      ...(spec.kind === "storage-program" && spec.schemaUrl ? { schemaUrl: spec.schemaUrl } : {}),
    },
    commitment: {
      status: "finalized",
      ref: COMMITMENT_ADDRESS,
      agreementHash: H.agreement,
      recordContentHash: H.commitment,
      finalizedAt: NOW - 3_000,
      signer: SELLER,
    },
  };
  const paymentRef = {
    anchor: {
      kind: "storage-program" as const,
      locator: `dacs4:payment:${authorization.jobId}:${authorization.railId}:1`,
    },
    contentHash: authorization.evidenceHash,
  };
  const session: SellerFulfilmentSessionRecord = {
    recordVersion: "1",
    jobId: authorization.jobId,
    state: "settle-pending",
    listingRef: { ...authorization.listingRef },
    parties: [
      {
        role: "buyer",
        bundleHash: H.buyerBundle,
        primaryClaim: BUYER,
        vetRecordRef: structuredClone(buyerVetRef),
      },
      {
        role: "seller",
        bundleHash: H.sellerBundle,
        primaryClaim: SELLER,
        vetRecordRef: structuredClone(sellerVetRef),
      },
      { role: "orchestrator", bundleHash: H.sellerBundle, primaryClaim: SELLER },
    ],
    pipeline: structuredClone(listing.pipeline),
    phaseResults: [
      {
        index: 0,
        step: structuredClone(listing.pipeline[0]!),
        invokedAt: NOW - 4_000,
        result: {
          ok: true,
          txRefs: [{
            kind: "storage-program",
            address: "stor-commitment-01J8ME0SXKQ4T9V2RC5HJ6WX7D",
            writeTxHash: "5".repeat(64),
          }],
          contextDelta: {},
          attestationRef: structuredClone(commitmentRef),
        },
        contextDelta: {},
      },
      {
        index: 1,
        step: structuredClone(listing.pipeline[1]!),
        invokedAt: NOW - 2_100,
        result: {
          ok: true,
          txRefs: structuredClone(authorization.evidenceInput.paymentTxRefs),
          contextDelta: {},
          attestationRef: paymentRef,
        },
        contextDelta: {},
      },
    ],
    startedAt: NOW - 10_000,
    lastUpdatedAt: NOW - 2_000,
    recipeRegistryVersion: 3,
    railRegistryVersion: authorization.railRegistryVersion,
  };
  const commitmentAnchorReceipt = anchorReceipt(
    COMMITMENT_ADDRESS,
    H.commitment,
    "finalized",
  );
  commitmentAnchorReceipt.blockRef!.timestamp = authorization.commitment.finalizedAt;
  const commitmentContext = {
    "commit-payee-bound-agreement": {
      agreementHash: authorization.agreementHash,
      anchorTxRef: structuredClone(session.phaseResults[0]!.result.txRefs![0]!),
      anchorReceipt: commitmentAnchorReceipt,
      committedAt: authorization.commitment.finalizedAt,
    },
  };
  session.phaseResults[0]!.result.contextDelta = structuredClone(commitmentContext);
  session.phaseResults[0]!.contextDelta = structuredClone(commitmentContext);
  const auditSource: SellerFulfilmentAuditSourceV1 = {
    sourceVersion: "1",
    session: structuredClone(session),
    artifacts: {
      agreementCommitment: structuredClone(commitmentRef),
      vetRecords: [structuredClone(buyerVetRef), structuredClone(sellerVetRef)],
      vetRequirements: [
        {
          vetRecordRef: structuredClone(buyerVetRef),
          evaluatedParty: BUYER,
          requirement: structuredClone(BUYER_REQUIREMENT),
          verifier: SELLER,
          freshness: [{
            ref: {
              anchor: {
                kind: "storage-program",
                locator: "dacs2:01J8ME0SXKQ4T9V2RC5HJ6WX7D:did:demos%3Abuyer:v1",
              },
              contentHash: "4".repeat(64),
              recipeVersion: 1,
            },
            sourceJobId: "01J8ME0SXKQ4T9V2RC5HJ6WX7D",
            scheme: "did",
            identifier: "demos:buyer",
            method: "self-signed",
            requirement: structuredClone(BUYER_REQUIREMENT.required[0]!),
          }],
          dealSpecific: [],
        },
        {
          vetRecordRef: structuredClone(sellerVetRef),
          evaluatedParty: SELLER,
          requirement: { requirementVersion: "1", required: [] },
          verifier: BUYER,
          freshness: [],
          dealSpecific: [],
        },
      ],
      settlementEvidence: [structuredClone(paymentRef)],
    },
    provenanceProfile: "dacs-sdk-operational-v1",
  };
  const artifact = defaultArtifact(spec);
  const preparedPayloadRecord = spec.kind === "attested-payload" && artifact.cleartextBytes
    ? payloadAttestationRecord(spec, artifact.cleartextBytes)
    : undefined;
  const logicalAddress = phase === "deliver-entitlement"
    ? "dacs4:entitlement:01J8ME0SXKQ4T9V2RC5HJ6WX7D:0"
    : "dacs4:deliverable:01J8ME0SXKQ4T9V2RC5HJ6WX7D";
  if (initiallyConsumed) {
    const fulfilmentId = sellerFulfilmentId({
      jobId: authorization.jobId,
      paymentPhaseIndex: authorization.phaseIndex,
      deliveryPhaseIndex: 2,
      settlementId: authorization.settlementId,
      agreementHash: authorization.agreementHash,
      paymentEvidenceHash: authorization.evidenceHash,
    });
    const authorizationHash = sha256Hex(canonicalize(authorization));
    const auditSourceHash = sellerFulfilmentAuditSourceHash(auditSource);
    const candidate: SellerFulfilmentHandoff["candidate"] = {
      status: "prepared",
      validatedAt: NOW,
      artifactHash: handoffArtifactHash(artifact),
      delivery: {
        artifact: structuredClone(artifact),
        ...(preparedPayloadRecord
          ? { payloadAttestationRecord: structuredClone(preparedPayloadRecord) }
          : {}),
      },
    };
    const unsignedCommitment = {
      commitmentVersion: "1" as const,
      fulfilmentId,
      jobId: authorization.jobId,
      agreementRef: agreement.ref,
      agreementHash: authorization.agreementHash,
      commitmentRef: agreement.commitment.ref,
      authorizationHash,
      paymentPhaseIndex: authorization.phaseIndex,
      deliveryPhaseIndex: 2,
      phase: phase as SellerFulfilmentHandoff["phase"],
      logicalAddress,
      deliverableSpecHash: sha256Hex(canonicalize(spec)),
      auditSourceHash,
      candidateHash: sellerFulfilmentCandidateHash(candidate),
      deliveryInvokedAt: session.lastUpdatedAt,
    };
    store.consumed = true;
    store.handoffValue = {
      handoffVersion: "2",
      fulfilmentId,
      jobId: authorization.jobId,
      agreementRef: agreement.ref,
      agreementHash: authorization.agreementHash,
      commitmentRef: agreement.commitment.ref,
      authorizationHash,
      settlementId: authorization.settlementId,
      paymentEvidenceHash: authorization.evidenceHash,
      paymentPhaseIndex: authorization.phaseIndex,
      deliveryPhaseIndex: 2,
      phase,
      logicalAddress,
      deliverableSpecHash: sha256Hex(canonicalize(spec)),
      agreementViewHash: sha256Hex(canonicalize(agreement)),
      validationFloorAt: Math.max(
        agreement.commitment.finalizedAt,
        authorization.evidenceInput.observedAt,
        session.lastUpdatedAt,
      ),
      deliveryInvokedAt: session.lastUpdatedAt,
      evidenceAuthority: { primaryClaim: SELLER, algorithm: "ed25519" },
      auditSource: structuredClone(auditSource),
      auditSourceHash,
      auditSourceCommitment: {
        ...unsignedCommitment,
        signature: {
          algorithm: "ed25519",
          signer: SELLER,
          value: Buffer.from(ed25519Sign(
            signedBytes(
              AUDIT_SOURCE_COMMITMENT_SEPARATOR,
              contentHash(unsignedCommitment as unknown as Record<string, unknown>),
            ),
            privateKeyFromSeed(SELLER_SEED),
          )).toString("base64url"),
        },
      },
      candidate,
    };
  }
  const anchoredHash = phase === "deliver-attested-payload"
    ? sha256Hex(artifact.cleartextBytes!)
    : phase === "deliver-entitlement"
      ? contentHash(artifact.cleartextPayload as Record<string, unknown>)
      : sha256Hex(canonicalize(artifact.anchoredValue));
  let reconciliationCount = 0;
  let anchoredEvidence: unknown;
  const request: SellerFulfilmentRequest = {
    agreementRef: agreement.ref,
    agreementHash: agreement.contentHash,
    commitmentRef: agreement.commitment.ref,
    deliveryPhaseIndex: 2,
    paymentPermitId: "permit-17",
    ...(authorization.payloadVerificationProducerAdmission
      ? {
          payloadVerificationProducerAdmission: structuredClone(
            authorization.payloadVerificationProducerAdmission,
          ),
        }
      : {}),
  };
  const deps: SellerFulfilmentDeps = {
    receiptStore: store,
    auditSourceProfile: "v2",
    resolveAgreement: async () => ({ status: "verified", value: agreement }),
    resolveListing: async () => ({ status: "verified", value: listing }),
    resolveAuditSource: async () => ({
      status: "verified",
      value: { ...structuredClone(auditSource), session: structuredClone(session) },
    }),
    prepareDelivery: async () => ({
      status: "prepared",
      delivery: {
        artifact,
        ...(preparedPayloadRecord
          ? { payloadAttestationRecord: preparedPayloadRecord }
          : {}),
      },
    }),
    submitDelivery: async () => ({ status: "accepted", reconciliationId: "delivery:01J8ME0SXKQ4T9V2RC5HJ6WX7D:1" }),
    reconcileDelivery: vi.fn(async () => {
      reconciliationCount += 1;
      return reconciliationCount === 1 && !initiallyConsumed
        ? { status: "absent" as const, reason: "authoritative absence" }
        : {
            status: "complete" as const,
            reconciliationId: "delivery:01J8ME0SXKQ4T9V2RC5HJ6WX7D:1",
            observedAt: NOW,
          };
    }),
    resolveDelivery: async () => ({
      status: "verified",
      value: { artifact, anchorReceipt: anchorReceipt(logicalAddress, anchoredHash) },
    }),
    verifyAnchorReceipt: async () => ({ disposition: "valid" }),
    verifyDeliverySchema: async () => ({ disposition: "valid" }),
    verifyEncryptedDelivery: async () => ({ disposition: "valid" }),
    resolvePayloadAttestation: async () => {
      if (spec.kind !== "attested-payload" || !artifact.cleartextBytes) {
        return { status: "rejected", reason: "not an attested payload" };
      }
      const record = payloadAttestationRecord(spec, artifact.cleartextBytes);
      const ref = artifact.attestationRef!;
      return {
        status: "verified",
        value: {
          record,
          anchorReceipt: anchorReceipt(ref.anchor.locator, contentHash(record)),
        },
      };
    },
    resolvePayloadVerificationCapability: async () => ({ disposition: "supported" }),
    anchorPayloadAttestation: async ({ ref, recordHash }) => ({
      status: "anchored",
      ref: structuredClone(ref),
      anchorReceipt: anchorReceipt(ref.anchor.locator, recordHash),
    }),
    verifyPayloadAttestationSignature: async () => ({ disposition: "valid" }),
    verifyPayloadMethodProof: async () => ({ disposition: "valid" }),
    verifyEntitlementSignature: async () => ({ disposition: "valid" }),
    evidenceSigner: {
      algorithm: "ed25519",
      signer: SELLER,
      sign: (bytes) => ed25519Sign(bytes, privateKeyFromSeed(SELLER_SEED)),
    },
    auditSourceCommitmentSigner: {
      algorithm: "ed25519",
      signer: SELLER,
      sign: (bytes) => ed25519Sign(bytes, privateKeyFromSeed(SELLER_SEED)),
    },
    verifyEvidenceSignature: async ({ signedBytes, signature, expectedSigner }) => {
      if (signature.algorithm !== "ed25519" || signature.signer !== expectedSigner) {
        return { disposition: "invalid", reason: "unexpected signer or algorithm" };
      }
      const signatureBytes = Uint8Array.from(Buffer.from(signature.value, "base64url"));
      return ed25519Verify(
        signedBytes,
        signatureBytes,
        publicKeyFromSeed(SELLER_SEED),
      )
        ? { disposition: "valid" }
        : { disposition: "invalid", reason: "signature mismatch" };
    },
    verifyAuditSourceCommitmentSignature: async ({
      signedBytes: commitmentBytes,
      signature,
      expectedSigner,
    }) => {
      if (signature.algorithm !== "ed25519" || signature.signer !== expectedSigner) {
        return { disposition: "invalid", reason: "unexpected signer or algorithm" };
      }
      return ed25519Verify(
        commitmentBytes,
        Uint8Array.from(Buffer.from(signature.value, "base64url")),
        publicKeyFromSeed(SELLER_SEED),
      )
        ? { disposition: "valid" }
        : { disposition: "invalid", reason: "signature mismatch" };
    },
    anchorEvidence: async ({ evidence, evidenceHash }) => {
      anchoredEvidence = structuredClone(evidence);
      const locator = "dacs4:test-delivery-evidence:01J8ME0SXKQ4T9V2RC5HJ6WX7D";
      return {
        status: "anchored",
        ref: { anchor: { kind: "storage-program", locator }, contentHash: evidenceHash },
        anchorReceipt: anchorReceipt(locator, evidenceHash, "included"),
      };
    },
    resolveEvidence: async () => anchoredEvidence === undefined
      ? { status: "indeterminate", reason: "evidence is not readable" }
      : { status: "verified", value: structuredClone(anchoredEvidence) },
    nowMs: () => NOW,
  };
  return {
    authorization,
    claim,
    store,
    agreement,
    listing,
    session,
    auditSource,
    artifact,
    request,
    deps,
  };
}

export function singularSignatureHash(record: Record<string, unknown>): string {
  return sha256Hex(canonicalize(Object.fromEntries(
    Object.entries(record).filter(([key]) => key !== "signature"),
  )));
}

export function installPayloadRecord(
  f: Fixture,
  spec: Extract<SellerDeliverableSpec, { kind: "attested-payload" }>,
  record: SellerPayloadAttestationRecord,
): void {
  if (!(f.artifact.cleartextBytes instanceof Uint8Array)) throw new Error("DPA fixture required");
  const recordHash = singularSignatureHash(record as unknown as Record<string, unknown>);
  const methodHash = sha256Hex(canonicalize(spec.verificationMethod!));
  f.artifact.attestationRef = {
    anchor: {
      kind: "storage-program",
      locator: `dacs4:payload-attestation:01J8ME0SXKQ4T9V2RC5HJ6WX7D:${methodHash}:${record.attempt}`,
    },
    contentHash: recordHash,
  };
  f.deps.prepareDelivery = async () => ({
    status: "prepared",
    delivery: {
      artifact: f.artifact,
      payloadAttestationRecord: record,
    },
  });
  f.deps.anchorPayloadAttestation = async ({ ref, recordHash: anchoredHash }) => ({
    status: "anchored",
    ref: structuredClone(ref),
    anchorReceipt: anchorReceipt(ref.anchor.locator, anchoredHash),
  });
  f.deps.resolvePayloadAttestation = async () => ({
    status: "verified",
    value: {
      record: structuredClone(record),
      anchorReceipt: anchorReceipt(f.artifact.attestationRef!.anchor.locator, recordHash),
    },
  });
}

export type EffectName = "payload" | "delivery" | "evidence" | "final";

export interface DurableHarness {
  fixture: Fixture;
  deps: DurableSellerFulfilmentDeps;
  durability: SellerFulfilmentDurability;
  store: FencedSessionStoreV2;
  counts: Record<EffectName, number>;
  fences: Record<EffectName, SellerEffectFence[]>;
  loseAfter: Set<EffectName>;
  committed: Partial<Record<EffectName, unknown>>;
  finalReceipt: { exact: string; bytes: Uint8Array };
}

export function withoutFence<T extends object>(input: T & { fence: SellerEffectFence }): T {
  const rest: T & { fence?: SellerEffectFence } = { ...input };
  delete rest.fence;
  return rest;
}

export function durableHarness(
  spec: SellerDeliverableSpec = { kind: "storage-program", accessModel: "public" },
  options: {
    initiallyConsumed?: boolean;
    store?: FencedSessionStoreV2;
    workerId?: string;
    authorization?: SellerPaymentAuthorization;
  } = {},
): DurableHarness {
  const f = fixture(spec, options.initiallyConsumed ?? false, options.authorization);
  const store = options.store ?? createInMemoryFencedSessionStore();
  const counts: Record<EffectName, number> = {
    payload: 0,
    delivery: 0,
    evidence: 0,
    final: 0,
  };
  const fences: Record<EffectName, SellerEffectFence[]> = {
    payload: [],
    delivery: [],
    evidence: [],
    final: [],
  };
  const loseAfter = new Set<EffectName>();
  const committed: Partial<Record<EffectName, unknown>> = {};
  const finalReceipt = {
    exact: "final-receipt:01J8ME0SXKQ4T9V2RC5HJ6WX7D:1",
    bytes: Uint8Array.from([0, 1, 2, 253, 254, 255]),
  };
  const maybeLose = (name: EffectName): void => {
    if (loseAfter.delete(name)) throw new Error(`${name} response lost after commit`);
  };

  const deps = {
    ...f.deps,
    submitDelivery: async (input) => {
      counts.delivery += 1;
      fences.delivery.push(structuredClone(input.fence));
      const output = await f.deps.submitDelivery(withoutFence(input));
      committed.delivery = structuredClone(output);
      maybeLose("delivery");
      return output;
    },
    ...(f.deps.anchorPayloadAttestation
      ? {
          anchorPayloadAttestation: async (input) => {
            counts.payload += 1;
            fences.payload.push(structuredClone(input.fence));
            const output = await f.deps.anchorPayloadAttestation!(withoutFence(input));
            committed.payload = structuredClone(output);
            maybeLose("payload");
            return output;
          },
        }
      : {}),
    anchorEvidence: async (input) => {
      counts.evidence += 1;
      fences.evidence.push(structuredClone(input.fence));
      const output = await f.deps.anchorEvidence(withoutFence(input));
      committed.evidence = structuredClone(output);
      maybeLose("evidence");
      return output;
    },
  } as DurableSellerFulfilmentDeps;

  const durability: SellerFulfilmentDurability = {
    store,
    workerId: options.workerId ?? "worker-a",
    leaseTtlMs: 60_000,
    leaseNowMs: () => NOW,
    reconcilePayloadAttestation: async () =>
      committed.payload as Awaited<ReturnType<NonNullable<SellerFulfilmentDeps["anchorPayloadAttestation"]>>> ??
        { status: "indeterminate", reason: "payload publication is not yet visible" },
    reconcileDeliverySubmission: async () =>
      committed.delivery as Awaited<ReturnType<SellerFulfilmentDeps["submitDelivery"]>> ??
        { status: "indeterminate", reason: "delivery submission is not yet visible" },
    reconcileEvidencePublication: async () =>
      committed.evidence as Awaited<ReturnType<SellerFulfilmentDeps["anchorEvidence"]>> ??
        { status: "indeterminate", reason: "evidence publication is not yet visible" },
    publishFinalSessionReceipt: async (input) => {
      counts.final += 1;
      fences.final.push(structuredClone(input.fence));
      const output: SellerFinalSessionReceiptResult = {
        status: "recorded",
        receipt: structuredClone(finalReceipt),
      };
      committed.final = structuredClone(output);
      maybeLose("final");
      return output;
    },
    reconcileFinalSessionReceipt: async () =>
      committed.final as SellerFinalSessionReceiptResult ??
        { status: "indeterminate", reason: "final receipt is not yet visible" },
  };
  return {
    fixture: f,
    deps,
    durability,
    store,
    counts,
    fences,
    loseAfter,
    committed,
    finalReceipt,
  };
}
