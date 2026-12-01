import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const { engineBaselineProblems, loadEngineBaseline } = await import("../../scripts/check-node-engine-baseline.mjs");
const model = loadEngineBaseline();
const problems = (change: (copy: typeof model) => void = () => undefined) => {
  const copy = structuredClone(model);
  change(copy);
  return engineBaselineProblems(copy);
};

describe("node engine and container audit baseline guard", () => {
  it("accepts the reviewed manifests, workflow nodes and sourced baseline", () => {
    expect(problems()).toEqual([]);
    const cli = spawnSync(process.execPath, ["scripts/check-node-engine-baseline.mjs"], { encoding: "utf8" });
    expect(cli.status, cli.stderr).toBe(0);
  });

  it("fails closed for an unsupported workflow Node, a bare major, and a stale engine waiver", () => {
    expect(problems((copy) => {
      copy.workflows.push({ file: ".github/workflows/extra.yml", jobs: [{ id: "job", versions: [{ version: "18.20.4" }], steps: [], runs: "" }] });
    }).join("\n")).toMatch(/18\.20\.4 does not satisfy/);
    expect(problems((copy) => {
      copy.workflows.push({ file: ".github/workflows/extra.yml", jobs: [{ id: "job", versions: [{ version: "20" }], steps: [], runs: "" }] });
    }).join("\n")).toMatch(/unsupported Node spec "20"/);
    const waiver = model.baseline.policyFindings.engineViolations[0];
    expect(problems((copy) => {
      copy.baseline.policyFindings.engineViolations[0] = { ...waiver, required: { node: ">=20.19.0" } };
    }).join("\n")).toMatch(/stale engine waiver/);
  });

  it("fails closed when a waived finding or advisory has no source", () => {
    expect(problems((copy) => {
      copy.baseline.policyFindings.engineViolations.push({
        package: "example@1.0.0", location: "node_modules/example", integrity: "sha512-abc",
        required: { node: ">=99" },
      });
    }).join("\n")).toMatch(/example@1\.0\.0 at node_modules\/example has no source/);
    expect(problems((copy) => {
      copy.baseline.advisoryIds.push("GHSA-2222-2222-2222");
    }).join("\n")).toMatch(/GHSA-2222-2222-2222 has no source/);
    expect(problems((copy) => {
      copy.baseline.policyFindings.additionalSources.push({ commit: "abc", job: "", evidence: "", dispositions: [] });
    }).join("\n")).toMatch(/source commit is not a 40-digit hex sha/);
  });

  it("fails closed when the floating Node 22 client leg drops its runtime guard", () => {
    expect(problems((copy) => { copy.clientGuard = false; }).join("\n")).toMatch(/floating Node 22/);
  });
});
