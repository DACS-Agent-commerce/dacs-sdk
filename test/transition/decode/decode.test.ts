import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { it, vi } from "vitest";
import { deepFreeze } from "../../../src/internal/deepFreeze.js";
import { canonicalize } from "../../../src/canonical/jcs.js";
import { decode } from "../../../packages/contracts/src/recovery/v1/decode.js";
import { encode, TRANSITIONS_DIGEST } from "../../../packages/contracts/src/recovery/v1/encode.js";
import table from "../../../packages/contracts/src/recovery/v1/transitions.json" with { type: "json" };
import type { Expected, Exposure, Observation, Problem, RecoveryInput, Snapshot } from "../../../packages/contracts/src/recovery/v1/types.js";

const fixtures = fileURLToPath(new URL("../cases/v1/", import.meta.url));
const inventoryPin = "b75255060fef2cfcd2ebb250774138b83132a4283fc3044dadeff57c8d8f4e92";
const profileId = "dacs-chatgpt-plugin/sr2-wallet-agreement/v1";
const hash = "a".repeat(64), other = "b".repeat(64);
const laneKey = 'devnet/native-wallet/["devnet","cc","aa"]', entryKey = "devnet/native-transfer/" + hash;
const key = { phase: "payment", leg: "native", occurrence: 0 };
const clear = { state: "clear", exposure: "none" } as const;
const reads = ["readOperation", "readSourceEvent", "readJournal"], none = ["none"];
const ids = ["no-send", "refusal", "lost-reply", "saved-pointer-without-source-event",
  "issued-match", "mismatch", "rejected-hash", "paid-delivery-missing-countersignature"];
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const canonical = (value: unknown) => Buffer.from(canonicalize(value));
function pinned(bytes: Buffer, digest: string) {
  assert.equal(sha(bytes), digest, "fixture digest");
  return JSON.parse(bytes.toString());
}
function identity(index: number) {
  const listingId = "0" + (index + 1), journalId = listingId.repeat(16);
  const subject = { role: "buyer", accountId: "20" + listingId, jobId: "30" + listingId, profileId } as const;
  const request = sha(canonical({ listingId, version: 1, seller: "bb", wallet: "aa", protocol: "dacs-sr2-wallet-agreement" }));
  return { operationId: "10" + listingId, subject, request, journalId, laneKey, entryKey };
}
function envelope(index: number, observation: Observation, nextExposure: Exposure, prior: Snapshot = clear, revision = 1) {
  const { operationId, subject, request, journalId } = identity(index);
  const input: RecoveryInput = { format: "dacs-recovery", version: 1, operationId, subject, journalId, revision,
    requestDigest: request, plan: { key, exact: request, resources: [laneKey] }, prior, event: { observation, nextExposure } };
  return input;
}
const inventory = readFileSync(resolve(fixtures, "inventory.json"));
type Binding = Omit<Expected, "prior" | "request" | "revision" | "entryKey"> & {
  entryKey: string; requestDigest: string; beforeRevision: number; afterRevision: number;
};
type Entry = { id: string; export: string; sha256: string; binding: Binding; provenance: string;
  disclosure: string; expected: { outcome: string; permittedCalls: string[] } };
type FixtureStep = Pick<RecoveryInput, "format" | "version" | "revision" | "plan">;
type HistoryEvent = { seq: number; type: string; data: { txHash?: string; source?: string } };
type Fixture = { operation: { id: string; accountId: string; jobId: string; events: HistoryEvent[] };
  pointer: { reportedTxHash: string | null; verifiedAt: string | null }; sourceEvent: HistoryEvent | null;
  journal: { entries: { key: string; hash: string; status: string }[] }; witness: { approval: string };
  before: FixtureStep; after: FixtureStep };
