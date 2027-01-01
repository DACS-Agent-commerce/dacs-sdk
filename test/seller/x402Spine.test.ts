import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
const revision = vi.hoisted(() => ({ phaseOneWire: false }));
vi.mock("../../src/wire/revision.js", () => revision);
import * as privateStore from "../../src/filesystem/privateStore.js";
import { createFsX402PaywallSettlementStore } from "../../src/rails/x402PaywallSettlementFs.js";
import { crashFulfilmentWorker } from "../helpers/fulfilmentCrash.js";

import type {
  AnchorReceipt,
  AttestationRef,
  IdentityBundle,
  Listing,
  PaymentRailRef,
} from "../../src/artifacts/index.js";
import { isListing } from "../../src/artifacts/validators.js";
import { createInMemoryFencedSessionStore } from "../../src/agent/fencedSessionStore.js";
import type {
  DurableSellerFulfilmentDeps,
  SellerFinalSessionReceiptResult,
  SellerFulfilmentDurability,
} from "../../src/agent/runDurableFulfilmentCore.js";
import { resumeDeliveryFinalisation } from "../../src/agent/runDurableFulfilmentCore.js";
import type {
  SellerDeliverableSpec,
  SellerDeliveredArtifact,
  SellerFulfilmentAgreement,
  SellerFulfilmentListing,
  SellerFulfilmentSessionRecord,
  SignedSellerDeliveryEvidence,
} from "../../src/agent/runFulfilmentCore.js";
import { canonicalize, contentHash, sha256Hex } from "../../src/canonical/index.js";
import {
  ed25519Sign,
  ed25519Verify,
  privateKeyFromSeed,
  publicKeyFromSeed,
} from "../../src/crypto/index.js";
import { identityBundleHash } from "../../src/identity/index.js";
import type {
  X402PaywallAuthorizationContext,
  X402PaywallExpectedTerms,
  X402PaywallFulfilmentContext,
  X402PaywallHttpAdapter,
  X402PaywallPaymentPayload,
  X402PaywallPaymentRequirements,
  X402PaywallPreSettlementContext,
  X402PaywallSettlementIntent,
  X402PaywallSettlementLoad,
  X402PaywallSettlementOutcome,
  X402PaywallSettlementResult,
  X402PaywallSettlementStore,
} from "../../src/rails/x402Paywall.js";
import {
  x402PaywallCore,
  x402PaywallSettlementKey,
} from "../../src/rails/x402Paywall.js";
import {
  createInMemorySellerReceiptStore,
  x402Eip3009Nonce,
  type CommittedAgreementResolution,
  type SellerListingAtCommitResolution,
  type SellerPaymentAuthorization,
  type SellerPaymentIntakeDeps,
  type SellerX402RailDefinition,
  type X402TransferObservation,
} from "../../src/seller/paymentIntake.js";
import {
  SELLER_FULFILMENT_VET_MODES,
  type SellerFulfilmentVetMode,
} from "../../src/seller/fulfilmentAuditSource.js";
import {
  createX402SellerSpine,
  type X402SellerCommittedSessionScope,
  type X402SellerPaymentPermitAuthorization,
  type X402SellerSpine,
  type X402SellerSpineOptions,
} from "../../src/seller/x402Spine.js";

const JOB_ID = "01J8ME0SXKQ4T9V2RC5HJ6WX7D";
const PAYMENT_PHASE_INDEX = 2;
const DELIVERY_PHASE_INDEX = 3;
const BUYER = "did:example:buyer";
const SELLER = "did:example:seller";
const PAYER = `0x${"11".repeat(20)}`;
const PAYEE = `0x${"22".repeat(20)}`;
const ASSET = `0x${"33".repeat(20)}`;
const EVM_TX = `0x${"cd".repeat(32)}`;
const HTTP_RESOURCE = "https://seller.example/pay/order";
const NOW = 6_000;
const SELLER_SEED = new Uint8Array(32).fill(17);

const expected: X402PaywallExpectedTerms = {
  network: "eip155:84532",
  payTo: PAYEE,
  amount: "2500000",
  asset: ASSET,
  eip712: { name: "USD Coin", version: "2" },
};

const requirements: X402PaywallPaymentRequirements = {
  scheme: "exact",
  network: expected.network,
  asset: expected.asset,
  amount: expected.amount,
  payTo: expected.payTo,
  maxTimeoutSeconds: 60,
  extra: { name: expected.eip712.name, version: expected.eip712.version },
};

const paymentPayload: X402PaywallPaymentPayload = {
  x402Version: 2,
  accepted: structuredClone(requirements),
  payload: {
    authorization: {
      from: PAYER,
      to: PAYEE,
      value: expected.amount,
      nonce: x402Eip3009Nonce(JOB_ID, PAYMENT_PHASE_INDEX),
    },
  },
};

function identity(primary: string, extraClaim?: string): IdentityBundle {
  const refs = extraClaim ? [primary, extraClaim] : [primary];
  return {
    bundleVersion: "1",
    presentedBy: primary,
    presentedAt: 100,
    claims: refs.map((ref) => ({ ref })),
    presentation: {
      kind: "per-claim",
      signatures: refs.map((ref) => ({ ref, signature: "c2ln" })),
    },
  };
}

function adapter(): X402PaywallHttpAdapter {
  return Object.freeze({
    getHeader: () => "payment-header",
    getMethod: () => "GET",
    getPath: () => `/deliver/${JOB_ID}`,
    getUrl: () => HTTP_RESOURCE,
    getAcceptHeader: () => "application/json",
    getUserAgent: () => "x402-spine-test",
  });
}

function anchorReceipt(logicalAddress: string, hash: string): AnchorReceipt {
  return {
    receiptVersion: "1",
    substrate: "test-sr2",
    finalityProfile: "test-final",
    logicalAddress,
    nativeAddress: `native:${logicalAddress}`,
    contentHash: hash,
    transactionRef: { kind: "test", value: `tx:${hash}` },
    writer: SELLER,
    state: "included",
    observationDisposition: "established",
    observedAt: NOW,
    blockRef: { id: `block:${hash}`, height: "100", timestamp: NOW },
    evidence: { kind: "test-proof", value: `proof:${hash}` },
  };
}

interface TestSettlementStore extends X402PaywallSettlementStore {
  retain(
    intent: X402PaywallSettlementIntent,
    outcome: X402PaywallSettlementOutcome,
  ): void;
}

function settlementStore(): TestSettlementStore {
  let retained: X402PaywallSettlementLoad = { status: "absent" };
  return {
    load: async () => structuredClone(retained),
    claim: async (intent) => {
      if (retained.status === "absent") {
        retained = { status: "held", intent: structuredClone(intent) };
        return { status: "claimed", intent: structuredClone(intent) };
      }
      if (canonicalize(retained.intent) !== canonicalize(intent)) {
        return { status: "conflict" };
      }
      return retained.status === "held"
        ? { status: "held", intent: structuredClone(retained.intent) }
        : {
            status: retained.status,
            intent: structuredClone(retained.intent),
            outcome: structuredClone(retained.outcome),
          };
    },
    recordOutcome: async ({ settlementKey, bindingHash, outcome }) => {
      if (retained.status !== "held" ||
          retained.intent.settlementKey !== settlementKey ||
          retained.intent.bindingHash !== bindingHash) return { status: "conflict" };
      retained = outcome.status === "settled"
        ? {
            status: "settled",
            intent: structuredClone(retained.intent),
            outcome: structuredClone(outcome),
          }
        : {
            status: "failed",
            intent: structuredClone(retained.intent),
            outcome: structuredClone(outcome),
          };
      return {
        status: retained.status,
        intent: structuredClone(retained.intent),
        outcome: structuredClone(retained.outcome),
      };
    },
    retain(intent, outcome) {
      retained = {
        status: "settled",
        intent: structuredClone(intent),
        outcome: structuredClone(outcome) as Extract<
          X402PaywallSettlementOutcome,
          { status: "settled" }
        >,
      };
    },
  };
}

/** A host that sells an entitlement of one second. A test moves its clock and says what it hands in. */
interface EntitlementHost {
  now: number;
  startsAt: number;
  lastUpdatedAt?: number;
  blockTime?: number;
  /** Run when the verifier answers, when the permit was used, and when the delivery arrives. */
  verified?: () => void;
  permitUsed?: () => void;
  arrived?: () => void;
}

