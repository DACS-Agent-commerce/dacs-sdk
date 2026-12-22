import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { it } from "vitest";

const sdk = "20d88ce8d20d74b1ea052f7c82c313b6ebee81c5";
const profile = "dacs-chatgpt-plugin/sr2-wallet-agreement/v1";
const mode = "dacs-sr2-wallet-agreement";
const issued = "a".repeat(64), other = "b".repeat(64);
const verified = "2026-01-01T00:00:00.000Z";
const laneKey = 'devnet/native-wallet/["devnet","cc","aa"]';
const entryKey = "devnet/native-transfer/" + issued;
const pins = { network: "devnet", chainIdentity: "cc", pinVersion: 1 };
const coordinates = { from: "aa", nonceFence: 6, expectedNonce: 7, target: "bb", amountOs: "1000", payload: "dd" };
const content = { type: "native", from: "aa", nonce: 7, to: "bb", amount: "1000" };
const transfer = { hash: issued, nonce: 7, networkBinding: pins, signedTransaction: { hash: issued, content } };
const skip = { coordinates: null, intents: [], lane: null, claim: "unread", dispatch: "unread" };
const empty = { coordinates, intents: [], lane: null, claim: null, dispatch: [] };
const found = { coordinates, intents: [{ key: entryKey, ...transfer }], lane: { key: laneKey, ...transfer },
  claim: "unread", dispatch: "unread" };

type Event = { seq: number; type: string; data: { txHash?: string; source?: string } & Record<string, unknown> };
function append(prefix: Event[], type: string, data: Event["data"]): Event[] {
  return [...prefix, { seq: prefix.length + 1, type, data }];
}
const created = append([], "created", { status: "agreement_pending" });
const waiting = append(created, "protocol_commitment", { stage: "seller-committed", outcome: "verified" });
const approved = append(waiting, "approved", {});
const handoff = append(approved, "payment_handoff", { nonceFence: 6, expectedNonce: 7 });
const reported = append(handoff, "broadcast_reported", { txHash: issued, source: "retained-native-journal" });
const reason = "transaction nonce is not the pre-saved expected nonce";
const rejected = append(reported, "pointer_rejected", { txHash: issued, reason });
const uncertain = append(rejected, "payment_uncertain", { reason });
const settled = append(reported, "settled_verified", { txHash: issued, blockNumber: 11 });
const delivered = append(settled, "protocol_delivery", { stage: "delivered", outcome: "verified" });

