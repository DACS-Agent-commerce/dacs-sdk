import { generateKeyPairSync, sign } from "node:crypto";
import { expect, test } from "vitest";
import { createOwnRecord } from "../../src/agent/directedVet/ownRecord.js";
import type { IdentityBundle } from "../../src/artifacts/types.js";
import { rawPublicKey } from "../../src/crypto/ed25519Verify.js";
import { ageLimits, DEFAULT_AGES } from "../../src/credentials/ages.js";
import { readCredentials } from "../../src/credentials/read.js";
import { inCodeDomainRecipe } from "../../src/credentials/recipes.js";
import { BASE_REQUIREMENT } from "../../src/credentials/requirement.js";
import type { SavedPass } from "../../src/credentials/types.js";
import { expectedEvaluations } from "../../src/identity/presentationContract.js";
import { sessionRegistry } from "../agent/inCodeSession.js";
import { BUYER, NONCES, OTHER_JOB, SESSION } from "../identity/presentationCases.js";

test("CRED.read 14/23 and CRED.require 6: optional evidence stays outside two distinct Vet records", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const account = Buffer.from(rawPublicKey(publicKey)).toString("hex");
  const seller = "did:demos:agent:" + account;
  const requirements = { buyerAboutSeller: BASE_REQUIREMENT, sellerAboutBuyer: BASE_REQUIREMENT };
  const meta = {
    context: "web2.domain" as const, hostname: "example.com", account, proofUrl: "https://example.com/.well-known/demos-cci.txt",
    sourceTransaction: { txHash: "1".repeat(64), blockNumber: 120 }, recordedAt: 400_000,
  };
  const proofPayload = "demos:dw2p:ed25519:" + sign(null, Buffer.from("dacs-domain:v1:example.com:" + account), privateKey).toString("hex");
  const unused = (): never => { throw new Error("no signing or network write"); };
  const saved = new Map<string, unknown>();
  let pass: SavedPass | null = null, calls = 0;
  for (const [index, job] of [SESSION.job, OTHER_JOB.job].entries()) {
    const session = { ...SESSION, job, parties: { buyer: BUYER, seller } };
    const expected = expectedEvaluations(session, requirements);
    if (!expected.ok) throw new Error(expected.refusal);
    const now = 700_000 + index * 30 * 86_400_000;
    const bundle: IdentityBundle = {
      bundleVersion: "1", presentedBy: seller, presentedAt: now, sessionNonce: index ? NONCES.sellerAboutBuyer : NONCES.buyerAboutSeller,
      claims: [{ ref: seller }, { ref: "domain:example.com", metadata: { demosGcrDomain: meta } }],
      presentation: { kind: "per-claim", signatures: [{ ref: seller, signature: "A".repeat(86) }] },
    };
    const answer = await readCredentials({
      jobId: job, checkedBy: BUYER, signedBy: account, bundle, requiredDomainMethod: null,
      limits: ageLimits(DEFAULT_AGES), earlier: null, evaluatedAt: now, acceptInCode: false,
    }, {
      domainRecipe: inCodeDomainRecipe(null), savedPass: () => pass, listedLinks: unused,
      provenLink: async () => {
        calls++;
        return {
          status: "authenticated", record: meta,
          sourceAuthentication: { inclusionProofCoversTransaction: true, blockFinalized: true },
          writerAuthorization: { writer: account, authorizedAccount: account },
          validationProfile: { profile: "demos-web2-domain-v1", proofPayload },
        };
      },
    });
    expect(answer.read.credentials[0]).toMatchObject({ decision: "pass", readFor: SESSION.job, verifiedAt: meta.recordedAt });
    expect(answer.reused).toHaveLength(index);
    expect(calls).toBe(1);
    let mark: string | null = null;
    const own = createOwnRecord("buyerAboutSeller", {
      rows: {
        read: <T>(key: string) => (saved.get(key) as T | undefined) ?? null,
        update<T>(key: string, change: (prior: T | null) => T | undefined) {
          const next = change((saved.get(key) as T | undefined) ?? null);
          if (next !== undefined) saved.set(key, next);
          return (saved.get(key) as T | undefined) ?? null;
        },
        entries: () => [...saved],
      },
      mark: { read: () => mark, keep: (_, id) => { mark = id; } },
      jobOpen: () => {}, allowed: () => {}, now: () => now,
      signatures: { resolvePublicKey: unused, verify: unused }, sign: unused, write: unused, recover: unused,
    });
    const decided = await own.decide({
      session, requirements, registry: await sessionRegistry(job),
      presented: { for: expected.evaluations.buyerAboutSeller, bundle, challenge: String(index + 1).repeat(64) },
    }, binding => {
      expect(binding.bundleHash).toBe(answer.read.bundleHash);
      if (answer.keep.length) pass = answer.keep[0]!;
    });
    if (!decided.ok) throw new Error(decided.refusal);
    expect(decided.row).toMatchObject({ signature: null, receipt: null,
      body: { overallDecision: "pass", freshness: [], dealSpecific: [], supplementary: [] } });
    expect(answer.keep.every(item => item.result === null)).toBe(true);
  }
  expect(saved.size).toBe(2);
});
