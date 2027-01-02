import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import { canonicalize, contentHash, sha256Hex } from "../../../src/canonical/index.js";
import { demosSignedTransactionProofHash } from "../../../src/substrate/demosWriteEvidence.js";
import { buildSignedChain, makeTree } from "./evidence-state/builder.js";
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

/** The first block of the chain, one full walk, and the most one pass can walk. */
export const FIRST = 100, WALK = 255, PASS = 40 * WALK;
export const RECORD_JOBS = ["01ARZ3NDEKTSV4RRFFQ69G5FA1", "01ARZ3NDEKTSV4RRFFQ69G5FA2", "01ARZ3NDEKTSV4RRFFQ69G5FA3"];
export type Reply = Record<string, unknown>;

/** A seller host over a node that serves one really signed chain with a seller record at each of `heights`. */
export function recordChain(heights: readonly number[], length: number, decisions: Record<number, string> = {}, paired = false, changedBy?: string) {
  const writes = new Map(heights.map((height, i) => [height, recordWrite(seller, buyer, RECORD_JOBS[i], undefined, decisions[height])]));
  const peers = new Map((paired ? heights : []).map((height, i) => [height, recordWrite(buyer, seller, RECORD_JOBS[i])]));
  const all = [...writes, ...peers];
  const tree = makeTree(seller.address, all.map(([, w], i) => ({ owner: w.owner, label: "vet" + i, logicalAddress: w.logicalAddress,
    storageAddress: w.storageAddress, value: w.record, metadata: w.metadata, createdByTx: w.tx.hash, lastModifiedByTx: changedBy ?? w.tx.hash })));
  // A single validator keeps many real signatures and checks quick.
  const chain = buildSignedChain({ owner: seller.address, tree, genesisHash: pins.chainIdentity, widePoolFrom: null, validatorCount: 1, shardSize: 1,
    startHeight: FIRST, blockCount: length, transactionsFor: (_, h) => all.filter(([height]) => height === h).map(([, w]) => w.tx.hash) });
  const blockAt = (height: number) => chain.raw.blocks[height - FIRST]!;
  const point = (height: number) => ({ height, hash: blockAt(height).hash });
  const timeAt = (height: number) => JSON.parse(blockAt(height).contentBytes).timestamp * 1000;
  const cleanups: (() => Promise<void>)[] = [];
  const cleanup = async () => { for (const close of cleanups.splice(0).reverse()) await close(); };

  function scenario(tip: number) {
    const node = { tip, state: null as number | null, most: 256, pad: 0, padPerBlock: 0, down: false, txDown: false, onSegment: (() => {}) as (from: number) => void, change: (block: Reply) => block };
    const froms: number[] = [];
    const candidates = new Map(all.map(([height, w]) => {
      const block = blockAt(height);
      const proof = { proofVersion: "1", chainIdentity: pins.chainIdentity, writer: w.owner, operation: "create",
        signedTransactionHash: demosSignedTransactionProofHash(w.tx), finalityProofHash: "90".repeat(32),
        nativeRead: { observedAt: 1, programName: w.programName, valueHash: sha256Hex(canonicalize(w.record)), metadataHash: sha256Hex(canonicalize(w.metadata)) } };
      const receipt = { receiptVersion: "1", substrate: "demos", finalityProfile: "demos-bft-confirmed-native-read",
        writer: w.record.signature.signer, state: "finalized", observationDisposition: "established", logicalAddress: w.logicalAddress,
        nativeAddress: w.storageAddress, observedAt: 1, contentHash: contentHash(w.record), nonce: "3",
        transactionRef: { kind: "demos-storage-program", value: w.tx.hash },
        blockRef: { height: String(height), id: block.hash, timestamp: timeAt(height) },
        evidence: { kind: "demos-bft-write-proof-v1", value: Buffer.from(canonicalize(proof)).toString("base64url") } };
      return [w.logicalAddress, { status: "present", artifact: w.record, receipt, signedProjection: w.tx }];
    }));
    const claimed = new Map(all.map(([height, w]) => [w.tx.hash, { height, tx: w.tx }]));
    const readRpc = (_path: string, request: { params: { message: string; data: { hash: string } }[] }) => {
      if (node.txDown) throw new Error("transaction offline");
      const { message, data } = request.params[0]!, { height, tx } = claimed.get(data.hash)!;
      return { result: 200, response: message === "getTransactionStatus" ? { state: "included", blockNumber: height }
        : { ...tx, status: "confirmed", blockNumber: height } };
    };
    const clock = { now: () => timeAt(node.state ?? node.tip), maxFutureSkewMs: 0, clockUncertaintyMs: 0 };
    const proofs = [...writes.values()].map(w => sellerRecordProof({ seller: seller.claim, clock, release: { finalResultFrom: "not-active" },
      wallet: { address: seller.address, artifactJournal: { entries: async () => [[w.key, w.intent]] },
        sourceCapability: { pins, readRpc, journal: { entries: async () => w.history } } } }));
    async function journalFor(...args: unknown[]) {
      for (const proof of proofs) { const entry = await proof.journalFor(...args); if (entry) return entry; }
    }
    async function fetchImpl(url: string | URL, init: RequestInit) {
      if (node.down) throw new Error("offline");
      if (init.method === "GET") {
        const w = all.find(([, w]) => String(url).endsWith(w.storageAddress))![1];
        return Response.json({ success: true, storageAddress: w.storageAddress, data: w.record });
      }
      const { message, data } = JSON.parse(String(init.body)).params[0];
      const reply = (response: unknown, pad = 0) => new Response(JSON.stringify({ result: 200, response }) + " ".repeat(pad));
      if (message === "getStorageProof") return reply({ proofs: [tree.entries[data.storageAddresses[0]]], asOfBlock: (node.state ?? node.tip) - 1 });
      if (message === "getValidatorSet") return reply({ blockNumber: data.blockNumber, validators: chain.validatorRows }, node.pad);
      if (message !== "getBlockSegment") throw new Error(message);
      if (data.to > data.from) { froms.push(data.from); node.onSegment(data.from); }
      const to = Math.min(data.to, node.tip), count = to - data.from + 1;
      if (count > node.most) return new Response("x".repeat(1_048_577));
      return reply({ from: data.from, to, head: node.tip, headers: chain.raw.blocks.slice(data.from - FIRST, to - FIRST + 1).map(node.change as never) },
        count * node.padPerBlock);
    }
    const dir = mkdtempSync(join(tmpdir(), "seller-start-"));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
    // Like the real reader, it reads the CREATE of a peer record through the hook of the host.
    const read = async (logicalAddress: string, options?: PeerRead) => {
      const candidate = candidates.get(logicalAddress);
      if (candidate) await options?.[READ_PEER_CREATE]?.(candidate.signedProjection.hash, candidate.receipt.nativeAddress, options.signal);
      return candidate;
    };
    const publish = vi.fn();
    function open(parts = {}, listing = {}) {
      const w = world(dir, { listing, parts: { signing: chain.signing, stored: twoSidedParts.stored, createDemosSource: twoSidedParts.createDemosSource, ...parts },
        provider: { nodeSource: undefined, node: "https://offline.invalid", fetchImpl, chain: { genesisHash: pins.chainIdentity },
          recordProof: { ...proofs[0], journalFor }, anchor: { readRetained: ({ logicalAddress }: { logicalAddress: string }) => read(logicalAddress),
            verifyReceipt: async () => "valid", publish }, reader: { read, verifyReceipt: async () => "valid" } } },
      { seller: seller.claim, buyer: buyer.claim });
      let closed = false;
      const close = async () => { if (!closed) await w.close(); closed = true; };
      cleanups.push(close);
      const check = async (height: number) => {
        const { record, logicalAddress } = writes.get(height)!;
        return await w.route.directedVet.recover({ record, logicalAddress }) !== null;
      };
      const saved = () => w.db.prepare("SELECT height FROM checked_blocks WHERE genesis_hash = ?").get(pins.chainIdentity)?.height;
      const opposite = async (height: number) => w.state.provider.receiptOf(peers.get(height)!.record);
      return { ...w, check, opposite, close, saved, first: () => froms.at(0) };
    }
    // Repeats the read as the host does, and reports where each pass started and which start it left.
    async function passes(w: ReturnType<typeof open>, height: number, most = 12) {
      const seen: { from: number; saved: number; proven: boolean }[] = [];
      while (!seen.at(-1)?.proven && seen.length < most) {
        froms.length = 0;
        const proven = await w.check(height);
        seen.push({ from: froms[0]!, saved: w.saved(), proven });
      }
      return seen;
    }
    return { node, open, passes, publish, claimed, candidates, froms };
  }

  return { scenario, point, writes, cleanup };
}
