import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { canonicalize, sha256Hex } from "@kynesyslabs/dacs/canonical";
import { CONSUME_RECEIPT_LOCK_MAX_BYTES, admittedArchivesOf, dependencyGraphIdentity } from "../../scripts/qualification-manifest.mjs";
import { REGISTRY_ORIGIN } from "../../scripts/registry-release-reader.mjs";
import {
  CLIENT, CLOCK_START_MS, CORE, EXTERNAL, FIVE, GENERATOR, HOST, NATIVE, PLANNED, SELLER, admitNodeInProcess, packedArchive, publish, publisherFixture, updateRegistry,
  withoutNativeLock,
} from "./fixtures/publisher-harness.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const PUBLISH_JOB_TIMEOUT_MS = 45 * MINUTE;
const PUBLISH_JOB_RESERVE_MS = 2 * MINUTE;
const COMMAND_AND_WINDOW_MS = 300 * SECOND + MINUTE;
const STALE_TAG_REGISTRY = { tags: { [CORE]: "0.0.9" } };
const SUCCESS_LINE = `all five packages are at ${PLANNED} with next`;
const ALL_EXISTING = Object.fromEntries(FIVE.map((name) => [name, "same"]));
// The last preflight read of a run in which every package is still missing: the generator's version document.
const LAST_PREFLIGHT_READ = `${REGISTRY_ORIGIN}/${encodeURIComponent(GENERATOR)}/${PLANNED}`;
// The budget a run has used when `leftMs` of it remain before the publisher's own deadline.
const budgetUsedLeaving = (leftMs) => PUBLISH_JOB_TIMEOUT_MS - PUBLISH_JOB_RESERVE_MS - leftMs;

// A run that refused before publication: `code` printed, no publish or install, no success line.
function assertRefusedBeforePublish(result, code, label = "") {
  assert.notEqual(result.status, 0, `${label} ${result.output}`);
  assert.match(result.output, new RegExp(code), label);
  assert.deepEqual(result.npmCalls, [], label);
  assert.deepEqual(result.installCalls, [], label);
  assert.doesNotMatch(result.output, new RegExp(SUCCESS_LINE), label);
}

// A run that refused final success after the final install: `code` printed, no success line, no tag command.
function assertRefusedFinalSuccess(result, code, label = "") {
  assert.notEqual(result.status, 0, `${label} ${result.output}`);
  assert.match(result.output, new RegExp(code), label);
  assert.doesNotMatch(result.output, new RegExp(SUCCESS_LINE), label);
  assert.ok(result.npmCalls.every((call) => call.startsWith("publish ")), label);
}

const manifestOf = (fixture) => JSON.parse(fixture.environment.DACS_QUALIFICATION_MANIFEST);
const finalLockOf = (fixture) => JSON.parse(readFileSync(join(fixture.directory, "final-lock.json"), "utf8"));

test("interruption after each of the five packages resumes by skipping exact versions and publishing the rest once", () => {
  for (let published = 1; published <= FIVE.length; published += 1) {
    const existing = Object.fromEntries(FIVE.slice(0, published).map((name) => [name, "same"]));
    const result = publish(publisherFixture({ existing }));
    assert.equal(result.status, 0, `after ${published}: ${result.output}`);
    assert.deepEqual(result.publishedNames, FIVE.slice(published), `after ${published}`);
    assert.match(result.output, new RegExp(`all five packages are at ${PLANNED} with next`));
  }
});

test("a lost publish acknowledgement is reconciled by readback and not published again", () => {
  const result = publish(publisherFixture({ modes: { [HOST]: "ack-lost" } }));
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(result.publishedNames, FIVE);
  assert.match(result.output, new RegExp(`@kynesyslabs/dacs-node@${PLANNED.replaceAll('.', '\\.')} published and verified after npm publish failed`));
});