function load(index: number) {
  const manifest: { cases: Entry[] } = pinned(inventory, inventoryPin);
  assert.deepEqual({ ...manifest, cases: manifest.cases.map(row => row.id) }, {
    format: "dacs-transition-cases", version: 1, pins: { profile: profileId, sdk: "20d88ce8d20d74b1ea052f7c82c313b6ebee81c5" },
    coverage: { authentic: [], missing: ids }, cases: ids });
  const row = manifest.cases[index];
  assert(row && row.provenance === "synthetic" && row.disclosure === "redacted");
  assert.equal(row.export, "redacted/" + ids[index] + ".json");
  const path = resolve(fixtures, row.export);
  assert.equal(dirname(path), resolve(fixtures, "redacted"));
  const bytes = readFileSync(path), pair: Fixture = pinned(bytes, row.sha256);
  const { request: requestDigest, ...bound } = identity(index);
  assert.deepEqual(row.binding, { ...bound, requestDigest, beforeRevision: 1, afterRevision: 2 });
  return { row, bytes, pair };
}

function checkEvidence(index: number, pair: Fixture) {
  const { operationId, subject, request: requestDigest, journalId } = identity(index);
  const id = ids[index], delivered = id === "paid-delivery-missing-countersignature", rejected = id === "rejected-hash";
  const skipped = id === "no-send" || id === "refusal", issued = !skipped && id !== "saved-pointer-without-source-event";
  const status = ["agreement_pending", "awaiting_approval", "payment_handoff", "payment_handoff",
    "payment_handoff", "payment_handoff", "payment_uncertain", "settled_verified"][index];
  const approval = skipped ? (index ? "bad_signature" : "unasked") : "approved";
  const reason = "transaction nonce is not the pre-saved expected nonce";
  const events = [
    ["created", { status: "agreement_pending" }], ["protocol_commitment", { stage: "seller-committed", outcome: "verified" }],
    ["approved", {}], ["payment_handoff", { nonceFence: 6, expectedNonce: 7 }],
    ["broadcast_reported", { txHash: hash, source: "retained-native-journal" }],
    ...(rejected ? [["pointer_rejected", { txHash: hash, reason }], ["payment_uncertain", { reason }]]
      : [["settled_verified", { txHash: hash, blockNumber: 11 }], ["protocol_delivery", { stage: "delivered", outcome: "verified" }]]),
  ].slice(0, skipped ? index + 1 : rejected || delivered ? 7 : 4).map(([type, data], i) => ({ seq: i + 1, type, data }));
  const state = delivered ? { protocol: { stage: "delivered", delivery: { status: "delivered" } } } : {};
  const operation = { id: operationId, accountId: subject.accountId, jobId: subject.jobId, kind: "purchase",
    requestHash: requestDigest, termsHash: "c".repeat(64), status, events, state };
  const saved = [null, null, null, hash, hash, other, null, hash][index];
  if (delivered) assert(pair.pointer.verifiedAt && new Date(pair.pointer.verifiedAt).toISOString() === pair.pointer.verifiedAt);
  const pointer = { reportedTxHash: saved, verifiedAt: delivered ? pair.pointer.verifiedAt : null };
  const sources = ["portal", "portal-wallet-error", "verify_deal", "source-readback", "retained-native-journal"];
  const sourceEvent = pair.operation.events.find(e => saved && ["broadcast_reported", "reported_hash_replaced"].includes(e.type)
    && e.data.txHash === saved && sources.includes(e.data.source ?? "")) ?? null;
  assert.equal(Boolean(sourceEvent), delivered);
  const journal = { journalId, laneKey, entries: issued ? [{ key: entryKey, hash, status: "issued" }] : [] };
  const retained = issued ? { laneKey, hash } : null;
  const coordinates = skipped ? null : { from: "aa", target: "bb", amountOs: "1000", payload: "dd", nonceFence: 6, expectedNonce: 7 };
  const pins = { network: "devnet", chainIdentity: "cc", pinVersion: 1 };
  const content = { type: "native", from: "aa", nonce: 7, to: "bb", amount: "1000" };
  const transfer = { hash, nonce: 7, networkBinding: pins, signedTransaction: { hash, content } };
  const witness = { approval, coordinates, pins, claim: skipped || issued ? "unread" : null, dispatch: skipped || issued ? "unread" : [],
    intents: issued ? [{ key: entryKey, ...transfer }] : [], lane: issued ? { key: laneKey, ...transfer } : null };
  const snapshot = { format: "dacs-recovery", version: 1, operationId, subject, requestDigest, journalId,
    plan: { key, exact: requestDigest, resources: [laneKey] }, selector: { journalId, laneKey, entryKey },
    operation, pointer, sourceEvent, approval, coordinates, rejectedHashes: rejected ? [hash] : [] };
  const before = { ...snapshot, revision: 1, prior: null, readback: null };
  const after = { ...snapshot, revision: 2, prior: before, readback: { journal, retained, witness } };
  assert.deepEqual(pair, { operation, pointer, journal, sourceEvent, retained, witness, before, after });
  assert.deepEqual(canonical(pair.before), canonical(before));
  assert.deepEqual(canonical(pair.after), canonical(after));
}

