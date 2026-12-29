import assert from "node:assert/strict";
import { it } from "vitest";
import { timeoutWindow } from "../../src/substrate/storageWriteTimeout.js";

it("refuses a negative closing height and accepts block zero", () => {
  const windowAt = (number: number) => timeoutWindow({
    previous: null, context: "test", close: { number, hash: "a".repeat(64) },
    isTimeout: () => false,
    remember: async () => assert.fail("unexpected listing"),
    save: async () => assert.fail("unexpected save"),
  }, "scope", 0, 0, 10, 5, detail => assert.fail(detail));
  assert.throws(() => windowAt(-1), /invalid closing block for the saved window/);
  assert.equal(windowAt(0).first, 0);
});
