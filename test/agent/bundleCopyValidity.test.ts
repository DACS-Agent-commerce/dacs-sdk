import { describe, expect, test } from "vitest";

import { bundleConsistency } from "../../src/agent/bundleConsistency.js";
import { verifyBundleCopy, type BundleCopyDeps } from "../../src/agent/bundleCopyValidity.js";
import { ARTIFACT_SEPARATORS } from "../../src/artifacts/registry.js";
import { contentHash, sha256Hex } from "../../src/canonical/index.js";
import {
  ed25519Sign,
  ed25519Verify,
  privateKeyFromSeed,
  publicKeyFromRaw,
  publicKeyFromSeed,
  rawPublicKey,
  signedBytes,
} from "../../src/crypto/index.js";

/** Two parties with real ed25519 keys. */
function party(seedByte: number) {
  const seed = Uint8Array.from(Buffer.alloc(32, seedByte));
  const priv = privateKeyFromSeed(seed);
  const raw = rawPublicKey(publicKeyFromSeed(seed));
  const hex = Buffer.from(raw).toString("hex");
  return { priv, raw, did: `did:demos:agent:${hex}` };
}
const BUYER = party(11);
const SELLER = party(22);
const ORCHESTRATOR = party(33);

const deps: BundleCopyDeps = {
  resolvePublicKey: async (did) => {
    const hex = did.match(/([0-9a-fA-F]{64})$/)?.[1];
    return hex ? Uint8Array.from(Buffer.from(hex, "hex")) : null;
  },
  verify: (bytes, sig, pub) => ed25519Verify(bytes, sig, publicKeyFromRaw(pub)),
};

/** A structurally valid DACS-5 bundle body. */
function body(over: Record<string, unknown> = {}) {
  const value = {
    bundleVersion: "1",
    jobId: "job-1",
    outcome: "completed",
    listingRef: { listingId: "svc", version: 1, contentHash: sha256Hex("listing") },
    agreementRef: {
      anchor: { kind: "storage-program", locator: "agreement-job-1" },
      contentHash: sha256Hex("agr"),
    },
    parties: [
      { role: "buyer", bundleHash: sha256Hex(BUYER.did), primaryClaim: BUYER.did },
      { role: "seller", bundleHash: sha256Hex(SELLER.did), primaryClaim: SELLER.did },
    ],
    phaseSummary: [
      {
        index: 0,
        kind: "pay-x402",
        outcome: "ok",
        attestationRef: {
          anchor: { kind: "storage-program", locator: "e" },
          contentHash: sha256Hex("e"),
        },
      },
    ],
    vetRecords: [],
    settlementEvidence: [
      {
        anchor: { kind: "storage-program", locator: "e" },
        contentHash: sha256Hex("e"),
      },
    ],
    recipeRegistryVersion: 1,
    railRegistryVersion: 1,
    finalisedAt: 1780000000000,
    ...over,
  };
  return Object.fromEntries(
    Object.entries(value).filter(([, field]) => field !== undefined),
  );
}

/** Sign a bundle body over the §10.4.1 scope (omits signatures + anchoredByRole). */
function sign(
  bodyObj: Record<string, unknown>,
  signers: Array<{ priv: ReturnType<typeof privateKeyFromSeed>; did: string }>,
  anchoredByRole: string,
): Record<string, unknown> {
  const scope = { ...bodyObj };
  delete scope["signatures"];
  delete scope["anchoredByRole"];
  const separator = bodyObj["faultBundleVersion"] === "1"
    ? ARTIFACT_SEPARATORS.FaultAttestationBundle
    : ARTIFACT_SEPARATORS.AttestationBundle;
  const message = signedBytes(separator, contentHash(scope));
  return {
    ...bodyObj,
    anchoredByRole,
    signatures: signers.map((s) => ({
      party: s.did,
      algorithm: "ed25519",
      value: Buffer.from(ed25519Sign(message, s.priv)).toString("base64url"),
    })),
  };
}

function residualPadBitAlias(value: string): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const decoded = Buffer.from(value, "base64url");
  for (const replacement of alphabet) {
    const candidate = `${value.slice(0, -1)}${replacement}`;
    if (
      candidate !== value &&
      Buffer.from(candidate, "base64url").equals(decoded) &&
      Buffer.from(candidate, "base64url").toString("base64url") !== candidate
    ) {
      return candidate;
    }
  }
  throw new Error("fixture signature has no residual-pad-bit alias");
}