test("a hung publish subprocess is killed at its deadline, and the run stops with publish_outcome_unknown while readback stays absent", () => {
  const fixture = publisherFixture({ modes: { [CORE]: "hang" } });
  const result = publish(fixture);
  assert.notEqual(result.status, 0);
  assert.match(result.output, /publish_outcome_unknown/);
  assert.match(result.output, /@kynesyslabs\/dacs\b/);
  assert.match(result.output, /timed out/);
  assert.deepEqual(result.publishedNames, [CORE]);
  const hungPid = Number(readFileSync(join(fixture.directory, "hung.pid"), "utf8"));
  assert.throws(() => process.kill(hungPid, 0), { code: "ESRCH" });
});

test("after publish_outcome_unknown, the rerun finds the version and continues without a second publish", () => {
  const fixture = publisherFixture({ modes: { [CORE]: "hang" } });
  const first = publish(fixture);
  assert.match(first.output, /publish_outcome_unknown/);
  // The hung publish did land after the run stopped: the registry now shows it.
  updateRegistry(fixture, (registry) => { registry.releases[CORE] = fixture.receipts[CORE].integrity; });
  const second = publish(fixture);
  assert.equal(second.status, 0, second.output);
  // The stub's log keeps both runs: the first run's one call, then the other four packages.
  assert.deepEqual(second.publishedNames, [CORE, ...FIVE.slice(1)]);
});

test("a conflicting existing integrity on any package refuses before the first publish", () => {
  for (const name of FIVE) {
    const result = publish(publisherFixture({ existing: { [name]: "other" } }));
    assert.notEqual(result.status, 0, name);
    assert.match(result.output, new RegExp(`existing_release_conflict for ${name.replaceAll("/", "\\/")}:`));
    assert.deepEqual(result.npmCalls, [], name);
  }
});

test("a version visible only after several polls is accepted", () => {
  const result = publish(publisherFixture({ registry: { hiddenReads: { [HOST]: 4 } } }));
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(result.publishedNames, FIVE);
  assert.equal(result.fetchCalls.filter((url) => url.endsWith(`/%40kynesyslabs%2Fdacs-node/${PLANNED}`)).length >= 5, true);
});

test("next must resolve to the version for all five before exit 0", () => {
  const result = publish(publisherFixture({ existing: { [CORE]: "same" } }));
  assert.equal(result.status, 0, result.output);
  // The last reads before exit 0 re-read all five, resumed one included: the version document and next.
  const sweep = result.fetchCalls.slice(-2 * FIVE.length);
  for (const name of FIVE) {
    assert.ok(sweep.includes(`${REGISTRY_ORIGIN}/${encodeURIComponent(name)}/${PLANNED}`), `final read of ${name}`);
    assert.ok(sweep.includes(`${REGISTRY_ORIGIN}/${encodeURIComponent(name)}`), `final tag read of ${name}`);
  }
  const stuck = publish(publisherFixture({ registry: { tags: { [SELLER]: "0.0.9" } } }));
  assert.notEqual(stuck.status, 0);
  assert.match(stuck.output, /dist_tag_conflict/);
  assert.deepEqual(stuck.publishedNames, FIVE.slice(0, 4), "nothing is published after a package whose next did not resolve");
});

test("next pointing at another version refuses with dist_tag_conflict and moves no tag", () => {
  const result = publish(publisherFixture({ existing: { [CORE]: "same" }, registry: STALE_TAG_REGISTRY }));
  assert.notEqual(result.status, 0);
  assert.match(result.output, /dist_tag_conflict/);
  assert.match(result.output, /@kynesyslabs\/dacs\b/);
  assert.match(result.output, /0\.0\.9/);
  assert.deepEqual(result.npmCalls, []);
});

test("the aggregate deadline stops the run with its own cause before the job limit", () => {
  const result = publish(publisherFixture({ existing: { [CORE]: "same" }, registry: STALE_TAG_REGISTRY }), {}, { budgetUsedMs: budgetUsedLeaving(30 * SECOND) });
  assert.notEqual(result.status, 0);
  assert.match(result.output, /publish_budget_exhausted/);
  assert.ok(result.clockEndMs <= CLOCK_START_MS + 30 * SECOND, `stopped at +${result.clockEndMs - CLOCK_START_MS} ms`);
  assert.deepEqual(result.npmCalls, []);
});

