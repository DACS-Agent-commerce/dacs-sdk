import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { expect, test, vi } from "vitest";
import { readPurchaseExport } from "../../adapters/legacy/client-purchase-v1/read.js";
import * as decoder from "../../contracts/src/recovery/v1/decode.js";
import { encode, TRANSITIONS_DIGEST } from "../../contracts/src/recovery/v1/encode.js";
import type { Expected, Observation, RecoveryInput, Snapshot } from "../../contracts/src/recovery/v1/types.js";
import { expectView, type RawCase } from "../../testkit/recovery/v1/model.js";
import { releaseProblems } from "../install/shipping.js";

const read = (path: string) => readFileSync(new URL(path, import.meta.url));
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const json = (value: unknown) => JSON.stringify(value, (_, member) =>
  member && typeof member === "object" && !Array.isArray(member)
    ? Object.fromEntries(Object.entries(member).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : member);
const bytes = (value: unknown) => Buffer.from(json(value));
const profileId = "dacs-chatgpt-plugin/sr2-wallet-agreement/v1", protocol = "dacs-sr2-wallet-agreement";
const issued = "a".repeat(64), other = "b".repeat(64), at = "2026-01-01T00:00:00.000Z";
const laneKey = 'devnet/native-wallet/["devnet","cc","aa"]', entryKey = "devnet/native-transfer/" + issued;
const inventoryDigest = "b75255060fef2cfcd2ebb250774138b83132a4283fc3044dadeff57c8d8f4e92";
const inventoryBytes = read("../cases/v1/inventory.json");
expect(sha(inventoryBytes)).toBe(inventoryDigest);
expect(JSON.parse(read("../../testkit/recovery/v1/manifest.json").toString()).cases).toBe(inventoryDigest);
type Case = Pick<RawCase, "id" | "expected"> & { export: string; sha256: string; binding: unknown };
const inventory = JSON.parse(inventoryBytes.toString());
const cases: Case[] = inventory.cases;
const transitions = read("../../contracts/src/recovery/v1/transitions.json");
expect(sha(transitions)).toBe(TRANSITIONS_DIGEST);
type Row = { from: string; observation: string; why: string | null; proof: boolean;
  exposure: Record<Snapshot["exposure"], Snapshot["exposure"]>; to: string; allowed: string[] };
const table: { rows: Row[] } = JSON.parse(transitions.toString());
expect(table).toStrictEqual({ format: "dacs-recovery-transitions", version: 1, rows: table.rows });
for (const row of table.rows) {
  expect(Object.keys(row)).toEqual(["from", "observation", "why", "proof", "exposure", "to", "allowed"]);
}

const pairs = {
  "no-send": ["01", "no-handoff", "no-handoff"],
  refusal: ["02", "refused", "refused"],
  "lost-reply": ["03", "handoff", "issued"],
  "saved-pointer-without-source-event": ["04", "saved-pointer", "missing-source"],
  "issued-match": ["05", "saved-pointer", "issued"],
  mismatch: ["06", "saved-pointer", "mismatch"],
  "rejected-hash": ["07", "handoff", "rejected"],
  "paid-delivery-missing-countersignature": ["08", "saved-pointer", "recorded"],
} as const;
type Id = keyof typeof pairs;
const stop = { state: "blocked", exposure: "none", permittedCalls: ["none"] };
const conflict = { state: "unresolved", exposure: "exposed", permittedCalls: ["none"] };
const possible = { state: "unresolved", exposure: "possible" };
const outcomes = {
  "no-handoff": stop, refused: stop, handoff: { ...possible, permittedCalls: ["readJournal"] },
  "saved-pointer": { ...possible, permittedCalls: ["readSourceEvent"] },
  "missing-source": { ...possible, permittedCalls: ["none"] },
  issued: { ...conflict, permittedCalls: ["readOperation", "readSourceEvent", "readJournal"] },
  recorded: conflict, mismatch: conflict, rejected: conflict,
} as const;

function fixture(id: Id) {
  const [i] = pairs[id], operationId = "10" + i, accountId = "20" + i, jobId = "30" + i, journalId = i.repeat(16);
  const subject = Object.freeze({ role: "buyer", accountId, jobId, profileId } as const);
  const requestDigest = sha(bytes({ listingId: i, version: 1, seller: "bb", wallet: "aa", protocol }));
  const selector = { journalId, laneKey, entryKey };
  const binding = Object.freeze({ operationId, subject, requestDigest, ...selector, beforeRevision: 1, afterRevision: 2 });
  const row = cases.find(item => item.id === id);
  if (!row) throw Error(id);
  expect(row).toMatchObject({ provenance: "synthetic", disclosure: "redacted", export: "redacted/" + id + ".json" });
  expect(row.binding).toStrictEqual(binding);
  const original = read("../cases/v1/" + row.export);
  expect(sha(original)).toBe(row.sha256);

  const rejected = i === "07", delivered = i === "08", found = i >= "03" && i !== "04";
  const approval = i === "01" ? "unasked" : i === "02" ? "bad_signature" : "approved";
  const status = i === "01" ? "agreement_pending" : i === "02" ? "awaiting_approval"
    : rejected ? "payment_uncertain" : delivered ? "settled_verified" : "payment_handoff";
  const events: { type: string; seq: number; data: object }[] = [];
  function append(type: string, data = {}) {
    const event = { type, seq: events.length + 1, data };
    events.push(event);
    return event;
  }
  append("created", { status: "agreement_pending" });
  if (i !== "01") append("protocol_commitment", { stage: "seller-committed", outcome: "verified" });
  if (approval === "approved") {
    append("approved");
    append("payment_handoff", { nonceFence: 6, expectedNonce: 7 });
  }
  const reported = rejected || delivered ? append("broadcast_reported", { txHash: issued, source: "retained-native-journal" }) : null;
  if (rejected) {
    const reason = "transaction nonce is not the pre-saved expected nonce";
    append("pointer_rejected", { txHash: issued, reason });
    append("payment_uncertain", { reason });
  }
  if (delivered) {
    append("settled_verified", { txHash: issued, blockNumber: 11 });
    append("protocol_delivery", { stage: "delivered", outcome: "verified" });
  }
  const state = delivered ? { protocol: { stage: "delivered", delivery: { status: "delivered" } } } : {};
  const operation = { id: operationId, accountId, jobId, requestHash: requestDigest, termsHash: "c".repeat(64),
    kind: "purchase", status, events, state };
  const reportedTxHash = i === "06" ? other : ["04", "05", "08"].includes(i) ? issued : null;
  const pointer = { reportedTxHash, verifiedAt: delivered ? at : null }, sourceEvent = delivered ? reported : null;
  const journal = { journalId, laneKey, entries: found ? [{ hash: issued, key: entryKey, status: "issued" }] : [] };
  const retained = found ? { hash: issued, laneKey } : null;
  const pins = { chainIdentity: "cc", network: "devnet", pinVersion: 1 };
  const coordinates = i < "03" ? null : { amountOs: "1000", expectedNonce: 7, from: "aa", nonceFence: 6, payload: "dd", target: "bb" };
  const content = { amount: "1000", from: "aa", nonce: 7, to: "bb", type: "native" };
  const signed = { hash: issued, networkBinding: pins, nonce: 7, signedTransaction: { content, hash: issued } };
  const witness = { approval, coordinates, pins, intents: found ? [{ ...signed, key: entryKey }] : [],
    lane: found ? { ...signed, key: laneKey } : null, claim: i === "04" ? null : "unread", dispatch: i === "04" ? [] : "unread" };
  const plan = { key: { phase: "payment", leg: "native", occurrence: 0 }, exact: requestDigest, resources: [laneKey] };
  const before = { format: "dacs-recovery", version: 1, operationId, subject, requestDigest, journalId, plan, selector,
    revision: 1, operation, pointer, sourceEvent, approval, coordinates, rejectedHashes: rejected ? [issued] : [], prior: null, readback: null } as const;
  const after = { ...before, revision: 2, prior: before, readback: { journal, retained, witness } };
  const facts = { operation, pointer, journal, sourceEvent, retained, witness, before, after };
  const checked: typeof facts = JSON.parse(original.toString());
  expect(checked).toStrictEqual(facts);
  return { ...checked, binding, expected: row.expected };
}

type Fixture = ReturnType<typeof fixture>;
function sqlExport(id: Id, op: Fixture["operation"]) {
  const operation = { id: op.id, account_id: op.accountId, job_id: op.jobId, kind: op.kind, status: op.status,
    request_hash: op.requestHash, terms_hash: op.termsHash, terms: "{}", state: json(op.state), idempotency_key: id,
    subject_id: null, handoff_expires_at: null, handoff_token_hash: "0".repeat(64), created_at: at, updated_at: at, expires_at: at };
  const events = op.events.map(({ type, seq, data }) => ({ operation_id: op.id, at, type, seq, data: json(data) }));
  return { operation, events };
}

function observe(f: Fixture, after: boolean): Observation {
  if (f.witness.approval === "unasked") return { kind: "unknown", why: "no-handoff" };
  if (f.witness.approval === "bad_signature") return { kind: "unknown", why: "refused" };
  const saved = f.pointer.reportedTxHash;
  if (!after) return { kind: "unknown", why: saved ? "saved-pointer" : "handoff" };
  const [entry] = f.journal.entries;
  if (!entry) return { kind: "unknown", why: "missing-source" };
  const source = f.after.selector;
  if (f.after.rejectedHashes.includes(entry.hash)) return { kind: "conflict", why: "rejected", source, artifacts: [] };
  if (saved && saved !== entry.hash) return { kind: "conflict", why: "mismatch", source, artifacts: [] };
  return { kind: f.sourceEvent ? "recorded" : "issued", source, artifacts: [{ kind: "transfer", hash: entry.hash }] };
}

function step(f: Fixture, after: boolean, prior: Snapshot, label: keyof typeof outcomes) {
  const snapshot = after ? f.after : f.before;
  const { operationId, subject, requestDigest, journalId, beforeRevision, afterRevision } = f.binding;
  const revision = after ? afterRevision : beforeRevision;
  const expected: Expected = { operationId, subject, revision, request: requestDigest, journalId, laneKey, entryKey, prior };
  expect([snapshot.selector.entryKey, expected.entryKey]).toEqual([entryKey, entryKey]);
  const observation = observe(f, after);
  const why = "why" in observation ? observation.why : null;
  const proof = "artifacts" in observation && observation.artifacts.length === 2;
  const matches = table.rows.filter(r => r.from === prior.state && r.observation === observation.kind && r.why === why && r.proof === proof);
  const [row] = matches;
  if (!row || matches.length !== 1) throw Error(label);
  const nextExposure = row.exposure[prior.exposure];
  const input: RecoveryInput = { format: snapshot.format, version: snapshot.version, operationId: snapshot.operationId,
    subject: snapshot.subject, revision: snapshot.revision, requestDigest: snapshot.requestDigest, journalId: snapshot.journalId,
    plan: snapshot.plan, prior, event: { observation, nextExposure } };
  const source = { journalId, laneKey, entryKey };
  const pinned = label === "issued" || label === "recorded" ? { kind: label, source, artifacts: [{ kind: "transfer", hash: issued }] }
    : label === "mismatch" || label === "rejected" ? { kind: "conflict", why: label, source, artifacts: [] }
    : { kind: "unknown", why: label };
  const outcome = outcomes[label];
  expect(input).toStrictEqual({ format: "dacs-recovery", version: 1, operationId, subject, revision, requestDigest, journalId,
    plan: { key: { phase: "payment", leg: "native", occurrence: 0 }, exact: requestDigest, resources: [laneKey] },
    prior, event: { observation: pinned, nextExposure: outcome.exposure } });
  expect({ state: row.to, exposure: nextExposure, permittedCalls: row.allowed }).toStrictEqual(outcome);
  const recovery = encode(input), result = decoder.decode(recovery, expected);
  if (!result.ok) throw Error(result.problem);
  expect(result.value).toStrictEqual({ ...input, ...outcome });
  return { expected, input, recovery, value: result.value, paired: { bytes: bytes(snapshot), expectedRevision: revision, requestDigest, journalId } };
}

function sample(id: Id) {
  const f = fixture(id), [, first, second] = pairs[id];
  const stepBefore = step(f, false, { state: "clear", exposure: "none" }, first);
  const { state, exposure } = stepBefore.value;
  const after = step(f, true, { state, exposure }, second);
  const raw: RawCase = { id, before: stepBefore.paired, after: after.paired, expected: f.expected };
  const sql = sqlExport(id, f.operation);
  return { ...after, raw, sql, original: bytes(sql) };
}

test("the purchase adapters join no workspace and ship in no package", () => {
  const at = (path: string) => new URL("../../../" + path, import.meta.url), { files, workspaces } = JSON.parse(readFileSync(at("package.json"), "utf8"));
  const children = ["create-dacs-agent", "dacs-client", "dacs-node", "dacs-seller", "dev-workspace-links"];
  const manifests = ["package.json", ...children.map(name => "packages/" + name + "/package.json")], lock = "package-lock.json";
  for (const path of [...manifests, lock, "test/adapters/legacy/client-purchase-v1/read.ts"]) expect(realpathSync(at(path))).toBe(realpathSync(at(".")) + "/" + path);
  const paths = [...readdirSync(at("test")), ...readdirSync(at("test/adapters"), { recursive: true, encoding: "utf8" })];
  const own = (path: string) => path.endsWith("package.json"), reaches = (entry: string) => /^(\W|test)|\.\.|[*?[{]/.test(entry);
  expect(releaseProblems()).toEqual([]);
  expect([readdirSync(at("packages")).sort(), workspaces, paths.filter(own), files.filter(reaches)]).toEqual([children, ["packages/*"], [], []]);
  expect([[...paths, "legacy/package.json"].filter(own), [...files, "test/adapters"].filter(reaches)]).toEqual([["legacy/package.json"], ["test/adapters"]]);
});
test("the pinned inventory binds eight distinct exports to matching independent recovery views", () => {
  expect(inventory).toMatchObject({ format: "dacs-transition-cases", version: 1,
    pins: { sdk: "20d88ce8d20d74b1ea052f7c82c313b6ebee81c5", profile: profileId } });
  expect(cases.map(row => row.id).sort()).toEqual(Object.keys(pairs).sort());
  for (const id of Object.keys(pairs) as Id[]) {
    const { raw, value } = sample(id);
    expect(expectView(raw)).toStrictEqual({ state: value.state, exposure: value.exposure, permittedCalls: value.permittedCalls,
      proofRequests: [], counts: { sends: 0, claims: 0, enrollments: 0 } });
  }
});

function accepted(s = sample("issued-match")) {
  const result = readPurchaseExport(s.original, s.expected, s.recovery);
  expect(result).toStrictEqual({ ok: true, value: s.value, rawDigest: sha(s.original) });
  return s;
}
function refused(s: ReturnType<typeof sample>, reason: string, sql = s.original, expected = s.expected, recovery = s.recovery) {
  expect(readPurchaseExport(sql, expected, recovery)).toStrictEqual({ ok: false, quarantine: { reason, rawDigest: sha(sql) } });
}
function agree(id: Id) {
  const { original, recovery, expected, raw, value: sampleValue } = sample(id);
  const result = readPurchaseExport(original, expected, recovery);
  if (!result.ok) throw Error(result.quarantine.reason);
  const { state, exposure, permittedCalls } = result.value;
  expect(result).toStrictEqual({ ok: true, rawDigest: sha(original), value: sampleValue });
  expect({ outcome: state, permittedCalls }).toStrictEqual(raw.expected);
  expect(expectView(raw)).toStrictEqual({ state, exposure, permittedCalls, proofRequests: [], counts: { sends: 0, claims: 0, enrollments: 0 } });
}
test("a purchase stopped before handoff stays blocked", () => agree("no-send"));
test("a refused approval stays blocked", () => agree("refusal"));
test("a lost reply permits only reads of the issued transfer", () => agree("lost-reply"));
test("a saved pointer without a source event or entry stays unresolved", () => agree("saved-pointer-without-source-event"));
test("a matching issued transfer without a source event permits only reads", () => agree("issued-match"));
test("a saved hash that differs from the issued hash stops further calls", () => agree("mismatch"));
test("a rejected hash remains unresolved without further calls", () => agree("rejected-hash"));
test("verified SQL status and delivery without a countersignature cannot establish settlement", () => agree("paid-delivery-missing-countersignature"));

test("every row needs recovery bytes and every binding member", () => {
  for (const id of Object.keys(pairs) as Id[]) {
    const s = accepted(sample(id));
    // @ts-expect-error Simulate an omitted argument at the JavaScript boundary.
    expect(readPurchaseExport(s.original, s.expected)).toStrictEqual({ ok: false,
      quarantine: { reason: "insufficient_recovery_evidence", rawDigest: sha(s.original) } });
    for (const key of Object.keys(s.expected)) {
      const partial = { ...s.expected };
      Reflect.deleteProperty(partial, key);
      refused(s, "insufficient_recovery_evidence", s.original, partial);
    }
  }
});
test("malformed subjects, lookup keys and priors preserve the decoder refusal", () => {
  const s = accepted();
  for (const change of [{ subject: { ...s.expected.subject, jobId: "" } }, { laneKey: "" }, { entryKey: "" },
    { prior: { ...s.expected.prior, extra: true } }]) refused(s, "invalid_expected", s.original, { ...s.expected, ...change });
});
test("an independently pinned null entry accepts only a sourceless event", () => {
  const empty = accepted(sample("no-send")), sourced = accepted();
  accepted({ ...empty, expected: { ...empty.expected, entryKey: null } });
  refused(sourced, "wrong_identity", sourced.original, { ...sourced.expected, entryKey: null });
});

function revisions(s: ReturnType<typeof sample>) {
  const stale = { ...s.expected, revision: 3 }, ahead = { ...s.expected, revision: 1 };
  expect(decoder.decode(s.recovery, stale)).toEqual({ ok: false, problem: "stale_revision" });
  refused(s, "stale_revision", s.original, stale);
  expect(decoder.decode(s.recovery, ahead)).toStrictEqual({ ok: true, value: s.value });
  refused(s, "revision_mismatch", s.original, ahead);
  accepted(s);
}
test("fresh copies after restart enforce the same exact revision", () => {
  const s = accepted();
  revisions(s);
  revisions({ ...s, original: Buffer.from(s.original), recovery: s.recovery.slice(), expected: structuredClone(s.expected) });
});
test("records and same-status updates do not advance recovery", () => {
  const s = accepted(), events = s.sql.events;
  for (const type of ["wallet_error", "protocol_step"]) {
    events.push({ operation_id: s.sql.operation.id, seq: events.length + 1, type, at, data: "{}" });
    accepted({ ...s, original: bytes(s.sql) });
  }
});
test("SQL identity, request, buyer role and event ownership must match", () => {
  const s = accepted(), { operation, events } = s.sql;
  for (const change of [{ id: "99" }, { account_id: "99" }, { job_id: "99" }, { request_hash: other }]) {
    const owned = events.map(event => ({ ...event, operation_id: change.id ?? operation.id }));
    refused(s, "wrong_identity", bytes({ operation: { ...operation, ...change }, events: owned }));
  }
  refused(s, "foreign_event", bytes({ operation, events: events.map(e => e.seq === 2 ? { ...e, operation_id: "99" } : e) }));
  const subject = { ...s.expected.subject, role: "seller" } as const;
  refused(s, "wrong_identity", s.original, { ...s.expected, subject }, encode({ ...s.input, subject }));
});
test("changing one independent binding cannot be repaired by either export", () => {
  const s = accepted(), { subject, prior } = s.expected;
  const check = (change: Partial<Expected>, reason = "wrong_identity") => refused(s, reason, s.original, { ...s.expected, ...change });
  check({ request: other }, "changed_request");
  check({ journalId: "99" }, "different_wallet");
  for (const change of [{ operationId: "99" }, { laneKey: "other" }, { entryKey: "other" }]) check(change);
  for (const field of Object.keys(subject)) check({ subject: { ...subject, [field]: field === "role" ? "seller" : "99" } });
  check({ prior: { ...prior, state: "clear" } }, "wrong_prior");
  check({ prior: { ...prior, exposure: "none" } }, "wrong_prior");
});
test("malformed SQL, incomplete columns and unknown vocabulary quarantine the original bytes", () => {
  const s = accepted(), { operation, events } = s.sql;
  for (const bad of [Buffer.from("{"), Buffer.from([255]), bytes({ operation }), bytes({ ...s.sql, extra: 1 }),
    Buffer.from(s.original.toString().replace('"kind":', '"kind":"other","kind":'))]) refused(s, "invalid_export", bad);
  const change = (patch: object) => bytes({ operation: { ...operation, ...patch }, events });
  for (const key of Object.keys(operation)) refused(s, "invalid_operation", change({ [key]: undefined }));
  for (const patch of [{ terms_hash: "bad" }, { state: "[]" }, { terms: "{" }, { kind: "listing" }])
    refused(s, "invalid_operation", change(patch));
  refused(s, "unknown_status", change({ status: "other" }));
  const alter = (patch: object) => bytes({ operation, events: events.map(e => e.seq === 2 ? { ...e, ...patch } : e) });
  for (const patch of [{ seq: 1 }, { seq: 4 }, { data: "{" }, { at: undefined }]) refused(s, "invalid_event", alter(patch));
  refused(s, "unknown_event", alter({ type: "other" }));
  refused(s, "malformed", s.original, s.expected, Buffer.from("{"));
});
test("a saved seller approval is read while a misspelled one is refused", () => {
  const s = accepted(), { operation, events } = s.sql;
  const renamed = (type: string) => bytes({ operation, events: events.map(e => e.seq === 2 ? { ...e, type } : e) });
  accepted({ ...s, original: renamed("protocol_seller_approval_saved") });
  refused(s, "unknown_event", renamed("protocol_seller_approval_save"));
});
test("repeated reads preserve inputs and hash the original SQL whitespace", () => {
  const s = accepted(), copy = sample("issued-match");
  accepted(s);
  expect(s).toStrictEqual(copy);
  const spaced = Buffer.concat([s.original, Buffer.from(" ")]);
  expect(sha(spaced)).not.toBe(sha(s.original));
  accepted({ ...s, original: spaced });
});
test("an unauthenticated proof cannot authorize settlement or a write", () => {
  const s = accepted(), { observation } = s.input.event;
  if (observation.kind !== "issued") throw Error("expected issued transfer");
  const recovery = encode({ ...s.input, event: { ...s.input.event, observation: { ...observation,
    artifacts: [{ kind: "transfer", hash: issued }, { kind: "proof", digest: other }] } } });
  expect(readPurchaseExport(s.original, s.expected, recovery)).toMatchObject({ ok: true, value: { state: "unresolved", permittedCalls: ["none"] } });
  const spy = vi.spyOn(decoder, "decode");
  try {
    // @ts-expect-error Settlement is outside the decoder's return type.
    spy.mockReturnValueOnce({ ok: true, value: { ...s.value, state: "settled" } });
    refused(s, "invalid_transition");
    // @ts-expect-error A write is outside the decoder's read-only contract.
    spy.mockReturnValueOnce({ ok: true, value: { ...s.value, permittedCalls: ["send"] } });
    refused(s, "invalid_transition");
  } finally { spy.mockRestore(); }
});
test("the reader imports only hashing and the recovery decoder and types", () => {
  const source = read("../../adapters/legacy/client-purchase-v1/read.ts").toString();
  expect([...source.matchAll(/(?:from\s+|import\s*\(?|require\s*\()["']([^"']+)/g)].map(m => m[1]).sort()).toEqual([
    "../../../contracts/src/recovery/v1/decode.js", "../../../contracts/src/recovery/v1/types.js", "node:crypto",
  ]);
});
