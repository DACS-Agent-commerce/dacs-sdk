import { generateKeyPairSync, sign as nodeSign } from "node:crypto";

import { describe, expect, test } from "vitest";

import { signComponentArtifact } from "../../src/artifacts/signatures.js";
import type { AttestationRef, IdentityBundle } from "../../src/artifacts/types.js";
import { rawPublicKey } from "../../src/crypto/ed25519Verify.js";
import { ageLimits, readAgeSetting } from "../../src/credentials/ages.js";
import {
  readListedSocialLinks,
  unprovenDomainLink,
} from "../../src/credentials/identityRecord.js";
import {
  MAX_DOMAINS,
  indeterminateCredentials,
  readCredentials,
  runOut,
  type CredentialReadDeps,
} from "../../src/credentials/read.js";
import {
  IN_CODE_RECIPES,
  inCodeDomainRecipe,
  recipePhaseSentence,
  type DomainRecipe,
} from "../../src/credentials/recipes.js";
import { verifyResultOf } from "../../src/credentials/result.js";
import { credentialAt } from "../../src/credentials/saved.js";
import type {
  CheckedCredential,
  ClaimedCredential,
  SavedPass,
} from "../../src/credentials/types.js";
import { credentialWords } from "../../src/credentials/words.js";
import {
  verifyDemosGcrDomainClaims,
  type DemosGcrDomainMetadata,
  type DemosGcrResolution,
} from "../../src/identity/domainClaimVerification.js";
import { DAY_SEC, DEFAULT_CREDENTIAL_AGE_DAYS } from "../../src/ingress/v1/contract/compatibility.js";
import { isRecipeDescriptor } from "../../src/registry/resolve.js";

const DAY_MS = DAY_SEC * 1_000;
const LINK_AT = Date.UTC(2026, 10, 3, 12, 0, 0); // 3 November 2026
const CHECKER_KEY = "c".repeat(64);
const CHECKER_DID = `did:demos:agent:${CHECKER_KEY}`;
const TX_1 = "1".repeat(64);
const TX_2 = "2".repeat(64);

function makeKeypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const hex = Buffer.from(rawPublicKey(publicKey)).toString("hex");
  return {
    publicKey,
    privateKey,
    hex,
    did: `did:demos:agent:${hex}`,
    signRaw(message: Uint8Array): Uint8Array {
      return nodeSign(null, message, privateKey);
    },
  };
}

function domainMetadata(
  hostname: string,
  account: string,
  overrides: Partial<DemosGcrDomainMetadata> = {},
): DemosGcrDomainMetadata {
  return {
    context: "web2.domain",
    hostname,
    account,
    proofUrl: `https://${hostname}/.well-known/demos-cci.txt`,
    sourceTransaction: { txHash: TX_1, blockNumber: 120 },
    recordedAt: LINK_AT,
    ...overrides,
  };
}

function makeProofPayload(
  key: ReturnType<typeof makeKeypair>,
  hostname: string,
  account = key.hex,
): string {
  const message = Buffer.from(`dacs-domain:v1:${hostname}:${account}`, "utf8");
  return `demos:dw2p:ed25519:${Buffer.from(key.signRaw(message)).toString("hex")}`;
}

function makeBundle(
  presenterDid: string,
  claims: IdentityBundle["claims"],
  sessionNonce = "nonce-1",
): IdentityBundle {
  return {
    bundleVersion: "1",
    presentedBy: presenterDid,
    presentedAt: LINK_AT + DAY_MS,
    sessionNonce,
    claims,
    presentation: {
      kind: "siwd",
      message: "presentation",
      signature: "sig",
      address: presenterDid,
    },
  };
}

function authenticatedResolution(
  owner: ReturnType<typeof makeKeypair>,
  metadata: DemosGcrDomainMetadata,
  overrides: Partial<Extract<DemosGcrResolution, { status: "authenticated" }>> = {},
): DemosGcrResolution {
  return {
    status: "authenticated",
    record: metadata,
    sourceAuthentication: {
      inclusionProofCoversTransaction: true,
      blockFinalized: true,
    },
    writerAuthorization: {
      writer: owner.hex,
      authorizedAccount: owner.hex,
    },
    validationProfile: {
      profile: "demos-web2-domain-v1",
      proofPayload: makeProofPayload(owner, metadata.hostname, metadata.account),
    },
    ...overrides,
  };
}

function liveRecipe(
  keyHex: string,
  overrides: Partial<DomainRecipe> = {},
  recipeOverrides: Partial<DomainRecipe["recipe"]> = {},
): DomainRecipe {
  return {
    source: "in-code",
    signedBy: keyHex,
    recipe: {
      ...IN_CODE_RECIPES.domain,
      availability: "live",
      ...recipeOverrides,
    },
    ...overrides,
  };
}

function defaultDeps(overrides: Partial<CredentialReadDeps> = {}): CredentialReadDeps {
  return {
    listedLinks: async () => ({ result: 200, response: { web2: {} } }),
    provenLink: unprovenDomainLink,
    savedPass: () => null,
    domainRecipe: inCodeDomainRecipe(null),
    ...overrides,
  };
}

const DEFAULT_LIMITS = Object.freeze({
  domain: DEFAULT_CREDENTIAL_AGE_DAYS * DAY_SEC,
  lei: DEFAULT_CREDENTIAL_AGE_DAYS * DAY_SEC,
});

const ATTESTATION: AttestationRef = Object.freeze({
  anchor: Object.freeze({ kind: "storage-program" as const, locator: "dacs2:job-1:domain:example.com:v1" }),
  contentHash: "a".repeat(64),
});

async function signRecipeWith(
  key: ReturnType<typeof makeKeypair>,
  recipe: object = IN_CODE_RECIPES.domain,
) {
  const signed = await signComponentArtifact(structuredClone(recipe), "dacs-recipe:v1:", {
    algorithm: "ed25519",
    signer: key.did,
    sign: (bytes) => key.signRaw(bytes),
  });
  return signed;
}

describe("domain recipe and signing", () => {
  test("IN_CODE_RECIPES.domain is disabled, version 1, and passes isRecipeDescriptor when signed", async () => {
    expect(IN_CODE_RECIPES.domain.recipeVersion).toBe(1);
    expect(IN_CODE_RECIPES.domain.scheme).toBe("domain");
    expect(IN_CODE_RECIPES.domain.defaultMethod.kind).toBe("demos-gcr-domain");
    expect(IN_CODE_RECIPES.domain.defaultMaxAgeSec).toBe(31_536_000);
    expect(IN_CODE_RECIPES.domain.availability).toBe("disabled");
    expect(IN_CODE_RECIPES.domain.governance.anchoring).toBe("in-code");

    const signer = makeKeypair();
    const signed = await signRecipeWith(signer);
    expect(isRecipeDescriptor(signed as unknown as Record<string, unknown>)).toBe(true);

    const verified = inCodeDomainRecipe({
      key: signer.hex,
      signatures: { domain: signed.signature, lei: null },
    });
    expect(verified.source).toBe("in-code");
    expect(verified.signedBy).toBe(signer.hex);

    const other = makeKeypair();
    expect(
      inCodeDomainRecipe({
        key: other.hex,
        signatures: { domain: signed.signature, lei: null },
      }).signedBy,
    ).toBeNull();
    expect(
      inCodeDomainRecipe({
        key: signer.hex,
        signatures: {
          domain: { ...signed.signature, value: Buffer.from(other.signRaw(Buffer.from("wrong"))).toString("base64url") },
          lei: null,
        },
      }).signedBy,
    ).toBeNull();
    expect(inCodeDomainRecipe(null).signedBy).toBeNull();
  });

  test("recipePhaseSentence names PA-1 and preserves signer state per purchase", () => {
    const key = "d".repeat(64);
    expect(recipePhaseSentence(null)).toBe(
      "The rules for this check come with this program (in-code, phase PA-1). They weren't read from the public registry, and nobody has signed them yet.",
    );
    expect(recipePhaseSentence(key)).toBe(
      `The rules for this check come with this program (in-code, phase PA-1), signed by ${key}. They weren't read from the public registry.`,
    );

    const savedBeforeKey: CheckedCredential = {
      standing: "checked",
      claim: "domain:example.com",
      decision: "indeterminate",
      reason: "record-not-provable",
      controlled: false,
      verifiedAt: null,
      validUntil: null,
      limitSec: DEFAULT_LIMITS.domain,
      countsUntil: null,
      fetchedAt: LINK_AT,
      readFor: "job-old",
      rules: { source: "in-code", version: 1, signedBy: null },
    };
    const words = credentialWords(savedBeforeKey, "seller", LINK_AT + DAY_MS);
    expect(words.detail).toContain(recipePhaseSentence(null));
    expect(words.detail).not.toContain(key);
  });
});

