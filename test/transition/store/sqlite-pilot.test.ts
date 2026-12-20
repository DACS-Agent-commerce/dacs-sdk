import assert from "node:assert/strict";
import { once } from "node:events";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { it } from "vitest";
import {
  appendObservation, closePilot, commit, openPilot, readRecovery, seedTicket, take,
} from "../../../packages/adapters/store/sqlite/pilot/commit.js";
import type { RecoveryState, Revision } from "../../../packages/contracts/src/recovery/v1/types.js";
import { runGuardScenario } from "../../../packages/testkit/recovery/v1/model.js";

type Db = ReturnType<typeof openPilot>;
type Fixture = { path: string; open: () => Db; close: () => void; setup: (...tickets: string[]) => void };
const test = it.extend<{ file: Fixture }>({
  file: async ({ skip }, use) => {
    if (!isBuiltin("node:sqlite")) skip("node:sqlite unavailable on this Node");
    const dir = mkdtempSync(join(tmpdir(), "sqlite-pilot-"));
    const path = join(dir, "trial.db");
    const connections: Db[] = [];
    function open() {
      const db = openPilot(path);
      connections.push(db);
      return db;
    }
    function close() {
      for (const db of connections.splice(0)) closePilot(db);
    }
    function setup(...tickets: string[]) {
      const db = open();
      for (const ticket of tickets) seedTicket(db, ticket);
      close();
    }
    try {
      await use({ path, open, close, setup });
    } finally {
      try { close(); } finally { rmSync(dir, { recursive: true, force: true }); }
    }
  },
});

const resource = "wallet:w";
const first: Revision = 1;
const a = { requestKey: "k1", inputDigest: "d1", stream: "s", expectedHeadRev: null, headTail: "h1",
  ticket: "t1", resource, expectedResource: null, newHolder: "A" };
const rival = { ...a, requestKey: "k3", inputDigest: "d3", stream: "r", headTail: "hR", ticket: "t2", newHolder: "R" };
const owner = { rev: first, holder: "A", generation: first };
const b = { ...a, requestKey: "k2", inputDigest: "d2", expectedHeadRev: first, headTail: "h2",
  ticket: "t2", expectedResource: owner, newHolder: "B" };
const observation = { resource, generation: first, id: "o1", body: "unknown" };
const fenced = { kind: "stale-fence" };
const blocked = { kind: "blocked", reason: "ticket-unavailable" };
const refused = { outcome: "refused", writes: 0, enrollments: 0 };

function snapshot(db: Db, path: string) {
  function rows(table: string, order: string = "1") {
    return db.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all().map(row => Object.values(row));
  }
  return {
    requests: rows("requests"), heads: rows("heads"), resources: rows("resources"),
    tickets: rows("tickets"), observations: rows("observations", "1,2,3"), meta: rows("pilot_meta"),
    counter: readFileSync(path + ".highwater", "utf8"),
  };
}

function reopened(file: Fixture) {
  file.close();
  return snapshot(file.open(), file.path);
}

function claim(db: Db) {
  const result = commit(db, a);
  assert(result.kind === "fresh");
  return result.right;
}

const contender = `
  const { parentPort, workerData: { url, path, tx } } = require("node:worker_threads");
  import(url).then(({ openPilot, closePilot, commit }) => {
    const db = openPilot(path);
    parentPort.once("message", () => {
      try {
        const { kind, rev, resourceRev, generation, right } = commit(db, tx);
        parentPort.postMessage({ kind, rev, resourceRev, generation, granted: Boolean(right) });
      } finally { closePilot(db); }
    });
    parentPort.postMessage("ready");
  });
`;

