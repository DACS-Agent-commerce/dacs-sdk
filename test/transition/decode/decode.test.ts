import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { it, vi } from "vitest";
import { deepFreeze } from "../../../src/internal/deepFreeze.js";
import { canonicalize } from "../../../src/canonical/jcs.js";
import { decode } from "../../contracts/src/recovery/v1/decode.js";
import { encode, TRANSITIONS_DIGEST } from "../../contracts/src/recovery/v1/encode.js";
import table from "../../contracts/src/recovery/v1/transitions.json" with { type: "json" };
import type { Expected, Exposure, Observation, Problem, RecoveryInput, Snapshot } from "../../contracts/src/recovery/v1/types.js";
import { releaseProblems, sourceProblems, trialFolders } from "../install/shipping.js";

const fixtures = fileURLToPath(new URL("../cases/v1/", import.meta.url));
const inventoryPin = "b75255060fef2cfcd2ebb250774138b83132a4283fc3044dadeff57c8d8f4e92";
const profileId = "dacs-chatgpt-plugin/sr2-wallet-agreement/v1";
const hash = "a".repeat(64), other = "b".repeat(64);
const laneKey = 'devnet/native-wallet/["devnet","cc","aa"]', entryKey = "devnet/native-transfer/" + hash;
const key = { phase: "payment", leg: "native", occurrence: 0 }, clear = { state: "clear", exposure: "none" } as const;
const reads = ["readOperation", "readSourceEvent", "readJournal"], none = ["none"];
const ids = ["no-send", "refusal", "lost-reply", "saved-pointer-without-source-event",
  "issued-match", "mismatch", "rejected-hash", "paid-delivery-missing-countersignature"];
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const canonical = (value: unknown) => Buffer.from(canonicalize(value));
/** Copies plain data, replacing every property the change names at any depth. Undefined removes the property. */
const altered = <T>(data: T, change: Record<string, unknown>): T =>
  JSON.parse(JSON.stringify(data), (name, value) => Object.hasOwn(change, name) ? change[name] : value);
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
function envelope(index: number, observation: Observation, nextExposure: Exposure, prior: Snapshot = clear, revision = 1): RecoveryInput {
  const { operationId, subject, request, journalId } = identity(index);
  return { format: "dacs-recovery", version: 1, operationId, subject, journalId, revision,
    requestDigest: request, plan: { key, exact: request, resources: [laneKey] }, prior, event: { observation, nextExposure } };
}
const inventory = readFileSync(resolve(fixtures, "inventory.json"));
type Entry = { id: string; export: string; sha256: string; provenance: string; disclosure: string;
  binding: Omit<ReturnType<typeof identity>, "request"> & { requestDigest: string };
  expected: { outcome: string; permittedCalls: string[] } };
type Fixture = Record<"before" | "after", Pick<RecoveryInput, "format" | "version" | "revision" | "plan">> & {
  operation: { id: string; accountId: string; jobId: string; events: { type: string; data: { txHash?: string; source?: string } }[] };
  pointer: { reportedTxHash: string | null; verifiedAt: string | null }; sourceEvent: object | null;
  journal: { entries: { key: string; hash: string; status: string }[] }; witness: { approval: string } };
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
  checkEvidence(index, row, pair);
  return { row, bytes, pair };
}

function checkEvidence(index: number, row: Entry, pair: Fixture) {
  const { operationId, subject, request: requestDigest, journalId } = identity(index);
  const binding = { operationId, subject, requestDigest, journalId, laneKey, entryKey, beforeRevision: 1, afterRevision: 2 };
  assert.deepEqual(row.binding, binding);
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
    const { bytes, row } = load(index);
    assert.throws(() => pinned(Buffer.concat([bytes, Buffer.of(0)]), row.sha256), /fixture digest/);
  });
});

