import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalize } from "../../../src/canonical/jcs.js";
import { deepFreeze } from "../../../src/internal/deepFreeze.js";
import { decode } from "../../../packages/contracts/src/recovery/v1/decode.js";
import { encode, TRANSITIONS_DIGEST } from "../../../packages/contracts/src/recovery/v1/encode.js";
import table from "../../../packages/contracts/src/recovery/v1/transitions.json" with { type: "json" };
import type { Expected, Observation, ReadAction, RecoveryInput, Snapshot, SourceIdentity } from "../../../packages/contracts/src/recovery/v1/types.js";
import { expectView, type RawCase } from "../../../packages/testkit/recovery/v1/model.js";
import { traceDigest } from "../../../packages/testkit/recovery/v1/trace.js";
import { reconcile } from "../../../packages/runtime/src/pilot/reconcile.js";

const maxFixtureBytes = 16_384;
const inventoryDigest = "b75255060fef2cfcd2ebb250774138b83132a4283fc3044dadeff57c8d8f4e92";
const profileId = "dacs-chatgpt-plugin/sr2-wallet-agreement/v1";
const laneKey = 'devnet/native-wallet/["devnet","cc","aa"]';
const hash = "a".repeat(64), entryKey = "devnet/native-transfer/" + hash;
const at = new Date(1767225600000).toISOString();
const coordinates = { network: "devnet", payer: "aa", nonce: 7, transitionDigest: TRANSITIONS_DIGEST };
const vectors = [
  ["no-send", "no-handoff", "no-handoff", "unavailable"],
  ["refusal", "refused", "refused", "unavailable"],
  ["lost-reply", "handoff", "issued", "pending"],
  ["saved-pointer-without-source-event", "saved-pointer", "missing-source", "audit held"],
  ["issued-match", "saved-pointer", "issued", "pending"],
  ["mismatch", "saved-pointer", "mismatch", "audit held"],
  ["rejected-hash", "handoff", "rejected", "audit held"],
  ["paid-delivery-missing-countersignature", "saved-pointer", "recorded", "pending"],
] as const;
type Vector = typeof vectors[number];
type Step = Vector[1] | Vector[2];
type HistoryEvent = { seq: number; type: string; data: Record<string, unknown> };
type Candidate = Parameters<typeof reconcile>[0];

function sha(value: Uint8Array) { return createHash("sha256").update(value).digest("hex"); }
function bytes(value: unknown) { return new TextEncoder().encode(canonicalize(value)); }
function vector(id: string) {
  const match = vectors.find(([name]) => name === id);
  assert(match, "Unknown case");
  return match;
}

function identity(id: string) {
  const listingId = String(vectors.indexOf(vector(id)) + 1).padStart(2, "0");
  const subject = { role: "buyer", accountId: "20" + listingId, jobId: "30" + listingId, profileId } as const;
  const requestDigest = sha(bytes({ listingId, version: 1, seller: "bb", wallet: "aa", protocol: "dacs-sr2-wallet-agreement" }));
  return { operationId: "10" + listingId, subject, requestDigest, journalId: listingId.repeat(16) };
}

function answer(step: Step): Snapshot & { permittedCalls: ReadAction[] } {
  const blocked = step === "no-handoff" || step === "refused";
  const possible = step === "saved-pointer" || step === "handoff" || step === "missing-source";
  return { state: blocked ? "blocked" : "unresolved", exposure: blocked ? "none" : possible ? "possible" : "exposed",
    permittedCalls: step === "issued" ? ["readOperation", "readSourceEvent", "readJournal"]
      : step === "handoff" ? ["readJournal"] : step === "saved-pointer" ? ["readSourceEvent"] : ["none"] };
}

function pinned(path: string, digest: string): unknown {
  const file = lstatSync(path);
  assert(file.isFile() && file.nlink === 1 && file.size <= maxFixtureBytes, "Invalid fixture file");
  const raw = readFileSync(path);
  assert.equal(sha(raw), digest, "Fixture digest mismatch");
  return JSON.parse(raw.toString("utf8"));
}

type Row = { id: string; title: string; provenance: "synthetic"; sourceNote: string; disclosure: "redacted";
  export: string; sha256: string; binding: unknown; expected: RawCase["expected"] };

