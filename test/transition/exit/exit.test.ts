import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { afterAll, test } from "vitest";
import { canonicalize } from "../../../src/canonical/jcs.js";
import { traceDigest } from "../../testkit/recovery/v1/trace.js";
import { TRANSITIONS_DIGEST } from "../../contracts/src/recovery/v1/encode.js";
import schedules from "../crash/schedules.json" with { type: "json" };
import { loadCase } from "./compare.js";

const root = process.cwd(), corpus = resolve("test/transition/cases/v1");
const consumer = "test/transition/exit/consumer.mjs", compiled = "test/transition/exit/compare.js";
const cutsFile = "test/transition/crash/cuts.test.ts";
const recovery = "test/contracts/src/recovery/v1/";
const maxOutput = 64 * 1024, deadline = 120_000, timeoutProbe = 500;
const workspace = mkdtempSync(join(tmpdir(), "recovery-exit-"));
const clean = join(workspace, "clean");
const remove = (path: string) => rmSync(path, { recursive: true, force: true });
afterAll(() => remove(workspace));

function run(args: string[], timeout = deadline, env = process.env) {
  const child = spawnSync(process.execPath, args, {
    cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout, killSignal: "SIGKILL", maxBuffer: maxOutput,
  });
  if (child.error) {
    if (child.signal === "SIGKILL") assert.throws(() => process.kill(child.pid, 0), { code: "ESRCH" });
    throw child.error;
  }
  assert.equal(child.signal, null);
  return child;
}

function read(path: string) {
  assert(statSync(path).size <= maxOutput);
  return readFileSync(path, "utf8");
}

function sha(value: string | Uint8Array) { return createHash("sha256").update(value).digest("hex"); }
function compile() {
  if (existsSync(join(clean, compiled))) return;
  assert.equal(sha(readFileSync(recovery + "transitions.json")), TRANSITIONS_DIGEST);
  mkdirSync(clean, { recursive: true });
  const config = join(workspace, "tsconfig.json");
  writeFileSync(config, JSON.stringify({
    extends: resolve("tsconfig.json"), files: [resolve("test/transition/exit/compare.ts")], include: [],
    compilerOptions: { rootDir: root, outDir: clean, noEmit: false, typeRoots: [resolve("node_modules/@types")],
      removeComments: false, declaration: false },
  }));
  writeFileSync(join(clean, "package.json"), '{"type":"module"}');
  const build = run(["node_modules/typescript/bin/tsc", "-p", config]);
  assert.equal(build.status, 0, build.stdout + build.stderr);
}

const issued = "a".repeat(64), other = "b".repeat(64);
const laneKey = 'devnet/native-wallet/["devnet","cc","aa"]', entryKey = "devnet/native-transfer/" + issued;
const time = new Date(1767225600000).toISOString();
const match = "issued-match", delivered = "paid-delivery-missing-countersignature";
const reads = ["readOperation", "readSourceEvent", "readJournal"], none = ["none"];
const zero = { sends: 0, claims: 0, enrollments: 0 };
const cases = [
  ["no-send", "no-handoff", "no-handoff", "none", none, "unavailable"],
  ["refusal", "refused", "refused", "none", none, "unavailable"],
  ["lost-reply", "handoff", "issued", "exposed", reads, "pending"],
  ["saved-pointer-without-source-event", "saved-pointer", "missing-source", "possible", none, "audit held"],
  [match, "saved-pointer", "issued", "exposed", reads, "pending"],
  ["mismatch", "saved-pointer", "mismatch", "exposed", none, "audit held"],
  ["rejected-hash", "handoff", "rejected", "exposed", none, "audit held"],
  [delivered, "saved-pointer", "recorded", "exposed", none, "pending"],
] as const;
const ids = cases.map(([id]) => id).sort();
type Fixture = {
  operation: { kind: string; status: string; state: unknown; events: { seq: number; type: string; data: unknown }[] };
  pointer: { reportedTxHash: string | null }; sourceEvent: unknown; retained: unknown;
  journal: unknown; before: unknown; after: unknown;
};

