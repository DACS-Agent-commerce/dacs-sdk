import { connect } from "node:net";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// The suite has one worker. Node sets its test context after launching the runner.
if (process.env.NODE_TEST_CONTEXT) {
  const { NODE_TEST_CONTEXT, NODE_TEST_WORKER_ID, ...env } = process.env;
  if (NODE_TEST_WORKER_ID !== undefined && NODE_TEST_WORKER_ID !== "1") throw Error("Unexpected test worker");
  const line = JSON.stringify({ specifier: "local", parent: "test/local.test.mjs", resolved: "local.mjs" });
  if (existsSync("refuse")) writeFileSync(process.env.DACS_QUALIFICATION_RECORDER_FAILURE, "", { flag: "wx" });
  writeFileSync(join(process.env.HOME, "runner.json"), JSON.stringify(env));
  const socket = connect(process.env.DACS_QUALIFICATION_RESOLUTION_SOCKET);
  socket.on("connect", () => socket.end(existsSync("partial") ? line : line + "\n"));
}