it("checks both byte pins before parsing and verifies the paired evidence", () => {
  assert.throws(() => pinned(Buffer.concat([inventory, Buffer.of(0)]), inventoryPin), /fixture digest/);
  ids.forEach((_, index) => {
    const { bytes, row, pair } = load(index);
    assert.throws(() => pinned(Buffer.concat([bytes, Buffer.of(0)]), row.sha256), /fixture digest/);
    checkEvidence(index, pair);
  });
});

const source = { journalId: identity(0).journalId, laneKey, entryKey };
const transfer = { kind: "transfer", hash } as const;
const issued = { kind: "issued", source, artifacts: [transfer] } satisfies Observation;
const sample = envelope(0, issued, "exposed");
const expected: Expected = { ...identity(0), revision: 1, prior: clear };
function observe(pair: Fixture, after: boolean, selection: typeof source): Observation {
  const saved = pair.pointer.reportedTxHash, approval = pair.witness.approval;
  if (approval !== "approved") return { kind: "unknown", why: approval === "unasked" ? "no-handoff" : "refused" };
  if (!after) return { kind: "unknown", why: saved ? "saved-pointer" : "handoff" };
  const entry = pair.journal.entries.find(e => e.key === selection.entryKey && e.status === "issued");
  if (!entry) return { kind: "unknown", why: "missing-source" };
  if (!saved && pair.operation.events.some(e => e.type === "pointer_rejected" && e.data.txHash === entry.hash))
    return { kind: "conflict", why: "rejected", source: selection, artifacts: [] };
  if (saved && saved !== entry.hash) return { kind: "conflict", why: "mismatch", source: selection, artifacts: [] };
  return { kind: pair.sourceEvent ? "recorded" : "issued", source: selection, artifacts: [{ kind: "transfer", hash: entry.hash }] };
}
async function replay(rows: typeof table.rows, bytes: Uint8Array, binding: Expected) {
  vi.resetModules();
  try {
    vi.doMock("../../../packages/contracts/src/recovery/v1/transitions.json", () => ({ default: { ...table, rows } }));
    const fresh = await import("../../../packages/contracts/src/recovery/v1/decode.js");
    assert.deepEqual(fresh.decode(bytes, binding), { ok: false, problem: "invalid_transition" });
  } finally {
    vi.doUnmock("../../../packages/contracts/src/recovery/v1/transitions.json");
    vi.resetModules();
  }
}
type Step = [Observation, Snapshot["state"], Exposure, string[]];
const stop: Step = [{ kind: "unknown", why: "no-handoff" }, "blocked", "none", none];
const refused: Step = [{ kind: "unknown", why: "refused" }, "blocked", "none", none];
const handoff: Step = [{ kind: "unknown", why: "handoff" }, "unresolved", "possible", ["readJournal"]];
const pointer: Step = [{ kind: "unknown", why: "saved-pointer" }, "unresolved", "possible", ["readSourceEvent"]];
const absent: Step = [{ kind: "unknown", why: "missing-source" }, "unresolved", "possible", none];
function found(index: number, kind: "issued" | "recorded" | "mismatch" | "rejected"): Step {
  const selected = { ...source, journalId: identity(index).journalId };
  return [kind === "issued" || kind === "recorded" ? { kind, source: selected, artifacts: [transfer] }
    : { kind: "conflict", why: kind, source: selected, artifacts: [] }, "unresolved", "exposed", kind === "issued" ? reads : none];
}
async function recover(index: number, before: Step, after: Step) {
  const { row, pair } = load(index);
  checkEvidence(index, pair);
  const { journalId, laneKey, entryKey, requestDigest, subject } = row.binding;
  const { id: operationId, accountId, jobId } = pair.operation;
  const trusted = deepFreeze({
    operationId, subject: { ...subject, accountId, jobId }, request: requestDigest, journalId, laneKey, entryKey,
  });
  let prior: Snapshot = clear;
  for (const [step, [event, state, exposure, permittedCalls]] of [before, after].entries()) {
    const { format, version, revision, plan } = step ? pair.after : pair.before;
    const observation = observe(pair, step === 1, { journalId, laneKey, entryKey });
    const nextExposure = observation.kind !== "unknown" ? "exposed"
      : observation.why === "refused" || observation.why === "no-handoff" ? "none" : "possible";
    const input = { format, version, operationId, subject, revision, requestDigest, journalId, plan, prior, event: { observation, nextExposure } };
    const binding = { ...trusted, revision, prior };
    const literal = step ? { state: before[1], exposure: before[2] } : clear;
    assert.deepEqual(binding, { ...identity(index), revision: step + 1, prior: literal });
    assert.deepEqual(input, envelope(index, event, exposure, literal, step + 1));
    const bytes = encode(input), result = decode(bytes, binding);
    assert.deepEqual(bytes, new Uint8Array(canonical(input)));
    assert.deepEqual(bytes, encode(envelope(index, event, exposure, literal, step + 1)));
    assert.deepEqual(result, { ok: true, value: { ...input, state, exposure, permittedCalls } });
    assert(result.ok);
    prior = { state: result.value.state, exposure: result.value.exposure };
    if (step) {
      const actual = { outcome: prior.state, permittedCalls: result.value.permittedCalls };
      assert.deepEqual(actual, row.expected);
      assert.deepEqual(actual, { outcome: state, permittedCalls });
      const remaining = table.rows.filter(r => r.from !== literal.state || r.observation !== event.kind ||
        r.why !== ("why" in event ? event.why : null) || r.proof);
      assert.equal(remaining.length, table.rows.length - 1);
      await replay(remaining, bytes, binding);
    }
  }
}
it("a stop before handoff stays blocked", () => recover(0, stop, stop));
it("refused approval stays blocked", () => recover(1, refused, refused));
it("a lost reply permits only reads of the issued transfer", () => recover(2, handoff, found(2, "issued")));
it("a pointer without a source or journal entry permits no calls", () => recover(3, pointer, absent));
it("a matching issued hash permits ordered reads without inventing a source", () => recover(4, pointer, found(4, "issued")));
it("a mismatched issued hash permits no calls", () => recover(5, pointer, found(5, "mismatch")));
it("a rejected hash cannot be attached again", () => recover(6, handoff, found(6, "rejected")));
it("delivery without a countersignature leaves payment unresolved", () => recover(7, pointer, found(7, "recorded")));

