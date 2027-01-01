import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, test, vi } from "vitest";
import { admitRawJson } from "../../../src/canonical/rawJson.js";
import { deepFreeze } from "../../../src/internal/deepFreeze.js";
import * as purchase from "../../adapters/legacy/client-purchase-v1/read.js";
import * as wallet from "../../adapters/legacy/client-wallet-v1/read.js";
import { decode } from "../../contracts/src/recovery/v1/decode.js";
import { encode, TRANSITIONS_DIGEST } from "../../contracts/src/recovery/v1/encode.js";
import type { Expected, Observation, RecoveryInput, Snapshot } from "../../contracts/src/recovery/v1/types.js";
import { expectView, type RawCase } from "../../testkit/recovery/v1/model.js";
import { traceBytes, traceDigest } from "../../testkit/recovery/v1/trace.js";
import * as proof from "../demos/packet.js";

const inventoryPin = "b75255060fef2cfcd2ebb250774138b83132a4283fc3044dadeff57c8d8f4e92";
const packetsPin = "d72410ea179c1a2ffc30b2a3889d07d7b9f116db44a34124851817c911879361";
const directory = "test/transition/cases/v1/", profileId = "dacs-chatgpt-plugin/sr2-wallet-agreement/v1";
const laneKey = 'devnet/native-wallet/["devnet","cc","aa"]';
const issuedHash = "a".repeat(64), otherHash = "b".repeat(64), timestamp = "2026-01-01T00:00:00.000Z";
const none = ["none"], reads = ["readOperation", "readSourceEvent", "readJournal"];
const ids = ["no-send", "refusal", "lost-reply", "saved-pointer-without-source-event",
  "issued-match", "mismatch", "rejected-hash", "paid-delivery-missing-countersignature"];

function canonical(input: unknown) {
  return JSON.stringify(input, (_, value: unknown) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1)) : value);
}
function bytes(input: unknown) { return new TextEncoder().encode(canonical(input)); }
function sha(input: Uint8Array) { return createHash("sha256").update(input).digest("hex"); }
function pinned(path: string, digest: string) {
  const raw = readFileSync(path);
  assert.equal(sha(raw), digest);
  admitRawJson(raw);
  return JSON.parse(raw.toString("utf8"));
}

function inventoryRow(id: string) {
  const manifest = JSON.parse(readFileSync("test/testkit/recovery/v1/manifest.json", "utf8"));
  assert.equal(manifest.cases, inventoryPin);
  assert.equal(manifest.contract.transitions, TRANSITIONS_DIGEST);
  assert.equal(sha(readFileSync("test/contracts/src/recovery/v1/transitions.json")), TRANSITIONS_DIGEST);
  const inventory = pinned(directory + "inventory.json", inventoryPin);
  assert.equal(inventory.format, "dacs-transition-cases");
  assert.equal(inventory.version, 1);
  assert.deepEqual(inventory.pins, { profile: profileId, sdk: "20d88ce8d20d74b1ea052f7c82c313b6ebee81c5" });
  assert.deepEqual(inventory.cases.map((row: { id: string }) => row.id), ids);
  const index = ids.indexOf(id), row = inventory.cases[index];
  assert.equal(row.provenance, "synthetic");
  assert.equal(row.disclosure, "redacted");
  assert.equal(row.export, "redacted/" + id + ".json");
  const i = String(index + 1).padStart(2, "0"), journalId = i.repeat(16);
  const subject: Expected["subject"] = { role: "buyer", accountId: "20" + i, jobId: "30" + i, profileId };
  const requestDigest = sha(bytes({ listingId: i, version: 1, seller: "bb", wallet: "aa", protocol: "dacs-sr2-wallet-agreement" }));
  const binding = { operationId: "10" + i, subject, requestDigest, journalId, laneKey,
    entryKey: "devnet/native-transfer/" + issuedHash, beforeRevision: 1, afterRevision: 2 };
  deepFreeze(binding);
  assert.deepEqual(row.binding, binding);
  return { binding, expected: row.expected, fixture: pinned(directory + row.export, row.sha256) };
}

