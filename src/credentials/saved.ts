import { types as nodeTypes } from "node:util";

import type { VerificationDecision } from "../artifacts/types.js";
import type { SavedPass } from "./types.js";

const HEX_32 = /^[0-9a-f]{64}$/;
const AGENT_DID = /^did:demos:agent:[0-9a-f]{64}$/;
const MAX_METADATA_DEPTH = 32;
const SAVED_PASS_KEYS = new Set([
  "checkedBy",
  "claim",
  "method",
  "recipeVersion",
  "recipeSource",
  "account",
  "data",
  "verifiedAt",
  "validUntil",
  "fetchedAt",
  "readFor",
  "result",
]);
const RESULT_REF_KEYS = new Set(["address", "contentHash"]);

function isSafeTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isPlainEnumerableContainer(
  value: unknown,
  allowedKeys: ReadonlySet<string>,
): value is Record<string, unknown> {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    nodeTypes.isProxy(value)
  ) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.length !== allowedKeys.size) return false;
  for (const key of ownKeys) {
    if (typeof key !== "string" || !allowedKeys.has(key)) return false;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !("value" in descriptor)) return false;
  }
  return true;
}

function isStrictJsonObject(
  value: unknown,
  depth = 0,
  ancestors: readonly object[] = [],
): value is Record<string, unknown> {
  if (
    depth > MAX_METADATA_DEPTH ||
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    nodeTypes.isProxy(value) ||
    ancestors.includes(value)
  ) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  const ownKeys = Reflect.ownKeys(value);
  const nextAncestors = [...ancestors, value];
  for (const key of ownKeys) {
    if (typeof key !== "string") return false;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !("value" in descriptor)) return false;
    if (!isStrictJsonValue(descriptor.value, depth + 1, nextAncestors)) {
      return false;
    }
  }
  return true;
}

function isStrictJsonValue(
  value: unknown,
  depth: number,
  ancestors: readonly object[],
): boolean {
  if (depth > MAX_METADATA_DEPTH) return false;
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return true;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) && !Object.is(value, -0);
  }
  if (typeof value !== "object" || nodeTypes.isProxy(value) || ancestors.includes(value)) {
    return false;
  }
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) return false;
    const ownKeys = Reflect.ownKeys(value);
    if (ownKeys.length !== value.length + 1) return false;
    const nextAncestors = [...ancestors, value];
    for (let index = 0; index < value.length; index += 1) {
      const key = String(index);
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor?.enumerable || !("value" in descriptor)) return false;
      if (!isStrictJsonValue(descriptor.value, depth + 1, nextAncestors)) {
        return false;
      }
    }
    return true;
  }
  return isStrictJsonObject(value, depth, ancestors);
}

function strictJsonEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (
    left === null ||
    right === null ||
    typeof left !== "object" ||
    typeof right !== "object"
  ) {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return false;
    if (left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (!strictJsonEqual(left[index], right[index])) return false;
    }
    return true;
  }
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.prototype.hasOwnProperty.call(right, key)) return false;
    const leftDesc = Object.getOwnPropertyDescriptor(left, key);
    const rightDesc = Object.getOwnPropertyDescriptor(right, key);
    if (!leftDesc || !rightDesc || !("value" in leftDesc) || !("value" in rightDesc)) {
      return false;
    }
    if (!strictJsonEqual(leftDesc.value, rightDesc.value)) return false;
  }
  return true;
}

function isValidResultRef(value: unknown): value is { address: string; contentHash: string } {
  if (!isPlainEnumerableContainer(value, RESULT_REF_KEYS)) return false;
  return (
    typeof value.address === "string" &&
    value.address.length > 0 &&
    typeof value.contentHash === "string" &&
    HEX_32.test(value.contentHash)
  );
}

