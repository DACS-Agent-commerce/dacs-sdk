import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import { logicalToStorageProgramName } from "../../src/canonical/addressing.js";
import { sha256Hex } from "../../src/canonical/hash.js";
import { demosSignedTransactionProofHash } from "../../src/substrate/demosWriteEvidence.js";
import type { DemosWriteJournalRecord } from "../../src/substrate/demosWriteJournal.js";
import type {
  BlockHeaderRef,
  EvidencePolicyLimits,
  StateCell,
  StatePoint,
  SupportedEvidenceKind,
  TrustedClockReading,
  ValidatorEvidence,
} from "../../src/substrate/evidence/contract.js";
import {
  MAX_WRITE_PROOF_AGE_MS,
  expectedOwnWrite,
  whatWriteDid,
} from "../../src/substrate/evidence/receipt.js";
import type {
  SentWrite,
  WriteFacts,
  WriteTerms,
} from "../../src/substrate/evidence/receipt.js";

// The source sets no profile revision, so the examples name one of their own.
const profile = vi.hoisted(() => ({ revision: "example-revision" as string | null }));
vi.mock("../../src/substrate/evidence/types.js", async (original) => ({
  ...await original<typeof import("../../src/substrate/evidence/types.js")>(),
  get PHASE1_PROFILE_REVISION() { return profile.revision; },
}));

