// Runs the real runner over a stalled case on a clock that only two commands move, and watches from outside whether it stops.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { connect } from "node:net";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { installedConsumers, ownPreloads } from "./child-launchers.mjs";
import { HARNESS_RUN_TIMEOUT_MS } from "./deadline.mjs";
import { readPublished, RUN_KINDS, unmarkedFiles } from "./published-records.mjs";
import { alive } from "./records.mjs";
import { endRemaining, runDeadlineProbe } from "./run.mjs";

const entry = fileURLToPath(import.meta.url), STALL_WAIT_MS = 45_000, WATCHDOG_MS = 30_000, QUIET_MS = 500, POLL_MS = 100;
const COMMANDS = Object.freeze({ "before-deadline": HARNESS_RUN_TIMEOUT_MS - 1, "reach-deadline": HARNESS_RUN_TIMEOUT_MS });
const refused = port => new Promise(done => connect(port, "127.0.0.1").once("error", () => done(true)).once("connect", function () { this.destroy(); done(false); }));

/** The runner stops at the deadline and not a millisecond earlier. With `stop: false` the probe's clock never calls the runner's alarm. */
export async function probeWholeRunDeadline({ stop = true } = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== "NODE_TEST_CONTEXT" && !name.startsWith("RELEASE_FIXTURE_")));
  const { kit: kitConsumer, client: clientConsumer } = installedConsumers();
  const child = fork(entry, [stop ? "stop" : "no-stop", kitConsumer, clientConsumer], { env, execArgv: ownPreloads(), stdio: ["ignore", "ignore", "pipe", "ipc"] }), exited = new Promise(done => child.once("exit", done));
  const messages = [], next = async (wait, from = messages.length) => {
    for (const until = Date.now() + wait; messages.length <= from && Date.now() < until; await sleep(POLL_MS)) if (child.exitCode !== null) break;
    return messages[from] ?? null;
  };
  let stderr = "", started, stalled;
  child.stderr.on("data", chunk => { stderr += chunk; });
  child.on("message", message => messages.push(message));
  const observe = async () => {
    started = await next(STALL_WAIT_MS, 0);
    assert.ok(started, stderr);
    const file = join(started.scratch, "stalled.json");
    for (const until = Date.now() + STALL_WAIT_MS; !existsSync(file); await sleep(POLL_MS)) assert.ok(Date.now() < until && child.exitCode === null, "not stalled: " + JSON.stringify([child.exitCode, messages]) + stderr);
    stalled = JSON.parse(readFileSync(file, "utf8"));
    child.send("before-deadline");
    assert.deepEqual(await next(WATCHDOG_MS, 1), { moved: "before-deadline" });
    await sleep(QUIET_MS);
    assert.ok(stalled.pids.every(alive) && !existsSync(join(started.evidence, "runs")), "stopped before the deadline");
    child.send("reach-deadline");
    assert.deepEqual(await next(WATCHDOG_MS, 2), { moved: "reach-deadline" });
    const finished = await next(WATCHDOG_MS, 3);
    if (!finished) return { stopped: false };
    await exited;
    return { stopped: true, outcome: finished, exitCode: child.exitCode, records: await readPublished(started.evidence, started.runId), cases: finished.files,
      unmarked: unmarkedFiles(started.evidence), left: stalled.pids.filter(alive), portClosed: await refused(stalled.port), scratchGone: !existsSync(started.scratch) && !existsSync(stalled.directory) };
  };
  // Reached also when the runner did not stop: end its test file, whose own handler ends the children, and then the runner.
  const cleanUp = async () => {
    try {
      const [file, kit, node] = stalled?.pids ?? [];
      if (file && alive(file)) {
        process.kill(file, "SIGTERM");
        for (const until = Date.now() + WATCHDOG_MS / 3; alive(file) && Date.now() < until; await sleep(POLL_MS));
        for (const pid of [-(kit ?? 0), node, file]) try { if (pid) process.kill(pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
      }
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      await exited;
      // A runner without its stop can have started its second test file before it was killed. That file still writes its result, and is
      // registered like every process of the run. A process that stays keeps the folders and fails the probe.
      if (started && existsSync(started.control)) await endRemaining(started.control);
      const until = Date.now() + WATCHDOG_MS / 3, left = () => (stalled?.pids ?? []).filter(alive);
      while (left().length > 0 && Date.now() < until) await sleep(POLL_MS);
      assert.deepEqual(left(), [], "processes of the probe are still running after SIGKILL");
      for (const path of started ? [started.scratch, started.evidence] : []) rmSync(path, { recursive: true, force: true });
    }
  };
  // The first failure is the one reported: a failed clean-up never takes the place of the error of the run.
  const failures = [];
  const result = await observe().catch(error => { failures.push(error); });
  await cleanUp().catch(error => { failures.push(error); });
  if (failures.length > 0) throw failures[0];
  return result;
}

/** Runs the probe with and without the runner's stop. */
export async function assertWholeRunDeadline() {
  const { outcome, records, ...ended } = await probeWholeRunDeadline();
  assert.deepEqual(ended, { stopped: true, exitCode: 1, cases: ["deadline-probe-case.mjs"], unmarked: [], left: [], portClosed: true, scratchGone: true });
  assert.equal(outcome.cause, "harness_timeout");
  assert.deepEqual(records.map(({ kind, status, authority, cause }) => ({ kind, status, authority, cause })),
    RUN_KINDS.map(kind => ({ kind, status: "failed", authority: "fixture", cause: "harness_timeout" })));
  assert.deepEqual(await probeWholeRunDeadline({ stop: false }), { stopped: false });
}

if (process.argv[1] === entry) {
  const [mode, kit, client] = process.argv.slice(2);
  const { clock, finished } = runDeadlineProbe(started => {
    // The probe installs nothing. Its run uses the consumers of the run that started it.
    const installed = join(started.scratch, "installed");
    mkdirSync(installed);
    symlinkSync(kit, join(installed, "consumer-with-native"));
    symlinkSync(client, join(installed, "consumer-without-native"));
    process.send(started);
  }, { alarms: mode === "stop" });
  const commands = Object.keys(COMMANDS);
  process.on("message", command => {
    // Each command counts once and in its order. Anything else ends the probe.
    if (command !== commands.shift()) process.exit(3);
    clock.set(COMMANDS[command]);
    process.send({ moved: command });
  });
  const { cause, files } = await finished;
  process.send({ cause, files }, () => process.exit(cause === null ? 0 : 1));
}