function evidence(id: string) {
  const index = cases.findIndex(row => row[0] === id), row = cases[index];
  assert(row);
  const [, saved, current, exposure, permittedCalls, status] = row;
  const listingId = "0" + (index + 1), operationId = "10" + listingId, journalId = listingId.repeat(16);
  const subject = { role: "buyer", accountId: "20" + listingId, jobId: "30" + listingId,
    profileId: "dacs-chatgpt-plugin/sr2-wallet-agreement/v1" };
  const request = sha(canonicalize({ listingId, version: 1, seller: "bb", wallet: "aa", protocol: "dacs-sr2-wallet-agreement" }));
  const source = { journalId, laneKey, entryKey };
  const sample: Fixture = JSON.parse(read(join(corpus, "redacted", id + ".json")));
  const { operation, journal, sourceEvent, retained } = sample;
  const pointer = sample.pointer.reportedTxHash;
  const sql = { operation: { id: operationId, account_id: subject.accountId, job_id: subject.jobId, kind: operation.kind,
    idempotency_key: id, request_hash: request, status: operation.status, subject_id: null, terms: "{}", terms_hash: "c".repeat(64),
    state: canonicalize(operation.state), handoff_token_hash: "0".repeat(64), handoff_expires_at: null,
    expires_at: time, created_at: time, updated_at: time },
    events: operation.events.map(({ seq, type, data }) => ({ operation_id: operationId, seq, type, at: time, data: canonicalize(data) })) };
  const operationExport = canonicalize(sql);
  const journalExport = canonicalize({ format: "dacs-durable-wallet-journal", version: 1, requestDigest: request, journal });
  const state = exposure === "none" ? "blocked" : "unresolved";
  const old = { outcome: state, permittedCalls };
  const pair = (bytes: unknown, expectedRevision: number) => ({ bytes: canonicalize(bytes), expectedRevision, requestDigest: request, journalId });
  const rawCase = { id, before: pair(sample.before, 1), after: pair(sample.after, 2), expected: old };
  const plan = { key: { phase: "payment", leg: "native", occurrence: 0 }, exact: request, resources: [laneKey] };
  const base = { format: "dacs-recovery", version: 1, operationId, subject, requestDigest: request, journalId, plan };
  const start = { state: "clear", exposure: "none" }, prior = { state, exposure: exposure === "none" ? "none" : "possible" };
  const before = { ...base, revision: 1, prior: start, event: { observation: { kind: "unknown", why: saved }, nextExposure: prior.exposure } };
  const transfer = { kind: "issued", source, artifacts: [{ kind: "transfer", hash: issued }] };
  const observation = current === "issued" || current === "recorded" ? { ...transfer, kind: current }
    : current === "mismatch" || current === "rejected" ? { kind: "conflict", why: current, source, artifacts: [] }
      : { kind: "unknown", why: current };
  const selected = exposure === "none" ? { kind: "unknown", why: "missing-entry" } : current === "recorded" ? transfer : observation;
  const after = { ...base, revision: 2, prior, event: { observation, nextExposure: exposure } };
  const recoveryBytes = canonicalize(after);
  for (const wire of [canonicalize(before), recoveryBytes]) assert(Buffer.byteLength(wire) <= 16_384);
  const bindingFields = { operationId, subject, request, ...source };
  const expectedBefore = { ...bindingFields, prior: start, revision: 1 };
  const purchaseExpected = { ...bindingFields, prior, revision: 2 };
  const journalExpected = { ...source, requestDigest: request, revision: 2, pointer, rejectedHashes: current === "rejected" ? [issued] : [] };
  const coordinates = { network: "devnet", payer: "aa", nonce: 7, transitionDigest: TRANSITIONS_DIGEST };
  const binding = { operationId, subject, request, revision: 2, source, ...coordinates };
  const expected = { operationId, accountId: subject.accountId, jobId: subject.jobId, journalId, lane: laneKey, ...coordinates };
  const input = { operationExport, journalExport, packets: [], packetExpectations: [], pointer, sourceEvent, retained,
    recoveryBytes, binding, purchaseExpected };
  const beforeCalls = saved === "handoff" ? ["readJournal"] : saved === "saved-pointer" ? ["readSourceEvent"] : none;
  const model = { state, exposure, permittedCalls, proofRequests: [], counts: zero };
  const history = id === delivered ? "unresolved" : "blocked";
  return { id, input, expected, rawCase, old, model, before, expectedBefore, beforeCalls, after, journalExpected, selected,
    status, views: { exposure, payment: state, delivery: history, audit: history } };
}

type Evidence = ReturnType<typeof evidence>;
type Line = { step: number; call: string; argsDigest: string; outcome: string };
type Result = {
  id: string; status: string; model: Evidence["model"]; oldOutcome: string;
  view: { rawDigests: { operation: string; journal: string }; trace: Line[] } & Evidence["views"];
  discrepancies: { caseId: string; old: Evidence["old"]; model: Omit<Evidence["model"], "proofRequests">;
    new: Evidence["views"] & { traceDigest: string }; consumerStatus: string; authorityDifference: boolean;
    differences: { category: string; field: string; old: unknown; model: unknown; new: unknown }[] };
  coverage: { caseId: string; operationDigest: string; journalDigest: string; packetDigest: string | null;
    origin: string; authenticatedPair: boolean };
};
function child(dir: string, id: string, source = corpus) {
  return run([consumer, join(dir, compiled), id, source, dir]);
}
function result(dir: string, id: string): Result {
  const { status, stdout, stderr } = child(dir, id);
  assert.equal(status, 0, stderr);
  assert.match(stdout, /^[^\r\n]+\n$/);
  return JSON.parse(stdout);
}

