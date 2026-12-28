import assert from "node:assert/strict";
import { test } from "node:test";

await test("the regression runs as a local module", async () => {
  const specifier = process.env.DACS_FIXTURE_SPECIFIER ?? "@kynesyslabs/dacs-seller";
  const sdk = await import(specifier);
  assert.ok(sdk);
});
