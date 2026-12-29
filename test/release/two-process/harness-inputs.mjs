// The only inputs a fixture run takes: no argument, and the path of the Node 20 binary. It runs on one Node version. Everything that could select another authority,
// release set, clock or run is refused by name before a file, process or port exists.
import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { NODE22_VERSION } from "../../../scripts/qualification-node20-imports.mjs";
import { cleanChildEnvironment } from "../../../scripts/qualification-mode-guard.mjs";
import { runReleaseCommand } from "../../../scripts/release-command.mjs";
import { NODE20, refuse } from "./records.mjs";

const REFUSED = /^(RELEASE_FIXTURE_|QUALIFICATION_|DACS_QUALIFICATION_|TWO_PROCESS_|DACS_RELEASE_)|(^|_)AUTHORITY(_|$)/i, VERSION_SECONDS = 20;

/** Returns `{node20}`. Rejects `harness_input_refused`, `node22_version_mismatch`, `node20_binary_missing` or `node20_version_mismatch`. */
export async function readHarnessInputs({ argv, env, nodeVersion = process.versions.node }) {
  if (argv.length) refuse("harness_input_refused", argv[0]);
  for (const name of Object.keys(env)) if (REFUSED.test(name)) refuse("harness_input_refused", name);
  if (nodeVersion !== NODE22_VERSION) refuse("node22_version_mismatch", "the fixture run needs Node " + NODE22_VERSION + ", not " + nodeVersion);
  const node20 = env.RELEASE_NODE20_BINARY;
  try {
    if (!isAbsolute(node20) || !statSync(node20).isFile()) throw Error("not a file");
    accessSync(node20, constants.X_OK);
  } catch { refuse("node20_binary_missing", "RELEASE_NODE20_BINARY"); }
  const { exitCode, stdout } = await runReleaseCommand(node20, ["--version"], { cwd: "/", env: cleanChildEnvironment(env), seconds: VERSION_SECONDS });
  if (exitCode !== 0 || stdout.trim() !== NODE20) refuse("node20_version_mismatch", stdout.trim().slice(0, 40));
  return { node20 };
}
