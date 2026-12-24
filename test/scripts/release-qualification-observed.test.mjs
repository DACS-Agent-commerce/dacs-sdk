import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { canonicalize, sha256Hex } from "@kynesyslabs/dacs/canonical";
import {
  encodeObservedProof, observerKeyId, PROOF_MAX_BYTES, readReviewedTrustBytes, recheckObservedTestRun,
  runnerArgumentTemplate, TRUST_MAX_BYTES, verifyObservedProof,
} from "../../scripts/qualification-observation.mjs";
import { parseQualificationSuite, QUALIFICATION_SUITE_MAX_ENTRIES } from "../../scripts/qualification-test-run.mjs";
import { publishTestRunFile } from "../../scripts/qualification-test-run-files.mjs";
import { createObservedRun } from "./fixtures/observed-run.fixture.mjs";
import { createScratchSdkRoot } from "./fixtures/scratch-sdk-root.fixture.mjs";
import { testRunReport, testRunSuite } from "./fixtures/qualification-fixtures.mjs";

const unobserved = (reason) => ({ code: "test_run_unobserved", reason });
const incomplete = (reason) => ({ code: "test_run_incomplete", reason });
const binding = unobserved("proof-binding");
const malformed = unobserved("proof-malformed");
const unavailable = unobserved("key-unavailable");
const json = (value) => Buffer.from(canonicalize(value));
const digest = (value) => sha256Hex(json(value));
const plugin = "plugin-regression:stdio";
const schema = "dacs-observed-test-run/v1";
const publish = (run, bytes, extension) => publishTestRunFile(run.publisher, run.evidenceDirectory, bytes, extension);
const filePath = (run, name) => join(run.evidenceDirectory, "test-runs", name);
const withDigest = (record, name, sha256) => ({
  ...record, evidence: record.evidence.map(entry => entry.name === name ? { name, sha256 } : entry),
});

test("a scratch root holds the relative files its scripts load and read", async t => {
  // Keep the entry points separate so one import cannot supply a file another entry forgot.
  function copyEntry(entry) {
    const scratch = createScratchSdkRoot({ entries: [entry] });
    t.after(scratch.remove);
    return scratch;
  }
  const producer = "scripts/qualification-producer.mjs";
  const sdk = copyEntry(producer);
  assert.equal(typeof (await sdk.importModule(producer)).recordBindings, "function");
  const policy = JSON.parse(readFileSync(new URL("../../scripts/release-policy.json", import.meta.url)));
  assert.deepEqual((await sdk.importModule("scripts/release-checks.mjs")).packages, policy.packages);
  const command = copyEntry("scripts/release-command.mjs");
  assert.ok(existsSync(join(command.root, "scripts/bounded-npm-http.cjs")));
  const files = "scripts/qualification-test-run-files.mjs";
  const { root, importModule } = copyEntry(files);
  const { recheckTestRunRecord } = await importModule(files);
  await assert.rejects(recheckTestRunRecord("r1", {}, root), incomplete("retained-file-missing"));
  assert.equal(existsSync(join(root, "scripts/qualification-trust.json")), false);
});