interface SameNonceSameBlockFixture {
  sender: string;
  writes: {
    A: { hash: string; nonce: number; amountOs: string };
    B: { hash: string; nonce: number; amountOs: string };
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
  neverSeen: {
    hash: string;
    B1: { getTransactionStatus: unknown; getTxByHash: unknown };
  };
}

interface LateFixture {
  writes: { L: { hash: string; nonce: number } };
  rounds: { B1: { L: { getTransactionStatus: unknown; getTxByHash: unknown } } };
}

interface ReadOnlyErrorsFixture {
  returned: {
    getTransactionStatusEmptyHash: unknown;
    getTxByHashEmptyHash: unknown;
  };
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

const CHAIN = { genesisHash: sha256Hex("genesis"), chainId: 7 };
const LIST = sha256Hex("validator list");
const LOGICAL = "dacs1:vet:example";
const PROGRAM = logicalToStorageProgramName(LOGICAL);
const NATIVE = `stor-${"1a".repeat(20)}`;
const OTHER_NATIVE = `stor-${"2b".repeat(20)}`;
const OTHER_ACCOUNT = `0x${"cd".repeat(32)}`;
const VALUE_HASH = sha256Hex("{\"example\":true}");
const OTHER_VALUE_HASH = sha256Hex("{\"example\":false}");
const METADATA_HASH = sha256Hex("{\"meta\":1}");
const OTHER_METADATA_HASH = sha256Hex("{\"meta\":2}");
const OTHER_TX = sha256Hex("another transaction");
const BLOCK_74933_MS = sameBlock.block74933.content.timestamp * 1000;

const BLOCK_74933 = {
  height: sameBlock.block74933.number,
  transactions: sameBlock.block74933.content.ordered_transactions,
};

const ROW_A = sameBlock.rounds.B40.A.getTxByHash;
const ROW_B = sameBlock.rounds.B40.B.getTxByHash;
const STATUS_A = sameBlock.rounds.B40.A.getTransactionStatus;
const STATUS_B = sameBlock.rounds.B40.B.getTransactionStatus;
const NODE2_CONFIRMED_HASH = "330dcf1dac0839ebc138d5e2a0db6db7b9567d769c8d4bd987b0d72d7d905918";
const NODE2_FAILED_HASH = "85b8fcdcee48822742a39e1b9877f5e2f8dde36430e8e486e3a8b0c9a7744cbd";

const clone = <T>(value: T): T => structuredClone(value);

const blockHash = (height: number): string => sha256Hex(`block ${height}`);
const header = (height: number): BlockHeaderRef => ({
  height,
  hash: blockHash(height),
  parentHash: blockHash(height - 1),
  stateRoot: sha256Hex(`state ${height}`),
  timestampMs: BLOCK_74933_MS + (height - 74933) * 10_000,
  validatorSetHash: LIST,
});

const walk = (first: number, state: number, anchor: number, chain = CHAIN): StatePoint => ({
  chain: { ...chain },
  stateBlock: header(state),
  anchorBlock: header(anchor),
  checkpoint: { height: first, hash: blockHash(first), validatorSetHash: LIST },
  history: Array.from({ length: anchor - first + 1 }, (_, index) => header(first + index)),
  finalityProofHash: sha256Hex("finality proof"),
});

const validators = (): ValidatorEvidence => {
  const roster = {
    setHash: LIST,
    quorumWeight: 3,
    members: ["one", "two", "three", "four"].map((id) => ({
      id,
      publicKey: sha256Hex(`member ${id}`),
      weight: 1,
    })),
  };
  return { pinnedRoster: roster, activeRoster: roster, transitions: [] };
};

const limits = (): EvidencePolicyLimits => ({
  maxPacketBytes: 1_048_576,
  maxHistoryBlocks: 256,
  maxRosterTransitions: 16,
  maxSelectedKeys: 64,
  freshness: { maxAgeMs: MAX_WRITE_PROOF_AGE_MS, maxFutureSkewMs: 5_000 },
});

const clock = (): TrustedClockReading => ({
  evaluatedAtMs: BLOCK_74933_MS + 60_000,
  clockUncertaintyMs: 1_000,
  floorHeight: 74930,
  floorHash: blockHash(74930),
});

const terms = (kind: SupportedEvidenceKind = "vet-receipt"): WriteTerms => ({
  chain: { ...CHAIN },
  kind,
});

function journalEntry(
  row: Record<string, unknown>,
  txHash: string,
  nonce: number,
  overrides: Partial<DemosWriteJournalRecord> = {},
): DemosWriteJournalRecord {
  return {
    writeId: "write-1",
    generation: 1,
    kind: "immutable",
    operation: "create",
    stage: "broadcast-intent",
    logicalName: LOGICAL,
    programName: PROGRAM,
    owner: sameBlock.sender,
    nativeAddress: NATIVE,
    valueHash: VALUE_HASH,
    nonce,
    txRef: txHash,
    signedTransactionHash: demosSignedTransactionProofHash(row),
    updatedAt: BLOCK_74933_MS,
    ...overrides,
  };
}

function ownWrite(
  row: Record<string, unknown>,
  txHash: string,
  nonce: number,
  overrides: Partial<DemosWriteJournalRecord> = {},
): Readonly<SentWrite> {
  const built = expectedOwnWrite(journalEntry(row, txHash, nonce, overrides), terms());
  if (built === null) throw new Error("expected write was null");
  return built;
}

function handBuiltPeerWrite(
  txHash: string,
  nonce: number,
  overrides: Partial<SentWrite> = {},
): Readonly<SentWrite> {
  return {
    contractVersion: "1",
    profileRevision: profile.revision ?? "",
    chain: { ...CHAIN },
    kind: "vet-receipt",
    operation: "create",
    writer: sameBlock.sender,
    logicalAddress: LOGICAL,
    nativeAddress: NATIVE,
    expectedProgramName: PROGRAM,
    contentHash: VALUE_HASH,
    nonce,
    transactionHash: txHash,
    ...overrides,
  };
}

function matchingCell(txHash: string, overrides: Partial<StateCell> = {}): StateCell {
  return {
    key: NATIVE,
    valueHash: VALUE_HASH,
    owner: sameBlock.sender,
    programName: PROGRAM,
    nativeAddress: NATIVE,
    createdByTx: txHash,
    latestMutationTx: txHash,
    visibility: "public",
    ...overrides,
  };
}

function baseFacts(overrides: Partial<WriteFacts> = {}): WriteFacts {
  return {
    status: STATUS_B,
    row: ROW_B,
    execution: BLOCK_74933,
    finalResultFrom: "not-active",
    limits: limits(),
    clock: clock(),
    ...overrides,
  };
}

describe("write receipt evaluation", () => {
  it("reports a confirmed write in a checked block as done", () => {
    const write = ownWrite(ROW_B, sameBlock.writes.B.hash, sameBlock.writes.B.nonce);
    const statement = whatWriteDid(write, baseFacts());
    expect(statement).toEqual({ did: "done", block: 74933, reason: "receipt-not-final" });
    expect(Object.isFrozen(statement)).toBe(true);
  });

  it("reports a listed write with a failed record as included and failed", () => {
    const write = ownWrite(ROW_A, sameBlock.writes.A.hash, sameBlock.writes.A.nonce);
    const statement = whatWriteDid(write, baseFacts({ status: STATUS_A, row: ROW_A }));
    expect(statement).toEqual({
      did: "included",
      ran: "failed",
      block: 74933,
      reason: "execution-failed",
    });
  });

  it("keeps a write unknown until a checked block lists it", () => {
    const writeB = ownWrite(ROW_B, sameBlock.writes.B.hash, sameBlock.writes.B.nonce);
    expect(whatWriteDid(writeB, baseFacts({ execution: null }))).toEqual({
      did: "unknown",
      reason: "evidence-unavailable",
    });

    const cases = [
      {
        hash: pending.write.hash,
        nonce: pending.write.nonce,
        status: pending.rounds.B1.getTransactionStatus,
        row: pending.rounds.B1.getTxByHash,
      },
      {
        hash: pending.write.hash,
        nonce: pending.write.nonce,
        status: pending.rounds.B36.getTransactionStatus,
        row: pending.rounds.B36.getTxByHash,
      },
      {
        hash: pending.neverSeen.hash,
        nonce: pending.write.nonce,
        status: pending.neverSeen.B1.getTransactionStatus,
        row: pending.neverSeen.B1.getTxByHash,
      },
      {
        hash: late.writes.L.hash,
        nonce: late.writes.L.nonce,
        status: late.rounds.B1.L.getTransactionStatus,
        row: late.rounds.B1.L.getTxByHash,
      },
    ];
    for (const item of cases) {
      const write = handBuiltPeerWrite(item.hash, item.nonce);
      expect(
        whatWriteDid(write, baseFacts({ status: item.status, row: item.row, execution: BLOCK_74933 })),
      ).toEqual({ did: "unknown", reason: "evidence-unavailable" });
    }
  });

  it("does not take an included status as the result", () => {
    const write = ownWrite(ROW_B, sameBlock.writes.B.hash, sameBlock.writes.B.nonce);
    const cases = [
      { status: STATUS_B, row: null },
      { status: STATUS_B, row: { result: 500 } },
      { status: STATUS_B, row: undefined },
      { status: { state: "pending" }, row: null },
      { status: { state: "finalized" }, row: null },
      {
        status: readOnlyErrors.returned.getTransactionStatusEmptyHash,
        row: readOnlyErrors.returned.getTxByHashEmptyHash,
      },
    ];
    for (const item of cases) {
      expect(whatWriteDid(write, baseFacts({ status: item.status, row: item.row }))).toEqual({
        did: "included",
        ran: "not-known",
        block: 74933,
        reason: "receipt-not-final",
      });
    }
  });

  it("keeps a write unknown when the answers disagree", () => {
    const write = ownWrite(ROW_B, sameBlock.writes.B.hash, sameBlock.writes.B.nonce);
    const rowOtherHeight = { ...clone(ROW_B), blockNumber: 74934 };
    const rowNoHeight = clone(ROW_B);
    delete rowNoHeight.blockNumber;

    const node2Row = node2Records.getTxByHash[NODE2_CONFIRMED_HASH]!.response;
    const node2Status = node2Records.getTransactionStatus[NODE2_CONFIRMED_HASH]!.response;
    const node2FailedRow = node2Records.getTxByHash[NODE2_FAILED_HASH]!.response;
    const node2Write = handBuiltPeerWrite(NODE2_CONFIRMED_HASH, 28, {
      writer: String((node2Row.content as Record<string, unknown>).from),
    });

    const cases = [
      baseFacts({
        execution: {
          height: 74933,
          transactions: [sameBlock.writes.B.hash, sameBlock.writes.B.hash],
        },
      }),
      baseFacts({ status: { state: "included", blockNumber: 74934 } }),
      baseFacts({ status: { state: "failed", blockNumber: 74934 } }),
      baseFacts({ row: rowOtherHeight }),
      baseFacts({ row: rowNoHeight }),
      baseFacts({ row: ROW_A }),
      baseFacts({ status: { state: "failed", blockNumber: 74933 } }),
    ];
    for (const facts of cases) {
      expect(whatWriteDid(write, facts)).toEqual({
        did: "unknown",
        reason: "evidence-contradictory",
      });
    }
    expect(
      whatWriteDid(
        node2Write,
        baseFacts({
          status: node2Status,
          row: node2FailedRow,
          execution: { height: 498447, transactions: [NODE2_CONFIRMED_HASH] },
        }),
      ),
    ).toEqual({ did: "unknown", reason: "evidence-contradictory" });

    const peer = handBuiltPeerWrite(sameBlock.writes.B.hash, sameBlock.writes.B.nonce);
    expect(
      whatWriteDid(peer, baseFacts({ row: { ...clone(ROW_B), hash: OTHER_TX } })),
    ).toEqual({ did: "unknown", reason: "evidence-contradictory" });
  });

  it("refuses a record with other signed content or another sender", () => {
    const write = ownWrite(ROW_B, sameBlock.writes.B.hash, sameBlock.writes.B.nonce);
    const changedAmount = clone(ROW_B);
    (changedAmount.content as Record<string, unknown>).amount = 1000000000;
    expect(whatWriteDid(write, baseFacts({ row: changedAmount }))).toEqual({
      did: "unknown",
      reason: "evidence-contradictory",
    });

    const unreadableRow = clone(ROW_B);
    unreadableRow.content = "invalid";
    expect(whatWriteDid(write, baseFacts({ row: unreadableRow }))).toEqual({
      did: "unknown",
      reason: "evidence-contradictory",
    });

    const peer = handBuiltPeerWrite(sameBlock.writes.B.hash, sameBlock.writes.B.nonce);
    expect(whatWriteDid(peer, baseFacts())).toEqual({
      did: "done",
      block: 74933,
      reason: "receipt-not-final",
    });

    const otherSender = clone(ROW_B);
    (otherSender.content as Record<string, unknown>).from = OTHER_ACCOUNT;
    expect(whatWriteDid(peer, baseFacts({ row: otherSender }))).toEqual({
      did: "unknown",
      reason: "evidence-contradictory",
    });

    const otherNonce = clone(ROW_B);
    (otherNonce.content as Record<string, unknown>).nonce = "10";
    expect(whatWriteDid(peer, baseFacts({ row: otherNonce }))).toEqual({
      did: "unknown",
      reason: "evidence-contradictory",
    });
  });

  it("leaves the result open while the final-result rule is active or not stated", () => {
    const write = ownWrite(ROW_B, sameBlock.writes.B.hash, sameBlock.writes.B.nonce);
    expect(whatWriteDid(write, baseFacts({ finalResultFrom: null }))).toEqual({
      did: "included",
      ran: "not-known",
      block: 74933,
      reason: "receipt-not-final",
    });
    expect(whatWriteDid(write, baseFacts({ finalResultFrom: 74933 }))).toEqual({
      did: "included",
      ran: "not-known",
      block: 74933,
      reason: "receipt-not-final",
    });
    expect(whatWriteDid(write, baseFacts({ finalResultFrom: 74934 }))).toEqual({
      did: "done",
      block: 74933,
      reason: "receipt-not-final",
    });
  });

  it("stops at done when the stored record is not proven", () => {
    const write = ownWrite(ROW_B, sameBlock.writes.B.hash, sameBlock.writes.B.nonce);
    const cell = matchingCell(sameBlock.writes.B.hash);
    for (const point of [walk(74930, 74933, 74934), walk(74930, 74937, 74938)]) {
      expect(
        whatWriteDid(write, baseFacts({ cell, point, validators: validators() })),
      ).toEqual({ did: "done", block: 74933, reason: "proof-unverified" });
    }
  });

  it("keeps a write unknown when the stored record has another owner, address or content", () => {
    const write = ownWrite(ROW_B, sameBlock.writes.B.hash, sameBlock.writes.B.nonce, {
      metadataHash: METADATA_HASH,
    });
    const point = walk(74930, 74933, 74934);
    const cases: Array<{ cell: StateCell; reason: string }> = [
      {
        cell: matchingCell(sameBlock.writes.B.hash, { owner: OTHER_ACCOUNT, metadataHash: METADATA_HASH }),
        reason: "address-invalid",
      },
      {
        cell: matchingCell(sameBlock.writes.B.hash, { nativeAddress: OTHER_NATIVE, metadataHash: METADATA_HASH }),
        reason: "address-invalid",
      },
      {
        cell: matchingCell(sameBlock.writes.B.hash, { programName: "other-program", metadataHash: METADATA_HASH }),
        reason: "address-invalid",
      },
      {
        cell: matchingCell(sameBlock.writes.B.hash, { valueHash: OTHER_VALUE_HASH, metadataHash: METADATA_HASH }),
        reason: "execution-mismatch",
      },
      {
        cell: matchingCell(sameBlock.writes.B.hash, { metadataHash: OTHER_METADATA_HASH }),
        reason: "execution-mismatch",
      },
    ];
    for (const item of cases) {
      expect(
        whatWriteDid(write, baseFacts({ cell: item.cell, point, validators: validators() })),
      ).toEqual({ did: "unknown", reason: item.reason });
    }
  });

  it("does not count a stored record that names another write", () => {
    const createWrite = ownWrite(ROW_B, sameBlock.writes.B.hash, sameBlock.writes.B.nonce, {
      operation: "create",
    });
    const updateWrite = ownWrite(ROW_B, sameBlock.writes.B.hash, sameBlock.writes.B.nonce, {
      operation: "update",
    });
    const point = walk(74930, 74933, 74934);
    expect(
      whatWriteDid(
        updateWrite,
        baseFacts({
          cell: matchingCell(sameBlock.writes.B.hash, { latestMutationTx: OTHER_TX }),
          point,
          validators: validators(),
        }),
      ),
    ).toEqual({ did: "done", block: 74933, reason: "receipt-not-final" });
    expect(
      whatWriteDid(
        createWrite,
        baseFacts({
          cell: matchingCell(sameBlock.writes.B.hash, { createdByTx: OTHER_TX }),
          point,
          validators: validators(),
        }),
      ),
    ).toEqual({ did: "done", block: 74933, reason: "receipt-not-final" });
  });

  it("keeps a failed write unknown when a stored record names it", () => {
    const write = ownWrite(ROW_A, sameBlock.writes.A.hash, sameBlock.writes.A.nonce);
    expect(
      whatWriteDid(
        write,
        baseFacts({
          status: STATUS_A,
          row: ROW_A,
          cell: matchingCell(sameBlock.writes.A.hash),
        }),
      ),
    ).toEqual({ did: "unknown", reason: "evidence-contradictory" });
  });

  it("passes on the reason for an unknown kind and another chain", () => {
    const unknownKind = expectedOwnWrite(
      journalEntry(ROW_B, sameBlock.writes.B.hash, sameBlock.writes.B.nonce),
      terms("verify-result" as SupportedEvidenceKind),
    );
    expect(unknownKind).not.toBeNull();
    expect(whatWriteDid(unknownKind!, baseFacts())).toEqual({
      did: "unknown",
      reason: "unsupported-kind",
    });

    const write = ownWrite(ROW_B, sameBlock.writes.B.hash, sameBlock.writes.B.nonce);
    const otherChain = { genesisHash: sha256Hex("other genesis"), chainId: 9 };
    expect(
      whatWriteDid(write, baseFacts({ point: walk(74930, 74933, 74934, otherChain) })),
    ).toEqual({ did: "unknown", reason: "wrong-chain" });
  });

  it("builds no expected write from an unsigned entry or a transfer", () => {
    const noTxRef = journalEntry(ROW_B, sameBlock.writes.B.hash, sameBlock.writes.B.nonce, {
      txRef: undefined,
    });
    const noSignedHash = journalEntry(ROW_B, sameBlock.writes.B.hash, sameBlock.writes.B.nonce, {
      signedTransactionHash: undefined,
    });
    const transfer = journalEntry(ROW_B, sameBlock.writes.B.hash, sameBlock.writes.B.nonce, {
      operation: "transfer",
    });
    expect(expectedOwnWrite(noTxRef, terms())).toBeNull();
    expect(expectedOwnWrite(noSignedHash, terms())).toBeNull();
    expect(expectedOwnWrite(transfer, terms())).toBeNull();
  });

  it("takes an own write from the saved entry and not from its stage", () => {
    const signedHash = demosSignedTransactionProofHash(ROW_B);
    const entry = journalEntry(ROW_B, sameBlock.writes.B.hash, sameBlock.writes.B.nonce, {
      stage: "canonical-confirmed",
      metadataHash: METADATA_HASH,
      blockNumber: 74933,
      blockHash: blockHash(74933),
      blockTimestamp: BLOCK_74933_MS,
      finalityProof: "proof",
      finalityProofHash: sha256Hex("proof"),
      nativeRead: {
        owner: OTHER_ACCOUNT,
        programName: "other-program",
        valueHash: OTHER_VALUE_HASH,
        metadataHash: OTHER_METADATA_HASH,
        observedAt: BLOCK_74933_MS,
      },
    });
    const write = expectedOwnWrite(entry, terms());
    expect(write).toEqual({
      contractVersion: "1",
      profileRevision: "example-revision",
      chain: { ...CHAIN },
      kind: "vet-receipt",
      operation: "create",
      writer: sameBlock.sender,
      logicalAddress: LOGICAL,
      nativeAddress: NATIVE,
      expectedProgramName: PROGRAM,
      contentHash: VALUE_HASH,
      metadataHash: METADATA_HASH,
      nonce: sameBlock.writes.B.nonce,
      transactionHash: sameBlock.writes.B.hash,
      signedTransactionHash: signedHash,
    });
    expect(
      whatWriteDid(write!, baseFacts({ status: undefined, row: undefined, execution: null })),
    ).toEqual({ did: "unknown", reason: "evidence-unavailable" });
  });

  it("does not count a stored record from before the block of the write", () => {
    const write = ownWrite(ROW_B, sameBlock.writes.B.hash, sameBlock.writes.B.nonce);
    expect(
      whatWriteDid(
        write,
        baseFacts({
          cell: matchingCell(sameBlock.writes.B.hash),
          point: walk(74930, 74932, 74933),
          validators: validators(),
        }),
      ),
    ).toEqual({ did: "done", block: 74933, reason: "receipt-not-final" });
  });

  it("keeps the write proof age limit at thirty minutes and refuses when no profile is set", async () => {
    expect(MAX_WRITE_PROOF_AGE_MS).toBe(1_800_000);
    const actual = await vi.importActual<typeof import("../../src/substrate/evidence/types.js")>(
      "../../src/substrate/evidence/types.js",
    );
    const saved = profile.revision;
    profile.revision = actual.PHASE1_PROFILE_REVISION;
    try {
      const write = ownWrite(ROW_B, sameBlock.writes.B.hash, sameBlock.writes.B.nonce);
      expect(write.profileRevision).toBe("");
      expect(whatWriteDid(write, baseFacts())).toEqual({
        did: "unknown",
        reason: "unsupported-profile",
      });
    } finally {
      profile.revision = saved;
    }
  });
});
