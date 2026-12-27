// The file's process is killed by a signal before its test reports.
import { test } from "node:test";

test("kills its own process", () => {
  process.kill(process.pid, "SIGKILL");
});