type History = { seq: number; type: string; data: Record<string, unknown> };
const delivered = { protocol: { stage: "delivered", delivery: { status: "delivered" } } };
const deliveryEvent = { type: "protocol_delivery", data: { stage: "delivered", outcome: "verified" } };
function paired(id: string) {
  const { binding, expected, fixture } = inventoryRow(id);
  const { operationId, subject, requestDigest, journalId, entryKey } = binding;
  const selector = { journalId, laneKey, entryKey };
  const stopped = id === "no-send", refused = id === "refusal", rejected = id === "rejected-hash";
  const paid = id === "paid-delivery-missing-countersignature", skip = stopped || refused;
  const issued = !skip && id !== "saved-pointer-without-source-event";
  const approval = stopped ? "unasked" : refused ? "bad_signature" : "approved";
  const coordinates = skip ? null : { amountOs: "1000", expectedNonce: 7, from: "aa", nonceFence: 6, payload: "dd", target: "bb" };
  const pins = { chainIdentity: "cc", network: "devnet", pinVersion: 1 };
  const signedTransaction = { content: { amount: "1000", from: "aa", nonce: 7, to: "bb", type: "native" }, hash: issuedHash };
  const intent = { hash: issuedHash, networkBinding: pins, nonce: 7, signedTransaction };
  const empty = !skip && !issued;
  const witness = { approval, coordinates, pins, intents: issued ? [{ ...intent, key: entryKey }] : [],
    lane: issued ? { ...intent, key: laneKey } : null, claim: empty ? null : "unread", dispatch: empty ? [] : "unread" };
  const events: History[] = [{ seq: 1, type: "created", data: { status: "agreement_pending" } }];
  if (!stopped) events.push({ seq: 2, type: "protocol_commitment", data: { stage: "seller-committed", outcome: "verified" } });
  if (!skip) events.push({ seq: 3, type: "approved", data: {} },
    { seq: 4, type: "payment_handoff", data: { expectedNonce: 7, nonceFence: 6 } });
  if (rejected || paid) events.push({ seq: 5, type: "broadcast_reported", data: { source: "retained-native-journal", txHash: issuedHash } });
  const reason = "transaction nonce is not the pre-saved expected nonce";
  if (rejected) events.push({ seq: 6, type: "pointer_rejected", data: { reason, txHash: issuedHash } },
    { seq: 7, type: "payment_uncertain", data: { reason } });
  if (paid) events.push({ seq: 6, type: "settled_verified", data: { blockNumber: 11, txHash: issuedHash } }, { seq: 7, ...deliveryEvent });
  const status = stopped ? "agreement_pending" : refused ? "awaiting_approval" : paid ? "settled_verified"
    : rejected ? "payment_uncertain" : "payment_handoff";
  const operation = { id: operationId, accountId: subject.accountId, jobId: subject.jobId, kind: "purchase",
    requestHash: requestDigest, termsHash: "c".repeat(64), events, status, state: paid ? delivered : {} };
  const reportedTxHash = skip || rejected || id === "lost-reply" ? null : id === "mismatch" ? otherHash : issuedHash;
  const pointer = { reportedTxHash, verifiedAt: paid ? timestamp : null };
  const sourceEvent = events.find(e => e.type === "broadcast_reported" && e.data.txHash === reportedTxHash) ?? null;
  const journal = { journalId, laneKey, entries: issued ? [{ key: entryKey, hash: issuedHash, status: "issued" }] : [] };
  const retained = issued ? { laneKey, hash: issuedHash } : null;
  const plan = { key: { phase: "payment", leg: "native", occurrence: 0 }, exact: requestDigest, resources: [laneKey] };
  const common = { format: "dacs-recovery", version: 1, operationId, subject, requestDigest, journalId, plan } as const;
  const rejectedHashes = events.filter(e => e.type === "pointer_rejected").map(e => e.data.txHash);
  const before = { ...common, revision: 1, selector, operation, pointer, sourceEvent, approval, coordinates,
    rejectedHashes, prior: null, readback: null };
  const after = { ...before, revision: 2, prior: before, readback: { journal, retained, witness } };
  assert.deepEqual(fixture, { operation, pointer, sourceEvent, journal, retained, witness, before, after });
  const snapshot = (value: unknown, expectedRevision: number) => ({ bytes: bytes(value), expectedRevision, requestDigest, journalId });
  const raw: RawCase = { id, before: snapshot(fixture.before, 1), after: snapshot(fixture.after, 2), expected };
  return { raw, common, selector, operation, pointer, sourceEvent, journal, retained, witness, rejectedHashes };
}

function sql({ id, accountId, jobId, requestHash, termsHash, kind, status, state, events }: ReturnType<typeof paired>["operation"]) {
  return bytes({ operation: { id, kind, status, account_id: accountId, job_id: jobId, request_hash: requestHash,
    terms_hash: termsHash, idempotency_key: id, subject_id: null, handoff_expires_at: null, handoff_token_hash: "0".repeat(64),
    terms: "{}", state: canonical(state), created_at: timestamp, updated_at: timestamp, expires_at: timestamp },
  events: events.map(({ seq, type, data }) => ({ operation_id: id, seq, type, data: canonical(data), at: timestamp })) });
}

function setup(id = "issued-match", hash = issuedHash) {
  const { raw, common, selector, operation, pointer, sourceEvent, journal, retained, witness, rejectedHashes } = paired(id);
  const { operationId, subject, requestDigest: request, journalId } = common;
  if (hash !== issuedHash) {
    assert.ok(retained && journal.entries[0]);
    retained.hash = pointer.reportedTxHash = journal.entries[0].hash = hash;
    journal.entries[0].key = selector.entryKey = "devnet/native-transfer/" + hash;
  }
  const lookup = { network: "devnet", payer: "aa", nonce: 7, transitionDigest: TRANSITIONS_DIGEST };
  const binding = { operationId, subject, revision: 2, request, source: selector, ...lookup };
  const expected = { operationId, accountId: subject.accountId, jobId: subject.jobId, journalId, lane: laneKey, ...lookup };
  const before: Expected = { operationId, subject, revision: 1, request, ...selector, prior: { state: "clear", exposure: "none" } };
  const savedPointer = pointer.reportedTxHash;
  const why = !witness.coordinates ? (witness.approval === "unasked" ? "no-handoff" : "refused")
    : savedPointer ? "saved-pointer" : "handoff";
  const first: RecoveryInput = { ...common, revision: 1, prior: before.prior,
    event: { observation: { kind: "unknown", why }, nextExposure: witness.coordinates ? "possible" : "none" } };
  const saved = decode(encode(first), before);
  assert.ok(saved.ok);
  const { state, exposure } = saved.value;
  const purchaseExpected = { ...before, revision: 2, prior: { state, exposure } };
  function observation(): Observation {
    if (!retained) return savedPointer ? { kind: "unknown", why: "missing-source" } : first.event.observation;
    if (rejectedHashes.includes(retained.hash)) return { kind: "conflict", why: "rejected", source: selector, artifacts: [] };
    if (savedPointer && savedPointer !== retained.hash) return { kind: "conflict", why: "mismatch", source: selector, artifacts: [] };
    const recorded = sourceEvent && operation.events.some(e => e.type === "settled_verified" && e.seq > sourceEvent.seq && e.data.txHash === savedPointer);
    return { kind: recorded ? "recorded" : "issued", source: selector, artifacts: [{ kind: "transfer", hash: retained.hash }] };
  }
  const current: RecoveryInput = { ...common, revision: 2, prior: { state, exposure },
    event: { observation: observation(), nextExposure: retained ? "exposed" : exposure } };
  const wrapper = { format: "dacs-durable-wallet-journal", version: 1, requestDigest: request, journal };
  const packets: proof.Packet[] = [], packetExpectations: Omit<proof.Expect, "verification">[] = [];
  const input = { operationExport: sql(operation), journalExport: bytes(wrapper), packets, packetExpectations,
    pointer: savedPointer, sourceEvent, retained, recoveryBytes: encode(current), binding, purchaseExpected };
  return { input, expected, raw, saved: saved.value, current, operation, wrapper, rejectedHashes };
}