test("two connections competing for one wallet slot produce one durable winner", async ({ file }) => {
  file.setup("t1", "t2");
  const url = pathToFileURL(resolve("packages/adapters/store/sqlite/pilot/commit.ts")).href;
  const workers: Worker[] = [];
  try {
    for (const tx of [a, rival]) {
      workers.push(new Worker(contender, { eval: true, execArgv: ["--experimental-strip-types"],
        workerData: { url, path: file.path, tx } }));
    }
    await Promise.all(workers.map(async worker => assert.deepEqual(await once(worker, "message"), ["ready"])));
    const replies = workers.map(async worker => {
      const [[reply], [code]] = await Promise.all([once(worker, "message"), once(worker, "exit")]);
      assert.equal(code, 0);
      return reply;
    });
    for (const worker of workers) worker.postMessage("go");
    const results = await Promise.all(replies);
    const winner = results[0].kind === "fresh" ? a : rival;
    assert.deepEqual(results.find(r => r.kind === "fresh"),
      { kind: "fresh", rev: 1, resourceRev: 1, generation: 1, granted: true });
    assert.deepEqual(results.find(r => r.kind === "stale-fence"),
      { kind: "stale-fence", rev: undefined, resourceRev: undefined, generation: undefined, granted: false });
    const db = file.open();
    assert.deepEqual(snapshot(db, file.path), {
      resources: [[resource, 1, winner.newHolder, 1]], heads: [[winner.stream, 1, winner.headTail]],
      requests: [[winner.requestKey, winner.inputDigest]], observations: [], meta: [[3]], counter: "3",
      tickets: [["t1", winner === a ? 3 : null], ["t2", winner === rival ? 3 : null]],
    });
    assert.deepEqual(readRecovery(db, resource), { kind: "ok", resource: { ...owner, holder: winner.newHolder },
      head: [{ stream: winner.stream, rev: 1, tail: winner.headTail }], observations: [], highWater: 3 });
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
  }
});

test("changed input under the same key conflicts before head and ticket checks", ({ file }) => {
  file.setup("t1");
  const db = file.open();
  claim(db);
  const before = snapshot(db, file.path);
  assert.deepEqual(commit(file.open(), { ...a, inputDigest: "d2" }), { kind: "conflict" });
  assert.deepEqual(reopened(file), before);
});

test("a duplicate returns no right even with a stale head and spent ticket", ({ file }) => {
  file.setup("t1");
  const db = file.open();
  claim(db);
  const before = snapshot(db, file.path);
  assert.deepEqual(commit(file.open(), a), { kind: "duplicate" });
  assert.deepEqual(reopened(file), before);
});

test("a stale generation refuses takeover without consuming the new ticket", ({ file }) => {
  file.setup("t1", "t2", "t3");
  const db = file.open();
  claim(db);
  const next = commit(db, b);
  assert(next.kind === "fresh");
  const before = snapshot(db, file.path);
  assert.deepEqual(before.resources, [[resource, 2, "B", 2]]);
  assert.deepEqual(before.tickets, [["t1", 4], ["t2", 5], ["t3", null]]);
  assert.deepEqual(runGuardScenario({ kind: "fence", savedGeneration: 1, currentGeneration: 2, writeOwner: "A" }), refused);
  assert.deepEqual(take(db, { ...a, requestKey: "k4", expectedHeadRev: 2, ticket: "t3",
    expectedResource: { rev: 2, holder: "B", generation: 1 } }), fenced);
  assert.deepEqual(reopened(file), before);
});

test("a failure after spending the ticket rolls back the entire claim", ({ file }) => {
  file.setup("t1");
  const db = file.open();
  const before = snapshot(db, file.path);
  db.exec("CREATE TEMP TRIGGER stop BEFORE INSERT ON requests BEGIN SELECT RAISE(ABORT, 'stop claim'); END");
  assert.throws(() => commit(db, a), /stop claim/);
  assert.deepEqual(reopened(file), before);
  const retry = file.open();
  assert.deepEqual(commit(retry, { ...a, ticket: "missing" }), blocked);
  claim(retry);
});

test("a consumed ticket cannot be issued again", ({ file }) => {
  file.setup("T");
  const db = file.open();
  assert.equal(commit(db, { ...a, ticket: "T" }).kind, "fresh");
  const before = snapshot(db, file.path);
  assert.deepEqual(before.tickets, [["T", 2]]);
  assert.deepEqual(runGuardScenario({ kind: "enrollment", ticketId: "T", uses: 1 }), refused);
  assert.deepEqual(commit(db, { ...rival, resource: "wallet:other", ticket: "T" }), blocked);
  assert.throws(() => seedTicket(db, "T"), /UNIQUE/);
  assert.deepEqual(reopened(file), before);
});

