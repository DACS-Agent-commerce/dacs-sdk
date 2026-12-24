import { deepStrictEqual } from "node:assert";
import { fork, type ChildProcess } from "node:child_process";
import { on, once } from "node:events";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import { runGuardScenario } from "../../testkit/recovery/v1/model.js";
import {
  calls, checkSchedule, checkStarted, cuts, needSqlite, refusesReopen, type Cut, type Schedule,
} from "./schedule.js";
import { points, type Point } from "./stops.js";

type Pilot = typeof import("../../adapters/store/sqlite/pilot/commit.js");
const schedules: Schedule[] = JSON.parse(readFileSync(new URL("./schedules.json", import.meta.url), "utf8"));

// Validate the entire manifest before registering tests used by the JSON reporter.
checkSchedule(schedules);

const slot = "wallet:w";
const owners = {
  A: { rev: 1, tail: "h1", id: "k1", digest: "d1" },
  B: { rev: 2, tail: "h2", id: "k2", digest: "d2" },
  R: { rev: 1, tail: "hR", id: "k3", digest: "d3" },
};
type Owner = keyof typeof owners;
type State = { holder?: Owner; marked?: boolean; dispatched?: Owner; observed?: Owner };
type Fixture = { pilot: Pilot; path: string; dir: string; row: Schedule; children: ChildProcess[] };

function withStore<T>({ pilot, path }: Fixture, inspect: (db: ReturnType<Pilot["openPilot"]>) => T) {
  const db = pilot.openPilot(path);
  try {
    return inspect(db);
  } finally {
    pilot.closePilot(db);
  }
}

