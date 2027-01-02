// scripts/ci-shards.mjs, scripts/ci-test-names.mjs and the seller and kit-client runners: the shard
// split, and the per-test split of a long file.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import {
  DEFAULT_TEST_WEIGHT, EVENTS, SHARDS, SHARD_BUDGET_MINUTES, SPLIT_FILES, TEST_WEIGHTS, WEIGHTS, assign, assignUnits, checkPartition,
  checkPlan, checkWeights, clientDir, clientFiles, kitClientDir, kitClientFiles, plan, sellerDir, sellerFiles, splitTests, unitDir, unitFiles,
} from "../../scripts/ci-shards.mjs";
import { allExcept, exactPattern, listTests, runSome } from "../../scripts/ci-test-names.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");

function scratch(t, files) {
  const dir = mkdtempSync(join(tmpdir(), "ci-shards-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

const SAMPLE = [
  "import { test } from 'node:test';",
  "globalThis.loaded = true;",
  "test('alpha (one)', () => {});",
  'test("beta\'s [two] $x", () => {});',
  "for (const n of [1, 2]) test(`gamma ${n}`, () => {});",
  "test('gamma 1 and more', () => {});",
  "test('throws if run', () => { throw new Error('ran'); });",
].join("\n");
const SAMPLE_NAMES = ["alpha (one)", "beta's [two] $x", "gamma 1", "gamma 2", "gamma 1 and more", "throws if run"];

test("listTests lists every top-level test, loop-made ones included, without running any", (t) => {
  const dir = scratch(t, { "a.test.mjs": SAMPLE });
  assert.deepEqual(listTests("a.test.mjs", dir), SAMPLE_NAMES);
});

test("listTests refuses files it cannot list exactly", (t) => {
  const dir = scratch(t, {
    "skip.test.mjs": "import { test } from 'node:test'; test('a', () => {}); test.skip('b', () => {});",
    "describe.test.mjs": "import { describe, test } from 'node:test'; describe('d', () => test('a', () => {}));",
    "name.test.mjs": "import { test } from 'node:test'; test(() => {});",
    "empty-name.test.mjs": "import { test } from 'node:test'; test('', () => {});",
    "root-name.test.mjs": "import { test } from 'node:test'; test('<root>', () => {});",
    "mock.test.mjs": "import test, { mock } from 'node:test'; test('a', () => mock.fn());",
    "default-skip.test.mjs": "import test from 'node:test'; test('a', () => {}); test.skip('b', () => {});",
    "default-describe.test.mjs": "import test from 'node:test'; test.describe('d', () => test('a', () => {}));",
  });
  for (const file of ["skip.test.mjs", "describe.test.mjs", "name.test.mjs", "empty-name.test.mjs", "root-name.test.mjs", "mock.test.mjs", "default-skip.test.mjs", "default-describe.test.mjs"]) {
    assert.throws(() => listTests(file, dir), /ci-test-names: loading .* failed/, file);
  }
});

test("listTests lists a file that default-imports node:test, and runSome runs part of it", (t) => {
  const dir = scratch(t, { "a.test.mjs": SAMPLE.replace("import { test } from 'node:test';", "import test from 'node:test';") });
  assert.deepEqual(listTests("a.test.mjs", dir), SAMPLE_NAMES);
  const { result, wrong } = runSome("a.test.mjs", SAMPLE_NAMES, ["gamma 2"], { cwd: dir });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(wrong, null);
});

test("exactPattern matches only its own name", () => {
  for (const name of SAMPLE_NAMES) {
    const re = new RegExp(exactPattern(name));
    for (const other of [...SAMPLE_NAMES, `${name} `, `a ${name}`]) assert.equal(re.test(other), other === name, `${name} vs ${other}`);
  }
});

test("allExcept matches every name but the given ones and node's root", () => {
  for (const name of SAMPLE_NAMES) {
    const re = new RegExp(allExcept([name]));
    assert.ok(!re.test(name) && !re.test("<root>") && !re.test(""), name);
    for (const other of [...SAMPLE_NAMES, `${name} `, `a ${name}`, `${name}\n`, "<anonymous>"]) if (other !== name) assert.ok(re.test(other), `${name} vs ${other}`);
  }
  assert.ok(new RegExp(allExcept([])).test("any"));
});

test("runSome runs exactly the given tests and says so", (t) => {
  const dir = scratch(t, { "a.test.mjs": SAMPLE });
  const given = ["beta's [two] $x", "gamma 1"];
  const { result, wrong } = runSome("a.test.mjs", SAMPLE_NAMES, given, { cwd: dir });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(wrong, null);
  assert.match(result.stdout, /^# tests 2$/m);
});

test("runSome reports a test the listing missed, and a given test that does not exist", (t) => {
  const dir = scratch(t, { "a.test.mjs": SAMPLE });
  // "gamma 2" is missing from the list, so nothing skips it: it runs in this shard although it was not given.
  const listed = SAMPLE_NAMES.filter((name) => name !== "gamma 2");
  const missed = runSome("a.test.mjs", listed, ["alpha (one)"], { cwd: dir });
  assert.match(missed.wrong, /ran but not given, or ran twice: gamma 2/);
  const absent = runSome("a.test.mjs", [...SAMPLE_NAMES, "delta"], ["alpha (one)", "delta"], { cwd: dir });
  assert.match(absent.wrong, /given but not run: delta/);
});

// Node's own root has this name, so a pattern that leaves out the one leaves out the other.
test("runSome refuses a file with a test named <root>, also when the caller's lists miss it", (t) => {
  const dir = scratch(t, { "a.test.mjs": "import { test } from 'node:test'; test('<root>', () => { throw new Error('root body ran'); }); test('plain', () => {});" });
  for (const [all, given] of [[["plain"], ["plain"]], [["<root>", "plain"], ["plain"]], [["<root>", "plain"], ["<root>"]]]) {
    assert.throws(() => runSome("a.test.mjs", all, given, { cwd: dir }), /loading a\.test\.mjs failed .*a test is named "<root>"/);
  }
});

// Each way to register a subtest called "check" next to a top-level test of that name.
for (const [label, imports, subtest] of [
  ["t.test", "{ test }", "t.test('check', body)"],
  ["the named import", "{ test }", "test('check', body)"],
  ["the default import", "test", "test('check', body)"],
  ["a callback only", "{ test }", "t.test(body)"],
  ["options and a callback", "{ test }", "t.test({}, body)"],
  ["an empty name", "{ test }", "t.test('', body)"],
  ["a subtest of a subtest", "{ test }", "t.test('own step', (t) => t.test('check', body))"],
]) {
  test(`runSome never hides a subtest with the name of a test it leaves out: ${label}`, (t) => {
    const file = (body) => [
      `import ${imports} from 'node:test';`,
      "test('check', () => { throw new Error('left out'); });",
      `test('collides', async (t) => { const body = function check() { ${body} }; await ${subtest}; });`,
      "test('plain', (t) => { if (t.name !== 'plain') throw new Error('context changed'); });",
    ].join("\n");
    const dir = scratch(t, { "fails.test.mjs": file("throw new Error('body ran');"), "passes.test.mjs": file("") });
    const names = listTests("fails.test.mjs", dir);
    assert.deepEqual(names, ["check", "collides", "plain"]);
    const fails = runSome("fails.test.mjs", names, ["collides"], { cwd: dir });
    assert.equal(fails.result.status, 1, fails.result.stdout + fails.result.stderr);
    assert.match(fails.result.stdout, /body ran/);
    assert.doesNotMatch(fails.result.stdout, /left out/);
    // A subtest that passes is refused as well, by the count.
    const passes = runSome("passes.test.mjs", names, ["collides"], { cwd: dir });
    assert.match(passes.wrong, /TAP says # tests [23], subtests included/);
    const plain = runSome("fails.test.mjs", names, ["plain"], { cwd: dir });
    assert.equal(plain.result.status, 0, plain.result.stdout + plain.result.stderr);
    assert.equal(plain.wrong, null);
  });
}

test("assignUnits puts every whole file and every test of a split file in exactly one shard", () => {
  const files = ["a.test.mjs", "big.test.mjs", "c.test.mjs"];
  const split = { "big.test.mjs": ["t1", "t2", "t3", "t4", "t5"] };
  const shards = assignUnits("client", files, split);
  assert.equal(shards.length, SHARDS.client);
  const seen = shards.flatMap((list) => list.flatMap((entry) => (entry.tests === null ? [entry.file] : entry.tests.map((name) => `big > ${name}`))));
  assert.deepEqual([...seen].sort(), ["a.test.mjs", "big > t1", "big > t2", "big > t3", "big > t4", "big > t5", "c.test.mjs"]);
  for (const list of shards) for (const entry of list) {
    if (entry.file === "big.test.mjs") assert.deepEqual(entry.tests, split[entry.file].filter((name) => entry.tests.includes(name)));
    else assert.equal(entry.tests, null);
  }
  assert.deepEqual(assignUnits("client", files, split), shards, "the same input gives the same split");
  // These made-up files are not this checkout's client files, so only the real SPLIT_FILES entry is reported missing.
  assert.deepEqual(checkPartition("client", files, split).failures.filter((f) => !/listed in SPLIT_FILES/.test(f)), []);
});

test("assign keeps its file-list shape and never splits a file", () => {
  const files = ["x.test.mjs", "y.test.mjs", "z.test.mjs", ...SPLIT_FILES.seller];
  const lists = assign("seller", files);
  assert.equal(lists.length, SHARDS.seller);
  assert.deepEqual(lists.flat().sort(), [...files].sort());
});

test("plans the same shards for every event ci.yml runs on, and refuses any other event", () => {
  assert.deepEqual(checkPlan(), []);
  for (const event of EVENTS) assert.deepEqual(plan(event), plan("push"), event);
  for (const event of ["pull_request_target", "schedule", "", undefined]) assert.throws(() => plan(event), /unknown event/);
});

test("this checkout: the plan has every client shard on node 22 and the split covers every test once", async () => {
  for (const event of EVENTS) {
    const client = plan(event).filter((entry) => entry.suite === "client");
    assert.deepEqual(client.map((entry) => `${entry["node-version"]} ${entry.shard}`),
      Array.from({ length: SHARDS.client }, (_, i) => `22 ${i + 1}/${SHARDS.client}`), event);
  }
  const files = await clientFiles();
  const split = splitTests("client", files, clientDir);
  assert.deepEqual(Object.keys(split), SPLIT_FILES.client);
  for (const [file, names] of Object.entries(split)) assert.ok(names.length > 1, file);
  assert.deepEqual(checkPartition("client", files, split).failures, []);
  for (const file of SPLIT_FILES.client) assert.ok(!Object.hasOwn(WEIGHTS.client, file), `${file} has a whole-file weight`);
});

// Listing the split seller file loads its imports, so this needs npm run build first (ci.yml runs it after the build).
test("this checkout: the plan has every seller shard on both legs and the split covers every seller test once", () => {
  for (const event of EVENTS) {
    const seller = plan(event).filter((entry) => entry.suite === "seller");
    assert.deepEqual(seller.map((entry) => `${entry["node-version"]} ${entry.part} ${entry.shard}`),
      ["22", "24"].flatMap((node) => Array.from({ length: SHARDS.seller }, (_, i) => `${node} seller-${i + 1} ${i + 1}/${SHARDS.seller}`)), event);
  }
  const files = sellerFiles();
  const split = splitTests("seller", files, sellerDir);
  assert.deepEqual(Object.keys(split), SPLIT_FILES.seller);
  for (const [file, names] of Object.entries(split)) assert.ok(names.length > 1, file);
  const { shards, failures } = checkPartition("seller", files, split);
  assert.deepEqual(failures, []);
  for (const file of SPLIT_FILES.seller) {
    assert.ok(!Object.hasOwn(WEIGHTS.seller, file), `${file} has a whole-file weight`);
    assert.ok(shards.filter((list) => list.some((entry) => entry.file === file)).length > 1, `${file} is spread over shards`);
  }
});

// A file at the default weight counts as half a minute. These run for minutes, so planning them at the default left
// the shard that held several of them past the job time limit.
test("the seller files that take over a minute are planned at their measured time, not the default", () => {
  const slow = {
    "host-lifecycle-ownership.test.mjs": 100, "seller-commitment-resume.test.mjs": 100,
    "seller-payment-evidence-final-checks.test.mjs": 100, "seller-publish-caller-checks.test.mjs": 100,
    "seller-publish-lanes.test.mjs": 100, "seller-vet-resume.test.mjs": 100,
  };
  for (const [file, atLeast] of Object.entries(slow)) {
    assert.ok(Object.hasOwn(WEIGHTS.seller, file), `${file} has a weight`);
    assert.ok(WEIGHTS.seller[file] >= atLeast, `${file} is planned at ${WEIGHTS.seller[file]} s`);
  }
  // seller-delivery-resume is split, so its time is that of its tests.
  const resume = Object.values(TEST_WEIGHTS["seller-delivery-resume.test.mjs"]).reduce((sum, seconds) => sum + seconds, 0);
  assert.ok(resume >= 600, `seller-delivery-resume.test.mjs is planned at ${resume} s`);
});

// A weight whose test is gone, or a test whose weight is missing, would plan the split file at the wrong time.
test("this checkout: every test of seller-delivery-resume is planned at its own time", () => {
  const file = "seller-delivery-resume.test.mjs";
  assert.deepEqual(Object.keys(TEST_WEIGHTS[file]), splitTests("seller", [file], sellerDir)[file]);
});

test("the client files that take over a minute are planned at their measured time, not the default", () => {
  const slow = {
    "test/completed-public-purchase-guards.test.mjs": 125, "test/completed-public-purchase.test.mjs": 145,
    "test/composed-purchase-recovery.test.mjs": 169, "test/package-contents.test.mjs": 210,
    "test/packed-consumer.test.mjs": 175, "test/public-api.test.mjs": 60, "test/purchase-wallet-bridge.test.mjs": 79,
    "test/seller-session-command-handoff.test.mjs": 238, "test/seller-session-resume.test.mjs": 327,
  };
  for (const [file, atLeast] of Object.entries(slow)) {
    assert.ok(Object.hasOwn(WEIGHTS.client, file), `${file} has a weight`);
    assert.ok(WEIGHTS.client[file] >= atLeast, `${file} is planned at ${WEIGHTS.client[file]} s`);
  }
});

test("checkWeights refuses a seller file that has no recorded weight", () => {
  const files = ["payment-recovery.test.mjs", "brand-new.test.mjs"];
  assert.ok(assignUnits("seller", files).flat().some(unit => unit.file === files[1]));
  const guide = readFileSync(join(repoRoot, "scripts/ci-shards.mjs"), "utf8").split("import {")[0];
  assert.match(guide, /Validation rejects missing seller weights/);
  assert.deepEqual(checkWeights("seller", files, assignUnits("seller", files)), ["seller brand-new.test.mjs: no recorded weight"]);
  assert.deepEqual(checkWeights("seller", files.slice(0, 1), assignUnits("seller", files.slice(0, 1))), []);
});

test("checkWeights refuses a shard expected above the time budget, and accepts one at it", () => {
  const file = "seller-host-native-delivery.test.mjs";
  const tests = (count) => Array.from({ length: count }, (_, i) => `an unlisted test ${i}`);
  const perTest = DEFAULT_TEST_WEIGHT;
  const atBudget = (SHARD_BUDGET_MINUTES * 60) / perTest;
  assert.deepEqual(checkWeights("seller", [file], [[{ file, tests: tests(atBudget) }]]), []);
  assert.deepEqual(checkWeights("seller", [file], [[], [{ file, tests: tests(atBudget + 1) }]]),
    [`seller shard 2/2: expected ${SHARD_BUDGET_MINUTES * 60 + perTest} s, above the ${SHARD_BUDGET_MINUTES} minute budget`]);
});

test("this checkout: every seller file has a recorded weight, and no seller shard is expected above the time budget", () => {
  const files = sellerFiles();
  const split = splitTests("seller", files, sellerDir);
  assert.deepEqual(checkWeights("seller", files, assignUnits("seller", files, split)), []);
});

test("this checkout: no seller shard is expected above the time budget", () => {
  const files = sellerFiles();
  const split = splitTests("seller", files, sellerDir);
  const overBudget = checkWeights("seller", files, assignUnits("seller", files, split)).filter((line) => line.includes("minute budget"));
  assert.deepEqual(overBudget, []);
});

test("this checkout: no client or unit shard is expected above the time budget", async () => {
  const client = await clientFiles();
  assert.deepEqual(checkWeights("client", client, assignUnits("client", client)), []);
  const unit = unitFiles();
  assert.deepEqual(checkWeights("unit", unit, assignUnits("unit", unit)), []);
});

test("the seller runner refuses a shard count other than the planned one before it runs any test", () => {
  const child = spawnSync(process.execPath, [join(repoRoot, "scripts/run-seller-tests.mjs")], {
    cwd: repoRoot, encoding: "utf8", env: { ...process.env, DACS_SELLER_TEST_SHARD: `1/${SHARDS.seller + 1}` },
  });
  assert.notEqual(child.status, 0);
  assert.match(child.stderr, new RegExp(`is not K/${SHARDS.seller} for the seller suite`));
  assert.doesNotMatch(child.stdout, /^TAP version/m);
});

test("this checkout: the plan has every unit shard on both legs and all four kit-client shards only on node 22", () => {
  for (const event of EVENTS) {
    const unit = plan(event).filter((entry) => entry.suite === "unit");
    assert.deepEqual(unit.map((entry) => `${entry["node-version"]} ${entry.part} ${entry.shard}`),
      ["22", "24"].flatMap((node) => Array.from({ length: SHARDS.unit }, (_, i) => `${node} unit-${i + 1} ${i + 1}/${SHARDS.unit}`)), event);
    assert.deepEqual(plan(event).filter((entry) => entry.suite === "kit-client")
      .map((entry) => `${entry["node-version"]} ${entry.part} ${entry.shard}`),
      ["22 kit-client-1 1/4", "22 kit-client-2 2/4", "22 kit-client-3 3/4", "22 kit-client-4 4/4"], event);
  }
});

test("the four kit-client shards cover the harness glob once, as whole files within budget", () => {
  const files = kitClientFiles();
  assert.deepEqual(files, readdirSync(join(repoRoot, "test/kit-client")).filter((file) => file.endsWith(".test.mjs")).sort());
  assert.deepEqual(SPLIT_FILES["kit-client"], []);
  const { shards, failures } = checkPartition("kit-client", files, splitTests("kit-client", files, kitClientDir));
  assert.deepEqual(failures, []);
  assert.equal(shards.length, 4);
  assert.ok(shards.every((shard) => shard.length > 0));
  assert.deepEqual(shards.flat().map(({ file }) => file).sort(), files);
  assert.ok(shards.flat().every(({ tests }) => tests === null));
  assert.deepEqual(checkWeights("kit-client", files, shards), []);
  assert.match(checkWeights("kit-client", files, [shards.flat()])[0], /above the .* minute budget/);
});

test("a new kit-client file without a weight still runs in exactly one shard", () => {
  const added = "new-unweighted.test.mjs";
  assert.ok(!Object.hasOwn(WEIGHTS["kit-client"], added));
  const files = [...kitClientFiles(), added];
  const { shards, failures } = checkPartition("kit-client", files);
  assert.deepEqual(failures, []);
  assert.deepEqual(shards.flat().filter(({ file }) => file === added), [{ file: added, tests: null }]);
  assert.deepEqual(checkWeights("kit-client", files, shards), []);
});

// Record the actual child arguments without starting the harness or any of its imports.
function kitClientRunner(t) {
  const dir = scratch(t, {
    "capture.mjs": `
      import childProcess from "node:child_process";
      import { syncBuiltinESMExports } from "node:module";
      childProcess.spawnSync = (command, args, { env }) => {
        if ("DACS_KIT_CLIENT_TEST_SHARD" in env) throw new Error("shard leaked to test process");
        console.log(JSON.stringify({ args, options: env.NODE_OPTIONS }));
        return { status: 0 };
      };
      syncBuiltinESMExports();
    `,
  });
  return (files, shard) => {
    const env = { ...process.env };
    if (shard === undefined) delete env.DACS_KIT_CLIENT_TEST_SHARD;
    else env.DACS_KIT_CLIENT_TEST_SHARD = shard;
    return spawnSync(process.execPath, ["--import", join(dir, "capture.mjs"), "scripts/run-kit-client-tests.mjs", ...files],
      { cwd: repoRoot, encoding: "utf8", env });
  };
}

test("the kit-client runner keeps the serial loader and runs the requested files or exactly the planned shard", (t) => {
  const run = kitClientRunner(t);
  const files = kitClientFiles();
  const inputs = files.map((file) => join("test", "kit-client", file));
  const flags = ["--experimental-vm-modules", "--experimental-test-module-mocks", "--test", "--test-concurrency=1"];
  function check(input, shard, expected) {
    const child = run(input, shard);
    assert.equal(child.status, 0, child.stderr);
    const { args, options } = JSON.parse(child.stdout.trim().split("\n").at(-1));
    assert.deepEqual(args, [...flags, ...expected]);
    assert.match(options, /--import=file:.*\/test\/kit-client\/test-loader\.mjs/);
  }
  check(inputs, undefined, inputs);
  check(inputs.slice(2, 4), undefined, inputs.slice(2, 4));
  assign("kit-client", files).forEach((part, i) => {
    check(inputs, `${i + 1}/4`, part.map((file) => join(kitClientDir, file)));
  });
});

test("the kit-client runner rejects malformed or stale shards and incomplete file arguments before starting Node", (t) => {
  const run = kitClientRunner(t);
  const files = kitClientFiles().map((file) => join("test", "kit-client", file));
  for (const shard of ["", "bad", "0/3", "4/3", "0/4", "5/4", "1/1", "2/3", "2/5"]) {
    const child = run(files, shard);
    assert.notEqual(child.status, 0, shard);
    assert.match(child.stderr, /is not K\/4 for the kit-client suite/);
    assert.equal(child.stdout, "");
  }
  const omitted = run(files.slice(1), "1/4");
  assert.notEqual(omitted.status, 0);
  assert.match(omitted.stderr, /requires every harness file exactly once/);
  assert.equal(omitted.stdout, "");
});

test("this checkout: Vitest's own file list is split with every unit file in exactly one shard", () => {
  const files = unitFiles();
  assert.ok(files.length > 0);
  assert.ok(files.every((file) => /^test\/.+\.test\.ts$/.test(file)), "every file is a root test/**/*.test.ts file");
  assert.deepEqual(SPLIT_FILES.unit, []);
  assert.deepEqual(checkPartition("unit", files, splitTests("unit", files, unitDir)).failures, []);
  assert.deepEqual(assign("unit", files).flat().sort(), files);
  for (const file of Object.keys(WEIGHTS.unit)) assert.ok(files.includes(file), `${file} has a weight but is not a unit test file`);
});

test("the unit runner refuses a shard count other than the planned one before it runs any test", () => {
  const child = spawnSync(process.execPath, [join(repoRoot, "scripts/run-unit-tests.mjs")], {
    cwd: repoRoot, encoding: "utf8", env: { ...process.env, DACS_UNIT_TEST_SHARD: `1/${SHARDS.unit + 1}` },
  });
  assert.notEqual(child.status, 0);
  assert.match(child.stderr, new RegExp(`is not K/${SHARDS.unit} for the unit suite`));
  assert.doesNotMatch(child.stdout, /RUN|Test Files/);
});

test("this checkout: required CI runs the rig test suite on every build-test-main leg after the build", () => {
  const ci = parse(readFileSync(join(repoRoot, ".github/workflows/ci.yml"), "utf8"));
  const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
  assert.equal(pkg.scripts["rig:test"], "node --test test/rig/*.test.mjs");
  const rigTests = readdirSync(join(repoRoot, "test/rig")).filter((name) => name.endsWith(".test.mjs"));
  assert.ok(rigTests.length > 0, "test/rig has test files");
  const steps = ci.jobs["build-test-main"].steps;
  const buildIndex = steps.findIndex((step) => step.run === "npm run build");
  const rigIndices = steps.flatMap((step, index) => (step.run === "npm run rig:test" ? [index] : []));
  assert.equal(rigIndices.length, 1, "build-test-main runs npm run rig:test once");
  assert.ok(buildIndex >= 0 && rigIndices[0] > buildIndex, "npm run rig:test runs after npm run build");
  const rigStep = steps[rigIndices[0]];
  assert.equal(rigStep.if, undefined);
  assert.ok(!rigStep["continue-on-error"]);
});