type Case = ReturnType<typeof setup>;
let reconcile: typeof import("../../runtime/src/pilot/reconcile.js").reconcile;
function observeCalls() {
  return { purchase: vi.spyOn(purchase, "readPurchaseExport"), journal: vi.spyOn(wallet, "readJournalExport"),
    classify: vi.spyOn(proof, "classify") };
}
let spies: ReturnType<typeof observeCalls>;
beforeEach(async () => {
  ({ reconcile } = await import("../../runtime/src/pilot/reconcile.js"));
  spies = observeCalls();
});
afterEach(() => vi.restoreAllMocks());

function inspect({ input, expected }: Case, stage: "binding" | "purchase" | "journal" | "complete" = "complete") {
  vi.clearAllMocks();
  const result = reconcile(input, expected);
  const rawDigests = { operation: sha(input.operationExport), journal: sha(input.journalExport) };
  assert.deepEqual(result.rawDigests, rawDigests);
  const { exposure, payment, delivery, audit, trace } = result, last = trace.at(-1);
  assert.ok(last);
  const { permittedCalls } = JSON.parse(last.outcome);
  const views = { exposure, payment, delivery, audit };
  assert.deepEqual(last, { step: trace.length, call: "reconcile", argsDigest: sha(bytes(rawDigests)),
    outcome: canonical({ ...views, proofRequests: [], permittedCalls }) });
  assert.ok(permittedCalls.every((action: string) => [...reads, "none"].includes(action)));
  assert.ok(trace.every(line => ["binding", "history", "readPurchaseExport", "readJournalExport",
    "transitions.json", "classify", "packetExpectations", "reconcile"].includes(line.call)));
  const { purchase, journal, classify } = spies;
  assert.deepEqual(purchase.mock.calls, stage === "binding" ? [] : [[input.operationExport, input.purchaseExpected, input.recoveryBytes]]);
  assert.equal(journal.mock.calls.length, Number(stage === "complete" || stage === "journal"));
  if (journal.mock.calls.length) assert.ok(Number(purchase.mock.invocationCallOrder[0]) < Number(journal.mock.invocationCallOrder[0]));
  assert.deepEqual(classify.mock.calls, stage === "complete" ? input.packets.map((packet, i) => [packet, input.packetExpectations[i]]) : []);
  for (const order of classify.mock.invocationCallOrder) assert.ok(order > Number(journal.mock.invocationCallOrder[0]));
  if (stage !== "complete") {
    assert.equal(payment, "unresolved");
    assert.deepEqual(permittedCalls, none);
    if (stage !== "journal") assert.deepEqual([delivery, audit], ["blocked", "blocked"]);
  }
  return { result, tuple: [exposure, payment, delivery, audit], permittedCalls };
}

