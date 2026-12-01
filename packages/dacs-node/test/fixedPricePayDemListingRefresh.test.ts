import { generateKeyPairSync, sign } from "node:crypto";

import { beforeEach, describe, expect, it, vi } from "vitest";

const authenticated = vi.hoisted(() => ({ value: true }));
vi.mock("@kynesyslabs/dacs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@kynesyslabs/dacs")>()),
  isAuthenticatedRailDefinition: () => authenticated.value,
  getAuthenticatedRailProvenance: () => authenticated.value
    ? { registryVersion: 1 } : null,
}));

import { ARTIFACT_SEPARATORS, signComponentArtifact, type Listing } from
  "@kynesyslabs/dacs/artifacts";
import {
  canonicalize,
  contentHash,
  encodeAddressSegment,
  listingAddress,
  sha256Hex,
} from "@kynesyslabs/dacs/canonical";
import { rawPublicKey, signedBytes } from "@kynesyslabs/dacs/crypto";
import { demosAgentClaimRef, identityBundleHash } from "@kynesyslabs/dacs/identity";

import {
  assertDacsFixedPricePayDemListingStillOfferedV1,
} from "../src/fixedPricePayDemBuyerPayment.js";

const RESOURCE = "https://seller.example/buy";
const LISTING_REF = `stor-${"6".repeat(40)}`;
const MARKER_REF = `stor-${"7".repeat(40)}`;

function seller() {
  const keys = generateKeyPairSync("ed25519");
  const publicKey = rawPublicKey(keys.publicKey);
  const authority = demosAgentClaimRef(publicKey);
  const bundle = {
    bundleVersion: "1" as const,
    presentedBy: authority,
    presentedAt: 1_000,
    claims: [{ ref: authority }],
    presentation: {
      kind: "per-claim" as const,
      signatures: [{ ref: authority, signature: "pending" }],
    },
  };
  bundle.presentation.signatures[0]!.signature = sign(
    null,
    signedBytes("dacs-bundle-presentation:v1:", identityBundleHash(bundle)),
    keys.privateKey,
  ).toString("base64url");
  const payee = Buffer.from(publicKey).toString("hex");
  const draft = {
    dacsVersion: "1",
    listingVersion: 1,
    listingId: "generated-live-service-pay-dem",
    seller: {
      identity: bundle,
      displayName: "Generated seller",
      publicEndpoint: RESOURCE,
    },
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
      { kind: "pay-dem", parameters: { rail: "demos-native:DEM" } },
      { kind: "deliver-storage-program" },
    ],
    pricing: { kind: "fixed", price: { amount: "0.5", currency: "DEM" } },
    acceptedRails: [{
      railId: "demos-native:DEM",
      railVersion: 1,
      parameters: { network: "demos", payTo: payee },
    }],
    terms: { deadlineSecAfterCommit: 3_600 },
    validity: { notBefore: 900, notAfter: 2_000 },
  };
  const rail = {
    railVersion: 1,
    railId: "demos-native:DEM",
    railType: "demos-native",
    asset: { kind: "native-dem", symbol: "DEM", decimals: 9 },
    network: { kind: "demos" },
    phaseHandler: "pay-dem",
    parameters: {},
    availability: "live",
    governance: { proposedBy: authority, acceptedAt: 1, anchoring: "single-signer" },
    signature: { algorithm: "ed25519", signer: authority, value: "A".repeat(86) },
  };
  return { keys, publicKey, authority, payee, draft, rail };
}

async function signListing(
  draft: ReturnType<typeof seller>["draft"],
  value: ReturnType<typeof seller>,
): Promise<Listing> {
  return signComponentArtifact(draft, ARTIFACT_SEPARATORS.Listing, {
    algorithm: "ed25519",
    signer: value.authority,
    sign: (bytes) => sign(null, bytes, value.keys.privateKey),
  }) as Promise<Listing>;
}

function discovery(
  listing: Listing,
  listingContentHash: string,
  sellerAuthority: string,
  revocation?: Record<string, unknown>,
) {
  const index = {
    indexVersion: "1",
    generatedAt: 1_000,
    seller: sellerAuthority,
    listings: [{
      listingId: listing.listingId,
      version: listing.listingVersion,
      contentHash: listingContentHash,
      anchor: { kind: "storage-program", locator: LISTING_REF },
      summary: {
        title: listing.offering.title,
        category: listing.offering.category,
        tags: listing.offering.tags,
        priceHint: "0.5",
      },
      status: revocation === undefined ? "active" : "revoked",
      ...(revocation === undefined ? {} : { revocation }),
    }],
  };
  const card = {
    dacs: {
      dacsVersion: "1",
      listings: {
        indexUrl: "https://seller.example/.well-known/dacs/listings.json",
        indexHash: `sha256-${sha256Hex(canonicalize(index))}`,
      },
    },
  };
  return { index, card };
}

