import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "vitest";
import { readJournalExport, type JournalExpected } from "../../adapters/legacy/client-wallet-v1/read.js";
import { readPurchaseExport } from "../../adapters/legacy/client-purchase-v1/read.js";
import { decode } from "../../contracts/src/recovery/v1/decode.js";
import { encode, TRANSITIONS_DIGEST } from "../../contracts/src/recovery/v1/encode.js";
import type { Expected, Observation, RecoveryInput, Snapshot } from "../../contracts/src/recovery/v1/types.js";
import { expectView, type RawCase } from "../../testkit/recovery/v1/model.js";

const read = (path: string) => readFileSync(new URL(path, import.meta.url));
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const bytes = (value: unknown) => Buffer.from(JSON.stringify(value, (_, member: unknown) =>
  member && typeof member === "object" && !Array.isArray(member)
    ? Object.fromEntries(Object.entries(member).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : member));
const profileId = "dacs-chatgpt-plugin/sr2-wallet-agreement/v1";
const hash = "a".repeat(64), other = "b".repeat(64), at = new Date(1767225600000).toISOString();
const laneKey = 'devnet/native-wallet/["devnet","cc","aa"]', entryKey = "devnet/native-transfer/" + hash;
const entry = { key: entryKey, hash, status: "issued" };
const envelope = (journal: unknown, requestDigest: string) =>
  ({ format: "dacs-durable-wallet-journal", version: 1, requestDigest, journal });

const inventoryHash = "b75255060fef2cfcd2ebb250774138b83132a4283fc3044dadeff57c8d8f4e92";
const inventoryBytes = read("../cases/v1/inventory.json");
assert.equal(JSON.parse(read("../../testkit/recovery/v1/manifest.json").toString()).cases, inventoryHash);
assert.equal(sha(inventoryBytes), inventoryHash);
const inventory: typeof import("../cases/v1/inventory.json") = JSON.parse(inventoryBytes.toString());
const ids = ["no-send", "refusal", "lost-reply", "saved-pointer-without-source-event",
  "issued-match", "mismatch", "rejected-hash", "paid-delivery-missing-countersignature"];
assert.equal(inventory.format, "dacs-transition-cases");
assert.equal(inventory.version, 1);
assert.deepEqual(inventory.pins, { profile: profileId, sdk: "20d88ce8d20d74b1ea052f7c82c313b6ebee81c5" });
assert.deepEqual(inventory.cases.map(row => row.id), ids);
const transitions = read("../../contracts/src/recovery/v1/transitions.json");
assert.equal(sha(transitions), TRANSITIONS_DIGEST);
type Row = { from: string; observation: string; why: string | null; proof: boolean;
  exposure: Record<string, Snapshot["exposure"]>; to: string; allowed: string[] };
const table: { rows: Row[] } = JSON.parse(transitions.toString());
assert.deepEqual(table, { format: "dacs-recovery-transitions", version: 1, rows: table.rows });

type Event = { seq: number; type: string; data: { txHash?: string; source?: string } };
type Operation = { id: string; kind: string; status: string; state: unknown; events: Event[];
  accountId: string; jobId: string; requestHash: string; termsHash: string };
const sources = ["portal", "portal-wallet-error", "verify_deal", "source-readback", "retained-native-journal"];
function history(events: Event[], pointer: string | null) {
  const sourceEvent = pointer && events.find(e => ["broadcast_reported", "reported_hash_replaced"].includes(e.type)
    && e.data.txHash === pointer && e.data.source && sources.includes(e.data.source));
  const rejectedHashes = events.filter(e => e.type === "pointer_rejected").map(e => {
    assert(e.data.txHash && /^[a-f0-9]{64}$/.test(e.data.txHash));
    return e.data.txHash;
  });
  return { sourceEvent: sourceEvent ?? null, rejectedHashes };
}

function fixture(id: string) {
  const index = ids.indexOf(id), i = String(index + 1).padStart(2, "0"), row = inventory.cases[index];
  assert(row && row.provenance === "synthetic" && row.disclosure === "redacted" && row.export === `redacted/${id}.json`);
  const original = read("../cases/v1/" + row.export);
  assert.equal(sha(original), row.sha256);
  const copy: { operation: Operation; pointer: { reportedTxHash: string | null }; before: unknown; after: unknown } =
    JSON.parse(original.toString());
  const compact = original.toString().replace(/"(?:[^"\\]|\\.)*"|\s+/g, token => token.startsWith('"') ? token : "");
  assert.equal(compact, JSON.stringify(copy)); // Duplicate names cannot round-trip.
  const { operation, pointer: { reportedTxHash: pointer } } = copy;
  const operationId = "10" + i, journalId = i.repeat(16);
  const subject = { role: "buyer" as const, accountId: "20" + i, jobId: "30" + i, profileId };
  const requestDigest = sha(bytes({ listingId: i, version: 1, seller: "bb", wallet: "aa", protocol: "dacs-sr2-wallet-agreement" }));
  const selector = { journalId, laneKey, entryKey };
  const binding = { operationId, subject, requestDigest, ...selector };
  assert.deepEqual(row.binding, { ...binding, beforeRevision: 1, afterRevision: 2 });
  const plan = { key: { phase: "payment", leg: "native", occurrence: 0 }, exact: requestDigest, resources: [laneKey] };
  const delivered = id === "paid-delivery-missing-countersignature", orphan = id === "saved-pointer-without-source-event";
  const empty = index < 2 || orphan;
  const status = ["agreement_pending", "awaiting_approval", "payment_handoff", "payment_handoff",
    "payment_handoff", "payment_handoff", "payment_uncertain", "settled_verified"];
  assert.equal(operation.status, status[index]);
  const approval = index === 0 ? "unasked" : index === 1 ? "bad_signature" : "approved";
  const coordinates = index < 2 ? null : { amountOs: "1000", expectedNonce: 7, from: "aa", nonceFence: 6, payload: "dd", target: "bb" };
  assert.deepEqual([operation.id, operation.accountId, operation.jobId, operation.requestHash, operation.kind],
    [operationId, subject.accountId, subject.jobId, requestDigest, "purchase"]);
  assert.deepEqual(operation.state, delivered ? { protocol: { stage: "delivered", delivery: { status: "delivered" } } } : {});
  assert.equal(pointer, id === "mismatch" ? other : orphan || id === "issued-match" || delivered ? hash : null);
  const { sourceEvent, rejectedHashes } = history(operation.events, pointer);
  assert.equal(Boolean(sourceEvent), delivered);
  assert.deepEqual(rejectedHashes, id === "rejected-hash" ? [hash] : []);
  const pins = { network: "devnet", chainIdentity: "cc", pinVersion: 1 };
  const signedTransaction = { content: { amount: "1000", from: "aa", nonce: 7, to: "bb", type: "native" }, hash };
  const record = { hash, networkBinding: pins, nonce: 7, signedTransaction };
  const witness = { approval, coordinates, pins, intents: empty ? [] : [{ ...record, key: entryKey }],
    lane: empty ? null : { ...record, key: laneKey }, claim: orphan ? null : "unread", dispatch: orphan ? [] : "unread" };
  const journal = { journalId, laneKey, entries: empty ? [] : [entry] }, retained = empty ? null : { hash, laneKey };
  const readback = { journal, retained, witness };
  const saved = { operation, pointer: { reportedTxHash: pointer, verifiedAt: delivered ? at : null }, sourceEvent };
  const identity = { format: "dacs-recovery", version: 1, operationId, subject, requestDigest, journalId, plan } as const;
  const before = { ...identity, selector, ...saved, approval, coordinates, rejectedHashes, revision: 1, prior: null, readback: null };
  const after = { ...before, revision: 2, prior: before, readback };
  assert.deepEqual(copy, { ...saved, ...readback, before, after });
  const side = (snapshot: unknown, expectedRevision: number) => ({ bytes: bytes(snapshot), expectedRevision, requestDigest, journalId });
  const raw: RawCase = { id, before: side(copy.before, 1), after: side(copy.after, 2), expected: row.expected };
  return { raw, identity, before, after, selector };
}