describe("readCredentials", () => {
  test("1: proves a linked domain when the bundle names the Demos identity first", async () => {
    const owner = makeKeypair();
    const meta = domainMetadata("example.com", owner.hex);
    const bundle = makeBundle(owner.did, [
      { ref: owner.did },
      { ref: "domain:example.com", metadata: { demosGcrDomain: meta } },
    ]);

    const answer = await readCredentials(
      {
        jobId: "job-1",
        checkedBy: CHECKER_DID,
        bundle,
        signedBy: owner.hex,
        requiredDomainMethod: null,
        limits: DEFAULT_LIMITS,
        earlier: null,
        evaluatedAt: LINK_AT + 10 * DAY_MS,
        acceptInCode: true,
      },
      defaultDeps({
        provenLink: async () => authenticatedResolution(owner, meta),
      }),
    );

    expect(answer.read.credentials).toHaveLength(1);
    const cred = answer.read.credentials[0] as CheckedCredential;
    expect(cred.standing).toBe("checked");
    expect(cred.claim).toBe("domain:example.com");
    expect(cred.decision).toBe("pass");
    expect(cred.reason).toBe("authenticated");
    expect(cred.controlled).toBe(true);
    expect(cred.verifiedAt).toBe(LINK_AT);
    expect(cred.fetchedAt).toBe(LINK_AT + 10 * DAY_MS);
    expect(cred.validUntil).toBe(LINK_AT + 365 * DAY_MS);
    expect(cred.countsUntil).toBe(LINK_AT + 90 * DAY_MS);
    expect(answer.keep).toHaveLength(1);
    expect(answer.keep[0]!.result).toBeNull();
    expect(answer.read.notGiven).toEqual(["social", "lei"]);
  });

  test("3: marks a domain belonging to another account as fail / other-account / not controlled", async () => {
    const owner = makeKeypair();
    const presenter = makeKeypair();
    const meta = domainMetadata("example.com", owner.hex);
    const bundle = makeBundle(presenter.did, [
      { ref: presenter.did },
      { ref: "domain:example.com", metadata: { demosGcrDomain: meta } },
    ]);

    const answer = await readCredentials(
      {
        jobId: "job-3",
        checkedBy: CHECKER_DID,
        bundle,
        signedBy: presenter.hex,
        requiredDomainMethod: null,
        limits: DEFAULT_LIMITS,
        earlier: null,
        evaluatedAt: LINK_AT + 10 * DAY_MS,
        acceptInCode: true,
      },
      defaultDeps({
        provenLink: async () => authenticatedResolution(owner, meta),
      }),
    );

    const cred = answer.read.credentials[0] as CheckedCredential;
    expect(cred.decision).toBe("fail");
    expect(cred.reason).toBe("other-account");
    expect(cred.controlled).toBe(false);
    expect(answer.keep).toHaveLength(0);
  });

  test("4: fixed unprovenDomainLink never passes even when one node lists the domain", async () => {
    const owner = makeKeypair();
    const meta = domainMetadata("example.com", owner.hex);
    const bundle = makeBundle(owner.did, [
      { ref: owner.did },
      { ref: "domain:example.com", metadata: { demosGcrDomain: meta } },
    ]);

    const answer = await readCredentials(
      {
        jobId: "job-4",
        checkedBy: CHECKER_DID,
        bundle,
        signedBy: owner.hex,
        requiredDomainMethod: null,
        limits: DEFAULT_LIMITS,
        earlier: null,
        evaluatedAt: LINK_AT + 10 * DAY_MS,
        acceptInCode: true,
      },
      defaultDeps({
        listedLinks: async () => ({
          result: 200,
          response: { web2: { domain: [{ username: "example.com" }] } },
        }),
        provenLink: unprovenDomainLink,
      }),
    );

    const cred = answer.read.credentials[0] as CheckedCredential;
    expect(cred.decision).toBe("indeterminate");
    expect(cred.reason).toBe("record-not-provable");
    expect(cred.controlled).toBe(false);
    expect(answer.keep).toHaveLength(0);
    expect(credentialWords(cred, "seller", LINK_AT + 10 * DAY_MS).words).toBe(
      "Couldn't be checked now. This network can't prove the link yet.",
    );
  });

  test("5 and 6: rejected provenLink and no-longer-recorded stay indeterminate", async () => {
    const owner = makeKeypair();
    const meta = domainMetadata("example.com", owner.hex);
    const bundle = makeBundle(owner.did, [
      { ref: owner.did },
      { ref: "domain:example.com", metadata: { demosGcrDomain: meta } },
    ]);

    const silent = await readCredentials(
      {
        jobId: "job-5",
        checkedBy: CHECKER_DID,
        bundle,
        signedBy: owner.hex,
        requiredDomainMethod: null,
        limits: DEFAULT_LIMITS,
        earlier: null,
        evaluatedAt: LINK_AT + 10 * DAY_MS,
        acceptInCode: true,
      },
      defaultDeps({
        provenLink: async () => {
          throw new Error("node timeout with secret-host.internal");
        },
      }),
    );
    expect((silent.read.credentials[0] as CheckedCredential).decision).toBe("indeterminate");
    expect((silent.read.credentials[0] as CheckedCredential).reason).toBe("record-unavailable");
    expect(JSON.stringify(silent)).not.toContain("secret-host.internal");

    const removed = await readCredentials(
      {
        jobId: "job-6",
        checkedBy: CHECKER_DID,
        bundle,
        signedBy: owner.hex,
        requiredDomainMethod: null,
        limits: DEFAULT_LIMITS,
        earlier: null,
        evaluatedAt: LINK_AT + 10 * DAY_MS,
        acceptInCode: true,
      },
      defaultDeps({
        provenLink: async () => ({
          status: "indeterminate",
          reason: "no-longer-recorded",
        }),
      }),
    );
    expect((removed.read.credentials[0] as CheckedCredential).decision).toBe("indeterminate");
    expect((removed.read.credentials[0] as CheckedCredential).reason).toBe("no-longer-recorded");
  });

  test("a reused domain pass needs a fresh proof just after its purchase limit", async () => {
    const owner = makeKeypair();
    const meta = domainMetadata("example.com", owner.hex);
    const claim = "domain:example.com";
    const claims = [{ ref: owner.did }, { ref: claim, metadata: { demosGcrDomain: meta } }];
    const input = (jobId: string) => ({
      jobId,
      checkedBy: CHECKER_DID,
      bundle: makeBundle(owner.did, claims, `TEST-${jobId}`),
      signedBy: owner.hex,
      requiredDomainMethod: null,
      earlier: null,
      limits: DEFAULT_LIMITS,
      acceptInCode: true,
    });
    const original = await readCredentials(
      { ...input("first"), evaluatedAt: LINK_AT + 3 * DAY_MS },
      defaultDeps({ provenLink: async () => authenticatedResolution(owner, meta) }),
    );
    expect(original.keep).toHaveLength(1);
    const reads: DemosGcrDomainMetadata["sourceTransaction"][] = [];
    const deps = defaultDeps({
      savedPass: () => original.keep[0]!,
      provenLink: async (source) => {
        reads.push(source);
        return authenticatedResolution(owner, meta, {
          sourceAuthentication: { blockFinalized: true, inclusionProofCoversTransaction: false },
        });
      },
    });

    const setting = { domain: 7 };
    const current = readAgeSetting(setting);
    if (!current.ok) throw new Error("expected a seven day limit");
    const limit = LINK_AT + 7 * DAY_MS;
    const purchase = { ...input("second"), limits: ageLimits(current.value) };
    const last = await readCredentials({ ...purchase, evaluatedAt: limit }, deps);
    expect(last.reused).toEqual(original.keep);
    expect(last.read.credentials).toMatchObject([{ readFor: "first", verifiedAt: LINK_AT, countsUntil: limit }]);
    expect(runOut(last.read, limit)).toEqual([]);
    expect(reads).toEqual([]);

    setting.domain = 30;
    const next = readAgeSetting(setting);
    if (!next.ok) throw new Error("expected a thirty day limit");
    for (const at of [limit + 1, limit + 1_000]) expect(runOut(last.read, at)).toEqual([claim]);
    const evaluatedAt = limit + 1_000;
    const refreshed = await readCredentials({ ...purchase, earlier: last.read, evaluatedAt }, deps);
    expect(reads).toEqual([meta.sourceTransaction]);
    expect(refreshed.read.credentials).toMatchObject([{
      decision: "indeterminate", reason: "record-not-provable", controlled: false, readFor: "second",
    }]);
    expect(refreshed.keep).toEqual([]);
    expect(refreshed.reused).toEqual([]);
    const later = await readCredentials({ ...input("third"), limits: ageLimits(next.value), evaluatedAt }, deps);
    expect(later.reused).toEqual(original.keep);
    expect(reads).toHaveLength(1);
  });

  test("7: age counts from the link date for the recipe window too", async () => {
    const owner = makeKeypair();
    const meta = domainMetadata("example.com", owner.hex);
    const bundle = makeBundle(owner.did, [
      { ref: owner.did },
      { ref: "domain:example.com", metadata: { demosGcrDomain: meta } },
    ]);
    const exactLimit = LINK_AT + 31_536_000_000;

    const ok = await readCredentials(
      {
        jobId: "job-7a",
        checkedBy: CHECKER_DID,
        bundle,
        signedBy: owner.hex,
        requiredDomainMethod: null,
        limits: { domain: 365 * DAY_SEC, lei: 365 * DAY_SEC },
        earlier: null,
        evaluatedAt: exactLimit,
        acceptInCode: true,
      },
      defaultDeps({
        provenLink: async () => authenticatedResolution(owner, meta),
      }),
    );
    expect((ok.read.credentials[0] as CheckedCredential).decision).toBe("pass");

    const expired = await readCredentials(
      {
        jobId: "job-7b",
        checkedBy: CHECKER_DID,
        bundle,
        signedBy: owner.hex,
        requiredDomainMethod: null,
        limits: { domain: 365 * DAY_SEC, lei: 365 * DAY_SEC },
        earlier: null,
        evaluatedAt: exactLimit + 1,
        acceptInCode: true,
      },
      defaultDeps({
        provenLink: async () => authenticatedResolution(owner, meta),
      }),
    );
    const cred = expired.read.credentials[0] as CheckedCredential;
    expect(cred.decision).toBe("fail");
    expect(cred.reason).toBe("proof-out-of-date");
    expect(cred.verifiedAt).toBe(LINK_AT);
    expect(expired.keep).toHaveLength(0);
  });

  test("8: demanded domain requires a live, signed, accepted recipe before fetching", async () => {
    const owner = makeKeypair();
    const signer = makeKeypair();
    const other = makeKeypair();
    const meta = domainMetadata("example.com", owner.hex);
    const bundle = makeBundle(owner.did, [
      { ref: owner.did },
      { ref: "domain:example.com", metadata: { demosGcrDomain: meta } },
    ]);
    let calls = 0;
    const provenLink = async () => {
      calls += 1;
      return authenticatedResolution(owner, meta);
    };

    const badSig = await signRecipeWith(other);
    const cases: Array<{ recipe: DomainRecipe; acceptInCode: boolean }> = [
      { recipe: liveRecipe(signer.hex, { signedBy: null }), acceptInCode: true },
      {
        recipe: {
          ...inCodeDomainRecipe({
            key: signer.hex,
            signatures: { domain: { ...badSig.signature, value: "A".repeat(86) }, lei: null },
          }),
          recipe: { ...IN_CODE_RECIPES.domain, availability: "live" },
        },
        acceptInCode: true,
      },
      {
        recipe: {
          ...inCodeDomainRecipe({
            key: signer.hex,
            signatures: { domain: badSig.signature, lei: null },
          }),
          recipe: { ...IN_CODE_RECIPES.domain, availability: "live" },
        },
        acceptInCode: true,
      },
      { recipe: liveRecipe(signer.hex, {}, { availability: "disabled" }), acceptInCode: true },
      { recipe: liveRecipe(signer.hex), acceptInCode: false },
    ];

    for (const entry of cases) {
      const answer = await readCredentials(
        {
          jobId: "job-8",
          checkedBy: CHECKER_DID,
          bundle,
          signedBy: owner.hex,
          requiredDomainMethod: "demos-gcr-domain",
          limits: DEFAULT_LIMITS,
          earlier: null,
          evaluatedAt: LINK_AT + DAY_MS,
          acceptInCode: entry.acceptInCode,
        },
        defaultDeps({ provenLink, domainRecipe: entry.recipe }),
      );
      const cred = answer.read.credentials[0] as CheckedCredential;
      expect(cred.decision).toBe("error");
      expect(cred.reason).toBe("recipe-not-usable");
    }
    expect(calls).toBe(0);

    const goodRecipe = liveRecipe(signer.hex);
    const ok = await readCredentials(
      {
        jobId: "job-8-ok",
        checkedBy: CHECKER_DID,
        bundle,
        signedBy: owner.hex,
        requiredDomainMethod: "demos-gcr-domain",
        limits: DEFAULT_LIMITS,
        earlier: null,
        evaluatedAt: LINK_AT + DAY_MS,
        acceptInCode: true,
      },
      defaultDeps({ provenLink, domainRecipe: goodRecipe }),
    );
    const okCred = ok.read.credentials[0] as CheckedCredential;
    expect(okCred.decision).toBe("pass");
    expect(calls).toBe(1);
    const doc = verifyResultOf(okCred, goodRecipe.recipe, ATTESTATION);
    expect(doc).not.toBeNull();
    expect(doc!.identifier).toBe("example.com");
    expect(doc!.method).toBe("demos-gcr-domain");

    const screenOnly = await readCredentials(
      {
        jobId: "job-8-screen",
        checkedBy: CHECKER_DID,
        bundle,
        signedBy: owner.hex,
        requiredDomainMethod: null,
        limits: DEFAULT_LIMITS,
        earlier: null,
        evaluatedAt: LINK_AT + DAY_MS,
        acceptInCode: true,
      },
      defaultDeps({ provenLink, domainRecipe: inCodeDomainRecipe(null) }),
    );
    const screenCred = screenOnly.read.credentials[0] as CheckedCredential;
    expect(screenCred.decision).toBe("pass");
    expect(verifyResultOf(screenCred, IN_CODE_RECIPES.domain, ATTESTATION)).toBeNull();
    expect(verifyResultOf(screenCred, goodRecipe.recipe, ATTESTATION)).toBeNull();
    expect(
      verifyResultOf(
        { ...okCred, standing: "claimed" } as unknown as CheckedCredential,
        goodRecipe.recipe,
        ATTESTATION,
      ),
    ).toBeNull();
  });

  test("9, 10, 11, 12, 13, 18: social notes, claimed domain, tls refusal, legacy alias merge, domain cap", async () => {
    const owner = makeKeypair();
    const meta = domainMetadata("example.com", owner.hex);

    // 9 & 10: social accounts always claimed only; verifyResultOf returns null
    const socialBundle = makeBundle(owner.did, [
      { ref: owner.did },
      { ref: "cci-web2:twitter:alice" },
    ]);
    for (const [listedLinks, expectedNote] of [
      [async () => ({ result: 200, response: { web2: { twitter: [{ username: "alice" }] } } }), "listed"],
      [async () => ({ result: 200, response: { web2: { twitter: [] } } }), "not-listed"],
      [async () => { throw new Error("offline"); }, "not-read"],
    ] as const) {
      const answer = await readCredentials(
        {
          jobId: "job-9",
          checkedBy: CHECKER_DID,
          bundle: socialBundle,
          signedBy: owner.hex,
          requiredDomainMethod: null,
          limits: DEFAULT_LIMITS,
          earlier: null,
          evaluatedAt: LINK_AT + DAY_MS,
          acceptInCode: true,
        },
        defaultDeps({ listedLinks }),
      );
      const cred = answer.read.credentials[0] as ClaimedCredential;
      expect(cred).toEqual({
        standing: "claimed",
        claim: "cci-web2:twitter:alice",
        note: expectedNote,
      });
      expect(
        verifyResultOf(
          cred as unknown as CheckedCredential,
          liveRecipe(owner.hex).recipe,
          ATTESTATION,
        ),
      ).toBeNull();
      expect(answer.keep).toHaveLength(0);
    }

    // readListedSocialLinks fails closed on non-200 or malformed payloads
    expect(readListedSocialLinks(owner.hex, { result: 500, response: { web2: { twitter: [{ username: "alice" }] } } })).toBeNull();
    expect(readListedSocialLinks(owner.hex, new Proxy({}, {}))).toBeNull();

    // 11: domain without metadata and no requirement -> claimed
    const bareDomain = await readCredentials(
      {
        jobId: "job-11",
        checkedBy: CHECKER_DID,
        bundle: makeBundle(owner.did, [{ ref: "domain:example.com" }]),
        signedBy: owner.hex,
        requiredDomainMethod: null,
        limits: DEFAULT_LIMITS,
        earlier: null,
        evaluatedAt: LINK_AT + DAY_MS,
        acceptInCode: true,
      },
      defaultDeps({
        listedLinks: async () => ({
          result: 200,
          response: { web2: { domain: [{ username: "example.com" }] } },
        }),
      }),
    );
    expect(bareDomain.read.credentials[0]).toEqual({
      standing: "claimed",
      claim: "domain:example.com",
      note: "not-read",
    });

    // 12: domain-tls-control never falls back to GCR proof
    const tls = await readCredentials(
      {
        jobId: "job-12",
        checkedBy: CHECKER_DID,
        bundle: makeBundle(owner.did, [
          { ref: owner.did },
          { ref: "domain:example.com", metadata: { demosGcrDomain: meta } },
        ]),
        signedBy: owner.hex,
        requiredDomainMethod: "domain-tls-control",
        limits: DEFAULT_LIMITS,
        earlier: null,
        evaluatedAt: LINK_AT + DAY_MS,
        acceptInCode: true,
      },
      defaultDeps({
        provenLink: async () => authenticatedResolution(owner, meta),
        domainRecipe: liveRecipe(owner.hex),
      }),
    );
    expect((tls.read.credentials[0] as CheckedCredential).decision).toBe("error");
    expect((tls.read.credentials[0] as CheckedCredential).reason).toBe("recipe-not-usable");

    // 13: web2:domain:Example.com and domain:example.com merge into one canonical answer
    const merged = await readCredentials(
      {
        jobId: "job-13",
        checkedBy: CHECKER_DID,
        bundle: makeBundle(owner.did, [
          { ref: owner.did },
          { ref: "web2:domain:Example.com", metadata: { demosGcrDomain: meta } },
          { ref: "domain:example.com", metadata: { demosGcrDomain: meta } },
        ]),
        signedBy: owner.hex,
        requiredDomainMethod: null,
        limits: DEFAULT_LIMITS,
        earlier: null,
        evaluatedAt: LINK_AT + DAY_MS,
        acceptInCode: true,
      },
      defaultDeps({
        provenLink: async () => authenticatedResolution(owner, meta),
      }),
    );
    expect(merged.read.credentials).toHaveLength(1);
    expect(merged.read.credentials[0]!.claim).toBe("domain:example.com");
    expect((merged.read.credentials[0] as CheckedCredential).decision).toBe("pass");

    // 18: fifth domain returns error / too-many-claims
    expect(MAX_DOMAINS).toBe(4);
    const fiveClaims = [1, 2, 3, 4, 5].map((n) => {
      const host = `d${n}.example.com`;
      return { ref: `domain:${host}`, metadata: { demosGcrDomain: domainMetadata(host, owner.hex) } };
    });
    const capped = await readCredentials(
      {
        jobId: "job-18",
        checkedBy: CHECKER_DID,
        bundle: makeBundle(owner.did, fiveClaims),
        signedBy: owner.hex,
        requiredDomainMethod: null,
        limits: DEFAULT_LIMITS,
        earlier: null,
        evaluatedAt: LINK_AT + DAY_MS,
        acceptInCode: true,
      },
      defaultDeps(),
    );
    expect(capped.read.credentials).toHaveLength(5);
    expect((capped.read.credentials[3] as CheckedCredential).reason).toBe("record-not-provable");
    expect((capped.read.credentials[4] as CheckedCredential).decision).toBe("error");
    expect((capped.read.credentials[4] as CheckedCredential).reason).toBe("too-many-claims");
  });

  test("15 and 16: earlier answer prevents re-fetching; changed bundleHash triggers fresh check", async () => {
    const owner = makeKeypair();
    const meta = domainMetadata("example.com", owner.hex);
    const bundle = makeBundle(owner.did, [
      { ref: owner.did },
      { ref: "domain:example.com", metadata: { demosGcrDomain: meta } },
    ]);
    let calls = 0;
    const provenLink = async () => {
      calls += 1;
      return { status: "indeterminate" as const, reason: "record-unavailable" };
    };

    const first = await readCredentials(
      {
        jobId: "job-15",
        checkedBy: CHECKER_DID,
        bundle,
        signedBy: owner.hex,
        requiredDomainMethod: null,
        limits: DEFAULT_LIMITS,
        earlier: null,
        evaluatedAt: LINK_AT + DAY_MS,
        acceptInCode: true,
      },
      defaultDeps({ provenLink }),
    );
    expect(calls).toBe(1);

    const second = await readCredentials(
      {
        jobId: "job-15",
        checkedBy: CHECKER_DID,
        bundle,
        signedBy: owner.hex,
        requiredDomainMethod: null,
        limits: DEFAULT_LIMITS,
        earlier: first.read,
        evaluatedAt: LINK_AT + DAY_MS + 1_000,
        acceptInCode: true,
      },
      defaultDeps({ provenLink }),
    );
    expect(calls).toBe(1);
    expect(second.read.credentials).toEqual(first.read.credentials);

    const tampered = {
      ...first.read,
      bundleHash: `${first.read.bundleHash.slice(0, -1)}${first.read.bundleHash.endsWith("0") ? "1" : "0"}`,
    };
    await readCredentials(
      {
        jobId: "job-15",
        checkedBy: CHECKER_DID,
        bundle,
        signedBy: owner.hex,
        requiredDomainMethod: null,
        limits: DEFAULT_LIMITS,
        earlier: tampered,
        evaluatedAt: LINK_AT + DAY_MS + 2_000,
        acceptInCode: true,
      },
      defaultDeps({ provenLink }),
    );
    expect(calls).toBe(2);
  });

  test("23-31, 34, 35: saved pass reuse, expiry, replacement, contradiction, runOut, wording and clock rollback", async () => {
    const owner = makeKeypair();
    const other = makeKeypair();
    const signer = makeKeypair();
    const meta1 = domainMetadata("example.com", owner.hex, {
      sourceTransaction: { txHash: TX_1, blockNumber: 120 },
      recordedAt: LINK_AT,
    });
    const meta2 = domainMetadata("example.com", owner.hex, {
      sourceTransaction: { txHash: TX_2, blockNumber: 240 },
      recordedAt: LINK_AT + 60 * DAY_MS,
    });
    const bundle1 = makeBundle(owner.did, [
      { ref: owner.did },
      { ref: "domain:example.com", metadata: { demosGcrDomain: meta1 } },
    ], "nonce-1");
    const bundle1Fresh = makeBundle(owner.did, [
      { ref: owner.did },
      { ref: "domain:example.com", metadata: { demosGcrDomain: meta1 } },
    ], "nonce-2");
    const bundle2 = makeBundle(owner.did, [
      { ref: owner.did },
      { ref: "domain:example.com", metadata: { demosGcrDomain: meta2 } },
    ], "nonce-3");

    // 23: job 1 reads and saves pass; job 2 reuses with 0 calls
    const job1 = await readCredentials(
      {
        jobId: "job-p1",
        checkedBy: CHECKER_DID,
        bundle: bundle1,
        signedBy: owner.hex,
        requiredDomainMethod: null,
        limits: DEFAULT_LIMITS,
        earlier: null,
        evaluatedAt: LINK_AT + 10 * DAY_MS,
        acceptInCode: true,
      },
      defaultDeps({
        provenLink: async () => authenticatedResolution(owner, meta1),
      }),
    );
    const savedPass = job1.keep[0]!;
    let calls = 0;
    const job2 = await readCredentials(
      {
        jobId: "job-p2",
        checkedBy: CHECKER_DID,
        bundle: bundle1Fresh,
        signedBy: owner.hex,
        requiredDomainMethod: null,
        limits: DEFAULT_LIMITS,
        earlier: null,
        evaluatedAt: LINK_AT + 40 * DAY_MS,
        acceptInCode: true,
      },
      defaultDeps({
        savedPass: () => savedPass,
        provenLink: async () => {
          calls += 1;
          return authenticatedResolution(owner, meta1);
        },
      }),
    );
    expect(calls).toBe(0);
    expect(job2.reused).toEqual([savedPass]);
    expect((job2.read.credentials[0] as CheckedCredential).readFor).toBe("job-p1");
    expect((job2.read.credentials[0] as CheckedCredential).verifiedAt).toBe(LINK_AT);

    // 22 & 34: shorter/longer settings & identical wording for both too-old cases
    const reusedCred = job2.read.credentials[0] as CheckedCredential;
    expect(credentialAt(reusedCred, LINK_AT + 100 * DAY_MS).reason).toBe("older-than-limit");
    expect(credentialAt({ ...reusedCred, countsUntil: LINK_AT + 180 * DAY_MS }, LINK_AT + 100 * DAY_MS).decision).toBe("pass");
    const olderWords = credentialWords(reusedCred, "seller", LINK_AT + 91 * DAY_MS).words;
    const expiredWords = credentialWords(
      { ...reusedCred, decision: "fail", reason: "proof-out-of-date", controlled: false },
      "seller",
      LINK_AT + 400 * DAY_MS,
    ).words;
    expect(olderWords).toBe(expiredWords);
    expect(credentialWords(reusedCred, "seller", LINK_AT + 40 * DAY_MS).detail).toContain(
      "You accept checks up to 90 days old.",
    );

    // 25: re-reading same link keeps verifiedAt and countsUntil; only fetchedAt changes
    const reread = await readCredentials(
      {
        jobId: "job-25",
        checkedBy: CHECKER_DID,
        bundle: bundle1,
        signedBy: owner.hex,
        requiredDomainMethod: null,
        limits: DEFAULT_LIMITS,
        earlier: null,
        evaluatedAt: LINK_AT + 80 * DAY_MS,
        acceptInCode: true,
      },
      defaultDeps({
        provenLink: async () => authenticatedResolution(owner, meta1),
      }),
    );
    expect((reread.read.credentials[0] as CheckedCredential).verifiedAt).toBe(LINK_AT);
    expect((reread.read.credentials[0] as CheckedCredential).fetchedAt).toBe(LINK_AT + 80 * DAY_MS);

    // 26: re-linked domain gets new date and replaces saved pass
    calls = 0;
    const relinked = await readCredentials(
      {
        jobId: "job-26",
        checkedBy: CHECKER_DID,
        bundle: bundle2,
        signedBy: owner.hex,
        requiredDomainMethod: null,
        limits: DEFAULT_LIMITS,
        earlier: null,
        evaluatedAt: LINK_AT + 70 * DAY_MS,
        acceptInCode: true,
      },
      defaultDeps({
        savedPass: () => savedPass,
        provenLink: async () => {
          calls += 1;
          return authenticatedResolution(owner, meta2);
        },
      }),
    );
    expect(calls).toBe(1);
    expect((relinked.read.credentials[0] as CheckedCredential).verifiedAt).toBe(LINK_AT + 60 * DAY_MS);
    expect(relinked.keep[0]!.verifiedAt).toBe(LINK_AT + 60 * DAY_MS);

    // 27: expired pass re-reads source once; silent node gives "Couldn't be checked now."
    calls = 0;
    const expiredCheck = await readCredentials(
      {
        jobId: "job-27",
        checkedBy: CHECKER_DID,
        bundle: bundle1,
        signedBy: owner.hex,
        requiredDomainMethod: null,
        limits: DEFAULT_LIMITS,
        earlier: null,
        evaluatedAt: LINK_AT + 91 * DAY_MS,
        acceptInCode: true,
      },
      defaultDeps({
        savedPass: () => savedPass,
        provenLink: async () => {
          calls += 1;
          throw new Error("silent");
        },
      }),
    );
    expect(calls).toBe(1);
    expect(credentialWords(expiredCheck.read.credentials[0]!, "seller", LINK_AT + 91 * DAY_MS).words).toBe(
      "Couldn't be checked now.",
    );

    // 28: mismatch in account, checker, version, source, metadata forces re-read
    for (const [overrideSaved, overrideInput, overrideRecipe] of [
      [{ ...savedPass, account: other.hex }, {}, {}],
      [{ ...savedPass, checkedBy: `did:demos:agent:${"f".repeat(64)}` }, {}, {}],
      [{ ...savedPass, recipeVersion: 2 }, {}, {}],
      [{ ...savedPass, recipeSource: "signed" as const }, {}, {}],
      [{ ...savedPass, data: { ...savedPass.data, blockNumber: 999 } }, {}, {}],
    ] as const) {
      calls = 0;
      await readCredentials(
        {
          jobId: "job-28",
          checkedBy: CHECKER_DID,
          bundle: bundle1,
          signedBy: owner.hex,
          requiredDomainMethod: null,
          limits: DEFAULT_LIMITS,
          earlier: null,
          evaluatedAt: LINK_AT + 40 * DAY_MS,
          acceptInCode: true,
          ...overrideInput,
        },
        defaultDeps({
          savedPass: () => overrideSaved,
          domainRecipe: { ...inCodeDomainRecipe(null), ...overrideRecipe },
          provenLink: async () => {
            calls += 1;
            return authenticatedResolution(owner, meta1);
          },
        }),
      );
      expect(calls).toBe(1);
    }

    // 29: demanded domain rejects result:null, reuses when result ref exists
    const live = liveRecipe(signer.hex);
    calls = 0;
    await readCredentials(
      {
        jobId: "job-29a",
        checkedBy: CHECKER_DID,
        bundle: bundle1,
        signedBy: owner.hex,
        requiredDomainMethod: "demos-gcr-domain",
        limits: DEFAULT_LIMITS,
        earlier: null,
        evaluatedAt: LINK_AT + 40 * DAY_MS,
        acceptInCode: true,
      },
      defaultDeps({
        savedPass: () => savedPass,
        domainRecipe: live,
        provenLink: async () => {
          calls += 1;
          return authenticatedResolution(owner, meta1);
        },
      }),
    );
    expect(calls).toBe(1);

    const withResult: SavedPass = {
      ...savedPass,
      result: { address: "dacs2:job-p1:domain:example.com:v1", contentHash: "b".repeat(64) },
    };
    calls = 0;
    const reused29 = await readCredentials(
      {
        jobId: "job-29b",
        checkedBy: CHECKER_DID,
        bundle: bundle1,
        signedBy: owner.hex,
        requiredDomainMethod: "demos-gcr-domain",
        limits: DEFAULT_LIMITS,
        earlier: null,
        evaluatedAt: LINK_AT + 40 * DAY_MS,
        acceptInCode: true,
      },
      defaultDeps({
        savedPass: () => withResult,
        domainRecipe: live,
        provenLink: async () => {
          calls += 1;
          return authenticatedResolution(owner, meta1);
        },
      }),
    );
    expect(calls).toBe(0);
    expect(reused29.reused).toEqual([withResult]);

    // 30: contradiction drops saved pass; silent node and stranger bundle keep it
    const otherMeta = domainMetadata("example.com", other.hex);
    const dropCases = [
      {
        signedBy: owner.hex,
        bundle: bundle1,
        provenLink: async () => ({ status: "indeterminate" as const, reason: "no-longer-recorded" }),
        expectDrop: true,
      },
      {
        signedBy: owner.hex,
        bundle: bundle1,
        provenLink: async () => authenticatedResolution(owner, { ...meta1, recordedAt: LINK_AT + 1 }),
        expectDrop: true,
      },
      {
        signedBy: owner.hex,
        bundle: bundle1,
        provenLink: async () => authenticatedResolution(other, otherMeta),
        expectDrop: true,
      },
      {
        signedBy: owner.hex,
        bundle: bundle1,
        provenLink: async () => { throw new Error("silent"); },
        expectDrop: false,
      },
      {
        signedBy: other.hex,
        bundle: makeBundle(other.did, [
          { ref: other.did },
          { ref: "domain:example.com", metadata: { demosGcrDomain: meta1 } },
        ]),
        provenLink: async () => authenticatedResolution(owner, meta1),
        expectDrop: false,
      },
    ];
    for (const c of dropCases) {
      const res = await readCredentials(
        {
          jobId: "job-30",
          checkedBy: CHECKER_DID,
          bundle: c.bundle,
          signedBy: c.signedBy,
          requiredDomainMethod: null,
          limits: DEFAULT_LIMITS,
          earlier: null,
          evaluatedAt: LINK_AT + 91 * DAY_MS,
          acceptInCode: true,
        },
        defaultDeps({ savedPass: () => savedPass, provenLink: c.provenLink }),
      );
      expect(res.drop).toEqual(
        c.expectDrop ? [{ claim: "domain:example.com", method: "demos-gcr-domain" }] : [],
      );
    }

    // 31: runOut names expired reused pass and re-reads only that claim
    const payAt = LINK_AT + 90 * DAY_MS + 3_600_000;
    const atCheck = await readCredentials(
      {
        jobId: "job-31",
        checkedBy: CHECKER_DID,
        bundle: bundle1,
        signedBy: owner.hex,
        requiredDomainMethod: null,
        limits: DEFAULT_LIMITS,
        earlier: null,
        evaluatedAt: LINK_AT + 90 * DAY_MS - 3_600_000,
        acceptInCode: true,
      },
      defaultDeps({ savedPass: () => savedPass }),
    );
    expect(runOut(atCheck.read, payAt)).toEqual(["domain:example.com"]);
    calls = 0;
    const refreshed = await readCredentials(
      {
        jobId: "job-31",
        checkedBy: CHECKER_DID,
        bundle: bundle1,
        signedBy: owner.hex,
        requiredDomainMethod: null,
        limits: DEFAULT_LIMITS,
        earlier: atCheck.read,
        evaluatedAt: payAt,
        acceptInCode: true,
      },
      defaultDeps({
        savedPass: () => savedPass,
        provenLink: async () => {
          calls += 1;
          return authenticatedResolution(owner, meta1);
        },
      }),
    );
    expect(calls).toBe(1);
    expect((refreshed.read.credentials[0] as CheckedCredential).readFor).toBe("job-31");
    expect(runOut(refreshed.read, payAt)).toEqual([]);

    // 35: clock rollback behind fetchedAt triggers re-read
    calls = 0;
    await readCredentials(
      {
        jobId: "job-35",
        checkedBy: CHECKER_DID,
        bundle: bundle1,
        signedBy: owner.hex,
        requiredDomainMethod: null,
        limits: DEFAULT_LIMITS,
        earlier: null,
        evaluatedAt: savedPass.fetchedAt - 1,
        acceptInCode: true,
      },
      defaultDeps({
        savedPass: () => savedPass,
        provenLink: async () => {
          calls += 1;
          return authenticatedResolution(owner, meta1);
        },
      }),
    );
    expect(calls).toBe(1);
  });

  test("selectedClaim rejects conflicting metadata on duplicate domain claims", async () => {
    const owner = makeKeypair();
    const meta1 = domainMetadata("example.com", owner.hex, {
      sourceTransaction: { txHash: TX_1, blockNumber: 10 },
    });
    const meta2 = domainMetadata("example.com", owner.hex, {
      sourceTransaction: { txHash: TX_2, blockNumber: 20 },
    });
    const res = await verifyDemosGcrDomainClaims(
      {
        claims: [
          { ref: owner.did },
          { ref: "web2:domain:Example.com", metadata: { demosGcrDomain: meta1 } },
          { ref: "domain:example.com", metadata: { demosGcrDomain: meta2 } },
        ],
      },
      {
        selectedClaim: "domain:example.com",
        requiredMethod: "demos-gcr-domain",
        recipeDefaultMaxAgeSec: 365 * DAY_SEC,
        evaluatedAt: LINK_AT + DAY_MS,
        authenticateArtifact: () => ({
          status: "authenticated",
          profile: "historical-domain-alias",
          signingPublicKey: owner.hex,
          contentHash: "a".repeat(64),
        }),
        resolveGcr: async () => authenticatedResolution(owner, meta1),
      },
    );
    expect(res.verdict).toBe("fail");
    expect(res.diagnostic.code).toBe("source-record-mismatch");
  });

  test("rejects non-canonical domain spelling as claim-malformed before checking saved pass", async () => {
    const owner = makeKeypair();
    const meta = domainMetadata("example.com", owner.hex);
    const saved: SavedPass = {
      checkedBy: CHECKER_DID,
      claim: "domain:example.com",
      method: "demos-gcr-domain",
      recipeVersion: 1,
      recipeSource: "in-code",
      account: owner.hex,
      data: meta as unknown as Record<string, unknown>,
      verifiedAt: LINK_AT,
      validUntil: LINK_AT + 365 * DAY_MS,
      fetchedAt: LINK_AT + DAY_MS,
      readFor: "job-prev",
      result: { address: "dacs2:job-prev:domain:example.com:v1", contentHash: "a".repeat(64) },
    };

    for (const [demanded, claims] of [
      [false, [{ ref: owner.did }, { ref: "domain:Example.com", metadata: { demosGcrDomain: meta } }]],
      [true, [{ ref: owner.did }, { ref: "domain:Example.com", metadata: { demosGcrDomain: meta } }]],
      [false, [{ ref: owner.did }, { ref: "Domain:example.com", metadata: { demosGcrDomain: meta } }]],
      [false, [{ ref: owner.did }, { ref: "domain:example.com", metadata: { demosGcrDomain: meta } }, { ref: "domain:Example.com" }]],
    ] as const) {
      let savedLookups = 0;
      let linkCalls = 0;
      const answer = await readCredentials(
        {
          jobId: "job-noncanonical",
          checkedBy: CHECKER_DID,
          bundle: makeBundle(owner.did, [...claims]),
          signedBy: owner.hex,
          requiredDomainMethod: demanded ? "demos-gcr-domain" : null,
          limits: DEFAULT_LIMITS,
          earlier: null,
          evaluatedAt: LINK_AT + 2 * DAY_MS,
          acceptInCode: true,
        },
        defaultDeps({
          domainRecipe: liveRecipe(owner.hex),
          savedPass: () => {
            savedLookups += 1;
            return saved;
          },
          provenLink: async () => {
            linkCalls += 1;
            return authenticatedResolution(owner, meta);
          },
        }),
      );
      const cred = answer.read.credentials[0] as CheckedCredential;
      expect(cred.standing).toBe("checked");
      expect(cred.decision).toBe("fail");
      expect(cred.reason).toBe("claim-malformed");
      expect(cred.controlled).toBe(false);
      expect(savedLookups).toBe(0);
      expect(linkCalls).toBe(0);
      expect(answer.reused).toEqual([]);
      expect(answer.keep).toEqual([]);
      expect(answer.drop).toEqual([]);
    }
  });

  test("selectedClaim evaluates only that claim's own spellings", async () => {
    const owner = makeKeypair();
    const goodMeta = domainMetadata("good.org", owner.hex, {
      sourceTransaction: { txHash: TX_2, blockNumber: 55 },
    });
    let calls = 0;
    const answer = await readCredentials(
      {
        jobId: "job-neighbour",
        checkedBy: CHECKER_DID,
        bundle: makeBundle(owner.did, [
          { ref: owner.did },
          { ref: "domain:Bad.org" },
          { ref: "domain:good.org", metadata: { demosGcrDomain: goodMeta } },
        ]),
        signedBy: owner.hex,
        requiredDomainMethod: null,
        limits: DEFAULT_LIMITS,
        earlier: null,
        evaluatedAt: LINK_AT + 2 * DAY_MS,
        acceptInCode: true,
      },
      defaultDeps({
        provenLink: async () => {
          calls += 1;
          return authenticatedResolution(owner, goodMeta);
        },
      }),
    );
    expect(calls).toBe(1);
    const goodCred = answer.read.credentials[1] as CheckedCredential;
    expect(goodCred.claim).toBe("domain:good.org");
    expect(goodCred.decision).toBe("pass");
    expect(goodCred.reason).toBe("authenticated");
    expect(goodCred.controlled).toBe(true);

    // Non-canonical, malformed, or forbidden-legacy neighbours do not taint selectedClaim.
    for (const [profile, neighbour] of [
      ["historical-domain-alias", "domain:Bad.org"],
      ["historical-domain-alias", "domain:bad..org"],
      ["canonical-domain-v0.6", "web2:domain:other.org"],
    ] as const) {
      const res = await verifyDemosGcrDomainClaims(
        {
          claims: [
            { ref: neighbour },
            { ref: "domain:good.org", metadata: { demosGcrDomain: goodMeta } },
          ],
        },
        {
          selectedClaim: "domain:good.org",
          requiredMethod: "demos-gcr-domain",
          recipeDefaultMaxAgeSec: 365 * DAY_SEC,
          evaluatedAt: LINK_AT + 2 * DAY_MS,
          authenticateArtifact: () => ({
            status: "authenticated",
            profile,
            signingPublicKey: owner.hex,
            contentHash: "a".repeat(64),
          }),
          resolveGcr: async () => authenticatedResolution(owner, goodMeta),
        },
      );
      expect(res.verdict).toBe("pass");
      expect(res.diagnostic.code).toBe("authenticated");
      expect(res.semanticClaims).toEqual(["domain:good.org"]);
    }

    // A non-canonical spelling of the selected claim itself is still rejected.
    const ownBadSpelling = await verifyDemosGcrDomainClaims(
      {
        claims: [
          { ref: "domain:good.org", metadata: { demosGcrDomain: goodMeta } },
          { ref: "domain:Good.org" },
        ],
      },
      {
        selectedClaim: "domain:good.org",
        requiredMethod: "demos-gcr-domain",
        recipeDefaultMaxAgeSec: 365 * DAY_SEC,
        evaluatedAt: LINK_AT + 2 * DAY_MS,
        authenticateArtifact: () => ({
          status: "authenticated",
          profile: "historical-domain-alias",
          signingPublicKey: owner.hex,
          contentHash: "a".repeat(64),
        }),
        resolveGcr: async () => authenticatedResolution(owner, goodMeta),
      },
    );
    expect(ownBadSpelling.verdict).toBe("fail");
    expect(ownBadSpelling.diagnostic.code).toBe("current-domain-noncanonical");

    // A valid presentedBy domain claim different from selectedClaim still succeeds.
    const otherPresented = await verifyDemosGcrDomainClaims(
      {
        presentedBy: "domain:other.org",
        claims: [
          { ref: "domain:other.org" },
          { ref: "domain:good.org", metadata: { demosGcrDomain: goodMeta } },
        ],
      },
      {
        selectedClaim: "domain:good.org",
        requiredMethod: "demos-gcr-domain",
        recipeDefaultMaxAgeSec: 365 * DAY_SEC,
        evaluatedAt: LINK_AT + 2 * DAY_MS,
        authenticateArtifact: () => ({
          status: "authenticated",
          profile: "historical-domain-alias",
          signingPublicKey: owner.hex,
          contentHash: "a".repeat(64),
        }),
        resolveGcr: async () => authenticatedResolution(owner, goodMeta),
      },
    );
    expect(otherPresented.verdict).toBe("pass");
    expect(otherPresented.diagnostic.code).toBe("authenticated");

    // The claim that carries presentedBy follows the profile too, with and without a selection.
    for (const [profile, carrier, code] of [
      ["canonical-domain-v0.6", "web2:domain:other.org", "legacy-alias-forbidden"],
      ["historical-domain-alias", "domain:Other.org", "current-domain-noncanonical"],
      ["historical-domain-alias", "web2:domain:other.org", "authenticated"],
    ] as const) {
      const claims = [{ ref: carrier }, { ref: "domain:good.org", metadata: { demosGcrDomain: goodMeta } }];
      const deps = {
        requiredMethod: "demos-gcr-domain",
        recipeDefaultMaxAgeSec: 365 * DAY_SEC,
        evaluatedAt: LINK_AT + 2 * DAY_MS,
        authenticateArtifact: () => ({
          status: "authenticated" as const, profile, signingPublicKey: owner.hex, contentHash: "a".repeat(64),
        }),
        resolveGcr: async () => authenticatedResolution(owner, goodMeta),
      };
      const chosen = await verifyDemosGcrDomainClaims({ presentedBy: "domain:other.org", claims }, { ...deps, selectedClaim: "domain:good.org" });
      const whole = await verifyDemosGcrDomainClaims({ presentedBy: "domain:other.org", claims }, { ...deps, evaluationScope: "semantic-claim-set" });
      expect([chosen.diagnostic.code, whole.diagnostic.code]).toEqual([code, code]);
    }
  });

  test("returns indeterminate and keeps nothing when recordedAt is after evaluatedAt", async () => {
    const owner = makeKeypair();
    const atEdgeMeta = domainMetadata("example.com", owner.hex, { recordedAt: LINK_AT });
    const futureMeta = domainMetadata("example.com", owner.hex, { recordedAt: LINK_AT + 1 });

    const atEdge = await readCredentials(
      {
        jobId: "job-time-edge",
        checkedBy: CHECKER_DID,
        bundle: makeBundle(owner.did, [
          { ref: owner.did },
          { ref: "domain:example.com", metadata: { demosGcrDomain: atEdgeMeta } },
        ]),
        signedBy: owner.hex,
        requiredDomainMethod: null,
        limits: DEFAULT_LIMITS,
        earlier: null,
        evaluatedAt: LINK_AT,
        acceptInCode: true,
      },
      defaultDeps({ provenLink: async () => authenticatedResolution(owner, atEdgeMeta) }),
    );
    const edgeCred = atEdge.read.credentials[0] as CheckedCredential;
    expect(edgeCred.decision).toBe("pass");
    expect(edgeCred.reason).toBe("authenticated");
    expect(edgeCred.controlled).toBe(true);
    expect(atEdge.keep).toHaveLength(1);

    const future = await readCredentials(
      {
        jobId: "job-time-future",
        checkedBy: CHECKER_DID,
        bundle: makeBundle(owner.did, [
          { ref: owner.did },
          { ref: "domain:example.com", metadata: { demosGcrDomain: futureMeta } },
        ]),
        signedBy: owner.hex,
        requiredDomainMethod: null,
        limits: DEFAULT_LIMITS,
        earlier: null,
        evaluatedAt: LINK_AT,
        acceptInCode: true,
      },
      defaultDeps({ provenLink: async () => authenticatedResolution(owner, futureMeta) }),
    );
    const futureCred = future.read.credentials[0] as CheckedCredential;
    expect(futureCred.decision).toBe("indeterminate");
    expect(futureCred.reason).toBe("check-failed");
    expect(futureCred.controlled).toBe(false);
    expect(futureCred.verifiedAt).toBeNull();
    expect(futureCred.validUntil).toBeNull();
    expect(futureCred.countsUntil).toBeNull();
    expect(future.keep).toEqual([]);
  });

  test("does not report record mismatch or drop saved pass when nothing was read", async () => {
    const owner = makeKeypair();
    const meta1 = domainMetadata("example.com", owner.hex, {
      sourceTransaction: { txHash: TX_1, blockNumber: 10 },
    });
    const meta2 = domainMetadata("example.com", owner.hex, {
      sourceTransaction: { txHash: TX_2, blockNumber: 20 },
    });
    const otherHostMeta = domainMetadata("other.example.com", owner.hex);
    const saved: SavedPass = {
      checkedBy: CHECKER_DID,
      claim: "domain:example.com",
      method: "demos-gcr-domain",
      recipeVersion: 1,
      recipeSource: "in-code",
      account: owner.hex,
      data: meta1 as unknown as Record<string, unknown>,
      verifiedAt: LINK_AT,
      validUntil: LINK_AT + 365 * DAY_MS,
      fetchedAt: LINK_AT + DAY_MS,
      readFor: "job-prev",
      result: null,
    };

    // Direct check for claimed host vs metadata.hostname (domainClaimVerification.ts).
    let directCalls = 0;
    const mismatchRes = await verifyDemosGcrDomainClaims(
      {
        claims: [
          { ref: owner.did },
          { ref: "domain:example.com", metadata: { demosGcrDomain: otherHostMeta } },
        ],
      },
      {
        selectedClaim: "domain:example.com",
        requiredMethod: "demos-gcr-domain",
        recipeDefaultMaxAgeSec: 365 * DAY_SEC,
        evaluatedAt: LINK_AT + 2 * DAY_MS,
        authenticateArtifact: () => ({
          status: "authenticated",
          profile: "historical-domain-alias",
          signingPublicKey: owner.hex,
          contentHash: "a".repeat(64),
        }),
        resolveGcr: async () => {
          directCalls += 1;
          return authenticatedResolution(owner, otherHostMeta);
        },
      },
    );
    expect(directCalls).toBe(0);
    expect(mismatchRes.verdict).toBe("fail");
    expect(mismatchRes.diagnostic.code).toBe("source-record-mismatch");

    const cases = [
      [
        "conflicting duplicate metadata",
        [
          { ref: owner.did },
          { ref: "web2:domain:Example.com", metadata: { demosGcrDomain: meta1 } },
          { ref: "domain:example.com", metadata: { demosGcrDomain: meta2 } },
        ],
      ],
      [
        "metadata naming another host",
        [
          { ref: owner.did },
          { ref: "domain:example.com", metadata: { demosGcrDomain: otherHostMeta } },
        ],
      ],
      [
        "misspelt claim",
        [
          { ref: owner.did },
          { ref: "domain:Example.com", metadata: { demosGcrDomain: meta1 } },
        ],
      ],
    ] as const;

    for (const [label, claims] of cases) {
      let calls = 0;
      const answer = await readCredentials(
        {
          jobId: `job-unread-${label}`,
          checkedBy: CHECKER_DID,
          bundle: makeBundle(owner.did, [...claims]),
          signedBy: owner.hex,
          requiredDomainMethod: null,
          limits: DEFAULT_LIMITS,
          earlier: null,
          evaluatedAt: LINK_AT + 2 * DAY_MS,
          acceptInCode: true,
        },
        defaultDeps({
          savedPass: () => saved,
          provenLink: async () => {
            calls += 1;
            return authenticatedResolution(owner, meta1);
          },
        }),
      );
      expect(calls, label).toBe(0);
      expect(answer.drop, label).toEqual([]);
      const cred = answer.read.credentials[0] as CheckedCredential;
      expect(cred.decision, label).toBe("fail");
      expect(cred.reason, label).toBe("claim-malformed");
      const worded = credentialWords(cred, "seller", LINK_AT + 2 * DAY_MS);
      expect(worded.words, label).toBe("Couldn't be checked now.");
      expect(worded.words, label).not.toContain("doesn't match");
    }
  });

  test("readListedSocialLinks returns null for cut, error, wrong-type, oversized, or other-account answers", async () => {
    const owner = makeKeypair();
    const other = makeKeypair();
    const badAnswers: unknown[] = [
      {},
      { result: 200 },
      { result: 200, response: null },
      { result: 200, response: {} },
      { result: 200, truncated: true, response: { web2: { twitter: [{ username: "alice" }] } } },
      { result: 200, response: { result: 500, web2: { twitter: [{ username: "alice" }] } } },
      { result: 200, error: "timeout", response: { web2: { twitter: [{ username: "alice" }] } } },
      { result: 200, ok: false, response: { web2: { twitter: [{ username: "alice" }] } } },
      { result: 200, response: { web2: "oops" } },
      { result: 200, response: { web2: null } },
      { result: 200, response: { web2: [] } },
      { result: 200, response: { web2: { twitter: 123 } } },
      { result: 200, response: { web2: { twitter: [{ username: 123 }] } } },
      { result: 200, response: { web2: { twitter: [""] } } },
      { result: 200, response: { linkedSocials: { twitter: 42 } } },
      { result: 200, response: { account: other.hex, web2: { twitter: [{ username: "alice" }] } } },
      { result: 200, response: { pubkey: other.hex, web2: { twitter: [{ username: "alice" }] } } },
      { result: 200, response: { publicKey: other.hex, web2: { twitter: [{ username: "alice" }] } } },
      { result: 200, response: { address: `0x${other.hex}`, web2: { twitter: [{ username: "alice" }] } } },
      { result: 200, response: { owner: other.hex, web2: { twitter: [{ username: "alice" }] } } },
      { result: 200, response: { did: other.did, web2: { twitter: [{ username: "alice" }] } } },
      { result: 200, response: { primaryClaim: other.did, web2: { twitter: [{ username: "alice" }] } } },
      // Exceeds DEMOS_CCI_RESPONSE_LIMITS.maxStringBytes (512 KiB).
      { result: 200, response: { web2: { twitter: [{ username: "a".repeat(512 * 1024 + 1) }] } } },
    ];
    for (const raw of badAnswers) {
      expect(readListedSocialLinks(owner.hex, raw)).toBeNull();
    }

    const matching = readListedSocialLinks(owner.hex, {
      result: 200,
      response: { account: owner.hex, web2: { twitter: [{ username: "alice" }] } },
    });
    expect(matching).toEqual(new Set(["cci-web2:twitter:alice"]));

    const socialRead = await readCredentials(
      {
        jobId: "job-social-other",
        checkedBy: CHECKER_DID,
        bundle: makeBundle(owner.did, [
          { ref: owner.did },
          { ref: "cci-web2:twitter:alice" },
        ]),
        signedBy: owner.hex,
        requiredDomainMethod: null,
        limits: DEFAULT_LIMITS,
        earlier: null,
        evaluatedAt: LINK_AT + DAY_MS,
        acceptInCode: true,
      },
      defaultDeps({
        listedLinks: async () => ({
          result: 200,
          response: { account: other.hex, web2: { twitter: [{ username: "alice" }] } },
        }),
      }),
    );
    expect(socialRead.read.credentials[0]).toEqual({
      standing: "claimed",
      claim: "cci-web2:twitter:alice",
      note: "not-read",
    });
  });

  test("ignores earlier read from a different jobId even with matching bundleHash", async () => {
    const owner = makeKeypair();
    const meta = domainMetadata("example.com", owner.hex);
    const bundle = makeBundle(owner.did, [
      { ref: owner.did },
      { ref: "domain:example.com", metadata: { demosGcrDomain: meta } },
    ]);
    let calls = 0;
    const provenLink = async () => {
      calls += 1;
      return { status: "indeterminate" as const, reason: "record-unavailable" };
    };
    const first = await readCredentials(
      {
        jobId: "job-a",
        checkedBy: CHECKER_DID,
        bundle,
        signedBy: owner.hex,
        requiredDomainMethod: null,
        limits: DEFAULT_LIMITS,
        earlier: null,
        evaluatedAt: LINK_AT + DAY_MS,
        acceptInCode: true,
      },
      defaultDeps({ provenLink }),
    );
    expect(calls).toBe(1);
    await readCredentials(
      {
        jobId: "job-b",
        checkedBy: CHECKER_DID,
        bundle,
        signedBy: owner.hex,
        requiredDomainMethod: null,
        limits: DEFAULT_LIMITS,
        earlier: first.read,
        evaluatedAt: LINK_AT + DAY_MS + 1_000,
        acceptInCode: true,
      },
      defaultDeps({ provenLink }),
    );
    expect(calls).toBe(2);
  });

  test("verifyResultOf rejects missing signer key, mismatched version, and anchoring mismatch", () => {
    const owner = makeKeypair();
    const recipe = liveRecipe(owner.hex).recipe;
    const baseChecked: CheckedCredential = {
      standing: "checked",
      claim: "domain:example.com",
      decision: "pass",
      reason: "authenticated",
      controlled: true,
      verifiedAt: LINK_AT,
      validUntil: LINK_AT + 365 * DAY_MS,
      limitSec: DEFAULT_LIMITS.domain,
      countsUntil: LINK_AT + DEFAULT_LIMITS.domain * 1_000,
      fetchedAt: LINK_AT + DAY_MS,
      readFor: "job-1",
      rules: { source: "in-code", version: 1, signedBy: owner.hex },
    };
    expect(verifyResultOf(baseChecked, recipe, ATTESTATION)).not.toBeNull();
    expect(verifyResultOf({ ...baseChecked, rules: { source: "in-code", version: 1, signedBy: null } }, recipe, ATTESTATION)).toBeNull();
    expect(verifyResultOf({ ...baseChecked, rules: { source: "in-code", version: 1, signedBy: "not-hex" } }, recipe, ATTESTATION)).toBeNull();
    expect(verifyResultOf({ ...baseChecked, rules: { source: "in-code", version: 2, signedBy: owner.hex } }, recipe, ATTESTATION)).toBeNull();
    expect(verifyResultOf({ ...baseChecked, rules: { source: "signed", version: 1, signedBy: owner.hex } }, recipe, ATTESTATION)).toBeNull();
  });

  test("inCodeDomainRecipe rejects signature with mismatched signer DID or algorithm", async () => {
    const owner = makeKeypair();
    const other = makeKeypair();
    const signed = await signRecipeWith(owner);
    expect(
      inCodeDomainRecipe({
        key: owner.hex,
        signatures: { domain: { ...signed.signature, signer: other.did }, lei: null },
      }).signedBy,
    ).toBeNull();
    expect(
      inCodeDomainRecipe({
        key: owner.hex,
        signatures: {
          domain: { ...signed.signature, algorithm: "secp256k1" as unknown as "ed25519" },
          lei: null,
        },
      }).signedBy,
    ).toBeNull();
  });

  test("checks input shape and dependencies before hashing the bundle", async () => {
    const bundle = makeBundle(CHECKER_DID, [{ ref: CHECKER_DID }]);
    Object.assign(bundle, { loop: bundle });
    const input = {
      jobId: "job-order", checkedBy: CHECKER_DID, bundle, signedBy: CHECKER_KEY, requiredDomainMethod: null,
      limits: DEFAULT_LIMITS, earlier: null, evaluatedAt: LINK_AT, acceptInCode: true,
    };
    const missing = {} as CredentialReadDeps;
    await expect(readCredentials({ ...input, jobId: "" }, missing)).rejects.toThrow(new TypeError("jobId must be a non-empty string"));
    await expect(readCredentials(input, missing)).rejects.toThrow(
      new TypeError("deps must provide listedLinks, provenLink, savedPass and domainRecipe"),
    );
    await expect(readCredentials(input, defaultDeps())).rejects.toThrow(new TypeError("bundle cannot be hashed"));
    expect(() => indeterminateCredentials(input)).toThrow(new TypeError("bundle cannot be hashed"));
  });

  test("throws TypeError on malformed caller inputs", async () => {
    const owner = makeKeypair();
    const bundle = makeBundle(owner.did, [{ ref: owner.did }]);
    await expect(
      readCredentials(
        {
          jobId: "",
          checkedBy: CHECKER_DID,
          bundle,
          signedBy: owner.hex,
          requiredDomainMethod: null,
          limits: DEFAULT_LIMITS,
          earlier: null,
          evaluatedAt: LINK_AT,
          acceptInCode: true,
        },
        defaultDeps(),
      ),
    ).rejects.toThrow(TypeError);
    await expect(
      readCredentials(
        {
          jobId: "job-bad-limit",
          checkedBy: CHECKER_DID,
          bundle,
          signedBy: owner.hex,
          requiredDomainMethod: null,
          limits: { domain: 0, lei: 60 },
          earlier: null,
          evaluatedAt: LINK_AT,
          acceptInCode: true,
        },
        defaultDeps(),
      ),
    ).rejects.toThrow(TypeError);
    await expect(
      readCredentials(
        {
          jobId: "job-missing-accept",
          checkedBy: CHECKER_DID,
          bundle,
          signedBy: owner.hex,
          requiredDomainMethod: null,
          limits: DEFAULT_LIMITS,
          earlier: null,
          evaluatedAt: LINK_AT,
        } as unknown as Parameters<typeof readCredentials>[0],
        defaultDeps(),
      ),
    ).rejects.toThrow(TypeError);
    await expect(
      readCredentials(
        {
          jobId: "job-nonbool-accept",
          checkedBy: CHECKER_DID,
          bundle,
          signedBy: owner.hex,
          requiredDomainMethod: null,
          limits: DEFAULT_LIMITS,
          earlier: null,
          evaluatedAt: LINK_AT,
          acceptInCode: "yes",
        } as unknown as Parameters<typeof readCredentials>[0],
        defaultDeps(),
      ),
    ).rejects.toThrow(TypeError);
  });

  test("readListedSocialLinks handles missing, null, or empty usernames and falls back to userId", async () => {
    const owner = makeKeypair();

    expect(
      readListedSocialLinks(owner.hex, {
        result: 200,
        response: {
          web2: {
            twitter: [{ username: "alice" }],
            telegram: [{ userId: "777", username: "" }],
          },
        },
      }),
    ).toEqual(new Set(["cci-web2:twitter:alice"]));

    expect(
      readListedSocialLinks(owner.hex, {
        result: 200,
        response: {
          web2: {
            twitter: [{ username: "alice" }],
            telegram: [{ userId: "777", username: null }],
          },
        },
      }),
    ).toEqual(new Set(["cci-web2:twitter:alice", "cci-web2:telegram:777"]));

    expect(
      readListedSocialLinks(owner.hex, {
        result: 200,
        response: {
          web2: {
            twitter: [{ username: "alice" }],
            telegram: [{ userId: 777 }],
          },
        },
      }),
    ).toEqual(new Set(["cci-web2:twitter:alice"]));

    expect(
      readListedSocialLinks(owner.hex, {
        result: 200,
        response: {
          web2: {
            twitter: [{ username: "alice" }],
            telegram: [{ userId: "777" }],
          },
        },
      }),
    ).toEqual(new Set(["cci-web2:twitter:alice", "cci-web2:telegram:777"]));

    expect(
      readListedSocialLinks(owner.hex, {
        result: 200,
        response: {
          web2: {
            twitter: [{ username: "alice" }],
            telegram: [{ handle: null, userId: "777" }],
          },
        },
      }),
    ).toEqual(new Set(["cci-web2:twitter:alice", "cci-web2:telegram:777"]));

    expect(
      readListedSocialLinks(owner.hex, {
        result: 200,
        response: {
          web2: {
            twitter: [{ username: "alice" }],
            telegram: [{}],
          },
        },
      }),
    ).toEqual(new Set(["cci-web2:twitter:alice"]));

    const wrongTypeAnswers: unknown[] = [
      { result: 200, response: { web2: { telegram: [{ username: "", handle: 123 }] } } },
      { result: 200, response: { web2: { telegram: [{ username: null, userId: 12.5 }] } } },
      { result: 200, response: { web2: { telegram: [{ userId: true }] } } },
      { result: 200, response: { web2: { telegram: [{ userId: {} }] } } },
      { result: 200, response: { web2: { telegram: [{ handle: false }] } } },
    ];
    for (const raw of wrongTypeAnswers) {
      expect(readListedSocialLinks(owner.hex, raw)).toBeNull();
    }

    const socialRead = await readCredentials(
      {
        jobId: "job-social-empty-username",
        checkedBy: CHECKER_DID,
        bundle: makeBundle(owner.did, [
          { ref: owner.did },
          { ref: "cci-web2:twitter:alice" },
        ]),
        signedBy: owner.hex,
        requiredDomainMethod: null,
        limits: DEFAULT_LIMITS,
        earlier: null,
        evaluatedAt: LINK_AT + DAY_MS,
        acceptInCode: true,
      },
      defaultDeps({
        listedLinks: async () => ({
          result: 200,
          response: {
            web2: {
              twitter: [{ username: "alice" }],
              telegram: [{ userId: "777", username: "" }],
            },
          },
        }),
      }),
    );
    expect(socialRead.read.credentials[0]).toEqual({
      standing: "claimed",
      claim: "cci-web2:twitter:alice",
      note: "listed",
    });
    expect(credentialWords(socialRead.read.credentials[0]!, "seller", LINK_AT + DAY_MS).words).toBe(
      "Claimed only. The seller says this is its account. There is no check for it yet. One Demos node lists this account for the seller.",
    );
  });

  test("rejects non-record demosGcrDomain metadata as a conflict before consulting a saved pass", async () => {
    const owner = makeKeypair();
    const signer = makeKeypair();
    const goodMeta = domainMetadata("example.com", owner.hex);
    const saved: SavedPass = {
      checkedBy: CHECKER_DID,
      claim: "domain:example.com",
      method: "demos-gcr-domain",
      recipeVersion: 1,
      recipeSource: "in-code",
      account: owner.hex,
      data: goodMeta as unknown as Record<string, unknown>,
      verifiedAt: LINK_AT,
      validUntil: LINK_AT + 365 * DAY_MS,
      fetchedAt: LINK_AT + DAY_MS,
      readFor: "job-prev",
      result: {
        address: "dacs2:job-prev:domain:example.com:v1",
        contentHash: "a".repeat(64),
      },
    };

    // Baseline: the saved pass is usable for a clean single entry.
    const clean = await readCredentials(
      {
        jobId: "job-nonrecord-clean",
        checkedBy: CHECKER_DID,
        bundle: makeBundle(owner.did, [
          { ref: owner.did },
          { ref: "domain:example.com", metadata: { demosGcrDomain: goodMeta } },
        ]),
        signedBy: owner.hex,
        requiredDomainMethod: "demos-gcr-domain",
        limits: DEFAULT_LIMITS,
        earlier: null,
        evaluatedAt: LINK_AT + 2 * DAY_MS,
        acceptInCode: true,
      },
      defaultDeps({
        savedPass: () => saved,
        domainRecipe: liveRecipe(signer.hex),
      }),
    );
    expect(clean.reused).toHaveLength(1);
    expect((clean.read.credentials[0] as CheckedCredential).decision).toBe("pass");

    const badValues: unknown[] = ["x", null, [], 7];
    for (const badValue of badValues) {
      for (const requiredDomainMethod of [null, "demos-gcr-domain"] as const) {
        for (const [position, claims] of [
          [
            "first",
            [
              { ref: owner.did },
              { ref: "domain:example.com", metadata: { demosGcrDomain: badValue } },
              { ref: "domain:example.com", metadata: { demosGcrDomain: goodMeta } },
            ],
          ],
          [
            "second",
            [
              { ref: owner.did },
              { ref: "domain:example.com", metadata: { demosGcrDomain: goodMeta } },
              { ref: "domain:example.com", metadata: { demosGcrDomain: badValue } },
            ],
          ],
        ] as const) {
          let calls = 0;
          const answer = await readCredentials(
            {
              jobId: `job-nonrecord-${position}-${String(badValue)}-${String(requiredDomainMethod)}`,
              checkedBy: CHECKER_DID,
              bundle: makeBundle(owner.did, [...claims]),
              signedBy: owner.hex,
              requiredDomainMethod,
              limits: DEFAULT_LIMITS,
              earlier: null,
              evaluatedAt: LINK_AT + 2 * DAY_MS,
              acceptInCode: true,
            },
            defaultDeps({
              savedPass: () => saved,
              domainRecipe: liveRecipe(signer.hex),
              provenLink: async () => {
                calls += 1;
                return authenticatedResolution(owner, goodMeta);
              },
            }),
          );
          const label = `${position} ${JSON.stringify(badValue)} required=${String(requiredDomainMethod)}`;
          expect(calls, label).toBe(0);
          expect(answer.reused, label).toEqual([]);
          expect(answer.drop, label).toEqual([]);
          const cred = answer.read.credentials[0] as CheckedCredential;
          expect(cred.decision, label).toBe("fail");
          expect(cred.reason, label).toBe("claim-malformed");
          expect(cred.controlled, label).toBe(false);
        }
      }
    }
  });

  test("covers set-scope selection, uncarried presentedBy, prefixed own account, and outer-envelope mismatch", async () => {
    const owner = makeKeypair();
    const other = makeKeypair();
    const goodMeta = domainMetadata("good.org", owner.hex);

    // A selection within the semantic-claim-set scope is refused, never dropped. The set is checked first.
    const setScopeOf = (ref: string) => verifyDemosGcrDomainClaims(
      {
        claims: [
          { ref },
          { ref: "domain:good.org", metadata: { demosGcrDomain: goodMeta } },
        ],
      },
      {
        evaluationScope: "semantic-claim-set",
        selectedClaim: "domain:good.org",
        requiredMethod: "demos-gcr-domain",
        recipeDefaultMaxAgeSec: 365 * DAY_SEC,
        evaluatedAt: LINK_AT + 2 * DAY_MS,
        authenticateArtifact: () => ({
          status: "authenticated",
          profile: "historical-domain-alias",
          signingPublicKey: owner.hex,
          contentHash: "a".repeat(64),
        }),
        resolveGcr: async () => authenticatedResolution(owner, goodMeta),
      },
    );
    expect(await setScopeOf("domain:Bad.org")).toMatchObject({ verdict: "fail", diagnostic: { code: "current-domain-noncanonical" } });
    expect(await setScopeOf("domain:other.org")).toMatchObject({ verdict: "error", diagnostic: { code: "source-malformed" } });

    // presentedBy naming a domain not carried by the bundle fails before resolution.
    let resolveCalls = 0;
    const uncarriedPresented = await verifyDemosGcrDomainClaims(
      {
        presentedBy: "domain:missing.org",
        claims: [{ ref: "domain:good.org", metadata: { demosGcrDomain: goodMeta } }],
      },
      {
        selectedClaim: "domain:good.org",
        requiredMethod: "demos-gcr-domain",
        recipeDefaultMaxAgeSec: 365 * DAY_SEC,
        evaluatedAt: LINK_AT + 2 * DAY_MS,
        authenticateArtifact: () => ({
          status: "authenticated",
          profile: "historical-domain-alias",
          signingPublicKey: owner.hex,
          contentHash: "a".repeat(64),
        }),
        resolveGcr: async () => {
          resolveCalls += 1;
          return authenticatedResolution(owner, goodMeta);
        },
      },
    );
    expect(resolveCalls).toBe(0);
    expect(uncarriedPresented.verdict).toBe("fail");
    expect(uncarriedPresented.diagnostic.code).toBe("presented-by-mismatch");

    // Own account written with a 0x prefix is accepted.
    expect(
      readListedSocialLinks(owner.hex, {
        result: 200,
        response: {
          account: `0x${owner.hex.toUpperCase()}`,
          web2: { twitter: [{ username: "alice" }] },
        },
      }),
    ).toEqual(new Set(["cci-web2:twitter:alice"]));

    // Another account named only on the outer envelope is rejected.
    expect(
      readListedSocialLinks(owner.hex, {
        result: 200,
        account: other.hex,
        response: {
          web2: { twitter: [{ username: "alice" }] },
        },
      }),
    ).toBeNull();
  });
});

