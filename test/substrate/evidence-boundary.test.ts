import { expect, it } from "vitest";
import {
  evaluateStateEvidence, evaluateWriteReceipt, PHASE1_PROFILE_REVISION,
  type StateEvidenceEvaluationInput, type WriteReceiptEvaluationInput,
} from "../../src/substrate/evidence/contract.js";
import { provePayment, trustFrom } from "../../src/substrate/evidence/payment.js";
import { measureAndCheckWriteCapacity, verifyStateEvidence } from "../../src/substrate/evidence/state.js";
import { buildSignedChain, FIXTURE_TX_A, FIXTURE_TX_B, makeValidators } from "./fixtures/evidence-state/builder.js";

function example(options: Parameters<typeof buildSignedChain>[0] = {}) {
  const { input, raw, trust } = buildSignedChain(options);
  const profileRevision = PHASE1_PROFILE_REVISION;
  return {
    input: {
      ...input, expect: { ...input.expect, profileRevision }, packet: { ...input.packet, profileRevision },
    },
    raw, trust,
  };
}

const pending = {
  verdict: "unknown", reason: "proof-unverified", effects: ["retain-evidence", "reobserve-readonly"],
};
const verified = ["retain-evidence", "allow-consumer-check"];

it("keeps a claim separate from a verified value, changed roster or empty address", async () => {
  const next = makeValidators(4);
  const first = makeValidators(4);
  const changed = example({ validators: first, listAt: i => i < 2 ? first : next });
  expect(changed.input.packet.validators!.transitions).toHaveLength(1);
  for (const { input, raw, trust } of [example({ startHeight: 99, blockCount: 3 }), changed, example({ absenceLabel: "empty" })]) {
    expect(evaluateStateEvidence(input)).toMatchObject(pending);
    expect(await verifyStateEvidence(input, raw, trust)).toMatchObject({
      verdict: input.packet.value.status, effects: verified,
    });
    expect(await verifyStateEvidence(input, raw, { ...trust, checkpoint: null })).toMatchObject(pending);
  }
});

it("checks the proof against the packet even for an entitled read without inline data", async () => {
  const { input, raw, trust } = example({ requireInlineValue: false, requirePublicVisibility: false });
  if (input.packet.value.status !== "present") throw new Error("expected a stored value");
  const { valueBytes, ...cell } = input.packet.value.cells[0]!;
  expect(valueBytes).toBeDefined();
  const entitled = (valueHash: string): StateEvidenceEvaluationInput => ({
    ...input, packet: { ...input.packet, value: {
      status: "present", cells: [{ ...cell, valueHash, visibility: "entitled" }],
    } },
  });
  const other = entitled(FIXTURE_TX_B);
  expect(evaluateStateEvidence(other)).toMatchObject(pending);
  expect(await verifyStateEvidence(other, raw, trust)).toMatchObject({
    verdict: "invalid", reason: "evidence-contradictory", effects: ["retain-evidence"],
  });
  expect(await verifyStateEvidence(entitled(cell.valueHash), raw, trust)).toMatchObject({
    verdict: "present", visibility: "entitled", effects: verified,
  });
});

