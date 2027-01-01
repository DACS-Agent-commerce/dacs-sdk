import { PHASE1_POLICY } from "../../src/ingress/v1/profile/policy.js";
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import {
  accountIdentityExpect,
  assessEvidenceAge,
  evaluateStateEvidence,
  evaluateWriteCapacity,
  evaluateWriteReceipt,
  isDefinitiveStateVerdict,
  isFinalReceiptStage,
  isSupportedEvidenceKind,
  isValidStorageAddress,
  isWithinInputByteLimit,
} from "../../src/substrate/evidence/contract.js";
import type {
  AbsenceProof,
  BlockHeaderRef,
  EvidenceDecision,
  EvidencePolicyLimits,
  EvidenceReceiptStage,
  EvidenceVisibility,
  Expect,
  ExpectedWrite,
  ObservedWriteReceipt,
  StateCell,
  StateEvidenceEvaluationInput,
  StatePoint,
  TrustedClockReading,
  ValidatorEvidence,
  WriteReceiptEvaluationInput,
} from "../../src/substrate/evidence/contract.js";

// The source sets no profile revision, so the examples name one of their own.
const profile = vi.hoisted(() => ({ revision: "example-revision" as string | null }));
vi.mock("../../src/substrate/evidence/types.js", async (original) => ({
  ...await original<typeof import("../../src/substrate/evidence/types.js")>(),
  get PHASE1_PROFILE_REVISION() { return profile.revision; },
}));

type Open<T> = T extends Uint8Array | string ? T
  : T extends readonly (infer Item)[] ? Open<Item>[]
    : T extends object ? { -readonly [Key in keyof T]: Open<T[Key]> } : T;
type OpenState = Open<Omit<StateEvidenceEvaluationInput, "expect">> & { expect: Open<Expect> };
type OpenReceipt = Open<WriteReceiptEvaluationInput>;

const hash = (text: string | Uint8Array): string => createHash("sha256").update(text).digest("hex");
const LIST = hash("validator list one");
const OTHER_LIST = hash("validator list two");
const KEY = "ab".repeat(32);
const OTHER_KEY = "cd".repeat(32);
const ACCOUNT = `0x${KEY}`;
const CHAIN = { genesisHash: hash("genesis"), chainId: 7 };
const LOGICAL = "dacs1:listing:example";
const PROGRAM = "dacs1%3Alisting%3Aexample";
const NATIVE = `stor-${"1a".repeat(20)}`;
const OTHER_NATIVE = `stor-${"2b".repeat(20)}`;
const VALUE = new TextEncoder().encode("{\"example\":true}");
const TRANSACTION = hash("transaction");
const OTHER_TRANSACTION = hash("another transaction");
const BLOCK_100_MS = 1_760_000_000_000;
const DAY_MS = 86_400_000;
const NONE = ["none"];
const RETAIN = ["retain-evidence"];
const REOBSERVE = ["retain-evidence", "reobserve-readonly"];

const blockHash = (height: number): string => hash(`block ${height}`);
const block = (height: number, list = LIST): Open<BlockHeaderRef> => ({
  height,
  hash: blockHash(height),
  parentHash: blockHash(height - 1),
  stateRoot: hash(`state ${height}`),
  timestampMs: BLOCK_100_MS + (height - 100) * 10_000,
  validatorSetHash: list,
});
const walk = (
  first: number, state: number, anchor: number, listAt: (height: number) => string = () => LIST,
): Open<StatePoint> => {
  const history = Array.from({ length: anchor - first + 1 }, (_, index) => block(first + index, listAt(first + index)));
  return {
    chain: { ...CHAIN },
    stateBlock: block(state, listAt(state)),
    anchorBlock: block(anchor, listAt(anchor)),
    checkpoint: { height: first, hash: blockHash(first), validatorSetHash: listAt(first) },
    history,
    finalityProofHash: hash("finality proof"),
  };
};
const roster = (setHash: string) => ({
  setHash,
  quorumWeight: 3,
  members: ["one", "two", "three", "four"].map((id) => ({ id, publicKey: hash(`${setHash} ${id}`), weight: 1 })),
});
const move = (fromSetHash: string, toSetHash: string, atHeight: number) =>
  ({ fromSetHash, toSetHash, atHeight, proofHash: hash(`change at ${atHeight}`) });
const validators = (): Open<ValidatorEvidence> => ({ pinnedRoster: roster(LIST), activeRoster: roster(LIST), transitions: [] });
const limits = (): Open<EvidencePolicyLimits> => ({
  maxPacketBytes: 1_048_576,
  maxHistoryBlocks: 256,
  maxRosterTransitions: 16,
  maxSelectedKeys: 64,
  freshness: { maxAgeMs: 300_000, maxFutureSkewMs: 5_000 },
});
const clock = (): Open<TrustedClockReading> => ({
  evaluatedAtMs: BLOCK_100_MS + 60_000,
  clockUncertaintyMs: 1_000,
  floorHeight: 100,
  floorHash: blockHash(100),
});
const cell = (key: string, visibility: EvidenceVisibility = "entitled"): Open<StateCell> =>
  ({ key, valueHash: hash(VALUE), owner: ACCOUNT, programName: PROGRAM, nativeAddress: key, visibility });
const absence = (key: string): Open<AbsenceProof> => ({
  key, logicalAddress: LOGICAL, stateRoot: hash("state 100"), proofKind: "example", proofHash: hash(`absence ${key}`),
});