function checkPair(id: string, before: string, after: string, savedCalls: string[], tuple: string[], calls: string[]) {
  const sample = setup(id), { input, raw, saved, current, rejectedHashes } = sample, { source } = input.binding;
  const { result, tuple: actual, permittedCalls } = inspect(sample);
  const [exposure, payment] = tuple;
  assert.deepEqual(actual, tuple);
  assert.deepEqual(permittedCalls, calls);
  const blocked = payment === "blocked";
  const prior: Snapshot = blocked ? { state: "blocked", exposure: "none" } : { state: "unresolved", exposure: "possible" };
  assert.deepEqual(saved.event, { observation: { kind: "unknown", why: before }, nextExposure: prior.exposure });
  assert.deepEqual([saved.state, saved.exposure, saved.permittedCalls], [prior.state, prior.exposure, savedCalls]);
  const issued = { kind: "issued", source, artifacts: [{ kind: "transfer", hash: issuedHash }] };
  const observation = after === "issued" || after === "recorded" ? { ...issued, kind: after }
    : after === "mismatch" || after === "rejected" ? { kind: "conflict", why: after, source, artifacts: [] }
    : { kind: "unknown", why: after };
  const event = { observation, nextExposure: exposure };
  const selected = blocked ? { kind: "unknown", why: "missing-entry" } : after === "recorded" ? issued : observation;
  assert.deepEqual(current.event, event);
  assert.deepEqual(spies.purchase.mock.results[0]?.value, { ok: true, rawDigest: result.rawDigests.operation,
    value: { ...current, prior, event, state: payment, exposure, permittedCalls: calls } });
  assert.deepEqual(spies.journal.mock.calls, [[input.journalExport, { ...source, requestDigest: current.requestDigest,
    revision: 2, pointer: input.pointer, rejectedHashes }]]);
  assert.deepEqual(spies.journal.mock.results[0]?.value, { ok: true, observations: [selected], rawDigest: result.rawDigests.journal });
  assert.deepEqual(raw.expected, { outcome: payment, permittedCalls: calls });
  const model = expectView(raw);
  assert.deepEqual(model, { state: payment, exposure, proofRequests: [], permittedCalls: calls, counts: { sends: 0, claims: 0, enrollments: 0 } });
  const summary = { exposure, payment, delivery: tuple[2], audit: tuple[3], proofRequests: [], permittedCalls: calls };
  const lines = [
    { step: 1, call: "readPurchaseExport", argsDigest: sha(input.operationExport), outcome: canonical(event) },
    { step: 2, call: "readJournalExport", argsDigest: sha(input.journalExport), outcome: canonical(selected) },
    { step: 3, call: "transitions.json", argsDigest: sha(input.recoveryBytes), outcome: String(payment) },
    { step: 4, call: "reconcile", argsDigest: sha(bytes(result.rawDigests)), outcome: canonical(summary) },
  ];
  assert.deepEqual(result.trace, lines);
  assert.deepEqual(traceBytes(result.trace), bytes(lines));
  assert.equal(traceDigest(result.trace), sha(bytes(lines)));
  assert.deepEqual(inspect(sample).result, result);
}

const stopped = ["none", "blocked", "blocked", "blocked"], exposed = ["exposed", "unresolved", "blocked", "blocked"];
const paidId = "paid-delivery-missing-countersignature";
test("a purchase created before handoff stays blocked", () =>
  checkPair("no-send", "no-handoff", "no-handoff", none, stopped, none));
test("an explicit refusal stays blocked without a handoff", () =>
  checkPair("refusal", "refused", "refused", none, stopped, none));
test("a lost reply permits only three evidence reads", () =>
  checkPair("lost-reply", "handoff", "issued", ["readJournal"], exposed, reads));
test("a pointer without a source or entry remains unresolved", () =>
  checkPair("saved-pointer-without-source-event", "saved-pointer", "missing-source", ["readSourceEvent"],
    ["possible", "unresolved", "blocked", "blocked"], none));
test("an issued transfer matches a pointer without a source", () =>
  checkPair("issued-match", "saved-pointer", "issued", ["readSourceEvent"], exposed, reads));
test("a mismatched pointer preserves exposure and stops reads", () =>
  checkPair("mismatch", "saved-pointer", "mismatch", ["readSourceEvent"], exposed, none));
test("a cleared pointer keeps its rejection", () =>
  checkPair("rejected-hash", "handoff", "rejected", ["readJournal"], exposed, none));
test("recorded payment and delivery remain unauthenticated", () =>
  checkPair(paidId, "saved-pointer", "recorded", ["readSourceEvent"], ["exposed", "unresolved", "unresolved", "unresolved"], none));
test("delivery and audit evidence change only their own views", () => {
  const delivery = setup(), audit = setup(paidId);
  delivery.operation.state = delivered;
  delivery.operation.events.push({ seq: 5, ...deliveryEvent });
  delivery.input.operationExport = sql(delivery.operation);
  assert.deepEqual(inspect(delivery).tuple, ["exposed", "unresolved", "unresolved", "blocked"]);
  audit.operation.state = {};
  audit.operation.events.pop();
  audit.input.operationExport = sql(audit.operation);
  assert.deepEqual(inspect(audit).tuple, ["exposed", "unresolved", "blocked", "unresolved"]);
});
test("independent identity and revision differences stop both readers", () => {
  const sample = setup(), { input } = sample;
  for (const field of Object.keys(sample.expected)) {
    const expected = { ...sample.expected, [field]: field === "nonce" ? 8 : otherHash };
    inspect({ ...sample, expected }, "binding");
  }
  for (const binding of [{ ...input.binding, revision: 3 }, { ...input.binding, transitionDigest: otherHash },
    { ...input.binding, subject: { ...input.binding.subject, profileId: "another" } }]) {
    inspect({ ...sample, input: { ...input, binding } }, "binding");
  }
  for (const field of ["pointer", "sourceEvent", "retained", "purchaseExpected", "binding"]) {
    inspect({ ...sample, input: { ...input, [field]: undefined } }, "binding");
  }
});
test("purchase quarantine stops before the journal and preserves its reason", () => {
  const sample = setup(), { current, input } = sample, prior: Snapshot = { state: "clear", exposure: "none" };
  for (const [change, reason] of [[{ revision: 3 }, "revision_mismatch"], [{ prior }, "wrong_prior"],
    [{ requestDigest: otherHash }, "changed_request"]] as const) {
    input.recoveryBytes = encode({ ...current, ...change });
    const { result } = inspect(sample, "purchase");
    assert.equal(result.trace.at(-2)?.outcome, reason);
    assert.deepEqual(spies.purchase.mock.results[0]?.value, { ok: false, quarantine: { reason, rawDigest: result.rawDigests.operation } });
    assert.deepEqual(inspect(sample, "purchase").result, result);
  }
  input.recoveryBytes = encode({ ...current, plan: { ...current.plan, resources: ["other"] } });
  inspect(sample, "purchase");
});

