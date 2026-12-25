import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import { logicalToStorageProgramName } from "../../src/canonical/addressing.js";
import { sha256Hex } from "../../src/canonical/hash.js";
import { demosSignedTransactionProofHash } from "../../src/substrate/demosWriteEvidence.js";
import type { DemosWriteJournalRecord } from "../../src/substrate/demosWriteJournal.js";
import type {
  StateCell,
  StateEvidenceEvaluationInput,
  SupportedEvidenceKind,
} from "../../src/substrate/evidence/contract.js";
import {
  MAX_WRITE_PROOF_AGE_MS,
  expectedOwnWrite,
  expectedPeerWrite,
  provenOtherRecord,
  whatWriteDid,
} from "../../src/substrate/evidence/receipt.js";
import type {
  SentWrite,
  WriteEvidence,
  WriteFacts,
  WriteTerms,
} from "../../src/substrate/evidence/receipt.js";
import { nodeCanonicalJson } from "../../src/substrate/evidence/nodeJson.js";
import { RELEASE_BLOCKS, startFor } from "../../src/substrate/evidence/start.js";
import { stateFactsFromRaw } from "../../src/substrate/evidence/state.js";
import {
  FIXTURE_PROFILE_REVISION,
  buildSignedChain,
  makeTree,
  makeValidators,
} from "./fixtures/evidence-state/builder.js";
import type { BuildChainOptions, FixtureTree, MutableChain } from "./fixtures/evidence-state/builder.js";

// The source sets no profile revision, so the examples name one of their own.
const profile = vi.hoisted(() => ({ revision: "fixture-profile-v1" as string | null }));
vi.mock("../../src/substrate/evidence/types.js", async (original) => ({
  ...await original<typeof import("../../src/substrate/evidence/types.js")>(),
  get PHASE1_PROFILE_REVISION() { return profile.revision; },
}));

interface SameNonceSameBlockFixture {
  sender: string;
  writes: {
    A: { hash: string; nonce: number };
    B: { hash: string; nonce: number };
  };
  rounds: {
    B40: {
      A: { getTransactionStatus: unknown; getTxByHash: Record<string, unknown> };
      B: { getTransactionStatus: unknown; getTxByHash: Record<string, unknown> };
    };
  };
  block74933: {
    number: number;
    content: { ordered_transactions: string[]; timestamp: number };
  };
}

interface PendingFixture {
  write: { hash: string; nonce: number };
  rounds: {
    B1: { getTransactionStatus: unknown; getTxByHash: unknown };
    B36: { getTransactionStatus: unknown; getTxByHash: unknown };
  };
  neverSeen: { hash: string; B1: { getTransactionStatus: unknown; getTxByHash: unknown } };
}

interface LateFixture {
  writes: { L: { hash: string; nonce: number } };
  rounds: { B1: { L: { getTransactionStatus: unknown; getTxByHash: unknown } } };
}

interface ReadOnlyErrorsFixture {
  returned: { getTransactionStatusEmptyHash: unknown; getTxByHashEmptyHash: unknown };
}

interface Node2RecordsFixture {
  getTxByHash: Record<string, { response: Record<string, unknown> }>;
  getTransactionStatus: Record<string, { response: unknown }>;
}

const loadJson = <T>(relativePath: string): T =>
  JSON.parse(readFileSync(new URL(relativePath, import.meta.url), "utf8")) as T;

const sameBlock = loadJson<SameNonceSameBlockFixture>(
  "./fixtures/demos-node-replies/write-lifecycle/same-nonce-same-block.json",
);
const pending = loadJson<PendingFixture>(
  "./fixtures/demos-node-replies/write-lifecycle/pending.json",
);
const late = loadJson<LateFixture>(
  "./fixtures/demos-node-replies/write-lifecycle/same-nonce-late.json",
);
const readOnlyErrors = loadJson<ReadOnlyErrorsFixture>(
  "./fixtures/demos-node-replies/write-lifecycle/read-only-errors.json",
);
const node2Records = loadJson<Node2RecordsFixture>(
  "../fixtures/demos-node2-records.json",
);

const ROW_A = sameBlock.rounds.B40.A.getTxByHash;
const ROW_B = sameBlock.rounds.B40.B.getTxByHash;
const STATUS_A = sameBlock.rounds.B40.A.getTransactionStatus;
const STATUS_B = sameBlock.rounds.B40.B.getTransactionStatus;
const HASH_A = sameBlock.writes.A.hash;
const HASH_B = sameBlock.writes.B.hash;
const BLOCK_74933_HEIGHT = sameBlock.block74933.number;
const BLOCK_74933_TS = sameBlock.block74933.content.timestamp;
const BLOCK_74933_MS = BLOCK_74933_TS * 1000;
const BLOCK_74933_TXS = sameBlock.block74933.content.ordered_transactions;
const NODE2_CONFIRMED_HASH = "330dcf1dac0839ebc138d5e2a0db6db7b9567d769c8d4bd987b0d72d7d905918";
const NODE2_FAILED_HASH = "85b8fcdcee48822742a39e1b9877f5e2f8dde36430e8e486e3a8b0c9a7744cbd";
const OTHER_ACCOUNT = `0x${"cd".repeat(32)}`;
const OTHER_NATIVE = `stor-${"2b".repeat(20)}`;
const OTHER_TX = sha256Hex("another transaction");
const NULL_META_HASH = sha256Hex("null");
const META_OBJ = { meta: 1 };
const META_HASH = sha256Hex(nodeCanonicalJson(META_OBJ));
const OTHER_META_HASH = sha256Hex("{\"meta\":2}");
const RECORD_B: Record<string, unknown> = { kind: "vet", ok: true };
const RECORD_OTHER: Record<string, unknown> = { kind: "vet", ok: false };
const VALUE_HASH_OTHER = sha256Hex(nodeCanonicalJson(RECORD_OTHER));

const clone = <T>(value: T): T => structuredClone(value);

const VALIDATORS = makeValidators(4);
const OWNER = sameBlock.sender;
const OTHER_TREE_LIST = [
  {
    label: "vet-1",
    value: RECORD_B,
    createdByTx: HASH_B,
    lastModifiedByTx: HASH_B,
  },
];