test("CRED.lei 9/13: only the first number is named while web proof is unavailable", async () => {
  const owner = makeKeypair();
  const first = "lei:5493001KJTIIGC8Y1R12", second = "lei:529900T8BM49AURSDO55";
  const request = (jobId: string, a: string, b: string) => ({
    jobId, checkedBy: CHECKER_DID, signedBy: owner.hex, requiredDomainMethod: null,
    earlier: null, limits: DEFAULT_LIMITS, acceptInCode: false, evaluatedAt: LINK_AT + DAY_MS,
    bundle: makeBundle(owner.did, [{ ref: owner.did }, { ref: a, metadata: { url: "https://ignored.invalid" } },
      { ref: b }, { ref: a }], jobId),
  });
  let calls = 0;
  const deps = defaultDeps({
    listedLinks: async () => { calls++; return null; },
    provenLink: async () => { calls++; return unprovenDomainLink(); },
  });
  const input = request("first", first, second);
  const original = await readCredentials(input, deps);
  for (const [args, expected] of [
    [input, first],
    [{ ...input, earlier: original.read }, first],
    [{ ...input, earlier: JSON.parse(JSON.stringify(original.read)) }, first],
    [request("next", second, first), second],
  ] as const) {
    const { read, keep, drop, reused } = await readCredentials(args, deps);
    expect(read.credentials).toEqual([{ standing: "claimed", claim: expected, note: "not-read" }]);
    expect(credentialWords(read.credentials[0]!, "seller", read.judgedAt).words).toBe("Claimed only. It wasn't looked up.");
    expect(indeterminateCredentials(args).read.credentials.map(c => c.claim)).toEqual([expected]);
    expect([keep, drop, reused]).toEqual([[], [], []]);
  }
  expect(calls).toBe(0);
});