test("every refusal names the package and keeps the registry cause", () => {
  const refusals = [
    [{ readStatus: { [CLIENT]: 403 } }, /registry_refused/, /403/],
    [{ readStatus: { [CLIENT]: 503 } }, /registry_unavailable/, /503/],
    [{ readStatus: { [CLIENT]: 302 } }, /registry_redirect_refused/, /302/],
  ];
  for (const [registry, code, cause] of refusals) {
    const result = publish(publisherFixture({ registry }));
    assert.notEqual(result.status, 0);
    assert.match(result.output, code);
    assert.match(result.output, /@kynesyslabs\/dacs-client/);
    assert.match(result.output, cause);
    assert.deepEqual(result.npmCalls, [], "preflight stops before any publish");
  }
});

test("a registry read that fails after a failed publish is reported as publish_outcome_unknown with the read error as cause", () => {
  const fixture = publisherFixture({ modes: { [HOST]: "auth" }, registry: { readStatusAfterPublish: { [HOST]: 503 } } });
  const result = publish(fixture);
  assert.notEqual(result.status, 0);
  assert.match(result.output, /publish_outcome_unknown for @kynesyslabs\/dacs-node/);
  assert.match(result.output, /\[cause\]: ReleaseError: registry_unavailable/);
  assert.equal(result.publishedNames.filter((name) => name === HOST).length, 1);
});

test("a conflicting next on the last already-existing package refuses with zero publish calls, while earlier packages are still missing", () => {
  const result = publish(publisherFixture({ existing: { [GENERATOR]: "same" }, registry: { tags: { [GENERATOR]: "0.0.9" } } }));
  assert.notEqual(result.status, 0);
  assert.match(result.output, /dist_tag_conflict/);
  assert.match(result.output, /create-dacs-agent/);
  assert.deepEqual(result.npmCalls, []);
});

test("a next tag that is stale for several polls is accepted once it resolves, and no tag command is ever run", () => {
  const result = publish(publisherFixture({ existing: { [CORE]: "same" }, registry: { staleTagReads: { [CORE]: 3 } } }));
  assert.equal(result.status, 0, result.output);
  assert.equal(result.fetchCalls.filter((url) => url === `https://registry.npmjs.org/${encodeURIComponent(CORE)}`).length >= 4, true);
  assert.equal(result.npmCalls.some((call) => /dist-tag/.test(call)), false);
  assert.ok(result.npmCalls.every((call) => call.startsWith("publish ")));
});

test("with most of the job budget used before entry, the publisher stops with publish_budget_exhausted before the outer timeout", () => {
  // Each publish takes 29 hidden polls, 58 s of virtual time. Starting a publish needs 360 s: three fit in 500 s.
  const registry = { hiddenReads: Object.fromEntries(FIVE.map((name) => [name, 29])) };
  const result = publish(publisherFixture({ registry }), {}, { budgetUsedMs: budgetUsedLeaving(500 * SECOND) });
  assert.notEqual(result.status, 0);
  assert.match(result.output, /publish_budget_exhausted/);
  assert.deepEqual(result.publishedNames, FIVE.slice(0, 3));
  assert.ok(result.clockEndMs <= CLOCK_START_MS + 500 * SECOND);
});

test("a publish is not started when the time left cannot hold its command and reconciliation windows; with too little at entry, zero publish calls", () => {
  const tooLittle = publish(publisherFixture(), {}, { budgetUsedMs: budgetUsedLeaving(COMMAND_AND_WINDOW_MS - 1) });
  assert.notEqual(tooLittle.status, 0);
  assert.match(tooLittle.output, /publish_budget_exhausted/);
  assert.deepEqual(tooLittle.npmCalls, []);
  const enough = publish(publisherFixture(), {}, { budgetUsedMs: budgetUsedLeaving(COMMAND_AND_WINDOW_MS) });
  assert.equal(enough.status, 0, enough.output);
  assert.deepEqual(enough.publishedNames, FIVE);
});

