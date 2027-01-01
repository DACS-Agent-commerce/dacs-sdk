import { PHASE1_POLICY } from "../../src/ingress/v1/profile/policy.js";
import { isBuiltin } from "node:module";
import { resolve } from "node:path";
import { createContext, runInContext } from "node:vm";
import { build } from "vite";
import { afterEach, describe, expect, it, vi } from "vitest";

import { demosSignedTransactionProofHash } from "../../src/substrate/demosWriteEvidence.js";
import {
  EVIDENCE_HARD_LIMITS,
  STATE_COMMIT_OFFSET_BLOCKS,
} from "../../src/substrate/evidence/types.js";
import type { TrustedStart } from "../../src/substrate/evidence/types.js";
import { accountIdentityExpect } from "../../src/substrate/evidence/contract.js";
import {
  EvidenceStop,
  checkHistorySignatures,
  quorumOf,
  readHistory,
} from "../../src/substrate/evidence/history.js";
import {
  checkedBlocks,
  measureAndCheckWriteCapacity,
  stateFactsFromRaw,
  verifyStateEvidence,
} from "../../src/substrate/evidence/state.js";
import { catchUp, startFor } from "../../src/substrate/evidence/start.js";
import type { KnownBlock } from "../../src/substrate/evidence/start.js";
import {
  FIXTURE_BASE_HEIGHT,
  FIXTURE_PROFILE_REVISION,
  FIXTURE_TX_A,
  FIXTURE_TX_B,
  buildSignedChain,
  makeValidators,
  precommitMessage,
  sha256Hex,
  signBlockMessage,
  validatorRowOf,
  fixtureJcs,
} from "./fixtures/evidence-state/builder.js";
import type { FixtureBlock } from "./fixtures/evidence-state/builder.js";
import { EVIDENCE_STATE_CASES } from "./fixtures/evidence-state/cases.js";
import type { BuiltCase, CaseExpected } from "./fixtures/evidence-state/cases.js";
import { loadStoredVector } from "./fixtures/evidence-state/vectorCases.js";

const mockConfig = vi.hoisted(() => ({
  profileRevision: "fixture-profile-v1" as string | null,
  releaseBlocks: [] as Array<{ genesisHash: string; height: number; hash: string }>,
}));

vi.mock("../../src/substrate/evidence/types.js", async (original) => ({
  ...await original<typeof import("../../src/substrate/evidence/types.js")>(),
  get PHASE1_PROFILE_REVISION() { return mockConfig.profileRevision; },
}));

vi.mock("../../src/substrate/evidence/releaseBlocks.js", () => ({
  get RELEASE_BLOCKS() { return mockConfig.releaseBlocks; },
}));

async function runWalk(
  blocks: readonly unknown[],
  validatorLists: readonly unknown[],
  signing: { readonly shardSize: number; readonly commitLock: boolean },
): Promise<{ verdict: "accepted" } | { verdict: "unknown" | "invalid" | "unsupported"; reason: string }> {
  try {
    const history = readHistory(blocks, validatorLists);
    await checkHistorySignatures(history, signing);
    return { verdict: "accepted" };
  } catch (error) {
    if (error instanceof EvidenceStop) {
      return { verdict: error.verdict, reason: error.reason };
    }
    throw error;
  }
}

function makeMonotonicStore(initial: KnownBlock) {
  let saved: KnownBlock = { height: initial.height, hash: initial.hash };
  return {
    get current() { return saved; },
    saveChecked(candidate: KnownBlock): "saved" | "refused" {
      if (candidate.height < saved.height) return "refused";
      saved = { height: candidate.height, hash: candidate.hash };
      return "saved";
    },
    ingestExternal(source: "seller-document" | "directory-answer" | "node-reply", candidate: KnownBlock): "ignored" {
      void source;
      void candidate;
      return "ignored";
    },
  };
}

function buildCatchUpSegments(walkLength: number, totalWalks: number, startHeight = FIXTURE_BASE_HEIGHT) {
  const validators = makeValidators(4);
  const rows = validators.map(validatorRowOf);
  const listHash = sha256Hex(fixtureJcs(rows));
  const signing = { shardSize: 4, commitLock: true };
  const genesisContent = JSON.stringify({
    number: startHeight,
    previousHash: sha256Hex("prev-99"),
    timestamp: 1_767_225_600 + startHeight * 10,
    native_tables_hashes: { native_storage_programs: sha256Hex(`root-${startHeight}`) },
    peerlist: validators.map((v) => v.identity),
    validator_set_hash: listHash,
    ordered_transactions: [],
  });
  const startHash = sha256Hex(genesisContent);
  const segments = new Map<number, { blocks: FixtureBlock[]; validatorLists: unknown[]; reachedTip: boolean }>();

  let curHeight = startHeight;
  let curHash = startHash;
  let curFirstContent = genesisContent;
  for (let w = 0; w < totalWalks; w += 1) {
    const blocks: FixtureBlock[] = [
      { number: curHeight, hash: curHash, contentBytes: curFirstContent, round: null, signedMessage: null, signatures: {} },
    ];
    let prevHash = curHash;
    for (let i = 1; i < walkLength; i += 1) {
      const height = curHeight + i;
      const content = JSON.stringify({
        number: height,
        previousHash: prevHash,
        timestamp: 1_767_225_600 + height * 10,
        native_tables_hashes: { native_storage_programs: sha256Hex(`root-${height}`) },
        peerlist: validators.map((v) => v.identity),
        validator_set_hash: listHash,
        ordered_transactions: [],
      });
      const hash = sha256Hex(content);
      const round = 1;
      const signedMessage = precommitMessage(height, round, hash, signing.commitLock);
      const signatures: Record<string, string> = {};
      for (const v of validators) signatures[v.identity] = signBlockMessage(v, signedMessage);
      blocks.push({ number: height, hash, contentBytes: content, round, signedMessage, signatures });
      prevHash = hash;
    }
    const last = blocks[blocks.length - 1]!;
    segments.set(curHeight, { blocks, validatorLists: [rows], reachedTip: w === totalWalks - 1 });
    curHeight = last.number;
    curHash = last.hash;
    curFirstContent = last.contentBytes;
  }

  return {
    start: {
      chain: { genesisHash: sha256Hex("chain-catch-up") },
      checkpoint: { height: startHeight, hash: startHash },
      signing,
    } satisfies TrustedStart,
    segments,
    lastHeight: curHeight,
  };
}

