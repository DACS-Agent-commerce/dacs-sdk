// The release set's SBOMs: each one rooted at and bound to its own archive, normalized, generated twice, bounded, and
// recorded with its consumer's graph. Each case runs the real release-set script on a fixture checkout with real npm;
// a case that needs other npm output puts an npm first on PATH that changes only that answer.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { PINNED_ACCEPTANCE_NPM_VERSION } from "../../scripts/publish-exact-local-registry.mjs";
import { CONSUMER_COMMAND_TIMEOUT_SECONDS } from "../../scripts/release-consumer-commands.mjs";
import { RELEASE_PACKAGE_LABELS } from "../../scripts/release-checks.mjs";
import {
  CORE, FIVE, HOST, PLANNED, RELEASE_SET_TEST_TIMEOUT_MS, assertStagedQualificationModuleLoads, releaseFixture, releaseSet, releaseSetAgainstRegistry, repoRoot,
  tempDirectory,
} from "./fixtures/release-set-harness.mjs";

const { NPM_METADATA_MAX_BYTES } = createRequire(import.meta.url)("../../scripts/bounded-npm-http.cjs");
const SBOM_MAX_WRITTEN_BYTES = 8 * 1024 * 1024;
const SBOM_RAW_MAX_BYTES = 10_000_000;
const SBOM_FIELDS = ["sbom", "sbomSha256", "sbomSubjectSha512", "sbomGraph"];
// Several release-set runs per test, each refused early or run whole.
const MANY_RUNS_TIMEOUT_MS = 4 * RELEASE_SET_TEST_TIMEOUT_MS;
const LOCAL_LOCATION = /file:|^\/|^[A-Za-z]:[\\/]/u;

const sha256Hex = (bytes) => createHash("sha256").update(bytes).digest("hex");
const sha512Hex = (bytes) => createHash("sha512").update(bytes).digest("hex");
const byText = (left, right) => (left < right ? -1 : left > right ? 1 : 0);

/**
 * An npm first on PATH that runs the real one and lets `edit(context, answer, data)` change a successful answer.
 * `context` is `{ command, cwd, label, generation, destination, fs }`: `label` names an SBOM consumer (`sbom-<label>`),
 * `generation` is its parent folder, `destination` the pack destination's folder and `fs` is node:fs, for an edit that
 * changes the consumer's files. `answer` is the parsed JSON stdout
 * of `npm sbom` and `npm pack`, and null for any other command. `edit` returns the JSON to print (an object), the text to
 * print (a string), or undefined to keep the answer. It runs in the npm process, so it is serialized with its source and
 * gets the JSON `data`.
 */
function editingNpm(edit, data = null) {
  const directory = tempDirectory("dacs-npm-editor-");
  writeFileSync(join(directory, "edit.cjs"), `module.exports = ${edit.toString()};\n`);
  writeFileSync(join(directory, "npm"), `#!${process.execPath}
const { spawnSync } = require("node:child_process"), fs = require("node:fs"), { basename, dirname } = require("node:path");
const edit = require(${JSON.stringify(join(directory, "edit.cjs"))}), data = ${JSON.stringify(data)};
const args = process.argv.slice(2), PATH = process.env.PATH.split(":").slice(1).join(":");
const result = spawnSync("npm", args, { encoding: "utf8", env: { ...process.env, PATH }, maxBuffer: 64 * 1024 * 1024 });
process.stderr.write(result.stderr ?? "");
let stdout = result.stdout ?? "";
const folder = basename(process.cwd()), at = args.indexOf("--pack-destination");
const context = { command: args[0], cwd: process.cwd(), label: folder.startsWith("sbom-") ? folder.slice(5) : undefined,
  generation: basename(dirname(process.cwd())), destination: at < 0 ? undefined : basename(args[at + 1]), fs };
if (result.status === 0) {
  const changed = edit(context, ["sbom", "pack"].includes(args[0]) ? JSON.parse(stdout) : null, data);
  if (changed !== undefined) stdout = typeof changed === "string" ? changed : JSON.stringify(changed);
}
// No process.exit: it can cut a large answer off before the pipe takes it all.
process.stdout.write(stdout);
process.exitCode = result.status ?? 1;
`, { mode: 0o755 });
  return directory;
}

