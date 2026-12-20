import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { it } from "vitest";
import { decode } from "../../../packages/contracts/src/recovery/v1/decode.js";
import { encode, TRANSITIONS_DIGEST } from "../../../packages/contracts/src/recovery/v1/encode.js";
import type { Expected, Exposure, Observation, Problem, ReadAction, RecoveryInput, Snapshot, Subject }
  from "../../../packages/contracts/src/recovery/v1/types.js";
import { checkSlot, expectView, runGuardScenario, type RawCase } from "../../../packages/testkit/recovery/v1/model.js";
import { traceBytes, traceDigest } from "../../../packages/testkit/recovery/v1/trace.js";
import manifest from "../../../packages/testkit/recovery/v1/manifest.json" with { type: "json" };

const ids = ["no-send", "refusal", "lost-reply", "saved-pointer-without-source-event",
  "issued-match", "mismatch", "rejected-hash", "paid-delivery-missing-countersignature"] as const;
type Id = typeof ids[number];
const profile = "dacs-chatgpt-plugin/sr2-wallet-agreement/v1";
const sdk = "20d88ce8d20d74b1ea052f7c82c313b6ebee81c5";
const hash = "a".repeat(64), laneKey = 'devnet/native-wallet/["devnet","cc","aa"]';
const entryKey = "devnet/native-transfer/" + hash;
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const read = (path: string) => readFileSync(new URL(path, import.meta.url));
const readCase = (path: string) => read("../cases/v1/" + path);
const inventory = readCase("inventory.json");
const contract = (file: string) => read("../../../packages/contracts/src/recovery/v1/" + file);
const canonical = (value: unknown) => Buffer.from(JSON.stringify(value, (_, member: unknown) =>
  member && typeof member === "object" && !Array.isArray(member)
    ? Object.fromEntries(Object.entries(member).sort(([a], [b]) => a < b ? -1 : 1)) : member));

function parse(bytes: Uint8Array, label: string): unknown {
  try {
    const text = new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const parsed: unknown = JSON.parse(text);
    // Compare tokens to catch duplicate keys discarded by JSON.parse.
    const compact = text.replace(/"(?:[^"\\]|\\.)*"|\s+/gu, token => token.trim());
    assert.equal(JSON.stringify(parsed), compact);
    return parsed;
  } catch { throw new Error(label + " parse"); }
}

const index = (id: Id) => String(ids.indexOf(id) + 1).padStart(2, "0");
const digest = (id: Id, protocol = "dacs-sr2-wallet-agreement") =>
  sha(canonical({ listingId: index(id), version: 1, seller: "bb", wallet: "aa", protocol }));
function binding(id: Id) {
  const i = index(id);
  const subject: Subject = { role: "buyer", accountId: "20" + i, jobId: "30" + i, profileId: profile };
  return { operationId: "10" + i, subject, requestDigest: digest(id), journalId: i.repeat(16),
    laneKey, entryKey, beforeRevision: 1, afterRevision: 2 };
}
type Binding = ReturnType<typeof binding>;
type Row = { id: Id; title: string; sourceNote: string; export: string; sha256: string;
  binding: Binding; expected: RawCase["expected"] };
type Inventory = { pins: { sdk: string; profile: string }; cases: Row[] };
type HistoryEvent = { type: string; seq: number; data: { txHash?: string; source?: string } & Record<string, unknown> };