it("checks the receipt envelope before trusting the stage or the current record", () => {
  const { input: { expect: question, packet, clock, limits } } = example({ startHeight: 99, blockCount: 3 });
  const shared = {
    writer: question.expectedOwner, chain: question.chain, logicalAddress: question.logicalAddress,
    nativeAddress: question.nativeAddress!, operation: "create", nonce: 7,
    transactionHash: FIXTURE_TX_A, contentHash: FIXTURE_TX_B,
  } as const;
  const receipt: WriteReceiptEvaluationInput = {
    clock: clock!, limits,
    expected: { ...shared, contractVersion: "1", profileRevision: question.profileRevision, kind: "storage-write",
      expectedProgramName: question.expectedProgramName!, expectedResultIndex: 2 },
    observed: { ...shared, stage: "final", visibility: "public", programName: question.expectedProgramName!,
      executionBlockHeight: 100, observedResultIndex: 2, createdByTx: FIXTURE_TX_A, latestMutationTx: FIXTURE_TX_A,
      point: packet.point!, validators: packet.validators! },
  };
  const { observed, expected } = receipt;
  expect(evaluateWriteReceipt(receipt)).toMatchObject(pending);
  const prefix = { ...observed, nonce: 8, packetBytes: 1_048_577 };
  expect(evaluateWriteReceipt({ ...receipt, observed: prefix })).toMatchObject({
    verdict: "invalid", reason: "input-too-large", effects: ["none"],
  });
  expect(evaluateWriteReceipt({ ...receipt, expected: { ...expected, kind: "verify-result" } })).toMatchObject({
    verdict: "unsupported", reason: "unsupported-kind", effects: ["none"],
  });
  for (const change of [{ operation: "update" } as const, { contentHash: FIXTURE_TX_A }, { metadataHash: FIXTURE_TX_A }]) {
    expect(evaluateWriteReceipt({ ...receipt, observed: { ...observed, ...change } })).toMatchObject({
      verdict: "invalid", reason: "execution-mismatch", effects: ["retain-evidence"],
    });
  }
  for (const visibility of ["unknown", "unavailable"] as const) {
    const decision = evaluateWriteReceipt({ ...receipt, observed: { ...observed, visibility } });
    expect(decision).toMatchObject({ ...pending, reason: "evidence-unavailable", visibility });
    expect(decision).not.toHaveProperty("stage");
  }
  const { clock: removed, ...withoutClock } = receipt;
  expect(removed).toBeDefined();
  expect(evaluateWriteReceipt(withoutClock)).toMatchObject({ ...pending, reason: "freshness-unverified" });
  expect(evaluateWriteReceipt(receipt)).toMatchObject(pending);
});

it("measures complete native JSON including multibyte metadata and never authorizes signing", () => {
  const write = { value: "example", metadata: { label: "€" } };
  const limit = Buffer.byteLength(JSON.stringify(write));
  expect(measureAndCheckWriteCapacity(write, limit)).toEqual({
    status: "within-limit", encodedWriteBytes: limit, maxEncodedWriteBytes: limit, permitsCapacity: true, effects: ["none"],
  });
  expect(measureAndCheckWriteCapacity(write, limit - 1)).toMatchObject({
    reason: "write-limit-exceeded", permitsCapacity: false, effects: ["none"],
  });
  expect(measureAndCheckWriteCapacity(write, undefined)).toMatchObject({
    reason: "unsupported-capability", permitsCapacity: false, effects: ["none"],
  });
});

it("ends a lookup at forty short walks and resumes from saved progress for this and the next transaction", async () => {
  const { trust, blocks, validatorLists } = buildSignedChain({
    blockCount: 43, widePoolFrom: null,
    transactionsFor: (_, h) => h === 141 ? [FIXTURE_TX_A] : h === 142 ? [FIXTURE_TX_B] : [],
  });
  const starts: number[] = [];
  const read = async (from: number) => {
    starts.push(from);
    return { blocks: blocks.slice(from - 100, from - 98), validatorLists };
  };
  const lookup = { start: trust, read, blockNumber: 141, txHash: FIXTURE_TX_A };
  const stopped = await provePayment(lookup);
  expect(starts).toEqual(Array.from({ length: 40 }, (_, i) => 100 + i));
  if (stopped.state !== "further") throw new Error("expected progress only");
  expect(stopped.last.height).toBe(140);
  const saved = { ...trust.checkpoint!, genesisHash: trust.chain.genesisHash };
  const reached = JSON.parse(JSON.stringify(stopped.last));
  for (const txHash of [FIXTURE_TX_A, FIXTURE_TX_A, FIXTURE_TX_B]) {
    const blockNumber = txHash === FIXTURE_TX_A ? 141 : 142;
    const start = trustFrom(trust.chain, trust.signing, saved, reached, blockNumber);
    expect(await provePayment({ start, read, txHash, blockNumber })).toMatchObject({
      state: "listed", txHash, block: { height: blockNumber },
    });
  }
  expect(starts.slice(40)).toEqual([140, 140, 140, 141]);
}, 15_000);