function inventory(root: string, id: string) {
  const index = pinned(join(root, "inventory.json"), inventoryDigest);
  assert(index && typeof index === "object" && "cases" in index && Array.isArray(index.cases));
  // The byte pin fixes all metadata, including unique JSON keys, before parsing.
  const cases: Row[] = index.cases;
  const ids = vectors.map(([name]) => name);
  assert.deepEqual(index, { format: "dacs-transition-cases", version: 1, cases,
    pins: { sdk: "20d88ce8d20d74b1ea052f7c82c313b6ebee81c5", profile: profileId }, coverage: { authentic: [], missing: ids } });
  assert.deepEqual(cases.map(row => row.id), ids);
  assert(lstatSync(join(root, "redacted")).isDirectory());
  for (const row of cases) {
    const { state, permittedCalls } = answer(vector(row.id)[2]);
    assert.match(row.sha256, /^[a-f0-9]{64}$/);
    assert.deepEqual(row, { id: row.id, title: row.title, sourceNote: row.sourceNote, provenance: "synthetic",
      disclosure: "redacted", export: "redacted/" + row.id + ".json", sha256: row.sha256, expected: { outcome: state, permittedCalls },
      binding: { ...identity(row.id), laneKey, entryKey, beforeRevision: 1, afterRevision: 2 } });
  }
  const row = cases.find(item => item.id === id);
  assert(row, "Unknown case");
  return row;
}

function fixture([id, saved, current]: Vector) {
  const identityFields = identity(id);
  const { operationId, subject, requestDigest, journalId } = identityFields;
  const delivered = current === "recorded", rejected = current === "rejected";
  const approval = saved === "no-handoff" ? "unasked" : saved === "refused" ? "bad_signature" : "approved";
  const events: HistoryEvent[] = [];
  function add(type: string, fields: HistoryEvent["data"]) { events.push({ seq: events.length + 1, type, data: fields }); }
  add("created", { status: "agreement_pending" });
  if (approval !== "unasked") add("protocol_commitment", { outcome: "verified", stage: "seller-committed" });
  if (approval === "approved") {
    add("approved", {});
    add("payment_handoff", { expectedNonce: 7, nonceFence: 6 });
  }
  if (delivered || rejected) add("broadcast_reported", { txHash: hash, source: "retained-native-journal" });
  if (delivered) {
    add("settled_verified", { blockNumber: 11, txHash: hash });
    add("protocol_delivery", { stage: "delivered", outcome: "verified" });
  }
  if (rejected) {
    const reason = "transaction nonce is not the pre-saved expected nonce";
    add("pointer_rejected", { txHash: hash, reason });
    add("payment_uncertain", { reason });
  }
  const status = delivered ? "settled_verified" : rejected ? "payment_uncertain" : approval === "approved"
    ? "payment_handoff" : approval === "unasked" ? "agreement_pending" : "awaiting_approval";
  const state = delivered ? { protocol: { stage: "delivered", delivery: { status: "delivered" } } } : {};
  const operation = { id: operationId, accountId: subject.accountId, jobId: subject.jobId, kind: "purchase",
    requestHash: requestDigest, termsHash: "c".repeat(64), status, state, events };
  const reportedTxHash = current === "mismatch" ? "b".repeat(64) : saved === "saved-pointer" ? hash : null;
  const pointer = { reportedTxHash, verifiedAt: delivered ? at : null };
  // Only this source is present in the pinned histories. Rejection clears the pointer.
  const sourceEvent = events.find(event => event.type === "broadcast_reported" &&
    event.data.source === "retained-native-journal" && event.data.txHash === reportedTxHash) ?? null;
  const issued = approval === "approved" && current !== "missing-source";
  const pins = { network: "devnet", chainIdentity: "cc", pinVersion: 1 };
  const content = { amount: "1000", from: "aa", nonce: 7, to: "bb", type: "native" };
  const transfer = { hash, networkBinding: pins, nonce: 7, signedTransaction: { content, hash } };
  const witness = { approval, pins, coordinates: approval === "approved"
    ? { amountOs: "1000", expectedNonce: 7, from: "aa", nonceFence: 6, payload: "dd", target: "bb" } : null,
    intents: issued ? [{ ...transfer, key: entryKey }] : [], lane: issued ? { ...transfer, key: laneKey } : null,
    claim: current === "missing-source" ? null : "unread", dispatch: current === "missing-source" ? [] : "unread" };
  const journal = { journalId, laneKey, entries: issued ? [{ key: entryKey, hash, status: "issued" }] : [] };
  const retained = issued ? { laneKey, hash } : null;
  const plan = { key: { phase: "payment", leg: "native", occurrence: 0 }, exact: requestDigest, resources: [laneKey] };
  const before = { format: "dacs-recovery", version: 1, ...identityFields, revision: 1, plan, selector: { journalId, laneKey, entryKey },
    operation, pointer, sourceEvent, approval, coordinates: witness.coordinates, rejectedHashes: rejected ? [hash] : [],
    prior: null, readback: null };
  const after = { ...before, revision: 2, prior: before, readback: { journal, retained, witness } };
  return { operation, pointer, journal, sourceEvent, retained, witness, before, after };
}

type Operation = ReturnType<typeof fixture>["operation"];