test("a signed observed run rechecks its exact suite report process and bindings", async t => {
  const run = await createObservedRun(t);
  const { record, observation, recheck, resign } = run;
  const { testRun, bindings } = record;
  const { suiteSource, runner } = observation;
  assert.equal(await recheck(), undefined);
  const other = await createObservedRun(t, { kind: plugin });
  assert.equal(await other.recheck(), undefined);
  const revision = "a".repeat(40);
  await assert.rejects(other.recheck(await other.resign({ suiteSource: { ...other.observation.suiteSource, revision } })), binding);
  const archives = bindings.archives.map((archive, i) => i ? archive : { ...archive, integrity: bindings.archives[1].integrity });
  for (const edit of [
    { authority: "fixture" }, { status: "failed" }, { cause: "failed" }, { testRun: { ...testRun, extra: true } },
    { id: "r1:other-run" }, { kind: "r2" }, { bindings: { ...bindings, archives } },
  ]) await assert.rejects(recheck({ ...record, ...edit }), binding);
  for (const count of [{ requiredChecks: 2, passedRequired: 2 }, { passedRequired: 2 }]) {
    await assert.rejects(recheck({ ...record, testRun: { ...testRun, ...count } }), incomplete("counts-mismatch"));
  }
  const argv = runnerArgumentTemplate(parseQualificationSuite(testRunSuite("r1")));
  for (const edit of [
    { kind: "r2" }, { sourceCommit: revision }, { suiteSource: { ...suiteSource, revision } },
    { suiteSource: { ...suiteSource, path: "other.json" } }, { suiteSource: { ...suiteSource, repository: "plugin" } },
    { runner: { ...runner, name: "tsx-test" } }, { runner: { ...runner, argvSha256: digest([...argv, "--test-skip-pattern=x"]) } },
  ]) await assert.rejects(recheck(await resign(edit)), binding);

  const asRun = { ...observation, process: { ...observation.process, exitCode: 1 } };
  run.sign.mock.resetCalls();
  await assert.rejects(resign(asRun), malformed);
  assert.equal(run.sign.mock.callCount(), 0);
  const { keyId } = JSON.parse(run.proofBytes);
  const message = Buffer.concat([Buffer.from(schema), Buffer.of(0), json({ keyId, observation: asRun })]);
  const proof = json({ schema, keyId, observation: asRun, signature: run.sign(message).toString("base64url") });
  await assert.rejects(recheck(withDigest(record, "observed-run", (await publish(run, proof, ".json")).sha256)), malformed);

  for (const [bytes, error] of [[testRunSuite("r2"), incomplete("suite-kind-mismatch")], [Buffer.from("{"), { code: "suite_invalid" }]]) {
    const { sha256 } = await publish(run, bytes, ".json");
    const edited = await resign({ suiteSha256: sha256 });
    await assert.rejects(recheck({ ...edited, testRun: { ...testRun, suiteSha256: sha256 } }), error);
  }
  const { sha256 } = await publish(run, Buffer.from("bad\n"), ".jsonl");
  const edited = await resign({ reportSha256: sha256 });
  await assert.rejects(recheck({ ...edited, testRun: { ...testRun, reportSha256: sha256 } }), incomplete("report-malformed"));
  await run.fs.unlink(filePath(run, `${observation.stderrSha256}.log`));
  await assert.rejects(recheck(), incomplete("retained-file-missing"));
});

test("a caller-written report or proof cannot grant production authority", async t => {
  const run = await createObservedRun(t);
  const { record, recheck } = run;
  const [proof, stderr] = record.evidence;
  await assert.rejects(recheck({ ...record, evidence: [stderr] }), unobserved("proof-missing"));
  for (const evidence of [[proof], [proof, proof, stderr], [proof, stderr, { ...stderr, name: "extra" }]]) {
    await assert.rejects(recheck({ ...record, evidence }), binding);
  }
  const over = await publish(run, Buffer.alloc(PROOF_MAX_BYTES + 1), ".json");
  await assert.rejects(recheck(withDigest(record, "observed-run", over.sha256)), incomplete("retained-file-oversized"));
  const unknown = await createObservedRun(t);
  for (const [bytes, error] of [[unknown.proofBytes, unavailable], [Buffer.concat([run.proofBytes, Buffer.of(32)]), malformed]]) {
    const { sha256 } = await publish(run, bytes, ".json");
    await assert.rejects(recheck(withDigest(record, "observed-run", sha256)), error);
  }
});

