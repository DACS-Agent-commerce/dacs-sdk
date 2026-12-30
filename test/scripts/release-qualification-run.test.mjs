import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, fstatSync, lstatSync, openSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { copyFile, mkdir, readFile, readdir, rename, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { canonicalize, sha256Hex } from "@kynesyslabs/dacs/canonical";
import { TP1_APPROVED_IDENTITY_RECORD } from "@kynesyslabs/dacs/wire";
import { createEvidencePublisher, nodeEvidenceFs, PLUGIN_NAMES, QualificationEvidenceError } from "../../scripts/produce-qualification-manifest.mjs";
import { dependencyGraphIdentity, QUALIFICATION_GRAPH_NAMES, REQUIRED_QUALIFICATION_RESULTS, validateQualificationManifest } from "../../scripts/qualification-manifest.mjs";
import { produceQualificationManifestForTests, qualificationGraphIdentities, readFrozenIdentities, recordBindings } from "../../scripts/qualification-producer.mjs";
import {
  main, parseQualificationOptions, PLUGIN_LOCK_MAX_BYTES, PLUGIN_PACKAGE_MAX_BYTES, QUALIFICATION_COMMANDS,
} from "../../scripts/run-qualification.mjs";
import { createEvidenceFsModel } from "./fixtures/evidence-fs-model.mjs";
import { hasHooks, manifestRefusal, signedSet } from "./fixtures/observed-command.fixture.mjs";
import { frozenSet, lockWith, strictProvenance } from "./fixtures/qualification-fixtures.mjs";
import { pluginFixture } from "./fixtures/plugin-trees/fixture-tree.mjs";
import { QUALIFICATION_SUITE_MAX_BYTES } from "../../scripts/qualification-test-run.mjs";
import { loadPolicy } from "../../scripts/release-checks.mjs";
import { runReleaseCommand } from "../../scripts/release-command.mjs";
import { packedArchive } from "./fixtures/publisher-harness.mjs";
import {
  createNodePorts, createNodeRecordFixture, createRunCommandRecorder, deferred, fixedClock, writeFrozenReleaseSet, writeNode20Consumer,
} from "./fixtures/qualification-run-doubles.mjs";

const cleanContext = { execArgv: [], env: {} };
const execute = promisify(execFile);
const REPOSITORY = join(import.meta.dirname, "../..");

const WORK = "/work";
const EVIDENCE = "/work/evidence";
const GRAPHS = "/work/evidence/graphs";
const TREE = "/work/tree";
const RECEIPTS = "/work/receipts";
const PROVENANCE = "/work/release-provenance.json";
const graphDirectory = (plugin) => `${GRAPHS}/plugin-${plugin}`;
const MEBIBYTE = 1024 * 1024;

const canonicalBytes = (value) => Buffer.from(canonicalize(value), "utf8");
const packageOf = (plugin) => canonicalBytes({ name: `plugin-${plugin}`, dependencies: { [`${plugin}-transport`]: "1.2.3" } });
const lockOf = (plugin, extra = []) => canonicalBytes(lockWith([`${plugin}-transport`, ...extra]));
const PACKAGE_BYTES = packageOf("stdio");
const LOCK_BYTES = lockOf("stdio");
const PROVENANCE_VALUE = strictProvenance();
const ADMITTED = Object.entries(PROVENANCE_VALUE.packages).map(([name, { integrity }]) => ({ name, version: PROVENANCE_VALUE.version, integrity }));
const identityOf = (lockBytes) => dependencyGraphIdentity(JSON.parse(lockBytes), ADMITTED);

// The canonical bytes of `value` with a `padding` member sized so the bytes are exactly `size` long.
function paddedBytes(value, size) {
  const base = canonicalBytes({ ...value, padding: "" }).length;
  return canonicalBytes({ ...value, padding: "x".repeat(size - base) });
}

const scratch = [];
after(() => { for (const directory of scratch) rmSync(directory, { recursive: true, force: true }); });

// A model holding the strict provenance and a plugin candidate tree at `tree`; the evidence directory does not exist.
function modelTree({ packageBytes = PACKAGE_BYTES, lockBytes = LOCK_BYTES, provenance = PROVENANCE_VALUE, tree = TREE } = {}) {
  const model = createEvidenceFsModel();
  model.seedDirectory(tree);
  model.seedFile(PROVENANCE, Buffer.from(JSON.stringify(provenance, null, 2)));
  model.seedFile(`${tree}/package.json`, packageBytes);
  model.seedFile(`${tree}/package-lock.json`, lockBytes);
  return model;
}

function capture() {
  const chunks = [];
  return { chunks, write: (text) => { chunks.push(text); return true; } };
}

// Runs `main` with captured standard output and error; `context` adds or replaces context members.
async function runCommand(argv, context = {}) {
  const stdout = capture(), stderr = capture();
  const code = await main(argv, { ...cleanContext, stdout, stderr, ...context });
  return { code, stdout: stdout.chunks.join(""), stderr: stderr.chunks.join("") };
}

const graphArgs = (plugin = "stdio", tree = TREE) => ["record-plugin-graph", "--evidence", EVIDENCE, "--plugin", plugin, "--tree", tree, "--provenance", PROVENANCE];
const recordGraph = (model, plugin = "stdio", tree = TREE) => runCommand(graphArgs(plugin, tree), { fs: model.fs });
const identityLine = (plugin, lockBytes) => `${JSON.stringify({ plugin, graphIdentity: identityOf(lockBytes) })}\n`;

const REVISIONS = { "http-mcp": "a".repeat(40), stdio: "b".repeat(40) };
const MANIFEST_OPTIONS = ["--evidence", EVIDENCE, "--provenance", PROVENANCE, "--receipts", RECEIPTS, "--node-record", `${EVIDENCE}/node-record.json`,
  "--plugin-revision", `http-mcp=${REVISIONS["http-mcp"]}`, "--plugin-revision", `stdio=${REVISIONS.stdio}`];
const replaceOption = (args, name, value) => args.map((token, index) => (args[index - 1] === name ? value : token));
const withoutOption = (args, name) => args.filter((token, index) => token !== name && args[index - 1] !== name);

// The refusal `main` wrote: exit 1, nothing on standard output, one JSON line on standard error.
function refusalOf(result) {
  assert.equal(result.code, 1, result.stderr);
  assert.equal(result.stdout, "");
  const lines = result.stderr.split("\n");
  assert.equal(lines.length, 2, result.stderr);
  assert.equal(lines[1], "");
  return JSON.parse(lines[0]);
}

function assertUsageRefusal(result, command, label) {
  assert.equal(result.code, 2, `${label}: ${result.stderr}`);
  assert.equal(result.stdout, "", label);
  assert.ok(result.stderr.includes(QUALIFICATION_COMMANDS[command].usage), `${label}: ${result.stderr}`);
}

const WRITE_OPERATIONS = new Set(["mkdir", "write", "link", "unlink", "fsync"]);
const writesOf = (model) => model.operations.filter(({ operation, flags }) => WRITE_OPERATIONS.has(operation) || (operation === "open" && flags === "wx"));
const mkdirsOf = (model) => model.operations.filter(({ operation }) => operation === "mkdir");

// The receipt names a plugin directory holds, without staging files; none when the directory is missing.
function receiptNames(model, plugin = "stdio") {
  try { return model.listVisible(graphDirectory(plugin)).filter((name) => !name.startsWith(".staging-")); } catch { return []; }
}

const TEST_COMMAND = "test-only-command";
// Registers a command whose `run` is `run` for the duration of `action`.
async function withCommand(run, action) {
  QUALIFICATION_COMMANDS[TEST_COMMAND] = { usage: TEST_COMMAND, options: { required: [], optional: [], repeatable: [] }, run };
  try { return await action(); } finally { delete QUALIFICATION_COMMANDS[TEST_COMMAND]; }
}

test("an unknown command writes the command list to standard error and returns 2 without any file operation", async () => {
  const model = createEvidenceFsModel();
  for (const argv of [[], ["nope"], ["toString"], ["__proto__"], ["--evidence", EVIDENCE]]) {
    const result = await runCommand(argv, { fs: model.fs });
    assert.equal(result.code, 2, argv.join(" "));
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^usage:/);
    for (const name of Object.keys(QUALIFICATION_COMMANDS)) assert.ok(result.stderr.includes(name), `${argv.join(" ")}: ${result.stderr}`);
  }
  assert.deepEqual(model.operations, []);
});

test("an unknown option, a repeated option, an option with no value and a missing required option each write the usage line and return 2 before any file is read", async () => {
  const graph = graphArgs();
  const manifest = ["produce-manifest", ...MANIFEST_OPTIONS];
  const cases = [
    ["graph: unknown option", [...graph, "--other", "x"]],
    ["graph: repeated option", [...graph, "--plugin", "stdio"]],
    ["graph: no value at the end", graph.slice(0, -1)],
    ["graph: missing required option", withoutOption(graph, "--tree")],
    ["graph: name=value form", [...withoutOption(graph, "--plugin"), "--plugin=stdio"]],
    ["graph: positional word", [...graph, "extra"]],
    ["graph: an option as a value", ["record-plugin-graph", "--evidence", "--provenance", "x", ...graph.slice(3)]],
    ["graph: empty value", replaceOption(graph, "--tree", "")],
    ["manifest: unknown option", [...manifest, "--plugin", "stdio"]],
    ["manifest: repeated option", [...manifest, "--evidence", EVIDENCE]],
    ["manifest: missing required option", withoutOption(manifest, "--node-record")],
    ["manifest: empty value", replaceOption(manifest, "--receipts", "")],
  ];
  for (const [label, argv] of cases) {
    const model = createEvidenceFsModel();
    assertUsageRefusal(await runCommand(argv, { fs: model.fs }), argv[0], label);
    assert.deepEqual(model.operations, [], label);
  }
});

test("a repeatable option arrives as an array of its raw values in argument order and every other option as one string", () => {
  assert.deepEqual(parseQualificationOptions(QUALIFICATION_COMMANDS["produce-manifest"], MANIFEST_OPTIONS), {
    evidence: EVIDENCE, provenance: PROVENANCE, receipts: RECEIPTS, "node-record": `${EVIDENCE}/node-record.json`,
    "plugin-revision": [`http-mcp=${REVISIONS["http-mcp"]}`, `stdio=${REVISIONS.stdio}`],
  });
  const entry = { usage: "local", options: { required: ["one"], optional: ["many", "two"], repeatable: ["many"] }, run: () => 0 };
  assert.deepEqual(parseQualificationOptions(entry, ["--many", "c", "--one", "1", "--many", "a", "--many", "a"]), { many: ["c", "a", "a"], one: "1" });
  assert.deepEqual(parseQualificationOptions(entry, ["--one", "1", "--many", "z"]), { one: "1", many: ["z"] });
  assert.throws(() => parseQualificationOptions(entry, ["--two", "2"]), (error) => error instanceof QualificationEvidenceError && error.code === "qualification_usage");
});

test("an unrecognized plugin name is refused with the usage line and 2 before any file is read", async () => {
  const cases = [
    ["plugin nope", replaceOption(graphArgs(), "--plugin", "nope")],
    ["revision of an unknown plugin", ["produce-manifest", ...replaceOption(MANIFEST_OPTIONS, "--plugin-revision", `nope=${"a".repeat(40)}`)]],
    ["revision without a name", ["produce-manifest", ...replaceOption(MANIFEST_OPTIONS, "--plugin-revision", "http-mcp")]],
  ];
  for (const [label, argv] of cases) {
    const model = createEvidenceFsModel();
    assertUsageRefusal(await runCommand(argv, { fs: model.fs }), argv[0], label);
    assert.deepEqual(model.operations, [], label);
  }
});

test("main returns the command's own 0, 1 or 2, writes a thrown refusal as one JSON line with its code and message, and refuses a result other than 0, 1 or 2", async () => {
  const model = modelTree();
  const graph = await recordGraph(model);
  assert.equal(graph.code, 0, graph.stderr);
  assert.equal(graph.stderr, "");

  for (const code of [1, 2]) {
    const result = await withCommand(async () => code, () => runCommand([TEST_COMMAND]));
    assert.deepEqual(result, { code, stdout: "", stderr: "" });
  }
  const cause = new Error("underlying");
  const coded = new QualificationEvidenceError("evidence_unsafe", "the file was replaced", { cause });
  assert.deepEqual(refusalOf(await withCommand(async () => { throw coded; }, () => runCommand([TEST_COMMAND]))), { code: "evidence_unsafe", message: "the file was replaced" });
  assert.equal(coded.cause, cause);
  assert.deepEqual(refusalOf(await withCommand(async () => { throw new Error("no code"); }, () => runCommand([TEST_COMMAND]))), { code: "qualification_failed", message: "no code" });
  const numbered = Object.assign(new Error("numeric code"), { code: 42 });
  assert.deepEqual(refusalOf(await withCommand(async () => { throw numbered; }, () => runCommand([TEST_COMMAND]))), { code: "qualification_failed", message: "numeric code" });

  const usage = await withCommand(async () => { throw new QualificationEvidenceError("qualification_usage", "the command refused its options"); }, () => runCommand([TEST_COMMAND]));
  assert.deepEqual(usage, { code: 2, stdout: "", stderr: `the command refused its options\nusage: ${TEST_COMMAND}\n` });

  for (const returned of [7, undefined, "0"]) {
    const refusal = refusalOf(await withCommand(async () => returned, () => runCommand([TEST_COMMAND])));
    assert.equal(refusal.code, "qualification_exit_invalid", String(returned));
  }
  assert.equal(Object.hasOwn(QUALIFICATION_COMMANDS, TEST_COMMAND), false);
});

test("the dispatcher hands a command the caller's context with unknown members unchanged", async () => {
  const marker = { reader() {} };
  let received;
  const code = await withCommand(async (options, context) => { received = { options, context }; return 0; }, () => main([TEST_COMMAND], { ...cleanContext, marker }));
  assert.equal(code, 0);
  assert.deepEqual(received.options, {});
  assert.equal(received.context.marker, marker);
  assert.equal(received.context.stdout, process.stdout);
  assert.equal(received.context.stderr, process.stderr);
  assert.equal(received.context.fs, nodeEvidenceFs);
  assert.equal(received.context.env, cleanContext.env);
  assert.ok(Number.isSafeInteger(received.context.now()));
});

test("recording a plugin graph publishes the exact package and lock bytes, synchronizes each directory, and prints the graph identity only after both files are durable", async () => {
  const model = modelTree();
  model.seedDirectory(WORK);
  model.operations.length = 0;
  const stdout = { write: (text) => { model.operations.push({ operation: "stdout", text }); return true; } };
  const code = await main(graphArgs(), { ...cleanContext, fs: model.fs, stdout, stderr: capture() });
  assert.equal(code, 0);

  const directory = graphDirectory("stdio");
  const staging = (path) => path.replace(/\.staging-[^/]+$/, ".staging");
  const publication = (name) => [["write", `${directory}/.staging`], ["fsync", `${directory}/.staging`], ["link", `${directory}/${name}`], ["fsync", directory], ["unlink", `${directory}/.staging`]];
  const order = model.operations.filter(({ operation }) => [...WRITE_OPERATIONS, "stdout"].includes(operation)).map(({ operation, path }) => [operation, staging(path ?? "")]);
  assert.deepEqual(order, [
    ["mkdir", EVIDENCE], ["fsync", WORK],
    ["mkdir", GRAPHS], ["fsync", EVIDENCE],
    ["mkdir", directory], ["fsync", GRAPHS],
    ...publication("package.json"),
    ...publication("package-lock.json"),
    ["stdout", ""],
  ]);
  assert.equal(model.operations.at(-1).text, identityLine("stdio", LOCK_BYTES));
  assert.deepEqual(model.readDurable(`${directory}/package.json`), PACKAGE_BYTES);
  assert.deepEqual(model.readDurable(`${directory}/package-lock.json`), LOCK_BYTES);
  // A staging file's removal is never synchronized, so only the final names are checked as durable.
  assert.deepEqual(model.listDurable(directory).filter((name) => !name.startsWith(".staging-")), ["package-lock.json", "package.json"]);
});

test("recording a plugin graph with the default context publishes through the real file operations and the printed identity is the one the producer's graph reader computes", async () => {
  const root = mkdtempSync(join(tmpdir(), "dacs-plugin-graph-"));
  scratch.push(root);
  const write = (path, bytes) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, bytes); };
  const evidence = join(root, "evidence"), receipts = join(root, "receipts"), provenance = join(root, "release-provenance.json");
  write(provenance, JSON.stringify(PROVENANCE_VALUE, null, 2));
  for (const phase of ["without-native", "with-native"]) write(join(receipts, phase, "package-lock.json"), canonicalBytes(lockWith([])));
  const printed = {};
  for (const plugin of PLUGIN_NAMES) {
    const tree = join(root, `tree-${plugin}`);
    write(join(tree, "package.json"), packageOf(plugin));
    write(join(tree, "package-lock.json"), lockOf(plugin));
    const result = await runCommand(["record-plugin-graph", "--evidence", evidence, "--plugin", plugin, "--tree", tree, "--provenance", provenance]);
    assert.equal(result.code, 0, result.stderr);
    printed[plugin] = JSON.parse(result.stdout);
    const directory = join(evidence, "graphs", `plugin-${plugin}`);
    assert.deepEqual(readdirSync(directory).sort(), ["package-lock.json", "package.json"]);
    assert.deepEqual(readFileSync(join(directory, "package.json")), packageOf(plugin));
    assert.deepEqual(readFileSync(join(directory, "package-lock.json")), lockOf(plugin));
  }
  const graphs = await qualificationGraphIdentities({ provenance: PROVENANCE_VALUE, receiptsDirectory: receipts, evidenceDirectory: evidence });
  for (const plugin of PLUGIN_NAMES) assert.deepEqual(printed[plugin], { plugin, graphIdentity: graphs[`plugin:${plugin}`] });
});

test("recording the same plugin graph again is a repeat, and different bytes under a receipt name refuse with graph_receipt_conflict, leave the existing bytes and print nothing", async () => {
  const model = modelTree();
  const directory = graphDirectory("stdio");
  const first = await recordGraph(model);
  assert.equal(first.stdout, identityLine("stdio", LOCK_BYTES));
  assert.deepEqual(await recordGraph(model), first);

  model.seedFile(`${TREE}/package-lock.json`, lockOf("stdio", ["other"]));
  assert.equal(refusalOf(await recordGraph(model)).code, "graph_receipt_conflict");
  model.seedFile(`${TREE}/package-lock.json`, LOCK_BYTES);
  model.seedFile(`${TREE}/package.json`, packageOf("other"));
  assert.equal(refusalOf(await recordGraph(model)).code, "graph_receipt_conflict");

  assert.deepEqual(model.readDurable(`${directory}/package.json`), PACKAGE_BYTES);
  assert.deepEqual(model.readDurable(`${directory}/package-lock.json`), LOCK_BYTES);
  assert.deepEqual(receiptNames(model), ["package-lock.json", "package.json"]);
});