describe("verifyBundleCopy (§10.4.3(b) copy validity)", () => {
  test.each([undefined, NaN, "\ud800"])(
    "returns invalid for non-canonical JSON data (%s)",
    async (invalidValue) => {
      const copy = sign(body(), [BUYER, SELLER], "buyer");
      copy["jobId"] = invalidValue;
      await expect(verifyBundleCopy(copy, "buyer", deps)).resolves.toEqual({
        valid: false,
        reason: "bundle is not canonical JSON data",
      });
    },
  );

  test("preserves the dependency error channel", async () => {
    const copy = sign(body(), [BUYER, SELLER], "buyer");
    const unavailable = new Error("key resolver unavailable");
    await expect(verifyBundleCopy(copy, "buyer", {
      ...deps,
      resolvePublicKey: async () => { throw unavailable; },
    })).rejects.toBe(unavailable);
  });

  test("a FULLY SIGNED copy at its own role address is valid", async () => {
    const copy = sign(body(), [BUYER, SELLER], "buyer");
    const r = await verifyBundleCopy(copy, "buyer", deps);
    expect(r.valid).toBe(true);
    if (r.valid) {
      expect(r.fullySigned).toBe(true);
      expect(r.signers.sort()).toEqual([BUYER.did, SELLER.did].sort());
    }
  });

  test("matches a qualified signer to its bundle party by CF-3 identity", async () => {
    const qualifiedBuyer = { ...BUYER, did: `${BUYER.did}?region=GB` };
    const copy = sign(body(), [qualifiedBuyer, SELLER], "buyer");
    const resolvedClaims: string[] = [];
    const result = await verifyBundleCopy(copy, "buyer", {
      ...deps,
      resolvePublicKey: async (claim) => {
        resolvedClaims.push(claim);
        return claim === BUYER.did
          ? Uint8Array.from(BUYER.raw)
          : claim === SELLER.did
            ? Uint8Array.from(SELLER.raw)
            : null;
      },
    });

    expect(result.valid).toBe(true);
    if (result.valid) expect(result.fullySigned).toBe(true);
    expect(resolvedClaims).toContain(BUYER.did);
    expect(resolvedClaims).not.toContain(qualifiedBuyer.did);
  });

  test("a v0.3 copy verifies only with a permissible absolute fault", async () => {
    const faultBody = body({
      bundleVersion: undefined,
      faultBundleVersion: "1",
      outcome: "failed-counterparty",
      faultedParty: "seller",
    });
    expect((await verifyBundleCopy(sign(faultBody, [BUYER, SELLER], "buyer"), "buyer", deps)).valid).toBe(true);
    const invalid = body({
      bundleVersion: undefined,
      faultBundleVersion: "1",
      outcome: "failed-counterparty",
      faultedParty: "buyer",
    });
    const result = await verifyBundleCopy(sign(invalid, [BUYER, SELLER], "buyer"), "buyer", deps);
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.reason).toMatch(/faultedParty/);
  });

  test("an orchestrator copy can bind to the orchestrator role address", async () => {
    const faultBody = body({
      bundleVersion: undefined,
      faultBundleVersion: "1",
      outcome: "failed-counterparty",
      faultedParty: "seller",
      parties: [
        { role: "buyer", bundleHash: sha256Hex(BUYER.did), primaryClaim: BUYER.did },
        { role: "seller", bundleHash: sha256Hex(SELLER.did), primaryClaim: SELLER.did },
        { role: "orchestrator", bundleHash: sha256Hex(ORCHESTRATOR.did), primaryClaim: ORCHESTRATOR.did },
      ],
    });
    const result = await verifyBundleCopy(
      sign(faultBody, [BUYER, SELLER, ORCHESTRATOR], "orchestrator"),
      "orchestrator",
      deps,
    );
    expect(result.valid).toBe(true);
  });

  test("a copy cannot claim an anchor role absent from its signed party roster", async () => {
    const faultBody = body({
      bundleVersion: undefined,
      faultBundleVersion: "1",
      faultedParty: "none",
    });
    const result = await verifyBundleCopy(
      sign(faultBody, [BUYER, SELLER], "orchestrator"),
      "orchestrator",
      deps,
    );
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.reason).toMatch(/faultedParty/);
  });

  test("a legacy copy cannot claim an anchor role absent from its signed party roster", async () => {
    const copy = sign(body(), [BUYER, SELLER], "orchestrator");
    const result = await verifyBundleCopy(copy, "orchestrator", deps);
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.reason).toMatch(/anchor role.*absent/i);
  });

  test("a SINGLE-SIGNED ABORT copy stands (§10.11 suppression)", async () => {
    const copy = sign(body({ outcome: "aborted-by-other" }), [BUYER], "buyer");
    const r = await verifyBundleCopy(copy, "buyer", deps);
    expect(r.valid).toBe(true);
    if (r.valid) {
      expect(r.fullySigned).toBe(false);
      expect(r.abortStanding).toBe(true);
    }
  });

  test("a single-signed abort must be signed by the owner of its role address", async () => {
    for (const faultBundle of [false, true]) {
      const abortBody = body({
        ...(faultBundle
          ? {
              bundleVersion: undefined,
              faultBundleVersion: "1",
              faultedParty: "seller",
            }
          : {}),
        outcome: "aborted-by-other",
      });
      const result = await verifyBundleCopy(
        sign(abortBody, [SELLER], "buyer"),
        "buyer",
        deps,
      );
      expect(result.valid, faultBundle ? "FAB" : "legacy").toBe(false);
      if (!result.valid) expect(result.reason).toMatch(/missing required signatures/);
    }
  });

  test("a SINGLE-SIGNED NON-ABORT copy is REJECTED (§10.4.1)", async () => {
    const copy = sign(body({ outcome: "completed" }), [BUYER], "buyer");
    const r = await verifyBundleCopy(copy, "buyer", deps);
    expect(r.valid).toBe(false);
    if (!r.valid) expect(r.reason).toMatch(/missing required signatures/);
  });

  test("only the two normative abort outcomes receive single-signature standing", async () => {
    for (const outcome of ["abort", "aborted", "cancelled", "canceled"]) {
      const r = await verifyBundleCopy(sign(body({ outcome }), [BUYER], "buyer"), "buyer", deps);
      expect(r.valid, outcome).toBe(false);
    }
  });

  test("the abort exception requires one signature entry, not duplicate entries", async () => {
    const copy = sign(body({ outcome: "aborted-by-other" }), [BUYER], "buyer");
    const signatures = copy["signatures"] as unknown[];
    const r = await verifyBundleCopy(
      { ...copy, signatures: [signatures[0], signatures[0]] },
      "buyer",
      deps,
    );
    expect(r.valid).toBe(false);
  });

  test("a distinct orchestrator is a required signer", async () => {
    const withOrchestrator = body({
      parties: [
        { role: "buyer", bundleHash: sha256Hex(BUYER.did), primaryClaim: BUYER.did },
        { role: "seller", bundleHash: sha256Hex(SELLER.did), primaryClaim: SELLER.did },
        {
          role: "orchestrator",
          bundleHash: sha256Hex(ORCHESTRATOR.did),
          primaryClaim: ORCHESTRATOR.did,
        },
      ],
    });
    const missing = await verifyBundleCopy(
      sign(withOrchestrator, [BUYER, SELLER], "buyer"),
      "buyer",
      deps,
    );
    expect(missing.valid).toBe(false);
    const complete = await verifyBundleCopy(
      sign(withOrchestrator, [BUYER, SELLER, ORCHESTRATOR], "buyer"),
      "buyer",
      deps,
    );
    expect(complete.valid).toBe(true);
    if (complete.valid) expect(complete.fullySigned).toBe(true);
  });

  test("WRONG ANCHOR ROLE is rejected (a buyer copy at the seller address)", async () => {
    const copy = sign(body(), [BUYER, SELLER], "buyer");
    const r = await verifyBundleCopy(copy, "seller", deps);
    expect(r.valid).toBe(false);
    if (!r.valid) expect(r.reason).toMatch(/anchoredByRole/);
  });

  test("an INVALID SIGNATURE taints the copy", async () => {
    const copy = sign(body(), [BUYER, SELLER], "buyer");
    // Tamper with the signed scope AFTER signing — the signatures no longer verify.
    const tampered = { ...copy, outcome: "failed-counterparty" };
    const r = await verifyBundleCopy(tampered, "buyer", deps);
    expect(r.valid).toBe(false);
    if (!r.valid) expect(r.reason).toMatch(/failed verification/);
  });

  test("a copy with no signatures at all is rejected", async () => {
    const r = await verifyBundleCopy({ ...body(), anchoredByRole: "buyer" }, "buyer", deps);
    expect(r.valid).toBe(false);
  });

  test("malformed, unknown-algorithm, and non-party signature entries fail closed", async () => {
    const valid = sign(body(), [BUYER, SELLER], "buyer");
    for (const signatures of [
      [null],
      [{ party: BUYER.did, algorithm: "rsa", value: "abc" }],
      [{ party: "did:demos:not-a-party", algorithm: "ed25519", value: "abc" }],
      [{ party: BUYER.did, algorithm: "ed25519", value: "***" }],
    ]) {
      const r = await verifyBundleCopy({ ...valid, signatures }, "buyer", deps);
      expect(r.valid, JSON.stringify(signatures)).toBe(false);
    }
  });

  test("rejects a residual-pad-bit Base64URL alias before cryptographic verification", async () => {
    const valid = sign(body(), [BUYER, SELLER], "buyer");
    const signatures = structuredClone(valid["signatures"]) as Array<Record<string, unknown>>;
    const canonical = signatures[0]!["value"] as string;
    const alias = residualPadBitAlias(canonical);
    expect(Buffer.from(alias, "base64url")).toEqual(Buffer.from(canonical, "base64url"));
    signatures[0]!["value"] = alias;

    const result = await verifyBundleCopy({ ...valid, signatures }, "buyer", deps);
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.reason).toMatch(/canonical unpadded base64url/);
  });

  test("gives each signature check its own copy of the signed bytes", async () => {
    const copy = sign(body(), [BUYER, SELLER], "buyer");
    const seen: Buffer[] = [];
    const mutatingDeps: BundleCopyDeps = {
      ...deps,
      verify: async (bytes, sig, pub) => {
        seen.push(Buffer.from(bytes));
        const ok = await deps.verify(bytes, sig, pub);
        bytes.fill(0);
        return ok;
      },
    };
    const result = await verifyBundleCopy(copy, "buyer", mutatingDeps);
    expect(result.valid).toBe(true);
    expect(seen).toHaveLength(2);
    expect(seen[1]!.equals(seen[0]!)).toBe(true);
  });
});

