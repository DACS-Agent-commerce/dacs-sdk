import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createDemosSource } from "../../../src/substrate/evidence/demosSource.js";
import type { RawBlock } from "../../../src/substrate/evidence/history.js";
import { nodeCanonicalJson } from "../../../src/substrate/evidence/nodeJson.js";
import { provePayment } from "../../../src/substrate/evidence/payment.js";
import { catchUp } from "../../../src/substrate/evidence/start.js";
import type { SavedStart } from "../../../src/substrate/evidence/start.js";
import { stateFactsFromRaw, verifyStateEvidence } from "../../../src/substrate/evidence/state.js";
import type { RawStateProofBundle, StateFacts } from "../../../src/substrate/evidence/state.js";
import { verifyStorageEntry } from "../../../src/substrate/evidence/storageProof.js";
import { storageLimits } from "../../../src/substrate/evidence/stored.js";
import { EVIDENCE_CONTRACT_VERSION, PHASE1_PROFILE_REVISION } from "../../../src/substrate/evidence/types.js";
import type { SigningRules, TrustedStart } from "../../../src/substrate/evidence/types.js";

const CHAIN_FIXTURE_DIR = path.resolve(__dirname, "../fixtures/real-chain");
const PROOF_FIXTURE_DIR = path.resolve(__dirname, "../fixtures/real-transaction-proof");

const PAYMENT_TX_HASH = "3ef8b3fb3cbb0e97aa6b22af8a080b992bdc398fc0c3dada746dfac07bbf373d";
const PLACEHOLDER_GENESIS = "0".repeat(64);
const CHAIN = { genesisHash: PLACEHOLDER_GENESIS } as const;
const SIGNING: SigningRules = { shardSize: 4, commitLock: true, widePoolFrom: 0 };

type Editable<T> = { -readonly [K in keyof T]: T[K] };

interface SignedBlock extends Editable<RawBlock> {
  round?: number;
  signedMessage?: string;
  signatures: Record<string, string>;
}

interface ValidatorRow {
  identity: string;
  stake: string;
  status: string;
  validAt: number;
}

interface StorageWriteFixture {
  writer: string;
  programName: string;
  value: unknown;
  asOfBlock: number;
  entry: {
    storageAddress: string;
    record: {
      owner: string;
      dataHash: string;
      createdByTx: string;
      [key: string]: unknown;
    } | null;
    siblings: string[];
    [key: string]: unknown;
  };
}

interface ProofEnvelope {
  result: number;
  response: {
    hash: string;
    blockNumber: number;
    leafIndex: number;
    treeSize: number;
    leaf: string;
    auditPath: string[];
    committedIn: number;
    [key: string]: unknown;
  };
  extra: string;
  require_reply: boolean;
}

const paymentBlocks = JSON.parse(
  readFileSync(path.join(CHAIN_FIXTURE_DIR, "payment-blocks.json"), "utf8"),
) as SignedBlock[];
const signerSet = JSON.parse(
  readFileSync(path.join(CHAIN_FIXTURE_DIR, "signer-set.json"), "utf8"),
) as ValidatorRow[];
const storageBlocks = JSON.parse(
  readFileSync(path.join(CHAIN_FIXTURE_DIR, "storage-blocks.json"), "utf8"),
) as SignedBlock[];
const storageWrites = JSON.parse(
  readFileSync(path.join(CHAIN_FIXTURE_DIR, "storage-writes.json"), "utf8"),
) as StorageWriteFixture[];
const proofBytes = new Uint8Array(readFileSync(path.join(PROOF_FIXTURE_DIR, "node-1.json")));

const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const flipLastHex = (hex: string): string => hex.slice(0, -1) + (hex.slice(-1) === "0" ? "1" : "0");
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function blockAt(blocks: readonly SignedBlock[], height: number): SignedBlock {
  const found = blocks.find((block) => block.number === height);
  if (!found) throw new Error(`Missing block ${height}`);
  return found;
}

function editBlockContent(block: SignedBlock, edit: (content: Record<string, unknown>) => void): void {
  const content = JSON.parse(block.contentBytes) as Record<string, unknown>;
  edit(content);
  block.contentBytes = JSON.stringify(content);
}

