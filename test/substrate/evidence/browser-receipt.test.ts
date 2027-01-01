import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { build } from "vite";
import { expect, it } from "vitest";
import { canonicalize, contentHash, logicalToStorageProgramName, sha256Hex } from "../../../src/canonical/index.js";
import { nodeCanonicalJson } from "../../../src/substrate/evidence/nodeJson.js";

it("decodes a canonical receipt in the browser entry without a Node buffer", async () => {
  const bundle = await build({ configFile: false, logLevel: "silent", build: {
    write: false, minify: false,
    lib: { entry: resolve(import.meta.dirname, "../../../src/substrate/evidence/index.ts"), name: "Evidence", formats: ["iife"] },
  } });
  const output = Array.isArray(bundle) ? bundle[0] : bundle;
  if (!output || !("output" in output)) throw new Error("Missing browser build");
  const chunk = output.output.find(item => item.type === "chunk");
  if (chunk?.type !== "chunk") throw new Error("Missing browser entry");
  const code = chunk.code;
  expect(code).not.toMatch(/\bBuffer\.(?:from|alloc|concat|byteLength)\b/);
  const vm = { atob, btoa, TextDecoder, TextEncoder, URL, crypto, structuredClone };
  const writer = "did:demos:agent:" + "12".repeat(32);
  const logicalAddress = "dacs2:composite:01ARZ3NDEKTSV4RRFFQ69G5FAV:subject";
  const record = { overallDecision: "pass", signature: { signer: writer, value: "test" } };
  const genesisHash = "ab".repeat(32);
  const proof = { proofVersion: "1", chainIdentity: genesisHash, writer: "0x" + "12".repeat(32), operation: "create",
    signedTransactionHash: "cd".repeat(32), finalityProofHash: "ef".repeat(32), nativeRead: {
      programName: logicalToStorageProgramName(logicalAddress), valueHash: sha256Hex(nodeCanonicalJson(record)), observedAt: 1,
    } };
  const value = Buffer.from(canonicalize(proof)).toString("base64url");
  const receipt = { receiptVersion: "1", substrate: "demos", finalityProfile: "demos-bft-confirmed-native-read",
    writer, state: "finalized", observationDisposition: "established", logicalAddress, nativeAddress: "stor-" + "4".repeat(40),
    observedAt: 1, transactionRef: { kind: "demos-storage-program", value: "aa".repeat(32) }, contentHash: contentHash(record), nonce: "3",
    blockRef: { height: "103", id: "ab".repeat(32), timestamp: 1000 }, evidence: { kind: "demos-bft-write-proof-v1", value } };
  const start = { chain: { genesisHash }, checkpoint: { height: 100, hash: "09".repeat(32) },
    signing: { shardSize: 1, commitLock: true, widePoolFrom: null } };
  const request = { logicalAddress, record, receipt, direction: "peer", expectedWriter: writer, start, maxFutureSkewMs: 0,
    finalResultFrom: "not-active" };
  const read = runInNewContext(code + `
    (async value => {
      const input = ${JSON.stringify(request)};
      input.receipt.evidence.value = value;
      let asked = false;
      const proven = await Evidence.stored({ ...input, clock: () => ({}), readTransaction() {
        asked = true;
        throw new Error("offline");
      } });
      return [asked, proven];
    })`, vm);
  expect(await read(value)).toEqual([true, false]);
  expect(await read(value + "=")).toEqual([false, false]);
  expect(await read(Buffer.from(" " + canonicalize(proof)).toString("base64url"))).toEqual([false, false]);
}, 30_000);
