import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";

const directory = new URL("../../.github/workflows/", import.meta.url), read = name => parse(readFileSync(new URL(name, directory), "utf8"));
const { scripts } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
const workflow = read("package-artifact.yml"), FIXTURE_RUN = "npm run release:qualification:test", PRODUCTION_RUN = "release:qualification:run";

test("the fixture purchase runs in a job without credentials, on the release's Node with the Node 20 binary recorded for its import child", () => {
  const job = workflow.jobs["two-process-fixture"], prepared = workflow.jobs["release-packages"].steps, runs = job.steps.map(step => step.run);
  assert.deepEqual([job["runs-on"], job["timeout-minutes"], job.permissions ?? workflow.permissions], ["ubuntu-latest", 30, { contents: "read" }]);
  for (const name of ["if", "environment", "env", "continue-on-error", "services", "container"]) assert.equal(job[name], undefined, name);
  assert.doesNotMatch(JSON.stringify(job), /secrets|github\.token|GITHUB_TOKEN|continue-on-error/);
  assert.deepEqual(job.steps[0], prepared[0]);
  assert.equal(job.steps[0].with["persist-credentials"], false);
  const setups = job.steps.flatMap((step, index) => step.uses?.startsWith("actions/setup-node@") ? [index] : []);
  assert.deepEqual(setups.map(index => job.steps[index].with["node-version"]), ["22.22.2", "20.19.0", "22.22.2"]);
  assert.deepEqual(runs[setups[1] + 1].trim().split("\n"), ['test "$(node --version)" = v20.19.0', 'echo "RELEASE_NODE20_BINARY=$(command -v node)" >> "$GITHUB_ENV"']);
  // The pin comes after the last Node setup, so npm stays the pinned one. From there to the builds the job prepares as release-packages does.
  const pin = job.steps.findIndex(step => step.name === "Pin release npm client"), first = prepared.findIndex(step => step.name === "Pin release npm client");
  const last = prepared.findIndex(step => step.name === "Build workspace packages"), built = pin + last - first;
  assert.equal(pin, setups.at(-1) + 1);
  assert.deepEqual(runs.slice(pin, built + 1), prepared.slice(first, last + 1).map(step => step.run));
  assert.deepEqual(job.steps.slice(built + 1, -2).map(step => [step.run, step["timeout-minutes"]]), [["npm rebuild better-sqlite3\ntest -f node_modules/better-sqlite3/build/Release/better_sqlite3.node\n", undefined], [FIXTURE_RUN, 21]]);
  // The installed buyer driver's own test takes 15 minutes, so it runs in release-packages only.
  assert.ok(prepared.some(step => step.run === "npm run release:test"));
  assert.ok(scripts["release:test"].includes(" test/scripts/release-*.test.mjs "));
});

test("after the fixture purchases the job requires a record that says full, and a failed job uploads the run's evidence folder", () => {
  const [scope, upload] = workflow.jobs["two-process-fixture"].steps.slice(-2), written = scope.run.split(" ").at(-1);
  assert.deepEqual([scope.if, written], [undefined, "/tmp/release-fixture-evidence-*/runs/*/two-process-run.json"]);
  const directory = mkdtempSync(join(tmpdir(), "fixture-scope-"));
  try {
    const run = join(directory, "release-fixture-evidence-a/runs/fixture-b"), check = () => spawnSync("bash", ["-e", "-c", scope.run.replace("/tmp/", directory + "/")]).status;
    assert.notEqual(check(), 0, "no record");
    mkdirSync(run, { recursive: true });
    for (const [record, passes] of [[{ scope: "full" }, true], [{ scope: "imports-only" }, false], [{ cause: '"scope":"full"', scope: "imports-only" }, false]]) {
      writeFileSync(join(run, "two-process-run.json"), JSON.stringify(record));
      assert.equal(check() === 0, passes, JSON.stringify(record));
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
  const step = { ...upload };
  delete step.name;
  assert.deepEqual(step, { if: "${{ failure() }}", uses: "actions/upload-artifact@b7c566a772e6b6bfb58ed0dc250532a479d7789f",
    with: { name: "two-process-fixture-evidence-${{ github.run_attempt }}", path: "/tmp/release-fixture-evidence-*/", "if-no-files-found": "warn", "retention-days": 30 } });
});

test("no workflow runs the production qualification command, and the package file defines it beside the fixture run", () => {
  assert.deepEqual([scripts[PRODUCTION_RUN], scripts["release:qualification:test"]], ["node scripts/run-qualification.mjs", "node test/release/two-process/run.mjs"]);
  const steps = readdirSync(directory).filter(name => /\.ya?ml$/.test(name)).flatMap(name => Object.entries(read(name).jobs).flatMap(([id, job]) => (job.steps ?? []).map(step => [name + " " + id, step.run ?? ""])));
  assert.deepEqual(steps.filter(([, run]) => run.includes(PRODUCTION_RUN) || run.includes("run-qualification.mjs")), []);
  assert.deepEqual(steps.filter(([, run]) => run.includes("release:qualification:test")), [["package-artifact.yml two-process-fixture", FIXTURE_RUN]]);
});