test("a right cannot survive JSON, copying, another handle or reopening", ({ file }) => {
  file.setup("t1");
  const db = file.open();
  const right = claim(db);
  const before = snapshot(db, file.path);
  assert.equal(JSON.stringify(right), "{}");
  for (const copy of [JSON.parse(JSON.stringify(right)), { ...right }]) {
    assert.deepEqual(appendObservation(db, { ...observation, right: copy }), fenced);
  }
  assert.deepEqual(appendObservation(file.open(), { ...observation, right }), fenced);
  assert.deepEqual(appendObservation(db, { ...observation, right, resource: "other" }), fenced);
  assert.deepEqual(appendObservation(db, { ...observation, right, generation: 2 }), fenced);
  file.close();
  assert.deepEqual(appendObservation(file.open(), { ...observation, right }), fenced);
  assert.deepEqual(reopened(file), before);
});

test("absent and spent tickets block both a free slot and an otherwise valid takeover", ({ file }) => {
  file.setup("T");
  const db = file.open();
  assert.equal(commit(db, { ...a, ticket: "T" }).kind, "fresh");
  const before = snapshot(db, file.path);
  for (const ticket of ["missing", "T"]) {
    assert.deepEqual(commit(file.open(), { ...rival, resource: "wallet:other", ticket }), blocked);
    assert.deepEqual(reopened(file), before);
    assert.deepEqual(take(file.open(), { ...b, ticket }), blocked);
    assert.deepEqual(reopened(file), before);
  }
});

test("takeover fences the old right and restoring an earlier database blocks recovery", ({ file }) => {
  file.setup("t1", "t2");
  const saved = file.path + ".saved";
  copyFileSync(file.path, saved);
  const original = file.open();
  const old = claim(original);
  const db = file.open();
  const { resource: current, head } = readRecovery(db, resource);
  assert.deepEqual(current, owner);
  assert.deepEqual(head, [{ stream: "s", rev: 1, tail: "h1" }]);
  assert(current && head[0]);
  const transfer = { ...b, expectedHeadRev: head[0].rev, expectedResource: current };
  const before = snapshot(db, file.path);
  for (const change of [{ rev: 2 }, { holder: "R" }]) {
    assert.deepEqual(take(db, { ...transfer, expectedResource: { ...current, ...change } }), fenced);
    assert.deepEqual(snapshot(db, file.path), before);
  }
  const next = take(db, transfer);
  assert(next.kind === "fresh");
  assert.deepEqual(next, { kind: "fresh", rev: 2, resourceRev: 2, generation: 2, right: next.right });
  assert.deepEqual(appendObservation(original, { ...observation, right: old }), fenced);
  const entry = { ...observation, generation: 2 };
  assert.deepEqual(appendObservation(db, { ...entry, right: next.right }), { kind: "observed" });
  file.close();
  const recovery = readRecovery(file.open(), resource);
  assert.deepEqual(recovery, { kind: "ok", resource: { rev: 2, holder: "B", generation: 2 },
    head: [{ stream: "s", rev: 2, tail: "h2" }], observations: [{ generation: 2, id: "o1", body: "unknown" }], highWater: 5 });
  const expected: RecoveryState = "unresolved";
  assert.equal("right" in recovery || "settled" in recovery, false, `unknown evidence must remain ${expected}`);
  file.close();
  copyFileSync(saved, file.path);
  assert.throws(file.open, /restored-file/);
  assert.equal(readFileSync(file.path + ".highwater", "utf8"), "5");
});

test("opening requires complete matching counter evidence", ({ file }) => {
  const db = file.open();
  assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "delete");
  assert.equal(db.prepare("PRAGMA synchronous").get()?.synchronous, 2);
  const timeout = db.prepare("PRAGMA busy_timeout").get()?.timeout;
  assert(typeof timeout === "number" && timeout > 0 && timeout < 60000);
  assert.deepEqual(readRecovery(db, resource), { kind: "ok", resource: null, head: [], observations: [], highWater: 0 });
  const counter = file.path + ".highwater";
  assert.equal(readFileSync(counter, "utf8"), "0");
  file.close();
  for (const value of ["", "00", "1", "unknown"]) {
    writeFileSync(counter, value);
    assert.throws(file.open, /restored-file/);
    assert.equal(readFileSync(counter, "utf8"), value);
  }
  rmSync(counter);
  assert.throws(file.open, /restored-file/);
});