const source = { journalId: identity(0).journalId, laneKey, entryKey };
const transfer = { kind: "transfer", hash } as const, proof = { kind: "proof", digest: identity(0).request } as const;
const issued = { kind: "issued", source, artifacts: [transfer] } satisfies Observation;
const sample = envelope(0, issued, "exposed"), expected: Expected = { ...identity(0), revision: 1, prior: clear };
function observe(pair: Fixture, after: boolean, source: typeof issued.source): Observation {
  const saved = pair.pointer.reportedTxHash, approval = pair.witness.approval;
  if (approval !== "approved") return { kind: "unknown", why: approval === "unasked" ? "no-handoff" : "refused" };
  if (!after) return { kind: "unknown", why: saved ? "saved-pointer" : "handoff" };
  const entry = pair.journal.entries.find(e => e.key === source.entryKey && e.status === "issued");
  if (!entry) return { kind: "unknown", why: "missing-source" };
  const rejected = pair.operation.events.some(e => e.type === "pointer_rejected" && e.data.txHash === entry.hash);
  if (!saved && rejected) return { kind: "conflict", why: "rejected", source, artifacts: [] };
  if (saved && saved !== entry.hash) return { kind: "conflict", why: "mismatch", source, artifacts: [] };
  return { kind: pair.sourceEvent ? "recorded" : "issued", source, artifacts: [{ kind: "transfer", hash: entry.hash }] };
}
async function replay(rows: typeof table.rows, bytes: Uint8Array, binding: Expected) {
  vi.resetModules();
  try {
    vi.doMock("../../contracts/src/recovery/v1/transitions.json", () => ({ default: { ...table, rows } }));
    const fresh = await import("../../contracts/src/recovery/v1/decode.js");
    assert.deepEqual(fresh.decode(bytes, binding), { ok: false, problem: "invalid_transition" });
  } finally {
    vi.doUnmock("../../contracts/src/recovery/v1/transitions.json");
    vi.resetModules();
  }
}
type Step = [Observation, Snapshot["state"], Exposure, string[]];
const stop: Step = [{ kind: "unknown", why: "no-handoff" }, "blocked", "none", none];
const refused: Step = [{ kind: "unknown", why: "refused" }, "blocked", "none", none];
const handoff: Step = [{ kind: "unknown", why: "handoff" }, "unresolved", "possible", ["readJournal"]];
const pointer: Step = [{ kind: "unknown", why: "saved-pointer" }, "unresolved", "possible", ["readSourceEvent"]];
const absent: Step = [{ kind: "unknown", why: "missing-source" }, "unresolved", "possible", none];
const matched: Step = [issued, "unresolved", "exposed", reads];
const recorded: Step = [{ ...issued, kind: "recorded" }, "unresolved", "exposed", none];
const conflict = (why: "mismatch" | "rejected" | "contradiction"): Step =>
  [{ kind: "conflict", why, source, artifacts: [] }, "unresolved", "exposed", none];
async function recover(index: number, before: Step, after: Step) {
  const { row, pair } = load(index);
  const { journalId, laneKey, entryKey, requestDigest } = row.binding;
  const { id: operationId, accountId, jobId } = pair.operation, subject = { ...row.binding.subject, accountId, jobId };
  let prior: Snapshot = clear;
  const steps = altered([before, after], { journalId: identity(index).journalId });
  for (const [step, [event, state, exposure, permittedCalls]] of steps.entries()) {
    const { format, version, revision, plan } = step ? pair.after : pair.before;
    const observation = observe(pair, step === 1, { journalId, laneKey, entryKey });
    const nextExposure = "source" in observation ? "exposed" : ["no-handoff", "refused"].includes(observation.why) ? "none" : "possible";
    const input: RecoveryInput = { format, version, operationId, subject, revision, requestDigest, journalId, plan, prior,
      event: { observation, nextExposure } };
    const binding = deepFreeze({ operationId, subject, request: requestDigest, journalId, laneKey, entryKey, revision, prior });
    const literal = step ? { state: before[1], exposure: before[2] } : clear;
    assert.deepEqual(binding, { ...identity(index), revision: step + 1, prior: literal });
    assert.deepEqual(input, envelope(index, event, exposure, literal, step + 1));
    const bytes = encode(input), result = decode(bytes, binding);
    assert.deepEqual(bytes, new Uint8Array(canonical(input)));
    assert.deepEqual(bytes, encode(envelope(index, event, exposure, literal, step + 1)));
    assert.deepEqual(result, { ok: true, value: { ...input, state, exposure, permittedCalls } });
    assert(result.ok);
    prior = { state: result.value.state, exposure: result.value.exposure };
    if (!step) continue;
    const actual = { outcome: prior.state, permittedCalls: result.value.permittedCalls };
    assert.deepEqual(actual, row.expected);
    assert.deepEqual(actual, { outcome: state, permittedCalls });
    const remaining = table.rows.filter(r => r.from !== literal.state || r.observation !== event.kind ||
      r.why !== ("why" in event ? event.why : null) || r.proof);
    assert.equal(remaining.length, table.rows.length - 1);
    await replay(remaining, bytes, binding);
  }
}
it("a stop before handoff stays blocked", () => recover(0, stop, stop));
it("refused approval stays blocked", () => recover(1, refused, refused));
it("a lost reply permits only reads of the issued transfer", () => recover(2, handoff, matched));
it("a pointer without a source or journal entry permits no calls", () => recover(3, pointer, absent));
it("a matching issued hash permits ordered reads without inventing a source", () => recover(4, pointer, matched));
it("a mismatched issued hash permits no calls", () => recover(5, pointer, conflict("mismatch")));
it("a rejected hash cannot be attached again", () => recover(6, handoff, conflict("rejected")));
it("delivery without a countersignature leaves payment unresolved", () => recover(7, pointer, recorded));

