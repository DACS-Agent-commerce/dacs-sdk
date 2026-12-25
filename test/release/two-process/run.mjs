#!/usr/bin/env node
// Runs the two-process test files one after the other against fixture nodes and publishes one pair of fixture records. It is the only
// writer of those records, and it writes them after every case has cleaned up. The evidence directory stays for reading.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { run } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { TP1_APPROVED_IDENTITY_RECORD } from "@kynesyslabs/dacs/wire";
import { createEvidencePublisher, nodeEvidenceFs, publishRunRecord } from "../../../scripts/produce-qualification-manifest.mjs";
import { createManualClock, createRunDeadline, HARNESS_RUN_TIMEOUT_MS, realClock } from "./deadline.mjs";
import { readHarnessInputs } from "./harness-inputs.mjs";
import { digestOf, fixtureRecords, FRESH_PACK, FULL_CASES, isMarked, marked, RUN_VARIABLES, scopeOf, unpackedBindings } from "./records.mjs";

const EXIT_WAIT_MS = 10_000, POLL_MS = 50, RESULT_LIMIT = 65_536, root = resolve(import.meta.dirname, "../../..");
const FILE_DEADLINES_MS = Object.freeze({ "two-process.test.mjs": 720_000, "two-process-cuts.test.mjs": 480_000 });
/** The two files of the deadline probe. The first one stalls; the second one must never start. */
export const PROBE_CASES = Object.freeze({ "deadline-probe-case.test.mjs": Object.freeze({ stalled: "a stalled case ends at the whole-run deadline" }),
  "deadline-probe-tail.test.mjs": Object.freeze({ tail: "this file does not start after the whole-run deadline" }) });
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { if (error.code !== "ESRCH") throw error; return false; } };

/** Runs one file to the end of its stream and returns its cases and summaries. */
async function runFile(path, { env, signal, timeout }) {
  const result = { file: basename(path), cases: [], summary: null, final: null }, before = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]));
  // `run` has no environment of its own on Node 22, so the names exist only while this file runs.
  Object.assign(process.env, env);
  try {
    for await (const { type, data } of run({ files: [path], concurrency: 1, timeout, signal })) {
      if (type === "test:summary") result[data.file ? "summary" : "final"] = { success: data.success, counts: data.counts };
      if (type !== "test:pass" && type !== "test:fail" || data.nesting !== 0) continue;
      result.cases.push({ title: data.name, passed: type === "test:pass", skipped: Boolean(data.skip || data.todo) });
      if (type === "test:fail") process.stderr.write("FAILED " + data.name + "\n" + (data.details.error?.cause?.stack ?? data.details.error?.message ?? "") + "\n");
      else process.stdout.write("passed " + Math.round(data.details.duration_ms) + " ms " + data.name + "\n");
    }
  } finally { for (const [name, value] of Object.entries(before)) if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  return result;
}

