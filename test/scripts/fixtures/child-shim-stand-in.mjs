import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [mode, first, second, ...args] = process.argv.slice(2);
const save = (home, extra) => writeFileSync(join(home, mode + ".json"), JSON.stringify({
  env: process.env, execArgv: process.execArgv, argv: process.argv.slice(2), ...extra,
}));
if (mode === "prepare") {
  for (const directory of [first, second]) mkdirSync(directory, { mode: 0o700 });
  save(first);
} else if (mode === "run") {
  const payload = JSON.parse(Buffer.from(first, "base64url"));
  save(payload.HOME, { payload });
  const env = { ...payload, SUDO_COMMAND: "run", SUDO_USER: "local", SUDO_UID: "1", SUDO_GID: "2" };
  const child = spawn(second, args, { stdio: "inherit", env });
  child.once("exit", code => { process.exitCode = code ?? 1; });
} else throw new Error("Unexpected shim mode");