describe("bundleConsistency wired to the async validator (no fail-open)", () => {
  const isValid = async (b: Record<string, unknown>, role: "buyer" | "seller") =>
    (await verifyBundleCopy(b, role, deps)).valid;

  test("two fully-signed agreeing copies ⇒ unified", async () => {
    const b = sign(body(), [BUYER, SELLER], "buyer");
    const s = sign(body(), [BUYER, SELLER], "seller");
    expect(
      await bundleConsistency(
        {
          buyer: { disposition: "present", bundle: b },
          seller: { disposition: "present", bundle: s },
        },
        { isValid },
      ),
    ).toBe("unified");
  });

  test("two fully-signed contradicting copies ⇒ divergent", async () => {
    const b = sign(body({ outcome: "completed" }), [BUYER, SELLER], "buyer");
    const s = sign(body({ outcome: "failed-counterparty" }), [BUYER, SELLER], "seller");
    expect(
      await bundleConsistency(
        {
          buyer: { disposition: "present", bundle: b },
          seller: { disposition: "present", bundle: s },
        },
        { isValid },
      ),
    ).toBe("divergent");
  });

  test("REGRESSION: an async gate rejection cannot fail open through a truthy Promise", async () => {
    // Pre-fix, `isValid` was sync — handed this async callback the returned
    // Promise was truthy, so BOTH invalid copies were accepted and the verdict
    // came back `divergent`. It must be `absent`.
    const b = sign(body({ outcome: "completed" }), [BUYER], "buyer"); // single-signed non-abort → invalid
    const s = sign(body({ outcome: "failed-counterparty" }), [SELLER], "seller"); // ditto
    await expect(
      bundleConsistency(
        {
          buyer: { disposition: "present", bundle: b },
          seller: { disposition: "present", bundle: s },
        },
        { isValid },
      ),
    ).rejects.toThrow(/invalid content/);
  });

  test("a single-signed abort copy alone ⇒ oneSided (suppression arm survives the gate)", async () => {
    const b = sign(body({ outcome: "aborted-by-other" }), [BUYER], "buyer");
    expect(
      await bundleConsistency(
        {
          buyer: { disposition: "present", bundle: b },
          seller: { disposition: "absent" },
        },
        { isValid },
      ),
    ).toBe("oneSided");
  });

  test("a copy at the wrong role address is rejected rather than treated as absent", async () => {
    const b = sign(body({ outcome: "completed" }), [BUYER, SELLER], "buyer");
    // The seller slot holds a copy anchored by the BUYER → invalid there.
    const wrong = sign(body({ outcome: "failed-counterparty" }), [BUYER, SELLER], "buyer");
    await expect(
      bundleConsistency(
        {
          buyer: { disposition: "present", bundle: b },
          seller: { disposition: "present", bundle: wrong },
        },
        { isValid },
      ),
    ).rejects.toThrow(/invalid content.*seller/);
  });
});
