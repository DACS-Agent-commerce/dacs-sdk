import { deepFreeze } from "../../internal/deepFreeze.js";
import { isRecord } from "../../internal/isRecord.js";
import type { ExpectedDemosChainIdentity } from "../SubstrateAdapter.js";
import { RELEASE_BLOCKS } from "./releaseBlocks.js";
import { WIDE_POOL_DEPTH, isWidePoolHeight } from "./history.js";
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

const isKnownBlock = (value: KnownBlock | null): value is KnownBlock =>
  value !== null && Number.isSafeInteger(value.height) && value.height >= 0 && /^[0-9a-f]{64}$/i.test(value.hash);

function copyRefreshBlocks(list: readonly KnownBlock[] | undefined): readonly KnownBlock[] {
  if (list === undefined || list.length === 0) return Object.freeze([]);
  const out = list.map((entry) =>
    isRecord(entry) && Number.isSafeInteger(entry.height) && typeof entry.hash === "string"
      ? { height: entry.height, hash: entry.hash.toLowerCase() }
      : entry,
  );
  return Object.freeze(out);
}

function advanceRefreshBlocks(current: readonly KnownBlock[], checked: readonly CheckedBlock[]): readonly KnownBlock[] {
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
  return deepFreeze([...byHeight.values()].sort((a, b) => b.height - a.height).slice(0, WIDE_POOL_DEPTH));
}

/**
 * Where a check starts: this installation's own last checked block when it is above the block of the release; else
 * the block of the release. `checkpoint` is `null` when neither is for this chain. Refresh block pairs always stay
 * bound to the selected checkpoint.
 */
export function startFor(
  chain: Readonly<ExpectedDemosChainIdentity>,
  signing: Readonly<SigningRules>,
  own: KnownBlock | null,
  ownRefreshBlocks?: readonly KnownBlock[],
): TrustedStart {
  const genesis = chain.genesisHash.toLowerCase();
  const release = RELEASE_BLOCKS.find((entry) => entry.genesisHash.toLowerCase() === genesis);
  const validOwn = isKnownBlock(own) ? { height: own.height, hash: own.hash.toLowerCase() } : null;
  let checkpoint: KnownBlock | null = null;
  let refreshBlocks: readonly KnownBlock[] = [];
  if (release !== undefined) {
    if (validOwn !== null && validOwn.height > release.height) {
      checkpoint = validOwn;
      refreshBlocks = copyRefreshBlocks(ownRefreshBlocks);
    } else {
      checkpoint = { height: release.height, hash: release.hash.toLowerCase() };
      refreshBlocks = copyRefreshBlocks(release.refreshBlocks);
    }
  } else if (validOwn !== null) {
    checkpoint = validOwn;
    refreshBlocks = copyRefreshBlocks(ownRefreshBlocks);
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
  save: (block: KnownBlock, refreshBlocks?: readonly KnownBlock[]) => Promise<void>;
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
  let currentRefreshBlocks: readonly KnownBlock[] = input.start.refreshBlocks === undefined
    ? Object.freeze([])
    : Array.isArray(input.start.refreshBlocks)
      ? copyRefreshBlocks(input.start.refreshBlocks)
      : (input.start.refreshBlocks as readonly KnownBlock[]);
  const withRefresh = (result: Omit<CatchUp, "refreshBlocks">): CatchUp =>
    Array.isArray(currentRefreshBlocks) && currentRefreshBlocks.length > 0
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
    const checked = await checkedBlocks(batch, {
      ...input.start,
      checkpoint: current,
      ...(input.start.refreshBlocks !== undefined || (Array.isArray(currentRefreshBlocks) && currentRefreshBlocks.length > 0)
        ? { refreshBlocks: currentRefreshBlocks }
        : {}),
    });
    if (!Array.isArray(checked)) {
      return withRefresh({
        checkpoint: current,
        reachedTip: false,
        stopped: checked as { readonly verdict: "unknown" | "invalid" | "unsupported"; readonly reason: EvidenceReason },
      });
    }
    const last = checked[checked.length - 1]!;
    const next: KnownBlock = { height: last.number, hash: last.hash };
    const nextRefreshBlocks = advanceRefreshBlocks(currentRefreshBlocks, checked);
    try {
      await input.save(next, nextRefreshBlocks);
    } catch {
      if (input.signal?.aborted) throw input.signal.reason;
      return withRefresh({
        checkpoint: current,
        reachedTip: false,
        stopped: { verdict: "unknown", reason: "evidence-unavailable" },
      });
    }
    current = next;
    currentRefreshBlocks = nextRefreshBlocks;
    if (input.signal?.aborted) throw input.signal.reason;
    if (batch.reachedTip === true) {
      return withRefresh({ checkpoint: current, reachedTip: true });
    }
  }
}
