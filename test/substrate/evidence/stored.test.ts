import { createRequire } from "node:module";
// @ts-expect-error plain ESM client kit
import { recordProgress } from "../../../packages/dacs-client/src/host/purchase-checks.mjs";
import { expect, it, vi } from "vitest";
import type { AnchorReceipt } from "../../../src/artifacts/types.js";
import { canonicalize, contentHash } from "../../../src/canonical/index.js";
import { demosSignedTransactionProofHash } from "../../../src/substrate/demosWriteEvidence.js";
import type { DemosWriteJournalRecord } from "../../../src/substrate/demosWriteJournal.js";
import {
  createDemosSource, expectedOwnWrite, MAX_WRITE_PROOF_AGE_MS, readRecordReceipt, readStoredWrite,
  startFor, storageLimits, stored,
} from "../../../src/substrate/evidence/index.js";
import type { StorageReader } from "../../../src/substrate/evidence/index.js";
import {
  buildSignedChain, FIXTURE_TX_A, FIXTURE_TX_B, makeTree,
} from "../fixtures/evidence-state/builder.js";

const owner = "0x" + "12".repeat(32);
const writer = "did:demos:agent:" + owner.slice(2);
const logicalAddress = "dacs2:composite:01ARZ3NDEKTSV4RRFFQ69G5FAV:subject";
const record = { overallDecision: "pass", signature: { signer: writer, value: "test" } };
const tx = FIXTURE_TX_A;
const execution = 103;
const limits = storageLimits(0);