interface Harness {
  spine: X402SellerSpine<{ delivered: boolean }>;
  preContext: X402PaywallPreSettlementContext;
  authorizationContext(
    sessionAuthorization: unknown,
  ): X402PaywallAuthorizationContext;
  fulfilmentContext(
    authorization: X402SellerPaymentPermitAuthorization,
  ): X402PaywallFulfilmentContext<X402SellerPaymentPermitAuthorization>;
  resolvedScope: X402SellerCommittedSessionScope;
  installAuthorization(authorization: SellerPaymentAuthorization): void;
  retainSettlement(sessionAuthorization: unknown): void;
  /** Sends one request to the paywall, with the order's payment unless another one, or null for none, is given. */
  runThroughPaywallCore(payment?: X402PaywallPaymentPayload | null): Promise<unknown>;
  setObservation(observation: X402TransferObservation): void;
  resumeFinalisation(authorization: X402SellerPaymentPermitAuthorization): Promise<unknown>;
  counts: { delivery: number; evidence: number; final: number; render: number };
  /** How often the payment server was asked for its answer to a request, and to settle a payment. */
  asked: { request: number; settlement: number };
}

function makeHarness(
  options: {
    deliveryReady?: boolean;
    sellerVerifiesOwnRecord?: true;
    vetMode?: SellerFulfilmentVetMode;
    entitlement?: EntitlementHost;
    settlementStore?: X402PaywallSettlementStore;
    saveOpenOrderReason?: X402SellerSpineOptions["saveOpenOrderReason"];
  } = {},
): Harness {
  const { entitlement } = options;
  const now = () => entitlement?.now ?? NOW;
  const buyerBundle = identity(BUYER, `cci-xm:evm:base:${PAYER}`);
  const sellerBundle = identity(SELLER);
  const railRef: PaymentRailRef = {
    railId: "x402:default",
    railVersion: 1,
    parameters: { httpResource: HTTP_RESOURCE },
  };
  const rail: SellerX402RailDefinition = {
    railVersion: 1,
    railId: railRef.railId,
    railType: "x402",
    asset: {
      kind: "erc20",
      chainId: 84532,
      contract: ASSET,
      symbol: "USDC",
      decimals: 6,
    },
    network: { kind: "x402-resource", resourceBaseUrl: "https://seller.example/pay" },
    phaseHandler: "pay-x402",
    parameters: { finalityBlocks: 3 },
    availability: "live",
  };
  const deliverable: SellerDeliverableSpec = entitlement
    ? { kind: "entitlement", durationSec: 1, renewable: false }
    : { kind: "storage-program", accessModel: "public" };
  const listing: Listing = {
    dacsVersion: "1",
    listingVersion: 4,
    listingId: "listing-x402-spine",
    seller: {
      identity: sellerBundle,
      displayName: "Seller",
      publicEndpoint: "https://seller.example/engage",
    },
    offering: {
      title: "Atomic delivery",
      description: "One verified deliverable",
      category: "software",
      tags: ["test"],
      deliverable,
    },
    buyerRequirement: { requirementVersion: "1", required: [] },
    pipeline: [
      { kind: "negotiate-fixed-price" },
      { kind: "commit-payee-bound-agreement" },
      { kind: "pay-x402", parameters: { rail: railRef.railId } },
      { kind: entitlement ? "deliver-entitlement" : "deliver-storage-program" },
    ],
    pricing: { kind: "fixed", price: { amount: "2.5", currency: "USDC" } },
    acceptedRails: [railRef],
    terms: { deadlineSecAfterCommit: 9 },
    validity: { notBefore: 0, notAfter: 20_000 },
    signature: { algorithm: "ed25519", signer: SELLER, value: "c2ln" },
  };
  if (!isListing(listing)) throw new Error("x402 spine fixture Listing is malformed");
  const listingRef = {
    listingId: listing.listingId,
    version: listing.listingVersion,
    contentHash: contentHash(listing as unknown as Record<string, unknown>),
  };
  const agreement: Record<string, unknown> = {
    payeeBoundAgreementVersion: "1",
    jobId: JOB_ID,
    listingRef,
    parties: [
      {
        role: "buyer",
        bundleHash: identityBundleHash(buyerBundle),
        primaryClaim: BUYER,
        vetRecordRef: {
          anchor: {
            kind: "storage-program",
            locator: `dacs2:composite:${JOB_ID}:did%3Aexample%3Abuyer`,
          },
          contentHash: "01".repeat(32),
        },
      },
      {
        role: "seller",
        bundleHash: identityBundleHash(sellerBundle),
        primaryClaim: SELLER,
        vetRecordRef: {
          anchor: {
            kind: "storage-program",
            locator: `dacs2:composite:${JOB_ID}:did%3Aexample%3Aseller`,
          },
          contentHash: "02".repeat(32),
        },
      },
    ],
    terms: {
      deliverable: {
        deliverableType: deliverable.kind,
        hash: sha256Hex(canonicalize(deliverable)),
      },
      price: { amount: "2.5", currency: "USDC" },
      rail: railRef,
      deadline: 10_000,
      payoutBindings: [{
        railId: railRef.railId,
        phaseIndex: PAYMENT_PHASE_INDEX,
        payeeAddress: PAYEE,
      }],
    },
    derivedFromPattern: "fixed-price",
    generatedAt: 500,
    signatures: [
      {
        party: BUYER,
        algorithm: "ed25519",
        value: Buffer.alloc(64, 1).toString("base64url"),
      },
      {
        party: SELLER,
        algorithm: "ed25519",
        value: Buffer.alloc(64, 2).toString("base64url"),
      },
    ],
  };
  const buyerVetRef = structuredClone(
    (agreement.parties as Array<{ vetRecordRef: AttestationRef }>)[0]!.vetRecordRef,
  );
  const sellerVetRef = structuredClone(
    (agreement.parties as Array<{ vetRecordRef: AttestationRef }>)[1]!.vetRecordRef,
  );
  if (options.sellerVerifiesOwnRecord) sellerVetRef.signer = SELLER;
  const agreementHash = contentHash(agreement);
  const commitmentRef = `dacs3:commit:${JOB_ID}`;
  const commitmentContentHash = "cd".repeat(32);
  const committed: Extract<CommittedAgreementResolution, { disposition: "verified" }> = {
    disposition: "verified",
    agreement,
    agreementHash,
    commitment: {
      finality: "finalized",
      ref: commitmentRef,
      contentHash: commitmentContentHash,
      jobId: JOB_ID,
      agreementHash,
      listingRef,
      committedAt: 1_000,
      signer: SELLER,
    },
    railRegistryVersion: 7,
  };

  const receiptObject = {
    success: true,
    transaction: EVM_TX,
    network: expected.network,
    payer: PAYER,
    amount: expected.amount,
  };
  const responseHeader = Buffer.from(JSON.stringify(receiptObject)).toString("base64");
  const paymentReceiptHash = sha256Hex(canonicalize(receiptObject));
  const paymentClaim = {
    kind: "pay-x402" as const,
    protocolVersion: "2",
    responseHeader: { name: "PAYMENT-RESPONSE" as const, value: responseHeader },
    httpResource: HTTP_RESOURCE,
    paymentReceiptHash,
    settlementTxHash: EVM_TX,
    chainId: 84532,
  };
  let observation: X402TransferObservation = {
    status: "finalized",
    chainId: 84532,
    txHash: EVM_TX,
    logIndex: 2,
    payer: PAYER,
    payee: PAYEE,
    amountBaseUnits: expected.amount,
    asset: { contract: ASSET, symbol: "USDC", decimals: 6 },
    confirmations: 3,
    includedAt: 4_000,
    finalityObservedAt: 5_000,
    sessionBinding: {
      kind: "eip3009",
      nonce: x402Eip3009Nonce(JOB_ID, PAYMENT_PHASE_INDEX),
    },
  };
  const listingResolution: SellerListingAtCommitResolution = {
    rawListing: listing as unknown as Record<string, unknown>,
    validation: {
      disposition: "verified",
      step: 9,
      reason: "verified",
      listing,
      listingContentHash: listingRef.contentHash,
      revocation: "absent",
      railResolution: { disposition: "verified", reason: "verified" },
    },
  };
  const permits = createInMemorySellerReceiptStore();
  const receiptStore: typeof permits = {
    ...permits,
    consumePermit: async (...input) => {
      const used = await permits.consumePermit(...input);
      entitlement?.permitUsed?.();
      return used;
    },
  };
  const paymentIntakeDeps: Omit<SellerPaymentIntakeDeps, "receiptStore"> = {
    resolveCommittedAgreement: async () => committed,
    resolveListingAtCommit: async () => listingResolution,
    resolveRail: async ({ railRegistryVersion }) => ({
      disposition: "verified",
      rail,
      railRegistryVersion,
    }),
    resolveIdentityBundle: async (hash) => ({
      disposition: "verified",
      bundle: hash === identityBundleHash(buyerBundle) ? buyerBundle : sellerBundle,
    }),
    resolvePayerAddress: async () => ({ disposition: "verified", address: PAYER }),
    resolvePayeeDestination: async () => ({
      disposition: "bound",
      address: PAYEE,
      tier: 3,
    }),
    observeDemosTransfer: async () => ({ status: "not-found" }),
    observeX402Transfer: async () => observation,
    verifyX402ReceiptExtensions: async () => ({ disposition: "pass" }),
    classifyX402SettlementChain: async () => ({ disposition: "l2" }),
  };

  const fulfilmentListing: SellerFulfilmentListing = {
    pin: structuredClone(listingRef),
    sellerPrimaryClaim: SELLER,
    pipeline: structuredClone(listing.pipeline),
    deliverable,
    buyerRequirement: structuredClone(listing.buyerRequirement),
  };
  const fulfilmentAgreement: SellerFulfilmentAgreement = {
    artifactKind: "payee-bound",
    ref: `agreement:${JOB_ID}`,
    contentHash: agreementHash,
    jobId: JOB_ID,
    listingPin: structuredClone(listingRef),
    buyer: {
      primaryClaim: BUYER,
      bundleHash: identityBundleHash(buyerBundle),
      vetRecordRef: structuredClone(buyerVetRef),
      storageAddress: "demos-address-buyer",
    },
    seller: {
      primaryClaim: SELLER,
      bundleHash: identityBundleHash(sellerBundle),
      vetRecordRef: structuredClone(sellerVetRef),
    },
    deliverableRef: {
      deliverableType: deliverable.kind,
      hash: sha256Hex(canonicalize(deliverable)),
    },
    commitment: {
      status: "finalized",
      ref: commitmentRef,
      agreementHash,
      recordContentHash: commitmentContentHash,
      finalizedAt: 1_000,
      signer: SELLER,
    },
  };
  const handedIn = (): SellerDeliveredArtifact => {
    if (!entitlement) {
      return {
        kind: "deliver-storage-program",
        cleartextPayload: { answer: 42 },
        anchoredValue: { answer: 42 },
        access: { model: "public" },
      };
    }
    const record = {
      entitlementVersion: "1",
      jobId: JOB_ID,
      grantee: BUYER,
      grantor: SELLER,
      startsAt: entitlement.startsAt,
      endsAt: entitlement.startsAt + 1_000,
      scope: { service: "analysis" },
      renewable: false,
      renewalSeq: 0,
      signature: { algorithm: "ed25519", signer: SELLER, value: "c2ln" },
    };
    return { kind: "deliver-entitlement", cleartextPayload: record, anchoredValue: structuredClone(record) };
  };
  const logicalAddress = entitlement
    ? `dacs4:entitlement:${JOB_ID}:0`
    : `dacs4:deliverable:${JOB_ID}`;
  const deliveredHash = () => entitlement
    ? contentHash(handedIn().anchoredValue as Record<string, unknown>)
    : sha256Hex(canonicalize(handedIn().anchoredValue));
  let activeAuthorization: SellerPaymentAuthorization | undefined;
  let submitted = false;
  let arrivedAt = NOW;
  let anchoredEvidence: SignedSellerDeliveryEvidence | undefined;
  const counts = { delivery: 0, evidence: 0, final: 0, render: 0 };
  const asked = { request: 0, settlement: 0 };

  function sessionRecord(): SellerFulfilmentSessionRecord {
    const paymentTxRefs = activeAuthorization?.evidenceInput.paymentTxRefs ?? [{
      kind: "x402-event" as const,
      httpResource: HTTP_RESOURCE,
      paymentReceiptHash,
      settlementTxHash: EVM_TX.slice(2),
      chainId: 84532,
      logIndex: 2,
      protocolVersion: "2",
    }];
    const paymentEvidenceHash = activeAuthorization?.evidenceHash ?? sha256Hex(
      canonicalize({
        evidenceVersion: "1",
        jobId: JOB_ID,
        phase: "pay-x402",
        outcome: "success",
        paymentTxRefs,
        paymentAmount: { amount: "2.5", currency: "USDC" },
        settlementFinality: {
          model: "block-depth",
          finalityBlocks: 3,
          finalityObservedAt:
            observation.status === "finalized" ? observation.finalityObservedAt : 5_000,
        },
        observedAt:
          observation.status === "finalized" ? observation.finalityObservedAt : 5_000,
      }),
    );
    const agreementAttestationRef: AttestationRef = {
      anchor: { kind: "storage-program", locator: fulfilmentAgreement.ref },
      contentHash: agreementHash,
    };
    const commitmentAttestationRef: AttestationRef = {
      anchor: { kind: "storage-program", locator: commitmentRef },
      contentHash: commitmentContentHash,
    };
    const paymentAttestationRef: AttestationRef = {
      anchor: {
        kind: "storage-program",
        locator: `dacs4:payment:${JOB_ID}:x402%3Adefault:${PAYMENT_PHASE_INDEX}`,
      },
      contentHash: paymentEvidenceHash,
    };
    const negotiationContext = {
      "negotiate-fixed-price": {
        agreementHash,
        agreementRef: agreementAttestationRef,
      },
    };
    const commitmentReceipt = anchorReceipt(commitmentRef, commitmentContentHash);
    commitmentReceipt.state = "finalized";
    commitmentReceipt.blockRef!.timestamp = 1_000;
    const commitmentContext = {
      "commit-payee-bound-agreement": {
        agreementHash,
        anchorTxRef: {
          kind: "storage-program" as const,
          address: `native:${commitmentRef}`,
          writeTxHash: "7".repeat(64),
        },
        anchorReceipt: commitmentReceipt,
        committedAt: 1_000,
      },
    };
    return {
      recordVersion: "1",
      jobId: JOB_ID,
      state: "settle-pending",
      listingRef: structuredClone(listingRef),
      parties: [
        {
          role: "buyer",
          bundleHash: identityBundleHash(buyerBundle),
          primaryClaim: BUYER,
          vetRecordRef: structuredClone(buyerVetRef),
        },
        {
          role: "seller",
          bundleHash: identityBundleHash(sellerBundle),
          primaryClaim: SELLER,
          vetRecordRef: structuredClone(sellerVetRef),
        },
        {
          role: "orchestrator",
          bundleHash: identityBundleHash(sellerBundle),
          primaryClaim: SELLER,
        },
      ],
      pipeline: structuredClone(listing.pipeline),
      phaseResults: [
        {
          index: 0,
          step: structuredClone(listing.pipeline[0]!),
          invokedAt: 500,
          result: {
            ok: true,
            contextDelta: structuredClone(negotiationContext),
            attestationRef: agreementAttestationRef,
          },
          contextDelta: structuredClone(negotiationContext),
        },
        {
          index: 1,
          step: structuredClone(listing.pipeline[1]!),
          invokedAt: 1_000,
          result: {
            ok: true,
            contextDelta: structuredClone(commitmentContext),
            attestationRef: commitmentAttestationRef,
            anchorReceipt: commitmentReceipt,
            txRefs: [structuredClone(commitmentContext["commit-payee-bound-agreement"].anchorTxRef)],
          },
          contextDelta: structuredClone(commitmentContext),
        },
        {
          index: PAYMENT_PHASE_INDEX,
          step: structuredClone(listing.pipeline[PAYMENT_PHASE_INDEX]!),
          invokedAt: 5_000,
          result: {
            ok: true,
            txRefs: structuredClone(paymentTxRefs),
            contextDelta: {},
            attestationRef: paymentAttestationRef,
          },
          contextDelta: {},
        },
      ],
      startedAt: 100,
      lastUpdatedAt: entitlement?.lastUpdatedAt ?? 5_500,
      recipeRegistryVersion: 3,
      railRegistryVersion: 7,
    };
  }

  function auditSource() {
    const session = sessionRecord();
    const paymentRef = session.phaseResults[PAYMENT_PHASE_INDEX]!.result.attestationRef!;
    return {
      status: "verified" as const,
      value: {
        sourceVersion: "1" as const,
        session,
        artifacts: {
          agreementCommitment: {
            anchor: { kind: "storage-program" as const, locator: commitmentRef },
            contentHash: commitmentContentHash,
          },
          vetRecords: [structuredClone(buyerVetRef), structuredClone(sellerVetRef)],
          vetRequirements: [
            {
              vetRecordRef: structuredClone(buyerVetRef),
              evaluatedParty: BUYER,
              requirement: structuredClone(listing.buyerRequirement),
              verifier: SELLER,
              freshness: [],
              dealSpecific: [],
            },
            {
              vetRecordRef: structuredClone(sellerVetRef),
              evaluatedParty: SELLER,
              requirement: { requirementVersion: "1" as const, required: [] },
              verifier: options.sellerVerifiesOwnRecord ? SELLER : BUYER,
              freshness: [],
              dealSpecific: [],
            },
          ],
          settlementEvidence: [structuredClone(paymentRef)],
        },
        provenanceProfile: "dacs-sdk-operational-v1" as const,
      },
    };
  }

  const baseFulfilmentDeps = {
    auditSourceProfile: "v2" as const,
    resolveAgreement: async () => ({ status: "verified" as const, value: fulfilmentAgreement }),
    resolveListing: async () => ({ status: "verified" as const, value: fulfilmentListing }),
    resolveAuditSource: async () => auditSource(),
    prepareDelivery: async () => ({
      status: "prepared" as const,
      delivery: { artifact: handedIn() },
    }),
    submitDelivery: async (
      _input: Parameters<DurableSellerFulfilmentDeps["submitDelivery"]>[0],
    ) => {
      counts.delivery += 1;
      submitted = true;
      entitlement?.arrived?.();
      arrivedAt = now();
      return { status: "accepted" as const, reconciliationId: `delivery:${JOB_ID}` };
    },
    reconcileDelivery: async () => submitted
      ? {
          status: "complete" as const, reconciliationId: `delivery:${JOB_ID}`,
          observedAt: entitlement?.blockTime ?? arrivedAt,
          ...(entitlement?.blockTime === undefined ? {} : { blockNumber: 101 }),
        }
      : { status: "absent" as const, reason: "authoritative absence" },
    resolveDelivery: async () => {
      const receipt = anchorReceipt(logicalAddress, deliveredHash());
      const timestamp = entitlement?.blockTime;
      return {
        status: "verified" as const,
        value: {
          artifact: handedIn(),
          // The second read names the block of the first one.
          anchorReceipt: timestamp === undefined
            ? receipt
            : { ...receipt, blockRef: { ...receipt.blockRef!, height: "101", timestamp } },
        },
      };
    },
    verifyAnchorReceipt: async () => ({ disposition: "valid" as const }),
    verifyDeliverySchema: async () => ({ disposition: "valid" as const }),
    verifyEncryptedDelivery: async () => ({ disposition: "valid" as const }),
    verifyEntitlementSignature: async () => {
      entitlement?.verified?.();
      return { disposition: "valid" as const };
    },
    evidenceSigner: {
      algorithm: "ed25519" as const,
      signer: SELLER,
      sign: (bytes: Uint8Array) => ed25519Sign(bytes, privateKeyFromSeed(SELLER_SEED)),
    },
    auditSourceCommitmentSigner: {
      algorithm: "ed25519" as const,
      signer: SELLER,
      sign: (bytes: Uint8Array) => ed25519Sign(bytes, privateKeyFromSeed(SELLER_SEED)),
    },
    verifyEvidenceSignature: async ({
      signedBytes,
      signature,
      expectedSigner,
    }: Parameters<DurableSellerFulfilmentDeps["verifyEvidenceSignature"]>[0]) => {
      if (signature.algorithm !== "ed25519" || signature.signer !== expectedSigner) {
        return { disposition: "invalid" as const, reason: "unexpected evidence signer" };
      }
      return ed25519Verify(
        signedBytes,
        Uint8Array.from(Buffer.from(signature.value, "base64url")),
        publicKeyFromSeed(SELLER_SEED),
      )
        ? { disposition: "valid" as const }
        : { disposition: "invalid" as const, reason: "evidence signature mismatch" };
    },
    verifyAuditSourceCommitmentSignature: async ({
      signedBytes,
      signature,
      expectedSigner,
    }: Parameters<
      DurableSellerFulfilmentDeps["verifyAuditSourceCommitmentSignature"]
    >[0]) => {
      if (signature.algorithm !== "ed25519" || signature.signer !== expectedSigner) {
        return { disposition: "invalid" as const, reason: "unexpected audit signer" };
      }
      return ed25519Verify(
        signedBytes,
        Uint8Array.from(Buffer.from(signature.value, "base64url")),
        publicKeyFromSeed(SELLER_SEED),
      )
        ? { disposition: "valid" as const }
        : { disposition: "invalid" as const, reason: "audit signature mismatch" };
    },
    anchorEvidence: async ({ evidence, evidenceHash }: Parameters<
      DurableSellerFulfilmentDeps["anchorEvidence"]
    >[0]) => {
      counts.evidence += 1;
      anchoredEvidence = structuredClone(evidence);
      const locator = `dacs4:delivery-evidence:${JOB_ID}`;
      return {
        status: "anchored" as const,
        ref: { anchor: { kind: "storage-program" as const, locator }, contentHash: evidenceHash },
        anchorReceipt: anchorReceipt(locator, evidenceHash),
      };
    },
    resolveEvidence: async () => anchoredEvidence
      ? { status: "verified" as const, value: structuredClone(anchoredEvidence) }
      : { status: "indeterminate" as const, reason: "evidence unavailable" },
    nowMs: now,
  } satisfies Omit<DurableSellerFulfilmentDeps, "receiptStore">;

  let durableDelivery: Awaited<ReturnType<DurableSellerFulfilmentDeps["submitDelivery"]>>;
  let durableEvidence: Awaited<ReturnType<DurableSellerFulfilmentDeps["anchorEvidence"]>>;
  let durableFinal: SellerFinalSessionReceiptResult | undefined;
  const durability: SellerFulfilmentDurability = {
    store: createInMemoryFencedSessionStore(),
    workerId: "seller-spine-worker",
    leaseTtlMs: 60_000,
    leaseNowMs: now,
    reconcilePayloadAttestation: async () => ({
      status: "absent",
      reason: "payload publication is not used",
    }),
    reconcileDeliverySubmission: async () => durableDelivery ?? {
      status: "absent",
      reason: "delivery was not submitted",
    },
    reconcileEvidencePublication: async () => durableEvidence ?? {
      status: "absent",
      reason: "evidence was not published",
    },
    publishFinalSessionReceipt: async () => {
      counts.final += 1;
      durableFinal = { status: "recorded", receipt: { id: `final:${JOB_ID}` } };
      return durableFinal;
    },
    reconcileFinalSessionReceipt: async () => durableFinal ?? {
      status: "absent",
      reason: "final receipt was not published",
    },
  };
  const fulfilmentDeps: Omit<DurableSellerFulfilmentDeps, "receiptStore"> = {
    ...baseFulfilmentDeps,
    vetMode: options.vetMode,
    submitDelivery: async (input) => {
      const result = await baseFulfilmentDeps.submitDelivery(input);
      durableDelivery = structuredClone(result);
      return result;
    },
    anchorEvidence: async (input) => {
      const result = await baseFulfilmentDeps.anchorEvidence(input);
      durableEvidence = structuredClone(result);
      return result;
    },
  };

  const resolvedScope: X402SellerCommittedSessionScope = {
    scopeVersion: "1",
    jobId: JOB_ID,
    paymentPhaseIndex: PAYMENT_PHASE_INDEX,
    deliveryPhaseIndex: DELIVERY_PHASE_INDEX,
    payer: PAYER,
    payerPayingKey: `cci-xm:evm:base:${PAYER}`,
    httpResource: HTTP_RESOURCE,
    railId: railRef.railId,
    railRegistryVersion: 7,
    agreementRef: fulfilmentAgreement.ref,
    agreementHash,
    listingRef: structuredClone(listingRef),
    commitmentRef,
    commitmentContentHash,
    commitmentFinalizedAt: 1_000,
    expected: structuredClone(expected),
  };
  const retainedSettlementStore = settlementStore();
  const spine = createX402SellerSpine({
    saveOpenOrderReason: options.saveOpenOrderReason,
    settlementStore: options.settlementStore ?? retainedSettlementStore,
    reconcileSettlement: async () => ({ status: "pending", reason: "not used" }),
    receiptStore,
    resolveCommittedSession: async () => ({
      disposition: "verified",
      session: structuredClone(resolvedScope),
    }),
    paymentIntakeDeps,
    fulfilmentDeps,
    fulfilmentDurability: durability,
    ...(options.deliveryReady
      ? {
          deliveryReady: {
            renderResponse: async () => {
              counts.render += 1;
              return {
                status: 200,
                headers: { "content-type": "application/json" },
                body: { delivered: true },
              };
            },
          },
        }
      : {}),
    renderResponse: async () => {
      counts.render += 1;
      return {
        status: 200,
        headers: { "content-type": "application/json" },
        body: { delivered: true },
      };
    },
  });
  const request = adapter();
  const preContext: X402PaywallPreSettlementContext = {
    jobId: JOB_ID,
    phaseIndex: PAYMENT_PHASE_INDEX,
    payer: PAYER,
    request,
    paymentPayload: structuredClone(paymentPayload),
    paymentRequirements: structuredClone(requirements),
    expected: structuredClone(expected),
  };
  const settlement: X402PaywallSettlementResult & { success: true } = {
    success: true,
    transaction: EVM_TX,
    network: expected.network,
    payer: PAYER,
    amount: expected.amount,
    headers: { "PAYMENT-RESPONSE": responseHeader },
    requirements: structuredClone(requirements),
  };
  return {
    spine,
    preContext,
    authorizationContext: (sessionAuthorization) => ({
      jobId: JOB_ID,
      phaseIndex: PAYMENT_PHASE_INDEX,
      payer: PAYER,
      request,
      sessionAuthorization,
      paymentClaim: structuredClone(paymentClaim),
      settlement: structuredClone(settlement),
    }),
    fulfilmentContext: (authorization) => ({
      jobId: JOB_ID,
      phaseIndex: PAYMENT_PHASE_INDEX,
      idempotencyKey: "transport-only-key",
      payer: PAYER,
      request,
      paymentPayload: structuredClone(paymentPayload),
      paymentRequirements: structuredClone(requirements),
      paymentClaim: structuredClone(paymentClaim),
      settlement: structuredClone(settlement),
      authorization,
    }),
    resolvedScope,
    installAuthorization(value) {
      activeAuthorization = structuredClone(value);
    },
    retainSettlement(sessionAuthorization) {
      const intentCore = {
        intentVersion: "2" as const,
        settlementKey: x402PaywallSettlementKey({
          jobId: JOB_ID,
          phaseIndex: PAYMENT_PHASE_INDEX,
        }),
        jobId: JOB_ID,
        phaseIndex: PAYMENT_PHASE_INDEX,
        httpResource: HTTP_RESOURCE,
        payer: PAYER,
        paymentHeader: "payment-header",
        paymentPayload: structuredClone(paymentPayload),
        paymentRequirements: structuredClone(requirements),
        sessionAuthorization: structuredClone(sessionAuthorization),
      };
      const intent: X402PaywallSettlementIntent = {
        ...intentCore,
        bindingHash: sha256Hex(canonicalize(intentCore)),
      };
      retainedSettlementStore.retain(intent, {
        status: "settled",
        settlement: structuredClone(settlement),
      });
    },
    runThroughPaywallCore(payment = paymentPayload) {
      const encodedPayload = payment ? Buffer.from(JSON.stringify(payment)).toString("base64") : undefined;
      const request: X402PaywallHttpAdapter = Object.freeze({
        getHeader: (name: string) => name.toUpperCase() === "PAYMENT-SIGNATURE"
          ? encodedPayload
          : undefined,
        getMethod: () => "GET",
        getPath: () => new URL(HTTP_RESOURCE).pathname,
        getUrl: () => HTTP_RESOURCE,
        getAcceptHeader: () => "application/json",
        getUserAgent: () => "x402-spine-core-integration",
      });
      return x402PaywallCore({
        jobId: JOB_ID,
        phaseIndex: PAYMENT_PHASE_INDEX,
        request,
      }, {
        server: {
          initialize: async () => undefined,
          processHTTPRequest: async () => {
            asked.request += 1;
            return payment
              ? {
                  type: "payment-verified" as const,
                  cancellationDispatcher: { cancel: async () => undefined },
                  paymentPayload: structuredClone(payment),
                  paymentRequirements: structuredClone(requirements),
                }
              : { type: "payment-error" as const, response: { status: 402, headers: {}, body: { error: "payment required" } } };
          },
          processSettlement: async () => {
            asked.settlement += 1;
            return structuredClone(settlement);
          },
        },
        expected: structuredClone(expected),
        ...spine,
      });
    },
    setObservation(value) {
      observation = structuredClone(value);
    },
    resumeFinalisation: (authorization) => resumeDeliveryFinalisation(
      JOB_ID,
      {
        agreementRef: resolvedScope.agreementRef,
        agreementHash: resolvedScope.agreementHash,
        commitmentRef: resolvedScope.commitmentRef,
        deliveryPhaseIndex: resolvedScope.deliveryPhaseIndex,
        paymentPermitId: authorization.paymentPermitId,
      },
      { ...fulfilmentDeps, receiptStore },
      { ...durability, workerId: "seller-spine-finaliser" },
    ),
    counts,
    asked,
  };
}

