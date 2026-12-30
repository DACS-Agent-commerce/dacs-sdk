import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { vi } from "vitest";

const dependencies = vi.hoisted(() => ({
  railProvenance: new WeakMap<object, Readonly<Record<string, unknown>>>(),
  agreementFacts: vi.fn(),
  commitmentResult: vi.fn(),
  paymentFacts: vi.fn(),
  sellerVet: vi.fn(),
}));

vi.mock("@kynesyslabs/dacs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@kynesyslabs/dacs")>()),
  isAuthenticatedRailDefinition: (value: unknown) =>
    typeof value === "object" && value !== null &&
    dependencies.railProvenance.has(value),
  getAuthenticatedRailProvenance: (value: unknown) =>
    typeof value === "object" && value !== null
      ? dependencies.railProvenance.get(value) ?? null : null,
}));

// What earlier steps saved in the seller's database. Only the session built from it is under test here.
vi.mock("../src/agreementTransportRuntime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/agreementTransportRuntime.js")>()),
  loadDacsSellerAgreementVetProductionForOrderV1: dependencies.sellerVet,
}));

vi.mock("../src/fixedPriceX402Profile.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/fixedPriceX402Profile.js")>()),
  loadDacsFixedPriceX402CommitmentResultV1: dependencies.commitmentResult,
}));

vi.mock("../src/sellerX402Runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/sellerX402Runtime.js")>()),
  loadDacsSellerX402AuthorizationForOrderV1: dependencies.paymentFacts,
}));

vi.mock("../src/sessionBootstrapAgreementRuntime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/sessionBootstrapAgreementRuntime.js")>()),
  loadDacsSellerSessionAgreementFactsForOrderV1: dependencies.agreementFacts,
}));

import type { AnchorReceipt, Listing } from "@kynesyslabs/dacs/artifacts";
import { canonicalize, contentHash, listingAddress, sha256Hex } from
  "@kynesyslabs/dacs/canonical";
import {
  FIXED_PRICE_X402_COMMERCE_PROFILE,
  FIXED_PRICE_X402_REGISTRY_INDEX_REF,
  FIXED_PRICE_X402_STANDARD_REVISION,
  fixedPriceX402OrderBindingHash,
  fixedPriceX402OrderLocalBindingHash,
} from "@kynesyslabs/dacs/commerce";
import { publicKeyFromSeed, rawPublicKey } from "@kynesyslabs/dacs/crypto";
import { demosAgentClaimRef } from "@kynesyslabs/dacs/identity";
import { afterEach, describe, expect, it } from "vitest";

import { runDurableFulfilmentCore } from "../../../src/agent/runDurableFulfilmentCore.js";
import {
  isSellerFulfilmentSessionRecord,
  type SellerFulfilmentSessionRecord,
} from "../../../src/seller/fulfilmentAuditSource.js";
import {
  anchorReceipt,
  COMMITMENT_ADDRESS,
  demPaymentAuthorization,
  durableHarness,
  NOW,
  paymentAuthorization,
} from "../../../test/helpers/durableFulfilmentHarness.js";
import { DACS_NODE_LIVE_PROFILE } from "../src/config.js";
import { createDacsFixedPriceX402SellerFulfilmentV1 } from
  "../src/fixedPriceX402SellerFulfilment.js";
import { createDacsFixedPriceX402OrderPairV1 } from "../src/liveOrder.js";
import { putDacsLiveOrderInputV1 } from "../src/orderInput.js";
import { retainDacsFixedPricePurchaseDemosBudgetGrantV1 } from
  "../src/purchaseDemosBudget.js";
import {
  openDacsNodeSqliteDatabase,
  type DacsNodeSqliteDatabase,
} from "../src/sqlite.js";

