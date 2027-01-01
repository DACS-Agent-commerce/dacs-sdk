import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

const key = { chainIdentity: "test-chain", wallet: "0xabc" };

// A lost lease carries its code in both builds: without it a held write would wait without end.
for (const phaseOneWire of [false, true]) {
  const name = phaseOneWire ? "two-sided" : "ordinary";
  it.each(["memory", "disk"])(name + " %s journal classifies a released lease for held writes", async store => {
    vi.resetModules();
    vi.doMock("../../src/wire/revision.js", () => ({ phaseOneWire }));
    const { createInMemoryDemosWriteJournal, isDemosWriteLeaseLost } =
      await import("../../src/substrate/demosWriteJournal.js");
    const dir = await mkdtemp(join(tmpdir(), "lease-revision-"));
    try {
      const journal = store === "memory" ? createInMemoryDemosWriteJournal() :
        await (await import("../../src/substrate/demosWriteJournalFs.js")).createFsDemosWriteJournal({ dir });
      const lease = await journal.acquire(key);
      const check = async () => {
        const error: unknown = await lease.assertCurrent().catch(reason => reason);
        expect(error).toBeInstanceOf(Error);
        expect(Object.hasOwn(error as Error, "code")).toBe(true);
        expect(isDemosWriteLeaseLost(error)).toBe(true);
      };
      if (store === "disk") {
        const locks = join(dir, "locks");
        const lock = (await readdir(locks)).find(entry => entry.endsWith(".lock"))!;
        await rm(join(locks, lock), { recursive: true });
        await check();
      }
      await lease.release();
      await check();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
}