test("CRED.read 20-22/25/34: the same link keeps its date across reads and age choices", async () => {
  const owner = makeKeypair();
  const meta = domainMetadata("example.com", owner.hex);
  const deps = defaultDeps({ provenLink: async () => authenticatedResolution(owner, meta) });
  async function check(age: number, days = 90) {
    const evaluatedAt = LINK_AT + age;
    const { read, keep } = await readCredentials({
      jobId: "job-" + age, checkedBy: CHECKER_DID, signedBy: owner.hex, requiredDomainMethod: null,
      bundle: makeBundle(owner.did, [{ ref: owner.did }, { ref: "domain:example.com", metadata: { demosGcrDomain: meta } }]),
      earlier: null, limits: { ...DEFAULT_LIMITS, domain: days * DAY_SEC }, acceptInCode: true, evaluatedAt,
    }, deps);
    const c = read.credentials[0] as CheckedCredential;
    expect(c).toMatchObject({ verifiedAt: LINK_AT, countsUntil: LINK_AT + days * DAY_MS, fetchedAt: evaluatedAt });
    if (age <= 365 * DAY_MS) {
      expect(c.decision).toBe("pass");
      expect(keep).toHaveLength(1);
      expect(credentialAt(c, evaluatedAt)).toMatchObject(age <= days * DAY_MS
        ? { decision: "pass" } : { decision: "fail", reason: "older-than-limit" });
    }
    const shown = credentialWords(c, "seller", evaluatedAt);
    if (days === 90) expect(shown.detail).toContain("You accept checks up to 90 days old.");
    expect(shown.words).not.toMatch(/verified|trusted/i);
    return shown;
  }
  expect((await check(10 * DAY_MS)).words).toEqual((await check(80 * DAY_MS)).words);
  for (const offset of [0, 1, 1000, DAY_MS]) await check(90 * DAY_MS + offset);
  for (const days of [30, 90, 180, 365]) await check(100 * DAY_MS, days);
  expect(await check(91 * DAY_MS)).toEqual(await check(366 * DAY_MS));
});

