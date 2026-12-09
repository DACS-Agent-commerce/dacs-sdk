// One test for each outcome the qualification reporter writes.
import { test } from "node:test";

test("passes", () => {});
test("is skipped", { skip: true }, () => {});
test("is left todo", { todo: true }, () => {});
test("fails", () => {
  throw new Error("this test fails on purpose");
});
test("returns before its subtest ends", (t) => {
  // The parent returns at once, so the runner cancels the subtest that never settles.
  t.test("is cancelled", () => new Promise(() => {}));
});
