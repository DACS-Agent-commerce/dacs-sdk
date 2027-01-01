import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { types } from "node:util";
import { assertNewText as buyer } from "../../packages/dacs-client/src/util/combining.mjs";
import { assertNewText as seller } from "../../packages/dacs-seller/src/util/combining.mjs";

const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8");
// The copies carry the check, not the NFC helpers after it.
const readCheck = () => read("src/canonical/combining.ts").split("export function normalizeNfc")[0];
const stripForCheck = (tsSource, tableSource) => {
  const table = tableSource.replace("export const ranges: readonly [number, string][]", "const ranges");
  const body = tsSource
    .replace('import { DacsError } from "../errors.js";\n', "")
    .replace('import { ranges } from "./combiningData.js";', "const ranges = [];")
    .replace("new DacsError(message,", "Object.assign(new RangeError(message),");
  const nodeModule = createRequire(import.meta.url)("node:module");
  if (typeof nodeModule.stripTypeScriptTypes === "function") {
    return nodeModule.stripTypeScriptTypes(body, { mode: "transform" }).replace("const ranges = [];", table);
  }
  // Node 20 fallback for comparing the exact check body with the generated ESM modules.
  const stripped = body
    .replace(/: string/g, "")
    .replace(/: void/g, "")
    .replace(/: unknown/g, "")
    .replace(/new WeakSet<object>\(\)/g, "new WeakSet()")
    .replace(/(\b(?:start|end|point|count)\b)!/g, "$1")
    .replace(/codePointAt\(i\)!/g, "codePointAt(i)")
    .replace(/contributions\[point\]!/g, "contributions[point]");
  return stripped.replace("const ranges = [];", table);
};

const loadSourceCheck = () => {
  const code = stripForCheck(readCheck(), read("src/canonical/combiningData.ts"))
    .replace("export function assertCombiningMarkLimit", "function assertCombiningMarkLimit")
    .replace("export function assertNewText", "function assertNewText");
  return new Function("types", `${code}\nreturn assertNewText;`)(types);
};

test("the two packaged text checks carry the SDK's generated ranges and check logic", () => {
  const client = read("packages/dacs-client/src/util/combining.mjs");
  const sellerCode = read("packages/dacs-seller/src/util/combining.mjs");
  const table = read("src/canonical/combiningData.ts").split("\n").slice(2, -2).join("\n");
  assert.ok(table.length > 0 && client.includes(table) && sellerCode.includes(table));
  const normalizeCode = (text) => text
    .replace(/\/\/[^\n]*/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\s+/g, "");
  const full = normalizeCode(stripForCheck(readCheck(), read("src/canonical/combiningData.ts")));
  // The seller's ordinary build keeps the Phase 0 guard: Node's own type checks, and no refusal of a value that is not a string.
  const ordinary = [
    ['if (typeof text !== "string") throw', 'if (TP1_PROFILE_REVISION !== "TP-1" && typeof text !== "string") throw'],
    ["const types = globalThis.process", 'const types = TP1_PROFILE_REVISION === "TP-1" ? nodeTypes : globalThis.process'],
  ].map((pair) => pair.map(normalizeCode));
  for (const [line] of ordinary) assert.equal(full.split(line).length, 2, line);
  assert.equal(normalizeCode(sellerCode), normalizeCode('import { types as nodeTypes } from "node:util"; import { TP1_PROFILE_REVISION } from "@kynesyslabs/dacs/wire";')
    + ordinary.reduce((text, [from, to]) => text.replace(from, to), full));
  // The buyer kit runs only in Node: it imports the proxy check and leaves out the lines for other hosts.
  const nodeOnly = [
    'if (typeof text !== "string") throw new TypeError("expected a primitive string");',
    'if (typeof input === "string") return assertCombiningMarkLimit(input);',
    'const types = globalThis.process?.getBuiltinModule?.("node:util")?.types;',
    'if (!types) throw new TypeError("only strings can be checked without host proxy detection");',
  ].map(normalizeCode);
  for (const line of nodeOnly) assert.equal(full.split(line).length, 2, line);
  assert.equal(normalizeCode(client), normalizeCode('import { types } from "node:util";') + nodeOnly.reduce((text, line) => text.replace(line, ""), full));
});

test("both kits match combining.ts across a fixed list of samples", () => {
  const source = loadSourceCheck();
  const samples = [
    "",
    "ASCII",
    "\u05d0\u05b8\u05bc", // Hebrew
    "\u0639\u064e\u0644\u064e\u0649", // Arabic
    "\u0e01\u0e48\u0e49\u0e4a", // Thai
    "\u0f73".repeat(15), // Tibetan (30)
    "\u0f73".repeat(16), // Tibetan (32)
    "e\u0301\u0323", // Vietnamese-style stacked
    "\u0915\u094d\u0937", // Hindi
    "\u1100\u1161\u11a8", // Korean Jamo
    "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}", // emoji ZWJ
    "\u{1f44b}\u{1f3fd}", // emoji skin tone
    "\u{1f1fa}\u{1f1f8}", // emoji flag
    "\u{1acf}".repeat(30),
    "\u{1acf}".repeat(31),
    "\u0315".repeat(30),
    "\u0315".repeat(31),
    { ["\u0315".repeat(30)]: ["ok", { k: "é" + "\u0315".repeat(29) }] },
    { ["\u0315".repeat(31)]: 0 },
    { nested: ["é" + "\u0315".repeat(30)] },
    { "\u0344": "\u0344".repeat(15) },
    { "\u0344": "\u0344".repeat(16) },
    "!\u0315".repeat(35),
    "\u{1d165}".repeat(30),
    "\u{1d165}".repeat(31),
    new Proxy({}, { ownKeys() { throw new Error("proxy trap"); } }),
  ];
  const outcome = (fn, value) => {
    try { fn(value); return { ok: true }; }
    catch (error) { return { ok: false, code: error?.code, message: error?.message }; }
  };
  for (const sample of samples) {
    const expected = outcome(source, sample);
    assert.deepEqual(outcome(buyer, sample), expected);
    assert.deepEqual(outcome(seller, sample), expected);
  }
});

test("both kits count the non-starters of a decomposition and restart at starters", () => {
  for (const check of [buyer, seller]) {
    for (const [prefix, room] of [["é", 29], ["!", 30], ["\u0344", 28], ["\u0f73", 28], ["\u0f75", 28], ["\u0f81", 28]]) {
      const allowed = prefix + "\u0315".repeat(room);
      const refused = allowed + "\u0323";
      check({ [allowed]: [allowed, allowed + "!" + allowed] });
      for (const value of [{ [refused]: 0 }, { nested: [refused] }]) {
        assert.throws(() => check(value), { code: "canonical.combining_mark_limit" });
      }
    }
  }
});

test("the Node host carries the SDK's generated ranges and text check", () => {
  const ranges = read("src/canonical/combiningData.ts").replace("export const ranges", "const ranges");
  const check = readCheck()
    .replace('"../errors.js"', '"@kynesyslabs/dacs"')
    .replace('import { ranges } from "./combiningData.js";', ranges)
    .replace("export function assertCombiningMarkLimit", "function assertCombiningMarkLimit");
  assert.equal(read("packages/dacs-node/src/combining.ts"), "// Generated by scripts/generate-combining-guard.mjs.\n" + check);
});
