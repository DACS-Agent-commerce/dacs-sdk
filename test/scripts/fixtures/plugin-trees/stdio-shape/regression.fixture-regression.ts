import assert from "node:assert/strict";
import { test } from "node:test";

await test("the regression runs as a local module", () => {
  assert.ok(import.meta.url.startsWith("file:"));
});