function makeVetChain(options: {
  startHeight?: number;
  blockCount?: number;
  txsAt?: (height: number) => string[];
  tree?: FixtureTree;
  owner?: string;
  itemIndex?: number;
  signersFor?: BuildChainOptions["signersFor"];
  genesisHash?: string;
  chainId?: number;
  evaluatedAtOffsetMs?: number;
  requireInlineValue?: boolean;
} = {}): MutableChain {
  const startHeight = options.startHeight ?? 74930;
  const blockCount = options.blockCount ?? 5; // 74930..74934 -> stateBlock 74933, anchor 74934
  const owner = options.owner ?? OWNER;
  const tree = options.tree ?? makeTree(owner, OTHER_TREE_LIST);
  return buildSignedChain({
    validators: VALIDATORS,
    startHeight,
    blockCount,
    startTimestampSec: BLOCK_74933_TS - (BLOCK_74933_HEIGHT - startHeight) * 10,
    owner,
    tree,
    itemIndex: options.itemIndex ?? 0,
    transactionsFor: (_i, h) => (options.txsAt ? options.txsAt(h) : h === BLOCK_74933_HEIGHT ? BLOCK_74933_TXS : []),
    signersFor: options.signersFor,
    genesisHash: options.genesisHash,
    chainId: options.chainId,
    evaluatedAtOffsetMs: options.evaluatedAtOffsetMs,
    requireInlineValue: options.requireInlineValue,
  });
}

function evidenceOf(chain: MutableChain, inputOverride?: StateEvidenceEvaluationInput): WriteEvidence {
  return {
    input: inputOverride ?? chain.input,
    raw: chain.raw,
    trust: chain.trust,
  };
}

function unavailableEvidence(chain: MutableChain): WriteEvidence {
  return {
    input: {
      ...chain.input,
      packet: {
        contractVersion: chain.input.packet.contractVersion,
        profileRevision: chain.input.packet.profileRevision,
        mode: "ordinary-read",
        receivedAtMs: chain.input.packet.receivedAtMs,
        byteLength: 0,
        value: { status: "unavailable", visibility: "unknown", detail: "missing" },
      },
    },
    raw: chain.raw,
    trust: chain.trust,
  };
}

function cellFromChain(chain: MutableChain, overrides: Partial<StateCell> = {}): StateCell {
  if (chain.input.packet.value.status !== "present") throw new Error("expected present cell");
  return { ...chain.input.packet.value.cells[0]!, ...overrides };
}

function withCell(chain: MutableChain, cell: StateCell): StateEvidenceEvaluationInput {
  return {
    ...chain.input,
    packet: {
      ...chain.input.packet,
      value: { status: "present", cells: [cell] },
    },
  };
}

function terms(chain: MutableChain, kind: SupportedEvidenceKind = "vet-receipt"): WriteTerms {
  return {
    chain: { genesisHash: chain.genesisHash, chainId: chain.chainId },
    kind,
  };
}

function journalFromChain(
  chain: MutableChain,
  row: Record<string, unknown>,
  txHash: string,
  nonce: number,
  overrides: Partial<DemosWriteJournalRecord> = {},
): DemosWriteJournalRecord {
  const item = chain.tree.items[0]!;
  return {
    writeId: "write-1",
    generation: 1,
    kind: "immutable",
    operation: "create",
    stage: "broadcast-intent",
    logicalName: item.logicalAddress,
    programName: item.record.programName,
    owner: OWNER,
    nativeAddress: item.storageAddress,
    valueHash: item.record.dataHash,
    ...(item.record.metadataHash === NULL_META_HASH ? {} : { metadataHash: item.record.metadataHash }),
    nonce,
    txRef: txHash,
    signedTransactionHash: demosSignedTransactionProofHash(row),
    updatedAt: BLOCK_74933_MS,
    ...overrides,
  };
}

function ownWrite(
  chain: MutableChain,
  row: Record<string, unknown>,
  txHash: string,
  nonce: number,
  overrides: Partial<DemosWriteJournalRecord> = {},
): Readonly<SentWrite> {
  const built = expectedOwnWrite(journalFromChain(chain, row, txHash, nonce, overrides), terms(chain));
  if (built === null) throw new Error("expected write was null");
  return built;
}

function handBuiltPeerWrite(
  chain: MutableChain,
  txHash: string,
  nonce: number,
  overrides: Partial<SentWrite> = {},
): Readonly<SentWrite> {
  const item = chain.tree.items[0]!;
  return {
    contractVersion: "1",
    profileRevision: profile.revision ?? "",
    chain: { genesisHash: chain.genesisHash, chainId: chain.chainId },
    kind: "vet-receipt",
    operation: "create",
    writer: OWNER,
    logicalAddress: item.logicalAddress,
    nativeAddress: item.storageAddress,
    expectedProgramName: item.record.programName,
    contentHash: item.record.dataHash,
    nonce,
    transactionHash: txHash,
    ...overrides,
  };
}

function facts(overrides: Partial<WriteFacts> = {}): WriteFacts {
  return {
    status: STATUS_B,
    row: ROW_B,
    finalResultFrom: "not-active",
    ...overrides,
  };
}

function damageSibling(chain: MutableChain): MutableChain {
  const raw = clone(chain.raw);
  const first = raw.entries[0]!.siblings[0];
  if (first !== undefined) {
    raw.entries[0]!.siblings[0] = `${first[0] === "0" ? "1" : "0"}${first.slice(1)}`;
  } else {
    // Single-leaf tree: flip the leaf valueHash in terminal.
    const term = raw.entries[0]!.terminal;
    if (term.kind === "leaf") {
      (raw.entries[0] as { terminal: typeof term }).terminal = {
        ...term,
        valueHash: `${term.valueHash[0] === "0" ? "1" : "0"}${term.valueHash.slice(1)}`,
      };
    }
  }
  return { ...chain, raw };
}

