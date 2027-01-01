import { generateKeyPairSync, sign } from "node:crypto";

import type { ListingDraft } from "@kynesyslabs/dacs/artifacts";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const authenticated = { value: true };

async function loadListingBuild(phaseOneWire: boolean) {
  vi.resetModules();
  vi.doMock("../../../src/wire/revision.js", () => ({ phaseOneWire }));
  vi.doMock("@kynesyslabs/dacs", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@kynesyslabs/dacs")>()),
    isAuthenticatedRailDefinition: () => authenticated.value,
    getAuthenticatedRailProvenance: () => authenticated.value ? { registryVersion: 1 } : null,
  }));
  const { TWO_SIDED_BUILD } = await import("../src/twoSidedBuild.js");
  const { rawPublicKey, signedBytes } = await import("@kynesyslabs/dacs/crypto");
  const { demosAgentClaimRef, identityBundleHash } = await import("@kynesyslabs/dacs/identity");
  const { isListing } = await import("@kynesyslabs/dacs/artifacts");
  const { canonicalize, contentHash } = await import("@kynesyslabs/dacs/canonical");
  const { createDacsListingSetupExecutorV1, prepareDacsListingSetupV1 } = await import("../src/listingSetup.js");
  return {
    TWO_SIDED_BUILD, rawPublicKey, signedBytes, demosAgentClaimRef, identityBundleHash, isListing,
    canonicalize, contentHash, createDacsListingSetupExecutorV1, prepareDacsListingSetupV1,
  };
}

// Load TP-1 last so the recovery cases also import their stores under TP-1.
const twoSided = await loadListingBuild(true);
const ordinary = await loadListingBuild(false);
const { createDacsListingSetupExecutorV1, prepareDacsListingSetupV1 } = ordinary;

beforeAll(() => {
  expect(twoSided.TWO_SIDED_BUILD).toBe(true);
  expect(ordinary.TWO_SIDED_BUILD).toBe(false);
});

const PAYEE = `0x${"2".repeat(40)}`;
const ASSET = `0x${"3".repeat(40)}`;
const RESOURCE = "https://seller.example/buy";
const LISTING_REF = `stor-${"4".repeat(40)}`;

function fixture(build = ordinary) {
  const { rawPublicKey, signedBytes, demosAgentClaimRef, identityBundleHash } = build;
  const sellerKeys = generateKeyPairSync("ed25519");
  const buyerKeys = generateKeyPairSync("ed25519");
  const publicKey = rawPublicKey(sellerKeys.publicKey);
  const sellerAuthority = demosAgentClaimRef(publicKey);
  const buyerAuthority = demosAgentClaimRef(rawPublicKey(buyerKeys.publicKey));
  const bundle = {
    bundleVersion: "1" as const,
    presentedBy: sellerAuthority,
    presentedAt: 1_000,
    claims: [{ ref: sellerAuthority }],
    presentation: {
      kind: "per-claim" as const,
      signatures: [{ ref: sellerAuthority, signature: "pending" }],
    },
  };
  bundle.presentation.signatures[0]!.signature = sign(
    null,
    signedBytes("dacs-bundle-presentation:v1:", identityBundleHash(bundle)),
    sellerKeys.privateKey,
  ).toString("base64url");
  const draft = {
    dacsVersion: "1",
    listingVersion: 1,
    listingId: "generated-live-service",
    seller: { identity: bundle, displayName: "Generated seller", publicEndpoint: RESOURCE },
    offering: {
      title: "Generated result",
      description: "A bounded application result",
      category: "software.service",
      tags: ["dacs"],
      deliverable: { kind: "storage-program", accessModel: "public" },
    },
    buyerRequirement: { requirementVersion: "1", required: [] },
    pipeline: [
      { kind: "negotiate-fixed-price" },
      { kind: "commit-payee-bound-agreement" },
      { kind: "pay-x402", parameters: { rail: "x402:base-sepolia" } },
      { kind: "deliver-storage-program" },
    ],
    pricing: { kind: "fixed", price: { amount: "0.5", currency: "USDC" } },
    acceptedRails: [{
      railId: "x402:base-sepolia",
      railVersion: 1,
      parameters: {
        network: "eip155:84532",
        payTo: PAYEE,
        asset: ASSET,
        httpResource: RESOURCE,
      },
    }],
    terms: { deadlineSecAfterCommit: 3_600 },
    validity: { notBefore: 900, notAfter: 2_000 },
  };
  const rail = {
    railVersion: 1,
    railId: "x402:base-sepolia",
    railType: "x402",
    asset: { kind: "erc20", chainId: 84_532, contract: ASSET, symbol: "USDC", decimals: 6 },
    network: { kind: "x402-resource", resourceBaseUrl: RESOURCE },
    phaseHandler: "pay-x402",
    parameters: {},
    availability: "live",
    governance: { proposedBy: sellerAuthority, acceptedAt: 1, anchoring: "single-signer" },
    signature: { algorithm: "ed25519", signer: sellerAuthority, value: "A".repeat(86) },
  };
  let anchored: Record<string, unknown> | null = null;
  const adapter = {
    raw: {
      getNetworkInfo: vi.fn(), getAddressNonce: vi.fn(), getAddressInfo: vi.fn(),
    },
    connect: vi.fn(),
    getAddress: () => "seller-wallet",
    getPublicKey: async () => publicKey,
    sign: async (bytes: Uint8Array) => Uint8Array.from(sign(null, bytes, sellerKeys.privateKey)),
    resolveIdentity: vi.fn(),
    readAnchor: vi.fn(async (ref: string) => ref === LISTING_REF ? anchored : null),
    resolveAnchorByName: vi.fn(),
    scanOwnAnchorsByNamePrefix: vi.fn(async () => ({ status: "ok" as const, anchors: [] })),
    anchorWriteOnce: vi.fn(async (_name: string, value: object) => {
      anchored = structuredClone(value) as Record<string, unknown>;
      return { address: LISTING_REF, txRef: "tx-listing" };
    }),
    resolveDemosAnchorReceipt: vi.fn(async () => ({ receipt: true })),
    verifyDemosAnchorReceipt: vi.fn(async () => true),
  };
  const seller = {
    role: "seller" as const,
    authority: sellerAuthority,
    walletAddress: "seller-wallet",
    publicKey,
    adapter,
    signTransportEnvelope: vi.fn(),
    signComponent: async (bytes: Uint8Array) =>
      Uint8Array.from(sign(null, bytes, sellerKeys.privateKey)),
    networkInfo: vi.fn(), addressNonce: vi.fn(), addressInfo: vi.fn(),
  };
  return { draft, rail, seller, buyerAuthority, adapter };
}

