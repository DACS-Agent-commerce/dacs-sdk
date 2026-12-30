// Version 2 of the shared ingress example set: the 45 profile.* examples, and the 10 contract.policy examples
// whose digest they save, in the form with `recordWrites`.
// Every other example is version 1's own, read through its unchanged, still pinned stand-in.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as v1 from "../v1/stand-in.mjs";

export const CASE_SET_VERSION = "v2";

const sha256Hex = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** JSON with sorted keys, as version 1 digests its examples. */
export function stableJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
  return "{" + Object.keys(value).sort().map((key) => JSON.stringify(key) + ":" + stableJson(value[key])).join(",") + "}";
}

function deepFreeze(value) {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.values(Object.freeze(value)).forEach(deepFreeze);
  return value;
}

function check(ok, message) {
  if (!ok) throw Object.assign(new Error(message), { code: "STAND-IN-INTEGRITY-FAILED" });
}

function load() {
  const read = (name) => readFileSync(new URL("./" + name, import.meta.url));
  const parsed = JSON.parse(read("manifest.json").toString("utf8"));
  check(parsed.format === "dacs-ingress-cases-manifest/v1" && parsed.version === CASE_SET_VERSION && parsed.supersedes === v1.CASE_SET_VERSION, "manifest header invalid");
  check(parsed.supersededExamplesSha256 === v1.manifest().examplesSha256, "superseded set differs");
  for (const name of ["cases.json", "stand-in.mjs"]) {
    const bytes = read(name), entry = parsed.files[name];
    check(bytes.length === entry.bytes && sha256Hex(bytes) === entry.sha256, "file digest mismatch");
  }
  const own = JSON.parse(read("cases.json").toString("utf8"));
  check(own.version === CASE_SET_VERSION && own.examples.length === parsed.replaced, "cases header mismatch");
  const replaced = new Map(own.examples.map((row) => [row.id, row]));
  check(replaced.size === parsed.replaced && own.examples.every((row) => v1.example(row.id).rule === row.rule), "replaced example unknown");
  const examples = v1.examples().map((row) => replaced.get(row.id) ?? row);
  check(examples.length === parsed.count && sha256Hex(stableJson(examples)) === parsed.examplesSha256, "examples digest mismatch");
  return deepFreeze({ manifest: parsed, actors: { ...v1.actors(), ...own.actors }, examples });
}

const state = load();
const byRule = new Map(Object.keys(v1.rules()).map((rule) => [rule, Object.freeze(state.examples.filter((row) => row.rule === rule))]));
const byId = new Map(state.examples.map((row) => [row.id, row]));

export const manifest = () => state.manifest;
export const actors = () => state.actors;
export const rules = () => v1.rules();

export function examples(rule) {
  if (rule === undefined) return state.examples;
  if (!byRule.has(rule)) throw new TypeError("unknown example rule");
  return byRule.get(rule);
}

export function example(id) {
  if (!byId.has(id)) throw new TypeError("unknown example id");
  return byId.get(id);
}
