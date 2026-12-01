import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "vitest";

import { createInMemoryFencedSessionStore } from "../../src/agent/fencedSessionStore.js";
import { createFsFencedSessionStore } from "../../src/agent/fencedSessionStoreFs.js";
import {
  IllegalDacs5SessionTransitionError,
  type Dacs5SessionTransitionContext,
} from "../../src/agent/sessionSemantics.js";
import {
  createInMemorySessionStore,
  type SessionStore,
} from "../../src/agent/sessionStore.js";
import { createFsSessionStore } from "../../src/agent/sessionStoreFs.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const stores: Array<[string, () => Promise<SessionStore>]> = [
  ["in-memory", async () => createInMemorySessionStore()],
  ["filesystem", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dacs-dacs5-session-"));
    roots.push(dir);
    return createFsSessionStore({ dir });
  }],
];

async function phaseOf(store: SessionStore, jobId: string): Promise<string> {
  const loaded = await store.load(jobId);
  if (loaded.status !== "ok") throw new Error(`session ${jobId} is ${loaded.status}`);
  return loaded.record.phase;
}

describe.each(stores)("DACS-5 session writes (%s)", (_name, openStore) => {
  test("admits a legal walk, including pause and resume, and keeps recipe phases free", async () => {
    const store = await openStore();
    await store.create({ jobId: "recipe", phase: "created", now: 1 });
    const recipe = await store.transition({
      jobId: "recipe",
      expectedRevision: 0,
      phase: "settling",
      now: 2,
    });
    expect(recipe.ok && recipe.record.phase).toBe("settling");

    await store.create({ jobId: "dacs", phase: "draft", now: 1 });
    const steps: Array<readonly [string, Dacs5SessionTransitionContext?]> = [
      ["vet-pending"],
      ["vet-completed"],
      ["negotiate-pending"],
      ["substrate-failure-paused", { pausedFrom: "negotiate-pending" }],
      ["negotiate-pending"],
      ["negotiate-completed"],
      ["commit-pending"],
      ["commit-completed"],
      ["settle-pending"],
    ];
    let revision = 0;
    for (const [phase, dacs5] of steps) {
      const written = await store.transition({
        jobId: "dacs",
        expectedRevision: revision,
        phase,
        ...(dacs5 ? { dacs5 } : {}),
        now: revision + 2,
      });
      expect(written.ok, phase).toBe(true);
      if (written.ok) {
        expect(written.record.phase).toBe(phase);
        revision = written.record.revision;
      }
    }
    expect(await phaseOf(store, "dacs")).toBe("settle-pending");

    const aborted = await store.transition({
      jobId: "dacs",
      expectedRevision: revision,
      phase: "aborted-by-self",
      dacs5: { settlementIrreversible: false },
      now: revision + 2,
    });
    expect(aborted.ok && aborted.record.phase).toBe("aborted-by-self");
  });

  test("rejects an illegal jump and leaves the stored phase untouched", async () => {
    const store = await openStore();
    await store.create({ jobId: "j", phase: "draft", now: 1 });

    await expect(store.transition({
      jobId: "j",
      expectedRevision: 0,
      phase: "finalised",
      now: 2,
    })).rejects.toMatchObject({
      name: "IllegalDacs5SessionTransitionError",
      from: "draft",
      to: "finalised",
    });
    const loaded = await store.load("j");
    expect(loaded).toMatchObject({
      status: "ok",
      record: { phase: "draft", revision: 0, checkpoints: [] },
    });
  });

  test("rejects an invalid pausedFrom and a resume that names a different origin", async () => {
    const store = await openStore();
    await store.create({ jobId: "j", phase: "settle-pending", now: 1 });

    await expect(store.transition({
      jobId: "j",
      expectedRevision: 0,
      phase: "substrate-failure-paused",
      now: 2,
    })).rejects.toBeInstanceOf(IllegalDacs5SessionTransitionError);
    await expect(store.transition({
      jobId: "j",
      expectedRevision: 0,
      phase: "substrate-failure-paused",
      dacs5: { pausedFrom: "vet-pending" },
      now: 3,
    })).rejects.toMatchObject({ from: "settle-pending", to: "substrate-failure-paused" });
    expect(await phaseOf(store, "j")).toBe("settle-pending");

    const paused = await store.transition({
      jobId: "j",
      expectedRevision: 0,
      phase: "substrate-failure-paused",
      dacs5: { pausedFrom: "settle-pending" },
      now: 4,
    });
    expect(paused.ok && paused.record).toMatchObject({
      phase: "substrate-failure-paused",
      pausedFrom: "settle-pending",
      revision: 1,
    });

    await expect(store.transition({
      jobId: "j",
      expectedRevision: 1,
      phase: "vet-pending",
      dacs5: { pausedFrom: "vet-pending" },
      now: 5,
    })).rejects.toMatchObject({
      from: "substrate-failure-paused",
      to: "vet-pending",
    });
    const resumed = await store.transition({
      jobId: "j",
      expectedRevision: 1,
      phase: "settle-pending",
      now: 6,
    });
    expect(resumed.ok && resumed.record.phase).toBe("settle-pending");
    expect(resumed.ok && resumed.record.pausedFrom).toBeUndefined();
    expect(await phaseOf(store, "j")).toBe("settle-pending");
  });

  test("rejects a settle-stage abort after settlementIrreversible is latched", async () => {
    const store = await openStore();
    await store.create({
      jobId: "open",
      phase: "settle-pending",
      now: 1,
    });
    const reversible = await store.transition({
      jobId: "open",
      expectedRevision: 0,
      phase: "aborted-by-other",
      dacs5: { settlementIrreversible: false },
      now: 2,
    });
    expect(reversible.ok && reversible.record.phase).toBe("aborted-by-other");

    await store.create({ jobId: "latched", phase: "settle-pending", now: 1 });
    const latched = await store.transition({
      jobId: "latched",
      expectedRevision: 0,
      dacs5: { settlementIrreversible: true },
      now: 2,
    });
    expect(latched.ok && latched.record).toMatchObject({
      phase: "settle-pending",
      revision: 1,
      settlementIrreversible: true,
    });

    await expect(store.transition({
      jobId: "latched",
      expectedRevision: 1,
      phase: "aborted-by-self",
      dacs5: { settlementIrreversible: false },
      now: 3,
    })).rejects.toMatchObject({
      from: "settle-pending",
      to: "aborted-by-self",
      context: { settlementIrreversible: true },
    });
    await expect(store.transition({
      jobId: "latched",
      expectedRevision: 1,
      phase: "aborted-by-self",
      now: 4,
    })).rejects.toBeInstanceOf(IllegalDacs5SessionTransitionError);

    const forward = await store.transition({
      jobId: "latched",
      expectedRevision: 1,
      phase: "settle-completed",
      now: 5,
    });
    expect(forward.ok && forward.record).toMatchObject({
      phase: "settle-completed",
      settlementIrreversible: true,
    });
    await expect(store.transition({
      jobId: "latched",
      expectedRevision: 2,
      phase: "settle-pending",
      now: 6,
    })).rejects.toMatchObject({ from: "settle-completed", to: "settle-pending" });
    expect(await phaseOf(store, "latched")).toBe("settle-completed");
  });

  test("rejects an illegal checkpoint claim without appending the intent", async () => {
    const store = await openStore();
    await store.create({ jobId: "j", phase: "commit-pending", now: 1 });

    await expect(store.claimCheckpoint({
      jobId: "j",
      key: "settle:0",
      phase: "finalised",
      now: 2,
    })).rejects.toBeInstanceOf(IllegalDacs5SessionTransitionError);

    const loaded = await store.load("j");
    expect(loaded).toMatchObject({
      status: "ok",
      record: { phase: "commit-pending", revision: 0, checkpoints: [] },
    });

    const claimed = await store.claimCheckpoint({
      jobId: "j",
      key: "settle:0",
      phase: "commit-completed",
      now: 3,
    });
    expect(claimed.ok && claimed.record.phase).toBe("commit-completed");
    expect(claimed.ok && claimed.record.checkpoints).toHaveLength(1);
  });

  test("rejects a paused create that does not name its origin", async () => {
    const store = await openStore();
    await expect(store.create({
      jobId: "paused",
      phase: "substrate-failure-paused",
      now: 1,
    })).rejects.toBeInstanceOf(IllegalDacs5SessionTransitionError);
    expect(await store.load("paused")).toEqual({ status: "missing" });
  });
});

