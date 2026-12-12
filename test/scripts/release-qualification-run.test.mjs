import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { canonicalize } from "@kynesyslabs/dacs/canonical";
import { nodeEvidenceFs, PLUGIN_NAMES, QualificationEvidenceError } from "../../scripts/produce-qualification-manifest.mjs";
import { dependencyGraphIdentity } from "../../scripts/qualification-manifest.mjs";
import { qualificationGraphIdentities } from "../../scripts/qualification-producer.mjs";
import {
  main, parseQualificationOptions, PLUGIN_LOCK_MAX_BYTES, PLUGIN_PACKAGE_MAX_BYTES, QUALIFICATION_COMMANDS,
} from "../../scripts/run-qualification.mjs";
import { createEvidenceFsModel } from "./fixtures/evidence-fs-model.mjs";
import { frozenSet, lockWith, strictProvenance } from "./fixtures/qualification-fixtures.mjs";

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
  const code = await main(argv, { stdout, stderr, ...context });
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

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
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
  const code = await withCommand(async (options, context) => { received = { options, context }; return 0; }, () => main([TEST_COMMAND], { marker }));
  assert.equal(code, 0);
  assert.deepEqual(received.options, {});
  assert.equal(received.context.marker, marker);
  assert.equal(received.context.stdout, process.stdout);
  assert.equal(received.context.stderr, process.stderr);
  assert.equal(received.context.fs, nodeEvidenceFs);
  assert.equal(received.context.env, process.env);
  assert.ok(Number.isSafeInteger(received.context.now()));
});

test("recording a plugin graph publishes the exact package and lock bytes, synchronizes each directory, and prints the graph identity only after both files are durable", async () => {
  const model = modelTree();
  model.seedDirectory(WORK);
  model.operations.length = 0;
  const stdout = { write: (text) => { model.operations.push({ operation: "stdout", text }); return true; } };
  const code = await main(graphArgs(), { fs: model.fs, stdout, stderr: capture() });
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