async function authorize(harness: Harness): Promise<X402SellerPaymentPermitAuthorization> {
  const pre = await harness.spine.authorizeSettlement(harness.preContext);
  if (pre.disposition !== "authorized") {
    throw new Error(`pre-settlement authorization failed: ${pre.reason}`);
  }
  const post = await harness.spine.authorizePayment(
    harness.authorizationContext(pre.authorization),
  );
  if (post.disposition !== "authorized") {
    throw new Error(`post-settlement authorization failed: ${post.reason}`);
  }
  harness.installAuthorization(post.authorization.paymentAuthorization);
  harness.retainSettlement(pre.authorization);
  return post.authorization;
}

describe("createX402SellerSpine", () => {
  it("the x402 spine does not forward a caller's vetMode: seller-verified seller provenance stays refused", async () => {
    const harness = makeHarness({
      sellerVerifiesOwnRecord: true,
      vetMode: SELLER_FULFILMENT_VET_MODES.tp1G3Orchestrator,
    });
    const authorization = await authorize(harness);

    await expect(harness.spine.fulfil(harness.fulfilmentContext(authorization)))
      .resolves.toEqual({ disposition: "failed", reason: "audit-source-mismatch" });
    expect(harness.counts.delivery).toBe(0);
  });

  it("returns at delivery-ready and lets a restarted host finalise explicitly", async () => {
    const harness = makeHarness({ deliveryReady: true });
    const authorization = await authorize(harness);

    await expect(harness.spine.fulfil(
      harness.fulfilmentContext(authorization),
    )).resolves.toMatchObject({
      disposition: "fulfilled",
      status: 200,
      body: { delivered: true },
    });
    expect(harness.counts).toEqual({ delivery: 1, evidence: 0, final: 0, render: 1 });

    await expect(harness.resumeFinalisation(authorization)).resolves.toMatchObject({
      decision: "completed",
    });
    expect(harness.counts).toEqual({ delivery: 1, evidence: 1, final: 1, render: 1 });
  });

  it("runs the real x402 paywall WAL shape through the seller compositor", async () => {
    const harness = makeHarness();

    await expect(harness.runThroughPaywallCore()).resolves.toMatchObject({
      disposition: "settled",
      settled: true,
      reason: "verified-authorized-fulfilled-settled",
      response: {
        status: 200,
        body: { delivered: true },
      },
    });
    expect(harness.counts.delivery).toBe(1);
    expect(harness.counts.evidence).toBe(1);
    expect(harness.counts.final).toBe(1);
    expect(harness.counts.render).toBe(1);
  });

  it.each([
    ["stays open with its permit unused", "verified", 0],
    ["ends as failed with its permit used and nothing sent", "permitUsed", 0],
    ["ends as failed with a delivery that arrived at the end", "arrived", 1],
  ] as const)("asks for no second payment when the access term of a paid order is over: it %s", async (_state, moment, delivery) => {
    // Only the two-sided build asks the clock again before it uses the permit and before it sends.
    revision.phaseOneWire = true;
    onTestFinished(() => { revision.phaseOneWire = false; });
    const host: EntitlementHost = { now: NOW, startsAt: 5_900 };
    const harness = makeHarness({ entitlement: host });
    // Before the payment, a request without one is asked to pay.
    await expect(harness.runThroughPaywallCore(null)).resolves.toMatchObject({
      disposition: "payment-required", response: { status: 402 },
    });
    host[moment] = () => { host.now = 6_900; };

    const other = structuredClone(paymentPayload);
    other.payload.authorization = { ...other.payload.authorization as object, validBefore: "9" };
    const open = moment === "verified";
    const reason = open ? "access-term-passed-while-waiting" : "seller-fulfilment-permanent";
    for (let request = 0; request < 3; request += 1) {
      await expect(harness.runThroughPaywallCore()).resolves.toMatchObject({
        disposition: open ? "fulfilment-indeterminate" : "fulfilment-failed", settled: true, reason,
        response: { status: open ? 503 : 500, body: { error: reason } },
      });
      for (const payment of [null, other]) {
        await expect(harness.runThroughPaywallCore(payment)).resolves.toMatchObject({
          disposition: "indeterminate", settled: "unknown", response: { status: 409 },
        });
      }
    }
    expect(harness.asked).toEqual({ request: 2, settlement: 1 });
    expect(harness.counts).toEqual({ delivery, evidence: open ? 0 : 1, final: open ? 0 : 1, render: 0 });

    if (!open) return;
    delete host.verified;
    host.startsAt = host.now;
    await expect(harness.runThroughPaywallCore()).resolves.toMatchObject({
      disposition: "settled", settled: true, response: { status: 200, body: { delivered: true } },
    });
    expect(harness.asked).toEqual({ request: 2, settlement: 1 });
    expect(harness.counts).toEqual({ delivery: 1, evidence: 1, final: 1, render: 1 });
  });

});
describe("createX402SellerSpine open order observations", () => {
  beforeEach(() => { revision.phaseOneWire = true; return () => { revision.phaseOneWire = false; }; });
  const reason = "access-term-passed-while-waiting";
  const open = {
    disposition: "fulfilment-indeterminate", settled: true, reason, response: { status: 503, body: { error: reason } },
  };
  const saved = { jobId: JOB_ID, code: reason, reasons: ["the access term passed while waiting"], observedAt: 6_900 };
  for (const [code, words, times, delivery] of [
    ["access-start-before-session-update", "the access term starts before the latest session update", { lastUpdatedAt: 5_901 }, 0],
    ["access-start-in-future", "the access term starts after the current clock", { now: 5_899 }, 0],
    ["delivery-block-before-access-start", "the delivery block precedes the access term", { blockTime: 5_899 }, 1],
  ] as const) {
    describe("open access term", () => {
      const host: EntitlementHost = { now: NOW, startsAt: 5_900, ...times };
      let dir: string;
      beforeEach(async ({ task }) => {
        dir = await crashFulfilmentWorker(import.meta.url, task.name, async (path, crash) => {
          const harness = makeHarness({
            entitlement: host,
            async saveOpenOrderReason(entry) {
              await writeFile(join(path, entry.jobId), JSON.stringify(entry));
            },
          });
          for (let attempt = 0; attempt < 2; attempt++) {
            await expect(harness.runThroughPaywallCore()).resolves.toMatchObject({
              disposition: "fulfilment-indeterminate", settled: true, reason: code,
              response: { status: 503, body: { error: code } },
            });
            await expect(harness.runThroughPaywallCore(null)).resolves.toMatchObject({ response: { status: 409 } });
          }
          expect(harness.asked.settlement).toBe(1);
          expect(harness.counts).toEqual({ delivery, evidence: 0, final: 0, render: 0 });
          crash();
        });
      });
      it(`saves ${code} for the paid order before responding`, async () => {
        expect(JSON.parse(await readFile(join(dir, JOB_ID), "utf8"))).toEqual({
          jobId: JOB_ID, code, reasons: [words], observedAt: host.now,
        });
      });
    });
  }
  const restart = { timeout: 65_000 };
  it("keeps the open order reason across a restart without another request", restart, async ({ task }) => {
    const dir = await crashFulfilmentWorker(import.meta.url, task.name, async (path, crash) => {
      const host: EntitlementHost = { now: NOW, startsAt: 5_900 };
      host.verified = () => { host.now = 6_900; };
      let saves = 0;
      let saving: Promise<void> | undefined;
      const harness = makeHarness({
        entitlement: host,
        saveOpenOrderReason(entry) {
          saving = writeFile(join(path, entry.jobId), JSON.stringify(entry)).then(() => { saves += 1; });
          return saving;
        },
      });
      for (let request = 1; request <= 3; request += 1) {
        await expect(harness.runThroughPaywallCore()).resolves.toMatchObject(open);
        await saving;
        expect(saves).toBe(request);
      }
      expect(harness.asked.settlement).toBe(1);
      expect(harness.counts).toEqual({ delivery: 0, evidence: 0, final: 0, render: 0 });
      crash();
    });
    expect(JSON.parse(await readFile(join(dir, JOB_ID), "utf8"))).toEqual(saved);
  });
  it.for([1, 2, 3])("retains the open order observation at restart after request %i", restart, async (requests, { task }) => {
    const dir = await crashFulfilmentWorker(import.meta.url, task.name, async (path, crash) => {
      const store = await createFsX402PaywallSettlementStore({ dir: path });
      const host: EntitlementHost = { now: NOW, startsAt: 5_900 };
      host.verified = () => { host.now = Math.max(host.now, 6_900); };
      const saves: Promise<void>[] = [];
      const harness = makeHarness({
        entitlement: host,
        saveOpenOrderReason(entry) {
          const saving = store.saveOpenOrderReason!(entry);
          saves.push(saving);
          return saving;
        },
      });
      for (let i = 0; i < requests; i += 1) {
        if (i > 0) host.now += 1;
        await expect(harness.runThroughPaywallCore()).resolves.toMatchObject(open);
      }
      await Promise.all(saves);
      expect(harness.asked.settlement).toBe(1);
      expect(harness.counts).toEqual({ delivery: 0, evidence: 0, final: 0, render: 0 });
      crash();
    });
    const text = readFileSync(join(dir, JOB_ID + "." + reason + ".json"), "utf8");
    expect(JSON.parse(text)).toEqual({
      jobId: JOB_ID, code: reason, reasons: saved.reasons,
      firstObservedAt: 6_900, lastObservedAt: 6_900 + requests - 1,
    });
  });
  it("joins a pending reason save across store handles and publishes the latest time once", restart, async () => {
    const dir = await mkdtemp(join(tmpdir(), "dacs-reason-"));
    const publish = privateStore.atomicWritePrivateFile;
    let started!: () => void;
    let release!: () => void;
    const writing = new Promise<void>(resolve => { started = resolve; });
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const writes = vi.spyOn(privateStore, "atomicWritePrivateFile").mockImplementationOnce(async (...args) => {
      started();
      await blocked;
      await publish(...args);
    });
    try {
      const first = await createFsX402PaywallSettlementStore({ dir });
      const second = await createFsX402PaywallSettlementStore({ dir });
      const initial = first.saveOpenOrderReason!(saved);
      await writing;
      const joined = [6_901, 6_903, 6_902, 6_899].map(observedAt =>
        second.saveOpenOrderReason!({ ...saved, observedAt }));
      release();
      await Promise.all([initial, ...joined]);
      expect(writes).toHaveBeenCalledTimes(2);
      const path = join(dir, JOB_ID + "." + reason + ".json");
      expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
        jobId: JOB_ID, code: reason, reasons: saved.reasons, firstObservedAt: 6_899, lastObservedAt: 6_903,
      });
      await first.saveOpenOrderReason!(saved);
      expect(writes).toHaveBeenCalledTimes(2);
      const error = new Error("publication unavailable");
      writes.mockRejectedValueOnce(error);
      const later = { ...saved, observedAt: 6_904 };
      const attempts = [first, second].map(store => store.saveOpenOrderReason!(later));
      expect(await Promise.allSettled(attempts)).toEqual([
        { status: "rejected", reason: error }, { status: "rejected", reason: error },
      ]);
      await second.saveOpenOrderReason!(later);
      expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ firstObservedAt: 6_899, lastObservedAt: 6_904 });
    } finally {
      release();
      writes.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("records the reason on the next paid request after a restart before publication", restart, async ({ task }) => {
    const host: EntitlementHost = { now: NOW, startsAt: 5_900 };
    host.verified = () => { host.now = 6_900; };
    const file = JOB_ID + "." + reason + ".json";
    const dir = await crashFulfilmentWorker(import.meta.url, task.name, async (path, crash) => {
      const store = await createFsX402PaywallSettlementStore({ dir: path });
      const publish = privateStore.atomicWritePrivateFile;
      let started!: () => void;
      const writing = new Promise<void>(resolve => { started = resolve; });
      vi.spyOn(privateStore, "atomicWritePrivateFile").mockImplementation(async (...args) => {
        if (args[0] !== join(path, file)) return publish(...args);
        started();
        await new Promise<void>(() => {});
      });
      const harness = makeHarness({ entitlement: host, settlementStore: store, saveOpenOrderReason: store.saveOpenOrderReason });
      const response = harness.runThroughPaywallCore();
      await writing;
      await expect(response).resolves.toMatchObject(open);
      expect(harness.asked.settlement).toBe(1);
      expect(harness.counts).toEqual({ delivery: 0, evidence: 0, final: 0, render: 0 });
      crash();
    });
    await expect(readFile(join(dir, file))).rejects.toMatchObject({ code: "ENOENT" });
    const store = await createFsX402PaywallSettlementStore({ dir });
    let saving: Promise<void> | undefined;
    const harness = makeHarness({
      entitlement: host, settlementStore: store,
      saveOpenOrderReason(entry) {
        saving = store.saveOpenOrderReason!(entry);
        return saving;
      },
    });
    await expect(harness.runThroughPaywallCore()).resolves.toMatchObject(open);
    await saving;
    expect(JSON.parse(await readFile(join(dir, file), "utf8"))).toEqual({
      jobId: JOB_ID, code: reason, reasons: saved.reasons, firstObservedAt: 6_900, lastObservedAt: 6_900,
    });
    expect(harness.asked.settlement).toBe(0);
    expect(harness.counts).toEqual({ delivery: 0, evidence: 0, final: 0, render: 0 });
  });
  it("saves the reason when clearing a dead writer's lock takes longer than one lock timeout", restart, async ({ task }) => {
    const dir = await crashFulfilmentWorker(import.meta.url, task.name, async (path, crash) => {
      const store = await createFsX402PaywallSettlementStore({ dir: path });
      vi.spyOn(privateStore, "atomicWritePrivateFile").mockImplementationOnce(async () => crash());
      await store.saveOpenOrderReason!(saved);
    });
    const store = await createFsX402PaywallSettlementStore({ dir, lockStaleMs: 10 });
    let elapsed = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed += 5_001);
    try {
      await store.saveOpenOrderReason!(saved);
    } finally {
      clock.mockRestore();
    }
    expect(JSON.parse(await readFile(join(dir, JOB_ID + "." + reason + ".json"), "utf8"))).toEqual({
      jobId: JOB_ID, code: reason, reasons: saved.reasons, firstObservedAt: 6_900, lastObservedAt: 6_900,
    });
  });

  // Phase 0 sends what was prepared and does not ask the clock again, so only Phase 1 stops here for the access term.
  it.each([false, true])("delivery-ready reason save with Phase 1 = %s", async enabled => {
    revision.phaseOneWire = enabled;
    const host: EntitlementHost = { now: NOW, startsAt: 5_900 };
    host.verified = () => { host.now = 6_900; };
    const saveOpenOrderReason = vi.fn(async () => {});
    const harness = makeHarness({ entitlement: host, deliveryReady: true, saveOpenOrderReason });
    const code = "durable-delivery-ready-projection-failed";
    await expect(harness.runThroughPaywallCore()).resolves.toMatchObject(enabled ? open
      : { disposition: "fulfilment-indeterminate", settled: true, reason: code, response: { status: 503, body: { error: code } } });
    expect(saveOpenOrderReason.mock.calls).toEqual(enabled ? [[saved]] : []);
    expect(harness.counts).toEqual({ delivery: enabled ? 0 : 1, evidence: 0, final: 0, render: 0 });
  });

  // The permit is used and nothing was sent before the term ended. In Phase 1 the delivery has failed; Phase 0 still sends it once.
  it.each([
    ["defers the evidence as in Phase 0", false, "fulfilment-indeterminate", "durable-delivery-ready-projection-failed", 503, 0],
    ["publishes the evidence at once in Phase 1", true, "fulfilment-failed", "seller-fulfilment-permanent", 500, 1],
  ] as const)("a delivery after its term on the delivery-ready path %s", async (_rule, enabled, disposition, code, status, published) => {
    revision.phaseOneWire = enabled;
    const host: EntitlementHost = { now: NOW, startsAt: 5_900 };
    host.permitUsed = () => { host.now = 6_900; };
    const saveOpenOrderReason = vi.fn(async () => {});
    const harness = makeHarness({ entitlement: host, deliveryReady: true, saveOpenOrderReason });
    for (let request = 0; request < 2; request += 1) {
      await expect(harness.runThroughPaywallCore()).resolves.toMatchObject({
        disposition, settled: true, reason: code, response: { status, body: { error: code } },
      });
    }
    expect(harness.asked.settlement).toBe(1);
    expect(saveOpenOrderReason).not.toHaveBeenCalled();
    expect(harness.counts).toEqual({ delivery: enabled ? 0 : 1, evidence: published, final: published, render: 0 });
  });

  it.each(["pending", "late", "rejects late", "throws", "twice"])("keeps one paid response for reason save mode %s", async (mode) => {
    const host: EntitlementHost = { now: NOW, startsAt: 5_900 };
    host.verified = () => { host.now = 6_900; };
    let entered!: () => void;
    let finish!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const saving = new Promise<void>((resolve, reject) => {
      finish = mode === "rejects late" ? () => reject(new Error(JSON.stringify(paymentPayload))) : resolve;
    });
    const saveOpenOrderReason = vi.fn(() => {
      entered();
      if (mode === "throws") throw new Error(JSON.stringify(paymentPayload));
      if (mode === "twice") {
        finish();
        finish();
      }
      return saving;
    });
    const harness = makeHarness({ entitlement: host, saveOpenOrderReason });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const response = harness.runThroughPaywallCore();
      await started;
      if (mode === "pending" || mode.endsWith("late")) {
        await vi.advanceTimersByTimeAsync(1_999);
        expect(await Promise.race([response, Promise.resolve("still waiting")])).toBe("still waiting");
        await vi.advanceTimersByTimeAsync(1);
        await expect(Promise.race([response, Promise.resolve("still waiting")])).resolves.toMatchObject(open);
        if (mode.endsWith("late")) finish();
      }
      await expect(response).resolves.toMatchObject(open);
      expect(vi.getTimerCount()).toBe(0);
      expect(warning.mock.calls).toEqual(mode === "twice" ? [] : [["Open order reason save failed in saveOpenOrderReason"]]);
      expect(saveOpenOrderReason.mock.calls).toEqual([[saved]]);
      expect(harness.asked.settlement).toBe(1);
      expect(harness.counts).toEqual({ delivery: 0, evidence: 0, final: 0, render: 0 });
    } finally {
      vi.useRealTimers();
      warning.mockRestore();
    }
  });

  it.each([
    ["missing", "Open order reason unsaved because saveOpenOrderReason is missing"],
    ["failed", "Open order reason save failed in saveOpenOrderReason"],
  ])("logs only the operation when the reason save is %s", async (state, message) => {
    const host: EntitlementHost = { now: NOW, startsAt: 5_900 };
    host.verified = () => { host.now = 6_900; };
    const harness = makeHarness({
      entitlement: host,
      saveOpenOrderReason: state === "missing" ? undefined : async () => { throw new Error(JSON.stringify(paymentPayload)); },
    });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(harness.runThroughPaywallCore()).resolves.toMatchObject(open);
      expect(warning.mock.calls).toEqual([[message]]);
      expect(harness.asked.settlement).toBe(1);
      expect(harness.counts).toEqual({ delivery: 0, evidence: 0, final: 0, render: 0 });
    } finally {
      warning.mockRestore();
    }
  });

});
describe("createX402SellerSpine settlement recovery", () => {
  it("recovers the exact post-settlement permit from the seller WAL without HTTP replay", async () => {
    const harness = makeHarness();
    const pre = await harness.spine.authorizeSettlement(harness.preContext);
    if (pre.disposition !== "authorized") throw new Error(pre.reason);
    harness.retainSettlement(pre.authorization);

    const first = await harness.spine.recoverPaymentAuthorization({
      jobId: JOB_ID,
      phaseIndex: PAYMENT_PHASE_INDEX,
    });
    const replay = await harness.spine.recoverPaymentAuthorization({
      jobId: JOB_ID,
      phaseIndex: PAYMENT_PHASE_INDEX,
    });

    expect(first).toMatchObject({
      disposition: "authorized",
      authorization: {
        sessionAuthorization: { jobId: JOB_ID },
        paymentAuthorization: {
          settlementIdentity: { kind: "evm", txHash: EVM_TX },
        },
      },
    });
    expect(replay).toEqual(first);
    expect(harness.counts.delivery).toBe(0);
  });

  it("runs real #119 and generation-fenced #120/#121 with one irreversible delivery", async () => {
    const harness = makeHarness();
    const authorization = await authorize(harness);
    const context = harness.fulfilmentContext(authorization);

    const concurrent = await Promise.all([
      harness.spine.fulfil(context),
      harness.spine.fulfil(context),
    ]);
    const replay = await harness.spine.fulfil(context);

    expect([...concurrent, replay].some((result) => result.disposition === "fulfilled")).toBe(true);
    expect(replay).toMatchObject({
      disposition: "fulfilled",
      status: 200,
      body: { delivered: true },
    });
    expect(harness.counts.delivery).toBe(1);
    expect(harness.counts.evidence).toBe(1);
    expect(harness.counts.final).toBe(1);
  });

  it("rejects an authenticated pre-settlement scope for another payer", async () => {
    const harness = makeHarness();
    harness.resolvedScope.payer = `0x${"44".repeat(20)}`;

    await expect(harness.spine.authorizeSettlement(harness.preContext)).resolves.toEqual({
      disposition: "rejected",
      reason: "seller-session-scope-mismatch",
    });
    expect(harness.counts.delivery).toBe(0);
  });

  it("stops at #119 while x402 settlement finality is pending", async () => {
    const harness = makeHarness();
    const pre = await harness.spine.authorizeSettlement(harness.preContext);
    if (pre.disposition !== "authorized") throw new Error(pre.reason);
    harness.setObservation({ status: "pending", reason: "confirmations pending" });

    await expect(harness.spine.authorizePayment(
      harness.authorizationContext(pre.authorization),
    )).resolves.toMatchObject({
      disposition: "indeterminate",
      reason: "x402-pending",
    });
    expect(harness.counts.delivery).toBe(0);
    expect(harness.counts.render).toBe(0);
  });

  it("rejects a settlement transaction or receipt header mixed with another claim", async () => {
    const harness = makeHarness();
    const pre = await harness.spine.authorizeSettlement(harness.preContext);
    if (pre.disposition !== "authorized") throw new Error(pre.reason);

    const mixedTransaction = harness.authorizationContext(pre.authorization);
    mixedTransaction.settlement.transaction = `0x${"ef".repeat(32)}`;
    await expect(harness.spine.authorizePayment(mixedTransaction)).resolves.toEqual({
      disposition: "indeterminate",
      reason: "seller-settlement-session-mismatch",
    });

    const mixedHeader = harness.authorizationContext(pre.authorization);
    mixedHeader.settlement.headers["PAYMENT-RESPONSE"] = "another-receipt";
    await expect(harness.spine.authorizePayment(mixedHeader)).resolves.toEqual({
      disposition: "indeterminate",
      reason: "seller-settlement-session-mismatch",
    });
    expect(harness.counts.delivery).toBe(0);
  });

  it("does not deliver when the retained #119 permit is substituted", async () => {
    const harness = makeHarness();
    const authorization = await authorize(harness);
    const substituted = structuredClone(authorization);
    substituted.paymentPermitId = "seller-payment:attacker-permit";

    await expect(harness.spine.fulfil(
      harness.fulfilmentContext(substituted),
    )).resolves.not.toMatchObject({ disposition: "fulfilled" });
    expect(harness.counts.delivery).toBe(0);
    expect(harness.counts.evidence).toBe(0);
    expect(harness.counts.render).toBe(0);
  });

  it("does not trust a mixed response header under the retained receipt hash", async () => {
    const harness = makeHarness();
    const authorization = await authorize(harness);
    const context = harness.fulfilmentContext(authorization);
    const mixedHeader = Buffer.from(JSON.stringify({
      success: true,
      transaction: EVM_TX,
      network: expected.network,
      payer: `0x${"44".repeat(20)}`,
      amount: expected.amount,
    })).toString("base64");
    context.paymentClaim.responseHeader.value = mixedHeader;
    context.settlement.headers["PAYMENT-RESPONSE"] = mixedHeader;

    await expect(harness.spine.fulfil(context)).resolves.toEqual({
      disposition: "indeterminate",
      reason: "seller-fulfilment-session-mismatch",
    });
    expect(harness.counts.delivery).toBe(0);
    expect(harness.counts.evidence).toBe(0);
    expect(harness.counts.render).toBe(0);
  });

  it("does not let a direct caller substitute the payer retained beside a valid permit", async () => {
    const harness = makeHarness();
    const authorization = await authorize(harness);
    const substituted = structuredClone(authorization);
    const attacker = `0x${"44".repeat(20)}`;
    substituted.sessionAuthorization.payer = attacker;
    const context = harness.fulfilmentContext(substituted);
    context.payer = attacker;
    delete context.settlement.payer;

    await expect(harness.spine.fulfil(context)).resolves.toEqual({
      disposition: "indeterminate",
      reason: "seller-fulfilment-session-mismatch",
    });
    expect(harness.counts.delivery).toBe(0);
    expect(harness.counts.evidence).toBe(0);
    expect(harness.counts.render).toBe(0);
  });

  it("binds the caller authorization to the same permit before any delivery effect", async () => {
    const harness = makeHarness();
    const authorization = await authorize(harness);
    const substituted = structuredClone(authorization);
    substituted.paymentAuthorization.sessionBinding = "not-established";

    await expect(harness.spine.fulfil(
      harness.fulfilmentContext(substituted),
    )).resolves.toEqual({
      disposition: "indeterminate",
      reason: "seller-consumed-payment-authorization-mismatch",
    });
    expect(harness.counts.delivery).toBe(0);
    expect(harness.counts.evidence).toBe(0);
    expect(harness.counts.render).toBe(0);
  });

  it("binds session-only fulfilment scope to the exact pre-settlement WAL intent", async () => {
    const harness = makeHarness();
    const authorization = await authorize(harness);
    const substituted = structuredClone(authorization);
    substituted.sessionAuthorization.payerPayingKey =
      "cci-xm:evm:base:attacker-substitution";

    await expect(harness.spine.fulfil(
      harness.fulfilmentContext(substituted),
    )).resolves.toEqual({
      disposition: "indeterminate",
      reason: "seller-settlement-session-authorization-mismatch",
    });
    expect(harness.counts.delivery).toBe(0);
    expect(harness.counts.evidence).toBe(0);
    expect(harness.counts.render).toBe(0);
  });
});