test("two graph commands for one plugin with different bytes: one publishes, the other refuses with graph_receipt_conflict and prints nothing", async () => {
  const rows = [
    { label: "different package bytes", packages: [PACKAGE_BYTES, packageOf("other")], locks: [LOCK_BYTES, LOCK_BYTES], winner: 0 },
    { label: "same package bytes, different lock bytes", packages: [PACKAGE_BYTES, PACKAGE_BYTES], locks: [LOCK_BYTES, lockOf("stdio", ["other"])], winner: 1 },
  ];
  for (const { label, packages, locks, winner } of rows) {
    const model = modelTree({ packageBytes: packages[0], lockBytes: locks[0], tree: "/work/tree-a" });
    model.seedDirectory("/work/tree-b");
    model.seedFile("/work/tree-b/package.json", packages[1]);
    model.seedFile("/work/tree-b/package-lock.json", locks[1]);
    const linked = deferred(), resume = deferred();
    // Command A stops after it links package.json, before the directory synchronization.
    const pausing = { ...model.fs, link: async (existing, path) => {
      await model.fs.link(existing, path);
      if (path.endsWith("/package.json")) { linked.resolve(); await resume.promise; }
    } };
    const runA = runCommand(graphArgs("stdio", "/work/tree-a"), { fs: pausing });
    await linked.promise;
    const resultB = await recordGraph(model, "stdio", "/work/tree-b");
    if (winner === 0) {
      assert.equal(refusalOf(resultB).code, "graph_receipt_conflict", label);
      assert.deepEqual(receiptNames(model), ["package.json"], `${label}: the refused command wrote no lock`);
    } else {
      assert.equal(resultB.stdout, identityLine("stdio", locks[1]), label);
    }
    resume.resolve();
    const resultA = await runA;
    if (winner === 0) assert.equal(resultA.stdout, identityLine("stdio", locks[0]), label);
    else assert.equal(refusalOf(resultA).code, "graph_receipt_conflict", label);
    assert.equal([resultA, resultB].filter(({ stdout }) => stdout !== "").length, 1, label);
    assert.deepEqual(model.read(`${graphDirectory("stdio")}/package.json`), packages[winner], label);
    assert.deepEqual(model.read(`${graphDirectory("stdio")}/package-lock.json`), locks[winner], label);
  }
});

test("a restart after each file operation of the graph command, with process death and with power loss, never leaves a partial receipt and the rerun completes and prints the identity once", async () => {
  const counting = modelTree();
  assert.equal((await recordGraph(counting)).code, 0);
  const operationCount = counting.operations.length;
  const directory = graphDirectory("stdio");
  const expected = { "package.json": PACKAGE_BYTES, "package-lock.json": LOCK_BYTES };
  let packageWithoutLock = 0;

  for (let cut = 1; cut <= operationCount; cut += 1) {
    for (const lostPower of [false, true]) {
      const label = `cut ${cut}, ${lostPower ? "power loss" : "process death"}`;
      const model = modelTree();
      let seen = 0;
      model.intercept = () => { seen += 1; if (seen === cut) throw model.kill(); };
      await recordGraph(model);
      if (lostPower) model.powerLoss(); else model.restart();
      model.intercept = undefined;

      const names = receiptNames(model);
      for (const name of names) assert.deepEqual(model.read(`${directory}/${name}`), expected[name], `${label}: no partial ${name}`);
      if (names.length === 1) {
        assert.deepEqual(names, ["package.json"], label);
        packageWithoutLock += 1;
      }
      const rerun = await recordGraph(model);
      assert.equal(rerun.code, 0, `${label}: ${rerun.stderr}`);
      assert.equal(rerun.stdout, identityLine("stdio", LOCK_BYTES), label);
      for (const name of Object.keys(expected)) assert.deepEqual(model.readDurable(`${directory}/${name}`), expected[name], label);
    }
  }
  assert.ok(packageWithoutLock > 0, "some cut leaves a linked package.json without its lock");
});

test("a symlinked or changed tree file, a file over its limit and a package file that is not a JSON object each refuse and create no directory", async () => {
  const cases = [
    ["symlinked package", "evidence_unsafe", (model) => { model.seedFile("/work/elsewhere.json", PACKAGE_BYTES); model.symlink(`${TREE}/package.json`, "/work/elsewhere.json"); }],
    ["symlinked lock", "evidence_unsafe", (model) => { model.seedFile("/work/elsewhere.json", LOCK_BYTES); model.symlink(`${TREE}/package-lock.json`, "/work/elsewhere.json"); }],
    ["package over its limit", "evidence_oversized", (model) => model.seedFile(`${TREE}/package.json`, Buffer.alloc(PLUGIN_PACKAGE_MAX_BYTES + 1, 0x20))],
    ["lock over its limit", "evidence_oversized", (model) => model.seedFile(`${TREE}/package-lock.json`, Buffer.alloc(PLUGIN_LOCK_MAX_BYTES + 1, 0x20))],
    ["package that is an array", "plugin_graph_input_invalid", (model) => model.seedFile(`${TREE}/package.json`, Buffer.from("[]"))],
    ["package that is a number", "plugin_graph_input_invalid", (model) => model.seedFile(`${TREE}/package.json`, Buffer.from("1"))],
    ["package that is not JSON", "plugin_graph_input_invalid", (model) => model.seedFile(`${TREE}/package.json`, Buffer.from("{"))],
  ];
  for (const [label, code, arrange] of cases) {
    const model = modelTree();
    arrange(model);
    model.operations.length = 0;
    assert.equal(refusalOf(await recordGraph(model)).code, code, label);
    assert.deepEqual(writesOf(model), [], label);
  }

  const model = modelTree();
  const { reached, resume } = model.pauseAfterRead(`${TREE}/package-lock.json`);
  const running = recordGraph(model);
  await reached;
  model.replaceLeaf(`${TREE}/package-lock.json`, lockOf("stdio", ["other"]));
  resume();
  assert.equal(refusalOf(await running).code, "evidence_unsafe");
  assert.deepEqual(mkdirsOf(model), []);
});

test("a lock above 1 MiB and within the read limit is refused with graph_lock_malformed and the raw JSON byte limit as its cause, and nothing is created", async () => {
  const lock = paddedBytes(lockWith(["stdio-transport"]), MEBIBYTE + 1);
  assert.ok(lock.length <= PLUGIN_LOCK_MAX_BYTES);
  const model = modelTree({ lockBytes: lock });
  assert.equal(refusalOf(await recordGraph(model)).code, "graph_lock_malformed");
  const entry = QUALIFICATION_COMMANDS["record-plugin-graph"];
  const error = await entry.run(parseQualificationOptions(entry, graphArgs().slice(1)), { fs: model.fs, stdout: capture() }).then(
    () => assert.fail("expected the command to refuse"), (refused) => refused);
  assert.equal(error.code, "graph_lock_malformed");
  assert.equal(error.cause.code, "BYTE-LIMIT-EXCEEDED");
  assert.deepEqual(writesOf(model), []);
});

test("a lock the graph function cannot name and a provenance that is not strict each refuse before the evidence directory is created", async () => {
  const rootOnly = canonicalBytes({ lockfileVersion: 3, name: "consumer", packages: { "": { name: "consumer" } } });
  const unnamed = canonicalBytes({ lockfileVersion: 3, name: "consumer", packages: { "": { name: "consumer" }, "vendor/thing": { version: "1.0.0" } } });
  const cases = [
    ["root-only lock", "graph_lock_malformed", { lockBytes: rootOnly }],
    ["unnamed entry", "graph_entry_name_unknown", { lockBytes: unnamed }],
    ["preparation provenance", "provenance_not_strict", { provenance: { ...PROVENANCE_VALUE, admission: "preparation" } }],
    ["source not clean", "provenance_not_strict", { provenance: { ...PROVENANCE_VALUE, source: { ...PROVENANCE_VALUE.source, clean: false } } }],
  ];
  for (const [label, code, arrange] of cases) {
    const model = modelTree(arrange);
    assert.equal(refusalOf(await recordGraph(model)).code, code, label);
    assert.deepEqual(writesOf(model), [], label);
  }
});

test("a failed fsync on a graph directory or a receipt file refuses with evidence_sync_failed and prints no identity", async () => {
  const counting = modelTree();
  assert.equal((await recordGraph(counting)).code, 0);
  const fsyncCount = counting.operations.filter(({ operation }) => operation === "fsync").length;
  assert.equal(fsyncCount, 7);
  for (let failing = 1; failing <= fsyncCount; failing += 1) {
    const model = modelTree();
    let seen = 0;
    model.intercept = (operation) => {
      if (operation === "fsync" && ++seen === failing) throw Object.assign(new Error("input/output error"), { code: "EIO" });
    };
    assert.equal(refusalOf(await recordGraph(model)).code, "evidence_sync_failed", `fsync ${failing}`);
  }
});

test("the manifest command refuses with the producer's own code, prints no digest and writes nothing when the producer stops it", async t => {
  if (!await hasHooks(t)) return;
  const signed = await signedSet(t);
  await manifestRefusal(signed, "production_proof_required");
  signed.assertReads();
});

test("the manifest command refuses a set of unsigned test runs as unobserved, prints no digest and writes nothing", async () => {
  const model = createEvidenceFsModel();
  const set = await frozenSet({ model });
  model.operations.length = 0;
  const revisions = PLUGIN_NAMES.flatMap((plugin) => ["--plugin-revision", `${plugin}=${set.pluginRevisions[plugin]}`]);
  const result = await runCommand(["produce-manifest", "--evidence", set.evidenceDirectory, "--provenance", set.provenancePath, "--receipts", set.receiptsDirectory,
    "--node-record", set.nodeRecordPath, ...revisions], { fs: model.fs });
  const { code, message } = refusalOf(result);
  assert.equal(code, "test_run_unobserved");
  assert.match(message, /proof-missing/);
  assert.ok(model.operations.length > 0, "the producer read the evidence");
  assert.deepEqual(writesOf(model), []);
});

test("the manifest command refuses a malformed, repeated or unrecognized plugin revision with the usage line and 2 before any file is read", async () => {
  const revision = (value) => ["produce-manifest", ...replaceOption(MANIFEST_OPTIONS, "--plugin-revision", value)];
  const cases = [
    ["non-hex digits", revision("http-mcp=zz")],
    ["upper-case hex", revision(`http-mcp=${"A".repeat(40)}`)],
    ["39 digits", revision(`http-mcp=${"a".repeat(39)}`)],
    ["41 digits", revision(`http-mcp=${"a".repeat(41)}`)],
    ["two separators", revision("a=b=c")],
    ["a separator in the revision", revision(`http-mcp=${"a".repeat(20)}=${"a".repeat(19)}`)],
    ["the same name twice", ["produce-manifest", ...MANIFEST_OPTIONS, "--plugin-revision", `stdio=${"c".repeat(40)}`]],
    ["an unknown name", revision(`other=${"a".repeat(40)}`)],
  ];
  for (const [label, argv] of cases) {
    const model = createEvidenceFsModel();
    assertUsageRefusal(await runCommand(argv, { fs: model.fs }), "produce-manifest", label);
    assert.deepEqual(model.operations, [], label);
  }
});

test("the manifest script and the runner script run directly exit 2 with a usage error, which also shows the two modules do not wait on each other", async () => {
  const cases = [
    ["scripts/produce-qualification-manifest.mjs", QUALIFICATION_COMMANDS["produce-manifest"].usage],
    ["scripts/run-qualification.mjs", "record-plugin-graph"],
  ];
  for (const [script, expected] of cases) {
    const failure = await execute(process.execPath, [script, "--bogus"], { cwd: REPOSITORY }).then(
      () => assert.fail(`${script} should exit 2`), (error) => error);
    assert.equal(failure.code, 2, `${script}: ${failure.stderr}`);
    assert.equal(failure.stdout, "");
    assert.ok(failure.stderr.includes(expected), `${script}: ${failure.stderr}`);
  }
});

test("a package file of exactly 256 KiB and a lock of exactly 1 MiB are published and read back with the same graph identity by the producer's reader", async () => {
  const packageBytes = paddedBytes({ name: "plugin-stdio" }, PLUGIN_PACKAGE_MAX_BYTES);
  const lockBytes = paddedBytes(lockWith(["stdio-transport"]), MEBIBYTE);
  assert.equal(packageBytes.length, 256 * 1024);
  assert.equal(lockBytes.length, MEBIBYTE);
  const model = modelTree({ packageBytes, lockBytes });
  for (const phase of ["without-native", "with-native"]) {
    model.seedDirectory(`${RECEIPTS}/${phase}`);
    model.seedFile(`${RECEIPTS}/${phase}/package-lock.json`, canonicalBytes(lockWith([])));
  }
  model.seedDirectory("/work/tree-http-mcp");
  model.seedFile("/work/tree-http-mcp/package.json", packageOf("http-mcp"));
  model.seedFile("/work/tree-http-mcp/package-lock.json", lockOf("http-mcp"));

  const result = await recordGraph(model);
  assert.equal(result.stdout, identityLine("stdio", lockBytes), result.stderr);
  assert.equal((await recordGraph(model, "http-mcp", "/work/tree-http-mcp")).code, 0);
  assert.deepEqual(model.readDurable(`${graphDirectory("stdio")}/package.json`), packageBytes);
  assert.deepEqual(model.readDurable(`${graphDirectory("stdio")}/package-lock.json`), lockBytes);
  const graphs = await qualificationGraphIdentities({ provenance: PROVENANCE_VALUE, receiptsDirectory: RECEIPTS, evidenceDirectory: EVIDENCE }, model.fs);
  assert.equal(graphs["plugin:stdio"], JSON.parse(result.stdout).graphIdentity);
});

const modeGuard = () => import("../../scripts/qualification-mode-guard.mjs");
const candidateModule = () => import("../../scripts/qualification-candidate.mjs");
const nodeModule = () => import("../../scripts/qualification-node-identity.mjs");
const importsModule = () => import("../../scripts/qualification-node20-imports.mjs");

test("the production command refuses to start when its execArgv holds an import or loader hook or NODE_OPTIONS is set, and the child environment carries no NODE_OPTIONS", async () => {
  for (const name of Object.keys(QUALIFICATION_COMMANDS)) {
    const model = createEvidenceFsModel();
    for (const [context, code] of [
      [{ execArgv: ["--import=./hook.mjs"] }, "production_mode_hook"],
      [{ env: { NODE_OPTIONS: "" } }, "production_mode_node_options"],
      [{ env: { NODE_OPTIONS: "--require=./hook.mjs" } }, "production_mode_node_options"],
    ]) {
      const refusal = refusalOf(await runCommand([name], { ...context, fs: model.fs }));
      assert.equal(refusal.code, code);
      assert.doesNotMatch(refusal.message, /hook\.mjs/);
      assert.deepEqual(model.operations, []);
    }
    assert.equal((await runCommand([name])).code, 2);
  }
  const { cleanChildEnvironment } = await modeGuard();
  const env = { NODE_OPTIONS: "set", PATH: "/bin", NODE_EXTRA_CA_CERTS: "sample" };
  assert.deepEqual(cleanChildEnvironment(env), { PATH: "/bin", NODE_EXTRA_CA_CERTS: "sample" });
  assert.equal(env.NODE_OPTIONS, "set");
});

test("the mode guard refuses each hook flag spelling and ignores flags that only share a prefix", async () => {
  const { assertProductionMode } = await modeGuard();
  for (const flag of ["--import", "--loader", "--experimental-loader", "--require", "-r"]) {
    for (const suffix of ["", "=value"]) {
      assert.throws(() => assertProductionMode({ env: {}, execArgv: ["--no-warnings", flag + suffix] }), { code: "production_mode_hook" });
    }
  }
  assertProductionMode({ env: {}, execArgv: ["--important", "--loaders", "--no-warnings", "--max-old-space-size=4096"] });
});

test("the mode guard refuses a malformed execArgv or environment", async () => {
  const { assertProductionMode } = await modeGuard();
  for (const input of [undefined, {}, { execArgv: "", env: {} }, { execArgv: [1], env: {} }, { execArgv: [], env: null }, { execArgv: [], env: "" }]) {
    assert.throws(() => assertProductionMode(input), { code: "production_mode_input_invalid" });
  }
});

test("qualification errors preserve optional detail and cause", async () => {
  const { QualificationRunError } = await modeGuard();
  const detail = {}, cause = Error("cause");
  for (const options of [{ detail, cause }, {}]) {
    const error = new QualificationRunError("test_code", "a message", options);
    assert.ok(error instanceof Error);
    assert.ok(Object.hasOwn(error, "code") && Object.hasOwn(error, "message"));
    assert.equal(error.code, "test_code");
    assert.equal(error.message, "a message");
    assert.equal(error.detail, options.detail);
    assert.equal(error.cause, options.cause);
  }
});

function workDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), "qualification-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  return directory;
}

const integrity = bytes => "sha512-" + createHash("sha512").update(bytes).digest("base64");
const phases = ["without-native", "with-native"];

async function frozenInput(t) {
  const directory = workDirectory(t), sourceRoot = join(directory, "checkout");
  const { provenance, releaseSetDirectory, policy } = await writeFrozenReleaseSet(directory, PROVENANCE_VALUE.order);
  await mkdir(sourceRoot);
  await writeFile(join(sourceRoot, "package-lock.json"), "lockfile");
  const env = { NODE_OPTIONS: "set", NPM_TOKEN: "sample" };
  const git = [{ stdout: [provenance.source.commit, provenance.source.tree, ""].join("\n") }, {}];
  const recorder = createRunCommandRecorder(git);
  const ports = { ...recorder, loadPolicy: async root => { assert.equal(root, sourceRoot); return policy; } };
  return { input: { provenance, releaseSetDirectory, sourceRoot, env }, ports, git, directory, policy };
}

test("loadFrozenArtifacts returns the five archives in policy order after checking each size, SHA-256 and integrity and the checkout source", async t => {
  const { loadFrozenArtifacts } = await candidateModule();
  const { input, ports, policy } = await frozenInput(t);
  const result = await loadFrozenArtifacts(input, ports);
  assert.ok(Object.isFrozen(result));
  assert.equal(result.policy, policy);
  assert.equal(result.policyDigest, sha256Hex(canonicalize(policy)));
  assert.equal(result.artifacts.length, 5);
  for (const [i, name] of input.provenance.order.entries()) {
    const { filename, integrity } = input.provenance.packages[name], { version } = input.provenance;
    assert.deepEqual(result.artifacts[i], { definition: policy.packages[i], manifest: { name, version },
      tarball: join(input.releaseSetDirectory, filename), files: ["package.json"], releasable: true });
    assert.deepEqual(result.archives[i], { name, version, integrity });
  }
  assert.deepEqual(ports.calls.map(c => c.args), [["rev-parse", "HEAD", "HEAD^{tree}"], ["status", "--porcelain=v1", "--untracked-files=no"]]);
  for (const { command, options } of ports.calls) {
    assert.equal(command, "git");
    assert.equal(options.seconds, 30);
    assert.equal(options.cwd, input.sourceRoot);
    assert.equal(options.env.NODE_OPTIONS, undefined);
    assert.equal(options.env.NPM_TOKEN, undefined);
  }
});

test("loadFrozenArtifacts refuses a missing, resized, altered, linked or misnamed archive, an escaping file name and a checkout that differs from the frozen source", async t => {
  const { loadFrozenArtifacts } = await candidateModule();
  const { input, ports, git } = await frozenInput(t);
  const { provenance, releaseSetDirectory } = input, name = provenance.order[0], row = provenance.packages[name];
  const path = join(releaseSetDirectory, row.filename), bytes = await readFile(path);
  let installs = 0;
  async function refuse(code, field, patch = {}, results = git, overrides = {}) {
    const replacing = { ...ports, ...createRunCommandRecorder(results), consume: () => { installs++; }, ...overrides };
    await assert.rejects(loadFrozenArtifacts({ ...input, provenance: { ...provenance, ...patch } }, replacing),
      { code: "candidate_" + code, ...(field && { detail: code === "archive_mismatch" ? { name, field } : { field } }) });
    assert.equal(installs, 0);
  }
  const change = patch => ({ packages: { ...provenance.packages, [name]: { ...row, ...patch } } });
  await refuse("policy_invalid", null, {}, git, { loadPolicy() { throw Error("policy"); } });
  for (const field of ["commit", "tree", "lockfile"]) {
    await refuse("source_mismatch", field, { source: { ...provenance.source, [field === "lockfile" ? "lockfileSha256" : field]: "different" } });
  }
  await refuse("source_mismatch", "tracked", {}, [git[0], { stdout: " M tracked" }]);
  for (const failure of [{ exitCode: 1 }, { timedOut: true }, { signal: "SIGTERM" }, { cause: Error("git") }]) {
    await refuse("source_mismatch", "git", {}, [failure]);
  }
  await refuse("source_mismatch", "git", {}, git, { runCommand() { throw Error("cannot start git"); } });
  for (const patch of [{ admission: "other" }, { order: [] }, { packages: {} }, change({ bytes: 0 }), change({ bytes: 16 * MEBIBYTE + 1 }),
    change({ sha256: "bad" }), change({ integrity: "bad" })]) await refuse("provenance_invalid", null, patch);
  for (const filename of ["../archive.tgz", "sub\\archive.tgz", "wrong", "nul\0.tgz"]) await refuse("archive_path_invalid", null, change({ filename }));
  await refuse("archive_mismatch", "sha256", change({ sha256: sha256Hex("other") }));
  await refuse("archive_mismatch", "integrity", change({ integrity: integrity("other") }));
  for (const resized of [bytes.subarray(1), Buffer.concat([bytes, bytes])]) {
    await writeFile(path, resized);
    await refuse("archive_mismatch", "bytes");
  }
  for (const replacement of [packedArchive({ name: "other", version: provenance.version }), packedArchive({ name, version: "0.0.0" }), Buffer.from("bad")]) {
    await writeFile(path, replacement);
    await refuse("archive_mismatch", "manifest", change({ bytes: replacement.length, sha256: sha256Hex(replacement), integrity: integrity(replacement) }));
  }
  await rm(path);
  await refuse("archive_unreadable");
  await symlink(join(input.sourceRoot, "package-lock.json"), path);
  await refuse("archive_unreadable");
});

