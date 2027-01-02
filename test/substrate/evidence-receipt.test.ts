import { PHASE1_POLICY } from "../../src/ingress/v1/profile/policy.js";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import { logicalToStorageProgramName } from "../../src/canonical/addressing.js";
import { sha256Hex } from "../../src/canonical/hash.js";
import { canonicalize } from "../../src/canonical/jcs.js";
import * as DemosAdapterModule from "../../src/substrate/DemosAdapter.js";
import * as demosNodeAnswers from "../../src/substrate/demosNodeAnswers.js";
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
import { stateFactsFromRaw, verifyStateEvidence } from "../../src/substrate/evidence/state.js";
import {
  FIXTURE_PROFILE_REVISION,
  FIXTURE_TX_B,
  buildSignedChain,
  makeTree,
  makeValidators,
} from "./fixtures/evidence-state/builder.js";
import type { BuildChainOptions, FixtureTree, MutableChain } from "./fixtures/evidence-state/builder.js";

// Use a fixture revision independent of the active policy, including the absent-profile case.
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

function withCells(chain: MutableChain, cells: StateCell[]): StateEvidenceEvaluationInput {
  return {
    ...chain.input,
    packet: {
      ...chain.input.packet,
      value: { status: "present", cells },
    },
  };
}

const withCell = (chain: MutableChain, cell: StateCell): StateEvidenceEvaluationInput => withCells(chain, [cell]);

/** The recorded block's transactions at its height, and at `height` no list at all. */
const unreadableAt = (height: number) => (at: number): string[] =>
  at === height ? undefined as unknown as string[] : at === BLOCK_74933_HEIGHT ? BLOCK_74933_TXS : [];