function readFile(path: string) {
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

function effects({ dir }: Fixture, { marked, dispatched }: State) {
  const marker = readFile(join(dir, slot + ".marker"));
  const log = readFile(join(dir, "dispatch.log"));
  expect(marker).toBe(marked || dispatched ? "" : null);
  const line = dispatched && { slot, holder: dispatched, generation: owners[dispatched].rev };
  expect(log).toBe(line ? JSON.stringify(line) + "\n" : null);
  return { marker, log };
}

function observation(worker: Owner) {
  const { rev, id } = owners[worker];
  const body = JSON.stringify({ slot, worker, headRev: rev, outcome: "dispatched" });
  return { generation: rev, id, body };
}

function snapshot(fixture: Fixture, state: State) {
  const { holder, observed } = state;
  const stream = holder === "R" && fixture.row.scenario === "Different streams compete" ? "r" : "s";
  const rev = holder ? owners[holder].rev : 0;
  const seq = 2 + rev + Number(Boolean(observed));
  const requests = holder === "B" ? [owners.A, owners.B] : holder ? [owners[holder]] : [];
  const rows = withStore(fixture, db => ({
    view: fixture.pilot.readRecovery(db, slot),
    requests: db.prepare("SELECT key, input_digest FROM requests ORDER BY key").all(),
    tickets: db.prepare("SELECT ticket, consumed_at FROM tickets ORDER BY ticket").all(),
    resources: db.prepare("SELECT count(*) AS total FROM resources").get(),
    sequence: db.prepare("SELECT seq FROM pilot_meta").all(),
  }));
  expect(rows).toEqual({
    view: {
      kind: "ok",
      resource: holder ? { rev, holder, generation: rev } : null,
      head: holder ? [{ stream, rev, tail: owners[holder].tail }] : [],
      observations: observed ? [observation(observed)] : [],
      highWater: seq,
    },
    requests: requests.map(({ id, digest }) => ({ key: id, input_digest: digest })),
    tickets: [
      { ticket: "t1", consumed_at: holder === "A" || holder === "B" ? 3 : null },
      { ticket: "t2", consumed_at: holder === "R" ? 3 : holder === "B" ? seq - Number(observed === "B") : null },
    ],
    resources: { total: holder ? 1 : 0 },
    sequence: [{ seq }],
  });
  return { ...rows, ...effects(fixture, state) };
}

const workerTimeout = 15_000;
const scheduleTimeout = 30_000;

function start(fixture: Fixture, role: Owner | "repeat" | "recover") {
  const child = fork(new URL("./worker.mjs", import.meta.url), [
    fixture.path, JSON.stringify(fixture.row), role,
  ], { execArgv: ["--experimental-strip-types"], timeout: workerTimeout, killSignal: "SIGKILL" });
  fixture.children.push(child);
  const messages = on(child, "message", { close: ["close"] });
  const exit = once(child, "exit");

  async function receive(): Promise<unknown> {
    const next = await messages.next();
    if (next.done) throw new Error(`${role} exited before its next signal: ${await exit}`);
    return next.value[0];
  }

  function resume() {
    child.send("CONTINUE");
  }

  async function advance(expected: unknown) {
    resume();
    expect(await receive()).toStrictEqual(expected);
  }

  async function stop(kill = false) {
    if (kill) {
      // A child its time limit has already signalled is not evidence of this kill.
      expect(child.killed).toBe(false);
      expect(child.kill("SIGKILL")).toBe(true);
    }
    expect(await exit).toEqual(kill ? [null, "SIGKILL"] : [0, null]);
    expect((await messages.next()).done).toBe(true);
  }

  async function end() {
    resume();
    await stop();
  }

  async function prepare() {
    expect(await receive()).toBe("READY");
    await advance("BEFORE_COMMIT");
  }

  async function refuse(kind: string) {
    await advance({ kind });
    await stop();
  }

  return { receive, resume, advance, stop, end, prepare, refuse };
}

type Worker = ReturnType<typeof start>;

async function grant(worker: Worker, owner: Owner) {
  const { rev } = owners[owner];
  const result = await worker.receive();
  deepStrictEqual(result, { barrier: "GRANTED", kind: "fresh", rev, resourceRev: rev, generation: rev });
  return result;
}

async function pause(fixture: Fixture, owner: Owner) {
  const worker = start(fixture, owner);
  await worker.prepare();
  await worker.advance("COMMITTED");
  worker.resume();
  const result = await grant(worker, owner);
  await worker.advance("BEFORE_DISPATCH");
  return { worker, result };
}

async function finish(worker: Worker) {
  await worker.advance("MARKED");
  await worker.advance("DISPATCHED");
  await worker.advance("OBSERVED");
  await worker.end();
}

function completed(holder: Owner) {
  return { holder, dispatched: holder, observed: holder };
}

async function recover(fixture: Fixture, evidence: object) {
  const worker = start(fixture, "recover");
  expect(await worker.receive()).toBe("READY");
  await worker.advance({ barrier: "RECOVERED", kind: "blocked", unresolved: true, ...evidence });
  await worker.stop();
}

async function crash(fixture: Fixture, cut: Cut) {
  const old = fixture.row.scenario === "New owner stops" ? await pause(fixture, "A") : null;
  const owner = old ? "B" : "A";
  if (old) snapshot(fixture, { holder: "A" });
  const worker = start(fixture, owner);
  await worker.prepare();
  const state: State = old ? { holder: "A" } : {};
  for (const barrier of cuts) {
    if (barrier === "GRANTED") {
      worker.resume();
      await grant(worker, owner);
    } else if (barrier !== "BEFORE_COMMIT") {
      await worker.advance(barrier);
    }
    if (barrier === "COMMITTED") state.holder = owner;
    if (barrier === "MARKED") state.marked = true;
    if (barrier === "DISPATCHED") state.dispatched = owner;
    if (barrier === "OBSERVED") state.observed = owner;
    if (barrier === cut) break;
  }
  await worker.stop(true);
  const stopped = snapshot(fixture, state);
  await recover(fixture, { view: stopped.view });
  expect(snapshot(fixture, state)).toEqual(stopped);
  if (old) {
    if (cut === "BEFORE_COMMIT") await old.worker.stop(true);
    else await old.worker.refuse("stale-fence");
    expect(snapshot(fixture, state)).toEqual(stopped);
  }
}

// Reads every file by name without opening the database. SQLite may drop or keep its own journal at the next open.
function filesOnDisk({ dir }: Fixture) {
  const names = readdirSync(dir).filter(name => name !== "pilot-journal");
  return Object.fromEntries(names.map(name => [name, readFileSync(join(dir, name), "latin1")]));
}

// What a stop leaves beside the unchanged database, given the sequence that never committed.
function counterFiles(point: Point, next: string) {
  if (point === "C4") return { "pilot.highwater.tmp": "" };
  if (point === "C5") return { "pilot.highwater.tmp": next };
  return point === "C6" || point === "C7" ? { "pilot.highwater": next } : {};
}

// Pauses the owner whose next pilot call is the one to interrupt.
async function approach(fixture: Fixture) {
  const { scenario } = fixture.row;
  if (scenario === "observation") {
    const { worker } = await pause(fixture, "A");
    await worker.advance("MARKED");
    await worker.advance("DISPATCHED");
    return worker;
  }
  // The previous owner is gone before the takeover starts, so no other process holds the store open.
  if (scenario === "takeover") await (await pause(fixture, "A")).worker.stop(true);
  const worker = start(fixture, scenario === "takeover" ? "B" : "A");
  await worker.prepare();
  return worker;
}

async function interrupt(fixture: Fixture, point: Point) {
  const { scenario } = fixture.row;
  const worker = await approach(fixture);
  const state: State = scenario === "claim" ? {} : { holder: "A" };
  if (scenario === "observation") state.dispatched = "A";
  const before = snapshot(fixture, state);
  const stopped = { ...filesOnDisk(fixture), ...counterFiles(point, String(before.view.highWater + 1)) };
  const passed = points.slice(0, points.indexOf(point) + 1);
  await worker.advance({ barrier: "HELD", call: calls[scenario], passed });
  await worker.stop(true);
  // SQLite removes its journal at COMMIT and at ROLLBACK, so finding one shows that neither had happened.
  // At C1 there is none, because nothing has been written yet.
  expect(existsSync(fixture.path + "-journal")).toBe(point !== "C1");
  expect(filesOnDisk(fixture)).toEqual(stopped);
  // The recovery worker must be the first to open the store. After a refusal nothing opens it again.
  if (refusesReopen(point)) {
    await recover(fixture, { reason: "restored-file" });
  } else {
    await recover(fixture, { view: before.view });
    expect(snapshot(fixture, state)).toEqual(before);
  }
  expect(filesOnDisk(fixture)).toEqual(stopped);
}

async function compete(fixture: Fixture) {
  const a = start(fixture, "A");
  const rival = start(fixture, "R");
  await Promise.all([a.prepare(), rival.prepare()]);
  a.resume();
  rival.resume();
  const [first, second] = await Promise.all([a.receive(), rival.receive()]);
  const sameStream = fixture.row.scenario === "Same stream competes";
  const refusal = { kind: sameStream ? "stale" : "stale-fence" };
  const winner = first === "COMMITTED" ? "A" : "R";
  expect([first, second]).toStrictEqual(winner === "A" ? ["COMMITTED", refusal] : [refusal, "COMMITTED"]);
  const live = winner === "A" ? a : rival;
  const loser = winner === "A" ? rival : a;
  await loser.stop();
  live.resume();
  await grant(live, winner);
  await live.advance("BEFORE_DISPATCH");
  await finish(live);
  snapshot(fixture, completed(winner));
}

async function oldOwner(fixture: Fixture, first: Awaited<ReturnType<typeof pause>>) {
  const { worker: next } = await pause(fixture, "B");
  const before = snapshot(fixture, { holder: "B" });
  const current = before.view.resource;
  if (!current) throw new Error("Missing takeover");
  const guard = runGuardScenario({
    kind: "fence", savedGeneration: first.result.generation, currentGeneration: current.generation, writeOwner: "A",
  });
  expect(guard).toEqual({ outcome: "refused", writes: 0, enrollments: 0 });
  await first.worker.advance({ kind: "stale-fence", observation: { kind: "stale-fence" } });
  await first.worker.stop();
  expect(snapshot(fixture, { holder: "B" })).toEqual(before);
  await finish(next);
  snapshot(fixture, completed("B"));
}

async function restore(fixture: Fixture, first: Worker) {
  await first.stop(true);
  const saved = join(fixture.dir, "saved");
  copyFileSync(fixture.path, saved);
  const { worker } = await pause(fixture, "B");
  await finish(worker);
  const state = completed("B");
  const before = snapshot(fixture, state);
  copyFileSync(saved, fixture.path);
  await recover(fixture, { reason: "restored-file" });
  expect(readFileSync(fixture.path)).toEqual(readFileSync(saved));
  expect(readFileSync(fixture.path + ".highwater", "utf8")).toBe("5");
  expect(effects(fixture, state)).toEqual({ marker: before.marker, log: before.log });
}

async function run(fixture: Fixture) {
  const { scenario, cut } = fixture.row;
  const barrier = cuts.find(name => name === cut);
  if (barrier) return crash(fixture, barrier);
  const point = points.find(name => name === cut);
  if (point) return interrupt(fixture, point);
  if (scenario === "Same stream competes" || scenario === "Different streams compete") return compete(fixture);
  const first = await pause(fixture, "A");
  snapshot(fixture, { holder: "A" });
  if (scenario === "Old owner returns") return oldOwner(fixture, first);
  if (scenario === "Old database returns") return restore(fixture, first.worker);
  await finish(first.worker);
  const before = snapshot(fixture, completed("A"));
  if (scenario === "First owner finishes") return;
  if (scenario === "Used slot changes owner") {
    const { worker } = await pause(fixture, "B");
    await worker.refuse("slot-used");
    snapshot(fixture, { ...completed("A"), holder: "B" });
    return;
  }
  const repeat = start(fixture, "repeat");
  await repeat.prepare();
  await repeat.refuse(scenario === "Same request repeats" ? "duplicate" : "conflict");
  expect(snapshot(fixture, completed("A"))).toEqual(before);
}

const started: string[] = [];
afterAll(() => {
  // A row that was skipped, filtered out or never registered leaves no failure of its own.
  if (process.env.CI) checkStarted(started);
});

for (const row of schedules) {
  test(row.id, async ({ skip }) => {
    needSqlite(skip);
    started.push(row.id);
    const pilot = await import("../../adapters/store/sqlite/pilot/commit.js");
    const dir = mkdtempSync(join(tmpdir(), "pilot-crash-"));
    const fixture: Fixture = { pilot, dir, path: join(dir, "pilot"), row, children: [] };
    try {
      withStore(fixture, db => {
        pilot.seedTicket(db, "t1");
        pilot.seedTicket(db, "t2");
      });
      snapshot(fixture, {});
      await run(fixture);
    } finally {
      await Promise.all(fixture.children.map(async child => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const exit = once(child, "exit");
        child.kill("SIGKILL");
        await exit;
      }));
      rmSync(dir, { recursive: true, force: true });
    }
  }, scheduleTimeout);
}