const blocked = { outcome: "blocked", permittedCalls: ["none"] };
const stopped = { outcome: "unresolved", permittedCalls: ["none"] };
const reads = ["readOperation", "readSourceEvent", "readJournal"];
const pending = { outcome: "unresolved", permittedCalls: reads };
const rows = [
  { id: "no-send", title: "a purchase stopped before handoff stays blocked",
    digest: "e2809a2cee51c5b3d8cafaf4bc8930a00f6b4ff9a5cc83c470ca50f126e78521",
    status: "agreement_pending", events: created, approval: "unasked", pointer: null, wallet: skip,
    branch: "skip", expected: blocked },
  { id: "refusal", title: "refused approval leaves the purchase blocked",
    digest: "7d63c5dc00fc1775707c7f37f558c97f183a5d363f179db9ff7d39c6a2a72572",
    status: "awaiting_approval", events: waiting, approval: "bad_signature", pointer: null, wallet: skip,
    branch: "skip", expected: blocked },
  { id: "lost-reply", title: "a lost reply permits only reads of the issued transfer",
    digest: "e38078c4669401f57d7d52a30a1d267a4cfc7c7382e4ce8c65ee2d92b004981b",
    status: "payment_handoff", events: handoff, approval: "approved", pointer: null, wallet: found,
    branch: "attach and verify", expected: pending },
  { id: "saved-pointer-without-source-event", title: "a saved pointer with an empty journal permits no calls",
    digest: "70f35d04491b13cdd0c0d26c4cc79e61cc5710c6980d7bcfcabda90cf4f88b1f",
    status: "payment_handoff", events: handoff, approval: "approved", pointer: issued, wallet: empty,
    branch: "uncertain", expected: stopped },
  { id: "issued-match", title: "a matching issued transfer permits only reads pending verification",
    digest: "c991597dc4e0542c6af0662c4af7e02bde993bd7701c3b1c767077aadd48ad42",
    status: "payment_handoff", events: handoff, approval: "approved", pointer: issued, wallet: found,
    branch: "move and verify", expected: pending },
  { id: "mismatch", title: "a mismatched pointer permits no calls",
    digest: "7653b0c63d964c168e07e3337699d00dc067c0a03423e7c6930c935c39a01a32",
    status: "payment_handoff", events: handoff, approval: "approved", pointer: other, wallet: found,
    branch: "uncertain", expected: stopped },
  { id: "rejected-hash", title: "a rejected transfer cannot be attached again",
    digest: "b4fa5de6c6f4dc794b41fed94d68a16ce9548d547e2b74d918b3b269c18467be",
    status: "payment_uncertain", events: uncertain, approval: "approved", pointer: null, wallet: found,
    branch: "reject", expected: stopped },
  { id: "paid-delivery-missing-countersignature", title: "delivery without a countersignature leaves payment unresolved",
    digest: "383bdeced03deec3252877a5dac8808e32f2e5db3801f5ba967fc3d5cb09c29f",
    status: "settled_verified", events: delivered, approval: "approved", pointer: issued, wallet: found,
    branch: "skip", expected: stopped },
].map((row, index) => ({ ...row, listingId: "0" + (index + 1) }));
type Row = typeof rows[number];
const ids = rows.map(row => row.id);
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const bytes = (value: unknown) => Buffer.from(JSON.stringify(value));
function canonical(value: unknown) {
  return Buffer.from(JSON.stringify(value, (_, member: unknown) =>
    member && typeof member === "object" && !Array.isArray(member)
      ? Object.fromEntries(Object.entries(member).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : member));
}

function binding({ listingId, digest }: Row) {
  const subject = { role: "buyer", accountId: "20" + listingId, jobId: "30" + listingId, profileId: profile };
  return { operationId: "10" + listingId, subject, requestDigest: digest, journalId: listingId.repeat(16),
    laneKey, entryKey, beforeRevision: 1, afterRevision: 2 };
}
function source(events: Event[], hash: string | null) {
  const sources = ["portal", "portal-wallet-error", "verify_deal", "source-readback", "retained-native-journal"];
  return events.find(event => hash && ["broadcast_reported", "reported_hash_replaced"].includes(event.type)
    && event.data.txHash === hash && sources.includes(event.data.source ?? "")) ?? null;
}
function evidence(row: Row) {
  const { operationId, subject, requestDigest, journalId } = binding(row);
  const { status, events, approval, wallet } = row;
  const state = events === delivered ? { protocol: { stage: "delivered", delivery: { status: "delivered" } } } : {};
  const operation = { id: operationId, accountId: subject.accountId, kind: "purchase", requestHash: requestDigest,
    status, jobId: subject.jobId, termsHash: "c".repeat(64), events, state };
  const pointer = { reportedTxHash: row.pointer, verifiedAt: events === delivered ? verified : null };
  const sourceEvent = events === delivered ? reported.at(-1) ?? null : null;
  const journal = { journalId, laneKey, entries: wallet === found ? [{ key: entryKey, hash: issued, status: "issued" }] : [] };
  const retained = wallet === found ? { laneKey, hash: issued } : null;
  const witness = { approval, pins, ...wallet };
  const plan = { key: { phase: "payment", leg: "native", occurrence: 0 }, exact: requestDigest, resources: [laneKey] };
  const snapshot = { format: "dacs-recovery", version: 1, operationId, subject, requestDigest, journalId, plan,
    selector: { journalId, laneKey, entryKey }, operation, pointer, sourceEvent, approval, coordinates: wallet.coordinates,
    rejectedHashes: events === uncertain ? [issued] : [] };
  const before = { ...snapshot, revision: 1, prior: null, readback: null };
  const after = { ...snapshot, revision: 2, prior: before, readback: { journal, retained, witness } };
  return { operation, pointer, journal, sourceEvent, retained, witness, before, after };
}
type Pair = ReturnType<typeof evidence>;

// Trace the decision only. No branch performs the action it names.
function branch({ operation: { status, events }, pointer, witness }: Pair,
  current = { ...pointer, status }) {
  if (!["payment_handoff", "payment_uncertain", "broadcast_reported"].includes(status)
    || !witness.coordinates || pointer.verifiedAt) return "skip";
  const saved = pointer.reportedTxHash;
  if (source(events, saved)) return "verify from source";
  const hash = witness.intents[0]?.hash;
  assert.deepStrictEqual(witness, { approval: "approved", pins, ...(hash ? found : empty) }, "wallet evidence");
  if (saved) {
    if (hash !== saved) return "uncertain";
    return current.reportedTxHash === saved && !current.verifiedAt
      && ["payment_handoff", "payment_uncertain"].includes(current.status) ? "move and verify" : "verify current";
  }
  if (!hash) return "no transaction reported";
  if (events.some(event => event.type === "pointer_rejected" && event.data.txHash === hash)) return "reject";
  return current.reportedTxHash ? "verify current" : "attach and verify";
}

const inventoryPin = "b75255060fef2cfcd2ebb250774138b83132a4283fc3044dadeff57c8d8f4e92";
const read = (name: string) => readFileSync(new URL(name, import.meta.url));
function checkSecrets(value: unknown) {
  assert.doesNotMatch(JSON.stringify(value),
    /"(?:key|mnemonic|password|token|secret|handoff|keystore)"\s*:\s*"(?:0x)?[a-f0-9]{64}"|-----BEGIN |[a-z][\w+.-]*:\/\/[^/\s"]+@/i);
}
function metadata(row: Row, sha256: string) {
  return { id: row.id, title: row.title, provenance: "synthetic", disclosure: "redacted",
    sourceNote: "Synthetic purchase history and redacted wallet projection",
    export: "redacted/" + row.id + ".json", sha256, binding: binding(row), expected: row.expected };
}
type Manifest = { pins: { sdk: string; profile: string }; cases: ReturnType<typeof metadata>[] };
function capture(id: string, inventory = read("inventory.json"), pin = inventoryPin,
  replacement?: Buffer) {
  assert.equal(sha(inventory), pin, "inventory digest");
  const manifest: Manifest = JSON.parse(inventory.toString());
  checkSecrets(manifest);
  const index = ids.indexOf(id);
  const row = rows[index], entry = manifest.cases[index];
  assert.ok(row && entry);
  assert.deepStrictEqual({ ...manifest, cases: manifest.cases.map(item => item.id) }, {
    format: "dacs-transition-cases", version: 1, pins: { sdk, profile }, cases: ids,
    coverage: { authentic: [], missing: ids },
  }, "inventory coverage and pins");
  assert.deepStrictEqual(entry, { ...metadata(row, entry.sha256), expected: entry.expected }, "case binding");
  const member = replacement ?? read(entry.export);
  assert.equal(sha(member), entry.sha256, "member digest");
  const pair: Pair = JSON.parse(member.toString());
  checkSecrets(pair);
  const expected = evidence(row);
  assert.deepStrictEqual(pair.witness, expected.witness, "wallet evidence");
  assert.deepStrictEqual(pair, expected, "paired evidence");
  assert.deepStrictEqual(canonical(pair.after.prior), canonical(pair.before));
  assert.deepStrictEqual(pair.sourceEvent, source(pair.operation.events, pair.pointer.reportedTxHash));
  assert.equal(branch(pair), row.branch);
  const calls = entry.expected.permittedCalls;
  assert.ok(calls.length && calls.every(call => [...reads, "requestProof", "none"].includes(call)), "read only");
  if (calls.includes("none")) assert.deepStrictEqual(calls, ["none"]);
  assert.deepStrictEqual(entry.expected, row.expected, "decision");
  return { manifest, entry, pair };
}

type Capture = ReturnType<typeof capture>;
function refuse(id: string, edit: (copy: Capture) => void, error: RegExp) {
  const copy = capture(id);
  edit(copy);
  const member = bytes(copy.pair);
  copy.entry.sha256 = sha(member);
  const inventory = bytes(copy.manifest);
  assert.throws(() => capture(id, inventory, sha(inventory), member), error);
}

it("checks the original inventory and export bytes before parsing", () => {
  const inventory = read("inventory.json");
  assert.throws(() => capture("no-send", Buffer.concat([inventory, Buffer.from("\n")])), /inventory digest/);
  const { manifest, entry } = capture("no-send");
  const truncated = Buffer.from("{");
  entry.sha256 = sha(truncated);
  const updated = bytes(manifest);
  assert.throws(() => capture("no-send", updated, sha(updated), truncated), SyntaxError);
  for (const id of ids) {
    capture(id);
    const changed = Buffer.concat([read("redacted/" + id + ".json"), Buffer.from("\n")]);
    assert.throws(() => capture(id, inventory, inventoryPin, changed), /member digest/);
  }
});
it("excludes secret material and credentialed URLs from the captures", () => {
  for (const id of ids) capture(id);
  for (const field of ["key", "mnemonic", "password", "token", "secret", "handoff", "keystore"])
    assert.throws(() => checkSecrets({ [field]: issued }));
  assert.throws(() => checkSecrets("-----BEGIN " + "PUBLIC KEY-----"));
  assert.throws(() => checkSecrets("https://" + "example:example@example.invalid"));
});
it("rejects a send in the list of permitted reads", () => {
  refuse("issued-match", ({ entry }) => entry.expected.permittedCalls.push("send"), /read only/);
});
it("lists each synthetic case once and marks all authentic coverage missing", () => {
  for (const id of ids) capture(id);
  refuse("no-send", ({ manifest, entry }) => manifest.cases.push(entry), /inventory coverage/);
  refuse("no-send", ({ entry }) => { entry.export = "../outside.json"; }, /case binding/);
});
it("rejects extra and missing export members", () => {
  for (const id of ids) {
    refuse(id, ({ pair }) => Object.assign(pair, { extra: null }), /paired evidence/);
    refuse(id, ({ pair }) => Reflect.deleteProperty(pair, "retained"), /paired evidence/);
  }
});
for (const { id, title } of rows) it(title, () => { capture(id); });

function checkRequest(source: string, driver: string, purchase: string) {
  assert.ok(source.includes(`export const OFFLINE_AGREEMENT_MODE = '${mode}';`));
  assert.ok(source.includes(`export const OFFLINE_AGREEMENT_PROFILE = '${profile}';`));
  assert.ok(driver.includes(`await service.prepare({ accountId, listingId, version, seller, idempotencyKey,
    walletAddress: address, protocol: OFFLINE_AGREEMENT_MODE });`));
  assert.ok(purchase.includes("async function prepare({ accountId, listingId, version, seller, idempotencyKey, walletAddress, protocol: mode })"));
  assert.ok(purchase.includes("const request = { listingId, version, seller, wallet, ...(mode ? { protocol: mode } : {}) };"));
}
it("hashes the public purchase mode and keeps the profile on the buyer subject", () => {
  const client = (name: string) => read("../../../../packages/dacs-client/src/" + name + ".mjs").toString();
  const source = client("dacs/protocol-purchases"), driver = client("drive-completed-public-purchase");
  const purchase = client("purchases");
  checkRequest(source, driver, purchase);
  assert.throws(() => checkRequest(source.replace(mode, profile), driver, purchase));
  assert.throws(() => checkRequest(source.replace(profile, mode), driver, purchase));
  assert.throws(() => checkRequest(source, driver.replace("protocol: OFFLINE_AGREEMENT_MODE", "protocol: OFFLINE_AGREEMENT_PROFILE"), purchase));
  assert.throws(() => checkRequest(source, driver, purchase.replace("{ protocol: mode }", "{ protocol: profile }")));
  for (const { id, listingId, digest } of rows) {
    const hash = (protocol: string) => sha(canonical({ listingId, version: 1, seller: "bb", wallet: "aa", protocol }));
    assert.equal(hash(mode), digest);
    refuse(id, ({ entry, pair }) => {
      const wrong = hash(profile);
      entry.binding.requestDigest = pair.operation.requestHash = wrong;
      for (const copy of [pair.before, pair.after, pair.after.prior])
        copy.requestDigest = copy.operation.requestHash = copy.plan.exact = wrong;
    }, /case binding/);
    refuse(id, ({ manifest }) => { manifest.pins.profile = mode; }, /inventory coverage/);
    refuse(id, ({ entry, pair }) => {
      entry.binding.subject.profileId = mode;
      for (const copy of [pair.before, pair.after, pair.after.prior]) copy.subject.profileId = mode;
    }, /case binding/);
  }
});
it("rejects changes to outcomes and ordered read permissions", () => {
  refuse("lost-reply", ({ entry }) => { entry.expected.outcome = "settled"; }, /decision/);
  refuse("no-send", ({ entry }) => { entry.expected.outcome = "unresolved"; }, /decision/);
  refuse("issued-match", ({ entry }) => entry.expected.permittedCalls.pop(), /decision/);
  refuse("mismatch", ({ entry }) => { entry.expected.permittedCalls = ["readOperation"]; }, /decision/);
  refuse("issued-match", ({ entry }) => entry.expected.permittedCalls.reverse(), /decision/);
  refuse("issued-match", ({ entry }) => entry.expected.permittedCalls.push("requestProof"), /decision/);
});
it("rejects changed claim, dispatch, intent and lane evidence despite an unchanged summary", () => {
  const alter = (id: string, edit: (witness: Pair["witness"]) => void) => refuse(id, ({ pair }) => {
    edit(pair.witness);
    edit(pair.after.readback.witness);
  }, /wallet evidence/);
  const missing = "saved-pointer-without-source-event";
  alter(missing, witness => Object.assign(witness, { claim: "present" }));
  alter(missing, witness => Object.assign(witness, { dispatch: [{ state: "signed", signedTransaction: { content } }] }));
  alter("issued-match", witness => {
    const [intent] = witness.intents;
    assert.ok(intent);
    intent.nonce = 8;
  });
  for (const change of [{ nonce: 8 }, { amount: 1000 }, { from: "ee" }, { to: "ff" }]) {
    alter("issued-match", witness => {
      const [intent] = witness.intents;
      assert.ok(intent);
      Object.assign(intent.signedTransaction.content, change);
    });
  }
  alter("issued-match", witness => {
    const [intent] = witness.intents;
    assert.ok(intent);
    intent.networkBinding.chainIdentity = "ee";
  });
  alter("issued-match", witness => {
    assert.ok(witness.lane);
    witness.lane.signedTransaction.hash = other;
  });
  alter("issued-match", witness => { witness.intents.length = 0; });
});
it("recovery checks source history and rechecks the pointer before moving", () => {
  const { pair } = capture("issued-match");
  const withReport = (txHash: string, source: string) => branch({ ...pair, operation: {
    ...pair.operation, events: append(handoff, "broadcast_reported", { txHash, source }) } });
  assert.equal(withReport(issued, "retained-native-journal"), "verify from source");
  assert.equal(withReport(other, "retained-native-journal"), "move and verify");
  assert.equal(withReport(issued, "unknown"), "move and verify");
  for (const change of [{ reportedTxHash: other }, { verifiedAt: verified }, { status: "broadcast_reported" }])
    assert.equal(branch(pair, { ...pair.pointer, status: pair.operation.status, ...change }), "verify current");
  const cleared = capture("rejected-hash").pair;
  const rejection = cleared.operation.events.find(event => event.type === "pointer_rejected");
  assert.ok(rejection);
  rejection.data.txHash = other;
  assert.equal(branch(cleared), "attach and verify");
  assert.equal(branch(cleared, { ...cleared.pointer, status: cleared.operation.status, reportedTxHash: other }), "verify current");
  const vacant = capture("saved-pointer-without-source-event").pair;
  vacant.pointer.reportedTxHash = null;
  assert.equal(branch(vacant), "no transaction reported");
});
it("restart rejects a changed binding or inconsistent snapshot", () => {
  const stale = (edit: (current: Pair["after"]) => void) =>
    refuse("issued-match", ({ pair }) => edit(pair.after), /paired evidence/);
  stale(current => { current.revision = 0; });
  stale(current => { current.requestDigest = other; });
  stale(current => { current.journalId = "09".repeat(16); });
  stale(current => { current.subject.accountId = "2001"; });
  stale(current => { current.prior.pointer.reportedTxHash = other; });
  stale(current => { current.sourceEvent = source(reported, issued); });
});