function refuse(problem: Problem, bytes: Uint8Array = canonical(sample), binding: Expected = expected) {
  assert.deepEqual(decode(bytes, binding), { ok: false, problem });
}
it("only a complete plain caller binding is accepted before reading bytes", () => {
  const { request, ...missing } = expected;
  const accessor = { ...expected, get request(): string { throw new Error("unexpected access"); } };
  for (const binding of [missing, accessor, { ...expected, extra: true }, { ...expected, request: () => request },
    { ...expected, prior: new class { state = "clear"; exposure = "none"; }() }, { ...expected, prior: { ...clear, state: "settled" } }])
    // @ts-expect-error Malformed caller bindings are rejected at runtime.
    refuse("invalid_expected", Buffer.of(255), binding);
});
it.each(["root", "subject", "prior"] as const)("rejects a proxy at the binding %s before reflection or parsing", (field) => {
  const traps = { get: vi.fn(Reflect.get), getPrototypeOf: vi.fn(Reflect.getPrototypeOf), ownKeys: vi.fn(Reflect.ownKeys) };
  const binding = field === "root"
    ? new Proxy<Expected>(expected, traps)
    : { ...expected, [field]: new Proxy(expected[field], traps) };
  for (const bytes of [canonical(sample), Buffer.of(255), Buffer.alloc(16_385)]) {
    refuse("invalid_expected", bytes, binding);
  }
  for (const trap of Object.values(traps)) assert.equal(trap.mock.calls.length, 0);
});

