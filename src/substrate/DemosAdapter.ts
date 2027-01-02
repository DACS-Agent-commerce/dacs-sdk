import { types as nodeTypes } from "node:util";
import type { Demos } from "@kynesyslabs/demosdk/websdk";
import type { StorageProgramListItem } from "@kynesyslabs/demosdk/storage";
import {
  loadDemosConstructor,
  loadIdentities,
  loadStorageProgram,
} from "./demosSdkLoaders.js";

import {
  canonicalize,
  logicalToStorageProgramName,
  sha256Hex,
} from "../canonical/index.js";
import {
  ed25519Sign,
  privateKeyFromSeed,
  publicKeyFromSeed,
  rawPublicKey,
} from "../crypto/index.js";
import { DacsError, SubstrateError } from "../errors.js";
import { isNonNegativeBlockNumber } from "../internal/demosTransactionStatus.js";
import {
  readActiveDemosNetworkInfo,
  SIGNATURE_DOMAIN_REQUIRED,
} from "../crypto/demosTransactionSignature.js";
import {
  OS_DENOMINATION_REQUIRED,
  OsDenominationRequiredError,
} from "../internal/osDenomination.js";
import {
  createDemosClient,
  watchTransactionPosts,
  TransactionPostNotSentError,
} from "../rails/demosClient.js";
import { readBoundedDemosJson } from "../rails/demosRpc.js";
import {
  assertDemosCciResponseBounds,
  parseClaimRef,
  parseDemosAgentClaimReference,
} from "../identity/index.js";
import type { AnchorReceipt as ProtocolAnchorReceipt } from "../artifacts/types.js";
import { AnchorWaitError } from "./AnchorWaitError.js";
import { isDemosChainId } from "../canonical/demosChainId.js";
import { DemosChainIdentityError, readDemosChainCall, type DemosChainIdentity } from "./demosChainIdentity.js";
import { createDemosHistoryPageFetcher } from "./demosHistory.js";
import {
  assertDemosConfirmedWriteFee,
  DEMOS_OS_PER_DEM,
  readDemosWriteFunds,
  verifyDemosSignedWriteOs,
} from "./demosWriteOsDenomination.js";
import {
  demosNonNegativeInteger,
  demosRowAnswer,
  demosStatusAnswer,
  isDemosTransportFailure,
  type DemosRowAnswer,
  type DemosStatusAnswer,
} from "./demosNodeAnswers.js";
import { demosSignedMessage, withSignedReferenceBlock } from "./demosSignedContent.js";
import { StorageWriteFateError } from "./storageWriteFate.js";
import { activeRig } from "../internal/rig-context.js";
import { qualifiedWindowBuild } from "./operatorRoute.js";
import { hasWriteFailureProof, proveWriteFailure, saveWriteFailure } from "./demosWriteFailure.js";
import {
  compareTransactionWithKeptWrite,
  failedStorageWriteMismatchReason,
} from "./demosWriteComparison.js";
import {
  assertDemosWriteEvidence,
  decodeDemosAnchorReceiptProof,
  demosSignedTransactionProofHash,
  demosTransactionContentDifferencePaths,
  demosFinalityProofMatches,
  demosWriteEvidenceBindsReceiptContent,
  demosWriteEvidenceToAnchorReceipt,
} from "./demosWriteEvidence.js";
import {
  classifyAnchorResolution,
  normalizeAnchorOwner,
  type AnchorResolution,
  type CandidateOutcome,
  type OwnedAnchor,
  type OwnedAnchorScan,
  type OwnedAnchorScanOptions,
} from "./anchorResolution.js";
import type {
  AnchorAttemptReceipt,
  AnchorCompletion,
  AnchorRef,
  AnchorReceipt,
  AnchorWaitOptions,
  AnchorWriteOnceOptions,
  DemosAdapterConfig,
  DemosWriteEvidence,
  ProxyFetchRequest,
  ProxyFetchResult,
  ResolvedIdentity,
  SubstrateAdapter,
} from "./SubstrateAdapter.js";
import type { AnchorHistoryPageFetcher } from "../discovery/scanner.js";
import { isDemosWriteLeaseLost } from "./demosWriteJournal.js";
import type {
  DemosWriteJournal,
  DemosWriteJournalLease,
  DemosWriteJournalRecord,
  DemosWriteStage,
} from "./demosWriteJournal.js";

export { demosNonNegativeInteger, demosRowAnswer, demosStatusAnswer };
export type { DemosRowAnswer, DemosStatusAnswer };

/**
 * Address-derivation salt. EMPTY per the observed on-chain convention:
 * `deriveStorageAddress` hashes `{deployer}:{programName}:{nonce}:{salt}`, and
 * live deals derive with an empty salt. Any other salt yields addresses that
 * live readers cannot match.
 */
const ANCHOR_SALT = "";
const DEFAULT_ANCHOR_TIMEOUT_MS = 120_000;
// 500ms matches demosdk's own broadcastAndWait default and halves the whole-
// second rounding waste on every inclusion/nonce/read-back poll without
// hammering the node any harder than the underlying SDK already does.
const DEFAULT_ANCHOR_POLL_MS = 500;
const AMBIGUOUS_WRITE_RECOVERY_MS = 120_000;
const WRITE_ONCE_VISIBILITY_TIMEOUT_MS = 120_000;
const WRITE_ONCE_VISIBILITY_POLL_MS = 500;
const DAHR_INCLUSION_TIMEOUT_MS = 120_000;
const DAHR_INCLUSION_POLL_MS = 500;
const DAHR_CLEANUP_TIMEOUT_MS = 5_000;
/** @internal Items requested per storage-program search page; also the most one page may hold. */
export const STORAGE_SEARCH_PAGE_SIZE = 100;
/** @internal Wire bytes allowed for one storage-program search reply, including its RPC envelope. */
export const STORAGE_SEARCH_MAX_RESPONSE_BYTES = 1024 * 1024;
/** @internal Deadline for one storage-program search request, in milliseconds. */
export const STORAGE_SEARCH_TIMEOUT_MS = 15_000;
const STORAGE_SEARCH_MAX_PAGES = 100;
const RECEIPT_HISTORY_PAGE_SIZE = 100;
const RECEIPT_HISTORY_MAX_PAGES = 100;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const exactJsonHash = (value: Record<string, unknown>): string =>
  sha256Hex(canonicalize(value));

export interface DemosAnchorReceiptLookup {
  logicalAddress: string;
  nativeAddress: string;
  contentHash: string;
  /** Protocol ClaimRef or native Ed25519 address expected to own the write. */
  writer: string;
}

function stableAdapterConfigValue(
  config: object,
  key: keyof DemosAdapterConfig,
): unknown {
  let owner: object | null = config;
  try {
    while (owner !== null) {
      if (nodeTypes.isProxy(owner)) throw new TypeError("proxy prototype");
      const descriptor = Object.getOwnPropertyDescriptor(owner, key);
      if (descriptor) {
        if (!("value" in descriptor)) throw new TypeError("accessor property");
        return descriptor.value;
      }
      owner = Object.getPrototypeOf(owner);
    }
  } catch (cause) {
    throw new DacsError(`DemosAdapterConfig.${key} must be stable data`, {
      cause,
    });
  }
  return undefined;
}

/** Demos block headers currently expose Unix seconds; CORE timestamps are ms. */
function demosBlockTimestampMs(value: unknown): number | undefined {
  if (!Number.isSafeInteger(value) || (value as number) < 0) return undefined;
  const timestamp = value as number;
  // Also accept future Demos nodes that already expose Unix milliseconds.
  const normalized = timestamp < 100_000_000_000
    ? timestamp * 1_000
    : timestamp;
  return Number.isSafeInteger(normalized) ? normalized : undefined;
}

function normalizeRpcQueueKey(rpc: string): string {
  try {
    const url = new URL(rpc);
    url.hash = "";
    url.pathname = url.pathname.replace(/\/+$/, "") || "/";
    return url.toString();
  } catch {
    // connect() owns URL validation. Keep queueing fail-safe for custom
    // transports while still collapsing the common trailing-slash spelling.
    return rpc.trim().replace(/\/+$/, "");
  }
}

function normalizedDemosAddress(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^(?:0x)?[0-9a-f]{64}$/i.test(value)) {
    return undefined;
  }
  return value.toLowerCase().replace(/^0x/, "");
}

function sameDemosWallet(left: unknown, right: unknown): boolean {
  const canonicalLeft = normalizedDemosAddress(left);
  const canonicalRight = normalizedDemosAddress(right);
  return canonicalLeft !== undefined && canonicalRight !== undefined
    ? canonicalLeft === canonicalRight
    : typeof left === "string" && typeof right === "string" &&
      left.toLowerCase() === right.toLowerCase();
}

function demosTransferAmountOs(
  value: unknown,
  denomination: "os" | "dem",
  allowProjectedOsNumber = false,
): bigint | undefined {
  if (denomination === "os") {
    if (typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value)) {
      return BigInt(value);
    }
    if (allowProjectedOsNumber && typeof value === "number" &&
        Number.isSafeInteger(value) && value >= 0 &&
        !Object.is(value, -0)) {
      return BigInt(value);
    }
    return undefined;
  }
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 &&
      !Object.is(value, -0)
    ? BigInt(value) * DEMOS_OS_PER_DEM
    : undefined;
}

function sameOptionalJsonObject(left: unknown, right: unknown): boolean {
  if (left === undefined && right === undefined) return true;
  return isJsonObject(left) && isJsonObject(right) &&
    canonicalize(left) === canonicalize(right);
}

type MutableReceipt = Omit<AnchorAttemptReceipt, "attempts" | "timings"> & {
  attempts: { inclusionPolls: number; visibilityReads: number };
  timings: {
    startedAt: number;
    acceptedAt?: number;
    includedAt?: number;
    readVisibleAt?: number;
  };
};

interface AnchorContext {
  monotonicStartedAt: number;
  deadline: number;
  pollMs: number;
  signal?: AbortSignal;
  onProgress?: (receipt: AnchorAttemptReceipt) => void;
  receipt: MutableReceipt;
  walletRecovery?: boolean;
  canonicalTransaction?: Record<string, unknown>;
}

interface QueuedWrite<T> {
  /** Caller-facing outcome; may settle before the nonce-safe point. */
  result: Promise<T>;
  /** Resolves only when the next same-wallet write can safely start. */
  safe: Promise<void>;
}

/**
 * Peer-independent public view of the underlying demosdk client.
 *
 * `raw` is an integration escape hatch, not a second stable SDK surface. Keep
 * the commonly used account/network calls typed here while leaving provider-
 * specific namespaces open. Consumers that need demosdk-specific result types
 * can narrow the returned values after importing those types explicitly.
 */
export interface DemosRawClient {
  connect(rpc: string): Promise<boolean>;
  connectWallet(
    masterSeed: string | Uint8Array,
    options?: { dual_sign?: boolean },
  ): Promise<string>;
  getAddress(): string;
  getAddressNonce(address: string): Promise<number>;
  // Only the fields the SDK reads. No index signatures: demosdk's `NetworkInfo`
  // and `AddressInfo` interfaces have none. Under 4.0.16 its declarations do
  // not resolve with NodeNext, so they type as `any`; from 4.0.18 they resolve
  // and must be assignable here.
  getNetworkInfo(): Promise<
    | {
        forks?: {
          osDenomination?: { activated?: boolean };
        };
      }
    | null
    | undefined
  >;
  getAddressInfo(address: string): Promise<{ balance?: bigint; nonce?: unknown } | null | undefined>;
  getBlockByNumber(blockNumber: number): Promise<unknown>;
  getTxByHash(txHash?: string): Promise<unknown>;
  nodeCall(message: unknown, args?: Record<string, unknown>): Promise<unknown>;
  broadcastAndWait(...args: unknown[]): Promise<unknown>;
  // demosdk namespaces are intentionally open-ended. `any` is confined to
  // this explicitly unstable escape hatch so the stable DACS API remains
  // peer-independent without pretending to own demosdk's method signatures.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  storagePrograms: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    sign(...args: any[]): any;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    read(...args: any[]): any;
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tx: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    confirm(...args: any[]): any;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    broadcast(...args: any[]): any;
  };
}

type BroadcastObservation =
  | { state: "accepted" }
  | { state: "ambiguous" }
  | { state: "rejected"; cause: unknown }
  | { state: "not-sent"; cause: unknown };

// Coordinates every adapter instance in this JS process. RPC is part of the
// key so the same wallet used on different networks does not block itself.
const walletWriteTails = new Map<string, Promise<void>>();

// The wallets whose current write is held, and the callers that count their time behind it.
const heldWallets = new Set<string>();
const heldWalletLimits = new Map<string, Set<(held: boolean) => void>>();

function setWalletHeld(key: string, held: boolean): void {
  if (held) heldWallets.add(key);
  else heldWallets.delete(key);
  for (const count of heldWalletLimits.get(key) ?? []) count(held);
}

/** Wait for `turn`, but at most `ms` behind a held write of the wallet. Time behind other writes does not count. */
function withinHeldLimit(
  key: string,
  turn: Promise<void>,
  ms: number,
  expired: () => Error,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const limits = heldWalletLimits.get(key) ?? new Set();
    heldWalletLimits.set(key, limits);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const count = (held: boolean) => {
      clearTimeout(timer);
      if (held) timer = setTimeout(() => finish(() => reject(expired())), ms);
    };
    const finish = (settle: () => void) => {
      clearTimeout(timer);
      limits.delete(count);
      if (limits.size === 0 && heldWalletLimits.get(key) === limits) heldWalletLimits.delete(key);
      settle();
    };
    limits.add(count);
    count(heldWallets.has(key));
    turn.then(() => finish(resolve), (error) => finish(() => reject(error)));
  });
}

const JOURNAL_STAGE_RANK: Record<DemosWriteStage, number> = {
  prepared: 0,
  signed: 1,
  "broadcast-intent": 2,
  "canonical-confirmed": 3,
  "canonical-failed": 3,
  "native-visible": 4,
  "index-visible": 5,
};

/** Durable fee limits of one write and of every write under the same budget. */
type DemosFeeBudget = NonNullable<AnchorWriteOnceOptions["feeBudget"]>;

function queueWalletWrite<T>(
  key: string,
  waitForTurn: (turn: Promise<void>) => Promise<void>,
  start: () => Promise<QueuedWrite<T>>,
): Promise<T> {
  const previous = walletWriteTails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const slot = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.catch(() => undefined).then(() => slot);
  walletWriteTails.set(key, tail);

  const job = waitForTurn(previous.catch(() => undefined)).then(start);
  void job
    .then(
      ({ safe }) => safe,
      () => undefined,
    )
    .finally(release);
  void tail.finally(() => {
    if (walletWriteTails.get(key) === tail) walletWriteTails.delete(key);
  });

  return job.then(({ result }) => result);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && !Array.isArray(value);
}

function httpStatus(error: unknown): number | undefined {
  if (!isRecord(error)) return undefined;
  if (typeof error.status === "number") return error.status;
  if (typeof error.statusCode === "number") return error.statusCode;
  const response = error.response;
  return isRecord(response) && typeof response.status === "number"
    ? response.status
    : undefined;
}

function dahrRequestOptions(headers: Record<string, string> | undefined): {
  headers: Record<string, string>;
  authorization?: string;
} {
  if (headers === undefined) return { headers: {} };
  if (headers === null || typeof headers !== "object" || Array.isArray(headers) ||
      nodeTypes.isProxy(headers)) {
    throw new DacsError("DAHR request headers must be stable string data");
  }
  const forwarded: Record<string, string> = {};
  let bearer: string | undefined;
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(headers))) {
    if (!descriptor.enumerable || !("value" in descriptor) ||
        typeof descriptor.value !== "string") {
      throw new DacsError("DAHR request headers must be stable string data");
    }
    if (key.toLowerCase() === "authorization") {
      if (bearer !== undefined) throw new DacsError("DAHR request has duplicate authorization");
      const match = descriptor.value.match(/^Bearer ([^\s]+)$/);
      if (!match) {
        throw new DacsError("Demos DAHR supports only a canonical Bearer authorization");
      }
      bearer = match[1]!;
    } else {
      forwarded[key] = descriptor.value;
    }
  }
  return {
    headers: forwarded,
    ...(bearer === undefined ? {} : { authorization: bearer }),
  };
}

function isDefinitiveBroadcastRejection(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const result = value.result;
  return (
    typeof result === "number" &&
    Number.isFinite(result) &&
    result >= 400 &&
    result < 500
  );
}

/**
 * A broadcast answer whose `response` is the Demos client's proof that the
 * post never reached the node, as demosdk's `call` hands back a thrown error.
 * A node reply is decoded JSON, so it cannot hold that error instance.
 */
function broadcastNeverSent(value: unknown): boolean {
  return (
    isRecord(value) &&
    value.result !== 200 &&
    value.response instanceof TransactionPostNotSentError
  );
}

function reportsFailure(part: unknown): boolean {
  return isJsonObject(part) && (Object.hasOwn(part, "error") || part.success === false);
}

/**
 * Whether the node took the broadcast write `hash` into its pool: `result` 200,
 * no failure reported on the envelope, `response` or `extra`, `extra.hash`
 * equal to `hash`, `extra.disposition` equal to `"mempool"`, and no other hash
 * field naming another hash. Any other answer with `result` 200 leaves the
 * outcome unknown (`broadcast-unknown`).
 */
function broadcastTaken(answer: unknown, hash: unknown): boolean {
  if (!isJsonObject(answer) || answer.result !== 200) return false;
  const { response, extra } = answer;
  if ([answer, response, extra].some(reportsFailure)) return false;
  if (
    !isJsonObject(extra) ||
    typeof hash !== "string" ||
    hash.length === 0 ||
    extra.hash !== hash ||
    extra.disposition !== "mempool"
  ) {
    return false;
  }
  const responseRecord = isRecord(response) ? response : undefined;
  const others = [
    responseRecord?.hash,
    responseRecord?.txHash,
    extra.txHash,
  ].filter((value) => value !== undefined);
  return others.every((value) => value === hash);
}

function journalPortableValue(
  value: unknown,
  seen = new Set<object>(),
): unknown {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new DacsError("signed Demos transaction contains a non-finite number");
    }
    return value;
  }
  if (typeof value === "bigint") return { $bigint: value.toString() };
  if (value instanceof Uint8Array) {
    return {
      $bytes: Buffer.from(value).toString("base64url"),
    };
  }
  if (typeof value !== "object" || value === null) {
    throw new DacsError(
      `signed Demos transaction contains unsupported ${typeof value}`,
    );
  }
  if (seen.has(value)) {
    throw new DacsError("signed Demos transaction contains a cycle");
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => journalPortableValue(item, seen));
    }
    if (value instanceof Map) {
      return {
        $map: [...value.entries()].map(([key, item]) => [
          journalPortableValue(key, seen),
          journalPortableValue(item, seen),
        ]),
      };
    }
    const record: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const item = (value as Record<string, unknown>)[key];
      if (item !== undefined) record[key] = journalPortableValue(item, seen);
    }
    return record;
  } finally {
    seen.delete(value);
  }
}

function serializeSignedTransaction(value: unknown): string {
  return canonicalize(journalPortableValue(value));
}

/**
 * The one concrete SubstrateAdapter, wrapping `@kynesyslabs/demosdk`. It
 * connects to a Demos RPC and implements `anchor`, `readAnchor`, `proxyFetch`,
 * `resolveIdentity` and `sign` against it.
 */
export class DemosAdapter implements SubstrateAdapter {
  #demosClient?: Demos;
  #initializePromise?: Promise<void>;
  #connectPromise?: Promise<void>;
  private readonly config: Readonly<Omit<DemosAdapterConfig, "secret">>;
  #pendingWalletSecret?: string;
  #connectionFailed = false;
  readonly #profile = activeRig()?.hash;
  readonly #proofConnection = crypto.randomUUID();
  private connected = false;
  private chainIdentity?: Readonly<DemosChainIdentity>;
  private activeWriteLease?: DemosWriteJournalLease;
  private activeWriteRecord?: DemosWriteJournalRecord;
  private heldBroadcastError?: AnchorWaitError;
  readonly #heldWaiters = new Set<(error: AnchorWaitError) => void>();
  #checkHeldWrite?: () => void;
  private readonly inclusionSaves = new WeakMap<DemosWriteJournalRecord, Promise<void>>();

