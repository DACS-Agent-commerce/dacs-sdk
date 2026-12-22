import { once } from "node:events";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  appendObservation, closePilot, commit, openPilot, readRecovery, take,
} from "../../adapters/store/sqlite/pilot/commit.ts";

const [path, entry, role] = process.argv.slice(2);
const { scenario, cut } = JSON.parse(entry);
const resource = "wallet:w";
const grants = new WeakMap();
const interrupted = { claim: commit, takeover: take, observation: appendObservation }[scenario];

async function barrier(signal) {
  const reply = once(process, "message");
  process.send(signal);
  const [command] = await reply;
  if (command !== "CONTINUE") throw new Error("Unexpected barrier command");
}

// Runs a pilot call. If the schedule stops inside this call, the process reports the point and then blocks, so no
// rollback, result or later barrier can follow before the parent kills it. The wait is longer than the parent's 15 s
// limit for a worker, so only a worker whose parent has died outlasts it, and that worker exits.
async function runCall(call, db, input) {
  if (call !== interrupted) return call(db, input);
  const { watch } = await import("./stops.ts");
  const passed = [];
  return watch(db, () => call(db, input), point => {
    passed.push(point);
    if (point !== cut) return;
    process.send({ barrier: "HELD", call: call.name, passed });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20_000);
    process.exit(1);
  });
}

function recover() {
  const blocked = { barrier: "RECOVERED", kind: "blocked", unresolved: true };
  if (!existsSync(path) || !existsSync(path + ".highwater")) {
    return { ...blocked, reason: "missing-evidence" };
  }
  let db;
  try {
    db = openPilot(path);
  } catch (error) {
    return { ...blocked, reason: error.message };
  }
  try {
    return { ...blocked, view: readRecovery(db, resource) };
  } catch (error) {
    return { ...blocked, reason: "unreadable-evidence", cause: error.message };
  } finally {
    closePilot(db);
  }
}

function takeover(db) {
  const { resource: prior, head } = readRecovery(db, resource);
  const [previous] = head;
  if (prior?.holder !== "A" || prior.rev !== 1 || prior.generation !== 1 ||
      head.length !== 1 || previous.stream !== "s" || previous.rev !== 1 || previous.tail !== "h1") {
    return null;
  }
  return {
    requestKey: "k2", inputDigest: "d2", stream: previous.stream, expectedHeadRev: previous.rev,
    headTail: "h2", ticket: "t2", resource, expectedResource: prior, newHolder: "B",
  };
}

function transaction(db) {
  if (role === "B") return takeover(db);
  const initial = { expectedHeadRev: null, resource, expectedResource: null };
  if (role === "R") {
    return {
      ...initial, requestKey: "k3", inputDigest: "d3",
      stream: scenario === "Different streams compete" ? "r" : "s",
      headTail: "hR", ticket: "t2", newHolder: "R",
    };
  }
  if (role !== "A" && role !== "repeat") return null;
  const changed = role === "repeat" && scenario === "Request digest changes";
  return {
    ...initial, requestKey: "k1", inputDigest: changed ? "d2" : "d1",
    stream: "s", headTail: "h1", ticket: "t1", newHolder: "A",
  };
}

async function authorizeMockDispatch(db, right, { slot, holder, generation, resource, logPath }) {
  const grant = grants.get(right);
  if (!grant || grant.db !== db || grant.slot !== slot || slot !== resource ||
      grant.holder !== holder || grant.generation !== generation) {
    return { kind: "blocked" };
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    const current = db.prepare("SELECT rev, holder, generation FROM resources WHERE resource=?").get(resource);
    if (current?.rev !== grant.resourceRev || current.holder !== holder || current.generation !== generation) {
      return { kind: "stale-fence" };
    }
    // The marker belongs to the slot across generations, even if the append never happens.
    try {
      writeFileSync(join(dirname(logPath), slot + ".marker"), "", { flag: "wx" });
    } catch (error) {
      if (error.code === "EEXIST") return { kind: "slot-used" };
      return { kind: "blocked", reason: error.message };
    }
    await barrier("MARKED");
    try {
      appendFileSync(logPath, JSON.stringify({ slot, holder, generation }) + "\n");
    } catch (error) {
      return { kind: "blocked", reason: error.message };
    }
    return { kind: "dispatched" };
  } finally {
    db.exec("ROLLBACK");
  }
}

async function live(db) {
  const tx = transaction(db);
  if (!tx) return { kind: "blocked" };
  await barrier("BEFORE_COMMIT");
  const result = await runCall(role === "B" ? take : commit, db, tx);
  if (result.kind !== "fresh") return result;
  await barrier("COMMITTED");
  const { right, rev, resourceRev, generation } = result;
  const holder = tx.newHolder;
  const slot = tx.resource;
  grants.set(right, { db, slot, holder, resourceRev, generation });
  await barrier({ barrier: "GRANTED", kind: result.kind, rev, resourceRev, generation });
  await barrier("BEFORE_DISPATCH");
  const outcome = await authorizeMockDispatch(db, right, {
    slot, holder, generation, resource, logPath: join(dirname(path), "dispatch.log"),
  });
  const observation = {
    right, resource, generation, id: tx.requestKey,
    body: JSON.stringify({ slot, worker: holder, headRev: rev, outcome: "dispatched" }),
  };
  if (outcome.kind === "stale-fence" && scenario === "Old owner returns" && role === "A") {
    return { ...outcome, observation: appendObservation(db, observation) };
  }
  if (outcome.kind !== "dispatched") return outcome;
  await barrier("DISPATCHED");
  const recorded = await runCall(appendObservation, db, observation);
  if (recorded.kind !== "observed") return recorded;
  await barrier("OBSERVED");
}

await barrier("READY");
if (role === "recover") {
  process.send(recover());
} else {
  const db = openPilot(path);
  try {
    const refusal = await live(db);
    if (refusal) process.send(refusal);
  } finally {
    closePilot(db);
  }
}
