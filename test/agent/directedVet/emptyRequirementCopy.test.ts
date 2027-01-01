import { describe, expect, it } from "vitest";

import type { OwnRecordRow } from "../../../src/agent/directedVet/ownRecord.js";
import { checkCopy, keepCopy, otherSide, ownSide } from "../../../src/agent/directedVet/recordCopies.js";
import { BASE_REQUIREMENT } from "../../../src/credentials/requirement.js";
import { DIRECTIONS } from "../../../src/identity/presentationContract.js";
import { NOTHING_ASKED } from "../../identity/presentationCases.js";
import { DEPS, fetched, makeRows, makeWorld, REGISTRY, type Copy } from "./recordCopiesWorld.js";

// `ownRecord` decides "fail" for an empty requirement and a DID presenter. See ownRecord.test.ts.
describe.each(DIRECTIONS)("an empty requirement under the session's registry snapshot: %s", (direction) => {
  const world = makeWorld(direction, NOTHING_ASKED);
  const question = { ...world.question, sessionRecipeRegistrySnapshotHash: REGISTRY };
  const pass = world.genuine();
  const fail = world.genuine({ overallDecision: "fail" });
  const mismatch = { status: "invalid", code: "aggregation-mismatch" };

  it("verifies the fail record that the other side writes", async () => {
    expect((await checkCopy(fail, null, question, DEPS)).verification.status).toBe("valid");
    const rows = makeRows();
    expect(await keepCopy(rows, fail, question, DEPS)).toBe(true);
    const side = fetched(await otherSide(rows, [], question, DEPS, async (record) => ({ from: "chain", receipt: world.receiptOf(record) })));
    expect(side.copies.map(({ verification }) => verification.status)).toEqual(["valid"]);
  });

  it("refuses a pass record of the other side but keeps its signature as evidence", async () => {
    expect(await checkCopy(pass, null, question, DEPS)).toMatchObject({ verification: mismatch, signed: pass });
  });

  it("reads our own records by the same rule", async () => {
    const read = async ({ signature, ...body }: Copy) => {
      const row = { ...world.ownRow(), evaluator: question.evaluation.evaluator, body, signature, receipt: null,
        registryHash: REGISTRY, presence: { sessionRecipeRegistrySnapshotHash: REGISTRY } } as unknown as OwnRecordRow;
      return fetched(await ownSide(row, question, DEPS)).copies[0]!.verification;
    };
    expect((await read(fail)).status).toBe("valid");
    expect(await read(pass)).toMatchObject(mismatch);
  });

  it("leaves a requirement that asks for a claim as it was", async () => {
    const asked = makeWorld(direction, BASE_REQUIREMENT);
    const under = { ...asked.question, sessionRecipeRegistrySnapshotHash: REGISTRY };
    expect((await checkCopy(asked.genuine(), null, under, DEPS)).verification.status).toBe("valid");
    expect((await checkCopy(asked.genuine({ overallDecision: "fail" }), null, under, DEPS)).verification).toMatchObject(mismatch);
  });
});