function fixture(id: Id) {
  const { operationId, subject, requestDigest, journalId } = binding(id);
  const stop = id === "no-send", refused = id === "refusal", delivered = id === ids[7];
  const rejected = id === "rejected-hash", empty = id === ids[3], handoff = !stop && !refused;
  const issued = handoff && !empty;
  const approval = stop ? "unasked" : refused ? "bad_signature" : "approved";
  const coordinates = handoff ? { amountOs: "1000", expectedNonce: 7, from: "aa", nonceFence: 6, payload: "dd", target: "bb" } : null;
  const pins = { chainIdentity: "cc", network: "devnet", pinVersion: 1 };
  const transaction = { hash, networkBinding: pins, nonce: 7, signedTransaction: { hash,
    content: { amount: "1000", from: "aa", nonce: 7, to: "bb", type: "native" } } };
  const witness = { approval, coordinates, pins, intents: issued ? [{ ...transaction, key: entryKey }] : [],
    lane: issued ? { ...transaction, key: laneKey } : null, claim: empty ? null : "unread", dispatch: empty ? [] : "unread" };
  const journal = { journalId, laneKey, entries: issued ? [{ hash, key: entryKey, status: "issued" }] : [] };
  const retained = issued ? { hash, laneKey } : null;
  const events: HistoryEvent[] = [];
  function add(type: string, fields: HistoryEvent["data"]) { events.push({ type, seq: events.length + 1, data: fields }); }
  add("created", { status: "agreement_pending" });
  if (!stop) add("protocol_commitment", { outcome: "verified", stage: "seller-committed" });
  if (handoff) { add("approved", {}); add("payment_handoff", { expectedNonce: 7, nonceFence: 6 }); }
  if (rejected || delivered) add("broadcast_reported", { source: "retained-native-journal", txHash: hash });
  if (rejected) {
    const reason = "transaction nonce is not the pre-saved expected nonce";
    add("pointer_rejected", { txHash: hash, reason });
    add("payment_uncertain", { reason });
  }
  if (delivered) {
    add("settled_verified", { blockNumber: 11, txHash: hash });
    add("protocol_delivery", { outcome: "verified", stage: "delivered" });
  }
  const status = stop ? "agreement_pending" : refused ? "awaiting_approval" : delivered ? "settled_verified"
    : rejected ? "payment_uncertain" : "payment_handoff";
  const operation = { id: operationId, accountId: subject.accountId, jobId: subject.jobId, kind: "purchase",
    requestHash: requestDigest, termsHash: "c".repeat(64), status, events,
    state: delivered ? { protocol: { delivery: { status: "delivered" }, stage: "delivered" } } : {} };
  const reportedTxHash = id === "mismatch" ? "b".repeat(64) : empty || delivered || id === "issued-match" ? hash : null;
  const pointer = { reportedTxHash, verifiedAt: delivered ? new Date(1767225600000).toISOString() : null };
  const sourceEvent = delivered ? events[4] : null;
  const selector = { journalId, laneKey, entryKey };
  const plan = { key: { phase: "payment", leg: "native", occurrence: 0 }, exact: requestDigest, resources: [laneKey] };
  const before = { format: "dacs-recovery", version: 1, revision: 1, operationId, subject, requestDigest, journalId,
    plan, selector, operation, pointer, sourceEvent, approval, coordinates, rejectedHashes: rejected ? [hash] : [],
    prior: null, readback: null };
  const after = { ...before, revision: 2, prior: before, readback: { journal, retained, witness } };
  return { operation, pointer, sourceEvent, journal, retained, witness, before, after };
}
type Pair = ReturnType<typeof fixture>;
const reads: ReadAction[] = ["readOperation", "readSourceEvent", "readJournal"];
const steps = {
  "no-send": ["no-handoff", "no-handoff"], refusal: ["refused", "refused"], "lost-reply": ["handoff", "issued"],
  "saved-pointer-without-source-event": ["saved-pointer", "missing-source"], "issued-match": ["saved-pointer", "issued"],
  mismatch: ["saved-pointer", "mismatch"], "rejected-hash": ["handoff", "rejected"],
  "paid-delivery-missing-countersignature": ["saved-pointer", "recorded"],
} as const;
type Step = typeof steps[Id][number];
function answer(step: Step): Snapshot & { permittedCalls: ReadAction[] } {
  const blocked = step === "no-handoff" || step === "refused";
  const possible = step === "handoff" || step === "saved-pointer" || step === "missing-source";
  return { state: blocked ? "blocked" : "unresolved", exposure: blocked ? "none" : possible ? "possible" : "exposed",
    permittedCalls: step === "handoff" ? ["readJournal"] : step === "saved-pointer" ? ["readSourceEvent"]
      : step === "issued" ? [...reads] : ["none"] };
}
function summary({ state, permittedCalls }: { state: string; permittedCalls: string[] }) { return { outcome: state, permittedCalls }; }

