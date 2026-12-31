// One CI shard of the client package suite: DACS_CLIENT_TEST_SHARD=K/N (required) picks the files
// scripts/ci-shards.mjs assigns to shard K of N. It does what `npm test --workspace @kynesyslabs/dacs-client` does
// for those files: each file once with the package
// runner's own rules (packages/dacs-client/scripts/test.mjs, runTests: one `node --test --test-concurrency=1`
// process per file from the package directory; a file fails on a non-zero exit, no `# tests` line, zero tests, or
// no registered test cases). File discovery is the package runner's discoverTests, so both see the same files.
// A file in SPLIT_FILES runs in every shard that holds some of its tests, with the other tests skipped by exact name
// (allExcept in ci-test-names.mjs); the shard then fails unless the tests that ran are exactly the ones it was given.
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { discoverTests } from "../packages/dacs-client/scripts/test.mjs";
import { parseShard, shardEntries, splitTests } from "./ci-shards.mjs";
import { runSome } from "./ci-test-names.mjs";

const packageDir = join(dirname(fileURLToPath(import.meta.url)), "../packages/dacs-client");
const shard = parseShard(process.env.DACS_CLIENT_TEST_SHARD, "client");
// The test processes never see the shard variable.
const env = { ...process.env };
delete env.DACS_CLIENT_TEST_SHARD;

const all = discoverTests(packageDir);
if (all.length === 0) throw new Error("no executable package tests found");
const split = splitTests("client", all, packageDir);
const entries = shardEntries("client", all, split, shard.index);
console.log(`[client-tests] shard ${shard.index}/${shard.count}: ${entries.length} of ${all.length} files`);
const { node } = process.versions;
console.log(`[client-tests] node ${node}`);
let failed = false;
let tests = 0;
for (const { file, tests: given } of entries) {
  let result;
  let wrong = null;
  if (given === null) {
    result = spawnSync(process.execPath, ["--test", "--test-concurrency=1", file], { cwd: packageDir, encoding: "utf8", maxBuffer: 16 << 20, env });
  } else {
    console.log(`[client-tests] ${file}: ${given.length} of its ${split[file].length} tests in this shard`);
    ({ result, wrong } = runSome(file, split[file], given, { cwd: packageDir, env, args: ["--test-concurrency=1"] }));
  }
  process.stdout.write(result.stdout ?? ""); process.stderr.write(result.stderr ?? "");
  const count = /^# tests (\d+)$/m.exec(result.stdout ?? "");
  // Node counts a file with no test() calls as one successful file subtest.
  const fileOnly = (result.stdout ?? "").split("\n").some((line) => line === `# Subtest: ${file}` || line === `# Subtest: ${join(packageDir, file)}`);
  if (result.status !== 0 || !count || Number(count[1]) === 0 || fileOnly || wrong) {
    // Node also lists the file as a subtest when its process crashed, last and with the signal. Cases that never wait
    // are all reported after the last one ends, so 0 cases reported does not mean that none ran.
    const own = fileOnly ? result.stdout.slice(result.stdout.lastIndexOf("# Subtest: ")) : "";
    const signal = /^ {2}signal: '(SIG\w+)'$/m.exec(own)?.[1];
    const code = /^ {2}exitCode: (\d+)$/m.exec(own)?.[1];
    const ended = `${signal ?? (code ? `exit ${code}` : `test runner ${result.signal ?? `exit ${result.status}`}`)} on Node ${node}`;
    const why = fileOnly && result.status !== 0 ? `${ended}, ${Math.max(0, Number(count?.[1] ?? 0) - 1)} test cases reported before the file's process ended`
      : fileOnly ? "no registered test cases" : wrong ?? `${ended}, registered ${count?.[1] ?? "no"} tests`;
    console.error(`[client-tests] FAIL ${file}: ${result.error?.message ?? why}`);
    failed = true;
  } else {
    console.log(`[client-tests] ${file}: # tests ${count[1]}`);
    tests += Number(count[1]);
  }
}
console.log(`[client-tests] shard ${shard.index}/${shard.count}: ${entries.length} files, ${tests} tests passed${failed ? ", with failures" : ""}`);
process.exitCode = failed ? 1 : 0;