  #requireDemos(): Demos {
    if (this.#demosClient === undefined) {
      throw new DacsError(
        "DemosAdapter client is not initialized — call await adapter.initialize() or await adapter.connect() first",
      );
    }
    return this.#demosClient;
  }

  private walletQueueKey(owner = this.getAddress()): string {
    return `${normalizeRpcQueueKey(this.config.rpc)}\0${owner.toLowerCase()}`;
  }

  private snapshot(
    ctx: AnchorContext,
    finishedAt = Date.now(),
  ): AnchorAttemptReceipt {
    const receipt = ctx.receipt;
    return {
      ...receipt,
      attempts: { ...receipt.attempts },
      timings: {
        ...receipt.timings,
        finishedAt,
        elapsedMs: Math.max(0, performance.now() - ctx.monotonicStartedAt),
      },
    };
  }

  private successReceipt(
    ctx: AnchorContext,
    finishedAt = Date.now(),
  ): AnchorReceipt {
    const receipt = this.snapshot(ctx, finishedAt);
    if (!receipt.address) {
      throw this.fail(
        ctx,
        "prepare-failed",
        `anchor ${receipt.name} completed without a storage address`,
      );
    }
    const record = this.activeWriteRecord;
    const demosEvidence = record && record.blockHash &&
        record.finalityProofHash && record.nativeRead
      ? this.writeEvidence(record)
      : undefined;
    return {
      ...receipt,
      address: receipt.address,
      ...(demosEvidence === undefined ? {} : { demosEvidence }),
    };
  }

  private emit(ctx: AnchorContext): void {
    if (!ctx.onProgress) return;
    try {
      ctx.onProgress(this.snapshot(ctx));
    } catch {
      // Observability must never alter transaction execution.
    }
  }

  private fail(
    ctx: AnchorContext,
    code: AnchorWaitError["code"],
    message: string,
    cause?: unknown,
  ): AnchorWaitError {
    return new AnchorWaitError(code, message, this.snapshot(ctx), {
      cause,
    });
  }

  private remaining(ctx: AnchorContext): number {
    return Math.max(0, ctx.deadline - performance.now());
  }

  /**
   * Race a non-cancellable demosdk call against the caller's total budget.
   * Composite stages can retain a more specific failure observed before the
   * shared deadline instead of replacing it with the outer stage name.
   * Given a function, it calls it only when the budget is not yet spent, so
   * no read is sent once the wait is already over.
   */
  private waitFor<T>(
    ctx: AnchorContext,
    call: Promise<T> | (() => Promise<T>),
    stage: string,
    timeoutFailure?: () => AnchorWaitError | undefined,
  ): Promise<T> {
    if (ctx.signal?.aborted) {
      return Promise.reject(
        this.fail(ctx, "cancelled", `anchor cancelled during ${stage}`),
      );
    }
    const remaining = this.remaining(ctx);
    if (remaining <= 0) {
      return Promise.reject(
        timeoutFailure?.() ??
          this.fail(ctx, "timeout", `anchor timed out during ${stage}`),
      );
    }
    const promise = typeof call === "function" ? call() : call;

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ctx.signal?.removeEventListener("abort", onAbort);
        fn();
      };
      const onAbort = () =>
        finish(() =>
          reject(
            this.fail(ctx, "cancelled", `anchor cancelled during ${stage}`),
          ),
        );
      const timer = setTimeout(
        () =>
          finish(() =>
            reject(
              timeoutFailure?.() ??
                this.fail(ctx, "timeout", `anchor timed out during ${stage}`),
            ),
          ),
        remaining,
      );
      ctx.signal?.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => finish(() => resolve(value)),
        (error) => finish(() => reject(error)),
      );
    });
  }

  private delay(
    ctx: AnchorContext,
    timeoutFailure?: () => AnchorWaitError | undefined,
  ): Promise<void> {
    const delayMs = Math.min(ctx.pollMs, this.remaining(ctx));
    return this.waitFor(
      ctx,
      new Promise<void>((resolve) => setTimeout(resolve, delayMs)),
      "poll delay",
      timeoutFailure,
    );
  }

  private newContext(
    name: string,
    timeoutMs: number,
    pollMs: number,
    opts?: AnchorWaitOptions,
  ): AnchorContext {
    const startedAt = Date.now();
    const monotonicStartedAt = performance.now();
    return {
      monotonicStartedAt,
      deadline: monotonicStartedAt + timeoutMs,
      pollMs,
      signal: opts?.signal,
      onProgress: opts?.onProgress,
      receipt: {
        name,
        state: "not-broadcast",
        attempts: { inclusionPolls: 0, visibilityReads: 0 },
        timings: { startedAt },
      },
    };
  }

  private recoveryContext(
    receipt: AnchorAttemptReceipt,
    pollMs: number,
  ): AnchorContext {
    return {
      monotonicStartedAt: performance.now() - (receipt.timings.elapsedMs ?? 0),
      deadline: performance.now() + AMBIGUOUS_WRITE_RECOVERY_MS,
      pollMs,
      receipt: {
        name: receipt.name,
        ...(receipt.address ? { address: receipt.address } : {}),
        ...(receipt.txRef ? { txRef: receipt.txRef } : {}),
        ...(receipt.completion ? { completion: receipt.completion } : {}),
        ...(receipt.blockNumber === undefined
          ? {}
          : { blockNumber: receipt.blockNumber }),
        state: receipt.state,
        ...(receipt.lastObservedState
          ? { lastObservedState: receipt.lastObservedState }
          : {}),
        attempts: { ...receipt.attempts },
        timings: {
          startedAt: receipt.timings.startedAt,
          ...(receipt.timings.acceptedAt === undefined
            ? {}
            : { acceptedAt: receipt.timings.acceptedAt }),
          ...(receipt.timings.includedAt === undefined
            ? {}
            : { includedAt: receipt.timings.includedAt }),
          ...(receipt.timings.readVisibleAt === undefined
            ? {}
            : { readVisibleAt: receipt.timings.readVisibleAt }),
        },
      },
    };
  }

  /**
   * Call the node search RPC directly and paginate it.
   *
   * demosdk 4.0.x's `StorageProgram.searchByName()` catches every transport/RPC
   * error and returns `[]`, which makes a lookup failure indistinguishable from
   * genuine absence. Immutable publication must fail closed, so this adapter
   * uses the same public nodeCall request while preserving failures. Each
   * page reply is byte-bounded before decode, limited to one page of items and
   * given a deadline (see searchStorageProgramsPage).
   */
  private async searchStorageProgramsByName(
    query: string,
    exactMatch: boolean,
  ): Promise<StorageProgramListItem[]> {
    const found = new Map<string, StorageProgramListItem>();
    for (let page = 0; page < STORAGE_SEARCH_MAX_PAGES; page += 1) {
      const pageItems = await this.searchStorageProgramsPage(
        query,
        exactMatch,
        STORAGE_SEARCH_PAGE_SIZE,
        page * STORAGE_SEARCH_PAGE_SIZE,
      );
      for (const item of pageItems) found.set(item.storageAddress, item);
      if (pageItems.length < STORAGE_SEARCH_PAGE_SIZE) {
        return [...found.values()];
      }
    }
    throw new SubstrateError(
      `storage-program search exceeded ${STORAGE_SEARCH_MAX_PAGES} pages`,
    );
  }

  /**
   * Request one search page of at most `limit` items from `offset` and check
   * it: an RPC envelope with result 200, at most `limit` items, and each item
   * with a string storageAddress and programName. Throws SubstrateError
   * otherwise, and on any failure of the bounded request.
   */
  private async searchStorageProgramsPage(
    query: string,
    exactMatch: boolean,
    limit: number,
    offset: number,
  ): Promise<StorageProgramListItem[]> {
    const payload = await this.requestBoundedJson(
      this.config.rpc,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          method: "nodeCall",
          params: [
            {
              message: "searchStoragePrograms",
              data: { query, options: { exactMatch, limit, offset } },
              muid: `dacs-storage-search-${Date.now()}-${offset}`,
            },
          ],
        }),
      },
      "storage-program search",
    );
    if (
      !isRecord(payload) ||
      payload.result !== 200 ||
      !Array.isArray(payload.response)
    ) {
      throw new SubstrateError(
        `storage-program search returned an invalid RPC response (result=${
          isRecord(payload) ? String(payload.result) : "none"
        })`,
      );
    }

    const pageItems = payload.response as StorageProgramListItem[];
    if (pageItems.length > limit) {
      throw new SubstrateError(
        `storage-program search returned more items than requested (${pageItems.length} > ${limit})`,
      );
    }
    for (const item of pageItems) {
      if (
        !item ||
        typeof item.storageAddress !== "string" ||
        typeof item.programName !== "string"
      ) {
        throw new SubstrateError(
          "storage-program search returned a malformed candidate",
        );
      }
    }
    return pageItems;
  }

  /**
   * GET the storage program at `address` from the node's REST route, the
   * request demosdk's `storagePrograms.read` makes, through the bounded
   * request. Rejects as requestBoundedJson does.
   */
  private readStorageProgram(address: string): Promise<unknown> {
    const root = this.config.rpc.endsWith("/")
      ? this.config.rpc
      : `${this.config.rpc}/`;
    return this.requestBoundedJson(
      new URL(`storage-program/${encodeURIComponent(address)}`, root).href,
      { method: "GET" },
      "storage-program read",
    );
  }

  /**
   * Send one request to the node and decode its JSON reply. Redirects are
   * refused, the reply is limited to STORAGE_SEARCH_MAX_RESPONSE_BYTES before
   * it is decoded, and the whole request, body included, must finish within
   * STORAGE_SEARCH_TIMEOUT_MS. Rejects on a redirect, HTTP failure, byte
   * excess, invalid JSON or timeout, naming `label`; the caller checks the
   * decoded value.
   */
  private async requestBoundedJson(
    url: string,
    init: RequestInit,
    label: string,
  ): Promise<unknown> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const cause = new SubstrateError(`${label} timed out`);
        controller.abort(cause);
        reject(cause);
      }, STORAGE_SEARCH_TIMEOUT_MS);
    });
    try {
      return await Promise.race([
        (async () => {
          const response = await fetch(url, {
            ...init,
            redirect: "error",
            signal: controller.signal,
          });
          if (response.redirected || (response.url && response.url !== new URL(url).href)) {
            void response.body?.cancel().catch(() => undefined);
            throw new SubstrateError(`${label} was redirected`);
          }
          if (!response.ok) {
            void response.body?.cancel().catch(() => undefined);
            throw new SubstrateError(
              `${label} failed with HTTP ${response.status}`,
            );
          }
          return await readBoundedDemosJson(
            response,
            STORAGE_SEARCH_MAX_RESPONSE_BYTES,
            controller.signal,
          );
        })(),
        timedOut,
      ]);
    } finally {
      clearTimeout(timer);
      // Also cancels an abandoned body once the request has settled.
      controller.abort();
    }
  }

  private async resolveChainIdentity(): Promise<string> {
    return (await this.getChainIdentityDetails()).genesisHash;
  }

  private async readGenesisHash(): Promise<string> {
    const genesisResult = await readDemosChainCall(this.config.rpc, "getBlockByNumber", { blockNumber: 0 });
    const genesis = isRecord(genesisResult) && isRecord(genesisResult.response)
      ? genesisResult.response
      : genesisResult;
    if (isRecord(genesis)) {
      const hash = typeof genesis.hash === "string"
        ? genesis.hash.trim().toLowerCase()
        : "";
      const number = genesis.number ?? genesis.id;
      if (hash && (number === undefined || number === 0)) {
        return hash;
      }
    }

    // Some deployed Demos nodes number their first queryable block as one and
    // return the literal `"error"` for block zero. In that layout, block one's
    // predecessor supplies the stable genesis/chain identifier.
    const firstResult = await readDemosChainCall(this.config.rpc, "getBlockByNumber", { blockNumber: 1 });
    const first = isRecord(firstResult) && isRecord(firstResult.response)
      ? firstResult.response
      : firstResult;
    const content = isRecord(first) && isRecord(first.content)
      ? first.content
      : undefined;
    const previousHash = typeof content?.previousHash === "string"
      ? content.previousHash.trim().toLowerCase()
      : "";
    if (
      !isRecord(first) ||
      first.number !== 1 ||
      first.status !== "confirmed" ||
      typeof first.hash !== "string" ||
      !first.hash.trim() ||
      !previousHash
    ) {
      throw new DacsError("Demos genesis block has no valid chain identity");
    }
    return previousHash;
  }

  /** Resolve and check the network; throws DemosChainIdentityError on refusal. */
  async getChainIdentityDetails(): Promise<Readonly<DemosChainIdentity>> {
    if (this.chainIdentity) return this.chainIdentity;
    const node = await readDemosChainCall(this.config.rpc, "getChainIdentity");
    if (node !== undefined && (!isJsonObject(node) ||
        !isDemosChainId(node.chainId) ||
        typeof node.genesisHash !== "string" || !node.genesisHash.trim() ||
        typeof node.genesisDataHash !== "string" || !node.genesisDataHash.trim())) {
      throw new DemosChainIdentityError("chain_identity_invalid");
    }
    if (node === undefined && this.config.expectedIdentity?.chainId !== undefined) {
      throw new DemosChainIdentityError("chain_identity_unavailable");
    }
    const genesisHash = await this.readGenesisHash();
    const identity: DemosChainIdentity = {
      chainId: isJsonObject(node) ? node.chainId as DemosChainIdentity["chainId"] : null,
      genesisHash,
      genesisDataHash: isJsonObject(node) ? (node.genesisDataHash as string).trim().toLowerCase() : null,
      source: node === undefined ? "genesis-read" : "node-call",
    };
    const expected = this.config.expectedIdentity;
    if ((isJsonObject(node) && (node.genesisHash as string).trim().toLowerCase() !== genesisHash) ||
        (expected && expected.genesisHash.trim().toLowerCase() !== genesisHash) ||
        (expected?.chainId !== undefined && (!isDemosChainId(expected.chainId) || expected.chainId !== identity.chainId)) ||
        (this.config.chainIdentity !== undefined && this.config.chainIdentity.trim().toLowerCase() !== genesisHash)) {
      throw new DemosChainIdentityError("chain_identity_mismatch");
    }
    this.chainIdentity = Object.freeze(identity);
    return this.chainIdentity;
  }

  /** Checked Demos genesis hash used to bind guarded plans. */
  async getChainIdentity(): Promise<string> {
    return this.resolveChainIdentity();
  }

  private async acquireWriteLease(): Promise<DemosWriteJournalLease> {
    if (!this.config.writeJournal) {
      throw new DacsError(
        "Demos writes require a durable writeJournal; read-only adapters may omit it",
      );
    }
    return this.config.writeJournal.acquire({
      chainIdentity: await this.resolveChainIdentity(),
      wallet: this.#requireDemos().getAddress().toLowerCase(),
    });
  }

  private async putActiveWrite(
    stage: DemosWriteStage,
    patch: Partial<DemosWriteJournalRecord> = {},
  ): Promise<void> {
    const lease = this.activeWriteLease;
    const current = this.activeWriteRecord;
    if (!lease || !current) {
      throw new DacsError("Demos write journal has no active fenced record");
    }
    const currentRank = JOURNAL_STAGE_RANK[current.stage];
    const requestedRank = JOURNAL_STAGE_RANK[stage];
    const nextStage = requestedRank >= currentRank ? stage : current.stage;
    const next: DemosWriteJournalRecord = {
      ...current,
      ...patch,
      generation: lease.generation,
      stage: nextStage,
      updatedAt: Date.now(),
    };
    this.activeWriteRecord = next;
    await lease.put(next);
  }

  /** Read the lease again after the last wait before a signature or a proxy start. */
  private async signingFence(ctx: AnchorContext, lease: DemosWriteJournalLease): Promise<void> {
    try {
      await this.waitFor(ctx, () => lease.assertCurrent(), "signing fence");
    } catch (error) {
      if (error instanceof AnchorWaitError) throw error;
      throw this.fail(ctx, "prepare-failed", "Nothing was signed: the Demos wallet lease is no longer current", error);
    }
  }

  /** Call this in the same synchronous step as the signer, with no wait in between. */
  private assertMaySign(
    ctx: AnchorContext, lease: DemosWriteJournalLease, client: Demos, owner: string,
  ): void {
    if (ctx.signal?.aborted) throw this.fail(ctx, "cancelled", "cancelled before signing");
    if (this.remaining(ctx) <= 0) throw this.fail(ctx, "timeout", "timed out before signing");
    const { snapshot, key } = lease;
    if (this.activeWriteLease !== lease || !this.connected || this.#requireDemos() !== client ||
        !sameDemosWallet(client.getAddress(), owner) || !sameDemosWallet(key.wallet, owner) ||
        snapshot.generation !== lease.generation || snapshot.wallet !== key.wallet ||
        snapshot.chainIdentity !== key.chainIdentity) {
      throw this.fail(ctx, "prepare-failed", "Nothing was signed: the Demos wallet or its lease changed");
    }
  }

  private async withWriteLease<T>(
    start: () => Promise<QueuedWrite<T>>,
  ): Promise<QueuedWrite<T>> {
    const lease = await this.acquireWriteLease();
    this.activeWriteLease = lease;
    this.activeWriteRecord = undefined;
    try {
      const queued = await start();
      const safe = queued.safe.finally(async () => {
        this.activeWriteRecord = undefined;
        this.activeWriteLease = undefined;
        await lease.release();
      });
      return { result: queued.result, safe };
    } catch (error) {
      this.activeWriteRecord = undefined;
      this.activeWriteLease = undefined;
      await lease.release();
      throw error;
    }
  }

  private observeIndexEventually(
    record: DemosWriteJournalRecord,
    pollMs: number,
  ): void {
    const journal = this.config.writeJournal;
    const key = this.activeWriteLease?.key;
    if (!journal || !key) return;
    void (async () => {
      await sleep(Math.max(1, pollMs));
      const resolution = await this.resolveAnchorByIndex(
        record.logicalName,
        record.owner,
      );
      if (
        resolution.status !== "present" ||
        resolution.address !== record.nativeAddress
      ) return;
      const lease = await journal.acquire({ ...key });
      try {
        const current = lease.snapshot.records.find(
          (candidate) => candidate.writeId === record.writeId,
        );
        if (!current) return;
        await lease.put({
          ...current,
          generation: lease.generation,
          stage: "index-visible",
          indexRead: {
            address: record.nativeAddress,
            observedAt: Date.now(),
          },
          updatedAt: Date.now(),
        });
      } finally {
        await lease.release();
      }
    })().catch(() => {
      // Index visibility is diagnostic after authenticated native readback.
      // The durable native-visible record remains authoritative on failure.
    });
  }

  private async assertConfirmedFeeWithinCap(
    validity: unknown,
    requireConfirmedFee = false,
  ): Promise<bigint | undefined> {
    return assertDemosConfirmedWriteFee(
      validity,
      (message, args) => this.#requireDemos().nodeCall(message, args),
      this.config.maximumFeeOs,
      requireConfirmedFee,
    );
  }

  private readActiveOsDenomination(
    ctx: AnchorContext,
    stage: "before-sign" | "signed-unsaved" = "before-sign",
  ): Promise<Record<string, unknown>> {
    return readActiveDemosNetworkInfo((message, args) =>
      this.waitFor(
        ctx,
        () => this.#requireDemos().nodeCall(message, args),
        "OS denomination check",
      ),
    { stage });
  }

  /**
   * Before signing, require active OS denomination and a balance that covers
   * this record together with the earlier writes still counted for the wallet.
   */
  private async assertBalanceCoversRecord(
    ctx: AnchorContext,
    data: Record<string, unknown>,
  ): Promise<void> {
    const refusal = (why: string, cause?: unknown) => this.fail(
      ctx,
      "prepare-failed",
      `Demos record ${ctx.receipt.name} was not signed and nothing was sent: ${why}`,
      cause,
    );
    const demos = this.#requireDemos();
    const lease = this.activeWriteLease;
    if (!lease) throw new DacsError("Demos write journal lease is missing");
    const fundsReader = {
      getAddress: () => demos.getAddress(),
      getAddressInfo: (address: string) => demos.getAddressInfo(address),
      nodeCall: (message: string, args: Record<string, unknown>) =>
        message === "getNetworkInfo"
          ? this.waitFor(ctx, () => demos.nodeCall(message, args), "OS denomination check")
          : demos.nodeCall(message, args),
    };
    let funds: Awaited<ReturnType<typeof readDemosWriteFunds>>;
    try {
      funds = await this.waitFor(
        ctx, () => readDemosWriteFunds(fundsReader, data, lease.snapshot),
        "wallet balance check",
      );
    } catch (error) {
      if (error instanceof AnchorWaitError) throw error;
      if (error instanceof OsDenominationRequiredError) {
        throw this.fail(ctx, OS_DENOMINATION_REQUIRED, error.message, error.cause);
      }
      if (error instanceof DacsError && error.code === SIGNATURE_DOMAIN_REQUIRED) {
        throw this.fail(ctx, SIGNATURE_DOMAIN_REQUIRED, error.message, error.cause);
      }
      const detail = error instanceof SubstrateError ? `: ${error.message}` : "";
      throw refusal(`the wallet's balance could not be compared with the record's fees${detail}`, error);
    }
    if (funds.balanceOs < funds.earlierOs + funds.costOs) {
      throw refusal(funds.earlierOs === 0n
        ? `the wallet holds ${funds.balanceOs} OS and the record costs ${funds.costOs} OS; add DEM and write it again`
        : `the wallet holds ${funds.balanceOs} OS. The check counts ${funds.earlierOs} OS for earlier writes ` +
          `and ${funds.costOs} OS for this record. Wait for the account number to advance or add DEM before retrying`);
    }
  }

  /**
   * Refuse a signed write that lacks active OS text denomination or whose fee
   * is over a ceiling or unreadable, while the node has nothing yet.
   */
  private async assertSignedFeeWithinCaps(
    ctx: AnchorContext,
    signed: unknown,
    feeBudget?: DemosFeeBudget,
  ): Promise<void> {
    const ceilings = [this.config.maximumFeeOs, feeBudget?.maximumPerWriteFeeOs]
      .filter((ceiling) => ceiling !== undefined);
    let checked: Awaited<ReturnType<typeof verifyDemosSignedWriteOs>>;
    try {
      checked = await verifyDemosSignedWriteOs(
        signed,
        () => this.readActiveOsDenomination(ctx, "signed-unsaved"),
        ceilings,
        this.#requireDemos().getAddress(),
      );
    } catch (error) {
      if (error instanceof AnchorWaitError) throw error;
      if (error instanceof OsDenominationRequiredError) {
        throw this.fail(ctx, OS_DENOMINATION_REQUIRED, error.message, error.cause);
      }
      if (error instanceof DacsError && error.code === SIGNATURE_DOMAIN_REQUIRED) {
        throw this.fail(ctx, SIGNATURE_DOMAIN_REQUIRED, error.message, error.cause);
      }
      throw error;
    }
    if (checked.problem !== undefined) {
      throw this.fail(ctx, "prepare-failed", checked.problem);
    }
  }

  /**
   * Ask the node to confirm a write whose hash the journal already holds, then
   * save the broadcast intent. Confirmation posts the signed bytes. Only a
   * local stop or proof that no post connected can end the write here.
   */
  private async confirmSavedWrite(
    ctx: AnchorContext,
    signed: Parameters<Demos["tx"]["confirm"]>[0],
    txRef: string,
    feeBudget?: DemosFeeBudget,
  ): Promise<Awaited<ReturnType<Demos["tx"]["confirm"]>>> {
    const demos = this.#requireDemos();
    const neverConnected = watchTransactionPosts(demos);
    let unreadableReference = false;
    let started = false;
    try {
      const validity = await this.waitFor(
        ctx,
        () => {
          started = true;
          return demos.tx.confirm(signed, demos);
        },
        "confirmation",
      );
      const { response } = validity as unknown as {
        response?: { data?: { valid?: unknown; transaction?: { hash?: string }; reference_block?: unknown } };
      };
      const reference = response?.data?.reference_block;
      if (response?.data != null && Object.hasOwn(response.data, "reference_block")) {
        if (!isNonNegativeBlockNumber(reference)) {
          unreadableReference = true;
          await this.putActiveWrite("signed", { confirmedReference: null });
          throw new SubstrateError("The reference block from confirmation cannot be read");
        }
        await this.putActiveWrite("signed", { confirmedReference: reference });
      }
      if (isDemosTransportFailure(validity) || response?.data?.valid === false) {
        throw new SubstrateError("the node did not confirm it");
      }
      const confirmedTxRef = response?.data?.transaction?.hash;
      if (confirmedTxRef !== undefined && confirmedTxRef !== txRef) {
        throw new SubstrateError(
          `confirmation returned transaction hash ${confirmedTxRef}; expected ${txRef}`,
        );
      }
      const confirmedFeeOs = await this.waitFor(
        ctx,
        this.assertConfirmedFeeWithinCap(validity, feeBudget !== undefined),
        "confirmed fee ceiling",
      );
      if (this.remaining(ctx) <= 0) {
        throw this.fail(ctx, "timeout", "timed out before broadcast");
      }
      await this.putActiveWrite(
        "broadcast-intent",
        feeBudget === undefined || confirmedFeeOs === undefined
          ? {}
          : { feeBudget: this.reserveAggregateFeeBudget(feeBudget, confirmedFeeOs) },
      );
      return validity;
    } catch (error) {
      if (!started || (!unreadableReference && neverConnected())) {
        await saveWriteFailure(this.activeWriteLease!, this.activeWriteRecord!, "not-sent");
        ctx.receipt.state = "not-broadcast";
        throw this.fail(ctx, error instanceof AnchorWaitError ? error.code : "prepare-failed",
          `Demos write ${txRef} was not sent during confirmation`, error);
      }
      throw this.fail(
        ctx,
        error instanceof AnchorWaitError ? error.code : "prepare-failed",
        `Demos write ${txRef} may have been sent, but was not broadcast: ` +
          `${error instanceof Error ? error.message : String(error)}. ` +
          "Its journal entry is kept, so the wallet stays blocked until that " +
          "transaction is found; nothing is resent.",
        error,
      );
    }
  }

  /**
   * The reservation of the active write at `feeOs`. Before `confirm` that is the
   * per-write maximum, so the total limit holds while the real fee is unknown.
   */
  private reserveAggregateFeeBudget(input: DemosFeeBudget, feeOs: bigint) {
    const lease = this.activeWriteLease;
    if (!lease) throw new DacsError("Demos write journal lease is missing");
    let reserved = 0n;
    for (const record of lease.snapshot.records) {
      const budget = record.feeBudget;
      if (budget?.budgetId !== input.budgetId ||
          record.writeId === this.activeWriteRecord?.writeId) continue;
      if (BigInt(budget.maximumTotalFeeOs) !== input.maximumTotalFeeOs) {
        throw new DacsError("Demos aggregate fee budget ceiling conflicts with its journal");
      }
      if (BigInt(budget.maximumPerWriteFeeOs) !== input.maximumPerWriteFeeOs) {
        throw new DacsError("Demos per-write fee budget ceiling conflicts with its journal");
      }
      reserved += BigInt(budget.reservedFeeOs);
    }
    if (feeOs > input.maximumPerWriteFeeOs) {
      throw new SubstrateError("Demos confirmed fee exceeds per-write purchase budget");
    }
    if (reserved + feeOs > input.maximumTotalFeeOs) {
      throw new SubstrateError("Demos aggregate confirmed fee exceeds purchase budget");
    }
    return {
      budgetId: input.budgetId,
      maximumPerWriteFeeOs: input.maximumPerWriteFeeOs.toString(),
      maximumTotalFeeOs: input.maximumTotalFeeOs.toString(),
      reservedFeeOs: feeOs.toString(),
    };
  }

  constructor(config: DemosAdapterConfig) {
    if (config === null || typeof config !== "object" || nodeTypes.isProxy(config)) {
      throw new DacsError("DemosAdapterConfig must be stable data");
    }
    const rpc = stableAdapterConfigValue(config, "rpc");
    const secret = stableAdapterConfigValue(config, "secret");
    const maximumFeeOs = stableAdapterConfigValue(config, "maximumFeeOs");
    const writeJournal = stableAdapterConfigValue(config, "writeJournal");
    const chainIdentity = stableAdapterConfigValue(config, "chainIdentity");
    if (typeof rpc !== "string" || rpc.length === 0) {
      throw new Error("DemosAdapter requires an rpc URL");
    }
    if (maximumFeeOs !== undefined &&
        (typeof maximumFeeOs !== "bigint" || maximumFeeOs < 0n)) {
      throw new Error("DemosAdapter maximumFeeOs must be a non-negative bigint");
    }
    if (secret !== undefined && (typeof secret !== "string" || secret.length === 0)) {
      throw new DacsError(
        "DemosAdapterConfig.secret must be a non-empty string when supplied",
      );
    }
    if (chainIdentity !== undefined && typeof chainIdentity !== "string") {
      throw new DacsError("DemosAdapterConfig.chainIdentity must be a string");
    }
    this.config = Object.freeze({
      rpc,
      ...(config.expectedIdentity === undefined ? {} : { expectedIdentity: Object.freeze({ ...config.expectedIdentity }) }),
      ...(writeJournal === undefined
        ? {}
        : { writeJournal: writeJournal as DemosWriteJournal }),
      ...(maximumFeeOs === undefined ? {} : { maximumFeeOs }),
      ...(chainIdentity === undefined ? {} : { chainIdentity }),
    });
    this.#pendingWalletSecret = secret;
  }

  /**
   * Lazily load `@kynesyslabs/demosdk/websdk` and construct `raw` without
   * opening a network or wallet connection. Safe to call more than once.
   */
  async initialize(): Promise<void> {
    if (this.#connectionFailed) {
      throw new DacsError(
        "DemosAdapter initialization previously failed; construct a new adapter",
      );
    }
    if (this.#demosClient !== undefined) return;
    if (this.#initializePromise !== undefined) return this.#initializePromise;
    this.#initializePromise = (async () => {
      try {
        const DemosCtor = await loadDemosConstructor();
        if (this.#connectionFailed) {
          throw new DacsError(
            "DemosAdapter initialization previously failed; construct a new adapter",
          );
        }
        if (this.#demosClient === undefined) {
          this.#demosClient = createDemosClient(DemosCtor);
        }
      } catch (error) {
        this.#connectionFailed = true;
        this.#pendingWalletSecret = undefined;
        throw error;
      } finally {
        this.#initializePromise = undefined;
      }
    })();
    return this.#initializePromise;
  }

  /** Underlying demosdk instance after `initialize()` or `connect()`. */
  get raw(): DemosRawClient {
    return this.#requireDemos();
  }

  /**
   * Concrete Demos transaction-history seam for the public discovery scanner.
   * The owner is explicit so a read-only Directory can enumerate another
   * producer without possessing that producer's wallet.
   */
  createAnchorHistoryPageFetcher(
    expectedOwner: string,
  ): AnchorHistoryPageFetcher {
    if (!this.connected) {
      throw new Error("DemosAdapter not connected — call connect() first");
    }
    return createDemosHistoryPageFetcher(this.#requireDemos(), expectedOwner);
  }

  #deployment?: string;
  async #checkDeployment(chainIdentity: string) {
    if (this.#profile !== activeRig()?.hash) throw new DacsError("The signed profile changed");
    const route = qualifiedWindowBuild(await readDemosChainCall(this.config.rpc, "getNetworkInfo"),
      { endpoint: new URL(this.config.rpc).href, connectionId: this.#proofConnection, chainIdentity });
    if ((this.#deployment ??= route) !== route) throw new DacsError("The node changed during repair");
  }

  async connect(): Promise<void> {
    if (this.connected) return;
    if (this.#connectionFailed) {
      throw new DacsError(
        "DemosAdapter initialization previously failed; construct a new adapter",
      );
    }
    if (this.#connectPromise !== undefined) return this.#connectPromise;
    this.#connectPromise = (async () => {
      const walletSecret = this.#pendingWalletSecret;
      this.#pendingWalletSecret = undefined;
      try {
        await this.initialize();
        const demos = this.#requireDemos();
        await demos.connect(this.config.rpc);
        if (walletSecret !== undefined) {
          if (this.#profile || activeRig()) await this.#checkDeployment(await this.resolveChainIdentity());
          await demos.connectWallet(walletSecret);
        }
        this.connected = true;
      } catch (error) {
        this.#connectionFailed = true;
        throw error;
      } finally {
        // A failed initialization requires a new adapter. Never retain a wallet
        // secret indefinitely merely to make a later retry convenient.
        this.#pendingWalletSecret = undefined;
        this.#connectPromise = undefined;
      }
    })();
    return this.#connectPromise;
  }

  getAddress(): string {
    if (!this.connected) {
      throw new Error("DemosAdapter not connected — call connect() first");
    }
    return this.#requireDemos().getAddress();
  }

  private demosEvidenceMatchesObservations(
    evidence: Readonly<DemosWriteEvidence>,
    transactionResult: unknown,
    blockResult: unknown,
    nativeResult: unknown,
  ): boolean {
    const transaction = isRecord(transactionResult) &&
        isRecord(transactionResult.response)
      ? transactionResult.response
      : transactionResult;
    const block = isRecord(blockResult) && isRecord(blockResult.response)
      ? blockResult.response
      : blockResult;
    if (!isRecord(transaction) || !isRecord(block) || !isRecord(nativeResult)) {
      return false;
    }
    const signed = JSON.parse(evidence.signedTransaction) as unknown;
    const signedContent = isRecord(signed) && isRecord(signed.content)
      ? signed.content
      : undefined;
    const blockContent = isRecord(block.content) ? block.content : undefined;
    const orderedTransactions = Array.isArray(blockContent?.ordered_transactions)
      ? blockContent.ordered_transactions
      : [];
    const contentDifferences = isRecord(transaction.content) && signedContent
      ? demosTransactionContentDifferencePaths(
          signedContent,
          transaction.content,
          evidence.transactionRef,
        )
      : ["content"];
    if (
      transaction.status !== "confirmed" ||
      transaction.hash !== evidence.transactionRef ||
      transaction.blockNumber !== evidence.blockNumber ||
      !isRecord(transaction.content) ||
      !signedContent ||
      contentDifferences.length > 0 ||
      block.status !== "confirmed" ||
      block.number !== evidence.blockNumber ||
      block.hash !== evidence.blockHash ||
      demosBlockTimestampMs(blockContent?.timestamp) !== evidence.blockTimestamp ||
      !orderedTransactions.includes(evidence.transactionRef) ||
      block.validation_data === undefined ||
      !demosFinalityProofMatches({ text: evidence.finalityProof }, serializeSignedTransaction(block.validation_data)) ||
      nativeResult.success !== true ||
      nativeResult.storageAddress !== evidence.nativeAddress ||
      typeof nativeResult.owner !== "string" ||
      nativeResult.owner.toLowerCase() !== evidence.writer.toLowerCase() ||
      nativeResult.programName !== evidence.nativeRead.programName ||
      !isJsonObject(nativeResult.data) ||
      exactJsonHash(nativeResult.data) !== evidence.nativeRead.valueHash
    ) {
      return false;
    }
    const metadataHash = nativeResult.metadata === undefined ||
        nativeResult.metadata === null
      ? undefined
      : isJsonObject(nativeResult.metadata)
        ? exactJsonHash(nativeResult.metadata)
        : null;
    if (metadataHash === null || metadataHash !== evidence.nativeRead.metadataHash) {
      return false;
    }
    const provenance = evidence.operation === "create"
      ? nativeResult.createdByTx
      : nativeResult.lastModifiedByTx;
    const interactions = Array.isArray(nativeResult.interactionTxs)
      ? nativeResult.interactionTxs
      : [];
    return provenance === evidence.transactionRef ||
      interactions.includes(evidence.transactionRef) ||
      (provenance === undefined && interactions.length === 0);
  }

  /** Re-authenticate full adapter-produced Demos evidence against this node. */
  async verifyDemosWriteEvidence(
    evidence: Readonly<DemosWriteEvidence>,
  ): Promise<boolean> {
    if (!this.connected) {
      throw new Error("DemosAdapter not connected — call connect() first");
    }
    assertDemosWriteEvidence(evidence);
    if (await this.resolveChainIdentity() !== evidence.chainIdentity) return false;

    const observations = await Promise.all([
      this.#requireDemos().getTxByHash(evidence.transactionRef),
      this.#requireDemos().getBlockByNumber(evidence.blockNumber),
      this.#requireDemos().storagePrograms.read(evidence.nativeAddress),
    ]) as unknown[];
    const signed = JSON.parse(evidence.signedTransaction) as { content: Record<string, unknown> };
    return this.demosEvidenceMatchesObservations(
      evidence,
      await this.transactionToCompare(
        observations[0],
        evidence.transactionRef,
        evidence.writer,
        signed.content,
      ),
      observations[1],
      observations[2],
    );
  }

  /**
   * The transaction of a `getTxByHash` answer for comparison with its signed content: a reference block the node returns in
   * `attrs` is part of `content` when the hash and the sender's signature prove it was signed. Null when the answer names two.
   */
  private async transactionToCompare(
    transactionResult: unknown,
    hash: string,
    sender: string,
    signedContent: unknown,
    readNetworkInfo = (): Promise<unknown> => this.#requireDemos().nodeCall("getNetworkInfo", {}),
  ): Promise<unknown> {
    const transaction = isRecord(transactionResult) &&
        isRecord(transactionResult.response)
      ? transactionResult.response
      : transactionResult;
    if (!isRecord(transaction)) return transaction;
    const content = await withSignedReferenceBlock({
      hash,
      sender,
      signedContent,
      content: transaction.content,
      transaction,
      signedMessage: async () =>
        demosSignedMessage(await readNetworkInfo(), hash, transaction.blockNumber),
    });
    return content === transaction.content ? transaction : { ...transaction, content };
  }

  /** Re-authenticate a compact portable CORE AnchorReceipt without name-index IO. */
  async verifyDemosAnchorReceipt(
    receipt: Readonly<ProtocolAnchorReceipt>,
  ): Promise<boolean> {
    if (!this.connected) {
      throw new Error("DemosAdapter not connected — call connect() first");
    }
    const proof = decodeDemosAnchorReceiptProof(receipt);
    if (await this.resolveChainIdentity() !== proof.chainIdentity) return false;
    const nonce = Number(receipt.nonce);
    const blockNumber = Number(receipt.blockRef!.height);
    const observations = await Promise.all([
      this.#requireDemos().getTxByHash(receipt.transactionRef.value),
      this.#requireDemos().getBlockByNumber(blockNumber),
      this.#requireDemos().storagePrograms.read(receipt.nativeAddress),
    ]) as unknown[];
    const transactionResult = observations[0];
    const blockResult = observations[1];
    const transaction = isRecord(transactionResult) &&
        isRecord(transactionResult.response)
      ? transactionResult.response
      : transactionResult;
    const block = isRecord(blockResult) && isRecord(blockResult.response)
      ? blockResult.response
      : blockResult;
    if (!isRecord(transaction) || !isRecord(block) ||
        block.validation_data === undefined) {
      return false;
    }
    // The receipt holds only a hash of the signed transaction. The answer is taken as served when it has that hash.
    const served = demosSignedTransactionProofHash(transaction) === proof.signedTransactionHash;
    const holder = served ? transaction.content : transaction.attrs;
    const compared = await this.transactionToCompare(
      transaction,
      receipt.transactionRef.value,
      proof.writer,
      holder,
    );
    if (!isRecord(compared) || !isRecord(compared.content)) return false;
    const finalityProof = serializeSignedTransaction(block.validation_data);
    const evidence: DemosWriteEvidence = {
      evidenceVersion: "1",
      chainIdentity: proof.chainIdentity,
      writer: proof.writer,
      logicalName: receipt.logicalAddress,
      nativeAddress: receipt.nativeAddress,
      operation: proof.operation,
      nonce,
      transactionRef: receipt.transactionRef.value,
      signedTransaction: serializeSignedTransaction(compared),
      signedTransactionHash: proof.signedTransactionHash,
      blockNumber,
      blockHash: receipt.blockRef!.id,
      blockTimestamp: receipt.blockRef!.timestamp!,
      finalityProof,
      finalityProofHash: sha256Hex(finalityProof),
      nativeRead: {
        owner: proof.writer,
        programName: proof.nativeRead.programName,
        valueHash: proof.nativeRead.valueHash,
        ...(proof.nativeRead.metadataHash === undefined
          ? {}
          : { metadataHash: proof.nativeRead.metadataHash }),
        observedAt: proof.nativeRead.observedAt,
      },
    };
    assertDemosWriteEvidence(evidence);
    if (!demosFinalityProofMatches({ hash: proof.finalityProofHash }, finalityProof)) {
      throw new DacsError("Demos write evidence has an invalid proof hash (finality)");
    }
    if (!demosWriteEvidenceBindsReceiptContent(
      evidence,
      receipt.logicalAddress,
      receipt.contentHash,
    )) return false;
    return this.demosEvidenceMatchesObservations(
      evidence,
      compared,
      observations[1],
      observations[2],
    );
  }

  /**
   * Recover a portable CORE receipt for an already-finalized native Demos
   * Storage Program write. This is the read-side counterpart to
   * `demosWriteEvidenceToAnchorReceipt`: it follows the native provenance tx,
   * authenticates its canonical block and exact current readback, and never
   * treats an RPC/provenance failure as absence.
   */
  async resolveDemosAnchorReceipt(
    input: Readonly<DemosAnchorReceiptLookup>,
  ): Promise<ProtocolAnchorReceipt | null> {
    if (!this.connected) {
      throw new Error("DemosAdapter not connected — call connect() first");
    }
    if (!isRecord(input) ||
        typeof input.logicalAddress !== "string" || input.logicalAddress.length === 0 ||
        input.logicalAddress.trim() !== input.logicalAddress ||
        typeof input.nativeAddress !== "string" || input.nativeAddress.length === 0 ||
        input.nativeAddress.trim() !== input.nativeAddress ||
        typeof input.contentHash !== "string" || !/^[0-9a-f]{64}$/.test(input.contentHash) ||
        typeof input.writer !== "string" || input.writer.length === 0 ||
        input.writer.trim() !== input.writer) {
      throw new TypeError("Demos anchor receipt lookup is invalid");
    }

    let nativeObservation: unknown;
    try {
      nativeObservation = await this.#requireDemos().storagePrograms.read(input.nativeAddress);
    } catch (error) {
      if (httpStatus(error) === 404) return null;
      throw new SubstrateError("Demos receipt native read failed", { cause: error });
    }
    if (!isRecord(nativeObservation)) {
      throw new SubstrateError("Demos receipt native read is malformed");
    }
    const nativeMarker =
      `${nativeObservation.errorCode ?? ""} ${nativeObservation.error ?? ""}`.toLowerCase();
    if (nativeObservation.success !== true) {
      if (nativeMarker.includes("not_found") || nativeMarker.includes("not found")) {
        return null;
      }
      throw new SubstrateError("Demos receipt native read is indeterminate");
    }
    if (nativeObservation.storageAddress !== input.nativeAddress ||
        typeof nativeObservation.owner !== "string" ||
        typeof nativeObservation.programName !== "string" ||
        !isJsonObject(nativeObservation.data)) {
      throw new SubstrateError("Demos receipt native read lacks exact provenance");
    }

    // The latest mutation is authoritative when present. Falling back from a
    // malformed latest update to the create transaction could authenticate a
    // stale value that was later changed and then restored byte-for-byte.
    const latestProvenance = typeof nativeObservation.lastModifiedByTx === "string" &&
        nativeObservation.lastModifiedByTx.length > 0
      ? nativeObservation.lastModifiedByTx
      : nativeObservation.createdByTx;
    let provenanceCandidates = typeof latestProvenance === "string" &&
        latestProvenance.length > 0
      ? [latestProvenance]
      : [];
    if (provenanceCandidates.length === 0) {
      provenanceCandidates = await this.resolveDemosProvenanceFromHistory(
        input.nativeAddress,
        nativeObservation,
      );
    }

    let lastFailure: unknown;
    for (const transactionRef of provenanceCandidates) {
      try {
        const transactionObservation = await this.#requireDemos().getTxByHash(transactionRef);
        const transaction = isRecord(transactionObservation) &&
            isRecord(transactionObservation.response)
          ? transactionObservation.response
          : transactionObservation;
        if (!isRecord(transaction) || transaction.status !== "confirmed" ||
            transaction.hash !== transactionRef || !isRecord(transaction.content)) {
          throw new SubstrateError("Demos receipt transaction is not canonical");
        }
        const blockNumber = demosNonNegativeInteger(transaction.blockNumber);
        const nonce = demosNonNegativeInteger(transaction.content.nonce);
        const tuple = Array.isArray(transaction.content.data)
          ? transaction.content.data : [];
        const payload = isRecord(tuple[1]) ? tuple[1] : undefined;
        const operation = payload?.operation === "CREATE_STORAGE_PROGRAM"
          ? "create" as const
          : payload?.operation === "WRITE_STORAGE"
            ? "update" as const
            : undefined;
        if (blockNumber === undefined || nonce === undefined || operation === undefined) {
          throw new SubstrateError("Demos receipt transaction lacks write provenance");
        }

        const blockObservation = await this.#requireDemos().getBlockByNumber(blockNumber);
        const block = isRecord(blockObservation) && isRecord(blockObservation.response)
          ? blockObservation.response : blockObservation;
        const blockContent = isRecord(block) && isRecord(block.content)
          ? block.content : undefined;
        const blockTimestamp = demosBlockTimestampMs(blockContent?.timestamp);
        if (!isRecord(block) || typeof block.hash !== "string" ||
            blockTimestamp === undefined || block.validation_data === undefined) {
          throw new SubstrateError("Demos receipt block is malformed");
        }
        const finalityProof = serializeSignedTransaction(block.validation_data);
        const signedTransaction = serializeSignedTransaction(transaction);
        const metadataHash = nativeObservation.metadata === undefined ||
            nativeObservation.metadata === null
          ? undefined
          : isJsonObject(nativeObservation.metadata)
            ? exactJsonHash(nativeObservation.metadata)
            : null;
        if (metadataHash === null) {
          throw new SubstrateError("Demos receipt metadata is malformed");
        }
        const evidence: DemosWriteEvidence = {
          evidenceVersion: "1",
          chainIdentity: await this.resolveChainIdentity(),
          writer: nativeObservation.owner,
          logicalName: input.logicalAddress,
          nativeAddress: input.nativeAddress,
          operation,
          nonce,
          transactionRef,
          signedTransaction,
          signedTransactionHash: demosSignedTransactionProofHash(transaction),
          blockNumber,
          blockHash: block.hash,
          blockTimestamp,
          finalityProof,
          finalityProofHash: sha256Hex(finalityProof),
          nativeRead: {
            owner: nativeObservation.owner,
            programName: nativeObservation.programName,
            valueHash: exactJsonHash(nativeObservation.data),
            ...(metadataHash === undefined ? {} : { metadataHash }),
            observedAt: Date.now(),
          },
        };
        assertDemosWriteEvidence(evidence);
        if (!this.demosEvidenceMatchesObservations(
          evidence,
          transaction,
          block,
          nativeObservation,
        )) {
          throw new SubstrateError("Demos receipt observations are inconsistent");
        }
        return demosWriteEvidenceToAnchorReceipt({
          logicalAddress: input.logicalAddress,
          contentHash: input.contentHash,
          writer: input.writer,
          evidence,
        });
      } catch (error) {
        lastFailure = error;
      }
    }
    throw new SubstrateError("Demos receipt provenance could not be authenticated", {
      cause: lastFailure,
    });
  }

  /**
   * Older public nodes omit `createdByTx`/`lastModifiedByTx` from otherwise
   * complete Storage Program reads. Recover the latest owner mutation from a
   * stable, exhaustively paged owner history; any malformed row, moving head,
   * unsupported latest operation or post-scan native change fails closed.
   */
  private async resolveDemosProvenanceFromHistory(
    nativeAddress: string,
    nativeObservation: Readonly<Record<string, unknown>>,
  ): Promise<string[]> {
    const owner = normalizedDemosAddress(nativeObservation.owner);
    if (owner === undefined) {
      throw new SubstrateError("Demos receipt native owner is invalid");
    }
    const ownerAddress = `0x${owner}`;
    const rows: unknown[] = [];
    let firstHash: string | undefined;
    for (let page = 0; page < RECEIPT_HISTORY_MAX_PAGES; page += 1) {
      const start = page * RECEIPT_HISTORY_PAGE_SIZE;
      const raw = await this.#requireDemos().getTransactionHistory(
        ownerAddress,
        "storageProgram",
        { start, limit: RECEIPT_HISTORY_PAGE_SIZE },
      ) as unknown;
      if (!Array.isArray(raw) || raw.length > RECEIPT_HISTORY_PAGE_SIZE) {
        throw new SubstrateError("Demos receipt history page is malformed");
      }
      if (page === 0 && raw.length > 0) {
        const head = raw[0];
        if (!isRecord(head) || typeof head.hash !== "string" || head.hash.length === 0) {
          throw new SubstrateError("Demos receipt history head is malformed");
        }
        firstHash = head.hash;
      }
      rows.push(...raw);
      if (raw.length < RECEIPT_HISTORY_PAGE_SIZE) {
        const lookahead = await this.#requireDemos().getTransactionHistory(
          ownerAddress,
          "storageProgram",
          { start: start + raw.length, limit: 1 },
        ) as unknown;
        if (!Array.isArray(lookahead) || lookahead.length !== 0) {
          throw new SubstrateError("Demos receipt history page is incomplete");
        }
        break;
      }
      if (page === RECEIPT_HISTORY_MAX_PAGES - 1) {
        throw new SubstrateError("Demos receipt history exceeds the verification cap");
      }
    }
    if (firstHash === undefined) {
      throw new SubstrateError("Demos receipt native provenance is unavailable");
    }
    const headCheck = await this.#requireDemos().getTransactionHistory(
      ownerAddress,
      "storageProgram",
      { start: 0, limit: 1 },
    ) as unknown;
    if (!Array.isArray(headCheck) || headCheck.length !== 1 ||
        !isRecord(headCheck[0]) || headCheck[0].hash !== firstHash) {
      throw new SubstrateError("Demos receipt history changed during verification");
    }

    const mutations: Array<Readonly<{
      hash: string;
      blockNumber: number;
      nonce: number;
      operation: string;
      data: unknown;
      metadata: unknown;
    }>> = [];
    for (const [index, raw] of rows.entries()) {
      if (!isRecord(raw) || typeof raw.hash !== "string" || raw.hash.length === 0 ||
          typeof raw.status !== "string") {
        throw new SubstrateError(`Demos receipt history row ${index} is malformed`);
      }
      if (raw.status === "failed") continue;
      if (raw.status !== "confirmed" || !isRecord(raw.content) ||
          raw.content.type !== "storageProgram") {
        throw new SubstrateError(`Demos receipt history row ${index} is not canonical`);
      }
      if (normalizedDemosAddress(raw.content.from) !== owner) continue;
      const tuple = Array.isArray(raw.content.data) ? raw.content.data : [];
      const payload = isRecord(tuple[1]) ? tuple[1] : undefined;
      const touchesNative = raw.content.to === nativeAddress ||
        payload?.storageAddress === nativeAddress;
      if (!touchesNative) continue;
      if (tuple[0] !== "storageProgram" || payload === undefined ||
          raw.content.to !== nativeAddress || payload.storageAddress !== nativeAddress ||
          typeof payload.operation !== "string") {
        throw new SubstrateError("Demos receipt history has inconsistent native provenance");
      }
      const blockNumber = demosNonNegativeInteger(raw.blockNumber);
      const nonce = demosNonNegativeInteger(raw.content.nonce);
      if (blockNumber === undefined || nonce === undefined) {
        throw new SubstrateError("Demos receipt history mutation lacks ordering evidence");
      }
      mutations.push({
        hash: raw.hash,
        blockNumber,
        nonce,
        operation: payload.operation,
        data: payload.data,
        metadata: payload.metadata,
      });
    }
    mutations.sort((left, right) =>
      right.blockNumber - left.blockNumber || right.nonce - left.nonce);
    const latest = mutations[0];
    if (latest === undefined ||
        (latest.operation !== "CREATE_STORAGE_PROGRAM" &&
          latest.operation !== "WRITE_STORAGE")) {
      throw new SubstrateError("Demos receipt latest native mutation is unsupported");
    }
    const observedMetadata = nativeObservation.metadata ?? undefined;
    if (!isJsonObject(latest.data) ||
        canonicalize(latest.data) !== canonicalize(nativeObservation.data) ||
        !sameOptionalJsonObject(latest.metadata ?? undefined, observedMetadata)) {
      throw new SubstrateError("Demos receipt history does not bind the native value");
    }
    const fresh = await this.#requireDemos().storagePrograms.read(nativeAddress) as unknown;
    if (!isRecord(fresh) || fresh.success !== true ||
        fresh.storageAddress !== nativeAddress ||
        normalizedDemosAddress(fresh.owner) !== owner ||
        fresh.programName !== nativeObservation.programName ||
        !isJsonObject(fresh.data) ||
        canonicalize(fresh.data) !== canonicalize(nativeObservation.data) ||
        !sameOptionalJsonObject(fresh.metadata ?? undefined, observedMetadata)) {
      throw new SubstrateError("Demos receipt native value changed during verification");
    }
    return [latest.hash];
  }

  async sign(bytes: Uint8Array): Promise<Uint8Array> {
    if (!this.connected) {
      throw new Error("DemosAdapter not connected — call connect() first");
    }
    if (!(bytes instanceof Uint8Array)) {
      throw new SubstrateError("Demos Ed25519 signer input is invalid");
    }
    if (this.config.expectedIdentity || this.config.chainIdentity !== undefined) await this.resolveChainIdentity();
    const identity = await (this.#requireDemos() as any).crypto.getIdentity("ed25519") as {
      privateKey?: unknown;
      publicKey?: unknown;
    };
    if (!(identity.privateKey instanceof Uint8Array) ||
        identity.privateKey.byteLength !== 64 ||
        !(identity.publicKey instanceof Uint8Array) ||
        identity.publicKey.byteLength !== 32) {
      throw new SubstrateError("Demos Ed25519 signing identity is invalid");
    }
    // demosdk's generic signer decodes input as UTF-8 before signing. DACS
    // signs domain-separated binary hash bytes, so that path corrupts any
    // non-UTF-8 octets. Forge exposes its Ed25519 private key as the RFC 8032
    // 32-byte seed followed by the 32-byte public key; derive a Node KeyObject
    // from a private copy and prove it matches the connected wallet before use.
    const seed = Uint8Array.from(identity.privateKey.subarray(0, 32));
    try {
      const key = privateKeyFromSeed(seed);
      if (!Buffer.from(rawPublicKey(publicKeyFromSeed(seed)))
        .equals(Buffer.from(identity.publicKey))) {
        throw new SubstrateError(
          "Demos Ed25519 signing identity does not match its public key",
        );
      }
      return ed25519Sign(bytes, key);
    } finally {
      seed.fill(0);
    }
  }

  async getPublicKey(): Promise<Uint8Array> {
    const { publicKey } = await (this.#requireDemos() as any).crypto.getIdentity(
      "ed25519",
    );
    return publicKey as Uint8Array;
  }

  /**
   * SR-2 anchoring via Demos Storage Programs. A logical name maps to one
   * storage program, created at `deriveStorageAddress(writer, name, nonce, "")`
   * where `nonce` is the writer's NEXT account nonce —
   * the node enforces sequential nonces and rejects the skeleton default 0. First
   * write creates the program (public-read ACL); later writes update it in place
   * at that address.
   *
   * Because the address folds in the create-time nonce, it is NOT re-derivable by
   * a third party: readers must resolve by program name via the node's name index.
   */
  /**
   * The account nonce a NEW storage program will be created under: the writer's
   * next nonce (`getAddressNonce` + 1). The node enforces sequential nonces
   * and REJECTS the skeleton default of 0, so a fixed nonce cannot create a
   * program.
   */
  private async nextAnchorNonce(key = this.walletQueueKey()): Promise<number> {
    const chainNext =
      (await this.#requireDemos().getAddressNonce(this.#requireDemos().getAddress())) + 1;
    void key;
    const confirmed = this.activeWriteLease?.snapshot.records.reduce<number | undefined>(
      (highest, record) =>
        record.stage === "canonical-confirmed" ||
        record.stage === "native-visible" ||
        record.stage === "index-visible"
          ? Math.max(highest ?? -1, record.nonce)
          : highest,
      undefined,
    );
    return confirmed === undefined ? chainNext : Math.max(chainNext, confirmed + 1);
  }

  /**
   * The storage address a name would anchor to, for THIS writer, right now.
   *
   * IMPORTANT: this is NOT third-party derivable. The
   * physical address folds in the writer's account nonce at create time, so only
   * the writer can compute it, and only BEFORE the create lands. A reader that
   * doesn't know the write nonce MUST resolve by program name through the node's
   * name index — precomputing the address is not a discovery mechanism.
   */
  async anchorAddress(name: string): Promise<string> {
    if (!this.connected) {
      throw new Error("DemosAdapter not connected — call connect() first");
    }
    const StorageProgram = await loadStorageProgram();
    return StorageProgram.deriveStorageAddress(
      this.#requireDemos().getAddress(),
      logicalToStorageProgramName(name), // Demos requires colon-free names (§6.3.4)
      await this.nextAnchorNonce(),
      ANCHOR_SALT,
    );
  }

  /** Prepare against current owner-bound state while holding the wallet queue. */
  private async prepareAnchorPayload(
    key: string,
    name: string,
    data: Record<string, unknown>,
  ) {
    const owner = this.#requireDemos().getAddress();
    const journalBindings = (this.activeWriteLease?.snapshot.records ?? [])
      .filter((record) =>
        record.kind !== "native-transfer" &&
        record.logicalName === name &&
        record.owner.toLowerCase() === owner.toLowerCase() &&
        (record.stage === "native-visible" || record.stage === "index-visible")
      );
    const journalAddresses = new Set(
      journalBindings.map((record) => record.nativeAddress),
    );
    if (journalAddresses.size > 1) {
      throw new SubstrateError(
        `anchor ${name}: durable journal contains conflicting native bindings`,
      );
    }
    const journalAddress = journalBindings.at(-1)?.nativeAddress;
    const resolution = await this.resolveAnchorByName(name, owner);
    const StorageProgram = await loadStorageProgram();
    if (resolution.status === "present") {
      if (journalAddress !== undefined && journalAddress !== resolution.address) {
        throw new SubstrateError(
          `anchor ${name}: logical-name index conflicts with its durable native binding`,
        );
      }
      return {
        operation: "update" as const,
        programName: logicalToStorageProgramName(name),
        address: resolution.address,
        nonce: await this.nextAnchorNonce(key),
        payload: StorageProgram.writeStorage(resolution.address, data, "json"),
      };
    }

    // Exact native content/provenance was authenticated before this binding
    // entered the journal. A lagging secondary name index must not turn that
    // known slot into a second create after restart.
    if (journalAddress !== undefined) {
      return {
        operation: "update" as const,
        programName: logicalToStorageProgramName(name),
        address: journalAddress,
        nonce: await this.nextAnchorNonce(key),
        payload: StorageProgram.writeStorage(journalAddress, data, "json"),
      };
    }

    if (resolution.status === "indeterminate") {
      throw new SubstrateError(
        `anchor ${name}: owner-bound lookup was indeterminate (${resolution.reason})`,
      );
    }

    // A new program uses the live next account nonce and the same empty salt as
    // current Demos writes. This must happen inside
    // the same-wallet queue so another SDK write cannot consume the nonce first.
    const programName = logicalToStorageProgramName(name);
    const nonce = await this.nextAnchorNonce(key);
    const address = StorageProgram.deriveStorageAddress(
      owner,
      programName,
      nonce,
      ANCHOR_SALT,
    );
    return {
      operation: "create" as const,
      programName,
      address,
      nonce,
      payload: StorageProgram.createStorageProgram(
        owner,
        programName,
        data,
        "json",
        StorageProgram.publicACL(),
        { nonce, salt: ANCHOR_SALT },
      ),
    };
  }

  /**
   * Polls without writing. Only storage recovery returns an unknown hash for
   * the window proof. Unreadable answers and transport-only deadlines leave
   * the write unresolved. DAHR waits have no signed nonce.
   */
  private async waitForTerminal(
    txRef: string,
    ctx: AnchorContext,
    signedNonce: number | undefined,
    broadcastPromise?: Promise<unknown>,
    expectedStorageWrite?: DemosWriteJournalRecord | null,
  ): Promise<"included" | "failed" | "unknown"> {
    // A transport-failure answer tells nothing about the write, so the wait
    // polls on. If no other answer arrives by the deadline, the wait ends
    // unresolved with what it last read, instead of as a plain timeout.
    let transportFailures = 0;
    let recognisedAnswer = false;
    // The latest completed round read the account nonce for an unknown write
    // and got a transport-failure answer: no information, so the wait polls on
    // and the deadline is unresolved, never a plain timeout. A round changes
    // it only once its own nonce read has finished, so a deadline that falls
    // inside the round still sees the earlier unread nonce.
    let nonceUnread = false;
    let accountNonce: number | undefined;
    let lastBlock: number | undefined;
    const deadlineFailure = (): AnchorWaitError | undefined =>
      transportFailures > 0 && (!recognisedAnswer || nonceUnread)
        ? this.unresolvedWrite(
          ctx,
          txRef,
          signedNonce,
          lastBlock,
          (recognisedAnswer
            ? `the node's account nonce could not be read before the deadline, `
            : `the node gave no answer before the deadline, `) +
            `only transport failures: ${transportFailures}; ` +
            (accountNonce === undefined
              ? "account nonce not readable"
              : `last account nonce read ${accountNonce}`),
        )
        : undefined;
    let broadcast: BroadcastObservation | undefined;
    if (broadcastPromise) {
      void broadcastPromise.then(
        (value) => {
          broadcast =
            broadcastTaken(value, txRef)
              ? { state: "accepted" }
              : isDefinitiveBroadcastRejection(value)
                ? { state: "rejected", cause: value }
                : broadcastNeverSent(value)
                  ? { state: "not-sent", cause: value }
                  : { state: "ambiguous" };
        },
        () => {
          // A transport error can happen after the node accepted the bytes.
          // The precomputed hash remains safe to poll and must not be retried.
          broadcast = { state: "ambiguous" };
        },
      );
    }

    for (;;) {
      ctx.receipt.attempts.inclusionPolls += 1;
      // Check for a live broadcast before each read. Recovery only observes the saved hash.
      const broadcastSettledBeforeRead =
        ctx.walletRecovery || ctx.receipt.state !== "broadcast-unknown";
      let status: DemosStatusAnswer | undefined;
      let row: DemosRowAnswer | undefined;
      try {
        ({ status, row } = await this.readWriteOutcome(txRef, ctx, deadlineFailure));
      } catch (error) {
        if (error instanceof AnchorWaitError) throw error;
        // Observation transport errors are retryable within the original
        // budget and never trigger a rebroadcast of the submitted transaction.
        ctx.receipt.lastObservedState = "status-read-error";
        this.emit(ctx);
        await this.delay(ctx, deadlineFailure);
        continue;
      }

      if (status) ctx.receipt.lastObservedState = status.state === "awaiting-result" ? "pending" : status.state;
      if (status?.state === "unrecognised" || row?.status === "unrecognised") {
        throw this.unresolvedWrite(
          ctx,
          txRef,
          signedNonce,
          await this.readLastBlock(ctx),
          status?.state === "unrecognised"
            ? "the node's status answer is not one the adapter recognises"
            : "the node's transaction row is not one the adapter recognises",
        );
      }
      const answers = [status?.state, row?.status];
      const roundTransportFailures = answers
        .filter((answer) => answer === "transport-failure").length;
      transportFailures += roundTransportFailures;
      // Only an answer that says something counts: a status other than a
      // transport failure, or a row. A missing row (`none`) decides nothing.
      if ((status !== undefined && status.state !== "transport-failure") ||
          (row !== undefined && row.status !== "transport-failure" && row.status !== "none")) {
        recognisedAnswer = true;
      }
      if (roundTransportFailures > 0 && !recognisedAnswer) {
        // A read the deadline cut off must not erase what an earlier round read.
        accountNonce = (await this.readAccountNonce(ctx)) ?? accountNonce;
        lastBlock = (await this.readLastBlock(ctx)) ?? lastBlock;
      }
      if (status?.state === "awaiting-result") {
        nonceUnread = false;
        await this.delay(ctx);
        continue;
      }
      const statusBlockNumber = status?.state === "included" ||
          status?.state === "failed"
        ? status.blockNumber
        : undefined;
      const observedBlockNumber = (row?.status === "confirmed" ||
          row?.status === "failed"
        ? row.blockNumber
        : undefined) ?? statusBlockNumber;

      if (row?.status === "failed" || status?.state === "failed") {
        if (expectedStorageWrite !== undefined) {
          await this.assertFailedStorageWriteMatches(
            txRef,
            ctx,
            signedNonce,
            expectedStorageWrite,
            row,
          );
        }
        ctx.receipt.state = "failed";
        ctx.receipt.lastObservedState = "failed";
        if (observedBlockNumber !== undefined) {
          ctx.receipt.blockNumber = observedBlockNumber;
        }
        this.emit(ctx);
        return "failed";
      }

      if (status?.state === "included" || row?.status === "confirmed") {
        const now = Date.now();
        // The status index and canonical transaction row can advance in either
        // order. `included` alone never proves execution success: live Demos
        // can keep reporting it after getTxByHash finalized the transaction as
        // failed. A canonical `confirmed` row is sufficient even when the
        // secondary status index is still behind.
        if (ctx.receipt.timings.acceptedAt == null) {
          ctx.receipt.state = "accepted";
          ctx.receipt.completion = "accepted";
          ctx.receipt.timings.acceptedAt = now;
          this.emit(ctx);
        }
        ctx.receipt.state = "included";
        ctx.receipt.completion = "included";
        ctx.receipt.timings.includedAt ??= now;
        if (observedBlockNumber !== undefined) {
          ctx.receipt.blockNumber = observedBlockNumber;
        }
        this.emit(ctx);
        if (row?.status === "confirmed") {
          ctx.canonicalTransaction = row.row;
          return "included";
        }
        ctx.receipt.lastObservedState =
          row === undefined || row.status === "transport-failure"
            ? "included-execution-read-error"
            : "included-execution-pending";
        this.emit(ctx);
        // This round read the hash and needed no nonce read.
        nonceUnread = false;
        await this.delay(ctx);
        continue;
      }

      // Report a failed broadcast to this caller only. Confirmation already
      // sent the signed bytes, so neither reply decides the wallet reservation.
      if (broadcast?.state === "not-sent" || broadcast?.state === "rejected") {
        const notSent = broadcast.state === "not-sent";
        ctx.receipt.state = notSent ? "broadcast-unknown" : "failed";
        this.emit(ctx);
        throw this.fail(
          ctx,
          "broadcast-failed",
          `anchor ${ctx.receipt.address ?? txRef} ${notSent ? "was not broadcast after confirmation" : "was rejected by the node"}`,
          broadcast.cause,
        );
      }
      if (signedNonce !== undefined && broadcastSettledBeforeRead &&
          status?.state === "unknown" && row?.status === "none") {
        if (ctx.walletRecovery && expectedStorageWrite) return "unknown";
        const nonceAnswer =
          await this.stopUnknownWrite(txRef, ctx, signedNonce, deadlineFailure);
        nonceUnread = nonceAnswer === "transport-failure";
        if (nonceUnread) {
          transportFailures += 1;
          lastBlock = (await this.readLastBlock(ctx)) ?? lastBlock;
        }
      } else {
        // This round read the hash and needed no nonce read.
        nonceUnread = false;
      }
      if (
        broadcast?.state === "accepted" &&
        ctx.receipt.state === "broadcast-unknown"
      ) {
        const now = Date.now();
        ctx.receipt.state = "accepted";
        ctx.receipt.completion = "accepted";
        ctx.receipt.timings.acceptedAt = now;
        this.emit(ctx);
      }
      this.emit(ctx);
      await this.delay(ctx, deadlineFailure);
    }
  }

  /** One round of status and row reads; a read that threw is `undefined`. */
  private async readWriteOutcome(
    txRef: string,
    ctx: AnchorContext,
    deadlineFailure?: () => AnchorWaitError | undefined,
  ): Promise<{
    status: DemosStatusAnswer | undefined;
    row: DemosRowAnswer | undefined;
  }> {
    const [status, row] = await this.waitFor(
      ctx,
      Promise.allSettled([
        this.#requireDemos().nodeCall("getTransactionStatus", { hash: txRef }),
        this.#requireDemos().getTxByHash(txRef),
      ]),
      "inclusion",
      deadlineFailure,
    );
    return {
      status: status.status === "fulfilled"
        ? demosStatusAnswer(status.value)
        : undefined,
      row: row.status === "fulfilled" ? demosRowAnswer(row.value) : undefined,
    };
  }

  /**
   * Live writes and native transfers recheck an unknown hash after reading the
   * account nonce. A second unknown with no row keeps the wallet held. The
   * caller counts transport failures and polls again on inconclusive reads.
   */
  private async stopUnknownWrite(
    txRef: string,
    ctx: AnchorContext,
    signedNonce: number,
    deadlineFailure?: () => AnchorWaitError | undefined,
  ): Promise<"transport-failure" | undefined> {
    let nonceAnswer: unknown;
    try {
      // demos.getAddressNonce turns any answer it cannot read into 0.
      // Sent only while the budget lasts: once the deadline has passed, its
      // answer could only be ignored.
      nonceAnswer = await this.waitFor(
        ctx,
        () => this.#requireDemos().nodeCall("getAddressNonce", {
          address: this.#requireDemos().getAddress(),
        }),
        "account nonce read",
        deadlineFailure,
      );
    } catch (error) {
      if (error instanceof AnchorWaitError) throw error;
      return undefined;
    }
    if (isDemosTransportFailure(nonceAnswer)) return "transport-failure";
    const accountNonce = demosNonNegativeInteger(nonceAnswer);
    if (accountNonce === undefined) {
      throw this.unresolvedWrite(
        ctx,
        txRef,
        signedNonce,
        await this.readLastBlock(ctx),
        "the node's account nonce answer is not a non-negative integer",
      );
    }
    const recheck = await this.readWriteOutcome(txRef, ctx);
    if (recheck.status?.state !== "unknown" || recheck.row?.status !== "none") {
      return undefined;
    }
    throw this.unresolvedWrite(
      ctx,
      txRef,
      signedNonce,
      await this.readLastBlock(ctx),
      `the node does not know it; account nonce ${accountNonce}, so nonce ` +
        `${signedNonce} is ${accountNonce >= signedNonce ? "already used" : "not used yet"}`,
    );
  }

  /** The node's last block number for an error message, if it can be read. */
  private async readLastBlock(ctx: AnchorContext): Promise<number | undefined> {
    try {
      return demosNonNegativeInteger(await this.waitFor(
        ctx,
        this.#requireDemos().nodeCall("getLastBlockNumber"),
        "last block read",
      ));
    } catch {
      return undefined;
    }
  }

  /** The wallet's account nonce for an error message, if it can be read. */
  private async readAccountNonce(ctx: AnchorContext): Promise<number | undefined> {
    try {
      return demosNonNegativeInteger(await this.waitFor(
        ctx,
        this.#requireDemos().nodeCall("getAddressNonce", {
          address: this.#requireDemos().getAddress(),
        }),
        "account nonce read",
      ));
    } catch {
      return undefined;
    }
  }

  private unresolvedWrite(
    ctx: AnchorContext,
    txRef: string,
    signedNonce: number | undefined,
    lastBlock: number | undefined,
    reason: string,
  ): AnchorWaitError {
    return this.fail(
      ctx,
      "demos-write-unresolved",
      `Demos write ${txRef} (signed nonce ${signedNonce ?? "not known"}, ` +
        `last block ${lastBlock ?? "not readable"}) is unresolved: ${reason}.` +
        (signedNonce === undefined
          ? ""
          : " Its journal entry is kept, so the wallet stays blocked; nothing is resent."),
    );
  }

  private async waitForNativeJournalVisibility(
    record: DemosWriteJournalRecord,
    ctx: AnchorContext,
  ): Promise<DemosWriteJournalRecord["nativeRead"]> {
    const timeoutFailure = () =>
      this.fail(
        ctx,
        "timeout",
        `anchor ${ctx.receipt.name} was included but authenticated native ` +
          "readback did not complete before timeout",
      );
    for (;;) {
      ctx.receipt.attempts.visibilityReads += 1;
      try {
        const result = await this.waitFor(
          ctx,
          this.#requireDemos().storagePrograms.read(record.nativeAddress),
          "authenticated native readback",
          () => timeoutFailure(),
        ) as unknown;
        if (isRecord(result) && result.success === true) {
          const data = result.data;
          const metadata = result.metadata;
          const owner = typeof result.owner === "string" ? result.owner : "";
          const programName = typeof result.programName === "string"
            ? result.programName
            : "";
          const storageAddress = typeof result.storageAddress === "string"
            ? result.storageAddress
            : "";
          const valueMatches = isJsonObject(data) &&
            exactJsonHash(data) === record.valueHash;
          const metadataMatches = record.metadataHash === undefined
            ? true
            : isJsonObject(metadata) &&
              exactJsonHash(metadata) === record.metadataHash;
          const provenanceTx = record.operation === "create"
            ? result.createdByTx
            : result.lastModifiedByTx;
          const interactions = Array.isArray(result.interactionTxs)
            ? result.interactionTxs
            : [];
          const provenanceMatches = provenanceTx === record.txRef ||
            interactions.includes(record.txRef) ||
            (provenanceTx === undefined && interactions.length === 0);
          const ownerMatches = owner.toLowerCase() === record.owner.toLowerCase();
          const programNameMatches = programName === record.programName;
          const addressMatches = storageAddress === record.nativeAddress;
          if (
            valueMatches &&
            metadataMatches &&
            ownerMatches &&
            programNameMatches &&
            addressMatches &&
            provenanceMatches
          ) {
            return {
              owner,
              programName,
              valueHash: record.valueHash,
              ...(record.metadataHash === undefined
                ? {}
                : { metadataHash: record.metadataHash }),
              observedAt: Date.now(),
            };
          }
          ctx.receipt.lastObservedState = "native-readback-mismatch";
        } else {
          ctx.receipt.lastObservedState = "native-not-visible";
        }
      } catch (error) {
        if (error instanceof AnchorWaitError) {
          throw error.code === "timeout" ? timeoutFailure() : error;
        }
        ctx.receipt.lastObservedState = "native-read-error";
      }
      this.emit(ctx);
      try {
        await this.delay(ctx);
      } catch (error) {
        if (error instanceof AnchorWaitError && error.code === "timeout") {
          throw timeoutFailure();
        }
        throw error;
      }
    }
  }

  private async assertFailedStorageWriteMatches(
    txRef: string,
    ctx: AnchorContext,
    signedNonce: number | undefined,
    record: DemosWriteJournalRecord | null,
    row: DemosRowAnswer | undefined,
  ): Promise<void> {
    let reason: string | null;
    try {
      reason = await failedStorageWriteMismatchReason({
        txRef,
        record,
        failedRow: row?.status === "failed" ? row.row : undefined,
        readNetworkInfo: () => this.waitFor(
          ctx,
          () => this.#requireDemos().nodeCall("getNetworkInfo", {}),
          "signature domain read",
        ),
      });
    } catch (error) {
      if (error instanceof AnchorWaitError && error.code === "demos-write-unresolved") {
        throw error;
      }
      reason = "the failed transaction row could not be compared with the kept signed bytes";
    }
    if (reason !== null) {
      throw this.unresolvedWrite(
        ctx,
        txRef,
        signedNonce,
        await this.readLastBlock(ctx),
        reason,
      );
    }
  }

  private async authenticateCanonicalWrite(
    record: DemosWriteJournalRecord,
    ctx: AnchorContext,
  ): Promise<Pick<
    DemosWriteJournalRecord,
    | "blockNumber"
    | "blockHash"
    | "blockTimestamp"
    | "finalityProof"
    | "finalityProofHash"
  >> {
    const transaction = ctx.canonicalTransaction;
    const blockNumber = ctx.receipt.blockNumber;
    if (!transaction || !Number.isSafeInteger(blockNumber) || blockNumber! < 0) {
      throw this.fail(
        ctx,
        "inclusion-failed",
        `canonical Demos transaction ${record.txRef} has no block height`,
      );
    }
    if (
      transaction.hash !== undefined &&
      transaction.hash !== record.txRef
    ) {
      throw this.fail(
        ctx,
        "inclusion-failed",
        `canonical Demos transaction hash ${String(transaction.hash)} does not match ${record.txRef}`,
      );
    }
    const comparison = await compareTransactionWithKeptWrite({
      record,
      transaction,
      readNetworkInfo: () => this.waitFor(
        ctx,
        () => this.#requireDemos().nodeCall("getNetworkInfo", {}),
        "signature domain read",
      ),
    });
    if (comparison.status === "uncomparable") {
      throw this.fail(ctx, "inclusion-failed", comparison.reason);
    }
    if (comparison.status === "unproved-reference-block") {
      throw this.unresolvedWrite(
        ctx,
        record.txRef ?? "",
        record.nonce,
        await this.readLastBlock(ctx),
        "the node does not prove the signed reference block",
      );
    }
    if (
      transaction.content !== undefined &&
      comparison.status === "mismatch"
    ) {
      throw this.fail(
        ctx,
        "inclusion-failed",
        `canonical Demos transaction ${record.txRef} changed its signed content at ` +
          comparison.differences.join(", "),
      );
    }
    const content = comparison.signedContent;
    const payloadTuple = Array.isArray(content?.data) ? content.data : [];
    const payload = isRecord(payloadTuple[1]) ? payloadTuple[1] : undefined;
    const expectedOperation = record.operation === "create"
      ? "CREATE_STORAGE_PROGRAM"
      : "WRITE_STORAGE";
    const payloadDataMatches = isJsonObject(payload?.data) &&
      exactJsonHash(payload.data) === record.valueHash;
    const payloadMetadataMatches = record.metadataHash === undefined
      ? payload?.metadata === undefined
      : isJsonObject(payload?.metadata) &&
        exactJsonHash(payload.metadata) === record.metadataHash;
    if (
      content?.type !== "storageProgram" ||
      typeof content.from !== "string" ||
      content.from.toLowerCase() !== record.owner.toLowerCase() ||
      content.to !== record.nativeAddress ||
      content.nonce !== record.nonce ||
      payloadTuple[0] !== "storageProgram" ||
      payload?.operation !== expectedOperation ||
      payload.storageAddress !== record.nativeAddress ||
      payload.encoding !== "json" ||
      (record.operation === "create" && payload.programName !== record.programName) ||
      !payloadDataMatches ||
      !payloadMetadataMatches
    ) {
      throw this.fail(
        ctx,
        "inclusion-failed",
        `canonical Demos transaction ${record.txRef} does not match its journaled write`,
      );
    }

    const observed = await this.waitFor(
      ctx,
      this.#requireDemos().getBlockByNumber(blockNumber!),
      "canonical block authentication",
    ) as unknown;
    const block = isRecord(observed) && isRecord(observed.response)
      ? observed.response
      : observed;
    if (!isRecord(block)) {
      throw this.fail(
        ctx,
        "inclusion-failed",
        `Demos block ${blockNumber} is malformed`,
      );
    }
    const blockHash = typeof block.hash === "string" ? block.hash : "";
    const blockContent = isRecord(block.content) ? block.content : undefined;
    const blockTimestamp = demosBlockTimestampMs(blockContent?.timestamp);
    const orderedTransactions = Array.isArray(blockContent?.ordered_transactions)
      ? blockContent.ordered_transactions
      : [];
    if (
      !blockHash ||
      block.status !== "confirmed" ||
      block.number !== blockNumber ||
      blockTimestamp === undefined ||
      !orderedTransactions.includes(record.txRef)
    ) {
      throw this.fail(
        ctx,
        "inclusion-failed",
        `Demos block ${blockNumber} does not authenticate transaction ${record.txRef}`,
      );
    }
    if (block.validation_data === undefined) {
      throw this.fail(
        ctx,
        "inclusion-failed",
        `Demos block ${blockNumber} has no BFT validation data`,
      );
    }
    const finalityProof = serializeSignedTransaction(block.validation_data);
    return {
      blockNumber: blockNumber!,
      blockHash,
      blockTimestamp,
      finalityProof,
      finalityProofHash: sha256Hex(finalityProof),
    };
  }

  private writeEvidence(
    record: DemosWriteJournalRecord,
    chainIdentity = this.activeWriteLease?.key.chainIdentity,
  ) {
    if (
      record.kind === "native-transfer" ||
      (record.operation !== "create" && record.operation !== "update")
    ) {
      throw new DacsError("native DEM wallet journal records are not anchor evidence");
    }
    const operation = record.operation;
    if (
      !chainIdentity ||
      !record.txRef ||
      !record.signedTransaction ||
      !record.signedTransactionHash ||
      record.blockNumber === undefined ||
      !record.blockHash ||
      record.blockTimestamp === undefined ||
      !record.finalityProof ||
      !record.finalityProofHash ||
      !record.nativeRead
    ) {
      throw new DacsError(
        `Demos write ${record.writeId} has incomplete authenticated evidence`,
      );
    }
    return {
      evidenceVersion: "1" as const,
      chainIdentity,
      writer: record.owner,
      logicalName: record.logicalName,
      nativeAddress: record.nativeAddress,
      operation,
      nonce: record.nonce,
      transactionRef: record.txRef,
      signedTransaction: record.signedTransaction!,
      signedTransactionHash: record.signedTransactionHash,
      blockNumber: record.blockNumber,
      blockHash: record.blockHash,
      blockTimestamp: record.blockTimestamp,
      finalityProof: record.finalityProof!,
      finalityProofHash: record.finalityProofHash,
      nativeRead: structuredClone(record.nativeRead),
    };
  }

  private async authenticateCanonicalNativeTransfer(
    record: DemosWriteJournalRecord,
    ctx: AnchorContext,
  ): Promise<Pick<
    DemosWriteJournalRecord,
    | "blockNumber"
    | "blockHash"
    | "blockTimestamp"
    | "finalityProof"
    | "finalityProofHash"
  >> {
    const transaction = ctx.canonicalTransaction;
    const blockNumber = ctx.receipt.blockNumber;
    const transfer = record.transfer;
    const content = isRecord(transaction?.content) ? transaction.content : undefined;
    const payerFields = [content?.from, content?.from_ed25519_address]
      .filter((value) => value !== undefined);
    const tuple = Array.isArray(content?.data) ? content.data : [];
    const native = isRecord(tuple[1]) ? tuple[1] : undefined;
    const args = Array.isArray(native?.args) ? native.args : [];
    const expectedAmountOs = transfer !== undefined &&
        /^[1-9][0-9]*$/.test(transfer.amountOs)
      ? BigInt(transfer.amountOs)
      : undefined;
    if (record.kind !== "native-transfer" || transfer === undefined ||
        !transaction || !Number.isSafeInteger(blockNumber) || blockNumber! < 0 ||
        normalizedDemosAddress(transaction.hash) !== record.txRef ||
        normalizedDemosAddress(transfer.payer) !== normalizedDemosAddress(record.owner) ||
        normalizedDemosAddress(transfer.payee) !== normalizedDemosAddress(record.nativeAddress) ||
        content?.type !== "native" || content.custom_charges != null ||
        demosNonNegativeInteger(content.nonce) !== record.nonce ||
        payerFields.length === 0 || payerFields.some((value) =>
          normalizedDemosAddress(value) !== normalizedDemosAddress(record.owner)) ||
        normalizedDemosAddress(content.to) !== normalizedDemosAddress(transfer.payee) ||
        demosTransferAmountOs(content.amount, transfer.denomination, true) !==
          expectedAmountOs ||
        tuple.length !== 2 || tuple[0] !== "native" ||
        native?.nativeOperation !== "send" || args.length !== 2 ||
        normalizedDemosAddress(args[0]) !== normalizedDemosAddress(transfer.payee) ||
        demosTransferAmountOs(args[1], transfer.denomination) !== expectedAmountOs) {
      throw this.fail(
        ctx,
        "inclusion-failed",
        `canonical Demos transfer ${record.txRef} does not match its wallet journal`,
      );
    }
    const observed = await this.waitFor(
      ctx,
      this.#requireDemos().getBlockByNumber(blockNumber!),
      "canonical transfer block authentication",
    ) as unknown;
    const block = isRecord(observed) && isRecord(observed.response)
      ? observed.response : observed;
    const blockContent = isRecord(block) && isRecord(block.content)
      ? block.content : undefined;
    const blockHash = isRecord(block) && typeof block.hash === "string" ? block.hash : "";
    const blockTimestamp = demosBlockTimestampMs(blockContent?.timestamp);
    const orderedTransactions = Array.isArray(blockContent?.ordered_transactions)
      ? blockContent.ordered_transactions : [];
    if (!isRecord(block) || !blockHash || block.status !== "confirmed" ||
        block.number !== blockNumber || blockTimestamp === undefined ||
        !orderedTransactions.includes(record.txRef) || block.validation_data === undefined) {
      throw this.fail(
        ctx,
        "inclusion-failed",
        `Demos block ${String(blockNumber)} does not authenticate transfer ${record.txRef}`,
      );
    }
    const finalityProof = serializeSignedTransaction(block.validation_data);
    return {
      blockNumber: blockNumber!,
      blockHash,
      blockTimestamp,
      finalityProof,
      finalityProofHash: sha256Hex(finalityProof),
    };
  }

  private async waitForWalletNonceVisibility(
    lease: DemosWriteJournalLease,
    deadline: number,
    pollMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const highestCanonicalNonce = lease.snapshot.records.reduce<number | undefined>(
      (highest, record) =>
        record.stage === "canonical-confirmed" ||
        record.stage === "native-visible" ||
        record.stage === "index-visible"
          ? Math.max(highest ?? -1, record.nonce)
          : highest,
      undefined,
    );
    if (highestCanonicalNonce === undefined) return;
    const ctx = this.newContext(
      `wallet-nonce:${lease.key.wallet}`,
      Math.max(1, deadline - performance.now()),
      pollMs,
      signal === undefined ? undefined : { signal },
    );
    for (;;) {
      await lease.assertCurrent();
      ctx.receipt.attempts.visibilityReads += 1;
      try {
        const observed = await this.waitFor(
          ctx,
          this.#requireDemos().getAddressNonce(this.#requireDemos().getAddress()),
          "wallet nonce visibility",
        ) as unknown;
        if (typeof observed === "number" && Number.isSafeInteger(observed) &&
            observed >= highestCanonicalNonce) return;
        ctx.receipt.lastObservedState = "wallet-nonce-lagging";
      } catch (error) {
        if (error instanceof AnchorWaitError && error.code === "timeout") {
          throw this.fail(
            ctx,
            "timeout",
            `Demos wallet nonce did not reach ${highestCanonicalNonce} after canonical finality`,
            error,
          );
        }
        ctx.receipt.lastObservedState = "wallet-nonce-unavailable";
      }
      try {
        await this.delay(ctx);
      } catch (error) {
        if (error instanceof AnchorWaitError && error.code === "timeout") {
          throw this.fail(
            ctx,
            "timeout",
            `Demos wallet nonce did not reach ${highestCanonicalNonce} after canonical finality`,
            error,
          );
        }
        throw error;
      }
    }
  }

  /**
   * Reconcile every write of this wallet that may have been sent before another
   * nonce is signed. A pending row or a `canonical-failed` row without a saved
   * proof holds the wallet until settled. A row without a hash stays held.
   * Anchors and native transfers share one Demos account nonce, so a caller may
   * never recover only its own write kind.
   */
  async reconcileWalletJournal(
    lease: DemosWriteJournalLease,
    timeoutMs = AMBIGUOUS_WRITE_RECOVERY_MS,
    options: Readonly<{
      pollMs?: number;
      signal?: AbortSignal;
      requireNonceVisibility?: boolean;
    }> = {},
  ): Promise<void> {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new DacsError("Demos wallet journal reconciliation input is invalid");
    }
    await lease.assertCurrent();
    // There is no chain state to authenticate until a prior write exists. This
    // also preserves the adapter's read-before-create seam for empty journals;
    // the subsequently prepared write is still retained under this exact
    // chain/wallet lease before any broadcast is attempted.
    if (lease.snapshot.records.length === 0) return;
    const wallet = normalizedDemosAddress(this.#requireDemos().getAddress());
    if (!this.connected) throw new DacsError("Demos adapter is not connected");
    if (wallet === undefined) throw new DacsError("Demos wallet address is invalid");
    if (!sameDemosWallet(lease.key.wallet, wallet)) {
      throw new DacsError("Demos wallet journal belongs to another wallet");
    }
    if (lease.key.chainIdentity !== await this.resolveChainIdentity()) {
      throw new DacsError("Demos wallet journal belongs to another chain");
    }
    const deadline = performance.now() + timeoutMs;
    const pollMs = options.pollMs ?? DEFAULT_ANCHOR_POLL_MS;
    const contextOptions = options.signal === undefined
      ? undefined
      : { signal: options.signal };
    if (this.#profile !== activeRig()?.hash) throw new DacsError("The signed profile changed");
    const checkRepair = this.#profile ? () => this.#checkDeployment(lease.key.chainIdentity) : undefined;
    // Journal updates move a row to the end. Finish a started proof before opening another.
    const records = [...lease.snapshot.records];
    records.sort((a, b) => Number(!!b.closingBlock) - Number(!!a.closingBlock));
    for (const retained of records) {
      if (hasWriteFailureProof(retained, lease.key.chainIdentity)) continue;
      const mayHaveBeenSent = retained.stage === "canonical-failed" ||
        JOURNAL_STAGE_RANK[retained.stage] <= JOURNAL_STAGE_RANK["broadcast-intent"];
      const recoveryContext = () => {
        const ctx = this.newContext(retained.logicalName, Math.max(1, deadline - performance.now()), pollMs, contextOptions);
        ctx.walletRecovery = true;
        if (mayHaveBeenSent) ctx.receipt.state = "broadcast-unknown";
        return ctx;
      };
      if (retained.stage === "prepared" && !retained.txRef) {
        throw this.fail(
          recoveryContext(),
          "demos-write-unresolved",
          `Demos write ${retained.writeId} (${retained.logicalName}, nonce ` +
            `${retained.nonce}) has no saved transaction hash, so it cannot be ` +
            "looked up and may have been sent. Its journal entry is kept, so the " +
            "wallet stays blocked; an operator must check that nonce on the chain.",
        );
      }
      if (retained.kind === "native-transfer") {
        if (retained.stage === "canonical-confirmed") continue;
        if (!mayHaveBeenSent || !retained.txRef) {
          throw new DacsError("native DEM wallet journal has an invalid pending record");
        }
        const ctx = recoveryContext();
        ctx.receipt.address = retained.nativeAddress;
        ctx.receipt.txRef = retained.txRef;
        const terminal = await this.waitForTerminal(
          retained.txRef,
          ctx,
          retained.nonce,
        );
        // Only a transfer found as executed ends its row. A failed record keeps
        // the row as it is, so no later write of this wallet is signed.
        if (terminal === "failed") {
          throw this.unresolvedWrite(
            ctx,
            retained.txRef,
            retained.nonce,
            await this.readLastBlock(ctx),
            "the DEM transfer is recorded as failed",
          );
        }
        const current = { ...retained, generation: lease.generation };
        if (checkRepair) await checkRepair();
        const finality = await this.authenticateCanonicalNativeTransfer(current, ctx);
        await lease.put({
          ...current,
          ...finality,
          stage: "canonical-confirmed",
          updatedAt: Date.now(),
        }, checkRepair);
        continue;
      }

      if (!mayHaveBeenSent && retained.stage !== "canonical-confirmed") continue;
      if (!retained.txRef) {
        throw new DacsError("Demos wallet journal has an anchor without a transaction hash");
      }
      const ctx = recoveryContext();
      ctx.receipt.address = retained.nativeAddress;
      ctx.receipt.txRef = retained.txRef;
      let current = { ...retained, generation: lease.generation };
      if (mayHaveBeenSent) {
        const terminal = await this.waitForTerminal(
          retained.txRef,
          ctx,
          retained.nonce,
          undefined,
          current,
        );
        if (terminal !== "included") {
          try {
            const client = this.#requireDemos();
            const rpc = this.config.rpc;
            const checkRoute = () => {
              if (!this.connected || this.#requireDemos() !== client || this.config.rpc !== rpc ||
                  !sameDemosWallet(wallet, client.getAddress())) {
                throw new DacsError("Demos wallet connection changed during recovery");
              }
            };
            await proveWriteFailure(
              lease, current,
              (init) => this.waitFor(ctx, async () => {
                checkRoute();
                const reply = await this.requestBoundedJson(rpc, init, "write proof");
                checkRoute();
                return reply;
              }, "write proof"),
              async () => {
                checkRoute();
                const chain = await this.waitFor(ctx, () => this.readGenesisHash(), "write chain");
                checkRoute();
                return chain;
              },
              { endpoint: new URL(this.config.rpc).href, connectionId: this.#proofConnection, chainIdentity: lease.key.chainIdentity },
              () => {
                checkRoute();
                if (activeRig()?.hash !== this.#profile || !this.connected || !sameDemosWallet(this.#requireDemos().getAddress(), wallet) ||
                    lease.generation !== lease.snapshot.generation || this.remaining(ctx) <= 0) {
                  throw new DacsError("The wallet or proof connection changed");
                }
              }, ctx.signal,
            );
          } catch (error) {
            if (error instanceof AnchorWaitError) throw error;
            const reason = error instanceof StorageWriteFateError && error.cause instanceof Error ? error.cause : error;
            const nonce = terminal === "unknown" ? await this.readAccountNonce(ctx) : undefined;
            const observation = terminal === "failed" ? "the write is recorded as failed" :
              nonce !== undefined && nonce >= retained.nonce ? `nonce ${retained.nonce} is already used` :
                "the node does not know the write";
            throw this.unresolvedWrite(ctx, retained.txRef, retained.nonce, await this.readLastBlock(ctx),
              `${observation} and the write awaits proof: ${reason instanceof Error ? reason.message : String(reason)}`);
          }
          continue;
        }
        if (checkRepair) await checkRepair();
        const finality = await this.authenticateCanonicalWrite(current, ctx);
        delete current.proofProgress;
        current = {
          ...current,
          ...finality,
          stage: "canonical-confirmed" as const,
          updatedAt: Date.now(),
        };
        await this.saveInclusion(ctx, lease, current, checkRepair);
      } else {
        ctx.receipt.state = "included";
        ctx.receipt.completion = "included";
        if (retained.blockNumber !== undefined) {
          ctx.receipt.blockNumber = retained.blockNumber;
        }
      }
      if (checkRepair) await checkRepair();
      const nativeRead = await this.waitForNativeJournalVisibility(current, ctx);
      await lease.put({
        ...current,
        generation: lease.generation,
        nativeRead,
        stage: "native-visible",
        updatedAt: Date.now(),
      }, checkRepair);
    }
    if (options.requireNonceVisibility !== false) {
      await this.waitForWalletNonceVisibility(
        lease,
        deadline,
        pollMs,
        options.signal,
      );
    }
  }

  /** @deprecated Use reconcileWalletJournal; this alias is wallet-wide too. */
  async reconcileNativeTransferJournal(
    lease: DemosWriteJournalLease,
    timeoutMs = AMBIGUOUS_WRITE_RECOVERY_MS,
  ): Promise<void> {
    await this.reconcileWalletJournal(lease, timeoutMs);
  }

  private writeEvidenceFromLease(
    lease: DemosWriteJournalLease,
    writeId: string,
  ) {
    const record = lease.snapshot.records.find(
      (candidate) => candidate.writeId === writeId,
    );
    if (!record) {
      throw new DacsError(`Demos write ${writeId} is missing from its journal`);
    }
    return this.writeEvidence(record, lease.key.chainIdentity);
  }

  private async saveInclusion(
    ctx: AnchorContext, lease: DemosWriteJournalLease, row: DemosWriteJournalRecord,
    beforePublish?: () => Promise<void>,
  ): Promise<void> {
    const expected = canonicalize(journalPortableValue(row));
    await lease.put(row, beforePublish);
    // A snapshot can briefly be unreadable after a successful publication.
    // Retry just the read under the original fence, never the put or lookup.
    for (let attempt = 0; ; attempt++) {
      await this.waitFor(ctx, () => lease.assertCurrent(), "inclusion readback");
      try {
        const { snapshot, key, generation } = lease;
        if (snapshot.generation !== generation || row.generation !== generation ||
            snapshot.wallet !== key.wallet || snapshot.chainIdentity !== key.chainIdentity) {
          throw new DacsError("The saved inclusion cannot be read under this lease");
        }
        const saved = snapshot.records.find(candidate => candidate.writeId === row.writeId);
        if (!saved) throw new DacsError("The saved inclusion is missing");
        if (canonicalize(journalPortableValue(saved)) === expected) return;
      } catch (error) {
        if (attempt > 0) throw error;
        continue;
      }
      throw new DacsError("The journal does not contain this exact inclusion");
    }
  }

  private async persistCanonicalWrite(ctx: AnchorContext): Promise<void> {
    const record = this.activeWriteRecord;
    const lease = this.activeWriteLease;
    if (!record || !lease) throw new DacsError("Demos write journal record is missing");
    if (JOURNAL_STAGE_RANK[record.stage] >= JOURNAL_STAGE_RANK["canonical-confirmed"] &&
        record.stage !== "canonical-failed") {
      return;
    }
    const finality = await this.authenticateCanonicalWrite(record, ctx);
    // The foreground and background observers can finish authentication
    // together. Neither may advance to native visibility during readback.
    const pending = this.inclusionSaves.get(record);
    if (pending) return this.waitFor(ctx, pending, "inclusion readback");
    if (this.activeWriteLease !== lease || this.activeWriteRecord !== record) {
      throw new DacsError("The active Demos write changed during inclusion");
    }
    const next: DemosWriteJournalRecord = {
      ...record, ...finality, generation: lease.generation, stage: "canonical-confirmed", updatedAt: Date.now(),
    };
    const publication = this.saveInclusion(ctx, lease, next).then(() => {
      if (this.activeWriteLease !== lease || this.activeWriteRecord !== record) {
        throw new DacsError("The active Demos write changed during inclusion readback");
      }
      this.activeWriteRecord = next;
    });
    this.inclusionSaves.set(record, publication);
    try {
      await publication;
    } catch (error) {
      this.inclusionSaves.delete(record);
      throw error;
    }
  }

  private async persistNativeReadback(ctx: AnchorContext): Promise<void> {
    const record = this.activeWriteRecord;
    if (!record) throw new DacsError("Demos write journal record is missing");
    if (JOURNAL_STAGE_RANK[record.stage] >= JOURNAL_STAGE_RANK["native-visible"]) {
      return;
    }
    const nativeRead = await this.waitForNativeJournalVisibility(record, ctx);
    await this.putActiveWrite("native-visible", { nativeRead });
    const now = Date.now();
    ctx.receipt.state = "read-visible";
    ctx.receipt.completion = "read-visible";
    ctx.receipt.timings.readVisibleAt ??= now;
    this.emit(ctx);
  }

  private async reconcileUntilNonceSafe(
    key: string,
    txRef: string,
    signedNonce: number,
    ctx: AnchorContext,
    canonicalConfirmed = false,
  ): Promise<void> {
    // A copied receipt may say `included` based only on the secondary status
    // endpoint. That is progress evidence, not proof that execution succeeded:
    // getTxByHash can still return no row or can later report failure. Always
    // re-establish canonical terminal state before releasing the wallet lane.
    const terminal = canonicalConfirmed
      ? "included"
      : await this.waitForTerminal(
          txRef,
          ctx,
          signedNonce,
          undefined,
          this.activeWriteRecord ?? null,
        );
    if (terminal === "included") {
      void key;
      if (this.activeWriteRecord?.nonce !== signedNonce) {
        throw new DacsError(
          `active Demos write nonce does not match confirmed nonce ${signedNonce}`,
        );
      }
      await this.persistCanonicalWrite(ctx);
      await this.persistNativeReadback(ctx);
    }
  }

  private async resolveInBackground(
    key: string,
    txRef: string,
    signedNonce: number,
    receipt: AnchorAttemptReceipt,
    pollMs: number,
    mode: "pending" | "included" | { failure: AnchorWaitError } = "pending",
    deadline?: number,
  ): Promise<void> {
    if (typeof mode === "object") {
      return this.holdBroadcastIntent(txRef, signedNonce, pollMs, mode.failure);
    }
    const ctx = this.recoveryContext(receipt, pollMs);
    if (deadline !== undefined) ctx.deadline = Math.min(ctx.deadline, deadline);
    try {
      await this.reconcileUntilNonceSafe(
        key,
        txRef,
        signedNonce,
        ctx,
        mode === "included",
      );
    } catch {
      // The bounded observation may expire without a decision.
    }
    // Write-once joins this observation with its caller result before holding.
    // Mutable writes have no other owner once the caller has returned.
    if (deadline === undefined) {
      await this.holdBroadcastIntent(txRef, signedNonce, pollMs);
    }
  }

  private async reconcilePrevious(current: AnchorContext): Promise<void> {
    const lease = this.activeWriteLease;
    if (!lease) throw new DacsError("Demos write journal lease is missing");
    try {
      await this.reconcileWalletJournal(
        lease,
        Math.max(1, current.deadline - performance.now()),
        {
          pollMs: current.pollMs,
          signal: current.signal,
          // Anchor nonce selection additionally consults the canonical journal,
          // so it need not wait for the node's address-nonce index to catch up.
          requireNonceVisibility: false,
        },
      );
    } catch (error) {
      if (error instanceof AnchorWaitError) {
        throw new AnchorWaitError(
          error.code,
          "previous wallet write is unresolved; refusing a potentially conflicting " +
            `nonce: ${error.message}`,
          error.receipt,
          { cause: error },
        );
      }
      throw error;
    }
  }

  /** Keep the original fence while running the same proof checks as a restart. */
  private async holdBroadcastIntent(
    txRef: string,
    signedNonce: number,
    pollMs: number,
    failure?: AnchorWaitError,
  ): Promise<void> {
    const lease = this.activeWriteLease!;
    const intent = this.activeWriteRecord!;
    const decided = () => {
      const saved = lease.snapshot.records.find((row) =>
        row.writeId === intent.writeId && row.generation === lease.generation &&
        row.txRef === txRef && row.nonce === signedNonce &&
        row.signedTransactionHash === intent.signedTransactionHash &&
        row.signedTransaction === intent.signedTransaction &&
        row.confirmedReference === intent.confirmedReference
      );
      if (!saved) throw new DacsError("The confirmed Demos write has changed");
      if (saved.stage === "native-visible") return Boolean(saved.finalityProofHash && saved.nativeRead);
      return (intent.stage === "signed" || saved.failureProof?.kind === "never-executed") &&
        hasWriteFailureProof(saved, lease.key.chainIdentity);
    };
    const key = this.walletQueueKey(intent.owner);
    setWalletHeld(key, true);
    let retryMs = Math.max(1, pollMs);
    for (;;) {
      // Only a check that starts after a caller began to wait may answer it.
      const asked = new Set(this.#heldWaiters);
      try {
        await lease.assertCurrent();
        if (!decided()) {
          await this.reconcileWalletJournal(lease, AMBIGUOUS_WRITE_RECOVERY_MS, {
            pollMs, requireNonceVisibility: false,
          });
          await lease.assertCurrent();
          if (!decided()) throw new DacsError("The Demos write has no saved decision");
        }
        this.heldBroadcastError = undefined;
        setWalletHeld(key, false);
        return;
      } catch (error) {
        if (isDemosWriteLeaseLost(error)) {
          // This process can no longer decide the write; its journal entry stays for the next owner.
          // Every caller waiting now ends as unknown before the queue goes on, so none of them sends.
          const ctx = this.newContext(intent.logicalName, 0, pollMs);
          Object.assign(ctx.receipt, { address: intent.nativeAddress, txRef, state: "broadcast-unknown" });
          const unknown = this.unresolvedWrite(ctx, txRef, signedNonce, undefined, "its wallet lease was lost");
          this.heldBroadcastError = undefined;
          for (const refuse of [...this.#heldWaiters]) {
            refuse(new AnchorWaitError(unknown.code, `previous wallet write is unresolved: ${unknown.message}`,
              unknown.receipt, { cause: error }));
          }
          setWalletHeld(key, false);
          return;
        }
        // A timed-out or cancelled observer leaves subsequent callers on
        // their own deadlines. A diagnosed prior failure is labelled as such.
        this.heldBroadcastError = failure?.code !== "timeout" && failure?.code !== "cancelled" &&
          error instanceof AnchorWaitError && error.code !== "timeout" && error.code !== "cancelled"
          ? new AnchorWaitError(
              error.code,
              `previous wallet write is unresolved: ${error.message}`,
              error.receipt,
              { cause: error },
            )
          : undefined;
        if (this.heldBroadcastError) for (const refuse of asked) refuse(this.heldBroadcastError);
      }
      if ([...this.#heldWaiters].some((waiter) => !asked.has(waiter))) continue;
      // Only reads are retried. A process exit leaves the journal for takeover.
      await new Promise<void>((resume) => {
        const timer = setTimeout(resume, retryMs);
        timer.unref?.();
        this.#checkHeldWrite = () => { clearTimeout(timer); resume(); };
      });
      this.#checkHeldWrite = undefined;
      retryMs = Math.max(pollMs, Math.min(DEFAULT_ANCHOR_POLL_MS, retryMs * 2));
    }
  }

  /** Wait for the wallet. A held write is checked again now, and one still unresolved refuses the caller at once. */
  private walletTurn(turn: Promise<void>): Promise<void> {
    return new Promise((resolve, reject) => {
      const refuse = (error: AnchorWaitError) => {
        this.#heldWaiters.delete(refuse);
        reject(error);
      };
      this.#heldWaiters.add(refuse);
      void turn.then(() => {
        this.#heldWaiters.delete(refuse);
        resolve();
      });
      this.#checkHeldWrite?.();
    });
  }

  private async checkBroadcastFence(ctx: AnchorContext): Promise<void> {
    try {
      await this.activeWriteLease!.assertCurrent();
    } catch (error) {
      throw this.fail(
        ctx,
        "broadcast-failed",
        "Demos wallet lease is no longer current or could not be verified",
        error,
      );
    }
  }

  private async waitForVisibility(
    expected: string,
    ctx: AnchorContext,
  ): Promise<AnchorReceipt> {
    const address = ctx.receipt.address;
    if (!address) {
      throw this.fail(
        ctx,
        "prepare-failed",
        `anchor ${ctx.receipt.name} has no storage address to read`,
      );
    }
    for (;;) {
      ctx.receipt.attempts.visibilityReads += 1;
      try {
        const readBack = await this.waitFor(
          ctx,
          this.readAnchor(address),
          "read visibility",
        );
        if (readBack && sha256Hex(canonicalize(readBack)) === expected) {
          const now = Date.now();
          ctx.receipt.state = "read-visible";
          ctx.receipt.completion = "read-visible";
          ctx.receipt.timings.readVisibleAt = now;
          this.emit(ctx);
          return this.successReceipt(ctx, now);
        }
        ctx.receipt.lastObservedState =
          readBack === null ? "not-visible" : "stale-visible";
      } catch (error) {
        if (error instanceof AnchorWaitError) throw error;
        ctx.receipt.lastObservedState = "visibility-read-error";
      }
      this.emit(ctx);
      await this.delay(ctx);
    }
  }

  private async startAnchorWrite(
    key: string,
    name: string,
    data: Record<string, unknown>,
    completion: AnchorCompletion,
    expected: string | undefined,
    ctx: AnchorContext,
  ): Promise<QueuedWrite<AnchorReceipt>> {
    await this.reconcilePrevious(ctx);

    let prepared: Awaited<ReturnType<DemosAdapter["prepareAnchorPayload"]>>;
    try {
      prepared = await this.waitFor(
        ctx,
        this.prepareAnchorPayload(key, name, data),
        "owner-bound storage lookup",
      );
      ctx.receipt.address = prepared.address;
      await this.assertBalanceCoversRecord(ctx, data);
      const lease = this.activeWriteLease;
      if (!lease) throw new DacsError("Demos write journal lease is missing");
      const preparedRecord: DemosWriteJournalRecord = {
        writeId: `write-${lease.generation}`,
        generation: lease.generation,
        kind: "mutable",
        operation: prepared.operation,
        stage: "prepared",
        logicalName: name,
        programName: prepared.programName,
        owner: this.#requireDemos().getAddress(),
        nativeAddress: prepared.address,
        valueHash: exactJsonHash(data),
        nonce: prepared.nonce,
        updatedAt: Date.now(),
      };
      // Saved only once it is signed: a saved row says the write may have been sent.
      this.activeWriteRecord = preparedRecord;
    } catch (error) {
      if (error instanceof AnchorWaitError) throw error;
      throw this.fail(
        ctx,
        "read-failed",
        `anchor lookup failed for ${name}`,
        error,
      );
    }

    let signed: Awaited<ReturnType<Demos["storagePrograms"]["sign"]>>;
    try {
      const lease = this.activeWriteLease!;
      const client = this.#requireDemos();
      const { owner } = this.activeWriteRecord!;
      await this.signingFence(ctx, lease);
      signed = await this.waitFor(ctx, () => {
        this.assertMaySign(ctx, lease, client, owner);
        return client.storagePrograms.sign(prepared.payload, { nonce: prepared.nonce });
      }, "signing");
    } catch (error) {
      if (error instanceof AnchorWaitError) throw error;
      throw this.fail(
        ctx,
        "prepare-failed",
        `anchor preparation failed for ${prepared.address}`,
        error,
      );
    }

    const signedRecord = signed as unknown as {
      hash?: string;
      content?: { nonce?: unknown };
    };
    const signedNonceValue = signedRecord.content?.nonce;
    if (
      !Number.isSafeInteger(signedNonceValue) ||
      (signedNonceValue as number) < 0
    ) {
      throw this.fail(
        ctx,
        "prepare-failed",
        `signed anchor ${prepared.address} has no valid transaction nonce`,
      );
    }
    const signedNonce = signedNonceValue as number;
    if (signedNonce !== prepared.nonce) {
      throw this.fail(
        ctx,
        "prepare-failed",
        `signed anchor ${prepared.address} used nonce ${signedNonce}; expected ${prepared.nonce}`,
      );
    }
    const preBroadcastTxRef = signedRecord.hash;
    if (!preBroadcastTxRef) {
      throw this.fail(
        ctx,
        "prepare-failed",
        `signed anchor ${prepared.address} has no transaction hash`,
      );
    }
    await this.assertSignedFeeWithinCaps(ctx, signed);
    ctx.receipt.txRef = preBroadcastTxRef;
    const signedTransaction = serializeSignedTransaction(signed);
    await this.putActiveWrite("signed", {
      txRef: preBroadcastTxRef,
      signedTransaction,
      signedTransactionHash: demosSignedTransactionProofHash(signed),
    });
    ctx.receipt.state = "broadcast-unknown";
    this.emit(ctx);

    const broadcastFailure = (error: AnchorWaitError): QueuedWrite<AnchorReceipt> => ({
      result: Promise.reject(error),
      safe: this.resolveInBackground(
        key, preBroadcastTxRef, signedNonce, this.snapshot(ctx), ctx.pollMs, { failure: error },
      ),
    });
    // A failed confirmation unwinds the lease. The next owner must reconcile the saved signed row.
    const validity = await this.confirmSavedWrite(ctx, signed, preBroadcastTxRef);
    let broadcastPromise: Promise<unknown>;
    try {
      await this.checkBroadcastFence(ctx);
      broadcastPromise = this.#requireDemos().tx.broadcast(
        validity,
        this.#requireDemos(),
      ) as Promise<unknown>;
    } catch (error) {
      return broadcastFailure(
        error instanceof AnchorWaitError
          ? error
          : this.fail(
              ctx,
              "broadcast-failed",
              `anchor broadcast failed for ${prepared.address}`,
              error,
            ),
      );
    }

    // For inclusion/read visibility, the signed hash is the authoritative
    // progress handle. Poll it immediately: the transaction may be included
    // even when the broadcast HTTP response is delayed or lost.
    if (completion !== "accepted") {
      try {
        const terminal = await this.waitForTerminal(
          preBroadcastTxRef,
          ctx,
          signedNonce,
          broadcastPromise,
          this.activeWriteRecord ?? null,
        );
        if (terminal === "failed") {
          return broadcastFailure(this.fail(
            ctx,
            "inclusion-failed",
            `anchor ${prepared.address} failed on chain`,
          ));
        }
      } catch (error) {
        const wrapped =
          error instanceof AnchorWaitError
            ? error
            : this.fail(
                ctx,
                "inclusion-failed",
                `anchor inclusion failed for ${prepared.address}`,
                error,
              );
        // A status read may fail before the broadcast reply is observed.
        return broadcastFailure(wrapped);
      }

      try {
        await this.persistCanonicalWrite(ctx);
      } catch (error) {
        return {
          result: Promise.reject(error),
          safe: this.holdBroadcastIntent(preBroadcastTxRef, signedNonce, ctx.pollMs),
        };
      }

      if (completion === "included") {
        return {
          result: Promise.resolve(this.successReceipt(ctx)),
          safe: this.resolveInBackground(
            key,
            preBroadcastTxRef,
            signedNonce,
            this.snapshot(ctx),
            ctx.pollMs,
            "included",
          ),
        };
      }

      const visibility = this.waitForVisibility(expected!, ctx);
      const evidenceLease = this.activeWriteLease!;
      const evidenceWriteId = this.activeWriteRecord!.writeId;
      const result = visibility.then(async (receipt) => {
        await this.persistNativeReadback(ctx);
        return {
          ...receipt,
          demosEvidence: this.writeEvidenceFromLease(
            evidenceLease,
            evidenceWriteId,
          ),
        };
      });
      return {
        result,
        safe: result.then(
          () => undefined,
          () => undefined,
        ),
      };
    }

    let broadcast: unknown;
    try {
      broadcast = await this.waitFor(ctx, broadcastPromise, "broadcast");
    } catch (error) {
      const wrapped =
        error instanceof AnchorWaitError
          ? error
          : this.fail(
              ctx,
              "broadcast-failed",
              `anchor broadcast failed for ${prepared.address}`,
              error,
            );
      return broadcastFailure(wrapped);
    }

    const response = isRecord(broadcast) ? broadcast : undefined;
    const responseData = isRecord(response?.response)
      ? response.response
      : undefined;
    const responseTxRef =
      typeof responseData?.hash === "string" ? responseData.hash : undefined;
    if (responseTxRef && responseTxRef !== preBroadcastTxRef) {
      ctx.receipt.state = "broadcast-unknown";
      this.emit(ctx);
      return broadcastFailure(this.fail(
        ctx,
        "broadcast-failed",
        `anchor ${prepared.address} returned transaction hash ${responseTxRef}; expected ${preBroadcastTxRef}`,
        response,
      ));
    }
    const txRef = preBroadcastTxRef;

    if (!txRef || !broadcastTaken(broadcast, txRef)) {
      const notSent = broadcastNeverSent(response);
      const ambiguous = Boolean(txRef) && !notSent &&
        !isDefinitiveBroadcastRejection(response);
      ctx.receipt.state = notSent || ambiguous ? "broadcast-unknown" : "failed";
      this.emit(ctx);
      const error = this.fail(
        ctx,
        "broadcast-failed",
        `anchor ${prepared.address} ${notSent ? "was not broadcast after confirmation" : "was not accepted by the node"}`,
        response,
      );
      return broadcastFailure(error);
    }

    const acceptedAt = Date.now();
    ctx.receipt.state = "accepted";
    ctx.receipt.completion = "accepted";
    ctx.receipt.timings.acceptedAt = acceptedAt;
    this.emit(ctx);

    if (completion === "accepted") {
      return {
        result: Promise.resolve(this.successReceipt(ctx, acceptedAt)),
        // The caller returns now; the wallet queue remains held through
        // inclusion and authoritative account-nonce advancement.
        safe: this.resolveInBackground(
          key,
          txRef,
          signedNonce,
          this.snapshot(ctx),
          ctx.pollMs,
        ),
      };
    }

    try {
      const terminal = await this.waitForTerminal(
        txRef,
        ctx,
        signedNonce,
        undefined,
        this.activeWriteRecord ?? null,
      );
      if (terminal === "failed") {
        return {
          result: Promise.reject(
            this.fail(
              ctx,
              "inclusion-failed",
              `anchor ${prepared.address} failed on chain`,
            ),
          ),
          safe: Promise.resolve(),
        };
      }
    } catch (error) {
      const wrapped =
        error instanceof AnchorWaitError
          ? error
          : this.fail(
              ctx,
              "inclusion-failed",
              `anchor inclusion failed for ${prepared.address}`,
              error,
            );
      return {
        result: Promise.reject(wrapped),
        safe: this.resolveInBackground(
          key,
          txRef,
          signedNonce,
          this.snapshot(ctx),
          ctx.pollMs,
        ),
      };
    }

    await this.persistCanonicalWrite(ctx);

    if (completion === "included") {
      return {
        result: Promise.resolve(this.successReceipt(ctx)),
        safe: this.resolveInBackground(
          key,
          txRef,
          signedNonce,
          this.snapshot(ctx),
          ctx.pollMs,
          "included",
        ),
      };
    }

    const visibility = this.waitForVisibility(expected!, ctx);
    const evidenceLease = this.activeWriteLease!;
    const evidenceWriteId = this.activeWriteRecord!.writeId;
    const result = visibility.then(async (receipt) => {
      await this.persistNativeReadback(ctx);
      return {
        ...receipt,
        demosEvidence: this.writeEvidenceFromLease(
          evidenceLease,
          evidenceWriteId,
        ),
      };
    });
    return {
      result,
      safe: result.then(
        () => undefined,
        () => undefined,
      ),
    };
  }

  async anchor(name: string, value: object): Promise<AnchorReceipt> {
    return this.anchorAndWait(name, value, { completion: "accepted" });
  }

  /**
   * Anchor to an explicit completion level. The total timeout covers the
   * wallet queue, owner-bound lookup, nonce acquisition, signing, broadcast,
   * inclusion, and exact canonical readback. The process queue protects adapter
   * instance state while the durable chain+wallet journal serializes and fences
   * every participating process.
   */
  async anchorAndWait(
    name: string,
    value: object,
    opts?: AnchorWaitOptions,
  ): Promise<AnchorReceipt> {
    if (!this.connected) {
      throw new Error("DemosAdapter not connected — call connect() first");
    }
    const completion = opts?.completion ?? "read-visible";
    const timeoutMs = opts?.timeoutMs ?? DEFAULT_ANCHOR_TIMEOUT_MS;
    const pollMs = opts?.pollMs ?? DEFAULT_ANCHOR_POLL_MS;
    if (
      !(["accepted", "included", "read-visible"] as unknown[]).includes(
        completion,
      )
    ) {
      throw new RangeError(`invalid anchor completion: ${String(completion)}`);
    }
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new RangeError("anchor timeoutMs must be a positive finite number");
    }
    if (!Number.isFinite(pollMs) || pollMs <= 0) {
      throw new RangeError("anchor pollMs must be a positive finite number");
    }

    const data = value as Record<string, unknown>;
    const ctx = this.newContext(name, timeoutMs, pollMs, opts);
    let expected: string | undefined;
    if (completion === "read-visible") {
      try {
        expected = sha256Hex(canonicalize(data));
      } catch (error) {
        throw this.fail(
          ctx,
          "prepare-failed",
          "anchor value is not canonicalizable JSON",
          error,
        );
      }
    }

    const key = this.walletQueueKey();
    return queueWalletWrite(
      key,
      (turn) => this.waitFor(ctx, () => this.walletTurn(turn), "wallet queue", () => this.heldBroadcastError),
      () => this.withWriteLease(
        () => this.startAnchorWrite(key, name, data, completion, expected, ctx),
      ),
    );
  }

  private async resolveExistingImmutable(
    name: string,
    data: Record<string, unknown>,
    owner: string,
    expectedMetadata?: Record<string, unknown>,
  ): Promise<AnchorRef | null> {
    const resolution = await this.resolveAnchorByName(name, owner);
    if (resolution.status === "indeterminate") {
      throw new SubstrateError(
        `immutable anchor ${name}: lookup was indeterminate (${resolution.reason})`,
      );
    }
    if (resolution.status === "absent") return null;

    const record =
      expectedMetadata === undefined
        ? null
        : await this.readImmutableAnchor(resolution.address);
    const existing =
      expectedMetadata === undefined
        ? await this.readAnchor(resolution.address)
        : record?.data;
    if (!existing) {
      throw new SubstrateError(
        `immutable anchor ${name}: resolved address ${resolution.address} was not readable`,
      );
    }
    if (exactJsonHash(existing) !== exactJsonHash(data)) {
      throw new DacsError(
        `immutable anchor ${name} already exists with different exact content`,
      );
    }
    if (expectedMetadata !== undefined) {
      if (!this.metadataMatches(record?.metadata ?? null, expectedMetadata)) {
        throw new DacsError(
          `immutable anchor ${name} already exists with different descriptive metadata`,
        );
      }
    }
    return { address: resolution.address };
  }

  private async readImmutableAnchor(
    address: string,
  ): Promise<{
    data: Record<string, unknown>;
    metadata: Record<string, unknown> | null;
  } | null> {
    try {
      const result = (await this.#requireDemos().storagePrograms.read(address)) as {
        success?: boolean;
        data?: unknown;
        metadata?: unknown;
        error?: string;
        errorCode?: string;
      };
      if (result?.success === true) {
        if (!isJsonObject(result.data)) {
          throw new SubstrateError(
            `read immutable anchor ${address} returned malformed data`,
          );
        }
        if (
          result.metadata !== undefined &&
          result.metadata !== null &&
          !isJsonObject(result.metadata)
        ) {
          throw new SubstrateError(
            `read immutable anchor ${address} returned malformed metadata`,
          );
        }
        return {
          data: result.data,
          metadata: result.metadata ?? null,
        };
      }
      const marker =
        `${result?.errorCode ?? ""} ${result?.error ?? ""}`.toLowerCase();
      if (marker.includes("not_found") || marker.includes("not found")) {
        return null;
      }
      throw new SubstrateError(
        `read immutable anchor ${address} returned an indeterminate response`,
      );
    } catch (error) {
      if (httpStatus(error) === 404) return null;
      if (error instanceof SubstrateError) throw error;
      throw new SubstrateError(`read immutable anchor ${address} failed`, {
        cause: error,
      });
    }
  }

  private metadataMatches(
    actual: Record<string, unknown> | null,
    expected: Record<string, unknown>,
  ): boolean {
    try {
      return actual !== null && canonicalize(actual) === canonicalize(expected);
    } catch (error) {
      throw new SubstrateError(
        "read immutable anchor returned non-canonicalizable metadata",
        { cause: error },
      );
    }
  }

  private async waitForConcurrentImmutableWinner(
    name: string,
    data: Record<string, unknown>,
    owner: string,
    expectedMetadata: Record<string, unknown> | undefined,
    ctx: AnchorContext,
    cause: AnchorWaitError,
  ): Promise<AnchorRef> {
    let lastState = "absent";
    for (;;) {
      try {
        const winner = await this.resolveExistingImmutable(
          name,
          data,
          owner,
          expectedMetadata,
        );
        if (winner) return winner;
        lastState = "absent";
      } catch (error) {
        // A different-content winner is a definitive immutable-slot conflict.
        if (error instanceof DacsError) throw error;
        lastState = error instanceof Error ? error.message : String(error);
      }
      if (performance.now() >= ctx.deadline) {
        throw this.fail(
          ctx,
          cause.code,
          `${cause.message}; no owner-bound winner became visible before ` +
            `timeout (last state: ${lastState})`,
          cause,
        );
      }
      await sleep(ctx.pollMs);
    }
  }

  /**
   * Create-or-return an immutable StorageProgram for `name`.
   *
   * This is deliberately separate from update-capable {@link anchor}: listing
   * version slots and other immutable artifacts must never flow through an
   * update path. Existing programs are resolved by NAME and OWNER, not by
   * predicting the writer's next nonce-derived address. New programs use only
   * `createStorageProgram`, wait for authenticated canonical inclusion and an
   * exact owner/provenance-bound native readback, then let the secondary name
   * index catch up asynchronously. The durable journal prevents a lagging index
   * from causing a duplicate create after restart.
   */
  async anchorWriteOnce(
    name: string,
    value: object,
    opts?: AnchorWriteOnceOptions,
  ): Promise<AnchorRef> {
    if (!this.connected) {
      throw new Error("DemosAdapter not connected — call connect() first");
    }
    const timeoutMs = opts?.timeoutMs ?? WRITE_ONCE_VISIBILITY_TIMEOUT_MS;
    const pollMs = opts?.pollMs ?? WRITE_ONCE_VISIBILITY_POLL_MS;
    if (
      !Number.isFinite(timeoutMs) ||
      timeoutMs < 0 ||
      !Number.isFinite(pollMs) ||
      pollMs < 0
    ) {
      throw new DacsError(
        "anchorWriteOnce timeoutMs/pollMs must be non-negative",
      );
    }
    let feeBudget: DemosFeeBudget | undefined;
    if (opts?.feeBudget !== undefined) {
      const raw = opts.feeBudget;
      if (raw === null || typeof raw !== "object") {
        throw new DacsError("anchorWriteOnce aggregate fee budget is invalid");
      }
      const keys = Reflect.ownKeys(raw);
      const budgetId = Object.getOwnPropertyDescriptor(raw, "budgetId");
      const perWrite = Object.getOwnPropertyDescriptor(raw, "maximumPerWriteFeeOs");
      const maximum = Object.getOwnPropertyDescriptor(raw, "maximumTotalFeeOs");
      if (keys.length !== 3 || !keys.every((key) =>
        key === "budgetId" || key === "maximumPerWriteFeeOs" ||
          key === "maximumTotalFeeOs") ||
          budgetId === undefined || !("value" in budgetId) || !budgetId.enumerable ||
          perWrite === undefined || !("value" in perWrite) || !perWrite.enumerable ||
          maximum === undefined || !("value" in maximum) || !maximum.enumerable ||
          typeof budgetId.value !== "string" || budgetId.value.length === 0 ||
          budgetId.value.length > 256 || budgetId.value.trim() !== budgetId.value ||
          budgetId.value.includes("\0") || typeof perWrite.value !== "bigint" ||
          perWrite.value < 0n || typeof maximum.value !== "bigint" || maximum.value < 0n) {
        throw new DacsError("anchorWriteOnce aggregate fee budget is invalid");
      }
      if (perWrite.value > maximum.value) {
        throw new DacsError("anchorWriteOnce aggregate fee budget is invalid");
      }
      feeBudget = Object.freeze({
        budgetId: budgetId.value,
        maximumPerWriteFeeOs: perWrite.value,
        maximumTotalFeeOs: maximum.value,
      });
    }

    const data = value as Record<string, unknown>;
    let metadata: Record<string, unknown> | undefined;
    if (opts?.metadata !== undefined) {
      if (!isJsonObject(opts.metadata)) {
        throw new DacsError("anchorWriteOnce metadata must be a JSON object");
      }
      try {
        const pinned = JSON.parse(canonicalize(opts.metadata)) as unknown;
        if (!isJsonObject(pinned)) throw new Error("metadata is not an object");
        metadata = pinned;
      } catch (error) {
        throw new DacsError("anchorWriteOnce metadata must be canonicalizable JSON", {
          cause: error,
        });
      }
    }
    const key = this.walletQueueKey();
    const ctx = this.newContext(name, timeoutMs, pollMs, opts);

    // Share the same process queue as anchor()/anchorAndWait() to protect this
    // adapter's active lease/record fields. The durable chain+wallet lease is the
    // cross-process authority. Once signed, the safe point retains that lease
    // through canonical confirmation and exact native readback; the secondary
    // logical-name index is observed asynchronously.
    return queueWalletWrite(
      key,
      (turn) => this.waitFor(ctx, () => this.walletTurn(turn), "wallet queue", () => this.heldBroadcastError),
      () => this.withWriteLease<AnchorRef>(async () => {
      await this.reconcilePrevious(ctx);
      const owner = this.#requireDemos().getAddress();
      const programName = logicalToStorageProgramName(name);
      const metadataLogicalAddress = typeof metadata?.logicalAddress === "string" &&
          metadata.logicalAddress.length > 0 &&
          metadata.logicalAddress.trim() === metadata.logicalAddress &&
          logicalToStorageProgramName(metadata.logicalAddress) === programName
        ? metadata.logicalAddress
        : name;
      const valueHash = exactJsonHash(data);
      const metadataHash = metadata === undefined
        ? undefined
        : exactJsonHash(metadata);
      const lease = this.activeWriteLease!;
      const retained = [...lease.snapshot.records]
        .reverse()
        .find((record) =>
          record.kind === "immutable" &&
          record.programName === programName &&
          record.owner.toLowerCase() === owner.toLowerCase() &&
          (record.stage === "canonical-confirmed" ||
            record.stage === "native-visible" ||
            record.stage === "index-visible")
        );
      if (retained) {
        if (retained.owner.toLowerCase() !== owner.toLowerCase() ||
            retained.valueHash !== valueHash ||
            retained.metadataHash !== metadataHash) {
          throw new DacsError(
            `immutable anchor ${name} has a canonically confirmed create with ` +
              "different exact content or metadata",
          );
        }
        this.activeWriteRecord = {
          ...retained,
          generation: lease.generation,
        };
        const now = Date.now();
        ctx.receipt.address = retained.nativeAddress;
        ctx.receipt.txRef = retained.txRef;
        ctx.receipt.state = "included";
        ctx.receipt.completion = "included";
        ctx.receipt.timings.acceptedAt = now;
        ctx.receipt.timings.includedAt = now;
        if (retained.blockNumber !== undefined) {
          ctx.receipt.blockNumber = retained.blockNumber;
        }
        this.emit(ctx);
        this.observeIndexEventually(this.activeWriteRecord, pollMs);
        const result = Promise.resolve({
          address: retained.nativeAddress,
          ...(retained.txRef === undefined ? {} : { txRef: retained.txRef }),
          demosEvidence: this.writeEvidence(this.activeWriteRecord),
        });
        return {
          result,
          safe: result.then(
            () => undefined,
            () => undefined,
          ),
        };
      }
      const existing = await this.waitFor(
        ctx,
        this.resolveExistingImmutable(name, data, owner, metadata),
        "immutable owner-bound lookup",
      );
      if (existing) {
        return {
          result: Promise.resolve(existing),
          safe: Promise.resolve(),
        };
      }

      // Absent → CREATE ONLY. Never call the update-capable anchor() path here.
      await this.assertBalanceCoversRecord(ctx, data);
      const nonce = await this.waitFor(
        ctx,
        this.nextAnchorNonce(key),
        "immutable nonce acquisition",
      );
      const StorageProgram = await loadStorageProgram();
      const address = StorageProgram.deriveStorageAddress(
        owner,
        programName,
        nonce,
        ANCHOR_SALT,
      );
      const payload = StorageProgram.createStorageProgram(
        owner,
        programName,
        data,
        "json",
        StorageProgram.publicACL(),
        {
          nonce,
          salt: ANCHOR_SALT,
          ...(metadata === undefined ? {} : { metadata }),
        },
      );
      ctx.receipt.address = address;
      const preparedRecord: DemosWriteJournalRecord = {
        writeId: `write-${lease.generation}`,
        generation: lease.generation,
        kind: "immutable",
        operation: "create",
        stage: "prepared",
        logicalName: metadataLogicalAddress,
        programName,
        owner,
        nativeAddress: address,
        valueHash,
        ...(metadataHash === undefined ? {} : { metadataHash }),
        nonce,
        updatedAt: Date.now(),
      };
      // Saved only once it is signed: a saved row says the write may have been sent.
      this.activeWriteRecord = preparedRecord;
      const client = this.#requireDemos();
      await this.signingFence(ctx, lease);
      const signed = await this.waitFor(ctx, () => {
        this.assertMaySign(ctx, lease, client, owner);
        return client.storagePrograms.sign(payload, { nonce });
      }, "immutable signing");
      const signedRecord = signed as unknown as {
        hash?: string;
        content?: { nonce?: unknown };
      };
      const signedNonceValue = signedRecord.content?.nonce;
      if (
        !Number.isSafeInteger(signedNonceValue) ||
        (signedNonceValue as number) < 0
      ) {
        throw new SubstrateError(
          `immutable anchor ${name} signed without a valid transaction nonce`,
        );
      }
      const signedNonce = signedNonceValue as number;
      if (signedNonce !== nonce) {
        throw new SubstrateError(
          `immutable anchor ${name} signed with nonce ${signedNonce}; expected ${nonce}`,
        );
      }
      const txRef = signedRecord.hash;
      if (!txRef) {
        throw new SubstrateError(
          `immutable anchor ${name} signed without a transaction hash`,
        );
      }
      await this.assertSignedFeeWithinCaps(ctx, signed, feeBudget);

      ctx.receipt.txRef = txRef;
      const signedTransaction = serializeSignedTransaction(signed);
      await this.putActiveWrite("signed", {
        txRef,
        signedTransaction,
        signedTransactionHash: demosSignedTransactionProofHash(signed),
        ...(feeBudget === undefined ? {} : {
          feeBudget: this.reserveAggregateFeeBudget(feeBudget, feeBudget.maximumPerWriteFeeOs),
        }),
      });
      ctx.receipt.state = "broadcast-unknown";
      // A failed confirmation unwinds the lease. The next owner must reconcile the saved signed row.
      const validity = await this.confirmSavedWrite(ctx, signed, txRef, feeBudget);
      let broadcastPromise: Promise<unknown>;
      try {
        await this.checkBroadcastFence(ctx);
        broadcastPromise = this.#requireDemos().tx.broadcast(
          validity,
          this.#requireDemos(),
        ) as Promise<unknown>;
      } catch (error) {
        const failure = error instanceof AnchorWaitError ? error :
          this.fail(ctx, "broadcast-failed", `immutable anchor ${name} broadcast failed`, error);
        return {
          result: Promise.reject(failure),
          safe: this.holdBroadcastIntent(txRef, signedNonce, pollMs, failure),
        };
      }

      let completionFailure: AnchorWaitError | undefined;
      const result = this.waitFor(
        ctx,
        (async (): Promise<AnchorRef> => {
          let terminal: "included" | "failed" | "unknown";
          try {
            terminal = await this.waitForTerminal(
              txRef,
              ctx,
              signedNonce,
              broadcastPromise,
              this.activeWriteRecord ?? null,
            );
          } catch (error) {
            // A thrown submission/transport/timeout error does not prove absence.
            completionFailure =
              error instanceof AnchorWaitError
                ? error
                : this.fail(
                    ctx,
                    "inclusion-failed",
                    `immutable anchor ${name} status reconciliation failed`,
                    error,
                  );
            return this.waitForConcurrentImmutableWinner(
              name,
              data,
              owner,
              metadata,
              ctx,
              completionFailure,
            );
          }
          if (terminal !== "included") {
            completionFailure = this.fail(
              ctx,
              "inclusion-failed",
              `immutable anchor ${name} reached terminal state failed`,
              new Error(`terminal state=${terminal}`),
            );
            return this.waitForConcurrentImmutableWinner(
              name,
              data,
              owner,
              metadata,
              ctx,
              completionFailure,
            );
          }
          await this.persistCanonicalWrite(ctx);
          await this.persistNativeReadback(ctx);
          this.observeIndexEventually(this.activeWriteRecord!, pollMs);
          return {
            address,
            txRef,
            demosEvidence: this.writeEvidence(this.activeWriteRecord!),
          };
        })(),
        "immutable completion",
        () => {
          // The outer and inner waits share one deadline. On some runtimes the
          // outer timer can fire before the inner rejection assigns
          // completionFailure, so derive a specific failure from live receipt
          // state instead of falling back to the generic composite-stage name.
          if (completionFailure) {
            return this.fail(
              ctx,
              completionFailure.code,
              `${completionFailure.message}; no owner-bound winner became ` +
                "visible before timeout",
              completionFailure,
            );
          }
          return ctx.receipt.state === "included"
            ? this.fail(
                ctx,
                "timeout",
                `immutable anchor ${name} was included but authenticated ` +
                  "native readback did not complete before timeout",
              )
            : this.fail(
                ctx,
                "timeout",
                `immutable anchor ${name} timed out during inclusion`,
              );
        },
      );

      const nonceSafe = this.resolveInBackground(
        key,
        txRef,
        signedNonce,
        this.snapshot(ctx),
        pollMs,
        "pending",
        ctx.deadline,
      );
      // The bounded observation and the owner lookup can both finish without
      // deciding this transaction. Keep the fence independently of the caller.
      const safe = Promise.all([nonceSafe, result.catch(() => undefined)]).then(() =>
        this.holdBroadcastIntent(txRef, signedNonce, pollMs, completionFailure),
      );
      return {
        result: Promise.all([result, nonceSafe]).then(([ref]) => ({
          ...ref,
          demosEvidence: this.writeEvidenceFromLease(
            lease,
            preparedRecord.writeId,
          ),
        })),
        safe,
      };
      }),
    );
  }

  /**
   * Scan the anchors whose program names begin with the storage form of
   * `prefix` and that the owner holds. Without `options` the owner is the
   * connected wallet and the search pages through every match. With
   * `options` the scan is read-only and needs no connection: the owner is
   * `options.expectedOwner`, one search page of `maxCandidates + 1` is read,
   * more than `maxCandidates` matches is `indeterminate`, and each candidate
   * is read through the bounded request. Any failed read is `indeterminate`.
   * Throws only when no connection is open without `options`, or for
   * `options` out of range.
   */
  async scanOwnAnchorsByNamePrefix(
    prefix: string,
    options?: OwnedAnchorScanOptions,
  ): Promise<OwnedAnchorScan> {
    if (options === undefined && !this.connected) {
      throw new Error("DemosAdapter not connected — call connect() first");
    }
    if (options !== undefined && (typeof options.expectedOwner !== "string" ||
        options.expectedOwner.length === 0 || !Number.isSafeInteger(options.maxCandidates) ||
        options.maxCandidates < 1 || options.maxCandidates >= STORAGE_SEARCH_PAGE_SIZE)) {
      throw new DacsError(
        `a keyless scan needs an owner and from 1 to ${STORAGE_SEARCH_PAGE_SIZE - 1} candidates`,
      );
    }
    const programPrefix = logicalToStorageProgramName(prefix);
    let candidates: StorageProgramListItem[];
    try {
      if (options === undefined) {
        candidates = await this.searchStorageProgramsByName(programPrefix, false);
      } else {
        candidates = await this.searchStorageProgramsPage(programPrefix, false, options.maxCandidates + 1, 0);
        if (candidates.length > options.maxCandidates) {
          throw new SubstrateError(`storage-program search found more than ${options.maxCandidates} candidates`);
        }
      }
    } catch (error) {
      return {
        status: "indeterminate",
        reason: `name-prefix lookup failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }

    const owner = normalizeAnchorOwner(options?.expectedOwner ?? this.#requireDemos().getAddress());
    const anchors: OwnedAnchor[] = [];
    for (const candidate of candidates) {
      if (!candidate.programName.startsWith(programPrefix)) continue;
      try {
        const result = (options === undefined
          ? await this.#requireDemos().storagePrograms.read(candidate.storageAddress)
          : await this.readStorageProgram(candidate.storageAddress)) as {
          success?: boolean;
          owner?: string;
          programName?: string;
          data?: unknown;
        };
        if (!result?.success || typeof result.owner !== "string") {
          return {
            status: "indeterminate",
            reason: `candidate ${candidate.storageAddress} was not readable with an owner`,
          };
        }
        if (normalizeAnchorOwner(result.owner) !== owner) continue;
        if (
          (result.programName !== undefined &&
            result.programName !== candidate.programName) ||
          result.data === null ||
          typeof result.data !== "object" ||
          Array.isArray(result.data)
        ) {
          return {
            status: "indeterminate",
            reason: `owned candidate ${candidate.storageAddress} returned malformed metadata/data`,
          };
        }
        anchors.push({
          address: candidate.storageAddress,
          programName: candidate.programName,
          value: result.data as Record<string, unknown>,
        });
      } catch (error) {
        return {
          status: "indeterminate",
          reason: `candidate ${candidate.storageAddress} read failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        };
      }
    }
    return { status: "ok", anchors };
  }

  /**
   * SR-2 discovery — resolve a logical program NAME to its storage address,
   * bound to the expected writer.
   *
   * This is the reader-side counterpart to {@link anchorAddress}: because the
   * physical address folds in the writer's create-time nonce, a third party
   * cannot precompute it and MUST look the name up through the node's name index.
   *
   * OWNER BINDING IS LOAD-BEARING: a program name is not exclusive — anyone can
   * create a program with the same name — so resolving by name ALONE would let an
   * attacker squat a well-known name (e.g. a listing address) and serve forged
   * content. We therefore confirm each candidate's `owner` equals `expectedOwner`
   * before returning it. (The node's name-index rows don't carry the owner, so the
   * check costs one read per candidate.)
   */
  private async resolveAnchorFromJournal(
    name: string,
    expectedOwner: string,
  ): Promise<AnchorResolution | null> {
    const journal = this.config.writeJournal;
    const wallet = this.#requireDemos().getAddress().toLowerCase();
    const expectedWallet = expectedOwner.toLowerCase();
    if (
      !journal ||
      !sameDemosWallet(wallet, expectedWallet)
    ) return null;

    let lease = this.activeWriteLease;
    let release = false;
    try {
      if (!lease) {
        lease = await journal.acquire({
          chainIdentity: await this.resolveChainIdentity(),
          wallet,
        });
        release = true;
      }
      const bindings = lease.snapshot.records.filter((record) =>
        record.kind !== "native-transfer" &&
        record.logicalName === name &&
        sameDemosWallet(record.owner, expectedWallet) &&
        JOURNAL_STAGE_RANK[record.stage] >= JOURNAL_STAGE_RANK["native-visible"]
      );
      if (bindings.length === 0) return null;
      const addresses = [...new Set(bindings.map((record) => record.nativeAddress))];
      if (addresses.length !== 1) {
        return {
          status: "indeterminate",
          reason: "durable journal contains conflicting native bindings",
        };
      }
      const address = addresses[0]!;
      const native = await this.#requireDemos().storagePrograms.read(address) as unknown;
      const programName = logicalToStorageProgramName(name);
      if (
        !isRecord(native) ||
        native.success !== true ||
        native.storageAddress !== address ||
        typeof native.owner !== "string" ||
        !sameDemosWallet(native.owner, expectedWallet) ||
        native.programName !== programName
      ) {
        return {
          status: "indeterminate",
          reason: "durable native binding failed owner-bound readback",
        };
      }
      return { status: "present", address };
    } catch (error) {
      return {
        status: "indeterminate",
        reason: `durable native binding lookup failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    } finally {
      if (release) await lease?.release();
    }
  }

  private async resolveAnchorByIndex(
    name: string,
    expectedOwner: string,
  ): Promise<AnchorResolution> {
    // Resolve by the colon-free program name the record was actually stored under
    // (§6.3.4) — the logical `name` never reaches the node index.
    const programName = logicalToStorageProgramName(name);
    let candidates: StorageProgramListItem[];
    try {
      candidates = await this.searchStorageProgramsByName(programName, true);
    } catch (e) {
      // A failed name lookup is NOT an absence — treat it as indeterminate so a
      // caller never mistakes a substrate hiccup for "never created".
      return {
        status: "indeterminate",
        reason: `name lookup failed: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
    // Confirm ownership of each exact-name candidate (the index rows carry no
    // owner, so this is one read per candidate). Read failures become
    // `error: true` so classification can fail closed to `indeterminate`. Each
    // successful read must also carry the indexed name; a read that names another
    // program (or none) is not confirmed, so the lookup is `indeterminate`.
    const outcomes: CandidateOutcome[] = [];
    for (const c of candidates) {
      if (c.programName !== programName) continue; // exactMatch is the node's contract, not ours to assume
      try {
        const res = (await this.#requireDemos().storagePrograms.read(
          c.storageAddress,
        )) as {
          success?: boolean;
          owner?: string;
          programName?: unknown;
        };
        if (res?.success === true && res.programName !== programName) {
          return {
            status: "indeterminate",
            reason: `candidate ${c.storageAddress} read back a different program name`,
          };
        }
        outcomes.push({
          address: c.storageAddress,
          owner:
            res?.success && typeof res.owner === "string" ? res.owner : null,
          error: res?.success !== true,
        });
      } catch {
        outcomes.push({ address: c.storageAddress, owner: null, error: true });
      }
    }
    return classifyAnchorResolution(outcomes, expectedOwner);
  }

  async resolveAnchorByName(
    name: string,
    expectedOwner: string,
  ): Promise<AnchorResolution> {
    // An authenticated native-visible journal binding is authoritative for the
    // owning wallet. The logical-name index remains discovery-only and may lag
    // finality by several blocks.
    const journalResolution = await this.resolveAnchorFromJournal(
      name,
      expectedOwner,
    );
    return journalResolution ?? this.resolveAnchorByIndex(name, expectedOwner);
  }

  async readAnchor(address: string): Promise<Record<string, unknown> | null> {
    try {
      const res = (await this.#requireDemos().storagePrograms.read(address)) as {
        success?: boolean;
        data?: Record<string, unknown> | null;
        error?: string;
        errorCode?: string;
      };
      if (res?.success && res.data != null) return res.data;
      const marker =
        `${res?.errorCode ?? ""} ${res?.error ?? ""}`.toLowerCase();
      if (marker.includes("not_found") || marker.includes("not found")) {
        return null;
      }
      throw new SubstrateError(
        `read anchor ${address} returned an indeterminate response`,
      );
    } catch (error) {
      // demosdk/Axios throws on a genuine 404. Every other failure remains
      // indeterminate so callers never turn a transient RPC fault into absence.
      if (httpStatus(error) === 404) return null;
      if (error instanceof SubstrateError) throw error;
      throw new SubstrateError(`read anchor ${address} failed`, {
        cause: error,
      });
    }
  }

  private async waitForAuthenticatedDahrInclusion(txRef: string, turn: AnchorContext): Promise<void> {
    // Keep the existing observation window for wallet safety even if the caller
    // stops waiting. Share the receipt without extending the caller's deadline.
    const ctx: AnchorContext = {
      ...turn,
      signal: undefined,
      deadline: performance.now() + DAHR_INCLUSION_TIMEOUT_MS,
    };
    ctx.receipt.name = `dahr:${txRef}`;
    ctx.receipt.txRef = txRef;
    ctx.receipt.state = "accepted";
    ctx.receipt.completion = "accepted";
    ctx.receipt.timings.acceptedAt = Date.now();

    // demosdk builds and sends the DAHR transaction inside startProxy, so the
    // adapter holds no signed nonce or journal entry for it, and an `unknown`
    // answer keeps polling here.
    const terminal = await this.waitForTerminal(txRef, ctx, undefined);
    if (terminal === "failed") {
      throw new SubstrateError(`DAHR anchor transaction ${txRef} failed on chain`);
    }
    const transaction = ctx.canonicalTransaction;
    const blockNumber = ctx.receipt.blockNumber;
    if (
      !transaction ||
      transaction.hash !== txRef ||
      transaction.status !== "confirmed" ||
      !Number.isSafeInteger(blockNumber) ||
      blockNumber! < 0
    ) {
      throw new SubstrateError(
        `DAHR anchor transaction ${txRef} lacks authenticated canonical inclusion`,
      );
    }
    const observed = await this.waitFor(
      ctx,
      this.#requireDemos().getBlockByNumber(blockNumber!),
      "DAHR canonical block authentication",
    ) as unknown;
    const block = isRecord(observed) && isRecord(observed.response)
      ? observed.response
      : observed;
    const content = isRecord(block) && isRecord(block.content)
      ? block.content
      : undefined;
    const orderedTransactions = Array.isArray(content?.ordered_transactions)
      ? content.ordered_transactions
      : [];
    if (
      !isRecord(block) ||
      block.status !== "confirmed" ||
      block.number !== blockNumber ||
      block.validation_data === undefined ||
      !orderedTransactions.includes(txRef)
    ) {
      throw new SubstrateError(
        `Demos block ${String(blockNumber)} does not authenticate DAHR transaction ${txRef}`,
      );
    }
  }

  /**
   * SR-3 — consensus-backed proxy fetch via DAHR. The body is returned inline;
   * one included `web2Request` transaction commits to the request and response
   * hash, and `anchorTxRef` identifies that on-chain commitment. This does not
   * claim a validator body-signature stronger than the current Demos binding.
   */
  async proxyFetch(req: ProxyFetchRequest & { signal?: AbortSignal }): Promise<ProxyFetchResult> {
    if (!this.connected) {
      throw new Error("DemosAdapter not connected — call connect() first");
    }
    const { signal } = req;
    const owner = this.getAddress();
    const key = this.walletQueueKey(owner);
    const context = () => this.newContext("proxyFetch", DAHR_INCLUSION_TIMEOUT_MS, DAHR_INCLUSION_POLL_MS, { signal });
    return queueWalletWrite(key, (turn) => withinHeldLimit(key, this.walletTurn(turn), DAHR_INCLUSION_TIMEOUT_MS,
      () => this.fail(context(), "timeout", "proxy timed out in wallet queue behind a held write"),
    ), async () => {
      let ctx: AnchorContext;
      const cancelled = () => this.fail(ctx ?? context(), "cancelled", "anchor cancelled during DAHR proxy");
      if (signal?.aborted) throw this.fail(context(), "cancelled", "proxy cancelled in wallet queue");
      let interrupt!: (error: unknown) => void;
      const interrupted = new Promise<never>((_, reject) => { interrupt = reject; });
      const watch = <T>(work: Promise<T>, stage: string) =>
        this.waitFor(ctx, work, stage).catch(error => { ctx.deadline = 0; interrupt(error); return work; });
      const abort = () => interrupt(cancelled());
      signal?.addEventListener("abort", abort, { once: true });
      const write = this.withWriteLease<ProxyFetchResult>(async () => {
        ctx = context();
        if (signal?.aborted) throw cancelled();
        const lease = this.activeWriteLease!;
        // startProxy selects its nonce inside the SDK. It needs both a resolved
        // journal and a visible account nonce before it can start a transaction.
        if (lease.snapshot.records.length) {
          await this.reconcileWalletJournal(lease, this.remaining(ctx), { pollMs: ctx.pollMs, signal });
          if (signal?.aborted) throw cancelled();
        }
        const client = this.#requireDemos();
        let cleanup: Promise<void> | undefined;
        const result = (async (): Promise<ProxyFetchResult> => {
          const dahr = await watch<any>((client as any).web2.createDahr(), "DAHR setup");
          try {
            // The Demos node's production DAHR layer overwrites Authorization
            // with `Bearer ${options.authorization}`. Passing the secret in raw
            // headers both becomes `Bearer undefined` and places it in the
            // anchored request. Split it into the SDK's transient authorization
            // channel instead.
            const requestOptions = dahrRequestOptions(req.headers);
            await this.signingFence(ctx, lease);
            this.assertMaySign(ctx, lease, client, owner);
            ctx.receipt.state = "broadcast-unknown";
            ctx.deadline = performance.now() + DAHR_INCLUSION_TIMEOUT_MS;
            const response = await watch<any>(dahr.startProxy({
              url: req.url,
              method: req.method ?? "GET",
              options: requestOptions,
            }), "DAHR proxy");
            const txRef = typeof response?.txHash === "string" &&
                response.txHash.length > 0
              ? response.txHash
              : undefined;
            if (txRef) await this.waitForAuthenticatedDahrInclusion(txRef, ctx);
            return {
              body: String(response?.body ?? response?.data ?? ""),
              status: Number(response?.status ?? 0),
              responseHash: String(response?.responseHash ?? ""),
              ...(txRef === undefined ? {} : { anchorTxRef: txRef }),
              fetchedAt: Number(response?.timestamp ?? Date.now()),
            };
          } finally {
            try {
              if (typeof dahr?.stopProxy === "function") {
                const stopped = Promise.resolve(dahr.stopProxy()).catch(() => {});
                cleanup = stopped;
                await new Promise<void>(resolve => {
                  const timer = setTimeout(resolve, DAHR_CLEANUP_TIMEOUT_MS);
                  void stopped.then(() => { clearTimeout(timer); resolve(); });
                });
              }
            } catch { /* A synchronous cleanup error cannot replace the work's outcome. */ }
          }
        })();
        return {
          result,
          // The cleanup timer bounds only the caller. Both wallet locks wait for stopProxy.
          safe: result.then(() => cleanup, () => cleanup),
        };
      });

      // Only the underlying write and its cleanup can release the wallet lane.
      return {
        result: Promise.race([interrupted, write.then(({ result }) => result)])
          .finally(() => signal?.removeEventListener("abort", abort)),
        safe: write.then(({ safe }) => safe, () => undefined),
      };
    });
  }

  /**
   * SR-1 — resolve a claim reference through CCI (the GCR identity routine).
   * Resolves by address: a ref that is (or contains) an address returns its
   * identity graph (all eight production GCR contexts; parseCciRecord reads it).
   * Requires demosdk ≥ 4.0.12 — 4.0.6's auth-header path 401s against the public
   * nodes on gcr_routine. Reverse claim-ref resolution is
   * findSubjectsByClaim below.
   */
  async resolveIdentity(ref: string): Promise<ResolvedIdentity> {
    if (!this.connected) {
      throw new Error("DemosAdapter not connected — call connect() first");
    }
    const intrinsic = parseDemosAgentClaimReference(ref);
    if (intrinsic !== null) {
      return {
        ref: intrinsic.canonicalReference,
        boundTo: intrinsic.canonicalIdentity,
        raw: {
          profile: "demos-primary-self-certifying:v1",
          publicKey: Buffer.from(intrinsic.publicKey).toString("hex"),
        },
      };
    }
    const Identities = await loadIdentities();
    const raw = await new Identities().getIdentities(
      this.#requireDemos(),
      "getIdentities",
      ref,
    );
    // The demosdk has already decoded the RPC response at this boundary. Bound
    // it before returning it to any higher-level caller; Agent parsing applies
    // the same check again before retaining a snapshot.
    assertDemosCciResponseBounds(raw);
    return { ref, boundTo: ref, raw };
  }

  /**
   * SR-1 (reverse) — resolve a linked claim ref back to the subject pubkeys that
   * hold it, via demosdk's GCR reverse lookups (`getDemosIdsBy{Web2,Web3}Identity`).
   */
  async findSubjectsByClaim(claimRef: string): Promise<string[]> {
    if (!this.connected) {
      throw new Error("DemosAdapter not connected — call connect() first");
    }
    const parsed = parseClaimRef(claimRef);
    if (!parsed) {
      throw new Error(
        `findSubjectsByClaim: "${claimRef}" is not a reverse-resolvable linked-claim ref`,
      );
    }
    // Guard and call in one branch so `platform` narrows away "domain":
    // demosdk's web2 context has no "domain", which its types enforce once
    // they resolve with NodeNext (4.0.18; 4.0.16's are `any`).
    let accounts;
    if (parsed.kind === "web2") {
      if (parsed.platform === "domain") {
        throw new Error(
          "findSubjectsByClaim: domain reverse lookup is not exposed by the current Demos SDK",
        );
      }
      const Identities = await loadIdentities();
      const identities = new Identities();
      accounts = await identities.getDemosIdsByWeb2Identity(
        this.#requireDemos(),
        parsed.platform,
        parsed.handle,
      );
    } else {
      const Identities = await loadIdentities();
      const identities = new Identities();
      accounts = await identities.getDemosIdsByWeb3Identity(
        this.#requireDemos(),
        `${parsed.chainType}.${parsed.subchain}`,
        parsed.address,
      );
    }
    return (accounts ?? [])
      .map((a: { pubkey?: unknown }) => a.pubkey)
      .filter((p: unknown): p is string => typeof p === "string");
  }
}