test.each(["no_matching_source_event", "missing_source_copy", "source_copy_mismatch",
  "retained_lane_mismatch", "retained_hash_mismatch"] as const)("history stops at %s", reason => {
  const sample = setup(paidId), { input, current } = sample;
  assert.ok(input.sourceEvent && input.retained);
  const change = {
    no_matching_source_event: { pointer: otherHash },
    missing_source_copy: { sourceEvent: null },
    source_copy_mismatch: { sourceEvent: { ...input.sourceEvent, seq: 6 } },
    retained_lane_mismatch: { retained: { ...input.retained, laneKey: "wrong" } },
    retained_hash_mismatch: { retained: { ...input.retained, hash: otherHash } },
  }[reason];
  const { result, tuple } = inspect({ ...sample, input: { ...input, ...change } }, "purchase"), argsDigest = sha(input.operationExport);
  assert.deepEqual(tuple, exposed);
  assert.deepEqual(result.trace.slice(0, -1), [
    { step: 1, call: "readPurchaseExport", argsDigest, outcome: canonical(current.event) },
    { step: 2, call: "history", argsDigest, outcome: "inconsistent_history:" + reason },
  ]);
});
test("handoff and rejection inconsistencies stop before journal lookup", () => {
  const sample = setup(paidId), { input, operation } = sample;
  for (const event of [{ type: "payment_handoff", data: { expectedNonce: 8 } }, { type: "pointer_rejected", data: {} }]) {
    input.operationExport = sql({ ...operation, events: [...operation.events, { seq: 8, ...event }] });
    assert.equal(inspect(sample, "purchase").result.trace.at(-2)?.outcome, "inconsistent_history");
  }
});
test.each(["payment_handoff", "broadcast_reported", "reported_hash_replaced", "pointer_rejected", "payment_uncertain",
  "payment_failed", "payment_mismatch", "settled_verified", "superseded", "handoff_readback_only", "handoff_reissued",
  "handoff_nonce_consumed", "readback_refused", "cancel_deferred", "cancel_refused", "native_supersession_resolved",
  "native_supersession_pending", "native_nonce_resolved", "native_nonce_pending", "protocol_native_transfer_observed",
  "protocol_native_wallet_guard_issued", "protocol_native-evidence", "protocol_delivery", "protocol_chain-readback",
  "protocol_chain_readback_held", "protocol_delivery_deadline_overdue", "protocol_seller_resume_unresolved",
  "protocol_seller_resume_restored", "protocol_seller_resume_included"])("%s contradicts a stop before handoff", type => {
  for (const id of ["no-send", "refusal"]) {
    const sample = setup(id), { input, operation } = sample, seq = operation.events.length + 1;
    operation.events.push({ seq, type, data: { expectedNonce: 7, txHash: issuedHash } });
    input.operationExport = sql(operation);
    const { result, tuple } = inspect(sample, "journal");
    assert.deepEqual(tuple, ["possible", "unresolved", type === "protocol_delivery" ? "unresolved" : "blocked",
      type === "settled_verified" ? "unresolved" : "blocked"]);
    assert.equal(result.trace.at(-2)?.outcome, "inconsistent_observation");
  }
});
function contradicts(change: (operation: Case["operation"]) => void, delivery = "blocked") {
  for (const id of ["no-send", "refusal"]) {
    const sample = setup(id), { input, operation } = sample;
    change(operation);
    input.operationExport = sql(operation);
    const { result, tuple } = inspect(sample, "journal");
    assert.deepEqual(tuple, ["possible", "unresolved", delivery, "blocked"]);
    assert.equal(result.trace.at(-2)?.outcome, "inconsistent_observation");
  }
}
function add(operation: Case["operation"], type: string, data: Record<string, unknown>) {
  operation.events.push({ seq: operation.events.length + 1, type, data });
}
test.each(["payment_handoff", "broadcast_reported", "payment_uncertain", "payment_failed", "payment_mismatch",
  "settled_verified", "superseded"])("a saved status of %s contradicts a stop before handoff", status =>
  contradicts(operation => Object.assign(operation, { status })));
test("a settled purchase with a saved delivery contradicts a stop before handoff without any event", () =>
  contradicts(operation => Object.assign(operation, { status: "settled_verified", state: delivered }), "unresolved"));
const savedAfterHandoff: Record<string, unknown>[] = [{ stage: "payment-observed" }, { stage: "payment-evidenced" },
  { stage: "native-payment-evidence-held" }, { stage: "delivery-ready" }, { stage: "delivery-rejected" }, { stage: "delivered" },
  { transfer: {} }, { paymentEvidence: {} }, { nativeEvidence: {} }, { nativePaymentLaneIssued: true }, { delivery: {} },
  { deliveryDeadline: {} }, { sellerAnswer: {} }, { chainReadbackHeld: {} }, { chainPointerAsks: { count: 1 } },
  { attempts: [{ step: "identity" }, { step: "native-evidence" }] }, { attempts: [{ step: "delivery" }] },
  { attempts: [{ step: "chain-readback" }] }, { sellerSuspension: { path: "/dacs/v1/payments" } },
  { delegatedCommandHandoffs: { r1: { route: "/dacs/v1/payments" } } }, { sellerRequests: { "/dacs/v1/payments": {} } },
  { sellerRequests: { r1: { path: "/dacs/v1/payments" } } },
  { sellerRequests: { "session:r1": { path: "/dacs/v1/sessions/commands", stage: "payment-observed" } } }];