test("a missing, malformed or future --job-started-at refuses before any registry read", () => {
  for (const jobStartedAt of [null, "", "yesterday", "-5", "1.5", String(CLOCK_START_MS + 1)]) {
    const result = publish(publisherFixture(), {}, { jobStartedAt });
    assert.notEqual(result.status, 0, String(jobStartedAt));
    assert.match(result.output, /job start|usage/i);
    assert.deepEqual(result.fetchCalls, []);
    assert.deepEqual(result.npmCalls, []);
  }
});

test("every subprocess timeout, poll window and retry is clamped to the time left; PUBLISH_JOB_TIMEOUT_MS equals the workflow's timeout-minutes", () => {
  const left = 45 * SECOND;
  const clamped = publish(publisherFixture({ existing: { [CORE]: "same" }, registry: STALE_TAG_REGISTRY }), {}, { budgetUsedMs: budgetUsedLeaving(left) });
  assert.ok(clamped.timers.length > 0);
  assert.ok(clamped.timers.every((delay) => delay <= left), `timers ${clamped.timers}`);
  assert.equal(clamped.timers.reduce((total, delay) => total + delay, 0) <= left, true);
  const hung = publish(publisherFixture({ modes: { [CORE]: "hang" } }));
  assert.ok(hung.timers.includes(300 * SECOND), `timers ${hung.timers}`);

  const source = readFileSync(join(repoRoot, "scripts/publish-release-set.mjs"), "utf8");
  const workflow = readFileSync(join(repoRoot, ".github/workflows/publish-prerelease-gated.yml"), "utf8");
  const publishJob = workflow.slice(workflow.indexOf("\n  publish:"));
  const constant = /const PUBLISH_JOB_TIMEOUT_MS = (\d+) \* 60 \* 1000;/.exec(source);
  assert.equal(Number(constant[1]), Number(/timeout-minutes: (\d+)/.exec(publishJob)[1]));
  assert.match(publishJob, /steps:\n {6}- name: Record the publish job start\n/);
  assert.match(publishJob, /--job-started-at "\$DACS_PUBLISH_JOB_STARTED_AT"/);
});

test("an npm publish that fails authentication keeps npm's error as the cause; readback stays absent, the run stops with publish_outcome_unknown, and npm publish is called once", () => {
  const result = publish(publisherFixture({ modes: { [CORE]: "auth" } }));
  assert.notEqual(result.status, 0);
  assert.match(result.output, /publish_outcome_unknown/);
  assert.match(result.output, /ENEEDAUTH/);
  assert.equal(result.npmCalls.length, 1);
});

test("the node chain changes while strict consume is paused (the admission-step answer matches, the publication-time answer differs): 0 publish calls", async (t) => {
  const fixture = publisherFixture({ registry: { node: "chain" } });
  await admitNodeInProcess(t, fixture);
  const result = publish(fixture);
  assertRefusedBeforePublish(result, "qualification_node_unavailable");
  assert.ok(result.nodeReads <= 1);
});

test("a version-only node drift at publication refuses before npm publish", async (t) => {
  const fixture = publisherFixture({ registry: { node: "version" } });
  await admitNodeInProcess(t, fixture);
  const result = publish(fixture);
  assertRefusedBeforePublish(result, "qualification_node_drift");
  assert.match(result.output, /details: 'node_build_drift'/);
});

test("the node changes while registry preflight is stalled; after the stall ends, the publication-time check refuses: 0 publish calls", async (t) => {
  const fixture = publisherFixture({ registry: { afterRead: { [LAST_PREFLIGHT_READ]: { node: "version" } } } });
  await admitNodeInProcess(t, fixture);
  const result = publish(fixture);
  assertRefusedBeforePublish(result, "qualification_node_drift");
  assert.doesNotMatch(result.output, /qualification_node_unavailable/);
  const firstNodeRead = result.events.findIndex((line) => line.startsWith("node "));
  assert.ok(firstNodeRead > 0, "the node was read");
  assert.equal(result.events[firstNodeRead - 1], LAST_PREFLIGHT_READ, "the node read follows the last preflight read");
  assert.ok(result.events.slice(firstNodeRead).every((line) => line.startsWith("node ")), "no registry read follows the node read");
});

