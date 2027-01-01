import { sha256Hex } from "../../canonical/hash.js";
import { deepFreeze } from "../../internal/deepFreeze.js";
import { isRecord } from "../../internal/isRecord.js";
import type { ExpectedDemosChainIdentity } from "../SubstrateAdapter.js";
import { RELEASE_BLOCKS } from "./releaseBlocks.js";
import { WIDE_POOL_DEPTH, WIDE_POOL_INTERVAL_BLOCKS, isWidePoolHeight } from "./history.js";
import type { CheckedBlock } from "./history.js";
import { checkedBlocks } from "./state.js";
import type { RawStateProofBundle } from "./state.js";
import { EVIDENCE_HARD_LIMITS } from "./types.js";
import type { EvidenceReason, SigningRules, TrustedStart } from "./types.js";

export { RELEASE_BLOCKS };

export interface KnownBlock {
  readonly height: number;
  readonly hash: string;
}

export interface SavedStart extends KnownBlock {
  readonly genesisHash: string;
  readonly refreshBlocks: readonly KnownBlock[];
  readonly digest: string;
}

const isKnownBlock = (value: unknown): value is KnownBlock =>
  isRecord(value) && Number.isSafeInteger(value.height) && (value.height as number) >= 0
  && typeof value.hash === "string" && /^[0-9a-f]{64}$/i.test(value.hash);

function refreshWindow(checkpoint: KnownBlock, list: unknown): readonly KnownBlock[] | null {
  if (!Array.isArray(list) || list.length > WIDE_POOL_DEPTH) return null;
  let height = checkpoint.height - checkpoint.height % WIDE_POOL_INTERVAL_BLOCKS;
  const pairs: KnownBlock[] = [];
  for (const entry of list) {
    if (height < 1 || !isKnownBlock(entry) || entry.height !== height) return null;
    const hash = entry.hash.toLowerCase();
    if (height === checkpoint.height && hash !== checkpoint.hash) return null;
    pairs.push({ height, hash });
    height -= WIDE_POOL_INTERVAL_BLOCKS;
  }
  return pairs;
}

// Detects mixed or damaged values. Anyone who can write this installation's files can also recompute the digest.
function startDigest(genesisHash: string, checkpoint: KnownBlock, pairs: readonly KnownBlock[]): string {
  return sha256Hex(JSON.stringify([
    "dacs-saved-start-v1", genesisHash, checkpoint.height, checkpoint.hash, pairs.map(({ height, hash }) => [height, hash]),
  ]));
}

/** A bare checkpoint has no window. A saved window must match its entire record. */
export function savedRefreshBlocks(genesis: string, own: KnownBlock & Partial<SavedStart>): readonly KnownBlock[] | null {
  if (!("refreshBlocks" in own) && !("digest" in own)) return [];
  if (own.genesisHash !== genesis) return null;
  const checkpoint = { height: own.height, hash: own.hash.toLowerCase() };
  const pairs = refreshWindow(checkpoint, own.refreshBlocks);
  return pairs && own.digest === startDigest(genesis, checkpoint, pairs) ? pairs : null;
}

export function advanceStart(trust: TrustedStart, checked: readonly CheckedBlock[]): SavedStart {
  const genesisHash = trust.chain.genesisHash.toLowerCase();
  const current = refreshWindow(trust.checkpoint!, trust.refreshBlocks) ?? [];
  const byHeight = new Map<number, KnownBlock>();
  for (const entry of current) {
    byHeight.set(entry.height, { height: entry.height, hash: entry.hash.toLowerCase() });
  }
  for (let i = 1; i < checked.length; i += 1) {
    const block = checked[i]!;
    if (isWidePoolHeight(block.number)) {
      byHeight.set(block.number, { height: block.number, hash: block.hash });
    }
  }
  const last = checked[checked.length - 1]!;
  const checkpoint = { height: last.number, hash: last.hash };
  const refreshBlocks = [...byHeight.values()].sort((a, b) => b.height - a.height).slice(0, WIDE_POOL_DEPTH);
  return deepFreeze({ ...checkpoint, genesisHash, refreshBlocks, digest: startDigest(genesisHash, checkpoint, refreshBlocks) });
}

/**
 * Where a check starts: this installation's own last checked block when it is above the block of the release; else
 * the block of the release. `checkpoint` is `null` when neither is for this chain. Refresh block pairs always stay
 * bound to the selected checkpoint.
 */