/** An ordinary question about one stored record, with an answer that passes each check of its form. */
const stored = (...selectedKeys: string[]): OpenState => {
  const keys = selectedKeys.length > 0 ? selectedKeys : [NATIVE];
  return {
    expect: {
      contractVersion: "1", profileRevision: "example-revision", mode: "ordinary-read", kind: "listing",
      chain: { ...CHAIN }, purpose: "example", logicalAddress: LOGICAL, expectedOwner: ACCOUNT,
      selectedKeys: keys, requireInlineValue: false, requirePublicVisibility: false,
    },
    packet: {
      contractVersion: "1", profileRevision: "example-revision", mode: "ordinary-read",
      receivedAtMs: BLOCK_100_MS + 60_000, byteLength: 4_096, point: walk(99, 100, 101), validators: validators(),
      value: { status: "present", cells: keys.map((key) => cell(key)) },
    },
    limits: limits(),
    clock: clock(),
  };
};
/** The question about the identity record of one account, with an answer that passes each check of its form. */
const identity = (): OpenState => ({
  ...stored(),
  expect: structuredClone(accountIdentityExpect({ account: ACCOUNT, chain: CHAIN, purpose: "example" })) as Open<Expect>,
  packet: {
    ...stored().packet,
    value: {
      status: "present",
      cells: [{ ...cell(ACCOUNT, "public"), programName: "", valueBytes: Uint8Array.from(VALUE) }],
    },
  },
});
/** A write and its receipt, which says that the write is final. */
const written = (operation: "create" | "update" = "create"): OpenReceipt => {
  const shared = {
    chain: { ...CHAIN }, operation, writer: ACCOUNT, logicalAddress: LOGICAL, nativeAddress: NATIVE,
    contentHash: hash(VALUE), nonce: 7, transactionHash: TRANSACTION,
  };
  return {
    expected: {
      ...shared, contractVersion: "1", profileRevision: "example-revision", kind: "storage-write",
      expectedProgramName: PROGRAM, expectedResultIndex: 2,
    },
    observed: {
      ...shared, stage: "final", programName: PROGRAM, executionBlockHeight: 100, observedResultIndex: 2,
      ...(operation === "create" ? { createdByTx: TRANSACTION } : {}), latestMutationTx: TRANSACTION,
      visibility: "public", point: walk(99, 100, 101), validators: validators(), packetBytes: 4_096,
    },
    limits: limits(),
    clock: clock(),
  };
};

const withState = (change: (input: OpenState) => void, input = stored()) => {
  change(input);
  return evaluateStateEvidence(input);
};
const withReceipt = (change: (input: OpenReceipt) => void, input = written()) => {
  change(input);
  return evaluateWriteReceipt(input);
};
const cellOf = (input: OpenState): Open<StateCell> => {
  if (input.packet.value.status !== "present") throw new Error("the example has no cell");
  return input.packet.value.cells[0]!;
};
const answer = (verdict: string, reason: string, effects: readonly string[], visibility: EvidenceVisibility = "unknown") =>
  ({ verdict, reason, effects, visibility });
const UNPROVEN = answer("unknown", "proof-unverified", REOBSERVE);
const RECEIPT_UNPROVEN = answer("unknown", "proof-unverified", REOBSERVE, "public");