test("an unavailable or late answer at the publication-time check refuses with its cause, and a resumed run with reconciled packages still performs the check", () => {
  const unavailable = publish(publisherFixture({ registry: { node: "unavailable" } }));
  assertRefusedBeforePublish(unavailable, "qualification_node_unavailable", "unavailable");
  assert.match(unavailable.output, /\[cause\]/);
  assert.match(unavailable.output, /503/);
  const late = publish(publisherFixture({ registry: { node: "late" } }));
  assertRefusedBeforePublish(late, "qualification_node_timeout", "late");
  assert.match(late.output, /took longer than 10000 ms/);

  const existing = { [CORE]: "same", [HOST]: "same" };
  const drifted = publish(publisherFixture({ existing, registry: { node: "version" } }));
  assertRefusedBeforePublish(drifted, "qualification_node_drift", "resumed drift");
  const resumed = publish(publisherFixture({ existing }));
  assert.equal(resumed.status, 0, resumed.output);
  assert.equal(resumed.nodeReads, 1, "one node read for the run");
  assert.deepEqual(resumed.publishedNames, [CLIENT, SELLER, GENERATOR]);
});

test("the publisher repeats protected three-way manifest digest admission before the node read", () => {
  const fixture = publisherFixture();
  const { DACS_QUALIFICATION_MANIFEST: text } = fixture.environment;
  const otherDigest = sha256Hex(Buffer.from(`${text} `, "utf8"));
  const mismatches = {
    "manifest bytes": { DACS_QUALIFICATION_MANIFEST: `${text} ` },
    "dispatch digest": { DACS_QUALIFICATION_MANIFEST_INPUT_SHA256: otherDigest },
    "protected digest": { DACS_QUALIFICATION_MANIFEST_REVIEWED_SHA256: otherDigest },
  };
  const missing = Object.fromEntries(Object.keys(fixture.environment).map((name) => [`no ${name}`, { [name]: null }]));
  const malformedText = canonicalize({ schema: "TEST-not-a-manifest" });
  const malformedDigest = sha256Hex(Buffer.from(malformedText, "utf8"));
  const malformed = { DACS_QUALIFICATION_MANIFEST: malformedText, DACS_QUALIFICATION_MANIFEST_INPUT_SHA256: malformedDigest, DACS_QUALIFICATION_MANIFEST_REVIEWED_SHA256: malformedDigest };
  const runs = [
    ...Object.entries(mismatches).map(([label, env]) => [label, env, "qualification_manifest_digest_mismatch"]),
    ...Object.entries(missing).map(([label, env]) => [label, env, "qualification_manifest_digest_missing"]),
    ["malformed manifest", malformed, "manifest_malformed"],
  ];
  for (const [label, env, code] of runs) {
    const result = publish(publisherFixture(), env);
    assertRefusedBeforePublish(result, code, label);
    assert.equal(result.nodeReads, 0, label);
  }
  for (const env of [mismatches["dispatch digest"], missing["no DACS_QUALIFICATION_MANIFEST_REVIEWED_SHA256"]]) {
    const rerun = publish(publisherFixture({ existing: ALL_EXISTING }), env);
    assertRefusedBeforePublish(rerun, "qualification_manifest_digest", "all-existing rerun");
    assert.equal(rerun.nodeReads, 0);
  }
});

test("a nonpositive publication-time node budget refuses without publishing", () => {
  const budgetGone = { [LAST_PREFLIGHT_READ]: { advanceMs: PUBLISH_JOB_TIMEOUT_MS } };
  const result = publish(publisherFixture({ registry: { afterRead: budgetGone } }));
  assertRefusedBeforePublish(result, "qualification_node_timeout");
  assert.equal(result.events.filter((line) => line.startsWith("node ")).length, 0, "no node request");
});