test("CRED.read 14/19/24: optional non-passes cannot serve another purchase or authorize a result", async () => {
  const owner = makeKeypair(), other = makeKeypair();
  const meta = domainMetadata("example.com", owner.hex);
  for (const decision of ["fail", "indeterminate", "error"] as const) {
    const presenter = decision === "fail" ? other : owner;
    const args = (jobId: string) => ({
      bundle: makeBundle(presenter.did, [{ ref: presenter.did }, { ref: "domain:example.com",
        metadata: { demosGcrDomain: meta } }], jobId),
      jobId, checkedBy: CHECKER_DID, signedBy: presenter.hex, earlier: null, limits: DEFAULT_LIMITS,
      acceptInCode: false, requiredDomainMethod: decision === "error" ? "domain-tls-control" : null,
      evaluatedAt: LINK_AT + DAY_MS,
    });
    let calls = 0;
    const deps = defaultDeps({ provenLink: async () => {
      calls++;
      return decision === "indeterminate" ? unprovenDomainLink() : authenticatedResolution(owner, meta);
    } });
    const first = await readCredentials(args("first"), deps);
    expect(first.keep).toEqual([]);
    const c = first.read.credentials[0] as CheckedCredential;
    expect(c.decision).toBe(decision);
    expect(verifyResultOf(c, IN_CODE_RECIPES.domain, ATTESTATION)).toBeNull();
    expect(JSON.stringify(credentialWords(c, "seller", LINK_AT + DAY_MS))).not.toMatch(/verified|trusted/i);
    const before = calls;
    const second = await readCredentials({ ...args("second"), requiredDomainMethod: null }, deps);
    expect(calls - before).toBe(1);
    expect(second.reused).toEqual([]);
  }
});