describe("evidence about the state of the chain", () => {
  it("stops structurally valid state evidence at proof-unverified", () => {
    const missing = stored(NATIVE, OTHER_NATIVE);
    missing.packet.value = { status: "absent", proofs: [absence(OTHER_NATIVE), absence(NATIVE)] };
    for (const input of [identity(), stored(), stored(NATIVE, OTHER_NATIVE), missing]) {
      const decision = evaluateStateEvidence(input);
      expect(decision).toMatchObject({ ...UNPROVEN, age: { withinAgeLimit: true, floorOnHistory: true } });
      expect(isDefinitiveStateVerdict(decision)).toBe(false);
      expect([decision, decision.effects, (decision as { age?: object }).age].every(Object.isFrozen)).toBe(true);
    }
  });

  it("distinguishes definitive verdicts and final stages from non-definitive answers", () => {
    const definitive = (verdict: string) => isDefinitiveStateVerdict({ verdict } as EvidenceDecision);
    expect(["present", "absent"].map(definitive)).toEqual([true, true]);
    expect(["unknown", "invalid", "unsupported"].map(definitive)).toEqual([false, false, false]);
    expect(isFinalReceiptStage("final")).toBe(true);
    for (const stage of ["accepted", "included", "unknown", "failed", "rejected", "expired", "replaced", undefined]) {
      expect(isFinalReceiptStage(stage)).toBe(false);
    }
  });

  it("keeps a search miss and pruned state unknown rather than absent", () => {
    for (const detail of ["search-miss", "pruned", "missing", "inaccessible", "unanchored"] as const) {
      const decision = withState((input) => { input.packet.value = { status: "unavailable", visibility: "unavailable", detail }; });
      expect(decision).toMatchObject(answer("unknown", "evidence-unavailable", REOBSERVE, "unavailable"));
      expect(isDefinitiveStateVerdict(decision)).toBe(false);
    }
  });

  it("keeps an answer without its blocks or its validator list unknown", () => {
    for (const part of ["point", "validators"] as const) {
      expect(withState((input) => { delete input.packet[part]; }))
        .toMatchObject(answer("unknown", "evidence-unavailable", REOBSERVE));
    }
  });

  it("refuses an outside input one byte over the one-mebibyte limit before parsing", () => {
    const tooLarge = answer("invalid", "input-too-large", NONE);
    expect(withState((input) => { input.packet.byteLength = 1_048_577; })).toMatchObject(tooLarge);
    expect(withState((input) => { input.limits.maxPacketBytes = 4_095; })).toMatchObject(tooLarge);
    expect(evaluateStateEvidence({ packet: { byteLength: 1_048_577 } } as never)).toMatchObject(tooLarge);
    expect(withState((input) => { input.packet.byteLength = 1_048_576; })).toMatchObject(UNPROVEN);
    expect(withReceipt((input) => { input.observed.packetBytes = 1_048_577; })).toMatchObject(tooLarge);
    expect(evaluateWriteReceipt({ observed: { packetBytes: 1_048_577 } } as never)).toMatchObject(tooLarge);
  });

  it("measures outside bytes against the smaller of the two limits", () => {
    expect([0, 1_048_576].map((bytes) => isWithinInputByteLimit(bytes))).toEqual([true, true]);
    expect([1_048_577, -1, 1.5, "1", undefined].map((bytes) => isWithinInputByteLimit(bytes)))
      .toEqual([false, false, false, false, false]);
    expect([100, 101].map((bytes) => isWithinInputByteLimit(bytes, 100))).toEqual([true, false]);
    expect([0, 1_048_577, 1.5].map((policy) => isWithinInputByteLimit(0, policy))).toEqual([false, false, false]);
  });

  it("refuses malformed questions and limits", () => {
    const malformed = answer("invalid", "input-malformed", NONE);
    const changes: ((input: OpenState) => void)[] = [
      (input) => { input.expect.selectedKeys = []; },
      (input) => { input.expect.selectedKeys = [NATIVE, NATIVE]; },
      (input) => { input.expect.selectedKeys = [NATIVE, OTHER_NATIVE]; input.limits.maxSelectedKeys = 1; },
      (input) => { input.expect.selectedKeys = Array.from({ length: 65 }, (_, index) => `key ${index}`); },
      (input) => { input.expect.contractVersion = "2" as never; },
      (input) => { input.packet.contractVersion = "2" as never; },
      (input) => { input.expect.jobId = "not-a-job"; },
      (input) => { input.expect.chain.chainId = -1; },
      (input) => { delete (input.limits.freshness as { maxAgeMs?: number }).maxAgeMs; },
      (input) => { input.limits.freshness.maxFutureSkewMs = -1; },
      (input) => { input.limits.maxHistoryBlocks = 257; },
      (input) => { input.limits.maxRosterTransitions = 17; },
      (input) => { input.packet.point!.history = [null as never]; },
      (input) => { input.packet.value = { status: "present" } as never; },
    ];
    for (const change of changes) expect(withState(change)).toMatchObject(malformed);
    for (const nothing of [undefined, null, 7, "text", [], {}]) {
      expect(evaluateStateEvidence(nothing as never)).toMatchObject(malformed);
      expect(evaluateWriteReceipt(nothing as never)).toMatchObject(malformed);
    }
    expect(withReceipt((input) => { input.expected.contractVersion = "2" as never; })).toMatchObject(malformed);
    expect(withReceipt((input) => { input.observed.createdByTx = "no hash"; })).toMatchObject(malformed);
    expect(withReceipt((input) => { input.observed.latestMutationTx = "no hash"; })).toMatchObject(malformed);
  });

  it("marks unread kinds unsupported rather than pass or fail", () => {
    const unread = answer("unsupported", "unsupported-kind", NONE);
    for (const kind of ["verify-result", "recipe-definition", "unknown-kind"]) {
      const decision = withState((input) => { input.expect.kind = kind; });
      expect(decision).toMatchObject(unread);
      expect(isDefinitiveStateVerdict(decision)).toBe(false);
      expect(withReceipt((input) => { input.expected.kind = kind; })).toMatchObject(unread);
      expect(isSupportedEvidenceKind(kind)).toBe(false);
    }
  });

  it("refuses an unknown or mismatched profile revision", () => {
    const refused = answer("unsupported", "unsupported-profile", NONE);
    expect(withState((input) => { input.expect.profileRevision = input.packet.profileRevision = "TP-1"; })).toMatchObject(refused);
    expect(withState((input) => { input.packet.profileRevision = "TP-1"; })).toMatchObject(refused);
    expect(withReceipt((input) => { input.expected.profileRevision = "TP-1"; })).toMatchObject(refused);
  });

  it("refuses every profile revision while none is set", async () => {
    const source = await vi.importActual<typeof import("../../src/substrate/evidence/types.js")>(
      "../../src/substrate/evidence/types.js",
    );
    const refused = answer("unsupported", "unsupported-profile", NONE);
    const example = profile.revision;
    expect(source.PHASE1_PROFILE_REVISION).toBe(PHASE1_POLICY.active.revision);
    profile.revision = null;
    try {
      const { profileRevision } = accountIdentityExpect({ account: ACCOUNT, chain: CHAIN, purpose: "example" });
      for (const revision of [profileRevision, "example-revision", "TP-1", "null"]) {
        expect(withState((input) => { input.expect.profileRevision = input.packet.profileRevision = revision; })).toMatchObject(refused);
        expect(withReceipt((input) => { input.expected.profileRevision = revision; })).toMatchObject(refused);
      }
    } finally {
      profile.revision = example;
    }
  });

  it("refuses a state question in another mode", () => {
    const refused = answer("invalid", "scope-invalid", NONE);
    for (const input of [stored(), identity()]) {
      expect(withState((changed) => { changed.expect.mode = changed.packet.mode = "write-receipt"; }, input)).toMatchObject(refused);
    }
    expect(withState((input) => { input.packet.mode = "write-receipt"; })).toMatchObject(refused);
  });

  it("fills an identity question from one account and refuses another spelling", () => {
    const ask = { account: ACCOUNT, chain: CHAIN, purpose: "example" };
    const question = accountIdentityExpect(ask);
    expect(question).toEqual({
      contractVersion: "1", profileRevision: "example-revision", mode: "ordinary-read", kind: "account-identity",
      chain: CHAIN, purpose: "example", logicalAddress: ACCOUNT, expectedOwner: ACCOUNT, selectedKeys: [ACCOUNT],
      requireInlineValue: true, requirePublicVisibility: true,
    });
    expect(Object.isFrozen(question) && Object.isFrozen(question.chain) && !Object.isFrozen(CHAIN)).toBe(true);
    expect(accountIdentityExpect({ ...ask, jobId: "01ARZ3NDEKTSV4RRFFQ69G5FAV" }).jobId).toBe("01ARZ3NDEKTSV4RRFFQ69G5FAV");
    for (const account of [KEY, `0x${KEY.toUpperCase()}`, `did:demos:agent:${KEY}`, NATIVE, `${ACCOUNT}\n`]) {
      expect(() => accountIdentityExpect({ ...ask, account })).toThrow(TypeError);
    }
  });

  it("refuses an identity question that does not name exactly one account", () => {
    const refused = answer("invalid", "scope-invalid", NONE);
    const other = `0x${OTHER_KEY}`;
    const nameAll = (input: OpenState, name: string): void => {
      input.expect.logicalAddress = input.expect.expectedOwner = name;
      input.expect.selectedKeys = [name];
    };
    const changes: ((input: OpenState) => void)[] = [
      (input) => { input.expect.logicalAddress = other; },
      (input) => { input.expect.expectedOwner = other; },
      (input) => { input.expect.selectedKeys = [other]; },
      (input) => { input.expect.selectedKeys = [ACCOUNT, other]; },
      (input) => nameAll(input, `0x${KEY.toUpperCase()}`),
      (input) => nameAll(input, KEY),
      (input) => nameAll(input, NATIVE),
      (input) => { (input.expect as { nativeAddress?: string }).nativeAddress = NATIVE; },
      (input) => { (input.expect as { expectedProgramName?: string }).expectedProgramName = PROGRAM; },
      (input) => { (input.expect as { requireInlineValue: boolean }).requireInlineValue = false; },
    ];
    for (const change of changes) expect(withState(change, identity())).toMatchObject(refused);
  });

  it("refuses an identity answer for another account", () => {
    const other = `0x${OTHER_KEY}`;
    const change = (part: Partial<Open<StateCell>>) => withState((input) => { Object.assign(cellOf(input), part); }, identity());
    expect(change({ key: other })).toMatchObject(answer("invalid", "coverage-mismatch", RETAIN));
    expect(change({ nativeAddress: other })).toMatchObject(answer("invalid", "address-invalid", RETAIN));
    expect(change({ programName: PROGRAM })).toMatchObject(answer("invalid", "address-invalid", RETAIN));
    expect(change({ owner: other })).toMatchObject(answer("invalid", "evidence-contradictory", RETAIN));
    const missing = (part: Partial<Open<AbsenceProof>>) => withState((input) => {
      input.packet.value = { status: "absent", proofs: [{ ...absence(ACCOUNT), logicalAddress: ACCOUNT, ...part }] };
    }, identity());
    expect(missing({})).toMatchObject(UNPROVEN);
    expect(missing({ key: other })).toMatchObject(answer("invalid", "coverage-mismatch", RETAIN));
    expect(missing({ logicalAddress: other })).toMatchObject(answer("invalid", "address-invalid", RETAIN));
    expect(missing({ nativeAddress: other })).toMatchObject(answer("invalid", "address-invalid", RETAIN));
  });

  it("enforces the storage address and program-name rule", () => {
    const refused = answer("invalid", "address-invalid", NONE);
    expect(isValidStorageAddress(LOGICAL, NATIVE, PROGRAM)).toBe(true);
    expect(isValidStorageAddress(LOGICAL, "stor-XYZ")).toBe(false);
    expect(isValidStorageAddress(LOGICAL, NATIVE, LOGICAL)).toBe(false);
    for (const logical of ["", "two words", "line\nbreak", "control\u0007", "e\u0301", 7]) {
      expect(isValidStorageAddress(logical, NATIVE)).toBe(false);
    }
    expect(withState((input) => { (input.expect as { nativeAddress?: string }).nativeAddress = "stor-XYZ"; })).toMatchObject(refused);
    expect(withState((input) => { (input.expect as { expectedProgramName?: string }).expectedProgramName = LOGICAL; })).toMatchObject(refused);
    expect(withState((input) => { input.expect.logicalAddress = "two words"; })).toMatchObject(refused);
    for (const owner of ["0x12", `did:demos:agent:${KEY}?note=1`, `DID:demos:agent:${KEY}`]) {
      expect(withState((input) => { input.expect.expectedOwner = owner; })).toMatchObject(refused);
    }
    for (const owner of [KEY, KEY.toUpperCase(), `0x${KEY.toUpperCase()}`, `did:demos:agent:${KEY}`]) {
      expect(withState((input) => { cellOf(input).owner = owner; })).toMatchObject(UNPROVEN);
    }
    const written = (part: Partial<Open<ObservedWriteReceipt>>) => withReceipt((input) => {
      input.expected.writer = `did:demos:agent:${KEY}`;
      Object.assign(input.observed, part);
    });
    expect(written({ writer: `0x${KEY.toUpperCase()}` })).toMatchObject(RECEIPT_UNPROVEN);
    expect(written({ writer: `0x${OTHER_KEY}` })).toMatchObject(refused);
    expect(written({ writer: "0x12" })).toMatchObject(refused);
    expect(written({ nativeAddress: OTHER_NATIVE })).toMatchObject(refused);
    expect(written({ logicalAddress: "dacs1:listing:other" })).toMatchObject(refused);
    expect(written({ programName: "other" })).toMatchObject(refused);
    expect(withReceipt((input) => { input.expected.expectedProgramName = input.observed.programName = "other"; })).toMatchObject(refused);
  });

  it("refuses evidence from another chain", () => {
    const other = answer("invalid", "wrong-chain", RETAIN);
    expect(withState((input) => { input.packet.point!.chain.genesisHash = hash("another genesis"); })).toMatchObject(other);
    for (const chainId of [8, "7", null]) {
      expect(withState((input) => { input.packet.point!.chain.chainId = chainId; })).toMatchObject(other);
    }
    expect(withState((input) => { input.packet.point!.chain.genesisHash = CHAIN.genesisHash.toUpperCase(); })).toMatchObject(UNPROVEN);
    expect(withState((input) => { delete input.expect.chain.chainId; })).toMatchObject(UNPROVEN);
    expect(withReceipt((input) => { input.observed.chain.genesisHash = hash("another genesis"); })).toMatchObject(other);
    expect(withReceipt((input) => { input.observed.point!.chain.chainId = 8; })).toMatchObject(other);
  });

  it("refuses a block history that exceeds the block limit", () => {
    const refused = answer("invalid", "history-too-long", RETAIN);
    expect(withState((input) => { input.packet.point = walk(97, 100, 101); input.limits.maxHistoryBlocks = 4; })).toMatchObject(refused);
    expect(withState((input) => { input.packet.point = walk(98, 100, 101); input.limits.maxHistoryBlocks = 4; })).toMatchObject(UNPROVEN);
    const long = (first: number) => withState((input) => {
      input.packet.point = walk(first, 1_000, 1_001);
      input.clock = { ...clock(), evaluatedAtMs: block(1_001).timestampMs, floorHeight: first, floorHash: blockHash(first) };
    });
    expect(long(745)).toMatchObject(refused);
    expect(long(746)).toMatchObject(UNPROVEN);
    expect(withState((input) => { input.packet.point!.history = []; })).toMatchObject(refused);
    expect(withReceipt((input) => { input.observed.point!.history = []; })).toMatchObject({ ...refused, visibility: "public" });
  });

  it("refuses broken block ancestry and mixed state roots", () => {
    const broken = answer("invalid", "ancestry-broken", RETAIN);
    const elsewhere = hash("elsewhere");
    const changes: ((point: Open<StatePoint>) => void)[] = [
      (point) => { point.history[1]!.parentHash = point.stateBlock.parentHash = elsewhere; },
      (point) => { point.history.splice(1, 1); },
      (point) => { point.stateBlock = block(98); },
      (point) => { point.stateBlock.stateRoot = elsewhere; },
      (point) => { point.anchorBlock.stateRoot = elsewhere; },
      (point) => { point.checkpoint.hash = elsewhere; },
      (point) => { point.checkpoint.height = 98; },
      (point) => { point.checkpoint.validatorSetHash = OTHER_LIST; },
      (point) => { point.finalityProofHash = ""; },
    ];
    for (const change of changes) expect(withState((input) => change(input.packet.point!))).toMatchObject(broken);
    expect(withState((input) => {
      input.packet.value = { status: "absent", proofs: [{ ...absence(NATIVE), stateRoot: elsewhere }] };
    })).toMatchObject(broken);
  });

  it("refuses a changed validator list without a valid transition chain", () => {
    const refused = answer("invalid", "validator-list-changed", RETAIN);
    const changedAt = (from: number, ...transitions: ReturnType<typeof move>[]) => (input: OpenState): void => {
      input.packet.point = walk(99, 100, 101, (height) => height < from ? LIST : OTHER_LIST);
      input.packet.validators = { pinnedRoster: roster(LIST), activeRoster: roster(OTHER_LIST), transitions };
    };
    const third = hash("validator list three");
    const changes: ((input: OpenState) => void)[] = [
      changedAt(100),
      changedAt(100, move(third, OTHER_LIST, 100)),
      changedAt(100, move(LIST, third, 100)),
      changedAt(100, move(LIST, LIST, 100), move(LIST, OTHER_LIST, 101)),
      changedAt(100, move(LIST, OTHER_LIST, 99)),
      changedAt(100, move(LIST, OTHER_LIST, 102)),
      changedAt(100, move(LIST, third, 100), move(third, OTHER_LIST, 100)),
      (input) => { changedAt(100, move(LIST, OTHER_LIST, 100))(input); input.limits.maxRosterTransitions = 0; },
      (input) => { input.packet.validators!.activeRoster = roster(OTHER_LIST); input.packet.validators!.transitions = [move(LIST, OTHER_LIST, 100)]; },
      (input) => { input.packet.validators!.pinnedRoster = roster(OTHER_LIST); input.packet.validators!.transitions = [move(OTHER_LIST, LIST, 100)]; },
    ];
    for (const change of changes) expect(withState(change)).toMatchObject(refused);

    const back = (count: number) => withState((input) => {
      input.packet.point = walk(90, 109, 110, (height) => (height > 90 && height <= 90 + count && (height - 90) % 2 === 1 ? OTHER_LIST : LIST));
      input.packet.validators!.transitions = Array.from({ length: count }, (_, index) =>
        index % 2 === 0 ? move(LIST, OTHER_LIST, 91 + index) : move(OTHER_LIST, LIST, 91 + index));
      input.clock!.evaluatedAtMs = block(111).timestampMs;
    });
    expect(back(16)).toMatchObject(UNPROVEN);
    expect(back(18)).toMatchObject(refused);

    const members = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `${index}`, publicKey: "key", weight: 1 }));
    const lists: ((list: Open<ValidatorEvidence["activeRoster"]>) => void)[] = [
      (list) => { list.members = members(257); },
      (list) => { list.members = []; },
      (list) => { list.members[1]!.id = "one"; },
      (list) => { list.members[1]!.weight = 0; },
      (list) => { list.members[1]!.weight = 0.5; },
      (list) => { list.quorumWeight = 0; },
      (list) => { list.quorumWeight = 5; },
    ];
    for (const change of lists) {
      expect(withState((input) => change(input.packet.validators!.activeRoster))).toMatchObject(refused);
      expect(withState((input) => change(input.packet.validators!.pinnedRoster))).toMatchObject(refused);
    }
    expect(withState((input) => { input.packet.validators!.activeRoster.members = members(256); })).toMatchObject(UNPROVEN);
    expect(withReceipt((input) => { input.observed.validators!.activeRoster.quorumWeight = 5; }))
      .toMatchObject({ ...refused, visibility: "public" });
  });

  it("passes pre-checks for a changed validator list with a complete bounded transition chain", () => {
    for (const at of [100, 101]) {
      expect(withState((input) => {
        input.packet.point = walk(99, 100, 101, (height) => height < at ? LIST : OTHER_LIST);
        input.packet.validators = { pinnedRoster: roster(LIST), activeRoster: roster(OTHER_LIST), transitions: [move(LIST, OTHER_LIST, at)] };
      })).toMatchObject(UNPROVEN);
    }
    expect(withState((input) => {
      input.packet.point = walk(99, 100, 101, (height) => height === 100 ? OTHER_LIST : LIST);
      input.packet.validators!.transitions = [move(LIST, OTHER_LIST, 100), move(OTHER_LIST, LIST, 101)];
    })).toMatchObject(UNPROVEN);
  });
});