function proxy<T extends object>(value: T): T {
  return new Proxy(value, {});
}
function observed(observation: Observation) {
  return envelope(0, observation, "exposed");
}
it.each<[string, RecoveryInput]>([
  ["envelope", proxy(sample)],
  ["subject", { ...sample, subject: proxy(sample.subject) }],
  ["prior", { ...sample, prior: proxy(sample.prior) }],
  ["plan", { ...sample, plan: proxy(sample.plan) }],
  ["key", { ...sample, plan: { ...sample.plan, key: proxy(key) } }],
  ["resources", { ...sample, plan: { ...sample.plan, resources: proxy(sample.plan.resources) } }],
  ["event", { ...sample, event: proxy(sample.event) }],
  ["unknown", observed(proxy({ kind: "unknown", why: "no-handoff" }))],
  ["withheld", observed(proxy({ kind: "withheld", source, artifacts: [] }))],
  ["conflict", observed(proxy({ kind: "conflict", why: "mismatch", source, artifacts: [] }))],
  ["issued", observed(proxy(issued))],
  ["recorded", observed(proxy({ ...issued, kind: "recorded" }))],
  ["source", observed({ ...issued, source: proxy(source) })],
  ["artifacts", observed({ ...issued, artifacts: proxy(issued.artifacts) })],
  ["transfer", observed({ ...issued, artifacts: [proxy(transfer)] })],
  ["proof", observed({ ...issued, artifacts: [transfer, proxy({ kind: "proof", digest: hash })] })],
])("rejects a proxy in the recovery %s before encoding", (_, input) => {
  assert.throws(() => encode(input), TypeError);
});

