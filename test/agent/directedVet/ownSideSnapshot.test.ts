import { expect, it } from "vitest";

import { ownSide, type CopyQuestion } from "../../../src/index.js";
import type { OwnRecordRow } from "../../../src/agent/directedVet/ownRecord.js";
import { ownSide as fromCopies } from "../../../src/agent/directedVet/recordCopies.js";
import { BASE_REQUIREMENT } from "../../../src/credentials/requirement.js";
import { DIRECTIONS } from "../../../src/identity/presentationContract.js";
import { OTHER_JOB } from "../../identity/presentationCases.js";
import { DEPS, fetched, makeWorld, REGISTRY, STRANGER, type Copy } from "./recordCopiesWorld.js";

it("both evaluators can read their own presence record only under the authenticated session snapshot", async () => {
  for (const direction of DIRECTIONS) {
    const world = makeWorld(direction, BASE_REQUIREMENT);
    const question = { ...world.question, sessionRecipeRegistrySnapshotHash: REGISTRY };
    const saved = ({ signature, ...body }: Copy) => ({
      ...world.ownRow(), evaluator: question.evaluation.evaluator, body, signature, registryHash: REGISTRY,
      presence: { sessionRecipeRegistrySnapshotHash: REGISTRY }, freshness: [], dealSpecific: [], receipt: world.receiptOf(body),
    }) as unknown as OwnRecordRow;
    const row = saved(world.genuine());
    const read = async (record: OwnRecordRow, ask: CopyQuestion = question, deps = DEPS) =>
      fetched(await ownSide(record, ask, deps)).copies[0]!;

    for (const copy of [row, row, JSON.parse(JSON.stringify(row))]) {
      expect(await read(copy)).toMatchObject({ verification: { status: "valid" }, signed: null, receipt: row.receipt });
    }
    const wrong = { ...question, sessionRecipeRegistrySnapshotHash: "4".repeat(64) };
    expect((await read(row, wrong)).verification.status).not.toBe("valid");
    const inconsistent = { ...row, presence: { sessionRecipeRegistrySnapshotHash: wrong.sessionRecipeRegistrySnapshotHash } };
    expect((await read(inconsistent)).verification.status).not.toBe("valid");
    for (const deps of [
      { ...DEPS, isSessionRecipeRegistrySnapshotAuthenticated: () => false },
      { ...DEPS, verifyIdentityPresentation: () => false },
      { ...DEPS, isPresentedClaimControlled: () => false },
    ]) {
      expect((await read(row, question, deps)).verification.status).not.toBe("valid");
    }
    const foreign = await read(saved(world.recordOf(question, STRANGER)));
    expect(foreign.verification.status).not.toBe("valid");
    expect(foreign.signed).toBeNull();

    const evaluation = { ...question.evaluation, session: { ...question.evaluation.session, job: OTHER_JOB.job } };
    const next = { ...question, evaluation, presented: { ...question.presented, for: evaluation } };
    expect((await read(row, next)).verification.status).not.toBe("valid");
    const fresh = saved(world.recordOf(next, world.evaluator, { jobId: OTHER_JOB.job }));
    expect((await read({ ...fresh, receipt: null }, next)).verification.status).toBe("valid");
  }
  expect(ownSide).toBe(fromCopies);
});

it("omitting the snapshot preserves the public unsigned answers and signed mismatch evidence", async () => {
  const world = makeWorld("buyerAboutSeller", BASE_REQUIREMENT);
  const omit = ({ evaluation, requirement, presented }: CopyQuestion) => ({ evaluation, requirement, presented });
  const ask = omit(world.ownQuestion);
  for (const decision of ["pass", "fail", "error", "indeterminate"]) {
    expect(await ownSide({ ...world.ownRow(decision), signature: null }, ask, DEPS))
      .toEqual({ for: ask.evaluation, state: decision === "fail" ? "failed-unsigned" : "absent" });
  }
  expect(fetched(await ownSide(world.ownRow(), ask, DEPS)).copies[0]!.verification.status).toBe("valid");
  const { signature, ...body } = world.genuine();
  const row = { ...world.ownRow(), body, signature, receipt: null } as unknown as OwnRecordRow;
  expect(fetched(await ownSide(row, omit(world.question), DEPS)).copies[0]).toMatchObject({
    verification: { status: "invalid", code: "expectation-shape" }, signed: { ...body, signature }, receipt: null,
  });
});
