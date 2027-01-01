import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalize, contentHash, sha256Hex } from "../../../src/canonical/index.js";
import { demosSignedTransactionProofHash } from "../../../src/substrate/demosWriteEvidence.js";
import { buildSignedChain, makeTree } from "../fixtures/evidence-state/builder.js";
import type { KnownBlock } from "../../../src/substrate/evidence/index.js";
// @ts-expect-error plain ESM seller kit
import { world } from "../../../packages/dacs-seller/test/helpers/seller-checks-world.mjs";
// @ts-expect-error plain ESM seller kit
import { seller, buyer } from "../../../packages/dacs-seller/test/helpers/protocol-fixture.mjs";
// @ts-expect-error plain ESM seller kit
import { recordWrite, pins } from "../../../packages/dacs-seller/test/helpers/seller-record-write.mjs";
// @ts-expect-error plain ESM seller kit
import { sellerRecordProof } from "../../../packages/dacs-seller/src/devnet-demo/seller-wallet-session.mjs";
// @ts-expect-error plain ESM seller kit
import { twoSidedParts } from "../../../packages/dacs-seller/src/dacs/two-sided-parts.mjs";
// @ts-expect-error plain ESM seller kit
import { READ_PEER_CREATE } from "../../../packages/dacs-seller/src/dacs/demos-sr2-adapter.mjs";

type PeerRead = { signal?: AbortSignal; [READ_PEER_CREATE]?: (hash: string, address: string, stop?: AbortSignal) => Promise<unknown> };

// Only this test process has a trusted first block. The unmodified release has none.
let checkpoint: KnownBlock | null;
vi.mock("@kynesyslabs/dacs/evidence", async importOriginal => {
  const sdk = await importOriginal<typeof import("../../../src/substrate/evidence/index.js")>();
  return { ...sdk, startFor: (...args: Parameters<typeof sdk.startFor>) =>
    sdk.startFor(args[0], args[1], checkpoint) };
});

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

function signedPair() {
  const pair = [recordWrite(), recordWrite(buyer, seller)];
  const tree = makeTree(seller.address, pair.map(w => ({ owner: w.owner, label: "vet", logicalAddress: w.logicalAddress,
    storageAddress: w.storageAddress, value: w.record, metadata: w.metadata, createdByTx: w.tx.hash, lastModifiedByTx: w.tx.hash })));
  const chain = buildSignedChain({
    owner: seller.address, tree, genesisHash: pins.chainIdentity, widePoolFrom: null, transactionsFor: (_, h) => h === 103 ? pair.map(w => w.tx.hash) : [],
  });
  return { pair, tree, chain, dir: mkdtempSync(join(tmpdir(), "seller-storage-")) };
}