let control;
// The strict release set with nothing changed.
const controlRun = () => (control ??= releaseSet(releaseFixture(), { strict: true }));
const strictWith = (edit, data) => releaseSet(releaseFixture(), { strict: true, pathPrefix: editingNpm(edit, data) });
const preparationWith = (edit, data) => releaseSet(releaseFixture(), { strict: false, pathPrefix: editingNpm(edit, data) });
const sbomBytes = (run, name) => readFileSync(join(run.outputDirectory, `${RELEASE_PACKAGE_LABELS[name]}.cdx.json`));
const sbomOf = (run, name) => JSON.parse(sbomBytes(run, name).toString("utf8"));
const archiveBytes = (run, name) => readFileSync(join(run.outputDirectory, run.provenance.packages[name].filename));

function assertRefused(run, pattern, label = "") {
  assert.notEqual(run.status, 0, `${label}\n${run.output}`);
  assert.match(run.output, pattern, label);
  assert.equal(run.provenance, undefined, label);
  assert.equal(existsSync(run.outputDirectory), false, label);
}

// A preparation run warned `pattern` for `name`, wrote nothing for its SBOM and kept its archive record.
function assertWarnedAndOmitted(run, name, pattern) {
  assert.equal(run.status, 0, run.output);
  assert.equal(run.provenance.admission, "preparation");
  const warning = run.output.split("\n").find((line) => line.startsWith(`warning: ${name}: `));
  assert.ok(warning, `${name} is warned\n${run.output}`);
  assert.match(warning, pattern, name);
  const record = run.provenance.packages[name];
  assert.equal(typeof record.sha256, "string", name);
  for (const field of SBOM_FIELDS) assert.equal(Object.hasOwn(record, field), false, `${name} has no ${field}`);
  const label = RELEASE_PACKAGE_LABELS[name];
  assert.equal(existsSync(join(run.outputDirectory, `${label}.cdx.json`)), false, name);
  assert.equal(existsSync(join(run.outputDirectory, "sbom-consumers", label)), false, name);
}

test("each of the five archives gets a CycloneDX SBOM whose metadata.component is that archive's name, version and SHA-512 integrity, with the synthetic consumer removed", { timeout: RELEASE_SET_TEST_TIMEOUT_MS }, () => {
  const npm = spawnSync("npm", ["--version"], { encoding: "utf8" });
  assert.equal(npm.stdout.trim(), PINNED_ACCEPTANCE_NPM_VERSION, "the SBOM shape is the pinned npm client's");
  const run = controlRun();
  assert.equal(run.status, 0, run.output);
  const digests = Object.fromEntries(FIVE.map((name) => [name, sha512Hex(archiveBytes(run, name))]));
  for (const name of FIVE) {
    const sbom = sbomOf(run, name), subject = sbom.metadata.component;
    assert.equal(sbom.bomFormat, "CycloneDX", name);
    assert.deepEqual([subject.name, subject.version, subject.hashes], [name, PLANNED, [{ alg: "SHA-512", content: digests[name] }]], name);
    assert.equal(sbom.components.some((component) => component["bom-ref"] === subject["bom-ref"]), false, `${name} subject is not also a member`);
    const references = [...sbom.components.map((component) => component["bom-ref"]), ...sbom.dependencies.flatMap(({ ref, dependsOn }) => [ref, ...dependsOn])];
    assert.equal(references.some((reference) => reference.includes("sbom-root")), false, `${name} keeps no synthetic consumer`);
    assert.ok(sbom.dependencies.some(({ ref }) => ref === subject["bom-ref"]), `${name} keeps the subject's dependency row`);
    for (const component of sbom.components.filter((item) => digests[item.name] !== undefined)) {
      assert.deepEqual(component.hashes, [{ alg: "SHA-512", content: digests[component.name] }], `${name} lists ${component.name} from the set`);
    }
  }
});

test("an SBOM whose subject hash differs from its archive is refused", { timeout: RELEASE_SET_TEST_TIMEOUT_MS }, () => {
  const run = strictWith(({ label, command }, sbom) => {
    if (command !== "sbom" || label !== "core") return undefined;
    sbom.components.find((component) => component.name === "@kynesyslabs/dacs").hashes = [{ alg: "SHA-512", content: "ab".repeat(64) }];
    return sbom;
  });
  assertRefused(run, /@kynesyslabs\/dacs SBOM refused: sbom_subject_missing/);
});

