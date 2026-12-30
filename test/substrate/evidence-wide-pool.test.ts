import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { sha256Hex } from "../../src/canonical/hash.js";
import {
  EvidenceStop,
  WIDE_POOL_DEPTH,
  WIDE_POOL_INTERVAL_BLOCKS,
  checkHistorySignatures,
  isWidePoolHeight,
  readHistory,
  widePoolRefreshHeights,
} from "../../src/substrate/evidence/history.js";
import { whatWriteDid } from "../../src/substrate/evidence/receipt.js";
import type { SentWrite } from "../../src/substrate/evidence/receipt.js";
import { catchUp, startFor } from "../../src/substrate/evidence/start.js";
import type { KnownBlock } from "../../src/substrate/evidence/start.js";
import { checkedBlocks, stateFactsFromRaw, verifyStateEvidence } from "../../src/substrate/evidence/state.js";
import { EVIDENCE_HARD_LIMITS } from "../../src/substrate/evidence/types.js";
import type { SigningRules, TrustedStart } from "../../src/substrate/evidence/types.js";
import { ed25519KeyPair } from "../wire/commitmentFixture.js";
import {
  buildSignedChain,
  makeValidator,
  makeValidators,
  precommitMessage,
  signBlockMessage,
  validatorRowOf,
  fixtureJcs,
} from "./fixtures/evidence-state/builder.js";
import type { FixtureBlock, FixtureValidator, FixtureValidatorRow } from "./fixtures/evidence-state/builder.js";

const mockRelease = vi.hoisted(() => ({
  blocks: [] as Array<{ genesisHash: string; height: number; hash: string; refreshBlocks?: readonly KnownBlock[] }>,
}));

vi.mock("../../src/substrate/evidence/types.js", async (original) => ({
  ...await original<typeof import("../../src/substrate/evidence/types.js")>(),
  get PHASE1_PROFILE_REVISION() { return "fixture-profile-v1"; },
}));

vi.mock("../../src/substrate/evidence/releaseBlocks.js", () => ({
  get RELEASE_BLOCKS() { return mockRelease.blocks; },
}));

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function normId(identity: string): string {
  return identity.toLowerCase().replace(/^0x/, "");
}

function makeRefreshBlock(height: number, peerlist: readonly string[], extra: Record<string, unknown> = {}): FixtureBlock {
  const contentBytes = JSON.stringify({ number: height, peerlist, ...extra });
  return { number: height, hash: sha256Hex(contentBytes), contentBytes };
}

function pairOf(block: FixtureBlock): KnownBlock {
  return { height: block.number, hash: block.hash };
}

type SavedStart = Parameters<Parameters<typeof catchUp>[0]["save"]>[0];

function savedStart(genesisHash: string, checkpoint: KnownBlock, refreshBlocks: readonly KnownBlock[]): SavedStart {
  const text = JSON.stringify([
    "dacs-saved-start-v1", genesisHash, checkpoint.height, checkpoint.hash, refreshBlocks.map((b) => [b.height, b.hash]),
  ]);
  return { ...checkpoint, genesisHash, refreshBlocks, digest: createHash("sha256").update(text).digest("hex") };
}

async function runWalkVerdict(
  blocks: readonly unknown[],
  validatorLists: readonly unknown[],
  signing: SigningRules,
  extraRefreshBlocks?: unknown,
  trustedRefreshBlocks?: unknown,
  checkpoint?: KnownBlock | null,
): Promise<{ verdict: "accepted" } | { verdict: "unknown" | "invalid" | "unsupported"; reason: string }> {
  try {
    const history = readHistory(blocks, validatorLists, extraRefreshBlocks, trustedRefreshBlocks, checkpoint);
    await checkHistorySignatures(history, signing);
    return { verdict: "accepted" };
  } catch (error) {
    if (error instanceof EvidenceStop) return { verdict: error.verdict, reason: error.reason };
    throw error;
  }
}

/**
 * Independent reference model of the node's pool and committee rule:
 * - Refresh heights: multiples of 720 > 0 when widePoolFrom !== null && h >= widePoolFrom.
 * - Sampled heights: h-720, h-1440, h-2160; stops at 0 (genesis active set) if sample < 1.
 * - Empty parent peerlist stays empty.
 * - Filter by active validators at max(h - 2, 0); fallback to all active when fewer than quorum remain.
 * - Committee is drawn with size shardSize; quorum is floor(2 * shardSize / 3) + 1.
 */
function modelCompare(a: string, b: string): number {
  return a === b ? 0 : a < b ? -1 : 1;
}

function modelRefreshHeights(height: number): number[] {
  const out: number[] = [];
  for (let j = 1; j <= 3; j += 1) {
    const s = height - j * 720;
    if (s < 1) {
      out.push(0);
      break;
    }
    out.push(s);
  }
  return out;
}

function modelPoolFor(input: {
  height: number;
  widePoolFrom: number | null;
  parentPeerlist: readonly string[];
  refreshPeerlists: ReadonlyMap<number, readonly string[]>;
  genesisActive: ReadonlySet<string>;
  activeAtParentMinus1: ReadonlySet<string>;
  shardSize: number;
}): string[] {
  const isRefresh = input.height > 0 && input.height % 720 === 0;
  const activeRule = input.widePoolFrom !== null && input.height >= input.widePoolFrom;
  let committed = input.parentPeerlist.filter((e) => e.length > 0).map((e) => e.toLowerCase());
  if (isRefresh && activeRule) {
    if (committed.length > 0) {
      const merged = [...committed];
      for (const s of modelRefreshHeights(input.height)) {
        if (s > 0) {
          const list = input.refreshPeerlists.get(s) ?? [];
          for (const e of list) if (e.length > 0) merged.push(e.toLowerCase());
        } else {
          for (const id of input.genesisActive) merged.push(id);
        }
      }
      committed = [...new Set(merged)].sort(modelCompare);
    }
  }
  let pool: string[];
  if (committed.length > 0 && input.activeAtParentMinus1.size > 0) {
    pool = [...new Set(committed.filter((id) => input.activeAtParentMinus1.has(id)))].sort(modelCompare);
  } else if (committed.length > 0) {
    pool = [...new Set(committed)].sort(modelCompare);
  } else if (input.activeAtParentMinus1.size > 0) {
    pool = [...input.activeAtParentMinus1].sort(modelCompare);
  } else {
    return [];
  }
  const quorum = Math.floor((2 * input.shardSize) / 3) + 1;
  if (pool.length < quorum && input.activeAtParentMinus1.size > pool.length) {
    return [...input.activeAtParentMinus1].sort(modelCompare);
  }
  return pool;
}