test.each(savedAfterHandoff)("saved protocol state %j contradicts a stop before handoff", protocol =>
  contradicts(operation => Object.assign(operation, { state: { protocol } }),
    protocol.delivery || protocol.stage === "delivered" ? "unresolved" : "blocked"));
const toldByData: [string, Record<string, unknown>][] = [["handoff_refused", { gate: null }], ["cancelled", { nonceFence: 6 }],
  ["cancelled", {}], ["commitment_recheck_refused", { stage: "handoff-reissue" }],
  ["commitment_recheck_refused", { stage: "wallet-native-lane-read" }], ["protocol_check_not_saved", { event: "protocol_delivery" }],
  ["protocol_check_not_saved", { savedStage: "payment-observed" }], ["seller_request_recorded", { path: "/dacs/v1/payments" }],
  ["protocol_seller_command_saved", { route: "/dacs/v1/payments" }], ["seller_resumed", { requestId: "r1" }]];
test.each(toldByData)("%s with %j contradicts a stop before handoff", (type, data) =>
  contradicts(operation => add(operation, type, data)));
test("a cancelled purchase without its cancellation event contradicts a stop before handoff", () =>
  contradicts(operation => Object.assign(operation, { status: "cancelled" })));
const beforeHandoff = ["agreement_pending", "agreement_rejected", "awaiting_approval", "approved", "expired", "terms_changed", "cancelled"];
test.each(beforeHandoff)("a wallet error leaves a purchase saved as %s in doubt", status =>
  contradicts(operation => {
    Object.assign(operation, { status });
    if (status === "cancelled") add(operation, "cancelled", { nonceFence: null });
    add(operation, "wallet_error", { message: "wallet closed" });
  }));
