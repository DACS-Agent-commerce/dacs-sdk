// Every test passes, then the file's process exits with code 3.
import { test } from "node:test";

test("passes", () => {});

process.on("exit", () => {
  process.exitCode = 3;
});