test("malformed fields and invalid transfers fail before the transaction begins", ({ file }) => {
  const db = file.open();
  db.exec("BEGIN");
  for (const change of [{ ticket: "" }, { headTail: "" }, { expectedHeadRev: -1 }, { extra: 1 },
    { expectedResource: { ...owner, generation: 1.5 } }, { expectedResource: { ...owner, rev: 2 ** 53 } },
    { expectedResource: { ...owner, holder: "" } }, { expectedResource: owner }]) {
    assert.throws(() => commit(db, { ...a, ...change }), TypeError);
  }
  assert.throws(() => take(db, a), TypeError);
  db.exec("ROLLBACK");
});

test("head expectations check absence in both directions and precede the slot guard", ({ file }) => {
  file.setup("t1", "t2");
  const db = file.open();
  assert.deepEqual(commit(db, { ...a, expectedHeadRev: 1 }), { kind: "stale" });
  claim(db);
  const before = snapshot(db, file.path);
  assert.deepEqual(commit(db, { ...rival, stream: "s" }), { kind: "stale" });
  assert.deepEqual(take(db, { ...b, expectedHeadRev: 0, ticket: "missing" }), { kind: "stale" });
  assert.deepEqual(reopened(file), before);
});

test("a lost ticket or head update rolls back the takeover", ({ file }) => {
  file.setup("t1", "t2");
  const db = file.open();
  claim(db);
  const before = snapshot(db, file.path);
  for (const [table, result] of [["tickets", blocked], ["heads", { kind: "stale" }]] as const) {
    const other = file.open();
    other.exec(`CREATE TEMP TRIGGER stop BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(IGNORE); END`);
    assert.deepEqual(take(other, b), result);
    assert.deepEqual(reopened(file), before);
  }
});

test("an unfinished counter write blocks recovery and live handles", ({ file }) => {
  const db = file.open();
  writeFileSync(file.path + ".highwater.tmp", "");
  assert.throws(() => seedTicket(db, "t1"), /restored-file/);
  file.close();
  assert.throws(file.open, /restored-file/);
});

test("a failed commit after counter publication blocks all further use", ({ file }) => {
  file.setup("t1", "t2");
  const db = file.open();
  const right = claim(db);
  const before = snapshot(db, file.path);
  db.exec(`
    CREATE TABLE pending (missing TEXT REFERENCES tickets(ticket) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER stop AFTER INSERT ON requests BEGIN INSERT INTO pending VALUES ('missing'); END;
  `);
  assert.throws(() => take(db, b), /FOREIGN KEY/);
  assert.deepEqual(snapshot(db, file.path), { ...before, counter: "4" });
  assert.throws(() => readRecovery(db, resource), /restored-file/);
  assert.throws(() => appendObservation(db, { ...observation, right }), /restored-file/);
  assert.throws(() => commit(db, a), /restored-file/);
  assert.throws(() => seedTicket(db, "t3"), /restored-file/);
  file.close();
  assert.throws(file.open, /restored-file/);
});

test("observation errors preserve the ordered recovery snapshot", ({ file }) => {
  file.setup("t1", "t2", "t3");
  const db = file.open();
  const right = claim(db);
  const other = commit(db, { ...rival, resource: "wallet:other", ticket: "t3" });
  assert(other.kind === "fresh");
  assert.deepEqual(appendObservation(db, { ...observation, resource: "wallet:other", right: other.right }), { kind: "observed" });
  for (const id of ["z", "a"]) assert.deepEqual(appendObservation(db, { ...observation, right, id }), { kind: "observed" });
  const next = take(db, b);
  assert(next.kind === "fresh");
  const entry = { ...observation, right: next.right, generation: 2, id: "a" };
  assert.deepEqual(appendObservation(db, entry), { kind: "observed" });
  const before = snapshot(db, file.path);
  assert.throws(() => appendObservation(db, entry), /UNIQUE/);
  assert.deepEqual(reopened(file), before);
  assert.deepEqual(readRecovery(file.open(), resource), { kind: "ok", resource: { rev: 2, holder: "B", generation: 2 },
    head: [{ stream: "r", rev: 1, tail: "hR" }, { stream: "s", rev: 2, tail: "h2" }],
    observations: [{ generation: 1, id: "a", body: "unknown" }, { generation: 1, id: "z", body: "unknown" },
      { generation: 2, id: "a", body: "unknown" }], highWater: 10 });
});