describe("guarded Listing setup", () => {
  beforeEach(() => { authenticated.value = true; });

  it("binds a deterministic plan, authenticates readback and publishes discovery", async () => {
    const value = fixture();
    const prepared = await prepareDacsListingSetupV1({
      draft: value.draft,
      buyerAuthority: value.buyerAuthority,
      seller: value.seller as never,
      sellerPublicEndpoint: RESOURCE,
      sellerPayee: PAYEE,
      network: "eip155:84532",
      demosNetwork: "demos:testnet",
      rail: value.rail as never,
      maximumServiceAmount: "1",
      actionMaximumSpendDem: "2",
      safetyMarginDem: "1",
      maximumSpendDem: "10",
      now: 1_000,
    });
    expect(prepared.plan).toMatchObject({
      kind: "setup",
      actionSpendDem: "2",
      safetyMarginDem: "1",
      maximumSpendDem: "10",
      actions: [{ actionId: "publish-listing", maximumSpendDem: "2" }],
    });
    expect(Object.isFrozen(prepared.draft)).toBe(true);
    expect(Object.isFrozen(prepared.draft.seller.identity)).toBe(true);
    expect(() => {
      (prepared.draft.acceptedRails![0]!.parameters as { payTo: string }).payTo =
        `0x${"9".repeat(40)}`;
    }).toThrow();
    const publishActive = vi.fn(async () => ({
      status: "published" as const,
      indexHash: "a".repeat(64),
    }));
    const executor = createDacsListingSetupExecutorV1({
      prepared,
      seller: value.seller as never,
      rail: value.rail as never,
      discovery: { publishActive },
    });
    const assertCurrent = vi.fn(async () => undefined);
    await expect(executor({
      plan: prepared.plan,
      consent: {} as never,
      fence: {
        mode: "perform",
        effectId: prepared.plan.effectId,
        planHash: prepared.plan.planHash,
        generation: 1,
        idempotencyKey: "setup",
        assertCurrent,
      },
    })).resolves.toMatchObject({
      status: "completed",
      result: { listingRef: LISTING_REF, indexHash: "a".repeat(64) },
    });
    expect(assertCurrent).toHaveBeenCalledTimes(4);
    expect(value.adapter.anchorWriteOnce).toHaveBeenCalledTimes(1);
    expect(value.adapter.anchorWriteOnce).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Object),
      {
        metadata: {
          logicalAddress: expect.any(String),
          contentHash: prepared.plan.listingContentHash,
          envelopeHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        },
      },
    );
    expect(value.adapter.verifyDemosAnchorReceipt).toHaveBeenCalledTimes(1);
    expect(publishActive).toHaveBeenCalledTimes(1);
  });

  it("prepares a native DEM Listing without requiring any EVM configuration", async () => {
    const value = fixture();
    const sellerPayee = Buffer.from(value.seller.publicKey).toString("hex");
    const draft = structuredClone(value.draft) as unknown as ListingDraft;
    draft.listingId = "generated-live-service-pay-dem";
    draft.pipeline[2] = {
      kind: "pay-dem",
      parameters: { rail: "demos-native:DEM" },
    };
    draft.pricing = { kind: "fixed", price: { amount: "1", currency: "DEM" } };
    draft.acceptedRails = [{
      railId: "demos-native:DEM",
      railVersion: 1,
      parameters: { network: "demos", payTo: sellerPayee },
    }];
    const rail = {
      ...value.rail,
      railId: "demos-native:DEM",
      railType: "demos-native",
      asset: { kind: "native-dem", symbol: "DEM", decimals: 9 },
      network: { kind: "demos" },
      phaseHandler: "pay-dem",
    };
    const prepared = await prepareDacsListingSetupV1({
      draft,
      buyerAuthority: value.buyerAuthority,
      seller: value.seller as never,
      sellerPublicEndpoint: RESOURCE,
      sellerPayee,
      demosNetwork: "demos:testnet",
      rail: rail as never,
      maximumServiceAmount: "2",
      actionMaximumSpendDem: "2",
      safetyMarginDem: "1",
      maximumSpendDem: "10",
      now: 1_000,
    });
    expect(prepared.listing).toMatchObject({
      listingId: "generated-live-service-pay-dem",
      pricing: { kind: "fixed", price: { amount: "1", currency: "DEM" } },
      acceptedRails: [{ railId: "demos-native:DEM" }],
    });
    expect(prepared.plan.listingContentHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("enters durable reconciliation after an unauthenticated response boundary", async () => {
    const value = fixture();
    const prepared = await prepareDacsListingSetupV1({
      draft: value.draft,
      buyerAuthority: value.buyerAuthority,
      seller: value.seller as never,
      sellerPublicEndpoint: RESOURCE,
      sellerPayee: PAYEE,
      network: "eip155:84532",
      demosNetwork: "demos:testnet",
      rail: value.rail as never,
      maximumServiceAmount: "1",
      actionMaximumSpendDem: "2",
      safetyMarginDem: "1",
      maximumSpendDem: "10",
      now: 1_000,
    });
    value.adapter.resolveDemosAnchorReceipt.mockResolvedValue(null as never);
    const executor = createDacsListingSetupExecutorV1({
      prepared,
      seller: value.seller as never,
      rail: value.rail as never,
      discovery: { publishActive: vi.fn() },
    });
    const fence = {
      effectId: prepared.plan.effectId,
      planHash: prepared.plan.planHash,
      generation: 1,
      idempotencyKey: "setup",
      assertCurrent: async () => undefined,
    };
    await expect(executor({ plan: prepared.plan, consent: {} as never,
      fence: { ...fence, mode: "perform" } })).resolves.toEqual({
      status: "ambiguous",
      reasonCode: "listing-setup-reconciliation-required",
    });
    await expect(executor({ plan: prepared.plan, consent: {} as never,
      fence: { ...fence, mode: "reconcile" } })).resolves.toEqual({
      status: "reconciled-indeterminate",
      reasonCode: "listing-setup-reconciliation-required",
    });
  });

  it("rejects a non-contiguous Listing version during read-only preparation", async () => {
    const value = fixture();
    value.draft.listingVersion = 2;
    await expect(prepareDacsListingSetupV1({
      draft: value.draft,
      buyerAuthority: value.buyerAuthority,
      seller: value.seller as never,
      sellerPublicEndpoint: RESOURCE,
      sellerPayee: PAYEE,
      network: "eip155:84532",
      demosNetwork: "demos:testnet",
      rail: value.rail as never,
      maximumServiceAmount: "1",
      actionMaximumSpendDem: "2",
      safetyMarginDem: "1",
      maximumSpendDem: "10",
      now: 1_000,
    })).rejects.toThrow("listingVersion must advance monotonically without gaps");
    expect(value.adapter.anchorWriteOnce).not.toHaveBeenCalled();
  });

  it("does not classify a pre-write history failure as an ambiguous write", async () => {
    const value = fixture();
    const prepared = await prepareDacsListingSetupV1({
      draft: value.draft,
      buyerAuthority: value.buyerAuthority,
      seller: value.seller as never,
      sellerPublicEndpoint: RESOURCE,
      sellerPayee: PAYEE,
      network: "eip155:84532",
      demosNetwork: "demos:testnet",
      rail: value.rail as never,
      maximumServiceAmount: "1",
      actionMaximumSpendDem: "2",
      safetyMarginDem: "1",
      maximumSpendDem: "10",
      now: 1_000,
    });
    value.adapter.scanOwnAnchorsByNamePrefix.mockResolvedValue({
      status: "indeterminate",
      reason: "rpc-unavailable",
    } as never);
    const executor = createDacsListingSetupExecutorV1({
      prepared,
      seller: value.seller as never,
      rail: value.rail as never,
      discovery: { publishActive: vi.fn() },
    });
    await expect(executor({
      plan: prepared.plan,
      consent: {} as never,
      fence: {
        mode: "perform",
        effectId: prepared.plan.effectId,
        planHash: prepared.plan.planHash,
        generation: 1,
        idempotencyKey: "setup",
        assertCurrent: async () => undefined,
      },
    })).resolves.toEqual({
      status: "operator-action",
      reasonCode: "listing-setup-prewrite-failed",
    });
    expect(value.adapter.anchorWriteOnce).not.toHaveBeenCalled();
  });

  /** The fixture with a signer that counts its calls, and its draft padded in an extension to `bytes` canonical bytes. */
  function countingFixture(build: typeof ordinary, bytes?: number) {
    const { canonicalize, prepareDacsListingSetupV1 } = build;
    const value = fixture(build);
    const signComponent = vi.fn(value.seller.signComponent);
    const seller = { ...value.seller, signComponent };
    const draft = value.draft as Record<string, unknown>;
    if (bytes !== undefined) {
      draft.futureOptionalMetadata = "";
      draft.futureOptionalMetadata = "x".repeat(bytes - Buffer.byteLength(canonicalize(draft), "utf8"));
    }
    const prepare = () => prepareDacsListingSetupV1({
      draft,
      buyerAuthority: value.buyerAuthority,
      seller: seller as never,
      sellerPublicEndpoint: RESOURCE,
      sellerPayee: PAYEE,
      network: "eip155:84532",
      demosNetwork: "demos:testnet",
      rail: value.rail as never,
      maximumServiceAmount: "1",
      actionMaximumSpendDem: "2",
      safetyMarginDem: "1",
      maximumSpendDem: "10",
      now: 1_000,
    });
    return { value, seller, draft, signComponent, prepare };
  }

  it("prepares a draft of 16,384 canonical bytes with one signature for the Listing and one for its preflight", async () => {
    const { signComponent, prepare } = countingFixture(twoSided, 16_384);
    const { listing } = await prepare();
    expect(twoSided.isListing(listing)).toBe(true);
    expect(signComponent).toHaveBeenCalledTimes(2);
  });

  it("refuses a draft of 16,385 canonical bytes before it asks the signer or reads the history", async () => {
    const { value, signComponent, prepare } = countingFixture(twoSided, 16_385);
    await expect(prepare()).rejects.toMatchObject({
      name: "DacsListingSetupError",
      reasonCode: "listing-candidate-too-large",
      message: "listing-candidate-too-large: the Listing draft has 16385 canonical bytes without its signature, " +
        "over the 16384 bytes of DACS-1 §6.3.4; shorten its text, or publish the long text elsewhere and name it in " +
        "offering.extendedDescriptionUrl with offering.extendedDescriptionHash",
    });
    expect(signComponent).not.toHaveBeenCalled();
    expect(value.adapter.scanOwnAnchorsByNamePrefix).not.toHaveBeenCalled();
  });

  it.each(["an oversized draft", "another seller"])("executes no signature for a prepared Listing with %s", async (change) => {
    // The pre-sign check belongs to the two-sided profile.
    const { value, seller, draft, signComponent, prepare } = countingFixture(twoSided);
    const prepared = await prepare();
    signComponent.mockClear();
    const executor = twoSided.createDacsListingSetupExecutorV1({
      prepared: change === "an oversized draft"
        ? { ...prepared, draft: { ...draft, futureOptionalMetadata: "x".repeat(16_384) } as never }
        : prepared,
      seller: (change === "another seller" ? { ...seller, authority: fixture(twoSided).seller.authority } : seller) as never,
      rail: value.rail as never,
      discovery: { publishActive: vi.fn() },
    });
    await expect(executor({
      plan: prepared.plan,
      consent: {} as never,
      fence: {
        mode: "perform",
        effectId: prepared.plan.effectId,
        planHash: prepared.plan.planHash,
        generation: 1,
        idempotencyKey: "setup",
        assertCurrent: async () => undefined,
      },
    })).resolves.toEqual({
      status: "operator-action",
      reasonCode: "listing-setup-prewrite-failed",
    });
    expect(signComponent).not.toHaveBeenCalled();
    expect(value.adapter.anchorWriteOnce).not.toHaveBeenCalled();
  });

  it("goes on with an ordinary draft whose identity carries a session nonce", async () => {
    const value = fixture();
    const identity: Record<string, unknown> = { ...value.draft.seller.identity };
    delete identity.signature;
    const draft = { ...value.draft, seller: { ...value.draft.seller, identity: { ...identity, sessionNonce: "ab".repeat(32) } } };
    const listing = { ...draft, signature: { algorithm: "ed25519", signer: value.seller.authority, value: Buffer.alloc(64).toString("base64url") } };
    const plan = { kind: "setup", listingContentHash: ordinary.contentHash(listing as unknown as Record<string, unknown>) };
    const executor = createDacsListingSetupExecutorV1({
      prepared: { draft, listing, plan } as never,
      seller: value.seller as never,
      rail: value.rail as never,
      discovery: { publishActive: vi.fn() },
    });
    // The placeholder signature stops it at the next check, after the session nonce was accepted.
    await expect(executor({ plan: plan as never, consent: {} as never, fence: {} as never })).resolves.toMatchObject({
      reasonCode: "listing-setup-publication-mismatch",
    });
  });

  it("asks the signer for an oversized prepared draft without the two-sided profile, as in Phase 0, and publishes nothing", async () => {
    const { value, seller, draft, signComponent, prepare } = countingFixture(ordinary);
    const prepared = await prepare();
    signComponent.mockClear();
    const executor = createDacsListingSetupExecutorV1({
      prepared: { ...prepared, draft: { ...draft, futureOptionalMetadata: "x".repeat(16_384) } as never },
      seller: seller as never,
      rail: value.rail as never,
      discovery: { publishActive: vi.fn() },
    });
    await expect(executor({
      plan: prepared.plan,
      consent: {} as never,
      fence: {
        mode: "perform",
        effectId: prepared.plan.effectId,
        planHash: prepared.plan.planHash,
        generation: 1,
        idempotencyKey: "setup",
        assertCurrent: async () => undefined,
      },
    })).resolves.toMatchObject({ status: "operator-action" });
    expect(signComponent).toHaveBeenCalledOnce();
    expect(value.adapter.anchorWriteOnce).not.toHaveBeenCalled();
  });

  it("signs, reads and writes nothing for a two-sided draft whose identity carries a session nonce", async () => {
    const value = fixture(twoSided);
    const signComponent = vi.fn(value.seller.signComponent);
    const seller = { ...value.seller, signComponent };
    const prepare = (draft: object) => twoSided.prepareDacsListingSetupV1({
      draft,
      buyerAuthority: value.buyerAuthority,
      seller: seller as never,
      sellerPublicEndpoint: RESOURCE,
      sellerPayee: PAYEE,
      network: "eip155:84532",
      demosNetwork: "demos:testnet",
      rail: value.rail as never,
      maximumServiceAmount: "1",
      actionMaximumSpendDem: "2",
      safetyMarginDem: "1",
      maximumSpendDem: "10",
      now: 1_000,
    });
    const prepared = await prepare(value.draft);
    const withNonce = <T extends { seller: { identity: object } }>(artifact: T): T => ({
      ...artifact,
      seller: { ...artifact.seller, identity: { ...artifact.seller.identity, sessionNonce: "ab".repeat(32) } },
    });
    const listing = withNonce(prepared.listing);
    const plan = {
      ...prepared.plan,
      listingContentHash: twoSided.contentHash(listing as unknown as Record<string, unknown>),
    };
    const publishActive = vi.fn();
    const executor = (build: typeof ordinary) => build.createDacsListingSetupExecutorV1({
      prepared: { draft: withNonce(prepared.draft), listing, plan } as never,
      seller: seller as never,
      rail: value.rail as never,
      discovery: { publishActive },
    });
    signComponent.mockClear();
    value.adapter.scanOwnAnchorsByNamePrefix.mockClear();

    await expect(prepare(withNonce(value.draft))).rejects.toMatchObject({
      reasonCode: "listing-candidate-session-nonce",
    });
    const assertCurrent = vi.fn(async () => undefined);
    const run = (build: typeof ordinary) => executor(build)({
      plan: plan as never,
      consent: {} as never,
      fence: {
        mode: "perform",
        effectId: plan.effectId,
        planHash: plan.planHash,
        generation: 1,
        idempotencyKey: "setup",
        assertCurrent,
      },
    });
    await expect(run(twoSided)).resolves.toEqual({
      status: "operator-action",
      reasonCode: "listing-candidate-session-nonce",
    });
    expect(signComponent).not.toHaveBeenCalled();
    expect(assertCurrent).not.toHaveBeenCalled();
    expect(value.adapter.scanOwnAnchorsByNamePrefix).not.toHaveBeenCalled();
    expect(value.adapter.anchorWriteOnce).not.toHaveBeenCalled();
    expect(publishActive).not.toHaveBeenCalled();
    // Without the two-sided profile the executor signs the draft again and goes on, as in Phase 0.
    // This Listing was signed without the nonce, so the comparison that follows refuses it.
    expect(await run(ordinary)).toMatchObject({ reasonCode: "listing-setup-publication-mismatch" });
    expect(signComponent).toHaveBeenCalledOnce();
  });

  it("rejects a rail whose authenticated provenance has been lost", async () => {
    const value = fixture();
    const prepared = await prepareDacsListingSetupV1({
      draft: value.draft,
      buyerAuthority: value.buyerAuthority,
      seller: value.seller as never,
      sellerPublicEndpoint: RESOURCE,
      sellerPayee: PAYEE,
      network: "eip155:84532",
      demosNetwork: "demos:testnet",
      rail: value.rail as never,
      maximumServiceAmount: "1",
      actionMaximumSpendDem: "2",
      safetyMarginDem: "1",
      maximumSpendDem: "10",
      now: 1_000,
    });
    authenticated.value = false;
    expect(() => createDacsListingSetupExecutorV1({
      prepared,
      seller: value.seller as never,
      rail: structuredClone(value.rail) as never,
      discovery: { publishActive: vi.fn() },
    })).toThrow("Listing setup executor options are invalid");
    expect(value.adapter.anchorWriteOnce).not.toHaveBeenCalled();
  });
});

it("checks new Listing text before signing and finishes a retained setup plan", async () => {
  authenticated.value = true;
  const { listingAddress, logicalToStorageProgramName } = await import("@kynesyslabs/dacs/canonical");
  const { ARTIFACT_SEPARATORS, signComponentArtifact } = await import("@kynesyslabs/dacs/artifacts");
  const value = fixture();
  const { draft, seller, adapter } = value;
  const options = {
    draft, seller: seller as never, buyerAuthority: value.buyerAuthority, sellerPublicEndpoint: RESOURCE,
    sellerPayee: PAYEE, network: "eip155:84532", demosNetwork: "demos:testnet", rail: value.rail as never,
    maximumServiceAmount: "1", actionMaximumSpendDem: "2", safetyMarginDem: "1", maximumSpendDem: "10", now: 1_000,
  } as const;
  const signListing = vi.spyOn(seller, "signComponent");
  draft.offering.title = "Report " + "\u0315".repeat(31);
  const normalize = vi.spyOn(String.prototype, "normalize");
  try {
    await expect(prepareDacsListingSetupV1(options)).rejects.toMatchObject({ code: "canonical.combining_mark_limit" });
    expect(normalize.mock.instances).not.toContain(draft.offering.title);
    expect(signListing).not.toHaveBeenCalled();
    expect(adapter.anchorWriteOnce).not.toHaveBeenCalled();
  } finally {
    normalize.mockRestore();
  }
  const listing = await signComponentArtifact(draft as unknown as ListingDraft, ARTIFACT_SEPARATORS.Listing,
    { algorithm: "ed25519", signer: seller.authority, sign: seller.signComponent });
  const programName = logicalToStorageProgramName(listingAddress(seller.authority, draft.listingId, 1));
  adapter.scanOwnAnchorsByNamePrefix.mockResolvedValue({
    status: "ok", anchors: [{ address: LISTING_REF, programName, value: listing } as never],
  });
  const prepared = await prepareDacsListingSetupV1(options);
  expect(prepared.listing).toEqual(listing);
  const executor = createDacsListingSetupExecutorV1({ prepared, seller: seller as never, rail: value.rail as never,
    discovery: { publishActive: async () => ({ status: "published", indexHash: "a".repeat(64) }) } });
  const { plan } = prepared;
  await expect(executor({ plan, consent: {} as never, fence: { mode: "perform", effectId: plan.effectId,
    planHash: plan.planHash, generation: 1, idempotencyKey: "setup", assertCurrent: async () => undefined } }))
    .resolves.toMatchObject({ status: "completed" });
  expect(adapter.anchorWriteOnce).toHaveBeenCalledTimes(1);
  adapter.scanOwnAnchorsByNamePrefix.mockResolvedValue({ status: "ok", anchors: [] });
  draft.offering.title = "Report " + "\u0315".repeat(30);
  await expect(prepareDacsListingSetupV1(options)).resolves.toMatchObject({ draft });
});

it("requires the seller's own visible version and matching content before signing a retained draft", async () => {
  authenticated.value = true;
  const { listingAddress, logicalToStorageProgramName } = await import("@kynesyslabs/dacs/canonical");
  const { ARTIFACT_SEPARATORS, signComponentArtifact } = await import("@kynesyslabs/dacs/artifacts");
  const { draft, seller, buyerAuthority, adapter, rail } = fixture();
  draft.offering.title = "Report " + "\u0315".repeat(31);
  const listing = await signComponentArtifact(draft as unknown as ListingDraft, ARTIFACT_SEPARATORS.Listing,
    { algorithm: "ed25519", signer: seller.authority, sign: seller.signComponent });
  const programName = logicalToStorageProgramName(listingAddress(seller.authority, draft.listingId, 1));
  const prepare = () => prepareDacsListingSetupV1({
    draft, seller: seller as never, buyerAuthority, sellerPublicEndpoint: RESOURCE,
    sellerPayee: PAYEE, network: "eip155:84532", demosNetwork: "demos:testnet", rail: rail as never,
    maximumServiceAmount: "1", actionMaximumSpendDem: "2", safetyMarginDem: "1", maximumSpendDem: "10", now: 1_000,
  });
  const refused = { code: "canonical.combining_mark_limit" };
  const signListing = vi.spyOn(seller, "signComponent");
  draft.seller.identity.presentedBy = buyerAuthority;
  await expect(prepare()).rejects.toMatchObject(refused);
  expect(adapter.scanOwnAnchorsByNamePrefix).not.toHaveBeenCalled();
  draft.seller.identity.presentedBy = seller.authority;
  adapter.scanOwnAnchorsByNamePrefix.mockResolvedValueOnce({ status: "indeterminate", reason: "rpc-unavailable" } as never);
  await expect(prepare()).rejects.toMatchObject({ name: "SubstrateError", cause: refused });
  await expect(prepare()).rejects.toMatchObject(refused);
  adapter.scanOwnAnchorsByNamePrefix.mockResolvedValue({
    status: "ok", anchors: [{ address: LISTING_REF, programName, value: listing } as never],
  });
  draft.offering.title = "Another report " + "\u0315".repeat(31);
  await expect(prepare()).rejects.toMatchObject(refused);
  expect(signListing).not.toHaveBeenCalled();
  expect(adapter.anchorWriteOnce).not.toHaveBeenCalled();
});

it("requires a valid Listing identifier even with matching history in either Unicode form", async () => {
  authenticated.value = true;
  const { canonicalize, listingAddress, logicalToStorageProgramName } = await import("@kynesyslabs/dacs/canonical");
  const { draft, seller, buyerAuthority, adapter, rail } = fixture();
  draft.listingId = "service-e\u0301" + "\u0315".repeat(30);
  const stored = JSON.parse(canonicalize(draft));
  expect(stored.listingId).not.toBe(draft.listingId);
  const signListing = vi.spyOn(seller, "signComponent");
  adapter.scanOwnAnchorsByNamePrefix.mockResolvedValue({
    status: "ok", anchors: [draft.listingId, stored.listingId].map(id => ({
      address: LISTING_REF, programName: logicalToStorageProgramName(listingAddress(seller.authority, id, 1)), value: stored,
    } as never)),
  });
  await expect(prepareDacsListingSetupV1({
    draft, seller: seller as never, buyerAuthority, sellerPublicEndpoint: RESOURCE,
    sellerPayee: PAYEE, network: "eip155:84532", demosNetwork: "demos:testnet", rail: rail as never,
    maximumServiceAmount: "1", actionMaximumSpendDem: "2", safetyMarginDem: "1", maximumSpendDem: "10", now: 1_000,
  })).rejects.toMatchObject({ reasonCode: "listing-candidate-schema-invalid" });
  expect(signListing).not.toHaveBeenCalled();
  expect(adapter.anchorWriteOnce).not.toHaveBeenCalled();
});

it.each(["effect", "journal"])("resumes only the exact Listing in the seller's %s before indexing", async source => {
  authenticated.value = true;
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { canonicalize, contentHash, listingAddress, logicalToStorageProgramName, sha256Hex } = await import("@kynesyslabs/dacs/canonical");
  const { createFsDemosWriteJournal, demosSignedTransactionProofHash } = await import("@kynesyslabs/dacs");
  const { createDacsGuardedSetupPlanV1 } = await import("../src/guardedCommands.js");
  const { DACS_NODE_LIVE_PROFILE } = await import("../src/config.js");
  const { openDacsNodeSqliteDatabase } = await import("../src/sqlite.js");
  const { ARTIFACT_SEPARATORS, signComponentArtifact } = await import("@kynesyslabs/dacs/artifacts");
  const { draft, seller, buyerAuthority, rail, adapter } = fixture();
  draft.offering.title = "Report " + "\u0315".repeat(31);
  const listing = await signComponentArtifact(draft as unknown as ListingDraft, ARTIFACT_SEPARATORS.Listing,
    { algorithm: "ed25519", signer: seller.authority, sign: seller.signComponent });
  const hash = contentHash(listing as unknown as Record<string, unknown>);
  const logicalAddress = listingAddress(seller.authority, draft.listingId, 1);
  const programName = logicalToStorageProgramName(logicalAddress);
  const root = mkdtempSync(join(tmpdir(), "listing-resume-"));
  const retainedSetup = { databasePath: join(root, "seller.sqlite"), journalDirectory: join(root, "journal") };
  const chainIdentity = "test-chain";
  const demosNetwork = "demos-network:sha256:" + sha256Hex(canonicalize({ chainIdentity }));
  const wallet = Buffer.from(seller.publicKey).toString("hex");
  const options = {
    draft, buyerAuthority, sellerPublicEndpoint: RESOURCE, retainedSetup, sellerPayee: PAYEE,
    seller: { ...seller, walletAddress: wallet, chainIdentity: async () => chainIdentity, signComponent: vi.fn(seller.signComponent) },
    network: "eip155:84532" as const, demosNetwork, rail: rail as never, maximumServiceAmount: "1",
    actionMaximumSpendDem: "2", safetyMarginDem: "1", maximumSpendDem: "10", now: 1_000,
  };
  const prepare = () => prepareDacsListingSetupV1({ ...options, seller: options.seller as never });
  const refused = { code: "canonical.combining_mark_limit" };
  try {
    await expect(prepare()).rejects.toMatchObject(refused);
    if (source === "effect") {
      const database = await openDacsNodeSqliteDatabase({ databasePath: retainedSetup.databasePath, mode: "live-demos",
        profile: DACS_NODE_LIVE_PROFILE, role: "seller", authority: seller.authority });
      const plan = createDacsGuardedSetupPlanV1({ effectId: "listing-setup:" + hash, buyerAuthority,
        sellerAuthority: seller.authority, demosNetwork, listingContentHash: hash, safetyMarginDem: "1", maximumSpendDem: "10",
        actions: [{ actionId: "publish-listing", effectId: "listing-anchor:" + hash, maximumSpendDem: "2" }] });
      try {
        database.putEffectIntent({ kind: "setup-write", effectId: plan.effectId, input: plan, bindingHash: plan.planHash,
          idempotencyKey: "setup:guarded-command:v1:" + plan.planHash });
      } finally { database.close(); }
    } else {
      const journal = await createFsDemosWriteJournal({ dir: retainedSetup.journalDirectory });
      const lease = await journal.acquire({ wallet, chainIdentity });
      const valueHash = sha256Hex(canonicalize(listing));
      const metadata = { logicalAddress, contentHash: hash, envelopeHash: valueHash };
      const op = { operation: "CREATE_STORAGE_PROGRAM", programName, metadata, data: listing };
      const signed = { hash: "a".repeat(64), content: { type: "storageProgram", from: wallet, to: LISTING_REF,
        nonce: 1, data: ["storageProgram", op] } };
      try {
        await lease.put({ writeId: "setup", generation: lease.generation, kind: "immutable", operation: "create", stage: "signed",
          logicalName: logicalAddress, programName, owner: wallet, nativeAddress: LISTING_REF, valueHash,
          metadataHash: sha256Hex(canonicalize(metadata)), nonce: 1, updatedAt: 1_000, txRef: signed.hash,
          signedTransaction: canonicalize(signed), signedTransactionHash: demosSignedTransactionProofHash(signed) });
      } finally { await lease.release(); }
    }
    options.seller.walletAddress = "0".repeat(64);
    await expect(prepare()).rejects.toMatchObject(refused);
    options.seller.walletAddress = wallet;
    const original = structuredClone(draft);
    for (const change of [{ listingId: "other" }, { listingVersion: 2 }, { offering: { ...draft.offering, title: draft.offering.title + "!" } }]) {
      Object.assign(draft, change);
      await expect(prepare()).rejects.toMatchObject(refused);
      Object.assign(draft, original);
    }
    expect(options.seller.signComponent).not.toHaveBeenCalled();
    await expect(prepare()).resolves.toMatchObject({ listing });
    expect(adapter.anchorWriteOnce).not.toHaveBeenCalled();
    if (source === "effect") {
      writeFileSync(retainedSetup.databasePath, "unreadable");
    } else {
      const { readdirSync } = await import("node:fs");
      const directory = join(retainedSetup.journalDirectory, "wallets");
      writeFileSync(join(directory, readdirSync(directory)[0]!), "{");
    }
    await expect(prepare()).rejects.toMatchObject(refused);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