function rehashBlockContent(block: SignedBlock, edit: (content: Record<string, unknown>) => void): void {
  editBlockContent(block, edit);
  block.hash = sha256Hex(block.contentBytes);
}

function replaceBlock(
  blocks: readonly SignedBlock[],
  height: number,
  edit: (block: SignedBlock) => void,
): SignedBlock[] {
  const next = clone([...blocks]);
  edit(blockAt(next, height));
  return next;
}

function envelope(response: unknown): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({ result: 200, response, extra: "", require_reply: false }),
  );
}

function createReplaySource(options: {
  blocks: readonly SignedBlock[];
  validators?: readonly ValidatorRow[];
  proof?: () => Uint8Array;
}) {
  const baseHeight = options.blocks[0]!.number;
  const tipHeight = options.blocks[options.blocks.length - 1]!.number;
  const validators = options.validators ?? signerSet;
  return createDemosSource({
    node: "http://node.invalid",
    limits: storageLimits(60_000),
    fetchImpl: async (_url, init) => {
      const call = JSON.parse(String(init?.body)).params[0] as {
        message: string;
        data?: { from?: number; to?: number; blockNumber?: number };
      };
      let body: Uint8Array;
      if (call.message === "getTransactionProof") {
        body = options.proof ? options.proof() : proofBytes;
      } else if (call.message === "getBlockSegment") {
        const from = call.data!.from!;
        const to = Math.min(call.data!.to!, tipHeight);
        const startIndex = from - baseHeight;
        const headers = options.blocks.slice(startIndex, to - baseHeight + 1);
        body = envelope({
          from,
          to: from + headers.length - 1,
          head: tipHeight,
          headers,
        });
      } else if (call.message === "getValidatorSet") {
        body = envelope({
          blockNumber: call.data!.blockNumber!,
          validators,
        });
      } else {
        throw new Error(`Unexpected RPC message: ${call.message}`);
      }
      return new Response(body as BodyInit, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
}

function makeReader(source: ReturnType<typeof createDemosSource>) {
  return async (from: number, count: number) => {
    const blocksReading = await source.fetch({ ask: "blocks", from, count });
    if (!blocksReading.complete) throw new Error(blocksReading.decision.reason);
    const validatorsReading = await source.fetch({ ask: "validators", height: from + 1 });
    if (!validatorsReading.complete) throw new Error(validatorsReading.decision.reason);
    const decode = (bytes: Uint8Array) =>
      JSON.parse(new TextDecoder().decode(bytes)).response;
    const blocksResponse = decode(blocksReading.replies[0]!.bytes) as { headers: SignedBlock[] };
    const validatorsResponse = decode(validatorsReading.replies[0]!.bytes) as { validators: ValidatorRow[] };
    return {
      blocks: blocksResponse.headers,
      validatorLists: [validatorsResponse.validators],
      reachedTip: blocksReading.reachedTip,
    };
  };
}

function trustAt(blocks: readonly SignedBlock[], height: number, hash?: string): TrustedStart {
  return {
    chain: CHAIN,
    signing: SIGNING,
    checkpoint: { height, hash: hash ?? blockAt(blocks, height).hash },
  };
}

function mutateProof(edit: (response: ProofEnvelope["response"]) => void): () => Uint8Array {
  return () => {
    const decoded = JSON.parse(new TextDecoder().decode(proofBytes)) as ProofEnvelope;
    edit(decoded.response);
    return new TextEncoder().encode(JSON.stringify(decoded));
  };
}

async function runPaymentCheck(options: {
  blocks?: readonly SignedBlock[];
  validators?: readonly ValidatorRow[];
  proof?: () => Uint8Array;
  start?: TrustedStart;
  blockNumber?: number;
  txHash?: string;
} = {}) {
  const source = createReplaySource({
    blocks: options.blocks ?? paymentBlocks,
    ...(options.validators ? { validators: options.validators } : {}),
    ...(options.proof ? { proof: options.proof } : {}),
  });
  return provePayment({
    read: makeReader(source),
    start: options.start ?? trustAt(paymentBlocks, 510),
    txHash: options.txHash ?? PAYMENT_TX_HASH,
    blockNumber: options.blockNumber ?? 519,
    result: { source },
  });
}

function buildStorageEvaluation(
  write: StorageWriteFixture,
  baseFacts: StateFacts,
  overrides: { valueBytes?: Uint8Array; expectedOwner?: string } = {},
) {
  const block5799 = blockAt(storageBlocks, 5799);
  const block5806 = blockAt(storageBlocks, 5806);
  const block5806TimeMs = (JSON.parse(block5806.contentBytes) as { timestamp: number }).timestamp * 1000;
  const evaluatedAtMs = block5806TimeMs + 20_000;
  const logicalAddress = decodeURIComponent(write.programName);
  const valueBytes = overrides.valueBytes ?? new TextEncoder().encode(nodeCanonicalJson(write.value));
  const version = {
    contractVersion: EVIDENCE_CONTRACT_VERSION,
    profileRevision: PHASE1_PROFILE_REVISION,
  };
  return {
    expect: {
      ...version,
      mode: "ordinary-read" as const,
      chain: CHAIN,
      purpose: "verify stored write",
      expectedOwner: overrides.expectedOwner ?? write.writer,
      kind: "storage-write" as const,
      nativeAddress: write.entry.storageAddress,
      logicalAddress,
      expectedProgramName: write.programName,
      selectedKeys: [write.entry.storageAddress],
      requirePublicVisibility: true,
      requireInlineValue: true,
    },
    limits: storageLimits(60_000),
    clock: {
      evaluatedAtMs,
      clockUncertaintyMs: 1_000,
      floorHeight: block5799.number,
      floorHash: block5799.hash,
    },
    packet: {
      ...version,
      mode: "ordinary-read" as const,
      byteLength: 200_000,
      receivedAtMs: evaluatedAtMs,
      point: { ...baseFacts.point, chain: CHAIN },
      validators: baseFacts.validators,
      value: baseFacts.value.status === "present"
        ? {
            status: "present" as const,
            cells: [{ ...baseFacts.value.cells[0]!, valueBytes, visibility: "public" as const }],
          }
        : { ...baseFacts.value, proofs: baseFacts.value.proofs.map((proof) => ({ ...proof, logicalAddress })) },
    },
  };
}

describe("real chain fixture replay", () => {
  it("lists payment 3ef8b3... in block 519 from start block 510 and from 518", async () => {
    const expectedBlock = { height: 519, hash: blockAt(paymentBlocks, 519).hash };

    const from510 = await runPaymentCheck({ start: trustAt(paymentBlocks, 510) });
    expect(from510).toEqual({ state: "listed", txHash: PAYMENT_TX_HASH, block: expectedBlock });

    const from518 = await runPaymentCheck({ start: trustAt(paymentBlocks, 518) });
    expect(from518).toEqual({ state: "listed", txHash: PAYMENT_TX_HASH, block: expectedBlock });
  });

  it("refuses mutated proofs, blocks, validator sets, starts, and payment claims", async () => {
    const cases: ReadonlyArray<{
      name: string;
      options: Parameters<typeof runPaymentCheck>[0];
      expected: { state: string; verdict?: string; reason?: string };
    }> = [
      {
        name: "proof leaf status changed",
        options: { proof: mutateProof((r) => { r.leaf = r.leaf.replace("confirmed", "failed"); }) },
        expected: { state: "not-checked", verdict: "unknown", reason: "proof-unverified" },
      },
      {
        name: "proof treeSize changed",
        options: { proof: mutateProof((r) => { r.treeSize = 2; }) },
        expected: { state: "not-checked", verdict: "unknown", reason: "proof-unverified" },
      },
      {
        name: "proof committedIn changed",
        options: { proof: mutateProof((r) => { r.committedIn = 521; }) },
        expected: { state: "not-checked", verdict: "unknown", reason: "proof-unverified" },
      },
      {
        name: "payment removed from block 519 and rehashed",
        options: {
          blocks: replaceBlock(paymentBlocks, 519, (block) => {
            rehashBlockContent(block, (content) => { content.ordered_transactions = []; });
          }),
        },
        expected: { state: "not-checked", verdict: "invalid", reason: "ancestry-broken" },
      },
      {
        name: "block 520 parent_results_root changed and rehashed",
        options: {
          blocks: replaceBlock(paymentBlocks, 520, (block) => {
            rehashBlockContent(block, (content) => {
              content.parent_results_root = flipLastHex(String(content.parent_results_root));
            });
          }),
        },
        expected: { state: "not-checked", verdict: "invalid", reason: "evidence-contradictory" },
      },
      {
        name: "block 520 with only two signatures",
        options: {
          blocks: replaceBlock(paymentBlocks, 520, (block) => {
            block.signatures = Object.fromEntries(Object.entries(block.signatures).slice(0, 2));
          }),
        },
        expected: { state: "not-checked", verdict: "unknown", reason: "proof-unverified" },
      },
      {
        name: "block 515 without signatures",
        options: {
          blocks: replaceBlock(paymentBlocks, 515, (block) => {
            block.signatures = {};
          }),
        },
        expected: { state: "not-checked", verdict: "unknown", reason: "proof-unverified" },
      },
      {
        name: "one validator replaced",
        options: {
          validators: signerSet.map((row, index) =>
            index === 0 ? { ...row, identity: flipLastHex(row.identity) } : row,
          ),
        },
        expected: { state: "not-checked", verdict: "unknown", reason: "validator-list-changed" },
      },
      {
        name: "wrong start hash",
        options: { start: trustAt(paymentBlocks, 510, flipLastHex(blockAt(paymentBlocks, 510).hash)) },
        expected: { state: "not-checked", verdict: "invalid", reason: "ancestry-broken" },
      },
      {
        name: "payment claimed in block 518",
        options: { blockNumber: 518 },
        expected: { state: "not-listed" },
      },
      {
        name: "payment claimed in block 520",
        options: { blockNumber: 520 },
        expected: { state: "not-listed" },
      },
      {
        name: "another payment hash",
        options: { txHash: flipLastHex(PAYMENT_TX_HASH) },
        expected: { state: "not-listed" },
      },
    ];

    for (const testCase of cases) {
      const result = await runPaymentCheck(testCase.options);
      expect(result.state, testCase.name).not.toBe("listed");
      expect(result, testCase.name).toEqual(testCase.expected);
    }
  });

  it("verifies both real storage writes as present and refuses mutated proofs, blocks, bytes, and owner", async () => {
    expect(storageWrites).toHaveLength(2);
    const trust = trustAt(storageBlocks, 5799);
    const block5806 = blockAt(storageBlocks, 5806);
    const storageRoot5806 = (
      JSON.parse(block5806.contentBytes) as {
        native_tables_hashes: { native_storage_programs: string };
      }
    ).native_tables_hashes.native_storage_programs;

    for (const write of storageWrites) {
      const logicalAddress = decodeURIComponent(write.programName);
      const entryResult = verifyStorageEntry(write.entry, {
        storageRoot: storageRoot5806,
        expectedAddress: write.entry.storageAddress,
      });
      expect(entryResult.status, logicalAddress).toBe("present");

      const baseRaw: RawStateProofBundle = {
        blocks: storageBlocks,
        validatorLists: [signerSet],
        entries: [write.entry],
        asOfBlock: write.asOfBlock,
      };
      const baseFacts = stateFactsFromRaw(baseRaw, SIGNING);
      expect("verdict" in baseFacts, logicalAddress).toBe(false);
      const facts = baseFacts as StateFacts;

      const accepted = await verifyStateEvidence(
        buildStorageEvaluation(write, facts),
        baseRaw,
        trust,
      );
      expect(accepted.verdict, logicalAddress).toBe("present");
      expect(accepted.visibility, logicalAddress).toBe("public");

      const mutateRaw = (edit: (bundle: RawStateProofBundle) => void): RawStateProofBundle => {
        const copy = clone(baseRaw);
        edit(copy);
        return copy;
      };

      const refusedCases: ReadonlyArray<{
        name: string;
        raw: RawStateProofBundle;
        overrides?: { valueBytes?: Uint8Array; expectedOwner?: string };
        expected: { verdict: string; reason: string };
      }> = [
        {
          name: "changed owner in record",
          raw: mutateRaw((bundle) => {
            const entry = (bundle.entries as StorageWriteFixture["entry"][])[0]!;
            entry.record!.owner = flipLastHex(entry.record!.owner);
          }),
          expected: { verdict: "invalid", reason: "evidence-contradictory" },
        },
        {
          name: "changed dataHash in record",
          raw: mutateRaw((bundle) => {
            const entry = (bundle.entries as StorageWriteFixture["entry"][])[0]!;
            entry.record!.dataHash = flipLastHex(entry.record!.dataHash);
          }),
          expected: { verdict: "invalid", reason: "evidence-contradictory" },
        },
        {
          name: "changed createdByTx in record",
          raw: mutateRaw((bundle) => {
            const entry = (bundle.entries as StorageWriteFixture["entry"][])[0]!;
            entry.record!.createdByTx = PAYMENT_TX_HASH;
          }),
          expected: { verdict: "invalid", reason: "evidence-contradictory" },
        },
        {
          name: "changed one sibling",
          raw: mutateRaw((bundle) => {
            const entry = (bundle.entries as StorageWriteFixture["entry"][])[0]!;
            entry.siblings[0] = flipLastHex(entry.siblings[0]!);
          }),
          expected: { verdict: "invalid", reason: "evidence-contradictory" },
        },
        {
          name: "claimed absence",
          raw: mutateRaw((bundle) => {
            const entry = (bundle.entries as StorageWriteFixture["entry"][])[0]!;
            entry.record = null;
          }),
          expected: { verdict: "invalid", reason: "evidence-contradictory" },
        },
        {
          name: "changed storage root of block 5806",
          raw: mutateRaw((bundle) => {
            const anchor = (bundle.blocks as SignedBlock[])[bundle.blocks.length - 1]!;
            rehashBlockContent(anchor, (content) => {
              const tables = content.native_tables_hashes as Record<string, string>;
              tables.native_storage_programs = "11".repeat(32);
            });
          }),
          expected: { verdict: "invalid", reason: "evidence-contradictory" },
        },
        {
          name: "block 5806 without signatures",
          raw: mutateRaw((bundle) => {
            const anchor = (bundle.blocks as SignedBlock[])[bundle.blocks.length - 1]!;
            anchor.signatures = {};
          }),
          expected: { verdict: "unknown", reason: "proof-unverified" },
        },
        {
          name: "other value bytes",
          raw: baseRaw,
          overrides: { valueBytes: new TextEncoder().encode("{}") },
          expected: { verdict: "unknown", reason: "evidence-unavailable" },
        },
        {
          name: "another expected owner",
          raw: baseRaw,
          overrides: { expectedOwner: `0x${"11".repeat(32)}` },
          expected: { verdict: "invalid", reason: "evidence-contradictory" },
        },
      ];

      for (const refused of refusedCases) {
        const decision = await verifyStateEvidence(
          buildStorageEvaluation(write, facts, refused.overrides),
          refused.raw,
          trust,
        );
        expect(decision.verdict, `${logicalAddress}: ${refused.name}`).toBe(refused.expected.verdict);
        expect("reason" in decision ? decision.reason : undefined, `${logicalAddress}: ${refused.name}`).toBe(refused.expected.reason);
      }
    }
  });

  it("catches up from block 5799 to block 5806", async () => {
    const source = createReplaySource({ blocks: storageBlocks });
    const saved: SavedStart[] = [];
    const result = await catchUp({
      read: makeReader(source),
      start: trustAt(storageBlocks, 5799),
      save: async (state) => {
        saved.push(state);
      },
    });

    expect(result.reachedTip).toBe(true);
    expect(result.stopped).toBeUndefined();
    expect(result.checkpoint).toEqual({
      height: 5806,
      hash: blockAt(storageBlocks, 5806).hash,
    });
    expect(saved.length).toBeGreaterThan(0);
    expect(saved[saved.length - 1]!.height).toBe(5806);
    expect(saved[saved.length - 1]!.hash).toBe(blockAt(storageBlocks, 5806).hash);
  });
});