test("two SBOM generations for one archive are byte-identical after normalization", { timeout: MANY_RUNS_TIMEOUT_MS }, async () => {
  const { canonicalize } = await import("@kynesyslabs/dacs/canonical");
  const run = controlRun();
  assert.equal(run.status, 0, run.output);
  for (const name of FIVE) {
    const bytes = sbomBytes(run, name), sbom = JSON.parse(bytes.toString("utf8"));
    assert.equal(bytes.toString("utf8"), `${canonicalize(sbom)}\n`, name);
    const refs = sbom.components.map((component) => component["bom-ref"]), rows = sbom.dependencies.map(({ ref }) => ref);
    assert.deepEqual(refs, [...refs].sort(byText), name);
    assert.deepEqual(rows, [...rows].sort(byText), name);
    for (const { dependsOn } of sbom.dependencies) assert.deepEqual(dependsOn, [...dependsOn].sort(byText), name);
  }
  // The second generation answers in reverse order; npm's serial, timestamp and parent folder differ by themselves.
  const log = join(tempDirectory("dacs-sbom-log-"), "answers.jsonl");
  const permuted = strictWith(({ command, label, generation, cwd, fs }, sbom, data) => {
    if (command !== "sbom") return undefined;
    fs.appendFileSync(data.log, `${JSON.stringify({ label, cwd, serial: sbom.serialNumber, timestamp: sbom.metadata.timestamp })}\n`);
    if (generation !== "generation-2") return undefined;
    sbom.components.reverse();
    sbom.dependencies.reverse();
    for (const row of sbom.dependencies) row.dependsOn.reverse();
    return sbom;
  }, { log });
  assert.equal(permuted.status, 0, permuted.output);
  const answers = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  for (const name of FIVE) {
    const label = RELEASE_PACKAGE_LABELS[name], both = answers.filter((answer) => answer.label === label);
    assert.equal(both.length, 2, label);
    assert.notEqual(both[0].serial, both[1].serial, label);
    assert.notEqual(both[0].cwd, both[1].cwd, label);
    assert.ok(sbomBytes(permuted, name).equals(sbomBytes(run, name)), `${name} written bytes match the control's`);
    assert.equal(permuted.provenance.packages[name].sbomGraph, run.provenance.packages[name].sbomGraph, name);
  }
  // A second generation whose SBOM or whose consumer graph differs is refused.
  const changedSbom = strictWith(({ command, label, generation }, sbom) => {
    if (command !== "sbom" || label !== "core" || generation !== "generation-2") return undefined;
    sbom.components.find((component) => component.name === "@kynesyslabs/dacs").description = "TEST-second generation";
    return sbom;
  });
  assertRefused(changedSbom, /@kynesyslabs\/dacs SBOM refused: sbom_not_reproducible/, "changed SBOM");
  const changedGraph = strictWith(({ label, generation, cwd, command, fs }) => {
    if (command !== "sbom" || label !== "core" || generation !== "generation-2") return undefined;
    const path = `${cwd}/package-lock.json`, lock = JSON.parse(fs.readFileSync(path, "utf8"));
    lock.packages["node_modules/@kynesyslabs/dacs"].optional = true;
    fs.writeFileSync(path, JSON.stringify(lock));
    return undefined;
  });
  assertRefused(changedGraph, /@kynesyslabs\/dacs SBOM refused: sbom_not_reproducible/, "changed graph");
});

test("normalized SBOMs contain no absolute paths, timestamps or random serial numbers", { timeout: RELEASE_SET_TEST_TIMEOUT_MS }, () => {
  const run = controlRun();
  assert.equal(run.status, 0, run.output);
  const filenames = Object.fromEntries(FIVE.map((name) => [name, run.provenance.packages[name].filename]));
  for (const name of FIVE) {
    const sbom = sbomOf(run, name);
    assert.equal(Object.hasOwn(sbom, "serialNumber"), false, name);
    assert.equal(Object.hasOwn(sbom.metadata, "timestamp"), false, name);
    for (const component of [sbom.metadata.component, ...sbom.components]) {
      const locations = [component["bom-ref"], component.purl, ...(component.externalReferences ?? []).map(({ url }) => url),
        ...(component.properties ?? []).map(({ value }) => value)];
      for (const location of locations) assert.doesNotMatch(location, LOCAL_LOCATION, `${name}: ${component.name}`);
      const distribution = (component.externalReferences ?? []).filter(({ type }) => type === "distribution").map(({ url }) => url);
      if (filenames[component.name] !== undefined) assert.deepEqual(distribution, [filenames[component.name]], `${name}: ${component.name}`);
    }
    assert.equal(sbomBytes(run, name).toString("utf8").includes(tmpdir()), false, name);
  }
});