test("swapping report stderr or resolution bytes fails the signed proof recheck", async t => {
  const run = await createObservedRun(t);
  const other = await createObservedRun(t, { kind: plugin });
  const { record, recheck, observation } = run;
  assert.equal(await recheck(), undefined);
  const mismatch = unobserved("resolution-mismatch");
  const swap = unobserved("report-swap");
  for (const [field, bytes, extension] of [
    ["suiteSha256", json(JSON.parse(testRunSuite("r1"))), ".json"],
    ["reportSha256", Buffer.concat([Buffer.of(32), testRunReport()]), ".jsonl"],
  ]) {
    const { sha256 } = await publish(run, bytes, extension);
    assert.notEqual(sha256, record.testRun[field]);
    await assert.rejects(recheck({ ...record, testRun: { ...record.testRun, [field]: sha256 } }), swap);
  }
  const stderr = await publish(run, Buffer.from("changed"), ".log");
  await assert.rejects(recheck(withDigest(record, "runner-stderr", stderr.sha256)), swap);
  const line = { specifier: "other", parent: null, resolved: "/other" };
  const log = await publish(other, Buffer.from(`${JSON.stringify(line)}\n`), ".jsonl");
  await assert.rejects(other.recheck(withDigest(other.record, "resolution-log", log.sha256)), mismatch);
  const withoutLog = other.record.evidence.filter(entry => entry.name !== "resolution-log");
  await assert.rejects(other.recheck({ ...other.record, evidence: withoutLog }), binding);
  const [proof, diagnostics] = record.evidence;
  await assert.rejects(recheck({ ...record, evidence: [proof, { name: "resolution-log", sha256: log.sha256 }, diagnostics] }), binding);
  for (const text of [
    "", JSON.stringify(line), "\n", "bad\n", '{"specifier":"a","specifier":"b","parent":null,"resolved":"b"}\n',
    ...[{ ...line, extra: true }, { ...line, parent: 1 }, { ...line, resolved: null }, { ...line, specifier: 1 },
      { ...line, resolved: "x".repeat(1024 * 1024) }].map(value => `${JSON.stringify(value)}\n`),
  ]) {
    const { sha256 } = await publish(other, Buffer.from(text), ".jsonl");
    const updated = await other.resign({ resolutionSha256: sha256 });
    await assert.rejects(other.recheck(withDigest(updated, "resolution-log", sha256)), mismatch);
  }
  const path = filePath(run, `${observation.reportSha256}.jsonl`);
  await run.fs.unlink(path);
  const file = await run.fs.open(path, "wx");
  await run.fs.write(file, Buffer.from("different"));
  await file.close();
  await assert.rejects(recheck(), incomplete("retained-file-digest-mismatch"));
});

test("unknown revoked malformed or unavailable signing keys fail closed", async t => {
  const run = await createObservedRun(t);
  const other = await createObservedRun(t);
  const { proofBytes, trustBytes, recheck } = run;
  const proof = JSON.parse(proofBytes);
  const trust = JSON.parse(trustBytes);
  const [entry] = trust.keys;
  const otherEntry = JSON.parse(other.trustBytes).keys[0];
  const check = bytes => verifyObservedProof(proofBytes, bytes);
  assert.equal(TRUST_MAX_BYTES, 4096);
  assert.equal(check(json({ ...trust, keys: [otherEntry, entry] })).keyId, entry.id);
  for (const keys of [
    [], [otherEntry], [entry, entry], [{ ...entry, id: otherEntry.id }], [{ ...entry, publicKey: entry.publicKey + "=" }],
    [{ ...entry, publicKey: "AA" }], [entry, { ...otherEntry, extra: true }],
  ]) assert.throws(() => check(json({ ...trust, keys })), unavailable);
  for (const bytes of [json({ ...trust, extra: true }), json({ ...trust, schema: "bad" }), Buffer.concat([trustBytes, Buffer.of(32)]),
    Buffer.alloc(4097), Buffer.from("{")]) assert.throws(() => check(bytes), unavailable);
  const wrongSigner = other.sign(Buffer.concat([Buffer.from(schema), Buffer.of(0), json({ keyId: entry.id, observation: run.observation })]));
  for (const signature of ["AA", proof.signature + "=", wrongSigner.toString("base64url")]) {
    assert.throws(() => verifyObservedProof(json({ ...proof, signature }), trustBytes), unobserved("proof-signature"));
  }
  const path = join(run.root, "scripts/qualification-trust.json");
  const scratch = await import(pathToFileURL(join(run.root, "scripts/qualification-observation.mjs")).href);
  assert.deepEqual(await scratch.readReviewedTrustBytes(), trustBytes);
  assert.equal(await recheck(), undefined);
  writeFileSync(path, other.trustBytes);
  await assert.rejects(recheck(), unavailable);
  writeFileSync(path, Buffer.alloc(TRUST_MAX_BYTES + 1));
  await assert.rejects(scratch.readReviewedTrustBytes(), unavailable);
  await assert.rejects(recheck(), unavailable);
  rmSync(path);
  await assert.rejects(recheck(), unavailable);
  symlinkSync(join(other.root, "scripts/qualification-trust.json"), path);
  await assert.rejects(scratch.readReviewedTrustBytes(), unavailable);
  rmSync(path);
  mkdirSync(path);
  await assert.rejects(recheck(), unavailable);
});

