import { createHash } from "node:crypto";
import net from "node:net";
import { Identities } from "@kynesyslabs/demosdk/abstraction";
import type { Demos } from "@kynesyslabs/demosdk/websdk";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { canonicalize, logicalToStorageProgramName, sha256Hex } from "../../src/canonical/index.js";
import { DemosAdapter, type DemosAnchorReceiptLookup } from "../../src/substrate/DemosAdapter.js";
import type { DemosWriteJournal } from "../../src/substrate/demosWriteJournal.js";
import { evaluateWriteReceipt } from "../../src/substrate/evidence/contract.js";
import type {
  BlockHeaderRef,
  EvidencePolicyLimits,
  EvidenceReceiptStage,
  ExpectedWrite,
  StatePoint,
  TrustedClockReading,
  ValidatorEvidence,
  WriteReceiptEvaluationInput,
} from "../../src/substrate/evidence/contract.js";

// The contract source sets no profile revision yet, so these tests supply an
// example revision the same way the contract tests do.
const EXAMPLE_REVISION = "example-revision";
const profile = vi.hoisted(() => ({ revision: "example-revision" as string | null }));
vi.mock("../../src/substrate/evidence/types.js", async (original) => ({
  ...await original<typeof import("../../src/substrate/evidence/types.js")>(),
  get PHASE1_PROFILE_REVISION() { return profile.revision; },
}));

type Today = "receipt" | "no receipt" | "refused";
type Next = "unknown" | "included" | "done" | "stored";

interface Difference {
  readonly name: string;
  readonly today: Today;
  readonly next: Next;
}

interface SavedError {
  readonly throwError: { readonly status?: number; readonly message: string };
}

type SavedReply = unknown | SavedError;

interface SavedAnswers {
  readonly name: string;
  readonly storageReads: Readonly<Record<string, SavedReply>>;
  readonly transactions: Readonly<Record<string, SavedReply>>;
  readonly blocks: Readonly<Record<number, SavedReply>>;
  readonly nodeCalls: Readonly<Record<string, SavedReply>>;
  readonly addressNonces?: Readonly<Record<string, SavedReply>>;
  readonly statePoint?: StatePoint;
  readonly validators?: ValidatorEvidence;
}

interface ForbiddenCounts {
  broadcast: number;
  confirm: number;
  sign: number;
  journalAcquire: number;
  journalPut: number;
  credentialRead: number;
  fetch: number;
  socketConnect: number;
  doPost: number;
  call: number;
  unlisted: number;
}

interface SavedNode {
  readonly adapter: DemosAdapter;
  readonly calls: ReadonlyMap<string, number>;
  readonly forbidden: Readonly<ForbiddenCounts>;
  readonly journal: DemosWriteJournal;
  readonly restore: () => void;
}

interface SpyableRawClient {
  rpc_url: string | null;
  _doPost: (url: unknown, request: unknown, headers?: unknown, opts?: unknown) => Promise<unknown>;
  call: (method: unknown, message?: unknown, data?: unknown, extra?: unknown) => Promise<unknown>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isSavedError = (value: unknown): value is SavedError =>
  isRecord(value) && "throwError" in value && isRecord(value.throwError);

const sha256Text = (text: string): string => createHash("sha256").update(text).digest("hex");

const SAVED_RPC_URL = "https://saved-node.invalid";
const CHAIN_ID = 7;
const GENESIS_HASH = sha256Text("example-genesis");
const LIST_HASH = sha256Text("example-validator-list");
const WRITER_HEX = "ab".repeat(32);
const WRITER = `0x${WRITER_HEX}`;
const WRITER_DID = `did:demos:agent:${WRITER_HEX}`;
const OTHER_WRITER = `0x${"cd".repeat(32)}`;
const LOGICAL = "dacs1:listing:example";
const PROGRAM = logicalToStorageProgramName(LOGICAL);
const NATIVE = `stor-${"1a".repeat(20)}`;
const DATA: Record<string, unknown> = { example: true };
const OTHER_DATA: Record<string, unknown> = { example: false };
const CONTENT_HASH = sha256Hex(canonicalize(DATA));
const TX_HASH = sha256Text("example-create-tx");
const OTHER_TX_HASH = sha256Text("example-update-tx");
const BLOCK_100_SEC = 1_760_000_000;
const BLOCK_100_MS = BLOCK_100_SEC * 1_000;
const CREDENTIAL_READ_NAMES = new Set([
  "getIdentities",
  "getStorageProof",
  "getStateProof",
  "getProof",
]);

class GuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GuardError";
  }
}

