import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { sha256Hex } from "@kynesyslabs/dacs/canonical";
import { resultFileName } from "../../scripts/produce-qualification-manifest.mjs";
import { QUALIFICATION_GRAPH_NAMES, validateQualificationManifest } from "../../scripts/qualification-manifest.mjs";
import { produceQualificationManifestForTests } from "../../scripts/qualification-producer.mjs";
import { observedCommand, signedObserver, writes } from "./fixtures/observed-command.fixture.mjs";
import { createScratchSdkRoot } from "./fixtures/scratch-sdk-root.fixture.mjs";

const entry = "scripts/qualification-observe-command.mjs";

async function stage(kind, command, observe, root) {
  const { model, set, context, options } = await observedCommand(kind, root);
  let observed;
  await command(options, context, { fs: model.fs, observe(input) {
    observed = structuredClone(input.bindings);
    return observe(input);
  } });
  const bytes = model.read(join(set.evidenceDirectory, "runs", options["run-id"], resultFileName(kind)));
  const record = JSON.parse(bytes);
  assert.deepEqual(record.bindings, observed);
  model.seedFile(join(set.evidenceDirectory, "results", resultFileName(kind)), bytes);
  model.operations.length = 0;
  const produce = () => produceQualificationManifestForTests(set, { fs: model.fs, invocationId: "graphs", recheckTestRun() {} });
  return { model, set, record, produce };
}

async function accepted(t, kind) {
  const { observeTestRunCommandForTests } = await import("../../scripts/qualification-observe-command.mjs");
  const { observe } = await signedObserver(t, kind);
  const { model, set, record, produce } = await stage(kind, observeTestRunCommandForTests, observe);
  assert.deepEqual(record.bindings.graphs, set.graphs);
  const result = await produce(), bytes = model.read(result.manifestPath);
  const manifestSha256 = sha256Hex(bytes);
  assert.deepEqual(result, { outcome: "created", manifestSha256,
    manifestPath: join(set.evidenceDirectory, "manifests", manifestSha256 + ".json") });
  const manifest = validateQualificationManifest(bytes);
  assert.deepEqual(manifest.results.find(item => item.record.kind === kind).record, record);
}

async function refused(t, kind) {
  const { observe } = await signedObserver(t, kind);
  const scratch = createScratchSdkRoot({ entries: [entry] });
  t.after(scratch.remove);
  const source = readFileSync(join(scratch.root, entry), "utf8");
  const changes = ['bindings.graphs.extra = "0".repeat(64)'];
  for (const name of QUALIFICATION_GRAPH_NAMES) {
    const claim = "bindings.graphs[" + JSON.stringify(name) + "]";
    changes.push("delete " + claim, claim + ' = "0".repeat(64)');
  }
  assert.equal(changes.length, 19);
  for (const [index, change] of changes.entries()) {
    const mutant = source.replace("const observed = await observe(", change + ";\n  const observed = await observe(");
    assert.notEqual(mutant, source);
    const path = `scripts/changed-${index}.mjs`;
    writeFileSync(join(scratch.root, path), mutant);
    const { observeTestRunCommandForTests } = await scratch.importModule(path);
    const { model, record, set, produce } = await stage(kind, observeTestRunCommandForTests, observe, scratch.root);
    assert.notDeepEqual(record.bindings.graphs, set.graphs, change);
    await assert.rejects(produce(), { code: "result_graph_incomplete" }, change);
    assert.deepEqual(writes(model), [], change);
  }
}

test("a r1 record published by its command is accepted by the producer with the other required records and a manifest is created", t => accepted(t, "r1"));
test("a r1 record whose command left out, changed or added a graph claim is refused with result_graph_incomplete and nothing is written", t => refused(t, "r1"));
test("a r2 record published by its command is accepted by the producer with the other required records and a manifest is created", t => accepted(t, "r2"));
test("a r2 record whose command left out, changed or added a graph claim is refused with result_graph_incomplete and nothing is written", t => refused(t, "r2"));
