import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  discoverListings,
  verifyReadableListingArtifact,
} from "../../src/agent/discover.js";
import { ARTIFACT_SEPARATORS } from "../../src/artifacts/registry.js";
import { signComponentArtifact } from "../../src/artifacts/signatures.js";
import type { Listing, ListingDraft } from "../../src/artifacts/types.js";
import {
  isDeliverableSpec,
  isListing,
  isListingDraft,
  isListingEnvelope,
  isListingPublicEndpoint,
  isVerificationMethod,
  readListingArtifact,
} from "../../src/artifacts/validators.js";
import {
  canonicalize,
  contentHash,
  sha256Hex,
  stripSignature,
} from "../../src/canonical/index.js";
import {
  ed25519Sign,
  ed25519Verify,
  privateKeyFromSeed,
  publicKeyFromRaw,
  publicKeyFromSeed,
  rawPublicKey,
} from "../../src/crypto/index.js";

const VECTOR_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../vendor/DACS-Standard/conformance/vectors/security/listing-preserve-unknown-v0.1.json",
);

const VECTOR = JSON.parse(readFileSync(VECTOR_PATH, "utf8")) as {
  spec: string;
  publicKeys: Record<string, string>;
  fixtures: {
    "listing-with-inert-extension": {
      artifactHash: string;
      listing: Listing;
    };
    "listing-with-unknown-phase": { listing: Record<string, unknown> };
  };
};

const fixture = (): Listing =>
  structuredClone(VECTOR.fixtures["listing-with-inert-extension"].listing);

const verifiedAdmissionFor = (listing: Listing) => {
  const deliverable = listing.offering.deliverable;
  if (
    deliverable.kind !== "attested-payload" ||
    !deliverable.verificationMethod
  ) {
    throw new Error("fixture drift");
  }
  return {
    disposition: "verified" as const,
    step: 9 as const,
    reason: "verified",
    listing,
    listingContentHash: contentHash(
      listing as unknown as Record<string, unknown>,
    ),
    payloadVerificationCapability: {
      operation: "verify" as const,
      disposition: "supported" as const,
      reason: "supported",
      verificationMethodKind: deliverable.verificationMethod.kind,
      verificationMethodHash: sha256Hex(
        canonicalize(deliverable.verificationMethod),
      ),
      deliverableSpecHash: sha256Hex(canonicalize(deliverable)),
    },
  };
};

const verify = (bytes: Uint8Array, signature: Uint8Array, key: Uint8Array) =>
  ed25519Verify(bytes, signature, publicKeyFromRaw(key));

