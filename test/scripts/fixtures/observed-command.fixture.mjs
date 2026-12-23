import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { gitBlobId } from "../../../scripts/qualification-plugin-tree.mjs";
import { observeRunnerForTest } from "../../../scripts/qualification-observer.mjs";
import { createEvidenceFsModel } from "./evidence-fs-model.mjs";
import { frozenSet } from "./qualification-fixtures.mjs";
import { createRunCommandRecorder } from "./qualification-run-doubles.mjs";
import { passingReport, runnerFixture } from "./observed-runner.fixture.mjs";

const sdk = resolve(import.meta.dirname, "../../..");
const output = () => ({ text: "", write(line) { this.text += line; } });

/** Returns the evidence writes attempted since the model log was cleared. */
export const writes = model => model.operations.filter(({ operation, flags }) =>
  flags === "wx" || ["mkdir", "write", "fsync", "link", "unlink"].includes(operation));

/** Makes a frozen set and a matching checkout in the model. Git replies describe the original checkout. */
export async function observedCommand(kind = "r1", root = sdk) {
  const model = createEvidenceFsModel(), set = await frozenSet({ model });
  const { provenancePath, nodeRecordPath, receiptsDirectory, evidenceDirectory, pluginRevisions, fs } = set;
  const frozen = { provenancePath, nodeRecordPath, receiptsDirectory, evidenceDirectory, pluginRevisions };
  const path = `scripts/qualification-suites/${kind}.json`, suiteBytes = readFileSync(join(sdk, path));
  const suite = JSON.parse(suiteBytes);
  const files = [path, ...suite.files, "scripts/qualification-test-reporter.mjs", "scripts/qualification-observer.mjs",
    "scripts/qualification-observation.mjs", "scripts/release-policy.json"];
  const results = [{ stdout: set.bindings.sourceCommit + "\n" }, { stdout: "" }];
  for (const file of files) {
    const bytes = readFileSync(join(sdk, file));
    set.writeFile(join(root, file), bytes);
    results.push({ stdout: gitBlobId(bytes) + "\n" });
  }
  const options = { kind, "run-id": "sample", provenance: relative(".", provenancePath), "node-record": relative(".", nodeRecordPath),
    receipts: relative(".", receiptsDirectory), evidence: relative(".", evidenceDirectory),
    "plugin-revision": Object.entries(pluginRevisions).map(([name, revision]) => name + "=" + revision) };
  const git = createRunCommandRecorder(results);
  const context = { fs, stdout: output(), stderr: output(), execArgv: [], env: {}, runCommand: git.runCommand };
  model.operations.length = 0;
  return { model, set, frozen, path, suite, suiteBytes, files, results, options, git, context };
}

/** Signs the bytes returned by a successful launcher double with the runner fixture's ephemeral key. */
export async function signedObserver(t, kind, report) {
  const { host, input, suite } = await runnerFixture(t, kind);
  host.launcher = async ({ command, args }) => {
    if (command === "prepare") for (const path of args) await mkdir(path, { mode: 0o700 });
    return { exitCode: 0, signal: null, timedOut: false, cause: null, stdout: report ?? passingReport(suite), stderr: Buffer.from("diagnostic") };
  };
  const observe = ({ runId, bindings, suiteSource, suiteBytes }) => observeRunnerForTest({ ...input, runId, bindings, suiteSource, suiteBytes }, host);
  return { observe, trustBytes: host.trustBytes };
}
