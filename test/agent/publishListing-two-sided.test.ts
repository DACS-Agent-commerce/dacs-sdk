import "../wire/private/revision.js";
import { describe, expect, test, vi } from "vitest";
import { RUNS } from "../ingress/signing/signer-runs.js";
import * as signing from "../../src/ingress/v1/signing/record-signing-bytes.js";

import {
  publishListingCore,
  type PublishListingDeps,
} from "../../src/agent/publishListingCore.js";
import { ARTIFACT_SEPARATORS } from "../../src/artifacts/registry.js";
import {
  signComponentArtifact,
  verifyComponentSignature,
} from "../../src/artifacts/signatures.js";
import type { ListingDraft } from "../../src/artifacts/types.js";
import { hasListingDraftShape, isListing, isListingDraft, readListingArtifact } from "../../src/artifacts/validators.js";
import {
  canonicalize,
  contentHash,
  listingAddress,
  logicalToStorageProgramName,
  sha256Hex,
} from "../../src/canonical/index.js";
import {
  ed25519Sign,
  ed25519Verify,
  privateKeyFromSeed,
  publicKeyFromRaw,
  publicKeyFromSeed,
  rawPublicKey,
} from "../../src/crypto/index.js";
import { DacsError, SubstrateError } from "../../src/errors.js";
import { demosAgentClaimRef } from "../../src/identity/demos.js";
import {
  createInMemoryDemosWriteJournal,
  DemosAdapter,
} from "../../src/substrate/index.js";

// Generic resolver-backed Demos DID. The self-certifying `demos:agent`
// profile is reserved for an exact 32-byte lowercase key.
const SELLER = "did:demos:seller";
const priv = privateKeyFromSeed(Uint8Array.from(Buffer.alloc(32, 7)));
const sign = (bytes: Uint8Array) => ed25519Sign(bytes, priv);

/** In-memory anchor store implementing the write-once seam. */
function fakeDeps() {
  const store = new Map<string, Record<string, unknown>>();
  const addresses = new Map<string, string>();
  const stats: {
    creates: number;
    lastMetadata?: Record<string, unknown>;
  } = { creates: 0 };
  const deps: PublishListingDeps & {
    store: Map<string, Record<string, unknown>>;
    stats: {
      creates: number;
      lastMetadata?: Record<string, unknown>;
    };
  } = {
    store,
    stats,
    sign,
    resolvePayloadVerificationCapability: () => ({ disposition: "supported" }),
    loadRailResolution: (draft) => ({
      trustPhase: "PA-1",
      trustPolicyAcceptsPA1: true,
      payPhases: draft.pipeline
        .filter((phase) => phase.kind.startsWith("pay-"))
        .map((phase) => ({ kind: phase.kind, rail: phase.parameters?.rail })),
      acceptedRails: draft.acceptedRails ?? [],
      registry: { state: "not-used", entries: [], definitions: [] },
      inCodeDefinitions: [
        {
          railId: "x402:default",
          railVersion: 1,
          phaseHandler: "pay-x402",
          governanceAnchoring: "in-code",
          signatureValid: true,
        },
      ],
    }),
    scanOwnAnchorsByNamePrefix: async (prefix) => ({
      status: "ok",
      anchors: [...addresses.entries()]
        .filter(([name]) => name.startsWith(prefix))
        .map(([programName, address]) => ({
          address,
          programName,
          value: store.get(address)!,
        })),
    }),
    writeArtifact: async (_logicalAddress, value, options) => {
      const name = options.storageName;
      stats.lastMetadata = options.anchor.metadata;
      const existingAddress = addresses.get(name);
      if (existingAddress) {
        const existing = store.get(existingAddress)!;
        const candidate = structuredClone(
          value as Record<string, unknown>,
        );
        if (
          contentHash(existing) !==
          contentHash(candidate)
        ) {
          throw new DacsError(
            `immutable anchor ${name} already exists with different signed-scope content`,
          );
        }
        return { address: existingAddress };
      }

      // Deliberately nonce-like rather than name-derived: current Demos create
      // addresses are not predictable from the logical program name (#70).
      const address = `stor-${addresses.size + 1}`;
      addresses.set(name, address);
      // Model a storage serialization boundary rather than retaining the
      // immutable callback object by reference.
      store.set(address, structuredClone(value as Record<string, unknown>));
      stats.creates += 1;
      return { address, txRef: `tx-${address}` };
    },
  };
  return deps;
}

const listing = (over: Record<string, unknown> = {}) => {
  const { description, ...topLevel } = over;
  return {
    dacsVersion: "1" as const,
    listingVersion: 1,
    listingId: "market-data",
    seller: {
      identity: {
        bundleVersion: "1" as const,
        presentedBy: SELLER,
        presentedAt: 1_780_000_000_000,
        claims: [{ ref: SELLER }],
        presentation: {
          kind: "per-claim" as const,
          signatures: [{ ref: SELLER, signature: "identity-presentation" }],
        },
      },
      displayName: "Market Data",
      publicEndpoint: "https://seller.example/dacs",
    },
    offering: {
      title: "Market Data",
      description:
        typeof description === "string" ? description : "EOD prices",
      category: "data.finance",
      tags: ["market-data"],
      deliverable: {
        kind: "attested-payload" as const,
        payloadFormat: "application/json",
        verificationMethod: { kind: "self-signed" as const },
      },
    },
    buyerRequirement: { requirementVersion: "1" as const, required: [] },
    pipeline: [
      { kind: "negotiate-fixed-price" as const },
      { kind: "commit-agreement" as const },
      { kind: "pay-x402" as const, parameters: { rail: "x402:default" } },
      { kind: "deliver-attested-payload" as const },
    ],
    pricing: {
      kind: "fixed" as const,
      price: { amount: "1", currency: "USDC" },
    },
    acceptedRails: [{ railId: "x402:default" }],
    terms: { deadlineSecAfterCommit: 3_600 },
    validity: { notBefore: 1_780_000_000_000 },
    ...topLevel,
  };
};

