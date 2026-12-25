import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

import {
  ACTIVE_VALIDATOR_STATUS,
  EvidenceStop,
  checkHistorySignatures,
  readHistory,
  signersAfter,
} from "../../src/substrate/evidence/history.js";
import type { CheckedBlock, History, ValidatorRow } from "../../src/substrate/evidence/history.js";
import { checkedBlocks, verifyStateEvidence } from "../../src/substrate/evidence/state.js";
import { nodeCanonicalJson } from "../../src/substrate/evidence/nodeJson.js";
import { sha256Hex } from "../../src/canonical/hash.js";
import {
  FIXTURE_BASE_HEIGHT,
  buildSignedChain,
  fixtureJcs,
  makeValidator,
  makeValidators,
  signBlockMessage,
} from "./fixtures/evidence-state/builder.js";

vi.mock("../../src/substrate/evidence/types.js", async (original) => ({
  ...await original<typeof import("../../src/substrate/evidence/types.js")>(),
  get PHASE1_PROFILE_REVISION() { return "fixture-profile-v1"; },
}));

function normalizeIdentity(identity: string): string {
  return identity.startsWith("0x") ? identity.slice(2).toLowerCase() : identity.toLowerCase();
}

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function randomHex64(next: () => number): string {
  let out = "";
  for (let i = 0; i < 16; i += 1) {
    out += Math.floor(next() * 0x1_0000).toString(16).padStart(4, "0");
  }
  return out;
}

function loadSellerActiveIdentities(): (validators: readonly ValidatorRow[], height: number) => Set<string> {
  const sourcePath = resolve(
    import.meta.dirname,
    "../../packages/dacs-seller/src/dacs/revocation-absence-proof.mjs",
  );
  const source = readFileSync(sourcePath, "utf8");
  expect(source).toContain("activeIdentities(validators, Math.max(parent.number - 1, 0))");
  const statusMatch = /^const ACTIVE_STATUS = '[^']+';$/m.exec(source);
  const fnMatch = /^function activeIdentities\(validators, height\) \{[\s\S]*?^\}/m.exec(source);
  if (!statusMatch || !fnMatch) {
    throw new Error("Could not extract activeIdentities from revocation-absence-proof.mjs");
  }
  return runInNewContext(
    `${statusMatch[0]}\n${fnMatch[0]}\nactiveIdentities;`,
    {},
    { filename: sourcePath },
  ) as (validators: readonly ValidatorRow[], height: number) => Set<string>;
}

function makeHistoryForSingleList(parentHeight: number, rows: readonly ValidatorRow[]): {
  history: History;
  prev: CheckedBlock;
} {
  const setHash = sha256Hex(fixtureJcs(rows));
  const prev: CheckedBlock = Object.freeze({
    number: parentHeight,
    hash: "0".repeat(64),
    previousHash: parentHeight === 0 ? null : "1".repeat(64),
    transactions: null,
    storageRoot: "2".repeat(64),
    timestamp: 1_767_225_600,
    validatorSetHash: setHash,
    peerlist: Object.freeze([]),
    signatures: null,
    rawSignatures: Object.freeze({}),
    round: null,
    signedMessage: null,
  });
  const history: History = {
    blocks: Object.freeze([prev]),
    lists: new Map([[setHash, Object.freeze(rows.map((row) => Object.freeze({ ...row })))]]),
  };
  return { history, prev };
}

