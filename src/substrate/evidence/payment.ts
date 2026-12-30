import { admitRawJson } from "../../canonical/rawJson.js";
import { confirmedResult } from "./receipt.js";
import { isRecord } from "../../internal/isRecord.js";
import type { ExpectedDemosChainIdentity } from "../SubstrateAdapter.js";
import { advanceStart, savedRefreshBlocks, startFor } from "./start.js";
import type { KnownBlock, SavedStart } from "./start.js";
import { checkedBlocks } from "./state.js";
import type { RawStateProofBundle } from "./state.js";
import { EVIDENCE_HARD_LIMITS } from "./types.js";
import type { EvidenceReason, SigningRules, TrustedStart } from "./types.js";

type ResultRead = { source: import("./demosSource.js").Source; signal?: AbortSignal | undefined };
type RawWalk = Readonly<Pick<RawStateProofBundle, "blocks" | "validatorLists" | "refreshBlocks">>;

/** A locally checked block saved before the payment could exist. */
export interface ProofStart extends KnownBlock {
  readonly genesisHash: string;
  readonly refreshBlocks?: readonly KnownBlock[];
  readonly digest?: string;
}

export type PaymentInclusion =
  | { readonly state: "listed"; readonly txHash: string; readonly block: KnownBlock }
  | { readonly state: "not-listed" }
  | { readonly state: "further"; readonly last: SavedStart }
  | { readonly state: "not-checked"; readonly verdict: "unknown" | "invalid" | "unsupported"; readonly reason: EvidenceReason };

const isHash = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const isHeight = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const notChecked = (reason: EvidenceReason): PaymentInclusion => ({ state: "not-checked", verdict: "unknown", reason });

function paymentBlock(chain: Readonly<ExpectedDemosChainIdentity>, value: unknown): value is ProofStart {
  return isRecord(value) && value.genesisHash === chain.genesisHash && isHeight(value.height) && isHash(value.hash);
}

/** Classifies the saved advance independently of the current payment height. */
export function paymentProgressStatus(
  chain: Readonly<ExpectedDemosChainIdentity>, reached: unknown,
): "none" | "whole" | "damaged" {
  if (reached === null || reached === undefined) return "none";
  return paymentBlock(chain, reached) && savedRefreshBlocks(chain.genesisHash, reached) !== null ? "whole" : "damaged";
}

function atBlock({ chain, signing }: TrustedStart, block: KnownBlock | null, refreshBlocks?: readonly KnownBlock[]): TrustedStart {
  return {
    chain, signing, checkpoint: block && { height: block.height, hash: block.hash },
    ...(refreshBlocks?.length ? { refreshBlocks } : {}),
  };
}

/** A newer checkpoint is useful only if the walk can still check the payment block itself. */
export function trustFrom(
  chain: Readonly<ExpectedDemosChainIdentity>, signing: Readonly<SigningRules>,
  saved: Readonly<ProofStart> | null, reached: Readonly<ProofStart> | null, blockNumber: number,
): TrustedStart {
  const release = startFor(chain, signing, null);
  if (!paymentBlock(chain, saved)) return atBlock(release, null);
  const best = reached && paymentProgressStatus(chain, reached) === "whole"
    && reached.height > saved.height && reached.height < blockNumber ? reached : saved;
  const checkpoint = release.checkpoint;
  if (checkpoint && checkpoint.height > best.height && checkpoint.height < blockNumber) return release;
  return atBlock(release, best, savedRefreshBlocks(chain.genesisHash, best) ?? []);
}

/** Checks inclusion only. Execution of the payment is a separate question. */
export async function paymentInCheckedBlock({ txHash, blockNumber, raw, trust }: Readonly<{
  txHash: string; blockNumber: number; raw: RawWalk; trust: Readonly<TrustedStart>;
}>, result?: ResultRead): Promise<PaymentInclusion> {
  const start = trust.checkpoint;
  if (!start) return notChecked("proof-unverified");
  if (!isHash(txHash) || !isHeight(blockNumber) || blockNumber <= start.height) return { state: "not-listed" };
  const blocks = await checkedBlocks(raw, trust);
  if ("verdict" in blocks) return { state: "not-checked", verdict: blocks.verdict, reason: blocks.reason };
  const block = blocks.find(b => b.number === blockNumber);
  if (block) {
    // Without a readable list the block says nothing about the payment.
    if (block.transactions === null) return notChecked("proof-unverified");
    const times = block.transactions.filter(hash => hash === txHash).length;
    if (times === 1 && result) {
      try {
        const room = EVIDENCE_HARD_LIMITS.maxInputBytes - new TextEncoder().encode(JSON.stringify(raw)).byteLength;
        if (room <= 0) return notChecked("input-too-large");
        const proof = await result.source.fetch({ ask: "result", hash: txHash }, result.signal ? { signal: result.signal } : {});
        const response = proof.replies[0];
        if (!proof.complete || proof.replies.length !== 1 || response?.httpStatus !== 200) return notChecked("evidence-unavailable");
        if (response.bytes.byteLength > room) return notChecked("input-too-large");
        const reply = admitRawJson(response.bytes, { maxBytes: room });
        if (!isRecord(reply) || reply.result !== 200 || !confirmedResult(blocks, txHash, blockNumber, reply.response)) return notChecked("proof-unverified");
      } catch {
        result.signal?.throwIfAborted();
        return notChecked("evidence-unavailable");
      }
    }
    return times === 1 ? { state: "listed", txHash, block: { height: block.number, hash: block.hash } } : { state: "not-listed" };
  }
  const last = blocks.at(-1);
  return last && last.number > start.height && last.number < blockNumber
    ? { state: "further", last: advanceStart(trust, blocks) } : notChecked("evidence-unavailable");
}

/** Reports each checked advance below the target so a later lookup can resume there. */
export async function provePayment({ read, start, txHash, blockNumber, onReached, signal, result }: Readonly<{
  result?: ResultRead;
  read: (from: number, count: number) => Promise<RawWalk>; start: TrustedStart; txHash: string; blockNumber: number;
  onReached?: (block: SavedStart) => void; signal?: AbortSignal;
}>): Promise<PaymentInclusion> {
  let trust = start;
  const { maxHistoryWalks, maxHistoryBlocks } = EVIDENCE_HARD_LIMITS;
  try {
    for (let walk = 0; walk < maxHistoryWalks; walk += 1) {
      signal?.throwIfAborted();
      const from = trust.checkpoint;
      if (!from) return notChecked("proof-unverified");
      if (!isHash(txHash) || !isHeight(blockNumber) || blockNumber <= from.height) return { state: "not-listed" };
      const distance = blockNumber - from.height, count = distance + (result ? 2 : 1);
      const raw = await read(from.height, Math.min(maxHistoryBlocks, result && count > maxHistoryBlocks ? distance : count));
      signal?.throwIfAborted();
      const found = await paymentInCheckedBlock({ txHash, blockNumber, raw, trust }, result);
      signal?.throwIfAborted();
      if (found.state !== "further") return found;
      trust = atBlock(trust, found.last, found.last.refreshBlocks);
      onReached?.(found.last);
      signal?.throwIfAborted();
      if (walk + 1 === maxHistoryWalks) return found;
    }
  } catch {
    signal?.throwIfAborted();
  }
  return notChecked("evidence-unavailable");
}