describe("normative DACS-1 §6.3.4 Listing", () => {
  it("accepts and verifies the pinned Standard SIG-5 Listing vector", async () => {
    const listing = fixture();
    const signer = listing.signature.signer;

    expect(VECTOR.spec).toContain("DACS-1 §6.3.4");
    expect(isListing(listing)).toBe(true);
    expect(contentHash(listing as unknown as Record<string, unknown>)).toBe(
      VECTOR.fixtures["listing-with-inert-extension"].artifactHash,
    );

    const verified = await verifyReadableListingArtifact(
      listing as unknown as Record<string, unknown>,
      {
        verify,
        nowMs: () => 1_790_000_000_000,
        resolvePublicKey: (claim) => {
          const encoded = VECTOR.publicKeys[claim];
          return encoded
            ? Uint8Array.from(Buffer.from(encoded, "base64url"))
            : null;
        },
      },
    );
    expect(verified).toMatchObject({ compatibility: "normative" });
    expect(signer).toBe(listing.seller.identity.presentedBy);
  });

  it("returns the exact Listing snapshot authenticated before an async verifier mutates the resolver alias", async () => {
    const listing = fixture();
    const authenticatedDescription = listing.offering.description;
    const resolverMutation = "unsigned resolver mutation after verification";

    const found = await discoverListings(
      ["stor:listing"],
      async () => listing as unknown as Record<string, unknown>,
      {
        verify: async (bytes, signature, key) => {
          const valid = verify(bytes, signature, key);
          listing.offering.description = resolverMutation;
          await Promise.resolve();
          return valid;
        },
        nowMs: () => 1_790_000_000_000,
        validateListing: (raw) => verifiedAdmissionFor(raw as unknown as Listing),
        resolvePublicKey: (claim) => {
          const encoded = VECTOR.publicKeys[claim];
          return encoded
            ? Uint8Array.from(Buffer.from(encoded, "base64url"))
            : null;
        },
      },
    );

    expect(listing.offering.description).toBe(resolverMutation);
    expect(found).toHaveLength(1);
    expect(found[0]!.compatibility).toBe("normative");
    if (found[0]!.compatibility !== "normative") {
      throw new Error("expected normative Listing");
    }
    expect(found[0]!.listing.offering.description).toBe(
      authenticatedDescription,
    );
    expect(
      contentHash(found[0]!.listing as unknown as Record<string, unknown>),
    ).toBe(VECTOR.fixtures["listing-with-inert-extension"].artifactHash);
  });

  it("refuses an expired Listing at fresh admission", async () => {
    const listing = fixture();
    const resolvePublicKey = (claim: string) => {
      const encoded = VECTOR.publicKeys[claim];
      return encoded
        ? Uint8Array.from(Buffer.from(encoded, "base64url"))
        : null;
    };
    const expiredAt = listing.validity.notAfter! + 1;

    await expect(
      verifyReadableListingArtifact(
        listing as unknown as Record<string, unknown>,
        { verify, nowMs: () => expiredAt, resolvePublicKey },
      ),
    ).resolves.toBeNull();
  });

  it("does not let one carried claim authenticate a different unproven payee", async () => {
    const signerSeed = Uint8Array.from(Buffer.alloc(32, 41));
    const payeeSeed = Uint8Array.from(Buffer.alloc(32, 42));
    const signerKey = rawPublicKey(publicKeyFromSeed(signerSeed));
    const signer = `did:demos:agent:${Buffer.from(signerKey).toString("hex")}`;
    const payee = `did:demos:agent:${Buffer.from(
      rawPublicKey(publicKeyFromSeed(payeeSeed)),
    ).toString("hex")}`;
    const draft = stripSignature(
      fixture() as unknown as Record<string, unknown>,
    ) as unknown as ListingDraft;
    draft.seller.identity = {
      bundleVersion: "1",
      presentedBy: payee,
      presentedAt: draft.seller.identity.presentedAt,
      claims: [{ ref: signer }, { ref: payee }],
      presentation: {
        kind: "per-claim",
        signatures: [
          { ref: signer, signature: "signer-presentation" },
          { ref: payee, signature: "payee-presentation" },
        ],
      },
    };
    const signed = await signComponentArtifact(
      draft,
      ARTIFACT_SEPARATORS.Listing,
      {
        algorithm: "ed25519",
        signer,
        sign: (bytes) => ed25519Sign(bytes, privateKeyFromSeed(signerSeed)),
      },
    );

    expect(isListing(signed)).toBe(true); // Normative signer-membership shape.
    await expect(
      verifyReadableListingArtifact(
        signed as unknown as Record<string, unknown>,
        {
          verify,
          nowMs: () => 1_790_000_000_000,
          resolvePublicKey: (claim) => (claim === signer ? signerKey : null),
        },
      ),
    ).resolves.toBeNull();
  });

  it("matches Listing identities by CF-3 while preserving each signed CF-2 reference", async () => {
    const signerSeed = Uint8Array.from(Buffer.alloc(32, 43));
    const signerKey = rawPublicKey(publicKeyFromSeed(signerSeed));
    const signer = `did:demos:agent:${Buffer.from(signerKey).toString("hex")}`;
    const qualifiedPresenter = `${signer}?role=seller`;
    const draft = stripSignature(
      fixture() as unknown as Record<string, unknown>,
    ) as unknown as ListingDraft;
    draft.seller.identity = {
      bundleVersion: "1",
      // CF-2 keeps this qualifier inside the signed artifact. CF-3 excludes it
      // only when resolving the primary identity against the carried claim.
      presentedBy: qualifiedPresenter,
      presentedAt: draft.seller.identity.presentedAt,
      claims: [{ ref: signer }],
      presentation: {
        kind: "per-claim",
        signatures: [{ ref: signer, signature: "signer-presentation" }],
      },
    };
    const signed = await signComponentArtifact(
      draft,
      ARTIFACT_SEPARATORS.Listing,
      {
        algorithm: "ed25519",
        signer,
        sign: (bytes) => ed25519Sign(bytes, privateKeyFromSeed(signerSeed)),
      },
    );

    expect(isListing(signed)).toBe(true);
    await expect(
      verifyReadableListingArtifact(
        signed as unknown as Record<string, unknown>,
        {
          verify,
          nowMs: () => 1_790_000_000_000,
          resolvePublicKey: (claim) => (claim === signer ? signerKey : null),
        },
      ),
    ).resolves.toMatchObject({ compatibility: "normative" });
  });

  it("preserves an inert unknown field in the signed scope", async () => {
    const listing = fixture() as Listing & {
      futureOptionalMetadata: { displayTier: string };
    };
    listing.futureOptionalMetadata.displayTier = "red";

    expect(isListing(listing)).toBe(true); // CORE §B.7 SIG-5 shape is additive.
    await expect(
      verifyReadableListingArtifact(
        listing as unknown as Record<string, unknown>,
        {
          verify,
          nowMs: () => 1_790_000_000_000,
          resolvePublicKey: (claim) => {
            const encoded = VECTOR.publicKeys[claim];
            return encoded
              ? Uint8Array.from(Buffer.from(encoded, "base64url"))
              : null;
          },
        },
      ),
    ).resolves.toBeNull(); // mutation breaks the original signature.
  });

  it("fails closed on the Standard vector with an unknown phase kind", () => {
    const unknown = structuredClone(
      VECTOR.fixtures["listing-with-unknown-phase"].listing,
    );
    expect(isListing(unknown)).toBe(false);
    expect(readListingArtifact(unknown)).toMatchObject({
      compatibility: "normative",
    });
  });

  it("rejects different payment phase kinds sharing one railId (LRR-4)", () => {
    const listing = fixture();
    listing.acceptedRails = [{ railId: "rail:shared" }];
    listing.pipeline.splice(
      2,
      0,
      { kind: "pay-x402", parameters: { rail: "rail:shared" } },
      { kind: "pay-evm-erc20", parameters: { rail: "rail:shared" } },
    );

    expect(isListing(listing)).toBe(false);
    // The envelope remains readable so ordered validation can return the
    // required step-8 rejection; it is never a valid admitted Listing.
    expect(readListingArtifact(listing)).toMatchObject({
      compatibility: "normative",
    });
  });

  it("does not reinterpret an unsupported signature algorithm as Ed25519", async () => {
    const listing = fixture();
    listing.signature.algorithm = "ecdsa-secp256k1";
    expect(isListing(listing)).toBe(true); // normative envelope, unsupported locally

    await expect(
      verifyReadableListingArtifact(
        listing as unknown as Record<string, unknown>,
        {
          verify: () => true,
          nowMs: () => 1_790_000_000_000,
          resolvePublicKey: () => new Uint8Array(32),
        },
      ),
    ).resolves.toBeNull();
  });

  it("supports HTTPS seller.publicEndpoint without inventing another coordinate", () => {
    const draft = stripSignature(
      fixture() as unknown as Record<string, unknown>,
    ) as unknown as ListingDraft;
    const withEndpoint = {
      ...draft,
      seller: {
        ...draft.seller,
        publicEndpoint: "https://seller.example/.well-known/dacs",
      },
    };
    expect(isListingPublicEndpoint(withEndpoint.seller.publicEndpoint)).toBe(
      true,
    );
    expect(isListingDraft(withEndpoint)).toBe(true);
    expect(
      isListingDraft({
        ...withEndpoint,
        seller: { ...withEndpoint.seller, publicEndpoint: "http://127.0.0.1" },
      }),
    ).toBe(false);
    expect("communication" in withEndpoint).toBe(false);
  });

  it("requires normative seller, version, pricing, pipeline, and signature fields", () => {
    const listing = fixture();
    expect(isListing({ ...listing, seller: undefined })).toBe(false);
    expect(isListing({ ...listing, listingVersion: 0 })).toBe(false);
    expect(isListing({ ...listing, pricing: { kind: "future-price" } })).toBe(
      false,
    );
    expect(
      isListing({
        ...listing,
        pipeline: [{ kind: "negotiate-fixed-price" }],
      }),
    ).toBe(false);
    expect(
      isListing({
        ...listing,
        signature: { ...listing.signature, value: `${listing.signature.value}=` },
      }),
    ).toBe(false);
  });

  it("keeps the legacy-optional method readable but enforces DPA-1 pipeline coherence", () => {
    const listing = fixture();
    const unsigned = stripSignature(
      listing as unknown as Record<string, unknown>,
    ) as unknown as ListingDraft;
    const deliverable = unsigned.offering.deliverable;
    if (deliverable.kind !== "attested-payload") throw new Error("fixture drift");
    delete deliverable.verificationMethod;

    // DACS-4 §9.12 retains the optional wire member, so an historical envelope
    // reaches reader step 7. A current producer/session may not use it.
    expect(isDeliverableSpec(deliverable)).toBe(true);
    expect(isListingDraft(unsigned)).toBe(false);
    const signedWithoutMethod = { ...unsigned, signature: listing.signature };
    expect(isListingEnvelope(signedWithoutMethod)).toBe(true);
    expect(isListing(signedWithoutMethod)).toBe(false);
    expect(readListingArtifact(signedWithoutMethod)).toMatchObject({
      compatibility: "normative",
    });

    for (const verificationMethod of [
      null,
      { kind: "future-method" },
      { kind: "tlsnotary" },
    ]) {
      const malformed = {
        kind: "attested-payload",
        payloadFormat: "application/json",
        verificationMethod,
      };
      expect(isDeliverableSpec(malformed)).toBe(false);
      expect(
        isListingDraft({
          ...unsigned,
          offering: { ...unsigned.offering, deliverable: malformed },
        }),
      ).toBe(false);
    }
  });

  it.each([
    ["blank TLSNotary endpoint", { kind: "tlsnotary", endpoint: "" }],
    ["padded TLSNotary endpoint", { kind: "tlsnotary", endpoint: " https://notary.example " }],
    ["blank zkTLS provider", { kind: "zktls", provider: "", programId: "program" }],
    ["blank zkTLS program", { kind: "zktls", provider: "reclaim", programId: "" }],
    [
      "blank proxy URL template",
      { kind: "consensus-backed-proxy", endpoint: { method: "GET", urlTemplate: "" } },
    ],
    ["blank OAuth provider", { kind: "oauth-attested", provider: "", scopes: ["openid"], maxTokenAgeSec: 60 }],
    ["blank OAuth scope", { kind: "oauth-attested", provider: "oidc", scopes: [""], maxTokenAgeSec: 60 }],
    ["zero EVM chain", { kind: "evm-rpc", chainId: 0, contract: `0x${"1".repeat(40)}`, method: "ownerOf" }],
    ["non-address EVM contract", { kind: "evm-rpc", chainId: 1, contract: "0xabc", method: "ownerOf" }],
    ["blank EVM method", { kind: "evm-rpc", chainId: 1, contract: `0x${"1".repeat(40)}`, method: "" }],
  ])("rejects a verification method with %s at every structural write/envelope gate", (_name, method) => {
    expect(isVerificationMethod(method)).toBe(false);
    const listing = fixture();
    const unsigned = stripSignature(
      listing as unknown as Record<string, unknown>,
    ) as unknown as ListingDraft;
    unsigned.offering.deliverable = {
      kind: "attested-payload",
      payloadFormat: "application/json",
      verificationMethod: method as never,
    };
    expect(isDeliverableSpec(unsigned.offering.deliverable)).toBe(false);
    expect(isListingDraft(unsigned)).toBe(false);
    expect(isListingEnvelope({ ...unsigned, signature: listing.signature })).toBe(false);
  });
});