export function startFor(
  chain: Readonly<ExpectedDemosChainIdentity>,
  signing: Readonly<SigningRules>,
  own: KnownBlock | SavedStart | null,
): TrustedStart {
  const genesis = chain.genesisHash.toLowerCase();
  const release = RELEASE_BLOCKS.find((entry) => entry.genesisHash.toLowerCase() === genesis);
  let checkpoint: KnownBlock | null = null;
  let refreshBlocks: readonly KnownBlock[] = [];
  if (isKnownBlock(own) && (release === undefined || own.height > release.height)) {
    checkpoint = { height: own.height, hash: own.hash.toLowerCase() };
    refreshBlocks = savedRefreshBlocks(genesis, own) ?? [];
  } else if (release !== undefined) {
    checkpoint = { height: release.height, hash: release.hash.toLowerCase() };
    refreshBlocks = refreshWindow(checkpoint, release.refreshBlocks) ?? [];
  }
  return deepFreeze({
    chain: { ...chain },
    checkpoint,
    signing: { ...signing },
    ...(refreshBlocks.length > 0 ? { refreshBlocks } : {}),
  });
}

export interface CatchUp {
  readonly checkpoint: KnownBlock;
  readonly refreshBlocks?: readonly KnownBlock[];
  readonly reachedTip: boolean;
  readonly stopped?: { readonly verdict: "unknown" | "invalid" | "unsupported"; readonly reason: EvidenceReason };
}

/**
 * Reads on in walks until the node's newest block. After each walk it awaits `save` with the last checked block and
 * its matching refresh block pairs together, and only then starts the next one. With `maxWalks` it stops after so many.
 * It rejects only with the reason of `signal`.
 */
export async function catchUp(input: Readonly<{
  read: (from: number, count: number) => Promise<Readonly<Pick<RawStateProofBundle, "blocks" | "validatorLists" | "refreshBlocks">> & { readonly reachedTip: boolean }>;
  start: TrustedStart;
  save: (start: SavedStart) => Promise<void>;
  maxWalks?: number;
  signal?: AbortSignal;
}>): Promise<CatchUp> {
  if (input.start.checkpoint === null) {
    return {
      checkpoint: { height: 0, hash: "" },
      reachedTip: false,
      stopped: { verdict: "unknown", reason: "proof-unverified" },
    };
  }
  let current: KnownBlock = { height: input.start.checkpoint.height, hash: input.start.checkpoint.hash.toLowerCase() };
  let currentRefreshBlocks = refreshWindow(current, input.start.refreshBlocks) ?? [];
  const withRefresh = (result: Omit<CatchUp, "refreshBlocks">): CatchUp =>
    currentRefreshBlocks.length > 0
      ? { ...result, refreshBlocks: currentRefreshBlocks }
      : result;
  const maxWalks = input.maxWalks ?? Number.POSITIVE_INFINITY;
  for (let walk = 0; ; walk += 1) {
    if (input.signal?.aborted) throw input.signal.reason;
    if (walk >= maxWalks) {
      return withRefresh({
        checkpoint: current,
        reachedTip: false,
        stopped: { verdict: "unknown", reason: "evidence-unavailable" },
      });
    }
    let batch: Readonly<Pick<RawStateProofBundle, "blocks" | "validatorLists" | "refreshBlocks">> & { readonly reachedTip: boolean };
    try {
      batch = await input.read(current.height, EVIDENCE_HARD_LIMITS.maxHistoryBlocks);
    } catch {
      if (input.signal?.aborted) throw input.signal.reason;
      return withRefresh({
        checkpoint: current,
        reachedTip: false,
        stopped: { verdict: "unknown", reason: "evidence-unavailable" },
      });
    }
    if (input.signal?.aborted) throw input.signal.reason;
    if (!isRecord(batch)) {
      return withRefresh({
        checkpoint: current,
        reachedTip: false,
        stopped: { verdict: "unknown", reason: "evidence-unavailable" },
      });
    }
    if (batch.reachedTip === true && Array.isArray(batch.blocks) && batch.blocks.length === 1) {
      const only: unknown = batch.blocks[0];
      if (isRecord(only) && only.number === current.height && only.hash === current.hash) {
        return withRefresh({ checkpoint: current, reachedTip: true });
      }
    }
    const trust = {
      ...input.start,
      checkpoint: current,
      refreshBlocks: currentRefreshBlocks,
    };
    const checked = await checkedBlocks(batch, trust);
    if (!Array.isArray(checked)) {
      return withRefresh({
        checkpoint: current,
        reachedTip: false,
        stopped: checked as { readonly verdict: "unknown" | "invalid" | "unsupported"; readonly reason: EvidenceReason },
      });
    }
    const next = advanceStart(trust, checked);
    try {
      await input.save(next);
    } catch {
      if (input.signal?.aborted) throw input.signal.reason;
      return withRefresh({
        checkpoint: current,
        reachedTip: false,
        stopped: { verdict: "unknown", reason: "evidence-unavailable" },
      });
    }
    current = { height: next.height, hash: next.hash };
    currentRefreshBlocks = next.refreshBlocks;
    if (input.signal?.aborted) throw input.signal.reason;
    if (batch.reachedTip === true) {
      return withRefresh({ checkpoint: current, reachedTip: true });
    }
  }
}