function peerChain(options: {
  createdByTx?: string;
  lastModifiedByTx?: string;
  value?: Record<string, unknown>;
  metadata?: unknown;
  owner?: string;
  blockCount?: number;
  startHeight?: number;
  isDeleted?: boolean;
  encoding?: string;
  signersFor?: BuildChainOptions["signersFor"];
} = {}): MutableChain {
  const tree = makeTree(options.owner ?? OWNER, [
    {
      label: "peer-1",
      value: options.value ?? RECORD_B,
      ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
      ...(options.encoding === undefined ? {} : { encoding: options.encoding }),
      createdByTx: options.createdByTx ?? HASH_B,
      lastModifiedByTx: options.lastModifiedByTx ?? HASH_B,
      isDeleted: options.isDeleted,
    },
    {
      label: "other-leaf",
      value: { slot: 2 },
      createdByTx: OTHER_TX,
      lastModifiedByTx: OTHER_TX,
    },
  ]);
  return makeVetChain({
    tree,
    owner: options.owner ?? OWNER,
    blockCount: options.blockCount ?? 5,
    startHeight: options.startHeight ?? 74930,
    signersFor: options.signersFor,
  });
}

describe("write receipt evaluation (finish)", () => {
  it("reports a confirmed write in a checked block as done", async () => {
    const chain = makeVetChain();
    const write = ownWrite(chain, ROW_B, HASH_B, sameBlock.writes.B.nonce);
    const statement = await whatWriteDid(write, facts(), unavailableEvidence(chain));
    expect(statement).toEqual({ did: "done", block: 74933, reason: "receipt-not-final" });
    expect(Object.isFrozen(statement)).toBe(true);
  });

  it("reports a listed write with a failed record as included and failed", async () => {
    const chain = makeVetChain();
    const write = ownWrite(chain, ROW_A, HASH_A, sameBlock.writes.A.nonce);
    const statement = await whatWriteDid(
      write,
      facts({ status: STATUS_A, row: ROW_A }),
      unavailableEvidence(chain),
    );
    expect(statement).toEqual({
      did: "included",
      ran: "failed",
      block: 74933,
      reason: "execution-failed",
    });
  });

  it("keeps a write unknown until a checked block lists it", async () => {
    const chain = makeVetChain();
    const noList = makeVetChain({ txsAt: () => [] });
    const writeB = ownWrite(chain, ROW_B, HASH_B, sameBlock.writes.B.nonce);
    expect(await whatWriteDid(writeB, facts(), unavailableEvidence(noList))).toEqual({
      did: "unknown",
      reason: "evidence-unavailable",
    });

    const cases = [
      { hash: pending.write.hash, nonce: pending.write.nonce, status: pending.rounds.B1.getTransactionStatus, row: pending.rounds.B1.getTxByHash },
      { hash: pending.write.hash, nonce: pending.write.nonce, status: pending.rounds.B36.getTransactionStatus, row: pending.rounds.B36.getTxByHash },
      { hash: pending.neverSeen.hash, nonce: pending.write.nonce, status: pending.neverSeen.B1.getTransactionStatus, row: pending.neverSeen.B1.getTxByHash },
      { hash: late.writes.L.hash, nonce: late.writes.L.nonce, status: late.rounds.B1.L.getTransactionStatus, row: late.rounds.B1.L.getTxByHash },
    ];
    for (const item of cases) {
      const write = handBuiltPeerWrite(chain, item.hash, item.nonce);
      expect(
        await whatWriteDid(write, facts({ status: item.status, row: item.row }), unavailableEvidence(chain)),
      ).toEqual({ did: "unknown", reason: "evidence-unavailable" });
    }
  });

  it("does not take an included status as the result", async () => {
    const chain = makeVetChain();
    const write = ownWrite(chain, ROW_B, HASH_B, sameBlock.writes.B.nonce);
    const cases = [
      { status: STATUS_B, row: null },
      { status: STATUS_B, row: { result: 500 } },
      { status: STATUS_B, row: undefined },
      { status: { state: "pending" }, row: null },
      { status: { state: "finalized" }, row: null },
      { status: { state: "failed", blockNumber: 74933 }, row: null },
      { status: readOnlyErrors.returned.getTransactionStatusEmptyHash, row: readOnlyErrors.returned.getTxByHashEmptyHash },
    ];
    for (const item of cases) {
      expect(
        await whatWriteDid(write, facts({ status: item.status, row: item.row }), unavailableEvidence(chain)),
      ).toEqual({ did: "included", ran: "not-known", block: 74933, reason: "receipt-not-final" });
    }
  });

  it("keeps a write unknown when the answers disagree", async () => {
    const chain = makeVetChain();
    const write = ownWrite(chain, ROW_B, HASH_B, sameBlock.writes.B.nonce);
    const dupSameBlock = makeVetChain({ txsAt: (h) => (h === 74933 ? [HASH_B, HASH_B] : []) });
    const dupTwoBlocks = makeVetChain({ txsAt: (h) => (h === 74933 || h === 74934 ? [HASH_B] : []) });
    const rowOtherHeight = { ...clone(ROW_B), blockNumber: 74934 };
    const rowNoHeight = clone(ROW_B);
    delete rowNoHeight.blockNumber;

    expect(await whatWriteDid(write, facts(), unavailableEvidence(dupSameBlock))).toEqual({
      did: "unknown",
      reason: "evidence-contradictory",
    });
    expect(await whatWriteDid(write, facts(), unavailableEvidence(dupTwoBlocks))).toEqual({
      did: "unknown",
      reason: "evidence-contradictory",
    });
    for (const f of [
      facts({ status: { state: "included", blockNumber: 74934 } }),
      facts({ status: { state: "failed", blockNumber: 74934 } }),
      facts({ row: rowOtherHeight }),
      facts({ row: rowNoHeight }),
      facts({ row: ROW_A }),
      facts({ status: { state: "failed", blockNumber: 74933 } }),
    ]) {
      expect(await whatWriteDid(write, f, unavailableEvidence(chain))).toEqual({
        did: "unknown",
        reason: "evidence-contradictory",
      });
    }

    const node2Row = node2Records.getTxByHash[NODE2_CONFIRMED_HASH]!.response;
    const node2Status = node2Records.getTransactionStatus[NODE2_CONFIRMED_HASH]!.response;
    const node2FailedRow = node2Records.getTxByHash[NODE2_FAILED_HASH]!.response;
    const node2Chain = makeVetChain({
      startHeight: 498445,
      blockCount: 5,
      txsAt: (h) => (h === 498447 ? [NODE2_CONFIRMED_HASH] : []),
    });
    const node2Write = handBuiltPeerWrite(node2Chain, NODE2_CONFIRMED_HASH, 28, {
      writer: String((node2Row.content as Record<string, unknown>).from),
    });
    expect(
      await whatWriteDid(node2Write, facts({ status: node2Status, row: node2FailedRow }), unavailableEvidence(node2Chain)),
    ).toEqual({ did: "unknown", reason: "evidence-contradictory" });

    const peer = handBuiltPeerWrite(chain, HASH_B, sameBlock.writes.B.nonce);
    expect(
      await whatWriteDid(peer, facts({ row: { ...clone(ROW_B), hash: OTHER_TX } }), unavailableEvidence(chain)),
    ).toEqual({ did: "unknown", reason: "evidence-contradictory" });
  });

  it("refuses a record with other signed content or another sender", async () => {
    const chain = makeVetChain();
    const write = ownWrite(chain, ROW_B, HASH_B, sameBlock.writes.B.nonce);
    const changedAmount = clone(ROW_B);
    (changedAmount.content as Record<string, unknown>).amount = 1000000000;
    expect(await whatWriteDid(write, facts({ row: changedAmount }), unavailableEvidence(chain))).toEqual({
      did: "unknown",
      reason: "evidence-contradictory",
    });

    const unreadableRow = clone(ROW_B);
    unreadableRow.content = "invalid";
    expect(await whatWriteDid(write, facts({ row: unreadableRow }), unavailableEvidence(chain))).toEqual({
      did: "unknown",
      reason: "evidence-contradictory",
    });

    const peer = handBuiltPeerWrite(chain, HASH_B, sameBlock.writes.B.nonce);
    expect(await whatWriteDid(peer, facts(), unavailableEvidence(chain))).toEqual({
      did: "done",
      block: 74933,
      reason: "receipt-not-final",
    });

    const otherSender = clone(ROW_B);
    (otherSender.content as Record<string, unknown>).from = OTHER_ACCOUNT;
    expect(await whatWriteDid(peer, facts({ row: otherSender }), unavailableEvidence(chain))).toEqual({
      did: "unknown",
      reason: "evidence-contradictory",
    });

    const otherNonce = clone(ROW_B);
    (otherNonce.content as Record<string, unknown>).nonce = "10";
    expect(await whatWriteDid(peer, facts({ row: otherNonce }), unavailableEvidence(chain))).toEqual({
      did: "unknown",
      reason: "evidence-contradictory",
    });
  });

  it("leaves the result open while the final-result rule is active, not stated, or malformed", async () => {
    const chain = makeVetChain();
    const write = ownWrite(chain, ROW_B, HASH_B, sameBlock.writes.B.nonce);
    for (const rule of [null, 74933, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY] as const) {
      expect(
        await whatWriteDid(write, facts({ finalResultFrom: rule as WriteFacts["finalResultFrom"] }), unavailableEvidence(chain)),
      ).toEqual({ did: "included", ran: "not-known", block: 74933, reason: "receipt-not-final" });
    }
    expect(
      await whatWriteDid(write, facts({ finalResultFrom: 74934 }), unavailableEvidence(chain)),
    ).toEqual({ did: "done", block: 74933, reason: "receipt-not-final" });
  });

  it("stops at done when the stored record is not proven", async () => {
    const chainAtWrite = peerChain({ blockCount: 5 }); // stateBlock 74933
    const chainLater = peerChain({ blockCount: 9 }); // stateBlock 74937
    for (const chain of [chainAtWrite, chainLater]) {
      const write = ownWrite(chain, ROW_B, HASH_B, sameBlock.writes.B.nonce);
      const noClockInput: StateEvidenceEvaluationInput = {
        ...chain.input,
        clock: undefined,
      };
      expect(await whatWriteDid(write, facts(), evidenceOf(chain, noClockInput))).toEqual({
        did: "done",
        block: 74933,
        reason: "freshness-unverified",
      });
      const unknownVis = withCell(chain, cellFromChain(chain, { visibility: "unknown" }));
      expect(await whatWriteDid(write, facts(), evidenceOf(chain, unknownVis))).toEqual({
        did: "done",
        block: 74933,
        reason: "evidence-unavailable",
      });
      const wrongAsOf = { ...chain.raw, asOfBlock: chain.stateBlockNumber - 1 };
      expect(await whatWriteDid(write, facts(), { ...evidenceOf(chain), raw: wrongAsOf })).toEqual({
        did: "done",
        block: 74933,
        reason: "evidence-unavailable",
      });
    }
  });

  it("keeps a write unknown when the stored record has another owner, address or content", async () => {
    const chain = peerChain({ metadata: META_OBJ });
    const write = ownWrite(chain, ROW_B, HASH_B, sameBlock.writes.B.nonce);
    const cases: Array<{ cell: StateCell; reason: string }> = [
      { cell: cellFromChain(chain, { owner: OTHER_ACCOUNT }), reason: "address-invalid" },
      { cell: cellFromChain(chain, { nativeAddress: OTHER_NATIVE }), reason: "address-invalid" },
      { cell: cellFromChain(chain, { programName: "other-program" }), reason: "address-invalid" },
      { cell: cellFromChain(chain, { valueHash: VALUE_HASH_OTHER }), reason: "execution-mismatch" },
      { cell: cellFromChain(chain, { metadataHash: OTHER_META_HASH }), reason: "execution-mismatch" },
    ];
    for (const item of cases) {
      expect(await whatWriteDid(write, facts(), evidenceOf(chain, withCell(chain, item.cell)))).toEqual({
        did: "unknown",
        reason: item.reason,
      });
    }
    const spoofedLogical: StateEvidenceEvaluationInput = {
      ...chain.input,
      expect: {
        ...chain.input.expect,
        logicalAddress: chain.input.expect.logicalAddress.replace(/:/g, "%3A"),
      },
    };
    expect(await whatWriteDid(write, facts(), evidenceOf(chain, spoofedLogical))).toEqual({
      did: "unknown",
      reason: "address-invalid",
    });
  });

  it("does not count a stored record that names another write", async () => {
    const chain = peerChain();
    const createWrite = ownWrite(chain, ROW_B, HASH_B, sameBlock.writes.B.nonce, { operation: "create" });
    const updateWrite = ownWrite(chain, ROW_B, HASH_B, sameBlock.writes.B.nonce, { operation: "update" });
    expect(
      await whatWriteDid(updateWrite, facts(), evidenceOf(chain, withCell(chain, cellFromChain(chain, { latestMutationTx: OTHER_TX })))),
    ).toEqual({ did: "done", block: 74933, reason: "receipt-not-final" });
    expect(
      await whatWriteDid(createWrite, facts(), evidenceOf(chain, withCell(chain, cellFromChain(chain, { createdByTx: OTHER_TX })))),
    ).toEqual({ did: "done", block: 74933, reason: "receipt-not-final" });
  });

  it("keeps a failed write unknown when a stored record names either transaction field", async () => {
    const chain = makeVetChain();
    const write = ownWrite(chain, ROW_A, HASH_A, sameBlock.writes.A.nonce);
    const cellBoth = cellFromChain(chain, { createdByTx: HASH_A, latestMutationTx: HASH_A });
    const cellCreatedOnly = cellFromChain(chain, { createdByTx: HASH_A, latestMutationTx: OTHER_TX });
    const cellLatestOnly = cellFromChain(chain, { createdByTx: OTHER_TX, latestMutationTx: HASH_A });
    for (const cell of [cellBoth, cellCreatedOnly, cellLatestOnly]) {
      expect(
        await whatWriteDid(write, facts({ status: STATUS_A, row: ROW_A }), evidenceOf(chain, withCell(chain, cell))),
      ).toEqual({ did: "unknown", reason: "evidence-contradictory" });
    }
  });

  it("passes on the reason for an unknown kind and another chain", async () => {
    const chain = makeVetChain();
    const unknownKind = expectedOwnWrite(
      journalFromChain(chain, ROW_B, HASH_B, sameBlock.writes.B.nonce),
      terms(chain, "verify-result" as SupportedEvidenceKind),
    );
    expect(unknownKind).not.toBeNull();
    expect(await whatWriteDid(unknownKind!, facts(), unavailableEvidence(chain))).toEqual({
      did: "unknown",
      reason: "unsupported-kind",
    });

    const otherChain = makeVetChain({ genesisHash: sha256Hex("other genesis"), chainId: 9 });
    const write = ownWrite(chain, ROW_B, HASH_B, sameBlock.writes.B.nonce);
    expect(await whatWriteDid(write, facts(), unavailableEvidence(otherChain))).toEqual({
      did: "unknown",
      reason: "wrong-chain",
    });
  });

  it("builds no expected write from an unsigned entry or a transfer", () => {
    const chain = makeVetChain();
    const noTxRef = journalFromChain(chain, ROW_B, HASH_B, sameBlock.writes.B.nonce, { txRef: undefined });
    const noSignedHash = journalFromChain(chain, ROW_B, HASH_B, sameBlock.writes.B.nonce, { signedTransactionHash: undefined });
    const transfer = journalFromChain(chain, ROW_B, HASH_B, sameBlock.writes.B.nonce, { operation: "transfer" });
    expect(expectedOwnWrite(noTxRef, terms(chain))).toBeNull();
    expect(expectedOwnWrite(noSignedHash, terms(chain))).toBeNull();
    expect(expectedOwnWrite(transfer, terms(chain))).toBeNull();
  });

  it("takes an own write from the saved entry and not from its stage", async () => {
    const chain = makeVetChain();
    const item = chain.tree.items[0]!;
    const signedHash = demosSignedTransactionProofHash(ROW_B);
    const entry = journalFromChain(chain, ROW_B, HASH_B, sameBlock.writes.B.nonce, {
      stage: "canonical-confirmed",
      metadataHash: META_HASH,
      blockNumber: 74933,
      blockHash: sha256Hex("block 74933"),
      blockTimestamp: BLOCK_74933_MS,
      finalityProof: "proof",
      finalityProofHash: sha256Hex("proof"),
      nativeRead: {
        owner: OTHER_ACCOUNT,
        programName: "other-program",
        valueHash: VALUE_HASH_OTHER,
        metadataHash: OTHER_META_HASH,
        observedAt: BLOCK_74933_MS,
      },
    });
    const write = expectedOwnWrite(entry, terms(chain));
    expect(write).toEqual({
      contractVersion: "1",
      profileRevision: FIXTURE_PROFILE_REVISION,
      chain: { genesisHash: chain.genesisHash, chainId: chain.chainId },
      kind: "vet-receipt",
      operation: "create",
      writer: OWNER,
      logicalAddress: item.logicalAddress,
      nativeAddress: item.storageAddress,
      expectedProgramName: item.record.programName,
      contentHash: item.record.dataHash,
      metadataHash: META_HASH,
      nonce: sameBlock.writes.B.nonce,
      transactionHash: HASH_B,
      signedTransactionHash: signedHash,
    });
    const noList = makeVetChain({ txsAt: () => [] });
    expect(await whatWriteDid(write!, facts({ status: undefined, row: undefined }), unavailableEvidence(noList))).toEqual({
      did: "unknown",
      reason: "evidence-unavailable",
    });
  });

  it("builds the other party's write from its signed record", () => {
    const chain = peerChain({ metadata: META_OBJ });
    const item = chain.tree.items[0]!;
    const node2Row = node2Records.getTxByHash[NODE2_CONFIRMED_HASH]!.response;
    const cell = cellFromChain(chain);
    const nfdRecord: Record<string, unknown> = { text: "e\u0301" };
    const built = expectedPeerWrite(
      { writer: OWNER, logicalAddress: item.logicalAddress, record: nfdRecord },
      cell,
      node2Row,
      terms(chain),
    );
    expect(built).toEqual({
      contractVersion: "1",
      profileRevision: FIXTURE_PROFILE_REVISION,
      chain: { genesisHash: chain.genesisHash, chainId: chain.chainId },
      kind: "vet-receipt",
      operation: "create",
      writer: OWNER,
      logicalAddress: item.logicalAddress,
      nativeAddress: cell.nativeAddress,
      expectedProgramName: logicalToStorageProgramName(item.logicalAddress),
      contentHash: sha256Hex(nodeCanonicalJson(nfdRecord)),
      metadataHash: META_HASH,
      nonce: 28,
      transactionHash: HASH_B,
    });
    expect(Object.isFrozen(built)).toBe(true);

    const updatedCell = cellFromChain(chain, { latestMutationTx: OTHER_TX });
    expect(expectedPeerWrite({ writer: OWNER, logicalAddress: item.logicalAddress, record: nfdRecord }, updatedCell, node2Row, terms(chain))).toBeNull();

    const badNonceRow = clone(node2Row);
    (badNonceRow.content as Record<string, unknown>).nonce = "x";
    expect(expectedPeerWrite({ writer: OWNER, logicalAddress: item.logicalAddress, record: nfdRecord }, cell, badNonceRow, terms(chain))).toBeNull();
    expect(expectedPeerWrite({ writer: OWNER, logicalAddress: item.logicalAddress, record: nfdRecord }, cell, null, terms(chain))).toBeNull();
    expect(expectedPeerWrite({ writer: OWNER, logicalAddress: item.logicalAddress, record: { bad: BigInt(1) } }, cell, node2Row, terms(chain))).toBeNull();
  });

  it("does not count a stored record from before the block of the write", async () => {
    const chain = peerChain({ blockCount: 4 }); // stateBlock 74932, anchor 74933
    const write = ownWrite(chain, ROW_B, HASH_B, sameBlock.writes.B.nonce);
    expect(await whatWriteDid(write, facts(), evidenceOf(chain))).toEqual({
      did: "done",
      block: 74933,
      reason: "receipt-not-final",
    });
  });

  it("reports a proven stored record as stored", async () => {
    for (const op of ["create", "update"] as const) {
      for (const blockCount of [5, 9] as const) {
        const chain = peerChain({
          blockCount,
          createdByTx: op === "create" ? HASH_B : OTHER_TX,
          lastModifiedByTx: HASH_B,
        });
        const write = ownWrite(chain, ROW_B, HASH_B, sameBlock.writes.B.nonce, { operation: op });
        expect(await whatWriteDid(write, facts(), evidenceOf(chain))).toEqual({
          did: "stored",
          block: 74933,
        });
      }
    }
    const damaged = damageSibling(peerChain({ blockCount: 5 }));
    const write = ownWrite(damaged, ROW_B, HASH_B, sameBlock.writes.B.nonce);
    expect(await whatWriteDid(write, facts(), evidenceOf(damaged))).toEqual({
      did: "unknown",
      reason: "evidence-contradictory",
    });
  });

  it("does not count a deleted record as stored", async () => {
    const chain = peerChain({ isDeleted: true });
    const write = ownWrite(chain, ROW_B, HASH_B, sameBlock.writes.B.nonce);
    const extracted = stateFactsFromRaw(chain.raw, chain.trust.signing);
    expect(extracted).toEqual({ verdict: "invalid", reason: "evidence-contradictory" });
    expect(await whatWriteDid(write, facts(), unavailableEvidence(chain))).toEqual({
      did: "done",
      block: 74933,
      reason: "receipt-not-final",
    });
    expect(await whatWriteDid(write, facts(), evidenceOf(chain))).toEqual({
      did: "unknown",
      reason: "evidence-contradictory",
    });
  });

  it("judges two proven records for one direction separately", async () => {
    const chainA = peerChain({ value: RECORD_B, createdByTx: HASH_B, lastModifiedByTx: HASH_B });
    const chainB = peerChain({ value: RECORD_OTHER, createdByTx: HASH_B, lastModifiedByTx: HASH_B });
    const writeA = ownWrite(chainA, ROW_B, HASH_B, sameBlock.writes.B.nonce);
    const writeB = ownWrite(chainB, ROW_B, HASH_B, sameBlock.writes.B.nonce);
    expect(await whatWriteDid(writeA, facts(), evidenceOf(chainA))).toEqual({ did: "stored", block: 74933 });
    expect(await whatWriteDid(writeB, facts(), evidenceOf(chainB))).toEqual({ did: "stored", block: 74933 });
  });

  it("confirms another record only when that record is proven", async () => {
    const expectedChain = peerChain({ value: RECORD_B });
    const otherContentChain = peerChain({ value: RECORD_OTHER });
    const otherOwnerChain = peerChain({ value: RECORD_B, owner: OTHER_ACCOUNT });
    const damagedOther = damageSibling(otherContentChain);
    const otherAddrChain = makeVetChain({
      tree: makeTree(OWNER, [
        { label: "different-slot", value: RECORD_OTHER, createdByTx: HASH_B, lastModifiedByTx: HASH_B },
        { label: "other-leaf", value: { slot: 2 }, createdByTx: OTHER_TX, lastModifiedByTx: OTHER_TX },
      ]),
    });
    const wrongChain = peerChain({ value: RECORD_OTHER });
    const write = ownWrite(expectedChain, ROW_B, HASH_B, sameBlock.writes.B.nonce);

    expect(await provenOtherRecord(write, evidenceOf(otherContentChain))).toBe(true);
    expect(await provenOtherRecord(write, evidenceOf(otherOwnerChain))).toBe(true);
    expect(await provenOtherRecord(write, evidenceOf(damagedOther))).toBe(false);
    expect(await provenOtherRecord(write, evidenceOf(otherContentChain, { ...otherContentChain.input, clock: undefined }))).toBe(false);
    expect(await provenOtherRecord(write, evidenceOf(expectedChain))).toBe(false);
    expect(await provenOtherRecord(write, evidenceOf(otherAddrChain))).toBe(false);
    expect(
      await provenOtherRecord(write, {
        ...evidenceOf(wrongChain, {
          ...wrongChain.input,
          expect: { ...wrongChain.input.expect, chain: { genesisHash: sha256Hex("other"), chainId: 9 } },
          packet: {
            ...wrongChain.input.packet,
            point: { ...wrongChain.input.packet.point!, chain: { genesisHash: sha256Hex("other"), chainId: 9 } },
          },
        }),
        trust: { ...wrongChain.trust, chain: { genesisHash: sha256Hex("other"), chainId: 9 } },
      }),
    ).toBe(false);
    expect(
      await provenOtherRecord(write, evidenceOf(otherContentChain, {
        ...otherContentChain.input,
        expect: {
          ...otherContentChain.input.expect,
          logicalAddress: otherContentChain.input.expect.logicalAddress.replace(/:/g, "%3A"),
        },
      })),
    ).toBe(false);
  });

  it("gives the same statement from saved answers after a restart", async () => {
    const chain = peerChain({ blockCount: 5 });
    const write = ownWrite(chain, ROW_B, HASH_B, sameBlock.writes.B.nonce);
    const roundTrip = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
    const savedEvidence = roundTrip(evidenceOf(chain));
    if (
      savedEvidence.input.packet.value.status === "present" &&
      chain.input.packet.value.status === "present"
    ) {
      const bytes = chain.input.packet.value.cells[0]!.valueBytes!;
      (savedEvidence.input.packet.value.cells[0] as { valueBytes?: Uint8Array }).valueBytes = new Uint8Array(bytes);
    }
    expect(await whatWriteDid(roundTrip(write), roundTrip(facts()), savedEvidence)).toEqual({
      did: "stored",
      block: 74933,
    });
  });

  it("finds a write only in checked blocks from the trusted start", async () => {
    const valid = peerChain({ blockCount: 5 });
    const write = ownWrite(valid, ROW_B, HASH_B, sameBlock.writes.B.nonce);

    // No trusted block
    expect(
      await whatWriteDid(write, facts(), { ...evidenceOf(valid), trust: { ...valid.trust, checkpoint: null } }),
    ).toEqual({ did: "unknown", reason: "proof-unverified" });

    // Empty signatures in write's block (74933)
    const emptyRaw = clone(valid.raw);
    emptyRaw.blocks.find((b) => b.number === 74933)!.signatures = {};
    expect(await whatWriteDid(write, facts(), evidenceOf({ ...valid, raw: emptyRaw }))).toEqual({
      did: "unknown",
      reason: "proof-unverified",
    });

    // One signature below quorum in write's block, with and without a stored record
    const oneSig = peerChain({
      blockCount: 5,
      signersFor: (_i, h, active) => (h === 74933 ? active.slice(0, 1) : active),
    });
    expect(await whatWriteDid(write, facts(), evidenceOf(oneSig))).toEqual({
      did: "unknown",
      reason: "proof-unverified",
    });
    expect(await whatWriteDid(write, facts(), unavailableEvidence(oneSig))).toEqual({
      did: "unknown",
      reason: "proof-unverified",
    });

    // Walk starts after the write's block
    const lateWalk = peerChain({ startHeight: 74934, blockCount: 4 });
    expect(await whatWriteDid(write, facts(), unavailableEvidence(lateWalk))).toEqual({
      did: "unknown",
      reason: "evidence-unavailable",
    });
  });

  it("does not trust a peer write's address before the record is proven", async () => {
    const chain = peerChain({ metadata: META_OBJ });
    const item = chain.tree.items[0]!;
    const goodRow = clone(ROW_B);
    (goodRow.content as Record<string, unknown>).nonce = "28";
    const forged = expectedPeerWrite(
      { writer: OWNER, logicalAddress: item.logicalAddress, record: RECORD_B },
      cellFromChain(chain, { nativeAddress: OTHER_NATIVE }),
      goodRow,
      terms(chain),
    )!;
    const f = facts({ row: goodRow });
    expect(await whatWriteDid(forged, f, unavailableEvidence(chain))).toEqual({
      did: "done",
      block: 74933,
      reason: "receipt-not-final",
    });
    expect(await whatWriteDid(forged, f, evidenceOf(chain))).toEqual({
      did: "unknown",
      reason: "address-invalid",
    });
  });

  it("does not trust a peer write's transaction before the record is proven", async () => {
    const chain = peerChain({ metadata: META_OBJ });
    const item = chain.tree.items[0]!;
    const goodRow = clone(ROW_B);
    (goodRow.content as Record<string, unknown>).nonce = "28";
    const forged = expectedPeerWrite(
      { writer: OWNER, logicalAddress: item.logicalAddress, record: RECORD_B },
      cellFromChain(chain, { createdByTx: OTHER_TX, latestMutationTx: OTHER_TX }),
      goodRow,
      terms(chain),
    )!;
    const f = facts({ row: goodRow });
    expect(await whatWriteDid(forged, f, unavailableEvidence(chain))).toEqual({
      did: "unknown",
      reason: "evidence-unavailable",
    });
    expect(await whatWriteDid(forged, f, evidenceOf(chain))).toEqual({
      did: "unknown",
      reason: "evidence-unavailable",
    });
  });

  it("does not trust a peer write's metadata before the record is proven", async () => {
    const chain = peerChain({ metadata: META_OBJ });
    const item = chain.tree.items[0]!;
    const goodRow = clone(ROW_B);
    (goodRow.content as Record<string, unknown>).nonce = "28";
    const forged = expectedPeerWrite(
      { writer: OWNER, logicalAddress: item.logicalAddress, record: RECORD_B },
      cellFromChain(chain, { metadataHash: OTHER_META_HASH }),
      goodRow,
      terms(chain),
    )!;
    const f = facts({ row: goodRow });
    expect(await whatWriteDid(forged, f, unavailableEvidence(chain))).toEqual({
      did: "done",
      block: 74933,
      reason: "receipt-not-final",
    });
    expect(await whatWriteDid(forged, f, evidenceOf(chain))).toEqual({
      did: "unknown",
      reason: "execution-mismatch",
    });
  });

  it("does not trust a peer write's number before the record is proven", async () => {
    const chain = peerChain({ metadata: META_OBJ });
    const item = chain.tree.items[0]!;
    const goodRow = clone(ROW_B);
    (goodRow.content as Record<string, unknown>).nonce = "28";
    const forgedNonceRow = clone(goodRow);
    (forgedNonceRow.content as Record<string, unknown>).nonce = "99";
    const forged = expectedPeerWrite(
      { writer: OWNER, logicalAddress: item.logicalAddress, record: RECORD_B },
      cellFromChain(chain),
      forgedNonceRow,
      terms(chain),
    )!;
    expect(await whatWriteDid(forged, facts({ row: forgedNonceRow }), unavailableEvidence(chain))).toEqual({
      did: "done",
      block: 74933,
      reason: "receipt-not-final",
    });
    expect(await whatWriteDid(forged, facts({ row: goodRow }), evidenceOf(chain))).toEqual({
      did: "unknown",
      reason: "evidence-contradictory",
    });
  });

  it("refuses wrong proof modes and lying packet values", async () => {
    const chain = peerChain();
    const write = ownWrite(chain, ROW_B, HASH_B, sameBlock.writes.B.nonce);

    // write-receipt mode refused by verifyStateEvidence
    const wrongMode: StateEvidenceEvaluationInput = {
      ...chain.input,
      expect: { ...chain.input.expect, mode: "write-receipt" },
      packet: { ...chain.input.packet, mode: "write-receipt" },
    };
    expect(await whatWriteDid(write, facts(), evidenceOf(chain, wrongMode))).toEqual({
      did: "unknown",
      reason: "scope-invalid",
    });

    // Lying cell content hash and matching bytes in packet vs proven raw entry
    const realItem = chain.tree.items[0]!;
    const otherChain = peerChain({ value: RECORD_OTHER });
    const lyingWrite = ownWrite(otherChain, ROW_B, HASH_B, sameBlock.writes.B.nonce, {
      valueHash: realItem.record.dataHash,
    });
    const lyingInput = withCell(
      otherChain,
      cellFromChain(otherChain, { valueHash: realItem.record.dataHash, valueBytes: realItem.valueBytes }),
    );
    expect(await whatWriteDid(lyingWrite, facts(), evidenceOf(otherChain, lyingInput))).toEqual({
      did: "unknown",
      reason: "evidence-contradictory",
    });

    // Absent proof stops at done
    const absentInput: StateEvidenceEvaluationInput = {
      ...chain.input,
      packet: { ...chain.input.packet, value: { status: "absent", proofs: [] } },
    };
    expect(await whatWriteDid(write, facts(), evidenceOf(chain, absentInput))).toEqual({
      did: "done",
      block: 74933,
      reason: "receipt-not-final",
    });

    // Contradictory packet flag refused by verifyStateEvidence
    const contradictoryInput: StateEvidenceEvaluationInput = {
      ...chain.input,
      packet: { ...chain.input.packet, contradictory: true },
    };
    expect(await whatWriteDid(write, facts(), evidenceOf(chain, contradictoryInput))).toEqual({
      did: "unknown",
      reason: "evidence-contradictory",
    });

    // Non-JSON encoding refused by verifyStateEvidence
    const binaryChain = peerChain({ encoding: "binary" });
    const binaryWrite = ownWrite(binaryChain, ROW_B, HASH_B, sameBlock.writes.B.nonce);
    expect(await whatWriteDid(binaryWrite, facts(), evidenceOf(binaryChain))).toEqual({
      did: "unknown",
      reason: "unsupported-capability",
    });

    // Different expect.chain refused by verifyStateEvidence
    const expectOtherChain: StateEvidenceEvaluationInput = {
      ...chain.input,
      expect: { ...chain.input.expect, chain: { genesisHash: sha256Hex("other"), chainId: 9 } },
    };
    expect(await whatWriteDid(write, facts(), evidenceOf(chain, expectOtherChain))).toEqual({
      did: "unknown",
      reason: "wrong-chain",
    });

    // Two cells stops at done
    const twoCellsInput: StateEvidenceEvaluationInput = {
      ...chain.input,
      packet: {
        ...chain.input.packet,
        value: { status: "present", cells: [cellFromChain(chain), cellFromChain(chain)] },
      },
    };
    expect(await whatWriteDid(write, facts(), evidenceOf(chain, twoCellsInput))).toEqual({
      did: "done",
      block: 74933,
      reason: "receipt-not-final",
    });
  });

  it("never says stored with the product defaults", async () => {
    expect(MAX_WRITE_PROOF_AGE_MS).toBe(1_800_000);
    expect(RELEASE_BLOCKS).toEqual([]);
    const actual = await vi.importActual<typeof import("../../src/substrate/evidence/types.js")>(
      "../../src/substrate/evidence/types.js",
    );
    expect(actual.PHASE1_PROFILE_REVISION).toBeNull();
    const saved = profile.revision;
    profile.revision = actual.PHASE1_PROFILE_REVISION;
    try {
      const chain = peerChain();
      const write = ownWrite(chain, ROW_B, HASH_B, sameBlock.writes.B.nonce);
      const trust = startFor(
        { genesisHash: chain.genesisHash, chainId: chain.chainId },
        chain.trust.signing,
        null,
      );
      expect(trust.checkpoint).toBeNull();
      expect(write.profileRevision).toBe("");
      expect(await whatWriteDid(write, facts(), { ...evidenceOf(chain), trust })).toEqual({
        did: "unknown",
        reason: "proof-unverified",
      });
      expect(await whatWriteDid(write, facts(), evidenceOf(chain))).toEqual({
        did: "unknown",
        reason: "unsupported-profile",
      });
    } finally {
      profile.revision = saved;
    }
  });
});