describe("fenced session stores enforce the same DACS-5 table", () => {
  test("in-memory fenced store rejects finalised and admits audit-pending", async () => {
    const store = createInMemoryFencedSessionStore();
    await store.create({ jobId: "j", phase: "rate-pending", now: 1 });

    await expect(store.transition({
      jobId: "j",
      expectedRevision: 0,
      phase: "finalised",
      now: 2,
    })).rejects.toMatchObject({ from: "rate-pending", to: "finalised" });
    expect(await store.load("j")).toMatchObject({
      status: "ok",
      record: { phase: "rate-pending", revision: 0 },
    });

    const admitted = await store.transition({
      jobId: "j",
      expectedRevision: 0,
      phase: "audit-pending",
      now: 3,
    });
    expect(admitted.ok && admitted.record.phase).toBe("audit-pending");
  });

  test("filesystem fenced store does not persist an illegal jump", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dacs-dacs5-fenced-"));
    roots.push(dir);
    const store = await createFsFencedSessionStore({ dir });
    await store.create({ jobId: "j", phase: "settle-pending", now: 1 });

    await expect(store.transition({
      jobId: "j",
      expectedRevision: 0,
      phase: "aborted-by-self",
      now: 2,
    })).rejects.toBeInstanceOf(IllegalDacs5SessionTransitionError);

    const reopened = await createFsFencedSessionStore({ dir });
    expect(await reopened.load("j")).toMatchObject({
      status: "ok",
      record: { phase: "settle-pending", revision: 0 },
    });
  });
});
