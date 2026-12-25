// Shared by the negotiation tests: two parties with fixed test keys, one Listing with the range 7 to 11, one opening.
import { ed25519Sign, privateKeyFromSeed, publicKeyFromSeed, rawPublicKey } from "../../src/crypto/ed25519.js";
import { contentHash, type IdentityBundle, type Listing, type VerifiedListingInput } from "../../src/index.js";

export const NOW = 1_798_243_200_000;
export const JOB_ID = "01KD9Q0V3M0000000000000001";
export const BUYER_NONCE = "1".repeat(64);
export const SELLER_NONCE = "2".repeat(64);
export const NOTHING_HAPPENED = "Nothing was bought or paid.";

// Test keys from fixed seeds. They sign nothing outside the tests.
export function party(seedByte: number) {
  const seed = new Uint8Array(32).fill(seedByte);
  const claim = `did:demos:agent:${Buffer.from(rawPublicKey(publicKeyFromSeed(seed))).toString("hex")}`;
  const privateKey = privateKeyFromSeed(seed);
  return { claim, sign: (bytes: Uint8Array) => Uint8Array.from(ed25519Sign(bytes, privateKey)) };
}

export type Party = ReturnType<typeof party>;
export const buyer = party(1);
export const seller = party(2);

export function identity(claim: string, presentedAt = NOW - 1_000): IdentityBundle {
  return {
    bundleVersion: "1",
    presentedBy: claim,
    presentedAt,
    claims: [{ ref: claim }],
    presentation: { kind: "per-claim", signatures: [{ ref: claim, signature: "identity-proof" }] },
  };
}

export const vetted = (claim: string, presentedAt?: number) => ({
  identityBundle: identity(claim, presentedAt),
  vetRecordRef: {
    anchor: { kind: "storage-program" as const, locator: `stor:vet-${claim.slice(-8)}` },
    contentHash: "a".repeat(64),
  },
});

export function listing(parameters: Record<string, unknown> = {}): Listing {
  return {
    dacsVersion: "1",
    listingVersion: 3,
    listingId: "example-item",
    requiredCapabilities: ["SR-2", "SR-4"],
    seller: { identity: identity(seller.claim), displayName: "Test seller", publicEndpoint: "https://seller.example/dacs" },
    offering: {
      title: "Example item",
      description: "One negotiated item",
      category: "data.finance",
      tags: ["rfq"],
      deliverable: {
        kind: "attested-payload",
        payloadFormat: "application/json",
        verificationMethod: { kind: "self-signed" },
      },
    },
    buyerRequirement: { requirementVersion: "1", required: [] },
    pipeline: [
      { kind: "negotiate-rfq", parameters: { maxTurns: 4, timeoutSec: 900, ...parameters } },
      { kind: "commit-agreement" },
      { kind: "deliver-attested-payload" },
    ],
    pricing: { kind: "negotiable", bandCenter: { amount: "9", currency: "DEM" }, minPct: 22, maxPct: 22 },
    terms: { deadlineSecAfterCommit: 600 },
    validity: { notBefore: NOW - 10_000, notAfter: NOW + 100_000_000 },
    signature: { algorithm: "ed25519", signer: seller.claim, value: Buffer.alloc(64, 7).toString("base64url") },
  };
}

export function verified(value: Listing = listing()): VerifiedListingInput {
  return {
    disposition: "verified",
    listing: value,
    pin: {
      listingId: value.listingId,
      version: value.listingVersion,
      contentHash: contentHash(value as unknown as Record<string, unknown>),
    },
  };
}

export const openInput = (value: Listing = listing()) => ({
  jobId: JOB_ID,
  verifiedListing: verified(value),
  buyer: vetted(buyer.claim),
  seller: vetted(seller.claim),
  buyerNonce: BUYER_NONCE,
  sellerNonce: SELLER_NONCE,
});

export const agreementSigner = ({ claim, sign }: Party) => ({ party: claim, algorithm: "ed25519" as const, sign });