const LOOKUP: DemosAnchorReceiptLookup = {
  logicalAddress: LOGICAL,
  nativeAddress: NATIVE,
  contentHash: CONTENT_HASH,
  writer: WRITER_DID,
};

const EXPECTED_WRITE: ExpectedWrite = {
  contractVersion: "1",
  profileRevision: EXAMPLE_REVISION,
  chain: { genesisHash: GENESIS_HASH, chainId: CHAIN_ID },
  kind: "storage-write",
  operation: "create",
  writer: WRITER_DID,
  logicalAddress: LOGICAL,
  nativeAddress: NATIVE,
  expectedProgramName: PROGRAM,
  contentHash: CONTENT_HASH,
  nonce: 7,
  transactionHash: TX_HASH,
  expectedResultIndex: 0,
};

const POLICY_LIMITS: EvidencePolicyLimits = {
  maxPacketBytes: 1_048_576,
  maxHistoryBlocks: 256,
  maxRosterTransitions: 16,
  maxSelectedKeys: 64,
  freshness: { maxAgeMs: 300_000, maxFutureSkewMs: 5_000 },
};

const TRUSTED_CLOCK: TrustedClockReading = {
  evaluatedAtMs: BLOCK_100_MS + 60_000,
  clockUncertaintyMs: 1_000,
  floorHeight: 100,
  floorHash: sha256Text("block 100"),
};

const blockHash = (height: number): string => sha256Text(`block ${height}`);

const makeHeader = (height: number): BlockHeaderRef => ({
  height,
  hash: blockHash(height),
  parentHash: blockHash(height - 1),
  stateRoot: sha256Text(`state ${height}`),
  timestampMs: BLOCK_100_MS + (height - 100) * 10_000,
  validatorSetHash: LIST_HASH,
});

const makeStatePoint = (first: number, state: number, anchor: number): StatePoint => ({
  chain: { genesisHash: GENESIS_HASH, chainId: CHAIN_ID },
  stateBlock: makeHeader(state),
  anchorBlock: makeHeader(anchor),
  checkpoint: { height: first, hash: blockHash(first), validatorSetHash: LIST_HASH },
  history: Array.from({ length: anchor - first + 1 }, (_, i) => makeHeader(first + i)),
  finalityProofHash: sha256Text("example-finality-proof"),
});

const makeValidators = (): ValidatorEvidence => {
  const roster = {
    setHash: LIST_HASH,
    quorumWeight: 3,
    members: ["one", "two", "three", "four"].map((id) => ({
      id,
      publicKey: sha256Text(`${LIST_HASH} ${id}`),
      weight: 1,
    })),
  };
  return { pinnedRoster: roster, activeRoster: roster, transitions: [] };
};

const makeTx = (
  hash: string,
  operation: "CREATE_STORAGE_PROGRAM" | "WRITE_STORAGE",
  data: Record<string, unknown>,
  blockNumber: number,
  options: { status?: string; from?: string; nonce?: number } = {},
) => ({
  hash,
  status: options.status ?? "confirmed",
  blockNumber,
  content: {
    type: "storageProgram",
    from: options.from ?? WRITER,
    to: NATIVE,
    nonce: options.nonce ?? 7,
    data: ["storageProgram", {
      operation,
      storageAddress: NATIVE,
      ...(operation === "CREATE_STORAGE_PROGRAM" ? { programName: PROGRAM } : {}),
      encoding: "json",
      data,
    }],
  },
  signature: { data: "synthetic-signature", type: "ed25519" },
});

const makeBlock = (height: number, txHashes: string[], validationData: unknown) => ({
  number: height,
  hash: blockHash(height),
  status: "confirmed",
  content: {
    timestamp: BLOCK_100_SEC + (height - 100) * 10,
    ordered_transactions: txHashes,
  },
  validation_data: validationData,
});

const VALID_SIGNATURES = {
  signatures: {
    [`0x${"11".repeat(32)}`]: `0x${"aa".repeat(64)}`,
  },
};

const INVENTED_SIGNATURES = { signatures: ["validator-test-signature"] };
const EMPTY_SIGNATURES = { signatures: {} };

const GOOD_STORAGE_READ = {
  success: true,
  storageAddress: NATIVE,
  owner: WRITER,
  programName: PROGRAM,
  data: DATA,
  createdByTx: TX_HASH,
  lastModifiedByTx: TX_HASH,
  interactionTxs: [TX_HASH],
};

const SERVER_500: SavedError = { throwError: { status: 500, message: "Internal Server Error" } };