function verifyInventory(value: unknown): asserts value is Inventory {
  assert(value && typeof value === "object" && "pins" in value && "cases" in value, "inventory shape");
  assert(value.pins && typeof value.pins === "object" && "sdk" in value.pins && value.pins.sdk === sdk, "SDK pin");
  assert("profile" in value.pins && value.pins.profile === profile, "profile pin");
  const rows: Row[] = Array.isArray(value.cases) ? value.cases : [];
  assert.deepEqual(rows.map(row => row?.id).sort(), [...ids].sort(), "case membership");
  assert.deepEqual(value, { format: "dacs-transition-cases", version: 1, pins: { sdk, profile },
    cases: rows, coverage: { authentic: [], missing: [...ids] } }, "inventory shape");
  for (const row of rows) {
    const { id, title, sourceNote, export: path, sha256, binding: actual } = row;
    assert.equal(path, "redacted/" + id + ".json", "export path");
    assert(typeof title === "string" && title && typeof sourceNote === "string" && sourceNote, "inventory shape");
    assert(typeof sha256 === "string" && /^[a-f0-9]{64}$/.test(sha256), "export digest");
    assert.equal(actual?.requestDigest, digest(id), "request binding");
    assert.deepEqual(row, { id, title, sourceNote, export: path, sha256,
      provenance: "synthetic", disclosure: "redacted", binding: binding(id), expected: summary(answer(steps[id][1])) }, "inventory shape");
    Object.freeze(actual.subject);
    Object.freeze(actual);
  }
}

function loadCorpus(inventoryBytes: Uint8Array, casesPin: string, readExport: (path: string) => Uint8Array) {
  assert.equal(sha(inventoryBytes), casesPin, "inventory digest");
  const verified = parse(inventoryBytes, "inventory");
  verifyInventory(verified);
  return verified.cases.map(({ id, binding: trusted, expected, export: path, sha256 }) => {
    const bytes = readExport(path);
    assert.equal(sha(bytes), sha256, "export digest");
    const pair = parse(bytes, "export");
    const literal = fixture(id);
    assert(pair && typeof pair === "object" && "after" in pair && "before" in pair, "export shape");
    const { before, after, ...raw } = pair;
    const { before: saved, after: current, ...facts } = literal;
    assert.deepEqual(raw, facts, "export shape");
    assert(after && typeof after === "object" && "prior" in after && "readback" in after, "snapshot shape");
    assert.deepEqual(after.prior, saved, "prior join");
    assert.deepEqual(after.readback, current.readback, "readback copy");
    assert.deepEqual(canonical(before), canonical(saved), "snapshot shape");
    assert.deepEqual(canonical(after), canonical(current), "snapshot shape");
    const wrap = (snapshot: unknown, expectedRevision: number) => ({ bytes: canonical(snapshot), expectedRevision,
      requestDigest: trusted.requestDigest, journalId: trusted.journalId });
    const sample: RawCase = { id, expected, before: wrap(before, trusted.beforeRevision), after: wrap(after, trusted.afterRevision) };
    assert.deepEqual(pair, literal, "export shape");
    return { id, trusted, pair, sample };
  });
}

type Case = ReturnType<typeof loadCorpus>[number];
type Transition = { from: string; observation: string; why: string | null; proof: boolean;
  exposure: Record<Exposure, Exposure>; to: string; allowed: ReadAction[] };
function table(bytes = contract("transitions.json")): Transition[] {
  assert.equal(sha(bytes), TRANSITIONS_DIGEST, "transition digest");
  assert.equal(TRANSITIONS_DIGEST, manifest.contract.transitions);
  const parsed: { rows: Transition[] } = JSON.parse(bytes.toString());
  assert.deepEqual(parsed, { format: "dacs-recovery-transitions", version: 1, rows: parsed.rows });
  return parsed.rows;
}
function evaluate(rows: Transition[], prior: Snapshot, { observation, nextExposure }: RecoveryInput["event"]) {
  const why = "why" in observation ? observation.why : null;
  const proof = "artifacts" in observation && observation.artifacts[1]?.kind === "proof";
  const matches = rows.filter(row => row.from === prior.state && row.observation === observation.kind &&
    row.why === why && row.proof === proof);
  const [row] = matches;
  assert(row && matches.length === 1, "unique transition");
  assert.notEqual(row.to, "settled");
  const exposure = row.exposure[prior.exposure], order = ["none", "possible", "exposed"];
  assert(exposure === nextExposure && order.indexOf(exposure) >= order.indexOf(prior.exposure), "exposure");
  if (prior.state === "blocked") assert(row.to === "blocked" && exposure === "none" && (why === "no-handoff" || why === "refused"));
  return { state: row.to, exposure, permittedCalls: [...row.allowed] };
}