describe("age and the trusted block", () => {
  it("keeps freshness unknown when independent clock or floor is missing", () => {
    expect(withState((input) => { delete input.clock; })).toMatchObject(answer("unknown", "freshness-unverified", REOBSERVE));
    expect(withReceipt((input) => { delete input.clock; })).toMatchObject(answer("unknown", "freshness-unverified", REOBSERVE, "public"));
  });

  it("refuses a clock reading that can't be used", () => {
    const parts: Partial<Record<keyof TrustedClockReading, unknown>>[] = [
      { evaluatedAtMs: -1 }, { clockUncertaintyMs: 0.5 }, { floorHeight: "100" }, { floorHash: "no hash" },
    ];
    for (const part of parts) {
      const reading = { ...clock(), ...part } as TrustedClockReading;
      expect(assessEvidenceAge(walk(99, 100, 101), reading, limits().freshness)).toBeNull();
      expect(withState((input) => { input.clock = reading; })).toMatchObject(answer("invalid", "input-malformed", RETAIN));
      expect(withReceipt((input) => { input.clock = reading; })).toMatchObject(answer("invalid", "input-malformed", RETAIN, "public"));
    }
    const gap = walk(99, 100, 101);
    gap.history.splice(1, 1);
    expect(assessEvidenceAge(gap, clock(), limits().freshness)).toBeNull();
  });

  it("an old block to start from is no reason to refuse a fresh answer", () => {
    const late = (evaluatedAtMs: number) => (input: { clock?: Open<TrustedClockReading> }, point: Open<StatePoint>): void => {
      point.history[0]!.timestampMs = evaluatedAtMs - 90 * DAY_MS;
      input.clock = { ...clock(), evaluatedAtMs, floorHeight: 99, floorHash: blockHash(99) };
    };
    const fresh = late(BLOCK_100_MS + 60_000);
    const old = late(BLOCK_100_MS + 300_000);
    expect(withState((input) => fresh(input, input.packet.point!))).toMatchObject(UNPROVEN);
    expect(withState((input) => old(input, input.packet.point!))).toMatchObject(answer("invalid", "evidence-too-old", RETAIN));
    expect(withReceipt((input) => fresh(input, input.observed.point!))).toMatchObject(RECEIPT_UNPROVEN);
    expect(withReceipt((input) => old(input, input.observed.point!))).toMatchObject(answer("invalid", "evidence-too-old", RETAIN, "public"));
  });

  it("refuses a fork whose block hash conflicts with the authenticated floor", () => {
    const fork = { ...answer("invalid", "ancestry-broken", RETAIN), age: { floorForkConflict: true, withinAgeLimit: false } };
    for (const point of [walk(99, 100, 101), walk(99, 102, 103)]) {
      expect(withState((input) => { input.packet.point = point; input.clock!.floorHash = hash("fork"); })).toMatchObject(fork);
      expect(withReceipt((input) => { input.observed.point = point; input.clock!.floorHash = hash("fork"); }))
        .toMatchObject({ ...fork, visibility: "public" });
    }
  });

  it("keeps freshness unknown when the authenticated floor lies below the supplied history", () => {
    const below = { ...clock(), floorHeight: 98, floorHash: blockHash(98) };
    const open = { ...answer("unknown", "freshness-unverified", REOBSERVE), age: { floorOnHistory: false, withinAgeLimit: false } };
    expect(withState((input) => { input.clock = below; })).toMatchObject(open);
    expect(withReceipt((input) => { input.clock = below; })).toMatchObject({ ...open, visibility: "public" });
  });

  it("refuses evidence past the age limit including clock uncertainty and rechecks", () => {
    const old = { ...answer("invalid", "evidence-too-old", RETAIN), age: { effectiveAgeMs: 300_000, withinAgeLimit: false } };
    const at = (evaluatedAtMs: number) => withState((input) => {
      input.clock!.evaluatedAtMs = input.packet.receivedAtMs = evaluatedAtMs;
    });
    expect(at(BLOCK_100_MS + 299_000)).toMatchObject(old);
    expect(at(BLOCK_100_MS + 298_999)).toMatchObject({ ...UNPROVEN, age: { effectiveAgeMs: 299_999, withinAgeLimit: true } });
    expect(withState((input) => { input.clock!.evaluatedAtMs += DAY_MS; })).toMatchObject(answer("invalid", "evidence-too-old", RETAIN));
  });

  it("refuses an old positive below the authenticated current height floor", () => {
    expect(withState((input) => { input.packet.point = walk(98, 99, 100); }))
      .toMatchObject({ ...answer("invalid", "evidence-too-old", RETAIN), age: { floorOnHistory: false, withinAgeLimit: false } });
  });

  it("refuses evidence with future timestamp skew beyond the allowed window", () => {
    const early = (evaluatedAtMs: number) => withState((input) => { input.clock!.evaluatedAtMs = evaluatedAtMs; });
    expect(early(BLOCK_100_MS - 6_001))
      .toMatchObject({ ...answer("invalid", "evidence-future-skew", RETAIN), age: { futureSkewMs: 6_001, withinFutureSkew: false } });
    expect(early(BLOCK_100_MS - 6_000)).toMatchObject(UNPROVEN);
  });
});

