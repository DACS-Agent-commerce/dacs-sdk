import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { buildTestChild } from "../support/negotiationChild.js";

const root = mkdtempSync(join(tmpdir(), "paid-delivery-"));
const child = "test/fixtures/paid-delivery-child";
beforeAll(() => buildTestChild(root, child));
afterAll(() => rmSync(root, { recursive: true, force: true }));

for (const point of ["handoff", "delivery", "intent", "publication", "outcome", "completed"]) {
  test(`retains a single paid delivery and its signatures across a stop after ${point}`, () => {
    const dir = mkdtempSync(join(root, "store-"));
    const start = (stage: string) => spawnSync(process.execPath, [join(root, child + ".js"), dir, stage], { encoding: "utf8" });
    const first = start(point);
    expect(first.signal, first.stderr + first.stdout).toBe("SIGKILL");
    const resume = () => {
      const next = start("resume");
      expect(next.status, next.stderr).toBe(0);
      return JSON.parse(next.stdout);
    };
    const result = resume();
    const waiting = point === "intent";
    expect(result, JSON.stringify(result)).toMatchObject({
      decision: waiting ? "indeterminate" : "completed", permit: "already-consumed",
    });
    expect(resume()).toEqual(result);
    expect(readFileSync(join(dir, "calls"), "utf8").trim().split("\n")).toEqual([
      "auditSourceCommitmentSigner", "delivery", "evidenceSigner", ...waiting ? [] : ["publication"],
    ]);
  });
}