const JOB_ID = "01J8ME0SXKQ4T9V2RC5HJ6WX7D";
const BUYER_KEY = rawPublicKey(publicKeyFromSeed(Uint8Array.from(Buffer.alloc(32, 11))));
const SELLER_KEY = rawPublicKey(publicKeyFromSeed(Uint8Array.from(Buffer.alloc(32, 22))));
const BUYER = demosAgentClaimRef(BUYER_KEY);
const SELLER = demosAgentClaimRef(SELLER_KEY);
const roots: string[] = [];
const databases: DacsNodeSqliteDatabase[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) database.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function protocol() {
  return {
    commerceProfile: FIXED_PRICE_X402_COMMERCE_PROFILE,
    standardRevision: FIXED_PRICE_X402_STANDARD_REVISION,
    phase: "pay-x402" as const,
    orchestratorTopology: "seller-as-phase-orchestrator-v1" as const,
    orchestrator: SELLER,
    rail: {
      registryIndexRef: FIXED_PRICE_X402_REGISTRY_INDEX_REF,
      registryIndexHash: "1".repeat(64),
      railDefinitionRef: "dacs4:rail:x402%3Atest:2",
      railDefinitionHash: "2".repeat(64),
      railId: "x402:test",
      railVersion: 2,
      railType: "x402" as const,
      phaseHandler: "pay-x402" as const,
      network: "eip155:84532" as const,
      availability: "live" as const,
    },
  };
}

function authenticatedRail() {
  const value = Object.freeze({
    railVersion: 2,
    railId: "x402:test",
    railType: "x402" as const,
    asset: {
      kind: "erc20" as const,
      chainId: 84532,
      contract: `0x${"4".repeat(40)}`,
      symbol: "USDC",
      decimals: 6,
    },
    network: {
      kind: "x402-resource" as const,
      resourceBaseUrl: "https://seller.example/dacs/x402",
    },
    phaseHandler: "pay-x402" as const,
    parameters: {},
    availability: "live" as const,
    governance: {
      proposedBy: SELLER,
      acceptedAt: NOW - 1,
      anchoring: "single-signer" as const,
    },
    signature: {
      algorithm: "ed25519" as const,
      signer: SELLER,
      value: Buffer.alloc(64, 1).toString("base64url"),
    },
  });
  dependencies.railProvenance.set(value, Object.freeze({
    registryVersion: 1,
    indexContentHash: "1".repeat(64),
    definitionContentHash: "2".repeat(64),
  }));
  return value;
}

function listing(): Listing {
  const signature = Buffer.alloc(64, 3).toString("base64url");
  return {
    dacsVersion: "1",
    listingVersion: 1,
    listingId: "seller-fulfilment-test",
    seller: {
      identity: {
        bundleVersion: "1",
        presentedBy: SELLER,
        presentedAt: NOW - 1,
        claims: [{ ref: SELLER }],
        presentation: {
          kind: "per-claim",
          signatures: [{ ref: SELLER, signature }],
        },
      },
      displayName: "Seller",
      publicEndpoint: "https://seller.example",
    },
    offering: {
      title: "Result",
      description: "Public result",
      category: "data.test",
      tags: ["test"],
      deliverable: { kind: "storage-program", accessModel: "public" },
    },
    buyerRequirement: { requirementVersion: "1", required: [] },
    pipeline: [
      { kind: "negotiate-fixed-price" },
      { kind: "commit-payee-bound-agreement" },
      { kind: "pay-x402", parameters: { rail: "x402:test" } },
      { kind: "deliver-storage-program" },
    ],
    pricing: { kind: "fixed", price: { amount: "1", currency: "USDC" } },
    acceptedRails: [{
      railId: "x402:test",
      railVersion: 2,
      parameters: {
        network: "eip155:84532",
        payTo: `0x${"3".repeat(40)}`,
        asset: `0x${"4".repeat(40)}`,
        httpResource: "https://seller.example/dacs/x402",
      },
    }],
    terms: { deadlineSecAfterCommit: 600 },
    validity: { notBefore: NOW - 1_000, notAfter: NOW + 60_000 },
    signature: { algorithm: "ed25519", signer: SELLER, value: signature },
  };
}

type DeliveryBlock = NonNullable<AnchorReceipt["blockRef"]>;

