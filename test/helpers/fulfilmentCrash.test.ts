import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { crashFulfilmentWorker } from "./fulfilmentCrash.js";

vi.mock("node:child_process", () => ({
  spawnSync: vi.fn((_file: string, _args: string[], options: SpawnSyncOptions) => {
    writeFileSync(join(options.env!.DACS_FULFILMENT_CRASH_DIR!, "worker-stopped"), "ready");
    return { signal: "SIGKILL", error: new Error("ETIMEDOUT") };
  }),
}));

it("bounds the fulfilment worker and distinguishes a timeout from a stop at the save", async () => {
  await expect(crashFulfilmentWorker(import.meta.url, "worker", vi.fn())).rejects.toThrow("ETIMEDOUT");
  const options = vi.mocked(spawnSync).mock.calls[0]?.[2];
  expect(options?.timeout).toBe(60_000);
  expect(options?.killSignal).toBe("SIGKILL");
});