function observe({ operation, pointer, sourceEvent, before, journal, witness }: Pair, current: boolean): Observation {
  const saved = pointer.reportedTxHash, events = operation.events;
  const sources = ["portal", "portal-wallet-error", "verify_deal", "source-readback", "retained-native-journal"];
  const first = events.find(e => ["broadcast_reported", "reported_hash_replaced"].includes(e.type) &&
    e.data.txHash === saved && sources.includes(e.data.source ?? ""));
  assert.deepEqual(sourceEvent, first ?? null);
  const rejected = events.filter(e => e.type === "pointer_rejected").map(e => e.data.txHash);
  assert.deepEqual(before.rejectedHashes, rejected);
  if (!events.some(e => e.type === "payment_handoff"))
    return { kind: "unknown", why: before.approval === "bad_signature" ? "refused" : "no-handoff" };
  if (!current) return { kind: "unknown", why: saved ? "saved-pointer" : "handoff" };
  const [entry] = journal.entries;
  if (!entry) {
    assert(saved && !first && witness.claim === null && Array.isArray(witness.dispatch));
    return { kind: "unknown", why: "missing-source" };
  }
  const source = before.selector;
  if (saved && saved !== entry.hash) return { kind: "conflict", why: "mismatch", source, artifacts: [] };
  if (!saved && rejected.includes(entry.hash)) return { kind: "conflict", why: "rejected", source, artifacts: [] };
  if (first) {
    assert.equal(operation.state.protocol?.delivery.status, "delivered");
    assert(!("buyerSignature" in operation.state.protocol.delivery));
  }
  return { kind: first ? "recorded" : "issued", source, artifacts: [{ kind: "transfer", hash: entry.hash }] };
}
function literalEvent(step: Step, journalId: string): Observation {
  const source = { journalId, laneKey, entryKey };
  if (step === "issued" || step === "recorded") return { kind: step, source, artifacts: [{ kind: "transfer", hash }] };
  if (step === "rejected" || step === "mismatch") return { kind: "conflict", why: step, source, artifacts: [] };
  return { kind: "unknown", why: step };
}
const clear: Snapshot = { state: "clear", exposure: "none" };
const zero = { proofRequests: [], counts: { sends: 0, claims: 0, enrollments: 0 } };
const fallback = { state: "unresolved", exposure: "possible", permittedCalls: ["none"], ...zero };
const limit = 16_384;
function wire(input: RecoveryInput, expected: Expected) {
  const bytes = encode(input);
  assert(bytes.length <= limit);
  return decode(bytes, expected);
}
function advance({ id, trusted, pair }: Case, prior: Snapshot, position: 0 | 1) {
  const rows = table(), step = steps[id][position], projection = answer(step);
  const { operationId, subject, revision, requestDigest, journalId, plan } = position ? pair.after : pair.before;
  const observation = observe(pair, position === 1);
  const nextExposure = observation.kind !== "unknown" ? "exposed" :
    observation.why === "refused" || observation.why === "no-handoff" ? "none" : "possible";
  const input: RecoveryInput = { format: "dacs-recovery", version: 1, operationId, subject, revision, requestDigest,
    journalId, plan, prior, event: { observation, nextExposure } };
  const expected: Expected = { operationId: trusted.operationId, subject: trusted.subject,
    revision: position ? trusted.afterRevision : trusted.beforeRevision, request: trusted.requestDigest,
    journalId: trusted.journalId, laneKey: trusted.laneKey, entryKey: trusted.entryKey, prior };
  const literal = binding(id), request = digest(id);
  const previous = answer(steps[id][0]);
  const identity = { operationId: literal.operationId, subject: literal.subject, journalId: literal.journalId,
    revision: position + 1, prior: position ? { state: previous.state, exposure: previous.exposure } : clear };
  assert.deepEqual(expected, { ...identity, request, laneKey, entryKey });
  assert.deepEqual(input, { ...identity, format: "dacs-recovery", version: 1, requestDigest: request,
    plan: { key: { phase: "payment", leg: "native", occurrence: 0 }, exact: request, resources: [laneKey] },
    event: { observation: literalEvent(step, literal.journalId), nextExposure: projection.exposure } });
  const result = wire(input, expected);
  assert(result.ok, JSON.stringify(result));
  const checked = evaluate(rows, prior, input.event);
  assert.deepEqual(checked, projection);
  assert.deepEqual(result.value, { ...input, ...checked });
  const { state, exposure, permittedCalls } = result.value;
  return { input, expected, view: { state, exposure, permittedCalls } };
}
function find(id: Id) {
  const item = loadCorpus(inventory, manifest.cases, readCase).find(row => row.id === id);
  assert(item);
  return item;
}
function replay(item: Case) {
  const { state, exposure } = advance(item, clear, 0).view;
  return advance(item, { state, exposure }, 1);
}
function agree(id: Id) {
  const item = find(id), { sample } = item, { view } = replay(item);
  const model = expectView(sample);
  assert.deepEqual(summary(view), sample.expected);
  assert.deepEqual(summary(model), sample.expected);
  assert.deepEqual(model, { ...view, ...zero });
  assert.deepEqual(expectView({ ...sample, id: "ignored", expected: { outcome: "settled", permittedCalls: [] } }), model);
}
it("the pinned exports preserve the native profile and both opaque keys through recovery", () => {
  for (const item of loadCorpus(inventory, manifest.cases, readCase)) {
    const { input } = replay(item);
    assert.equal(input.subject.profileId, profile);
    assert.deepEqual(input.plan.resources, [laneKey]);
    assert.equal(Boolean(item.pair.sourceEvent), item.id === ids[7]);
    assert.equal(input.event.observation.kind === "recorded", item.id === ids[7]);
  }
});
it("an unasked approval stays blocked across restart", () => agree("no-send"));
it("a bad signature stays refused across restart", () => agree("refusal"));
it("a lost reply permits only ordered reads of the issued transfer", () => agree("lost-reply"));
it("a saved pointer with empty readback permits no further calls", () => agree("saved-pointer-without-source-event"));
it("a matching issue permits ordered reads without inventing a source", () => agree("issued-match"));
it("a mismatched pointer keeps exposure without permitting reads", () => agree("mismatch"));
it("a cleared rejected hash cannot become an uncontested issue", () => agree("rejected-hash"));
it("delivery without a buyer signature grants no proof or calls", () => agree("paid-delivery-missing-countersignature"));