describe("earlier SDK Listing shape", () => {
  const earlierShape = {
    agentId: "did:demos:agent:earlier",
    serviceId: "earlier-service",
    name: "Earlier",
    description: "Listing in the earlier SDK shape",
    claimRequirements: [],
    supportedNegotiation: ["negotiate-fixed-price"],
    supportedPaymentRails: ["pay-x402"],
    supportedDelivery: ["deliver-attested-payload"],
  };

  it("is neither a Listing nor readable as a signed Listing", () => {
    expect(isListing(earlierShape)).toBe(false);
    expect(
      readListingArtifact({ ...earlierShape, signature: "hex-signature" }),
    ).toBeNull();
  });

  it("is refused as a new Listing draft", () => {
    expect(isListingDraft(earlierShape)).toBe(false);
  });
});

const STRING_LENGTH = JSON.parse(
  readFileSync(
    join(
      dirname(fileURLToPath(import.meta.url)),
      "../fixtures/standard-next/listing-string-length-v0.1.json",
    ),
    "utf8",
  ),
) as {
  vectors: Array<{
    name: string;
    field: "displayName" | "title" | "description" | "tag";
    limit: number;
    expected: "pass" | "fail";
    value: string;
  }>;
};

const withListingText = (
  listing: Listing,
  field: (typeof STRING_LENGTH.vectors)[number]["field"],
  value: string,
): Listing => {
  if (field === "displayName") listing.seller.displayName = value;
  else if (field === "title") listing.offering.title = value;
  else if (field === "description") listing.offering.description = value;
  else listing.offering.tags = [value];
  return listing;
};

