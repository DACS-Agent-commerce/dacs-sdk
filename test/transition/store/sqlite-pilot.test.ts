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
} from "../../adapters/store/sqlite/pilot/commit.js";
import type { RecoveryState, Revision } from "../../contracts/src/recovery/v1/types.js";
import { runGuardScenario } from "../../testkit/recovery/v1/model.js";

type Claim = Parameters<typeof commit>[1];
const resource = "wallet:w";
const first: Revision = 1;
const a = { requestKey: "k1", inputDigest: "d1", stream: "s", expectedHeadRev: null, headTail: "h1",
  ticket: "t1", resource, expectedResource: null, newHolder: "A" };
const rival = { ...a, requestKey: "k3", inputDigest: "d3", stream: "r", headTail: "hR", ticket: "t2", newHolder: "R" };
const owner = { rev: first, holder: "A", generation: first };
const b = { ...a, requestKey: "k2", inputDigest: "d2", expectedHeadRev: first, headTail: "h2",
  ticket: "t2", expectedResource: owner, newHolder: "B" };
const observation = { resource, generation: first, id: "o1", body: "unknown" };
const observed = { kind: "observed" };
const fenced = { kind: "stale-fence" };
const blocked = { kind: "blocked", reason: "ticket-unavailable" };
const refused = { outcome: "refused", writes: 0, enrollments: 0 };

/** Drives one pilot file. `db` returns the newest open handle and `rights` holds every grant in order. */
function openTrial(path: string) {
  const counter = path + ".highwater";
  const handles: ReturnType<typeof openPilot>[] = [];
  const rights: object[] = [];
  function open() {
    const handle = openPilot(path);
    handles.push(handle);
    return handle;
  }
  const db = () => handles.at(-1) ?? open();
  function close() {
    for (const handle of handles.splice(0)) closePilot(handle);
  }
  function seed(...tickets: string[]) {
    for (const ticket of tickets) seedTicket(db(), ticket);
    close();
  }
  function claim(call: typeof commit, tx: Claim) {
    const result = call(db(), tx);
    if (result.kind === "fresh") rights.push(result.right);
    return result.kind;
  }
  const observe = (change: Partial<Parameters<typeof appendObservation>[1]> = {}, handle = db()) =>
    appendObservation(handle, { ...observation, right: rights.at(-1), ...change });
  function snapshot() {
    const rows = (table: string, order = "1") =>
      db().prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all().map(row => Object.values(row));
    return {
      requests: rows("requests"), heads: rows("heads"), resources: rows("resources"),
      tickets: rows("tickets"), observations: rows("observations", "1,2,3"), meta: rows("pilot_meta"),
      counter: readFileSync(counter, "utf8"),
    };
  }
  return { path, counter, rights, open, db, close, seed, claim, observe, snapshot };
}
type Trial = ReturnType<typeof openTrial>;

const test = it.extend<{ trial: Trial }>({
  trial: async ({ skip }, use) => {
    if (!isBuiltin("node:sqlite")) skip("node:sqlite unavailable on this Node");
    const dir = mkdtempSync(join(tmpdir(), "sqlite-pilot-"));
    const trial = openTrial(join(dir, "trial.db"));
    try {
      await use(trial);
    } finally {
      try { trial.close(); } finally { rmSync(dir, { recursive: true, force: true }); }
    }
  },
});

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

