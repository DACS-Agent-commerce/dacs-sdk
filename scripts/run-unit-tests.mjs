// One CI shard of the root Vitest suite (`npm test`): DACS_UNIT_TEST_SHARD=K/N (required) picks the files
// scripts/ci-shards.mjs assigns to shard K of N. File discovery is Vitest's own (`vitest list --filesOnly`, with
// vitest.config.ts), so the shards together run exactly the files `npm test` runs, each once, with the same config.
// The shard runs Vitest as `npm test -- <options> <files>`, so its tests see the same npm environment as under
// `npm test` (some read npm_execpath, for example).
// Vitest reads file arguments as filters (a path also selects any other file whose path contains it), so the shard
// writes Vitest's JSON report and fails unless the files that ran are exactly the ones it was given.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { parseShard, shardFiles, unitDir, unitFiles } from "./ci-shards.mjs";

const shard = parseShard(process.env.DACS_UNIT_TEST_SHARD, "unit");
// The test processes never see the shard variable.
const env = { ...process.env };
delete env.DACS_UNIT_TEST_SHARD;

const all = unitFiles();
const files = shardFiles("unit", all, shard.index);
if (files.length === 0) throw new Error(`unit shard ${shard.index}/${shard.count} has no files`);
console.log(`[unit-tests] shard ${shard.index}/${shard.count}: ${files.length} of ${all.length} files`);

const scratch = mkdtempSync(join(tmpdir(), "dacs-unit-shard-"));
const report = join(scratch, "vitest-report.json");
let failed = false;
try {
  // Naming any reporter turns off the github-actions reporter Vitest adds by itself under GitHub Actions,
  // so ask for it again there to keep failing tests annotated on the pull request.
  const reporters = ["--reporter=default", "--reporter=json"];
  if (process.env.GITHUB_ACTIONS === "true") reporters.push("--reporter=github-actions");
  const child = spawnSync("npm", [
    "test", "--", ...reporters, `--outputFile.json=${report}`, ...files,
  ], { cwd: unitDir, stdio: "inherit", env });
  if (child.error) throw child.error;
  if (child.status !== 0) {
    console.error(`[unit-tests] FAIL vitest exited ${child.status}`);
    failed = true;
  }
  const result = JSON.parse(readFileSync(report, "utf8"));
  const ran = result.testResults.map((entry) => relative(unitDir, entry.name).split(sep).join("/")).sort();
  const missing = files.filter((file) => !ran.includes(file));
  const extra = ran.filter((file, index) => !files.includes(file) || ran.indexOf(file) !== index);
  if (missing.length > 0 || extra.length > 0) {
    console.error(`[unit-tests] FAIL files given but not run: ${missing.join(", ") || "none"}; run but not given, or run twice: ${extra.join(", ") || "none"}`);
    failed = true;
  }
  console.log(`[unit-tests] shard ${shard.index}/${shard.count}: ${ran.length} files, ${result.numTotalTests} tests ` +
    `(${result.numPassedTests} passed, ${result.numFailedTests} failed, ${result.numPendingTests} skipped, ${result.numTodoTests} todo)` +
    `${failed ? ", with failures" : ""}`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