describe("fixed-price x402 seller fulfilment adapter", () => {
  /** dacs-node's own delivery code over a simulated chain that puts every write in the given block. */
  async function sellerWorld(blockRef: DeliveryBlock) {
    const root = mkdtempSync(join(tmpdir(), "dacs-seller-fulfilment-"));
    roots.push(root);
    const database = await openDacsNodeSqliteDatabase({
      databasePath: join(root, "seller.sqlite"),
      mode: "live-demos",
      profile: DACS_NODE_LIVE_PROFILE,
      role: "seller",
      authority: SELLER,
    });
    databases.push(database);
    const pair = createDacsFixedPriceX402OrderPairV1({
      jobId: JOB_ID,
      buyer: BUYER,
      seller: SELLER,
      protocol: protocol(),
    });
    const exactListing = listing();
    const request = { query: "weather" };
    const application = {
      applicationVersion: "1" as const,
      listingRef: `stor-${"5".repeat(40)}`,
      listingContentHash: contentHash(exactListing as unknown as Record<string, unknown>),
      listingLogicalAddress: listingAddress(
        exactListing.seller.identity.presentedBy,
        exactListing.listingId,
        exactListing.listingVersion,
      ),
      listing: exactListing,
      demosWriteFeeCeilings: { buyer: "2", seller: "2" },
      requestHash: sha256Hex(canonicalize(request)),
      request,
    };
    const retained = putDacsLiveOrderInputV1({
      database,
      order: pair.seller,
      application,
    });
    expect(retained.status).toBe("created");
    retainDacsFixedPricePurchaseDemosBudgetGrantV1({
      database,
      jobId: JOB_ID,
      role: "seller",
      authority: SELLER,
      maximumPerWriteFeeDem: application.demosWriteFeeCeilings.seller,
    });
    const store = database.createLiveCoordinatorStore("seller");
    await store.create({
      role: "seller",
      order: pair.seller,
      bindingHash: fixedPriceX402OrderBindingHash(pair.seller),
      localBindingHash: fixedPriceX402OrderLocalBindingHash(pair.seller),
    });

    const anchors = new Map<string, Record<string, unknown>>();
    const names = new Map<string, string>();
    const receipt = (logicalAddress: string, nativeAddress: string, hash: string) => ({
      receiptVersion: "1" as const,
      substrate: "demos",
      finalityProfile: "demos-bft-confirmed-native-read",
      logicalAddress,
      nativeAddress,
      contentHash: hash,
      transactionRef: { kind: "demos-storage-program", value: `tx:${nativeAddress}` },
      writer: SELLER,
      state: "finalized" as const,
      observationDisposition: "established" as const,
      observedAt: NOW,
      blockRef,
      evidence: { kind: "demos-bft-write-proof-v1", value: "proof" },
    });
    const adapter = {
      sign: vi.fn(async () => Uint8Array.from(Buffer.alloc(64, 9))),
      anchorWriteOnce: vi.fn(async (name: string, raw: Record<string, unknown>) => {
        const address = `stor-${sha256Hex(name).slice(0, 40)}`;
        const prior = anchors.get(address);
        if (prior !== undefined && canonicalize(prior) !== canonicalize(raw)) {
          throw new Error("anchor conflict");
        }
        anchors.set(address, structuredClone(raw));
        names.set(name, address);
        return { address };
      }),
      resolveAnchorByName: vi.fn(async (name: string, owner: string) => {
        expect(owner).toBe(Buffer.from(SELLER_KEY).toString("hex"));
        const address = names.get(name);
        return address === undefined
          ? { status: "absent" as const }
          : { status: "present" as const, address };
      }),
      readAnchor: vi.fn(async (address: string) =>
        structuredClone(anchors.get(address) ?? null)),
      resolveDemosAnchorReceipt: vi.fn(async (input: {
        logicalAddress: string;
        nativeAddress: string;
        contentHash: string;
      }) => receipt(input.logicalAddress, input.nativeAddress, input.contentHash)),
      verifyDemosAnchorReceipt: vi.fn(async () => true),
    };
    const context = {
      role: "seller",
      authority: SELLER,
      peerAuthority: BUYER,
      config: {
        role: "seller",
        limits: { maxDemosNetworkFeeDem: "2" },
      },
      database,
      demos: { publicKey: SELLER_KEY, adapter },
    } as never;
    const authority = {
      resolveFulfilmentAgreement: vi.fn(),
      resolveFulfilmentListing: vi.fn(),
    } as never;
    const prepareDeliverable = vi.fn(async () => ({ answer: 42 }));
    const composed = createDacsFixedPriceX402SellerFulfilmentV1({
      context,
      rail: authenticatedRail() as never,
      authority,
      workerId: "seller-test-worker",
      recipeRegistryVersion: 1,
      prepareDeliverable,
    });
    const agreement = {
      artifactKind: "payee-bound",
      ref: `dacs3:agreement:${JOB_ID}`,
      contentHash: "6".repeat(64),
      jobId: JOB_ID,
      listingPin: {
        listingId: exactListing.listingId,
        version: exactListing.listingVersion,
        contentHash: application.listingContentHash,
      },
      buyer: { primaryClaim: BUYER, bundleHash: "7".repeat(64),
        vetRecordRef: { anchor: { kind: "storage-program", locator: "buyer-vet" },
          contentHash: "8".repeat(64), signer: SELLER } },
      seller: { primaryClaim: SELLER, bundleHash: "9".repeat(64),
        vetRecordRef: { anchor: { kind: "storage-program", locator: "seller-vet" },
          contentHash: "a".repeat(64), signer: BUYER } },
      deliverableRef: { deliverableType: "storage-program",
        hash: sha256Hex(canonicalize(exactListing.offering.deliverable)) },
      commitment: { status: "finalized", ref: `dacs3:commit:${JOB_ID}`,
        agreementHash: "6".repeat(64), recordContentHash: "b".repeat(64),
        finalizedAt: NOW, signer: SELLER },
    } as const;
    const preparationInput = {
      fulfilmentId: "fulfilment-1",
      jobId: JOB_ID,
      phaseIndex: 3,
      phase: "deliver-storage-program" as const,
      logicalAddress: `dacs4:deliverable:${JOB_ID}`,
      agreement,
      deliverable: exactListing.offering.deliverable as never,
    };
    return { composed, adapter, prepareDeliverable, preparationInput };
  }

  it("persists pure application output and owns idempotent Demos publication", async () => {
    const { composed, adapter, prepareDeliverable, preparationInput } =
      await sellerWorld({ id: "block:1", height: "1", timestamp: NOW });
    const first = await composed.fulfilmentDeps.prepareDelivery(preparationInput);
    const second = await composed.fulfilmentDeps.prepareDelivery(preparationInput);
    if (first.status !== "prepared") throw new Error(first.reason);
    expect(first).toEqual(second);
    expect(first).toMatchObject({
      status: "prepared",
      delivery: { artifact: { anchoredValue: { answer: 42 }, access: { model: "public" } } },
    });
    expect(prepareDeliverable).toHaveBeenCalledTimes(1);

    const submission = await composed.fulfilmentDeps.submitDelivery({
      ...preparationInput,
      artifact: first.delivery.artifact,
      artifactHash: sha256Hex(canonicalize(first.delivery.artifact)),
      fence: { owner: "worker", generation: 1, idempotencyKey: "delivery:1" },
    });
    expect(submission).toMatchObject({ status: "accepted" });
    expect(await composed.fulfilmentDeps.reconcileDelivery({
      fulfilmentId: "fulfilment-1",
      jobId: JOB_ID,
      phaseIndex: 3,
      phase: "deliver-storage-program",
    })).toMatchObject({
      status: "complete", observedAt: NOW, blockNumber: 1, contentHash: contentHash({ answer: 42 }),
    });
    expect(await composed.fulfilmentDeps.resolveDelivery({
      logicalAddress: `dacs4:deliverable:${JOB_ID}`,
      jobId: JOB_ID,
      phaseIndex: 3,
      phase: "deliver-storage-program",
    })).toMatchObject({ status: "verified", value: { artifact: { anchoredValue: { answer: 42 } } } });
    expect(adapter.anchorWriteOnce).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["behind the payment's block", -3_000],
    ["a second ahead of the payment's block", 1_000],
    ["a minute ahead of the payment's block", 60_000],
  ])("keeps the session of a paid order valid when the buyer's clock was %s", async (_label, ahead) => {
    const { composed: { fulfilmentDeps } } = await sellerWorld({ id: "block:1", height: "1", timestamp: NOW });
    const paid = paymentAuthorization();
    const generatedAt = paid.evidenceInput.observedAt + ahead;
    const record = { commitment: JOB_ID };
    const recordHash = contentHash(record);
    const vetRef = (locator: string) =>
      ({ anchor: { kind: "storage-program", locator }, contentHash: "8".repeat(64) });
    dependencies.agreementFacts.mockReturnValue({ buyerVetRef: vetRef("buyer-vet") });
    dependencies.sellerVet.mockReturnValue({ recordRef: vetRef("seller-vet") });
    dependencies.commitmentResult.mockReturnValue({
      agreement: { generatedAt, parties: [
        { role: "buyer", bundleHash: "7".repeat(64) }, { role: "seller", bundleHash: "9".repeat(64) },
      ] },
      commitment: {
        recordKind: "finality", logicalAddress: COMMITMENT_ADDRESS, record, committedAt: paid.commitment.finalizedAt,
        anchorTxRef: { kind: "storage-program", address: "stor-commitment", writeTxHash: "5".repeat(64) },
        anchorReceipt: anchorReceipt(COMMITMENT_ADDRESS, recordHash, "finalized"),
      },
    });
    dependencies.paymentFacts.mockReturnValue({ paymentAuthorization: {
      ...paid, phaseIndex: 2, railId: "x402:test", railRegistryVersion: 1,
      commitment: { ...paid.commitment, contentHash: recordHash },
    } });
    const source = await fulfilmentDeps.resolveAuditSource(JOB_ID);
    if (source.status !== "verified") throw new Error(source.reason);
    const { session } = source.value as { session: SellerFulfilmentSessionRecord };
    expect(isSellerFulfilmentSessionRecord(session)).toBe(true);
    expect(session.lastUpdatedAt).toBe(Math.max(generatedAt, paid.evidenceInput.observedAt));
    expect(session.phaseResults[2]!.invokedAt).toBe(paid.evidenceInput.observedAt);
  });

  const DELIVERY = {
    fulfilmentId: "fulfilment-1",
    jobId: JOB_ID,
    phaseIndex: 3,
    phase: "deliver-storage-program" as const,
  };

  /** The core's delivery run on dacs-node's submit and read-back. The commitment is in block 100, a DEM payment in block 110. */
  async function deliveryRun(blockRef: DeliveryBlock, authorization = demPaymentAuthorization(110)) {
    const { composed: { fulfilmentDeps }, adapter } = await sellerWorld(blockRef);
    const h = durableHarness(undefined, { authorization });
    h.deps.submitDelivery = (input) => fulfilmentDeps.submitDelivery(input);
    h.deps.reconcileDelivery = (input) => fulfilmentDeps.reconcileDelivery(input);
    h.deps.resolveDelivery = (input) => fulfilmentDeps.resolveDelivery(input);
    const run = (workerId: string) =>
      runDurableFulfilmentCore(h.fixture.request, h.deps, { ...h.durability, workerId });
    return { h, run, writes: adapter.anchorWriteOnce };
  }

  it.each([[400, false], [60_000, false], [60_000, true]] as const)(
    "delivers once for bound inclusion %i ms earlier with earlier depth %s across workers",
    async (offset, earlyDepth) => {
      const paid = paymentAuthorization();
      if (paid.settlementIdentity.kind !== "evm") throw new Error("expected EVM");
      const includedAt = paid.commitment.finalizedAt - offset;
      const observedAt = earlyDepth ? includedAt + 1_000 : paid.evidenceInput.observedAt;
      const evidenceInput = { ...paid.evidenceInput, observedAt,
        settlementFinality: { ...paid.evidenceInput.settlementFinality, finalityObservedAt: observedAt } };
      const { h, run, writes } = await deliveryRun({ id: "block:111", height: "111", timestamp: NOW }, {
        ...paid, settlementIdentity: { ...paid.settlementIdentity, includedAt },
        evidenceInput, evidenceHash: sha256Hex(canonicalize(evidenceInput)),
      });
      h.fixture.session.phaseResults[1]!.invokedAt = observedAt;
      for (const worker of ["worker-a", "worker-b"]) {
        expect(await run(worker)).toMatchObject({ decision: "completed" });
      }
      expect(writes).toHaveBeenCalledTimes(1);
      expect(h.counts).toMatchObject({ evidence: 1, final: 1 });
    },
  );

  it("waits for the payment observation before preparing a delivery", async () => {
    const paid = paymentAuthorization();
    const { h, run, writes } = await deliveryRun({ id: "block:111", height: "111", timestamp: NOW }, paid);
    const prepare = vi.spyOn(h.deps, "prepareDelivery");
    h.deps.nowMs = () => paid.evidenceInput.observedAt - 1;
    expect(await run("worker-a")).toMatchObject({ decision: "indeterminate", code: "clock-invalid" });
    expect(prepare).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
    h.deps.nowMs = () => NOW;
    expect(await run("worker-b")).toMatchObject({ decision: "completed" });
    expect(writes).toHaveBeenCalledTimes(1);
  });

  describe.each([
    ["DEM", () => demPaymentAuthorization(110)],
    ["x402", paymentAuthorization],
  ] as const)("a delivery paid in %s", (_rail, authorization) => {
    it.each([0, 400, 1_000, 60_000])("finishes once when its block is stamped %i ms before the seller's check", async (early) => {
      const { h, run, writes } = await deliveryRun(
        { id: "block:111", height: "111", timestamp: NOW - early }, authorization());
      const first = await run("worker-a");
      if (first.decision !== "completed") throw new Error(JSON.stringify(first));
      expect(first.evidence.observedAt).toBe(NOW - early);
      const again = await run("worker-b");
      if (again.decision !== "completed") throw new Error(JSON.stringify(again));
      expect(contentHash(again.evidence as never)).toBe(contentHash(first.evidence as never));
      expect(writes).toHaveBeenCalledTimes(1);
      expect(h.counts).toMatchObject({ evidence: 1, final: 1 });
    });

    it("is refused from a block before the commitment's, whatever its time", async () => {
      const { h, run, writes } = await deliveryRun({ id: "block:99", height: "99", timestamp: NOW }, authorization());
      expect(await run("worker-a")).toMatchObject({ decision: "indeterminate", code: "delivery-block-order-invalid" });
      expect(writes).toHaveBeenCalledTimes(1);
      expect(h.counts).toMatchObject({ evidence: 0, final: 0 });
    });

    it("held by a version that left out the number finishes with it, without a second write", async () => {
      const { h, run, writes } = await deliveryRun({ id: "block:111", height: "111", timestamp: NOW - 400 }, authorization());
      const withNumber = h.deps.reconcileDelivery;
      h.deps.reconcileDelivery = async (input) => {
        const answer = { ...await withNumber(input) };
        if (answer.status === "complete") delete answer.blockNumber;
        return answer;
      };
      expect(await run("worker-a")).toMatchObject({ decision: "indeterminate", code: "clock-invalid" });
      h.deps.reconcileDelivery = withNumber;
      expect((await run("worker-b")).decision).toBe("completed");
      expect(writes).toHaveBeenCalledTimes(1);
      expect(h.counts).toMatchObject({ evidence: 1, final: 1 });
    });

    it("is not sent while the payment is not verified", async () => {
      const { h, run, writes } = await deliveryRun({ id: "block:111", height: "111", timestamp: NOW }, authorization());
      h.deps.receiptStore.inspectPermit = async () => ({ status: "invalid" });
      h.deps.receiptStore.consumePermit = async () => ({ status: "invalid" });
      expect((await run("worker-a")).decision).not.toBe("completed");
      expect(writes).not.toHaveBeenCalled();
      expect(h.counts).toMatchObject({ evidence: 0, final: 0 });
    });
  });

  it("is refused from a block before the DEM payment's", async () => {
    const { h, run } = await deliveryRun({ id: "block:109", height: "109", timestamp: NOW });
    expect(await run("worker-a")).toMatchObject({ decision: "indeterminate", code: "delivery-block-order-invalid" });
    expect(h.counts).toMatchObject({ evidence: 0, final: 0 });
  });

  it.each([
    ["no height", { id: "block:111", timestamp: NOW }],
    ["an empty height", { id: "block:111", height: "", timestamp: NOW }],
    ["a height with a leading zero", { id: "block:111", height: "0111", timestamp: NOW }],
    ["a height that is not a number", { id: "block:111", height: "0x6f", timestamp: NOW }],
    ["a height too large to be exact", { id: "block:111", height: "9".repeat(16), timestamp: NOW }],
    ["a height without the block's time", { id: "block:111", height: "111" }],
  ] satisfies [string, DeliveryBlock][])("reads back no block number from a receipt with %s", async (_label, blockRef) => {
    const { composed: { fulfilmentDeps }, preparationInput } = await sellerWorld(blockRef);
    const prepared = await fulfilmentDeps.prepareDelivery(preparationInput);
    if (prepared.status !== "prepared") throw new Error(prepared.reason);
    await fulfilmentDeps.submitDelivery({
      ...preparationInput,
      artifact: prepared.delivery.artifact,
      artifactHash: sha256Hex(canonicalize(prepared.delivery.artifact)),
      fence: { owner: "worker", generation: 1, idempotencyKey: "delivery:1" },
    });
    const answer = await fulfilmentDeps.reconcileDelivery(DELIVERY);
    expect(answer).toMatchObject({ status: "complete", observedAt: NOW });
    expect(answer).not.toHaveProperty("blockNumber");
  });
});