describe("DACS-1 §6.3.4 Listing text bounds count NFC scalar values", () => {
  it("replays every bounded field of the Standard vectors", () => {
    expect(STRING_LENGTH.vectors).toHaveLength(13);
    expect(new Set(STRING_LENGTH.vectors.map((v) => v.field))).toEqual(
      new Set(["displayName", "title", "description", "tag"]),
    );
  });

  for (const vector of STRING_LENGTH.vectors) {
    it(`${vector.expected === "pass" ? "admits" : "rejects"} ${vector.name}`, () => {
      const listing = withListingText(fixture(), vector.field, vector.value);
      expect(isListing(listing)).toBe(vector.expected === "pass");
      const draft: Record<string, unknown> = { ...listing };
      delete draft.signature;
      expect(isListingDraft(draft)).toBe(vector.expected === "pass");
    });
  }

  // Not Standard vectors. The Standard's cases separate the NFC scalar count from a
  // UTF-16 count and from a pre-NFC count; these separate it from a grapheme-cluster
  // count. Each sequence is one visible character but several scalar values, is
  // already NFC, and (for the last two pairs) has the same UTF-16 length as its
  // scalar count, so only a grapheme-based count would admit the over-bound case.
  const SCALARS_NOT_GRAPHEMES: Array<[string, string, boolean]> = [
    ["66 ZWJ emoji sequences (198 scalars)", "\u{1F469}\u200D\u{1F4BB}".repeat(66), true],
    ["67 ZWJ emoji sequences (201 scalars)", "\u{1F469}\u200D\u{1F4BB}".repeat(67), false],
    ["100 non-composing accents (200 scalars)", "x\u0301".repeat(100), true],
    ["101 non-composing accents (202 scalars)", "x\u0301".repeat(101), false],
    ["100 variation-selector pairs (200 scalars)", "\u00A9\uFE0F".repeat(100), true],
    ["101 variation-selector pairs (202 scalars)", "\u00A9\uFE0F".repeat(101), false],
  ];
  for (const [name, title, expected] of SCALARS_NOT_GRAPHEMES) {
    it(`counts scalar values, not graphemes: ${name}`, () => {
      expect(isListing(withListingText(fixture(), "title", title))).toBe(expected);
    });
  }

  it("gives canonically equivalent titles the same verdict without mutating the input", () => {
    const decomposed = "e\u0301".repeat(200);
    const precomposed = "\u00E9".repeat(200);
    const a = withListingText(fixture(), "title", decomposed);
    const b = withListingText(fixture(), "title", precomposed);
    expect(isListing(a)).toBe(true);
    expect(isListing(b)).toBe(true);
    expect(a.offering.title).toBe(decomposed);
    expect(isListing(withListingText(fixture(), "title", decomposed + "x"))).toBe(false);
  });

  it("still refuses an unpaired surrogate in a signed envelope", () => {
    expect(isListingEnvelope(withListingText(fixture(), "title", "\uD800"))).toBe(false);
  });
});