function scenario(options: {
  listings?: number[]; other?: boolean; holder?: string; sameContent?: boolean; failed?: boolean; conflicting?: boolean; backwards?: boolean;
  short?: boolean; fullState?: boolean; cutAtExecution?: boolean; unsignedAt?: number; corrupt?: "proof" | "signatures" | "inline" | "anchor";
} = {}) {
  const prior = options.other ? FIXTURE_TX_B : tx;
  const value = (options.other && !options.sameContent) || options.conflicting ? { ...record, overallDecision: "fail" } : record;
  const treeFor = (data: typeof record, creator: string) => makeTree(options.holder ?? owner, [{
    label: "vet", logicalAddress, value: data, createdByTx: creator, lastModifiedByTx: creator,
  }]);
  const { storageAddress, record: expectedCell } = treeFor(record, tx).items[0]!;
  const chain = buildSignedChain({
    owner, tree: treeFor(value, prior), widePoolFrom: null, intervalSec: options.backwards ? -10 : 10,
    transactionsFor: (_, h) => (options.listings ?? [execution]).filter(n => n === h).map(() => tx),
  });
  const { raw, trust, input } = chain;
  const block = input.packet.point!.history.find(b => b.height === execution)!;
  const row = {
    hash: tx, blockNumber: execution, status: options.failed ? "failed" : "confirmed",
    content: { from: owner, nonce: 3, type: "storageProgram", data: ["storageProgram", {
      operation: "CREATE_STORAGE_PROGRAM", storageAddress, programName: expectedCell.programName, data: record,
    }] },
  };
  const status = { state: options.failed ? "failed" : "included", blockNumber: execution };
  const signedTransactionHash = demosSignedTransactionProofHash(row);
  const journal: DemosWriteJournalRecord = {
    kind: "immutable", stage: "broadcast-intent", generation: 1, writeId: "local", operation: "create",
    logicalName: logicalAddress, owner, programName: expectedCell.programName, nativeAddress: storageAddress,
    valueHash: expectedCell.dataHash, nonce: 3, txRef: tx, signedTransactionHash, updatedAt: block.timestampMs,
  };
  const expected = expectedOwnWrite(journal, { chain: trust.chain, kind: "vet-receipt" })!;
  const observedAt = 1;
  const proof = {
    proofVersion: "1", chainIdentity: chain.genesisHash, writer: owner, operation: "create",
    signedTransactionHash, finalityProofHash: "90".repeat(32),
    nativeRead: { programName: expectedCell.programName, valueHash: journal.valueHash, observedAt },
  };
  const receipt: AnchorReceipt = {
    receiptVersion: "1", substrate: "demos", finalityProfile: "demos-bft-confirmed-native-read",
    writer, state: "finalized", observationDisposition: "established", logicalAddress, nativeAddress: storageAddress,
    observedAt, transactionRef: { kind: "demos-storage-program", value: tx }, contentHash: contentHash(record), nonce: "3",
    blockRef: { height: String(execution), id: block.hash, timestamp: block.timestampMs },
    evidence: { kind: "demos-bft-write-proof-v1", value: Buffer.from(canonicalize(proof)).toString("base64url") },
  };

  const reads: string[] = [], froms: number[] = [];
  const inline = { success: true, storageAddress, data: options.corrupt === "inline" ? {} : value };
  const source = () => createDemosSource({
    node: "https://offline.invalid", limits,
    async fetchImpl(_, init) {
      if (init?.method === "GET") {
        reads.push("inline");
        return Response.json(inline);
      }
      const { message, data } = JSON.parse(String(init?.body)).params[0];
      reads.push(message);
      const reply = (response: unknown) => Response.json({ result: 200, response });
      switch (message) {
        case "getStorageProof": {
          const anchor = { number: chain.anchorBlockNumber, hash: raw.blocks.at(-1)!.hash };
          if (options.corrupt === "anchor") anchor.hash = FIXTURE_TX_B;
          const proofs = options.corrupt === "proof"
            ? [{ ...raw.entries[0], siblings: [FIXTURE_TX_B] }] : raw.entries;
          const response = { proofs, asOfBlock: raw.asOfBlock, anchor };
          if (options.fullState) {
            const body = JSON.stringify({ result: 200, response });
            return new Response(body.padEnd(limits.maxPacketBytes - JSON.stringify(inline).length));
          }
          return reply(response);
        }
        case "getValidatorSet":
          return reply({ blockNumber: data.blockNumber, validators: chain.validatorRows });
        case "getBlockSegment": {
          const { from } = data;
          froms.push(from);
          const to = options.short && from === 100 ? 102 : options.cutAtExecution && from === 102 ? execution : data.to;
          const headers = raw.blocks.filter(b => b.number >= from && b.number <= to)
            .map(b => options.corrupt === "signatures" && b.number === (options.unsignedAt ?? execution) ? { ...b, signatures: {} } : b);
          return reply({ from, to, head: chain.anchorBlockNumber, headers });
        }
        default: throw new Error("unexpected request");
      }
    },
  });
  const reader: StorageReader = {
    source: source(), start: trust, clock: () => input.clock!, maxFutureSkewMs: 0, finalResultFrom: "not-active",
    async readTransaction() { reads.push("transaction"); return { status, row }; },
  };
  const request = { ...reader, record, expectedWriter: writer, logicalAddress, receipt, verifyReceipt: async () => "valid" };
  const own = { ...request, direction: "own" as const, journal };
  const peer = { ...request, direction: "peer" as const };
  return { reader, source, expected, reads, own, peer, block, row, status, froms };
}

it("proves the saved own create from the signed history and current root with decreasing block times", async () => {
  const { reader, expected, own, block } = scenario({ backwards: true });
  expect(await readStoredWrite({ ...reader, expected })).toEqual({
    state: "stored", reason: "verified", block: { height: execution, hash: block.hash, timestampMs: block.timestampMs },
  });
  expect(await stored(own)).toBe(true);
  expect(await readRecordReceipt(own)).toEqual({ from: "chain", receipt: own.receipt });
  expect(await stored({ ...own, journal: { ...own.journal, signedTransactionHash: FIXTURE_TX_B } })).toBe(false);
});

it("checks a peer create against the evaluator and record independently of the local journal", async () => {
  const { peer } = scenario();
  expect(await readRecordReceipt(peer)).toEqual({ from: "chain", receipt: peer.receipt });
  expect(await stored({ ...peer, expectedWriter: "0x" + "34".repeat(32) })).toBe(false);
  expect(await stored({ ...peer, record: { ...record, signature: { signer: writer, value: "changed" } } })).toBe(false);
  expect(await readRecordReceipt({ ...peer, verifyReceipt: async () => "indeterminate" })).toBeNull();
});