test("after publication, a final install that differs from the manifest's consume:with-native only in one external resolution, with the five SDK identities fixed, exits nonzero with qualification_dependency_graph_changed, prints no success line, and runs no tag command; a resumed run repeats the comparison and refuses again", () => {
  const fixture = publisherFixture({ finalLock: (lock) => {
    lock.packages[EXTERNAL].resolved = `${REGISTRY_ORIGIN}/test-external/-/test-external-1.0.1.tgz`;
    return lock;
  } });
  const manifest = manifestOf(fixture);
  const expected = manifest.dependencyGraphs["consume:with-native"];
  const observed = dependencyGraphIdentity(finalLockOf(fixture), admittedArchivesOf(manifest));
  assert.notEqual(observed, expected);
  const first = publish(fixture);
  assertRefusedFinalSuccess(first, "qualification_dependency_graph_changed");
  assert.deepEqual(first.publishedNames, FIVE, "the five are published before the final install");
  assert.equal(first.installCalls.length, 1);
  for (const identity of [expected, observed]) assert.match(first.output, new RegExp(identity));
  updateRegistry(fixture, (registry) => { for (const name of FIVE) registry.releases[name] = fixture.receipts[name].integrity; });
  const resumed = publish(fixture);
  assertRefusedFinalSuccess(resumed, "qualification_dependency_graph_changed", "resumed");
  assert.deepEqual(resumed.publishedNames, FIVE, "the resumed run publishes nothing");
  assert.equal(resumed.installCalls.length, 2, "the resumed run installs again");
  for (const identity of [expected, observed]) assert.match(resumed.output, new RegExp(identity));
});

test("a matching final registry install lock reaches publisher success after a passing publication-time node read", () => {
  const result = publish(publisherFixture());
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, new RegExp(`${SUCCESS_LINE}\n$`));
  assert.equal(result.nodeReads, 1);
  assert.equal(result.installCalls.length, 1);
  assert.deepEqual(result.publishedNames, FIVE);
});

test("a final install with optional dependencies omitted is held to consume:with-native, the five-package install whose seller brings the native dependency, and a lock with the three-package graph is refused", () => {
  const fixture = publisherFixture();
  const manifest = manifestOf(fixture);
  const archives = admittedArchivesOf(manifest);
  const finalLock = finalLockOf(fixture);
  assert.equal(finalLock.packages[NATIVE].optional, undefined, "the seller requires the native dependency");
  assert.equal(finalLock.packages[""].dependencies["test-native"], undefined, "no root dependency adds it");
  assert.equal(dependencyGraphIdentity(finalLock, archives), manifest.dependencyGraphs["consume:with-native"]);
  assert.equal(dependencyGraphIdentity(withoutNativeLock(finalLock), archives), manifest.dependencyGraphs["consume:without-native"]);
  assert.notEqual(manifest.dependencyGraphs["consume:with-native"], manifest.dependencyGraphs["consume:without-native"]);
  const result = publish(fixture);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, new RegExp(`${SUCCESS_LINE}\n$`));
  assert.doesNotMatch(result.output, /qualification_dependency_graph_changed/);
  const threePackage = publish(publisherFixture({ existing: ALL_EXISTING, finalLock: withoutNativeLock }));
  assertRefusedFinalSuccess(threePackage, "qualification_dependency_graph_changed");
});

test("the final install lock must be bounded and regular", () => {
  const cases = [
    ["oversized", { finalLock: () => "x".repeat(CONSUME_RECEIPT_LOCK_MAX_BYTES + 1) }, "graph_receipt_oversized"],
    ["missing", { finalLock: () => null }, "graph_receipt_unreadable"],
    ["symbolic link", { install: "symlink" }, "graph_receipt_unreadable"],
    ["not JSON", { finalLock: () => "TEST-not-json" }, "graph_lock_malformed"],
    ["duplicate member", { finalLock: (lock) => `{"packages":{},${JSON.stringify(lock).slice(1)}` }, "graph_lock_malformed"],
    ["empty", { finalLock: () => "" }, "graph_lock_malformed"],
    ["root only", { finalLock: (lock) => ({ ...lock, packages: { "": lock.packages[""] } }) }, "graph_lock_malformed"],
  ];
  for (const [label, options, code] of cases) {
    const result = publish(publisherFixture({ existing: ALL_EXISTING, ...options }));
    assertRefusedFinalSuccess(result, code, label);
    assert.equal(result.installCalls.length, 1, label);
  }
});