test("a missing SBOM for any package refuses strict admission", { timeout: MANY_RUNS_TIMEOUT_MS }, () => {
  for (const name of FIVE) {
    const run = strictWith(({ label, command }, _, data) => (command === "sbom" && label === data.label ? "" : undefined), { label: RELEASE_PACKAGE_LABELS[name] });
    assertRefused(run, new RegExp(`${name.replace("/", "\\/")} SBOM refused: sbom_malformed`), name);
  }
  // Preparation warns for each failed package, keeps its archive and writes the others' SBOMs.
  const run = preparationWith(({ label, command, cwd, fs }) => {
    if (command !== "sbom") return undefined;
    const lock = `${cwd}/package-lock.json`;
    if (label === "client") return "";
    if (label === "seller") fs.rmSync(lock);
    if (label === "generator") fs.appendFileSync(lock, " ".repeat(8 * 1024 * 1024));
    return undefined;
  });
  assertWarnedAndOmitted(run, "@kynesyslabs/dacs-client", /sbom_malformed/);
  assertWarnedAndOmitted(run, "@kynesyslabs/dacs-seller", /graph_receipt_unreadable/);
  assertWarnedAndOmitted(run, "create-dacs-agent", /graph_receipt_oversized/);
  for (const name of [CORE, HOST]) {
    for (const field of SBOM_FIELDS) assert.equal(typeof run.provenance.packages[name][field], "string", `${name} ${field}`);
  }
});

// Replaces the fixture's command adapter with one that answers `npm <site>` with a fixed result and runs every other
// command through the real adapter, which the double imports under another name.
function failingAdapter(root) {
  renameSync(join(root, "scripts/release-command.mjs"), join(root, "scripts/release-command-real.mjs"));
  writeFileSync(join(root, "scripts/release-command.mjs"), `export * from "./release-command-real.mjs";
import { runReleaseCommand as realRunReleaseCommand } from "./release-command-real.mjs";
const RESULTS = {
  timeout: () => ({ exitCode: 124, timedOut: true, signal: "SIGKILL", stdout: "", stderr: "ETIMEDOUT npm HTTP deadline", cause: undefined }),
  signal: () => ({ exitCode: null, timedOut: false, signal: "SIGKILL", stdout: "", stderr: "", cause: undefined }),
  spawn: () => ({ exitCode: null, timedOut: false, signal: null, stdout: "", stderr: "",
    cause: Object.assign(new Error("spawn npm ENOENT"), { code: "ENOENT" }) }),
  oversized: () => ({ exitCode: null, timedOut: false, signal: "SIGKILL", stdout: "", stderr: "",
    cause: Object.assign(new Error("command output exceeded 33554432 bytes"), { code: "output_oversized" }) }),
};
export async function runReleaseCommand(command, args, options) {
  if (command === "npm" && args[0] === process.env.DACS_TEST_ADAPTER_SITE) return RESULTS[process.env.DACS_TEST_ADAPTER_MODE]();
  return realRunReleaseCommand(command, args, options);
}
`);
  return root;
}

test("a stalled npm sbom or lock-only install is killed at its deadline and refuses with the timeout cause", { timeout: MANY_RUNS_TIMEOUT_MS }, () => {
  assert.equal(CONSUMER_COMMAND_TIMEOUT_SECONDS, 300);
  const run = (site, mode, strict) => releaseSet(failingAdapter(releaseFixture()), { strict, env: { DACS_TEST_ADAPTER_SITE: site, DACS_TEST_ADAPTER_MODE: mode } });
  for (const site of ["install", "sbom"]) {
    const strict = run(site, "timeout", true);
    assertRefused(strict, new RegExp(`consumer command timed out: npm ${site}`), site);
    assert.match(strict.output, /caused by ETIMEDOUT npm HTTP deadline/, site);
    const preparation = run(site, "timeout", false);
    for (const name of FIVE) assertWarnedAndOmitted(preparation, name, new RegExp(`timed out: npm ${site}.*ETIMEDOUT npm HTTP deadline`));
  }
  const causes = { signal: /consumer command killed: npm sbom SIGKILL/, spawn: /caused by ENOENT: spawn npm ENOENT/, oversized: /caused by output_oversized: command output exceeded/ };
  for (const [mode, pattern] of Object.entries(causes)) assertRefused(run("sbom", mode, true), pattern, mode);
});

