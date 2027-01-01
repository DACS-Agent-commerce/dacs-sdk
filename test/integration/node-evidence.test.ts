import { PHASE1_POLICY } from "../../src/ingress/v1/profile/policy.js";
import { execFileSync, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { rmSync } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Demos } from "@kynesyslabs/demosdk/websdk";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { IdentityBundle } from "../../src/artifacts/types.js";
import { canonicalize, logicalToStorageProgramName, sha256Hex } from "../../src/canonical/index.js";
import { readCredentials, type CredentialReadDeps } from "../../src/credentials/read.js";
import { inCodeDomainRecipe } from "../../src/credentials/recipes.js";
import type { CredentialRead, SavedPass } from "../../src/credentials/types.js";
import { rawPublicKey } from "../../src/crypto/ed25519Verify.js";
import type { DemosGcrDomainMetadata, DemosGcrResolution } from "../../src/identity/domainClaimVerification.js";
import { DAY_SEC, DEFAULT_CREDENTIAL_AGE_DAYS } from "../../src/ingress/v1/contract/compatibility.js";
import type { DemosAdapter, DemosAnchorReceiptLookup } from "../../src/substrate/DemosAdapter.js";
import { demosSignedTransactionProofHash } from "../../src/substrate/demosWriteEvidence.js";
import type { DemosWriteJournal, DemosWriteJournalRecord } from "../../src/substrate/demosWriteJournal.js";
import {
  EVIDENCE_CONTRACT_VERSION,
  EVIDENCE_HARD_LIMITS,
} from "../../src/substrate/evidence/contract.js";
import type {
  EvidencePacket,
  EvidencePolicyLimits,
  OrdinaryReadExpect,
  StateEvidenceEvaluationInput,
  TrustedClockReading,
  TrustedStart,
} from "../../src/substrate/evidence/contract.js";
import { nodeCanonicalJson } from "../../src/substrate/evidence/nodeJson.js";
import {
  expectedOwnWrite,
  whatWriteDid,
} from "../../src/substrate/evidence/receipt.js";
import type {
  SentWrite,
  WriteEvidence,
  WriteFacts,
  WriteStatement,
  WriteTerms,
} from "../../src/substrate/evidence/receipt.js";
import { stateFactsFromRaw, verifyStateEvidence } from "../../src/substrate/evidence/state.js";
import type { RawStateProofBundle } from "../../src/substrate/evidence/state.js";
import {
  FIXTURE_BLOCK_INTERVAL_SEC,
  FIXTURE_MAX_AGE_MS,
  FIXTURE_MAX_FUTURE_SKEW_MS,
  buildSignedChain,
  makeTree,
  makeValidators,
} from "../substrate/fixtures/evidence-state/builder.js";
import { nodeInclusionAnswer, nodeInclusionForms, nodeStorageAnswer } from "../helpers/node-transaction-answer.mjs";
import recorded from "../../packages/dacs-client/test/fixtures/sr2-public-creates.json" with { type: "json" };
import type { FixtureBlock, MutableChain } from "../substrate/fixtures/evidence-state/builder.js";

// The source sets no profile revision yet, so these tests supply an example
// revision the same way the state and receipt tests do.
const profile = vi.hoisted(() => ({ revision: "fixture-profile-v1" as string | null }));
vi.mock("../../src/substrate/evidence/types.js", async (original) => ({
  ...await original<typeof import("../../src/substrate/evidence/types.js")>(),
  get PHASE1_PROFILE_REVISION() { return profile.revision; },
}));

type Today = "receipt" | "no receipt" | "refused";
type Next = WriteStatement["did"];

interface Difference {
  readonly name: string;
  readonly today: Today;
  readonly next: Next;
  readonly why?: string;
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
  readonly finalResultFrom?: WriteFacts["finalResultFrom"];
  readonly raw: RawStateProofBundle;
  readonly trust: TrustedStart;
  readonly clock: TrustedClockReading;
  readonly inlineValue?: Record<string, unknown>;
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
  secondFetch: number;
}

interface SavedNode {
  readonly adapter: DemosAdapter;
  readonly calls: ReadonlyMap<string, number>;
  readonly forbidden: ForbiddenCounts;
  readonly journal: DemosWriteJournal;
  readonly restore: () => void;
}

interface SpyableRawClient {
  rpc_url: string | null;
  _doPost: (url: unknown, request: unknown, headers?: unknown, opts?: unknown) => Promise<unknown>;
  call: (method: unknown, message?: unknown, data?: unknown, extra?: unknown) => Promise<unknown>;
}

interface SavedWriteFiles {
  readonly blocks: readonly unknown[];
  readonly validatorLists: readonly unknown[];
  readonly entries: readonly unknown[];
  readonly asOfBlock: number;
  readonly status: unknown;
  readonly row: unknown;
  readonly write: SentWrite;
  readonly trust: TrustedStart;
  readonly clock: TrustedClockReading;
  readonly inlineValue: Record<string, unknown>;
}