const LISTING_SIZE_LIMIT = 16_384;

const unsignedCanonicalOctets = (listing: Listing): number => {
  const unsigned: Partial<Listing> = { ...listing };
  delete unsigned.signature;
  return Buffer.byteLength(canonicalize(unsigned), "utf8");
};

/** The fixture with its inert extension padded so the unsigned form is `octets` long. */
const listingWithUnsignedOctets = (octets: number): Listing => {
  const listing = fixture();
  Object.assign(listing, { futureOptionalMetadata: "" });
  const padding = octets - unsignedCanonicalOctets(listing);
  Object.assign(listing, { futureOptionalMetadata: "x".repeat(padding) });
  return listing;
};

const readersAccept = (listing: unknown) => ({
  isListingEnvelope: isListingEnvelope(listing),
  isListing: isListing(listing),
  readListingArtifact: readListingArtifact(listing) !== null,
});
const revision = vi.hoisted(() => ({ phaseOneWire: false }));
vi.mock("../../src/wire/revision.js", () => revision);
const ALL_ACCEPT = { isListingEnvelope: true, isListing: true, readListingArtifact: true };
const ALL_REFUSE = { isListingEnvelope: false, isListing: false, readListingArtifact: false };

describe("Listing size limit measures the form without the top-level signature", () => {
  it("accepts a signed Listing whose unsigned canonical form is exactly 16,384 octets", () => {
    const listing = listingWithUnsignedOctets(LISTING_SIZE_LIMIT);

    expect(unsignedCanonicalOctets(listing)).toBe(LISTING_SIZE_LIMIT);
    expect(Buffer.byteLength(canonicalize(listing), "utf8")).toBeGreaterThan(
      LISTING_SIZE_LIMIT,
    );
    expect(isListingEnvelope(listing)).toBe(true);
    expect(isListing(listing)).toBe(true);
  });

  it("refuses a signed Listing whose unsigned canonical form is 16,385 octets", () => {
    const listing = listingWithUnsignedOctets(LISTING_SIZE_LIMIT + 1);

    expect(unsignedCanonicalOctets(listing)).toBe(LISTING_SIZE_LIMIT + 1);
    expect(isListingEnvelope(listing)).toBe(false);
    expect(isListing(listing)).toBe(false);
    expect(readListingArtifact(listing)).toBeNull();
  });

  it.each<[string, (text: string) => object]>([
    ["an unknown extension", (text) => ({ futureOptionalMetadata: text })],
    ["a top-level signatures member", (text) => ({ signatures: text })],
    ["a nested signature member", (text) => ({ futureOptionalMetadata: { signature: text } })],
    ["two-octet characters", (text) => ({ futureOptionalMetadata: `${"\u00E9".repeat(500)}${text}` })],
    ["characters that NFC composes", (text) => ({ futureOptionalMetadata: `${"e\u0301".repeat(500)}${text}` })],
  ])("counts the canonical octets of %s", (_name, member) => {
    const listing = fixture();
    const padded = (text: string) => Object.assign(listing, member(text));
    const padding = LISTING_SIZE_LIMIT - unsignedCanonicalOctets(padded(""));

    expect(readersAccept(padded("x".repeat(padding)))).toEqual(ALL_ACCEPT);
    expect(unsignedCanonicalOctets(listing)).toBe(LISTING_SIZE_LIMIT);
    expect(readersAccept(padded("x".repeat(padding + 1)))).toEqual(ALL_REFUSE);
  });
});