test("embedded zero bytes remain distinct in request comparisons and readback", ({ file }) => {
  file.setup("t1");
  const db = file.open();
  const tx = { ...a, inputDigest: "d\0a", headTail: "h\0a", newHolder: "A\0a" };
  const result = commit(db, tx);
  assert(result.kind === "fresh");
  assert.deepEqual(commit(db, tx), { kind: "duplicate" });
  assert.deepEqual(commit(db, { ...tx, inputDigest: "d" }), { kind: "conflict" });
  const recovery = readRecovery(db, resource);
  assert.equal(recovery.resource?.holder, tx.newHolder);
  assert.equal(recovery.head[0]?.tail, tx.headTail);
});

test("a changed digest containing a lone surrogate conflicts before other guards", ({ file }) => {
  file.setup("t1", "t2");
  const db = file.open();
  claim(db);
  const before = snapshot(db, file.path);
  assert.deepEqual(commit(db, { ...a, inputDigest: "d\ud800" }), { kind: "conflict" });
  assert.deepEqual(reopened(file), before);
});

test("reopened request keys and digests distinguish exact code units", ({ file }) => {
  file.setup("t1");
  const tx = { ...a, requestKey: "k\udc00", inputDigest: "d\ud800" };
  assert.equal(commit(file.open(), tx).kind, "fresh");
  file.close();
  const db = file.open();
  assert.deepEqual(commit(db, tx), { kind: "duplicate" });
  for (const suffix of ["\ufffd", "\ud801", "\ue000d800", "\ud800\udc00"]) {
    assert.deepEqual(commit(db, { ...tx, inputDigest: "d" + suffix }), { kind: "conflict" });
  }
  assert.deepEqual(commit(db, { ...tx, requestKey: "k\ufffd" }), { kind: "stale" });
});

test("only the exact seeded ticket can be consumed once", ({ file }) => {
  const ticket = "t\ud800";
  file.setup(ticket);
  const db = file.open();
  assert.throws(() => seedTicket(db, ticket), /UNIQUE/);
  assert.deepEqual(commit(db, { ...a, ticket: "t\ufffd" }), blocked);
  assert.equal(commit(db, { ...a, ticket }).kind, "fresh");
  assert.deepEqual(take(db, { ...b, ticket }), blocked);
});

test("head lookup and revision updates preserve stream and tail code units", ({ file }) => {
  const stream = "s\ud800";
  file.setup("t1", "t2");
  const db = file.open();
  assert.equal(commit(db, { ...a, stream, headTail: "h\udc00" }).kind, "fresh");
  assert.deepEqual(readRecovery(db, resource).head, [{ stream, rev: 1, tail: "h\udc00" }]);
  assert.deepEqual(take(db, { ...b, stream: "s\ufffd" }), { kind: "stale" });
  assert.equal(take(db, { ...b, stream, headTail: "h\ud801" }).kind, "fresh");
  file.close();
  assert.deepEqual(readRecovery(file.open(), resource).head, [{ stream, rev: 2, tail: "h\ud801" }]);
});

test("takeover compares the exact resource and predecessor after reopening", ({ file }) => {
  const slot = "slot\ud800";
  const holder = "A\udc00";
  file.setup("t1", "t2");
  assert.equal(commit(file.open(), { ...a, resource: slot, newHolder: holder }).kind, "fresh");
  file.close();
  const db = file.open();
  assert.deepEqual(readRecovery(db, slot).resource, { ...owner, holder });
  const tx = { ...b, resource: slot, expectedResource: { ...owner, holder }, newHolder: "B\ud801" };
  assert.deepEqual(take(db, { ...tx, resource: "slot\ufffd" }), fenced);
  assert.deepEqual(take(db, { ...tx, expectedResource: { ...owner, holder: "A\ufffd" } }), fenced);
  assert.equal(take(db, tx).kind, "fresh");
  assert.equal(readRecovery(db, slot).resource?.holder, tx.newHolder);
});