/** Ends every registered process that is still alive. After the rename no late child can register and go on. */
async function endRemaining(control) {
  const closed = control + "-closed", until = performance.now() + EXIT_WAIT_MS;
  // A test file that was told to stop ends its own children first.
  while (readdirSync(control).some(pid => alive(Number(pid))) && performance.now() < until) await sleep(POLL_MS);
  renameSync(control, closed);
  const left = readdirSync(closed).map(Number).filter(alive);
  for (const pid of left) try { process.kill(readFileSync(join(closed, String(pid)), "utf8") === "group" ? -pid : pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
  for (const end = performance.now() + EXIT_WAIT_MS; left.some(alive); await sleep(POLL_MS)) if (performance.now() > end) throw Error("process_left_behind");
  return left.length;
}

/**
 * Reads every case result file. A file that cannot be read or lacks the fixture mark is returned as its name alone, which no registered
 * case matches. Evidence that is gone, changed or without the mark is named in `unread`.
 */
export function readResults(evidence) {
  return readdirSync(join(evidence, "cases")).filter(name => name.endsWith(".json")).sort().map(name => {
    try {
      const bytes = readFileSync(join(evidence, "cases", name));
      if (bytes.length > RESULT_LIMIT || !isMarked(bytes)) throw Error("result_unusable");
      const result = JSON.parse(bytes), bytesOf = item => readFileSync(join(evidence, "cases", result.name, item.name));
      const usable = item => existsSync(join(evidence, "cases", result.name, item.name)) && digestOf(bytesOf(item)) === item.sha256 && isMarked(bytesOf(item));
      return { ...result, unread: result.evidence.filter(item => !usable(item)).map(item => item.name) };
    } catch { return { unreadable: name }; }
  });
}

/**
 * Returns `{cause, registered}`: why the run failed, or null when every file ended with a clean summary, every case is known, ran once
 * and passed, and every case left one result file that agrees with it.
 */
export function settleRun({ cases, runId, files, results }) {
  const registered = [], causes = [];
  for (const file of Object.keys(cases)) {
    const runs = files.filter(result => result.file === file), [ran] = runs;
    if (runs.length !== 1 || !ran.summary || !ran.final) { causes.push("file_incomplete:" + file); continue; }
    const names = new Map(Object.entries(cases[file]).map(([name, title]) => [title, name]));
    for (const { title, passed, skipped } of ran.cases) {
      const name = names.get(title);
      if (!name || registered.includes(name)) { causes.push("case_unknown:" + title); continue; }
      registered.push(name);
      const own = results.filter(result => result.name === name), [result] = own;
      if (result?.teardown === "failed") causes.unshift("teardown_failed");
      if (!passed || skipped) causes.push((skipped ? "case_skipped:" : "case_failed:") + name);
      if (own.length !== 1 || result.runId !== runId || result.file !== file || (result.outcome === "passed") !== passed || result.unread.length) causes.push("case_result_invalid:" + name);
    }
    for (const { success, counts } of [ran.summary, ran.final]) {
      if (!success || counts.failed || counts.cancelled || counts.skipped || counts.todo || counts.tests !== ran.cases.length) causes.push("file_failed:" + file);
    }
  }
  if (results.some(result => !registered.includes(result.name))) causes.push("case_result_unknown");
  if (!registered.length) causes.push("no_case_registered");
  return { cause: causes[0] ?? null, registered };
}

/** Runs `cases` under the whole-run deadline and publishes the records. Resolves `{runId, evidence, scope, cause, left, files}`. */
async function runFixtureSuite({ cases, clock, onStart }) {
  const runId = "fixture-" + randomUUID(), sourceCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "release-fixture-run-"))), evidence = realpathSync(mkdtempSync(join(tmpdir(), "release-fixture-evidence-")));
  // The fresh install case installs beside the control directory, and every later case takes its consumers from there.
  const control = join(scratch, "control"), files = [], stop = new AbortController();
  mkdirSync(control, { mode: 0o700 });
  mkdirSync(join(evidence, "cases"), { mode: 0o700 });
  let latched = null, left = 0;
  const deadline = createRunDeadline({ clock, timeoutMs: HARNESS_RUN_TIMEOUT_MS, onTimeout: () => {
    latched ??= "harness_timeout";
    stop.abort();
  } });
  const env = { TMPDIR: scratch, [RUN_VARIABLES.runId]: runId, [RUN_VARIABLES.evidence]: evidence, [RUN_VARIABLES.control]: control };
  onStart?.({ runId, evidence, scratch, control });
  try {
    for (const file of Object.keys(cases)) {
      if (latched) break;
      files.push(await runFile(join(import.meta.dirname, cases === PROBE_CASES ? "." : "..", file), { env, signal: stop.signal, timeout: FILE_DEADLINES_MS[file] ?? FILE_DEADLINES_MS["two-process.test.mjs"] }));
    }
    left = await endRemaining(control);
    if (left) latched ??= "process_left_behind";
  } catch (error) { latched ??= "runner_failed:" + error.message; }
  try { rmSync(scratch, { recursive: true, force: true }); } catch { latched ??= "teardown_failed"; }
  const results = readResults(evidence), { cause: settled, registered } = settleRun({ cases, runId, files, results });
  const packed = join(evidence, "cases", "fresh-install", FRESH_PACK), fresh = existsSync(packed) ? JSON.parse(readFileSync(packed, "utf8")) : null;
  // The first cause stays: a file that ends late cannot turn a stopped run into a pass.
  const cause = latched ?? settled ?? (fresh ? null : "fresh_pack_missing");
  deadline.close();
  const index = marked({ cases: results.map(({ name, evidence: kept }) => ({ name, evidence: kept })) });
  writeFileSync(join(evidence, "case-evidence.json"), index, { flag: "wx", mode: 0o600 });
  const publisher = createEvidencePublisher(nodeEvidenceFs);
  for (const record of fixtureRecords({ runId, sourceCommit, fresh: fresh ?? unpackedBindings(), chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, registered,
    evidence: [{ name: "case-evidence", sha256: digestOf(index) }], cause })) await publishRunRecord(publisher, evidence, runId, record);
  return { runId, evidence, scope: scopeOf(registered), cause, left, files: files.map(({ file }) => file) };
}

/** Runs the two fixed probe files on a clock that the returned `clock` moves. Without `alarms` that clock never calls the deadline's stop. */
export function runDeadlineProbe(onStart, { alarms }) {
  const clock = createManualClock(), silent = { ...clock, arm: () => () => {} };
  return { clock, finished: runFixtureSuite({ cases: PROBE_CASES, clock: alarms ? clock : silent, onStart }) };
}

async function main() {
  await readHarnessInputs({ argv: process.argv.slice(2), env: process.env });
  const { cause, ...outcome } = await runFixtureSuite({ cases: FULL_CASES, clock: realClock });
  process.stdout.write(JSON.stringify({ ...outcome, status: cause === null ? "passed" : "failed", cause }) + "\n");
  return cause === null ? 0 : 1;
}
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main().catch(error => { process.stderr.write(JSON.stringify({ code: error.code ?? "runner_failed", message: error.message }) + "\n"); return 2; });
}