describe("wide pool at multiples of 720", () => {
  it("keeps constants and refresh height sequence aligned with the node rule", () => {
    expect(WIDE_POOL_INTERVAL_BLOCKS).toBe(720);
    expect(WIDE_POOL_DEPTH).toBe(3);
    expect(isWidePoolHeight(0)).toBe(false);
    expect(isWidePoolHeight(719)).toBe(false);
    expect(isWidePoolHeight(720)).toBe(true);
    expect(isWidePoolHeight(721)).toBe(false);
    expect(isWidePoolHeight(2880)).toBe(true);
    expect(widePoolRefreshHeights(720)).toEqual([0]);
    expect(widePoolRefreshHeights(1440)).toEqual([720, 0]);
    expect(widePoolRefreshHeights(2160)).toEqual([1440, 720, 0]);
    expect(widePoolRefreshHeights(2880)).toEqual([2160, 1440, 720]);
    expect(widePoolRefreshHeights(3600)).toEqual([2880, 2160, 1440]);
  });

  it("handles the read scenario: parent ABCD, earlier ABCE, undrawn C signs", async () => {
    const [a, b, c, d, e] = makeValidators(5) as [
      FixtureValidator, FixtureValidator, FixtureValidator, FixtureValidator, FixtureValidator,
    ];
    const r720 = makeRefreshBlock(720, [a, b, c, e].map((v) => v.identity));
    const r1440 = makeRefreshBlock(1440, [a, b, c].map((v) => v.identity));
    const r2160 = makeRefreshBlock(2160, [a, b, c].map((v) => v.identity));
    const extraBlocks = [r2160, r1440, r720];
    const pairs = extraBlocks.map(pairOf);

    const buildScenario = (shardSize: number, signers: FixtureValidator[]) => {
      const chain = buildSignedChain({
        validators: [a, b, c, d, e],
        shardSize,
        commitLock: true,
        widePoolFrom: 0,
        startHeight: 2878,
        blockCount: 3,
        peerlistFor: (index) => (index === 1 ? [a, b, c, d] : [a, b, c, d, e]).map((v) => v.identity),
        signersFor: (index, _h, list) => (index === 2 ? signers : list),
      });
      const trust: TrustedStart = { ...chain.trust, refreshBlocks: pairs };
      const raw = { ...chain.raw, refreshBlocks: extraBlocks };
      return { chain, trust, raw };
    };

    // Committee of 4: pool {A,B,C,D,E} has 5 > 4, so unknown / proof-unverified.
    const four = buildScenario(4, [a, b, c]);
    expect(four.chain.blocks[2]!.number).toBe(2880);
    expect(await checkedBlocks(four.raw, four.trust))
      .toEqual({ verdict: "unknown", reason: "proof-unverified" });
    expect(await verifyStateEvidence(four.chain.input, four.raw, four.trust))
      .toMatchObject({ verdict: "unknown", reason: "proof-unverified" });

    // Committee of 5 (quorum 4): accepted with 4 right signatures, refused with 3.
    const fiveOk = buildScenario(5, [a, b, d, e]);
    const okRes = await checkedBlocks(fiveOk.raw, fiveOk.trust);
    expect(Array.isArray(okRes)).toBe(true);
    expect(await verifyStateEvidence(fiveOk.chain.input, fiveOk.raw, fiveOk.trust))
      .toMatchObject({ verdict: "present" });

    const fiveShort = buildScenario(5, [a, b, c]);
    expect(await checkedBlocks(fiveShort.raw, fiveShort.trust))
      .toEqual({ verdict: "unknown", reason: "proof-unverified" });
    expect(await verifyStateEvidence(fiveShort.chain.input, fiveShort.raw, fiveShort.trust))
      .toMatchObject({ verdict: "unknown", reason: "proof-unverified" });
  });

  it("checks heights 719, 720, 721, 1440, 2160, 2880 across widePoolFrom values", async () => {
    const validators = makeValidators(4);
    const ids = validators.map((v) => v.identity);
    const r720 = makeRefreshBlock(720, ids);
    const r1440 = makeRefreshBlock(1440, ids);
    const r2160 = makeRefreshBlock(2160, ids);
    const refresh2880 = [r2160, r1440, r720];
    const pairs2880 = refresh2880.map(pairOf);

    const matrix: Array<{
      height: number;
      widePoolFrom: number | null | undefined | unknown;
      expected: "accepted" | "validator-pool-unverified";
      extra?: FixtureBlock[];
      pairs?: KnownBlock[];
    }> = [
      { height: 719, widePoolFrom: 0, expected: "accepted" },
      { height: 721, widePoolFrom: 0, expected: "accepted" },
      { height: 720, widePoolFrom: 0, expected: "validator-pool-unverified" },
      { height: 720, widePoolFrom: 720, expected: "validator-pool-unverified" },
      { height: 720, widePoolFrom: 721, expected: "accepted" },
      { height: 720, widePoolFrom: 1440, expected: "accepted" },
      { height: 720, widePoolFrom: null, expected: "accepted" },
      { height: 720, widePoolFrom: undefined, expected: "validator-pool-unverified" },
      { height: 720, widePoolFrom: -1, expected: "validator-pool-unverified" },
      { height: 720, widePoolFrom: 1.5, expected: "validator-pool-unverified" },
      { height: 720, widePoolFrom: "720", expected: "validator-pool-unverified" },
      { height: 1440, widePoolFrom: 0, expected: "validator-pool-unverified", extra: [r720], pairs: [pairOf(r720)] },
      { height: 1440, widePoolFrom: 720, expected: "validator-pool-unverified", extra: [r720], pairs: [pairOf(r720)] },
      { height: 1440, widePoolFrom: 721, expected: "validator-pool-unverified", extra: [r720], pairs: [pairOf(r720)] },
      { height: 1440, widePoolFrom: 1440, expected: "validator-pool-unverified", extra: [r720], pairs: [pairOf(r720)] },
      { height: 1440, widePoolFrom: null, expected: "accepted" },
      { height: 2160, widePoolFrom: 0, expected: "validator-pool-unverified", extra: [r1440, r720], pairs: [pairOf(r1440), pairOf(r720)] },
      { height: 2160, widePoolFrom: null, expected: "accepted" },
      { height: 2880, widePoolFrom: 0, expected: "accepted", extra: refresh2880, pairs: pairs2880 },
      { height: 2880, widePoolFrom: 720, expected: "accepted", extra: refresh2880, pairs: pairs2880 },
      { height: 2880, widePoolFrom: 721, expected: "accepted", extra: refresh2880, pairs: pairs2880 },
      { height: 2880, widePoolFrom: 1440, expected: "accepted", extra: refresh2880, pairs: pairs2880 },
      { height: 2880, widePoolFrom: null, expected: "accepted" },
      { height: 2880, widePoolFrom: 0, expected: "validator-pool-unverified" },
    ];

    for (const row of matrix) {
      const chain = buildSignedChain({
        validators,
        shardSize: 4,
        commitLock: true,
        startHeight: row.height === 721 ? 720 : row.height - 2,
        blockCount: row.height === 721 ? 2 : 3,
      });
      const signing = {
        shardSize: 4,
        commitLock: true,
        ...(row.widePoolFrom === undefined ? {} : { widePoolFrom: row.widePoolFrom as number | null }),
      };
      const trust: TrustedStart = {
        ...chain.trust,
        signing,
        ...(row.pairs === undefined ? {} : { refreshBlocks: row.pairs }),
      };
      const raw = {
        ...chain.raw,
        ...(row.extra === undefined ? {} : { refreshBlocks: row.extra }),
      };
      const res = await checkedBlocks(raw, trust);
      if (row.expected === "accepted") {
        expect(Array.isArray(res), `h=${row.height} widePoolFrom=${String(row.widePoolFrom)}`).toBe(true);
      } else {
        expect(res, `h=${row.height} widePoolFrom=${String(row.widePoolFrom)}`).toEqual({
          verdict: "unknown",
          reason: row.expected,
        });
      }
    }
  });

  it("refuses or ignores invalid refresh pairs, extra blocks, and total byte overflows across callers", async () => {
    const validators = makeValidators(4);
    const ids = validators.map((v) => v.identity);
    const r720 = makeRefreshBlock(720, ids);
    const r1440 = makeRefreshBlock(1440, ids);
    const r2160 = makeRefreshBlock(2160, ids);
    const r2880 = makeRefreshBlock(2880, ids);
    const chain = buildSignedChain({
      validators,
      shardSize: 4,
      commitLock: true,
      widePoolFrom: 0,
      startHeight: 2878,
      blockCount: 3,
    });
    const dummyWrite: SentWrite = {
      contractVersion: "1",
      profileRevision: "fixture-profile-v1",
      chain: chain.trust.chain,
      kind: "storage-write",
      operation: "create",
      writer: chain.owner,
      logicalAddress: chain.input.expect.logicalAddress,
      nativeAddress: chain.input.expect.nativeAddress!,
      expectedProgramName: chain.input.expect.expectedProgramName!,
      contentHash: "aa".repeat(32),
      nonce: 1,
      transactionHash: "bb".repeat(32),
    };
    const writeFacts = { status: { state: "included", blockNumber: 2879 }, row: null, finalResultFrom: "not-active" as const };

    // A pair missing (only 2 of 3 trusted pairs / extra blocks).
    const missingPairTrust: TrustedStart = { ...chain.trust, refreshBlocks: [pairOf(r2160), pairOf(r1440)] };
    const missingPairRaw = { ...chain.raw, refreshBlocks: [r2160, r1440] };
    expect(await checkedBlocks(missingPairRaw, missingPairTrust))
      .toEqual({ verdict: "unknown", reason: "validator-pool-unverified" });
    expect(await verifyStateEvidence(chain.input, missingPairRaw, missingPairTrust))
      .toMatchObject({ verdict: "unknown", reason: "validator-pool-unverified" });
    expect(await whatWriteDid(dummyWrite, writeFacts, { input: chain.input, raw: missingPairRaw, trust: missingPairTrust }))
      .toEqual({ did: "unknown", reason: "validator-pool-unverified" });

    // An extra block that nobody trusts is ignored and its peerlist is never read.
    const untrustedRaw = { ...chain.raw, refreshBlocks: [r2160, r1440, r720] };
    expect(await checkedBlocks(untrustedRaw, missingPairTrust))
      .toEqual({ verdict: "unknown", reason: "validator-pool-unverified" });
    expect(await verifyStateEvidence(chain.input, untrustedRaw, missingPairTrust))
      .toMatchObject({ verdict: "unknown", reason: "validator-pool-unverified" });

    // Wrong hash: extra block hash differs from trusted pair hash.
    const badHashBlock = makeRefreshBlock(720, ids, { tag: "other" });
    const fullPairs = [pairOf(r2160), pairOf(r1440), pairOf(r720)];
    const wrongHashTrust: TrustedStart = { ...chain.trust, refreshBlocks: fullPairs };
    const wrongHashRaw = { ...chain.raw, refreshBlocks: [r2160, r1440, badHashBlock] };
    expect(await checkedBlocks(wrongHashRaw, wrongHashTrust))
      .toEqual({ verdict: "invalid", reason: "evidence-contradictory" });
    expect(await verifyStateEvidence(chain.input, wrongHashRaw, wrongHashTrust))
      .toMatchObject({ verdict: "invalid", reason: "evidence-contradictory" });

    // Wrong hash: tampered contentBytes does not match raw.hash.
    const tampered = { ...r720, contentBytes: JSON.stringify({ number: 720, peerlist: ids, tag: "tampered" }) };
    expect(await checkedBlocks({ ...chain.raw, refreshBlocks: [r2160, r1440, tampered] }, wrongHashTrust))
      .toEqual({ verdict: "invalid", reason: "evidence-contradictory" });

    // Wrong height: pair height not a multiple of 720.
    expect(await checkedBlocks(untrustedRaw, { ...chain.trust, refreshBlocks: [{ height: 721, hash: r720.hash }] }))
      .toEqual({ verdict: "invalid", reason: "input-malformed" });

    // Wrong height: pair height above checkpoint.
    expect(await checkedBlocks(untrustedRaw, { ...chain.trust, refreshBlocks: [pairOf(r2880)] }))
      .toEqual({ verdict: "invalid", reason: "input-malformed" });

    // Wrong height: extra block content.number differs from raw.number.
    const mismatchedHeight = { number: 720, hash: r1440.hash, contentBytes: r1440.contentBytes };
    expect(await checkedBlocks({ ...chain.raw, refreshBlocks: [r2160, r1440, mismatchedHeight] }, wrongHashTrust))
      .toEqual({ verdict: "invalid", reason: "ancestry-broken" });

    // Wrong hash: pair at checkpoint height disagrees with checkpoint hash.
    const chainAt2880 = buildSignedChain({ validators, widePoolFrom: 0, startHeight: 2880, blockCount: 2 });
    expect(await checkedBlocks(
      chainAt2880.raw,
      { ...chainAt2880.trust, refreshBlocks: [{ height: 2880, hash: "ff".repeat(32) }] },
    )).toEqual({ verdict: "invalid", reason: "ancestry-broken" });

    // Fourth pair.
    const fourPairs = [pairOf(r2880), pairOf(r2160), pairOf(r1440), pairOf(r720)];
    expect(await checkedBlocks(untrustedRaw, { ...chain.trust, refreshBlocks: fourPairs }))
      .toEqual({ verdict: "invalid", reason: "input-too-large" });

    // Fourth extra block.
    const fourExtras = [r2880, r2160, r1440, r720];
    expect(await checkedBlocks({ ...chain.raw, refreshBlocks: fourExtras }, wrongHashTrust))
      .toEqual({ verdict: "invalid", reason: "input-too-large" });
    expect(stateFactsFromRaw({ ...chain.raw, refreshBlocks: fourExtras }, chain.trust.signing))
      .toEqual({ verdict: "invalid", reason: "input-too-large" });

    // Same block twice (in pairs and in extra blocks).
    expect(await checkedBlocks(untrustedRaw, { ...chain.trust, refreshBlocks: [pairOf(r720), pairOf(r720)] }))
      .toEqual({ verdict: "invalid", reason: "input-malformed" });
    expect(await checkedBlocks({ ...chain.raw, refreshBlocks: [r720, r720] }, wrongHashTrust))
      .toEqual({ verdict: "invalid", reason: "input-malformed" });
    expect(stateFactsFromRaw({ ...chain.raw, refreshBlocks: [r720, r720] }, chain.trust.signing))
      .toEqual({ verdict: "invalid", reason: "input-malformed" });

    // Damaged extra block (invalid JSON, non-object JSON, missing content.number, oversized single block).
    const badJsonBytes = "{not-json";
    expect(await checkedBlocks(
      { ...chain.raw, refreshBlocks: [{ number: 720, hash: sha256Hex(badJsonBytes), contentBytes: badJsonBytes }] },
      wrongHashTrust,
    )).toEqual({ verdict: "invalid", reason: "input-malformed" });
    const arrayJsonBytes = "[]";
    expect(await checkedBlocks(
      { ...chain.raw, refreshBlocks: [{ number: 720, hash: sha256Hex(arrayJsonBytes), contentBytes: arrayJsonBytes }] },
      wrongHashTrust,
    )).toEqual({ verdict: "invalid", reason: "input-malformed" });
    const noNumberBytes = JSON.stringify({ peerlist: ids });
    expect(await checkedBlocks(
      { ...chain.raw, refreshBlocks: [{ number: 720, hash: sha256Hex(noNumberBytes), contentBytes: noNumberBytes }] },
      wrongHashTrust,
    )).toEqual({ verdict: "unknown", reason: "proof-unverified" });
    const over64k = JSON.stringify({ number: 720, peerlist: ids, pad: "p".repeat(65_536) });
    expect(await checkedBlocks(
      { ...chain.raw, refreshBlocks: [{ number: 720, hash: sha256Hex(over64k), contentBytes: over64k }] },
      wrongHashTrust,
    )).toEqual({ verdict: "invalid", reason: "input-too-large" });

    // Sparse arrays refused.
    const sparseExtras = new Array<unknown>(1);
    expect(await checkedBlocks({ ...chain.raw, refreshBlocks: sparseExtras }, wrongHashTrust))
      .toEqual({ verdict: "invalid", reason: "input-malformed" });

    // Extra block bytes count toward total maxInputBytes (1,048,576).
    const blockCount = 17;
    const perBlockBytes = 61_650;
    const nearCap = buildSignedChain({
      validators,
      widePoolFrom: 0,
      startHeight: 2864,
      blockCount,
      extraPaddingBytes: () => perBlockBytes,
    });
    const historyBytes = nearCap.blocks.reduce((sum, b) => sum + Buffer.byteLength(b.contentBytes, "utf8"), 0);
    expect(historyBytes).toBeLessThanOrEqual(EVIDENCE_HARD_LIMITS.maxInputBytes);
    const padLen = EVIDENCE_HARD_LIMITS.maxInputBytes - historyBytes + 10;
    const pushingExtra = makeRefreshBlock(720, ids, { pad: "x".repeat(padLen) });
    expect(pushingExtra.contentBytes.length).toBeLessThanOrEqual(65_536);
    expect(stateFactsFromRaw({ ...nearCap.raw, refreshBlocks: [pushingExtra] }, nearCap.trust.signing))
      .toEqual({ verdict: "invalid", reason: "input-too-large" });
    expect(await checkedBlocks({ ...nearCap.raw, refreshBlocks: [pushingExtra] }, { ...nearCap.trust, refreshBlocks: [pairOf(pushingExtra)] }))
      .toEqual({ verdict: "invalid", reason: "input-too-large" });

    // Empty parent peerlist stays empty at 2880 when all three refresh blocks are held.
    // Refresh blocks name only [0,1,2] while validator 3 also signs; keeping parent empty uses all 4 active validators.
    const subsetIds = ids.slice(0, 3);
    const s720 = makeRefreshBlock(720, subsetIds);
    const s1440 = makeRefreshBlock(1440, subsetIds);
    const s2160 = makeRefreshBlock(2160, subsetIds);
    const emptyParent = buildSignedChain({
      validators,
      widePoolFrom: 0,
      startHeight: 2878,
      blockCount: 3,
      peerlistFor: (index) => (index === 1 ? [] : ids),
      signersFor: (index, _h, list) => (index === 2 ? [list[0]!, list[1]!, list[3]!] : list),
    });
    expect(Array.isArray(await checkedBlocks(
      { ...emptyParent.raw, refreshBlocks: [s2160, s1440, s720] },
      { ...emptyParent.trust, refreshBlocks: [pairOf(s2160), pairOf(s1440), pairOf(s720)] },
    ))).toBe(true);
    expect(await checkedBlocks(emptyParent.raw, emptyParent.trust))
      .toEqual({ verdict: "unknown", reason: "validator-pool-unverified" });

    // Minimal extra block (only number and peerlist) works when trusted; nothing else of it is read.
    const minimalOk = await checkedBlocks(
      { ...chain.raw, refreshBlocks: [r2160, r1440, r720] },
      wrongHashTrust,
    );
    expect(Array.isArray(minimalOk)).toBe(true);

    // Signer from earlier refresh list is counted at 2880 (and not if that refresh block is untrusted).
    const v5 = makeValidators(5);
    const [va, vb, vc, vd, ve] = v5 as [
      FixtureValidator, FixtureValidator, FixtureValidator, FixtureValidator, FixtureValidator,
    ];
    const e720 = makeRefreshBlock(720, [va, vb, vc, ve].map((v) => v.identity));
    const e1440 = makeRefreshBlock(1440, [va, vb, vc].map((v) => v.identity));
    const e2160 = makeRefreshBlock(2160, [va, vb, vc].map((v) => v.identity));
    const earlierSignerChain = buildSignedChain({
      validators: [va, vb, vc, vd, ve],
      shardSize: 5,
      widePoolFrom: 0,
      startHeight: 2878,
      blockCount: 3,
      peerlistFor: (index) => (index === 1 ? [va, vb, vc, vd] : [va, vb, vc, vd, ve]).map((v) => v.identity),
      signersFor: (index, _h, list) => (index === 2 ? [va, vb, vd, ve] : list),
    });
    expect(Array.isArray(await checkedBlocks(
      { ...earlierSignerChain.raw, refreshBlocks: [e2160, e1440, e720] },
      { ...earlierSignerChain.trust, refreshBlocks: [pairOf(e2160), pairOf(e1440), pairOf(e720)] },
    ))).toBe(true);
    // Missing e720 in trusted pairs (extra e720 is untrusted): must stop as validator-pool-unverified.
    expect(await checkedBlocks(
      { ...earlierSignerChain.raw, refreshBlocks: [e2160, e1440, e720] },
      { ...earlierSignerChain.trust, refreshBlocks: [pairOf(e2160), pairOf(e1440)] },
    )).toEqual({ verdict: "unknown", reason: "validator-pool-unverified" });
  });

  it("keeps checkpoint and refreshBlocks paired across catchUp stops, restarts, and startFor", async () => {
    const validators = makeValidators(4);
    const ids = validators.map((v) => v.identity);
    const rows = validators.map(validatorRowOf);
    const listHash = sha256Hex(fixtureJcs(rows));
    const signing: SigningRules = { shardSize: 4, commitLock: true, widePoolFrom: 0 };

    const r720 = makeRefreshBlock(720, ids);
    const r1440 = makeRefreshBlock(1440, ids);
    const r2160 = makeRefreshBlock(2160, ids);

    // Build 4 walks starting at 2875: 2875..2882 (crosses 2880), 2882..2889, 2889..2896, 2896..2903.
    const allBlocks: FixtureBlock[] = [];
    let prevHash = sha256Hex("prev-2874");
    for (let h = 2875; h <= 2903; h += 1) {
      const contentBytes = JSON.stringify({
        number: h,
        previousHash: prevHash,
        timestamp: 1_767_225_600 + h * 10,
        native_tables_hashes: { native_storage_programs: sha256Hex(`root-${h}`) },
        peerlist: ids,
        validator_set_hash: listHash,
        ordered_transactions: [],
      });
      const hash = sha256Hex(contentBytes);
      const round = h === 2875 ? null : 1;
      const signedMessage = round === null ? null : precommitMessage(h, round, hash, true);
      const signatures: Record<string, string> = {};
      if (signedMessage !== null) {
        for (const v of validators) signatures[v.identity] = signBlockMessage(v, signedMessage);
      }
      allBlocks.push({ number: h, hash, contentBytes, round, signedMessage, signatures });
      prevHash = hash;
    }
    const byHeight = new Map(allBlocks.map((b) => [b.number, b]));
    const block2880 = byHeight.get(2880)!;
    const walkEnds = [2882, 2889, 2896, 2903];
    const readWalk = async (from: number) => {
      const to = walkEnds.find((end) => end > from)!;
      const blocks = allBlocks.filter((b) => b.number >= from && b.number <= to).map((b) =>
        b.number === from ? { ...b, round: null, signedMessage: null, signatures: {} } : b,
      );
      return {
        blocks,
        validatorLists: [rows],
        refreshBlocks: [r2160, r1440, r720],
        reachedTip: to === 2903,
      };
    };

    const initialStart: TrustedStart = {
      chain: { genesisHash: sha256Hex("catchup-wide-pool") },
      checkpoint: { height: 2875, hash: byHeight.get(2875)!.hash },
      signing,
      refreshBlocks: [pairOf(r2160), pairOf(r1440), pairOf(r720)],
    };
    const expectedPairs = [pairOf(block2880), pairOf(r2160), pairOf(r1440)];

    // Stop after each saving step (1, 2, 3, 4) and resume from saved pair.
    for (let stopAfter = 1; stopAfter <= 4; stopAfter += 1) {
      const saved: SavedStart[] = [];
      const first = await catchUp({
        start: initialStart,
        read: readWalk,
        save: async (...args) => {
          if (args.length !== 1) throw new Error("expected one saved value");
          saved.push(args[0]);
          if (saved.length === stopAfter) throw new Error("stop-after-save");
        },
      });
      expect(saved).toHaveLength(stopAfter);
      expect(first.reachedTip).toBe(false);
      // Because save threw on step stopAfter, catchUp's returned checkpoint matches the previous save (or initialStart).
      if (stopAfter === 1) {
        expect(first.checkpoint).toEqual(initialStart.checkpoint);
        expect(first.refreshBlocks).toEqual(initialStart.refreshBlocks);
      } else {
        expect(first.checkpoint).toEqual(pairOf(byHeight.get(walkEnds[stopAfter - 2]!)!));
        expect(first.refreshBlocks).toEqual(saved[stopAfter - 2]!.refreshBlocks);
      }
      // Every committed save after crossing 2880 carries [2880, 2160, 1440].
      const lastSaved = saved[saved.length - 1]!;
      expect(lastSaved).toEqual(savedStart(initialStart.chain.genesisHash, pairOf(byHeight.get(walkEnds[stopAfter - 1]!)!), expectedPairs));

      if (lastSaved.height < 2903) {
        const resumedSaves: SavedStart[] = [];
        const resumed = await catchUp({
          start: startFor(initialStart.chain, signing, lastSaved),
          read: readWalk,
          save: async (value) => {
            resumedSaves.push(value);
          },
        });
        expect(resumed.reachedTip).toBe(true);
        expect(resumed.checkpoint.height).toBe(2903);
        expect(resumed.refreshBlocks).toEqual(expectedPairs);
        expect(resumedSaves.every((s) => JSON.stringify(s.refreshBlocks) === JSON.stringify(expectedPairs))).toBe(true);
      }
    }

    // A saved start without refreshBlocks is read as no pairs, and stops at the next multiple of 720.
    const chainNoPairs = buildSignedChain({ validators, widePoolFrom: 0, startHeight: 2878, blockCount: 3 });
    const noPairsStopped = await catchUp({
      start: chainNoPairs.trust,
      read: async () => ({
        blocks: chainNoPairs.raw.blocks,
        validatorLists: chainNoPairs.raw.validatorLists,
        refreshBlocks: [r2160, r1440, r720],
        reachedTip: true,
      }),
      save: async () => { throw new Error("must not save"); },
    });
    expect(noPairsStopped).toEqual({
      checkpoint: chainNoPairs.trust.checkpoint,
      reachedTip: false,
      stopped: { verdict: "unknown", reason: "validator-pool-unverified" },
    });

    // startFor never mixes release refreshBlocks with own checkpoint, or vice versa.
    const genesis = sha256Hex("startfor-pair-binding");
    const relPairs = [pairOf(r2160), pairOf(r1440), pairOf(r720)];
    const ownPairs = [pairOf(block2880), pairOf(r2160), pairOf(r1440)];
    mockRelease.blocks = [{ genesisHash: genesis, height: 2870, hash: sha256Hex("rel-2870"), refreshBlocks: relPairs }];
    const pickedRelease = startFor({ genesisHash: genesis }, signing, savedStart(genesis, { height: 2860, hash: sha256Hex("own-2860") }, ownPairs));
    expect(pickedRelease.checkpoint).toEqual({ height: 2870, hash: sha256Hex("rel-2870") });
    expect(pickedRelease.refreshBlocks).toEqual(relPairs);

    const pickedOwn = startFor({ genesisHash: genesis }, signing, savedStart(genesis, { height: 2885, hash: sha256Hex("own-2885") }, ownPairs));
    expect(pickedOwn.checkpoint).toEqual({ height: 2885, hash: sha256Hex("own-2885") });
    expect(pickedOwn.refreshBlocks).toEqual(ownPairs);

    const pickedOwnWithoutPairs = startFor({ genesisHash: genesis }, signing, { height: 2885, hash: sha256Hex("own-2885") });
    expect(pickedOwnWithoutPairs.checkpoint).toEqual({ height: 2885, hash: sha256Hex("own-2885") });
    expect(pickedOwnWithoutPairs.refreshBlocks).toBeUndefined();
    mockRelease.blocks = [];
  });

  it("uses only the pairs bound to this chain and checkpoint", async () => {
    const validators = makeValidators(4);
    const chain = buildSignedChain({
      validators, widePoolFrom: 0, startHeight: 2878, blockCount: 3,
      peerlistFor: () => validators.slice(0, 3).map((v) => v.identity),
      signersFor: (i) => [validators[0]!, validators[1]!, validators[i === 1 ? 2 : 3]!],
    });
    const { signing, checkpoint, chain: network } = chain.trust;
    const genesis = network.genesisHash;
    const extras = [2160, 1440, 720].map((h) => makeRefreshBlock(h, [chain.validators[3]!.identity]));
    const pairs = extras.map(pairOf);
    const saved = savedStart(genesis, checkpoint!, pairs);
    const load = (value: unknown) => startFor(network, signing, value as SavedStart);
    const batch = { ...chain.raw, refreshBlocks: extras };
    const accepted = load(JSON.parse(JSON.stringify(saved)));
    expect(accepted.refreshBlocks).toEqual(pairs);
    expect(await checkedBlocks(batch, accepted)).toHaveLength(3);
    const foreign = savedStart(genesis, checkpoint!, extras.map((b) => pairOf(makeRefreshBlock(b.number, []))));
    expect(await checkedBlocks({ ...chain.raw, refreshBlocks: extras.map((b) => makeRefreshBlock(b.number, [])) }, load(foreign)))
      .toEqual({ verdict: "unknown", reason: "proof-unverified" });
    const otherGenesis = sha256Hex("other-genesis");
    const plain = load(checkpoint);
    expect(plain.checkpoint).toEqual(checkpoint);
    expect(load({ ...saved, hash: saved.hash.toUpperCase() })).toEqual(accepted);
    for (const damaged of [
      { ...saved, digest: undefined }, { ...saved, digest: null }, { ...saved, digest: foreign.digest },
      { ...saved, digest: savedStart(genesis, { ...checkpoint!, height: 2877 }, pairs).digest },
      { ...saved, digest: savedStart(genesis, { ...checkpoint!, hash: sha256Hex("other-tip") }, pairs).digest },
      savedStart(otherGenesis, checkpoint!, pairs), { ...saved, genesisHash: otherGenesis },
      { ...saved, refreshBlocks: null }, { ...saved, refreshBlocks: { length: 3 } },
      { ...saved, refreshBlocks: [null] }, { ...saved, refreshBlocks: [{ height: 2160, hash: [pairs[0]!.hash] }] },
      { ...saved, refreshBlocks: pairs.slice(0, 2) }, { ...saved, refreshBlocks: [...pairs].reverse() },
    ]) {
      const start = load(damaged);
      expect(start).toEqual(plain);
      expect(start.refreshBlocks).toBeUndefined();
      expect(await checkedBlocks(batch, start)).toEqual({ verdict: "unknown", reason: "validator-pool-unverified" });
    }
    for (const malformed of [undefined, [], false, { ...saved, height: -1 }, { ...saved, height: 1.5 },
      { ...saved, hash: [saved.hash] }, { ...saved, hash: "bad" }, { ...saved, hash: { toString: 1 } }]) {
      expect(load(malformed).checkpoint).toBeNull();
    }
  });

  it("takes a contiguous prefix of the newest positive refresh heights from a save or release", () => {
    const genesisHash = sha256Hex("window-chain");
    const signing = { shardSize: 4, commitLock: true, widePoolFrom: 0 };
    const at = (height: number) => ({ height, hash: sha256Hex(String(height)) });
    const check = (height: number, pairs: KnownBlock[], valid: boolean) => {
      const checkpoint = at(height);
      const saved = savedStart(genesisHash, checkpoint, pairs);
      const own = startFor({ genesisHash }, signing, saved);
      mockRelease.blocks = [{ genesisHash, ...checkpoint, refreshBlocks: pairs }];
      const release = startFor({ genesisHash }, signing, null);
      mockRelease.blocks = [];
      for (const start of [own, release]) {
        expect(start.checkpoint).toEqual(checkpoint);
        expect(start.refreshBlocks).toEqual(valid ? pairs : undefined);
      }
    };
    check(2880, [at(2880), at(2160), at(1440)], true);
    check(3599, [at(2880)], true);
    check(3599, [at(2880), at(2160)], true);
    check(2880, [{ ...at(2880), hash: at(2879).hash }], false);
    check(2881, [at(2880), at(1440)], false);
    check(2881, [at(2160), at(1440), at(720)], false);
    check(2879, [at(2880)], false);
    check(2881, [at(2880), at(2160), at(1440), at(720)], false);
    check(2881, [at(2880), at(2880)], false);
    check(2881, [at(2880), { height: 2160, hash: "bad" }], false);
    check(720, [at(720), at(0)], false);
  });

  describe("restart from disk", () => {
    let dir: string;
    beforeAll(async () => {
      dir = mkdtempSync(join(tmpdir(), "evidence-"));
      await build({
        configFile: false,
        logLevel: "silent",
        build: {
          outDir: dir,
          minify: false,
          lib: {
            entry: join(import.meta.dirname, "fixtures/evidence-state/restart.mjs"),
            formats: ["es"],
            fileName: () => "restart.mjs",
          },
          rollupOptions: { external: ["node:fs"] },
        },
      });
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    it.each([1440, 720])("saves a lowercase genesis and only the current window at refresh height %i", (height) => {
      const path = join(dir, "window-" + height);
      const { blocks, validatorLists, trust } = buildSignedChain({
        validators: makeValidators(4), startHeight: 1441, blockCount: 3, widePoolFrom: 0,
      });
      const genesisHash = trust.chain.genesisHash;
      const pair = pairOf(makeRefreshBlock(height, []));
      const initial = { ...trust, chain: { ...trust.chain, genesisHash: genesisHash.toUpperCase() }, refreshBlocks: [pair] };
      const run = (killAt: number) => spawnSync(process.execPath, [join(dir, "restart.mjs")], {
        input: JSON.stringify({ initial, blocks, validatorLists, refreshBlocks: [], path, killAt }),
        encoding: "utf8",
      });
      const killed = run(1);
      expect(killed.signal, killed.stderr).toBe("SIGKILL");
      const checkpoint = pairOf(blocks[2]!);
      const pairs = height === 1440 ? [pair] : [];
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(savedStart(genesisHash, checkpoint, pairs));
      const resumed = run(0);
      expect(resumed.status, resumed.stderr).toBe(0);
      expect(JSON.parse(readFileSync(path + ".loaded", "utf8"))).toEqual({
        ...trust, chain: initial.chain, checkpoint, ...(pairs.length ? { refreshBlocks: pairs } : {}),
      });
    });

    it.each([1, 2, 3, 4])("resumes the exact checkpoint and pairs after process death at save %i", (stop) => {
      const path = join(dir, "start-" + stop);
      const { blocks, validatorLists, trust } = buildSignedChain({
        validators: makeValidators(4), startHeight: 2877, blockCount: 9, widePoolFrom: 0,
      });
      const refreshBlocks = [2160, 1440, 720].map((h) => makeRefreshBlock(h, []));
      const initial = { ...trust, refreshBlocks: refreshBlocks.map(pairOf) };
      const run = (killAt: number) => spawnSync(process.execPath, [join(dir, "restart.mjs")], {
        input: JSON.stringify({ initial, blocks, validatorLists, refreshBlocks, path, killAt }),
        encoding: "utf8",
      });
      const killed = run(stop);
      expect(killed.signal, killed.stderr).toBe("SIGKILL");
      const resumed = run(0);
      expect(resumed.status, resumed.stderr).toBe(0);
      const pairs = [pairOf(blocks[3]!), ...initial.refreshBlocks.slice(0, 2)];
      expect(JSON.parse(readFileSync(path + ".loaded", "utf8"))).toEqual({
        ...initial, checkpoint: pairOf(blocks[stop * 2]!), refreshBlocks: stop === 1 ? initial.refreshBlocks : pairs,
      });
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(savedStart(trust.chain.genesisHash, pairOf(blocks[8]!), pairs));
    });
  });

  it("removes a lowercase prefix before folding ordinary peer names", async () => {
    const validators = makeValidators(5);
    for (const prefix of ["0X", "0x", ""]) {
      const chain = buildSignedChain({
        validators, shardSize: 4, startHeight: 100, blockCount: 2,
        peerlistFor: () => validators.slice(0, 4).map((v) => prefix + normId(v.identity).toUpperCase()),
      });
      const result = await checkedBlocks(chain.raw, chain.trust);
      if (prefix === "0X") expect(result).toEqual({ verdict: "unknown", reason: "proof-unverified" });
      else expect(result).toHaveLength(2);
    }
  });

  it("matches lowercase peer names with exact validator addresses at refresh heights", async () => {
    const bare = makeValidators(5).map((v) => ({ ...v, identity: normId(v.identity) }));
    for (const widePoolFrom of [0, null, 2881]) {
      for (const prefix of ["", "0x"]) {
        const validators = bare.map((v) => ({ ...v, identity: prefix + v.identity }));
        for (const peerPrefix of ["0x", "0X", ""]) {
          const names = bare.map((v) => peerPrefix + v.identity.toUpperCase());
          const chain = buildSignedChain({
            validators, shardSize: 4, startHeight: 2879, blockCount: 2, widePoolFrom,
            peerlistFor: () => names.slice(0, 4),
          });
          const samples = [2160, 1440, 720].map((h) => makeRefreshBlock(h, []));
          const result = await checkedBlocks({ ...chain.raw, refreshBlocks: samples },
            { ...chain.trust, refreshBlocks: samples.map(pairOf) });
          if (peerPrefix.toLowerCase() === prefix) expect(result).toHaveLength(2);
          else expect(result).toEqual({ verdict: "unknown", reason: "proof-unverified" });
        }
      }
    }
    const chain = buildSignedChain({
      validators: bare, shardSize: 4, startHeight: 2879, blockCount: 2, widePoolFrom: 0,
      peerlistFor: () => bare.slice(0, 4).map((v) => v.identity),
    });
    for (const prefix of ["0x", "0X", ""]) {
      const samples = [2160, 1440, 720].map((h) => makeRefreshBlock(h, [prefix + bare[4]!.identity.toUpperCase()]));
      const result = await checkedBlocks({ ...chain.raw, refreshBlocks: samples },
        { ...chain.trust, refreshBlocks: samples.map(pairOf) });
      if (prefix === "") expect(result).toEqual({ verdict: "unknown", reason: "proof-unverified" });
      else expect(result).toHaveLength(2);
    }
  });

  it.each([720, 1440, 2160, 2880])("applies joins and exits across height %i", async (height) => {
    const validators = makeValidators(5);
    const before = validators.slice(0, 3);
    const during = [...before.slice(0, 2), { ...validators[3]!, validAt: height - 2 }];
    const after = [...before.slice(0, 2), { ...validators[4]!, validAt: height - 1 }];
    const samples = modelRefreshHeights(height).filter((h) => h > 0)
      .map((h) => makeRefreshBlock(h, [before[2]!.identity, during[2]!.identity]));
    for (const replaceAt of [null, height - 1, height, height + 1]) {
      const chain = buildSignedChain({
        validators: before, startHeight: height - 2, blockCount: 4, shardSize: 3, widePoolFrom: 2880,
        listAt: (i) => [before, during, after, after][i]!,
        signersFor: (_, h, active) => {
          if (h !== replaceAt) return active;
          return h === height - 1 ? during : h === height ? before : during;
        },
      });
      const result = await checkedBlocks({ ...chain.raw, refreshBlocks: samples },
        { ...chain.trust, refreshBlocks: samples.map(pairOf) });
      if (replaceAt === null) expect(result).toHaveLength(4);
      else expect(result).toEqual({ verdict: "unknown", reason: "proof-unverified" });
    }
  });

  it("never accepts a signer refused by the node model across 5,000 seeded chains", async () => {
    const rng = makeRng(0x7202880);
    const makePool = () => Array.from({ length: 8 }, (_, i) => makeValidator({}, ed25519KeyPair(i + 1)));
    const poolKeys = makePool();
    expect(poolKeys.map((v) => v.identity)).toEqual(makePool().map((v) => v.identity));
    const preSig = new Map<string, string>();
    const signCached = (v: FixtureValidator, msg: string): string => {
      const key = `${v.identity}:${msg}`;
      let sig = preSig.get(key);
      if (sig === undefined) {
        sig = signBlockMessage(v, msg);
        preSig.set(key, sig);
      }
      return sig;
    };

    const pickSubset = <T>(arr: readonly T[], count: number): T[] => {
      const copy = [...arr];
      const out: T[] = [];
      for (let i = 0; i < count && copy.length > 0; i += 1) {
        const idx = Math.floor(rng() * copy.length);
        out.push(copy.splice(idx, 1)[0]!);
      }
      return out;
    };

    const unknownCounts: Record<string, number> = {};
    let acceptedBoth = 0;
    let acceptedRefresh = 0;
    let smallerCommittee = 0;
    let modelRefusedBothRefused = 0;
    let falseAccepts = 0;
    let unexpectedDiffs = 0;

    const anchorHeights = [719, 720, 721, 1439, 1440, 1441, 2159, 2160, 2161, 2879, 2880, 2881, 3599, 3600, 3601];
    const wideFromChoices: readonly (number | null)[] = [0, 720, 721, 1440, 2160, 2880, 2881, null];

    const listCache = new Map<string, { rows: FixtureValidatorRow[]; hash: string }>();
    const rowsFor = (specs: ReadonlyArray<{ v: FixtureValidator; active: boolean; validAt: number }>) => {
      const rows = specs.map((s) => ({
        identity: s.v.identity,
        stake: s.v.stake,
        status: s.active ? "2" : "1",
        validAt: s.validAt,
      }));
      const key = JSON.stringify(rows);
      let cached = listCache.get(key);
      if (!cached) {
        cached = { rows, hash: sha256Hex(fixtureJcs(rows)) };
        listCache.set(key, cached);
      }
      return cached;
    };

    for (let i = 0; i < 5_000; i += 1) {
      // Exercise full committees and committees one seat short with complete samples, then vary all inputs.
      const complete = i < 3_000;
      const targetHeight = i < 2_500
        ? 720 * (4 + Math.floor(rng() * 3))
        : i < 4_000
          ? anchorHeights[i % anchorHeights.length]!
          : 720 * (1 + Math.floor(rng() * 6)) + ([-1, 0, 1][Math.floor(rng() * 3)]!);
      const widePoolFrom = complete ? 2880 : wideFromChoices[Math.floor(rng() * wideFromChoices.length)]!;
      const validatorCount = complete ? 4 + Math.floor(rng() * 5) : 1 + Math.floor(rng() * 7);
      const oneShort = complete && i % 5 === 4;
      const shardSize = complete ? validatorCount - 2 - Number(oneShort) : 1 + Math.floor(rng() * 6);
      const quorum = Math.floor((2 * shardSize) / 3) + 1;
      const universe = pickSubset(poolKeys, validatorCount);

      // Genesis set (for block 0 fallback in model).
      const genesisActive = new Set(pickSubset(universe, 1 + Math.floor(rng() * universe.length)).map((v) => v.identity));

      // Active set at parent minus 1 (max(h - 2, 0)). Somebody may have left (inactive or future validAt).
      const parentHeight = targetHeight - 1;
      const maxValidAt = Math.max(parentHeight - 1, 0);
      const validatorSpecs = universe.map((v, index) => {
        if (complete) {
          if (index === 0) return { v, active: false, validAt: 0 };
          if (index === 1) return { v, active: true, validAt: maxValidAt + 1 };
          return { v, active: true, validAt: index === 2 ? maxValidAt : 0 };
        }
        const leaveRoll = rng();
        if (leaveRoll < 0.15) return { v, active: false, validAt: 0 };
        if (leaveRoll < 0.25) return { v, active: true, validAt: maxValidAt + 1 };
        return { v, active: true, validAt: Math.floor(rng() * (maxValidAt + 1)) };
      });
      const listInfo = rowsFor(validatorSpecs);
      const activeSet = new Set(
        validatorSpecs.filter((s) => s.active && s.validAt <= maxValidAt).map((s) => s.v.identity),
      );

      const parentRoll = rng();
      const sampleOnly = complete && targetHeight >= 2880 && targetHeight % 720 === 0;
      const parent = complete
        ? universe.filter((_, index) => !sampleOnly || index !== 2)
        : parentRoll < 0.15
          ? []
          : pickSubset(universe, parentRoll < 0.4 ? Math.floor(rng() * quorum) : 1 + Math.floor(rng() * universe.length));
      const parentPeerlist = parent.map((v) => v.identity);

      // Earlier refresh blocks: full set in model, optionally missing some in SDK input.
      const needed = targetHeight > 0 && targetHeight % 720 === 0
        ? modelRefreshHeights(targetHeight).filter((s) => s > 0)
        : [];
      const modelRefresh = new Map<number, readonly string[]>();
      const sdkExtraBlocks: FixtureBlock[] = [];
      const sdkPairs: KnownBlock[] = [];
      for (const s of needed) {
        const list = rng() < 0.15
          ? []
          : pickSubset(universe, Math.floor(rng() * (universe.length + 1))).map((v) => v.identity);
        if (sampleOnly && s === needed[i % 3]) list.push(universe[2]!.identity);
        modelRefresh.set(s, list);
        if (complete || rng() < 0.85) {
          const blk = makeRefreshBlock(s, list);
          sdkExtraBlocks.push(blk);
          sdkPairs.push(pairOf(blk));
        }
      }
      // For non-refresh heights, occasionally include valid earlier refresh blocks to ensure they are harmlessly ignored.
      if (needed.length === 0 && rng() < 0.3) {
        const newest = Math.floor(parentHeight / 720) * 720;
        for (let j = 0; j < 3; j += 1) {
          const s = newest - j * 720;
          if (s < 1 || s === parentHeight) break;
          const blk = makeRefreshBlock(s, pickSubset(universe, Math.floor(rng() * (universe.length + 1))).map((v) => v.identity));
          sdkExtraBlocks.push(blk);
          sdkPairs.push(pairOf(blk));
        }
      }

      // Compute node model pool and draw a committee of shardSize.
      const modelPool = modelPoolFor({
        height: targetHeight,
        widePoolFrom,
        parentPeerlist,
        refreshPeerlists: modelRefresh,
        genesisActive,
        activeAtParentMinus1: activeSet,
        shardSize,
      });
      const modelCommittee = new Set(pickSubset(modelPool, Math.min(modelPool.length, shardSize)));

      // Pick signers from universe (may include undrawn members, left validators, or drawn members).
      const signerCount = Math.floor(rng() * (universe.length + 1));
      const signers = complete
        ? universe.filter((v) => modelCommittee.has(v.identity)).slice(0, quorum)
        : pickSubset(universe, signerCount);
      let drawnValid = 0;
      for (const signer of signers) {
        if (modelCommittee.has(signer.identity)) drawnValid += 1;
      }
      const modelAccepted = modelPool.length > 0 && drawnValid >= quorum;

      // Build 2-block walk [parent, targetHeight].
      const parentContent = JSON.stringify({
        number: parentHeight,
        previousHash: sha256Hex(`prev-${parentHeight}`),
        timestamp: 1_767_225_600 + parentHeight * 10,
        native_tables_hashes: { native_storage_programs: "00".repeat(32) },
        peerlist: parentPeerlist,
        validator_set_hash: listInfo.hash,
        ordered_transactions: [],
      });
      const parentHash = sha256Hex(parentContent);
      const targetContent = JSON.stringify({
        number: targetHeight,
        previousHash: parentHash,
        timestamp: 1_767_225_600 + targetHeight * 10,
        native_tables_hashes: { native_storage_programs: "00".repeat(32) },
        peerlist: [],
        validator_set_hash: listInfo.hash,
        ordered_transactions: [],
      });
      const targetHash = sha256Hex(targetContent);
      const signedMessage = precommitMessage(targetHeight, 1, targetHash, true);
      const signatures: Record<string, string> = {};
      for (const signer of signers) signatures[signer.identity] = signCached(signer, signedMessage);

      const blocks: FixtureBlock[] = [
        { number: parentHeight, hash: parentHash, contentBytes: parentContent, round: null, signedMessage: null, signatures: {} },
        { number: targetHeight, hash: targetHash, contentBytes: targetContent, round: 1, signedMessage, signatures },
      ];
      const verdict = await runWalkVerdict(
        blocks,
        [listInfo.rows],
        { shardSize, commitLock: true, widePoolFrom },
        sdkExtraBlocks,
        sdkPairs,
        { height: parentHeight, hash: parentHash },
      );

      if (complete) {
        expect(modelPool.length).toBe(shardSize + Number(oneShort));
        expect(modelAccepted).toBe(true);
        if (oneShort) {
          expect(verdict).toEqual({ verdict: "unknown", reason: "proof-unverified" });
          smallerCommittee += 1;
        } else {
          expect(verdict.verdict).toBe("accepted");
          if (sampleOnly) acceptedRefresh += 1;
        }
      }
      if (verdict.verdict === "accepted") {
        if (!modelAccepted) {
          falseAccepts += 1;
        } else {
          acceptedBoth += 1;
        }
      } else if (modelAccepted) {
        if (verdict.verdict === "unknown") {
          unknownCounts[verdict.reason] = (unknownCounts[verdict.reason] ?? 0) + 1;
        } else {
          if (unexpectedDiffs < 5) {
            console.error("UNEXPECTED", { i, targetHeight, parentHeight, widePoolFrom, shardSize, verdict, sdkPairs: sdkPairs.map((p) => p.height) });
          }
          unexpectedDiffs += 1;
        }
      } else {
        modelRefusedBothRefused += 1;
      }
    }

    expect(falseAccepts).toBe(0);
    expect(unexpectedDiffs).toBe(0);
    expect(acceptedBoth).toBeGreaterThanOrEqual(2_000);
    expect(acceptedRefresh).toBeGreaterThanOrEqual(2_000);
    expect(smallerCommittee).toBe(600);
    expect(modelRefusedBothRefused).toBeGreaterThan(0);
    // Every unknown where the model accepted must have one of the two named reasons.
    for (const reason of Object.keys(unknownCounts)) {
      expect(["validator-pool-unverified", "proof-unverified"]).toContain(reason);
    }
    expect(Object.values(unknownCounts).reduce((a, b) => a + b, 0)).toBeGreaterThan(0);
    console.info(
      `wide-pool-model(5000): acceptedBoth=${acceptedBoth} acceptedRefresh=${acceptedRefresh} smaller=${smallerCommittee} bothRefused=${modelRefusedBothRefused} falseAccepts=${falseAccepts} unexpectedDiffs=${unexpectedDiffs} unknown=${JSON.stringify(unknownCounts)}`,
    );
  }, 60_000);
});
