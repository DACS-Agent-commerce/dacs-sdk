import assert from "node:assert/strict";
import { examples, manifest } from "../cases/v2/stand-in.mjs";
import {
  buildCoverageMap, compareFixtureResults, packageCase, PINNED_CONTRACT_SHA256, PRODUCER_SPEC,
  RESULT_FILE_VERSION, SDK_PRODUCERS, writeResultFile,
} from "../result-rows.mjs";

export function checkConsumers(files) {
  assert.ok(files.length > 0, "expected at least one consumer file");
  const present = files.map(file => file.producer);
  const coverage = buildCoverageMap(examples());
  const report = compareFixtureResults(files);
  // A single producer can account for precisely its own part of the table.
  const missing = SDK_PRODUCERS.filter(name => !present.includes(name));
  const unrun = Object.keys(coverage).filter(id => !coverage[id].some(name => present.includes(name) && packageCase(name, id)?.outcome !== "not asked"));
  const problems = report.problems.map(p => [p.code, p.producer, p.caseId].join("/"));
  assert.deepEqual(problems.sort(), [
    ...missing.map(name => "CROSS-PRODUCER-MISSING/" + name + "/"),
    ...unrun.map(id => "CROSS-CASE-UNRUN//" + id),
  ].sort());
  assert.equal(report.counts.rowsChecked, files.reduce((total, file) => total + file.rows.length, 0));
}

export function consumerFile(producer, run, rows) {
  const manifestSha256 = manifest().examplesSha256;
  const file = {
    formatVersion: RESULT_FILE_VERSION, producer, ...PRODUCER_SPEC[producer], manifestSha256,
    contractSha256: run?.contractSha256 ?? PINNED_CONTRACT_SHA256,
    artifacts: run?.artifacts ?? { examples: manifestSha256 }, rows,
  };
  checkConsumers([file]);
  return () => {
    const written = writeResultFile(file);
    assert.equal(written !== null, run !== null);
  };
}