it("refuses a fixture, mismatched receipt block and wrong peer nonce", async () => {
  const { peer, reads } = scenario();
  const receipt = { ...peer.receipt, substrate: "demos-sr2-simulated-fixture", state: "included" as const };
  expect(await readRecordReceipt({ ...peer, receipt })).toBeNull();
  expect(reads).toEqual([]);
  expect(await stored({ ...peer, receipt: { ...peer.receipt, nonce: "4" } })).toBe(false);
  expect(await stored({ ...peer, receipt: { ...peer.receipt, blockRef: { ...peer.receipt.blockRef, id: tx } } })).toBe(false);
});

it("says not stored only with proof that another create already occupied the address", async () => {
  const { reader, expected } = scenario({ other: true, failed: true });
  expect(await readStoredWrite({ ...reader, expected })).toEqual({ state: "not stored", reason: "other-record" });
  for (const options of [{ other: true, failed: true, corrupt: "proof" as const }, { conflicting: true }, { failed: true }]) {
    const test = scenario(options);
    expect(await readStoredWrite({ ...test.reader, expected: test.expected })).toMatchObject({ state: "unknown" });
  }
});

it("says not stored when another account already held the address, whatever its record says", async () => {
  const holder = "0x" + "34".repeat(32);
  for (const sameContent of [false, true]) {
    const { reader, expected } = scenario({ other: true, failed: true, holder, sameContent });
    expect(await readStoredWrite({ ...reader, expected })).toEqual({ state: "not stored", reason: "other-record" });
  }
  for (const options of [
    { other: true, holder }, { failed: true, holder }, { other: true, failed: true, holder, listings: [] },
    { other: true, failed: true, holder, corrupt: "proof" as const }, { other: true, failed: true, holder, corrupt: "signatures" as const },
  ]) {
    const { reader, expected } = scenario(options);
    expect(await readStoredWrite({ ...reader, expected })).toMatchObject({ state: "unknown" });
  }
});

it.each([
  { name: "no listing", listings: [] }, { name: "wrong height", listings: [104] },
  { name: "two blocks", listings: [103, 104] }, { name: "twice in one block", listings: [103, 103] },
  { name: "also in an earlier walk", listings: [101, 103], short: true },
])("holds despite node inclusion and a matching state when $name", async options => {
  const { reader, expected } = scenario(options);
  expect(await readStoredWrite({ ...reader, expected })).toMatchObject({ state: "unknown", reason: "evidence-contradictory" });
});

it.each(["proof", "inline", "signatures", "anchor"] as const)("holds when the node changes %s", async corrupt => {
  const { reader, expected, peer } = scenario({ corrupt });
  expect(await readStoredWrite({ ...reader, expected })).toMatchObject({ state: "unknown", next: "read-again" });
  expect(await readRecordReceipt(peer)).toBeNull();
});

it("asks for no history when the state replies alone fill the input limit", async () => {
  const options = { fullState: true };
  const { reader, expected, reads } = scenario(options);
  for (let i = 0; i < 2; i++) {
    expect(await readStoredWrite({ ...reader, expected })).toEqual({ state: "unknown", reason: "input-too-large", next: "read-again" });
    expect(reads).not.toContain("getBlockSegment");
    expect(reads).not.toContain("getValidatorSet");
  }
  options.fullState = false;
  expect(await readStoredWrite({ ...reader, expected })).toMatchObject({ state: "stored" });
});

it("reopens from local trust and reads again after a stop, including a short first segment", async () => {
  const { reader, source, expected, reads } = scenario({ short: true });
  const saved = JSON.stringify({ start: reader.start, expected });
  const controller = new AbortController();
  const interrupted = await readStoredWrite({ ...reader, expected, signal: controller.signal,
    async readTransaction(tx) { const result = await reader.readTransaction(tx); controller.abort(); return result; } });
  expect(interrupted).toMatchObject({ state: "unknown", next: "read-again" });
  expect(reads).toEqual(["transaction"]);
  vi.resetModules();
  const reopened = await import("../../../src/substrate/evidence/index.js");
  const restored = { ...reader, ...JSON.parse(saved), source: source() };
  expect(await reopened.readStoredWrite(restored)).toMatchObject({ state: "stored" });
  expect(reads.filter(r => r === "getBlockSegment")).toHaveLength(2);
  expect(await reopened.readStoredWrite({ ...restored, readTransaction: async () => ({ status: null, row: null }) }))
    .toMatchObject({ state: "unknown", next: "read-again" });
});