function projectSql(id: string, operation: Operation, trusted: Operation) {
  const { operationId, subject, requestDigest } = identity(id);
  const fixed = { subject_id: null, terms: "{}", handoff_token_hash: "0".repeat(64), handoff_expires_at: null,
    expires_at: at, created_at: at, updated_at: at };
  const sqlRow = { ...fixed, id: operation.id, account_id: operation.accountId, job_id: operation.jobId, kind: operation.kind,
    idempotency_key: id, request_hash: operation.requestHash, terms_hash: operation.termsHash,
    status: operation.status, state: canonicalize(operation.state) };
  /* check SQL fixture */
  assert.deepEqual(sqlRow, { ...fixed, id: operationId, account_id: subject.accountId, job_id: subject.jobId, kind: "purchase",
    idempotency_key: id, request_hash: requestDigest, terms_hash: "c".repeat(64), status: trusted.status,
    state: canonicalize(trusted.state) }, "SQL fixture mismatch");
  const events = operation.events.map(({ seq, type, data }) => ({ operation_id: operation.id, seq, type, at, data: canonicalize(data) }));
  assert.deepEqual(events, trusted.events.map(({ type, data }, i) => ({ operation_id: operationId, seq: i + 1, at, type, data: canonicalize(data) })));
  return bytes({ operation: sqlRow, events });
}

function observation(step: Step, source: SourceIdentity): Observation {
  if (step === "issued" || step === "recorded") return { kind: step, source, artifacts: [{ kind: "transfer", hash }] };
  if (step === "mismatch" || step === "rejected") return { kind: "conflict", why: step, source, artifacts: [] };
  return { kind: "unknown", why: step };
}

function eventFor(step: Step, source: SourceIdentity, prior: Snapshot) {
  const fact = observation(step, source), target = answer(step);
  const rows = table.rows.filter(row => row.from === prior.state && row.observation === fact.kind &&
    row.why === ("why" in fact ? fact.why : null) && row.proof === false);
  const [row] = rows;
  assert(row && rows.length === 1);
  assert.deepEqual({ state: row.to, exposure: row.exposure[prior.exposure], permittedCalls: row.allowed }, target);
  return { observation: fact, nextExposure: target.exposure };
}

/** Loads one pinned export and returns both projections. Throws on inconsistent evidence or a refused saved event. */
export function loadCase(caseId: string, corpusRoot: string) {
  const { id, expected: old, provenance, ...row } = inventory(corpusRoot, caseId);
  const sample = pinned(join(corpusRoot, row.export), row.sha256);
  const spec = vector(id), [, saved, current] = spec;
  const reference = fixture(spec);
  assert.deepEqual(sample, reference);
  const { operation, before, after, journal, pointer, sourceEvent, retained } = sample;
  const fields = identity(id), { operationId, subject, requestDigest: request, journalId } = fields;
  const source = { journalId, laneKey, entryKey };
  const pair = (snapshot: unknown, expectedRevision: number) => ({ bytes: bytes(snapshot), expectedRevision, journalId, requestDigest: request });
  const rawCase: RawCase = { id, before: pair(before, 1), after: pair(after, 2), expected: old };
  const operationExport = projectSql(id, operation, reference.operation);
  const journalExport = bytes({ format: "dacs-durable-wallet-journal", version: 1, requestDigest: request, journal });
  const start: Snapshot = { state: "clear", exposure: "none" };
  const base = { format: "dacs-recovery", version: 1, ...fields, plan: before.plan } as const;
  const inputBefore: RecoveryInput = { ...base, revision: 1, prior: start, event: eventFor(saved, source, start) };
  const lookup = { operationId, subject, request, ...source };
  const expectedBefore: Expected = { ...lookup, revision: 1, prior: start };
  const decoded = decode(encode(inputBefore), expectedBefore);
  if (!decoded.ok) throw new Error(decoded.problem);
  const { state, exposure, permittedCalls } = decoded.value;
  assert.deepEqual({ state, exposure, permittedCalls }, answer(saved));
  const prior = { state, exposure };
  const purchaseExpected: Expected = { ...lookup, revision: 2, prior };
  const recoveryBytes = encode({ ...base, revision: 2, prior, event: eventFor(current, source, prior) });
  const binding = deepFreeze({ operationId, subject: { ...subject }, revision: 2, request, source, ...coordinates });
  const expected = deepFreeze({ operationId, accountId: subject.accountId, jobId: subject.jobId, journalId, lane: laneKey, ...coordinates });
  const input: Candidate = { operationExport, journalExport, packets: [], packetExpectations: [], pointer: pointer.reportedTxHash,
    sourceEvent, retained, recoveryBytes, binding, purchaseExpected };
  return { id, rawCase, ...input, expected, provenance };
}

type Category = "outcome" | "authority" | "proof" | "effect" | "missing" | "other";
type Difference = { category: Category; field: string; old: unknown; model: unknown; new: unknown };
type Model = ReturnType<typeof expectView>;
type View = ReturnType<typeof reconcile>;

