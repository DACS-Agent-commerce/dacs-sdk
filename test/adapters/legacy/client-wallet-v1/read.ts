import { createHash } from "node:crypto";
import type {
  Observation, OpaqueKey, RequestDigest, Revision, SourceIdentity,
} from "../../../contracts/src/recovery/v1/types.js";

/** Independent lookup identity and checked purchase history for one revision. */
export type JournalExpected = {
  journalId: string;
  laneKey: OpaqueKey;
  entryKey: OpaqueKey;
  requestDigest: RequestDigest;
  revision: Revision;
  pointer: string | null;
  rejectedHashes: readonly string[];
};

/** One observation or the reason the original bytes were quarantined. */
export type JournalRead =
  | { ok: true; observations: Observation[]; rawDigest: string }
  | { ok: false; quarantine: { reason: string; rawDigest: string } };

type Entry = { key: string; hash: string; status: "issued" | "withheld" };
type Journal = { journalId: string; laneKey: string | null; entries: Entry[] };
const wrapperFields = ["format", "version", "requestDigest", "journal"];
const journalFields = ["journalId", "laneKey", "entries"];
const entryFields = ["key", "hash", "status"];
const expectedFields = [
  "journalId", "laneKey", "entryKey", "requestDigest", "revision", "pointer", "rejectedHashes",
] satisfies (keyof JournalExpected)[];

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasFields(value: unknown, fields: string[]): value is Record<string, unknown> {
  return record(value) && Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));
}

function journalId(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
}

function digest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function opaqueKey(value: unknown): value is OpaqueKey {
  return typeof value === "string" && /^[\x20-\x7e]{1,256}$/.test(value);
}

function validExpected(value: JournalExpected): boolean {
  if (!hasFields(value, expectedFields) || !journalId(value.journalId) || !opaqueKey(value.laneKey) ||
      !opaqueKey(value.entryKey) || !digest(value.requestDigest) ||
      !Number.isSafeInteger(value.revision) || value.revision < 0 ||
      !(value.pointer === null || digest(value.pointer)) || !Array.isArray(value.rejectedHashes)) return false;
  for (const hash of value.rejectedHashes) if (!digest(hash)) return false;
  return true;
}

function validEntry(value: unknown): value is Entry {
  return hasFields(value, entryFields) && opaqueKey(value.key) && digest(value.hash) &&
    (value.status === "issued" || value.status === "withheld");
}

function validJournal(value: unknown): value is Journal {
  return hasFields(value, journalFields) && journalId(value.journalId) && Array.isArray(value.entries) &&
    (value.laneKey === null ? value.entries.length === 0 : opaqueKey(value.laneKey)) &&
    value.entries.every(validEntry);
}

// After shape validation every object has a known field count. JSON.parse
// collapses duplicate names, but each still has a colon outside a string.
function hasDuplicateKeys(text: string, journal: Journal | null): boolean {
  const members = journal ? journalFields.length + journal.entries.length * entryFields.length : 0;
  let count = 0;
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|:/g)) {
    if (token === ":") count++;
  }
  return count !== wrapperFields.length + members;
}

function inspect(journal: Journal | null, expected: JournalExpected): Observation {
  const { journalId, laneKey, entryKey, pointer, rejectedHashes } = expected;
  const source: SourceIdentity = { journalId, laneKey, entryKey };
  const conflict = (why: "contradiction" | "mismatch" | "rejected"): Observation =>
    ({ kind: "conflict", why, source, artifacts: [] });
  let selected: Entry | undefined;
  for (const entry of journal?.entries ?? []) {
    if (entry.key !== entryKey) continue;
    if (selected) return conflict("contradiction");
    selected = entry;
  }
  if (!selected) {
    if (pointer !== null) return { kind: "unknown", why: "missing-source" };
    if (journal?.entries.length) return conflict("contradiction");
    return { kind: "unknown", why: "missing-entry" };
  }
  if (selected.status === "withheld") return { kind: "withheld", source, artifacts: [] };
  const { hash } = selected;
  if (pointer !== null && pointer !== hash) return conflict("mismatch");
  if (rejectedHashes.includes(hash)) return conflict("rejected");
  return { kind: "issued", source, artifacts: [{ kind: "transfer", hash }] };
}

/**
 * Inspect a synthetic journal copy without opening a wallet. Invalid evidence
 * returns quarantine. An issued transfer alone gives no settlement proof.
 */
export function readJournalExport(bytes: Uint8Array, expected: JournalExpected): JournalRead {
  const rawDigest = createHash("sha256").update(bytes).digest("hex");
  const quarantine = (reason: string): JournalRead => ({ ok: false, quarantine: { reason, rawDigest } });
  if (!validExpected(expected)) return quarantine("invalid_expected");

  let text: string, copy: unknown;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    copy = JSON.parse(text);
  } catch {
    return quarantine("copy_incomplete");
  }
  if (!record(copy) || !wrapperFields.every(key => Object.hasOwn(copy, key))) return quarantine("copy_incomplete");
  if (!hasFields(copy, wrapperFields)) return quarantine("invalid_copy");
  if (copy.format !== "dacs-durable-wallet-journal") return quarantine("wrong_format");
  if (copy.version !== 1) return quarantine("unsupported_version");
  const { journal, requestDigest } = copy;
  if (!digest(requestDigest) || !(journal === null || validJournal(journal))) return quarantine("invalid_copy");
  if (hasDuplicateKeys(text, journal)) return quarantine("duplicate_key");
  if (requestDigest !== expected.requestDigest) return quarantine("changed_request");
  if (journal && journal.journalId !== expected.journalId) return quarantine("different_wallet");
  if (journal && journal.laneKey !== null && journal.laneKey !== expected.laneKey) return quarantine("wrong_lane");
  return { ok: true, observations: [inspect(journal, expected)], rawDigest };
}
