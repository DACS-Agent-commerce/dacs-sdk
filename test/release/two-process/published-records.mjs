// Reads a run's published records back and puts each through the validator that the release checks use.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalize, sha256Hex } from "@kynesyslabs/dacs/canonical";
import { nodeEvidenceFs, RESULT_RECORD_MAX_BYTES, resultFileName } from "../../../scripts/produce-qualification-manifest.mjs";
import { validateQualificationManifest } from "../../../scripts/qualification-manifest.mjs";
import { parseResultRecord, readNoFollowEvidence } from "../../../scripts/qualification-result-records.mjs";
import { admissionFixture } from "../../scripts/helpers/release-admission-fixture.mjs";

export const RUN_KINDS = Object.freeze(["two-process-run", "empty-directory-install"]);

/** Returns `record` as the validator reads it from a manifest with the record's own bindings. Throws the validator's own refusal. */
export function validateRecord(record) {
  const manifest = structuredClone(admissionFixture().manifest), { sourceCommit, archives, graphs, pluginRevisions, nodeRecordSha256 } = record.bindings;
  Object.assign(manifest, { pluginRevisions, results: [{ record, contentSha256: sha256Hex(canonicalize(record)) }] });
  manifest.source.commit = sourceCommit;
  manifest.node.recordSha256 = nodeRecordSha256;
  Object.assign(manifest.dependencyGraphs, graphs);
  manifest.packages.forEach((entry, index) => Object.assign(entry, archives[index]));
  return validateQualificationManifest(Buffer.from(canonicalize(manifest))).results[0].record;
}

/** Returns both records of a run, in the order of RUN_KINDS. */
export async function readPublished(evidence, runId) {
  const records = [];
  for (const kind of RUN_KINDS) records.push(validateRecord(parseResultRecord(await readNoFollowEvidence(nodeEvidenceFs, join(evidence, "runs", runId, resultFileName(kind)), RESULT_RECORD_MAX_BYTES)).record));
  return records;
}

/** Returns the names of the files in a run's evidence folder that do not say fixture. */
export const unmarkedFiles = evidence => readdirSync(evidence, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile() && !readFileSync(join(entry.parentPath, entry.name), "utf8").includes('"authority":"fixture"')).map(entry => entry.name);