it("invalid or incomplete bytes return only the first parsing problem", () => {
  // @ts-expect-error Non-byte input at the wire boundary.
  refuse("invalid_bytes", "text");
  refuse("too_large", Buffer.alloc(16385));
  refuse("malformed", Buffer.alloc(16384));
  for (const bytes of [Buffer.of(255), Buffer.from("{"), Buffer.concat([Buffer.of(239, 187, 191), canonical(sample)])])
    refuse("malformed", bytes);
});
it("closed records reject authority, unknown variants and invalid plans before checking spelling", () => {
  const { plan, ...missing } = sample;
  for (const field of ["grant", "signer", "privateKey", "permission", "signature", "verified"])
    refuse("invalid_shape", canonical({ ...sample, [field]: true }));
  for (const value of [[], missing, { ...sample, revision: 2 ** 53 }, { ...sample, operationId: "/" },
    { ...sample, plan: { ...plan, key: { ...key, extra: 1 } } }, { ...sample, plan: { ...plan, resources: [laneKey, laneKey] } },
    { ...sample, prior: { ...clear, state: "settled" } }, { ...sample, event: { ...sample.event, observation: { kind: "paid" } } },
    ...[[{ kind: "other" }], [transfer, { kind: "proof", digest: expected.request, verified: true }]].map(artifacts =>
      ({ ...sample, event: { ...sample.event, observation: { ...issued, artifacts } } }))]) {
    refuse("invalid_shape", Buffer.from(JSON.stringify(value) + " "));
    // @ts-expect-error Invalid values must not produce bytes.
    assert.throws(() => encode(value), TypeError);
  }
  refuse("unsupported_version", canonical({ ...sample, version: 2, extra: 1 }));
  refuse("unsupported_version", canonical({ ...sample, format: "other" }));
  refuse("invalid_shape", canonical({ ...missing, version: 2 }));
  for (const resources of [[], Array.from({ length: 9 }, (_, i) => String(i))])
    refuse("invalid_shape", canonical({ ...sample, plan: { ...plan, resources } }));
  for (const artifacts of [[], [{ kind: "proof", digest: expected.request }, transfer], [transfer, transfer]])
    refuse("invalid_shape", canonical({ ...sample, event: { ...sample.event, observation: { ...issued, artifacts } } }));
});
it("profile and opaque keys enforce their own printable bounds on both sides", () => {
  for (const bad of ["", "\n", "π", "x".repeat(257)]) {
    refuse("invalid_shape", canonical({ ...sample, plan: { ...sample.plan, resources: [bad] } }));
    for (const field of ["laneKey", "entryKey"]) {
      refuse("invalid_expected", undefined, { ...expected, [field]: bad });
      refuse("invalid_shape", canonical(envelope(0, { ...issued, source: { ...source, [field]: bad } }, "exposed")));
    }
    const subject = { ...sample.subject, profileId: bad.slice(0, 129) };
    refuse("invalid_expected", undefined, { ...expected, subject });
    refuse("invalid_shape", canonical({ ...sample, subject }));
  }
});
it("revision, request, wallet, identity and prior are checked in order", () => {
  const changed = { ...sample, requestDigest: other }, wallet = { ...sample, journalId: "other" };
  const wrong = { ...sample, operationId: "other" }, prior = { ...clear, exposure: "possible" };
  refuse("stale_revision", canonical({ ...changed, revision: 0 }));
  refuse("stale_revision", canonical({ ...sample, revision: 0 }));
  refuse("changed_request", canonical(changed));
  refuse("different_wallet", canonical(wallet));
  refuse("wrong_identity", canonical(wrong));
  refuse("changed_request", canonical({ ...wallet, requestDigest: other }));
  refuse("changed_request", canonical({ ...sample, plan: { ...sample.plan, exact: other } }));
  refuse("different_wallet", canonical({ ...wrong, journalId: "other" }));
  refuse("wrong_identity", canonical({ ...wrong, prior }));
  for (const [field, value] of Object.entries({ role: "seller", accountId: "a", jobId: "b", profileId: "c" }))
    refuse("wrong_identity", canonical({ ...sample, subject: { ...sample.subject, [field]: value } }));
  for (const field of Object.keys(source))
    refuse(field === "journalId" ? "different_wallet" : "wrong_identity", canonical(envelope(0,
      { ...issued, source: { ...source, [field]: "other" } }, "exposed")));
  refuse("wrong_identity", undefined, { ...expected, entryKey: null });
  assert(decode(encode({ ...sample, revision: 2 }), expected).ok);
  refuse("wrong_prior", canonical({ ...sample, prior }));
  refuse("wrong_prior", canonical({ ...sample, prior: { ...clear, state: "blocked" } }));
});
const alternate = identity(1);
it.each<[string, Partial<Expected>, Problem]>([
  ["operation ID", { operationId: alternate.operationId }, "wrong_identity"],
  ["role", { subject: { ...expected.subject, role: "seller" } }, "wrong_identity"],
  ["account ID", { subject: { ...expected.subject, accountId: alternate.subject.accountId } }, "wrong_identity"],
  ["job ID", { subject: { ...expected.subject, jobId: alternate.subject.jobId } }, "wrong_identity"],
  ["profile ID", { subject: { ...expected.subject, profileId: "other" } }, "wrong_identity"],
  ["revision floor", { revision: expected.revision + 1 }, "stale_revision"],
  ["request digest", { request: alternate.request }, "changed_request"],
  ["journal ID", { journalId: alternate.journalId }, "different_wallet"],
  ["lane key", { laneKey: 'devnet/native-wallet/["devnet","cc","bb"]' }, "wrong_identity"],
  ["entry key", { entryKey: "devnet/native-transfer/" + other }, "wrong_identity"],
  ["prior state", { prior: { ...clear, state: "blocked" } }, "wrong_prior"],
  ["prior exposure", { prior: { ...clear, exposure: "possible" } }, "wrong_prior"],
])("rejects unchanged bytes when the trusted %s changes", (_field, change, problem) => {
  const bytes = encode(sample);
  assert(decode(bytes, expected).ok);
  refuse(problem, bytes, { ...expected, ...change });
});
it("canonical bytes preserve array order and reject duplicate keys and alternate spellings", () => {
  const plan = { ...sample.plan, resources: ["second", laneKey] };
  const bytes = encode({ ...sample, plan });
  const { event, ...rest } = sample;
  assert.deepEqual(bytes, encode({ event, ...rest, plan: { resources: plan.resources, exact: plan.exact, key } }));
  assert(decode(bytes, expected).ok);
  assert.notDeepEqual(bytes, encode({ ...sample, plan: { ...plan, resources: [laneKey, "second"] } }));
  const text = canonical(sample).toString();
  for (const spelling of [text + " ", text.replace('"version":1', '"version":1.0'), text.replace("{", '{"version":1,')])
    refuse("noncanonical", Buffer.from(spelling));
});
it("repeated decoding freezes the plan and returns fresh read permissions", () => {
  const bytes = encode(sample), first = decode(bytes, expected);
  assert(first.ok);
  for (const part of [first.value.plan, first.value.plan.key, first.value.plan.resources]) assert(Object.isFrozen(part));
  first.value.permittedCalls.pop();
  assert.deepEqual(decode(bytes, expected), { ok: true, value: { ...sample, state: "unresolved", exposure: "exposed", permittedCalls: reads } });
});
it("the recovery contracts workspace is private and ships no files", () => {
  const manifest = JSON.parse(readFileSync(new URL("../../../packages/contracts/package.json", import.meta.url), "utf8"));
  assert.equal(manifest.private, true);
  assert.deepEqual(manifest.files, []);
});

