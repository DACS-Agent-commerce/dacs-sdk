// One test for each outcome the qualification reporter writes.
import { test } from "node:test";

test("passes", () => {});
test("is skipped", { skip: true }, () => {});
test("is left todo", { todo: true }, () => {});
test("fails", () => {
  throw new Error("this test fails on purpose");
});
test("returns before its subtest ends", (t) => {
  // Fail the parent explicitly so cancellation does not depend on whether the runner waits for subtests.
  t.test("is cancelled", () => new Promise(() => {}));
  throw new Error("the parent fails before its subtest ends");
});