// The eleven comparison cases. Chains and replies are constructed locally
// because block-segment and validator-set RPC recordings are not available yet.
const CASES: readonly SavedAnswers[] = [
  {
    name: "good create, good proof",
    storageReads: { [NATIVE]: GOOD_STORAGE_READ },
    transactions: { [TX_HASH]: makeTx(TX_HASH, "CREATE_STORAGE_PROGRAM", DATA, 100) },
    blocks: { 100: makeBlock(100, [TX_HASH], VALID_SIGNATURES) },
    nodeCalls: { getTransactionStatus: { state: "included", blockNumber: 100 } },
    statePoint: makeStatePoint(99, 100, 101),
    validators: makeValidators(),
  },
  {
    name: "good create, validation_data with an invented signature",
    storageReads: { [NATIVE]: GOOD_STORAGE_READ },
    transactions: { [TX_HASH]: makeTx(TX_HASH, "CREATE_STORAGE_PROGRAM", DATA, 100) },
    blocks: { 100: makeBlock(100, [TX_HASH], INVENTED_SIGNATURES) },
    nodeCalls: { getTransactionStatus: { state: "included", blockNumber: 100 } },
    statePoint: makeStatePoint(99, 100, 101),
    validators: makeValidators(),
  },
  {
    name: "good create, empty signature list",
    storageReads: { [NATIVE]: GOOD_STORAGE_READ },
    transactions: { [TX_HASH]: makeTx(TX_HASH, "CREATE_STORAGE_PROGRAM", DATA, 100) },
    blocks: { 100: makeBlock(100, [TX_HASH], EMPTY_SIGNATURES) },
    nodeCalls: { getTransactionStatus: { state: "included", blockNumber: 100 } },
    statePoint: makeStatePoint(99, 100, 101),
    validators: makeValidators(),
  },
  {
    name: "good create, state read some blocks later",
    storageReads: { [NATIVE]: GOOD_STORAGE_READ },
    transactions: { [TX_HASH]: makeTx(TX_HASH, "CREATE_STORAGE_PROGRAM", DATA, 100) },
    blocks: { 100: makeBlock(100, [TX_HASH], VALID_SIGNATURES) },
    nodeCalls: { getTransactionStatus: { state: "included", blockNumber: 100 } },
    statePoint: makeStatePoint(99, 104, 105),
    validators: makeValidators(),
  },
  {
    name: "row failed, status included",
    storageReads: { [NATIVE]: GOOD_STORAGE_READ },
    transactions: { [TX_HASH]: makeTx(TX_HASH, "CREATE_STORAGE_PROGRAM", DATA, 100, { status: "failed" }) },
    blocks: { 100: makeBlock(100, [TX_HASH], VALID_SIGNATURES) },
    nodeCalls: { getTransactionStatus: { state: "included", blockNumber: 100 } },
    statePoint: makeStatePoint(99, 100, 101),
    validators: makeValidators(),
  },
  {
    name: "row missing",
    storageReads: { [NATIVE]: GOOD_STORAGE_READ },
    transactions: { [TX_HASH]: null },
    blocks: { 100: makeBlock(100, [TX_HASH], VALID_SIGNATURES) },
    nodeCalls: { getTransactionStatus: { state: "included", blockNumber: 100 } },
    statePoint: makeStatePoint(99, 100, 101),
    validators: makeValidators(),
  },
  {
    name: "stored record from another owner",
    storageReads: { [NATIVE]: { ...GOOD_STORAGE_READ, owner: OTHER_WRITER } },
    transactions: { [TX_HASH]: makeTx(TX_HASH, "CREATE_STORAGE_PROGRAM", DATA, 100, { from: OTHER_WRITER }) },
    blocks: { 100: makeBlock(100, [TX_HASH], VALID_SIGNATURES) },
    nodeCalls: { getTransactionStatus: { state: "included", blockNumber: 100 } },
    statePoint: makeStatePoint(99, 100, 101),
    validators: makeValidators(),
  },
  {
    name: "stored record with other content",
    storageReads: { [NATIVE]: { ...GOOD_STORAGE_READ, data: OTHER_DATA } },
    transactions: { [TX_HASH]: makeTx(TX_HASH, "CREATE_STORAGE_PROGRAM", DATA, 100) },
    blocks: { 100: makeBlock(100, [TX_HASH], VALID_SIGNATURES) },
    nodeCalls: { getTransactionStatus: { state: "included", blockNumber: 100 } },
    statePoint: makeStatePoint(99, 100, 101),
    validators: makeValidators(),
  },
  {
    name: "last changed by another write, with other content",
    storageReads: {
      [NATIVE]: {
        ...GOOD_STORAGE_READ,
        data: OTHER_DATA,
        lastModifiedByTx: OTHER_TX_HASH,
        interactionTxs: [TX_HASH, OTHER_TX_HASH],
      },
    },
    transactions: {
      [TX_HASH]: makeTx(TX_HASH, "CREATE_STORAGE_PROGRAM", DATA, 100),
      [OTHER_TX_HASH]: makeTx(OTHER_TX_HASH, "WRITE_STORAGE", OTHER_DATA, 102, { nonce: 8 }),
    },
    blocks: {
      100: makeBlock(100, [TX_HASH], VALID_SIGNATURES),
      102: makeBlock(102, [OTHER_TX_HASH], VALID_SIGNATURES),
    },
    nodeCalls: { getTransactionStatus: { state: "included", blockNumber: 100 } },
    statePoint: makeStatePoint(99, 102, 103),
    validators: makeValidators(),
  },
  {
    name: "record not found",
    storageReads: { [NATIVE]: { success: false, errorCode: "NOT_FOUND", error: "Storage program not found" } },
    transactions: {},
    blocks: {},
    nodeCalls: { getTransactionStatus: { state: "unknown" } },
  },
  {
    name: "node answers 500 to every read",
    storageReads: { [NATIVE]: SERVER_500 },
    transactions: { [TX_HASH]: SERVER_500 },
    blocks: { 100: SERVER_500 },
    nodeCalls: { getTransactionStatus: SERVER_500 },
  },
];

