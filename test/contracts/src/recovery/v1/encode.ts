import { isProxy } from "node:util/types";
import {
  array, integer, is, literal, object, oneOf, string, type Schema,
} from "../../../../../src/internal/schema.js";
import type { Expected, RecoveryInput } from "./types.js";

/** SHA-256 of the transition file, including its final newline. */
export const TRANSITIONS_DIGEST: string = "6d3e0dea0aaf84ce04ccee74630d74a6cf2c6a4fbe0eb10e466594fd54c1413b";

// A proxy can report plain descriptors and return different values on later reads.
function plain<T>(schema: Schema<T>): Schema<T> {
  return {
    read(value, path) {
      if (isProxy(value)) return { ok: false, path, expected: "plain data" };
      return schema.read(value, path);
    },
  };
}

function either<A, B>(first: Schema<A>, second: Schema<B>): Schema<A | B> {
  return {
    read(value, path) {
      const result = first.read(value, path);
      return result.ok ? result : second.read(value, path);
    },
  };
}

const maxResources = 8;
const id = string({ pattern: /^[A-Za-z0-9._-]{1,128}$/ });
const profileId = string({ pattern: /^[A-Za-z0-9._/-]{1,128}$/ });
const opaqueKey = string({ pattern: /^[\x20-\x7e]{1,256}$/ });
const digest = string({ pattern: /^[a-f0-9]{64}$/ });
const revision = integer({ min: 0 });
const exposure = oneOf(["none", "possible", "exposed"]);
const subject = plain(object({ role: oneOf(["buyer", "seller"]), accountId: id, jobId: id, profileId }));
const prior = plain(object({ state: oneOf(["clear", "blocked", "pending-proof", "unresolved"]), exposure }));
const common = { operationId: id, subject, revision, journalId: id, prior };
const binding = plain(object({ ...common, request: digest, laneKey: opaqueKey, entryKey: either(opaqueKey, literal(null)) }));

const key = plain(object({ phase: id, leg: id, occurrence: revision }));
const plan = plain(object({ key, exact: digest, resources: plain(array(opaqueKey)) }));
const source = plain(object({ journalId: id, laneKey: opaqueKey, entryKey: opaqueKey }));
const transfer = object({ kind: literal("transfer"), hash: id });
const proof = object({ kind: literal("proof"), digest });
const artifacts = plain(array(plain(either(transfer, proof))));
const unknown = object({
  kind: literal("unknown"),
  why: oneOf(["no-handoff", "refused", "handoff", "saved-pointer", "missing-source", "missing-entry", "missing-proof"]),
});
const withheld = object({ kind: literal("withheld"), source, artifacts });
const conflict = object({ kind: literal("conflict"), why: oneOf(["mismatch", "rejected", "contradiction"]), source, artifacts });
const retained = object({ kind: oneOf(["issued", "recorded"]), source, artifacts });
const observation = plain(either(either(unknown, withheld), either(conflict, retained)));
const envelope = plain(object({
  format: literal("dacs-recovery"), version: literal(1), ...common, requestDigest: digest, plan,
  event: plain(object({ observation, nextExposure: exposure })),
}));

/** Checks the caller's independent binding without reading accessors. */
export function isExpected(value: unknown): value is Expected {
  return is(binding, value);
}

/** Checks the closed envelope, including ordered artifacts and distinct resources. */
export function isRecoveryInput(value: unknown): value is RecoveryInput {
  if (!is(envelope, value)) return false;
  const { resources } = value.plan;
  if (!resources.length || resources.length > maxResources || new Set(resources).size !== resources.length) return false;
  const finding = value.event.observation;
  if (finding.kind === "unknown") return true;
  const items = finding.artifacts;
  if (finding.kind === "withheld" || finding.kind === "conflict") return items.length === 0;
  return items[0]?.kind === "transfer" && (items.length === 1 || (items.length === 2 && items[1]?.kind === "proof"));
}

/** Returns one canonical UTF-8 envelope. Throws TypeError for an invalid input. */
export function encode(input: RecoveryInput): Uint8Array {
  if (!isRecoveryInput(input)) throw new TypeError("Invalid recovery input");
  const json = JSON.stringify(input, (_, value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  });
  return new TextEncoder().encode(json);
}