const stop = { state: "blocked", exposure: "none", permittedCalls: ["none"] };
const missing = { state: "unresolved", exposure: "possible", permittedCalls: ["none"] };
const projections = {
  "no-handoff": stop, refused: stop, "missing-source": missing,
  handoff: { ...missing, permittedCalls: ["readJournal"] },
  "saved-pointer": { ...missing, permittedCalls: ["readSourceEvent"] },
  issued: { ...missing, exposure: "exposed", permittedCalls: ["readOperation", "readSourceEvent", "readJournal"] },
  mismatch: { ...missing, exposure: "exposed" }, rejected: { ...missing, exposure: "exposed" },
  recorded: { ...missing, exposure: "exposed" },
};
type Step = keyof typeof projections;
function checkStep(pair: ReturnType<typeof fixture>, prior: Snapshot, revision: number, step: Step) {
  const { identity, selector: source } = pair;
  const observation: Observation = step === "issued" || step === "recorded"
    ? { kind: step, source, artifacts: [{ kind: "transfer", hash }] }
    : step === "mismatch" || step === "rejected" ? { kind: "conflict", why: step, source, artifacts: [] }
    : { kind: "unknown", why: step };
  const why = "why" in observation ? observation.why : null;
  const matches = table.rows.filter(r => r.from === prior.state && r.observation === observation.kind && r.why === why && !r.proof);
  const [row] = matches;
  assert(row && matches.length === 1);
  const nextExposure = row.exposure[prior.exposure];
  assert(nextExposure);
  const projection = { state: row.to, exposure: nextExposure, permittedCalls: row.allowed };
  assert.deepEqual(projection, projections[step]);
  const input: RecoveryInput = { ...identity, revision, prior, event: { observation, nextExposure } };
  const expected: Expected = { operationId: identity.operationId, subject: identity.subject,
    revision, request: identity.requestDigest, ...source, prior };
  const recovery = encode(input);
  assert(recovery.length <= 16384);
  const result = decode(recovery, expected);
  assert(result.ok);
  assert.deepEqual(result.value, { ...input, ...projection });
  return { recovery, expected, value: result.value, projection, observation };
}