const modules = {
  encode: recovery + "encode.js", decode: recovery + "decode.js", expectView: "test/testkit/recovery/v1/model.js",
  reconcile: "test/runtime/src/pilot/reconcile.js", classify: "test/transition/demos/packet.js",
  readPurchaseExport: "test/adapters/legacy/client-purchase-v1/read.js",
  readJournalExport: "test/adapters/legacy/client-wallet-v1/read.js",
};
const purchaseKeys = ["operationId", "subject", "revision", "request", "journalId", "laneKey", "entryKey", "prior"];
const journalKeys = ["journalId", "laneKey", "entryKey", "requestDigest", "revision", "pointer", "rejectedHashes"];
type Probe = { statement?: string; sql?: boolean; omitPurchase?: string; omitJournal?: string; digest?: "operation" | "journal" };
const sqlMarker = "/* check SQL fixture */", readerMarker = "/* check reader input */";

function instrument(dir: string, probe: Probe) {
  cpSync(clean, dir, { recursive: true });
  const path = join(dir, compiled), code = read(path);
  for (const marker of [sqlMarker, readerMarker]) assert.equal(code.split(marker).length, 2);
  writeFileSync(path, code.replace(probe.sql ? sqlMarker : readerMarker, probe.statement ?? ""));
  for (const [name, relative] of Object.entries(modules)) {
    const file = join(dir, relative), original = "./original-" + name + ".js";
    renameSync(file, join(dirname(file), original));
    const omit = name === "readPurchaseExport" ? probe.omitPurchase : name === "readJournalExport" ? probe.omitJournal : undefined;
    const change = name === "reconcile" && probe.digest;
    writeFileSync(file, `
      import { appendFileSync } from "node:fs";
      import { ${name} as inspect } from "${original}";
      export * from "${original}";
      function record(...items) {
        const line = JSON.stringify(items, (_, value) => value instanceof Uint8Array ?
          new TextDecoder("utf8", {fatal:true}).decode(value) : value === undefined ? {absentValue:true} : value) + "\\n";
        const path = ${JSON.stringify(join(dir, "calls"))};
        globalThis.used = (globalThis.used ?? 0) + Buffer.byteLength(line);
        if (globalThis.used > ${maxOutput}) throw Error("capture overflow");
        appendFileSync(path, line);
      }
      export function ${name}(...args) {
        record("${name}", ...args);
        ${omit ? `args[1] = { ...args[1] }; delete args[1].${omit}; record("delivered", ...args);` : ""}
        const answer = inspect(...args);
        record("${name} result", answer);
        ${change ? `return {...answer, rawDigests:{...answer.rawDigests, ${change}:"f".repeat(64)}};` : "return answer;"}
      }`);
  }
}

function isolated<T>(probe: Probe, check: (dir: string) => T) {
  compile();
  const dir = mkdtempSync(join(workspace, "probe-"));
  try {
    instrument(dir, probe);
    return check(dir);
  } finally { remove(dir); }
}

const proofs = [{ height: 1, hash: issued }, { height: 2, hash: other }];
const packet = { origin: "synthetic", query: "devnet:aa:7", proofs, payload: { selector: "transfer", data: "YQ",
  observed: { tx: issued, event: "transfer", outcome: "final", orderedAt: 1, index: 0, committedAt: 2,
    content: "YQ", proof: sha(JSON.stringify(proofs)), policy: "trial" } } };
const answer = { queryDigest: sha("devnet:aa:7"), tx: issued, event: "transfer", outcome: "final",
  contentDigest: sha(Uint8Array.of(0x61)), selector: "transfer", orderedAt: 1, index: 0, committedAt: 2,
  blockM: { height: 1, hash: issued }, blockMPlus1: { height: 2, hash: other }, policyId: "trial", fixtureOrigin: "synthetic" };
type Stage = "binding" | "readPurchaseExport" | "history" | "readJournalExport" | "transitions.json";
type Variant = Probe & { omitBinding?: boolean; patch?: Record<string, unknown>; stop?: Stage; reason?: string; selected?: unknown; packet?: boolean };