interface RecheckResult {
  readonly statement: WriteStatement;
  readonly questionsAsked: number;
  readonly forbidden: ForbiddenCounts;
  readonly credentialEarlierSame: boolean;
  readonly credentialReusePassed: boolean;
  readonly credentialReusedCount: number;
  readonly secondFetchCount: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isSavedError = (value: unknown): value is SavedError =>
  isRecord(value) && "throwError" in value && isRecord(value.throwError);

const sha256Text = (text: string): string => createHash("sha256").update(text).digest("hex");
const sha256Bytes = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

const SAVED_RPC_URL = "https://saved-node.invalid";
const CHAIN_ID = 7;
const GENESIS_HASH = recorded.pins.chainIdentity;
const VALIDATORS = makeValidators(4);
const WRITER = recorded.owner;
const WRITER_HEX = WRITER.slice(2);
const WRITER_DID = `did:demos:agent:${WRITER_HEX}`;
const OTHER_WRITER = VALIDATORS[1]!.identity;

const LOGICAL = recorded.logical;
const PROGRAM = logicalToStorageProgramName(LOGICAL);
const NATIVE = recorded.valid.content.to;
const DATA: Record<string, unknown> = recorded.artifact;
const OTHER_DATA: Record<string, unknown> = { example: false };
const CONTENT_HASH = sha256Hex(canonicalize(DATA));
const TX_HASH = recorded.valid.hash;
const OLDER_TX_HASH = sha256Text("example-older-tx");
const OTHER_TX_HASH = sha256Text("example-update-tx");
const BLOCK_99_SEC = recorded.valid.content.timestamp / 1_000 - FIXTURE_BLOCK_INTERVAL_SEC;
const CREDENTIAL_LINK_AT = Date.UTC(2026, 10, 3, 12, 0, 0);
const DAY_MS = DAY_SEC * 1_000;
const CHECKER_DID = `did:demos:agent:${"cc".repeat(32)}`;
const CRED_TX = "11".repeat(32);

const CREDENTIAL_READ_NAMES = new Set([
  "getIdentities",
  "getStorageProof",
  "getStateProof",
  "getProof",
]);

const DEFAULT_CREDENTIAL_LIMITS = Object.freeze({
  domain: DEFAULT_CREDENTIAL_AGE_DAYS * DAY_SEC,
  lei: DEFAULT_CREDENTIAL_AGE_DAYS * DAY_SEC,
});

const POLICY_LIMITS: EvidencePolicyLimits = {
  maxPacketBytes: EVIDENCE_HARD_LIMITS.maxInputBytes,
  maxHistoryBlocks: EVIDENCE_HARD_LIMITS.maxHistoryBlocks,
  maxRosterTransitions: EVIDENCE_HARD_LIMITS.maxRosterTransitions,
  maxSelectedKeys: EVIDENCE_HARD_LIMITS.maxSelectedKeys,
  freshness: { maxAgeMs: FIXTURE_MAX_AGE_MS, maxFutureSkewMs: FIXTURE_MAX_FUTURE_SKEW_MS },
};

const CHILD_PHASE = process.env.NODE_EVIDENCE_CHILD_PHASE;
const CHILD_DIR = process.env.NODE_EVIDENCE_CHILD_DIR;
const CHILD_READY = process.env.NODE_EVIDENCE_CHILD_READY;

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

const OUR_CREATE_TX = { ...recorded.valid, status: "confirmed", blockNumber: 100 };
const INCLUDED = nodeInclusionAnswer(OUR_CREATE_TX);
const OLDER_CREATE_TX = makeTx(OLDER_TX_HASH, "CREATE_STORAGE_PROGRAM", OTHER_DATA, 99, { nonce: 6 });
const OTHER_UPDATE_TX = makeTx(OTHER_TX_HASH, "WRITE_STORAGE", OTHER_DATA, 102, { nonce: 8 });
const INVENTED_SIGNATURES = {
  signatures: Object.fromEntries(
    VALIDATORS.map((validator, index) => [
      validator.identity,
      `${(index + 1).toString(16).padStart(2, "0").repeat(63)}00`,
    ]),
  ),
};
const EMPTY_SIGNATURES = { signatures: {} };

const GOOD_STORAGE_READ: Record<string, unknown> = {
  ...nodeStorageAnswer(OUR_CREATE_TX),
  createdByTx: TX_HASH,
  lastModifiedByTx: TX_HASH,
  interactionTxs: [TX_HASH],
};

const SERVER_500: SavedError = { throwError: { status: 500, message: "Internal Server Error" } };

function makeExpectedWrite(): Readonly<SentWrite> {
  const entry: DemosWriteJournalRecord = {
    writeId: "write-1",
    generation: 1,
    kind: "immutable",
    operation: "create",
    stage: "broadcast-intent",
    logicalName: LOGICAL,
    programName: PROGRAM,
    owner: WRITER,
    nativeAddress: NATIVE,
    valueHash: CONTENT_HASH,
    metadataHash: sha256Hex(canonicalize(GOOD_STORAGE_READ.metadata)),
    nonce: OUR_CREATE_TX.content.nonce,
    txRef: TX_HASH,
    signedTransactionHash: demosSignedTransactionProofHash(OUR_CREATE_TX),
    updatedAt: (BLOCK_99_SEC + FIXTURE_BLOCK_INTERVAL_SEC) * 1_000,
  };
  const terms: WriteTerms = {
    chain: { genesisHash: GENESIS_HASH, chainId: CHAIN_ID },
    kind: "storage-write",
  };
  const write = expectedOwnWrite(entry, terms);
  if (write === null) throw new Error("failed to build expected write");
  return write;
}

function rpcBlockFromFixture(
  block: FixtureBlock,
  validationOverride?: unknown,
): Record<string, unknown> {
  const parsed = JSON.parse(block.contentBytes) as {
    timestamp: number;
    ordered_transactions: string[];
  };
  return {
    number: block.number,
    hash: block.hash,
    status: "confirmed",
    content: {
      timestamp: parsed.timestamp,
      ordered_transactions: parsed.ordered_transactions,
    },
    validation_data: validationOverride ?? { signatures: block.signatures ?? {} },
  };
}

function findBlock(chain: MutableChain, height: number): FixtureBlock {
  const block = chain.blocks.find((entry) => entry.number === height);
  if (!block) throw new Error(`missing block ${height}`);
  return block;
}

function buildGoodChain(options: {
  startHeight?: number;
  blockCount?: number;
  owner?: string;
  value?: Record<string, unknown>;
  createdByTx?: string;
  lastModifiedByTx?: string;
  absent?: boolean;
  txsFor?: (height: number) => string[];
  genesisHash?: string;
  tree?: ReturnType<typeof makeTree>;
} = {}): MutableChain {
  const owner = options.owner ?? WRITER;
  const tree = options.tree ?? makeTree(owner, [{
    label: "example",
    logicalAddress: LOGICAL,
    storageAddress: NATIVE,
    metadata: GOOD_STORAGE_READ.metadata,
    value: options.value ?? DATA,
    createdByTx: options.createdByTx ?? TX_HASH,
    lastModifiedByTx: options.lastModifiedByTx ?? TX_HASH,
  }]);
  return buildSignedChain({
    validators: VALIDATORS,
    owner,
    tree,
    startHeight: options.startHeight ?? 99,
    blockCount: options.blockCount ?? 3,
    startTimestampSec: BLOCK_99_SEC,
    genesisHash: options.genesisHash ?? GENESIS_HASH,
    chainId: CHAIN_ID,
    absence: options.absent ? { logicalAddress: LOGICAL, storageAddress: NATIVE } : undefined,
    transactionsFor: (_i, height) => options.txsFor ? options.txsFor(height) : height === 100 ? [TX_HASH] : [],
  });
}

function buildCases(): readonly SavedAnswers[] {
  const goodChain = buildGoodChain();
  const block100 = findBlock(goodChain, 100);
  const laterChain = buildGoodChain({ blockCount: 7 });
  const otherOwnerChain = buildGoodChain({ owner: OTHER_WRITER });
  const otherContentChain = buildGoodChain({ value: OTHER_DATA });
  const replacedChain = buildGoodChain({
    blockCount: 5,
    value: OTHER_DATA,
    createdByTx: TX_HASH,
    lastModifiedByTx: OTHER_TX_HASH,
    txsFor: (height) => height === 100 ? [TX_HASH] : height === 102 ? [OTHER_TX_HASH] : [],
  });
  const trulyAbsentChain = buildGoodChain({
    tree: makeTree(WRITER, [{ label: "other", value: DATA }]),
    absent: true,
  });
  const olderChain = buildGoodChain({
    startHeight: 98,
    blockCount: 4,
    value: OTHER_DATA,
    createdByTx: OLDER_TX_HASH,
    lastModifiedByTx: OLDER_TX_HASH,
    txsFor: (height) => height === 99 ? [OLDER_TX_HASH] : height === 100 ? [TX_HASH] : [],
  });

  const badSigRaw: RawStateProofBundle = {
    ...goodChain.raw,
    blocks: goodChain.raw.blocks.map((block) =>
      block.number === 100
        ? { ...block, signatures: INVENTED_SIGNATURES.signatures }
        : block),
  };
  const emptySigRaw: RawStateProofBundle = {
    ...goodChain.raw,
    blocks: goodChain.raw.blocks.map((block) =>
      block.number === 100
        ? { ...block, signatures: EMPTY_SIGNATURES.signatures }
        : block),
  };
  const emptyRaw: RawStateProofBundle = {
    blocks: [],
    validatorLists: [],
    entries: [],
    asOfBlock: 100,
  };

  return [
    {
      name: "good create, good proof",
      storageReads: { [NATIVE]: GOOD_STORAGE_READ },
      transactions: { [TX_HASH]: OUR_CREATE_TX },
      blocks: { 100: rpcBlockFromFixture(block100) },
      nodeCalls: { getTransactionStatus: INCLUDED },
      raw: goodChain.raw,
      trust: goodChain.trust,
      clock: goodChain.input.clock!,
      inlineValue: DATA,
    },
    {
      name: "good create, validation_data with an invented signature",
      storageReads: { [NATIVE]: GOOD_STORAGE_READ },
      transactions: { [TX_HASH]: OUR_CREATE_TX },
      blocks: { 100: rpcBlockFromFixture(block100, INVENTED_SIGNATURES) },
      nodeCalls: { getTransactionStatus: INCLUDED },
      raw: badSigRaw,
      trust: goodChain.trust,
      clock: goodChain.input.clock!,
      inlineValue: DATA,
    },
    {
      name: "good create, empty signature list",
      storageReads: { [NATIVE]: GOOD_STORAGE_READ },
      transactions: { [TX_HASH]: OUR_CREATE_TX },
      blocks: { 100: rpcBlockFromFixture(block100, EMPTY_SIGNATURES) },
      nodeCalls: { getTransactionStatus: INCLUDED },
      raw: emptySigRaw,
      trust: goodChain.trust,
      clock: goodChain.input.clock!,
      inlineValue: DATA,
    },
    {
      name: "good create, state read some blocks later",
      storageReads: { [NATIVE]: GOOD_STORAGE_READ },
      transactions: { [TX_HASH]: OUR_CREATE_TX },
      blocks: { 100: rpcBlockFromFixture(findBlock(laterChain, 100)) },
      nodeCalls: { getTransactionStatus: INCLUDED },
      raw: laterChain.raw,
      trust: laterChain.trust,
      clock: laterChain.input.clock!,
      inlineValue: DATA,
    },
    {
      name: "row failed, status included, record names this write",
      storageReads: { [NATIVE]: GOOD_STORAGE_READ },
      transactions: { [TX_HASH]: { ...OUR_CREATE_TX, status: "failed" } },
      blocks: { 100: rpcBlockFromFixture(block100) },
      nodeCalls: { getTransactionStatus: INCLUDED },
      raw: goodChain.raw,
      trust: goodChain.trust,
      clock: goodChain.input.clock!,
      inlineValue: DATA,
    },
    {
      name: "row missing",
      storageReads: { [NATIVE]: GOOD_STORAGE_READ },
      transactions: { [TX_HASH]: null },
      blocks: { 100: rpcBlockFromFixture(block100) },
      nodeCalls: { getTransactionStatus: INCLUDED },
      raw: goodChain.raw,
      trust: goodChain.trust,
      clock: goodChain.input.clock!,
      inlineValue: DATA,
    },
    {
      name: "stored record from another owner",
      storageReads: { [NATIVE]: { ...GOOD_STORAGE_READ, owner: OTHER_WRITER } },
      transactions: { [TX_HASH]: OUR_CREATE_TX },
      blocks: { 100: rpcBlockFromFixture(findBlock(otherOwnerChain, 100)) },
      nodeCalls: { getTransactionStatus: INCLUDED },
      raw: otherOwnerChain.raw,
      trust: otherOwnerChain.trust,
      clock: otherOwnerChain.input.clock!,
      inlineValue: DATA,
    },
    {
      name: "stored record with other content",
      storageReads: { [NATIVE]: { ...GOOD_STORAGE_READ, data: OTHER_DATA } },
      transactions: { [TX_HASH]: OUR_CREATE_TX },
      blocks: { 100: rpcBlockFromFixture(findBlock(otherContentChain, 100)) },
      nodeCalls: { getTransactionStatus: INCLUDED },
      raw: otherContentChain.raw,
      trust: otherContentChain.trust,
      clock: otherContentChain.input.clock!,
      inlineValue: OTHER_DATA,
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
        [TX_HASH]: OUR_CREATE_TX,
        [OTHER_TX_HASH]: OTHER_UPDATE_TX,
      },
      blocks: {
        100: rpcBlockFromFixture(findBlock(replacedChain, 100)),
        102: rpcBlockFromFixture(findBlock(replacedChain, 102)),
      },
      nodeCalls: { getTransactionStatus: INCLUDED },
      raw: replacedChain.raw,
      trust: replacedChain.trust,
      clock: replacedChain.input.clock!,
      inlineValue: OTHER_DATA,
    },
    {
      name: "record not found",
      storageReads: { [NATIVE]: { success: false, errorCode: "NOT_FOUND", error: "Storage program not found" } },
      transactions: { [TX_HASH]: OUR_CREATE_TX },
      blocks: { 100: rpcBlockFromFixture(findBlock(trulyAbsentChain, 100)) },
      nodeCalls: { getTransactionStatus: INCLUDED },
      raw: trulyAbsentChain.raw,
      trust: trulyAbsentChain.trust,
      clock: trulyAbsentChain.input.clock!,
    },
    {
      name: "node answers 500 to every read",
      storageReads: { [NATIVE]: SERVER_500 },
      transactions: { [TX_HASH]: SERVER_500 },
      blocks: { 100: SERVER_500 },
      nodeCalls: { getTransactionStatus: SERVER_500 },
      raw: emptyRaw,
      trust: goodChain.trust,
      clock: goodChain.input.clock!,
    },
    {
      name: "row failed, status included, record absent",
      storageReads: { [NATIVE]: { success: false, errorCode: "NOT_FOUND", error: "Storage program not found" } },
      transactions: { [TX_HASH]: { ...OUR_CREATE_TX, status: "failed" } },
      blocks: { 100: rpcBlockFromFixture(findBlock(trulyAbsentChain, 100)) },
      nodeCalls: { getTransactionStatus: INCLUDED },
      raw: trulyAbsentChain.raw,
      trust: trulyAbsentChain.trust,
      clock: trulyAbsentChain.input.clock!,
    },
    {
      name: "row failed, status included, older record unchanged",
      storageReads: {
        [NATIVE]: {
          ...GOOD_STORAGE_READ,
          data: OTHER_DATA,
          createdByTx: OLDER_TX_HASH,
          lastModifiedByTx: OLDER_TX_HASH,
          interactionTxs: [OLDER_TX_HASH],
        },
      },
      transactions: {
        [TX_HASH]: { ...OUR_CREATE_TX, status: "failed" },
        [OLDER_TX_HASH]: OLDER_CREATE_TX,
      },
      blocks: {
        99: rpcBlockFromFixture(findBlock(olderChain, 99)),
        100: rpcBlockFromFixture(findBlock(olderChain, 100)),
      },
      nodeCalls: { getTransactionStatus: INCLUDED, olderStatus: nodeInclusionAnswer(OLDER_CREATE_TX) },
      raw: olderChain.raw,
      trust: olderChain.trust,
      clock: olderChain.input.clock!,
      inlineValue: OTHER_DATA,
    },
    {
      name: "good create, final result rule active",
      storageReads: { [NATIVE]: GOOD_STORAGE_READ },
      transactions: { [TX_HASH]: OUR_CREATE_TX },
      blocks: { 100: rpcBlockFromFixture(block100) },
      nodeCalls: { getTransactionStatus: INCLUDED },
      finalResultFrom: 100,
      raw: goodChain.raw,
      trust: goodChain.trust,
      clock: goodChain.input.clock!,
      inlineValue: DATA,
    },
  ];
}

