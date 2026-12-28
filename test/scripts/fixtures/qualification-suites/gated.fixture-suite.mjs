// Registers its test only when QUALIFICATION_FIXTURE_REGISTER is "1"; otherwise the file runs no test.
import { test } from "node:test";

if (process.env.QUALIFICATION_FIXTURE_REGISTER === "1") {
  test("is registered", () => {});
}
