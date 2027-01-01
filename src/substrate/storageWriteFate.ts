import { activeRig } from "../internal/rig-context.js";
import { progressRoute, qualifiedWindowBuild } from "./operatorRoute.js";
// The signed window proves absence. A spent nonce needs independent chain
// evidence for a different transaction. The history page can only contradict.
// Without signed bytes the older proof still needs a stable unused nonce.
import { DacsError } from "../errors.js";
import {
  absenceGap,
  absentThrough,
  decodeDemosUnknownTransactionStatus,
  isNonNegativeBlockNumber,
  readableDemosFailure,
  rpcEnvelope,
  sellerWriteDroppedThrough,
  storageWriteAccountNonce,
} from "../internal/demosTransactionStatus.js";
import { isRecord } from "../internal/isRecord.js";
import { blockProgress, type BlockProgressJournal, type ScanProgress } from "./demosWriteProgress.js";
import { knownNode } from "./knownNodes.js";
import { timeoutWindow, type TimeoutProgress } from "./storageWriteTimeout.js";
import { storageWriteFateBlocks } from "./storageWriteFateBlocks.js";
import { hasUnexpectedReferenceBlockRoomFork, REFERENCE_BLOCK_ROOM_FORK, reportsForkAt, closingForks } from "./storageWriteForks.js";
import { legacyLabels } from "./storageWriteLegacyLabels.js";

export { rpcEnvelope, sellerWriteDroppedThrough, storageWriteAbsentThrough, storageWriteAccountNonce } from "../internal/demosTransactionStatus.js";

export interface ReferenceBlockWindowRule {
  readonly build: string;
  readonly room: number;
  readonly source: string;
  readonly commits: readonly string[];
}

/** Known node reference-block window rules in one place; every build counts 11 + 5 blocks after the saved closing block. */
export const REFERENCE_BLOCK_WINDOW_RULES: readonly ReferenceBlockWindowRule[] = Object.freeze([
  Object.freeze({
    build: "referenceBlockRoom10",
    room: 10,
    source: "src/libs/blockchain/referenceBlockWindow.ts:10 (REFERENCE_BLOCK_ROOM)",
    commits: Object.freeze(["7b2059527", "b4f11efe2"]),
  }),
  Object.freeze({
    build: "e6af8f4023fa4e77f482503dae97f1ca00834bf9",
    room: 1,
    source: "src/utilities/sharedState.ts:116 (referenceBlockRoom)",
    commits: Object.freeze(["e6af8f4"]),
  }),
]);

const MAX_REFERENCE_BLOCK_ROOM = Math.max(...REFERENCE_BLOCK_WINDOW_RULES.map((rule) => rule.room));
/** Confirmed blocks required after the saved closing block for any in-flight send to finish executing (room 10: last block is closing + 11). */
export const EXECUTION_WINDOW_BLOCKS = MAX_REFERENCE_BLOCK_ROOM + 1;
/** Confirmed blocks required beyond the execution window. */
export const SAFETY_MARGIN_BLOCKS = 5;
/** The code of every answer that proves nothing; its cause says what was missing. */
export const FATE_UNPROVEN = "storage_write_fate_unproven" as const;

const HEX64 = /^[0-9a-f]{64}$/;
const BODY_FAILED = "failed";
/** While this fork is active a node drops every hash that already stands in a block before it applies the next one. */
const CONFIRMED_HASH_FORK = "nonceEnforcement";
/** The legacy room-1 commit identified only through qualified deployment evidence on the same connection. */
export const QUALIFIED_LEGACY_ROOM1_COMMIT = "e6af8f4023fa4e77f482503dae97f1ca00834bf9" as const;

/** Error thrown when chain reads cannot prove that a signed storage CREATE can never execute. */
export class StorageWriteFateError extends DacsError {
  override readonly code = FATE_UNPROVEN;

  constructor(detail: string, cause?: unknown) {
    super(FATE_UNPROVEN, {
      category: "transient",
      cause: new Error(detail, cause === undefined ? undefined : { cause }),
    });
    this.name = "StorageWriteFateError";
  }
}

export interface StorageWriteFateCreate {
  readonly storageAddress: string;
  readonly programName: string;
  readonly metadata: { readonly logicalAddress: string };
}

export interface StorageWriteFatePins {
  readonly network: string;
  readonly chainIdentity: string;
}

export interface StorageWriteQualifiedBuild {
  readonly commit: string;
  readonly connectionGeneration: unknown;
}

