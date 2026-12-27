import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { candidateContentProblems } from "../../scripts/release-candidate-content.mjs";

const SCRIPT = fileURLToPath(new URL("../../scripts/release-candidate-content.mjs", import.meta.url));
const workflow = parse(readFileSync(new URL("../../.github/workflows/package-artifact.yml", import.meta.url), "utf8"));
const MIB = 1024 * 1024;
// The PEM private-key header, joined from parts so that no file of this repository holds it whole.
const KEY_HEADER = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");
const PUBLIC_SOURCE = "export const origins = ['https://node.demos.example/', 'http://127.0.0.1:8545'];\n"
  + "export const documented = 'rpc.example.invalid';\nexport const internal = (options) => options.internal;\n";
const packageJson = (name, extra = {}) => JSON.stringify({ name, version: "0.1.0", ...extra });
const PASSING = { "package/package.json": packageJson("TEST-candidate"), "package/README.md": "# TEST candidate\n", "package/src/index.mjs": PUBLIC_SOURCE };
const HOSTILE = { "package/.env": "TEST_SETTING=1\n", "package/keys/signer.pem": `${KEY_HEADER}\nTEST\n`, "package/src/config.mjs": "export const rpc = 'https://rpc.build.internal/';\n",
  "package/reports/check.md": "TEST report\n" };

// A temporary directory holding one archive per entry of `archives` (file name to members), each made with `tar -czf`.
function candidates(t, archives) {
  const directory = mkdtempSync(join(tmpdir(), "TEST-release-candidates-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const [archive, members] of Object.entries(archives)) {
    const source = mkdtempSync(join(tmpdir(), "TEST-release-candidate-source-"));
    for (const [member, bytes] of Object.entries(members)) {
      mkdirSync(dirname(join(source, member)), { recursive: true });
      writeFileSync(join(source, member), bytes);
    }
    const packed = spawnSync("tar", ["-czf", join(directory, archive), "-C", source, "package"], { encoding: "utf8" });
    rmSync(source, { recursive: true, force: true });
    assert.equal(packed.status, 0, packed.stderr);
  }
  return directory;
}
const command = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
const kinds = problems => problems.map(({ archive, member, kind }) => [archive, member, kind]).sort((a, b) => String(a).localeCompare(String(b)));
// The release-candidate job's steps by name, and the index of the first step whose `run` or `uses` matches `pattern`.
const job = workflow.jobs["release-candidate"];
const stepIndex = pattern => job.steps.findIndex(step => pattern.test(step.run ?? step.uses ?? ""));

test("a candidate archive holding only package source and public text passes the publishable-content check", async t => {
  const directory = candidates(t, { "candidate.tgz": PASSING });
  assert.deepEqual(await candidateContentProblems(directory), []);
  const run = command(directory);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^release candidate content: ok \(1 archives\)$/m);
});

test("a candidate archive holding a key, an env file, an internal host name or a report fails the publishable-content check, and the workflow runs that check before the upload", async t => {
  const directory = candidates(t, { "candidate.tgz": { ...PASSING, ...HOSTILE } });
  assert.deepEqual(kinds(await candidateContentProblems(directory)), kinds([
    { archive: "candidate.tgz", member: "package/.env", kind: "env-file" }, { archive: "candidate.tgz", member: "package/keys/signer.pem", kind: "key" },
    { archive: "candidate.tgz", member: "package/src/config.mjs", kind: "internal-host" }, { archive: "candidate.tgz", member: "package/reports/check.md", kind: "report" }]));
  assert.equal(command(directory).status, 1);
  // Removing any one hostile member removes exactly its problem.
  for (const member of Object.keys(HOSTILE)) {
    const without = Object.fromEntries(Object.entries(HOSTILE).filter(([name]) => name !== member));
    const remaining = await candidateContentProblems(candidates(t, { "candidate.tgz": { ...PASSING, ...without } }));
    assert.deepEqual(remaining.map(problem => problem.member).sort(), Object.keys(without).sort(), member);
  }
  // A binary member holding the key header is one key problem; a member over 1 MiB is unreadable.
  const binary = Buffer.concat([Buffer.from([0xff, 0xfe, 0x00, 0x80]), Buffer.from(KEY_HEADER, "latin1"), Buffer.from([0x00, 0xc3])]);
  assert.deepEqual(kinds(await candidateContentProblems(candidates(t, { "candidate.tgz": { ...PASSING, "package/assets/blob.bin": binary } }))),
    [["candidate.tgz", "package/assets/blob.bin", "key"]]);
  assert.deepEqual(kinds(await candidateContentProblems(candidates(t, { "candidate.tgz": { ...PASSING, "package/assets/large.bin": Buffer.alloc(MIB + 1) } }))),
    [["candidate.tgz", "package/assets/large.bin", "unreadable"]]);
  // No directory argument, or one that does not exist, is a usage refusal.
  for (const args of [[], [join(tmpdir(), "TEST-release-candidates-absent")]]) {
    const refused = command(...args);
    assert.deepEqual([refused.status, refused.stderr.trim().split("\n").length], [2, 1], refused.stderr);
    assert.match(refused.stderr, /^usage: /);
  }
  // The workflow: manual dispatch with its input only, records and the content check before the upload, which keeps its options.
  assert.equal(job.if, "github.event_name == 'workflow_dispatch' && inputs.releaseCandidate");
  const check = stepIndex(/^node scripts\/release-candidate-content\.mjs package-artifacts\/release-candidates$/), upload = stepIndex(/^actions\/upload-artifact@/);
  assert.ok(check >= 0 && upload > check, "the content check runs before the upload");
  assert.equal(job.steps.filter(step => (step.uses ?? "").startsWith("actions/upload-artifact@")).length, 1);
  assert.deepEqual([job.steps[upload].with["retention-days"], job.steps[upload].with["if-no-files-found"]], [90, "error"]);
});

test("the content check refuses a core archive without the write-attempt-guard export and passes one that has it", async t => {
  const others = { "client.tgz": { ...PASSING, "package/package.json": packageJson("@kynesyslabs/dacs-client") }, "node.tgz": { ...PASSING, "package/package.json": packageJson("@kynesyslabs/dacs-node") } };
  const core = exports => ({ ...PASSING, "package/package.json": packageJson("@kynesyslabs/dacs", { exports }) });
  const withGuard = candidates(t, { ...others, "core.tgz": core({ ".": "./dist/index.js", "./write-attempt-guard": "./dist/write-attempt-guard.js" }) });
  assert.deepEqual(await candidateContentProblems(withGuard), []);
  assert.equal(command(withGuard).status, 0);
  const withoutGuard = candidates(t, { ...others, "core.tgz": core({ ".": "./dist/index.js" }) });
  assert.deepEqual(kinds(await candidateContentProblems(withoutGuard)), [["core.tgz", 'package/package.json#exports["./write-attempt-guard"]', "missing-export"]]);
  const refused = command(withoutGuard);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /missing-export: core\.tgz package\/package\.json#exports\["\.\/write-attempt-guard"\]/);
  assert.ok(stepIndex(/release-candidate-content\.mjs/) < stepIndex(/^actions\/upload-artifact@/), "the upload is not reached after the refusal");
});
