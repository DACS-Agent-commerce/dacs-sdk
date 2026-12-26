// Read-only test stand-in for the shared ingress example set.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { types } from "node:util";

export const CASE_SET_VERSION = "v1";
export const STAND_IN_PENDING_WORD = "STAND-IN-PENDING-WORD";

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  throw err;
}

function deepFreeze(value) {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return value;
}

export const STAND_IN_REFUSALS = deepFreeze({
  "STAND-IN-UNKNOWN-RULE": ["invalid", "stop"],
  "STAND-IN-UNRECORDED-INPUT": ["unsupported", "stop"],
});

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
const getByteBuffer = Object.getOwnPropertyDescriptor(typedArrayProto, "buffer").get;
const getByteOffset = Object.getOwnPropertyDescriptor(typedArrayProto, "byteOffset").get;
const getByteLength = Object.getOwnPropertyDescriptor(typedArrayProto, "byteLength").get;

function ownDataDescriptor(obj, key) {
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  if (!desc || !desc.enumerable || !("value" in desc)) return null;
  return desc;
}

function stableKey(value, seen = new Set(), depth = 0) {
  if (depth > 256) return null;
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") return value.isWellFormed() ? JSON.stringify(value) : null;
  if (typeof value === "number") return Number.isFinite(value) ? (Object.is(value, -0) ? "-0" : String(value)) : null;
  if (typeof value !== "object") return null;
  if (types.isProxy(value)) return null;
  if (seen.has(value)) return null;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      if (Object.getOwnPropertySymbols(value).length > 0) return null;
      const names = Object.getOwnPropertyNames(value);
      if (names.length !== value.length + 1) return null;
      const parts = [];
      for (let i = 0; i < value.length; i += 1) {
        const desc = ownDataDescriptor(value, i);
        if (desc === null) return null;
        const part = stableKey(desc.value, seen, depth + 1);
        if (part === null) return null;
        parts.push(part);
      }
      return "[" + parts.join(",") + "]";
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return null;
    if (Object.getOwnPropertySymbols(value).length > 0) return null;
    const keys = Object.getOwnPropertyNames(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const parts = [];
    for (const k of keys) {
      const desc = ownDataDescriptor(value, k);
      if (desc === null) return null;
      const part = stableKey(desc.value, seen, depth + 1);
      if (part === null) return null;
      parts.push(JSON.stringify(k) + ":" + part);
    }
    return "{" + parts.join(",") + "}";
  } finally {
    seen.delete(value);
  }
}

function inputLookupKey(input) {
  try {
    if (types.isProxy(input)) return null;
    if (types.isUint8Array(input)) {
      const proto = Object.getPrototypeOf(input);
      if (proto !== Uint8Array.prototype && proto !== Buffer.prototype) return null;
      return "raw:" + Buffer.from(getByteBuffer.call(input), getByteOffset.call(input), getByteLength.call(input)).toString("hex");
    }
    if (input !== null && typeof input === "object" && !Array.isArray(input)) {
      const proto = Object.getPrototypeOf(input);
      if ((proto === Object.prototype || proto === null) && Object.getOwnPropertySymbols(input).length === 0) {
        const keys = Object.getOwnPropertyNames(input);
        if (keys.length === 1) {
          const desc = ownDataDescriptor(input, keys[0]);
          if (desc === null) return null;
          if (keys[0] === "rawHex" && typeof desc.value === "string") {
            return "raw:" + desc.value.toLowerCase();
          }
          if (keys[0] === "rawUtf8Text" && typeof desc.value === "string") {
            if (!desc.value.isWellFormed()) return null;
            return "raw:" + Buffer.from(desc.value, "utf8").toString("hex");
          }
        }
      }
    }
    return stableKey(input);
  } catch {
    return null;
  }
}

function refusal(code, cause, next) {
  const result = { ok: false, error: { code, cause, effect: "none", next } };
  deepFreeze(result);
  return result;
}

function assertTestLocation(moduleUrl) {
  const normalized = fileURLToPath(moduleUrl).replace(/\\/g, "/");
  if (normalized.includes("/node_modules/")) fail("STAND-IN-RELEASE-LOAD-FORBIDDEN", "stand-in cannot load from node_modules");
  if (normalized.includes("/dist/")) fail("STAND-IN-RELEASE-LOAD-FORBIDDEN", "stand-in cannot load from dist");
  if (!normalized.endsWith("/test/ingress/cases/v1/stand-in.mjs")) fail("STAND-IN-RELEASE-LOAD-FORBIDDEN", "stand-in must load from test/ingress/cases/v1");
}