describe("the value in an answer", () => {
  it("refuses omitted, extra, or duplicate keys in state coverage", () => {
    const refused = answer("invalid", "coverage-mismatch", RETAIN);
    const seen = (...keys: string[]) => {
      const cells = withState((input) => {
        input.packet.value = { status: "present", cells: keys.map((key) => ({ ...cell(NATIVE), key })) };
      }, stored("k1", "k2"));
      const proofs = withState((input) => { input.packet.value = { status: "absent", proofs: keys.map(absence) }; }, stored("k1", "k2"));
      return [cells, proofs];
    };
    for (const keys of [[], ["k1"], ["k1", "k2", "k3"], ["k1", "k1"], ["k1", "k3"]]) {
      for (const decision of seen(...keys)) expect(decision).toMatchObject(refused);
    }
    for (const decision of seen("k2", "k1")) expect(decision).toMatchObject(UNPROVEN);
  });

  it("refuses a stored record of another name or address", () => {
    const refused = answer("invalid", "address-invalid", RETAIN);
    const named = (change: (input: OpenState) => void) => withState((input) => {
      (input.expect as { nativeAddress?: string }).nativeAddress = NATIVE;
      change(input);
    });
    expect(named(() => undefined)).toMatchObject(UNPROVEN);
    expect(named((input) => { cellOf(input).programName = "other"; })).toMatchObject(refused);
    expect(named((input) => { cellOf(input).nativeAddress = OTHER_NATIVE; })).toMatchObject(refused);
    const missing = (part: Partial<Open<AbsenceProof>>) => named((input) => {
      input.packet.value = { status: "absent", proofs: [{ ...absence(NATIVE), ...part }] };
    });
    expect(missing({ nativeAddress: NATIVE })).toMatchObject(UNPROVEN);
    expect(missing({ nativeAddress: OTHER_NATIVE })).toMatchObject(refused);
    expect(missing({ logicalAddress: "dacs1:listing:other" })).toMatchObject(refused);
  });

  it("refuses hash-only identity evidence without inline value bytes", () => {
    expect(withState((input) => { delete cellOf(input).valueBytes; }, identity()))
      .toMatchObject(answer("invalid", "hash-without-value", RETAIN));
  });

  it("refuses an inline value over the byte limit", () => {
    const sized = (bytes: number) => withState((input) => {
      input.packet.byteLength = input.limits.maxPacketBytes = 1_000;
      const valueBytes = new Uint8Array(bytes);
      Object.assign(cellOf(input), { valueBytes, valueHash: hash(valueBytes) });
    });
    expect(sized(1_001)).toMatchObject(answer("invalid", "input-too-large", RETAIN));
    expect(sized(1_000)).toMatchObject(UNPROVEN);
  });

  it("refuses contradictory state evidence and keeps mismatched inline hashes unknown", () => {
    const refused = answer("invalid", "evidence-contradictory", RETAIN);
    expect(withState((input) => { input.packet.contradictory = true; })).toMatchObject(refused);
    expect(withState((input) => { cellOf(input).owner = OTHER_KEY; })).toMatchObject(refused);
    expect(withState((input) => { cellOf(input).owner = "nobody"; })).toMatchObject(refused);
    expect(withState((input) => { input.expect.expectedContentHash = hash("another value"); })).toMatchObject(refused);
    expect(withState((input) => { input.expect.expectedContentHash = hash(VALUE); })).toMatchObject(UNPROVEN);
    for (const input of [stored(), identity()]) {
      expect(withState((changed) => { cellOf(changed).valueBytes = new TextEncoder().encode("changed"); }, input))
        .toMatchObject(answer("unknown", "evidence-unavailable", REOBSERVE));
    }
  });

  it("keeps final receipt and present state unknown when visibility is denied", () => {
    const denied = answer("unknown", "visibility-denied", REOBSERVE, "denied");
    expect(withState((input) => { cellOf(input).visibility = "denied"; })).toMatchObject(denied);
    expect(withReceipt((input) => { input.observed.visibility = "denied"; })).toMatchObject(denied);
  });

  it("keeps a visibility that is not known apart from a denied one", () => {
    for (const requirePublicVisibility of [true, false]) {
      for (const visibility of ["unavailable", "unknown"] as const) {
        expect(withState((input) => {
          input.expect.requirePublicVisibility = requirePublicVisibility;
          cellOf(input).visibility = visibility;
        })).toMatchObject(answer("unknown", "evidence-unavailable", REOBSERVE, visibility));
        expect(withReceipt((input) => { input.observed.visibility = visibility; }))
          .toMatchObject(answer("unknown", "evidence-unavailable", REOBSERVE, visibility));
      }
    }
    expect(withState((input) => { input.expect.requirePublicVisibility = true; }))
      .toMatchObject(answer("unknown", "visibility-denied", REOBSERVE, "entitled"));
  });

  it("repeats the visibility that was seen only where the check is about it", () => {
    const seen = [
      withState((input) => { input.packet.value = { status: "unavailable", visibility: "denied", detail: "inaccessible" }; }),
      withState((input) => { delete input.packet.point; }),
      withReceipt((input) => { input.observed.visibility = "entitled"; input.observed.chain.chainId = 8; }),
      withReceipt((input) => { input.observed.visibility = "entitled"; input.observed.nonce = 8; }),
    ];
    expect(seen.map((decision) => decision.visibility)).toEqual(["denied", "unknown", "unknown", "entitled"]);
  });
});

