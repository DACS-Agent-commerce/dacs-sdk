import { deepFreeze } from "../../internal/deepFreeze.js";
import { isRecord } from "../../internal/isRecord.js";
import type { ExpectedDemosChainIdentity } from "../SubstrateAdapter.js";
import { checkedBlocks } from "./state.js";
import type { RawStateProofBundle } from "./state.js";
import { EVIDENCE_HARD_LIMITS } from "./types.js";
import type { EvidenceReason, SigningRules, TrustedStart } from "./types.js";

export interface KnownBlock {
  readonly height: number;
  readonly hash: string;
}

/** The block that this release starts from, one for each chain. Never read from a message, a file or a node. */
export const RELEASE_BLOCKS: readonly (KnownBlock & { readonly genesisHash: string })[] = deepFreeze([]);

const isKnownBlock = (value: KnownBlock | null): value is KnownBlock =>
  value !== null && Number.isSafeInteger(value.height) && value.height >= 0 && /^[0-9a-f]{64}$/i.test(value.hash);

/**
 * Where a check starts: this installation's own last checked block when it is above the block of the release; else
 * the block of the release. `checkpoint` is `null` when neither is for this chain.
 */
export function startFor(
  chain: Readonly<ExpectedDemosChainIdentity>,
  signing: Readonly<SigningRules>,
  own: KnownBlock | null,
): TrustedStart {
  const genesis = chain.genesisHash.toLowerCase();
  const release = RELEASE_BLOCKS.find((entry) => entry.genesisHash.toLowerCase() === genesis);
  const validOwn = isKnownBlock(own) ? { height: own.height, hash: own.hash.toLowerCase() } : null;
  let checkpoint: KnownBlock | null = null;
  if (release !== undefined) {
    checkpoint = validOwn !== null && validOwn.height > release.height
      ? validOwn
      : { height: release.height, hash: release.hash.toLowerCase() };
  } else if (validOwn !== null) {
    checkpoint = validOwn;
  }
  return deepFreeze({
    chain: { ...chain },
    checkpoint,
    signing: { ...signing },
  });
}

export interface CatchUp {
  readonly checkpoint: KnownBlock;
  readonly reachedTip: boolean;
  readonly stopped?: { readonly verdict: "unknown" | "invalid" | "unsupported"; readonly reason: EvidenceReason };
}

/**
 * Reads on in walks until the node's newest block. After each walk it awaits `save` with the last checked block, and
 * only then starts the next one. With `maxWalks` it stops after so many. It rejects only with the reason of `signal`.
 */
export async function catchUp(input: Readonly<{
  read: (from: number, count: number) => Promise<Readonly<Pick<RawStateProofBundle, "blocks" | "validatorLists">> & { readonly reachedTip: boolean }>;
  start: TrustedStart;
  save: (block: KnownBlock) => Promise<void>;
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
  const maxWalks = input.maxWalks ?? Number.POSITIVE_INFINITY;
  for (let walk = 0; ; walk += 1) {
    if (input.signal?.aborted) throw input.signal.reason;
    if (walk >= maxWalks) {
      return {
        checkpoint: current,
        reachedTip: false,
        stopped: { verdict: "unknown", reason: "evidence-unavailable" },
      };
    }
    let batch: Readonly<Pick<RawStateProofBundle, "blocks" | "validatorLists">> & { readonly reachedTip: boolean };
    try {
      batch = await input.read(current.height, EVIDENCE_HARD_LIMITS.maxHistoryBlocks);
    } catch {
      if (input.signal?.aborted) throw input.signal.reason;
      return {
        checkpoint: current,
        reachedTip: false,
        stopped: { verdict: "unknown", reason: "evidence-unavailable" },
      };
    }
    if (input.signal?.aborted) throw input.signal.reason;
    if (!isRecord(batch)) {
      return {
        checkpoint: current,
        reachedTip: false,
        stopped: { verdict: "unknown", reason: "evidence-unavailable" },
      };
    }
    if (batch.reachedTip === true && Array.isArray(batch.blocks) && batch.blocks.length === 1) {
      const only: unknown = batch.blocks[0];
      if (isRecord(only) && only.number === current.height && only.hash === current.hash) {
        return { checkpoint: current, reachedTip: true };
      }
    }
    const checked = await checkedBlocks(batch, { ...input.start, checkpoint: current });
    if (!Array.isArray(checked)) {
      return { checkpoint: current, reachedTip: false, stopped: checked as { readonly verdict: "unknown" | "invalid" | "unsupported"; readonly reason: EvidenceReason } };
    }
    const last = checked[checked.length - 1]!;
    const next: KnownBlock = { height: last.number, hash: last.hash };
    try {
      await input.save(next);
    } catch {
      if (input.signal?.aborted) throw input.signal.reason;
      return {
        checkpoint: current,
        reachedTip: false,
        stopped: { verdict: "unknown", reason: "evidence-unavailable" },
      };
    }
    current = next;
    if (input.signal?.aborted) throw input.signal.reason;
    if (batch.reachedTip === true) {
      return { checkpoint: current, reachedTip: true };
    }
  }
}