async function runWalkVerdict(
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

function buildEdgeChain(targetHeight: number, edgeValidAt: number | null) {
  const startHeight = targetHeight <= 2 ? 0 : targetHeight - 3;
  const targetIndex = targetHeight - startHeight;
  const blockCount = targetIndex + 1;
  const validators = makeValidators(4);
  validators[2] = makeValidator({ validAt: edgeValidAt });
  const chain = buildSignedChain({
    validators,
    startHeight,
    blockCount,
    signersFor: (index, _height, list) => {
      if (index === targetIndex) {
        return [list[0]!, list[1]!, list[2]!];
      }
      return list;
    },
  });
  return { chain, targetIndex, edgeValidator: validators[2]! };
}

describe("signersAfter validAt boundary", () => {
  it.each([
    { height: FIXTURE_BASE_HEIGHT + 3, validAt: FIXTURE_BASE_HEIGHT + 1, expected: "accepted" as const },
    { height: FIXTURE_BASE_HEIGHT + 3, validAt: FIXTURE_BASE_HEIGHT + 2, expected: "unknown" as const },
    { height: FIXTURE_BASE_HEIGHT + 3, validAt: FIXTURE_BASE_HEIGHT + 3, expected: "unknown" as const },
    { height: FIXTURE_BASE_HEIGHT + 3, validAt: null, expected: "unknown" as const },
    { height: 1, validAt: 0, expected: "accepted" as const },
    { height: 1, validAt: 1, expected: "unknown" as const },
    { height: 1, validAt: null, expected: "unknown" as const },
    { height: 2, validAt: 0, expected: "accepted" as const },
    { height: 2, validAt: 1, expected: "unknown" as const },
    { height: 2, validAt: 2, expected: "unknown" as const },
    { height: 2, validAt: null, expected: "unknown" as const },
    { height: 3, validAt: 1, expected: "accepted" as const },
    { height: 3, validAt: 2, expected: "unknown" as const },
    { height: 3, validAt: 3, expected: "unknown" as const },
  ])("at block $height, validAt=$validAt is $expected", async ({ height, validAt, expected }) => {
    const { chain, targetIndex, edgeValidator } = buildEdgeChain(height, validAt);
    const history = readHistory(chain.raw.blocks, chain.raw.validatorLists);
    const prevBlock = history.blocks[targetIndex - 1]!;
    const active = signersAfter(history, prevBlock);
    const edgeId = normalizeIdentity(edgeValidator.identity);

    if (expected === "accepted") {
      expect(active.has(edgeId)).toBe(true);
      expect(await runWalkVerdict(chain.raw.blocks, chain.raw.validatorLists, chain.signing))
        .toEqual({ verdict: "accepted" });
    } else {
      expect(active.has(edgeId)).toBe(false);
      expect(await runWalkVerdict(chain.raw.blocks, chain.raw.validatorLists, chain.signing))
        .toEqual({ verdict: "unknown", reason: "proof-unverified" });
    }
  });

  it("matches seller activeIdentities(validators, Math.max(parent.number - 1, 0)) across 20,000 cases", () => {
    const sellerActiveIdentities = loadSellerActiveIdentities();
    const next = makeRng(20261225);
    const statuses: readonly (string | null)[] = [ACTIVE_VALIDATOR_STATUS, "1", "0", "", null];
    const forcedHeights = [1, 2, 3];

    for (let i = 0; i < 20_000; i += 1) {
      const h = i < 300
        ? forcedHeights[i % forcedHeights.length]!
        : i < 1_000
          ? 1 + Math.floor(next() * 20)
          : 1 + Math.floor(next() * 100_000);
      const parentNumber = h - 1;
      const edgeValidAts: readonly (number | null)[] = [
        null,
        0,
        Math.max(h - 2, 0),
        Math.max(h - 1, 0),
        h,
      ];
      const rowCount = 1 + Math.floor(next() * 8);
      const rows: ValidatorRow[] = [];
      for (let r = 0; r < rowCount; r += 1) {
        const prefix = next() < 0.5 ? "0x" : "";
        const identity = `${prefix}${randomHex64(next)}`;
        const status = r === 0 && next() < 0.7
          ? ACTIVE_VALIDATOR_STATUS
          : statuses[Math.floor(next() * statuses.length)]!;
        const validAt = r < edgeValidAts.length && next() < 0.8
          ? edgeValidAts[(i + r) % edgeValidAts.length]!
          : next() < 0.15
            ? null
            : Math.floor(next() * (h + 3));
        rows.push({
          identity,
          stake: String(1 + Math.floor(next() * 10_000)),
          status,
          validAt,
        });
      }

      const { history, prev } = makeHistoryForSingleList(parentNumber, rows);
      const actual = signersAfter(history, prev);
      const expected = new Set(
        [...sellerActiveIdentities(rows, Math.max(parentNumber - 1, 0))].map(normalizeIdentity),
      );
      expect(actual).toEqual(expected);
    }
  });
});

describe("block 720 validator lookup", () => {
  it("counts only signers in the parent list at block 720 and returns unknown below quorum", async () => {
    const parentValidators = makeValidators(4);
    const earlierOnlySigner = makeValidator();
    const earlierList = [...parentValidators.slice(0, 3), earlierOnlySigner];

    const chain = buildSignedChain({
      validators: parentValidators,
      startHeight: 718,
      blockCount: 3,
      listAt: (index) => (index === 0 ? earlierList : parentValidators),
      signersFor: (index, _height, list) => {
        if (index === 2) {
          return [list[0]!, list[1]!];
        }
        return list;
      },
    });

    const blocks = structuredClone(chain.blocks);
    const block720 = blocks[2]!;
    expect(block720.number).toBe(720);
    block720.signatures![earlierOnlySigner.identity] = signBlockMessage(earlierOnlySigner, block720.signedMessage!);

    const history = readHistory(blocks, chain.raw.validatorLists);
    const parentBlock = history.blocks[1]!;
    expect(parentBlock.number).toBe(719);
    const eligible = signersAfter(history, parentBlock);
    expect(eligible.has(normalizeIdentity(earlierOnlySigner.identity))).toBe(false);

    expect(await runWalkVerdict(blocks, chain.raw.validatorLists, chain.signing))
      .toEqual({ verdict: "unknown", reason: "proof-unverified" });

    const raw = { ...chain.raw, blocks };
    expect(await checkedBlocks(raw, chain.trust))
      .toEqual({ verdict: "unknown", reason: "proof-unverified" });

    const packet = {
      ...structuredClone(chain.input.packet),
      point: {
        ...structuredClone(chain.input.packet.point!),
        finalityProofHash: sha256Hex(nodeCanonicalJson([block720.hash, block720.signatures])),
      },
    };
    const decision = await verifyStateEvidence({ ...chain.input, packet }, raw, chain.trust);
    expect(decision).toMatchObject({ verdict: "unknown", reason: "proof-unverified" });
  });
});
