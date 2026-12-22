import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const { DACS_FIXTURE_LOAD: load, DACS_FIXTURE_SPECIFIER: specifier, DACS_FIXTURE_SKIP: skip } = process.env;

async function resolveModule(name) {
  const resolved = load === "require" ? require(name) : (await import(name)).default;
  assert.equal(typeof resolved, "string");
  return resolved;
}

if (process.env.DACS_FIXTURE_REGISTER_CHECKS === "1") {
  test("the regression runs as a local module", { skip: skip === "all" }, async () => {
    await resolveModule("./node_modules/@kynesyslabs/dacs/index.cjs");
    await resolveModule("@kynesyslabs/dacs-client");
    if (specifier) assert.equal(await resolveModule(specifier), await resolveModule(specifier));
  });
  test("the SDK loads by name", { skip: skip === "all" || skip === "one" }, async () => {
    await resolveModule("@kynesyslabs/dacs");
  });
  test("a local import stays in the tree", { skip: skip === "all" }, async () => {
    await import("./regression.fixture-regression.mjs");
  });
}