const signedListing = (over: Record<string, unknown> = {}) =>
  signComponentArtifact(listing(over), ARTIFACT_SEPARATORS.Listing, {
    algorithm: "ed25519",
    signer: SELLER,
    sign,
  });

describe("publishListingCore (§6.3.4 versioned + write-once — #29/#46)", () => {
  test("DPA-1 rejects a missing method before capability resolution, signing, or anchoring", async () => {
    const deps = fakeDeps();
    let capabilityReads = 0;
    let signCalls = 0;
    deps.resolvePayloadVerificationCapability = () => {
      capabilityReads += 1;
      return { disposition: "supported" };
    };
    deps.sign = (bytes) => {
      signCalls += 1;
      return sign(bytes);
    };
    const candidate = listing() as ListingDraft;
    const deliverable = candidate.offering.deliverable;
    delete (deliverable as { verificationMethod?: unknown }).verificationMethod;

    await expect(publishListingCore(candidate, deps)).rejects.toThrow(
      /normative unsigned DACS-1.*Listing/,
    );
    expect(capabilityReads).toBe(0);
    expect(signCalls).toBe(0);
    expect(deps.stats.creates).toBe(0);
  });

  test("does not require a payload-method resolver for a non-attested delivery", async () => {
    const deps = fakeDeps();
    delete deps.resolvePayloadVerificationCapability;
    const base = listing();
    const candidate = listing({
      offering: {
        ...base.offering,
        deliverable: { kind: "storage-program" as const },
      },
      pipeline: [
        { kind: "negotiate-fixed-price" as const },
        { kind: "commit-agreement" as const },
        { kind: "pay-x402" as const, parameters: { rail: "x402:default" } },
        { kind: "deliver-storage-program" as const },
      ],
    });

    await expect(publishListingCore(candidate, deps)).resolves.toMatchObject({
      ref: "stor-1",
    });
  });

  test.each([
    ["unsupported", "not-installed"],
    ["indeterminate", "dependency-offline"],
    ["error", "dependency-failed"],
  ] as const)(
    "DPA-1 refuses a %s producer before rail reads, signing, or anchoring",
    async (disposition, reason) => {
      const deps = fakeDeps();
      let railReads = 0;
      let historyReads = 0;
      let signCalls = 0;
      deps.resolvePayloadVerificationCapability = () => ({ disposition, reason });
      deps.loadRailResolution = () => {
        railReads += 1;
        throw new Error("must not resolve rails");
      };
      deps.scanOwnAnchorsByNamePrefix = async () => {
        historyReads += 1;
        return { status: "ok", anchors: [] };
      };
      deps.sign = (bytes) => {
        signCalls += 1;
        return sign(bytes);
      };

      await expect(publishListingCore(listing(), deps)).rejects.toMatchObject({
        message: expect.stringContaining(`method is ${disposition}`),
        category:
          disposition === "unsupported" ? "permanent" : "transient",
      });
      expect(railReads).toBe(0);
      expect(historyReads).toBe(0);
      expect(signCalls).toBe(0);
      expect(deps.stats.creates).toBe(0);
    },
  );

  test.each([
    ["tlsnotary", { kind: "tlsnotary", endpoint: "" }],
    ["zktls-provider", { kind: "zktls", provider: "", programId: "program" }],
    ["zktls-program", { kind: "zktls", provider: "reclaim", programId: "" }],
    ["proxy", { kind: "consensus-backed-proxy", endpoint: { method: "GET", urlTemplate: "" } }],
    ["oauth-provider", { kind: "oauth-attested", provider: "", scopes: ["openid"], maxTokenAgeSec: 60 }],
    ["oauth-scope", { kind: "oauth-attested", provider: "oidc", scopes: [""], maxTokenAgeSec: 60 }],
    ["evm-contract", { kind: "evm-rpc", chainId: 1, contract: "0xabc", method: "ownerOf" }],
    ["evm-method", { kind: "evm-rpc", chainId: 1, contract: `0x${"1".repeat(40)}`, method: "" }],
  ])("refuses malformed %s method configuration before resolver or side effects", async (_name, method) => {
    const deps = fakeDeps();
    let capabilityReads = 0;
    let signCalls = 0;
    deps.resolvePayloadVerificationCapability = () => {
      capabilityReads += 1;
      return { disposition: "supported" };
    };
    deps.sign = (bytes) => {
      signCalls += 1;
      return sign(bytes);
    };
    const candidate = listing() as ListingDraft;
    const deliverable = candidate.offering.deliverable;
    if (deliverable.kind !== "attested-payload") throw new Error("fixture drift");
    deliverable.verificationMethod = method as never;

    await expect(publishListingCore(candidate, deps)).rejects.toThrow(
      /normative unsigned DACS-1.*Listing/,
    );
    expect(capabilityReads).toBe(0);
    expect(signCalls).toBe(0);
    expect(deps.stats.creates).toBe(0);
  });

  test("passes the exact method/spec and their full hashes to producer capability resolution", async () => {
    const deps = fakeDeps();
    const candidate = listing() as ListingDraft;
    const deliverable = candidate.offering.deliverable;
    if (deliverable.kind !== "attested-payload") throw new Error("fixture drift");
    const method = {
      kind: "tlsnotary" as const,
      endpoint: "https://notary.example/session",
      extension: { policy: "exact-bytes" },
    };
    deliverable.verificationMethod = method;
    deps.resolvePayloadVerificationCapability = (input) => {
      expect(input.operation).toBe("produce");
      expect(input.verificationMethod).not.toBe(method);
      expect(input.deliverableSpec).not.toBe(deliverable);
      expect(input.verificationMethod).toEqual(method);
      expect(input.deliverableSpec).toEqual(deliverable);
      expect(input.verificationMethod).toHaveProperty(
        "extension.policy",
        "exact-bytes",
      );
      expect(input.verificationMethodHash).toBe(
        sha256Hex(canonicalize(method)),
      );
      expect(input.deliverableSpecHash).toBe(
        sha256Hex(canonicalize(deliverable)),
      );
      return { disposition: "supported" };
    };

    await expect(publishListingCore(candidate, deps)).resolves.toMatchObject({
      ref: "stor-1",
    });
  });

  test("refuses a capability resolver that mutates the to-be-signed method/spec", async () => {
    const deps = fakeDeps();
    let signCalls = 0;
    deps.sign = (bytes) => {
      signCalls += 1;
      return sign(bytes);
    };
    deps.resolvePayloadVerificationCapability = ({ deliverableSpec }) => {
      (deliverableSpec as { payloadFormat: string }).payloadFormat = "text/plain";
      return { disposition: "supported" };
    };

    const candidate = listing();
    const before = structuredClone(candidate);
    await expect(publishListingCore(candidate, deps)).rejects.toMatchObject({
      message: expect.stringMatching(/resolution-mutated-input/),
      category: "permanent",
    });
    expect(candidate).toEqual(before);
    expect(signCalls).toBe(0);
    expect(deps.stats.creates).toBe(0);
  });

  test("contains a resolver mutation before a thrown dependency error", async () => {
    const deps = fakeDeps();
    let signCalls = 0;
    deps.sign = (bytes) => {
      signCalls += 1;
      return sign(bytes);
    };
    deps.resolvePayloadVerificationCapability = ({ deliverableSpec }) => {
      (deliverableSpec as { payloadFormat: string }).payloadFormat = "text/plain";
      throw new Error("notary offline");
    };
    const candidate = listing();
    const before = structuredClone(candidate);

    await expect(publishListingCore(candidate, deps)).rejects.toMatchObject({
      category: "transient",
    });
    expect(candidate).toEqual(before);
    expect(signCalls).toBe(0);
    expect(deps.stats.creates).toBe(0);
  });

  test("a delayed resolver mutation cannot swap the approved method/spec before signing", async () => {
    const deps = fakeDeps();
    let signCalls = 0;
    deps.sign = (bytes) => {
      signCalls += 1;
      return sign(bytes);
    };
    deps.resolvePayloadVerificationCapability = ({ deliverableSpec }) => {
      queueMicrotask(() => {
        (deliverableSpec as { payloadFormat: string }).payloadFormat = "text/plain";
      });
      return { disposition: "supported" };
    };
    const candidate = listing();
    await expect(publishListingCore(candidate, deps)).rejects.toThrow(
      /resolution-mutated-input/,
    );
    expect(candidate.offering.deliverable).toMatchObject({
      payloadFormat: "application/json",
    });
    expect(signCalls).toBe(0);
    expect(deps.stats.creates).toBe(0);
  });

  test("a live capability-decision envelope cannot authorize publication", async () => {
    const deps = fakeDeps();
    let signCalls = 0;
    deps.sign = (bytes) => {
      signCalls += 1;
      return sign(bytes);
    };
    deps.resolvePayloadVerificationCapability = () => new Proxy(
      { disposition: "supported" as const },
      {},
    );

    await expect(publishListingCore(listing(), deps)).rejects.toMatchObject({
      message: expect.stringMatching(/resolution-invalid/),
      category: "permanent",
    });
    expect(signCalls).toBe(0);
    expect(deps.stats.creates).toBe(0);
  });

  test("LP-6 refuses pay-bearing publication without authoritative rail resolution", async () => {
    const deps = fakeDeps();
    delete deps.loadRailResolution;
    await expect(publishListingCore(listing(), deps)).rejects.toThrow(/LP-6/);
    expect(deps.stats.creates).toBe(0);
  });

  test("LP-6 snapshots the rail-authority result before reading it", async () => {
    const deps = fakeDeps();
    const load = deps.loadRailResolution!;
    let signCalls = 0;
    deps.sign = (bytes) => {
      signCalls += 1;
      return sign(bytes);
    };
    deps.loadRailResolution = async (draft) => new Proxy(
      await load(draft),
      {},
    );

    await expect(publishListingCore(listing(), deps)).rejects.toThrow(
      /rail resolution was indeterminate/,
    );
    expect(signCalls).toBe(0);
    expect(deps.stats.creates).toBe(0);
  });

  test.each([
    ["trust phase", (authority: Record<string, unknown>) => {
      authority.trustPhase = "PA-future";
    }],
    ["PA-1 policy", (authority: Record<string, unknown>) => {
      authority.trustPolicyAcceptsPA1 = "yes";
    }],
    ["registry state", (authority: Record<string, unknown>) => {
      (authority.registry as Record<string, unknown>).state = "future";
    }],
  ] as const)(
    "LP-6 rejects malformed runtime rail authority %s before signing",
    async (_name, mutate) => {
      const deps = fakeDeps();
      const load = deps.loadRailResolution!;
      let signCalls = 0;
      deps.sign = (bytes) => {
        signCalls += 1;
        return sign(bytes);
      };
      deps.loadRailResolution = async (draft) => {
        const authority = structuredClone(await load(draft)) as unknown as Record<string, unknown>;
        mutate(authority);
        return authority as never;
      };

      await expect(publishListingCore(listing(), deps)).rejects.toThrow(
        /rail resolution is indeterminate \(malformed-rail-authority\)/,
      );
      expect(signCalls).toBe(0);
      expect(deps.stats.creates).toBe(0);
    },
  );

  test("LP-6 refuses an indeterminate rail authority before signing or anchoring", async () => {
    const deps = fakeDeps();
    deps.loadRailResolution = (draft) => ({
      trustPhase: "PA-2",
      payPhases: draft.pipeline
        .filter((phase) => phase.kind.startsWith("pay-"))
        .map((phase) => ({ kind: phase.kind, rail: phase.parameters?.rail })),
      acceptedRails: draft.acceptedRails ?? [],
      registry: { state: "unavailable", entries: [], definitions: [] },
    });
    await expect(publishListingCore(listing(), deps)).rejects.toThrow(
      /indeterminate.*registry-unavailable.*LP-6/,
    );
    expect(deps.stats.creates).toBe(0);
  });

  test("offers only a checked Listing draft to the signer and writer", async () => {
    const deps = fakeDeps();
    const signDraft = vi.spyOn(deps, "sign");
    const write = vi.spyOn(deps, "writeArtifact");
    for (const run of [RUNS.RevocationMarker, RUNS.IdentityBundle, RUNS.CompositeVerificationRecord,
      RUNS.RailDefinition, RUNS.PayeeBoundAgreementDocument, RUNS.FinalityCommitmentRecord, RUNS.SettlementEvidence]) {
      await expect(publishListingCore((await run()).record as ListingDraft, deps)).rejects.toThrow();
    }
    const build = signing.signingBytesFor;
    const check = vi.spyOn(signing, "signingBytesFor").mockImplementationOnce((record, kind) => build(record, kind, () => false));
    try {
      await expect(publishListingCore(listing(), deps)).rejects.toThrow("Listing draft cannot be signed");
    } finally {
      check.mockRestore();
    }
    expect(signDraft).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    await publishListingCore(listing(), deps);
    expect(signDraft).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
  });

  test("publishes a normative signed v1 and returns its exact LR-1 pin", async () => {
    const deps = fakeDeps();
    const res = await publishListingCore(listing(), deps);
    expect(res.ref).toBe("stor-1");
    expect(res.txRef).toBeDefined();
    const stored = deps.store.get(res.ref)!;
    expect(stored.seller).toMatchObject({
      displayName: "Market Data",
      publicEndpoint: "https://seller.example/dacs",
    });
    expect(stored.signature).toMatchObject({
      algorithm: "ed25519",
      signer: SELLER,
    });
    expect((stored.signature as { value: string }).value).toMatch(
      /^[A-Za-z0-9_-]+$/,
    );
    expect(res.listingPin).toEqual({
      listingId: "market-data",
      version: 1,
      contentHash: contentHash(stored),
    });
    expect(deps.stats.lastMetadata).toEqual({
      logicalAddress: listingAddress(SELLER, "market-data", 1),
    });
  });

  test("rejects a non-canonical listing identifier before anchoring", async () => {
    const deps = fakeDeps();
    await expect(
      publishListingCore(listing({ listingId: "caf\u0065\u0301" }), deps),
    ).rejects.toThrow(/normative unsigned DACS-1/);
    expect(deps.stats.creates).toBe(0);
  });

  test("pins one deep listing snapshot across asynchronous history lookup", async () => {
    const deps = fakeDeps();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    deps.scanOwnAnchorsByNamePrefix = async () => {
      await gate;
      return { status: "ok", anchors: [] };
    };
    const input = listing();
    const expectedLogical = listingAddress(SELLER, "market-data", 1);

    const pending = publishListingCore(input, deps);
    input.listingId = "mutated-after-call";
    (input.buyerRequirement.required as unknown[]).push({
      claim: { kind: "domain", host: "mutated.example" },
    });
    release();

    const result = await pending;
    expect(result.logicalAddress).toBe(expectedLogical);
    expect(deps.store.get(result.ref)).toMatchObject({
      listingId: "market-data",
      buyerRequirement: { required: [] },
    });
  });

  test("rejects a malformed normative Listing before scanning or anchoring", async () => {
    const deps = fakeDeps();
    deps.scanOwnAnchorsByNamePrefix = async () => {
      throw new Error("history scan must not run");
    };

    await expect(
      publishListingCore(
        listing({ pipeline: "not-an-array" as never }),
        deps,
      ),
    ).rejects.toThrow(/normative unsigned DACS-1/);
    expect(deps.stats.creates).toBe(0);
  });

  test.each([
    ["a nonce", "ab".repeat(32)],
    ["an empty text", ""],
    ["128 characters", "a".repeat(128)],
  ])("a draft with %s as its identity's session nonce is refused before any callback", async (_name, sessionNonce) => {
    const calls: string[] = [];
    const deps = fakeDeps();
    for (const name of [
      "sign",
      "scanOwnAnchorsByNamePrefix",
      "writeArtifact",
      "loadRailResolution",
      "resolvePayloadVerificationCapability",
    ] as const) {
      const inner = deps[name] as (...args: unknown[]) => unknown;
      Object.assign(deps, { [name]: (...args: unknown[]) => { calls.push(name); return inner(...args); } });
    }
    const draft = listing() as ListingDraft;
    draft.seller.identity.sessionNonce = sessionNonce;

    await expect(publishListingCore(draft, deps)).rejects.toMatchObject({
      name: "DacsError",
      code: "listing.identity_session_nonce",
      category: "permanent",
      message: "A Listing's identity must not carry a session nonce.",
    });
    expect(calls).toEqual([]);

    const oversized = { ...draft, futureOptionalMetadata: "x".repeat(16_385) };
    await expect(publishListingCore(oversized, deps)).rejects.toMatchObject({ code: "listing.identity_session_nonce" });
    expect(calls).toEqual([]);

    delete draft.seller.identity.sessionNonce;
    const published = await publishListingCore(draft, deps);
    const stored = deps.store.get(published.ref)!;
    expect(isListing(stored)).toBe(true);
    expect((stored as { seller: { identity: object } }).seller.identity).toEqual(listing().seller.identity);
    expect(calls.filter((name) => name === "sign" || name === "writeArtifact")).toEqual(["sign", "writeArtifact"]);
  });

  test("a stored version whose identity has a session nonce is read as a version of the Listing", async () => {
    const deps = fakeDeps();
    const { seller } = listing();
    const stored = await signedListing({
      seller: { ...seller, identity: { ...seller.identity, sessionNonce: "ab".repeat(32) } },
    });
    expect(isListing(stored)).toBe(true);
    expect(readListingArtifact(stored)).toMatchObject({ compatibility: "normative", listing: stored });
    await deps.writeArtifact("", stored, {
      storageName: logicalToStorageProgramName(listingAddress(SELLER, "market-data", 1)),
      anchor: { metadata: {} },
    } as never);

    const published = await publishListingCore(listing({ listingVersion: 2 }) as ListingDraft, deps);
    expect(published.listingPin.version).toBe(2);
    expect(deps.stats.creates).toBe(2);
  });

  test("publishes the exact input snapshot signed before an async signer mutates the caller draft", async () => {
    const deps = fakeDeps();
    const draft = listing({ description: "authenticated publication A" });
    deps.sign = async (bytes) => {
      const signature = ed25519Sign(bytes, priv);
      draft.offering.description = "unsigned publication B";
      await Promise.resolve();
      return signature;
    };

    const result = await publishListingCore(draft, deps);
    const stored = deps.store.get(result.ref)!;
    expect(draft.offering.description).toBe("unsigned publication B");
    expect(
      (stored.offering as { description: string }).description,
    ).toBe("authenticated publication A");

    const verdict = await verifyComponentSignature(
      stored,
      ARTIFACT_SEPARATORS.Listing,
      {
        isSignerAuthorized: (_artifact, signature) =>
          signature.signer === SELLER,
        resolvePublicKey: () =>
          rawPublicKey(
            publicKeyFromSeed(Uint8Array.from(Buffer.alloc(32, 7))),
          ),
        verify: ({ signedBytes, signature, publicKey }) =>
          ed25519Verify(
            signedBytes,
            Uint8Array.from(Buffer.from(signature.value, "base64url")),
            publicKeyFromRaw(publicKey),
          ),
      },
    );
    expect(verdict.status).toBe("valid");
    expect(result.listingPin.contentHash).toBe(contentHash(stored));
  });

  test("publishes immutable signed bytes when an async anchor attempts nested mutation", async () => {
    const deps = fakeDeps();
    const writeArtifact = deps.writeArtifact;
    let mutationBlocked = false;
    deps.writeArtifact = async (logicalAddress, value, options) => {
      try {
        ((value as Record<string, unknown>).offering as { description: string })
          .description = "unsigned publication B";
      } catch {
        mutationBlocked = true;
      }
      await Promise.resolve();
      return writeArtifact(logicalAddress, value, options);
    };

    const result = await publishListingCore(
      listing({ description: "authenticated publication A" }),
      deps,
    );
    const stored = deps.store.get(result.ref)!;
    expect(mutationBlocked).toBe(true);
    expect((stored.offering as { description: string }).description)
      .toBe("authenticated publication A");
    expect(result.listingPin.contentHash).toBe(contentHash(stored));
    expect(await verifyComponentSignature(
      stored,
      ARTIFACT_SEPARATORS.Listing,
      {
        isSignerAuthorized: (_artifact, signature) => signature.signer === SELLER,
        resolvePublicKey: () => rawPublicKey(publicKeyFromSeed(
          Uint8Array.from(Buffer.alloc(32, 7)),
        )),
        verify: ({ signedBytes, signature, publicKey }) => ed25519Verify(
          signedBytes,
          Uint8Array.from(Buffer.from(signature.value, "base64url")),
          publicKeyFromRaw(publicKey),
        ),
      },
    )).toMatchObject({ status: "valid" });
  });

  test("rejects accessor-backed dependency methods without invoking them", async () => {
    const deps = fakeDeps();
    const draft = listing({ description: "entry snapshot" });
    let getterCalls = 0;
    Object.defineProperty(deps, "sign", {
      configurable: true,
      enumerable: true,
      get() {
        getterCalls += 1;
        draft.offering.description = "getter-mutated draft";
        return sign;
      },
    });

    await expect(publishListingCore(draft, deps)).rejects.toThrow(
      /dependency sign must be a stable data method/,
    );
    expect(getterCalls).toBe(0);
    expect(draft.offering.description).toBe("entry snapshot");
    expect(deps.stats.creates).toBe(0);
  });

  test("rejects proxy-backed Listing drafts without running proxy traps", async () => {
    const deps = fakeDeps();
    let traps = 0;
    const draft = new Proxy(listing(), {
      get(target, key, receiver) {
        traps += 1;
        return Reflect.get(target, key, receiver);
      },
      ownKeys(target) {
        traps += 1;
        return Reflect.ownKeys(target);
      },
    });

    await expect(publishListingCore(draft, deps)).rejects.toThrow(
      /not stable canonical JSON/,
    );
    expect(traps).toBe(0);
    expect(deps.stats.creates).toBe(0);
  });

  test("owns and enforces the exact listing-history callback envelope", async () => {
    const extra = fakeDeps();
    let signs = 0;
    extra.sign = (bytes) => {
      signs += 1;
      return sign(bytes);
    };
    extra.scanOwnAnchorsByNamePrefix = async () => ({
      status: "ok",
      anchors: [],
      ignored: true,
    } as never);
    await expect(publishListingCore(listing(), extra)).rejects.toThrow(
      /history scan returned a malformed envelope/,
    );
    expect(signs).toBe(0);
    expect(extra.stats.creates).toBe(0);

    const accessor = fakeDeps();
    let getterCalls = 0;
    accessor.scanOwnAnchorsByNamePrefix = async () => {
      const scan = { status: "ok" } as Record<string, unknown>;
      Object.defineProperty(scan, "anchors", {
        enumerable: true,
        get() {
          getterCalls += 1;
          return [];
        },
      });
      return scan as never;
    };
    await expect(publishListingCore(listing(), accessor)).rejects.toThrow(
      /history scan returned an unstable or non-wire result/,
    );
    expect(getterCalls).toBe(0);
    expect(accessor.stats.creates).toBe(0);

    const outsidePrefix = fakeDeps();
    outsidePrefix.scanOwnAnchorsByNamePrefix = async () => ({
      status: "ok",
      anchors: [{
        address: "stor-other",
        programName: "outside-the-requested-prefix",
        value: await signedListing(),
      }],
    });
    await expect(publishListingCore(listing(), outsidePrefix)).rejects.toThrow(
      /history scan returned a malformed anchor/,
    );
    expect(outsidePrefix.stats.creates).toBe(0);
  });

  test("pins callback identities before history discovery can swap them", async () => {
    const deps = fakeDeps();
    const originalSign = deps.sign;
    deps.scanOwnAnchorsByNamePrefix = async () => {
      deps.sign = () => new Uint8Array(64);
      return { status: "ok", anchors: [] };
    };

    const result = await publishListingCore(listing(), deps);
    const stored = deps.store.get(result.ref)!;
    expect(deps.sign).not.toBe(originalSign);
    expect(await verifyComponentSignature(
      stored,
      ARTIFACT_SEPARATORS.Listing,
      {
        isSignerAuthorized: (_artifact, signature) => signature.signer === SELLER,
        resolvePublicKey: () => rawPublicKey(publicKeyFromSeed(
          Uint8Array.from(Buffer.alloc(32, 7)),
        )),
        verify: ({ signedBytes, signature, publicKey }) => ed25519Verify(
          signedBytes,
          Uint8Array.from(Buffer.from(signature.value, "base64url")),
          publicKeyFromRaw(publicKey),
        ),
      },
    )).toMatchObject({ status: "valid" });
  });

  test("owns and enforces the exact immutable-write result envelope", async () => {
    const extra = fakeDeps();
    extra.writeArtifact = async () => ({
      address: "stor-1",
      txRef: "tx-1",
      completion: "read-visible",
    } as never);
    await expect(publishListingCore(listing(), extra)).rejects.toThrow(
      /anchor returned a malformed result/,
    );

    const accessor = fakeDeps();
    let getterCalls = 0;
    accessor.writeArtifact = async () => {
      const result = { address: "stor-1" } as Record<string, unknown>;
      Object.defineProperty(result, "txRef", {
        enumerable: true,
        get() {
          getterCalls += 1;
          return "tx-1";
        },
      });
      return result as never;
    };
    await expect(publishListingCore(listing(), accessor)).rejects.toThrow(
      /anchor returned an unstable or non-wire result/,
    );
    expect(getterCalls).toBe(0);
  });

  test("§6.3.4: the native program name is colon-free and the logical address is the returned binding (#46)", async () => {
    const deps = fakeDeps();
    await publishListingCore(listing({ listingVersion: 1 }), deps);
    const res = await publishListingCore(listing({ listingVersion: 2 }), deps);
    const logical = listingAddress(SELLER, "market-data", 2);
    expect(logical).toContain(":"); // logical is colon-bearing…
    expect(res.storageName).not.toContain(":"); // …native program name is not (Demos rejects ":")
    expect(res.storageName).toContain("%3A"); // colons encoded, not dropped
    expect(res.logicalAddress).toBe(logical);
    expect(res.storageName).toBe(logicalToStorageProgramName(logical));
  });

  test("a new version anchors at a NEW address; the old slot is untouched", async () => {
    const deps = fakeDeps();
    const v1 = await publishListingCore(listing({ listingVersion: 1 }), deps);
    const v2 = await publishListingCore(
      listing({ listingVersion: 2, description: "EOD + intraday" }),
      deps,
    );
    expect(v2.ref).not.toBe(v1.ref);
    expect(deps.store.has(v1.ref)).toBe(true); // v1 immutable, still there
    expect(deps.store.has(v2.ref)).toBe(true);
  });

  test("a search name alone cannot supply the retry signature", async ({ onTestFinished }) => {
    const draft = listing();
    const publicKey = rawPublicKey(publicKeyFromSeed(Uint8Array.from(Buffer.alloc(32, 7))));
    const seller = demosAgentClaimRef(publicKey);
    const { identity } = draft.seller;
    identity.presentedBy = seller;
    identity.claims[0]!.ref = seller;
    identity.presentation.signatures[0]!.ref = seller;
    const owner = "0x" + Buffer.from(publicKey).toString("hex");
    const storageAddress = "stor-listing-v1";
    const programName = logicalToStorageProgramName(listingAddress(seller, draft.listingId, 1));
    const data = await signComponentArtifact(draft, ARTIFACT_SEPARATORS.Listing, {
      algorithm: "ed25519", signer: seller, sign,
    });

    const read = vi.fn(async () => ({ success: true, storageAddress, owner, data }));
    const signStorage = vi.fn();
    const broadcast = vi.fn();
    vi.doMock("@kynesyslabs/demosdk/websdk", () => ({
      Demos: class {
        _doPost = vi.fn();
        getAddress = () => owner;
        storagePrograms = { read, sign: signStorage };
        tx = { broadcast };
      },
    }));
    onTestFinished(() => {
      vi.doUnmock("@kynesyslabs/demosdk/websdk");
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      result: 200, response: [{ storageAddress, programName }],
    })));
    const adapter = new DemosAdapter({
      rpc: "https://node.invalid",
      chainIdentity: "test-chain",
      writeJournal: createInMemoryDemosWriteJournal(),
    });
    vi.spyOn(adapter, "getChainIdentityDetails").mockResolvedValue({
      chainId: null, genesisHash: "test-chain", genesisDataHash: null, source: "genesis-read",
    });
    await adapter.initialize();
    Object.assign(adapter, { connected: true });
    const deps = fakeDeps();
    const signer = vi.spyOn(deps, "sign");
    deps.scanOwnAnchorsByNamePrefix = async (prefix) => {
      const history = await adapter.scanOwnAnchorsByNamePrefix(prefix);
      expect(history).toMatchObject({
        status: "ok", anchors: [{ address: storageAddress, programName, value: data }],
      });
      return history;
    };
    deps.writeArtifact = (_, value, options) =>
      adapter.anchorWriteOnce(options.storageName, value, options.anchor);

    await expect(publishListingCore(draft, deps)).rejects.toThrow(
      /lookup was indeterminate .*read back a different program name/,
    );
    expect(read.mock.calls).toEqual([[storageAddress], [storageAddress]]);
    expect(signer).toHaveBeenCalledTimes(1);
    expect(signStorage).not.toHaveBeenCalled();
    expect(broadcast).not.toHaveBeenCalled();
  });

  test("re-publishing IDENTICAL content at the same version is idempotent (no error)", async () => {
    const deps = fakeDeps();
    const first = await publishListingCore(listing({ listingVersion: 1 }), deps);
    const again = await publishListingCore(listing({ listingVersion: 1 }), deps);
    expect(again.ref).toBe(first.ref);
    expect(deps.store.size).toBe(1); // no second write
    expect(deps.stats.creates).toBe(1);
  });

  test("CHANGED content at an existing version is REJECTED (write-once, #46)", async () => {
    const deps = fakeDeps();
    await publishListingCore(listing({ listingVersion: 1 }), deps);
    await expect(
      publishListingCore(listing({ listingVersion: 1, description: "changed!" }), deps),
    ).rejects.toThrow(/immutable|different content/);
  });

  test("requires v1 first and rejects a skipped version", async () => {
    const deps = fakeDeps();
    await expect(
      publishListingCore(listing({ listingVersion: 2 }), deps),
    ).rejects.toThrow(/expected 1, got 2/);

    await publishListingCore(listing({ listingVersion: 1 }), deps);
    await expect(
      publishListingCore(listing({ listingVersion: 3 }), deps),
    ).rejects.toThrow(/expected 2, got 3/);
    expect(deps.stats.creates).toBe(1);
  });

  test("accepts only a contiguous v1 → v2 → v3 history", async () => {
    const deps = fakeDeps();
    const v1 = await publishListingCore(listing({ listingVersion: 1 }), deps);
    const v2 = await publishListingCore(
      listing({ listingVersion: 2, description: "v2" }),
      deps,
    );
    const v3 = await publishListingCore(
      listing({ listingVersion: 3, description: "v3" }),
      deps,
    );

    expect(new Set([v1.ref, v2.ref, v3.ref]).size).toBe(3);
    expect(deps.stats.creates).toBe(3);
  });

  test("refuses to publish over an earlier-shape version and writes nothing", async () => {
    const deps = fakeDeps();
    const prefix = "dacs1%3Adid%3Ademos%3Aseller%3Amarket-data%3Av";
    deps.scanOwnAnchorsByNamePrefix = async () => ({
      status: "ok",
      anchors: [
        {
          address: "stor-earlier-v1",
          programName: `${prefix}1`,
          value: {
            agentId: SELLER,
            serviceId: "market-data",
            name: "Earlier Market Data",
            description: "Earlier SDK Listing",
            claimRequirements: [],
            supportedNegotiation: ["negotiate-fixed-price"],
            supportedPaymentRails: ["pay-x402"],
            supportedDelivery: ["deliver-attested-payload"],
            listingVersion: 1,
            signature: "earlier-signature",
          },
        },
      ],
    });

    await expect(
      publishListingCore(listing({ listingVersion: 2 }), deps),
    ).rejects.toThrow(/stor-earlier-v1 is not a readable signed Listing/);
    expect(deps.stats.creates).toBe(0);
  });

  test("fails closed when the visible owner-bound history already has a gap", async () => {
    const deps = fakeDeps();
    const prefix = "dacs1%3Adid%3Ademos%3Aseller%3Amarket-data%3Av";
    deps.scanOwnAnchorsByNamePrefix = async () => ({
      status: "ok",
      anchors: [
        {
          address: "stor-v1",
          programName: `${prefix}1`,
          value: await signedListing({ listingVersion: 1 }),
        },
        {
          address: "stor-v3",
          programName: `${prefix}3`,
          value: await signedListing({ listingVersion: 3 }),
        },
      ],
    });

    await expect(
      publishListingCore(listing({ listingVersion: 2 }), deps),
    ).rejects.toThrow(/history has a gap/);
    expect(deps.stats.creates).toBe(0);
  });

  test("fails closed when listing-history discovery is indeterminate", async () => {
    const deps = fakeDeps();
    deps.scanOwnAnchorsByNamePrefix = async () => ({
      status: "indeterminate",
      reason: "RPC unavailable",
    });

    await expect(publishListingCore(listing(), deps)).rejects.toThrow(
      /history lookup was indeterminate/,
    );
    expect(deps.stats.creates).toBe(0);
  });

  test("snapshots listing-history results before enforcing monotonicity", async () => {
    const deps = fakeDeps();
    const scan = deps.scanOwnAnchorsByNamePrefix;
    deps.scanOwnAnchorsByNamePrefix = async (prefix) => new Proxy(
      await scan(prefix),
      {},
    );

    await expect(publishListingCore(listing(), deps)).rejects.toThrow(
      /history scan returned an unstable or non-wire result/,
    );
    expect(deps.stats.creates).toBe(0);
  });

  test("an anchor adapter cannot mutate the signed Listing after DPA-1 approval", async () => {
    const deps = fakeDeps();
    deps.writeArtifact = async (_logicalAddress, value) => {
      const candidate = value as ListingDraft;
      const deliverable = candidate.offering.deliverable;
      if (deliverable.kind !== "attested-payload") {
        throw new Error("fixture drift");
      }
      deliverable.payloadFormat = "text/plain";
      return { address: "stor-mutated" };
    };

    await expect(publishListingCore(listing(), deps)).rejects.toThrow(
      /publication was indeterminate/i,
    );
    expect(deps.stats.creates).toBe(0);
  });

  test("a live anchor result cannot establish successful publication", async () => {
    const deps = fakeDeps();
    deps.writeArtifact = async () => new Proxy(
      { address: "stor-live" },
      {},
    );

    await expect(publishListingCore(listing(), deps)).rejects.toThrow(
      /anchor returned an unstable or non-wire result/,
    );
    expect(deps.stats.creates).toBe(0);
  });

  test("two concurrent publishers cannot both create or overwrite one version slot", async () => {
    const deps = fakeDeps();
    const results = await Promise.allSettled([
      publishListingCore(listing({ description: "first" }), deps),
      publishListingCore(listing({ description: "second" }), deps),
    ]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(deps.stats.creates).toBe(1);
    expect(deps.store.size).toBe(1);
  });

  test("fails closed when immutable name resolution is indeterminate", async () => {
    const deps = fakeDeps();
    deps.writeArtifact = async () => {
      throw new SubstrateError(
        "immutable anchor lookup was indeterminate (candidate unreadable)",
      );
    };

    await expect(publishListingCore(listing(), deps)).rejects.toThrow(
      /indeterminate/,
    );
    expect(deps.stats.creates).toBe(0);
  });

  test("rejects version 0, fractional, and negative (§6.3.4: positive integer ≥ 1)", async () => {
    for (const bad of [0, 1.5, -1]) {
      await expect(
        publishListingCore(listing({ listingVersion: bad }), fakeDeps()),
      ).rejects.toThrow(/positive integer/);
    }
    await expect(
      publishListingCore(
        listing({ listingVersion: Number.MAX_SAFE_INTEGER + 1 }),
        fakeDeps(),
      ),
    ).rejects.toThrow(/stable canonical JSON/);
  });

  test("refuses the earlier MVP shape on the write path", async () => {
    const deps = fakeDeps();
    await expect(
      publishListingCore(
        {
          listingVersion: 1,
          agentId: SELLER,
          serviceId: "legacy",
        } as never,
        deps,
      ),
    ).rejects.toThrow(/normative unsigned DACS-1 §6\.3\.4 Listing$/);
    expect(deps.stats.creates).toBe(0);
  });

  test("rejects an empty listing id before history lookup", async () => {
    const deps = fakeDeps();
    deps.scanOwnAnchorsByNamePrefix = async () => {
      throw new Error("history lookup must not run");
    };
    await expect(
      publishListingCore(listing({ listingId: "" }), deps),
    ).rejects.toThrow(/normative unsigned DACS-1/);
    expect(deps.stats.creates).toBe(0);
  });

  const canonicalBytes = (value: object) => Buffer.byteLength(canonicalize(value), "utf8");
  /** A draft of `bytes` canonical bytes, padded in an extension. */
  const draftOf = (bytes: number, over: Record<string, unknown> = {}) => {
    const empty = listing({ ...over, futureOptionalMetadata: "" });
    return listing({ ...over, futureOptionalMetadata: "x".repeat(bytes - canonicalBytes(empty)) });
  };
  /** Dependencies that count the signer's, the history's and the rail authority's calls. */
  const countingDeps = () => {
    const deps = fakeDeps();
    const calls = { sign: 0, scan: 0, rail: 0 };
    const { sign: signOnce, scanOwnAnchorsByNamePrefix: scan, loadRailResolution: rail } = deps;
    deps.sign = (bytes) => { calls.sign += 1; return signOnce(bytes); };
    deps.scanOwnAnchorsByNamePrefix = (prefix) => { calls.scan += 1; return scan(prefix); };
    deps.loadRailResolution = (draft) => { calls.rail += 1; return rail!(draft); };
    return { deps, calls };
  };

  test("signs a draft of 16,384 canonical bytes once and publishes a Listing that readers accept", async () => {
    const { deps, calls } = countingDeps();
    const draft = draftOf(16_384);
    const { ref, listingPin } = await publishListingCore(draft, deps);

    expect(canonicalBytes(draft)).toBe(16_384);
    expect(calls.sign).toBe(1);
    const stored = [...deps.store.values()];
    expect(stored).toHaveLength(1);
    expect(ref).toBeTruthy();
    expect(listingPin.contentHash).toBe(contentHash(draft));
    expect(isListing(stored[0])).toBe(true);
    expect(readListingArtifact(stored[0])).not.toBeNull();
  });

  test.each([16_385, 40_000])("refuses a draft of %i canonical bytes before it asks the rail authority, the history or the signer", async (bytes) => {
    const { deps, calls } = countingDeps();
    const refusal = await publishListingCore(draftOf(bytes), deps).then(
      () => { throw new Error("expected a refusal"); },
      (error: Error) => error,
    );

    expect(refusal).toBeInstanceOf(DacsError);
    expect(refusal.message).toBe(
      `the Listing draft has ${bytes} canonical bytes without its signature, over the 16384 bytes of DACS-1 §6.3.4; ` +
        "shorten its text, or publish the long text elsewhere and name it in offering.extendedDescriptionUrl " +
        "with offering.extendedDescriptionHash",
    );
    expect(calls).toEqual({ sign: 0, scan: 0, rail: 0 });
    expect(deps.stats.creates).toBe(0);
  });

  test("a value without a canonical form is no Listing draft, whatever its size", () => {
    for (const length of [0, 20_000]) {
      const draft = listing({ futureOptionalMetadata: "\ud800" + "x".repeat(length) });
      expect(hasListingDraftShape(draft)).toBe(true);
      expect(isListingDraft(draft)).toBe(false);
    }
    expect([16_384, 16_385].map((bytes) => isListingDraft(draftOf(bytes)))).toEqual([true, false]);
  });

  test("a repeat of version 2 after an oversized version 1 writes nothing new, and other content is refused", async () => {
    const { deps, calls } = countingDeps();
    await publishListingCore(listing(), deps);
    const [address] = [...deps.store.keys()];
    deps.store.set(address!, { ...deps.store.get(address!)!, futureOptionalMetadata: "x".repeat(17_000) });
    const second = listing({ listingVersion: 2 });
    const { ref, listingPin } = await publishListingCore(second, deps);
    expect(await publishListingCore(second, deps)).toMatchObject({ ref, listingPin });
    expect(deps.stats.creates).toBe(2);
    await expect(publishListingCore(listing({ listingVersion: 2, description: "other" }), deps)).rejects.toThrow(/different/);
    // The oversized version itself stays closed.
    const signed = calls.sign;
    await expect(publishListingCore(listing(), deps)).rejects.toThrow(/not a readable signed Listing/);
    expect(calls.sign).toBe(signed);
    expect(deps.stats.creates).toBe(2);
  });

  test("names the shape of an oversized value that is no Listing draft", async () => {
    const { deps, calls } = countingDeps();
    await expect(publishListingCore(draftOf(16_385, { listingId: "" }), deps))
      .rejects.toThrow(/normative unsigned DACS-1 §6\.3\.4 Listing$/);
    expect(calls.sign).toBe(0);
  });

  test("never asks the signer for a draft with a top-level signatures member", async () => {
    const { deps, calls } = countingDeps();
    await expect(publishListingCore(listing({ signatures: [] }), deps)).rejects.toThrow(DacsError);
    expect(calls.sign).toBe(0);
    expect(deps.stats.creates).toBe(0);
  });
});