function checkReaders(pair: ReturnType<typeof fixture>, current: ReturnType<typeof checkStep>) {
  const { after, raw, selector } = pair, { operation, pointer, sourceEvent, rejectedHashes, readback } = after;
  const { id, accountId, kind, requestHash, status, termsHash, state, jobId } = operation;
  const sqlRow = { id, account_id: accountId, kind, idempotency_key: raw.id, request_hash: requestHash, status,
    subject_id: null, terms: "{}", terms_hash: termsHash, state: bytes(state).toString(), job_id: jobId,
    handoff_token_hash: "0".repeat(64), handoff_expires_at: null, created_at: at, updated_at: at, expires_at: at };
  const events = operation.events.map(({ seq, type, data }) => ({ operation_id: id, seq, at, type, data: bytes(data).toString() }));
  const sql = bytes({ operation: sqlRow, events });
  const result = readPurchaseExport(sql, current.expected, current.recovery);
  assert.deepEqual(result, { ok: true, value: current.value, rawDigest: sha(sql) });
  const checked = events.map(({ operation_id, seq, type, data }, position): Event => {
    assert.equal(operation_id, after.operationId);
    assert.equal(seq, position + 1);
    return { seq, type, data: JSON.parse(data) };
  });
  assert.deepEqual(checked, operation.events);
  const saved = pointer.reportedTxHash, facts = history(checked, saved);
  assert.deepEqual(facts, { sourceEvent, rejectedHashes });
  const issued = readback.journal.entries[0];
  assert.deepEqual(readback.retained, issued ? { hash: issued.hash, laneKey } : null);
  if (!after.coordinates || facts.sourceEvent) return;
  const expected = { ...selector, requestDigest: after.requestDigest, revision: 2, pointer: saved, rejectedHashes: facts.rejectedHashes };
  const journal = bytes(envelope(readback.journal, after.requestDigest));
  const readout = readJournalExport(journal, expected);
  assert.deepEqual(readout, { ok: true, observations: [current.observation], rawDigest: sha(journal) });
  assert(readout.ok);
  assert.deepEqual(readout.observations, [current.value.event.observation]);
}

