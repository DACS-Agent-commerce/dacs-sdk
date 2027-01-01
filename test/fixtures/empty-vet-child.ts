import type { KeyObject } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createOwnRecord, type OwnRecordPorts, type OwnRecordRow } from "../../src/agent/directedVet/ownRecord.js";
import type { BundleRequirement, IdentityBundle } from "../../src/artifacts/types.js";
import { contentHash } from "../../src/canonical/index.js";
import { ed25519Sign, ed25519Verify, privateKeyFromSeed, publicKeyFromRaw } from "../../src/crypto/ed25519.js";
import { expectedEvaluations } from "../../src/identity/presentationContract.js";
import { sessionRegistry } from "../agent/inCodeSession.js";
import { NOTHING_ASKED, SESSION } from "../identity/presentationCases.js";

const buyer = process.argv[2]!;
const { requirement, bundle }: { requirement: BundleRequirement; bundle: IdentityBundle } = JSON.parse(process.argv[3]!);
const session = { ...SESSION, parties: { ...SESSION.parties, buyer, seller: bundle.presentedBy } };
const state: { mark: string | null; row: OwnRecordRow | null } = existsSync("state")
  ? JSON.parse(readFileSync("state", "utf8")) : { mark: null, row: null };

const ownWrite: OwnRecordPorts<KeyObject>["write"] = async ({ logicalAddress, record, lastCheck }) => {
  if (!existsSync("record")) {
    lastCheck();
    writeFileSync("record", JSON.stringify(record), { flag: "wx" });
  }
  const stored = JSON.parse(readFileSync("record", "utf8"));
  return {
    receiptVersion: "1", substrate: "demos", finalityProfile: "test", logicalAddress,
    nativeAddress: "stor-" + "0".repeat(40), contentHash: contentHash(stored),
    transactionRef: { kind: "transaction-hash", value: "a".repeat(64) }, writer: buyer,
    state: "finalized", observationDisposition: "established", observedAt: 710_000,
    blockRef: { id: "block" }, evidence: { kind: "local-only", value: "b".repeat(64) },
  };
};

const own = createOwnRecord<KeyObject>("buyerAboutSeller", {
  rows: {
    read: <T>() => state.row as T | null,
    entries: () => [],
    update<T>(_key: string, change: (saved: T | null) => T | undefined) {
      const row = change(state.row as T | null);
      if (row !== undefined) {
        writeFileSync("state", JSON.stringify({ mark: state.mark, row }));
        process.kill(process.pid, "SIGKILL");
      }
      return state.row as T | null;
    },
  },
  mark: { read: () => state.mark, keep: (_, id) => { state.mark = id; } },
  allowed: () => {},
  jobOpen: () => {},
  now: () => 700_000,
  sign: async ({ bytes, lastCheck }) => {
    lastCheck();
    writeFileSync("request", bytes, { flag: "wx" });
    return ed25519Sign(bytes, privateKeyFromSeed(readFileSync(0)));
  },
  signatures: {
    resolvePublicKey: ({ signer }) => publicKeyFromRaw(Buffer.from(signer.slice("did:demos:agent:".length), "hex")),
    verify: ({ signedBytes, signature, publicKey }) =>
      ed25519Verify(signedBytes, Buffer.from(signature.value, "base64url"), publicKey),
  },
  write: ownWrite,
  recover: ownWrite,
});

if (state.row === null) {
  const requirements = { buyerAboutSeller: requirement, sellerAboutBuyer: NOTHING_ASKED };
  const expected = expectedEvaluations(session, requirements);
  if (!expected.ok) throw new Error(expected.refusal);
  const registry = await sessionRegistry(session.job);
  writeFileSync("pin", registry.snapshotHash, { flag: "wx" });
  await own.decide({
    session, requirements, registry,
    presented: { for: expected.evaluations.buyerAboutSeller, challenge: "d".repeat(64), bundle },
  });
} else {
  const row = await own.finish(buyer, session.job);
  process.stdout.write(JSON.stringify(row));
}
