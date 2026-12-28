import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { createFsFencedSessionStore } from "../../src/agent/fencedSessionStoreFs.js";
import type {
  FencedSessionStoreV2,
  SessionLeaseToken,
  SessionPaymentAuthorizationBinding,
} from "../../src/agent/fencedSessionStore.js";
import {
  atomicWritePrivateFile,
  exclusiveWritePrivateFile,
  readPrivateFile,
} from "../../src/filesystem/privateStore.js";
import { childHolds, runPrivateStoreChild } from "../support/privateStoreChild.js";

// exclusiveWritePrivateFile commits with link(temporary, path) and then removes
// the temporary name. A process killed in between leaves a complete file with
// two names; the next read of that file finishes the publication.

const SLOW_DISK_TIMEOUT_MS = 120_000;
const CHILDREN_AT_A_TIME = 4;
const RANDOM_HEX = "5e".repeat(24);
const TEXT = JSON.stringify({ published: "in full" });

/** `lstat` of `path` reports `values` in place of the real ones. */
const reported = vi.hoisted((): { path: string; values: { uid?: number; nlink?: number } } => ({ path: "", values: {} }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      const metadata = await actual.lstat(...args);
      return String(args[0]) === reported.path ? Object.assign(metadata, reported.values) : metadata;
    },
  };
});

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "dacs-interrupted-publication-"));
});

afterEach(async () => {
  reported.path = "";
  vi.useRealTimers();
  await rm(root, { recursive: true, force: true });
});

const temporaryNameOf = (path: string) => join(dirname(path), `.${basename(path)}.${RANDOM_HEX}.tmp`);

/** Gives the finished file at `path` the second name that a writer killed after its link leaves. */
async function leaveTemporaryName(path: string): Promise<void> {
  await link(path, temporaryNameOf(path));
}

async function storeFolder(name: string): Promise<string> {
  const folder = join(root, name);
  await mkdir(folder, { mode: 0o700 });
  return folder;
}

/** Runs `check` for the steps 1 to `count`, a few at a time, and returns the results in step order. */
async function forEachStep<T>(count: number, check: (step: number) => Promise<T>): Promise<T[]> {
  const results: T[] = [];
  let next = 1;
  await Promise.all(Array.from({ length: CHILDREN_AT_A_TIME }, async () => {
    while (next <= count) {
      const step = next;
      next += 1;
      results[step - 1] = await check(step);
    }
  }));
  return results;
}

/** Runs `operation` under fake timers, skipping its waits, and returns its result and how long it waited. */
async function withoutWaiting<T>(
  operation: () => Promise<T>,
): Promise<{ value?: T; error?: unknown; waitedMs: number }> {
  vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
  const started = Date.now();
  let settled = false;
  const outcome = operation().then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  ).finally(() => { settled = true; });
  while (!settled) {
    if (vi.getTimerCount() > 0) await vi.runOnlyPendingTimersAsync();
    else await new Promise<void>((resolve) => setImmediate(resolve));
  }
  const waitedMs = Date.now() - started;
  vi.useRealTimers();
  return { ...(await outcome), waitedMs };
}

describe("a publication interrupted by a kill", () => {
  test("a save killed after any of its filesystem steps leaves no file or one that reads in full", async () => {
    const whole = await runPrivateStoreChild({
      operation: "save", path: join(await storeFolder("whole"), "record.json"), text: TEXT,
    });
    const steps = whole.answer?.steps ?? [];
    const linkStep = steps.findIndex((step) => step.startsWith("link ")) + 1;
    expect(whole.answer?.error).toBeUndefined();
    expect(linkStep).toBeGreaterThan(0);

    const results = await forEachStep(steps.length, async (stopAfter) => {
      const path = join(await storeFolder(`kill-${stopAfter}`), "record.json");
      const { signal } = await runPrivateStoreChild({ operation: "save", path, text: TEXT, stopAfter });
      if (stopAfter < linkStep) {
        await expect(readPrivateFile(path)).rejects.toMatchObject({ code: "ENOENT" });
        await exclusiveWritePrivateFile(path, TEXT);
      }
      const read = await readPrivateFile(path).catch(String);
      const { nlink } = await lstat(path);
      await atomicWritePrivateFile(path, "next");
      return { signal, read, nlink, next: await readPrivateFile(path) };
    });

    expect(results).toEqual(steps.map(() => ({ signal: "SIGKILL", read: TEXT, nlink: 1, next: "next" })));
  }, SLOW_DISK_TIMEOUT_MS);

  test("a clean-up killed after any of its filesystem steps is finished by the next read", async () => {
    const plant = async (folder: string) => {
      const path = join(await storeFolder(folder), "record.json");
      await writeFile(path, TEXT, { mode: 0o600 });
      await leaveTemporaryName(path);
      return path;
    };
    const whole = await runPrivateStoreChild({ operation: "read", path: await plant("whole") });
    expect(whole.answer).toMatchObject({ text: TEXT });
    const steps = whole.answer?.steps ?? [];
    // The published name is made durable before the other name goes, and the removal after it.
    expect(steps.filter((step) => /^(?:handle\.sync|unlink) /u.test(step))).toEqual([
      "handle.sync whole", `unlink ${basename(temporaryNameOf("record.json"))}`, "handle.sync whole",
    ]);

    const results = await forEachStep(steps.length, async (stopAfter) => {
      const path = await plant(`kill-${stopAfter}`);
      const { signal } = await runPrivateStoreChild({ operation: "read", path, stopAfter });
      return { signal, read: await readPrivateFile(path).catch(String), names: await readdir(dirname(path)) };
    });

    expect(results).toEqual(steps.map(() => ({ signal: "SIGKILL", read: TEXT, names: ["record.json"] })));
  }, SLOW_DISK_TIMEOUT_MS);
});