function inspect(id: string, variant: Variant = {}) {
  const e = evidence(id), { old, model, input, before, after } = e;
  const { stop, reason, patch, omitPurchase, omitJournal, digest } = variant;
  const { operationExport, journalExport, recoveryBytes } = { ...input, ...patch };
  const candidate = variant.omitBinding ? without(input, "binding") : { ...input, ...patch };
  const operation = sha(operationExport), journal = sha(journalExport), rawDigests = { operation, journal };
  const pairDigest = sha(canonicalize(rawDigests));
  const trace: Line[] = [], calls: unknown[] = [];
  function line(call: string, argsDigest: string, outcome: string) {
    trace.push({ step: trace.length + 1, call, argsDigest, outcome });
  }
  function encoded(event: unknown) { calls.push(["encode", event], ["encode result", canonicalize(event)]); }
  function decoded(event: unknown, expected: unknown, value: unknown) {
    calls.push(["decode", canonicalize(event), expected]);
    encoded(event);
    calls.push(["decode result", { ok: true, value }]);
  }
  encoded(before);
  decoded(before, e.expectedBefore, { ...before, ...after.prior, permittedCalls: e.beforeCalls });
  encoded(after);
  calls.push(["expectView", e.rawCase], ["expectView result", model], ["reconcile", candidate, e.expected]);
  function adapter(name: string, bytes: string, fields: object, omit?: string, ...rest: string[]) {
    calls.push([name, bytes, fields, ...rest]);
    if (omit) calls.push(["delivered", bytes, without(fields, omit), ...rest]);
  }
  function readers() {
    if (stop === "binding") return;
    adapter("readPurchaseExport", operationExport, input.purchaseExpected, omitPurchase, recoveryBytes);
    if (stop === "readPurchaseExport") {
      calls.push([stop + " result", { ok: false, quarantine: { rawDigest: operation, reason } }]);
      return;
    }
    const value = { ...after, exposure: model.exposure, state: model.state, permittedCalls: model.permittedCalls };
    decoded(after, input.purchaseExpected, value);
    calls.push(["readPurchaseExport result", { ok: true, value, rawDigest: operation }]);
    line("readPurchaseExport", operation, canonicalize(after.event));
    if (stop === "history") return;
    adapter("readJournalExport", journalExport, e.journalExpected, omitJournal);
    if (stop === "readJournalExport") {
      calls.push([stop + " result", { ok: false, quarantine: { rawDigest: journal, reason } }]);
      return;
    }
    const selected = variant.selected ?? e.selected;
    calls.push(["readJournalExport result", { ok: true, observations: [selected], rawDigest: journal }]);
    line("readJournalExport", journal, canonicalize(selected));
    if (stop === "transitions.json") return;
    line("transitions.json", sha(recoveryBytes), model.state);
    if (variant.packet) {
      calls.push(["classify", packet, answer], ["classify result", "unproved"]);
      line("classify", sha(canonicalize(answer)), "unproved");
    }
  }
  readers();
  if (stop) {
    assert(reason);
    const hashes = { binding: pairDigest, history: operation, readPurchaseExport: operation,
      readJournalExport: journal, "transitions.json": sha(recoveryBytes) };
    line(stop, hashes[stop], reason);
  }
  const views = stop ? { exposure: stop === "binding" || stop === "readPurchaseExport" ? "possible" : "exposed",
    payment: "unresolved", delivery: "blocked", audit: "blocked" } : e.views;
  line("reconcile", pairDigest, canonicalize({ ...views, permittedCalls: stop ? none : model.permittedCalls, proofRequests: [] }));
  const view = { ...views, rawDigests, trace };
  calls.push(["reconcile result", view]);
  return isolated(variant, dir => {
    const actual = result(dir, id);
    const records = read(join(dir, "calls")).trimEnd().split("\n").map(row => JSON.parse(row));
    assert.deepEqual(records, calls);
    assert.deepEqual(actual.view, digest ? { ...view, rawDigests: { ...rawDigests, [digest]: "f".repeat(64) } } : view);
    const differences = actual.discrepancies.differences;
    assert.deepEqual(differences.filter(item => item.field.startsWith("rawDigests.")), digest ? [
      { category: "other", field: "rawDigests." + digest, old: null, model: rawDigests[digest], new: "f".repeat(64) },
    ] : []);
    for (const [field, delivered] of [["operationExport", operationExport], ["journalExport", journalExport]] as const) {
      assert.deepEqual(differences.filter(item => item.field === field), delivered === input[field] ? [] : [
        { category: "authority", field, old: null, model: sha(input[field]), new: sha(delivered) },
      ]);
    }
    assert.equal(actual.id, id);
    assert.deepEqual(actual.model, model);
    assert.equal(actual.oldOutcome, old.outcome);
    assert.deepEqual(actual.discrepancies.old, old);
    assert.equal(actual.discrepancies.new.traceDigest, traceDigest(trace));
    if (stop || digest) {
      assert.equal(actual.status, "audit held");
      assert(actual.discrepancies.authorityDifference);
      assert(actual.discrepancies.differences.length);
    }
    return actual;
  });
}

function inspectChangedExport(digest: "operation" | "journal", variant: Variant) {
  inspect(match, variant);
  inspect(match, { ...variant, digest });
}