export interface StorageWriteFateReads {
  readonly endpoint?: string;
  readonly checkRoute?: (info: unknown, signal: AbortSignal) => Promise<string>;
  call(message: string, data: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
  connection(): Promise<unknown>;
  /** Whether the node's failed record is of exactly the signed bytes. */
  failedMatches(record: Record<string, unknown>): boolean;
  qualifiedBuild?:(signal: AbortSignal) => Promise<StorageWriteQualifiedBuild | null | undefined>;
}

export interface StorageWriteClosingBlock {
  readonly number: number;
  readonly hash: string;
}

export interface StorageWriteFateInput {
  /** Opt in only for the seller's own write or the buyer's retained payment with a complete dispatch history. */
  readonly sellerWrite?: boolean;
  readonly buyerPayment?: boolean;
  /** Read every height again except an explicitly authorized timeout prefix. Compare with retained blocks. */
  readonly fresh?: boolean;
  /** A locked signed scan may resume only a previously timed-out fresh read. */
  readonly timeoutProgress?: TimeoutProgress;
  /** Trusted local scratch space for a signed window. Ignored for fresh reads. */
  readonly progressJournal?: BlockProgressJournal;
  /** The transaction hash of the signed write, or null when its signed bytes are not known. */
  readonly hash: string | null;
  readonly nonce: number;
  /** The storage operation of a CREATE, as its caller names it. The proof is about the hash and does not read it. */
  readonly create?: StorageWriteFateCreate;
  /**
   * The reference block signed with the write; null when the signed bytes name none, which proves nothing. Only a caller that leaves it
   * out gets the older proof for an unused account number.
   */
  readonly signedReference?: number | null;
  /** The highest reference block a confirmation of the write named, when there was one. */
  readonly referenceBlock?: number | null;
  readonly closingBlock: StorageWriteClosingBlock | null | undefined;
  readonly address: string;
  readonly pins: StorageWriteFatePins;
  readonly reads: StorageWriteFateReads;
  readonly signal: AbortSignal;
}

/** What a finished proof answers. An account number is never part of it, so both members are always the same. */
export interface StorageWriteFateProof {
  readonly numberUsedBy: null;
  readonly sameLogicalAddress: false;
}

export interface UsedAccountNumberInput {
  readonly hash: string;
  readonly status: unknown;
  readonly body: unknown;
  readonly address: string;
  readonly nonce: number;
  readonly pins: StorageWriteFatePins;
}

const NEVER_EXECUTED: StorageWriteFateProof = Object.freeze({ numberUsedBy: null, sameLogicalAddress: false });

const unproven = (detail: string, cause?: unknown): StorageWriteFateError =>
  new StorageWriteFateError(detail, cause);

const normalizeAccountAddress = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const hex = value.trim().replace(/^0x/i, "").toLowerCase();
  return HEX64.test(hex) ? `0x${hex}` : null;
};

const sameAccount = (left: unknown, right: unknown): boolean => {
  const normalized = normalizeAccountAddress(left);
  return normalized !== null && normalized === normalizeAccountAddress(right);
};

/** Whether the confirmed block `blockNumber` lists `hash`. */
export function includedInBlock(block: unknown, hash: string, blockNumber: number): boolean {
  return isRecord(block) &&
    block.number === blockNumber &&
    block.status === "confirmed" &&
    isRecord(block.content) &&
    Array.isArray(block.content.ordered_transactions) &&
    block.content.ordered_transactions.includes(hash);
}

// Whether `content` steps the account number of `address` by one: exactly one nonce edit, whatever case the node prints the account in.
function stepsAccountNumber(content: Record<string, unknown>, address: string): boolean {
  const steps = Array.isArray(content.gcr_edits)
    ? content.gcr_edits.filter((edit): edit is Record<string, unknown> => isRecord(edit) && edit.type === "nonce")
    : [];
  return steps.length === 1 &&
    steps[0]!.operation === "add" &&
    steps[0]!.amount === 1 &&
    steps[0]!.isRollback !== true &&
    sameAccount(steps[0]!.account, address);
}

/**
 * Whether the transaction `content` is a write for the logical address of the CREATE operation `create`, by its program address, its
 * program name or its metadata; a storage write whose operation cannot be read counts as one.
 */
export function writesSameLogicalAddress(content: unknown, create: StorageWriteFateCreate): boolean {
  if (!isRecord(content) || content.type !== "storageProgram") return false;
  const data = Array.isArray(content.data) ? content.data : undefined;
  const op = isRecord(data?.[1]) ? data[1] : undefined;
  if (typeof op?.programName !== "string") return true;
  const metadata = isRecord(op.metadata) ? op.metadata : undefined;
  return content.to === create.storageAddress ||
    op.programName === create.programName ||
    metadata?.logicalAddress === create.metadata.logicalAddress;
}

/**
 * Whether the node's `status` and `body` of the transaction `hash` show that it was executed at the account number `nonce` of
 * `address` on the chain of `pins`. Its block must be checked with `includedInBlock`.
 */
export function usedAccountNumber({
  hash,
  status,
  body,
  address,
  nonce,
  pins,
}: UsedAccountNumberInput): boolean {
  if (!isRecord(status) || !isRecord(body) || !isRecord(body.content)) return false;
  const content = body.content;
  return status.state === "included" &&
    isNonNegativeBlockNumber(status.blockNumber) &&
    body.hash === hash &&
    body.status === "confirmed" &&
    body.blockNumber === status.blockNumber &&
    content.from === address &&
    content.from_ed25519_address === address &&
    stepsAccountNumber(content, address) &&
    storageWriteAccountNonce(content.nonce) === nonce &&
    (!Object.hasOwn(content, "network") || content.network === pins.network) &&
    (!Object.hasOwn(content, "chainIdentity") || content.chainIdentity === pins.chainIdentity);
}