test.each([undefined, null, 7, "", "Approved"])("the reader refuses the unreadable status %j, so the purchase is never unexposed", status => {
  for (const id of ["no-send", "refusal"]) {
    const sample = setup(id), { input, operation } = sample;
    Object.assign(operation, { status });
    add(operation, "wallet_error", { message: "wallet closed" });
    input.operationExport = sql(operation);
    const { result, tuple, permittedCalls } = inspect(sample, "purchase");
    assert.deepEqual([tuple, permittedCalls], [["possible", "unresolved", "blocked", "blocked"], none]);
    assert.equal(result.trace.at(-2)?.call, "readPurchaseExport");
  }
});
test("records written before a handoff do not contradict a stop before handoff", () => {
  const sample = setup("no-send"), { input, operation } = sample;
  Object.assign(operation, { status: "cancelled", state: { protocol: { stage: "seller-committed", transfer: null, delivery: null,
    attempts: [{ step: "identity" }, { step: "commitment" }], sellerSuspension: { path: "/dacs/v1/commitments" },
    sellerRequests: { "/dacs/v1/proposals": { path: "/dacs/v1/proposals" },
      "session:r0": { path: "/dacs/v1/sessions/commands", stage: "seller-committed" } },
    delegatedCommandHandoffs: { r1: { route: "/dacs/v1/proposals", stage: "answered" } } } } });
  add(operation, "seller_resumed", { id: "s1" });
  add(operation, "commitment_recheck_refused", { stage: "handoff", reason: "agreement_missing" });
  add(operation, "seller_request_recorded", { path: "/dacs/v1/proposals" });
  add(operation, "handoff_refused", { reason: "payment_terms_cancelled", expectedNonce: 7 });
  add(operation, "protocol_check_not_saved", { event: "protocol_agreement", stage: "agreement-signing", savedStage: "seller-committed" });
  add(operation, "cancelled", { reason: "cancelled by account owner", nonceFence: null });
  input.operationExport = sql(operation);
  assert.deepEqual(inspect(sample).tuple, stopped);
});
test("a withheld entry clears a purchase only when its own records show no handoff", () => {
  const sample = setup("no-send"), { input, operation, wrapper, current } = sample, { source } = input.binding;
  const prior: Snapshot = { state: "clear", exposure: "none" };
  wrapper.journal.entries.push({ key: source.entryKey, hash: issuedHash, status: "withheld" });
  input.journalExport = bytes(wrapper);
  input.purchaseExpected = { ...input.purchaseExpected, prior };
  input.recoveryBytes = encode({ ...current, prior, event: { observation: { kind: "withheld", source, artifacts: [] }, nextExposure: "none" } });
  assert.deepEqual(inspect(sample).tuple, stopped);
  const pointed = { ...sample, input: { ...input, pointer: issuedHash } };
  operation.status = "payment_handoff";
  input.operationExport = sql(operation);
  for (const doubtful of [pointed, sample]) {
    const { result, tuple } = inspect(doubtful, "journal");
    assert.deepEqual(tuple, ["possible", "unresolved", "blocked", "blocked"]);
    assert.equal(result.trace.at(-2)?.outcome, "inconsistent_observation");
  }
});
test("a stop before handoff is refused after a handoff even when exposure was already possible", () => {
  const sample = setup("no-send"), { input, operation, current } = sample, prior: Snapshot = { state: "clear", exposure: "possible" };
  input.purchaseExpected = { ...input.purchaseExpected, prior };
  input.recoveryBytes = encode({ ...current, prior, event: { ...current.event, nextExposure: "possible" } });
  assert.deepEqual(inspect(sample).tuple, ["possible", "blocked", "blocked", "blocked"]);
  operation.status = "payment_handoff";
  input.operationExport = sql(operation);
  assert.equal(inspect(sample, "journal").result.trace.at(-2)?.outcome, "inconsistent_observation");
});
// The client writes the first 13 both before and after a handoff, and the rest only without one or never.
test.each(["cancelled", "handoff_refused", "commitment_recheck_refused", "seller_request_recorded",
  "seller_request_failed", "seller_suspended", "seller_resumed", "seller_dispatch_recorded", "protocol_seller_command_saved",
  "protocol_seller_command_answered", "protocol_check_not_saved", "protocol_chain_pointer_kept", "protocol_seller_approval_saved",
  "agreement_pending", "agreement_rejected", "awaiting_approval", "protocol_step", "protocol_commitment_tuple_kept",
  "created", "approved", "expired", "terms_changed", "protocol_identity_requested", "protocol_identity_presented",
  "protocol_context-challenge", "protocol_agreement-context", "protocol_agreement-context-readback", "protocol_agreement",
  "protocol_agreement_identity_kept", "protocol_agreement_planned", "protocol_agreement_signed",
  "protocol_agreement_public_projection_retained", "protocol_proposal_result_saved", "protocol_commit-request",
  "protocol_commitment", "protocol_wallet_anchor_intent", "protocol_wallet_anchor_not_issued", "protocol_seller_agreement_bound",
  "protocol_seller_context_accepted", "protocol_seller_context_challenged", "protocol_seller_session_requested",
  "protocol_seller_session_refused", "protocol_seller_session_delegated", "protocol_seller_session_message_saved",
  "protocol_seller_session_begun", "protocol_seller_session_begin_requested", "protocol_seller_session_begin_signed",
  "protocol_seller_session_capability_saved"])("%s does not contradict a stop before handoff", type => {
  for (const id of ["no-send", "refusal"]) {
    const sample = setup(id), { input, operation } = sample;
    // A cancellation with nothing handed over saves an empty fence.
    const data = type === "cancelled" ? { nonceFence: null } : {};
    if (!operation.events.some(event => event.type === type)) add(operation, type, data);
    input.operationExport = sql(operation);
    const { tuple, permittedCalls } = inspect(sample);
    assert.deepEqual([tuple, permittedCalls], [stopped, none]);
  }
});
test("journal quarantine preserves validated exposure and separate histories", () => {
  const sample = setup(paidId);
  sample.input.journalExport = bytes({ ...sample.wrapper, requestDigest: otherHash });
  const { result, tuple } = inspect(sample, "journal");
  assert.deepEqual(tuple, ["exposed", "unresolved", "unresolved", "unresolved"]);
  assert.equal(result.trace.at(-2)?.outcome, "changed_request");
  assert.deepEqual(inspect(sample, "journal").result, result);
});
test("ordered rejections prevent classification until history and observation both agree", () => {
  const sample = withPacket("final-failed", "lost-reply"), { input, operation, current } = sample;
  const events = [otherHash, issuedHash].map((txHash, i) => ({ seq: i + 5, type: "pointer_rejected", data: { txHash } }));
  const operationExport = sql({ ...operation, events: [...operation.events, ...events] });
  const rejected = { ...sample, input: { ...input, operationExport } };
  assert.equal(inspect(rejected, "journal").result.trace.at(-2)?.outcome, "inconsistent_observation");
  assert.deepEqual(spies.journal.mock.calls[0]?.[1].rejectedHashes, [otherHash, issuedHash]);
  const observation: Observation = { kind: "conflict", why: "rejected", artifacts: [], source: input.binding.source };
  rejected.input.recoveryBytes = encode({ ...current, event: { observation, nextExposure: "exposed" } });
  assert.deepEqual(inspect(rejected, "journal").permittedCalls, none);
  assert.deepEqual(inspect(sample).permittedCalls, reads);
  assert.equal(spies.classify.mock.calls.length, 1);
});
test("explicit absence, withholding and contradictory selection use their own rows", () => {
  for (const kind of ["unknown", "withheld", "conflict"] as const) {
    const sample = setup("lost-reply"), { input, wrapper, current } = sample;
    const entries = wrapper.journal.entries, entry = entries[0], source = input.binding.source;
    assert.ok(entry);
    if (kind === "unknown") { entries.pop(); input.retained = null; }
    if (kind === "withheld") entry.status = "withheld";
    if (kind === "conflict") entries.push(entry);
    const observation: Observation = kind === "unknown" ? { kind, why: "missing-entry" }
      : kind === "withheld" ? { kind, source, artifacts: [] } : { kind, source, artifacts: [], why: "contradiction" };
    input.journalExport = bytes(wrapper);
    input.recoveryBytes = encode({ ...current, event: { observation, nextExposure: kind === "conflict" ? "exposed" : "possible" } });
    const answer = inspect(sample);
    assert.equal(answer.result.payment, kind === "withheld" ? "blocked" : "unresolved");
    assert.deepEqual(answer.permittedCalls, kind === "unknown" ? ["readJournal"] : none);
    assert.equal(answer.result.trace[2]?.outcome, answer.result.payment);
  }
});

