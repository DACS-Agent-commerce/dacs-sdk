import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { Subject } from "../../contracts/src/recovery/v1/types.js";

export const ids = ["no-send", "refusal", "lost-reply", "saved-pointer-without-source-event",
  "issued-match", "mismatch", "rejected-hash", "paid-delivery-missing-countersignature"] as const;
export type Id = typeof ids[number];
export const profile = "dacs-chatgpt-plugin/sr2-wallet-agreement/v1";
const sdk = "20d88ce8d20d74b1ea052f7c82c313b6ebee81c5";
export const hash = "a".repeat(64), laneKey = 'devnet/native-wallet/["devnet","cc","aa"]';
export const entryKey = "devnet/native-transfer/" + hash;
export const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
/** Compact UTF-8 JSON with object keys sorted at every depth and array order kept. */
export const canonical = (value: unknown) => Buffer.from(JSON.stringify(value, (_, member: unknown) =>
  member && typeof member === "object" && !Array.isArray(member)
    ? Object.fromEntries(Object.entries(member).sort(([a], [b]) => a < b ? -1 : 1)) : member));

/** Parses strict JSON. Throws "<label> parse" on bad UTF-8, a byte-order mark, invalid JSON or a repeated key. */
export function parse(bytes: Uint8Array, label: string): unknown {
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
export const digest = (id: Id, protocol = "dacs-sr2-wallet-agreement") =>
  sha(canonical({ listingId: index(id), version: 1, seller: "bb", wallet: "aa", protocol }));
/** Builds the trusted binding for one case from its position and fixed keys. */
export function binding(id: Id) {
  const i = index(id);
  const subject: Subject = { role: "buyer", accountId: "20" + i, jobId: "30" + i, profileId: profile };
  return { operationId: "10" + i, subject, requestDigest: digest(id), journalId: i.repeat(16),
    laneKey, entryKey, beforeRevision: 1, afterRevision: 2 };
}
type Binding = ReturnType<typeof binding>;
type Row = { id: Id; title: string; sourceNote: string; export: string; sha256: string;
  binding: Binding; expected: { outcome: string; permittedCalls: string[] } };
export type Inventory = { pins: { sdk: string; profile: string }; cases: Row[] };
type HistoryEvent = { type: string; seq: number; data: { txHash?: string; source?: string } & Record<string, unknown> };

/** Rebuilds one case's whole export, both snapshots included, without reading a file. */
export function fixture(id: Id) {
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
export type Pair = ReturnType<typeof fixture>;

/** Checks the closed inventory against literals and the caller's answers, then freezes each binding. Throws on a difference. */
export function verifyInventory(value: unknown, answers: Readonly<Record<string, Row["expected"]>>): asserts value is Inventory {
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
      provenance: "synthetic", disclosure: "redacted", binding: binding(id), expected: answers[id] }, "inventory shape");
    Object.freeze(actual.subject);
    Object.freeze(actual);
  }
}