const CASES: readonly SavedAnswers[] = buildCases();

// Named differences permitted between the existing receipt reader and whatWriteDid.
const FINISH_ALLOWED_DIFFERENCES: readonly (Difference & { readonly why: string })[] = [
  {
    name: "good create, validation_data with an invented signature",
    today: "receipt",
    next: "unknown",
    why: "The existing receipt reader does not verify validator Ed25519 signatures; whatWriteDid rejects invented signatures as evidence-contradictory.",
  },
  {
    name: "good create, empty signature list",
    today: "receipt",
    next: "unknown",
    why: "The existing receipt reader accepts an empty signature map; whatWriteDid requires a quorum of verified validator signatures.",
  },
  {
    name: "row failed, status included, record names this write",
    today: "refused",
    next: "unknown",
    why: "Both decline to confirm the write; whatWriteDid reports unknown with evidence-contradictory because the failed row and record disagree.",
  },
  {
    name: "row missing",
    today: "refused",
    next: "included",
    why: "Both decline to confirm the write; whatWriteDid reports the transaction as included with outcome not-known because the transaction row is absent.",
  },
  {
    name: "stored record from another owner",
    today: "refused",
    next: "unknown",
    why: "Both decline to confirm the write; whatWriteDid reports unknown with address-invalid because the stored record names a different owner.",
  },
  {
    name: "stored record with other content",
    today: "refused",
    next: "unknown",
    why: "Both decline to confirm the write; whatWriteDid reports unknown with execution-mismatch because the stored content hash differs.",
  },
  {
    name: "last changed by another write, with other content",
    today: "refused",
    next: "done",
    why: "The existing receipt reader refuses when a later write changed the record; whatWriteDid reports the confirmed write as done without verifying it as the current record.",
  },
  {
    name: "record not found",
    today: "no receipt",
    next: "done",
    why: "The existing receipt reader returns no receipt when the record is absent; whatWriteDid reports the confirmed write as done without verifying a current record.",
  },
  {
    name: "node answers 500 to every read",
    today: "refused",
    next: "unknown",
    why: "Both decline to confirm the write; whatWriteDid reports unknown with evidence-unavailable when reads fail.",
  },
  {
    name: "row failed, status included, record absent",
    today: "no receipt",
    next: "included",
    why: "Both decline to confirm the write; whatWriteDid reports included with ran failed and reason execution-failed.",
  },
  {
    name: "row failed, status included, older record unchanged",
    today: "refused",
    next: "included",
    why: "Both decline to confirm the write; whatWriteDid reports included with ran failed and reason execution-failed.",
  },
  {
    name: "good create, final result rule active",
    today: "receipt",
    next: "included",
    why: "The existing receipt reader does not check the final-result activation rule; whatWriteDid keeps the write at included while that rule is active.",
  },
];