/** The saved pass, if it may stand for a new reading now. Otherwise null, and the source is read. Pure. */
export function usablePass(
  saved: SavedPass | null,
  ask: {
    readonly checkedBy: string;
    readonly claim: string;
    readonly method: string;
    readonly recipeVersion: number;
    readonly recipeSource: "in-code" | "signed";
    /** Domain: the account that signed the bundle at hand. Null for an LEI. */
    readonly account: string | null;
    /** Domain: the metadata of the claim in the bundle at hand. Null for an LEI, which has none. */
    readonly named: Readonly<Record<string, unknown>> | null;
    readonly limitSec: number;
    /** True when a requirement names the credential: then a signed result must exist. */
    readonly demanded: boolean;
    readonly at: number;
  },
): SavedPass | null {
  if (!isPositiveSafeInt(ask.limitSec)) {
    throw new TypeError("limitSec must be a positive safe integer");
  }
  if (!isPlainEnumerableContainer(saved, SAVED_PASS_KEYS)) return null;
  if (!isSafeTimestamp(ask.at)) return null;

  if (
    typeof saved.checkedBy !== "string" ||
    !AGENT_DID.test(saved.checkedBy) ||
    saved.checkedBy !== ask.checkedBy
  ) {
    return null;
  }
  if (
    typeof saved.claim !== "string" ||
    saved.claim.length === 0 ||
    saved.claim !== ask.claim
  ) {
    return null;
  }
  if (
    typeof saved.method !== "string" ||
    saved.method.length === 0 ||
    saved.method !== ask.method
  ) {
    return null;
  }
  if (
    typeof saved.recipeVersion !== "number" ||
    !Number.isSafeInteger(saved.recipeVersion) ||
    saved.recipeVersion < 1 ||
    saved.recipeVersion !== ask.recipeVersion
  ) {
    return null;
  }
  if (
    (saved.recipeSource !== "in-code" && saved.recipeSource !== "signed") ||
    saved.recipeSource !== ask.recipeSource
  ) {
    return null;
  }
  if (typeof saved.readFor !== "string" || saved.readFor.length === 0) {
    return null;
  }

  if (saved.account === null) {
    if (saved.method === "demos-gcr-domain" || ask.account !== null || ask.named !== null) {
      return null;
    }
    if (!isStrictJsonObject(saved.data)) return null;
  } else {
    if (
      typeof saved.account !== "string" ||
      !HEX_32.test(saved.account) ||
      saved.account !== ask.account ||
      ask.named === null
    ) {
      return null;
    }
    if (!isStrictJsonObject(saved.data) || !isStrictJsonObject(ask.named)) {
      return null;
    }
    if (!strictJsonEqual(saved.data, ask.named)) return null;
  }

  if (
    !isSafeTimestamp(saved.verifiedAt) ||
    !isSafeTimestamp(saved.validUntil) ||
    !isSafeTimestamp(saved.fetchedAt)
  ) {
    return null;
  }
  if (saved.verifiedAt > ask.at) return null;
  if (saved.method === "demos-gcr-domain") {
    if (saved.verifiedAt > saved.fetchedAt) return null;
    if (saved.data.recordedAt !== saved.verifiedAt) return null;
  } else if (saved.fetchedAt > saved.verifiedAt) {
    return null;
  }
  if (saved.validUntil < saved.verifiedAt) return null;
  if (saved.fetchedAt > ask.at) return null;
  if (ask.at > saved.validUntil) return null;

  const limitMs = ask.limitSec * 1_000;
  if (!Number.isSafeInteger(limitMs)) return null;
  const countsUntil = saved.verifiedAt + limitMs;
  if (!Number.isSafeInteger(countsUntil)) return null;
  if (ask.at > countsUntil) return null;

  if (saved.result !== null && !isValidResultRef(saved.result)) return null;
  if (ask.demanded && saved.result === null) return null;

  return saved as unknown as SavedPass;
}

/** What a checked credential counts for at one time, a domain or an LEI. Pure. It never changes the saved single result. */
export function credentialAt<R extends string>(
  credential: Readonly<{
    decision: VerificationDecision;
    reason: R;
    validUntil: number | null;
    countsUntil: number | null;
  }>,
  at: number,
): Readonly<{
  decision: VerificationDecision;
  reason: R | "proof-out-of-date" | "older-than-limit";
}> {
  if (credential.decision !== "pass") {
    return Object.freeze({
      decision: credential.decision,
      reason: credential.reason,
    });
  }
  if (
    !isSafeTimestamp(credential.validUntil) ||
    !isSafeTimestamp(credential.countsUntil) ||
    !isSafeTimestamp(at)
  ) {
    return Object.freeze({
      decision: "indeterminate",
      reason: credential.reason,
    });
  }
  if (at > credential.validUntil) {
    return Object.freeze({
      decision: "fail",
      reason: "proof-out-of-date",
    });
  }
  if (at > credential.countsUntil) {
    return Object.freeze({
      decision: "fail",
      reason: "older-than-limit",
    });
  }
  return Object.freeze({
    decision: "pass",
    reason: credential.reason,
  });
}