function agree(id: string, savedStep: Step, currentStep: Step, removeRejection = false) {
  const pair = fixture(id), { raw } = pair;
  const model = expectView(raw);
  assert.deepEqual(model.proofRequests, []);
  assert.deepEqual(model.counts, { sends: 0, claims: 0, enrollments: 0 });
  if (removeRejection) {
    const events = pair.before.operation.events.filter(e => e.type !== "pointer_rejected")
      .map((e, index) => ({ ...e, seq: index + 1 }));
    const operation = { ...pair.before.operation, events };
    const facts = history(events, pair.before.pointer.reportedTxHash);
    assert.deepEqual(facts.rejectedHashes, []);
    pair.before = { ...pair.before, operation, ...facts };
    pair.after = { ...pair.after, operation, ...facts, prior: pair.before };
  }
  const { before, after } = pair;
  const pointer = before.pointer.reportedTxHash;
  const initial = before.approval === "unasked" ? "no-handoff" : before.approval === "bad_signature" ? "refused"
    : pointer ? "saved-pointer" : "handoff";
  assert.equal(initial, savedStep);
  const { state, exposure } = checkStep(pair, { state: "clear", exposure: "none" }, 1, initial).value;
  const retained = after.readback.retained;
  const observed = !after.coordinates ? initial : after.sourceEvent ? "recorded" : !retained ? "missing-source"
    : pointer && pointer !== retained.hash ? "mismatch" : after.rejectedHashes.includes(retained.hash) ? "rejected" : "issued";
  assert.equal(observed, currentStep);
  const current = checkStep(pair, { state, exposure }, 2, observed);
  if (!removeRejection) {
    assert.deepEqual({ state: model.state, exposure: model.exposure, permittedCalls: model.permittedCalls }, current.projection);
    assert.deepEqual(raw.expected, { outcome: current.value.state, permittedCalls: current.value.permittedCalls });
  }
  checkReaders(pair, current);
}

test("an unasked approval stops before journal lookup", () => agree("no-send", "no-handoff", "no-handoff"));
test("a refused approval stops before journal lookup", () => agree("refusal", "refused", "refused"));
test("a lost reply permits ordered reads for the issued transfer", () => agree("lost-reply", "handoff", "issued"));
test("a saved pointer with an empty lane leaves no permitted calls", () =>
  agree("saved-pointer-without-source-event", "saved-pointer", "missing-source"));
test("a matching issue without a source event allows only ordered reads", () => agree("issued-match", "saved-pointer", "issued"));
test("a different saved hash conflicts with the issued transfer", () => agree("mismatch", "saved-pointer", "mismatch"));
test("a cleared pointer keeps its rejection across recovery", () => agree("rejected-hash", "handoff", "rejected"));
test("a recorded delivery without a countersignature stays unresolved", () =>
  agree("paid-delivery-missing-countersignature", "saved-pointer", "recorded"));
test("removing only the rejection restores the issued transfer", () => agree("rejected-hash", "handoff", "issued", true));