test("observation proof has exact canonical keys encoding and byte limits", async t => {
  const run = await createObservedRun(t, { kind: "plugin-regression:http-mcp" });
  const { keyId, observation, signature } = JSON.parse(run.proofBytes);
  const proof = { schema, keyId, observation, signature };
  const check = bytes => verifyObservedProof(bytes, run.trustBytes);
  assert.deepEqual(run.proofBytes, json(proof));
  assert.equal(PROOF_MAX_BYTES, 8192);
  assert.throws(() => check(Buffer.from("{")), malformed);
  assert.throws(() => check(json({ ...proof, schema: "other" })), malformed);
  assert.throws(() => check(Buffer.from(run.proofBytes.toString().replace("{", '{"schema":"other",'))), malformed);
  const failed = { ...observation, process: { ...observation.process, timedOut: true } };
  assert.throws(() => verifyObservedProof(json({ ...proof, observation: failed }), Buffer.alloc(0)), malformed);
  assert.equal(QUALIFICATION_SUITE_MAX_ENTRIES, 10_000);
  const suite = JSON.parse(testRunSuite(observation.kind));
  for (let i = 1; i < 9999; i++) suite.files.push(`test/${i}.mjs`);
  const argv = runnerArgumentTemplate(parseQualificationSuite(json(suite)));
  const largest = { ...observation, runId: "a".repeat(64), suiteSource: { ...observation.suiteSource, path: "b".repeat(512) },
    suiteSha256: digest(suite), runner: { ...observation.runner, argvSha256: digest(argv) } };
  const encoded = encodeObservedProof({ keyId, observation: largest }, run.sign);
  assert.ok(encoded.length < PROOF_MAX_BYTES);
  assert.deepEqual(check(encoded), { keyId, observation: largest });
  suite.files.push("test/last.mjs");
  assert.throws(() => parseQualificationSuite(json(suite)), { code: "suite_invalid", reason: "too-many-entries" });

  // Real runner versions are short, but the grammar does not limit the number of digits.
  const atSize = length => {
    const version = observation.runner.version + "0".repeat(length - run.proofBytes.length);
    const input = { keyId, observation: { ...observation, runner: { ...observation.runner, version } } };
    const message = Buffer.concat([Buffer.from(schema), Buffer.of(0), json(input)]);
    return json({ schema, ...input, signature: run.sign(message).toString("base64url") });
  };
  assert.equal(check(atSize(8192)).keyId, keyId);
  const over = atSize(8193);
  assert.equal(over.length, 8193);
  const tooLarge = error => {
    assert.equal(error.code, malformed.code);
    assert.equal(error.reason, malformed.reason);
    assert.equal(error.cause.code, "BYTE-LIMIT-EXCEEDED");
    return true;
  };
  assert.throws(() => check(over), tooLarge);
  assert.throws(() => check(Buffer.from(run.proofBytes.toString().padEnd(9216))), tooLarge);
  assert.throws(() => check(Buffer.from(run.proofBytes.toString().padEnd(8192))), malformed);

  run.sign.mock.resetCalls();
  const refuse = input => assert.throws(() => encodeObservedProof(input, run.sign), malformed);
  refuse({ keyId, observation: JSON.parse(over).observation });
  for (const path of [[], ["observation"], ["observation", "suiteSource"], ["observation", "runner"], ["observation", "process"]]) {
    const original = path.reduce((value, key) => value[key], proof);
    for (const field of ["extra", ...Object.keys(original)]) {
      for (const replacement of field === "extra" ? [true] : [undefined, []]) {
        const edited = structuredClone(proof);
        const target = path.reduce((value, key) => value[key], edited);
        if (replacement === undefined) delete target[field];
        else target[field] = replacement;
        assert.throws(() => check(json(edited)), malformed, [...path, field].join("."));
        if (field !== "schema" && field !== "signature") {
          delete edited.schema;
          delete edited.signature;
          refuse(edited);
        }
      }
    }
  }
  refuse({ keyId: "bad", observation });
  for (const path of ["/abs", "./file", "a//b", "..", "a/../b", "a/", "a b", "a".repeat(513)]) {
    refuse({ keyId, observation: { ...observation, suiteSource: { ...observation.suiteSource, path } } });
  }
  for (const edits of [
    ...["", ".", "..", "a/b", "x".repeat(65)].map(runId => ({ runId })),
    { kind: "plugin" }, { sourceCommit: "F".repeat(40) }, { resolutionSha256: null }, { stderrSha256: "F".repeat(64) },
    { runner: { ...observation.runner, version: "1.2.3" } }, { runner: { ...observation.runner, name: "unknown" } },
    ...[{ signal: "SIGTERM" }, { timedOut: true }, { cause: "failure" }].map(edit => ({ process: { ...observation.process, ...edit } })),
  ]) refuse({ keyId, observation: { ...observation, ...edits } });
  assert.equal(run.sign.mock.callCount(), 0);
  assert.throws(() => encodeObservedProof({ keyId, observation }, () => Buffer.alloc(63)), unobserved("proof-signature"));
});