describe("a publication whose writer is alive but slow", () => {
  test("a save held after any step from its link on succeeds when a reader finishes it first", async () => {
    const whole = await runPrivateStoreChild({
      operation: "save", path: join(await storeFolder("whole"), "record.json"), text: TEXT,
    });
    const steps = whole.answer?.steps ?? [];
    const linkStep = steps.findIndex((step) => step.startsWith("link ")) + 1;
    const heldSteps = steps.length - linkStep + 1;

    const results = await forEachStep(heldSteps, async (step) => {
      const path = join(await storeFolder(`hold-${step}`), "record.json");
      const holdFile = join(root, `held-${step}`);
      const saving = runPrivateStoreChild({
        operation: "save", path, text: TEXT, stopAfter: linkStep + step - 1, holdFile,
      });
      await childHolds(holdFile);
      const read = await readPrivateFile(path).catch(String);
      await rm(holdFile);
      const { answer } = await saving;
      return { read, saveError: answer?.error, names: await readdir(dirname(path)) };
    });

    expect(results).toEqual(Array.from({ length: heldSteps }, () => ({
      read: TEXT, saveError: undefined, names: ["record.json"],
    })));
  }, SLOW_DISK_TIMEOUT_MS);

  test("a reader held during its clean-up reads the file when the writer removes the name first", async () => {
    const path = join(await storeFolder("whole"), "record.json");
    await writeFile(path, TEXT, { mode: 0o600 });
    await leaveTemporaryName(path);
    const { answer } = await runPrivateStoreChild({ operation: "read", path });
    const steps = answer?.steps ?? [];
    const listed = steps.findIndex((step) => step.startsWith("readdir ")) + 1;
    const removed = steps.findIndex((step) => step.startsWith("unlink ")) + 1;
    expect(removed).toBeGreaterThan(listed);

    const results = await forEachStep(removed - listed, async (step) => {
      const racedPath = join(await storeFolder(`hold-${step}`), "record.json");
      await writeFile(racedPath, TEXT, { mode: 0o600 });
      await leaveTemporaryName(racedPath);
      const holdFile = join(root, `held-${step}`);
      const reading = runPrivateStoreChild({
        operation: "read", path: racedPath, stopAfter: listed + step - 1, holdFile,
      });
      await childHolds(holdFile);
      await rm(temporaryNameOf(racedPath));
      await rm(holdFile);
      const raced = await reading;
      return { text: raced.answer?.text, error: raced.answer?.error };
    });

    expect(results).toEqual(Array.from({ length: removed - listed }, () => ({ text: TEXT, error: undefined })));
  }, SLOW_DISK_TIMEOUT_MS);
});

