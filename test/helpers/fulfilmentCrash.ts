import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { onTestFinished } from "vitest";

/** Run just this test in a disposable worker. Only the parent returns to reopen the stores. */
export async function crashFulfilmentWorker(
  file: string,
  name: string,
  exercise: (dir: string, crash: () => never) => Promise<void>,
): Promise<string> {
  const childDir = process.env.DACS_FULFILMENT_CRASH_DIR;
  const marker = "worker-stopped";
  if (childDir) {
    await exercise(childDir, () => {
      writeFileSync(join(childDir, marker), "ready", { flag: "wx" });
      process.kill(process.pid, "SIGKILL");
      throw new Error("worker still running");
    });
    throw new Error("worker did not reach the save");
  }
  const directory = await mkdtemp(join(tmpdir(), "dacs-fulfilment-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const run = spawnSync(process.execPath, [
    "node_modules/vitest/vitest.mjs", "run", fileURLToPath(file), "-t", name, "--pool=threads", "--no-cache",
  ], {
    env: { ...process.env, DACS_FULFILMENT_CRASH_DIR: directory },
    encoding: "utf8",
    timeout: 60_000,
    killSignal: "SIGKILL",
  });
  if (run.error || run.signal !== "SIGKILL" || !existsSync(join(directory, marker))) {
    throw new Error(`Worker did not stop at the save: ${run.error ?? run.stdout + run.stderr}`);
  }
  return directory;
}