it("needs a new check with release trust and complete local rules, never a node-selected checkpoint", async () => {
  const { reader, expected, reads, peer } = scenario();
  const { chain, signing } = reader.start;
  for (const start of [startFor(chain, signing, null), { ...reader.start, signing: { shardSize: 4, commitLock: true } },
    { ...reader.start, signing: undefined } as unknown as StorageReader["start"]]) {
    expect(await readStoredWrite({ ...reader, start, expected })).toEqual({
      state: "unknown", reason: "proof-unverified", next: "new-check",
    });
    expect(await readRecordReceipt({ ...peer, start })).toBeNull();
  }
  expect(await readStoredWrite({ ...reader, expected, finalResultFrom: null })).toMatchObject({ state: "unknown", next: "new-check" });
  expect(reads).toEqual([]);
});

it("never guesses execution or derives freshness from height or receipt observation time", async () => {
  const { reader, expected, row, status } = scenario();
  for (const unusable of [null, { state: "pending" }, { ...status, blockNumber: 104 }]) {
    expect(await readStoredWrite({ ...reader, expected, readTransaction: async () => ({ row, status: unusable }) }))
      .toMatchObject({ state: "unknown" });
  }
  expect(await readStoredWrite({ ...reader, expected, finalResultFrom: execution })).toMatchObject({ state: "unknown" });
  const clock = () => ({ ...reader.clock(), evaluatedAtMs: reader.clock().evaluatedAtMs + MAX_WRITE_PROOF_AGE_MS });
  expect(await readStoredWrite({ ...reader, expected, clock })).toMatchObject({ state: "unknown", reason: "evidence-too-old" });
});

it("a buyer saves only signed segments and refuses a different history at the join", async () => {
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE checked_blocks(genesis_hash TEXT PRIMARY KEY, height INTEGER, hash TEXT, checked_at INTEGER)");
    const options: Parameters<typeof scenario>[0] = { short: true, corrupt: "signatures", unsignedAt: 102 };
    const first = scenario(options), other = scenario({ short: true });
    const read = (input: typeof first.peer | typeof first.own) =>
      readRecordReceipt({ ...input, ...recordProgress(db, first.reader.start) });
    expect(await read(first.own)).toBeNull();
    expect(first.froms.splice(0)).toEqual([100]);
    options.unsignedAt = execution;
    expect(await read(first.own)).toBeNull();
    expect(first.froms.splice(0)).toEqual([100, 102]);
    expect(await read(first.peer)).toBeNull();
    expect(first.froms.splice(0)).toEqual([102]);
    expect(recordProgress(db, first.reader.start).startAt(102).checkpoint.height).toBe(102);
    expect(await read(other.peer)).toBeNull();
    expect(other.froms).toEqual([102]);
    delete options.corrupt;
    expect(await read(first.peer)).toEqual({ from: "chain", receipt: first.peer.receipt });
    expect(await read(first.own)).toEqual({ from: "chain", receipt: first.own.receipt });
    expect(first.froms).toEqual([102, 102]);
  } finally { db.close(); }
});

it("rechecks a cut at execution from its verified hash and never persists that join", async () => {
  const options = { short: true, cutAtExecution: true };
  const s = scenario(options), advances: number[] = [];
  for (const input of [s.own, s.peer]) {
    expect(await readRecordReceipt({ ...input, onReached: block => advances.push(block.height) }))
      .toEqual({ from: "chain", receipt: input.receipt });
    expect(s.froms.splice(0)).toEqual([100, 102, execution]);
  }
  expect(advances).toEqual([102, 102]);
  const unsigned = scenario({ ...options, corrupt: "signatures" });
  expect(await readRecordReceipt(unsigned.peer)).toBeNull();
  expect(unsigned.froms).toEqual([100, 102]);
});