function scenario(peer = false, shared = signedPair()) {
  const { pair, tree, chain: { raw, input, trust, validatorRows }, dir } = shared;
  const { tx, storageAddress, record, metadata, owner, logicalAddress, programName, key, intent, history } =
    pair[Number(peer)]!;
  checkpoint = trust.checkpoint;
  const block = input.packet.point!.history.find(b => b.height === 103)!;
  const proof = { proofVersion: "1", chainIdentity: pins.chainIdentity, writer: owner, operation: "create",
    signedTransactionHash: demosSignedTransactionProofHash(tx), finalityProofHash: "90".repeat(32),
    nativeRead: { observedAt: 1, programName, valueHash: sha256Hex(canonicalize(record)), metadataHash: sha256Hex(canonicalize(metadata)) } };
  const receipt = { receiptVersion: "1", substrate: "demos", finalityProfile: "demos-bft-confirmed-native-read",
    writer: record.signature.signer, state: "finalized", observationDisposition: "established", logicalAddress,
    nativeAddress: storageAddress, observedAt: 1, contentHash: contentHash(record), nonce: "3",
    transactionRef: { kind: "demos-storage-program", value: tx.hash },
    blockRef: { height: "103", id: block.hash, timestamp: block.timestampMs },
    evidence: { kind: "demos-bft-write-proof-v1", value: Buffer.from(canonicalize(proof)).toString("base64url") } };
  const candidate = { status: "present", artifact: record, receipt, signedProjection: tx };
  const verifyReceipt = vi.fn(async () => "valid"), publish = vi.fn();
  // Like the real reader, it reads the CREATE of a peer record through the hook of the host.
  const read = vi.fn(async (_address: unknown, options?: PeerRead) => {
    await options?.[READ_PEER_CREATE]?.(tx.hash, storageAddress, options.signal);
    return candidate;
  });
  const transaction = vi.fn((_path, request) => ({ result: 200, response:
    request.params[0].message === "getTransactionStatus" ? { state: "included", blockNumber: 103 }
      : { ...tx, status: "confirmed", blockNumber: 103 } }));
  const wallet = { address: seller.address, artifactJournal: { entries: async () => [[key, intent]] },
    sourceCapability: { pins, readRpc: transaction, journal: { entries: async () => history } } };
  const clock = { now: () => input.clock!.evaluatedAtMs, maxFutureSkewMs: 0, clockUncertaintyMs: 0 };
  const local = sellerRecordProof({ wallet, seller: seller.claim, clock, release: { finalResultFrom: "not-active" } });
  const journalFor = vi.fn(local.journalFor);
  const calls: string[] = [];
  const decide = vi.fn(async () => undefined);
  let corrupt = false;
  const fetchImpl = vi.fn(async (_url, init) => {
    if (init.method === "GET") return Response.json({ success: true, storageAddress, data: record });
    const { message, data } = JSON.parse(init.body).params[0];
    calls.push(message);
    const reply = (response: unknown) => Response.json({ result: 200, response });
    if (message === "getStorageProof") return reply({ proofs: corrupt ? [] : [tree.entries[storageAddress]], asOfBlock: raw.asOfBlock,
      anchor: { number: raw.blocks.at(-1)!.number, hash: raw.blocks.at(-1)!.hash } });
    if (message === "getValidatorSet") return reply({ blockNumber: data.blockNumber, validators: validatorRows });
    if (message === "getBlockSegment") return reply({ ...data, head: raw.blocks.at(-1)!.number,
      headers: raw.blocks.filter(b => b.number >= data.from && b.number <= data.to) });
    throw new Error(message);
  });
  cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
  function open(overrides: object | null = {}) {
    const w = world(dir, { parts: { signing: trust.signing, stored: twoSidedParts.stored,
      createDemosSource: twoSidedParts.createDemosSource,
      createSellerDirectedVet: (ports: object) => ({ ...ports, decide }) }, provider: {
      nodeSource: undefined, node: "https://offline.invalid", fetchImpl, chain: { genesisHash: pins.chainIdentity },
      recordProof: overrides && { ...local, journalFor, ...overrides }, anchor: { readRetained: read, verifyReceipt, publish },
      reader: { read, verifyReceipt },
    } }, { seller: seller.claim, buyer: buyer.claim });
    let closed = false;
    const close = async () => { if (!closed) await w.close(); closed = true; };
    cleanups.push(close);
    const check = () => peer ? w.state.provider.receiptOf(record) : w.route.directedVet.recover({ record, logicalAddress });
    const held = () => w.db.prepare("SELECT address, job, first FROM checked_record_starts").all();
    return { check, close, held, log: w.log, vet: w.route.directedVet };
  }
  return { open, shared, record, receipt, calls, decide, journalFor, verifyReceipt, publish, transaction, read, clock,
    damage: () => { corrupt = true; } };
}

it.each([false, true])("proves a signed storage walk through the seller binding (peer %s)", async peer => {
  const s = scenario(peer);
  const { check } = s.open();
  const result = peer ? { from: "chain", receipt: s.receipt } : s.receipt;
  expect(await check()).toEqual(result);
  expect(s.calls).toEqual(expect.arrayContaining(["getStorageProof", "getBlockSegment", "getValidatorSet"]));
  expect(s.journalFor).toHaveBeenCalledTimes(peer ? 0 : 1);
  if (peer) expect(s.read).toHaveBeenCalledWith(s.receipt.logicalAddress, expect.objectContaining({ expectedWriter: buyer.claim }));
  s.verifyReceipt.mockResolvedValueOnce("invalid");
  expect(await check()).toBeNull();
  s.damage();
  expect(await check()).toBeNull();
  expect(s.verifyReceipt).toHaveBeenCalledTimes(2);
  expect(s.publish).not.toHaveBeenCalled();
});