test("an oversized registry answer during lock-only resolution is refused by the bounded transport", { timeout: RELEASE_SET_TEST_TIMEOUT_MS }, async () => {
  const server = createServer((request, response) => {
    if (request.url !== "/better-sqlite3") { response.writeHead(404).end(); return; }
    response.writeHead(200, { "content-type": "application/json", "content-length": String(NPM_METADATA_MAX_BYTES + 1) }).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const root = releaseFixture({ changes: { [HOST]: { optionalDependencies: { "better-sqlite3": "7.7.7" } } } });
    const run = await releaseSetAgainstRegistry(root, `http://127.0.0.1:${server.address().port}`);
    assertRefused(run, /@kynesyslabs\/dacs-node SBOM refused: consumer command failed: npm install/);
    assert.match(run.output, /ELIMIT npm HTTP response/);
  } finally {
    await new Promise((done) => server.close(done));
  }
});

// Changes core's `npm sbom` answer (both generations) as `data.variant` names; every other answer is kept. Added
// components hang off the subject's dependency row, so they are inside its closure unless the variant says otherwise.
function coreSbomVariant({ label, command }, sbom, data) {
  if (command !== "sbom" || label !== "core") return undefined;
  const subject = sbom.components.find((component) => component.name === "@kynesyslabs/dacs");
  const subjectRow = sbom.dependencies.find(({ ref }) => ref === subject["bom-ref"]);
  const rootRow = sbom.dependencies.find(({ ref }) => ref === sbom.metadata.component["bom-ref"]);
  const dependency = (name, fields = {}) => ({ "bom-ref": `${name}@1.0.0`, type: "library", name, version: "1.0.0", purl: `pkg:npm/${name}@1.0.0`,
    properties: [], externalReferences: [{ type: "distribution", url: `https://registry.npmjs.org/${name}/-/${name}-1.0.0.tgz` }], ...fields });
  const reached = (component) => { sbom.components.push(component); subjectRow.dependsOn.push(component["bom-ref"]); };
  const twice = { hashes: [{ alg: "SHA-512", content: "ef".repeat(64) }], licenses: [{ license: { id: "MIT" } }] };
  // The archive's own distribution URL, as npm writes it before normalization.
  const archiveUrl = subject.externalReferences.find(({ type }) => type === "distribution").url;
  switch (data.variant) {
    case "no subject": sbom.components = sbom.components.filter((component) => component !== subject); break;
    case "duplicated subject": sbom.components.push({ ...subject, "bom-ref": "@kynesyslabs/dacs@TEST-copy" }); break;
    case "subject without a digest": delete subject.hashes; break;
    case "malformed subject digest": subject.hashes = [{ alg: "SHA-512", content: "TEST-not-hex" }]; break;
    case "malformed bom-ref": subject["bom-ref"] = 42; break;
    case "another format": sbom.bomFormat = "SPDX"; break;
    case "unsupported version": sbom.specVersion = "9.9"; break;
    case "malformed version": sbom.specVersion = 1.5; break;
    case "second candidate": {
      sbom.components.push({ ...subject, "bom-ref": "@kynesyslabs/dacs@TEST-other", hashes: [{ alg: "SHA-512", content: "cd".repeat(64) }] });
      reached(dependency("dep-unhashed"));
      break;
    }
    case "closure": {
      reached(dependency("dep-reached"));
      sbom.components.push(dependency("dep-unreached"));
      sbom.dependencies.push({ ref: "dep-unreached@1.0.0", dependsOn: [] });
      rootRow.dependsOn.push("dep-unreached@1.0.0");
      reached(dependency("dep-twice", { ...twice, properties: [{ name: "cdx:npm:package:path", value: "node_modules/dep-twice" }] }));
      sbom.components.push(dependency("dep-twice", { ...twice, properties: [{ name: "cdx:npm:package:path", value: "node_modules/x/node_modules/dep-twice" }] }));
      sbom.dependencies.push({ ref: "dep-twice@1.0.0", dependsOn: [] }, { ref: "dep-twice@1.0.0", dependsOn: ["dep-reached@1.0.0"] });
      break;
    }
    case "dangling reference": subjectRow.dependsOn.push("dep-ghost@1.0.0"); break;
    case "differing repeat": {
      reached(dependency("dep-twice", twice));
      sbom.components.push(dependency("dep-twice", { ...twice, hashes: [{ alg: "SHA-512", content: "01".repeat(64) }] }));
      break;
    }
    case "duplicate subject row": sbom.dependencies.push({ ref: subject["bom-ref"], dependsOn: [] }); break;
    case "duplicate dependency row": {
      reached(dependency("dep-reached"));
      sbom.dependencies.push({ ref: "dep-reached@1.0.0", dependsOn: [] }, { ref: "dep-reached@1.0.0", dependsOn: [] });
      break;
    }
    case "file url": reached(dependency("dep-located", { externalReferences: [{ type: "distribution", url: "file:/tmp/TEST-unknown.tgz" }] })); break;
    case "posix url": reached(dependency("dep-located", { externalReferences: [{ type: "distribution", url: "/tmp/TEST-unknown.tgz" }] })); break;
    case "windows url": reached(dependency("dep-located", { externalReferences: [{ type: "distribution", url: "C:\\TEST\\unknown.tgz" }] })); break;
    case "posix property": reached(dependency("dep-located", { properties: [{ name: "cdx:npm:package:path", value: "/home/TEST/node_modules/dep-located" }] })); break;
    case "file purl": reached(dependency("dep-located", { purl: "pkg:npm/dep-located@1.0.0?vcs_url=file:/tmp/TEST-checkout" })); break;
    case "posix bom-ref": reached(dependency("dep-located", { "bom-ref": "/tmp/TEST/dep-located@1.0.0" })); break;
    case "archive url in vcs reference": {
      subject.externalReferences.find(({ type }) => type === "distribution").type = "vcs";
      break;
    }
    case "archive url in property": {
      reached(dependency("dep-located", { properties: [{ name: "cdx:npm:package:path", value: archiveUrl }] }));
      break;
    }
    case "archive url in purl": {
      reached(dependency("dep-located", { purl: `pkg:npm/dep-located@1.0.0?vcs_url=${archiveUrl}` }));
      break;
    }
    case "archive url in bom-ref": {
      const located = dependency("dep-located");
      located["bom-ref"] = archiveUrl;
      reached(located);
      break;
    }
    case "registry url and path-like prose": reached(dependency("dep-located", { description: "built under /home/TEST/work and C:\\TEST" })); break;
    case "padded subject": subject.description = "a".repeat(data.length); break;
    case "raw bytes": { const text = JSON.stringify(sbom); return text + " ".repeat(data.length - Buffer.byteLength(text)); }
    default: throw new Error(`unknown variant ${data.variant}`);
  }
  return sbom;
}

const coreVariant = (variant, extra = {}) => strictWith(coreSbomVariant, { variant, ...extra });
const coreRefusal = (code) => new RegExp(`@kynesyslabs\\/dacs SBOM refused: ${code}`);

test("a missing, duplicated or malformed subject candidate refuses with its own code", { timeout: MANY_RUNS_TIMEOUT_MS }, () => {
  const cases = {
    "no subject": "sbom_subject_missing", "duplicated subject": "sbom_subject_ambiguous", "subject without a digest": "sbom_malformed",
    "malformed subject digest": "sbom_malformed", "malformed bom-ref": "sbom_malformed", "another format": "sbom_malformed",
    "unsupported version": "sbom_malformed", "malformed version": "sbom_malformed",
  };
  for (const [variant, code] of Object.entries(cases)) assertRefused(coreVariant(variant), coreRefusal(code), variant);
  // A second name/version candidate with another digest is not the archive; a registry dependency may have no digest.
  const run = coreVariant("second candidate");
  assert.equal(run.status, 0, run.output);
  const sbom = sbomOf(run, CORE);
  assert.deepEqual(sbom.metadata.component.hashes, [{ alg: "SHA-512", content: sha512Hex(archiveBytes(run, CORE)) }]);
  assert.deepEqual(sbom.components.map((component) => [component.name, component.hashes]), [["dep-unhashed", undefined]]);
});

test("the re-rooted SBOM keeps exactly the subject's dependency closure, and every dependsOn reference resolves to a listed component; a dangling reference refuses", { timeout: MANY_RUNS_TIMEOUT_MS }, () => {
  const run = coreVariant("closure");
  assert.equal(run.status, 0, run.output);
  const sbom = sbomOf(run, CORE), subject = sbom.metadata.component["bom-ref"];
  assert.deepEqual(sbom.components.map((component) => component["bom-ref"]), ["dep-reached@1.0.0", "dep-twice@1.0.0"]);
  assert.deepEqual(sbom.dependencies, [
    { ref: subject, dependsOn: ["dep-reached@1.0.0", "dep-twice@1.0.0"] },
    { ref: "dep-twice@1.0.0", dependsOn: ["dep-reached@1.0.0"] },
  ]);
  assert.deepEqual(sbom.components[1].properties, [], "the merged repeat drops its install location");
  assertRefused(coreVariant("dangling reference"), coreRefusal("sbom_malformed"), "dangling reference");
  assertRefused(coreVariant("differing repeat"), coreRefusal("sbom_malformed"), "differing repeat");
});

test("a dependency row repeated for a component listed once refuses, and only an eligible repeated component's rows unite", { timeout: MANY_RUNS_TIMEOUT_MS }, () => {
  for (const variant of ["duplicate subject row", "duplicate dependency row"]) {
    assertRefused(coreVariant(variant), coreRefusal("sbom_malformed"), variant);
  }
});

test("provenance records each written SBOM's SHA-256 and its consumer's graph identity, and the consumer lock and manifest are retained under sbom-consumers/", { timeout: RELEASE_SET_TEST_TIMEOUT_MS }, async () => {
  const run = controlRun();
  assert.equal(run.status, 0, run.output);
  const { dependencyGraphIdentity } = await import("../../scripts/qualification-manifest.mjs");
  const archives = FIVE.map((name) => ({ name, version: run.provenance.version, integrity: run.provenance.packages[name].integrity }));
  for (const name of FIVE) {
    const label = RELEASE_PACKAGE_LABELS[name], record = run.provenance.packages[name];
    assert.equal(record.sbom, `${label}.cdx.json`, name);
    assert.equal(record.sbomSha256, sha256Hex(sbomBytes(run, name)), name);
    assert.equal(record.sbomSubjectSha512, sha512Hex(archiveBytes(run, name)), name);
    const consumer = join(run.outputDirectory, "sbom-consumers", label);
    assert.deepEqual(readdirSync(consumer).sort(), ["package-lock.json", "package.json"], name);
    assert.ok(Object.hasOwn(JSON.parse(readFileSync(join(consumer, "package.json"), "utf8")).dependencies, name), name);
    assert.equal(record.sbomGraph, dependencyGraphIdentity(JSON.parse(readFileSync(join(consumer, "package-lock.json"), "utf8")), archives), name);
    const members = spawnSync("tar", ["-tzf", join(run.outputDirectory, record.filename)], { encoding: "utf8" }).stdout;
    assert.doesNotMatch(members, /sbom-consumers|\.cdx\.json/u, name);
  }
});

test("pack metadata integrity disagreeing with unchanged archive bytes refuses before provenance", { timeout: RELEASE_SET_TEST_TIMEOUT_MS }, () => {
  const log = join(tempDirectory("dacs-npm-log-"), "commands.log");
  const run = strictWith(({ command, destination, fs }, answer, data) => {
    fs.appendFileSync(data.log, `${command}\n`);
    if (command !== "pack" || destination !== "pack-1" || answer[0].name !== "@kynesyslabs/dacs") return undefined;
    answer[0].integrity = `sha512-${Buffer.alloc(64, 7).toString("base64")}`;
    return answer;
  }, { log });
  assertRefused(run, /archive_integrity_mismatch: core npm pack integrity is not the SHA-512 of the archive bytes/);
  assert.equal(readFileSync(log, "utf8").split("\n").includes("sbom"), false, "no SBOM was generated");
});

test("unknown local locations in a retained SBOM refuse normalization", { timeout: MANY_RUNS_TIMEOUT_MS }, () => {
  for (const variant of ["file url", "posix url", "windows url", "posix property", "file purl", "posix bom-ref"]) {
    assertRefused(coreVariant(variant), coreRefusal("sbom_malformed"), variant);
  }
  const run = coreVariant("registry url and path-like prose");
  assert.equal(run.status, 0, run.output);
  const [located] = sbomOf(run, CORE).components;
  assert.equal(located.externalReferences[0].url, "https://registry.npmjs.org/dep-located/-/dep-located-1.0.0.tgz");
  assert.equal(located.description, "built under /home/TEST/work and C:\\TEST");
});

test("a known archive location is rewritten only in a distribution reference, and refuses in every other field", { timeout: MANY_RUNS_TIMEOUT_MS }, () => {
  const run = controlRun();
  assert.equal(run.status, 0, run.output);
  const subject = sbomOf(run, CORE).metadata.component, record = run.provenance.packages[CORE];
  assert.ok(subject.externalReferences.some(({ type, url }) => type === "distribution" && url === record.filename), "the archive's distribution URL is its file name");
  assert.equal(subject.externalReferences.some(({ url }) => LOCAL_LOCATION.test(url)), false, "the normalized subject keeps no local URL");
  for (const variant of ["archive url in vcs reference", "archive url in property", "archive url in purl", "archive url in bom-ref"]) {
    assertRefused(coreVariant(variant), coreRefusal("sbom_malformed"), variant);
  }
});

test("the release-set fixture loads the real qualification-manifest module and its full static import closure before the CLI runs", { timeout: RELEASE_SET_TEST_TIMEOUT_MS }, async () => {
  const root = releaseFixture();
  const staged = await import(pathToFileURL(join(root, "scripts/qualification-manifest.mjs")).href);
  for (const name of ["dependencyGraphIdentity", "CONSUME_RECEIPT_LOCK_MAX_BYTES", "admitQualifiedRelease"]) assert.ok(name in staged, name);
  for (const path of ["packages/dacs-seller/src/devnet-demo/qualification-operations.mjs", "scripts/produce-qualification-manifest.mjs",
    "dist/wire/index.js", "dist/identity/index.js"]) {
    const copy = readFileSync(join(root, path));
    rmSync(join(root, path));
    assert.throws(() => assertStagedQualificationModuleLoads(root), (error) => error.message.includes(join(root, path)), path);
    writeFileSync(join(root, path), copy);
  }
  assertStagedQualificationModuleLoads(root);
  assert.ok(existsSync(join(repoRoot, "dist/canonical/index.js")), "the fixture built the checkout first");
});

test("a normalized SBOM of exactly 8 MiB is written, and one byte more, or a raw SBOM that fits the raw limit but normalizes over 8 MiB, is refused", { timeout: MANY_RUNS_TIMEOUT_MS }, () => {
  const controlLength = sbomBytes(controlRun(), CORE).length;
  // A subject description of n ASCII bytes adds `"description":"…",` to the canonical subject: n + 17 bytes.
  const exact = SBOM_MAX_WRITTEN_BYTES - controlLength - 17;
  const atLimit = coreVariant("padded subject", { length: exact });
  assert.equal(atLimit.status, 0, atLimit.output.slice(-2000));
  assert.equal(sbomBytes(atLimit, CORE).length, SBOM_MAX_WRITTEN_BYTES);
  assert.equal(atLimit.provenance.packages[CORE].sbomSha256, sha256Hex(sbomBytes(atLimit, CORE)));
  assertRefused(coreVariant("padded subject", { length: exact + 1 }), coreRefusal("sbom_oversized"), "one byte over");
  const preparation = preparationWith(coreSbomVariant, { variant: "padded subject", length: exact + 1 });
  assertWarnedAndOmitted(preparation, CORE, /sbom_oversized/);
  const compact = coreVariant("padded subject", { length: 8_950_000 });
  assertRefused(compact, coreRefusal("sbom_oversized"), "raw under the raw limit, normalized over 8 MiB");
  assertRefused(coreVariant("raw bytes", { length: SBOM_RAW_MAX_BYTES + 1 }), coreRefusal("sbom_malformed"), "raw over the raw limit");
});