function without(value: object, key: string) {
  assert(Object.hasOwn(value, key));
  return Object.fromEntries(Object.entries(value).filter(([field]) => field !== key));
}
const ordinary = new Map<string, Result>();
function capture() {
  compile();
  for (const [id] of cases) if (!ordinary.has(id)) ordinary.set(id, result(clean, id));
  return [...ordinary.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

test("Each case freezes the independent binding and expected tuple", () => {
  for (const id of ids) {
    const { binding, expected } = loadCase(id, corpus);
    for (const [name, value] of Object.entries({ binding, subject: binding.subject, source: binding.source, expected })) {
      assert(Object.isFrozen(value), `${id} has a writable ${name}`);
    }
  }
});

test("Each saved case keeps its evidence", () => {
  for (const row of capture()) {
    const e = evidence(row.id);
    assert.deepEqual(inspect(row.id), row);
    assert.equal(row.status, e.status);
    assert.deepEqual(row.coverage, { caseId: row.id, operationDigest: sha(e.input.operationExport),
      journalDigest: sha(e.input.journalExport), packetDigest: null, origin: "synthetic", authenticatedPair: false });
    assert.deepEqual(row.discrepancies, { caseId: row.id, consumerStatus: e.status, differences: [], authorityDifference: false,
      old: e.old, model: { state: e.model.state, exposure: e.model.exposure, permittedCalls: e.model.permittedCalls, counts: zero },
      new: { ...e.views, traceDigest: sha(canonicalize(row.view.trace)) } });
  }
}, deadline);

test("A bad copy stops at the intended check", () => {
  for (const file of ["inventory.json", "redacted/issued-match.json"]) isolated({}, dir => {
    const copy = join(dir, "cases");
    cpSync(corpus, copy, { recursive: true });
    appendFileSync(join(copy, file), " ");
    const failed = child(dir, match, copy);
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /digest mismatch/);
    assert.equal(failed.stdout, "");
    assert(!existsSync(join(dir, "calls")));
  });
  isolated({ sql: true, statement: 'sqlRow.idempotency_key = "substitute";' }, dir => {
    const failed = child(dir, match);
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /SQL fixture/);
    assert(!existsSync(join(dir, "calls")));
  });
  const { binding, purchaseExpected, operationExport } = evidence(match).input;
  const invalid = { stop: "binding", reason: "invalid_binding" } as const;
  inspect(match, { ...invalid, statement: "delete candidate.binding;", omitBinding: true });
  for (const key of Object.keys(binding)) inspect(match, { ...invalid, statement: "delete candidate.binding." + key + ";",
    patch: { binding: without(binding, key) } });
  for (const group of ["subject", "source"] as const) {
    for (const key of Object.keys(binding[group])) inspect(match, { ...invalid,
      statement: `delete candidate.binding.${group}.${key};`, patch: { binding: { ...binding, [group]: without(binding[group], key) } } });
  }
  for (const key of purchaseKeys) {
    inspect(match, { stop: "binding", reason: "invalid_expected", statement: "delete candidate.purchaseExpected." + key + ";",
      patch: { purchaseExpected: without(purchaseExpected, key) } });
    inspect(match, { omitPurchase: key, stop: "readPurchaseExport", reason: "insufficient_recovery_evidence" });
  }
  for (const key of ["request_hash", "state"]) {
    const sql = JSON.parse(operationExport);
    delete sql.operation[key];
    inspectChangedExport("operation", { statement: `const sql = JSON.parse(new TextDecoder().decode(candidate.operationExport));
      delete sql.operation.${key}; candidate.operationExport = bytes(sql);`,
      patch: { operationExport: canonicalize(sql) }, stop: "readPurchaseExport", reason: "invalid_operation" });
  }
  for (const key of journalKeys) inspect(match, { omitJournal: key, stop: "readJournalExport", reason: "invalid_expected" });
}, deadline);

test("History finds no eligible event for the changed pointer", () => {
  inspect(delivered, { stop: "history", reason: "inconsistent_history:no_matching_source_event",
    statement: 'candidate.pointer = "b".repeat(64);', patch: { pointer: other } });
}, deadline);

test("History finds a matching event but its supplied copy is missing", () => {
  inspect(delivered, { stop: "history", reason: "inconsistent_history:missing_source_copy",
    statement: "candidate.sourceEvent = null;", patch: { sourceEvent: null } });
}, deadline);

test("History rejects a retained lane that differs from the binding", () => {
  inspect(match, { stop: "history", reason: "inconsistent_history:retained_lane_mismatch",
    statement: 'candidate.retained.laneKey = "other";', patch: { retained: { laneKey: "other", hash: issued } } });
}, deadline);

for (const number of [1, 2, 3, 4, 5, 6]) {
  test("Crash case group " + number + " passes", () => {
    assert.equal(groups.length, 6);
    const rows = groupReport(number - 1).testResults[0]?.assertionResults;
    assert.deepEqual(rows?.map(row => row.title).sort(), [...groups[number - 1] ?? []].sort());
    assert(rows.every(row => row.status === "passed"));
  }, deadline);
}