function loadVerified(moduleUrl) {
  assertTestLocation(moduleUrl);
  let parsedManifest;
  try {
    parsedManifest = JSON.parse(readFileSync(new URL("./manifest.json", moduleUrl), "utf8"));
  } catch {
    fail("STAND-IN-INTEGRITY-FAILED", "manifest unreadable");
  }
  if (
    parsedManifest === null || typeof parsedManifest !== "object" ||
    parsedManifest.format !== "dacs-ingress-cases-manifest/v1" ||
    parsedManifest.version !== CASE_SET_VERSION ||
    parsedManifest.files === null || typeof parsedManifest.files !== "object"
  ) {
    fail("STAND-IN-INTEGRITY-FAILED", "manifest header invalid");
  }
  const fileBytes = new Map();
  for (const name of ["cases.json", "stand-in.mjs"]) {
    const entry = parsedManifest.files[name];
    if (!entry || typeof entry.sha256 !== "string" || typeof entry.bytes !== "number") {
      fail("STAND-IN-INTEGRITY-FAILED", "manifest file entry missing");
    }
    let bytes;
    try {
      bytes = readFileSync(new URL("./" + name, moduleUrl));
    } catch {
      fail("STAND-IN-INTEGRITY-FAILED", "recorded file unreadable");
    }
    if (bytes.length !== entry.bytes || sha256Hex(bytes) !== entry.sha256) fail("STAND-IN-INTEGRITY-FAILED", "file digest mismatch");
    fileBytes.set(name, bytes);
  }
  let parsedCases;
  try {
    parsedCases = JSON.parse(fileBytes.get("cases.json").toString("utf8"));
  } catch {
    fail("STAND-IN-INTEGRITY-FAILED", "cases unreadable");
  }
  if (
    parsedCases === null || typeof parsedCases !== "object" ||
    parsedCases.format !== "dacs-ingress-cases/v1" ||
    parsedCases.version !== CASE_SET_VERSION ||
    parsedCases.standardRevision !== parsedManifest.standardRevision ||
    parsedCases.rules === null || typeof parsedCases.rules !== "object" ||
    !Array.isArray(parsedCases.examples) ||
    parsedCases.examples.length !== parsedManifest.count
  ) {
    fail("STAND-IN-INTEGRITY-FAILED", "cases header mismatch");
  }
  const ruleNames = new Set(Object.keys(parsedCases.rules));
  const byRule = new Map([...ruleNames].map((r) => [r, []]));
  const lookupByRule = new Map([...ruleNames].map((r) => [r, new Map()]));
  const byId = new Map();
  for (const row of parsedCases.examples) {
    if (!row || typeof row !== "object" || typeof row.id !== "string" || typeof row.rule !== "string") {
      fail("STAND-IN-INTEGRITY-FAILED", "example entry invalid");
    }
    if (!ruleNames.has(row.rule)) fail("STAND-IN-INTEGRITY-FAILED", "example references unknown rule");
    if (!row.id.startsWith(row.rule + "/") || byId.has(row.id)) fail("STAND-IN-INTEGRITY-FAILED", "example id invalid or duplicate");
    const key = inputLookupKey(row.input);
    if (key === null) fail("STAND-IN-INTEGRITY-FAILED", "example input not serializable");
    const ruleMap = lookupByRule.get(row.rule);
    if (ruleMap.has(key)) fail("STAND-IN-INTEGRITY-FAILED", "duplicate input in rule");
    ruleMap.set(key, row);
    byRule.get(row.rule).push(row);
    byId.set(row.id, row);
  }
  const manifestRules = parsedManifest.rules;
  if (!manifestRules || typeof manifestRules !== "object" || Object.keys(manifestRules).length !== ruleNames.size) {
    fail("STAND-IN-INTEGRITY-FAILED", "manifest rule catalogue mismatch");
  }
  for (const ruleName of ruleNames) {
    const expectedRule = manifestRules[ruleName];
    const list = byRule.get(ruleName);
    if (!expectedRule || expectedRule.count !== list.length || expectedRule.sha256 !== sha256Hex(stableKey(list))) fail("STAND-IN-INTEGRITY-FAILED", "rule digest mismatch");
  }
  if (sha256Hex(stableKey(parsedCases.examples)) !== parsedManifest.examplesSha256) fail("STAND-IN-INTEGRITY-FAILED", "examples digest mismatch");
  deepFreeze(parsedManifest);
  deepFreeze(parsedCases);
  for (const list of byRule.values()) deepFreeze(list);
  return { manifest: parsedManifest, cases: parsedCases, byRule, byId, lookupByRule };
}

const state = loadVerified(import.meta.url);

export function manifest() {
  return state.manifest;
}

export function actors() {
  return state.cases.actors;
}

export function rules() {
  return state.cases.rules;
}

export function examples(rule) {
  if (rule === undefined) return state.cases.examples;
  if (typeof rule !== "string" || !state.byRule.has(rule)) throw new TypeError("unknown example rule");
  return state.byRule.get(rule);
}

export function example(id) {
  if (typeof id !== "string" || !state.byId.has(id)) throw new TypeError("unknown example id");
  return state.byId.get(id);
}

export function answerFor(rule, input) {
  if (typeof rule !== "string" || !state.lookupByRule.has(rule)) return refusal("STAND-IN-UNKNOWN-RULE", "invalid", "stop");
  const key = inputLookupKey(input);
  const hit = key === null ? undefined : state.lookupByRule.get(rule).get(key);
  if (hit === undefined) return refusal("STAND-IN-UNRECORDED-INPUT", "unsupported", "stop");
  if (hit.expected === "accepted") {
    const accepted = { ok: true, value: { id: hit.id, rule: hit.rule, want: hit.want ?? null } };
    deepFreeze(accepted);
    return accepted;
  }
  let code = hit.word;
  if (code === null) code = STAND_IN_PENDING_WORD;
  return refusal(code, hit.cause, hit.next);
}