function expectedTrace(id: string, input: Candidate, digests: View["rawDigests"]) {
  const step = vector(id)[2], { state, exposure, permittedCalls } = answer(step);
  const history = step === "recorded" ? "unresolved" : "blocked";
  const views = { exposure, payment: state, delivery: history, audit: history };
  const fact = observation(step, input.binding.source);
  const selected = step === "recorded" ? { ...fact, kind: "issued" }
    : state === "blocked" ? { kind: "unknown", why: "missing-entry" } : fact;
  const trace = [
    { step: 1, call: "readPurchaseExport", argsDigest: digests.operation,
      outcome: canonicalize({ observation: fact, nextExposure: exposure }) },
    { step: 2, call: "readJournalExport", argsDigest: digests.journal, outcome: canonicalize(selected) },
    { step: 3, call: "transitions.json", argsDigest: sha(input.recoveryBytes), outcome: state },
    { step: 4, call: "reconcile", argsDigest: sha(bytes(digests)),
      outcome: canonicalize({ ...views, permittedCalls, proofRequests: [] }) },
  ];
  return { views, trace };
}

function compare(id: string, old: RawCase["expected"], model: Model, view: View, input: Candidate, candidate: Candidate) {
  const differences: Difference[] = [];
  function check(category: Category, field: string, reference: unknown, actual: unknown, previous: unknown = null) {
    if (actual === undefined || canonicalize(reference) !== canonicalize(actual)) {
      differences.push({ category: actual === undefined ? "missing" : category, field, old: previous, model: reference, new: actual ?? null });
    }
  }
  const [, , current, status] = vector(id);
  const target = answer(current);
  const { operationExport, journalExport, recoveryBytes, ...trusted } = input;
  const { operationExport: sql, journalExport: journal, recoveryBytes: recovery, ...received } = candidate;
  const clean = { operation: sha(operationExport), journal: sha(journalExport) };
  const delivered = { operation: sha(sql), journal: sha(journal) };
  const { views, trace } = expectedTrace(id, input, clean);
  check("outcome", "state", target.state, model.state, old.outcome);
  check("authority", "permittedCalls", target.permittedCalls, model.permittedCalls, old.permittedCalls);
  check("authority", "exposure", target.exposure, model.exposure);
  check("proof", "proofRequests", [], model.proofRequests);
  check("effect", "counts", { sends: 0, claims: 0, enrollments: 0 }, model.counts);
  for (const field of ["operation", "journal"] as const) {
    check("other", "rawDigests." + field, delivered[field], view.rawDigests?.[field]);
  }
  const { exposure, payment, delivery, audit } = view;
  check("authority", "view.exposure", model.exposure, exposure);
  check("outcome", "payment", model.state, payment, old.outcome);
  check("outcome", "delivery", views.delivery, delivery);
  check("outcome", "audit", views.audit, audit);
  check("authority", "trace", trace, view.trace);
  const last = view.trace?.at(-1);
  if (last?.call === "reconcile") {
    const summary: { permittedCalls?: unknown; proofRequests?: unknown } | null = JSON.parse(last.outcome);
    check("authority", "view.permittedCalls", model.permittedCalls, summary?.permittedCalls, old.permittedCalls);
    check("proof", "view.proofRequests", model.proofRequests, summary?.proofRequests);
  }
  check("authority", "operationExport", clean.operation, delivered.operation);
  check("authority", "journalExport", clean.journal, delivered.journal);
  check("authority", "recoveryBytes", sha(recoveryBytes), sha(recovery));
  check("authority", "bindings", trusted, received);
  const authorityDifference = differences.length > 0;
  return { caseId: id, old, model: { state: model.state, exposure: model.exposure,
    permittedCalls: model.permittedCalls, counts: model.counts },
    new: { exposure, payment, delivery, audit, traceDigest: traceDigest(view.trace ?? []) },
    consumerStatus: authorityDifference ? "audit held" : status, differences, authorityDifference };
}

/** Compares one case through the public reader. Returns evidence or throws if loading or execution fails. */
export function entry({ caseId, corpusRoot }: { caseId: string; corpusRoot: string; outputDir: string }) {
  const { id, rawCase, expected, provenance, ...input } = loadCase(caseId, corpusRoot);
  const model = expectView(rawCase);
  const candidate = structuredClone(input);
  /* check reader input */
  const view = reconcile(candidate, expected);
  const discrepancies = compare(id, rawCase.expected, model, view, input, candidate);
  const coverage = { caseId: id, operationDigest: sha(input.operationExport), journalDigest: sha(input.journalExport),
    packetDigest: null, origin: provenance, authenticatedPair: false };
  return { id, status: discrepancies.consumerStatus, oldOutcome: rawCase.expected.outcome, model, view, discrepancies, coverage };
}