describe("the receipt of a write", () => {
  it("stops a structurally valid final create write receipt at proof-unverified", () => {
    const decision = evaluateWriteReceipt(written());
    expect(decision).toMatchObject({ ...RECEIPT_UNPROVEN, age: { withinAgeLimit: true } });
    expect(decision).not.toHaveProperty("stage");
    expect(isDefinitiveStateVerdict(decision)).toBe(false);
    expect([decision, decision.effects].every(Object.isFrozen)).toBe(true);
  });

  it("refuses anchor 100 as proof of a write executed at block 100", () => {
    const refused = answer("invalid", "ancestry-broken", RETAIN);
    expect(withReceipt((input) => { input.observed.point = walk(99, 100, 100); })).toMatchObject({ ...refused, visibility: "public" });
    expect(withState((input) => { input.packet.point = walk(99, 100, 100); })).toMatchObject(refused);
  });

  it("refuses a state older than the block of the write", () => {
    expect(withReceipt((input) => {
      input.observed.point = walk(99, 99, 100);
      input.clock = { ...clock(), floorHeight: 99, floorHash: blockHash(99) };
    })).toMatchObject(answer("invalid", "ancestry-broken", RETAIN, "public"));
  });

  it("accepts a state newer than the block of the write", () => {
    expect(withReceipt((input) => { input.observed.point = walk(99, 104, 105); })).toMatchObject(RECEIPT_UNPROVEN);
  });

  it("keeps a receipt unknown when the history starts after the block of the write", () => {
    const decision = withReceipt((input) => {
      input.observed.point = walk(101, 104, 105);
      input.clock = { ...clock(), floorHeight: 101, floorHash: blockHash(101) };
    });
    expect(decision).toMatchObject(answer("unknown", "evidence-unavailable", REOBSERVE, "public"));
    expect(decision).not.toHaveProperty("stage");
  });

  it("keeps a receipt unknown when the record names another write as its last change", () => {
    const later = (latestMutationTx?: string) => withReceipt((input) => {
      input.observed.point = walk(99, 104, 105);
      if (latestMutationTx === undefined) delete input.observed.latestMutationTx;
      else input.observed.latestMutationTx = latestMutationTx;
    });
    expect(later(OTHER_TRANSACTION)).toMatchObject(answer("unknown", "receipt-not-final", REOBSERVE, "public"));
    expect(later(OTHER_TRANSACTION)).not.toHaveProperty("stage");
    expect(later()).toMatchObject(answer("unknown", "evidence-unavailable", REOBSERVE, "public"));
  });

  it("keeps a final write receipt unknown when expected or observed result index is omitted", () => {
    const changes: ((input: OpenReceipt) => void)[] = [
      (input) => { delete input.observed.observedResultIndex; },
      (input) => { delete input.expected.expectedResultIndex; },
      (input) => { delete input.observed.executionBlockHeight; },
      (input) => { delete input.observed.point; },
      (input) => { delete input.observed.validators; },
    ];
    for (const change of changes) {
      const decision = withReceipt(change);
      expect(decision).toMatchObject(answer("unknown", "evidence-unavailable", REOBSERVE, "public"));
      expect(decision).not.toHaveProperty("stage");
    }
    const { expectedResultIndex, ...unplaced } = written().expected;
    expect([expectedResultIndex, (unplaced satisfies ExpectedWrite).nonce]).toEqual([2, 7]);
  });

  it("refuses write receipts with conflicting or malformed result indexes", () => {
    const placed = (expectedResultIndex: number, observedResultIndex: number) => withReceipt((input) => {
      input.expected.expectedResultIndex = expectedResultIndex;
      input.observed.observedResultIndex = observedResultIndex;
    });
    expect(placed(2, 3)).toMatchObject(answer("invalid", "execution-mismatch", RETAIN, "public"));
    for (const [expected, observed] of [[-1, 2], [1.5, 2], [2, -1], [2, 1.5]] as const) {
      expect(placed(expected, observed)).toMatchObject(answer("invalid", "input-malformed", NONE));
    }
    expect(placed(0, 0)).toMatchObject(RECEIPT_UNPROVEN);
  });

  it("refuses a final create write receipt when the creation link is omitted or mismatched", () => {
    const refused = answer("invalid", "execution-mismatch", RETAIN, "public");
    const decision = withReceipt((input) => { delete input.observed.createdByTx; });
    expect(decision).toMatchObject(refused);
    expect(decision).not.toHaveProperty("stage");
    expect(withReceipt((input) => { input.observed.createdByTx = OTHER_TRANSACTION; })).toMatchObject(refused);
    expect(withReceipt((input) => { input.observed.stage = "included"; input.observed.createdByTx = OTHER_TRANSACTION; }))
      .toMatchObject({ ...refused, stage: "included" });
    expect(withReceipt((input) => { input.observed.stage = "included"; delete input.observed.createdByTx; }))
      .toMatchObject(answer("unknown", "receipt-not-final", REOBSERVE, "public"));
  });

  it("keeps a final update write receipt bound to update fields without requiring creation link equality", () => {
    const refused = answer("invalid", "execution-mismatch", RETAIN, "public");
    const updated = (part: Partial<Open<ObservedWriteReceipt>>) => withReceipt((input) => { Object.assign(input.observed, part); }, written("update"));
    expect(updated({})).toMatchObject(RECEIPT_UNPROVEN);
    expect(updated({ createdByTx: OTHER_TRANSACTION })).toMatchObject(RECEIPT_UNPROVEN);
    expect(updated({ operation: "create" })).toMatchObject(refused);
    expect(updated({ contentHash: hash("another value") })).toMatchObject(refused);
    expect(updated({ metadataHash: hash("metadata") })).toMatchObject(refused);
  });

  it("refuses write receipts with wrong nonce, transaction hash, or replacement", () => {
    const wrong = (reason: string, change: (input: OpenReceipt) => void) => {
      const decision = withReceipt(change);
      expect(decision).toMatchObject(answer("invalid", reason, RETAIN, "public"));
      return decision;
    };
    expect(wrong("nonce-mismatch", (input) => { input.observed.nonce = 8; })).not.toHaveProperty("stage");
    expect(wrong("nonce-mismatch", (input) => { input.observed.nonce = 8; input.observed.stage = "accepted"; })).toHaveProperty("stage", "accepted");
    wrong("tx-hash-mismatch", (input) => { input.observed.transactionHash = OTHER_TRANSACTION; });
    wrong("tx-hash-mismatch", (input) => { input.expected.signedTransactionHash = hash("signed"); });
    wrong("tx-hash-mismatch", (input) => {
      input.expected.signedTransactionHash = hash("signed");
      input.observed.signedTransactionHash = hash("signed otherwise");
    });
    expect(wrong("execution-mismatch", (input) => {
      input.observed.stage = "replaced";
      input.observed.transactionHash = OTHER_TRANSACTION;
    })).toHaveProperty("stage", "replaced");
  });

  it("never promotes accepted, included, or unknown write receipts to final", () => {
    for (const [stage, reason] of [["accepted", "receipt-not-final"], ["included", "receipt-not-final"], ["unknown", "evidence-unavailable"]] as const) {
      const decision = withReceipt((input) => { input.observed.stage = stage; });
      expect(decision).toMatchObject({ ...answer("unknown", reason, REOBSERVE, "public"), stage });
      expect(isFinalReceiptStage(stage)).toBe(false);
    }
  });

  it("shows failed, rejected, and expired write receipts without counting them as proven failures", () => {
    for (const stage of ["failed", "rejected", "expired"] as const) {
      expect(withReceipt((input) => { input.observed.stage = stage; }))
        .toMatchObject({ ...answer("unknown", "execution-failed", REOBSERVE, "public"), stage });
    }
  });

  it("a write receipt does not depend on a size or a fork limit", () => {
    const sized = withReceipt((input) => {
      Object.assign(input.expected, { encodedWriteBytes: 5_000_000 });
      Object.assign(input.observed, { encodedWriteBytes: 5_000_000 });
      Object.assign(input.limits, { maxEncodedWriteBytes: 16 });
    });
    expect(sized).toEqual(evaluateWriteReceipt(written()));
    expect(sized).toMatchObject(RECEIPT_UNPROVEN);
  });
});