const source = { journalId: "01".repeat(16), laneKey, entryKey };
const expected: JournalExpected = { ...source, requestDigest: hash, revision: 2, pointer: null, rejectedHashes: [] };
const journal = { journalId: source.journalId, laneKey, entries: [entry] };
const copy = envelope(journal, hash);
const empty = { ...journal, entries: [] }, absent = { ...empty, laneKey: null };
const unrelated = { ...entry, key: entryKey + " " };
const missingEntry = { kind: "unknown", why: "missing-entry" };
const conflict = (why: string) => ({ kind: "conflict", why, source, artifacts: [] });
const transfer = { kind: "issued", source, artifacts: [{ kind: "transfer", hash }] };
function observe(journalCopy: unknown, observation: unknown, changes: Partial<JournalExpected> = {}) {
  const original = bytes(envelope(journalCopy, hash));
  assert.deepEqual(readJournalExport(original, { ...expected, ...changes }),
    { ok: true, observations: [observation], rawDigest: sha(original) });
}
function refuse(original: Uint8Array, reason: string, binding = expected) {
  assert.deepEqual(readJournalExport(original, binding), { ok: false, quarantine: { reason, rawDigest: sha(original) } });
}

test("an absent journal without a pointer has no entry", () => observe(null, missingEntry));
test("an absent lane without a pointer has no entry", () => observe(absent, missingEntry));
test("an empty lane without a pointer has no entry", () => observe(empty, missingEntry));
test("a saved pointer needs its own entry in every kind of missing lookup", () => {
  for (const lookup of [null, absent, empty, { ...journal, entries: [unrelated] }])
    observe(lookup, { kind: "unknown", why: "missing-source" }, { pointer: hash });
});
test("an unrelated key alone contradicts a lookup without a pointer", () =>
  observe({ ...journal, entries: [unrelated] }, conflict("contradiction")));
test("repeated selected keys conflict even when their hashes and statuses agree", () => {
  for (const second of [entry, { ...entry, hash: other }, { ...entry, status: "withheld" }])
    observe({ ...journal, entries: [entry, second] }, conflict("contradiction"));
});
test("pointer mismatch precedes rejection of the issued hash", () =>
  observe(journal, conflict("mismatch"), { pointer: other, rejectedHashes: [hash] }));
test("rejection blocks an issued hash even with a matching pointer", () => {
  for (const pointer of [null, hash]) for (const rejectedHashes of [[other, hash], [hash, other]])
    observe(journal, conflict("rejected"), { pointer, rejectedHashes });
});
test("a withheld entry supplies no artifact regardless of the pointer", () =>
  observe({ ...journal, entries: [{ ...entry, status: "withheld" }] },
    { kind: "withheld", source, artifacts: [] }, { pointer: other, rejectedHashes: [hash] }));
test("only the selected issued entry supplies a transfer", () =>
  observe({ ...journal, entries: [unrelated, entry] }, transfer, { pointer: hash, rejectedHashes: [other] }));
test("opaque keys preserve spaces and the printable length boundaries", () => {
  const keys = { laneKey: " ", entryKey: "~".repeat(256) };
  observe({ ...journal, laneKey: keys.laneKey, entries: [{ ...entry, key: keys.entryKey }] },
    { ...transfer, source: { ...source, ...keys } }, { ...keys, revision: 0 });
});
test("quoted text and colons inside an opaque key are part of the key", () => {
  const key = 'wallet:"label":{}';
  observe({ ...journal, entries: [{ ...entry, key }] }, { ...transfer, source: { ...source, entryKey: key } }, { entryKey: key });
});
test("repeating a lookup preserves the bytes and result", () => {
  const original = Buffer.from(JSON.stringify(copy, null, 2)), digest = sha(original);
  for (let attempt = 0; attempt < 2; attempt++)
    assert.deepEqual(readJournalExport(original, expected), { ok: true, observations: [transfer], rawDigest: digest });
  assert.equal(sha(original), digest);
});