describe("recognising the temporary name", () => {
  let path: string;

  beforeEach(async () => {
    path = join(await storeFolder("store"), "record.json");
    await writeFile(path, TEXT, { mode: 0o600 });
  });

  test("a leftover is removed once, after the 315 ms retry budget, and later reads do not wait", async () => {
    await leaveTemporaryName(path);

    expect(await withoutWaiting(() => readPrivateFile(path))).toEqual({ value: TEXT, waitedMs: 315 });
    expect(await readdir(dirname(path))).toEqual(["record.json"]);
    expect(await withoutWaiting(() => readPrivateFile(path))).toEqual({ value: TEXT, waitedMs: 0 });
  });

  const secondNames: Record<string, { add: () => Promise<unknown>; links?: number }> = {
    "a name in no temporary form": { add: () => link(path, join(dirname(path), "alias.json")) },
    "the temporary name of another file": { add: () => link(path, temporaryNameOf(join(dirname(path), "other.json"))) },
    "a temporary name with too few random digits": {
      add: () => link(path, join(dirname(path), `.record.json.${RANDOM_HEX.slice(2)}.tmp`)),
    },
    "a temporary name with uppercase random digits": {
      add: () => link(path, join(dirname(path), `.record.json.${RANDOM_HEX.toUpperCase()}.tmp`)),
    },
    "a temporary name with something after it": { add: () => link(path, `${temporaryNameOf(path)}.bak`) },
    "its temporary name in another directory": {
      add: async () => link(path, join(await storeFolder("elsewhere"), basename(temporaryNameOf(path)))),
    },
    "its temporary name on another file, and an unrelated second name": {
      add: async () => {
        await writeFile(temporaryNameOf(path), TEXT, { mode: 0o600 });
        await link(temporaryNameOf(path), join(root, "other.json"));
        await link(path, join(root, "alias.json"));
      },
    },
    "its temporary name, but a mode the writer does not set": {
      add: async () => { await leaveTemporaryName(path); await chmod(path, 0o640); },
    },
    "its temporary name, but another owner": {
      add: async () => {
        await leaveTemporaryName(path);
        Object.assign(reported, { path: temporaryNameOf(path), values: { uid: (await lstat(path)).uid + 1 } });
      },
    },
    "its temporary name, but a third name that appears when it is found": {
      add: async () => {
        await leaveTemporaryName(path);
        Object.assign(reported, { path: temporaryNameOf(path), values: { nlink: 3 } });
      },
    },
    "its temporary name and a third name": {
      add: async () => { await leaveTemporaryName(path); await link(path, join(root, "alias.json")); },
      links: 3,
    },
  };
  for (const [kind, { add, links = 2 }] of Object.entries(secondNames)) {
    test(`refuses ${kind} and changes nothing`, async () => {
      await add();
      const before = await readdir(root, { recursive: true });

      const { error } = await withoutWaiting(() => readPrivateFile(path));

      expect(String(error)).toContain(`regular file has ${links} hard links; exactly one is required: ${path}`);
      expect(await readdir(root, { recursive: true })).toEqual(before);
      expect(await readFile(path, "utf8")).toBe(TEXT);
      expect((await lstat(path)).nlink).toBe(links);
    });
  }
});

describe("sessions left by a killed process", () => {
  const settlementId = `demos:${"a".repeat(64)}`;
  let store: FencedSessionStoreV2;

  beforeEach(async () => {
    store = await createFsFencedSessionStore({ dir: root });
  });

  function binding(digit: string): SessionPaymentAuthorizationBinding {
    return {
      authorizationHash: digit.repeat(64),
      fulfilmentId: digit.repeat(64),
      handoffBindingHash: digit.repeat(64),
      agreementHash: digit.repeat(64),
      paymentEvidenceHash: digit.repeat(64),
      settlementId,
      paymentPhaseIndex: 0,
      deliveryPhaseIndex: 1,
    };
  }

  /** Creates a session bound to the agreement `digit` names; returns how to bind its payment. */
  async function session(jobId: string, digit: string) {
    await store.create({ jobId, agreementHash: digit.repeat(64), now: 0 });
    let leaseToken: SessionLeaseToken | undefined;
    return async () => {
      if (leaseToken === undefined) {
        const leased = await store.acquireLease({ jobId, owner: jobId, ttlMs: 1_000, now: 0 });
        if (!leased.ok) throw new Error(`lease refused: ${leased.reason}`);
        leaseToken = leased.lease;
      }
      return store.bindSessionAuthorization({ jobId, leaseToken, binding: binding(digit), now: 1 });
    };
  }

  test("a session file with a leftover name does not stop another job's payment binding", async () => {
    await session("j1", "1");
    const bindSecond = await session("j2", "2");
    await leaveTemporaryName(join(root, "sessions", "j1.json"));

    expect(await bindSecond()).toMatchObject({ ok: true });
  }, SLOW_DISK_TIMEOUT_MS);

  test("a session file with a leftover name is listed, loaded and used by its own job", async () => {
    const bindFirst = await session("j1", "1");
    await session("j2", "2");
    await leaveTemporaryName(join(root, "sessions", "j1.json"));

    expect((await store.list()).map(({ jobId }) => jobId)).toEqual(["j1", "j2"]);
    await leaveTemporaryName(join(root, "sessions", "j1.json"));
    expect(await store.load("j1")).toMatchObject({ status: "ok", record: { jobId: "j1" } });
    await leaveTemporaryName(join(root, "sessions", "j1.json"));
    expect(await bindFirst()).toMatchObject({ ok: true });
  }, SLOW_DISK_TIMEOUT_MS);

  test("a settlement marker with a leftover name still belongs to the job that wrote it", async () => {
    const bindFirst = await session("j1", "1");
    const bindSecond = await session("j2", "2");
    expect(await bindFirst()).toMatchObject({ ok: true });
    const [marker] = await readdir(join(root, "settlements"));
    if (marker === undefined) throw new Error("no settlement marker was written");
    await leaveTemporaryName(join(root, "settlements", marker));

    expect(await bindSecond()).toMatchObject({ ok: false, reason: "settlement-replay", boundTo: "j1" });
    expect(await bindFirst()).toMatchObject({ ok: true });
  }, SLOW_DISK_TIMEOUT_MS);
});
