import { generateKeyPairSync, sign } from "node:crypto";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { canonicalize } from "@kynesyslabs/dacs/canonical";
import { observerKeyId } from "../../../scripts/qualification-observation.mjs";
import { PLUGIN_FOLDERS } from "../../../scripts/qualification-plugin-tree.mjs";
import { parseQualificationSuite, QUALIFICATION_TEST_REPORT_SCHEMA } from "../../../scripts/qualification-test-run.mjs";
import { frozenSet } from "./qualification-fixtures.mjs";

/** Show a separate observer uid only on socket entries. All file operations use the real test directories. */
export function ownerView(files, { socketParent, observerUid }) {
  const view = method => async path => {
    const stat = await files[method](path);
    if (path === socketParent || path.startsWith(socketParent + sep)) stat.uid = observerUid;
    return stat;
  };
  return { ...files, lstat: view("lstat"), stat: view("stat") };
}

/** Return a complete passing report for a launcher double. */
export function passingReport(suite) {
  const tests = suite.required.map(check => ({ ...check, outcome: "passed" }));
  const files = suite.files.map(file => ({ file, exitCode: 0, signal: null }));
  const summary = { files: files.length, tests: tests.length, passed: tests.length, failed: 0, skipped: 0, todo: 0, cancelled: 0 };
  return Buffer.from([...tests, ...files, { schema: QUALIFICATION_TEST_REPORT_SCHEMA, summary }].map(line => JSON.stringify(line) + "\n").join(""));
}

/** Make a local runner input. Its plugin is null or exactly {rootManifest, rootLock, admittedArchives}.
 * The working tree and runner are top-level fixture fields. No live plugin preflight runs here. */
export async function runnerFixture(t, kind = "r1") {
  const root = await fs.mkdtemp(join(tmpdir(), "observe-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const tree = join(root, "tree"), checkout = join(root, "checkout"), childRoot = join(root, "child");
  for (const dir of [tree, checkout, childRoot]) await fs.mkdir(dir, { mode: 0o700 });
  const plugin = kind.split(":")[1];
  const set = await frozenSet({ root });
  const { provenancePath, nodeRecordPath, receiptsDirectory, evidenceDirectory, pluginRevisions, bindings } = set;
  const frozen = { provenancePath, nodeRecordPath, receiptsDirectory, evidenceDirectory, pluginRevisions };
  const path = plugin ? PLUGIN_FOLDERS[plugin] + "/qualification-suite.json" : "scripts/qualification-suites/" + kind + ".json";
  const file = "test/local.test.mjs";
  const suiteBytes = plugin ? Buffer.from(JSON.stringify({ kind, runner: "node-test", files: [file], required: [{ file, test: "local check" }] }))
    : await fs.readFile(new URL("../../../" + path, import.meta.url));
  const suite = parseQualificationSuite(suiteBytes);
  const suiteSource = plugin ? { repository: "plugin", revision: pluginRevisions[plugin], path }
    : { repository: "sdk", revision: bindings.sourceCommit, path };
  const executable = await fs.realpath(process.execPath);
  const runner = { form: suite.runner, executable, pathDirectory: dirname(executable) };
  const roots = { manifest: { name: "local" }, lock: { packages: {} } };
  const checked = { plugin, tree, checkout, suite, suiteBytes, roots, graphIdentity: bindings.graphs["plugin:" + plugin],
    identities: { source: { commit: bindings.sourceCommit }, archives: set.archives, pluginRevisions },
    node: { nodeRecordSha256: bindings.nodeRecordSha256 } };
  const runId = "local";
  const options = { plugin, tree, checkout, evidence: evidenceDirectory, "run-id": runId, provenance: provenancePath,
    "node-record": nodeRecordPath, "plugin-revision": Object.entries(pluginRevisions).map(([name, revision]) => name + "=" + revision) };
  const common = { kind, runId, suiteBytes, suiteSource, bindings };
  const production = plugin ? { ...common, plugin: { options } } : { ...common, frozen, plugin: null };
  const input = { ...common, checkoutRealPath: tree, runner,
    plugin: plugin ? { rootManifest: roots.manifest, rootLock: roots.lock, admittedArchives: set.archives } : null };
  const accounts = { observerUid: process.geteuid() + 1, childRoot, socketGid: process.getegid() };
  if (plugin) {
    const mask = process.umask(0o022);
    t.after(() => process.umask(mask));
    // Keep the entire socket path within the listener's byte limit.
    const temp = await fs.realpath(tmpdir());
    accounts.socketParent = await fs.mkdtemp((Buffer.byteLength(temp) <= 51 ? temp : await fs.realpath("/tmp")) + sep);
    t.after(() => fs.rm(accounts.socketParent, { recursive: true, force: true }));
    await fs.chmod(accounts.socketParent, 0o2710);
  }
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "jwk" }).x;
  const id = observerKeyId(Buffer.from(raw, "base64url"));
  const trustBytes = Buffer.from(canonicalize({ schema: "dacs-qualification-trust/v1", keys: [{ id, publicKey: raw }] }));
  const signer = { check: t.mock.fn(), use: t.mock.fn(callback => callback({ keyId: id, sign: bytes => sign(null, bytes, privateKey) })) };
  const host = { accounts, signer, trustBytes, launchPrefix: [], fs: plugin ? ownerView(fs, accounts) : fs };
  for (const name of suite.files) {
    const path = join(tree, name);
    await fs.mkdir(dirname(path), { recursive: true });
    const cases = suite.required.filter(check => check.file === name).map(check => 'test(' + JSON.stringify(check.test) + ', () => {});');
    await fs.writeFile(path, ['import test from "node:test";', ...cases].join("\n"));
  }
  return { root, set, input, production, host, checked, suite, privateKey, id };
}