it.each([false, true])("keeps the start of a record across a restart until its receipt is valid (peer %s)", async peer => {
  const s = scenario(peer), first = s.open();
  s.verifyReceipt.mockResolvedValueOnce("invalid");
  expect(await first.check()).toBeNull();
  const row = { address: s.record.jobId, job: s.record.jobId, first: 100 };
  expect(first.held()).toEqual([row]);
  await first.close();
  const next = s.open();
  expect(next.held()).toEqual([row]);
  expect(await next.check()).toBeTruthy();
  expect(next.held()).toEqual([row]);
  expect(await next.check()).toBeTruthy();
  expect(next.held()).toEqual([row]);
  const opposite = scenario(!peer, s.shared);
  expect(opposite.record.jobId).toBe(s.record.jobId);
  expect(await opposite.open().check()).toBeTruthy();
  expect(next.held()).toEqual([]);
  expect(await next.check()).toBeTruthy();
  expect(next.held()).toEqual([]);
});

it("requires the exact journal entry and retries the read without publishing", async () => {
  const s = scenario();
  const { check, close, log } = s.open();
  s.journalFor.mockResolvedValueOnce(undefined);
  expect(await check()).toBeNull();
  expect(log).toContain("two_sided_journal_entry_missing");
  expect(s.transaction).not.toHaveBeenCalled();
  await close();
  expect(await s.open().check()).toEqual(s.receipt);
  expect(s.publish).not.toHaveBeenCalled();
});

it.each([
  ["clock_bound", { clock: () => ({ evaluatedAtMs: 1 }) }],
  ["clock_bound", { clock: () => ({ clockUncertaintyMs: 1 }) }],
  ["clock_bound", { clock: () => { throw new Error("no clock"); } }],
  ["future_skew", { maxFutureSkewMs: -1 }],
  ["future_skew", { maxFutureSkewMs: NaN }],
  ["final_result", { finalResultFrom: undefined }],
  ["record_proof", null],
  ["future_skew", { maxFutureSkewMs: undefined }],
  ["final_result", { finalResultFrom: null }],
  ["final_result", { finalResultFrom: -1 }],
  ["transaction_reader", { readTransaction: undefined }],
  ["journal", { journalFor: undefined }],
  ["start_block", {}],
])("refuses startup without local %s", (part, changes) => {
  const s = scenario();
  if (part === "start_block") checkpoint = null;
  expect(() => s.open(changes)).toThrowError(expect.objectContaining({ code: "two_sided_" + part + "_missing" }));
  expect(s.transaction).not.toHaveBeenCalled();
  expect(s.read).not.toHaveBeenCalled();
});

it("reports a missing job registry before the seller decision", async () => {
  const s = scenario(), { vet } = s.open();
  const session = { job: s.record.jobId };
  // A snapshot in the question does not replace the signed recipe list of the seller's own release, which is missing here.
  // seller-decision.test.mjs checks that a host with one pins its own snapshot and decides with it.
  for (const question of [{}, { session }, { registry: { jobId: "another" } }, { session, registry: { jobId: session.job } }]) {
    await expect(vet.decide(question)).rejects.toMatchObject({ code: "two_sided_registry_missing" });
  }
  expect(s.decide).not.toHaveBeenCalled();
  expect(s.publish).not.toHaveBeenCalled();
});

it("holds when a running clock loses its bound and rechecks after it is restored", async () => {
  const s = scenario(true);
  const { check, log } = s.open();
  s.clock.clockUncertaintyMs = NaN;
  expect(await check()).toBeNull();
  expect(log).toContain("two_sided_clock_bound_missing");
  expect(s.verifyReceipt).not.toHaveBeenCalled();
  s.clock.clockUncertaintyMs = 0;
  expect(await check()).toBeTruthy();
});

it("a confirmed row at the activation height still needs a new final-result check", async () => {
  const s = scenario();
  const { check } = s.open({ finalResultFrom: 103 });
  expect(await check()).toBeNull();
  expect(s.verifyReceipt).not.toHaveBeenCalled();
  expect(s.publish).not.toHaveBeenCalled();
});