async function installSetup(t) {
  const { loadFrozenArtifacts, installCandidateConsumers } = await candidateModule();
  const { input, ports, directory } = await frozenInput(t);
  const candidate = await loadFrozenArtifacts(input, ports), calls = [], frozenGraphs = {}, locks = {};
  for (const phase of phases) {
    const lock = lockWith([phase]);
    for (const { name, integrity } of candidate.archives) lock.packages["node_modules/" + name].integrity = integrity;
    frozenGraphs["consume:" + phase] = dependencyGraphIdentity(lock, candidate.archives);
    locks[phase] = lock;
  }
  const setup = { candidate, frozenGraphs, authority: "production", scratchParent: directory, sourceRoot: input.sourceRoot };
  const install = (options = {}, inspect = () => {}) => installCandidateConsumers({ ...setup, ...options }, {
    async consume(artifacts, scratch, log, settings) {
      calls.push({ artifacts, scratch, settings });
      for (const phase of phases) {
        const path = join(settings.outputDirectory, phase);
        await mkdir(path, { recursive: true });
        await writeFile(join(path, "package-lock.json"), JSON.stringify(locks[phase]));
      }
      await inspect(calls.at(-1));
    },
  });
  return { ...setup, install, calls, locks };
}

test("the production install omits execute and installs both consumers through consume's default bounded command path, a caller executor is refused, the fixture install forwards its recording executor, and a failed install writes no passing result", async t => {
  const { install, calls, sourceRoot, candidate, scratchParent } = await installSetup(t);
  const before = await readdir(scratchParent);
  for (const execute of [undefined, () => {}]) await assert.rejects(install({ execute }), { code: "candidate_execute_refused" });
  await assert.rejects(install({ authority: "other" }), { code: "candidate_option_invalid" });
  for (const parent of ["relative", join(scratchParent, "absent")]) {
    await assert.rejects(install({ scratchParent: parent }), { code: "candidate_option_invalid" });
  }
  assert.deepEqual(await readdir(scratchParent), before);
  assert.equal(calls.length, 0);
  const installed = await install();
  assert.deepEqual(calls[0].settings, { policy: candidate.policy, sourceRoot, outputDirectory: join(installed.scratch, "receipts") });
  const executor = () => {};
  await install({ authority: "fixture", execute: executor });
  assert.equal(calls[1].settings.execute, executor);
  const cause = Error("failed");
  await assert.rejects(install({}, () => { throw cause; }), { code: "candidate_install_failed", cause });
  await assert.rejects(stat(calls[2].scratch), { code: "ENOENT" });
});

test("the install scratch is new on every call and outside the checkout, a scratch parent inside the checkout is refused, and a failed install removes its scratch", async t => {
  const { install, calls, sourceRoot } = await installSetup(t);
  const nested = join(sourceRoot, "nested");
  await mkdir(nested);
  for (const scratchParent of [sourceRoot, nested]) await assert.rejects(install({ scratchParent }), { code: "candidate_scratch_in_checkout" });
  assert.deepEqual(await readdir(nested), []);
  assert.equal(calls.length, 0);
  const first = await install(), second = await install();
  assert.notEqual(first.scratch, second.scratch);
  assert.equal(first.scratch.startsWith(sourceRoot), false);
  await first.dispose();
  await first.dispose();
  await assert.rejects(stat(first.scratch), { code: "ENOENT" });
  await stat(second.scratch);
  await assert.rejects(install({}, () => { throw Error("stop"); }), { code: "candidate_install_failed" });
  await assert.rejects(stat(calls.at(-1).scratch), { code: "ENOENT" });
});

test("installed graphs equal to the recorded ones pass and a changed lock for either consumer is refused with both identities before any child starts", async t => {
  const { install, locks, candidate, frozenGraphs } = await installSetup(t);
  const result = await install();
  assert.deepEqual(result.graphs, frozenGraphs);
  assert.equal(result.receiptsDirectory, join(result.scratch, "receipts"));
  let launches = 0;
  for (const phase of phases) {
    assert.equal(result.consumers[phase], join(result.scratch, "consumer-" + phase));
    const graph = "consume:" + phase, lock = structuredClone(locks[phase]);
    lock.packages["node_modules/" + phase].integrity = integrity("replacement");
    const observed = dependencyGraphIdentity(lock, candidate.archives);
    await assert.rejects(install({}, ({ settings }) => writeFile(join(settings.outputDirectory, phase, "package-lock.json"), JSON.stringify(lock)))
      .then(() => launches++), error => {
        assert.equal(error.code, "candidate_graph_mismatch");
        assert.deepEqual(error.detail, { graph, expected: frozenGraphs[graph], observed });
        assert.equal(error.cause.code, "qualification_dependency_graph_changed");
        return true;
      });
  }
  assert.equal(launches, 0);
  for (const graphs of [{}, { ...frozenGraphs, extra: sha256Hex("extra") }, { ...frozenGraphs, "consume:with-native": "bad" }]) {
    await assert.rejects(install({ frozenGraphs: graphs }), { code: "candidate_graph_mismatch" });
  }
});

test("a missing, linked or oversized installed lock is refused with its own code", async t => {
  const { install, sourceRoot } = await installSetup(t);
  for (const [cause, replace] of [
    ["graph_receipt_unreadable", () => {}],
    ["graph_receipt_unreadable", path => symlink(join(sourceRoot, "package-lock.json"), path)],
    ["graph_receipt_oversized", path => writeFile(path, Buffer.alloc(8 * MEBIBYTE + 1))],
    ["graph_lock_malformed", path => writeFile(path, "{")],
  ]) {
    await assert.rejects(install({}, async ({ settings }) => {
      const path = join(settings.outputDirectory, "with-native", "package-lock.json");
      await rm(path);
      await replace(path);
    }), error => {
      assert.equal(error.code, "candidate_graph_unreadable");
      assert.equal(error.cause.code, cause);
      return true;
    });
  }
});

test("an archive replaced after loading is refused before any install or import, and the install reads only a private copy of the checked bytes", async t => {
  const { candidate, install, calls, scratchParent } = await installSetup(t);
  const { tarball, manifest } = candidate.artifacts[0], original = await readFile(tarball);
  const replacement = packedArchive({ ...manifest, description: "different" }), before = await readdir(scratchParent);
  await writeFile(tarball, replacement);
  await assert.rejects(install(), { code: "candidate_archive_mismatch", detail: { name: manifest.name, field: "integrity" } });
  await rm(tarball);
  await assert.rejects(install(), { code: "candidate_archive_unreadable" });
  assert.equal(calls.length, 0);
  assert.deepEqual(await readdir(scratchParent), before);
  await writeFile(tarball, original);
  const target = join(workDirectory(t), "renamed");
  await rename(dirname(tarball), target);
  await symlink(target, dirname(tarball));
  await assert.rejects(install(), { code: "candidate_archive_unreadable" });
  assert.equal(calls.length, 0);
  await rm(dirname(tarball));
  await rename(target, dirname(tarball));
  await install({}, async ({ scratch, artifacts }) => {
    await writeFile(tarball, replacement);
    assert.equal(artifacts.length, 5);
    assert.equal((await stat(join(scratch, "archives"))).mode & 0o777, 0o700);
    for (const [i, artifact] of artifacts.entries()) {
      assert.equal(dirname(artifact.tarball), join(scratch, "archives"));
      assert.equal((await stat(artifact.tarball)).mode & 0o777, 0o600);
      assert.equal(integrity(await readFile(artifact.tarball)), candidate.archives[i].integrity);
      for (const key of ["definition", "manifest", "files", "releasable"]) assert.equal(artifact[key], candidate.artifacts[i][key]);
    }
  });
});

const nodeEnv = { DACS_RELEASE_NODE_RPC_URL: "http://node.example/", DACS_RELEASE_SELLER_CLAIM: "sample" };
const nodeInput = (overrides = {}) => ({ ...createNodeRecordFixture(), env: nodeEnv, clock: fixedClock(100), ...overrides });
const callsOf = (events, name) => events.filter(event => event.name === name);

test("the node check returns the verified payload digest as the canonical binding and the raw saved-file digest separately, and refuses a swapped binding and record bytes that are not canonical", async () => {
  const { assertQualifiedNode } = await nodeModule();
  const { node, nodeRecord } = nodeInput(), { ports, events } = createNodePorts();
  const result = await assertQualifiedNode(nodeInput(), ports);
  assert.ok(Object.isFrozen(result));
  assert.notEqual(node.recordSha256, nodeRecord.sha256);
  assert.deepEqual(result, { nodeRecordSha256: node.recordSha256, rawRecordSha256: nodeRecord.sha256,
    observedEvidenceDigest: node.recordSha256, reviewedEntry: ports.builds[0], observedAt: 100 });
  events.length = 0;
  for (const patch of [{ recordSha256: nodeRecord.sha256 }, { buildIdentity: sha256Hex("other") }, { version: "other" }, { chainIdentity: "other" }]) {
    await assert.rejects(assertQualifiedNode(nodeInput({ node: { ...node, ...patch } }), ports), { code: "node_binding_mismatch" });
  }
  const bytes = Buffer.from(JSON.stringify(nodeRecord.record, null, 2));
  await assert.rejects(assertQualifiedNode(nodeInput({ nodeRecord: { ...nodeRecord, bytes } }), ports), { code: "node_raw_digest_mismatch" });
  await assert.rejects(assertQualifiedNode(nodeInput({ nodeRecord: { ...nodeRecord, bytes, sha256: sha256Hex(bytes) } }), ports), { code: "node_record_invalid" });
  assert.deepEqual(events, []);
});

test("the node check admits the approved canonical HTTP testnet root and the owner-reviewed dirty entry, and takes the root only from the protected environment", async t => {
  const { assertQualifiedNode } = await nodeModule();
  for (const name of Object.keys(nodeEnv)) {
    const saved = process.env[name];
    t.after(() => { if (saved === undefined) delete process.env[name]; else process.env[name] = saved; });
    process.env[name] = "different";
  }
  for (const dirty of [true, false]) {
    const { ports, events } = createNodePorts(), original = ports.readQualificationObservation;
    ports.builds[0].dirty = dirty;
    ports.readQualificationObservation = async input => {
      const observation = await original(input);
      observation.dirty = dirty;
      return observation;
    };
    const result = await assertQualifiedNode(nodeInput(), ports);
    assert.deepEqual(callsOf(events, "openDoctorNode").map(e => e.args), [[{ rpcUrl: nodeEnv.DACS_RELEASE_NODE_RPC_URL, sellerClaim: nodeEnv.DACS_RELEASE_SELLER_CLAIM }]]);
    assert.equal(result.reviewedEntry.chainIdentity, TP1_APPROVED_IDENTITY_RECORD.chainIdentity);
    assert.equal(result.reviewedEntry.dirty, dirty);
    assert.equal(callsOf(events, "createVerifiedDeploymentEvidenceReader")[0].args[0].evidenceMaxAgeMs, 2_592_000_000);
    const read = callsOf(events, "readQualificationObservation")[0].args[0];
    assert.equal(typeof read.currentLocal, "function");
    assert.equal(read.signal, callsOf(events, "readPackagedDeploymentRecord")[0].args[0].signal);
    assert.equal(callsOf(events, "assertReleaseQualification").length, 1);
  }
});

test("the node check refuses before purchase an unapproved chain, an unapproved dirty state, zero or several reviewed pins, a changed commit or operation list, a refused root and a refused or unavailable read", async () => {
  const { assertQualifiedNode } = await nodeModule();
  const { ports: defaults } = createNodePorts(), [build] = defaults.builds, observation = await defaults.readQualificationObservation();
  const chainIdentity = sha256Hex("other chain"), cause = Error("refused"), fail = () => { throw cause; };
  const { nodeRecord, node } = nodeInput();
  for (const [code, overrides, opens, input = {}, thrown] of [
    ["inputs_invalid", {}, 0, { node: { ...node, extra: true } }],
    ["inputs_invalid", {}, 0, { node: { "buildIdentity chainIdentity": "", recordSha256: node.recordSha256, version: node.version } }],
    ["inputs_invalid", {}, 0, { nodeRecord: { ...nodeRecord, extra: true } }],
    ["inputs_invalid", {}, 0, createNodeRecordFixture({ extra: true })],
    ["inputs_invalid", {}, 0, createNodeRecordFixture({ liveProof: { authorityClass: "fixture" } })],
    ["inputs_invalid", {}, 0, createNodeRecordFixture({ liveProof: { extra: true } })],
    ["chain_unapproved", { builds: [{ ...build, chainIdentity, dirty: true }] }, 0, createNodeRecordFixture({ chainIdentity })],
    ["pin_invalid", { builds: [{ ...build, dirty: 1 }] }, 0],
    ["pin_unmatched", { builds: [] }, 0],
    ["pin_ambiguous", { builds: [build, build] }, 0],
    ...[{ qualifiedOperations: [] }, { commit: "other" }].map(patch => ["pin_unmatched", { builds: [{ ...build, ...patch }] }, 0]),
    ["dirty_unapproved", { readQualificationObservation: () => ({ ...observation, dirty: true }) }, 1],
    ...[{ commit: "other" }, { qualifiedOperations: [] }, { reportedVersion: "other" }, { artifactSha256: "other" }, { chainIdentity }]
      .map(patch => ["observation_mismatch", { readQualificationObservation: () => ({ ...observation, ...patch }) }, 1]),
    ["observation_refused", { assertReleaseQualification: fail }, 1, {}, cause],
    ["endpoint_refused", { openDoctorNode: fail }, 1, {}, cause],
    ["bind_failed", { bindTp1Profile: fail }, 1, {}, cause],
    ["read_unavailable", { readQualificationObservation: async () => fail() }, 1, {}, cause],
  ]) {
    const { ports, events } = createNodePorts(overrides);
    await assert.rejects(assertQualifiedNode(nodeInput(input), ports), { code: "node_" + code, ...(thrown && { cause: thrown }) });
    assert.equal(callsOf(events, "openDoctorNode").length, opens);
    assert.equal(callsOf(events, "close").length, code === "endpoint_refused" ? 0 : opens);
  }
});

test("the node read stops at 30 seconds, aborts its signal, closes the owner and never accepts a late observation", async t => {
  const { assertQualifiedNode, NODE_READ_DEADLINE_MS } = await nodeModule();
  const pending = deferred(), started = deferred(), observation = await createNodePorts().ports.readQualificationObservation();
  const { ports, events } = createNodePorts({ readQualificationObservation({ signal }) { started.resolve(signal); return pending.promise; } });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = assertQualifiedNode(nodeInput(), ports), signal = await started.promise;
  assert.equal(NODE_READ_DEADLINE_MS, 30_000);
  t.mock.timers.tick(29_999);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  await assert.rejects(result, { code: "node_read_timeout" });
  assert.equal(signal.aborted, true);
  assert.equal(callsOf(events, "close").length, 1);
  pending.resolve(observation);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(callsOf(events, "assertReleaseQualification").length, 0);
});

test("the node check closes its owner once on success and on every failure and opens a fresh owner on a repeat call", async () => {
  const { assertQualifiedNode } = await nodeModule();
  const { ports, events } = createNodePorts();
  await assertQualifiedNode(nodeInput(), ports);
  await assertQualifiedNode(nodeInput(), ports);
  assert.deepEqual(events.filter(e => ["openDoctorNode", "close"].includes(e.name)).map(e => e.name), ["openDoctorNode", "close", "openDoctorNode", "close"]);
  const source = Error("source"), close = Error("close");
  for (const failSource of [true, false]) {
    const broken = createNodePorts({
      openDoctorNode: () => ({ owner: { currentLocal: () => "local" }, close() { throw close; } }),
      ...(failSource && { createQualificationObserverSource: async () => { throw source; } }),
    });
    await assert.rejects(assertQualifiedNode(nodeInput(), broken.ports),
      failSource ? { code: "node_read_unavailable", cause: source } : { code: "node_close_failed", cause: close });
    assert.equal(callsOf(broken.events, "close").length, 1);
  }
});

test("the node check refuses a missing, empty, padded or non-string root and claim before opening a node", async () => {
  const { assertQualifiedNode } = await nodeModule();
  const { ports, events } = createNodePorts();
  for (const [name, code] of [["DACS_RELEASE_NODE_RPC_URL", "node_endpoint_invalid"], ["DACS_RELEASE_SELLER_CLAIM", "node_claim_invalid"]]) {
    for (const value of [undefined, "", " leading", "trailing ", 1]) {
      const env = { ...nodeEnv, [name]: value };
      if (value === undefined) delete env[name];
      await assert.rejects(assertQualifiedNode(nodeInput({ env }), ports), { code });
    }
  }
  assert.deepEqual(events, []);
});

test("the node check refuses a fresh observation whose evidence digest differs from the saved record's, after one open and one close", async () => {
  const { assertQualifiedNode } = await nodeModule();
  const observation = await createNodePorts().ports.readQualificationObservation();
  observation.evidence.digest = sha256Hex("other observation");
  const { ports, events } = createNodePorts({ readQualificationObservation: () => observation });
  await assert.rejects(assertQualifiedNode(nodeInput(), ports), { code: "node_evidence_digest_mismatch" });
  for (const name of ["openDoctorNode", "close", "assertReleaseQualification"]) assert.equal(callsOf(events, name).length, 1);
});

test("the live ports load by checkout path with every expected member present", async () => {
  const { loadLivePorts } = await nodeModule(), ports = await loadLivePorts();
  for (const name of ["openDoctorNode", "bindTp1Profile", "createQualificationObserverSource", "readPackagedDeploymentRecord",
    "createVerifiedDeploymentEvidenceReader", "readQualificationObservation", "assertReleaseQualification"]) assert.equal(typeof ports[name], "function", name);
  assert.equal(ports.approvedRecord, TP1_APPROVED_IDENTITY_RECORD);
  assert.ok(Array.isArray(ports.builds) && ports.builds.length && Object.isFrozen(ports.builds));
});

const childScript = join(REPOSITORY, "scripts/qualification-node20-imports.mjs");
const [coreName, nodeName, clientName, sellerName] = PROVENANCE_VALUE.order;
const imported = name => ({ package: name, subpath: ".", outcome: "imported", code: null });
const journal = "./wallet/durable-journal";
const expectedEntries = [imported(coreName), imported(nodeName), imported(clientName),
  { package: clientName, subpath: journal, outcome: "rejected", code: "ERR_UNKNOWN_BUILTIN_MODULE" }];