// A complete index with no matching owner is absent for the client.
// The seller declines to establish absence from the index.
const INSTALLED_TODAY: Record<"client" | "seller", Readonly<Record<string, Today>>> = {
  client: { "stored record from another owner": "no receipt" },
  seller: {
    "record not found": "refused",
    "row failed, status included, record absent": "refused",
  },
};

const EXPECTED_STATEMENTS: Readonly<Record<string, WriteStatement>> = {
  "good create, good proof": { did: "stored", block: 100 },
  "good create, validation_data with an invented signature": { did: "unknown", reason: "evidence-contradictory" },
  "good create, empty signature list": { did: "unknown", reason: "proof-unverified" },
  "good create, state read some blocks later": { did: "stored", block: 100 },
  "row failed, status included, record names this write": { did: "unknown", reason: "evidence-contradictory" },
  "row missing": { did: "included", ran: "not-known", block: 100, reason: "receipt-not-final" },
  "stored record from another owner": { did: "unknown", reason: "address-invalid" },
  "stored record with other content": { did: "unknown", reason: "execution-mismatch" },
  "last changed by another write, with other content": { did: "done", block: 100, reason: "receipt-not-final" },
  "record not found": { did: "done", block: 100, reason: "receipt-not-final" },
  "node answers 500 to every read": { did: "unknown", reason: "evidence-unavailable" },
  "row failed, status included, record absent": { did: "included", ran: "failed", block: 100, reason: "execution-failed" },
  "row failed, status included, older record unchanged": { did: "included", ran: "failed", block: 100, reason: "execution-failed" },
  "good create, final result rule active": { did: "included", ran: "not-known", block: 100, reason: "receipt-not-final" },
};

function digestSaved(answers: SavedAnswers): string {
  return sha256Text(canonicalize(answers));
}