const refuse = (problem: Problem, bytes: Uint8Array = canonical(sample), binding: Expected = expected) =>
  assert.deepEqual(decode(bytes, binding), { ok: false, problem });
const refuseEach = (problem: Problem, changes: Record<string, unknown>[]) =>
  changes.forEach(change => refuse(problem, canonical(altered(sample, change))));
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
  const binding = field === "root" ? new Proxy<Expected>(expected, traps)
    : { ...expected, [field]: new Proxy(expected[field], traps) };
  for (const bytes of [canonical(sample), Buffer.of(255), Buffer.alloc(16_385)]) refuse("invalid_expected", bytes, binding);
  for (const trap of Object.values(traps)) assert.equal(trap.mock.calls.length, 0);
});
it.each<[string, Observation?]>([
  ["envelope"], ["subject"], ["prior"], ["plan"], ["key"], ["resources"], ["event"], ["unknown", stop[0]],
  ["withheld", { kind: "withheld", source, artifacts: [] }], ["conflict", conflict("mismatch")[0]], ["issued"],
  ["recorded", recorded[0]], ["source"], ["artifacts"], ["transfer"],
  ["proof", { ...issued, artifacts: [transfer, { kind: "proof", digest: hash }] }],
])("rejects a proxy in the recovery %s before encoding", (position, observation = issued) => {
  // A position is named by its property, or by its kind for an observation or artifact.
  const input: RecoveryInput = JSON.parse(JSON.stringify(envelope(0, observation, "exposed")), (name, value) =>
    [name || "envelope", value?.kind].includes(position) ? new Proxy(value, {}) : value);
  assert.throws(() => encode(input), TypeError);
});
it("invalid or incomplete bytes return only the first parsing problem", () => {
  // @ts-expect-error Non-byte input at the wire boundary.
  refuse("invalid_bytes", "text");
  refuse("too_large", Buffer.alloc(16385));
  for (const bytes of [Buffer.alloc(16384), Buffer.of(255), Buffer.from("{"), Buffer.from("\ufeff" + canonical(sample))])
    refuse("malformed", bytes);
});
it("closed records reject authority, unknown variants and invalid plans before checking spelling", () => {
  const invalid = [{ plan: undefined }, { revision: 2 ** 53 }, { operationId: "/" }, { key: { ...key, extra: 1 } },
    { resources: [laneKey, laneKey] }, { state: "settled" }, { observation: { kind: "paid" } },
    { artifacts: [{ kind: "other" }] }, { artifacts: [transfer, { ...proof, verified: true }] }];
  for (const value of [[], ...invalid.map(change => altered(sample, change))]) {
    refuse("invalid_shape", Buffer.from(JSON.stringify(value) + " "));
    // @ts-expect-error Invalid values must not produce bytes.
    assert.throws(() => encode(value), TypeError);
  }
  for (const field of ["grant", "signer", "privateKey", "permission", "signature", "verified"])
    refuse("invalid_shape", canonical({ ...sample, [field]: true }));
  for (const change of [{ version: 2, extra: 1 }, { format: "other" }])
    refuse("unsupported_version", canonical({ ...sample, ...change }));
  refuseEach("invalid_shape", [{ plan: undefined, version: 2 }, { resources: [] }, { resources: [..."012345678"] },
    { artifacts: [] }, { artifacts: [proof, transfer] }, { artifacts: [transfer, transfer] }]);
});
it("profile and opaque keys enforce their own printable bounds on both sides", () => {
  for (const bad of ["", "\n", "π", "x".repeat(257)]) {
    const changes = [{ laneKey: bad }, { entryKey: bad }, { profileId: bad.slice(0, 129) }];
    for (const change of changes) refuse("invalid_expected", undefined, altered(expected, change));
    refuseEach("invalid_shape", [{ resources: [bad] }, ...changes]);
  }
});
it("revision, request, wallet, identity and prior are checked in order", () => {
  // Restating the source keeps its journal ID, so only the envelope names another wallet.
  const wallet = { journalId: "other", source };
  refuseEach("stale_revision", [{ revision: 0, requestDigest: other }, { revision: 0 }]);
  refuseEach("changed_request", [{ requestDigest: other }, { ...wallet, requestDigest: other }, { exact: other }]);
  refuseEach("different_wallet", [wallet, { ...wallet, operationId: "other" }, { source: { ...source, journalId: "other" } }]);
  refuseEach("wrong_identity", [{ operationId: "other" }, { operationId: "other", exposure: "possible" }, { role: "seller" },
    { accountId: "a" }, { jobId: "b" }, { profileId: "c" }, { laneKey: "other" }, { entryKey: "other" }]);
  refuse("wrong_identity", undefined, { ...expected, entryKey: null });
  assert(decode(encode({ ...sample, revision: 2 }), expected).ok);
  refuseEach("wrong_prior", [{ exposure: "possible" }, { state: "blocked" }]);
});
it.each<[string, Problem, Record<string, unknown>]>([
  ["operation ID", "wrong_identity", { operationId: "1002" }], ["role", "wrong_identity", { role: "seller" }],
  ["account ID", "wrong_identity", { accountId: "2002" }], ["job ID", "wrong_identity", { jobId: "3002" }],
  ["profile ID", "wrong_identity", { profileId: "other" }], ["revision floor", "stale_revision", { revision: 2 }],
  ["request digest", "changed_request", { request: identity(1).request }],
  ["journal ID", "different_wallet", { journalId: identity(1).journalId }],
  ["lane key", "wrong_identity", { laneKey: 'devnet/native-wallet/["devnet","cc","bb"]' }],
  ["entry key", "wrong_identity", { entryKey: "devnet/native-transfer/" + other }],
  ["prior state", "wrong_prior", { state: "blocked" }], ["prior exposure", "wrong_prior", { exposure: "possible" }],
])("rejects unchanged bytes when the trusted %s changes", (_field, problem, change) => {
  const bytes = encode(sample);
  assert(decode(bytes, expected).ok);
  refuse(problem, bytes, altered(expected, change));
});
it("canonical bytes preserve array order and reject duplicate keys and alternate spellings", () => {
  const { event, ...rest } = sample, resources = ["second", laneKey];
  const bytes = encode(altered(sample, { resources }));
  assert.deepEqual(bytes, encode({ event, ...rest, plan: { resources, exact: rest.plan.exact, key } }));
  assert(decode(bytes, expected).ok);
  assert.notDeepEqual(bytes, encode(altered(sample, { resources: [laneKey, "second"] })));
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
it("trial files create no workspace and leave release inputs unchanged", () => {
  const root = fileURLToPath(new URL("../../../", import.meta.url)), at = (path: string) => resolve(root, path);
  const children = ["create-dacs-agent", "dacs-client", "dacs-node", "dacs-seller", "dev-workspace-links"];
  assert(lstatSync(at("packages")).isDirectory());
  assert.deepEqual(readdirSync(at("packages")).sort(), children);
  for (const child of children) assert(lstatSync(at(`packages/${child}`)).isDirectory(), child);
  const manifests = ["package.json", ...children.map(child => `packages/${child}/package.json`)];
  for (const path of [...manifests, "package-lock.json"]) assert(lstatSync(at(path)).isFile(), path);
  assert.deepEqual(JSON.parse(readFileSync(at("package.json"), "utf8")).workspaces, ["packages/*"]);
  assert.deepEqual([...releaseProblems(), ...sourceProblems()], []);
  const packaging = ["package.json", "package-lock.json", "npm-shrinkwrap.json"];
  assert(lstatSync(at("test")).isDirectory());
  const names = readdirSync(at("test"));
  for (const name of names) assert(!packaging.includes(name), name);
  const dirs = names.filter(name => trialFolders.includes(name)).map(name => at(`test/${name}`));
  for (const dir of dirs) assert(lstatSync(dir).isDirectory(), dir);
  // Adding each directory to the list walks the whole tree without following links.
  for (const dir of dirs) for (const entry of readdirSync(dir, { withFileTypes: true })) {
    assert(!packaging.includes(entry.name) && !entry.isSymbolicLink(), resolve(dir, entry.name));
    if (entry.isDirectory()) dirs.push(resolve(dir, entry.name));
  }
});
/** The text of a JSON file in the repository after a change to its top level. */
function rewritten(path: string, change: (data: Record<string, unknown>) => object) {
  const data = JSON.parse(readFileSync(new URL("../../../" + path, import.meta.url), "utf8"));
  return { [path]: JSON.stringify({ ...data, ...change(data) }) };
}
const client = "packages/dacs-client/package.json", seller = "packages/dacs-seller/package.json", pilot = "test/runtime/src/pilot/reconcile.ts";
const manifestChanges: [string, string, object, string][] = [
  ["a missing files list", "package.json", { files: undefined }, "without a files list npm packs the whole folder"],
  ["the test folder in files", "package.json", { files: ["dist", "test"] }, "files names test"],
  ["a trial folder in files", "package.json", { files: ["./test/adapters/"] }, "files names ./test/adapters/"],
  ["a detour in files", "package.json", { files: ["docs/../test/testkit"] }, "files names docs/../test/testkit"],
  ["a pattern in files", "package.json", { files: ["dist", "**/*.ts"] }, "files names **/*.ts"],
  ["a pattern below test in files", "package.json", { files: ["test/{scripts,runtime}"] }, "files names test/{scripts,runtime}"],
  ["a double negation in files", "package.json", { files: ["!!test"] }, "files names !!test"],
  ["another package's files", seller, { files: ["src/", "../../test/contracts"] }, "files names ../../test/contracts"],
  ["main", "package.json", { main: pilot }, "main names " + pilot],
  ["types", client, { types: "../../test/contracts/src/recovery/v1/types.ts" }, "types names ../../test/contracts/src/recovery/v1/types.ts"],
  ["bin", "package.json", { bin: { trial: "./" + pilot } }, "bin names ./" + pilot],
  ["exports", "package.json", { exports: { "./trial": { import: "./" + pilot } } }, "exports names ./" + pilot],
  ["an exports pattern", "package.json", { exports: { "./*": "./*" } }, "exports names ./*"],
  ["imports", client, { imports: { "#trial": "../../" + pilot } }, "imports names ../../" + pilot],
  ["a dependency", seller, { dependencies: { trial: "file:../../test/runtime" } }, "dependencies names file:../../test/runtime"],
  ["a script that loads a trial file", "package.json", { scripts: { prepack: "node ./test/transition/crash/worker.mjs" } },
    "scripts names ./test/transition/crash/worker.mjs"],
  ["a script that copies the test folder", client, { scripts: { prepack: "cp -r '../../test' src" } }, "scripts names ../../test"],
  ["any other entry", "package.json", { config: { extra: ["Test\\Runtime"] } }, "config names Test\\Runtime"],
  ["a sixth workspace", "package.json", { workspaces: ["packages/*", "test/contracts"] }, "workspaces names test/contracts"],
];
it.each(manifestChanges)("a release that reaches the trial through %s is refused", (_, path, change, problem) =>
  assert.deepEqual(releaseProblems(rewritten(path, () => change)), [`${path}: ${problem}`]));
it.each(["files", "main", "module", "browser", "types", "typings", "typesVersions", "bin", "man", "directories", "exports", "imports",
  "workspaces"])("the root's %s may not name the whole repository", field =>
  assert.deepEqual(releaseProblems(rewritten("package.json", () => ({ [field]: ["./"] }))), [`package.json: ${field} names ./`]));
it.each(["scripts", "dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "overrides"])(
  "the root's %s may not name all of test", field =>
    assert.deepEqual(releaseProblems(rewritten("package.json", () => ({ [field]: { trial: "link:test" } }))), [`package.json: ${field} names link:test`]));
it("a manifest or lockfile of another shape is refused", () => {
  assert.deepEqual(releaseProblems({ "package.json": "[]" }), ["package.json: not an object"]);
  assert.deepEqual(releaseProblems({ "package-lock.json": "{}" }), ["package-lock.json: no package list"]);
  assert.deepEqual(releaseProblems({ "package-lock.json": `{"packages":{"pad":null}}` }), ["package-lock.json: invalid entry pad"]);
});
type Locked = Record<string, { version?: string; resolved?: string; link?: boolean; dependencies?: Record<string, string> }>;
const lockChanges: [string, Locked, string][] = [
  ["a workspace", { "test/contracts": { version: "0.0.0" } }, "the listed folders are not the root and its five workspaces"],
  ["an install folder below test", { "test/contracts/node_modules/pad": { version: "1.0.0" } },
    "the listed folders are not the root and its five workspaces"],
  ["a link", { "node_modules/trial": { resolved: "test/runtime", link: true } }, "the links are not the root and its five workspaces"],
  ["an archive", { "node_modules/trial": { resolved: "file:test/trial.tgz" } }, "node_modules/trial points into test"],
  ["a workspace's dependency", { "packages/dacs-client": { dependencies: { trial: "file:../../test/runtime" } } }, "packages/dacs-client points into test"],
];
it.each(lockChanges)("a lockfile that reaches the trial through %s is refused", (_, entries, problem) => {
  const lock = rewritten("package-lock.json", data => ({ packages: { ...Object(data.packages), ...entries } }));
  assert.deepEqual(releaseProblems(lock), ["package-lock.json: " + problem]);
});
it("a published build that compiles more than its own source is refused", () => {
  for (const path of ["tsconfig.build.json", "packages/create-dacs-agent/tsconfig.build.json", "packages/dacs-node/tsconfig.build.json"])
    for (const change of [{ include: undefined }, { include: ["src", "../../test"] }, { files: ["../../" + pilot] }])
      assert.deepEqual(releaseProblems(rewritten(path, () => change)), [path + ": compiles more than the package's own source"]);
});
it("product code that names a path into the trial is refused", () => {
  const sources = { "src/a.ts": `import { reconcile } from "../test/runtime/src/pilot/reconcile.js";`,
    "packages/dacs-client/src/b.mjs": "await import('../../../test/./contracts/src/recovery/v1/decode.js');",
    "packages/dacs-client/scripts/c.mjs": `require("..\\\\..\\\\..\\\\test\\\\testkit\\\\recovery");`,
    "packages/dacs-seller/templates/d.json": `{ "run": "node ../../TEST/transition/crash/worker.mjs" }`,
    "packages/dacs-seller/src/e.mjs": `readFileSync(join(root, "test", "adapters", "store"));`,
    "packages/create-dacs-agent/src/g.ts": `const pilot = "../../../test" + "/runtime/src/pilot";`,
    "packages/dacs-seller/src/h.mjs": `await import("../../../test/" + "runtime/src/pilot/reconcile.js");`,
    "packages/dacs-client/src/i.mjs": `join(root, "test", "./runtime");`,
    "src/j.ts": `const pilot = "../test" + "/" + "runtime";`,
    "scripts/k.mjs": `await import("../test/transition/crash/worker.mjs");` };
  assert.deepEqual(sourceProblems(sources), Object.keys(sources).map(path => path + ": names a path into the trial"));
  const harmless = `// See test/contracts.test.ts and test/scripts.\nimport "./runtime/adapters.js";\nfetch("https://example.org/latest/runtime");`;
  assert.deepEqual(sourceProblems({ "src/f.ts": harmless, "packages/dacs-node/README.md": "The contract tests live in test/contracts/." }), []);
});
it("a build or release script that names all of test is refused", () => {
  const copies = { "packages/dacs-node/scripts/copy.mjs": `cpSync(new URL("../../../test", import.meta.url), new URL("../dist", import.meta.url));`,
    "packages/dacs-client/scripts/glob.mjs": `globSync("../../test/*/src/**/*.ts");`, "scripts/copy.mjs": `cpSync("./test/", "dist/test");`,
    "scripts/deep/up.mjs": `new URL('../../test', import.meta.url);`,
    "scripts/join.mjs": `await cp(join(repoRoot, "test"), join(repoRoot, "dist", "test"), { recursive: true });`,
    "scripts/bare.mjs": `cpSync("test", "dist/test", { recursive: true });`,
    "packages/dacs-node/scripts/up.mjs": `cpSync(resolve(here, "..", "..", "..", "test"), out);`,
    "scripts/template.mjs": "cpSync(`${root}/test`, out);", "scripts/shell.mjs": `execSync("cp -r test dist/test");`,
    "scripts/spawn.mjs": `spawnSync("cp", ["-r", "test", "dist/"]);`, "scripts/pack.sh": "cp -r test dist/",
    "packages/dacs-node/build/copy.mjs": `cpSync("../../test", "dist/test");` };
  assert.deepEqual(sourceProblems(copies), Object.keys(copies).map(path => path + ": names all of test"));
  assert.deepEqual(sourceProblems({ "packages/dacs-client/scripts/own.mjs": `new URL("../test", import.meta.url); spawn("npm", ["test"]);`,
    "packages/dacs-client/scripts/own-copy.mjs": `cpSync("test", out); cpSync(join(here, "test"), out);`,
    "scripts/host.mjs": `await cp(join(repoRoot, HOST, "test"), join(host, "test"), { recursive: true });`,
    "packages/dacs-client/src/k.mjs": `const link = "../../../test";`, "scripts/policy.json": `{ "forbidden": ["test/**/*"] }` }), []);
});
it("the check of the packed archives refuses a copy of the trial in every package, however it was made", async () => {
  const at = (path: string) => new URL("../../../" + path, import.meta.url);
  const { pathPattern } = await import(at("scripts/release-policy-rules.mjs").href) as { pathPattern: (glob: string) => RegExp };
  const policy = JSON.parse(readFileSync(at("scripts/release-policy.json"), "utf8")) as { packages: { name: string; allow: string[] }[] };
  assert.equal(policy.packages.length, 5);
  for (const folder of trialFolders.filter(name => existsSync(at("test/" + name)))) {
    const code = readdirSync(at("test/" + folder), { recursive: true }).map(String).filter(path => path.endsWith(".ts"));
    assert(code.length > 0, folder);
    for (const { name, allow } of policy.packages) for (const target of ["test", "dist/test", "src/test"]) for (const path of code) {
      const packed = `${target}/${folder}/${path.replaceAll("\\", "/")}`;
      assert(!allow.some(glob => pathPattern(glob).test(packed)), `${name} would ship ${packed}`);
    }
  }
});
it("the search on disk reads every source file, refuses links and skips installed packages", () => {
  const base = mkdtempSync(resolve(tmpdir(), "trial-sources-")), at = (path: string) => resolve(base, path);
  try {
    for (const path of ["src", "packages/x/src", "packages/x/node_modules/y", "scripts"]) mkdirSync(at(path), { recursive: true });
    const loads = `import "../../../test/runtime/src/pilot/reconcile.js";`;
    for (const path of ["src/ok.ts", "scripts/ok.mjs"]) writeFileSync(at(path), "export {};");
    for (const path of ["packages/x/src/a.mjs", "packages/x/node_modules/y/a.mjs"]) writeFileSync(at(path), loads);
    symlinkSync("../test", at("scripts/link"));
    assert.deepEqual(sourceProblems({}, base).sort(), ["packages/x/src/a.mjs: names a path into the trial", "scripts/link: is a link"]);
  } finally { rmSync(base, { recursive: true }); }
});
it("ordinary version bumps, exclusions and a new outside dependency are accepted", () => {
  const bumped = { version: "9.9.9", files: ["dist", "!**/*.map"], devDependencies: { typescript: "^9", "@types/node": "*" },
    dependencies: { "left-pad": "npm:pad@9.9.9" },
    scripts: { check: "npm test --workspace create-dacs-agent && npm run test && vitest run test/scripts/a.test.ts" } };
  const changed = ["package.json", client, seller].map(path => rewritten(path, () => bumped));
  const lock = rewritten("package-lock.json", data => ({ version: "9.9.9", packages: { ...Object(data.packages),
    "node_modules/left-pad": { version: "9.9.9", resolved: "https://registry.npmjs.org/left-pad/-/left-pad-9.9.9.tgz" } } }));
  assert.deepEqual(releaseProblems(Object.assign({}, ...changed, lock)), []);
  assert.deepEqual(releaseProblems(rewritten("package.json", () => ({ directories: { test: "test" },
    scripts: { test: "vitest run test", "test:trial": "vitest run test/transition test/runtime" } }))), []);
  assert.deepEqual(releaseProblems(rewritten("package.json", () => ({ scripts: { "test:copy": "vitest run && cp -r test dist" } }))),
    ["package.json: scripts names test"]);
  const own = rewritten("package-lock.json", data => {
    const packages = Object(data.packages), kit = { ...packages["packages/dacs-client"], devDependencies: { kit: "file:test/kit" } };
    return { packages: { ...packages, "packages/dacs-client": kit } };
  });
  assert.deepEqual(releaseProblems(own), []);
});
it("the transition digest pins the reviewed file bytes", () =>
  assert.equal(TRANSITIONS_DIGEST, sha(readFileSync(new URL("../../contracts/src/recovery/v1/transitions.json", import.meta.url)))));
it("ambiguous matches allow no transition", () => replay([...table.rows, ...table.rows], encode(sample), expected));
it("blocked recovery only repeats a pre-handoff stop with no exposure", () => {
  const prior = { state: "blocked", exposure: "none" } as const;
  for (const nextExposure of ["none", "exposed"] as const)
    refuse("invalid_transition", encode(envelope(0, issued, nextExposure, prior)), { ...expected, prior });
  const exposed = { ...prior, exposure: "exposed" } as const;
  refuse("invalid_transition", encode(envelope(0, stop[0], "exposed", exposed)), { ...expected, prior: exposed });
});
it("every transition preserves exposure and permits only the listed reads even with retained proof", () => {
  const states = ["clear", "pending-proof", "unresolved"] as const, levels = ["none", "possible", "exposed"] as const;
  const rows: unknown[] = [];
  function check(from: Snapshot["state"], [observation, to, floor, allowed]: Step) {
    const exposure = { none: floor, possible: floor === "exposed" ? floor : "possible", exposed: "exposed" };
    rows.push({ from, observation: observation.kind, why: "why" in observation ? observation.why : null,
      proof: "artifacts" in observation && observation.artifacts.length === 2, exposure, to, allowed });
    for (const level of levels) for (const next of levels) {
      if (from === "blocked" && level !== "none") continue;
      const binding = { ...expected, prior: { state: from, exposure: level }, entryKey: "source" in observation ? entryKey : null };
      const { event, ...rest } = envelope(0, observation, next, binding.prior), bytes = encode({ ...rest, event });
      assert.deepEqual(bytes, encode({ event, ...rest }));
      if (next !== exposure[level]) refuse("invalid_exposure", bytes, binding);
      else assert.deepEqual(decode(bytes, binding), { ok: true, value: { ...rest, event, state: to, exposure: next, permittedCalls: allowed } });
    }
  }
  for (const from of ["clear", "blocked"] as const) for (const step of [stop, refused]) check(from, step);
  for (const step of [handoff, pointer]) check("clear", step);
  check("unresolved", absent);
  for (const from of states) check(from, [{ kind: "unknown", why: "missing-entry" }, "unresolved", "possible", ["readJournal"]]);
  for (const from of states) check(from, [{ kind: "unknown", why: "missing-proof" }, "unresolved", "possible", none]);
  for (const from of states) check(from, [{ kind: "withheld", source, artifacts: [] }, "blocked", "none", none]);
  for (const from of states) for (const why of ["mismatch", "rejected", "contradiction"] as const) check(from, conflict(why));
  for (const step of [matched, recorded]) for (const from of states) check(from, step);
  for (const from of states) for (const kind of ["issued", "recorded"] as const)
    check(from, [{ kind, source, artifacts: [transfer, proof] }, "unresolved", "exposed", none]);
  assert.deepEqual(table, { format: "dacs-recovery-transitions", version: 1, rows });
});