// Named differences permitted once full receipt verification exists.
const FINISH_ALLOWED_DIFFERENCES: readonly Difference[] = [
  { name: "good create, validation_data with an invented signature", today: "receipt", next: "unknown" },
  { name: "good create, empty signature list", today: "receipt", next: "unknown" },
  { name: "last changed by another write, with other content", today: "refused", next: "done" },
  { name: "record not found", today: "no receipt", next: "done" },
];

// At this stage only the receipt pre-check runs, so valid writes also stop at
// unknown with proof-unverified and no case reaches done or stored.
const START_ALLOWED_DIFFERENCES: readonly Difference[] = [
  { name: "good create, good proof", today: "receipt", next: "unknown" },
  { name: "good create, validation_data with an invented signature", today: "receipt", next: "unknown" },
  { name: "good create, empty signature list", today: "receipt", next: "unknown" },
  { name: "good create, state read some blocks later", today: "receipt", next: "unknown" },
];

function digestSaved(answers: SavedAnswers): string {
  return sha256Text(canonicalize(answers));
}

function isAllowedPair(diff: Difference, listed: readonly Difference[]): boolean {
  if ((diff.today === "no receipt" || diff.today === "refused") && diff.next === "stored") {
    return false;
  }
  if (diff.today === "receipt" && diff.next === "stored") return true;
  if ((diff.today === "no receipt" || diff.today === "refused") &&
      (diff.next === "unknown" || diff.next === "included")) {
    return true;
  }
  return listed.some((entry) =>
    entry.name === diff.name && entry.today === diff.today && entry.next === diff.next);
}

/** Every pair that is not in the closed list. An empty result means agreement. */
function unexpected(
  found: readonly Difference[],
  listed: readonly Difference[] = FINISH_ALLOWED_DIFFERENCES,
): readonly Difference[] {
  return found.filter((diff) => !isAllowedPair(diff, listed));
}

function missingListed(
  found: readonly Difference[],
  listed: readonly Difference[],
): readonly Difference[] {
  return listed.filter((entry) => !found.some((diff) =>
    diff.name === entry.name && diff.today === entry.today && diff.next === entry.next));
}

function formatDifference(diff: Difference): string {
  return `${diff.name}: today=${diff.today}, next=${diff.next}`;
}

function unwrapSaved(reply: SavedReply): unknown {
  if (isSavedError(reply)) {
    throw Object.assign(new Error(reply.throwError.message), {
      ...(reply.throwError.status === undefined ? {} : { status: reply.throwError.status }),
    });
  }
  return structuredClone(reply);
}