/**
 * Proves that the signed write `hash` of `address` can never be executed. `signedReference` is the reference block signed with it,
 * `referenceBlock` the highest one a confirmation named, and `closingBlock` the confirmed `{number, hash}` read and saved after the
 * write was marked closed. The account number checks for contradictions. Without `signedReference` only an account number that is unused over the whole
 * window after `closingBlock` is a proof; with `hash` null it then holds for every transaction that names a reference block up to
 * `closingBlock`. A used account number proves nothing. Rejects with StorageWriteFateError (`code: FATE_UNPROVEN`), the missing part as
 * its cause, whenever any part cannot be shown, and with a read's own error or the abort's reason.
 */
export function proveNeverExecuted(input: StorageWriteFateInput): Promise<StorageWriteFateProof> {
  return checkStorageWriteFate(input);
}

/** Journal recovery can retain checked blocks under its wallet lease. */
export async function checkStorageWriteFate({
  sellerWrite,
  buyerPayment,
  fresh,
  timeoutProgress,
  progressJournal,
  hash,
  nonce,
  signedReference,
  referenceBlock,
  closingBlock,
  address,
  pins,
  reads,
  signal,
}: StorageWriteFateInput, progress?: ScanProgress): Promise<StorageWriteFateProof> {
  const timedOut = (error: unknown) => isRecord(error) && (error.kind === "timeout" || error.name === "TimeoutError");

  // Readers report transport interruptions separately from rejected observations.
  // Check the rejection itself even if cancellation arrives in the same turn.
  async function read<T>(request: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    try {
      return await request();
    } catch (error) {
      // A response body can be interrupted even after a successful HTTP status.
      const refused = isRecord(error) && typeof error.status === "number" && error.status >= 400 && error.status < 600;
      const interrupted = (signal.aborted && error === signal.reason) || timedOut(error) ||
        (isRecord(error) && (error.name === "AbortError" || (error.kind === "unavailable" && !refused)));
      if (!interrupted) blocks.discard({ cause: error });
      throw error;
    }
  }

  async function answered(message: string, data: Record<string, unknown>): Promise<unknown> {
    const reply = await read(() => reads.call(message, data, signal));
    if (!rpcEnvelope(reply, 200, (extra: unknown) => extra === null || extra === "")) {
      throw changed(`the node did not answer ${message}`);
    }
    return reply.response;
  }

  const blocks = storageWriteFateBlocks(
    pins, (blockNumber) => answered("getBlockByNumber", { blockNumber }), unproven, SAFETY_MARGIN_BLOCKS, fresh,
    !!(progress || progressJournal || fresh || timeoutProgress || sellerWrite || buyerPayment),
  );

  function changed(detail: string, cause?: unknown): StorageWriteFateError {
    const error = unproven(detail, cause);
    blocks.discard({ cause: error });
    return error;
  }

  async function accountNumber(): Promise<number> {
    const number = storageWriteAccountNonce(await answered("getAddressNonce", { address }));
    if (number === null) throw changed("the account number cannot be read");
    return number;
  }

  let cache: Awaited<ReturnType<typeof blockProgress>> | undefined;
  let completedWindow: ReturnType<typeof timeoutWindow> | undefined;
  async function discardEmptyListing() {
    blocks.discard();
    if (!cache) return;
    signal.throwIfAborted();
    try { await cache.reset(); }
    catch (cause) { throw unproven("the saved block range contradicts the transaction", cause); }
    cache = undefined;
  }

  async function ownReplies(listing: readonly StorageWriteClosingBlock[], end: number, head?: number) {
    // Check each reply as it arrives, even if the next read is interrupted.
    async function reply(message: string, field: "state" | "status") {
      const answer = await read(() => reads.call(message, { hash }, signal));
      if (isRecord(answer) && answer.result === 200 && isRecord(answer.response)) {
        const { blockNumber } = answer.response;
        const state = answer.response[field];
        if (isNonNegativeBlockNumber(blockNumber) && blockNumber <= end &&
            !listing.some((entry) => entry.number === blockNumber) &&
            (state === "included" || state === "confirmed" || state === BODY_FAILED)) {
          if (listing.length === 0) await discardEmptyListing();
          else blocks.discard();
        }
      }
      return answer;
    }
    const status = await reply("getTransactionStatus", "state");
    if (completedWindow && head !== undefined) {
      // A drop can pass the paired check below, but never saves a completed scan for a retry.
      const through = decodeDemosUnknownTransactionStatus(status)?.checkedThroughBlock;
      if (through == null || through < head) completedWindow = undefined;
    }
    return { status, body: await reply("getTxByHash", "status") };
  }

  const profile = activeRig()?.hash;
  const savedRoute = progressRoute(reads.endpoint, pins.chainIdentity);
  let initialRoute: string | undefined;
  async function observeRoute(info: unknown, connection: unknown) {
    if (!profile) return REFERENCE_BLOCK_ROOM_FORK;
    if (!reads.endpoint || typeof connection !== "string") throw changed("missing proof connection");
    try {
      const route = qualifiedWindowBuild(info, { endpoint: reads.endpoint, connectionId: connection, chainIdentity: pins.chainIdentity });
      if ((initialRoute ??= route) !== route || (reads.checkRoute && await reads.checkRoute(info, signal) !== connection)) {
        throw changed("the node build changed during the proof");
      }
      return savedRoute;
    } catch (error) {
      signal.throwIfAborted();
      if (timedOut(error) || error instanceof StorageWriteFateError) throw error;
      throw changed("the node does not match the signed deployment");
    }
  }

  let forkFacts: unknown;
  let legacy: ReturnType<typeof legacyLabels>;
  async function readKnownBuild(connection: unknown): Promise<{ build: string; nodeVersion?: Record<string, unknown>; forks: Record<string, unknown> }> {
    const info = await answered("getNetworkInfo", {});
    if (!isRecord(info) || !isRecord(info.forks)) {
      throw changed("the node does not report a reference block window");
    }
    const oldRule = await observeRoute(info, connection);
    const unexpected = hasUnexpectedReferenceBlockRoomFork(info.forks);
    if (unexpected !== null) {
      throw changed(`the node reports an unknown reference block window fork (${unexpected})`);
    }
    const nodeVersion = isRecord(info.nodeVersion) && Object.hasOwn(info.nodeVersion, "version") ? info.nodeVersion : undefined;
    const rules = knownNode(nodeVersion);
    if (Object.hasOwn(info.forks, REFERENCE_BLOCK_ROOM_FORK)) {
      if (nodeVersion?.version !== "1.0.0-rc.35" || nodeVersion.commit !== "6efbaae1d337adc89009955b59585dc25bee568a" || nodeVersion.dirty !== false) {
        throw changed("only the reviewed clean rc.35 build can prove the end of a write");
      }
      const room = info.forks[REFERENCE_BLOCK_ROOM_FORK];
      if (!isRecord(room) || !Object.hasOwn(room, "activated") || typeof room.activated !== "boolean") {
        throw changed("the node does not report a valid referenceBlockRoom10 fork");
      }
      // Without a signed height only activation at genesis covers every possible signature.
      forkFacts = closingForks(info, signedReference ?? 0, forkFacts);
      if (!forkFacts) throw changed("l2psSettlement must be active before the signed height, and both fork facts must stay the same");
      if (!rules?.heights[room.activated ? "active" : "inactive"]) {
        throw changed("the node version and reference block window do not match a known build");
      }
      const forks = info.forks;
      legacy = legacyLabels(oldRule, [REFERENCE_BLOCK_ROOM_FORK, CONFIRMED_HASH_FORK], info, forks, nodeVersion) ?? legacy;
      blocks.identify(connection, info, REFERENCE_BLOCK_ROOM_FORK);
      return { build: REFERENCE_BLOCK_ROOM_FORK, nodeVersion, forks };
    }
    if (!rules?.heights.unlisted) {
      throw changed("the node version and reference block window do not match a known build");
    }
    if (typeof reads.qualifiedBuild !== "function") {
      throw changed("the node does not report a reference block window and no qualified build evidence was supplied");
    }
    let qualified: StorageWriteQualifiedBuild | null | undefined;
    try {
      qualified = await read(() => reads.qualifiedBuild!(signal));
    } catch (cause) {
      signal.throwIfAborted();
      if (timedOut(cause)) throw cause;
      throw unproven("the qualified build evidence could not be read", cause);
    }
    signal.throwIfAborted();
    if (
      !isRecord(qualified) ||
      qualified.commit !== QUALIFIED_LEGACY_ROOM1_COMMIT ||
      qualified.connectionGeneration !== connection
    ) {
      throw changed("the qualified build evidence does not match a known reference block window on this connection");
    }
    blocks.identify(connection, info, QUALIFIED_LEGACY_ROOM1_COMMIT);
    return { build: QUALIFIED_LEGACY_ROOM1_COMMIT, forks: info.forks };
  }

  function savedClosing(): StorageWriteClosingBlock {
    if (
      !isRecord(closingBlock) ||
      !isNonNegativeBlockNumber(closingBlock.number) ||
      typeof closingBlock.hash !== "string" ||
      !HEX64.test(closingBlock.hash) ||
      !Number.isSafeInteger(closingBlock.number + EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS)
    ) {
      throw changed("the closing block of the write is not known");
    }
    return closingBlock;
  }

  // The last block that must be confirmed after the closing block, and the head that shows it is.
  async function reachedEnd(closing: StorageWriteClosingBlock): Promise<{ end: number; head: number }> {
    const end = closing.number + EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;
    const head = await answered("getLastBlockNumber", {});
    if (!isNonNegativeBlockNumber(head)) throw changed("the last confirmed block number cannot be read");
    blocks.atHead(head);
    if (head < end) {
      throw unproven(`the write can be decided once block ${end} is confirmed; the chain is at ${String(head)}`);
    }
    return { end, head };
  }

  const unbounded = (build: string): StorageWriteFateError =>
    unproven(`the node build ${build} has no last block for a signed write, so ${hash ?? "the write"} stays held there`, { unboundedBuild: build });

  // Use the same build and fork observations for a live proof and a saved range.
  async function readBoundedBuild(connection: unknown): Promise<{ build: string; nodeVersion?: Record<string, unknown>; forks: Record<string, unknown> }> {
    const { build, nodeVersion, forks } = await readKnownBuild(connection);
    if (build === QUALIFIED_LEGACY_ROOM1_COMMIT) throw unbounded(build);
    return { build: blocks.build!, nodeVersion, forks };
  }

  // Resume only a bound prefix. A listed write keeps its block hash as well as its height.
  async function readEveryBlock(
    first: number, last: number, closing: StorageWriteClosingBlock, scan?: { build: string; head: number },
  ): Promise<StorageWriteClosingBlock[]> {
    const BLOCKS_AT_ONCE = 20;
    const checkpoint = scan && progress?.resume(first, closing.number, scan.build, scan.head, legacy?.build);
    if (checkpoint === null) return mismatch("the saved seller scan belongs to a different proof context");
    // A pre-route journal can restart at its anchor, but cannot identify the
    // endpoint of earlier reads. Verify the anchor, then rebuild the prefix
    // on this connection before saving any progress or counting any listing.
    if (checkpoint && "recheck" in checkpoint) {
      const block = await answered("getBlockByNumber", { blockNumber: checkpoint.number });
      if (!isRecord(block) || block.number !== checkpoint.number || block.status !== "confirmed" ||
          block.hash !== checkpoint.hash || !isRecord(block.content) || !Array.isArray(block.content.ordered_transactions)) {
        return mismatch("The legacy checkpoint cannot be verified");
      }
      const { transactions } = blocks.checkChain(checkpoint.number, block, block.content);
      if ((hash !== null && transactions.includes(hash)) !== (checkpoint.listed === checkpoint.number)) {
        return mismatch("The legacy checkpoint listing changed");
      }
    }
    const saved = checkpoint;
    const rescan = saved && ("recheck" in saved || saved.rescan || saved.build !== scan?.build) ? saved : undefined;
    async function mismatch(detail: string): Promise<never> {
      // Only the seller's per-hash scratch row is replaceable. Even if the
      // reset succeeds, this attempt must stop before asking for a verdict.
      const error = changed(detail);
      if (cache) {
        signal.throwIfAborted();
        try { await cache.reset(); }
        catch (cause) { throw unproven(detail, cause); }
      }
      throw error;
    }
    const listing: StorageWriteClosingBlock[] = [];
    if (saved && !rescan && saved.listed !== null && saved.listed < saved.number) {
      if (!("listedHash" in saved) || typeof saved.listedHash !== "string" || !HEX64.test(saved.listedHash)) {
        throw unproven(`the saved listing at block ${saved.listed} has no verified hash`);
      }
      listing.push({ number: saved.listed, hash: saved.listedHash });
    }
    let parentHash: string | undefined;
    const from = rescan ? first : saved?.number ?? first;
    const finalWindow = from === closing.number - 1;
    // The first 20 links take 21 reads. Keep two full batches available to a short wallet retry.
    const split = !finalWindow && (cache || last - from >= 2 * BLOCKS_AT_ONCE);
    const firstBatch = cache ? BLOCKS_AT_ONCE / 2 + 1 : 1;
    for (let start = from; start <= last;) {
      // Split at closing so a serial reader can save its predecessor even
      // when the remaining window does not fit in this attempt.
      const through = cache && !finalWindow && start <= closing.number ? closing.number : last;
      let count = BLOCKS_AT_ONCE;
      if (split && start - from < BLOCKS_AT_ONCE) {
        count = start === from ? firstBatch : BLOCKS_AT_ONCE + 1 - firstBatch;
      }
      const numbers = Array.from({ length: Math.min(count, through - start + 1) }, (_, index) => start + index);
      const batch = await Promise.all(numbers.map((blockNumber) => answered("getBlockByNumber", { blockNumber })));
      for (const [index, block] of batch.entries()) {
        const blockNumber = numbers[index]!;
        if (
          !isRecord(block) ||
          block.number !== blockNumber ||
          block.status !== "confirmed" ||
          !isRecord(block.content) ||
          !Array.isArray(block.content.ordered_transactions)
        ) {
          throw unproven(`block ${blockNumber} cannot be read`);
        }
        const { transactions } = blocks.checkChain(blockNumber, block, block.content);
        const listed = hash !== null && transactions.includes(hash);
        if (rescan && blockNumber <= rescan.number &&
            (listed !== (rescan.listed === blockNumber) ||
              (listed && rescan.listedHash !== undefined && rescan.listedHash !== block.hash))) {
          return mismatch(`the saved listing changed at block ${blockNumber}`);
        }
        if (saved && blockNumber === saved.number && (block.hash !== saved.hash ||
            listed !== (saved.listed === blockNumber) ||
            (listed && saved.listedHash !== undefined && saved.listedHash !== block.hash))) {
          return mismatch(`the saved block ${blockNumber} cannot be verified on this chain`);
        }
        if (blockNumber === closing.number && block.hash !== closing.hash) {
          return mismatch(`the saved closing block ${blockNumber} cannot be verified on this chain`);
        }
        if (parentHash !== undefined &&
            (!Object.hasOwn(block.content, "previousHash") || block.content.previousHash !== parentHash)) {
          return mismatch(`block ${blockNumber} does not follow its predecessor`);
        }
        if (typeof block.hash !== "string" || !HEX64.test(block.hash)) throw unproven(`block ${blockNumber} has no hash`);
        // Only a scan from the first block can replace a checkpoint at the same height.
        if (scan && progress && parentHash !== undefined && index === batch.length - 1 &&
            blockNumber <= closing.number && (!saved || blockNumber - 1 > saved.number ||
              (rescan && blockNumber - 1 === saved.number))) {
          const number = blockNumber - 1;
          if (listing.length > 1) throw unproven(`the block range through ${number} cannot be verified`);
          // A listing in the child belongs to the next range.
          signal.throwIfAborted();
          const prior = listing[0];
          await progress.save({ ...scan, number, hash: parentHash, listed: prior?.number ?? null,
            ...(prior ? { listedHash: prior.hash } : {}) });
        }
        if (listed) listing.push({ number: blockNumber, hash: block.hash });
        parentHash = block.hash;
      }
      start += batch.length;
    }
    return listing;
  }

  // The node's failed record of these exact bytes, by status, body and block, where it never applies a listed hash again.
  async function failedForGood(
    { status, body }: { status: unknown; body: unknown },
    listing: readonly StorageWriteClosingBlock[],
    closing: StorageWriteClosingBlock,
    end: number,
    forks: Record<string, unknown>,
  ): Promise<boolean> {
    const ok = (extra: unknown) => extra === null || extra === "";
    const state = rpcEnvelope(status, 200, ok) && isRecord(status.response) ? status.response : null;
    const record = rpcEnvelope(body, 200, ok) && isRecord(body.response) ? body.response : null;
    if (hash === null || state === null || record === null) return false;
    const blockNumber = record.blockNumber;
    if (
      !readableDemosFailure(state) ||
      record.hash !== hash ||
      record.status !== BODY_FAILED ||
      !isNonNegativeBlockNumber(blockNumber) ||
      state.blockNumber !== blockNumber ||
      !await read(async () => reads.failedMatches(record))
    ) {
      return false;
    }
    if (!reportsForkAt(forks, CONFIRMED_HASH_FORK, blockNumber)) return false;
    const listed = listing[0];
    if (blockNumber <= end ? listing.length !== 1 || listed?.number !== blockNumber : listing.length !== 0) return false;
    const [confirmed] = await blocks.scan(blockNumber, blockNumber, closing, hash);
    if (!confirmed || (listed && confirmed.hash !== listed.hash)) {
      blocks.discard();
      return false;
    }
    const atClosing = await blocks.scan(closing.number, closing.number, closing, hash);
    if (atClosing.length !== (blockNumber === closing.number ? 1 : 0)) {
      blocks.discard();
      return false;
    }
    return true;
  }

  async function provenByOwnWindow(connection: unknown): Promise<StorageWriteFateProof> {
    if (hash === null || !HEX64.test(hash)) throw unproven("the hash of the signed write is unknown");
    if (!isNonNegativeBlockNumber(signedReference)) throw unproven(`the signed write ${hash} names no reference block`);
    const atStart = await readBoundedBuild(connection);
    const closing = savedClosing();
    if (referenceBlock != null && !isNonNegativeBlockNumber(referenceBlock)) {
      throw unproven("the confirmed reference block is invalid");
    }
    const lastRun = Math.max(signedReference, referenceBlock ?? 0) + EXECUTION_WINDOW_BLOCKS;
    if (closing.number < lastRun) {
      throw unproven(`the closing block ${closing.number} is below block ${lastRun}, the last one that can execute the write`);
    }
    const { end, head } = await reachedEnd(closing);
    if (!progress && !fresh && progressJournal) {
      const scope = (identity: string) => JSON.stringify([pins.network, pins.chainIdentity, address, hash, signedReference, referenceBlock,
        closing.number, closing.hash, identity]);
      cache = await blockProgress(progressJournal, "dacs/block-progress/v1/" + hash, scope(blocks.build!), savedRoute,
        !profile && legacy ? scope(legacy.identity) : undefined);
      progress = cache;
      signal.throwIfAborted();
    }
    const retry = fresh && timeoutProgress && !progress
      ? timeoutWindow(timeoutProgress, JSON.stringify(["locked-v1", pins.network, pins.chainIdentity, address, hash,
        signedReference, referenceBlock, blocks.build, atStart.build, timeoutProgress.close.number,
        timeoutProgress.close.hash, closing.number, closing.hash]), signedReference, closing.number, head,
        SAFETY_MARGIN_BLOCKS, detail => { throw changed(detail); }, savedRoute,
        legacy && JSON.stringify(["locked-v1", pins.network, pins.chainIdentity, address, hash,
          signedReference, referenceBlock, legacy.identity, legacy.build, timeoutProgress.close.number,
          timeoutProgress.close.hash, closing.number, closing.hash]))
      : undefined;
    const listing = progress
      ? await readEveryBlock(signedReference, end, closing, { build: atStart.build, head })
      : await blocks.scan(signedReference, end, closing, hash, {
        proof: JSON.stringify([address, nonce, hash, signedReference, referenceBlock, closing.number, closing.hash]), signal,
      }, retry);
    // If only the final reads run out of time, the next locked call still
    // starts at the anchor and repeats the whole close and both hash reads.
    completedWindow = retry;
    const own = await ownReplies(listing, end, head);
    const absent = ({ status, body }: typeof own, through: number) => absentThrough(status, body, through, false) ||
      ((sellerWrite === true || buyerPayment === true) && sellerWriteDroppedThrough(status, body, through));
    const unknown = listing.length === 0 && absent(own, head);
    if (!unknown) completedWindow = undefined;
    signal.throwIfAborted();
    if (!unknown && (knownNode(atStart.nodeVersion)?.listedHash !== CONFIRMED_HASH_FORK || !(await failedForGood(own, listing, closing, end, atStart.forks)))) {
      blocks.forget();
      throw unproven(listing.length === 0
        ? `the node does not clearly show that ${hash} was not executed`
        : `block ${listing[0]!.number} lists ${hash}, and the node does not show that it failed for good`);
    }
    // The node must still be at least as far along as it was before the scan.
    const headAfter = await answered("getLastBlockNumber", {});
    if (!isNonNegativeBlockNumber(headAfter) || headAfter < head) {
      throw changed(`the node is behind block ${head}, which it reported before; its last answer is ${String(headAfter)}`);
    }
    await checkHistory(hash, unknown, listing, headAfter, signedReference, atStart);
    const atEnd = await readBoundedBuild(connection);
    if (atEnd.build !== atStart.build || (!unknown && atEnd.nodeVersion?.version !== atStart.nodeVersion?.version)) {
      throw changed("the node build changed during the proof");
    }

    if (buyerPayment === true && unknown) {
      const last = await answered("getLastBlockNumber", {});
      if (!isNonNegativeBlockNumber(last) || last < headAfter || !absent(await ownReplies(listing, end, last), last)) {
        throw unproven("the final payment status and body do not confirm absence");
      }
      const final = await readBoundedBuild(connection);
      if (final.build !== atStart.build || final.nodeVersion?.version !== atStart.nodeVersion?.version) throw changed("the payment node build changed");
    }
    return NEVER_EXECUTED;
  }

  // Whether another transaction that failed in a confirmed block of this window used its number, by the forks of the known build; null when
  // its status, body or block leaves that open.
  async function failureAtNumber(id: string, start: number, head: number, { forks, nodeVersion }: { forks: Record<string, unknown>; nodeVersion?: unknown }) {
    const status = await answered("getTransactionStatus", { hash: id });
    const body = await answered("getTxByHash", { hash: id });
    const fork = knownNode(nodeVersion)?.failedNumber;
    if (!fork || !isRecord(status) || !readableDemosFailure(status) || !isRecord(body) || body.status !== BODY_FAILED) return null;
    const { blockNumber } = status;
    if (!isNonNegativeBlockNumber(blockNumber) || blockNumber < start || blockNumber > head || !reportsForkAt(forks, CONFIRMED_HASH_FORK, blockNumber) ||
        !usedAccountNumber({ hash: id, status: { state: "included", blockNumber }, body: { ...body, status: "confirmed" }, address, nonce, pins }) ||
        !(await blocks.scan(blockNumber, blockNumber, savedClosing(), id)).length) return null;
    return reportsForkAt(forks, fork, blockNumber - 1);
  }

  async function checkHistory(
    hash: string, unknown: boolean, listing: readonly StorageWriteClosingBlock[], head: number, start?: number,
    node?: { forks: Record<string, unknown>; nodeVersion?: unknown },
  ) {
    // Only a contradiction matters. Keep this optional read outside read() so a
    // missing page cannot discard checked blocks. Some callers ignore cancellation.
    signal.throwIfAborted();
    const limit = 10;
    const deadline = new AbortController();
    const cancel = AbortSignal.any([signal, deadline.signal]);
    const timer = setTimeout(() => deadline.abort(), 3_000);
    let reply: unknown;
    try {
      const stopped = new Promise<void>((resolve) => cancel.addEventListener("abort", () => resolve(), { once: true }));
      reply = await Promise.race([
        reads.call("getTransactionHistory", { address, type: "all", start: 0, limit }, cancel),
        stopped,
      ]);
    } catch (error) {
      signal.throwIfAborted();
      // Key retirement reports a refused RPC envelope as agreement_handoff_issued.
      // Preserve other coded failures, including journal, connection and wallet deadlines.
      if (isRecord(error) && typeof error.code === "string" &&
          error.code !== "response_byte_limit" && error.code !== "agreement_handoff_issued") throw error;
    } finally {
      clearTimeout(timer);
      deadline.abort();
    }
    signal.throwIfAborted();
    const historyHash = (value: string) => value.replace(/^0x/i, "").toLowerCase();
    if (rpcEnvelope(reply, 200, (extra: unknown) => extra === null || extra === "") &&
        Array.isArray(reply.response) &&
        reply.response.some((row) => isRecord(row) && typeof row.hash === "string" &&
          historyHash(row.hash) === historyHash(hash) && (unknown || row.status !== BODY_FAILED))) {
      if (listing.length === 0) await discardEmptyListing();
      throw unproven(`the node contradicts itself: its history names ${hash}, but its status, body and blocks do not show that it ran`);
    }
    if (!Number.isSafeInteger(nonce) || nonce < 1) throw changed("the signed account number is invalid");
    const used = start !== undefined && await accountNumber() >= nonce;
    let consumer: string | undefined, failedConsumer = false;
    if (rpcEnvelope(reply, 200, extra => extra === null || extra === "") && Array.isArray(reply.response)) {
      for (const row of reply.response) {
        if (!isRecord(row) || !isRecord(row.content) || storageWriteAccountNonce(row.content.nonce) !== nonce ||
            ![row.content.from, row.content.from_ed25519_address].some(sender => sameAccount(sender, address))) continue;
        const id = typeof row.hash === "string" ? historyHash(row.hash) : "";
        if (id === hash) continue;
        const spent = start !== undefined && node && row.status === BODY_FAILED && HEX64.test(id) ? await failureAtNumber(id, start, head, node) : null;
        if (spent === false) continue;
        if (!used || !HEX64.test(id) || (consumer && consumer !== id)) throw changed("history conflicts with the signed account number");
        consumer = id;
        failedConsumer = spent === true;
      }
    }
    if (!used || failedConsumer) return;
    if (!consumer) throw changed("the account number was used without an identified transaction");
    const status = await answered("getTransactionStatus", { hash: consumer });
    const body = await answered("getTxByHash", { hash: consumer });
    const blockNumber = isRecord(status) && status.blockNumber;
    if (!usedAccountNumber({ hash: consumer, status, body, address, nonce, pins }) ||
        !isNonNegativeBlockNumber(blockNumber) || blockNumber < start || blockNumber > head ||
        !(await blocks.scan(blockNumber, blockNumber, savedClosing(), consumer)).length) {
      throw changed("the other transaction at the signed account number is not confirmed in or after this window");
    }
  }

  async function provenByUnusedNumber(before: number, connection: unknown): Promise<StorageWriteFateProof> {
    const { build: buildAtStart } = await readKnownBuild(connection);
    if (buildAtStart === QUALIFIED_LEGACY_ROOM1_COMMIT) {
      // Preserve the second build observation for a hashless proof. identify rejects a changed build.
      if (hash === null) await readKnownBuild(connection);
      throw unbounded(buildAtStart);
    }
    const closing = savedClosing();
    const { end, head } = await reachedEnd(closing);
    const listing = await blocks.scan(closing.number, end, closing, hash);
    // Without a hash there is no listing or reply of the write itself to read; the unused number, read last, decides alone.
    if (hash !== null) {
      if (listing.length !== 0) {
        blocks.forget();
        throw unproven("a block lists the write");
      }
      const own = await ownReplies(listing, end);
      if (!absentThrough(own.status, own.body, head, false)) {
        blocks.forget();
        throw unproven(`the node does not clearly show that the write was not executed: ${absenceGap(own.status, own.body, head)}`);
      }
    }
    if ((await accountNumber()) !== before) {
      throw changed("the account number changed during the proof");
    }
    // Check the head again after the account read.
    const headAfter = await answered("getLastBlockNumber", {});
    if (!isNonNegativeBlockNumber(headAfter) || headAfter < head) {
      throw changed(`the node is behind block ${head}, which it reported before; its last answer is ${String(headAfter)}`);
    }
    const { build: buildAtEnd } = await readKnownBuild(connection);
    if (buildAtEnd !== buildAtStart) {
      throw changed("the node build changed during the proof");
    }
    if (hash !== null) await checkHistory(hash, true, listing, headAfter);
    return NEVER_EXECUTED;
  }

  async function provenWithoutReference(connection: unknown): Promise<StorageWriteFateProof> {
    const number = await accountNumber();
    if (number >= nonce) {
      // The cause of the reason says what is missing. Nothing reads the history here, because its answer could not end the write.
      throw unproven("the account number is used, which does not show that the write can never run",
        new Error(`the account history is not read for the transaction at account number ${nonce}, so the content of the other transaction is not proven; the account is at number ${number}`));
    }
    return provenByUnusedNumber(number, connection);
  }

  signal.throwIfAborted();
  try {
    const connection = await reads.connection();
    blocks.start(connection);
    const proof = signedReference === undefined ? await provenWithoutReference(connection) : await provenByOwnWindow(connection);
    if ((await read(() => reads.connection())) !== connection) {
      throw changed("the connection changed during the proof");
    }
    if (activeRig()?.hash !== profile) throw changed("the signed profile changed");
    signal.throwIfAborted();
    blocks.complete();
    if (completedWindow) timeoutProgress?.completed?.(completedWindow);
    return proof;
  } catch (error) {
    blocks.remember();
    await completedWindow?.interrupted([error]);
    throw error;
  } finally {
    blocks.finish();
  }
}
