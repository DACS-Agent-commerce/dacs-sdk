import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { canonicalize, sha256Hex } from "@kynesyslabs/dacs/canonical";
import { TP1_APPROVED_IDENTITY_RECORD } from "@kynesyslabs/dacs/wire";
import { nodeEvidenceFs, PLUGIN_NAMES, QualificationEvidenceError } from "../../scripts/produce-qualification-manifest.mjs";
import { dependencyGraphIdentity } from "../../scripts/qualification-manifest.mjs";
import { qualificationGraphIdentities } from "../../scripts/qualification-producer.mjs";
import {
  main, parseQualificationOptions, PLUGIN_LOCK_MAX_BYTES, PLUGIN_PACKAGE_MAX_BYTES, QUALIFICATION_COMMANDS,
} from "../../scripts/run-qualification.mjs";
import { createEvidenceFsModel } from "./fixtures/evidence-fs-model.mjs";
import { frozenSet, lockWith, strictProvenance } from "./fixtures/qualification-fixtures.mjs";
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

test("the manifest command refuses with the producer's own code, prints no digest and writes nothing when the producer stops it", async () => {
  const model = createEvidenceFsModel();
  const set = await frozenSet({ model });
  model.operations.length = 0;
  const revisions = PLUGIN_NAMES.flatMap((plugin) => ["--plugin-revision", `${plugin}=${set.pluginRevisions[plugin]}`]);
  const result = await runCommand(["produce-manifest", "--evidence", set.evidenceDirectory, "--provenance", set.provenancePath, "--receipts", set.receiptsDirectory,
    "--node-record", set.nodeRecordPath, ...revisions], { fs: model.fs });
  assert.equal(refusalOf(result).code, "production_proof_required");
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