/** Serves saved answers only. Counts every call by name; an unlisted call is counted and refused. */
async function savedNode(answers: SavedAnswers): Promise<SavedNode> {
  const calls = new Map<string, number>();
  const forbidden: ForbiddenCounts = {
    broadcast: 0,
    confirm: 0,
    sign: 0,
    journalAcquire: 0,
    journalPut: 0,
    credentialRead: 0,
    fetch: 0,
    socketConnect: 0,
    doPost: 0,
    call: 0,
    unlisted: 0,
  };
  const count = (name: string): void => {
    calls.set(name, (calls.get(name) ?? 0) + 1);
  };
  const refuseForbidden = (field: keyof ForbiddenCounts, name: string): never => {
    count(name);
    forbidden[field] += 1;
    throw new GuardError(`forbidden call: ${name}`);
  };
  const refuseUnlisted = (name: string): never => {
    forbidden.unlisted += 1;
    throw new GuardError(`unlisted saved call: ${name}`);
  };

  const countedJournal: DemosWriteJournal & { put(): Promise<never> } = {
    async acquire() {
      return refuseForbidden("journalAcquire", "writeJournal.acquire");
    },
    async put() {
      return refuseForbidden("journalPut", "writeJournal.put");
    },
  };

  const adapter = new DemosAdapter({
    rpc: SAVED_RPC_URL,
    chainIdentity: GENESIS_HASH,
    writeJournal: countedJournal,
  });
  const spies: Array<{ mockRestore(): void }> = [
    vi.spyOn(adapter, "getChainIdentityDetails").mockResolvedValue({
      chainId: CHAIN_ID,
      genesisHash: GENESIS_HASH,
      genesisDataHash: null,
      source: "genesis-read",
    }),
  ];
  await adapter.initialize();
  Object.assign(adapter, { connected: true });
  const raw = adapter.raw as unknown as SpyableRawClient;
  const previousRpcUrl = raw.rpc_url;
  raw.rpc_url = SAVED_RPC_URL;

  spies.push(
    vi.spyOn(adapter.raw.storagePrograms, "read").mockImplementation(async (address: unknown) => {
      count("storagePrograms.read");
      if (typeof address !== "string" || !Object.hasOwn(answers.storageReads, address)) {
        return refuseUnlisted("storagePrograms.read");
      }
      return unwrapSaved(answers.storageReads[address]);
    }),
    vi.spyOn(adapter.raw, "getTxByHash").mockImplementation(async (txHash?: string) => {
      count("getTxByHash");
      if (typeof txHash !== "string" || !Object.hasOwn(answers.transactions, txHash)) {
        return refuseUnlisted("getTxByHash");
      }
      return unwrapSaved(answers.transactions[txHash]);
    }),
    vi.spyOn(adapter.raw, "getBlockByNumber").mockImplementation(async (blockNumber: number) => {
      count("getBlockByNumber");
      if (!Object.hasOwn(answers.blocks, blockNumber)) {
        return refuseUnlisted("getBlockByNumber");
      }
      return unwrapSaved(answers.blocks[blockNumber]);
    }),
    vi.spyOn(adapter.raw, "nodeCall").mockImplementation(async (message: unknown) => {
      const name = String(message);
      count(`nodeCall:${name}`);
      if (CREDENTIAL_READ_NAMES.has(name)) {
        return refuseForbidden("credentialRead", `nodeCall:${name}`);
      }
      if (!Object.hasOwn(answers.nodeCalls, name)) {
        return refuseUnlisted(`nodeCall:${name}`);
      }
      return unwrapSaved(answers.nodeCalls[name]);
    }),
    vi.spyOn(adapter.raw, "getAddressNonce").mockImplementation(async (address: string) => {
      count("getAddressNonce");
      if (!answers.addressNonces || !Object.hasOwn(answers.addressNonces, address)) {
        return refuseUnlisted("getAddressNonce");
      }
      return unwrapSaved(answers.addressNonces[address]) as number;
    }),
    vi.spyOn(adapter.raw.tx, "broadcast").mockImplementation(async () =>
      refuseForbidden("broadcast", "tx.broadcast")),
    vi.spyOn(adapter.raw.tx, "confirm").mockImplementation(async () =>
      refuseForbidden("confirm", "tx.confirm")),
    vi.spyOn(adapter.raw.storagePrograms, "sign").mockImplementation(async () =>
      refuseForbidden("sign", "storagePrograms.sign")),
    vi.spyOn(raw, "_doPost").mockImplementation(async (_url: unknown, request: unknown) => {
      const method = isRecord(request) && typeof request.method === "string" ? request.method : "unknown";
      const firstParam = isRecord(request) && Array.isArray(request.params) && isRecord(request.params[0])
        ? request.params[0]
        : undefined;
      const sub = firstParam && typeof firstParam.message === "string" && firstParam.message.length > 0
        ? firstParam.message
        : firstParam && typeof firstParam.method === "string" && firstParam.method.length > 0
          ? firstParam.method
          : undefined;
      if (sub !== undefined && CREDENTIAL_READ_NAMES.has(sub)) {
        forbidden.credentialRead += 1;
      }
      return refuseForbidden("doPost", sub ? `_doPost:${method}:${sub}` : `_doPost:${method}`);
    }),
    vi.spyOn(raw, "call").mockImplementation(async (method: unknown, message: unknown, _data?: unknown, extra?: unknown) => {
      const label = method === "nodeCall" && typeof message === "string" && message.length > 0
        ? `call:${method}:${message}`
        : typeof extra === "string" && extra.length > 0
          ? `call:${String(method)}:${extra}`
          : `call:${String(method)}`;
      if (typeof message === "string" && CREDENTIAL_READ_NAMES.has(message)) {
        forbidden.credentialRead += 1;
      }
      return refuseForbidden("call", label);
    }),
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      refuseForbidden("fetch", "fetch")),
    vi.spyOn(net.Socket.prototype, "connect").mockImplementation(() =>
      refuseForbidden("socketConnect", "net.Socket.connect")),
  );

  return {
    adapter,
    calls,
    forbidden,
    journal: countedJournal,
    restore: () => {
      raw.rpc_url = previousRpcUrl;
      for (const spy of spies) spy.mockRestore();
    },
  };
}