test("Conflicting evidence cannot grant permission", () => {
  const { input } = evidence(match);
  const original = JSON.parse(input.journalExport);
  const entry = original.journal.entries[0];
  const change = (statement: string, journal: object, reason: string, selected?: object) => inspectChangedExport("journal", {
    statement: `const copy = JSON.parse(new TextDecoder().decode(candidate.journalExport));
      ${statement} candidate.journalExport = bytes(copy);`,
    patch: { journalExport: canonicalize({ ...original, journal }) }, reason, selected,
    stop: selected ? "transitions.json" : "readJournalExport",
  });
  change("delete copy.journal.laneKey;", without(original.journal, "laneKey"), "invalid_copy");
  change('copy.journal.laneKey = copy.journal.laneKey.replace("devnet", "other");',
    { ...original.journal, laneKey: laneKey.replace("devnet", "other") }, "wrong_lane");
  change('copy.journal.journalId = "09".repeat(16);', { ...original.journal, journalId: "09".repeat(16) }, "different_wallet");
  change("copy.journal.entries = [];", { ...original.journal, entries: [] }, "inconsistent_observation",
    { kind: "unknown", why: "missing-source" });
  change('copy.journal.entries[0].hash = "b".repeat(64);', { ...original.journal, entries: [{ ...entry, hash: other }] },
    "inconsistent_observation", { kind: "conflict", why: "mismatch", source: input.binding.source, artifacts: [] });
  const statement = `candidate.packets = [${JSON.stringify(packet)}]; candidate.packetExpectations = [${JSON.stringify(answer)}];`;
  const patch = { packets: [packet], packetExpectations: [answer] };
  const control = inspect(match, { statement, patch, packet: true });
  assert.equal(control.view.payment, "unresolved");
  const invalid = { stop: "binding", reason: "invalid_binding" } as const;
  inspect(match, { ...invalid, statement: statement + "candidate.packetExpectations[0].verification = undefined;",
    patch: { ...patch, packetExpectations: [{ ...answer, verification: { absentValue: true } }] } });
  inspect(match, { ...invalid, statement: statement + "candidate.packetExpectations = [];", patch: { ...patch, packetExpectations: [] } });
  for (const digest of ["operation", "journal"] as const) {
    const altered = inspect(match, { digest });
    assert(altered.discrepancies.differences.some(item => item.field === "rawDigests." + digest));
    assert.equal(decide(capture().map(row => row.id === match ? altered : row), crashes()).recommendation, "stop");
  }
}, deadline);

test("The consumer uses only the public entry", () => {
  compile();
  const source = read(consumer);
  assert.deepEqual(source.match(/\bimport\b/g), ["import"]);
  assert.match(source, /const \{ entry \} = await import\(compiled\)/);
  const path = join(clean, compiled);
  const imports = [...read(path).matchAll(/from "([^"]+)"/g)].map(([, specifier]) => specifier)
    .filter((name): name is string => !!name && !name.startsWith("node:")).map(name => resolve(dirname(path), name));
  const allowed = [modules.encode, modules.decode, modules.expectView, modules.reconcile,
    "test/testkit/recovery/v1/trace.js", recovery + "transitions.json", "src/canonical/jcs.js", "src/internal/deepFreeze.js"];
  assert.deepEqual(imports.sort(), allowed.map(file => join(clean, file)).sort());
  for (const file of imports) assert(existsSync(file));
  for (const hang of [false, true]) {
    const dir = mkdtempSync(join(workspace, "failure-"));
    try {
      cpSync(clean, dir, { recursive: true });
      if (hang) {
        appendFileSync(join(dir, compiled), "\nfor (;;) {}");
        assert.throws(() => run([consumer, join(dir, compiled), match, corpus, dir], timeoutProbe), { code: "ETIMEDOUT" });
      } else {
        const failed = child(dir, "unknown");
        assert.equal(failed.status, 1);
        assert.equal(failed.stdout, "");
      }
    } finally { remove(dir); }
    assert(!existsSync(dir));
  }
}, deadline);

