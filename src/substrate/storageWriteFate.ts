// The proof, from the chain alone, that a signed storage CREATE can never be
// executed any more. It reads and decides; it signs, sends and stores nothing.
// A refusal by the node, a missing answer, an unclear answer and elapsed time
// prove nothing.
//
// The account number of the CREATE is read first, because it separates the two
// ways a CREATE ends:
//   used      the transaction that used it is looked up in the account's
//             history and then proven by its status, body and block
//             (`numberUsedBy`). Its content counts only as the caller proved
//             it: rebuilt to exactly its hash and signed by the account in the
//             form of its block. The node executes one transaction per number,
//             so the CREATE is over. A history that does not show the
//             transaction, or that shows the CREATE itself, is no proof.
//   unused    after the caller marks the signed bytes closed under the signer
//             lock and saves the last confirmed block `{ number, hash }` read
//             after the mark, the chain must confirm EXECUTION_WINDOW_BLOCKS
//             (11) plus SAFETY_MARGIN_BLOCKS (5) blocks after that saved
//             closing block on the same chain (the saved block is read again
//             and must still be confirmed with the same number and hash). Every
//             block of that range is read, the node must know nothing of the
//             CREATE or show its record of a failed execution, the number read
//             again last must still be unused, the node's head read right after
//             it must not be lower than before, and the node build must be a
//             known rule at both the start and the end of the proof.
// A CREATE whose signed bytes are not known has no hash. Only the second way
// can prove its end, and it then holds for every transaction signed for that
// number up to the closing block; there is no record of its own to ask for.
// All of it is read over one connection.
import { DacsError } from "../errors.js";
import {
  decodeDemosUnknownTransactionStatus,
  isNonNegativeBlockNumber,
} from "../internal/demosTransactionStatus.js";
import { isRecord } from "../internal/isRecord.js";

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
const REFERENCE_BLOCK_ROOM_FORK = "referenceBlockRoom10";
const REFERENCE_BLOCK_ROOM_PREFIX = "referenceBlockRoom";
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

export type StorageWriteTransactionAtResult =
  | { readonly status: "found"; readonly hash: string }
  | { readonly status: "unknown" };

export interface StorageWriteQualifiedBuild {
  readonly commit: string;
  readonly connectionGeneration: unknown;
}