afterEach(() => {
  mockConfig.profileRevision = FIXTURE_PROFILE_REVISION;
  mockConfig.releaseBlocks = [];
  vi.unstubAllGlobals();
});

describe("evidence state verification", () => {
  it("builds the evidence entry for a browser and runs without Node", async () => {
    const entryPath = resolve(import.meta.dirname, "../../src/substrate/evidence/index.ts");
    const output = await build({
      logLevel: "silent",
      build: {
        write: false,
        minify: false,
        lib: {
          entry: entryPath,
          name: "DacsEvidence",
          formats: ["iife"],
          fileName: () => "evidence.js",
        },
        rollupOptions: {
          external: [],
        },
      },
      plugins: [
        {
          name: "inject-test-profile-revision",
          transform(code, id) {
            if (id.replace(/\\/g, "/").endsWith("/src/substrate/evidence/types.ts")) {
              const next = code.replace(
                /export \{ PHASE1_PROFILE_REVISION \} from "[^"]+policy\.js";/,
                `export const PHASE1_PROFILE_REVISION = ${JSON.stringify(FIXTURE_PROFILE_REVISION)};`,
              );
              if (next === code) throw new Error("Failed to inject test profile revision into types.ts");
              return { code: next, map: null };
            }
            return null;
          },
        },
        {
          name: "forbid-node-builtins",
          resolveId(id) {
            if (isBuiltin(id)) throw new Error(`Node builtin imported in browser bundle: ${id}`);
            return null;
          },
        },
      ],
    });
    const bundle = Array.isArray(output) ? output[0]! : output;
    if (!("output" in bundle)) throw new Error("Unexpected vite build output");
    const chunk = bundle.output.find((item) => item.type === "chunk");
    if (!chunk || chunk.type !== "chunk") throw new Error("No bundle chunk produced");

    const context = createContext({
      TextEncoder,
      TextDecoder,
      URL,
      crypto: globalThis.crypto,
    });
    runInContext(chunk.code, context);
    const lib = context.DacsEvidence as {
      verifyStorageEntry: (entry: unknown, options: unknown) => { status: string };
      verifyStateEvidence: (input: unknown, raw: unknown, trust: unknown) => Promise<{ verdict: string }>;
    } & Pick<typeof import("../../src/substrate/evidence/index.js"),
      "MAX_WRITE_PROOF_AGE_MS" | "expectedOwnWrite" | "expectedPeerWrite" | "provenOtherRecord" | "whatWriteDid">;
    const inVm = <T>(value: T): T => runInContext(`JSON.parse(${JSON.stringify(JSON.stringify(value))})`, context) as T;

    expect(chunk.code).not.toMatch(/\bBuffer\.from\b|\bBuffer\.alloc\b|\bBuffer\.concat\b|\bBuffer\.byteLength\b/);
    expect(lib.MAX_WRITE_PROOF_AGE_MS).toBe(1_800_000);

    const vec = loadStoredVector("membership-sibling");
    const storedRoot = (JSON.parse(vec.anchor.contentBytes) as { native_tables_hashes: { native_storage_programs: string } })
      .native_tables_hashes.native_storage_programs;
    const rawVectorFile = await import("../../packages/dacs-seller/test/vectors/revocation-proof-node.json", {
      with: { type: "json" },
    });
    const entry = rawVectorFile.default.vectors["membership-sibling"].reply.proofs[0]!;
    const okRes = lib.verifyStorageEntry(inVm(entry), inVm({ storageRoot: storedRoot, expectedAddress: entry.storageAddress }));
    expect(okRes.status).toBe("present");

    const badEntry = {
      ...entry,
      siblings: entry.siblings.map((s: string, idx: number) => (idx === 0 ? `${s[0] === "0" ? "1" : "0"}${s.slice(1)}` : s)),
    };
    const badRes = lib.verifyStorageEntry(inVm(badEntry), inVm({ storageRoot: storedRoot, expectedAddress: entry.storageAddress }));
    expect(badRes.status).toBe("invalid");

    const chain = buildSignedChain();
    const didOwner = `did:demos:agent:${chain.owner.slice(2)}`;
    const stateInput = structuredClone(chain.input);
    (stateInput.expect as { expectedOwner: string }).expectedOwner = didOwner;
    // Rebuild inside the VM context so objects and Uint8Array belong to that realm.
    const inputInVm = (input: typeof chain.input): typeof chain.input => {
      const built = inVm(input);
      if (built.packet.value.status === "present" && input.packet.value.status === "present") {
        context.__valueBytes = [...input.packet.value.cells[0]!.valueBytes!];
        (built.packet.value.cells[0] as { valueBytes?: Uint8Array }).valueBytes = runInContext("new Uint8Array(__valueBytes)", context) as Uint8Array;
      }
      return built;
    };
    const vmInput = inputInVm(stateInput);
    const stateResult = await lib.verifyStateEvidence(vmInput, inVm(chain.raw), inVm(chain.trust));
    expect(stateResult).toMatchObject({ verdict: "present" });

    const badRaw = structuredClone(chain.raw);
    const middleSigs = badRaw.blocks[1]!.signatures as Record<string, string>;
    for (const key of Object.keys(middleSigs)) {
      const sig = middleSigs[key]!;
      middleSigs[key] = `${sig[0] === "0" ? "1" : "0"}${sig.slice(1)}`;
    }
    const badStateResult = await lib.verifyStateEvidence(vmInput, inVm(badRaw), inVm(chain.trust));
    expect(badStateResult).toMatchObject({ verdict: "invalid", reason: "evidence-contradictory" });

    // What one write did, from the same bundle: the stored record names FIXTURE_TX_A.
    const item = chain.tree.items[0]!;
    const height = FIXTURE_BASE_HEIGHT + 2;
    const evidenceWith = (transaction: string) => {
      const listing = buildSignedChain({
        validators: chain.validators,
        owner: chain.owner,
        tree: chain.tree,
        transactionsFor: (_index, at) => (at === height ? [transaction] : []),
      });
      return { input: inputInVm(listing.input), raw: inVm(listing.raw), trust: inVm(listing.trust) };
    };
    const row = {
      hash: FIXTURE_TX_A,
      status: "confirmed",
      blockNumber: height,
      content: { type: "storageProgram", from: chain.owner, to: item.storageAddress, amount: 0, nonce: 7, timestamp: 1 },
    };
    const terms = inVm({ chain: chain.trust.chain, kind: "vet-receipt" as const });
    const answers = inVm({
      status: { state: "included", blockNumber: height }, row, finalResultFrom: "not-active" as const,
    });
    const own = lib.expectedOwnWrite(inVm({
      writeId: "write-1", generation: 1, kind: "immutable", operation: "create", stage: "broadcast-intent",
      logicalName: item.logicalAddress, programName: item.record.programName, owner: chain.owner,
      nativeAddress: item.storageAddress, valueHash: item.record.dataHash, nonce: 7, txRef: FIXTURE_TX_A,
      signedTransactionHash: demosSignedTransactionProofHash(row), updatedAt: 1,
    }), terms)!;
    const { cells } = vmInput.packet.value as Extract<typeof vmInput.packet.value, { status: "present" }>;
    const peer = lib.expectedPeerWrite(
      inVm({ writer: chain.owner, logicalAddress: item.logicalAddress, record: item.value }), cells[0]!, inVm(row), terms,
    )!;
    for (const write of [own, peer]) {
      expect(await lib.whatWriteDid(write, answers, evidenceWith(FIXTURE_TX_A))).toMatchObject({ did: "stored", block: height });
      expect(await lib.provenOtherRecord(write, evidenceWith(FIXTURE_TX_A))).toBe(false);
    }
    const lost = { ...own, transactionHash: FIXTURE_TX_B, contentHash: sha256Hex("other content") };
    expect(await lib.provenOtherRecord(lost, evidenceWith(FIXTURE_TX_B))).toBe(true);
  });

  it("refuses every question when the profile revision is null and refuses account-identity reads", async () => {
    const chain = buildSignedChain();
    const sourceTypes = await vi.importActual<typeof import("../../src/substrate/evidence/types.js")>(
      "../../src/substrate/evidence/types.js",
    );
    expect(sourceTypes.PHASE1_PROFILE_REVISION).toBe(PHASE1_POLICY.active.revision);
    mockConfig.profileRevision = null;
    const refused = await verifyStateEvidence(chain.input, chain.raw, chain.trust);
    expect(refused).toMatchObject({ verdict: "unsupported", reason: "unsupported-profile" });

    mockConfig.profileRevision = FIXTURE_PROFILE_REVISION;
    const accountExpect = {
      ...accountIdentityExpect({
        account: chain.owner,
        chain: { genesisHash: chain.genesisHash, chainId: chain.chainId },
        purpose: "read account identity",
      }),
      profileRevision: FIXTURE_PROFILE_REVISION,
    };
    const accountPacket = structuredClone(chain.input.packet);
    if (accountPacket.value.status === "present") {
      const cells = accountPacket.value.cells as unknown as Array<Record<string, unknown>>;
      cells[0] = {
        ...accountPacket.value.cells[0]!,
        key: chain.owner,
        nativeAddress: chain.owner,
        programName: "",
      };
    }
    const accountDecision = await verifyStateEvidence(
      { ...chain.input, expect: accountExpect, packet: accountPacket },
      chain.raw,
      chain.trust,
    );
    expect(accountDecision).toMatchObject({ verdict: "unsupported", reason: "unsupported-capability" });
  });

  it.each(EVIDENCE_STATE_CASES.filter((row) => row.name !== "catch-up-purchase-max-40-walks").map((row) => [row.name, row] as const))(
    "case %s",
    async (_name, row) => {
      expect(row.expected).not.toBeNull();
      const expected: CaseExpected = row.expected!;
      const built: BuiltCase = row.build();

      switch (built.kind) {
        case "vector": {
          const { anchorParent, anchor, validators, shardSize, commitLock } = built.data;
          const result = await runWalk([anchorParent, anchor], [validators], { shardSize, commitLock });
          expect(result).toEqual(expected);
          return;
        }
        case "recorded": {
          const result = await runWalk(built.blocks, built.validatorLists, { shardSize: 4, commitLock: true });
          expect(result).toEqual(expected);
          return;
        }
        case "walk": {
          const signing = built.mutatedSigning ?? built.baseline.signing;
          const result = await runWalk(built.mutatedBlocks, built.mutatedValidatorLists, signing);
          expect(result).toEqual(expected);

          if (row.name === "content-bytes-two-tx-hashes") {
            const history = readHistory(built.mutatedBlocks, built.mutatedValidatorLists);
            expect(history.blocks[3]!.transactions).toEqual(built.extraChecks!.expectedTransactions);
          } else if (row.name === "content-bytes-no-tx-list" || row.name === "content-bytes-non-hash-tx") {
            const history = readHistory(built.mutatedBlocks, built.mutatedValidatorLists);
            expect(history.blocks[3]!.transactions).toBeNull();
          } else if (row.name === "content-bytes-ignores-outer-fields") {
            const history = readHistory(built.mutatedBlocks, built.mutatedValidatorLists);
            const parsed = JSON.parse(built.baseline.blocks[3]!.contentBytes) as { timestamp: number; previousHash: string };
            expect(history.blocks[3]!.timestamp).toBe(parsed.timestamp);
            expect(history.blocks[3]!.previousHash).toBe(parsed.previousHash);
          }
          return;
        }
        case "state": {
          const { input, raw, trust } = built.mutated;
          if ("verdict" in expected && expected.verdict === "accepted") {
            const result = await checkedBlocks(raw, trust);
            expect(Array.isArray(result)).toBe(true);
            if (Array.isArray(result) && row.name === "second-walk-from-first-last-block") {
              const firstWalk = await checkedBlocks(
                { blocks: built.baseline.raw.blocks.slice(0, 6), validatorLists: built.baseline.raw.validatorLists },
                built.baseline.trust,
              );
              expect(Array.isArray(firstWalk)).toBe(true);
              if (Array.isArray(firstWalk)) {
                const last = firstWalk[firstWalk.length - 1]!;
                expect(last.number).toBe(trust.checkpoint!.height);
                expect(last.hash).toBe(trust.checkpoint!.hash);
              }
            }
            return;
          }
          const decision = await verifyStateEvidence(input, raw, trust);
          if ("verdict" in expected && (expected.verdict === "present" || expected.verdict === "absent")) {
            expect(decision.verdict).toBe(expected.verdict);
            expect(decision.effects).toEqual(expected.effects);
            if (row.name === "metadata-hash-null" || row.name === "metadata-hash-object") {
              const facts = stateFactsFromRaw(raw, trust.signing);
              expect("value" in facts).toBe(true);
              if ("value" in facts && facts.value.status === "present") {
                if (row.name === "metadata-hash-null") {
                  expect("metadataHash" in facts.value.cells[0]!).toBe(false);
                } else {
                  expect(facts.value.cells[0]!.metadataHash).toBeDefined();
                }
              }
            }
          } else if ("verdict" in expected && "reason" in expected) {
            expect(decision.verdict).toBe(expected.verdict);
            expect("reason" in decision ? decision.reason : undefined).toBe(expected.reason);
          } else {
            throw new Error(`Unexpected expected shape for state case ${row.name}`);
          }
          return;
        }
        case "machine": {
          const { input, raw, trust } = built.baseline;
          if (built.fault === "subtle-missing") {
            vi.stubGlobal("crypto", {});
          } else {
            vi.stubGlobal("crypto", {
              subtle: {
                importKey: () => Promise.reject(Object.assign(new Error("not supported"), { name: "NotSupportedError" })),
                verify: () => Promise.resolve(false),
              },
            });
          }
          const decision = await verifyStateEvidence(input, raw, trust);
          expect(decision).toMatchObject(expected);
          return;
        }
        case "write-capacity": {
          const decision = measureAndCheckWriteCapacity(built.tx, built.maxEncodedWriteBytes);
          expect(decision).toMatchObject(expected);
          return;
        }
        case "start": {
          mockConfig.releaseBlocks = [...built.releaseBlocks];
          const actual = startFor({ genesisHash: built.chainGenesis }, { shardSize: 4, commitLock: true }, built.own);
          const release = built.releaseBlocks.find((r) => r.genesisHash === built.chainGenesis);
          if ("selectedStart" in expected) {
            if (expected.selectedStart === "own") {
              expect(actual.checkpoint).toEqual({ height: built.own!.height, hash: built.own!.hash.toLowerCase() });
            } else if (expected.selectedStart === "release") {
              expect(actual.checkpoint).toEqual({ height: release!.height, hash: release!.hash.toLowerCase() });
            } else {
              expect(actual.checkpoint).toBeNull();
            }
          }
          return;
        }
        case "catch-up": {
          const { start, segments, lastHeight } = buildCatchUpSegments(built.walkLength, built.totalWalks);
          if (built.stopAfterSaveCount !== null) {
            const saves: KnownBlock[] = [];
            const asked: number[] = [];
            const firstRun = await catchUp({
              start,
              read: async (from) => {
                asked.push(from);
                const seg = segments.get(from);
                if (!seg) throw new Error(`Missing segment from ${from}`);
                return seg;
              },
              save: async (block) => {
                saves.push(block);
                if (saves.length === built.stopAfterSaveCount) {
                  throw new Error("simulated stop after second save");
                }
              },
            });
            expect(saves).toHaveLength(built.stopAfterSaveCount);
            expect(firstRun.reachedTip).toBe(false);
            const savedBlock = saves[saves.length - 1]!;
            const resumedAsked: number[] = [];
            const resumedRun = await catchUp({
              start: { ...start, checkpoint: savedBlock },
              read: async (from) => {
                resumedAsked.push(from);
                const seg = segments.get(from);
                if (!seg) throw new Error(`Missing segment from ${from}`);
                return seg;
              },
              save: async (block) => { saves.push(block); },
            });
            expect(resumedAsked[0]).toBe(savedBlock.height);
            expect(resumedAsked.every((h) => h >= savedBlock.height)).toBe(true);
            expect(resumedRun.reachedTip).toBe(true);
            expect(resumedRun.checkpoint.height).toBe(lastHeight);
          } else {
            const saves: KnownBlock[] = [];
            const limitedRun = await catchUp({
              start,
              maxWalks: built.maxWalks,
              read: async (from) => {
                const seg = segments.get(from);
                if (!seg) throw new Error(`Missing segment from ${from}`);
                return seg;
              },
              save: async (block) => { saves.push(block); },
            });
            expect(saves).toHaveLength(built.maxWalks!);
            expect(limitedRun.reachedTip).toBe(false);
            expect(limitedRun.stopped).toEqual({ verdict: "unknown", reason: "evidence-unavailable" });

            const backgroundRun = await catchUp({
              start: { ...start, checkpoint: saves[saves.length - 1]! },
              read: async (from) => {
                const seg = segments.get(from);
                if (!seg) throw new Error(`Missing segment from ${from}`);
                return seg;
              },
              save: async (block) => { saves.push(block); },
            });
            expect(backgroundRun.reachedTip).toBe(true);
            expect(backgroundRun.checkpoint.height).toBe(lastHeight);
          }
          return;
        }
        case "store": {
          const store = makeMonotonicStore(built.current);
          if (built.candidateSource === "lower-save") {
            expect(store.saveChecked(built.candidate)).toBe("refused");
            expect(store.current).toEqual(built.current);
          } else {
            expect(store.ingestExternal(built.candidateSource, built.candidate)).toBe("ignored");
            expect(store.current).toEqual(built.current);
          }
          return;
        }
      }
    },
  );

  it("case catch-up-purchase-max-40-walks", async () => {
    const row = EVIDENCE_STATE_CASES.find((entry) => entry.name === "catch-up-purchase-max-40-walks")!;
    const built = row.build();
    expect(built.kind).toBe("catch-up");
    if (built.kind !== "catch-up") return;

    // A full 256-block walk sequence crossing height 720 stops before 720 until the wider pool is verified.
    const wide = buildCatchUpSegments(built.walkLength, built.totalWalks);
    const wideSaves: KnownBlock[] = [];
    const wideRun = await catchUp({
      start: wide.start,
      maxWalks: built.maxWalks,
      read: async (from) => {
        const seg = wide.segments.get(from);
        if (!seg) throw new Error(`Missing segment from ${from}`);
        return seg;
      },
      save: async (block) => { wideSaves.push(block); },
    });
    expect(wideSaves).toHaveLength(2);
    expect(wideSaves[wideSaves.length - 1]!.height).toBe(610);
    expect(wideRun.reachedTip).toBe(false);
    expect(wideRun.stopped).toEqual({ verdict: "unknown", reason: "validator-pool-unverified" });

    // Exercise the 40-walk cap and background completion using shorter segments that stay below height 720.
    const { start, segments, lastHeight } = buildCatchUpSegments(15, built.totalWalks, 1);
    expect(lastHeight).toBeLessThan(720);
    const saves: KnownBlock[] = [];
    const limitedRun = await catchUp({
      start,
      maxWalks: built.maxWalks,
      read: async (from) => {
        const seg = segments.get(from);
        if (!seg) throw new Error(`Missing segment from ${from}`);
        return seg;
      },
      save: async (block) => { saves.push(block); },
    });
    expect(saves).toHaveLength(built.maxWalks!);
    expect(limitedRun.reachedTip).toBe(false);
    expect(limitedRun.stopped).toEqual({ verdict: "unknown", reason: "evidence-unavailable" });

    const backgroundRun = await catchUp({
      start: { ...start, checkpoint: saves[saves.length - 1]! },
      read: async (from) => {
        const seg = segments.get(from);
        if (!seg) throw new Error(`Missing segment from ${from}`);
        return seg;
      },
      save: async (block) => { saves.push(block); },
    });
    expect(backgroundRun.reachedTip).toBe(true);
    expect(backgroundRun.checkpoint.height).toBe(lastHeight);
  }, 60_000);

  it("checks limits before expensive work and keeps constants consistent", () => {
    expect(quorumOf({ shardSize: 4, commitLock: true })).toBe(3);
    expect(EVIDENCE_HARD_LIMITS.maxHistoryBlocks).toBe(256);
    expect(STATE_COMMIT_OFFSET_BLOCKS).toBe(1);
    const oversized = new Array<unknown>(EVIDENCE_HARD_LIMITS.maxHistoryBlocks + 1).fill(null);
    expect(() => readHistory(oversized, [])).toThrow(EvidenceStop);
    const t0 = performance.now();
    for (let i = 0; i < 100; i += 1) {
      try {
        readHistory(oversized, []);
      } catch {
        // expected
      }
    }
    expect(performance.now() - t0).toBeLessThan(1000);
  });

  it("runs a real startFor selection from RELEASE_BLOCKS without mocking", async () => {
    const actualRelease = await vi.importActual<typeof import("../../src/substrate/evidence/releaseBlocks.js")>(
      "../../src/substrate/evidence/releaseBlocks.js",
    );
    expect(actualRelease.RELEASE_BLOCKS).toEqual([]);
    expect(Object.isFrozen(actualRelease.RELEASE_BLOCKS)).toBe(true);
    const started = startFor({ genesisHash: sha256Hex("any-chain") }, { shardSize: 4, commitLock: true }, null);
    expect(started.checkpoint).toBeNull();
  });

  it("refuses invalid checkedBlocks calls directly", async () => {
    const chain = buildSignedChain({ blockCount: 6 });
    expect(await checkedBlocks({ blocks: chain.raw.blocks, validatorLists: chain.raw.validatorLists }, { ...chain.trust, checkpoint: null }))
      .toEqual({ verdict: "unknown", reason: "proof-unverified" });
    expect(await checkedBlocks({ blocks: chain.raw.blocks.slice(1), validatorLists: chain.raw.validatorLists }, chain.trust))
      .toEqual({ verdict: "invalid", reason: "ancestry-broken" });
    const listA = makeValidators(4);
    const listB = makeValidators(4);
    const rotated = buildSignedChain({
      validators: listA,
      blockCount: 6,
      listAt: (i) => (i >= 5 ? listB : listA),
    });
    expect(await checkedBlocks({ blocks: rotated.raw.blocks, validatorLists: [rotated.validatorLists[0]!] }, rotated.trust))
      .toEqual({ verdict: "unknown", reason: "validator-list-changed" });
  });

  it("refuses bogus terminal kind on empty root, wrong expectedAddress, and 257 siblings in verifyStorageEntry", async () => {
    const { verifyStorageEntry } = await import("../../src/substrate/evidence/storageProof.js");
    const addr = `stor-${"1".repeat(40)}`;
    expect(verifyStorageEntry(
      { storageAddress: addr, record: null, siblings: [], terminal: { kind: "bogus" } },
      { storageRoot: "00".repeat(32), expectedAddress: addr },
    )).toEqual({ status: "invalid" });
    const chain = buildSignedChain();
    const entry = chain.raw.entries[0] as { storageAddress: string };
    const anchor = JSON.parse(chain.raw.blocks[chain.raw.blocks.length - 1]!.contentBytes) as {
      native_tables_hashes: { native_storage_programs: string };
    };
    const root = anchor.native_tables_hashes.native_storage_programs;
    expect(verifyStorageEntry(entry, { storageRoot: root, expectedAddress: `stor-${"2".repeat(40)}` }))
      .toEqual({ status: "invalid" });
    expect(verifyStorageEntry(
      { ...entry, siblings: Array.from({ length: 257 }, () => "0".repeat(64)) },
      { storageRoot: root, expectedAddress: entry.storageAddress },
    )).toEqual({ status: "invalid" });
    const sparseSiblings = new Array<string>(1);
    expect(verifyStorageEntry(
      { storageAddress: addr, record: null, siblings: sparseSiblings, terminal: { kind: "empty" } },
      { storageRoot: "00".repeat(32), expectedAddress: addr },
    )).toEqual({ status: "invalid" });
  });

  it("handles deeply nested records without a depth limit or crash", async () => {
    const { verifyStorageEntry } = await import("../../src/substrate/evidence/storageProof.js");
    const { nodeCanonicalJson } = await import("../../src/substrate/evidence/nodeJson.js");
    const makeNested = (depth: number): unknown => {
      let value: unknown = "leaf";
      for (let i = 0; i < depth; i += 1) value = { a: value };
      return value;
    };
    const addr = `stor-${"3".repeat(40)}`;
    const keyHex = sha256Hex(addr);
    const record40 = { storageAddress: addr, payload: makeNested(40) };
    const valueHash40 = sha256Hex(Buffer.concat([Buffer.of(0), Buffer.from(nodeCanonicalJson(record40), "utf8")]));
    const root40 = sha256Hex(Buffer.concat([Buffer.of(2), Buffer.from(keyHex, "hex"), Buffer.from(valueHash40, "hex")]));
    expect(verifyStorageEntry(
      { storageAddress: addr, record: record40, siblings: [], terminal: { kind: "leaf", key: keyHex, valueHash: valueHash40 } },
      { storageRoot: root40, expectedAddress: addr },
    )).toEqual({ status: "present", record: record40 });

    const record100k = { storageAddress: addr, payload: makeNested(100_000) };
    expect(verifyStorageEntry(
      { storageAddress: addr, record: record100k, siblings: [], terminal: { kind: "leaf", key: keyHex, valueHash: valueHash40 } },
      { storageRoot: root40, expectedAddress: addr },
    )).toEqual({ status: "invalid" });
  });

  it("hashes only kind, key, and valueHash of an absence terminal and ignores odd extra fields", async () => {
    const chain = buildSignedChain({ absenceLabel: "missing-item" });
    let extra: unknown = "deep";
    for (let i = 0; i < 40; i += 1) extra = { n: extra };
    const entry = chain.raw.entries[0]! as unknown as Record<string, unknown>;
    const rawWithExtra = {
      ...chain.raw,
      entries: [{
        ...entry,
        terminal: { ...(entry.terminal as Record<string, unknown>), extra },
      }],
    };
    const facts = stateFactsFromRaw(rawWithExtra, chain.trust.signing);
    expect("value" in facts && facts.value.status === "absent").toBe(true);
    const decision = await verifyStateEvidence(chain.input, rawWithExtra, chain.trust);
    expect(decision.verdict).toBe("absent");
  });

  it("handles catchUp at the newest block, hash mismatch, non-tip, and null replies", async () => {
    const { start, segments, lastHeight } = buildCatchUpSegments(6, 2);
    const firstSeg = segments.get(start.checkpoint!.height)!;
    const tipBlock = firstSeg.blocks[0]!;
    let savedCount = 0;

    const atTip = await catchUp({
      start,
      read: async () => ({ blocks: [tipBlock], validatorLists: firstSeg.validatorLists, reachedTip: true }),
      save: async () => { savedCount += 1; },
    });
    expect(atTip).toEqual({ checkpoint: start.checkpoint, reachedTip: true });
    expect(savedCount).toBe(0);

    const wrongHash = await catchUp({
      start,
      read: async () => ({ blocks: [{ ...tipBlock, hash: "ff".repeat(32) }], validatorLists: firstSeg.validatorLists, reachedTip: true }),
      save: async () => { savedCount += 1; },
    });
    expect(wrongHash.reachedTip).toBe(false);
    expect(wrongHash.stopped).toBeDefined();

    const notTip = await catchUp({
      start,
      read: async () => ({ blocks: [tipBlock], validatorLists: firstSeg.validatorLists, reachedTip: false }),
      save: async () => { savedCount += 1; },
    });
    expect(notTip.reachedTip).toBe(false);
    expect(notTip.stopped).toBeDefined();

    const nullReply = await catchUp({
      start,
      read: async () => null as unknown as { blocks: readonly unknown[]; validatorLists: readonly unknown[]; reachedTip: boolean },
      save: async () => { savedCount += 1; },
    });
    expect(nullReply).toEqual({
      checkpoint: start.checkpoint,
      reachedTip: false,
      stopped: { verdict: "unknown", reason: "evidence-unavailable" },
    });

    const walked = await catchUp({
      start,
      read: async (from) => {
        const seg = segments.get(from)!;
        return { ...seg, reachedTip: false };
      },
      save: async () => { savedCount += 1; },
      maxWalks: 2,
    });
    expect(walked.checkpoint.height).toBe(lastHeight);
    const lastSeg = segments.get(segments.get(start.checkpoint!.height)!.blocks[5]!.number)!;
    const endTipBlock = lastSeg.blocks[lastSeg.blocks.length - 1]!;
    const doneAfterWalk = await catchUp({
      start: { ...start, checkpoint: walked.checkpoint },
      read: async () => ({ blocks: [endTipBlock], validatorLists: lastSeg.validatorLists, reachedTip: true }),
      save: async () => { savedCount += 1; },
    });
    expect(doneAfterWalk).toEqual({ checkpoint: walked.checkpoint, reachedTip: true });

    expect(await checkedBlocks(null as unknown as { blocks: readonly unknown[]; validatorLists: readonly unknown[] }, start))
      .toEqual({ verdict: "invalid", reason: "input-malformed" });
  });

  it("refuses small-order Ed25519 keys, missing shardSize, and wrong trusted checkpoint hash", async () => {
    const identityKeyHex = `01${"00".repeat(31)}`;
    const forgedSigHex = `01${"00".repeat(63)}`;
    const row = { identity: `0x${identityKeyHex}`, stake: "1", status: "2", validAt: 0 };
    const rows = [row];
    const listHash = sha256Hex(fixtureJcs(rows));
    const blocks: FixtureBlock[] = [];
    for (let i = 0; i < 3; i += 1) {
      const height = FIXTURE_BASE_HEIGHT + i;
      const contentBytes = JSON.stringify({
        number: height,
        previousHash: i === 0 ? sha256Hex("prev") : blocks[i - 1]!.hash,
        timestamp: 1_767_225_600 + height * 10,
        native_tables_hashes: { native_storage_programs: "00".repeat(32) },
        peerlist: [row.identity],
        validator_set_hash: listHash,
        ordered_transactions: [],
      });
      const hash = sha256Hex(contentBytes);
      const round = i === 0 ? null : 1;
      const signedMessage = round === null ? null : precommitMessage(height, round, hash, true);
      const signatures = i === 0 ? {} : { [row.identity]: forgedSigHex };
      blocks.push({ number: height, hash, contentBytes, round, signedMessage, signatures });
    }
    const smallOrderTrust: TrustedStart = {
      chain: { genesisHash: sha256Hex("small-order") },
      checkpoint: { height: blocks[0]!.number, hash: blocks[0]!.hash },
      signing: { shardSize: 1, commitLock: true },
    };
    const smallOrderResult = await checkedBlocks({ blocks, validatorLists: [rows] }, smallOrderTrust);
    expect(smallOrderResult).toEqual({ verdict: "invalid", reason: "evidence-contradictory" });

    const chain = buildSignedChain({ blockCount: 4 });
    const oneSigBlocks = chain.raw.blocks.map((block, index) => {
      if (index === 0) return block;
      const sigs = block.signatures as Record<string, string>;
      const firstKey = Object.keys(sigs)[0]!;
      return { ...block, signatures: { [firstKey]: sigs[firstKey]! } };
    });
    const missingShardSize = { commitLock: true } as unknown as TrustedStart["signing"];
    expect(await checkedBlocks(
      { blocks: oneSigBlocks, validatorLists: chain.raw.validatorLists },
      { ...chain.trust, signing: missingShardSize },
    )).toEqual({ verdict: "invalid", reason: "input-malformed" });
    const history = readHistory(oneSigBlocks, chain.raw.validatorLists);
    await expect(checkHistorySignatures(history, missingShardSize)).rejects.toMatchObject({
      verdict: "invalid",
      reason: "input-malformed",
    });

    const firstHash = chain.trust.checkpoint!.hash;
    const flippedHash = `${firstHash[0] === "0" ? "1" : "0"}${firstHash.slice(1)}`;
    expect(await checkedBlocks(
      { blocks: chain.raw.blocks, validatorLists: chain.raw.validatorLists },
      { ...chain.trust, checkpoint: { height: chain.trust.checkpoint!.height, hash: flippedHash } },
    )).toEqual({ verdict: "invalid", reason: "ancestry-broken" });
  });

  it("reads the packet once before awaiting signature checks so mutation cannot change the verdict", async () => {
    const chain = buildSignedChain({ absenceLabel: "missing-item" });
    const realSubtle = globalThis.crypto.subtle;
    const packet = structuredClone(chain.input.packet);
    let swapped = false;
    vi.stubGlobal("crypto", {
      subtle: {
        importKey: realSubtle.importKey.bind(realSubtle),
        verify: async (...args: Parameters<SubtleCrypto["verify"]>) => {
          if (!swapped) {
            swapped = true;
            (packet as { value: unknown }).value = { status: "present", cells: [] };
          }
          return realSubtle.verify(...args);
        },
      },
    });
    let packetReads = 0;
    const guardedInput = {
      ...chain.input,
      get packet() {
        packetReads += 1;
        return packet;
      },
    };
    const decision = await verifyStateEvidence(guardedInput, chain.raw, chain.trust);
    expect(swapped).toBe(true);
    expect(packetReads).toBe(1);
    expect(decision.verdict).toBe("absent");
  });

  it("refuses oversized validator status and stake texts before any normalization", async () => {
    const chain = buildSignedChain({ blockCount: 3 });
    const withMutatedRow = (patch: Partial<{ status: string; stake: string }>) => {
      const lists = structuredClone(chain.raw.validatorLists);
      Object.assign(lists[0]![0]!, patch);
      return { ...chain.raw, validatorLists: lists };
    };
    const countNormalize = async (fn: () => Promise<unknown> | unknown): Promise<{ calls: number; chars: number }> => {
      const original = String.prototype.normalize;
      let calls = 0;
      let chars = 0;
      const spy = vi.spyOn(String.prototype, "normalize").mockImplementation(function (this: string, form?: string) {
        calls += 1;
        chars += this.length;
        return original.call(this, form);
      });
      try {
        await fn();
      } finally {
        spy.mockRestore();
      }
      return { calls, chars };
    };
    const checkAllRoads = async (raw: ReturnType<typeof withMutatedRow>) => {
      const checked = await checkedBlocks(raw, chain.trust);
      const facts = stateFactsFromRaw(raw, chain.trust.signing);
      const saved: KnownBlock[] = [];
      const caught = await catchUp({
        read: async () => ({ blocks: raw.blocks, validatorLists: raw.validatorLists, reachedTip: true }),
        start: chain.trust,
        save: async (block) => { saved.push(block); },
      });
      return { checked, facts, caught, saved };
    };

    const longStatus = `e${"\u0301".repeat(64)}`;
    expect(longStatus.length).toBe(65);
    const hugeStatus = `a${"\u0323\u0302".repeat(5_000)}`;
    const longStake = "9".repeat(129);
    for (const patch of [{ status: longStatus }, { status: hugeStatus }, { stake: longStake }]) {
      const raw = withMutatedRow(patch);
      let outcomes!: Awaited<ReturnType<typeof checkAllRoads>>;
      const seen = await countNormalize(async () => {
        outcomes = await checkAllRoads(raw);
      });
      expect(seen).toEqual({ calls: 0, chars: 0 });
      expect(outcomes.checked).toEqual({ verdict: "invalid", reason: "input-malformed" });
      expect(outcomes.facts).toEqual({ verdict: "invalid", reason: "input-malformed" });
      expect(outcomes.caught.reachedTip).toBe(false);
      expect(outcomes.caught.stopped).toEqual({ verdict: "invalid", reason: "input-malformed" });
      expect(outcomes.saved).toEqual([]);
    }

    for (const patch of [{ status: "s".repeat(64) }, { stake: "9".repeat(128) }]) {
      const raw = withMutatedRow(patch);
      const seen = await countNormalize(() => checkedBlocks(raw, chain.trust));
      expect(seen.calls).toBeGreaterThan(0);
    }
  });
});