describe("Listing draft size limit", () => {
  beforeEach(() => { revision.phaseOneWire = true; });
  afterEach(() => { revision.phaseOneWire = false; });

  it("leaves the size of an ordinary draft to the reader of the signed Listing, as in Phase 0", () => {
    revision.phaseOneWire = false;
    expect(isListingDraft(unsigned(listingWithUnsignedOctets(LISTING_SIZE_LIMIT + 1)))).toBe(true);
    expect(readersAccept(listingWithUnsignedOctets(LISTING_SIZE_LIMIT + 1))).toEqual(ALL_REFUSE);
  });

  const unsigned = (listing: Listing): Partial<Listing> => {
    const draft: Partial<Listing> = { ...listing };
    delete draft.signature;
    return draft;
  };

  it("limits the combining marks of a description only in Phase 1", () => {
    const draft = unsigned(fixture());
    draft.offering!.description = "x" + "\u0300".repeat(31);
    expect(isListingDraft(draft)).toBe(false);
    revision.phaseOneWire = false;
    expect(isListingDraft(draft)).toBe(true);
  });

  it("accepts a draft of 16,384 octets and refuses one of 16,385", () => {
    expect(isListingDraft(unsigned(listingWithUnsignedOctets(LISTING_SIZE_LIMIT)))).toBe(true);
    expect(isListingDraft(unsigned(listingWithUnsignedOctets(LISTING_SIZE_LIMIT + 1)))).toBe(false);
  });

  it.each([
    ["two-octet characters", "\u00E9"],
    ["characters that NFC composes", "e\u0301"],
  ])("counts the canonical octets of %s", (_name, character) => {
    const draft = unsigned(fixture());
    const padded = (text: string) => Object.assign(draft, { futureOptionalMetadata: `${character.repeat(500)}${text}` });
    const padding = LISTING_SIZE_LIMIT - Buffer.byteLength(canonicalize(padded("")), "utf8");

    expect(isListingDraft(padded("x".repeat(padding)))).toBe(true);
    expect(isListingDraft(padded("x".repeat(padding + 1)))).toBe(false);
  });
});