function isAllowedPair(diff: Difference, listed: readonly Difference[]): boolean {
  if ((diff.today === "no receipt" || diff.today === "refused") && diff.next === "stored") {
    return false;
  }
  if (diff.today === "receipt" && diff.next === "stored") return true;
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

function stateInputFromRaw(
  raw: RawStateProofBundle,
  trust: TrustedStart,
  clock: TrustedClockReading,
  inlineValue?: Record<string, unknown>,
  expectedOwner: string = WRITER,
): StateEvidenceEvaluationInput {
  const byteLength = Buffer.byteLength(JSON.stringify(raw), "utf8");
  const facts = stateFactsFromRaw(raw, trust.signing);
  const isPresent = "value" in facts && facts.value.status === "present";
  const expect: OrdinaryReadExpect = {
    contractVersion: EVIDENCE_CONTRACT_VERSION,
    profileRevision: profile.revision ?? "",
    chain: trust.chain,
    purpose: "verify stored create",
    mode: "ordinary-read",
    kind: "storage-write",
    logicalAddress: LOGICAL,
    nativeAddress: NATIVE,
    expectedOwner,
    expectedProgramName: PROGRAM,
    selectedKeys: [NATIVE],
    requireInlineValue: isPresent,
    requirePublicVisibility: isPresent,
  };
  let packet: EvidencePacket;
  if (!("point" in facts)) {
    packet = {
      contractVersion: EVIDENCE_CONTRACT_VERSION,
      profileRevision: profile.revision ?? "",
      mode: "ordinary-read",
      receivedAtMs: clock.evaluatedAtMs,
      byteLength,
      value: { status: "unavailable", visibility: "unknown", detail: "missing" },
    };
  } else if (facts.value.status === "present") {
    const encoded = new TextEncoder().encode(nodeCanonicalJson(inlineValue ?? DATA));
    packet = {
      contractVersion: EVIDENCE_CONTRACT_VERSION,
      profileRevision: profile.revision ?? "",
      mode: "ordinary-read",
      receivedAtMs: clock.evaluatedAtMs,
      byteLength,
      point: { chain: trust.chain, ...facts.point },
      validators: facts.validators,
      value: {
        status: "present",
        cells: facts.value.cells.map((cell) => ({
          ...cell,
          valueBytes: encoded,
          visibility: "public" as const,
        })),
      },
    };
  } else {
    packet = {
      contractVersion: EVIDENCE_CONTRACT_VERSION,
      profileRevision: profile.revision ?? "",
      mode: "ordinary-read",
      receivedAtMs: clock.evaluatedAtMs,
      byteLength,
      point: { chain: trust.chain, ...facts.point },
      validators: facts.validators,
      value: {
        status: "absent",
        proofs: facts.value.proofs.map((proof) => ({
          ...proof,
          logicalAddress: LOGICAL,
        })),
      },
    };
  }
  return { expect, packet, limits: POLICY_LIMITS, clock };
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
    secondFetch: 0,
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

  const { DemosAdapter } = await import("../../src/substrate/DemosAdapter.js");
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

function zeroForbidden(): ForbiddenCounts {
  return {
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
    secondFetch: 0,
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

async function nextStatement(node: SavedNode, saved: SavedAnswers, writeOverride?: SentWrite): Promise<WriteStatement> {
  let status: unknown;
  let row: unknown;
  try {
    status = await node.adapter.raw.nodeCall("getTransactionStatus", { txHash: TX_HASH });
  } catch (error) {
    if (error instanceof GuardError) throw error;
    status = undefined;
  }
  try {
    row = await node.adapter.raw.getTxByHash(TX_HASH);
  } catch (error) {
    if (error instanceof GuardError) throw error;
    row = undefined;
  }
  const write = writeOverride ?? makeExpectedWrite();
  const facts: WriteFacts = { status, row, finalResultFrom: saved.finalResultFrom ?? "not-active" };
  const input = stateInputFromRaw(saved.raw, saved.trust, saved.clock, saved.inlineValue);
  const evidence: WriteEvidence = { input, raw: saved.raw, trust: saved.trust };
  return whatWriteDid(write, facts, evidence);
}

async function nextAnswer(node: SavedNode, saved: SavedAnswers): Promise<Next> {
  return (await nextStatement(node, saved)).did;
}

async function writeReplyFiles(
  dir: string,
  files: Readonly<Record<string, unknown>>,
): Promise<Readonly<Record<string, string>>> {
  const hashes: Record<string, string> = {};
  for (const [name, value] of Object.entries(files)) {
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    await writeFile(join(dir, name), bytes);
    hashes[name] = sha256Bytes(bytes);
  }
  return hashes;
}

async function readJsonFile<T>(dir: string, name: string): Promise<T> {
  const bytes = await readFile(join(dir, name));
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
}

async function assertFileHashes(
  dir: string,
  expectedHashes: Readonly<Record<string, string>>,
): Promise<void> {
  for (const [name, expected] of Object.entries(expectedHashes)) {
    const bytes = await readFile(join(dir, name));
    expect(sha256Bytes(bytes), `saved file changed: ${name}`).toBe(expected);
  }
}

async function installedAnswers() {
  const dir = await mkdtemp(join(tmpdir(), "dacs-installed-readers-"));
  const app = join(dir, "consumer");
  try {
    // Resolve the remaining dependencies from the existing offline installation.
    await symlink(join(process.cwd(), "node_modules"), join(dir, "node_modules"), "dir");
    const archives = JSON.parse(execFileSync("npm", [
      "pack", "--offline", "--ignore-scripts", "--json", "--pack-destination", dir,
      "--include-workspace-root", "--workspace", "packages/dacs-client", "--workspace", "packages/dacs-seller",
    ], { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 })) as { name: string; filename: string }[];
    for (const { name, filename } of archives) {
      const target = join(app, "node_modules", name);
      await mkdir(target, { recursive: true });
      execFileSync("tar", ["-xzf", join(dir, filename), "-C", target, "--strip-components=1"]);
    }
    await copyFile("test/integration/installed-evidence.mjs", join(app, "read.mjs"));
    const input = JSON.stringify({
      pins: recorded.pins, logical: LOGICAL, writer: WRITER_DID, address: NATIVE, hash: TX_HASH, olderHash: OLDER_TX_HASH, program: PROGRAM,
      cases: CASES.map(({ name, storageReads, transactions, blocks, nodeCalls }) =>
        ({ name, storageReads, transactions, blocks, nodeCalls })),
    });
    return JSON.parse(execFileSync(process.execPath, ["read.mjs"], {
      cwd: app, input, encoding: "utf8",
    })) as Record<"client" | "seller", Pick<Difference, "name" | "today">[]>;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeCredentialFixture() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const ownerHex = Buffer.from(rawPublicKey(publicKey)).toString("hex");
  const ownerDid = `did:demos:agent:${ownerHex}`;
  const metadata: DemosGcrDomainMetadata = {
    context: "web2.domain",
    hostname: "example.com",
    account: ownerHex,
    proofUrl: "https://example.com/.well-known/demos-cci.txt",
    sourceTransaction: { txHash: CRED_TX, blockNumber: 120 },
    recordedAt: CREDENTIAL_LINK_AT,
  };
  const makeBundle = (sessionNonce: string): IdentityBundle => ({
    bundleVersion: "1",
    presentedBy: ownerDid,
    presentedAt: CREDENTIAL_LINK_AT + DAY_MS,
    sessionNonce,
    claims: [
      { ref: ownerDid },
      { ref: "domain:example.com", metadata: { demosGcrDomain: metadata } },
    ],
    presentation: {
      kind: "siwd",
      message: "presentation",
      signature: "sig",
      address: ownerDid,
    },
  });
  const message = Buffer.from(`dacs-domain:v1:example.com:${ownerHex}`, "utf8");
  const proofPayload = `demos:dw2p:ed25519:${Buffer.from(nodeSign(null, message, privateKey)).toString("hex")}`;
  const resolution: DemosGcrResolution = {
    status: "authenticated",
    record: metadata,
    sourceAuthentication: {
      inclusionProofCoversTransaction: true,
      blockFinalized: true,
    },
    writerAuthorization: {
      writer: ownerHex,
      authorizedAccount: ownerHex,
    },
    validationProfile: {
      profile: "demos-web2-domain-v1",
      proofPayload,
    },
  };
  return { ownerHex, bundle1: makeBundle("nonce-1"), bundle2: makeBundle("nonce-2"), resolution };
}

function makeForbiddenCredentialDeps(onSecondFetch: () => never): CredentialReadDeps {
  return {
    listedLinks: async () => onSecondFetch(),
    provenLink: async () => onSecondFetch(),
    savedPass: () => null,
    domainRecipe: inCodeDomainRecipe(null),
  };
}

async function waitForFile(path: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await readFile(path, "utf8");
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (Date.now() >= deadline) throw new Error(`timed out waiting for ${path}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}

async function loadWriteFiles(dir: string): Promise<SavedWriteFiles> {
  const [blocks, validatorLists, entries, meta, status, row, write, trust, clock, inlineValue] =
    await Promise.all([
      readJsonFile<unknown[]>(dir, "blocks.json"),
      readJsonFile<unknown[]>(dir, "validator-lists.json"),
      readJsonFile<unknown[]>(dir, "entries.json"),
      readJsonFile<{ asOfBlock: number }>(dir, "meta.json"),
      readJsonFile<unknown>(dir, "status.json"),
      readJsonFile<unknown>(dir, "row.json"),
      readJsonFile<SentWrite>(dir, "write.json"),
      readJsonFile<TrustedStart>(dir, "trust.json"),
      readJsonFile<TrustedClockReading>(dir, "clock.json"),
      readJsonFile<Record<string, unknown>>(dir, "inline-value.json"),
    ]);
  return {
    blocks,
    validatorLists,
    entries,
    asOfBlock: meta.asOfBlock,
    status,
    row,
    write,
    trust,
    clock,
    inlineValue,
  };
}

if (CHILD_PHASE === "save" || CHILD_PHASE === "recheck") {
  describe("node evidence restart child", () => {
    it("runs restart child phase", async () => {
      if (!CHILD_DIR) throw new Error("missing CHILD_DIR");
      if (CHILD_PHASE === "save") {
        if (!CHILD_READY) throw new Error("missing CHILD_READY");
        const caseOne = CASES[0]!;
        const write = makeExpectedWrite();
        const status = caseOne.nodeCalls.getTransactionStatus;
        const row = caseOne.transactions[TX_HASH];
        const hashes = await writeReplyFiles(CHILD_DIR, {
          "blocks.json": caseOne.raw.blocks,
          "validator-lists.json": caseOne.raw.validatorLists,
          "entries.json": caseOne.raw.entries,
          "meta.json": { asOfBlock: caseOne.raw.asOfBlock },
          "status.json": status,
          "row.json": row,
          "write.json": write,
          "trust.json": caseOne.trust,
          "clock.json": caseOne.clock,
          "inline-value.json": caseOne.inlineValue ?? DATA,
        });
        const input = stateInputFromRaw(caseOne.raw, caseOne.trust, caseOne.clock, caseOne.inlineValue);
        const statement = await whatWriteDid(
          write,
          { status, row, finalResultFrom: "not-active" },
          { input, raw: caseOne.raw, trust: caseOne.trust },
        );

        const cred = makeCredentialFixture();
        let credFetches = 0;
        const credAnswer = await readCredentials(
          {
            jobId: "job-restart",
            checkedBy: CHECKER_DID,
            bundle: cred.bundle1,
            signedBy: cred.ownerHex,
            requiredDomainMethod: null,
            limits: DEFAULT_CREDENTIAL_LIMITS,
            earlier: null,
            evaluatedAt: CREDENTIAL_LINK_AT + 10 * DAY_MS,
            acceptInCode: true,
          },
          {
            listedLinks: async () => {
              credFetches += 1;
              return { result: 200, response: { web2: {} } };
            },
            provenLink: async () => {
              credFetches += 1;
              return cred.resolution;
            },
            savedPass: () => null,
            domainRecipe: inCodeDomainRecipe(null),
          },
        );
        expect(credFetches).toBe(1);
        expect(credAnswer.keep).toHaveLength(1);

        const extraHashes = await writeReplyFiles(CHILD_DIR, {
          "statement.json": statement,
          "cred-read.json": credAnswer.read,
          "cred-pass.json": credAnswer.keep[0]!,
          "cred-bundle-1.json": cred.bundle1,
          "cred-bundle-2.json": cred.bundle2,
          "cred-owner.json": { ownerHex: cred.ownerHex },
        });
        await writeFile(
          join(CHILD_DIR, "hashes.json"),
          JSON.stringify({ ...hashes, ...extraHashes }),
        );
        await writeFile(CHILD_READY, "ready");
        // Wait for the parent process to stop this process after saving.
        await new Promise<void>((resolve) => setTimeout(resolve, 15_000));
        return;
      }

      const hashes = await readJsonFile<Record<string, string>>(CHILD_DIR, "hashes.json");
      await assertFileHashes(CHILD_DIR, hashes);
      const saved = await loadWriteFiles(CHILD_DIR);
      const forbidden = zeroForbidden();
      let questionsAsked = 0;

      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
        questionsAsked += 1;
        forbidden.fetch += 1;
        throw new GuardError("forbidden call: fetch");
      });
      const socketSpy = vi.spyOn(net.Socket.prototype, "connect").mockImplementation(() => {
        questionsAsked += 1;
        forbidden.socketConnect += 1;
        throw new GuardError("forbidden call: net.Socket.connect");
      });
      try {
        const raw: RawStateProofBundle = {
          blocks: saved.blocks,
          validatorLists: saved.validatorLists,
          entries: saved.entries,
          asOfBlock: saved.asOfBlock,
        };
        const input = stateInputFromRaw(
          raw,
          saved.trust,
          saved.clock,
          saved.inlineValue,
          saved.write.writer,
        );
        const statement = await whatWriteDid(
          saved.write,
          { status: saved.status, row: saved.row, finalResultFrom: "not-active" },
          { input, raw, trust: saved.trust },
        );

        const savedCredRead = await readJsonFile<CredentialRead>(CHILD_DIR, "cred-read.json");
        const savedPass = await readJsonFile<SavedPass>(CHILD_DIR, "cred-pass.json");
        const bundle1 = await readJsonFile<IdentityBundle>(CHILD_DIR, "cred-bundle-1.json");
        const bundle2 = await readJsonFile<IdentityBundle>(CHILD_DIR, "cred-bundle-2.json");
        const { ownerHex } = await readJsonFile<{ ownerHex: string }>(CHILD_DIR, "cred-owner.json");

        const refuseSecondFetch = (): never => {
          questionsAsked += 1;
          forbidden.secondFetch += 1;
          throw new GuardError("forbidden call: secondFetch");
        };
        const earlierAnswer = await readCredentials(
          {
            jobId: "job-restart",
            checkedBy: CHECKER_DID,
            bundle: bundle1,
            signedBy: ownerHex,
            requiredDomainMethod: null,
            limits: DEFAULT_CREDENTIAL_LIMITS,
            earlier: savedCredRead,
            evaluatedAt: CREDENTIAL_LINK_AT + 10 * DAY_MS + 1_000,
            acceptInCode: true,
          },
          makeForbiddenCredentialDeps(refuseSecondFetch),
        );
        const reuseAnswer = await readCredentials(
          {
            jobId: "job-restart-2",
            checkedBy: CHECKER_DID,
            bundle: bundle2,
            signedBy: ownerHex,
            requiredDomainMethod: null,
            limits: DEFAULT_CREDENTIAL_LIMITS,
            earlier: null,
            evaluatedAt: CREDENTIAL_LINK_AT + 11 * DAY_MS,
            acceptInCode: true,
          },
          {
            ...makeForbiddenCredentialDeps(refuseSecondFetch),
            savedPass: (key) =>
              key.checkedBy === savedPass.checkedBy &&
              key.claim === savedPass.claim &&
              key.method === savedPass.method
                ? savedPass
                : null,
          },
        );
        await assertFileHashes(CHILD_DIR, hashes);

        const result: RecheckResult = {
          statement,
          questionsAsked,
          forbidden,
          credentialEarlierSame:
            JSON.stringify(earlierAnswer.read.credentials) === JSON.stringify(savedCredRead.credentials),
          credentialReusePassed: reuseAnswer.read.credentials.some(
            (entry) => entry.standing === "checked" && entry.decision === "pass" &&
              entry.readFor === savedCredRead.jobId && entry.fetchedAt === savedPass.fetchedAt,
          ),
          credentialReusedCount: reuseAnswer.reused.length,
          secondFetchCount: forbidden.secondFetch,
        };
        await writeFile(join(CHILD_DIR, "recheck-result.json"), JSON.stringify(result));
      } finally {
        fetchSpy.mockRestore();
        socketSpy.mockRestore();
      }
    }, 30_000);
  });
} else {
  const { DemosAdapter } = await import("../../src/substrate/DemosAdapter.js");
  const { Identities } = await import("@kynesyslabs/demosdk/abstraction");

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("node evidence comparison", () => {
    beforeAll(async () => {
      await new DemosAdapter({
        rpc: SAVED_RPC_URL,
        chainIdentity: GENESIS_HASH,
      }).initialize();
    });

    it("both readers agree or differ only as listed", async () => {
      const sourceTypes = await vi.importActual<typeof import("../../src/substrate/evidence/types.js")>(
        "../../src/substrate/evidence/types.js",
      );
      expect(sourceTypes.PHASE1_PROFILE_REVISION).toBe(PHASE1_POLICY.active.revision);

      const found: Difference[] = [];
      const statements = new Map<string, WriteStatement>();
      for (const answers of CASES) {
        const before = digestSaved(answers);
        const node = await savedNode(answers);
        try {
          const today = await todayAnswer(node, LOOKUP);
          const statement = await nextStatement(node, answers);
          statements.set(answers.name, statement);
          found.push({ name: answers.name, today, next: statement.did });
          assertZeroForbidden(node, before, answers);
        } finally {
          node.restore();
        }
      }

      expect(CASES).toHaveLength(14);
      expect(found).toHaveLength(14);
      expect(found.map((entry) => entry.name)).toEqual(CASES.map((entry) => entry.name));
      expect(Object.keys(EXPECTED_STATEMENTS)).toEqual(CASES.map((entry) => entry.name));
      for (const answers of CASES) {
        expect(statements.get(answers.name), answers.name).toEqual(EXPECTED_STATEMENTS[answers.name]);
      }
      for (const entry of FINISH_ALLOWED_DIFFERENCES) {
        expect(entry.why.trim().length, entry.name).toBeGreaterThan(0);
      }
      const extra = unexpected(found, FINISH_ALLOWED_DIFFERENCES);
      expect(extra.map(formatDifference)).toEqual([]);
      const gone = missingListed(found, FINISH_ALLOWED_DIFFERENCES);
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
        expect(unexpected(found, FINISH_ALLOWED_DIFFERENCES)).toEqual([
          { name: caseSeven.name, today: "refused", next: "stored" },
        ]);
        const pairs: Difference[] = [...found, { name: caseSeven.name, today: "no receipt", next: alwaysStored }];
        expect(unexpected(pairs, pairs)).toEqual(pairs);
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
        const found: Difference[] = [
          { name: caseOne.name, today, next: "unknown" },
          { name: caseOne.name, today, next: "done" },
        ];
        expect(unexpected(found, FINISH_ALLOWED_DIFFERENCES)).toEqual([
          { name: caseOne.name, today: "receipt", next: "unknown" },
          { name: caseOne.name, today: "receipt", next: "done" },
        ]);
      } finally {
        node.restore();
      }
    });

    it("rejects a transaction row from another sender as evidence-contradictory", async () => {
      const base = CASES[0]!;
      const foreignRowAnswers: SavedAnswers = {
        ...base,
        transactions: { [TX_HASH]: makeTx(TX_HASH, "CREATE_STORAGE_PROGRAM", DATA, 100, { from: OTHER_WRITER }) },
      };
      const node = await savedNode(foreignRowAnswers);
      try {
        expect(await nextStatement(node, foreignRowAnswers)).toEqual({
          did: "unknown",
          reason: "evidence-contradictory",
        });
        const unsignedWrite = { ...makeExpectedWrite() } as { signedTransactionHash?: string } & SentWrite;
        delete unsignedWrite.signedTransactionHash;
        expect(await nextStatement(node, foreignRowAnswers, unsignedWrite)).toEqual({
          did: "unknown",
          reason: "evidence-contradictory",
        });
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
          expect(node.forbidden).toEqual(zeroForbidden());
          expect(digestSaved(answers)).toBe(before);
          ran.push(answers.name);
        } finally {
          node.restore();
        }
      }
      expect(ran).toHaveLength(14);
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

        const deps = makeForbiddenCredentialDeps(() => {
          node.forbidden.secondFetch += 1;
          throw new GuardError("forbidden call: secondFetch");
        });
        await expect(deps.provenLink({ txHash: CRED_TX, blockNumber: 120 }))
          .rejects.toThrow("forbidden call: secondFetch");
        expect(node.forbidden.secondFetch).toBe(1);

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

    it("installed readers differ only as listed", async () => {
      const installed = await installedAnswers();
      const next = new Map<string, Next>();
      for (const answers of CASES) {
        const before = digestSaved(answers);
        const node = await savedNode(answers);
        try {
          next.set(answers.name, await nextAnswer(node, answers));
          assertZeroForbidden(node, before, answers);
        } finally {
          node.restore();
        }
      }
      for (const side of ["client", "seller"] as const) {
        const found = installed[side].map(({ name, today }) => ({ name, today, next: next.get(name)! }));
        expect(found.map(row => row.name), side).toEqual(CASES.map(row => row.name));
        const listed = FINISH_ALLOWED_DIFFERENCES.map(row => ({
          ...row, today: INSTALLED_TODAY[side][row.name] ?? row.today,
        }));
        expect(unexpected(found, listed).map(formatDifference), side).toEqual([]);
        expect(missingListed(found, listed).map(formatDifference), side).toEqual([]);
      }
    }, 30_000);

    it("checks saved answers again with another trusted block", async () => {
      const firstDir = await mkdtemp(join(tmpdir(), "dacs-evidence-a-"));
      const secondDir = await mkdtemp(join(tmpdir(), "dacs-evidence-b-"));
      try {
        const longChain = buildGoodChain({ startHeight: 97, blockCount: 5 });
        const forkChain = buildGoodChain({
          startHeight: 97,
          blockCount: 5,
          value: OTHER_DATA,
        });
        const write = makeExpectedWrite();
        const status = nodeInclusionForms(OUR_CREATE_TX.blockNumber).withoutResult[0];
        const fileNames = [
          "blocks.json",
          "validator-lists.json",
          "entries.json",
          "meta.json",
          "status.json",
          "row.json",
          "write.json",
          "trust.json",
          "clock.json",
          "inline-value.json",
        ];
        const hashes = await writeReplyFiles(firstDir, {
          "blocks.json": longChain.raw.blocks,
          "validator-lists.json": longChain.raw.validatorLists,
          "entries.json": longChain.raw.entries,
          "meta.json": { asOfBlock: longChain.raw.asOfBlock },
          "status.json": status,
          "row.json": OUR_CREATE_TX,
          "write.json": write,
          "trust.json": longChain.trust,
          "clock.json": longChain.input.clock!,
          "inline-value.json": DATA,
        });
        for (const name of fileNames) {
          await copyFile(join(firstDir, name), join(secondDir, name));
        }

        const saved = await loadWriteFiles(secondDir);
        const earlierRaw: RawStateProofBundle = {
          blocks: saved.blocks,
          validatorLists: saved.validatorLists,
          entries: saved.entries,
          asOfBlock: saved.asOfBlock,
        };
        const earlierClock: TrustedClockReading = {
          ...saved.clock,
          floorHeight: 97,
          floorHash: findBlock(longChain, 97).hash,
        };
        const earlierTrust: TrustedStart = {
          chain: saved.trust.chain,
          checkpoint: { height: 97, hash: findBlock(longChain, 97).hash },
          signing: saved.trust.signing,
        };
        const earlierInput = stateInputFromRaw(
          earlierRaw,
          earlierTrust,
          earlierClock,
          saved.inlineValue,
          saved.write.writer,
        );
        expect(await whatWriteDid(
          saved.write,
          { status: saved.status, row: saved.row, finalResultFrom: "not-active" },
          { input: earlierInput, raw: earlierRaw, trust: earlierTrust },
        )).toEqual({ did: "stored", block: 100 });

        const block99 = findBlock(longChain, 99);
        const laterRaw: RawStateProofBundle = {
          blocks: saved.blocks.slice(2),
          validatorLists: saved.validatorLists,
          entries: saved.entries,
          asOfBlock: saved.asOfBlock,
        };
        const laterClock: TrustedClockReading = {
          ...saved.clock,
          floorHeight: 99,
          floorHash: block99.hash,
        };
        const laterTrust: TrustedStart = {
          chain: saved.trust.chain,
          checkpoint: { height: 99, hash: block99.hash },
          signing: saved.trust.signing,
        };
        const laterInput = stateInputFromRaw(
          laterRaw,
          laterTrust,
          laterClock,
          saved.inlineValue,
          saved.write.writer,
        );
        expect(await whatWriteDid(
          saved.write,
          { status: saved.status, row: saved.row, finalResultFrom: "not-active" },
          { input: laterInput, raw: laterRaw, trust: laterTrust },
        )).toEqual({ did: "stored", block: 100 });

        const wrongHash = findBlock(forkChain, 97).hash;
        expect(wrongHash).not.toBe(findBlock(longChain, 97).hash);
        const nonAncestorTrust: TrustedStart = {
          chain: saved.trust.chain,
          checkpoint: { height: 97, hash: wrongHash },
          signing: saved.trust.signing,
        };
        const nonAncestorStatement = await whatWriteDid(
          saved.write,
          { status: saved.status, row: saved.row, finalResultFrom: "not-active" },
          { input: earlierInput, raw: earlierRaw, trust: nonAncestorTrust },
        );
        expect(nonAncestorStatement).toEqual({ did: "unknown", reason: "ancestry-broken" });
        const nonAncestorState = await verifyStateEvidence(earlierInput, earlierRaw, nonAncestorTrust);
        expect(nonAncestorState).toMatchObject({ verdict: "invalid", reason: "ancestry-broken" });

        await assertFileHashes(secondDir, hashes);
      } finally {
        await rm(firstDir, { recursive: true, force: true });
        await rm(secondDir, { recursive: true, force: true });
      }
    });

    it("asks nothing again after a restart", async () => {
      const dir = await mkdtemp(join(tmpdir(), "dacs-evidence-restart-"));
      const ready = join(dir, "child-ready");
      try {
        const saver = spawn(
          process.execPath,
          [
            "./node_modules/vitest/vitest.mjs",
            "run",
            "test/integration/node-evidence.test.ts",
            "--pool=forks",
            "--maxWorkers=1",
            "--reporter=dot",
          ],
          {
            cwd: process.cwd(),
            detached: true,
            stdio: "ignore",
            env: {
              ...process.env,
              NODE_EVIDENCE_CHILD_PHASE: "save",
              NODE_EVIDENCE_CHILD_DIR: dir,
              NODE_EVIDENCE_CHILD_READY: ready,
            },
          },
        );
        if (saver.pid === undefined) throw new Error("save process has no pid");
        await waitForFile(ready, 20_000);
        process.kill(-saver.pid, "SIGKILL");
        await new Promise<void>((resolve) => saver.once("exit", () => resolve()));

        const savedStatement = await readJsonFile<WriteStatement>(dir, "statement.json");
        expect(savedStatement).toEqual({ did: "stored", block: 100 });

        const recheckExit = await new Promise<number | null>((resolve, reject) => {
          const checker = spawn(
            process.execPath,
            [
              "./node_modules/vitest/vitest.mjs",
              "run",
              "test/integration/node-evidence.test.ts",
              "--pool=forks",
              "--maxWorkers=1",
              "--reporter=dot",
            ],
            {
              cwd: process.cwd(),
              stdio: "ignore",
              env: {
                ...process.env,
                NODE_EVIDENCE_CHILD_PHASE: "recheck",
                NODE_EVIDENCE_CHILD_DIR: dir,
              },
            },
          );
          checker.once("error", reject);
          checker.once("exit", (code) => resolve(code));
        });
        expect(recheckExit).toBe(0);

        const result = await readJsonFile<RecheckResult>(dir, "recheck-result.json");
        expect(result.statement).toEqual(savedStatement);
        expect(result.questionsAsked).toBe(0);
        expect(result.secondFetchCount).toBe(0);
        expect(result.forbidden).toEqual(zeroForbidden());
        expect(result.credentialEarlierSame).toBe(true);
        expect(result.credentialReusePassed).toBe(true);
        expect(result.credentialReusedCount).toBe(1);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }, 60_000);
  });
}

// Exercise the acquisition boundary too. The verifier below gets only what the
// reader returned, with the checkpoint and clock supplied independently.
if (!CHILD_PHASE) {
  it("replays each listed comparison through the ordinary reader's exact reply bytes", async () => {
    const { createDemosSource } = await import("../../src/substrate/evidence/demosSource.js");
    const dir = await mkdtemp(join(tmpdir(), "saved-node-replies-"));
    const found: Difference[] = [];
    try {
      for (const [index, saved] of CASES.entries()) {
        const before = digestSaved(saved);
        const node = await savedNode(saved);
        try {
          const today = await todayAnswer(node, LOOKUP);
          const from = saved.trust.checkpoint!.height;
          const count = saved.raw.blocks.length;
          const to = from + count - 1;
          const inline = saved.inlineValue !== undefined;
          const requests: string[] = [];
          const rpc = (message: string, data: object) => JSON.stringify({ method: "nodeCall", params: [{ message, data }] });
          const proof = rpc("getStorageProof", { storageAddresses: [NATIVE] });
          const segment = rpc("getBlockSegment", { from, to });
          const roster = rpc("getValidatorSet", { blockNumber: from });
          const record = `GET /storage-program/${NATIVE}`;
          const source = createDemosSource({
            node: SAVED_RPC_URL, limits: POLICY_LIMITS,
            async fetchImpl(url, init) {
              const request = init?.method === "GET" ? `GET ${new URL(String(url)).pathname}` : String(init?.body);
              requests.push(request);
              if (!count) return Response.json({ result: 500 }, { status: 500 });
              if (request === record && inline) return Response.json(saved.storageReads[NATIVE]);
              if (request === proof) return Response.json({ result: 200, response: {
                proofs: saved.raw.entries, asOfBlock: saved.raw.asOfBlock,
              } });
              if (request === segment) return Response.json({ result: 200, response: {
                from, to, head: to, headers: saved.raw.blocks,
              } });
              if (request === roster) return Response.json({ result: 200, response: {
                blockNumber: from, validators: saved.raw.validatorLists[0],
              } });
              throw new GuardError("unlisted saved request");
            },
          });
          const state = await source.fetch({ ask: "state", expect: {
            contractVersion: EVIDENCE_CONTRACT_VERSION, profileRevision: profile.revision ?? "",
            chain: saved.trust.chain, purpose: "verify stored create", mode: "ordinary-read", kind: "storage-write",
            logicalAddress: LOGICAL, nativeAddress: NATIVE, expectedOwner: WRITER, expectedProgramName: PROGRAM,
            selectedKeys: [NATIVE], requireInlineValue: inline, requirePublicVisibility: inline,
          } });
          let statement: WriteStatement;
          if (!count) {
            expect(requests, saved.name).toEqual([proof]);
            expect(state).toMatchObject({ complete: false, decision: { reason: "evidence-unavailable" } });
            statement = await nextStatement(node, { ...saved, raw: { blocks: [], validatorLists: [], entries: [], asOfBlock: 0 } });
          } else {
            const history = await source.fetch({ ask: "blocks", from, count });
            const validators = await source.fetch({ ask: "validators", height: from + 1 });
            const expected = [proof, ...(inline ? [record] : []), segment, roster];
            expect(requests, saved.name).toEqual(expected);
            if (!state.complete || !history.complete || !history.reachedTip || !validators.complete) {
              throw new GuardError(`incomplete saved reading: ${saved.name}`);
            }
            const replies = [...state.replies, ...history.replies, ...validators.replies];
            expect(replies.map(r => r.request), saved.name).toEqual(expected);
            const decoded = new Map<string, Record<string, unknown>>();
            for (const [i, reply] of replies.entries()) {
              const file = join(dir, `${index}-${i}.json`);
              await writeFile(file, reply.bytes);
              const bytes = await readFile(file);
              expect(sha256Bytes(bytes)).toBe(sha256Bytes(reply.bytes));
              const value = JSON.parse(bytes.toString("utf8"));
              decoded.set(reply.request, reply.request === record ? value : value.response);
            }
            const raw: RawStateProofBundle = {
              blocks: decoded.get(segment)!.headers as unknown[],
              validatorLists: [decoded.get(roster)!.validators],
              entries: decoded.get(proof)!.proofs as unknown[],
              asOfBlock: decoded.get(proof)!.asOfBlock as number,
            };
            const inlineValue = decoded.get(record)?.data as Record<string, unknown> | undefined;
            statement = await nextStatement(node, { ...saved, raw, inlineValue });
          }
          expect(statement, saved.name).toEqual(EXPECTED_STATEMENTS[saved.name]);
          found.push({ name: saved.name, today, next: statement.did });
          assertZeroForbidden(node, before, saved);
        } finally {
          node.restore();
        }
      }
      expect(unexpected(found).map(formatDifference)).toEqual([]);
      expect(missingListed(found, FINISH_ALLOWED_DIFFERENCES).map(formatDifference)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
}
