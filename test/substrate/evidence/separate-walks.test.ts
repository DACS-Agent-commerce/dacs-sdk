import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { decidePair, type FetchedRecords } from "../../../src/agent/directedVet/decide.js";
import { expectedEvaluations, type Direction } from "../../../src/identity/presentationContract.js";
import { expectedPeerWrite, verifyStateEvidence, whatWriteDid } from "../../../src/substrate/evidence/index.js";
import { PHASE1_PROFILE_REVISION as profileRevision } from "../../../src/substrate/evidence/types.js";
import { BUNDLES, JOB_DEADLINE, REQUIREMENTS, SESSION } from "../../identity/presentationCases.js";
import { buildSignedChain, FIXTURE_TX_A, makeTree, makeValidators } from "../fixtures/evidence-state/builder.js";

it("keeps a confirmed write at done when only a separate later walk proves the named record", async () => {
  const validators = makeValidators(4), owner = validators[0]!.identity;
  const logicalAddress = "dacs2:composite:01ARZ3NDEKTSV4RRFFQ69G5FAV:subject";
  const record = { overallDecision: "pass" };
  const tree = makeTree(owner, [{ label: "vet", logicalAddress, value: record }]);
  const blockNumber = 103;
  function walk(startHeight: number) {
    const { raw, input, trust } = buildSignedChain({ validators, owner, tree, startHeight,
      startTimestampSec: 1_767_225_600 + startHeight * 10, widePoolFrom: null,
      transactionsFor: (_, h) => h === blockNumber ? [FIXTURE_TX_A] : [],
    });
    return { raw, trust, input: { ...input,
      expect: { ...input.expect, profileRevision, kind: "vet-receipt" as const },
      packet: { ...input.packet, profileRevision },
    } };
  }
  const early = walk(100), late = walk(360);
  const { value } = late.input.packet;
  if (value.status !== "present") throw new Error("Missing record");
  const row = { hash: FIXTURE_TX_A, content: { from: owner, nonce: 1 }, status: "confirmed", blockNumber };
  const write = expectedPeerWrite({ writer: owner, logicalAddress, record }, value.cells[0]!, row,
    { chain: early.trust.chain, kind: "vet-receipt" })!;
  const facts = { status: { state: "included", blockNumber }, row, finalResultFrom: "not-active" as const };
  expect(await whatWriteDid(write, facts, early)).toEqual({ did: "stored", block: blockNumber });
  expect((await verifyStateEvidence(late.input, late.raw, late.trust)).verdict).toBe("present");
  expect(await whatWriteDid(write, facts, late)).toEqual({ did: "unknown", reason: "evidence-unavailable" });
  expect(await whatWriteDid(write, facts, { ...early, input: late.input })).toEqual({
    did: "done", block: blockNumber, reason: "evidence-unavailable",
  });
});

it("keeps signed passes without receipts unpaid and closes at the local deadline", () => {
  const { records } = JSON.parse(readFileSync(new URL("../../fixtures/directed-vet/handoffs.json", import.meta.url), "utf8"));
  const expected = expectedEvaluations(SESSION, REQUIREMENTS);
  if (!expected.ok) throw new Error(expected.refusal);
  function pending(direction: Direction, key: string): FetchedRecords {
    if (!expected.ok) throw new Error(expected.refusal);
    return { state: "fetched", presented: { for: expected.evaluations[direction], challenge: "ch-" + direction,
      bundle: BUNDLES[direction] }, copies: [{ signed: null, receipt: null, verification: {
        status: "valid", record: records[key], freshness: [], dealSpecific: [], freshnessRecipes: [], dealSpecificRecipes: [],
      } }] };
  }
  const sides = { buyerAboutSeller: pending("buyerAboutSeller", "buyerPass"),
    sellerAboutBuyer: pending("sellerAboutBuyer", "sellerPass") };
  for (const offset of [-1, 0, 1]) {
    const decision = decidePair({ session: SESSION, requirements: REQUIREMENTS, sides,
      time: { now: JOB_DEADLINE + offset, uncertainty: 0 }, deadline: JOB_DEADLINE });
    expect(decision.refusal).toBeNull();
    expect(decision.mutual).toBeNull();
    expect(decision.job).toBe(offset < 0 ? "waits" : "ends-if-unpaid");
  }
});