test("the shipped verifier refuses an unavailable key while no approved key is committed", async t => {
  const run = await createObservedRun(t);
  assert.equal(await run.recheck(), undefined);
  await assert.rejects(readReviewedTrustBytes(), unavailable);
  await assert.rejects(recheckObservedTestRun("r1", run.record, run.evidenceDirectory, run.fs), unavailable);
});

test("a parsed suite fixes the exact ordered runner arguments and their digest", () => {
  const files = ["test/first.mjs", "test/second.mjs"];
  const suite = parseQualificationSuite(json({ kind: "r1", runner: "node-test", files, required: files.map(file => ({ file, test: "passes" })) }));
  const expected = ["--test", "--test-concurrency=1", "--test-reporter={sdk}/scripts/qualification-test-reporter.mjs",
    "--test-reporter-destination=stdout", "{cwd}/test/first.mjs", "{cwd}/test/second.mjs"];
  const argv = runnerArgumentTemplate(suite);
  assert.deepEqual(argv, expected);
  assert.equal(digest(argv), digest(expected));
  assert.ok(!argv.some(arg => /^--test-(name|skip|only)/.test(arg)));
});

test("the signed message and the key id match independently assembled bytes", async t => {
  const keyPair = generateKeyPairSync("ed25519");
  const { publicKey, privateKey } = keyPair;
  const { rawPublicKey, trustBytes } = await createObservedRun(t, { keyPair });
  assert.deepEqual(rawPublicKey, Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url"));
  const keyId = "ed25519-" + createHash("sha256").update(rawPublicKey).digest("hex").slice(0, 32);
  assert.equal(observerKeyId(rawPublicKey), keyId);
  const zeroVector = "ed25519-66687aadf862bd776c8fc18b8e9f8e20";
  assert.equal(observerKeyId(Buffer.alloc(32)), zeroVector);
  for (const raw of [Buffer.alloc(31), Buffer.alloc(33), "a".repeat(32)]) assert.throws(() => observerKeyId(raw), TypeError);

  const hash = "b".repeat(64), revision = "c".repeat(40);
  const literal = `{"bindingsSha256":"${hash}","kind":"r1","process":{"cause":null,"exitCode":0,"signal":null,"timedOut":false},`
    + `"reportSha256":"${hash}","resolutionSha256":null,"runId":"sample","runner":{"argvSha256":"${hash}",`
    + `"cwdSha256":"${hash}","executableSha256":"${hash}","name":"node-test","version":"v22.0.0"},`
    + `"sourceCommit":"${revision}","stderrSha256":"${hash}","suiteSha256":"${hash}",`
    + `"suiteSource":{"path":"scripts/qualification-suites/r1.json","repository":"sdk","revision":"${revision}"}}`;
  const observation = JSON.parse(literal);
  const prefix = Buffer.from("dacs-observed-test-run/v1"), nul = Buffer.of(0);
  const body = Buffer.from(`{"keyId":"${keyId}","observation":${literal}}`);
  const expected = Buffer.concat([prefix, nul, body]);
  const encoded = encodeObservedProof({ keyId, observation }, bytes => {
    assert.deepEqual(bytes, expected);
    return sign(null, bytes, privateKey);
  });
  assert.ok(verify(null, expected, publicKey, Buffer.from(JSON.parse(encoded).signature, "base64url")));
  const signed = message => {
    const signature = sign(null, message, privateKey).toString("base64url");
    return Buffer.from(`{"keyId":"${keyId}","observation":${literal},"schema":"${schema}","signature":"${signature}"}`);
  };
  assert.deepEqual(verifyObservedProof(signed(expected), trustBytes), { keyId, observation });
  for (const parts of [
    [nul, body], [prefix, body], [prefix, nul, Buffer.from(`{"observation":${literal}}`)],
    [prefix, nul, Buffer.from(body.toString().replace('"runId":"sample",', ""))],
  ]) assert.throws(() => verifyObservedProof(signed(Buffer.concat(parts)), trustBytes), unobserved("proof-signature"));
});
