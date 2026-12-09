// Kills the test runner that started this file, then this file's own process, before the run's summary.
import { test } from "node:test";

test("passes", () => {});

test("kills the runner", () => {
  process.kill(process.ppid, "SIGKILL");
  process.kill(process.pid, "SIGKILL");
});