const checks = ["readOnlyRestart", "atMostOneEffect", "resourceSurvival", "staleFence", "restoredFileBlocked", "unresolvedBlocked"];
const schedulePin = "90e428b3bf13b93cd8f33d15dea13d38337683331e281629c40d60fd12c5e856";
const scheduleDigest = sha(readFileSync("test/transition/crash/schedules.json"));
type Assertion = { ancestorTitles: string[]; title: string; status: string };
type Report = { success: boolean; testResults: { name: string; status: string; assertionResults: Assertion[] }[] };
// Each group of crash cases runs in its own child with its own time limit, so one slow case cannot use up the time of all 43.
const groups = Array.from({ length: Math.ceil(schedules.length / 8) }, (_, index) => schedules.slice(index * 8, index * 8 + 8).map(row => row.id));
const parts = new Map<number, Report>();
// With CI set, the crash file fails unless all 43 cases start in one process. Here each group checks its own cases instead.
const groupEnv = { ...process.env };
delete groupEnv.CI;
function groupReport(index: number) {
  const known = parts.get(index), group = groups[index];
  if (known) return known;
  assert(group);
  const path = join(workspace, "cuts-" + index + ".json");
  const child = run(["node_modules/vitest/vitest.mjs", "run", cutsFile, "--testNamePattern=" + group.join("|"),
    "--reporter=json", "--outputFile.json=" + path], deadline, groupEnv);
  assert.equal(child.status, 0, child.stderr + child.stdout);
  const parsed: Report = JSON.parse(read(path)), [suite] = parsed.testResults;
  assert(suite && parsed.testResults.length === 1 && suite.assertionResults.length === schedules.length);
  suite.assertionResults = suite.assertionResults.filter(row => group.includes(row.title));
  parts.set(index, parsed);
  return parsed;
}

function freshReport(): Report {
  const all = groups.map((_, index) => groupReport(index)), suites = all.flatMap(part => part.testResults);
  assert(suites.every(suite => suite.name === suites[0]?.name));
  return { success: all.every(part => part.success), testResults: [{
    name: suites[0]?.name ?? "", status: suites.every(suite => suite.status === "passed") ? "passed" : "failed",
    assertionResults: suites.flatMap(suite => suite.assertionResults),
  }] };
}

function crashes(input = freshReport()) {
  const [suite] = input.testResults;
  const assertions = suite?.assertionResults ?? [];
  const complete = input.success && input.testResults.length === 1 && suite?.name === resolve(cutsFile)
    && suite.status === "passed" && assertions.length === schedules.length;
  const cuts = schedules.map(({ id }) => {
    const matches = assertions.filter(row => row.ancestorTitles.length === 0 && row.title === id);
    return { id, passed: complete && matches.length === 1 && matches[0]?.status === "passed" };
  });
  const results: Record<string, boolean> = {};
  for (const key of checks) {
    const required = schedules.filter(row => row.checks.includes(key));
    results[key] = required.length > 0 && required.every(row => cuts.some(cut => cut.id === row.id && cut.passed));
  }
  return { scheduleDigest, cuts, checks: results };
}

test("Every crash result is required", () => {
  assert.equal(scheduleDigest, schedulePin);
  const rows = capture(), crash = crashes();
  assert.equal(decide(rows, crashes({ success: false, testResults: [] })).recommendation, "stop");
  assert.equal(decide(rows, { ...crash, cuts: crash.cuts.slice(1) }).recommendation, "stop");
  assert.equal(crash.cuts.length, 43);
  assert(crash.cuts.every(row => row.passed));
  for (const key of checks) {
    assert.equal(crash.checks[key], true);
    assert.equal(decide(rows, { ...crash, checks: without(crash.checks, key) }).recommendation, "stop");
  }
  for (const change of ["omit", "duplicate", "skipped", "failed", "foreign"]) {
    const copy = structuredClone(freshReport());
    const assertions = copy.testResults[0]?.assertionResults, first = assertions?.[0];
    assert(assertions && first);
    if (change === "omit") assertions.shift();
    else if (change === "duplicate") assertions[1] = first;
    else if (change === "foreign") first.ancestorTitles.push("other");
    else first.status = change;
    assert.equal(decide(rows, crashes(copy)).recommendation, "stop");
  }
}, deadline);

function agrees(row: Result) {
  const e = evidence(row.id);
  const { model, old, input, views, status } = e;
  const operation = sha(input.operationExport), journal = sha(input.journalExport);
  const expectedTrace = [
    { step: 1, call: "readPurchaseExport", argsDigest: operation, outcome: canonicalize(e.after.event) },
    { step: 2, call: "readJournalExport", argsDigest: journal, outcome: canonicalize(e.selected) },
    { step: 3, call: "transitions.json", argsDigest: sha(input.recoveryBytes), outcome: model.state },
    { step: 4, call: "reconcile", argsDigest: sha(canonicalize({ operation, journal })),
      outcome: canonicalize({ ...views, proofRequests: [], permittedCalls: model.permittedCalls }) },
  ];
  return isDeepStrictEqual(row, {
    id: row.id, status, oldOutcome: old.outcome, model, view: { ...views, rawDigests: { operation, journal }, trace: expectedTrace },
    discrepancies: { caseId: row.id, old, consumerStatus: status, authorityDifference: false, differences: [],
      model: { state: model.state, exposure: model.exposure, permittedCalls: model.permittedCalls, counts: zero },
      new: { ...views, traceDigest: traceDigest(expectedTrace) } },
    coverage: { caseId: row.id, operationDigest: operation, journalDigest: journal, origin: "synthetic",
      packetDigest: null, authenticatedPair: false },
  });
}

