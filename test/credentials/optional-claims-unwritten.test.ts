import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { expect, it } from "vitest";
import { createOwnRecord, signedRecord } from "../../src/agent/directedVet/ownRecord.js";
import type { AnchorReceipt, BundleRequirement, CompositeVerificationRecord } from "../../src/artifacts/types.js";
import { contentHash } from "../../src/canonical/index.js";
import { ed25519Sign, ed25519Verify, publicKeyFromRaw, rawPublicKey } from "../../src/crypto/ed25519.js";
import { DIRECTIONS, expectedEvaluations } from "../../src/identity/presentationContract.js";
import { sessionRegistry } from "../agent/inCodeSession.js";
import { NONCES, SESSION } from "../identity/presentationCases.js";

const party = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { claim: "did:demos:agent:" + Buffer.from(rawPublicKey(publicKey)).toString("hex"), key: privateKey };
};
const buyer = party(), seller = party(), registry = await sessionRegistry(SESSION.job);
const base: BundleRequirement = { requirementVersion: "1", required: [{ scheme: "did", verificationRequired: false }], primaryClaimSelector: "did" };

// CRED.read 14: a domain, an account and an LEI that nobody demands add no signature, no write and no entry.
it.each(DIRECTIONS)("claims that nobody demands leave one signed record without any credential in it, %s", async direction => {
  const [evaluator, subject] = direction === "buyerAboutSeller" ? [buyer, seller] : [seller, buyer];
  const session = { ...SESSION, parties: { buyer: buyer.claim, seller: seller.claim } };
  const requirements = { buyerAboutSeller: base, sellerAboutBuyer: base };
  const expected = expectedEvaluations(session, requirements);
  if (!expected.ok) throw new Error(expected.refusal);
  const claims = [subject.claim, "domain:shop.example.com", "cci-web2:github:shop", "lei:5493001KJTIIGC8Y1R12"];
  const rows = new Map<string, string>(), signed: string[] = [], written: Readonly<CompositeVerificationRecord>[] = [];
  let mark: string | null = null;
  const read = (key: string) => rows.has(key) ? JSON.parse(rows.get(key)!) : null;
  const start = () => createOwnRecord<KeyObject>(direction, {
    rows: { read, entries: () => [...rows].map(([key, text]) => [key, JSON.parse(text)] as const),
      update(key, change) {
        const next = change(read(key));
        if (next !== undefined) rows.set(key, JSON.stringify(next));
        return read(key);
      } },
    mark: { read: () => mark, keep: (_, id) => { mark = id; } },
    jobOpen() {}, allowed() {}, now: () => 700_000,
    async sign({ bytes, lastCheck }) {
      lastCheck();
      signed.push(Buffer.from(bytes).toString("utf8"));
      return ed25519Sign(bytes, evaluator.key);
    },
    async write({ logicalAddress, record, lastCheck }) {
      lastCheck();
      written.push(record);
      return { receiptVersion: "1", substrate: "demos", finalityProfile: "test", logicalAddress, nativeAddress: "stor-" + "0".repeat(40),
        contentHash: contentHash({ ...record }), transactionRef: { kind: "transaction-hash", value: "a".repeat(64) }, writer: evaluator.claim,
        state: "finalized", observationDisposition: "established", observedAt: 1, blockRef: { id: "block" },
        evidence: { kind: "local-only", value: "b".repeat(64) } } as AnchorReceipt;
    },
    recover: async () => null,
    signatures: { resolvePublicKey: ({ signer }) => publicKeyFromRaw(Buffer.from(signer.slice(-64), "hex")),
      verify: ({ signedBytes, signature, publicKey }) => ed25519Verify(signedBytes, Buffer.from(signature.value, "base64url"), publicKey) },
  });
  const decided = await start().decide({ registry, session, requirements, presented: { for: expected.evaluations[direction], challenge: "d".repeat(64),
    bundle: { bundleVersion: "1", presentedBy: subject.claim, presentedAt: 500_000, sessionNonce: NONCES[direction], claims: claims.map(ref => ({ ref })),
      presentation: { kind: "per-claim", signatures: claims.map(ref => ({ ref, signature: "A".repeat(86) })) } } } });
  expect(decided).toMatchObject({ ok: true, row: { body: { overallDecision: "pass" } } });
  const finished = await start().finish(evaluator.claim, session.job);
  expect(finished?.receipt).toBeTruthy();
  await start().finish(evaluator.claim, session.job);
  expect(signed).toHaveLength(1);
  expect(written).toEqual([signedRecord(finished!)]);
  expect(written[0]).toMatchObject({ freshness: [], supplementary: [], dealSpecific: [] });
  for (const claim of claims.slice(1)) expect(JSON.stringify(written)).not.toContain(claim);
});