test("the publisher refuses a final install lock whose graph matches the manifest but whose SDK entry is not an exact registry entry", () => {
  const edits = {
    "file resolution": (lock) => { lock.packages[`node_modules/${CORE}`].resolved = "file:../dacs-0.1.0-alpha.4.1.tgz"; return lock; },
    "other version": (lock) => { lock.packages[`node_modules/${CORE}`].version = "0.1.0-alpha.5"; return lock; },
  };
  for (const [label, edit] of Object.entries(edits)) {
    const fixture = publisherFixture({ existing: ALL_EXISTING, finalLock: edit, qualifiedLock: edit });
    const manifest = manifestOf(fixture);
    assert.equal(dependencyGraphIdentity(finalLockOf(fixture), admittedArchivesOf(manifest)), manifest.dependencyGraphs["consume:with-native"], label);
    const result = publish(fixture);
    assertRefusedFinalSuccess(result, "final_install_lock_invalid", label);
    assert.doesNotMatch(result.output, /qualification_dependency_graph_changed/, label);
  }
});

test("final registry install runs once after five readbacks and fails closed", () => {
  for (const existing of [{}, ALL_EXISTING]) {
    const result = publish(publisherFixture({ existing }));
    assert.equal(result.status, 0, result.output);
    assert.equal(result.events.at(-1), "npm install", "the install follows the last readback");
    assert.deepEqual(result.events.slice(-2 * FIVE.length - 1, -1).every((line) => line.startsWith(REGISTRY_ORIGIN)), true);
    assert.equal(result.installCalls.length, 1);
    const [call] = result.installCalls;
    assert.match(call, /^install --ignore-scripts --no-audit --no-fund --omit=optional --cache \S+\/npm-cache /);
    for (const name of FIVE) assert.ok(call.includes(` ${name}@${PLANNED}`), name);
    assert.match(call, / userconfig=\/dev\/null credential=none$/);
  }
  const failures = [
    ["nonzero exit", "fail", /exited with 1/, /E404/],
    ["signal", "signal", /was ended by SIGKILL/, /final_install_failed/],
    ["timeout", "hang", /timed out/, /final_install_failed/],
    ["output limit", "flood", /could not finish/, /output_oversized/],
  ];
  for (const [label, install, how, cause] of failures) {
    const result = publish(publisherFixture({ existing: ALL_EXISTING, install }));
    assertRefusedFinalSuccess(result, "final_install_failed", label);
    assert.match(result.output, how, label);
    assert.match(result.output, cause, label);
    assert.equal(result.installCalls.length, 1, label);
  }
});

test("an archive with a correct SHA-256 receipt and wrong SHA-512 integrity refuses before npm", () => {
  const fixture = publisherFixture();
  const provenancePath = join(fixture.artifactDirectory, "release-provenance.json");
  const provenance = JSON.parse(readFileSync(provenancePath, "utf8"));
  provenance.packages[HOST].integrity = `sha512-${createHash("sha512").update("TEST-other archive").digest("base64")}`;
  writeFileSync(provenancePath, JSON.stringify(provenance));
  const result = publish(fixture);
  assertRefusedBeforePublish(result, "release artifact integrity differs for @kynesyslabs/dacs-node");
});

test("an archive that packs another name or version than its receipt refuses before npm", () => {
  for (const packedManifest of [{ name: "TEST-other-package", version: PLANNED }, { name: HOST, version: "0.1.0-alpha.5" }]) {
    const fixture = publisherFixture();
    const packed = packedArchive(packedManifest);
    writeFileSync(join(fixture.artifactDirectory, `${basename(HOST)}-${PLANNED}.tgz`), packed);
    const provenancePath = join(fixture.artifactDirectory, "release-provenance.json");
    const provenance = JSON.parse(readFileSync(provenancePath, "utf8"));
    provenance.packages[HOST] = { ...provenance.packages[HOST], sha256: createHash("sha256").update(packed).digest("hex"),
      integrity: `sha512-${createHash("sha512").update(packed).digest("base64")}` };
    writeFileSync(provenancePath, JSON.stringify(provenance));
    assertRefusedBeforePublish(publish(fixture), `packs ${packedManifest.name}@${packedManifest.version}`, packedManifest.name);
  }
});
