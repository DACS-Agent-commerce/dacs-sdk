// Passing tests in nested suites, two of them with the same name in different suites.
import { describe, test } from "node:test";

describe("outer", () => {
  describe("inner", () => {
    test("same name", () => {});
  });
  test("same name", () => {});
});

test("same name", () => {});