test("an incomplete copy is quarantined with its original digest", () => {
  const { format, version, requestDigest } = copy;
  for (const partial of [bytes({ format, version, requestDigest }), bytes(copy).subarray(0, -1), Buffer.from("{?"),
    Buffer.from([255]), bytes({ journal })]) refuse(partial, "copy_incomplete");
});
test("wrong formats and versions cannot identify a journal export", () => {
  refuse(bytes({ ...copy, format: "another" }), "wrong_format");
  for (const version of [2, "1"]) refuse(bytes({ ...copy, version }), "unsupported_version");
});
test("duplicate names are refused even with escaped spellings", () => {
  const text = bytes(copy).toString();
  for (const key of ["format", "journalId", "hash"])
    refuse(Buffer.from(text.replace(`"${key}":`, `"\\u00${key.charCodeAt(0).toString(16)}${key.slice(1)}":null,"${key}":`)), "duplicate_key");
});
test("malformed copies refuse unknown fields and incomplete or invalid entries", () => {
  for (const invalid of [{ ...copy, extra: 1 }, { ...copy, requestDigest: hash.toUpperCase() },
    ...[false, { ...journal, extra: 1 }, { ...journal, journalId: "A".repeat(32) }, { ...journal, entries: {} },
      { ...journal, laneKey: null }, { ...empty, laneKey: "" }].map(value => ({ ...copy, journal: value }))])
    refuse(bytes(invalid), "invalid_copy");
  for (const invalid of [null, { key: entryKey }, { ...entry, extra: 1 }, { ...entry, status: "paid" },
    { ...entry, hash: other.toUpperCase() }, { ...entry, key: "é" }, { ...entry, key: 1 }])
    refuse(bytes({ ...copy, journal: { ...journal, entries: [entry, invalid] } }), "invalid_copy");
});
test("request and wallet identity are checked before selection", () => {
  refuse(bytes(copy), "changed_request", { ...expected, requestDigest: other });
  refuse(bytes(copy), "different_wallet", { ...expected, journalId: "02".repeat(16) });
  refuse(bytes(copy), "wrong_lane", { ...expected, laneKey: laneKey + " " });
});
test("an empty or absent copy from another source is no evidence of absence", () => {
  const request = { ...expected, requestDigest: other }, wallet = { ...expected, journalId: "02".repeat(16) };
  for (const lookup of [null, absent, empty]) refuse(bytes(envelope(lookup, hash)), "changed_request", request);
  for (const lookup of [absent, empty]) refuse(bytes(envelope(lookup, hash)), "different_wallet", wallet);
  refuse(bytes(envelope(empty, hash)), "wrong_lane", { ...expected, laneKey: laneKey + " " });
});
test("missing or invalid caller fields cannot authorize a lookup", () => {
  const original = bytes(copy);
  for (const name of Object.keys(expected))
    refuse(original, "invalid_expected", JSON.parse(JSON.stringify({ ...expected, [name]: undefined })));
  for (const change of [{ revision: -1 }, { revision: 1.2 }, { revision: 2 ** 53 }, { extra: true },
    { journalId: "1" }, { requestDigest: "bad" }, { entryKey: "a\n" }, { laneKey: "x".repeat(257) },
    { pointer: "bad" }, { rejectedHashes: ["bad"] }, { rejectedHashes: null }])
    refuse(original, "invalid_expected", JSON.parse(JSON.stringify({ ...expected, ...change })));
});
test("the reader imports only hashing and recovery types", () => {
  const text = read("../../adapters/legacy/client-wallet-v1/read.ts").toString();
  assert.deepEqual([...text.matchAll(/\bimport\s+(type\s+)?[^;]*?from\s+["']([^"']+)/g)].map(m => [!!m[1], m[2]]),
    [[false, "node:crypto"], [true, "../../../contracts/src/recovery/v1/types.js"]]);
  assert.doesNotMatch(text, /\b(?:require|import)\s*[('"]|\bexport\s+(?:\*|\{[^}]*\})\s+from/);
});
