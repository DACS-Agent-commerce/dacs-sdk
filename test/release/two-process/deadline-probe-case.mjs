// The first file of the deadline probe: one case that never ends by itself, with a node and a seller running.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { withHarness } from "./child-launchers.mjs";
import { controlDirectory, createCaseRegistry } from "./records.mjs";
import { PROBE_CASES } from "./case-files.mjs";

createCaseRegistry(PROBE_CASES)("stalled", () => withHarness({}, async h => {
  const kit = await h.startKit();
  writeFileSync(join(dirname(controlDirectory), "stalled.json"), JSON.stringify({ pids: [process.pid, kit.pid, h.node.pid], port: h.control.port, directory: h.directory }), { flag: "wx" });
  await new Promise(() => {});
}));