function change(id: Id = "no-send") {
  const { sample } = find(id);
  const copy: Inventory = JSON.parse(inventory.toString());
  const matched = copy.cases.find(entry => entry.id === id);
  assert(matched);
  const row = matched;
  const original = readCase(row.export), pair: Pair = JSON.parse(original.toString());
  function refuse(reason: RegExp, edited?: Buffer, refresh = true, readFiles = !!edited) {
    if (edited && refresh) row.sha256 = sha(edited);
    const bytes = canonical(copy), paths: string[] = [];
    assert.throws(() => loadCorpus(bytes, sha(bytes), path => {
      paths.push(path);
      if (path === row.export || path.startsWith("/") || path.startsWith("..")) return edited ?? original;
      return readCase(path);
    }), reason);
    assert.deepEqual(paths, readFiles ? ids.slice(0, ids.indexOf(id) + 1).map(key => "redacted/" + key + ".json") : []);
  }
  function broken(reason: RegExp) {
    refuse(reason, canonical(pair));
    assert.deepEqual(expectView({ ...sample, after: { ...sample.after, bytes: canonical(pair.after) } }), fallback);
  }
  return { copy, row, pair, original, refuse, broken };
}
function rejectStep({ expected, input }: ReturnType<typeof replay>, edit: Partial<RecoveryInput>, problem: Problem) {
  const saved = structuredClone(expected);
  const result = wire({ ...input, ...edit }, expected);
  const view = result.ok ? result.value : { ...expected.prior, ...zero, permittedCalls: ["none"] };
  assert.deepEqual(result, { ok: false, problem });
  assert.deepEqual(expected, saved);
  assert.deepEqual(view, fallback);
}
it("the request uses the purchase protocol even when every copy agrees on another digest", () => {
  for (const id of ids) {
    const item = find(id);
    for (const side of ["before", "after"] as const) {
      assert.equal(item.sample[side].requestDigest, digest(id));
      assert.equal(item.pair[side].operation.requestHash, digest(id));
      assert.equal(item.pair[side].plan.exact, digest(id));
    }
  }
  const id = "lost-reply", { row, original, refuse } = change(id);
  const other = digest(id, profile);
  row.binding.requestDigest = other;
  refuse(/request binding/, Buffer.from(original.toString().replaceAll(digest(id), other)), true, false);
  const issued = replay(find(id)), plan = { ...issued.input.plan, exact: other };
  rejectStep(issued, { plan }, "changed_request");
  rejectStep(issued, { plan, requestDigest: other }, "changed_request");
});
it("a different SDK pin stops loading before any export read", () => {
  const { copy, refuse } = change();
  copy.pins.sdk = "1".repeat(40); refuse(/SDK pin/);
});
it("a different profile pin stops loading before any export read", () => {
  const { copy, refuse } = change();
  copy.pins.profile = "other/profile"; refuse(/profile pin/);
});
it("a repeated case fails membership before any export read", () => {
  const { copy, row, refuse } = change();
  copy.cases.push(row); refuse(/case membership/);
});
it("a parent path never reaches the export reader", () => {
  const { row, refuse } = change();
  row.export = "../redacted/no-send.json"; refuse(/export path/);
});
it("an absolute path never reaches the export reader", () => {
  const { row, refuse } = change();
  row.export = "/redacted/no-send.json"; refuse(/export path/);
});
it("a stale export hash fails before parsing", () => {
  const { original, refuse } = change();
  original[0] = 0; refuse(/export digest/, original, false);
});
it("a correctly hashed truncated export fails parsing", () => {
  const { refuse } = change();
  refuse(/export parse/, Buffer.from('{"operation":'));
});
it("missing permitted calls fail inventory validation before reading", () => {
  const { row, refuse } = change();
  Reflect.deleteProperty(row.expected, "permittedCalls"); refuse(/inventory shape/);
});
it("a missing journal entry list fails export validation", () => {
  const { pair, refuse } = change();
  Reflect.deleteProperty(pair.journal, "entries"); refuse(/export shape/, canonical(pair));
});
it("a changed saved revision invalidates the restart join", () => {
  const { pair, broken } = change("lost-reply");
  pair.after.prior.revision = 2; broken(/prior join/);
});
it("missing retained evidence invalidates the readback copy", () => {
  const { pair, broken } = change("lost-reply");
  pair.after.readback.retained = null; broken(/readback copy/);
});
it("an extra observation list invalidates the closed snapshot", () => {
  const { pair, broken } = change("lost-reply");
  Object.assign(pair.after, { observations: [] }); broken(/snapshot shape/);
});
it("duplicate JSON keys fail capture even with fresh hashes", () => {
  const { original, refuse } = change();
  refuse(/export parse/, Buffer.from(original.toString().replace('"operation":', '"operation":{},"operation":')));
});
it("a refused issued step preserves its prior and returns the precise binding error", () => {
  const issued = replay(find("lost-reply")), { input } = issued, { observation } = input.event;
  assert(observation.kind === "issued");
  rejectStep(issued, { revision: 1 }, "stale_revision");
  rejectStep(issued, { requestDigest: digest("no-send") }, "changed_request");
  rejectStep(issued, { journalId: "01".repeat(16) }, "different_wallet");
  rejectStep(issued, { operationId: "1001" }, "wrong_identity");
  rejectStep(issued, { subject: { ...input.subject, profileId: "other/profile" } }, "wrong_identity");
  for (const field of ["laneKey", "entryKey"]) {
    const source = { ...observation.source, [field]: "other/key" };
    rejectStep(issued, { event: { ...input.event, observation: { ...observation, source } } }, "wrong_identity");
  }
  rejectStep(issued, { prior: { ...input.prior, exposure: "none" } }, "wrong_prior");
  assert.throws(() => wire({ ...input, revision: -1 }, issued.expected), TypeError);
});
it("a missing journal or noncanonical snapshot leaves the payment unresolved", () => {
  const { sample, pair } = find("lost-reply");
  const check = (bytes: Uint8Array) => assert.deepEqual(expectView({ ...sample, after: { ...sample.after, bytes } }), fallback);
  check(Buffer.concat([sample.after.bytes, Buffer.from(" ")]));
  Reflect.deleteProperty(pair.after.readback, "journal");
  check(canonical(pair.after));
});
it("missing ambiguous or inconsistent rows stop projection", () => {
  const { prior, event } = replay(find("lost-reply")).input, rows = table();
  const row = rows.find(r => r.from === prior.state && r.observation === "issued" && !r.proof);
  assert(row);
  assert.throws(() => evaluate(rows.filter(r => r !== row), prior, event), /unique transition/);
  assert.throws(() => evaluate([...rows, row], prior, event), /unique transition/);
  row.exposure.possible = "possible";
  assert.throws(() => evaluate(rows, prior, event), /exposure/);
});
it("a lost reply cannot become settled on an issued hash alone", () => {
  const item = find("lost-reply"), { sample } = item, { view } = replay(item);
  assert.deepEqual(summary(expectView(sample)), sample.expected);
  const mutant = expectView(sample, "false-success");
  assert.deepEqual(mutant, { ...view, ...zero, state: "settled" });
  assert.notDeepEqual(mutant, { ...view, ...zero });
  assert.notDeepEqual(summary(mutant), sample.expected);
});
it("every slot edge preserves ownership and restart holds until conclusive release", () => {
  assert.deepEqual(checkSlot(), { states: 13, edges: 104 });
});
it("a second reservation violates the generation limit", () => assert.throws(() => checkSlot("second-take"), /second reservation/));
it("a foreign sender violates ownership", () => assert.throws(() => checkSlot("foreign-send"), /foreign send/));
it("an executed read before sending violates action order", () => assert.throws(() => checkSlot("early-read"), /execution before send/));
it("a stale generation refuses a write even with a named owner", () => {
  const input = { kind: "fence", savedGeneration: 1, currentGeneration: 2, writeOwner: "A" } as const;
  assert.deepEqual(runGuardScenario(input), { outcome: "refused", writes: 0, enrollments: 0 });
  assert.deepEqual(runGuardScenario(input, "stale-fence"), { outcome: "accepted", writes: 1, enrollments: 0 });
  assert.equal(runGuardScenario({ ...input, currentGeneration: 1 }).writes, 1);
  assert.equal(runGuardScenario({ ...input, currentGeneration: 1, writeOwner: "" }).writes, 0);
});
it("a used ticket refuses a second enrollment", () => {
  const input = { kind: "enrollment", ticketId: "T", uses: 1 } as const;
  assert.deepEqual(runGuardScenario(input), { outcome: "refused", writes: 0, enrollments: 0 });
  assert.deepEqual(runGuardScenario(input, "repeat-enrollment"), { outcome: "accepted", writes: 0, enrollments: 1 });
  assert.equal(runGuardScenario({ ...input, uses: 0 }).enrollments, 1);
});
it("the manifest pins the bytes of every recovery contract file", () => {
  assert.deepEqual(manifest.contract, { transitions: TRANSITIONS_DIGEST, "types.ts": sha(contract("types.ts")),
    "encode.ts": sha(contract("encode.ts")), "decode.ts": sha(contract("decode.ts")) });
  table();
  assert.throws(() => table(Buffer.concat([contract("transitions.json"), Buffer.from(" ")])), /transition digest/);
});
it("the manifest pins the model, cases and recovery views", () => {
  const kit = (file: string) => sha(read("../../../packages/testkit/recovery/v1/" + file));
  assert.deepEqual(manifest.model, { "model.ts": kit("model.ts"), "trace.ts": kit("trace.ts") });
  assert.throws(() => loadCorpus(inventory, "0".repeat(64), readCase), /inventory digest/);
  assert.deepEqual(Object.keys(manifest.views), [...ids]);
  for (const { id, sample } of loadCorpus(inventory, manifest.cases, readCase)) {
    const view = expectView(sample);
    assert.equal(sha(canonical(view)), manifest.views[id]);
    assert.notEqual(sha(canonical({ ...view, state: "settled" })), manifest.views[id]);
  }
});
it("trace bytes sort keys and preserve the order of calls", () => {
  const trace = [{ step: 1, call: "readJournal", argsDigest: hash, outcome: "unresolved" },
    { step: 2, call: "readOperation", argsDigest: "b".repeat(64), outcome: "unresolved" }];
  const expected = '[{"argsDigest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","call":"readJournal","outcome":"unresolved","step":1},' +
    '{"argsDigest":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","call":"readOperation","outcome":"unresolved","step":2}]';
  const bytes = new TextEncoder().encode(expected);
  assert.equal(bytes.length, 273);
  for (const lines of [trace, trace.map(({ step, call, argsDigest, outcome }) => ({ outcome, argsDigest, call, step }))]) {
    assert.deepEqual(traceBytes(lines), bytes);
    assert.equal(traceDigest(lines), "662a213dffb64b66aa4c87b4b34ee652c5af2239c2ed8f0fee25f94f804c37d2");
  }
  trace.reverse();
  assert.notDeepEqual(traceBytes(trace), bytes);
  assert.equal(traceDigest(trace), "60ae74d7161926497343d1554902c3cfd20e6876a0013cd414fa1e61bed703d7");
});