test("observation rights, unique IDs and ordered bodies preserve exact strings", ({ file }) => {
  const slot = "slot\udc00";
  file.setup("t1");
  const db = file.open();
  const result = commit(db, { ...a, resource: slot });
  assert(result.kind === "fresh");
  const entry = { ...observation, resource: slot, right: result.right };
  assert.deepEqual(appendObservation(db, { ...entry, resource: "slot\ufffd" }), fenced);
  const rows = ["\ud800", "\udc00", "\ue000d800", "\ufffd", "😀"].map(id =>
    ({ generation: 1, id, body: id + "\0\ud800" }));
  for (const row of [...rows].reverse()) {
    assert.deepEqual(appendObservation(db, { ...entry, ...row }), { kind: "observed" });
  }
  assert.throws(() => appendObservation(db, { ...entry, id: "\ud800" }), /UNIQUE/);
  file.close();
  assert.deepEqual(readRecovery(file.open(), slot).observations, rows);
});

for (const [field, table, column] of [
  ["requestKey", "requests", "key"], ["inputDigest", "requests", "input_digest"],
  ["stream", "heads", "stream"], ["headTail", "heads", "tail"],
  ["ticket", "tickets", "ticket"], ["resource", "resources", "resource"],
  ["newHolder", "resources", "holder"],
] as const) {
  test(`a fresh claim stores literal Unicode in ${table}.${column}`, ({ file }) => {
    const value = a[field] + "\ue000";
    const tx = { ...a, [field]: value };
    file.setup(tx.ticket);
    assert.equal(commit(file.open(), tx).kind, "fresh");
    file.close();
    const db = file.open();
    assert.equal(db.prepare(`SELECT ${column} FROM ${table}`).get()?.[column], value);
    assert.ok(db.prepare(`SELECT 1 FROM ${table} WHERE ${column}=?`).get(value));
    assert.deepEqual(commit(db, tx), { kind: "duplicate" });
    assert.equal(readRecovery(db, tx.resource).resource?.holder, tx.newHolder);
  });
}

for (const [field, table, column] of [
  ["newHolder", "resources", "holder"], ["headTail", "heads", "tail"],
] as const) {
  test(`a transfer stores literal Unicode in ${table}.${column}`, ({ file }) => {
    const holder = "A\ue000d800";
    const stream = "s\ue000";
    const value = b[field] + "\ue000dc00😀";
    file.setup("t1", "t2");
    assert.equal(commit(file.open(), { ...a, stream, newHolder: holder }).kind, "fresh");
    file.close();
    const db = file.open();
    const tx = { ...b, stream, expectedResource: { ...owner, holder }, [field]: value };
    assert.deepEqual(take(db, { ...tx, expectedResource: { ...owner, holder: "A\ud800" } }), fenced);
    assert.equal(take(db, tx).kind, "fresh");
    assert.equal(db.prepare(`SELECT ${column} FROM ${table}`).get()?.[column], value);
    const recovery = readRecovery(db, resource);
    assert.equal(recovery.resource?.holder, tx.newHolder);
    assert.equal(recovery.head[0]?.tail, tx.headTail);
  });
}

for (const field of ["resource", "id", "body"] as const) {
  test(`observations store literal Unicode in ${field}`, ({ file }) => {
    const value = observation[field] + "\ue000dfff";
    const entry = { ...observation, [field]: value };
    file.setup("t1");
    const db = file.open();
    const result = commit(db, { ...a, resource: entry.resource });
    assert(result.kind === "fresh");
    assert.deepEqual(appendObservation(db, { ...entry, right: result.right }), { kind: "observed" });
    file.close();
    const reopenedDb = file.open();
    assert.equal(reopenedDb.prepare(`SELECT ${field} FROM observations`).get()?.[field], value);
    assert.deepEqual(readRecovery(reopenedDb, entry.resource).observations,
      [{ generation: 1, id: entry.id, body: entry.body }]);
  });
}

test("recovery orders literal streams and lone surrogates together by code point", ({ file }) => {
  const streams = ["😀", "😀\0", "😀\ud7ff", "😀\ud800", "😀\ue000d800", "😀\ufffd", "😀😀"] as const;
  file.setup(...streams);
  const db = file.open();
  for (const stream of [...streams].reverse()) {
    const tx = { ...a, stream, ticket: stream, requestKey: stream, resource: stream, headTail: stream };
    assert.equal(commit(db, tx).kind, "fresh");
  }
  file.close();
  const recovery = readRecovery(file.open(), streams[0]);
  assert.deepEqual(recovery.head, streams.map(stream => ({ stream, rev: 1, tail: stream })));
});