describe("answers that permit nothing", () => {
  it("enforces inclusive write capacity and permits nothing when size or fork limit is missing", () => {
    expect(evaluateWriteCapacity(4_096, 4_096)).toEqual({
      status: "within-limit", encodedWriteBytes: 4_096, maxEncodedWriteBytes: 4_096, permitsCapacity: true, effects: NONE,
    });
    const refused = (status: string, reason: string) => ({ status, reason, permitsCapacity: false, effects: NONE });
    expect(evaluateWriteCapacity(4_097, 4_096)).toEqual(refused("invalid", "write-limit-exceeded"));
    expect(evaluateWriteCapacity(undefined, 4_096)).toEqual(refused("unsupported", "unsupported-capability"));
    expect(evaluateWriteCapacity(100, undefined)).toEqual(refused("unsupported", "unsupported-capability"));
    for (const [size, limit] of [[0, 4_096], [1.5, 4_096], ["1", 4_096], [100, 0], [100, null]]) {
      expect(evaluateWriteCapacity(size, limit)).toEqual(refused("invalid", "input-malformed"));
    }
  });

  it("lets no unknown verdict pass as a yes or a no", () => {
    const staged = (stage: EvidenceReceiptStage) => withReceipt((input) => { input.observed.stage = stage; });
    const decisions = [
      evaluateStateEvidence(stored()), evaluateStateEvidence(identity()), evaluateWriteReceipt(written()),
      withState((input) => { delete input.packet.point; }),
      withState((input) => { delete input.clock; }),
      withState((input) => { cellOf(input).visibility = "denied"; }),
      withState((input) => { cellOf(input).visibility = "unknown"; }),
      withReceipt((input) => { delete input.clock; }),
      withReceipt((input) => { input.observed.visibility = "denied"; }),
      ...(["accepted", "included", "unknown", "failed", "rejected", "expired"] as const).map(staged),
    ];
    for (const decision of decisions) {
      expect(decision).toMatchObject({ verdict: "unknown", effects: REOBSERVE });
      expect(isDefinitiveStateVerdict(decision)).toBe(false);
      expect(isFinalReceiptStage((decision as { stage?: unknown }).stage)).toBe(false);
      expect(decision.effects).not.toContain("allow-consumer-check");
    }
    expect(new Set(decisions.map((decision) => (decision as { reason: string }).reason))).toEqual(new Set([
      "evidence-unavailable", "freshness-unverified", "visibility-denied", "execution-failed", "receipt-not-final", "proof-unverified",
    ]));
  });

  it("never repeats refused input in any returned reason", () => {
    const SENTINEL = "SENTINEL-SECRET-TOKEN";
    const decisions = [
      ...(["kind", "logicalAddress", "nativeAddress", "profileRevision", "expectedOwner"] as const).map((name) =>
        withState((input) => { Object.assign(input.expect, { [name]: SENTINEL }); })),
      ...(["kind", "logicalAddress", "nativeAddress", "profileRevision", "transactionHash", "writer"] as const).map((name) =>
        withReceipt((input) => { Object.assign(input.expected, { [name]: SENTINEL }); })),
      ...(["logicalAddress", "nativeAddress", "transactionHash", "programName", "stage"] as const).map((name) =>
        withReceipt((input) => { Object.assign(input.observed, { [name]: SENTINEL }); })),
    ];
    for (const decision of decisions) {
      expect(["invalid", "unsupported"]).toContain(decision.verdict);
      expect(JSON.stringify(decision)).not.toContain(SENTINEL);
    }
  });
});