it("the transition digest pins the reviewed file bytes", () => {
  assert.equal(TRANSITIONS_DIGEST, sha(readFileSync(new URL("../../../packages/contracts/src/recovery/v1/transitions.json", import.meta.url))));
});
it("ambiguous matches allow no transition", async () => {
  await replay([...table.rows, ...table.rows], encode(sample), expected);
});
it("blocked recovery only repeats a pre-handoff stop with no exposure", () => {
  const prior = { state: "blocked", exposure: "none" } as const;
  for (const nextExposure of ["none", "exposed"] as const)
    refuse("invalid_transition", encode(envelope(0, issued, nextExposure, prior)), { ...expected, prior });
  const exposed = { ...prior, exposure: "exposed" } as const;
  refuse("invalid_transition", encode(envelope(0, stop[0], "exposed", exposed)), { ...expected, prior: exposed });
});
it("every transition preserves exposure and permits only the listed reads even with retained proof", () => {
  const states = ["clear", "pending-proof", "unresolved"] as const;
  const levels = ["none", "possible", "exposed"] as const;
  const rows: unknown[] = [];
  function check(from: Snapshot["state"], observation: Observation, floor: Exposure, allowed = none, to = "unresolved") {
    const exposure = { none: floor, possible: floor === "exposed" ? floor : "possible", exposed: "exposed" };
    rows.push({ from, observation: observation.kind, why: "why" in observation ? observation.why : null,
      proof: "artifacts" in observation && observation.artifacts.length === 2, exposure, to, allowed });
    for (const level of levels) {
      if (from === "blocked" && level !== "none") continue;
      const prior = { state: from, exposure: level };
      const binding = { ...expected, prior, entryKey: observation.kind === "unknown" ? null : entryKey };
      for (const next of levels) {
        const input = envelope(0, observation, next, prior);
        const bytes = encode(input);
        const { event, ...rest } = input;
        assert.deepEqual(bytes, encode({ event, ...rest }));
        if (next !== exposure[level]) refuse("invalid_exposure", bytes, binding);
        else assert.deepEqual(decode(bytes, binding), { ok: true, value: { ...input, state: to, exposure: next, permittedCalls: allowed } });
      }
    }
  }
  for (const from of ["clear", "blocked"] as const)
    for (const step of [stop, refused]) check(from, step[0], "none", none, "blocked");
  check("clear", handoff[0], "possible", ["readJournal"]);
  check("clear", pointer[0], "possible", ["readSourceEvent"]);
  check("unresolved", absent[0], "possible");
  for (const from of states) check(from, { kind: "unknown", why: "missing-entry" }, "possible", ["readJournal"]);
  for (const from of states) check(from, { kind: "unknown", why: "missing-proof" }, "possible");
  for (const from of states) check(from, { kind: "withheld", source, artifacts: [] }, "none", none, "blocked");
  for (const from of states) for (const why of ["mismatch", "rejected", "contradiction"] as const)
    check(from, { kind: "conflict", why, source, artifacts: [] }, "exposed");
  for (const from of states) check(from, issued, "exposed", reads);
  for (const from of states) check(from, { ...issued, kind: "recorded" }, "exposed");
  for (const from of states) for (const kind of ["issued", "recorded"] as const)
    check(from, { kind, source, artifacts: [transfer, { kind: "proof", digest: expected.request }] }, "exposed");
  assert.deepEqual(table, { format: "dacs-recovery-transitions", version: 1, rows });
});