/** Lists the recorded transactions at their height and `hash` at `height`. */
const listedAt = (height: number, hash: string) => (at: number): string[] =>
  [...(at === BLOCK_74933_HEIGHT ? BLOCK_74933_TXS : []), ...(at === height ? [hash] : [])];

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
  txsAt?: (height: number) => string[];
  omitCreatedByTx?: boolean;
  omitLastModifiedByTx?: boolean;
  requireInlineValue?: boolean;
} = {}): MutableChain {
  const tree = makeTree(options.owner ?? OWNER, [
    {
      label: "peer-1",
      omitCreatedByTx: options.omitCreatedByTx,
      omitLastModifiedByTx: options.omitLastModifiedByTx,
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
    txsAt: options.txsAt,
    requireInlineValue: options.requireInlineValue,
  });
}

/** A chain whose stored record was made and last changed by another transaction. */
const otherChainOf = (options: Parameters<typeof peerChain>[0] = {}): MutableChain =>
  peerChain({ value: RECORD_OTHER, createdByTx: OTHER_TX, lastModifiedByTx: OTHER_TX, ...options });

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
      { status: Object.assign([], { state: "included", blockNumber: 5 }), row: null },
      { status: Object.assign([], { state: "failed", blockNumber: 5 }), row: null },
      { status: Object.assign([], { state: "unknown" }), row: null },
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

  it("matches every supported account spelling in a peer row and refuses foreign or unreadable names", async () => {
    const chain = peerChain();
    const hex = OWNER.slice(2);
    const otherHex = OTHER_ACCOUNT.slice(2);
    const ownSpellings = [OWNER, hex, `did:demos:agent:${hex}`];
    const foreignSpellings = [OTHER_ACCOUNT, otherHex, `did:demos:agent:${otherHex}`];
    const rowWithFrom = (from: string) => {
      const next = clone(ROW_B);
      (next.content as Record<string, unknown>).from = from;
      return next;
    };

    for (const writer of ownSpellings) {
      const peer = handBuiltPeerWrite(chain, HASH_B, sameBlock.writes.B.nonce, { writer });
      for (const from of ownSpellings) {
        const f = facts({ row: rowWithFrom(from) });
        expect(await whatWriteDid(peer, f, unavailableEvidence(chain))).toEqual({
          did: "done",
          block: 74933,
          reason: "receipt-not-final",
        });
        expect(await whatWriteDid(peer, f, evidenceOf(chain))).toEqual({
          did: "stored",
          block: 74933,
        });
      }
      for (const from of foreignSpellings) {
        expect(
          await whatWriteDid(peer, facts({ row: rowWithFrom(from) }), evidenceOf(chain)),
        ).toEqual({ did: "unknown", reason: "evidence-contradictory" });
      }
    }

    for (const writer of foreignSpellings) {
      const peer = handBuiltPeerWrite(chain, HASH_B, sameBlock.writes.B.nonce, { writer });
      for (const from of ownSpellings) {
        expect(
          await whatWriteDid(peer, facts({ row: rowWithFrom(from) }), evidenceOf(chain)),
        ).toEqual({ did: "unknown", reason: "evidence-contradictory" });
      }
    }

    for (const unreadable of [
      "",
      ` ${OWNER}`,
      `did:demos:agent:${hex.toUpperCase()}`,
      `did:demos:agent:${hex}?key=1`,
      "not-an-account",
    ]) {
      const peer = handBuiltPeerWrite(chain, HASH_B, sameBlock.writes.B.nonce, { writer: unreadable });
      expect(
        await whatWriteDid(peer, facts({ row: rowWithFrom(unreadable) }), unavailableEvidence(chain)),
      ).toEqual({ did: "unknown", reason: "evidence-contradictory" });
    }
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

  it("waits for an outstanding block result even with a confirmed row", async () => {
    const chain = peerChain({ value: RECORD_B, createdByTx: HASH_B, lastModifiedByTx: HASH_B });
    const write = ownWrite(chain, ROW_B, HASH_B, sameBlock.writes.B.nonce);
    const status = { state: "included", blockNumber: 74933, checkedThroughBlock: 74933, resultCommittedInBlock: null };
    const pending = { did: "unknown", reason: "receipt-not-final" };
    expect(await whatWriteDid(write, facts({ status }), evidenceOf(chain))).toEqual(pending);
    expect(await whatWriteDid(write, facts({ status, finalResultFrom: 74934 }), unavailableEvidence(chain))).toEqual(pending);
    expect(
      await whatWriteDid(write, facts({ status: { ...status, blockNumber: 74934, checkedThroughBlock: 74934 } }), evidenceOf(chain)),
    ).toEqual(pending);
    const committed = { ...status, checkedThroughBlock: 74934, resultCommittedInBlock: 74934 };
    expect(await whatWriteDid(write, facts({ status: committed }), evidenceOf(chain))).toEqual({ did: "stored", block: 74933 });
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
    const cellOther = cellFromChain(chain, { createdByTx: OTHER_TX, latestMutationTx: OTHER_TX });
    for (const cells of [[cellBoth], [cellCreatedOnly], [cellLatestOnly], [cellBoth, cellBoth], [cellOther, cellLatestOnly]]) {
      expect(
        await whatWriteDid(write, facts({ status: STATUS_A, row: ROW_A }), evidenceOf(chain, withCells(chain, cells))),
      ).toEqual({ did: "unknown", reason: "evidence-contradictory" });
    }
    expect(
      await whatWriteDid(write, facts({ status: STATUS_A, row: ROW_A }), evidenceOf(chain, withCells(chain, [cellOther, cellOther]))),
    ).toEqual({ did: "included", ran: "failed", block: 74933, reason: "execution-failed" });
  });

  it("reads past a block without a readable list and never counts it as listing the write", async () => {
    const chain = makeVetChain({ txsAt: unreadableAt(74932) });
    const write = ownWrite(chain, ROW_B, HASH_B, sameBlock.writes.B.nonce);
    expect(await whatWriteDid(write, facts(), unavailableEvidence(chain))).toEqual({
      did: "done",
      block: 74933,
      reason: "receipt-not-final",
    });
    expect(
      await whatWriteDid(write, facts(), unavailableEvidence(makeVetChain({ txsAt: unreadableAt(74933) }))),
    ).toEqual({ did: "unknown", reason: "evidence-unavailable" });
  });

  it("answers a damaged packet and never throws", async () => {
    const chain = peerChain();
    const write = ownWrite(chain, ROW_B, HASH_B, sameBlock.writes.B.nonce);
    const failed = ownWrite(chain, ROW_A, HASH_A, sameBlock.writes.A.nonce);
    const other = otherChainOf();
    type Change = (value: Record<string, unknown>) => unknown;
    const damage = (from: MutableChain, part: "input" | "raw", change: Change): WriteEvidence =>
      ({ ...evidenceOf(from), [part]: change({ ...from[part] }) }) as WriteEvidence;
    const packet = (change: object): Change => (input) =>
      ({ ...input, packet: { ...(input.packet as object), ...change } });
    const cells = (list: unknown): Change => packet({ value: { status: "present", cells: list } });
    const unreadable: Change[] = [
      () => null,
      (input) => ({ ...input, packet: null }),
      packet({ value: null }),
      packet({ value: [] }),
      packet({ value: { status: "gone", cells: [] } }),
      packet({ value: { status: "present" } }),
      cells(null),
      cells([null]),
      cells([cellFromChain(chain), null]),
    ];
    expect(await provenOtherRecord(write, evidenceOf(other))).toBe(true);
    for (const change of unreadable) {
      const evidence = damage(chain, "input", change);
      for (const [expected, answers] of [[write, facts()], [failed, facts({ status: STATUS_A, row: ROW_A })]] as const) {
        expect(await whatWriteDid(expected, answers, evidence)).toEqual({ did: "unknown", reason: "input-malformed" });
      }
      expect(await provenOtherRecord(write, damage(other, "input", change))).toBe(false);
    }
    const others: Array<["input" | "raw", Change]> = [
      ["input", (input) => ({ ...input, expect: null })],
      ["input", (input) => ({ ...input, limits: null })],
      ["input", (input) => ({ ...input, clock: null })],
      ["input", packet({ point: null })],
      ["input", packet({ validators: null })],
      ["input", cells([{}])],
      ["raw", () => null],
      ["raw", (raw) => ({ ...raw, blocks: null })],
      ["raw", (raw) => ({ ...raw, blocks: [null, null] })],
      ["raw", (raw) => ({ ...raw, validatorLists: [null] })],
      ["raw", (raw) => ({ ...raw, entries: null })],
      ["raw", (raw) => ({ ...raw, entries: [null] })],
      ["raw", (raw) => ({ ...raw, asOfBlock: null })],
    ];
    for (const [part, change] of others) {
      expect((await whatWriteDid(write, facts(), damage(chain, part, change))).did).toMatch(/^(unknown|done)$/);
      expect(await provenOtherRecord(write, damage(other, part, change))).toBe(false);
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
    const node2Row: Record<string, unknown> = { ...node2Records.getTxByHash[NODE2_CONFIRMED_HASH]!.response, hash: HASH_B };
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

    const failedRow: Record<string, unknown> = { ...clone(ROW_A), hash: HASH_B };
    const fromFailed = expectedPeerWrite(
      { writer: OWNER, logicalAddress: item.logicalAddress, record: nfdRecord },
      cell,
      failedRow,
      terms(chain),
    );
    expect(fromFailed).toMatchObject({
      operation: "create",
      transactionHash: HASH_B,
      nonce: sameBlock.writes.A.nonce,
    });
  });

  it("takes the other party's account and program name from the caller, not from the stored record", () => {
    const chain = peerChain();
    const { logicalAddress } = chain.tree.items[0]!;
    const served = cellFromChain(chain, { owner: OTHER_ACCOUNT, programName: "other-program" });
    const built = expectedPeerWrite({ writer: OWNER, logicalAddress, record: RECORD_B }, served, ROW_B, terms(chain));
    expect(built).toMatchObject({ writer: OWNER, expectedProgramName: logicalToStorageProgramName(logicalAddress) });
  });

  it("builds no write of the other party from a row of another transaction or without a stored record", () => {
    const chain = peerChain();
    const peer = { writer: OWNER, logicalAddress: chain.tree.items[0]!.logicalAddress, record: RECORD_B };
    const cell = cellFromChain(chain);
    expect(expectedPeerWrite(peer, cell, ROW_B, terms(chain))).not.toBeNull();
    for (const hash of [OTHER_TX, HASH_B.toUpperCase(), undefined]) {
      expect(expectedPeerWrite(peer, cell, { ...ROW_B, hash }, terms(chain))).toBeNull();
    }
    for (const damaged of [null, undefined, "cell", [cell]]) {
      expect(expectedPeerWrite(peer, damaged as unknown as StateCell, ROW_B, terms(chain))).toBeNull();
    }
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
    const otherContentChain = otherChainOf();
    const otherOwnerChain = otherChainOf({ value: RECORD_B, owner: OTHER_ACCOUNT });
    const damagedOther = damageSibling(otherContentChain);
    const otherAddrChain = makeVetChain({
      tree: makeTree(OWNER, [
        { label: "different-slot", value: RECORD_OTHER, createdByTx: OTHER_TX, lastModifiedByTx: OTHER_TX },
        { label: "other-leaf", value: { slot: 2 }, createdByTx: OTHER_TX, lastModifiedByTx: OTHER_TX },
      ]),
    });
    const wrongChain = otherChainOf();
    const write = ownWrite(expectedChain, ROW_B, HASH_B, sameBlock.writes.B.nonce);

    expect(await provenOtherRecord(write, evidenceOf(otherContentChain))).toBe(true);
    expect(await provenOtherRecord(write, evidenceOf(otherOwnerChain))).toBe(true);
    expect(await provenOtherRecord(write, evidenceOf(damagedOther))).toBe(false);
    expect(await provenOtherRecord(write, evidenceOf(otherContentChain, { ...otherContentChain.input, clock: undefined }))).toBe(false);
    expect(await provenOtherRecord(write, evidenceOf(expectedChain))).toBe(false);
    expect(await provenOtherRecord(write, evidenceOf(otherChainOf({ value: RECORD_B })))).toBe(false);
    expect(await provenOtherRecord(write, evidenceOf(otherChainOf({ isDeleted: true })))).toBe(false);
    expect(await provenOtherRecord(write, evidenceOf(otherAddrChain))).toBe(false);
    expect(
      await provenOtherRecord(
        { ...write, chain: { ...write.chain, chainId: 9 } },
        evidenceOf(otherContentChain),
      ),
    ).toBe(false);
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

  it("never calls a record that names the write another record", async () => {
    const nonce = sameBlock.writes.B.nonce;
    const stored = { did: "stored", block: 74933 };
    const own = peerChain();
    const didWriter = ownWrite(own, ROW_B, HASH_B, nonce, { owner: `did:demos:agent:${OWNER.slice(2)}` });
    expect(await whatWriteDid(didWriter, facts(), evidenceOf(own))).toEqual(stored);
    expect(await provenOtherRecord(didWriter, evidenceOf(own))).toBe(false);

    const uncomposed = { text: "e\u0301" };
    const uncomposedChain = peerChain({ value: uncomposed });
    const composedHash = { valueHash: sha256Hex(canonicalize(uncomposed)) };
    const uncomposedWrite = ownWrite(uncomposedChain, ROW_B, HASH_B, nonce, composedHash);
    expect(uncomposedWrite.contentHash).not.toBe(uncomposedChain.tree.items[0]!.record.dataHash);
    expect(await provenOtherRecord(uncomposedWrite, evidenceOf(uncomposedChain))).toBe(false);

    const write = ownWrite(own, ROW_B, HASH_B, nonce);
    const changedLater = peerChain({ value: RECORD_OTHER, lastModifiedByTx: OTHER_TX });
    expect(await whatWriteDid(write, facts(), evidenceOf(changedLater))).toEqual({
      did: "done",
      block: 74933,
      reason: "receipt-not-final",
    });
    expect(await provenOtherRecord(write, evidenceOf(changedLater))).toBe(false);
    expect(await provenOtherRecord(write, evidenceOf(peerChain({ value: RECORD_OTHER, createdByTx: OTHER_TX })))).toBe(false);
    expect(await provenOtherRecord(write, evidenceOf(peerChain({ value: RECORD_B, owner: OTHER_ACCOUNT })))).toBe(false);

    const item = own.tree.items[0]!;
    const served = cellFromChain(changedLater, { latestMutationTx: HASH_B });
    const peer = expectedPeerWrite({ writer: OWNER, logicalAddress: item.logicalAddress, record: RECORD_B }, served, ROW_B, terms(own))!;
    expect(await provenOtherRecord(peer, evidenceOf(changedLater))).toBe(false);
  });

  it("never calls the record before an update another record", async () => {
    const nonce = sameBlock.writes.B.nonce;
    const before = otherChainOf({ blockCount: 4 }); // state 74932, the update is listed in 74933
    const pendingUpdate = otherChainOf({ txsAt: () => [] });
    const after = otherChainOf();
    for (const chain of [before, pendingUpdate, after]) {
      const update = ownWrite(peerChain(), ROW_B, HASH_B, nonce, { operation: "update" });
      expect(await provenOtherRecord(update, evidenceOf(chain))).toBe(false);
    }
  });

  it("gives no other record while a create may still run or may have run", async () => {
    const write = ownWrite(peerChain(), ROW_B, HASH_B, sameBlock.writes.B.nonce);
    const answer = (options: Parameters<typeof otherChainOf>[0]): Promise<boolean> =>
      provenOtherRecord(write, evidenceOf(otherChainOf(options)));

    // The record's creator and last change stand before the block of the write, inside the walk or below it.
    expect(await answer({ blockCount: 9 })).toBe(true);
    expect(await answer({ blockCount: 9, txsAt: listedAt(74932, OTHER_TX) })).toBe(true);

    // No checked block at or below the proven state lists the write.
    expect(await answer({ txsAt: () => [] })).toBe(false);
    expect(await answer({ blockCount: 4 })).toBe(false);
    expect(await answer({ startHeight: 74934, blockCount: 4 })).toBe(false);

    // The record was made again, or changed, in the block of the write or later.
    for (const height of [74933, 74935, 74938]) {
      const made = { blockCount: 9, txsAt: listedAt(height, OTHER_TX) };
      expect(await answer(made)).toBe(false);
      expect(await answer({ ...made, createdByTx: FIXTURE_TX_B })).toBe(false);
      expect(await answer({ ...made, lastModifiedByTx: FIXTURE_TX_B })).toBe(false);
    }

    // A block whose list can't be read may hold any of them.
    for (const height of [74931, 74933, 74935]) {
      expect(await answer({ blockCount: 9, txsAt: unreadableAt(height) })).toBe(false);
    }

    // A write listed both before and after the record's block: the first listing counts.
    expect(await answer({
      blockCount: 9,
      txsAt: (h) => (h === 74931 || h === 74934 ? [HASH_B] : h === 74932 ? [OTHER_TX] : []),
    })).toBe(false);

    // A record that doesn't say which write made or last changed it.
    expect(await answer({ omitCreatedByTx: true })).toBe(false);
    expect(await answer({ omitLastModifiedByTx: true })).toBe(false);
  });

  it("reads each spelling of the writer's account or answers no", async () => {
    const hex = OWNER.slice(2);
    const chain = peerChain();
    const same = otherChainOf({ value: RECORD_B });
    const other = otherChainOf();
    const write = ownWrite(chain, ROW_B, HASH_B, sameBlock.writes.B.nonce);
    for (const writer of [OWNER, hex, `0x${hex.toUpperCase()}`, `did:demos:agent:${hex}`]) {
      expect(await provenOtherRecord({ ...write, writer }, evidenceOf(same))).toBe(false);
      expect(await provenOtherRecord({ ...write, writer }, evidenceOf(other))).toBe(true);
    }
    for (const writer of [
      "", ` ${OWNER}`, OWNER.slice(0, -1), `0x${OWNER}`, `DID:demos:agent:${hex}`, `did:demos:agent:${OWNER}`,
      `did:demos:agent:${hex.toUpperCase()}`, `did:demos:agent:${hex}?key=1`, `did%3Ademos%3Aagent%3A${hex}`,
    ]) {
      expect(await provenOtherRecord({ ...write, writer }, evidenceOf(same))).toBe(false);
      expect(await provenOtherRecord({ ...write, writer }, evidenceOf(other))).toBe(false);
    }
  });

  it("answers no for a hash in another spelling", async () => {
    const own = peerChain();
    const write = ownWrite(own, ROW_B, HASH_B, sameBlock.writes.B.nonce);
    const capitals = { ...write, transactionHash: HASH_B.toUpperCase() };
    expect(await provenOtherRecord(capitals, evidenceOf(own))).toBe(false);
    expect(await provenOtherRecord(capitals, evidenceOf(otherChainOf()))).toBe(false);
    const named = HASH_B.toUpperCase();
    expect(await provenOtherRecord(write, evidenceOf(otherChainOf({ createdByTx: named, lastModifiedByTx: named })))).toBe(false);
    const contentHash = write.contentHash.toUpperCase();
    expect(await provenOtherRecord({ ...write, contentHash }, evidenceOf(otherChainOf({ value: RECORD_B })))).toBe(false);
  });

  it("calls content other only when its stored text shows it", async () => {
    const uncomposed = { text: "e\u0301" };
    const write = ownWrite(peerChain({ value: uncomposed }), ROW_B, HASH_B, sameBlock.writes.B.nonce, {
      valueHash: sha256Hex(canonicalize(uncomposed)),
    });
    expect(await provenOtherRecord(write, evidenceOf(otherChainOf({ value: uncomposed })))).toBe(false);
    expect(await provenOtherRecord(write, evidenceOf(otherChainOf()))).toBe(true);
    const exact = handBuiltPeerWrite(peerChain({ value: uncomposed }), HASH_B, sameBlock.writes.B.nonce);
    expect(await provenOtherRecord(exact, evidenceOf(otherChainOf({ value: uncomposed })))).toBe(false);
    const chain = otherChainOf({ requireInlineValue: false });
    const withoutText = withCell(chain, cellFromChain(chain, { valueBytes: undefined }));
    expect(await verifyStateEvidence(withoutText, chain.raw, chain.trust)).toMatchObject({ verdict: "present" });
    expect(await provenOtherRecord(write, evidenceOf(chain, withoutText))).toBe(false);
  });

  it("looks only at the one record at the expected address and name", async () => {
    const own = peerChain();
    const write = ownWrite(own, ROW_B, HASH_B, sameBlock.writes.B.nonce);
    const chain = otherChainOf();
    expect(await provenOtherRecord(write, evidenceOf(chain))).toBe(true);
    expect(await provenOtherRecord({ ...write, nativeAddress: OTHER_NATIVE }, evidenceOf(chain))).toBe(false);
    expect(await provenOtherRecord({ ...write, expectedProgramName: "other-program" }, evidenceOf(chain))).toBe(false);

    // Two proven records under one name: another record first, then the expected one.
    const { logicalAddress } = own.tree.items[0]!;
    const tree = makeTree(OWNER, [
      { label: "peer-1", value: RECORD_OTHER, createdByTx: OTHER_TX, lastModifiedByTx: OTHER_TX },
      { label: "peer-2", logicalAddress, value: RECORD_B, createdByTx: OTHER_TX, lastModifiedByTx: OTHER_TX },
    ]);
    const first = makeVetChain({ tree });
    const second = makeVetChain({ tree, itemIndex: 1 });
    const selectedKeys = tree.items.map((item) => item.storageAddress);
    const input = {
      ...withCells(first, [cellFromChain(first), cellFromChain(second)]),
      expect: { ...first.input.expect, nativeAddress: undefined, selectedKeys },
    } as StateEvidenceEvaluationInput;
    const raw = { ...first.raw, entries: tree.items.map((item) => tree.entries[item.storageAddress]!) };
    expect(await verifyStateEvidence(input, raw, first.trust)).toMatchObject({ verdict: "present" });
    expect(await provenOtherRecord(write, { input, raw, trust: first.trust })).toBe(false);
  });

  it("takes another owner at the served address of the other party's write as no answer", async () => {
    const write = handBuiltPeerWrite(peerChain(), HASH_B, sameBlock.writes.B.nonce);
    expect(await provenOtherRecord(write, evidenceOf(otherChainOf({ owner: OTHER_ACCOUNT })))).toBe(false);
    expect(await provenOtherRecord(write, evidenceOf(otherChainOf()))).toBe(true);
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
    const goodRow: Record<string, unknown> = { ...clone(ROW_B), hash: OTHER_TX };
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

  it("shares the readers of the node's answers with the adapter", () => {
    for (const name of ["demosNonNegativeInteger", "demosRowAnswer", "demosStatusAnswer"] as const) {
      expect(DemosAdapterModule[name]).toBe(demosNodeAnswers[name]);
    }
  });

  it("waits for the next block to record the result of an inclusion", () => {
    const status = { state: "included", blockNumber: 5, checkedThroughBlock: 5, resultCommittedInBlock: null };
    expect(demosNodeAnswers.demosStatusAnswer(status)).toEqual({ state: "awaiting-result" });
    expect(demosNodeAnswers.demosStatusAnswer({ ...status, resultCommittedInBlock: 6 }))
      .toEqual({ state: "unrecognised" });
    expect(demosNodeAnswers.demosStatusAnswer({ ...status, resultCommittedInBlock: 6, checkedThroughBlock: 6 }))
      .toEqual({ state: "included", blockNumber: 5 });
  });

  it("reads pending and unknown on records and rejects list inclusions and failures", () => {
    expect(demosNodeAnswers.demosStatusAnswer({ state: "pending" })).toEqual({ state: "pending" });
    expect(demosNodeAnswers.demosStatusAnswer({ state: "unknown" })).toEqual({ state: "unknown" });
    expect(demosNodeAnswers.demosStatusAnswer(Object.assign([], { state: "included", blockNumber: 5 }))).toEqual({
      state: "unrecognised",
    });
    expect(demosNodeAnswers.demosStatusAnswer(Object.assign([], { state: "failed", blockNumber: 5 }))).toEqual({
      state: "unrecognised",
    });
  });

  it("keeps list handling for transport errors and rows but rejects lists as transaction statuses", () => {
    const transportList = Object.assign([], { result: 500 });
    expect(demosNodeAnswers.isDemosTransportFailure(transportList)).toBe(true);
    expect(demosNodeAnswers.demosStatusAnswer(transportList)).toEqual({ state: "transport-failure" });
    expect(demosNodeAnswers.demosRowAnswer(transportList)).toEqual({ status: "transport-failure" });

    const internalErrorList = Object.assign([], { error: "INTERNAL_ERROR" });
    expect(demosNodeAnswers.demosStatusAnswer(internalErrorList)).toEqual({ state: "transport-failure" });

    for (const status of [
      { state: "pending" },
      { state: "included", blockNumber: 5 },
      { state: "failed", blockNumber: 5 },
      { state: "unknown" },
    ]) {
      expect(demosNodeAnswers.demosStatusAnswer(Object.assign([], status))).toEqual(
        status.state === "unknown" || status.state === "pending" ? status : { state: "unrecognised" },
      );
      expect(demosNodeAnswers.demosStatusAnswer(status)).toEqual(status);
    }

    const confirmedList = Object.assign([], { status: "confirmed", blockNumber: 5 });
    expect(demosNodeAnswers.demosRowAnswer(confirmedList)).toEqual({
      status: "confirmed",
      row: confirmedList,
      blockNumber: 5,
    });
    const failedList = Object.assign([], { status: "failed", blockNumber: 5 });
    expect(demosNodeAnswers.demosRowAnswer(failedList)).toEqual({
      status: "failed",
      row: failedList,
      blockNumber: 5,
    });
  });

  it("never says stored with the product defaults", async () => {
    expect(MAX_WRITE_PROOF_AGE_MS).toBe(1_800_000);
    expect(RELEASE_BLOCKS).toEqual([]);
    const actual = await vi.importActual<typeof import("../../src/substrate/evidence/types.js")>(
      "../../src/substrate/evidence/types.js",
    );
    expect(actual.PHASE1_PROFILE_REVISION).toBe(PHASE1_POLICY.active.revision);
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
      expect(write.profileRevision).toBe(PHASE1_POLICY.active.revision);
      expect(await whatWriteDid(write, facts(), { ...evidenceOf(chain), trust })).toEqual({
        did: "unknown",
        reason: "proof-unverified",
      });
      profile.revision = null;
      const unbound = ownWrite(chain, ROW_B, HASH_B, sameBlock.writes.B.nonce);
      expect(unbound.profileRevision).toBe("");
      expect(await whatWriteDid(unbound, facts(), { ...evidenceOf(chain), trust })).toEqual({
        did: "unknown",
        reason: "proof-unverified",
      });
      expect(await whatWriteDid(unbound, facts(), evidenceOf(chain))).toEqual({
        did: "unknown",
        reason: "unsupported-profile",
      });
      expect(await whatWriteDid(write, facts(), evidenceOf(chain))).toEqual({
        did: "unknown",
        reason: "unsupported-profile",
      });
    } finally {
      profile.revision = saved;
    }
  });

  it("treats unrecognised, transport-failure, and awaiting-result status answers as unknown and recovers on a normal answer", async () => {
    const chain = peerChain();
    const write = ownWrite(chain, ROW_B, HASH_B, sameBlock.writes.B.nonce);
    const failedRow = { ...clone(ROW_B), status: "failed" };
    const normalIncluded = {
      state: "included",
      blockNumber: 74933,
      checkedThroughBlock: 74934,
      resultCommittedInBlock: 74934,
    };
    const awaitingResult = {
      state: "included",
      blockNumber: 74933,
      checkedThroughBlock: 74933,
      resultCommittedInBlock: null,
    };

    const unrecognisedStatuses: unknown[] = [
      { state: "failed", blockNumber: 74933, extra: true },
      { state: "failed", blockNumber: 74933, code: "E", message: "boom" },
      { state: "finalized" },
      Object.assign([], { state: "failed", blockNumber: 74933 }),
      Object.assign([], { state: "included", blockNumber: 74933 }),
      { state: "unknown", extra: true },
      readOnlyErrors.returned.getTransactionStatusEmptyHash,
      {},
      "failed",
    ];
    for (const status of unrecognisedStatuses) {
      expect(await whatWriteDid(write, facts({ status }), evidenceOf(chain))).toEqual({
        did: "unknown",
        reason: "evidence-contradictory",
      });
      expect(await whatWriteDid(write, facts({ status, row: failedRow }), unavailableEvidence(chain))).toEqual({
        did: "unknown",
        reason: "evidence-contradictory",
      });
    }

    for (const status of [{ result: 500, response: "timeout" }, { error: "INTERNAL_ERROR" }]) {
      for (const row of [ROW_B, failedRow, null]) {
        expect(await whatWriteDid(write, facts({ status, row }), evidenceOf(chain))).toEqual({
          did: "unknown",
          reason: "evidence-unavailable",
        });
      }
    }

    for (const row of [ROW_B, failedRow, null]) {
      expect(await whatWriteDid(write, facts({ status: awaitingResult, row }), evidenceOf(chain))).toEqual({
        did: "unknown",
        reason: "receipt-not-final",
      });
    }

    const waitingElsewhere = { ...awaitingResult, blockNumber: 74932, checkedThroughBlock: 74932 };
    expect(await whatWriteDid(write, facts({ status: waitingElsewhere, row: ROW_B }), evidenceOf(chain)))
      .toEqual({ did: "unknown", reason: "receipt-not-final" });

    // Plain missing and valid unknown statuses remain as before.
    for (const status of [
      undefined,
      null,
      { state: "unknown" },
      { state: "unknown", checkedThroughBlock: 74933 },
      { result: 200, response: { state: "unknown" }, extra: "" },
    ]) {
      expect(await whatWriteDid(write, facts({ status }), evidenceOf(chain))).toEqual({
        did: "stored",
        block: 74933,
      });
    }

    // Storage write with normal status and confirmed row still succeeds after an odd answer.
    for (const firstStatus of [
      { state: "failed", blockNumber: 74933, extra: true },
      { result: 500, response: "timeout" },
      awaitingResult,
    ]) {
      expect((await whatWriteDid(write, facts({ status: firstStatus }), evidenceOf(chain))).did).toBe("unknown");
      expect(await whatWriteDid(write, facts({ status: normalIncluded }), evidenceOf(chain))).toEqual({
        did: "stored",
        block: 74933,
      });
    }
    expect(await whatWriteDid(write, facts(), evidenceOf(chain))).toEqual({
      did: "stored",
      block: 74933,
    });
  });
});

it("caps both write decisions at thirty minutes across repeat, restart and the next purchase", async () => {
  function atAge(chain: MutableChain, age: number, requested: number) {
    const { input } = chain;
    return evidenceOf(chain, {
      ...input,
      limits: { ...input.limits, freshness: { ...input.limits.freshness, maxAgeMs: requested } },
      clock: { ...input.clock!, evaluatedAtMs: input.packet.point!.stateBlock.timestampMs + age, clockUncertaintyMs: 0 },
    });
  }
  async function check(chain: MutableChain, age: number, requested: number) {
    const write = ownWrite(chain, ROW_B, HASH_B, sameBlock.writes.B.nonce);
    const statement = await whatWriteDid(write, facts(), atAge(chain, age, requested));
    return [statement, await provenOtherRecord(write, atAge(otherChainOf(), age, requested))];
  }
  const chain = peerChain();
  const expired = [{ did: "unknown", reason: "evidence-too-old" }, false];
  const results = [];
  for (const purchase of [chain, chain, peerChain()]) results.push(await check(purchase, 1_800_000, 3_600_000));
  expect(results).toEqual([expired, expired, expired]);
  expect(await check(chain, 10_000, 10_000)).toEqual(expired);
  expect(await check(peerChain(), 1_799_999, 3_600_000)).toEqual([{ did: "stored", block: 74933 }, true]);
});