function decide(rows: Result[], crash: ReturnType<typeof crashes>) {
  const discrepancies = rows.map(row => row.discrepancies), coverage = { rows: rows.map(row => row.coverage), authentic: [] };
  const disallowedEffects = rows.flatMap(row => row.view.trace).filter(line => /^(send|claim|enroll|submit|submission)/i.test(line.call)).length;
  const authorityDifferences = discrepancies.filter(row => row.authorityDifference).length;
  const reasons = [];
  if (!isDeepStrictEqual(rows.map(row => row.id), ids) || !rows.every(agrees)) reasons.push("Incomplete or inconsistent evidence");
  if (authorityDifferences || disallowedEffects) reasons.push("Unexpected authority or effect");
  if (crash.scheduleDigest !== schedulePin || !isDeepStrictEqual(crash.cuts, schedules.map(({ id }) => ({ id, passed: true })))
      || !checks.every(key => crash.checks[key] === true)) reasons.push("Incomplete crash evidence");
  const recommendation = reasons.length ? "stop" : "narrow";
  if (!reasons.length) reasons.push("All synthetic cases agree and restart checks pass. No authenticated pairs were evaluated.");
  return { recommendation, reasons, reviewedAt: null, reviewer: null, counts: { cases: rows.length, authorityDifferences, disallowedEffects },
    discrepancies, coverage, crash };
}

function serialize(decision: ReturnType<typeof decide>) {
  const { discrepancies, coverage, crash, ...summary } = decision;
  const lines = (rows: object[]) => rows.map(row => "    " + JSON.stringify(row)).join(",\n");
  return `{
  "recommendation": ${JSON.stringify(summary.recommendation)},
  "reasons": ${JSON.stringify(summary.reasons)},
  "reviewedAt": null,
  "reviewer": null,
  "counts": ${JSON.stringify(summary.counts)},
  "discrepancies": [
${lines(discrepancies)}
  ],
  "coverage": {"rows": [
${lines(coverage.rows)}
  ], "authentic": []},
  "crash": {
    "scheduleDigest": "${crash.scheduleDigest}",
    "cuts": ${JSON.stringify(crash.cuts)},
    "checks": ${JSON.stringify(crash.checks)}
  }
}\n`;
}

function publish(dir: string, name: string, value: unknown, contents = JSON.stringify(value)) {
  const path = join(dir, name), staging = path + "." + randomUUID();
  writeFileSync(staging, contents, { flag: "wx", flush: true });
  renameSync(staging, path);
  assert.deepEqual(JSON.parse(read(path)), value);
}

function assemble(dir: string, rows: Result[]) {
  const decision = decide(rows, crashes());
  assert.deepEqual(rows.map(row => row.id), ids);
  publish(dir, "discrepancies.json", decision.discrepancies);
  publish(dir, "coverage.json", decision.coverage);
  publish(dir, "decision.json", decision, serialize(decision));
  return decision;
}

test("The decision matches the captured results", () => {
  const rows = capture();
  const stop = (changed: Result[]) => {
    const decision = decide(changed, crashes());
    assert.equal(decision.recommendation, "stop");
    return decision;
  };
  stop([...rows, ...rows]);
  stop(rows.slice(1));
  for (const change of ["duplicate", "coverage", "status", "call", "authentic", "send", "claim", "enrollment", "submission"]) {
    const changed = structuredClone(rows), row = changed[0];
    assert(row);
    if (change === "duplicate") changed[1] = row;
    else if (change === "coverage") row.coverage.journalDigest = other;
    else if (change === "status") row.status = "settled";
    else if (change === "call") row.discrepancies.model.permittedCalls.push("send");
    else if (change === "authentic") Object.assign(row.coverage, { authenticatedPair: true, origin: "authentic" });
    else {
      row.view.trace.push({ step: 5, call: change, argsDigest: issued, outcome: "sent" });
      assert.equal(stop(changed).counts.disallowedEffects, 1);
      continue;
    }
    stop(changed);
  }
  const interrupted = mkdtempSync(join(workspace, "interrupted-"));
  try {
    mkdirSync(join(interrupted, "coverage.json"));
    assert.throws(() => assemble(interrupted, rows), { code: "EISDIR" });
    assert(!existsSync(join(interrupted, "decision.json")));
  } finally { remove(interrupted); }
  const decision = assemble(workspace, rows);
  assert.equal(decision.recommendation, "narrow");
  assert.deepEqual(JSON.parse(read("test/transition/exit/decision.json")), decision);
}, deadline);