function assertZeroForbidden(node: SavedNode, savedBefore: string, answers: SavedAnswers): void {
  const entries = Object.entries(node.forbidden) as [keyof ForbiddenCounts, number][];
  for (const [name, value] of entries) {
    if (value !== 0) throw new Error(`forbidden call count above zero: ${name}=${value}`);
  }
  if (digestSaved(answers) !== savedBefore) {
    throw new Error("forbidden change to saved answers");
  }
}

async function todayAnswer(node: SavedNode, lookup: DemosAnchorReceiptLookup): Promise<Today> {
  try {
    const receipt = await node.adapter.resolveDemosAnchorReceipt(lookup);
    return receipt === null ? "no receipt" : "receipt";
  } catch (error) {
    if (error instanceof GuardError) throw error;
    return "refused";
  }
}

function stageFromReplies(status: unknown, row: unknown): EvidenceReceiptStage {
  if (isRecord(row)) {
    if (row.status === "failed") return "failed";
    if (row.status === "confirmed") return "final";
  }
  if (isRecord(status) && status.state === "included") return "included";
  return "unknown";
}

function mapStartDecision(reason: string): Next {
  return reason === "receipt-not-final" ? "included" : "unknown";
}

async function nextAnswer(node: SavedNode, saved: SavedAnswers): Promise<Next> {
  let read: unknown;
  let row: unknown;
  let status: unknown;
  try {
    status = await node.adapter.raw.nodeCall("getTransactionStatus", { txHash: TX_HASH });
    read = await node.adapter.raw.storagePrograms.read(NATIVE);
    if (isRecord(read) && read.success === true) {
      row = await node.adapter.raw.getTxByHash(TX_HASH);
    }
  } catch (error) {
    if (error instanceof GuardError) throw error;
    const decision = evaluateWriteReceipt({
      expected: EXPECTED_WRITE,
      observed: {
        stage: "unknown",
        chain: EXPECTED_WRITE.chain,
        writer: WRITER_DID,
        logicalAddress: LOGICAL,
        nativeAddress: NATIVE,
        programName: PROGRAM,
        operation: "create",
        nonce: 7,
        transactionHash: TX_HASH,
        contentHash: CONTENT_HASH,
        visibility: "unknown",
      },
      limits: POLICY_LIMITS,
      clock: TRUSTED_CLOCK,
    });
    return decision.verdict === "unknown" ? mapStartDecision(decision.reason) : "unknown";
  }

  const readRecord = isRecord(read) && read.success === true ? read : undefined;
  const hasRead = readRecord !== undefined;
  const stage = hasRead ? stageFromReplies(status, row) : "unknown";
  const observedWriter = readRecord && typeof readRecord.owner === "string" ? readRecord.owner : WRITER_DID;
  const observedContentHash = readRecord && isRecord(readRecord.data)
    ? sha256Hex(canonicalize(readRecord.data))
    : CONTENT_HASH;
  const createdByTx = readRecord && typeof readRecord.createdByTx === "string" ? readRecord.createdByTx : undefined;
  const latestMutationTx = readRecord && typeof readRecord.lastModifiedByTx === "string"
    ? readRecord.lastModifiedByTx
    : undefined;
  const executionBlockHeight = isRecord(row) && typeof row.blockNumber === "number"
    ? row.blockNumber
    : isRecord(status) && typeof status.blockNumber === "number"
      ? status.blockNumber
      : undefined;

  const input: WriteReceiptEvaluationInput = {
    expected: EXPECTED_WRITE,
    observed: {
      stage,
      chain: EXPECTED_WRITE.chain,
      writer: observedWriter,
      logicalAddress: LOGICAL,
      nativeAddress: NATIVE,
      programName: readRecord && typeof readRecord.programName === "string" ? readRecord.programName : PROGRAM,
      operation: "create",
      nonce: 7,
      transactionHash: TX_HASH,
      contentHash: observedContentHash,
      ...(executionBlockHeight === undefined ? {} : { executionBlockHeight }),
      ...(hasRead ? { observedResultIndex: 0 } : {}),
      ...(createdByTx === undefined ? {} : { createdByTx }),
      ...(latestMutationTx === undefined ? {} : { latestMutationTx }),
      visibility: hasRead ? "public" : "unknown",
      ...(saved.statePoint === undefined ? {} : { point: saved.statePoint }),
      ...(saved.validators === undefined ? {} : { validators: saved.validators }),
    },
    limits: POLICY_LIMITS,
    clock: TRUSTED_CLOCK,
  };
  const decision = evaluateWriteReceipt(input);
  return decision.verdict === "unknown" ? mapStartDecision(decision.reason) : "unknown";
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("node evidence comparison", () => {
  beforeAll(async () => {
    await new DemosAdapter({
      rpc: "https://saved-node.invalid",
      chainIdentity: GENESIS_HASH,
    }).initialize();
  });

  it("both readers agree or differ only as listed", async () => {
    const sourceTypes = await vi.importActual<typeof import("../../src/substrate/evidence/types.js")>(
      "../../src/substrate/evidence/types.js",
    );
    expect(sourceTypes.PHASE1_PROFILE_REVISION).toBeNull();

    const found: Difference[] = [];
    for (const answers of CASES) {
      const before = digestSaved(answers);
      const node = await savedNode(answers);
      try {
        const today = await todayAnswer(node, LOOKUP);
        const next = await nextAnswer(node, answers);
        found.push({ name: answers.name, today, next });
        assertZeroForbidden(node, before, answers);
      } finally {
        node.restore();
      }
    }

    expect(CASES).toHaveLength(11);
    expect(found).toHaveLength(11);
    expect(found.map((entry) => entry.name)).toEqual(CASES.map((entry) => entry.name));
    const extra = unexpected(found, START_ALLOWED_DIFFERENCES);
    expect(extra.map(formatDifference)).toEqual([]);
    const gone = missingListed(found, START_ALLOWED_DIFFERENCES);
    expect(gone.map(formatDifference)).toEqual([]);
  });

  it("fails when only the new reader finds a receipt", async () => {
    const caseSeven = CASES[6]!;
    const node = await savedNode(caseSeven);
    try {
      const today = await todayAnswer(node, LOOKUP);
      expect(today).toBe("refused");
      const alwaysStored: Next = "stored";
      const found: Difference[] = [{ name: caseSeven.name, today, next: alwaysStored }];
      expect(unexpected(found, START_ALLOWED_DIFFERENCES)).toEqual([
        { name: caseSeven.name, today: "refused", next: "stored" },
      ]);
      expect(unexpected(found, FINISH_ALLOWED_DIFFERENCES)).toEqual([
        { name: caseSeven.name, today: "refused", next: "stored" },
      ]);
    } finally {
      node.restore();
    }
  });

  it("fails on a difference that is not listed", async () => {
    const caseOne = CASES[0]!;
    const node = await savedNode(caseOne);
    try {
      const today = await todayAnswer(node, LOOKUP);
      expect(today).toBe("receipt");
      const found: Difference[] = [{ name: caseOne.name, today, next: "unknown" }];
      expect(unexpected(found, FINISH_ALLOWED_DIFFERENCES)).toEqual([
        { name: caseOne.name, today: "receipt", next: "unknown" },
      ]);
    } finally {
      node.restore();
    }
  });

  it("sends, signs and records nothing while comparing", async () => {
    const ran: string[] = [];
    for (const answers of CASES) {
      const before = digestSaved(answers);
      const node = await savedNode(answers);
      try {
        await todayAnswer(node, LOOKUP);
        await nextAnswer(node, answers);
        expect(node.forbidden).toEqual({
          broadcast: 0,
          confirm: 0,
          sign: 0,
          journalAcquire: 0,
          journalPut: 0,
          credentialRead: 0,
          fetch: 0,
          socketConnect: 0,
          doPost: 0,
          call: 0,
          unlisted: 0,
        });
        expect(digestSaved(answers)).toBe(before);
        ran.push(answers.name);
      } finally {
        node.restore();
      }
    }
    expect(ran).toHaveLength(11);
    expect(ran).toEqual(CASES.map((entry) => entry.name));
  });

  it("counts a forbidden call when a reader makes one", async () => {
    const caseOne = CASES[0]!;
    const node = await savedNode(caseOne);
    try {
      await expect(node.adapter.raw.tx.broadcast()).rejects.toThrow("forbidden call: tx.broadcast");
      expect(node.calls.get("tx.broadcast")).toBe(1);
      expect(node.forbidden.broadcast).toBe(1);

      await expect(node.adapter.raw.tx.confirm()).rejects.toThrow("forbidden call: tx.confirm");
      expect(node.forbidden.confirm).toBe(1);

      await expect(node.adapter.raw.storagePrograms.sign()).rejects.toThrow("forbidden call: storagePrograms.sign");
      expect(node.forbidden.sign).toBe(1);

      await expect(node.journal.acquire({ chainIdentity: GENESIS_HASH, wallet: WRITER }))
        .rejects.toThrow("forbidden call: writeJournal.acquire");
      expect(node.forbidden.journalAcquire).toBe(1);

      const put = (node.journal as DemosWriteJournal & { put(): Promise<never> }).put;
      await expect(put()).rejects.toThrow("forbidden call: writeJournal.put");
      expect(node.forbidden.journalPut).toBe(1);

      await expect(node.adapter.raw.nodeCall("getIdentities", {}))
        .rejects.toThrow("forbidden call: nodeCall:getIdentities");
      expect(node.forbidden.credentialRead).toBe(1);

      await expect(node.adapter.raw.nodeCall("getStorageProof", {}))
        .rejects.toThrow("forbidden call: nodeCall:getStorageProof");
      expect(node.forbidden.credentialRead).toBe(2);

      const fullRaw = node.adapter.raw as unknown as Demos;
      const identityReply = await new Identities().getIdentities(
        fullRaw,
        "getIdentities",
        WRITER_HEX,
      );
      expect(identityReply).toMatchObject({ result: 500 });
      expect(node.calls.get("_doPost:gcr_routine:getIdentities")).toBe(1);
      expect(node.forbidden.doPost).toBe(1);
      expect(node.forbidden.credentialRead).toBe(3);

      await expect(fullRaw.getStorageProof([NATIVE]))
        .rejects.toThrow("forbidden call: _doPost:nodeCall:getStorageProof");
      expect(node.calls.get("_doPost:nodeCall:getStorageProof")).toBe(1);
      expect(node.forbidden.doPost).toBe(2);
      expect(node.forbidden.credentialRead).toBe(4);

      await expect(
        fullRaw.broadcast(
          { response: { data: { valid: true } } } as Parameters<Demos["broadcast"]>[0],
        ),
      ).rejects.toThrow("forbidden call: call:execute:broadcastTx");
      expect(node.calls.get("call:execute:broadcastTx")).toBe(1);
      expect(node.forbidden.call).toBe(1);

      await expect(globalThis.fetch("https://saved-node.invalid"))
        .rejects.toThrow("forbidden call: fetch");
      expect(node.forbidden.fetch).toBe(1);

      const socket = new net.Socket();
      try {
        expect(() => socket.connect(80, "127.0.0.1"))
          .toThrow("forbidden call: net.Socket.connect");
      } finally {
        socket.destroy();
      }
      expect(node.forbidden.socketConnect).toBe(1);

      const copy = structuredClone(caseOne);
      const before = digestSaved(copy);
      (copy.blocks[100] as { number: number }).number = 101;
      expect(digestSaved(copy)).not.toBe(before);
    } finally {
      node.restore();
    }
  });

  it("asks only for the answers that a case lists", async () => {
    const before = digestSaved(CASES[0]!);
    const node = await savedNode(CASES[0]!);
    try {
      await expect(node.adapter.raw.getBlockByNumber(999))
        .rejects.toThrow("unlisted saved call: getBlockByNumber");
      expect(node.calls.get("getBlockByNumber")).toBe(1);
      expect(node.forbidden.unlisted).toBe(1);
      expect(() => assertZeroForbidden(node, before, CASES[0]!))
        .toThrow("forbidden call count above zero: unlisted=1");
    } finally {
      node.restore();
    }
  });
});