const goodOutput = { nodeVersion: "20.19.0", entries: expectedEntries };
const stdoutLine = JSON.stringify(goodOutput) + "\n";
const exclusions = [{ name: nodeName, subpath: "./sqlite" }];

async function importSetup(t) {
  const policy = await loadPolicy(REPOSITORY), directory = workDirectory(t);
  const { consumerRoot, artifacts } = await writeNode20Consumer(directory, policy);
  const candidate = { artifacts, archives: [], policy, policyDigest: sha256Hex(canonicalize(policy)) };
  const installed = { consumers: Object.fromEntries(phases.map(phase => [phase, consumerRoot])) };
  const env = { NODE_OPTIONS: "set", NPM_TOKEN: "sample", PATH: "/bin" };
  const input = { candidate, installed, env, node20Binary: "/bin/node20", scratch: directory };
  const imports = [], recorder = createRunCommandRecorder([{ stdout: stdoutLine }]);
  const ports = { ...recorder, nodeVersion: "22.22.2", consumeImports: async (...args) => { imports.push(args); } };
  return { input, ports, imports };
}

test("empty-directory-install imports both consumers on Node 22.22.2 and the without-native consumer on the supplied Node 20.19.0 binary through the guarded child, and a missing or wrong-version binary, malformed result, seller import or extra rejection yields no passing result", async t => {
  const { runEmptyDirectoryImports } = await importsModule();
  const { input, ports, imports } = await importSetup(t);
  const result = await runEmptyDirectoryImports(input, ports);
  assert.deepEqual(result, { node22: { nodeVersion: "22.22.2" }, node20: { ...goodOutput, outputSha256: sha256Hex(stdoutLine) } });
  assert.deepEqual(imports.map(args => args.length), [5, 5]);
  assert.equal(ports.calls.length, 1);
  const [{ command, args, options }] = ports.calls;
  assert.equal(command, input.node20Binary);
  assert.deepEqual(args, [childScript, "--manifest", join(input.scratch, "node20-imports.json")]);
  assert.equal((await stat(args[2])).mode & 0o777, 0o600);
  assert.equal(options.cwd, input.scratch);
  assert.equal(options.seconds, 300);
  assert.equal(options.maxOutputBytes, 65_536);
  assert.equal(options.env.NODE_OPTIONS, undefined);
  assert.equal(options.env.NPM_TOKEN, undefined);
  const execute = (patch, overrides = {}) => runEmptyDirectoryImports({ ...input, scratch: workDirectory(t), ...patch }, { ...ports, ...overrides });
  await assert.rejects(execute({ node20Binary: "node" }), { code: "node20_binary_invalid" });
  await assert.rejects(execute({}, { nodeVersion: "22.0.0" }), { code: "node22_version_mismatch" });
  const cause = Error("import");
  await assert.rejects(execute({}, { consumeImports() { throw cause; } }), { code: "imports_failed", cause });
  const output = patch => ({ stdout: JSON.stringify({ ...goodOutput, ...patch }) });
  for (const [code, reply] of [
    ["binary_unavailable", { cause: Error("spawn"), exitCode: -2 }],
    ["imports_failed", { timedOut: true }], ["imports_failed", { signal: "SIGTERM" }], ["imports_failed", { exitCode: 1 }],
    ["imports_failed", { cause: { code: "output_oversized" } }], ["version_mismatch", output({ nodeVersion: "20.18.0" })],
    ["result_malformed", { stdout: "{" }], ["result_malformed", output({ extra: true })],
    ...[[...expectedEntries, imported(sellerName)], expectedEntries.slice(1), expectedEntries.toReversed(),
      [{ ...imported(coreName), extra: true }, ...expectedEntries.slice(1)]].map(entries => ["result_malformed", output({ entries })]),
    ["rejection_unlisted", output({ entries: [{ ...expectedEntries[3], package: coreName, subpath: "." }, ...expectedEntries.slice(1)] })],
    ["rejection_missing", output({ entries: [...expectedEntries.slice(0, 3), { ...imported(clientName), subpath: journal }] })],
  ]) {
    await assert.rejects(execute({}, createRunCommandRecorder([{ stdout: stdoutLine, ...reply }])), { code: "node20_" + code });
  }
});

test("a missing or different validated policy refuses before any import result or child launch, and the same policy and include rule reach both import legs", async t => {
  const { runEmptyDirectoryImports } = await importsModule();
  const { input, ports, imports } = await importSetup(t), { candidate } = input;
  for (const [policy, code] of [[undefined, "missing"], [{}, "missing"], [{ ...candidate.policy, plannedVersion: "9.8.7" }, "mismatch"]]) {
    await assert.rejects(runEmptyDirectoryImports({ ...input, candidate: { ...candidate, policy } }, ports), { code: "imports_policy_" + code });
  }
  assert.equal(ports.calls.length, 0);
  assert.equal(imports.length, 0);
  await runEmptyDirectoryImports(input, ports);
  assert.deepEqual(imports.map(args => args[1].length), [3, 5]);
  for (const [i, args] of imports.entries()) {
    assert.equal(args[4], candidate.policy);
    assert.equal(args[3](candidate.artifacts[1], { subpath: "./sqlite" }), i === 1);
    assert.equal(args[3](candidate.artifacts[0], { subpath: "./sqlite" }), true);
  }
  const manifest = JSON.parse(await readFile(ports.calls[0].args[2]));
  assert.deepEqual(manifest.policy, candidate.policy);
  assert.equal(manifest.policySha256, candidate.policyDigest);
  assert.deepEqual(manifest.exclude, exclusions);
});

test("the Node 20 child refuses a hook, a policy that does not match its digest, a path outside the consumer and a malformed manifest before importing anything", async t => {
  const { runEmptyDirectoryImports, main } = await importsModule();
  const { input, ports } = await importSetup(t);
  await runEmptyDirectoryImports(input, ports);
  const path = ports.calls[0].args[2], manifest = JSON.parse(await readFile(path));
  let imports = 0;
  async function run(contents, execArgv = [], complete = true) {
    await writeFile(path, contents);
    const stdout = capture(), stderr = capture();
    const code = await main(["--manifest", path], { stdout, stderr, execArgv, env: {}, consumeImports(root, artifacts, log, include, policy) {
      imports++;
      assert.equal(root, manifest.consumerRoot);
      assert.deepEqual(policy, manifest.policy);
      assert.equal(include(artifacts[1], { subpath: "./sqlite" }), false);
      for (const name of [coreName, nodeName, clientName]) log("imported " + name);
      if (complete) log("rejected " + clientName + journal.slice(1) + ": node:sqlite is not available on Node 20");
    } });
    return { code, stdout: stdout.chunks.join(""), stderr: stderr.chunks.join("") };
  }
  const valid = JSON.stringify(manifest);
  assert.equal(refusalOf(await run(valid, ["--loader"])).code, "production_mode_hook");
  const outside = workDirectory(t), link = join(outside, "link");
  await symlink(input.scratch, link);
  for (const contents of ["{", valid.padEnd(8 * MEBIBYTE + 1), ...[{ extra: 1 }, { consumerRoot: link }, { exclude: [] },
    { policy: { ...manifest.policy, plannedVersion: "9.8.7" } }, { artifacts: manifest.artifacts.toReversed() }]
    .map(patch => JSON.stringify({ ...manifest, ...patch }))]) {
    assert.ok(refusalOf(await run(contents)).code);
  }
  assert.equal(imports, 0);
  assert.deepEqual(await run(valid), { code: 0, stdout: JSON.stringify({ nodeVersion: process.versions.node, entries: expectedEntries }) + "\n", stderr: "" });
  assert.equal(refusalOf(await run(valid, [], false)).code, "node20_imports_failed");
  const root = join(input.scratch, "node_modules", coreName);
  await rm(root, { recursive: true });
  await symlink(outside, root);
  assert.ok(refusalOf(await run(valid)).code);
  await rm(root);
  await mkdir(root);
  const alias = join(outside, "manifest.json");
  await symlink(path, alias);
  const stdout = capture(), stderr = capture();
  const code = await main(["--manifest", alias], { ...cleanContext, stdout, stderr, consumeImports: () => { imports++; } });
  assert.equal(refusalOf({ code, stdout: stdout.chunks.join(""), stderr: stderr.chunks.join("") }).code, "node20_imports_failed");
  assert.equal(imports, 2);
});

test("the Node 20 child started as a real process refuses an invalid manifest with a coded error on stderr and nothing on stdout", async t => {
  const path = join(workDirectory(t), "invalid.json");
  await writeFile(path, "{");
  const result = await runReleaseCommand(process.execPath, [childScript, "--manifest", path], { cwd: REPOSITORY, seconds: 30, env: {} });
  const refusal = refusalOf({ ...result, code: result.exitCode });
  assert.equal(refusal.code, "node20_imports_failed");
  assert.deepEqual(Object.keys(refusal).sort(), ["code", "message"]);
  assert.ok(!result.stderr.includes(path));
});