/** The fixture with a signature of `algorithm` whose value has `length` characters. */
const listingSignedAs = (algorithm: string, length: number): Listing => {
  const listing = fixture();
  Object.assign(listing.signature, { algorithm, value: "A".repeat(length) });
  return listing;
};

describe("Listing signature value limits", () => {
  // TP-1 leaves the length of the value to the signature verifier (listingValidation.test.ts).
  beforeEach(() => { revision.phaseOneWire = true; });
  afterEach(() => { revision.phaseOneWire = false; });

  // 97 characters are never canonical Base64URL, so 98 is the next length after 96.
  it.each([
    ["ed25519", 86, 87],
    ["ecdsa-secp256k1", 96, 98],
  ])("accepts %s with %i characters and refuses %i", (algorithm, limit, over) => {
    expect(readersAccept(listingSignedAs(algorithm, limit))).toEqual(ALL_ACCEPT);
    expect(readersAccept(listingSignedAs(algorithm, over))).toEqual(ALL_REFUSE);
  });

  it.each([2, 86, 20_000])("accepts sr1-aggregate with %i characters", (length) => {
    expect(readersAccept(listingSignedAs("sr1-aggregate", length))).toEqual(ALL_ACCEPT);
  });

  it.each(["future-algorithm", "constructor"])(
    "does not support a Listing signed with %s",
    (algorithm) => {
      expect(readersAccept(listingSignedAs(algorithm, 86))).toEqual(ALL_REFUSE);
    },
  );

  it.each([
    ["a did:web signer of 125 characters", `did:web:${"a".repeat(117)}`],
    ["a did:web signer of 600 characters", `did:web:${"a".repeat(592)}`],
    ["a signer with a long query", `did:demos:agent:${"ab".repeat(32)}?role=${"s".repeat(900)}`],
  ])("accepts an 86-character Ed25519 value with %s", async (_name, signer) => {
    const listing = listingSignedAs("ed25519", 86);
    listing.seller.identity.presentedBy = signer;
    listing.seller.identity.claims = [{ ref: signer }];
    listing.seller.identity.presentation = {
      kind: "per-claim",
      signatures: [{ ref: signer, signature: "signer-presentation" }],
    };
    listing.signature.signer = signer;

    expect(signer.length).toBeGreaterThan(124);
    expect(readersAccept(listing)).toEqual(ALL_ACCEPT);
    await expect(
      verifyReadableListingArtifact(
        listing as unknown as Record<string, unknown>,
        { trustListings: true, nowMs: () => 1_790_000_000_000 },
      ),
    ).resolves.toMatchObject({ compatibility: "normative" });
  });
});