function revocationBinding(listing: Listing, listingContentHash: string, value: ReturnType<typeof seller>) {
  const markerBody = {
    listingId: listing.listingId,
    listingVersion: listing.listingVersion,
    listingContentHash,
    revokedAt: 1_000,
  };
  const marker = {
    ...markerBody,
    signature: {
      algorithm: "ed25519" as const,
      signer: value.authority,
      value: sign(
        null,
        signedBytes("dacs-revocation:v1:", contentHash(markerBody)),
        value.keys.privateKey,
      ).toString("base64url"),
    },
  };
  return {
    marker,
    binding: {
      sellerPrimaryClaim: listing.seller.identity.presentedBy,
      listingId: listing.listingId,
      listingVersion: listing.listingVersion,
      listingContentHash,
      logicalAddress: `dacs1-revoked:${encodeAddressSegment(
        listing.seller.identity.presentedBy,
      )}:${listing.listingId}:v${listing.listingVersion}`,
      markerAnchor: { kind: "storage-program", locator: MARKER_REF },
      markerContentHash: contentHash(marker),
    },
  };
}

async function offer(current?: { amount: string } | { revoked: true }) {
  const value = seller();
  const committed = await signListing(value.draft, value);
  const committedContentHash = contentHash(committed as unknown as Record<string, unknown>);
  const revisedDraft = structuredClone(value.draft);
  if (current !== undefined && "amount" in current) {
    revisedDraft.pricing.price.amount = current.amount;
  }
  const published = current !== undefined && "amount" in current
    ? await signListing(revisedDraft, value)
    : committed;
  const publishedHash = contentHash(published as unknown as Record<string, unknown>);
  const revoked = current !== undefined && "revoked" in current
    ? revocationBinding(published, publishedHash, value)
    : undefined;
  const surface = discovery(
    published,
    publishedHash,
    value.authority,
    revoked?.binding,
  );
  const logicalAddress = listingAddress(
    published.seller.identity.presentedBy,
    published.listingId,
    published.listingVersion,
  );
  const readAnchor = vi.fn(async (locator: string) => {
    if (locator === LISTING_REF) return published as unknown as Record<string, unknown>;
    if (locator === MARKER_REF) return revoked?.marker as unknown as Record<string, unknown>;
    return null;
  });
  const broadcast = vi.fn(async () => "tx");
  const options = {
    listingRef: LISTING_REF,
    committedListing: committed,
    committedContentHash,
    agreedAmount: "0.5",
    sellerAuthority: value.authority,
    sellerPublicKey: value.publicKey,
    sellerPublicEndpoint: RESOURCE,
    sellerPayee: value.payee,
    rail: value.rail,
    maximumServiceAmount: "1",
    now: 1_000,
    readAnchor,
    authenticateAnchor: vi.fn(async (input: {
      logicalAddress: string;
      nativeAddress: string;
      contentHash: string;
    }) => (input.logicalAddress === logicalAddress &&
        input.nativeAddress === LISTING_REF &&
        input.contentHash === publishedHash) ||
      (revoked !== undefined &&
        input.logicalAddress === revoked.binding.logicalAddress &&
        input.nativeAddress === MARKER_REF &&
        input.contentHash === revoked.binding.markerContentHash)),
    readJson: vi.fn(async (url: string) => url.endsWith("agent.json")
      ? surface.card : surface.index),
  };
  return { options, readAnchor, broadcast };
}

async function pay(built: Awaited<ReturnType<typeof offer>>) {
  await assertDacsFixedPricePayDemListingStillOfferedV1(built.options as never);
  return built.broadcast();
}

describe("fixed-price pay-dem listing refresh before broadcast", () => {
  beforeEach(() => { authenticated.value = true; });

  it("broadcasts once when the current Listing still matches the commitment", async () => {
    const built = await offer();
    await expect(pay(built)).resolves.toBe("tx");
    expect(built.readAnchor).toHaveBeenCalledWith(LISTING_REF);
    expect(built.broadcast).toHaveBeenCalledOnce();
  });

  it("does not broadcast when the seller changes the Listing price", async () => {
    const built = await offer({ amount: "0.25" });
    await expect(pay(built)).rejects.toMatchObject({
      reasonCode: "pay-dem-listing-terms-changed",
    });
    expect(built.readAnchor).toHaveBeenCalledWith(LISTING_REF);
    expect(built.broadcast).not.toHaveBeenCalled();
  });

  it("does not broadcast when the seller revokes the Listing", async () => {
    const built = await offer({ revoked: true });
    await expect(pay(built)).rejects.toMatchObject({
      reasonCode: "pay-dem-listing-revoked",
    });
    expect(built.readAnchor).toHaveBeenCalledWith(LISTING_REF);
    expect(built.broadcast).not.toHaveBeenCalled();
  });

  it("does not broadcast when the Listing cannot be read", async () => {
    const built = await offer();
    built.readAnchor.mockRejectedValue(new Error("anchor unavailable"));
    await expect(pay(built)).rejects.toMatchObject({
      reasonCode: "pay-dem-listing-refresh-missing",
    });
    expect(built.broadcast).not.toHaveBeenCalled();
  });
});