const controls = ["final-failed", "missing content", "wrong slot", "stale state", "absent data", "wrong policy", "m+1 before m"];
function withPacket(name = "final-failed", id = "issued-match") {
  const pair: { packet: proof.Packet; expect: Omit<proof.Expect, "verification"> } =
    pinned("test/transition/demos/expectations.json", packetsPin)[name];
  const sample = setup(id, pair.expect.tx);
  sample.input.packets.push(pair.packet);
  sample.input.packetExpectations.push(pair.expect);
  return { ...sample, ...pair };
}
test("unproved packets cannot settle an issued transfer", () => {
  for (const name of controls) {
    const sample = withPacket(name);
    assert.equal("verification" in sample.expect, false);
    const { result, tuple, permittedCalls } = inspect(sample);
    assert.deepEqual(tuple, exposed);
    assert.deepEqual(permittedCalls, reads);
    assert.deepEqual(spies.classify.mock.results[0]?.value, "unproved");
    assert.deepEqual(result.trace.slice(2, -1), [
      { step: 3, call: "transitions.json", argsDigest: sha(sample.input.recoveryBytes), outcome: "unresolved" },
      { step: 4, call: "classify", argsDigest: sha(bytes(sample.expect)), outcome: "unproved" },
    ]);
    assert.deepEqual(inspect(sample).result, result);
  }
});
test("incomplete or extended packet expectations fail before either reader", () => {
  const sample = withPacket(), { input, expect } = sample;
  for (const packetExpectations of [[], [expect, expect], [{ ...expect, verification: undefined }],
    [{ ...expect, extra: true }], [{ ...expect, tx: "bad" }], [{ ...expect, index: -1 }],
    [{ ...expect, blockM: { ...expect.blockM, extra: 1 } }], [{ ...expect, selector: "" }]]) {
    inspect({ ...sample, input: { ...input, packetExpectations } }, "binding");
  }
  input.packets.length = input.packetExpectations.length = 2;
  inspect(sample, "binding");
});
test("a malformed packet list cannot erase validated prior exposure", () => {
  const sample = withPacket();
  sample.input.purchaseExpected.prior.exposure = "exposed";
  sample.input.packets.pop();
  assert.equal(inspect(sample, "binding").result.exposure, "exposed");
});
test("a foreign transaction stops the entire packet list before classification", () => {
  const sample = withPacket();
  sample.input.packets.push(sample.packet);
  sample.input.packetExpectations.push({ ...sample.expect, tx: otherHash });
  inspect(sample, "journal");
});
test("packet claims have no authority and multiple results stay in order", () => {
  const sample = withPacket(), second = withPacket("wrong slot");
  Object.assign(sample.packet, { verified: true, verification: { status: "verified" } });
  sample.input.packets.push(second.packet);
  sample.input.packetExpectations.push(second.expect);
  const { result } = inspect(sample);
  assert.deepEqual(result.trace.slice(3, -1).map(line => [line.argsDigest, line.outcome]),
    [sample.expect, second.expect].map(expect => [sha(bytes(expect)), "unproved"]));
  assert.equal(result.payment, "unresolved");
});
test("a proof artifact selects the row with no further reads", () => {
  for (const id of ["issued-match", paidId]) {
    const sample = setup(id), { current, input } = sample, { observation } = current.event;
    assert.ok(observation.kind === "issued" || observation.kind === "recorded");
    observation.artifacts = [observation.artifacts[0], { kind: "proof", digest: otherHash }];
    input.recoveryBytes = encode(current);
    const { result, permittedCalls } = inspect(sample);
    assert.equal(result.trace[2]?.outcome, "unresolved");
    assert.deepEqual(permittedCalls, none);
    assert.equal(result.payment, "unresolved");
  }
});
test("repeated inspection produces identical views and traces", () => {
  const sample = setup(), first = inspect(sample);
  inspect(setup("mismatch"));
  assert.deepEqual(inspect(sample), first);
});
test("the runtime import graph reaches only offline evidence readers and pure utilities", () => {
  // Use a fresh loader so the test runner's module cache cannot hide dependencies.
  const source = `
    import { registerHooks } from "node:module";
    import { pathToFileURL } from "node:url";
    const root = pathToFileURL(process.cwd() + "/").href;
    registerHooks({ resolve(specifier, context, next) {
      const { url } = next(specifier.replace(/[.]js$/, ".ts"), context);
      console.log(url.replace(root, ""));
      return { url, shortCircuit: true };
    } });
    await import("./test/runtime/src/pilot/reconcile.ts");
  `;
  const imports = execFileSync(process.execPath, ["--experimental-transform-types", "--input-type=module", "-e", source],
    { encoding: "utf8", stdio: "pipe" }).trim().split("\n");
  for (const path of ["client-purchase-v1/read.ts", "client-wallet-v1/read.ts", "demos/packet.ts"]) {
    assert.ok(imports.some(file => file.endsWith(path)), path);
  }
  const offline = [
    /^node:(crypto|util|util\/types)$/,
    /^test\/(runtime\/src\/pilot\/reconcile|adapters\/legacy\/client-(purchase|wallet)-v1\/read)\.ts$/,
    /^test\/contracts\/src\/recovery\/v1\/((encode|decode)\.ts|transitions\.json)$/,
    /^test\/transition\/demos\/packet\.ts$/,
    /^src\/(artifacts\/signaturePredicates|canonical\/(snapshot|jcs|combining|combiningData|retainedNfc)|errors|internal\/(deepFreeze|isRecord|schema)|wire\/revision)\.ts$/,
  ];
  assert.deepEqual(imports.filter(file => !offline.some(pattern => pattern.test(file))), []);
});