export interface StorageWriteFateReads {
  call(message: string, data: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
  connection(): Promise<unknown>;
  transactionAt(nonce: number, signal: AbortSignal): Promise<StorageWriteTransactionAtResult | null | undefined>;
  failedMatches(record: Record<string, unknown>): boolean;
  /**
   * The signed content of the transaction `hash` in block `blockNumber`, proven from the node's `getTxByHash` answer `transaction`:
   * rebuilt to exactly that hash and signed by the account in the signature form of that block. Null when it is not proven. Without
   * this read no used account number is proven.
   */
  provenContent?: (transaction: Record<string, unknown>, hash: string, blockNumber: number, signal: AbortSignal) => Promise<Record<string, unknown> | null>;
  qualifiedBuild?:(signal: AbortSignal) => Promise<StorageWriteQualifiedBuild | null | undefined>;
}

export interface StorageWriteClosingBlock {
  readonly number: number;
  readonly hash: string;
}

export interface StorageWriteFateInput {
  /** The transaction hash of the signed CREATE, or null when its signed bytes are not known. */
  readonly hash: string | null;
  readonly nonce: number;
  readonly create: StorageWriteFateCreate;
  readonly closingBlock: StorageWriteClosingBlock | null | undefined;
  readonly address: string;
  readonly pins: StorageWriteFatePins;
  readonly reads: StorageWriteFateReads;
  readonly signal: AbortSignal;
}

export interface StorageWriteFateProof {
  readonly numberUsedBy: string | null;
  readonly sameLogicalAddress: boolean;
}

export interface UsedAccountNumberInput {
  readonly hash: string;
  readonly status: unknown;
  readonly body: unknown;
  readonly address: string;
  readonly nonce: number;
  readonly pins: StorageWriteFatePins;
}

const unproven = (detail: string, cause?: unknown): StorageWriteFateError =>
  new StorageWriteFateError(detail, cause);

const hasOwnMembers = (value: unknown, keys: readonly string[]): value is Record<string, unknown> =>
  isRecord(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

const normalizeAccountAddress = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const hex = value.trim().replace(/^0x/i, "").toLowerCase();
  return HEX64.test(hex) ? `0x${hex}` : null;
};

const sameAccount = (left: unknown, right: unknown): boolean => {
  const normalized = normalizeAccountAddress(left);
  return normalized !== null && normalized === normalizeAccountAddress(right);
};

const hasUnexpectedReferenceBlockRoomFork = (forks: Record<string, unknown>): string | null => {
  for (const name of Object.keys(forks)) {
    if (name.startsWith(REFERENCE_BLOCK_ROOM_PREFIX) && name !== REFERENCE_BLOCK_ROOM_FORK) {
      return name;
    }
  }
  return null;
};

const reportsReferenceBlockWindow = (forks: Record<string, unknown>): boolean =>
  isRecord(forks[REFERENCE_BLOCK_ROOM_FORK]) &&
  typeof forks[REFERENCE_BLOCK_ROOM_FORK].activated === "boolean";

/** Strictly matches the 4-field Demos JSON-RPC reply envelope `{ result, response, require_reply: false, extra }`. */
export function rpcEnvelope(
  answer: unknown,
  result: number,
  extra: ((value: unknown) => boolean) | string | number | boolean | null | undefined | Record<string, unknown>,
): answer is { result: number; response: unknown; require_reply: false; extra: unknown } {
  return hasOwnMembers(answer, ["result", "response", "require_reply", "extra"]) &&
    answer.result === result &&
    answer.require_reply === false &&
    (typeof extra === "function"
      ? (extra as (value: unknown) => boolean)(answer.extra)
      : answer.extra === extra);
}

/** Parses an account nonce as a non-negative safe integer from a number or canonical base-10 string; null otherwise. */
export function storageWriteAccountNonce(value: unknown): number | null {
  if (isNonNegativeBlockNumber(value)) return value;
  if (typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Whether `status` (`getTransactionStatus`) and `transaction` (`getTxByHash`) prove the write is absent through at
 * least `throughBlock`. Accepts the legacy 400 `'error'` body and the 404 `not_found` body with `checkedThroughBlock >= throughBlock`.
 */
export function storageWriteAbsentThrough(
  status: unknown,
  transaction: unknown,
  throughBlock?: number,
): boolean {
  const unknown = decodeDemosUnknownTransactionStatus(status);
  if (unknown === null) return false;
  if (
    unknown.checkedThroughBlock !== null &&
    !(isNonNegativeBlockNumber(throughBlock) && unknown.checkedThroughBlock >= throughBlock)
  ) {
    return false;
  }
  const legacyNotFound = rpcEnvelope(transaction, 400, null) && transaction.response === "error";
  const searchedNotFound = isRecord(transaction) &&
    transaction.response === null &&
    rpcEnvelope(
      transaction,
      404,
      (extra: unknown) =>
        hasOwnMembers(extra, ["reason", "checkedThroughBlock"]) &&
        extra.reason === "not_found" &&
        isNonNegativeBlockNumber(extra.checkedThroughBlock) &&
        isNonNegativeBlockNumber(throughBlock) &&
        extra.checkedThroughBlock >= throughBlock,
    );
  return legacyNotFound || searchedNotFound;
}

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
 * Proves that the signed storage CREATE `{hash, nonce, create, closingBlock}` of `address` can never be executed. `create` is its
 * storage operation and `closingBlock` is the confirmed `{number, hash}` read and saved after the reservation was marked closed.
 * Resolves `{numberUsedBy, sameLogicalAddress}`: `numberUsedBy` is null while its account number is unused, else the hash of the
 * other transaction that used it, and `sameLogicalAddress` tells whether that one is a write for the same logical address. With
 * `hash` null, for signed bytes that are not known, only an unused number is proven, for every transaction that names a reference
 * block up to `closingBlock`; a used number is refused, because the transaction that used it may be the write itself. Rejects
 * with StorageWriteFateError (`code: FATE_UNPROVEN`), the missing part as its cause, whenever any part cannot be shown, and with a
 * read's own error or the abort's reason.
 */
export async function proveNeverExecuted({
  hash,
  nonce,
  create,
  closingBlock,
  address,
  pins,
  reads,
  signal,
}: StorageWriteFateInput): Promise<StorageWriteFateProof> {
  async function answered(message: string, data: Record<string, unknown>): Promise<unknown> {
    const reply = await reads.call(message, data, signal);
    signal.throwIfAborted();
    if (!rpcEnvelope(reply, 200, (extra: unknown) => extra === null || extra === "")) {
      throw unproven(`the node did not answer ${message}`);
    }
    return reply.response;
  }

  async function accountNumber(): Promise<number> {
    const number = storageWriteAccountNonce(await answered("getAddressNonce", { address }));
    if (number === null) throw unproven("the account number cannot be read");
    return number;
  }

  const ownReplies = async (): Promise<{ status: unknown; body: unknown }> => ({
    status: await reads.call("getTransactionStatus", { hash }, signal),
    body: await reads.call("getTxByHash", { hash }, signal),
  });

  // The node's record that this CREATE failed, whether its status says `failed` or `included`. Nothing was applied.
  async function recordedAsFailed({ status, body }: { status: unknown; body: unknown }): Promise<boolean> {
    const state = isRecord(status) && status.result === 200 && isRecord(status.response) ? status.response : null;
    const record = isRecord(body) && body.result === 200 && isRecord(body.response) ? body.response : null;
    const claimed = state !== null &&
      record !== null &&
      typeof state.state === "string" &&
      ["included", "failed"].includes(state.state) &&
      record.hash === hash &&
      record.status === BODY_FAILED &&
      isNonNegativeBlockNumber(record.blockNumber) &&
      (state.blockNumber === undefined || state.blockNumber === record.blockNumber);
    if (hash === null || !claimed || !reads.failedMatches(record)) return false;
    const blockNumber = record.blockNumber as number;
    return includedInBlock(await answered("getBlockByNumber", { blockNumber }), hash, blockNumber);
  }

  // Read last, after the number: the CREATE cannot be executed from there on, so what the node shows of it is final.
  async function assertOver(searchedThrough: number): Promise<void> {
    const own = await ownReplies();
    if (!storageWriteAbsentThrough(own.status, own.body, searchedThrough) && !(await recordedAsFailed(own))) {
      throw unproven("the node does not clearly show that the write was not executed");
    }
  }

  async function provenByOther(): Promise<StorageWriteFateProof> {
    if (hash === null) {
      throw unproven("the account number is used and the write has no known hash to tell it from the transaction that used it");
    }
    const found = await reads.transactionAt(nonce, signal);
    if (found?.status !== "found" || !HEX64.test(found.hash ?? "")) {
      throw unproven("the account history does not show which transaction used the number");
    }
    if (found.hash === hash) {
      throw unproven("the account history shows the write itself at its number");
    }
    const status = await answered("getTransactionStatus", { hash: found.hash });
    const body = await answered("getTxByHash", { hash: found.hash });
    if (!isRecord(status) || !isNonNegativeBlockNumber(status.blockNumber) || !isRecord(body)) {
      throw unproven("the other transaction is not shown to have used the number");
    }
    const content = await reads.provenContent?.(body, found.hash, status.blockNumber, signal);
    signal.throwIfAborted();
    if (!isRecord(content)) throw unproven("the content of the other transaction is not proven");
    if (
      !usedAccountNumber({ hash: found.hash, status, body: { ...body, content }, address, nonce, pins }) ||
      !includedInBlock(
        await answered("getBlockByNumber", { blockNumber: status.blockNumber }),
        found.hash,
        status.blockNumber,
      )
    ) {
      throw unproven("the other transaction is not shown to have used the number");
    }
    await assertOver(status.blockNumber);
    return {
      numberUsedBy: found.hash,
      sameLogicalAddress: writesSameLogicalAddress(content, create),
    };
  }

  async function readKnownBuild(connection: unknown): Promise<string> {
    const info = await answered("getNetworkInfo", {});
    if (!isRecord(info) || !isRecord(info.forks)) {
      throw unproven("the node does not report a reference block window");
    }
    const unexpected = hasUnexpectedReferenceBlockRoomFork(info.forks);
    if (unexpected !== null) {
      throw unproven(`the node reports an unknown reference block window fork (${unexpected})`);
    }
    if (Object.hasOwn(info.forks, REFERENCE_BLOCK_ROOM_FORK)) {
      if (!reportsReferenceBlockWindow(info.forks)) {
        throw unproven("the node does not report a valid referenceBlockRoom10 fork");
      }
      return REFERENCE_BLOCK_ROOM_FORK;
    }
    if (typeof reads.qualifiedBuild !== "function") {
      throw unproven("the node does not report a reference block window and no qualified build evidence was supplied");
    }
    let qualified: StorageWriteQualifiedBuild | null | undefined;
    try {
      qualified = await reads.qualifiedBuild(signal);
    } catch (cause) {
      signal.throwIfAborted();
      throw unproven("the qualified build evidence could not be read", cause);
    }
    signal.throwIfAborted();
    if (
      !isRecord(qualified) ||
      qualified.commit !== QUALIFIED_LEGACY_ROOM1_COMMIT ||
      qualified.connectionGeneration !== connection
    ) {
      throw unproven("the qualified build evidence does not match a known reference block window on this connection");
    }
    return QUALIFIED_LEGACY_ROOM1_COMMIT;
  }

  async function provenByWindow(before: number, connection: unknown): Promise<StorageWriteFateProof> {
    const buildAtStart = await readKnownBuild(connection);
    if (
      !isRecord(closingBlock) ||
      !isNonNegativeBlockNumber(closingBlock.number) ||
      typeof closingBlock.hash !== "string" ||
      !HEX64.test(closingBlock.hash) ||
      !Number.isSafeInteger(closingBlock.number + EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS)
    ) {
      throw unproven("the closing block of the write is not known");
    }
    const end = closingBlock.number + EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;
    const head = await answered("getLastBlockNumber", {});
    if (!isNonNegativeBlockNumber(head) || head < end) {
      throw unproven(`the write can be decided once block ${end} is confirmed; the chain is at ${String(head)}`);
    }
    const saved = await answered("getBlockByNumber", { blockNumber: closingBlock.number });
    if (
      !isRecord(saved) ||
      saved.number !== closingBlock.number ||
      saved.status !== "confirmed" ||
      saved.hash !== closingBlock.hash ||
      !isRecord(saved.content) ||
      !Array.isArray(saved.content.ordered_transactions)
    ) {
      throw unproven(`the saved closing block ${closingBlock.number} cannot be verified on this chain`);
    }
    const numbers = Array.from({ length: end - closingBlock.number }, (_, index) => closingBlock.number + 1 + index);
    const blocks = await Promise.all(
      numbers.map((blockNumber) => answered("getBlockByNumber", { blockNumber })),
    );
    const ordered: readonly unknown[][] = [
      saved.content.ordered_transactions,
      ...blocks.map((block, index) => {
        if (
          !isRecord(block) ||
          block.number !== numbers[index] ||
          block.status !== "confirmed" ||
          !isRecord(block.content) ||
          !Array.isArray(block.content.ordered_transactions)
        ) {
          throw unproven(`block ${numbers[index]} cannot be read`);
        }
        if (Object.hasOwn(block.content, "previousHash")) {
          const parent = index === 0 ? saved : blocks[index - 1];
          if (!isRecord(parent) || typeof parent.hash !== "string" || !HEX64.test(parent.hash) || block.content.previousHash !== parent.hash) {
            throw unproven(`block ${numbers[index]} does not follow its predecessor`);
          }
        }
        return block.content.ordered_transactions;
      }),
    ];
    // Without a hash there is no listing or reply of the write itself to read; the unused number, read last, decides alone.
    if (hash !== null) {
      if (ordered.some((transactions) => transactions.includes(hash))) {
        if (!(await recordedAsFailed(await ownReplies()))) {
          throw unproven("a block lists the write and the node shows no failed record of it");
        }
      } else {
        await assertOver(end);
      }
    }
    if ((await accountNumber()) !== before) {
      throw unproven("the account number changed during the proof");
    }
    // An unknown write and an unused number do not say how far the node has read, so its head is read again right after them.
    const headAfter = await answered("getLastBlockNumber", {});
    if (!isNonNegativeBlockNumber(headAfter) || headAfter < head) {
      throw unproven(`the node is behind block ${head}, which it reported before; its last answer is ${String(headAfter)}`);
    }
    const buildAtEnd = await readKnownBuild(connection);
    if (buildAtEnd !== buildAtStart) {
      throw unproven("the node build changed during the proof");
    }
    return { numberUsedBy: null, sameLogicalAddress: false };
  }

  signal.throwIfAborted();
  const connection = await reads.connection();
  const number = await accountNumber();
  const proof = number >= nonce ? await provenByOther() : await provenByWindow(number, connection);
  if ((await reads.connection()) !== connection) {
    throw unproven("the connection changed during the proof");
  }
  signal.throwIfAborted();
  return proof;
}