test("two connections competing for one wallet slot produce one durable winner", async ({ trial }) => {
  trial.seed("t1", "t2");
  const url = pathToFileURL(resolve("test/adapters/store/sqlite/pilot/commit.ts")).href;
  const workers: Worker[] = [];
  try {
    for (const tx of [a, rival]) {
      workers.push(new Worker(contender, { eval: true, execArgv: ["--experimental-strip-types"],
        workerData: { url, path: trial.path, tx } }));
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
    assert.deepEqual(trial.snapshot(), {
      resources: [[resource, 1, winner.newHolder, 1]], heads: [[winner.stream, 1, winner.headTail]],
      requests: [[winner.requestKey, winner.inputDigest]], observations: [], meta: [[3]], counter: "3",
      tickets: [["t1", winner === a ? 3 : null], ["t2", winner === rival ? 3 : null]],
    });
    assert.deepEqual(readRecovery(trial.db(), resource), { kind: "ok", resource: { ...owner, holder: winner.newHolder },
      head: [{ stream: winner.stream, rev: 1, tail: winner.headTail }], observations: [], highWater: 3 });
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
  }
});

test("takeover fences the old right and restoring an earlier database blocks recovery", ({ trial }) => {
  trial.seed("t1", "t2");
  const saved = trial.path + ".saved";
  copyFileSync(trial.path, saved);
  assert.equal(trial.claim(commit, a), "fresh");
  const original = trial.db();
  const { resource: current, head } = readRecovery(trial.open(), resource);
  assert.deepEqual(current, owner);
  assert.deepEqual(head, [{ stream: "s", rev: 1, tail: "h1" }]);
  assert(current && head[0]);
  const transfer = { ...b, expectedHeadRev: head[0].rev, expectedResource: current };
  const before = trial.snapshot();
  for (const change of [{ rev: 2 }, { holder: "R" }]) {
    assert.deepEqual(take(trial.db(), { ...transfer, expectedResource: { ...current, ...change } }), fenced);
    assert.deepEqual(trial.snapshot(), before);
  }
  const next = take(trial.db(), transfer);
  assert(next.kind === "fresh");
  assert.deepEqual(next, { kind: "fresh", rev: 2, resourceRev: 2, generation: 2, right: next.right });
  assert.deepEqual(trial.observe({}, original), fenced);
  assert.deepEqual(trial.observe({ generation: 2, right: next.right }), observed);
  trial.close();
  const recovery = readRecovery(trial.db(), resource);
  assert.deepEqual(recovery, { kind: "ok", resource: { rev: 2, holder: "B", generation: 2 },
    head: [{ stream: "s", rev: 2, tail: "h2" }], observations: [{ generation: 2, id: "o1", body: "unknown" }], highWater: 5 });
  const expected: RecoveryState = "unresolved";
  assert.equal("right" in recovery || "settled" in recovery, false, `unknown evidence must remain ${expected}`);
  trial.close();
  copyFileSync(saved, trial.path);
  assert.throws(trial.open, /restored-file/);
  assert.equal(readFileSync(trial.counter, "utf8"), "5");
});

/** One call and its exact result, or the error it must throw. */
type Step = [call: (t: Trial) => unknown, expected: unknown];
/** A case: its title, the seeded tickets, the claim that already succeeded (if any) and the steps that follow. */
type Schedule = [title: string, tickets: readonly string[], claimed: Claim | null, steps: Step[]];
const unchanged = Symbol("the rows and counter left by the last accepted call");
const restart: Step = [t => { t.close(); return t.snapshot(); }, unchanged];
const openingFails: Step = [t => { t.close(); return t.open(); }, /restored-file/];
const invalidRevision = new TypeError("invalid revision");
const trap = (event: string, action: string) =>
  `CREATE TEMP TRIGGER stop BEFORE ${event} BEGIN SELECT RAISE(${action}); END`;
const bounded = (timeout: unknown) => typeof timeout === "number" && timeout > 0 && timeout < 60000;
const nul = { ...a, inputDigest: "d\0a", headTail: "h\0a", newHolder: "A\0a" };
const lone = { ...a, requestKey: "k\udc00", inputDigest: "d\ud800" };
const slot = { ...b, resource: "slot\ud800", expectedResource: { ...owner, holder: "A\udc00" }, newHolder: "B\ud801" };
const notes = ["\ud800", "\udc00", "\ue000d800", "\ufffd", "😀"].map(id => ({ generation: 1, id, body: id + "\0\ud800" }));
const streams = ["😀", "😀\0", "😀\ud7ff", "😀\ud800", "😀\ue000d800", "😀\ufffd", "😀😀"] as const;

const schedules: Schedule[] = [
  ["changed input under the same key conflicts before head and ticket checks", ["t1"], a, [
    [t => commit(t.open(), { ...a, inputDigest: "d2" }), { kind: "conflict" }]]],
  ["a duplicate returns no right even with a stale head and spent ticket", ["t1"], a, [
    [t => commit(t.open(), a), { kind: "duplicate" }]]],
  ["a stale generation refuses takeover without consuming the new ticket", ["t1", "t2", "t3"], a, [
    [t => t.claim(commit, b), "fresh"],
    [t => t.snapshot().resources, [[resource, 2, "B", 2]]],
    [t => t.snapshot().tickets, [["t1", 4], ["t2", 5], ["t3", null]]],
    [() => runGuardScenario({ kind: "fence", savedGeneration: 1, currentGeneration: 2, writeOwner: "A" }), refused],
    [t => take(t.db(), { ...a, requestKey: "k4", expectedHeadRev: 2, ticket: "t3",
      expectedResource: { rev: 2, holder: "B", generation: 1 } }), fenced]]],
  ["a failure after spending the ticket rolls back the entire claim", ["t1"], null, [
    [t => t.db().exec(trap("INSERT ON requests", "ABORT, 'stop claim'")), undefined],
    [t => commit(t.db(), a), /stop claim/],
    restart,
    [t => commit(t.open(), { ...a, ticket: "missing" }), blocked],
    [t => t.claim(commit, a), "fresh"]]],
  ["a consumed ticket cannot be issued again", ["T"], { ...a, ticket: "T" }, [
    [t => t.snapshot().tickets, [["T", 2]]],
    [() => runGuardScenario({ kind: "enrollment", ticketId: "T", uses: 1 }), refused],
    [t => commit(t.db(), { ...rival, resource: "wallet:other", ticket: "T" }), blocked],
    [t => seedTicket(t.db(), "T"), /UNIQUE/]]],
  ["a right cannot survive JSON, copying, another handle or reopening", ["t1"], a, [
    [t => JSON.stringify(t.rights[0]), "{}"],
    [t => t.observe({ right: JSON.parse(JSON.stringify(t.rights[0])) }), fenced],
    [t => t.observe({ right: { ...t.rights[0] } }), fenced],
    [t => t.observe({ resource: "other" }), fenced],
    [t => t.observe({ generation: 2 }), fenced],
    [t => t.observe({}, t.open()), fenced],
    restart,
    [t => t.observe(), fenced]]],
  ["absent and spent tickets block both a free slot and an otherwise valid takeover", ["T"], { ...a, ticket: "T" },
    ["missing", "T"].flatMap((ticket): Step[] => [
      [t => commit(t.open(), { ...rival, resource: "wallet:other", ticket }), blocked],
      restart,
      [t => take(t.open(), { ...b, ticket }), blocked],
      restart])],
  ["opening requires complete matching counter evidence", [], null, [
    [t => t.db().prepare("PRAGMA journal_mode").get()?.journal_mode, "delete"],
    [t => t.db().prepare("PRAGMA synchronous").get()?.synchronous, 2],
    [t => bounded(t.db().prepare("PRAGMA busy_timeout").get()?.timeout), true],
    [t => readRecovery(t.db(), resource), { kind: "ok", resource: null, head: [], observations: [], highWater: 0 }],
    [t => readFileSync(t.counter, "utf8"), "0"],
    ...["", "00", "1", "unknown"].flatMap((value): Step[] => [
      [t => { t.close(); writeFileSync(t.counter, value); }, undefined],
      openingFails,
      [t => readFileSync(t.counter, "utf8"), value]]),
    [t => rmSync(t.counter), undefined],
    openingFails]],
  ["malformed fields and invalid transfers fail before the transaction begins", [], null, [
    [t => t.db().exec("BEGIN"), undefined],
    ...[{ ticket: "" }, { headTail: "" }, { expectedHeadRev: -1 }, { extra: 1 },
      { expectedResource: { ...owner, holder: "" } }, { expectedResource: owner },
    ].map((change): Step => [t => commit(t.db(), { ...a, ...change }), TypeError]),
    [t => commit(t.db(), { ...b, expectedResource: { ...owner, generation: 1.5 } }), invalidRevision],
    [t => commit(t.db(), { ...b, expectedResource: { ...owner, rev: 2 ** 53 } }), invalidRevision],
    [t => take(t.db(), a), TypeError],
    [t => t.db().exec("ROLLBACK"), undefined]]],
  ["head expectations check absence in both directions and precede the slot guard", ["t1", "t2"], null, [
    [t => commit(t.db(), { ...a, expectedHeadRev: 1 }), { kind: "stale" }],
    [t => t.claim(commit, a), "fresh"],
    [t => commit(t.db(), { ...rival, stream: "s" }), { kind: "stale" }],
    [t => take(t.db(), { ...b, expectedHeadRev: 0, ticket: "missing" }), { kind: "stale" }]]],
  ["a lost ticket or head update rolls back the takeover", ["t1", "t2"], a,
    ([["tickets", blocked], ["heads", { kind: "stale" }]] as const).flatMap(([table, refusal]): Step[] => [
      [t => t.open().exec(trap(`UPDATE ON ${table}`, "IGNORE")), undefined],
      [t => take(t.db(), b), refusal],
      restart])],
  ["an unfinished counter write blocks recovery and live handles", [], null, [
    [t => writeFileSync(t.counter + ".tmp", ""), undefined],
    [t => seedTicket(t.db(), "t1"), /restored-file/],
    openingFails]],
  ["a failed commit after counter publication blocks all further use", ["t1", "t2"], a, [
    [t => t.db().exec(`
      CREATE TABLE pending (missing TEXT REFERENCES tickets(ticket) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER stop AFTER INSERT ON requests BEGIN INSERT INTO pending VALUES ('missing'); END`), undefined],
    [t => take(t.db(), b), /FOREIGN KEY/],
    [t => t.snapshot(), { requests: [["k1", "d1"]], heads: [["s", 1, "h1"]], resources: [[resource, 1, "A", 1]],
      tickets: [["t1", 3], ["t2", null]], observations: [], meta: [[3]], counter: "4" }],
    [t => readRecovery(t.db(), resource), /restored-file/],
    [t => t.observe(), /restored-file/],
    [t => commit(t.db(), a), /restored-file/],
    [t => seedTicket(t.db(), "t3"), /restored-file/],
    openingFails]],
  ["observation errors preserve the ordered recovery snapshot", ["t1", "t2", "t3"], a, [
    [t => t.claim(commit, { ...rival, resource: "wallet:other", ticket: "t3" }), "fresh"],
    [t => t.observe({ resource: "wallet:other" }), observed],
    ...["z", "a"].map((id): Step => [t => t.observe({ right: t.rights[0], id }), observed]),
    [t => t.claim(take, b), "fresh"],
    [t => t.observe({ generation: 2, id: "a" }), observed],
    [t => t.observe({ generation: 2, id: "a" }), /UNIQUE/],
    restart,
    [t => readRecovery(t.open(), resource), { kind: "ok", resource: { rev: 2, holder: "B", generation: 2 },
      head: [{ stream: "r", rev: 1, tail: "hR" }, { stream: "s", rev: 2, tail: "h2" }],
      observations: [{ generation: 1, id: "a", body: "unknown" }, { generation: 1, id: "z", body: "unknown" },
        { generation: 2, id: "a", body: "unknown" }], highWater: 10 }]]],
  ["embedded zero bytes remain distinct in request comparisons and readback", ["t1"], nul, [
    [t => commit(t.db(), nul), { kind: "duplicate" }],
    [t => commit(t.db(), { ...nul, inputDigest: "d" }), { kind: "conflict" }],
    [t => readRecovery(t.db(), resource).resource?.holder, nul.newHolder],
    [t => readRecovery(t.db(), resource).head[0]?.tail, nul.headTail]]],
  ["a changed digest containing a lone surrogate conflicts before other guards", ["t1", "t2"], a, [
    [t => commit(t.db(), { ...a, inputDigest: "d\ud800" }), { kind: "conflict" }]]],
  ["reopened request keys and digests distinguish exact code units", ["t1"], lone, [
    restart,
    [t => commit(t.db(), lone), { kind: "duplicate" }],
    ...["\ufffd", "\ud801", "\ue000d800", "\ud800\udc00"].map((suffix): Step =>
      [t => commit(t.db(), { ...lone, inputDigest: "d" + suffix }), { kind: "conflict" }]),
    [t => commit(t.db(), { ...lone, requestKey: "k\ufffd" }), { kind: "stale" }]]],
  ["only the exact seeded ticket can be consumed once", ["t\ud800"], null, [
    [t => seedTicket(t.db(), "t\ud800"), /UNIQUE/],
    [t => commit(t.db(), { ...a, ticket: "t\ufffd" }), blocked],
    [t => t.claim(commit, { ...a, ticket: "t\ud800" }), "fresh"],
    [t => take(t.db(), { ...b, ticket: "t\ud800" }), blocked]]],
  ["head lookup and revision updates preserve stream and tail code units", ["t1", "t2"],
    { ...a, stream: "s\ud800", headTail: "h\udc00" }, [
    [t => readRecovery(t.db(), resource).head, [{ stream: "s\ud800", rev: 1, tail: "h\udc00" }]],
    [t => take(t.db(), { ...b, stream: "s\ufffd" }), { kind: "stale" }],
    [t => t.claim(take, { ...b, stream: "s\ud800", headTail: "h\ud801" }), "fresh"],
    restart,
    [t => readRecovery(t.db(), resource).head, [{ stream: "s\ud800", rev: 2, tail: "h\ud801" }]]]],
  ["takeover compares the exact resource and predecessor after reopening", ["t1", "t2"],
    { ...a, resource: slot.resource, newHolder: "A\udc00" }, [
    restart,
    [t => readRecovery(t.db(), slot.resource).resource, { ...owner, holder: "A\udc00" }],
    [t => take(t.db(), { ...slot, resource: "slot\ufffd" }), fenced],
    [t => take(t.db(), { ...slot, expectedResource: { ...owner, holder: "A\ufffd" } }), fenced],
    [t => t.claim(take, slot), "fresh"],
    [t => readRecovery(t.db(), slot.resource).resource?.holder, slot.newHolder]]],
  ["observation rights, unique IDs and ordered bodies preserve exact strings", ["t1"], { ...a, resource: "slot\udc00" }, [
    [t => t.observe({ resource: "slot\ufffd" }), fenced],
    ...[...notes].reverse().map((note): Step => [t => t.observe({ resource: "slot\udc00", ...note }), observed]),
    [t => t.observe({ resource: "slot\udc00", id: "\ud800" }), /UNIQUE/],
    restart,
    [t => readRecovery(t.db(), "slot\udc00").observations, notes]]],
  ...([
    ["requestKey", "requests", "key"], ["inputDigest", "requests", "input_digest"], ["stream", "heads", "stream"],
    ["headTail", "heads", "tail"], ["ticket", "tickets", "ticket"], ["resource", "resources", "resource"],
    ["newHolder", "resources", "holder"],
  ] as const).map(([field, table, column]): Schedule => {
    const tx = { ...a, [field]: a[field] + "\ue000" };
    return [`a fresh claim stores literal Unicode in ${table}.${column}`, [tx.ticket], tx, [
      restart,
      [t => t.db().prepare(`SELECT ${column} FROM ${table}`).get()?.[column], tx[field]],
      [t => Boolean(t.db().prepare(`SELECT 1 FROM ${table} WHERE ${column}=?`).get(tx[field])), true],
      [t => commit(t.db(), tx), { kind: "duplicate" }],
      [t => readRecovery(t.db(), tx.resource).resource?.holder, tx.newHolder]]];
  }),
  ...([["newHolder", "resources", "holder"], ["headTail", "heads", "tail"]] as const).map(([field, table, column]): Schedule => {
    const prior = { ...a, stream: "s\ue000", newHolder: "A\ue000d800" };
    const next = { ...b, stream: prior.stream, expectedResource: { ...owner, holder: prior.newHolder } };
    const tx = { ...next, [field]: b[field] + "\ue000dc00😀" };
    return [`a transfer stores literal Unicode in ${table}.${column}`, ["t1", "t2"], prior, [
      restart,
      [t => take(t.db(), { ...tx, expectedResource: { ...owner, holder: "A\ud800" } }), fenced],
      [t => t.claim(take, tx), "fresh"],
      [t => t.db().prepare(`SELECT ${column} FROM ${table}`).get()?.[column], tx[field]],
      [t => readRecovery(t.db(), resource).resource?.holder, tx.newHolder],
      [t => readRecovery(t.db(), resource).head[0]?.tail, tx.headTail]]];
  }),
  ...(["resource", "id", "body"] as const).map((field): Schedule => {
    const entry = { ...observation, [field]: observation[field] + "\ue000dfff" };
    return [`observations store literal Unicode in ${field}`, ["t1"], { ...a, resource: entry.resource }, [
      [t => t.observe(entry), observed],
      restart,
      [t => t.db().prepare(`SELECT ${field} FROM observations`).get()?.[field], entry[field]],
      [t => readRecovery(t.db(), entry.resource).observations, [{ generation: 1, id: entry.id, body: entry.body }]]]];
  }),
  ["recovery orders literal streams and lone surrogates together by code point", streams, null, [
    ...[...streams].reverse().map((stream): Step => [t => t.claim(commit,
      { ...a, stream, ticket: stream, requestKey: stream, resource: stream, headTail: stream }), "fresh"]),
    restart,
    [t => readRecovery(t.db(), streams[0]).head, streams.map(stream => ({ stream, rev: 1, tail: stream }))]]],
];
// Unless opening is already blocked, a last restart proves that no refused call changed a row or the counter.
for (const [title, tickets, claimed, steps] of schedules) {
  test(title, ({ trial }) => {
    trial.seed(...tickets);
    if (claimed) assert.equal(trial.claim(commit, claimed), "fresh");
    let accepted = trial.snapshot();
    const last = steps.at(-1) === openingFails ? [] : [restart];
    for (const [index, [call, expected]] of [...steps, ...last].entries()) {
      const label = `step ${index + 1}: ${call}`;
      if (expected === TypeError) assert.throws(() => call(trial), TypeError, label);
      else if (expected instanceof RegExp || expected instanceof TypeError) assert.throws(() => call(trial), expected, label);
      else assert.deepEqual(call(trial), expected === unchanged ? accepted : expected, label);
      if (expected === "fresh" || expected === observed) accepted = trial.snapshot();
    }
  });
}