test("the Node 20 child imports only the guard, the release check modules and the canonical entry", async () => {
  const source = await readFile(childScript, "utf8");
  const imports = [...source.matchAll(/^import\s+(?:[^;'"]*?from\s*)?["']([^"']+)["']/gm)].map(match => match[1]);
  assert.deepEqual(imports.filter(spec => !spec.startsWith("node:")).sort(), [
    "./qualification-mode-guard.mjs", "./release-checks.mjs", "./release-policy-rules.mjs", "@kynesyslabs/dacs/canonical",
  ]);
});

test("the Node 20 child started on a real Node 20.19.0 binary imports a valid consumer through the real import check and reports each entry exactly", {
  timeout: 120_000, skip: process.env.RELEASE_NODE20_BINARY === undefined && "RELEASE_NODE20_BINARY is unset",
}, async t => {
  const { runEmptyDirectoryImports } = await importsModule();
  const { input, ports } = await importSetup(t), results = [];
  const { node20 } = await runEmptyDirectoryImports({ ...input, node20Binary: process.env.RELEASE_NODE20_BINARY, env: process.env }, {
    consumeImports: ports.consumeImports, nodeVersion: ports.nodeVersion,
    async runCommand(...args) {
      const result = await runReleaseCommand(...args);
      results.push(result);
      return result;
    },
  });
  assert.equal(results.length, 1);
  assert.equal(node20.nodeVersion, "20.19.0");
  assert.deepEqual(node20.entries, expectedEntries);
  assert.equal(node20.outputSha256, sha256Hex(results[0].stdout));
});

const packedImportOutput = JSON.stringify({ nodeVersion: "20.19.0", entries: [] }) + "\n";
const installKind = "empty-directory-install", runKind = "two-process-run";
const buyerConfig = { buyerPassphraseFd: "7", listingId: "listing", publicOrigin: "https://buyer.test" };


async function twoProcessSetup(t, checkout = false) {
  const { twoProcessCommand } = await import("../../scripts/qualification-two-process.mjs");
  const { input: { sourceRoot, provenance, releaseSetDirectory }, ports: archivePorts, directory } = await frozenInput(t);
  if (checkout) {
    archivePorts.loadPolicy = loadPolicy;
    provenance.source.lockfileSha256 = sha256Hex(await readFile(join(REPOSITORY, "package-lock.json")));
  }
  const readPolicy = archivePorts.loadPolicy;
  archivePorts.loadPolicy = async root => ({ ...await readPolicy(root), seller: listing.seller, sellerOrigin });
  const model = createEvidenceFsModel(), set = await frozenSet({ model });
  // Make both consumer locks and both plugin locks refer to the archives actually packed.
  set.writeFile(PROVENANCE, Buffer.from(JSON.stringify(provenance)));
  for (const root of [...phases.map(phase => join(RECEIPTS, phase)), ...PLUGIN_NAMES.map(graphDirectory)]) {
    const path = join(root, "package-lock.json"), lock = JSON.parse(model.read(path));
    for (const [name, entry] of Object.entries(provenance.packages)) lock.packages["node_modules/" + name].integrity = entry.integrity;
    set.writeFile(path, canonicalBytes(lock));
  }
  const identities = await readFrozenIdentities(set, model.fs);
  const graphs = await qualificationGraphIdentities({ ...set, provenance }, model.fs);
  const bindings = recordBindings(identities, graphs);
  for (const record of Object.values(set.records)) set.writeResult({ ...record, bindings });
  const { record } = identities.nodeRecord, proof = record.liveProof;
  const build = { commit: proof.commit, artifactSha256: record.reviewedRebuildSha256, reportedVersion: record.version,
    qualifiedOperations: proof.qualifiedOperations, chainIdentity: record.chainIdentity, dirty: false };
  const observation = { ...build, authorityClass: "live", observedAt: proof.observedAt, evidence: { digest: proof.evidenceDigest } };
  const nodePorts = createNodePorts({ builds: [build], readQualificationObservation: async () => observation }).ports;
  const options = { evidence: join(directory, "evidence"), provenance: PROVENANCE, "node-record": set.nodeRecordPath,
    "release-set": releaseSetDirectory, receipts: RECEIPTS, node20: "/bin/node20", "scratch-parent": directory,
    "client-config": join(directory, "buyer.json"), "seller-data-dir": join(directory, "seller"),
    "plugin-revision": Object.entries(set.pluginRevisions).map(pair => pair.join("=")) };
  await writeFile(options["client-config"], canonicalBytes(buyerConfig));
  const calls = [], closed = [], opened = [], disposed = [], afterStep = {};
  const track = (name, call) => async (...args) => {
    calls.push({ name, args });
    const result = await call(...args);
    return afterStep[name]?.(result) ?? result;
  };
  const { loadFrozenArtifacts, installCandidateConsumers } = await candidateModule();
  const { runEmptyDirectoryImports } = await importsModule(), { assertQualifiedNode } = await nodeModule();
  async function consume(artifacts, scratch, log, { outputDirectory }) {
    for (const phase of phases) {
      await mkdir(join(scratch, "consumer-" + phase));
      await mkdir(join(outputDirectory, phase), { recursive: true });
      await writeFile(join(outputDirectory, phase, "package-lock.json"), model.read(join(RECEIPTS, phase, "package-lock.json")));
    }
  }
  const imports = { ...createRunCommandRecorder([{ stdout: packedImportOutput }]), consumeImports: async () => {} };
  const ports = {
    nodeVersion: "22.22.2", sourceRoot: checkout ? REPOSITORY : sourceRoot, randomHex: size => "ab".repeat(size),
    fstat: () => ({ isFile: () => true, size: 1 }), close: fd => closed.push(fd),
    openHostApprovalChannel(input) {
      opened.push(input);
      assert.equal(input.stopped(), false);
      return { close() { assert.equal(input.stopped(), true); closed.push("channel"); } };
    },
    readFrozenIdentities: async () => identities, qualificationGraphIdentities: async () => graphs,
    loadFrozenArtifacts: track("load", args => loadFrozenArtifacts(args, archivePorts)),
    installCandidateConsumers: track("install", async args => {
      const installed = await installCandidateConsumers(args, { consume });
      return { ...installed, dispose() { disposed.push(installed.scratch); return installed.dispose(); } };
    }),
    runEmptyDirectoryImports: track("imports", (args, version) => runEmptyDirectoryImports(args, { ...imports, ...version })),
    assertQualifiedNode: track("node", args => assertQualifiedNode(args, nodePorts)),
  };
  const context = { ...cleanContext, env: nodeEnv, fs: nodeEvidenceFs, ...fixedClock(0), ports };
  const runs = join(options.evidence, "runs"), runDirectory = join(runs, "run-19700101T000000Z-abababab");
  const read = kind => JSON.parse(readFileSync(join(runDirectory, kind + ".json")));
  const produce = async record => {
    if (record?.kind === runKind && model.listVisible(join(EVIDENCE, "approvals")).includes("run-1")) {
      await model.fs.unlink(join(EVIDENCE, "approvals/run-1"));
      set.stagePurchase(bindings.sourceCommit, "run-19700101T000000Z-abababab", readFileSync(fixturePath("stand-in-child")), listing.seller, sellerOrigin, "job");
    }
    if (record) set.writeResult(record);
    model.operations.length = 0;
    return produceQualificationManifestForTests(set, { fs: model.fs, invocationId: "check", recheckTestRun: async () => {} });
  };
  return { options, context, ports, calls, afterStep, opened, closed, disposed, observation, imports, graphs, identities, model,
    nodePorts, runs, runDirectory, read, produce, run: () => twoProcessCommand.run(options, context) };
}

async function checkRecordRoundTrip(setup, record, required) {
  const { manifestPath } = await setup.produce();
  const manifest = JSON.parse(setup.model.read(manifestPath));
  assert.equal(manifest.results.length, REQUIRED_QUALIFICATION_RESULTS.length);
  const entry = manifest.results.find(item => item.record.kind === record.kind);
  const validate = value => {
    Object.assign(entry, { record: value, contentSha256: sha256Hex(canonicalize(value)) });
    return validateQualificationManifest(canonicalBytes(manifest));
  };
  validate(record);
  for (const key of required) {
    const copy = { ...record };
    delete copy[key];
    assert.throws(() => validate(copy), key);
  }
}

for (const missing of ["seller", "sellerOrigin"]) {
  test(`two-process requires ${missing} in the frozen policy before requesting approval or starting a purchase`, async t => {
    const { afterStep, calls, closed, context, options, ports, run } = await twoProcessSetup(t);
    afterStep.load = candidate => {
      const policy = { ...candidate.policy };
      delete policy[missing];
      return { ...candidate, policy };
    };
    options["approval-source"] = "manual";
    context.stderr = capture();
    ports.readOperatorLine = assert.fail;
    ports.driverStart = assert.fail;
    await assert.rejects(run(), {
      code: "policy_invalid",
      message: "Set seller and sellerOrigin in scripts/release-policy.json before freezing the checkout.",
    });
    assert.deepEqual(calls.map(call => call.name), ["load"]);
    assert.deepEqual(context.stderr.chunks, []);
    assert.deepEqual(closed, ["channel", 7]);
    assert.equal(existsSync(options.evidence), false);
  });
}

test("a node record whose commit or qualified operations differ from the fresh observation stops the run before any purchase starts", async t => {
  for (const change of [{ commit: "a".repeat(40) }, { qualifiedOperations: [] }]) {
    const setup = await twoProcessSetup(t);
    Object.assign(setup.observation, change);
    await assert.rejects(setup.run(), { code: "node_observation_mismatch" });
    assert.deepEqual(setup.calls.map(call => call.name), ["load", "install", "imports", "node"]);
    const [load, install, imports, node] = setup.calls.map(call => call.args);
    assert.equal(load[0].provenance, setup.identities.provenance);
    assert.equal(install[0].authority, "production");
    assert.equal("execute" in install[0] || "log" in install[0], false);
    assert.deepEqual(imports[1], { nodeVersion: "22.22.2" });
    assert.deepEqual(node, [{ node: setup.identities.node, nodeRecord: setup.identities.nodeRecord, env: nodeEnv, clock: node[0].clock }]);
    assert.equal(node[0].clock.now(), 0);
    await assert.rejects(stat(setup.runs), { code: "ENOENT" });
  }
});

test("the two-process command publishes an empty-directory-install record only from a passing imports result, with both Node versions sorted, and the shared record validator accepts it and refuses it without them", async t => {
  const setup = await clientRun(t);
  await setup.run();
  const record = setup.read(installKind);
  assert.deepEqual(record.nodeVersions, ["v20.19.0", "v22.22.2"]);
  assert.deepEqual(record.evidence, [{ name: "node20-output", sha256: sha256Hex(packedImportOutput) }]);
  assert.deepEqual(record.bindings.graphs, setup.graphs);
  assert.deepEqual(Object.keys(record.bindings.graphs).sort(), [...QUALIFICATION_GRAPH_NAMES].sort());
  await checkRecordRoundTrip(setup, record, ["nodeVersions"]);
  const failed = await twoProcessSetup(t);
  failed.imports.consumeImports = () => { throw new Error("import refused"); };
  await assert.rejects(failed.run(), { code: "imports_failed" });
  assert.deepEqual(failed.calls.map(call => call.name), ["load", "install", "imports"]);
  await assert.rejects(stat(failed.runs), { code: "ENOENT" });
});

test("an empty-directory-install record published by its command is accepted by the producer with the other required records and a manifest is created", async t => {
  await checkPublishedResult(t, installKind);
});

async function checkPublishedResult(t, kind) {
  const setup = await clientRun(t);
  await setup.run();
  const record = setup.read(kind);
  const { outcome, manifestPath, manifestSha256 } = await setup.produce(record);
  assert.equal(outcome, "created");
  assert.equal(dirname(manifestPath), join(EVIDENCE, "manifests"));
  const bytes = setup.model.read(manifestPath);
  assert.equal(sha256Hex(bytes), manifestSha256);
  const manifest = validateQualificationManifest(bytes);
  assert.deepEqual(manifest.results.find(item => item.record.kind === kind).record, record);
}

test("an empty-directory-install record whose command left out, changed or added a graph claim is refused with result_graph_incomplete and nothing is written", async t => {
  await checkResultGraphs(t, installKind);
});

async function checkResultGraphs(t, kind) {
  const setup = await clientRun(t);
  await setup.run();
  const record = setup.read(kind);
  async function refuseGraphs(graphs) {
    await assert.rejects(setup.produce({ ...record, bindings: { ...record.bindings, graphs } }), { code: "result_graph_incomplete" });
    assert.deepEqual(writesOf(setup.model), []);
  }
  for (const name of QUALIFICATION_GRAPH_NAMES) {
    const graphs = { ...record.bindings.graphs };
    delete graphs[name];
    await refuseGraphs(graphs);
    await refuseGraphs({ ...graphs, [name]: sha256Hex("changed") });
  }
  await refuseGraphs({ ...record.bindings.graphs, extra: sha256Hex("extra") });
  assert.equal((await setup.produce(record)).outcome, "created");
}

test("a missing, closed or non-file passphrase descriptor, or a malformed configured descriptor number, stops the run before the install, the seller or any child starts", async t => {
  const { options, ports, calls, opened, closed, run } = await twoProcessSetup(t);
  const check = async (value, code = "client_config_invalid") => {
    await writeFile(options["client-config"], typeof value === "string" ? value : JSON.stringify(value));
    await assert.rejects(run(), { code });
  };
  const valid = JSON.stringify(buyerConfig);
  for (const value of [valid.padEnd(65537), "{", '{"listingId":"other",' + valid.slice(1), "[]", "null"]) await check(value);
  for (const listingId of [undefined, 1, "", "x".repeat(257)]) await check({ ...buyerConfig, listingId });
  for (const publicOrigin of [undefined, 1, "bad", "http://buyer.test", "https://buyer.test/"]) await check({ ...buyerConfig, publicOrigin });
  for (const buyerPassphraseFd of [undefined, 4, "+4", "-4", "04", "4.0", " 4", "2", "1024", ""]) {
    await check({ ...buyerConfig, buyerPassphraseFd }, "passphrase_fd_invalid");
  }
  for (const [type, size] of [["closed"], ["pipe", 1], ["directory", 1], ["file", 0], ["file", 1025]]) {
    ports.fstat = () => { if (type === "closed") throw new Error("closed"); return { isFile: () => type === "file", size }; };
    await check(buyerConfig, "passphrase_fd_invalid");
  }
  assert.deepEqual([calls, opened, closed], [[], [], []]);
});

test("the two-process command refuses any Node version other than the qualified one before it installs anything, and the passing cases run on any CI leg through the injected version", async t => {
  const { ports, calls, opened, run } = await twoProcessSetup(t);
  ports.nodeVersion = "24.15.0";
  await assert.rejects(run(), { code: "two_process_node_unsupported" });
  assert.deepEqual([calls, opened], [[], []]);
});

test("a host approval channel that cannot be opened stops the run before the install, the seller or any child starts, and the passphrase descriptor is still closed once", async t => {
  const { ports, calls, closed, run } = await twoProcessSetup(t), { QualificationRunError } = await modeGuard();
  const failure = new QualificationRunError("channel_refused", "channel refused");
  ports.openHostApprovalChannel = () => { throw failure; };
  await assert.rejects(run(), error => error === failure);
  assert.deepEqual([calls, closed], [[], [7]]);
});

test("the two-process module statically imports only Node builtins and the three light scripts, so the dispatcher loads without built output", async () => {
  const source = await readFile(join(REPOSITORY, "scripts/qualification-two-process.mjs"), "utf8");
  const imports = [...source.matchAll(/^\s*import\s*(?:[^;'"(]*?from\s*)?["']([^"']+)["']/gm)].map(match => match[1]);
  const allowed = ["./release-command.mjs", "./produce-qualification-manifest.mjs", "./qualification-mode-guard.mjs"];
  for (const specifier of imports) assert.ok(specifier.startsWith("node:") || allowed.includes(specifier), specifier);
});

test("the dispatcher selects the registered two-process entry, returns its own coded refusal, and refuses a missing or unknown option with usage before reading a file", async () => {
  const model = createEvidenceFsModel(), calls = [], ports = { nodeVersion: "24.15.0", installCandidateConsumers: () => calls.push("install") };
  const dispatch = args => runCommand(["two-process", ...args], { fs: model.fs, ports });
  const args = [...MANIFEST_OPTIONS, "--node20", "/bin/node20", "--scratch-parent", "/scratch", "--release-set", "/release",
    "--seller-data-dir", "/seller", "--client-config", "/buyer.json"];
  assert.equal(refusalOf(await dispatch(args)).code, "two_process_node_unsupported");
  for (const invalid of [withoutOption(args, "--client-config"), [...args, "--unknown-option", "value"]]) {
    assertUsageRefusal(await dispatch(invalid), "two-process", "invalid options");
  }
  assert.deepEqual([model.operations, calls], [[], []]);
});

test("relative paths and malformed plugin revisions are refused before reading the client config", async t => {
  const { options, context, run } = await twoProcessSetup(t), model = createEvidenceFsModel();
  context.fs = model.fs;
  for (const revisions of [[], ["stdio=a"], ["stdio=a", "stdio=b"], ["stdio=a", "http-mcp"], ["=a", "stdio=b"], ["http-mcp=", "stdio=b"]]) {
    options["plugin-revision"] = revisions;
    await assert.rejects(run(), { code: "two_process_option_invalid" });
  }
  Object.assign(options, { "plugin-revision": ["http-mcp=a", "stdio=b"], node20: "relative" });
  await assert.rejects(run(), { code: "two_process_option_invalid" });
  assert.deepEqual(model.operations, []);
});

test("a changed installed graph, archive or node digest stops publication", async t => {
  for (const mismatch of ["graph", "archives", "node"]) {
    const { afterStep, identities, run, runs } = await twoProcessSetup(t);
    if (mismatch === "graph") afterStep.install = result => ({ ...result, graphs: { ...result.graphs, "consume:with-native": sha256Hex("changed") } });
    if (mismatch === "archives") identities.archives.pop();
    if (mismatch === "node") afterStep.node = result => ({ ...result, nodeRecordSha256: sha256Hex("changed") });
    await assert.rejects(run(), { code: "two_process_binding_mismatch" });
    await assert.rejects(stat(runs), { code: "ENOENT" });
  }
});

for (const step of ["node observation", "binding checks"]) {
  test(`a timeout during ${step} stops install publication`, async t => {
    const { TWO_PROCESS_RUN_TIMEOUT_MS } = await import("../../scripts/qualification-two-process.mjs");
    const { context, afterStep, run, runs, closed, disposed } = await twoProcessSetup(t);
    let checkedDigest = false;
    afterStep.node = node => {
      if (step === "node observation") context.now = () => TWO_PROCESS_RUN_TIMEOUT_MS + 1000;
      return {
        ...node,
        get nodeRecordSha256() {
          checkedDigest = true;
          if (step === "binding checks") context.now = () => TWO_PROCESS_RUN_TIMEOUT_MS - 999;
          return node.nodeRecordSha256;
        },
      };
    };
    await assert.rejects(run(), { code: "two_process_timeout" });
    assert.equal(checkedDigest, step === "binding checks");
    await assert.rejects(stat(runs), { code: "ENOENT" });
    assert.deepEqual([closed, disposed.length], [["channel", 7], 1]);
  });
}

test("less than a second left stops imports or node observation and cleanup preserves the timeout", async t => {
  for (const step of ["install", "imports"]) {
    const { context, ports, afterStep, calls, run, closed, disposed, runs } = await twoProcessSetup(t);
    afterStep[step] = () => { context.now = () => 1800000 - 999; };
    ports.close = fd => { closed.push(fd); throw new Error("close failed"); };
    await assert.rejects(run(), { code: "two_process_timeout" });
    assert.equal(calls.at(-1).name, step);
    assert.deepEqual([closed, disposed.length], [["channel", 7], 1]);
    await assert.rejects(stat(runs), { code: "ENOENT" });
  }
});
const fixturePath = name => join(import.meta.dirname, "fixtures", "qualification-" + name + ".mjs");
const sellerOrigin = "https://seller.test", paidKind = "two-process-paid-fee-unreadable";
const listing = { listingId: buyerConfig.listingId, version: 1, seller: "seller", endpoint: sellerOrigin,
  contentHash: sha256Hex("listing"), provenance: { source: "verified" } };
const twoProcessModule = () => import("../../scripts/qualification-two-process.mjs");
const readJson = path => JSON.parse(readFileSync(path));
const decisionPath = (setup, n) => join(setup.options.evidence, "approvals", "run-19700101T000000Z-abababab", "decision-" + n + ".json");

async function clientRun(t, scenario = "ok", overrides = {}, checkout = false) {
  const setup = await twoProcessSetup(t, checkout);
  const { options, ports, closed, opened, context } = setup;
  const trace = join(options["scratch-parent"], "launches"), secret = randomBytes(32).toString("hex");
  writeFileSync(trace + ".input", secret);
  const fd = openSync(trace + ".input", "r"), events = [], starts = [];
  t.after(() => { if (!closed.includes(fd)) closeSync(fd); });
  const config = { ...buyerConfig, buyerPassphraseFd: String(fd), scenario, trace, ...overrides };
  const configure = patch => writeFileSync(options["client-config"], JSON.stringify({ ...config, ...patch }));
  configure({});
  const seller = deferred();
  Object.assign(ports, {
    fstat: fstatSync, close(value) { events.push("descriptor-close"); closed.push(value); closeSync(value); },
    readBoundSellerConfig: async () => ({ publicOrigin: sellerOrigin }),
    startSeller() {
      events.push("seller-start");
      return { exited: seller.promise, stop() { events.push("seller-exit"); seller.resolve({ exitCode: 0 }); } };
    },
    fetchReady: async origin => { assert.equal(origin, sellerOrigin); return { ready: true, causes: [] }; },
    sleep: async () => assert.fail("unexpected retry"), readVerifiedListing: async () => listing,
    driverSource: fixturePath("stand-in-child"),
    driverStart(file, args, settings) {
      events.push("child-spawn");
      starts.push({ file, args, settings });
      const child = spawn(file, args, settings);
      child.once("exit", () => events.push("child-exit"));
      return child;
    },
    openHostApprovalChannel(input) {
      events.push("open");
      opened.push(input);
      assert.equal(input.stopped(), false);
      return {
        attach: start => (file, args, settings) => start(file, args, { ...settings, stdio: [...settings.stdio, "pipe"] }),
        close() { assert.ok(input.stopped()); events.push("close"); closed.push("channel"); },
      };
    },
  });
  setup.afterStep.install = installed => ({ ...installed, dispose() { events.push("dispose"); return installed.dispose(); } });
  const inputs = () => readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const dispatch = async () => {
    const argv = Object.entries(options).flatMap(([key, values]) => [values].flat().flatMap(value => ["--" + key, value]));
    return runCommand(["two-process", ...argv], context);
  };
  return { ...setup, trace, fd, secret, events, starts, inputs, configure, dispatch };
}

async function checkFailure(setup, code) {
  await assert.rejects(setup.run(), { code });
  assert.equal(setup.read(installKind).status, "passed");
  const failed = setup.read(runKind);
  assert.equal(failed.status, "failed");
  assert.ok(failed.cause.startsWith(code) && failed.cause.length <= 512, failed.cause);
  assert.deepEqual(failed.bindings, setup.read(installKind).bindings);
  assert.deepEqual(setup.closed, ["channel", setup.fd]);
  assert.equal(setup.disposed.length, 1);
  assert.ok(!existsSync(setup.disposed[0]));
  return failed;
}

test("a mismatched archive, graph or node identity, a missing or duplicate reviewed pin, an unavailable or late node read, a timeout, a crashed child or a failed assertion leaves no passing two-process record, and a passing record binds the frozen source, the five archives, all nine dependency graphs and the digest of the accepted node record, and the passing record is accepted by the shared record validator while the same record without its scope or skipped count is refused, and the same record with any one of the nine graph names removed or changed is refused by the manifest producer", async t => {
  const ok = await clientRun(t);
  await ok.run();
  const record = ok.read(runKind);
  assert.deepEqual(ok.calls.map(call => call.name), ["load", "install", "imports", "node"]);
  const [[load], [install], imports, node] = ok.calls.map(call => call.args);
  assert.equal(load.provenance, ok.identities.provenance);
  assert.equal(install.authority, "production");
  assert.ok(!("execute" in install));
  assert.deepEqual(imports[1], { nodeVersion: "22.22.2" });
  assert.deepEqual(node, [{ node: ok.identities.node, nodeRecord: ok.identities.nodeRecord, env: nodeEnv, clock: node[0].clock }]);
  assert.deepEqual(ok.inputs(), [{ sellerOrigin, buyerPublicOrigin: buyerConfig.publicOrigin, listing,
    pinnedIdentity: ok.identities.node.chainIdentity }]);
  assert.deepEqual([record.status, record.authority, record.scope, record.skipped, record.cause], ["passed", "production", "full", 0, null]);
  assert.deepEqual([record.seller, record.sellerOrigin, record.driverSha256], [listing.seller, sellerOrigin, sha256Hex(readFileSync(fixturePath("stand-in-child")))]);
  assert.equal(typeof record.jobId, "string");
  assert.ok(record.jobId.length > 0);
  assert.deepEqual(record.bindings, recordBindings(ok.identities, ok.graphs));
  assert.equal(record.bindings.archives.length, 5);
  assert.equal(record.bindings.nodeRecordSha256, ok.identities.node.recordSha256);
  assert.deepEqual(Object.keys(record.bindings.graphs).sort(), [...QUALIFICATION_GRAPH_NAMES].sort());
  assert.deepEqual(record.evidence.slice(0, 2), [{ name: "node-observed-evidence", sha256: ok.observation.evidence.digest },
    { name: "node-record-raw", sha256: ok.identities.nodeRecord.sha256 }]);
  await checkRecordRoundTrip(ok, record, ["scope", "skipped", "seller", "sellerOrigin", "jobId", "driverSha256", "bindings"]);
  for (const code of ["node_pin_unmatched", "node_pin_ambiguous", "node_read_unavailable", "node_read_timeout"]) {
    const setup = await clientRun(t), { nodePorts } = setup;
    if (code === "node_pin_unmatched") nodePorts.builds = [];
    if (code === "node_pin_ambiguous") nodePorts.builds.push(nodePorts.builds[0]);
    if (code === "node_read_unavailable") nodePorts.readQualificationObservation = async () => { throw new Error("offline"); };
    if (code === "node_read_timeout") {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      nodePorts.readQualificationObservation = async () => { t.mock.timers.tick(30000); return setup.observation; };
    }
    await assert.rejects(setup.run(), { code });
    assert.ok(!existsSync(setup.runs));
    assert.deepEqual(setup.starts, []);
    t.mock.timers.reset();
  }
  for (const step of ["install", "load", "node"]) {
    const setup = await clientRun(t);
    setup.afterStep[step] = result => {
      if (step === "install") return { ...result, graphs: {} };
      if (step === "load") { setup.identities.archives.reverse(); return result; }
      return { ...result, nodeRecordSha256: sha256Hex("other") };
    };
    await assert.rejects(setup.run(), { code: "two_process_binding_mismatch" });
    assert.ok(!existsSync(setup.runs));
    assert.ok(!setup.events.includes("seller-start"));
  }
  const crash = await checkFailure(await clientRun(t, "crash"), "two_process_client_failed");
  assert.equal(crash.evidence.at(-1).name, "paid-write-agreement-create");
  await checkFailure(await clientRun(t, "no-lines"), "driver_output_invalid");
});

test("a two-process-run record published by its command is accepted by the producer with the other required records and a manifest is created", async t => { await checkPublishedResult(t, runKind); });
test("a two-process-run record whose command left out, changed or added a graph claim is refused with result_graph_incomplete and nothing is written", async t => { await checkResultGraphs(t, runKind); });

const paidEvidence = [{ name: "paid-write-agreement-create", sha256: sha256Hex("agreement-hash") },
  { name: "paid-write-payment", sha256: sha256Hex("payment-hash") }];
const ceilingOs = "18000000000";
test("a buyer paid-write fee total of exactly 18 DEM passes with its hash recorded, and one OS more leaves no passing record and names the attempted total", async t => {
  const ok = await clientRun(t, "ok", { totals: [ceilingOs, ceilingOs] });
  await ok.run();
  assert.equal(ok.read(runKind).status, "passed");
  assert.deepEqual(ok.read(runKind).evidence.slice(2), paidEvidence);
  const failed = await checkFailure(await clientRun(t, "over"), "fee_total_over_ceiling");
  assert.equal(failed.cause, "fee_total_over_ceiling: payment 18000000001");
  assert.deepEqual(failed.evidence.slice(2), paidEvidence);
});

test("a missing or unreadable fee total for a recorded paid write leaves no passing record", async t => {
  for (const total of ["1.5", "-1", "00", 1, undefined]) {
    const setup = await clientRun(t, total === undefined ? "missing" : "ok", { totals: ["0", total] });
    await checkFailure(setup, "fee_total_unreadable");
  }
});

const writes = [{ event: "paid-write", kind: "agreement-create", hash: "a", feeTotalOs: "0" },
  { event: "paid-write", kind: "payment", hash: "p", feeTotalOs: "1" }];
const terminal = { outcome: "deliverable-verified", jobId: "job", agreementCreateTxHash: "a", paymentTxHash: "p" };
const lines = (...events) => events.map(event => JSON.stringify(event) + "\n").join("");

test("a run whose child prints no paid-write line, only one of the two, a repeated line of one kind, a line of an unknown kind, a line whose hash differs from the completed transcript, or no terminal line leaves no passing record and the failed record names the incomplete fee evidence", async t => {
  const { checkDriverOutput } = await twoProcessModule(), [a, p] = writes;
  for (const [scenario, events, reason, count] of [
    ["no-fee-lines", [terminal], "agreement-create missing", 0],
    ["one-fee-line", [p, terminal], "agreement-create missing", 1],
    ["duplicate-fee-line", [p, p, terminal], "payment duplicate", 1],
    ["unknown-kind", [{ ...p, kind: "other" }, a, p, terminal], "unknown-kind", 2],
    ["wrong-hash", [a, { ...p, hash: "wrong" }, terminal], "payment hash differs", 2],
    ["no-terminal", [a, p, { event: "stopped", operationId: "operation" }], "", 2],
  ]) {
    const code = reason ? "fee_evidence_incomplete" : "driver_output_invalid";
    const failed = await checkFailure(await clientRun(t, scenario), code);
    assert.ok(failed.cause.includes(reason), failed.cause);
    assert.equal(failed.evidence.length, count + 2);
    assert.throws(() => checkDriverOutput(lines(...events), { ceilingOs }), { code });
  }
  for (const output of ["{", "[]", lines(a, p, terminal, terminal), lines(a, terminal, p), lines(a, p, { ...terminal, paymentTxHash: "" }),
    lines({ event: "operation", id: "ü".repeat(2050) }, a, p, terminal), '{"event":"a","event":"operation"}\n' + lines(a, p, terminal)]) {
    assert.throws(() => checkDriverOutput(output, { ceilingOs }), { code: "driver_output_invalid" });
  }
  await checkFailure(await clientRun(t, "late-failure"), "two_process_client_failed");
});

test("a completed paid run whose fee total cannot be read is recorded as paid with the fee unreadable and never as failed, keeps both paid-write hashes, and one readback launch on the same descriptor and channel with readable totals at or under the ceiling gives the passing record", async t => {
  const { checkDriverOutput } = await twoProcessModule(), [a, p] = writes;
  const unknown = { ...p, feeTotalOs: null };
  assert.equal(checkDriverOutput(lines(a, p, terminal), { ceilingOs }).outcome, "passed");
  const paid = checkDriverOutput(lines(a, unknown, terminal), { ceilingOs });
  assert.deepEqual(paid, { outcome: "paid-fee-unreadable", jobId: "job", paidWrites: writes.map(({ kind, hash }, i) =>
    ({ kind, hash, feeTotalOs: i ? null : "0" })) });
  assert.throws(() => checkDriverOutput(lines({ ...a, feeTotalOs: "18000000001" }, unknown, terminal), { ceilingOs }),
    { code: "fee_total_over_ceiling" });
  for (const [readback, reason] of [["ok"], ["null", "unreadable"], ["crash", "two_process_client_failed"],
    ["other-hash", "two_process_readback_differs"], ["other-job", "two_process_readback_differs"], ["over"],
    ["none", "not-run"], ["both", "unreadable"]]) {
    const both = readback === "both";
    const s = await clientRun(t, "fee-null", { readback: both ? "null" : readback, totals: [both ? null : "1", "2"] });
    if (readback === "none") s.context.now = () => s.starts.length ? 1800000 : 0;
    if (reason) {
      await assert.rejects(s.run(), { code: "two_process_paid_fee_unreadable" });
      const record = s.read(paidKind);
      assert.deepEqual(Object.keys(record).sort(), ["authority", "bindings", "cause", "evidence", "id", "kind", "readbackRunStep", "status"]);
      assert.equal(record.status, "paid-fee-unreadable");
      assert.equal(record.cause, "fee_unreadable: " + (both ? "agreement-create," : "") + "payment; readback: " + reason);
      assert.equal(record.readbackRunStep, "run two-process again with the same client config, purchase store, passphrase file and seller data directory; the driver reads the completed purchase back and sends nothing; the run passes only when both read totals are at or under the ceiling");
      assert.deepEqual(record.evidence.slice(2), paidEvidence);
      assert.ok(!existsSync(join(s.runDirectory, runKind + ".json")));
      const { readResultRecords } = await import("../../scripts/qualification-result-records.mjs");
      await mkdir(join(s.options.evidence, "results"));
      await copyFile(join(s.runDirectory, paidKind + ".json"), join(s.options.evidence, "results", paidKind + ".json"));
      await assert.rejects(readResultRecords(s.options.evidence, nodeEvidenceFs), { code: "result_entry_unexpected" });
    } else {
      if (readback === "over") await checkFailure(s, "fee_total_over_ceiling");
      else { await s.run(); assert.equal(s.read(runKind).status, "passed"); }
      assert.deepEqual(s.read(runKind).evidence.slice(2), paidEvidence);
      assert.ok(!existsSync(join(s.runDirectory, paidKind + ".json")));
    }
    assert.equal(s.starts.length, readback === "none" ? 1 : 2);
    assert.equal(s.opened.length, 1);
    for (const start of s.starts) {
      assert.deepEqual(start.args, s.starts[0].args);
      assert.deepEqual(start.settings.stdio.slice(3), [s.fd, "pipe"]);
    }
    assert.deepEqual(s.closed, ["channel", s.fd]);
  }
});

test("the supervisor gives the child the passphrase descriptor as its fourth slot, the child reads it twice from the same descriptor, and nothing prints it", async t => {
  const { runDriverChild } = await twoProcessModule(), s = await clientRun(t);
  const options = { nodeBinary: process.execPath, driverPath: fixturePath("fd-probe-child"), configPath: s.options["client-config"],
    input: {}, cwd: s.ports.sourceRoot, passphraseFd: s.fd, env: { NODE_OPTIONS: "invalid" }, seconds: 10, start: s.ports.driverStart };
  for (let launch = 0; launch < 2; launch++) {
    const result = await runDriverChild(options);
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout.trim(), String(s.secret.length));
    assert.ok(!JSON.stringify([result, s.starts]).includes(s.secret));
    assert.deepEqual(s.starts[launch].settings.stdio, ["ignore", "pipe", "pipe", s.fd]);
    assert.deepEqual(s.starts[launch].settings.env, {});
  }
  await assert.rejects(runDriverChild({ ...options, passphraseFd: -1 }), { code: "passphrase_fd_invalid" });
  assert.equal(s.starts.length, 2);
});

test("the run closes the passphrase descriptor once on success, on a failed launch and on timeout", async t => {
  const success = await clientRun(t);
  await success.run();
  assert.deepEqual(success.closed, ["channel", success.fd]);
  const refused = await clientRun(t);
  refused.ports.driverStart = (_, args, options) => spawn(join(options.cwd, "missing"), args, options);
  await checkFailure(refused, "two_process_client_launch_failed");
  const timeout = await clientRun(t, "hang");
  timeout.context.now = () => timeout.events.includes("seller-start") ? 1799000 : 0;
  await checkFailure(timeout, "two_process_timeout");
});

test("the verified Listing record from the listing reader reaches the client child unchanged, and a malformed record or configured Listing id, or a record for another Listing id, stops the run before the child starts", async t => {
  for (const version of [1, 2]) {
    const s = await clientRun(t);
    s.ports.readVerifiedListing = async args => {
      assert.deepEqual(args, { listingId: listing.listingId, publicOrigin: sellerOrigin, pinnedIdentity: s.identities.node.chainIdentity });
      return { ...listing, version };
    };
    await s.run();
    assert.deepEqual(s.inputs()[0].listing, { ...listing, version });
  }
  const five = { ...listing };
  delete five.provenance;
  for (const invalid of [five, { ...listing, extra: true }, ...Object.entries({
    listingId: ["other"], version: ["1", 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, null, true],
    seller: [1, ""], contentHash: [listing.contentHash.toUpperCase(), "a"], endpoint: [buyerConfig.publicOrigin],
    provenance: [{}, [], { text: "ü".repeat(8192) }],
  }).flatMap(([key, values]) => values.map(value => ({ ...listing, [key]: value }))), null]) {
    const s = await clientRun(t);
    s.ports.readVerifiedListing = async () => {
      if (!invalid) throw Object.assign(new Error("unverified"), { code: "listing_read_unverified" });
      return invalid;
    };
    await checkFailure(s, invalid ? "two_process_listing_invalid" : "listing_read_unverified");
    assert.equal(s.starts.length, 0);
  }
});

test("distinct seller and buyer origins remain separate, the buyer snapshot survives a later config rewrite, and invalid buyer origins refuse before effects", async t => {
  const s = await clientRun(t), install = s.afterStep.install;
  s.afterStep.install = result => { s.configure({ publicOrigin: "https://changed.test" }); return install(result); };
  s.ports.readVerifiedListing = async ({ publicOrigin }) => { assert.equal(publicOrigin, sellerOrigin); return listing; };
  await s.run();
  assert.deepEqual(s.inputs(), [{ sellerOrigin, buyerPublicOrigin: buyerConfig.publicOrigin, listing, pinnedIdentity: s.identities.node.chainIdentity }]);
  for (const publicOrigin of [undefined, 1, "bad", "http://buyer.test", "https://buyer.test/", "https://buyer.test/x", "https://user@buyer.test"]) {
    const invalid = await clientRun(t, "ok", { publicOrigin });
    await assert.rejects(invalid.run(), { code: "client_config_invalid" });
    assert.deepEqual([invalid.events, invalid.calls], [[], []]);
  }
});

async function sellerRun(t, scenario, checkout = false) {
  const s = await clientRun(t, scenario === "client-crash" ? "crash" : "ok", {}, checkout);
  const { ports, context, options } = s, directory = options["seller-data-dir"];
  await mkdir(directory);
  writeFileSync(join(directory, "scenario"), scenario);
  const listener = join(directory, "listener"), probes = [];
  delete ports.startSeller;
  delete ports.fetchReady;
  let elapsed = 0, cwd;
  context.now = () => elapsed;
  ports.sleep = async ms => {
    if (ms === 10000) return new Promise(() => {});
    assert.equal(ms, 1000);
    elapsed += 900000;
  };
  const install = s.afterStep.install;
  s.afterStep.install = async installed => {
    cwd = installed.consumers["with-native"];
    const bin = join(cwd, "node_modules/@kynesyslabs/dacs-seller/bin/dacs-seller.mjs");
    await mkdir(dirname(bin), { recursive: true });
    if (scenario !== "missing") await copyFile(fixturePath("seller-stub-bin"), bin);
    return install(installed);
  };
  ports.fetchImpl = async (url, settings) => {
    if (scenario === "exit-early") return new Promise(() => {});
    while (!existsSync(listener) && !settings.signal.aborted) await new Promise(resolve => setImmediate(resolve));
    const { port } = readJson(listener);
    probes.push([String(url), settings.method ?? "GET", settings.redirect, s.starts.length]);
    return fetch("http://127.0.0.1:" + port + new URL(url).pathname, settings);
  };
  function checkSeller() {
    const info = readJson(listener);
    assert.deepEqual(info.args, ["start", "--data-dir", directory]);
    assert.equal(info.cwd, cwd);
    assert.equal(info.options, undefined);
    assert.ok(probes.length);
    for (const probe of probes) assert.deepEqual(probe, [sellerOrigin + "/ready", "GET", "error", 0]);
    for (const pid of [info.pid, info.child]) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  }
  return { ...s, directory, listener, probes, checkSeller };
}

test("the default seller launcher starts the installed seller command with its start arguments in its own process group, waits for the ready answer, refuses a seller that exits early, never becomes ready, is missing, or has an origin that is not a plain https origin, and ends the whole group on success and on every refusal", async t => {
  for (const scenario of ["ready", "exit-early", "not-ready", "bad-body", "bad-status", "duplicate", "extra",
    "http://seller.test", "https://seller.test/x", "missing", "client-crash", "no-reader", "with-reader"]) {
    const s = await sellerRun(t, scenario);
    if (scenario.endsWith("-reader")) {
      delete s.ports.readBoundSellerConfig;
      const path = join(s.ports.sourceRoot, "packages/dacs-seller/src/cli/config.mjs");
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, scenario === "no-reader" ? "" : 'export const readBoundSellerConfig = () => ({ publicOrigin: "https://seller.test" });');
    }
    const invalid = scenario.startsWith("http");
    if (invalid) s.ports.readBoundSellerConfig = () => ({ publicOrigin: scenario });
    if (["ready", "with-reader"].includes(scenario)) {
      await s.run();
      assert.equal(s.read(runKind).status, "passed");
      s.checkSeller();
    } else if (scenario === "client-crash") {
      await checkFailure(s, "two_process_client_failed");
      s.checkSeller();
    } else {
      const unavailable = ["missing", "no-reader"].includes(scenario);
      const code = invalid ? "two_process_seller_origin_invalid" : unavailable ? "two_process_seller_unavailable" :
        scenario === "exit-early" ? "two_process_seller_exited" : "two_process_timeout";
      const failed = await checkFailure(s, code);
      assert.equal(s.starts.length, 0);
      if (unavailable) assert.ok(!existsSync(s.listener));
      else if (scenario === "exit-early") {
        assert.match(failed.cause, /: 1$/);
        assert.throws(() => process.kill(Number(readFileSync(join(s.directory, "early"))), 0), { code: "ESRCH" });
      } else if (!invalid) { s.checkSeller(); assert.equal(s.probes.length, 2); }
    }
  }
});

test("a seller that exits during a readback which then reads both fees still leaves a passing run and a reaped seller group", async t => {
  const s = await sellerRun(t, "ready");
  s.configure({ scenario: "fee-null", readback: "exit-seller", totals: ["1", "2"], listener: s.listener });
  await s.run();
  assert.equal(s.read(installKind).status, "passed");
  assert.equal(s.read(runKind).status, "passed");
  assert.deepEqual(s.read(runKind).evidence.slice(2), paidEvidence);
  assert.ok(!existsSync(join(s.runDirectory, paidKind + ".json")));
  assert.equal(s.starts.length, 2);
  assert.equal(s.opened.length, 1);
  for (const start of s.starts) {
    assert.deepEqual(start.args, s.starts[0].args);
    assert.deepEqual(start.settings.stdio.slice(3), [s.fd, "pipe"]);
  }
  assert.deepEqual(s.closed, ["channel", s.fd]);
  assert.equal(s.disposed.length, 1);
  assert.ok(!existsSync(s.disposed[0]));
  s.checkSeller();
});

test("the default config import uses the real checkout export and its directory-binding guard", async t => {
  for (const mismatch of [false, true]) {
    const s = await sellerRun(t, "ready", true);
    delete s.ports.readBoundSellerConfig;
    await writeFile(join(s.directory, "seller.json"), JSON.stringify({
      format: "dacs-seller-config/v1", dataDirectory: mismatch ? dirname(s.directory) : s.directory,
      keyPath: join(mismatch ? dirname(s.directory) : s.directory, "seller-key.json"), rpcUrl: "https://rpc.example.invalid/", publicOrigin: sellerOrigin,
      listener: { mode: "proxy", host: "127.0.0.1", port: 8080 }, directoryOrigin: null,
      listing: { listingId: "listing", displayName: "seller", title: "text", description: "description",
        category: "test.text", tags: ["test"], priceDem: "1.00", deadlineSecAfterCommit: 3600 },
      service: { kind: "fixed-text", text: "response" }, sellerApproval: { mode: "policy" },
    }));
    if (mismatch) {
      await checkFailure(s, "seller_config_directory_mismatch");
      assert.ok(!existsSync(s.listener) && !s.starts.length);
    } else {
      await s.run();
      s.checkSeller();
      assert.equal(s.inputs()[0].sellerOrigin, sellerOrigin);
      assert.equal(s.inputs()[0].buyerPublicOrigin, buyerConfig.publicOrigin);
      assert.equal(s.read(runKind).status, "passed");
    }
  }
});

const signature = { method: "sign", address: "buyer", message: "confirm ✓" };
const transfer = { method: "sendTransaction", address: "buyer", purpose: "purchase",
  content: { action: "native DEM transfer", feeCeilingOs: "1" } };
const agreement = { ...transfer, content: { action: "immutable DACS storage anchor CREATE", artifactKind: "Agreement", jobId: "job", feeCeilingOs: ceilingOs } };
const excessive = request => ({ ...request, content: { ...request.content, feeCeilingOs: "18000000001" } });

test("the run opens the host approval channel before the install with its stop check and its own approval source, gives the client child its approval slot, closes the channel once after both process groups have exited, and then retires the source", async t => {
  const s = await clientRun(t);
  s.afterStep.load = async candidate => {
    const [channel] = s.opened;
    assert.deepEqual(Object.keys(channel).sort(), ["answer", "stopped"]);
    assert.equal(channel.stopped(), false);
    assert.equal(await channel.answer(agreement), true);
    const decision = readJson(decisionPath(s, 1));
    assert.deepEqual(decision.request, agreement);
    assert.equal(decision.requestSha256, sha256Hex(canonicalize(agreement)));
    return candidate;
  };
  await s.run();
  assert.deepEqual(s.events, ["open", "seller-start", "child-spawn", "child-exit", "seller-exit", "close", "descriptor-close", "dispose"]);
  assert.deepEqual(s.starts[0].settings.stdio, ["ignore", "pipe", "pipe", s.fd, "pipe"]);
  assert.equal(s.opened[0].stopped(), true);
  assert.equal(await s.opened[0].answer(transfer), false);
  assert.ok(!existsSync(decisionPath(s, 2)));
  const invalid = await clientRun(t);
  invalid.options["approval-source"] = "other";
  await assert.rejects(invalid.run(), { code: "two_process_option_invalid" });
  assert.deepEqual(invalid.events, []);
});

async function withoutAnswer(t, setup) {
  const root = join(workDirectory(t), "scripts"), scripts = join(REPOSITORY, "scripts");
  await mkdir(root);
  await symlink(join(REPOSITORY, "packages"), join(dirname(root), "packages"));
  await symlink(join(REPOSITORY, "node_modules"), join(root, "node_modules"));
  for (const file of await readdir(scripts)) {
    if (file === "qualification-two-process.mjs") {
      const text = await readFile(join(scripts, file), "utf8");
      await writeFile(join(root, file), text.replace(/,\s*answer:\s*source\.answer/, ""));
    } else if (file === "run-qualification.mjs") await copyFile(join(scripts, file), join(root, file));
    else await symlink(join(scripts, file), join(root, file));
  }
  const { main: dispatch } = await import(join(root, "run-qualification.mjs"));
  const argv = Object.entries(setup.options).flatMap(([key, values]) => [values].flat().flatMap(value => ["--" + key, value]));
  const stderr = capture();
  const code = await dispatch(["two-process", ...argv], { ...setup.context, stdout: capture(), stderr });
  return { code, stderr: stderr.chunks.join("") };
}

async function approvalRun(t, requests, reasons, { manual, concurrent, omit, failLog, scenario = "approval-bounded" } = {}) {
  const path = join(workDirectory(t), "requests");
  await writeFile(path, JSON.stringify(requests));
  const s = await clientRun(t, scenario, { requests: path, concurrent });
  delete s.ports.openHostApprovalChannel;
  const install = s.afterStep.install;
  s.afterStep.install = async installed => {
    await symlink(join(REPOSITORY, "node_modules"), join(installed.consumers["without-native"], "node_modules"));
    return install(installed);
  };
  const prompts = [];
  if (manual) {
    s.options["approval-source"] = "manual";
    s.ports.readOperatorLine = async () => manual.shift();
  }
  s.context.fs = { ...nodeEvidenceFs, async link(from, to) {
    if (to.includes("/approvals/")) {
      if (failLog) throw new Error("log unavailable");
      if (to.endsWith("decision-1.json")) {
        await new Promise(resolve => setImmediate(resolve));
        assert.ok(!existsSync(s.trace + ".permits"));
      }
    }
    return nodeEvidenceFs.link(from, to);
  } };
  const { code, stderr } = await (omit ? withoutAnswer(t, s) : s.dispatch());
  for (const line of stderr.trim().split("\n").filter(Boolean)) {
    const message = JSON.parse(line);
    if (message.event === "approval-request") prompts.push(message);
    else assert.equal(message.code, "two_process_client_failed", stderr);
  }
  const { counts, outcomes, bytes } = readJson(s.trace + ".answers");
  const expected = requests.map((r, i) => i >= reasons.length || reasons[i] ? "refuse" : "accept");
  let permits = 0, previews = 0;
  for (const [i, request] of requests.entries()) {
    const sign = "message" in request || request.method === "sign", accepted = expected[i] === "accept";
    if (!sign) previews++;
    assert.equal(outcomes[i], sign ? accepted : accepted ? ++permits : "paid_send_declined");
    if (i >= reasons.length) { assert.ok(!existsSync(decisionPath(s, i + 1))); continue; }
    const decision = readJson(decisionPath(s, i + 1));
    const kind = reasons[i] === "kind_not_allowed" ? null : sign ? "sign" : request.content.jobId ? "agreement-create" : "payment";
    assert.equal(canonicalize(request), bytes[i]);
    assert.deepEqual(decision, { seq: i + 1, at: 0, mode: manual ? "manual" : "policy", decision: expected[i],
      kind, reason: reasons[i], request, requestSha256: sha256Hex(bytes[i]) });
    if (manual && [null, "operator_declined"].includes(reasons[i])) assert.deepEqual(prompts.shift(),
      { event: "approval-request", seq: i + 1, kind, request, requestSha256: sha256Hex(bytes[i]) });
  }
  assert.deepEqual(prompts, []);
  assert.deepEqual(counts, { previews, permits, sends: 0 });
  if (reasons.length) assert.equal(readdirSync(dirname(decisionPath(s, 1))).length, reasons.length);
  else if (!failLog) assert.ok(!existsSync(join(s.options.evidence, "approvals")));
  const passed = permits === 2 && !expected.includes("refuse");
  assert.equal(code, passed ? 0 : 1, stderr);
  assert.equal(s.read(installKind).status, "passed");
  assert.equal(s.read(runKind).status, passed ? "passed" : "failed");
  assert.deepEqual(s.events, ["seller-start", "child-spawn", "child-exit", "seller-exit", "descriptor-close", "dispose"]);
  assert.deepEqual(s.closed, [s.fd]);
  assert.ok(!existsSync(s.disposed[0]));
}

test("through the real host channel and the run's own approval source, an over-ceiling or not-allowed paid-send request is refused and logged, the child receives a refused answer, and the entry records a failed run after imports with no authorization or send; with the source left out the channel still refuses", async t => {
  const scenario = "approval-default";
  await approvalRun(t, [excessive(agreement)], ["over_ceiling"], { scenario });
  await approvalRun(t, [{ ...agreement, content: { ...agreement.content, artifactKind: "Deliverable" } }], ["kind_not_allowed"], { scenario });
  await approvalRun(t, [agreement], [], { scenario, omit: true });
});

const approvalModule = () => import("../../scripts/qualification-approval-source.mjs");
async function sourceFixture() {
  const { createRunApprovalSource } = await approvalModule();
  const model = createEvidenceFsModel(), results = [], publisher = createEvidencePublisher(model.fs, "sample");
  model.seedDirectory(dirname(EVIDENCE));
  const create = overrides => createRunApprovalSource({ mode: "policy", ceilingOs, publisher, runId: "sample",
    evidenceDirectory: EVIDENCE, canonicalize, sha256Hex, now: () => 0, readOperatorLine: async () => null, prompt() {}, ...overrides });
  const publish = publisher.publishExclusive;
  const observed = { ...publisher, async publishExclusive(...args) {
    const result = await publish(...args);
    results.push(result.outcome);
    return result;
  } };
  return { create, model, publisher: observed, results };
}

test("through the real dispatcher, channel and approval source, the purchase's signature requests through the host inputs are approved within their count and wallet, one bounded Agreement request and one bounded payment request each reach the source once and each yield one permit, a second purchase, an over-ceiling request, another wallet, a malformed or excess signature request and a declined manual confirmation yield none, every decision is logged with its exact request bytes and hash, and removing the source wiring fails the paying case", async t => {
  const signs = Array.from({ length: 5 }, (_, i) => ({ ...signature, message: "message " + i }));
  const purchase = [...signs, agreement, transfer], accepted = purchase.map(() => null);
  await approvalRun(t, purchase, accepted);
  await approvalRun(t, [...purchase, transfer, agreement], [...accepted, "purchase_spent", "purchase_spent"]);
  await approvalRun(t, [excessive(transfer)], ["over_ceiling"]);
  await approvalRun(t, [agreement, { ...transfer, address: "different" }], [null, "wallet_differs"]);
  await approvalRun(t, [transfer, { ...transfer, purpose: "second" }], [null, "purchase_spent"], { concurrent: true });
  const hash = request => sha256Hex(canonicalize(request)), off = value => (value[0] === "0" ? "1" : "0") + value.slice(1);
  for (const wrong of [off(hash(transfer)), "", null]) {
    await approvalRun(t, [agreement, transfer, excessive(transfer)], [null, "operator_declined", "over_ceiling"],
      { manual: [" " + hash(agreement) + " ", wrong] });
  }
  await approvalRun(t, signs.slice(0, 2), [null, "operator_declined"], { manual: [hash(signs[0]), off(hash(signs[1]))] });
  await approvalRun(t, purchase, [], { omit: true });
  await approvalRun(t, purchase, [], { failLog: true });
  const malformed = [{ ...signature, purpose: "extra" }, { ...signature, message: 3 }, { ...signature, message: "" },
    { ...agreement, method: "sign" }, { ...signature, method: "sendTransaction" }];
  await approvalRun(t, [signature, { ...signature, address: "other" }, ...malformed, ...signs, ...signs],
    [null, "wallet_differs", ...malformed.map(() => "kind_not_allowed"), ...Array(9).fill(null), "sign_limit_reached"]);
  await approvalRun(t, Array(25).fill(malformed[0]), Array(24).fill("kind_not_allowed"));
  const { create, model, publisher, results } = await sourceFixture();
  assert.equal(await create({ publisher }).answer(signature), true);
  const bytes = model.read(join(EVIDENCE, "approvals/sample/decision-1.json"));
  assert.equal(bytes.length, Buffer.byteLength(canonicalize(JSON.parse(bytes))));
  assert.equal(await create({ publisher }).answer(signature), false);
  assert.deepEqual(results, ["created", "identical"]);
});

test("an interrupted manual approval refuses pending and queued requests without granting a retry", async () => {
  const { create, model } = await sourceFixture(), started = deferred();
  const source = create({ mode: "manual", readOperatorLine({ signal }) {
    started.resolve();
    return new Promise(resolve => signal.addEventListener("abort", () => resolve(null)));
  } });
  const pending = source.answer(agreement), queued = source.answer(transfer);
  await started.promise;
  await source.dispose();
  await source.dispose();
  assert.deepEqual(await Promise.all([pending, queued, source.answer(transfer)]), [false, false, false]);
  assert.equal(JSON.parse(model.read(join(EVIDENCE, "approvals/sample/decision-1.json"))).reason, "source_disposed");
});

test("a failed approval log never grants a later request or recycles a spent kind", async () => {
  const { create, publisher, results } = await sourceFixture();
  const source = create({ publisher: { ...publisher, publishExclusive(...args) {
    if (results.length) throw new Error("write interrupted");
    return publisher.publishExclusive(...args);
  } } });
  assert.equal(await source.answer(agreement), true);
  assert.equal(await source.answer(transfer), false);
  assert.equal(await source.answer(agreement), false);
  assert.deepEqual(results, ["created"]);
});

test("a run record publication failure leaves the install evidence and no passing run", async t => {
  const s = await clientRun(t);
  s.context.fs = { ...nodeEvidenceFs, link(from, to) {
    if (to.endsWith("/two-process-run.json")) throw new Error("publication interrupted");
    return nodeEvidenceFs.link(from, to);
  } };
  await assert.rejects(s.run());
  assert.equal(s.read(installKind).status, "passed");
  assert.ok(!existsSync(join(s.runDirectory, runKind + ".json")));
  assert.deepEqual(s.events.slice(-4), ["seller-exit", "close", "descriptor-close", "dispose"]);
});

const pluginModule = () => import("../../scripts/qualification-plugin.mjs");
const pluginTreeModule = () => import("../../scripts/qualification-plugin-tree.mjs");
const pluginArgs = options => ["plugin", "--receipts", join(dirname(options.provenance), "receipts"), ...Object.entries(options).flatMap(([key, values]) =>
  [values].flat().flatMap(value => ["--" + key, value]))];
const writeJson = (dir, name, value) => writeFile(join(dir, name), JSON.stringify(value));
const writeManifest = (dir, value) => writeJson(dir, "package.json", value);
const writeLock = (dir, value) => writeJson(dir, "package-lock.json", value);
const graphMismatch = { code: "plugin_graph_mismatch" };
const sourceMismatch = (reason, detail) => ({ code: "plugin_tree_source_mismatch", reason, detail });
const manifestMismatch = detail => sourceMismatch("manifest-differs", detail);
const sdkName = "@kynesyslabs/dacs", demoName = "@kynesyslabs/demosdk";
const sdkLocation = "node_modules/" + sdkName;

function evidenceSnapshot(directory) {
  return readdirSync(directory, { recursive: true }).sort().map(name => {
    const path = join(directory, name);
    return [name, lstatSync(path).isFile() ? readFileSync(path) : null];
  });
}

function expectedGit(fixture) {
  const { checkout, revision, folder, oid } = fixture;
  return [["rev-parse", "HEAD"], ["ls-tree", "-r", "-z", revision, "--", folder], ["cat-file", "blob", oid]]
    .map(args => ["git", ["-C", checkout, ...args]]);
}

function pluginAttempt(fixture, overrides = {}) {
  const { calls, runCommand } = createRunCommandRecorder(fixture.results);
  const { ports, events } = fixture.portsFor(overrides.ports);
  const stdout = capture(), stderr = capture();
  const context = { stdout, stderr, fs: nodeEvidenceFs, env: nodeEnv, now: fixture.now, runCommand, nodePorts: ports, ...overrides.context };
  const options = { ...fixture.options, ...overrides.options };
  const before = evidenceSnapshot(fixture.evidence);
  function check(reads) {
    assert.deepEqual(calls.map(({ command, args }) => [command, args]), expectedGit(fixture).slice(0, reads));
    assert.deepEqual(evidenceSnapshot(fixture.evidence), before);
    assert.deepEqual(stderr.chunks, []);
    assert.deepEqual(stdout.chunks, []);
  }
  return { calls, events, context, options, check };
}

async function passPlugin(fixture, overrides) {
  const { preflightPlugin } = await pluginModule();
  const attempt = pluginAttempt(fixture, overrides);
  const checked = await preflightPlugin(attempt.options, attempt.context);
  assert.equal(checked.graphIdentity, fixture.graphIdentity);
  attempt.check(3);
  assert.equal(callsOf(attempt.events, "readQualificationObservation").length, 1);
  return attempt;
}

async function pluginControl(t, plugin = "http-mcp", settings) {
  const fixture = await pluginFixture(workDirectory(t), plugin, settings);
  await passPlugin(fixture);
  return fixture;
}

async function refusePlugin(fixture, expected, reads = 2, overrides) {
  const { pluginCommand } = await pluginModule();
  const attempt = pluginAttempt(fixture, overrides);
  let refusal;
  await assert.rejects(pluginCommand.run(attempt.options, attempt.context), error => {
    refusal = error;
    assert.equal(error.code, expected.code, error.message);
    const source = expected.code === "plugin_tree_source_mismatch";
    if (expected.reason) assert.equal(source ? error.detail.reason : error.reason, expected.reason, error.message);
    if (expected.detail) assert.equal(source ? error.detail.detail : error.detail, expected.detail);
    return true;
  });
  attempt.check(reads);
  if (!expected.code.startsWith("node_")) assert.deepEqual(attempt.events, []);
  else assert.equal(callsOf(attempt.events, "close").length, 1);
  return refusal;
}

test("a freshly built candidate tree whose lock changes one shared dependency, with the adapter revision and the five archives unchanged, refuses before the regression starts, and no passing record is written", async t => {
  const fixture = await pluginControl(t);
  for (const change of [{ version: "2.0.0" }, { integrity: "changed" }]) {
    const lock = structuredClone(fixture.lock);
    Object.assign(lock.packages["node_modules/shared"], change);
    await writeLock(fixture.tree, lock);
    const error = await refusePlugin(fixture, graphMismatch, 3);
    assert.deepEqual(error.detail, { expected: fixture.graphIdentity, observed: dependencyGraphIdentity(lock, fixture.archives) });
    assert.notEqual(error.detail.expected, error.detail.observed);
  }
  fixture.lock.packages[sdkLocation].resolved = "another/archive.tgz";
  await writeLock(fixture.tree, fixture.lock);
  await passPlugin(fixture);
});

test("plugin wrapper refuses overlapping, drifted, extra or missing candidate source before build", async t => {
  const fixture = await pluginControl(t);
  const { checkout, root, tree, folder, suite, file, manifest, lock } = fixture;
  const alias = join(root, "alias");
  await symlink(join(checkout, folder), alias);
  for (const options of [{ tree: checkout }, { tree: join(checkout, folder) }, { tree: root }, { tree: alias },
    { checkout: join(root, "absent") }, { checkout: join(tree, file) }, { tree: join(root, "absent") }, { tree: join(tree, file) }]) {
    await refusePlugin(fixture, { code: "plugin_tree_not_isolated" }, 0, { options });
  }
  const path = join(tree, file), suitePath = join(tree, "qualification-suite.json");
  const cause = new Error("cannot open source");
  const fs = { ...nodeEvidenceFs, open(name, flags) {
    if (name === path) throw cause;
    return nodeEvidenceFs.open(name, flags);
  } };
  const unreadable = await refusePlugin(fixture, sourceMismatch("blob-differs"), 2, { context: { fs } });
  assert.equal(unreadable.cause.cause, cause);
  for (const extra of ["extra", "nested/node_modules/extra"]) {
    await mkdir(dirname(join(tree, extra)), { recursive: true });
    await writeFile(join(tree, extra), "");
    await refusePlugin(fixture, sourceMismatch("untracked"));
    await rm(join(tree, extra));
  }
  await writeFile(path, "changed");
  await refusePlugin(fixture, sourceMismatch("blob-differs"));
  await rm(path);
  await refusePlugin(fixture, sourceMismatch("suite-file-missing"));
  await copyFile(join(checkout, folder, file), path);
  await rm(suitePath);
  await refusePlugin(fixture, sourceMismatch("suite-file-missing"), 1);
  await writeJson(tree, "qualification-suite.json", { ...suite, kind: "plugin-regression:stdio" });
  const wrongKind = await refusePlugin(fixture, { code: "suite_invalid", detail: "kind-mismatch" }, 1);
  assert.equal(wrongKind.reason, undefined);
  await writeJson(tree, "qualification-suite.json", { ...suite, filter: "changed" });
  await refusePlugin(fixture, { code: "suite_invalid" }, 1);
  await copyFile(join(checkout, folder, "qualification-suite.json"), suitePath);
  await writeManifest(tree, { ...manifest, scripts: { build: "changed" } });
  await refusePlugin(fixture, manifestMismatch("manifest-member"), 3);
  await writeManifest(tree, manifest);
  for (const invalid of [{}, [], { packages: [] }, { packages: { broken: null } }]) {
    await writeLock(tree, invalid);
    await refusePlugin(fixture, graphMismatch, 1);
  }
  lock.packages["node_modules/shared"].name = "@scope/";
  await writeLock(tree, lock);
  assert.equal((await refusePlugin(fixture, graphMismatch, 3)).cause.code, "graph_entry_name_unknown");
  delete lock.packages["node_modules/shared"].name;
  lock.packages["node_modules/shared"].version = "1.1.0";
  await writeLock(tree, lock);
  await refusePlugin(fixture, graphMismatch, 3);
});

test("plugin wrapper admits an SDK dependency set equal to the reviewed manifest and refuses an extra, a missing, an empty set or an alias of one of the five packages", async t => {
  const fixture = await pluginControl(t);
  const { tree, manifest, lock } = fixture;
  const { [sdkName]: spec, ...withoutSdk } = manifest.dependencies;
  const modify = async (dependencies, detail, extra) => {
    await writeManifest(tree, { ...manifest, dependencies, ...extra });
    await refusePlugin(fixture, manifestMismatch(detail), 3);
  };
  await modify({ ...manifest.dependencies, "@kynesyslabs/dacs-node": spec }, "sdk-set");
  await modify(withoutSdk, "sdk-set");
  await modify({ ...withoutSdk, renamed: spec }, "sdk-set");
  await modify(withoutSdk, "sdk-set", { devDependencies: { [sdkName]: spec } });
  await modify({ shared: "1.0.0" }, "sdk-set");
  const empty = await pluginFixture(workDirectory(t), "http-mcp", { dependencies: { shared: "1.0.0" } });
  await refusePlugin(empty, manifestMismatch("sdk-set"), 3);
  await modify({ ...manifest.dependencies, [demoName]: "1.0.0" }, "manifest-member");
  await writeManifest(tree, { ...manifest, dependencies: { ...manifest.dependencies, [sdkName]: "^1.0.0" } });
  await passPlugin(fixture);
  await writeManifest(tree, manifest);
  for (const change of [{ version: "unexpected" }, { integrity: "different" }, { name: "shared" }]) {
    const changed = structuredClone(lock);
    Object.assign(changed.packages[sdkLocation], change);
    await writeLock(tree, changed);
    await refusePlugin(fixture, manifestMismatch("sdk-set"), 3);
  }
  lock.packages["node_modules/shared"].name = sdkName;
  await writeLock(tree, lock);
  await refusePlugin(fixture, manifestMismatch("sdk-alias"), 3);
  const stdio = await pluginControl(t, "stdio");
  for (const version of ["2.0.0", undefined]) {
    stdio.manifest.dependencies[demoName] = version;
    await writeManifest(stdio.tree, stdio.manifest);
    await refusePlugin(stdio, manifestMismatch("manifest-member"), 3);
  }
});

test("plugin wrapper refuses a checkout HEAD other than the frozen adapter revision before build or regression", async t => {
  const fixture = await pluginControl(t);
  for (const stdout of ["a".repeat(40) + "\n", fixture.revision, fixture.revision + "\n\n"]) {
    fixture.results[0].stdout = stdout;
    const error = await refusePlugin(fixture, { code: "plugin_revision_mismatch" }, 1);
    assert.equal(error.detail.expected, fixture.revision);
    assert.equal(error.detail.observed, stdout.replace(/\n$/, ""));
  }
});

test("plugin wrapper refuses a qualified-node identity different from the frozen record before build or regression", async t => {
  const fixture = await pluginControl(t);
  fixture.observation.commit = "a".repeat(40);
  await refusePlugin(fixture, { code: "node_observation_mismatch" }, 3);
});

test("plugin wrapper refuses a qualified-node read timeout before build or regression", async t => {
  const fixture = await pluginControl(t);
  const { NODE_READ_DEADLINE_MS } = await nodeModule();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const started = deferred(), pending = deferred();
  const ports = { readQualificationObservation() { started.resolve(); return pending.promise; } };
  const result = refusePlugin(fixture, { code: "node_read_timeout" }, 3, { ports });
  await Promise.race([result, started.promise]);
  t.mock.timers.tick(NODE_READ_DEADLINE_MS);
  await result;
});

test("plugin wrapper refuses malformed or ambiguous Git listing paths before reading a candidate tree", async t => {
  const fixture = await pluginControl(t);
  await writeFile(join(fixture.tree, "extra"), "");
  for (const bad of [Buffer.from([0xff]).toString(), "\uFFFD"]) {
    fixture.results[1].stdout = fixture.listing + `100644 blob ${fixture.oid}\t${fixture.folder}/${bad}\0`;
    await refusePlugin(fixture, sourceMismatch("listing-failed"));
  }
});

test("plugin command refuses inherited hooks before evidence reads or execution", async t => {
  const fixture = await pluginControl(t);
  for (const [options, code] of [[{ env: { ...nodeEnv, NODE_OPTIONS: "--require=hook" } }, "production_mode_node_options"],
    [{ execArgv: ["--import=hook"] }, "production_mode_hook"]]) {
    const model = createEvidenceFsModel();
    const before = evidenceSnapshot(fixture.evidence);
    const result = await runCommand(pluginArgs(fixture.options), { fs: model.fs, env: nodeEnv, ...options });
    assert.equal(refusalOf(result).code, code);
    assert.deepEqual(model.operations, []);
    assert.deepEqual(evidenceSnapshot(fixture.evidence), before);
  }
});

async function pluginUsage(fixture, argv, options) {
  const model = createEvidenceFsModel();
  const before = evidenceSnapshot(fixture.evidence);
  const result = await runCommand(argv, { fs: model.fs, env: nodeEnv });
  assertUsageRefusal(result, "plugin", argv.join(" "));
  const [message, usage, end] = result.stderr.split("\n");
  assert.match(message, /^[^{].+/);
  assert.equal(usage, "usage: " + QUALIFICATION_COMMANDS.plugin.usage);
  assert.equal(end, "");
  if (options) await refusePlugin(fixture, { code: "qualification_usage" }, 0, { options, context: { fs: model.fs } });
  assert.deepEqual(model.operations, []);
  assert.deepEqual(evidenceSnapshot(fixture.evidence), before);
}

test("plugin command refuses a run id outside the publisher's rule with a usage error before reading anything", async t => {
  const fixture = await pluginControl(t);
  for (const id of ["", ".", "..", "a".repeat(65), "a/b", "a b", "é"]) {
    const options = { ...fixture.options, "run-id": id };
    await pluginUsage(fixture, pluginArgs(options), options);
  }
  for (const id of ["a".repeat(64), "a.b-c_d"]) await passPlugin(fixture, { options: { "run-id": id } });
});

test("plugin command refuses an unknown plugin name and a malformed adapter revision option with a usage error before reading anything", async t => {
  const fixture = await pluginControl(t);
  const [http, stdio] = fixture.options["plugin-revision"];
  for (const change of [{ plugin: "unknown" }, ...["http-mcp", "=value", "http-mcp=", stdio].map(value => ({ "plugin-revision": [value, stdio] }))]) {
    const options = { ...fixture.options, ...change };
    await pluginUsage(fixture, pluginArgs(options), options);
  }
  const invalid = { ...fixture.options, "plugin-revision": [http + "=extra", stdio] };
  await refusePlugin(fixture, { code: "plugin_revision_invalid" }, 0, { options: invalid });
});

test("the plugin preflight on a good tree makes only its three revision reads and writes nothing", async t => {
  const { preflightPlugin } = await pluginModule();
  for (const plugin of PLUGIN_NAMES) {
    const fixture = await pluginControl(t, plugin);
    const { options, context, events, check } = pluginAttempt(fixture);
    const checked = await preflightPlugin(options, context);
    check(3);
    assert.deepEqual(Object.keys(checked).sort(), ["checkout", "git", "graphIdentity", "identities", "node", "plugin", "roots", "suite", "suiteBytes", "tree"]);
    assert.equal(checked.plugin, plugin);
    assert.equal(checked.tree, fixture.tree);
    assert.equal(checked.checkout, fixture.checkout);
    assert.equal(typeof checked.git, "function");
    assert.deepEqual(checked.suite, fixture.suite);
    assert.deepEqual(checked.suiteBytes, readFileSync(join(fixture.tree, "qualification-suite.json")));
    assert.equal(canonicalize(checked.roots), canonicalize({ manifest: fixture.manifest, lock: fixture.lock }));
    assert.equal(checked.graphIdentity, fixture.graphIdentity);
    assert.equal(checked.node.nodeRecordSha256, fixture.observation.evidence.digest);
    assert.equal(checked.node.rawRecordSha256, checked.identities.nodeRecord.sha256);
    assert.deepEqual(callsOf(events, "openDoctorNode").map(event => event.args), [[{
      rpcUrl: nodeEnv.DACS_RELEASE_NODE_RPC_URL, sellerClaim: nodeEnv.DACS_RELEASE_SELLER_CLAIM,
    }]]);
    assert.equal(callsOf(events, "readQualificationObservation")[0].args[0].clock.now(), fixture.now());
    assert.equal(callsOf(events, "close").length, 1);
  }
});

test("the plugin preflight with the default command runner and real Git accepts a generated repository and starts nothing else", async t => {
  const fixture = await pluginFixture(workDirectory(t), "stdio", { real: true });
  const { preflightPlugin } = await pluginModule();
  const before = evidenceSnapshot(fixture.tree);
  const { options, context, events, check } = pluginAttempt(fixture);
  delete context.runCommand;
  assert.equal((await preflightPlugin(options, context)).tree, fixture.tree);
  assert.deepEqual(evidenceSnapshot(fixture.tree), before);
  check(0);
  assert.equal(callsOf(events, "readQualificationObservation").length, 1);
});

test("plugin wrapper runs Git with a fixed credential-free environment, a bounded output and a named deadline", async t => {
  const fixture = await pluginControl(t);
  const { createGit, PLUGIN_GIT_TIMEOUT_SECONDS, PLUGIN_GIT_OUTPUT_MAX_BYTES } = await pluginModule();
  const { checkout, root } = fixture;
  await symlink(root, join(root, "parent"));
  const env = { ...nodeEnv, NPM_TOKEN: "sample", GIT_DIR: "elsewhere", GIT_WORK_TREE: "elsewhere",
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.bare", GIT_CONFIG_VALUE_0: "true" };
  const { calls } = await passPlugin(fixture, { options: { checkout: join(root, "parent", "adapter") }, context: { env } });
  assert.equal(PLUGIN_GIT_TIMEOUT_SECONDS, 60);
  assert.equal(PLUGIN_GIT_OUTPUT_MAX_BYTES, 8 * MEBIBYTE);
  const direct = createRunCommandRecorder(fixture.results);
  await createGit({ checkout, env, runCommand: direct.runCommand })(["rev-parse", "HEAD"], { maxBytes: PLUGIN_GIT_OUTPUT_MAX_BYTES });
  assert.deepEqual(direct.calls, [calls[0]]);
  calls.forEach(({ options }, index) => {
    assert.equal(options.cwd, checkout);
    assert.equal(options.seconds, PLUGIN_GIT_TIMEOUT_SECONDS);
    assert.equal(options.maxOutputBytes, index === 2 ? PLUGIN_PACKAGE_MAX_BYTES + 1 : PLUGIN_GIT_OUTPUT_MAX_BYTES);
    assert.deepEqual(options.env, { ...nodeEnv, NO_COLOR: "1", NODE_PATH: "", npm_config_userconfig: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_REPLACE_OBJECTS: "1" });
  });
});

test("plugin wrapper reports a failed, timed out or oversized Git read with its real cause and starts nothing else", async t => {
  const fixture = await pluginControl(t);
  const cause = new Error("spawn failed"), oversized = Object.assign(new Error("too much output"), { code: "output_oversized" });
  for (const [index, original] of fixture.results.entries()) {
    for (const [result, detail] of [[{ exitCode: 128 }, "exit-128"], [{ timedOut: true }, "timeout"],
      [{ cause }, "spawn"], [{ cause: oversized }, "output-oversized"]]) {
      fixture.results[index] = result;
      const error = await refusePlugin(fixture, { code: "plugin_git_failed", detail }, index + 1);
      assert.equal(error.cause, result.cause);
    }
    fixture.results[index] = original;
  }
  const rejected = async () => { throw cause; };
  const error = await refusePlugin(fixture, { code: "plugin_git_failed", detail: "spawn" }, 0, { context: { runCommand: rejected } });
  assert.equal(error.cause, cause);
});

test("plugin wrapper refuses symlinks, gitlinks, nested trees and unsafe paths in the Git listing and the tree", async t => {
  const fixture = await pluginControl(t);
  const { listing, folder, oid, tree, file, results } = fixture;
  for (const kind of ["120000 blob", "160000 commit", "040000 tree", "100644 tree"]) {
    results[1].stdout = listing + `${kind} ${oid}\t${folder}/other\0`;
    await refusePlugin(fixture, sourceMismatch("not-regular"));
  }
  for (const path of ["elsewhere/file", folder + "/../escape", folder + "/bad\\file", folder + "/./file", folder + "//file", folder + "/" + file]) {
    results[1].stdout = listing + `100644 blob ${oid}\t${path}\0`;
    await refusePlugin(fixture, sourceMismatch("listing-failed"));
  }
  for (const malformed of ["", listing.slice(0, -1), listing + "\0", listing + "bad row\0"]) {
    results[1].stdout = malformed;
    await refusePlugin(fixture, sourceMismatch("listing-failed"));
  }
  results[1].stdout = listing;
  await rm(join(tree, "node_modules"), { recursive: true });
  for (const [name, target] of [["link", join(tree, file)], ["folder", tree], ["node_modules", fixture.checkout]]) {
    await symlink(target, join(tree, name));
    await refusePlugin(fixture, sourceMismatch("not-regular"));
    await rm(join(tree, name));
  }
  const fs = { ...nodeEvidenceFs, lstat: path => path === join(tree, file) ? { isFile: () => false } : nodeEvidenceFs.lstat(path) };
  assert.equal((await refusePlugin(fixture, sourceMismatch("not-regular"), 2, { context: { fs } })).cause.code, "evidence_unsafe");
  const suitePath = join(tree, "qualification-suite.json");
  await rm(suitePath);
  await symlink(join(fixture.checkout, folder, "qualification-suite.json"), suitePath);
  await refusePlugin(fixture, sourceMismatch("not-regular"), 1);
});

test("plugin wrapper refuses a tree, listing or file over its entry and size limits", async t => {
  const limit = sourceMismatch("limit-exceeded");
  const fixture = await pluginControl(t, "http-mcp", { fileBytes: Buffer.alloc(16 * MEBIBYTE), suiteSize: QUALIFICATION_SUITE_MAX_BYTES });
  const { tree, file, listing, folder, oid, results } = fixture;
  const row = index => `100644 blob ${oid}\t${folder}/entry-${index}\0`;
  results[1].stdout = listing + Array.from({ length: 20_000 - listing.split("\0").length + 1 }, (_, index) => row(index)).join("");
  // At the limit the listing is read, and its first entry that the tree lacks is named.
  assert.equal((await refusePlugin(fixture, sourceMismatch("tracked-file-missing"))).message, "tracked-file-missing: entry-0");
  results[1].stdout += row(20_000);
  await refusePlugin(fixture, limit);
  results[1].stdout = listing;
  await truncate(join(tree, file), 0);
  await truncate(join(tree, file), 16 * MEBIBYTE + 1);
  const opened = [];
  const fs = { ...nodeEvidenceFs, open(path, flags) { opened.push(path); return nodeEvidenceFs.open(path, flags); } };
  await refusePlugin(fixture, limit, 2, { context: { fs } });
  assert.ok(!opened.includes(join(tree, file)));
  await truncate(join(tree, file), 16 * MEBIBYTE);
  const manifestPath = join(tree, "package.json"), lockPath = join(tree, "package-lock.json");
  await writeFile(manifestPath, JSON.stringify(fixture.manifest).padEnd(PLUGIN_PACKAGE_MAX_BYTES));
  await passPlugin(fixture);
  await truncate(manifestPath, PLUGIN_PACKAGE_MAX_BYTES + 1);
  assert.equal((await refusePlugin(fixture, limit, 1)).cause.code, "evidence_oversized");
  await writeManifest(tree, fixture.manifest);
  await truncate(lockPath, PLUGIN_LOCK_MAX_BYTES + 1);
  assert.equal((await refusePlugin(fixture, graphMismatch, 1)).cause.code, "evidence_oversized");
  await truncate(lockPath, MEBIBYTE + 1);
  assert.equal((await refusePlugin(fixture, graphMismatch, 1)).cause.code, "BYTE-LIMIT-EXCEEDED");
  await writeLock(tree, fixture.lock);
  for (const excess of [1, 2]) {
    await truncate(join(tree, "qualification-suite.json"), QUALIFICATION_SUITE_MAX_BYTES + excess);
    const error = await refusePlugin(fixture, { code: "suite_invalid", reason: "oversized" }, 1);
    if (excess === 2) assert.equal(error.cause.code, "evidence_oversized");
  }
  const many = await pluginControl(t);
  for (let index = 0; index < 20_001; index++) writeFileSync(join(many.tree, String(index)), "");
  await refusePlugin(many, limit);
});

test("plugin wrapper takes the reviewed manifest from the Git blob and refuses bytes that do not hash to the listed id", async t => {
  const fixture = await pluginControl(t);
  for (const suffix of [" ", "\uFFFD"]) {
    fixture.results[2].stdout = fixture.reviewed + suffix;
    await refusePlugin(fixture, manifestMismatch(), 3);
  }
  fixture.results[1].stdout = fixture.listing.split("\0").filter(row => !row.endsWith("/package.json")).join("\0");
  await refusePlugin(fixture, manifestMismatch());
});

test("plugin wrapper refuses a missing, oversized, malformed or mismatched recorded graph receipt", async t => {
  const fixture = await pluginControl(t);
  const { receipt, tree, manifest, lock } = fixture;
  const refuses = async () => {
    const error = await refusePlugin(fixture, graphMismatch, 3);
    assert.ok(error.cause);
    return error;
  };
  for (const [file, limit] of [["package.json", PLUGIN_PACKAGE_MAX_BYTES], ["package-lock.json", PLUGIN_LOCK_MAX_BYTES]]) {
    const path = join(receipt, file);
    await rm(path);
    await refuses();
    await symlink(join(tree, file), path);
    await refuses();
    await rm(path);
    await writeFile(path, "{");
    await refuses();
    await truncate(path, limit + 1);
    await refuses();
    await copyFile(join(tree, file), path);
  }
  await writeManifest(receipt, { ...manifest, dependencies: {} });
  await refuses();
  await writeManifest(receipt, manifest);
  for (const change of [{ link: true }, { integrity: "different" }]) {
    const broken = structuredClone(lock);
    Object.assign(broken.packages[sdkLocation], change);
    await writeLock(receipt, broken);
    await refuses();
  }
  await writeLock(receipt, lock);
  for (const malformed of ['{"packages":{},"packages":{}}', "\uFEFF{}", Buffer.from([0xff])]) {
    await writeFile(join(tree, "package-lock.json"), malformed);
    assert.ok((await refusePlugin(fixture, graphMismatch, 1)).cause);
  }
  lock.packages[sdkLocation].link = true;
  await writeLock(tree, lock);
  await refusePlugin(fixture, graphMismatch, 1);
});

test("plugin wrapper refuses a declared build output that overlaps installed modules, a root file or tracked source, and a build-output folder that is a link", async t => {
  const fixture = await pluginControl(t, "http-mcp", { buildOutput: ["out"] });
  await mkdir(join(fixture.tree, "out"));
  await writeFile(join(fixture.tree, "out", "generated"), "");
  await passPlugin(fixture);
  fixture.results[1].stdout += `100644 blob ${fixture.oid}\t${fixture.folder}/out/tracked\0`;
  await refusePlugin(fixture, sourceMismatch("build-output-invalid"));
  fixture.results[1].stdout = fixture.listing;
  await rm(join(fixture.tree, "out"), { recursive: true });
  await symlink(fixture.checkout, join(fixture.tree, "out"));
  await refusePlugin(fixture, sourceMismatch("not-regular"));
  for (const output of ["node_modules", "node_modules/inner", "package.json", "package-lock.json", "qualification-suite.json", fixture.file, fixture.file + "/inner"]) {
    const overlap = await pluginFixture(workDirectory(t), "http-mcp", { buildOutput: [output] });
    await refusePlugin(overlap, sourceMismatch("build-output-invalid"));
  }
});

test("the plugin command is registered with the fixed option set and refuses an unknown option as a usage error", async t => {
  const fixture = await pluginControl(t);
  const { pluginCommand, observedPluginCommand } = await pluginModule();
  assert.equal(QUALIFICATION_COMMANDS.plugin, observedPluginCommand);
  assert.equal(observedPluginCommand.usage, pluginCommand.usage + " --receipts <dir>");
  assert.deepEqual(observedPluginCommand.options, { ...pluginCommand.options, required: [...pluginCommand.options.required, "receipts"] });
  assert.equal(pluginCommand.usage, "plugin --evidence <dir> --run-id <id> --plugin <http-mcp|stdio> --checkout <dir> --tree <dir> "
    + "--provenance <file> --node-record <file> --plugin-revision http-mcp=<sha> --plugin-revision stdio=<sha>");
  assert.deepEqual(pluginCommand.options, {
    required: ["evidence", "run-id", "plugin", "checkout", "tree", "provenance", "node-record", "plugin-revision"],
    optional: [], repeatable: ["plugin-revision"],
  });
  const args = pluginArgs(fixture.options);
  for (const argv of [withoutOption(args, "--receipts"), [...args, "--receipts", "duplicate"],
    [...args, "--pass", "yes"], withoutOption(args, "--tree"), [...args, "--name=value"], [...args, "--tree", "duplicate"]]) {
    await pluginUsage(fixture, argv);
  }
});

test("plugin source check reads the tracked files at the revision it is given and refuses a missing or malformed revision", async t => {
  const fixture = await pluginControl(t, "stdio");
  const { preflightPlugin, createGit } = await pluginModule();
  const { assertSourceBound, PLUGIN_FOLDERS } = await pluginTreeModule();
  assert.ok(Object.isFrozen(PLUGIN_FOLDERS));
  assert.deepEqual(PLUGIN_FOLDERS, { "http-mcp": "http-mcp", stdio: "stdio-mcp" });
  fixture.results.push(...fixture.results.slice(1));
  const { options, context, calls } = pluginAttempt(fixture);
  const checked = await preflightPlugin(options, context);
  const input = { git: checked.git, fs: context.fs, tree: checked.tree, plugin: checked.plugin, suite: checked.suite, roots: checked.roots,
    archives: checked.identities.archives, revision: checked.identities.pluginRevisions[checked.plugin] };
  const expected = expectedGit(fixture).slice(1);
  const before = evidenceSnapshot(fixture.evidence);
  await assertSourceBound(input);
  assert.deepEqual(calls.slice(3).map(({ command, args }) => [command, args]), expected);
  const moved = createRunCommandRecorder(fixture.results.slice(1, 3));
  const git = createGit({ checkout: checked.checkout, env: nodeEnv, runCommand: (command, args, settings) =>
    moved.runCommand(command, args, settings).then(result => args.includes("rev-parse") ? { ...result, stdout: "a".repeat(40) + "\n" } : result) });
  await assertSourceBound({ ...input, git });
  assert.deepEqual(moved.calls.map(({ command, args }) => [command, args]), expected);
  const unused = createRunCommandRecorder([]);
  for (const revision of [undefined, "", "HEAD", "a".repeat(39), "A".repeat(40)]) {
    const read = createGit({ checkout: checked.checkout, env: nodeEnv, runCommand: unused.runCommand });
    await assert.rejects(assertSourceBound({ ...input, git: read, revision }), {
      code: "plugin_tree_source_mismatch", detail: { reason: "listing-failed" }, message: /revision is not a 40-hex commit/,
    });
  }
  assert.deepEqual(unused.calls, []);
  assert.deepEqual(evidenceSnapshot(fixture.evidence), before);
});

test("plugin source check fails when a tracked file outside the suite is missing and names it", async t => {
  const fixture = await pluginControl(t, "stdio");
  const { preflightPlugin } = await pluginModule();
  const { assertSourceBound } = await pluginTreeModule();
  const missing = "extra-reviewed.mjs";
  fixture.results[1].stdout += `100644 blob ${fixture.oid}\t${fixture.folder}/${missing}\0`;
  const { options, context } = pluginAttempt(fixture);
  await assert.rejects(preflightPlugin(options, context), {
    code: "plugin_tree_source_mismatch", detail: { reason: "tracked-file-missing" }, message: /extra-reviewed\.mjs/,
  });
  const present = await pluginControl(t, "stdio");
  const lsTree = `${present.results[1].stdout}100644 blob ${present.oid}\t${present.folder}/package-lock.json\0`;
  const manifestBlob = present.results[2].stdout;
  const attempt = pluginAttempt(present);
  const checked = await preflightPlugin(attempt.options, attempt.context);
  await assertSourceBound({
    git: async args => args[0] === "ls-tree" ? lsTree : manifestBlob,
    fs: attempt.context.fs, tree: checked.tree, plugin: checked.plugin, suite: checked.suite, roots: checked.roots,
    archives: checked.identities.archives, revision: checked.identities.pluginRevisions[checked.plugin],
  });
});
