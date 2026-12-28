import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { createFsFencedSessionStore } from "../../src/agent/fencedSessionStoreFs.js";
import type {
  FencedSessionStoreV2,
  SessionPaymentAuthorizationBinding,
} from "../../src/agent/fencedSessionStore.js";
import {
  atomicWritePrivateFile,
  readPrivateFile,
} from "../../src/filesystem/privateStore.js";

const DURING_CHECK = "while the path is checked";
const BEFORE_OPEN = "between the check and the open";
const AFTER_OPEN = "between the open and the read";
const AFTER_READ = "after the bytes are read";
const POINTS = [DURING_CHECK, BEFORE_OPEN, AFTER_OPEN, AFTER_READ];
const OPENS_THE_REPLACEMENT = [DURING_CHECK, BEFORE_OPEN];

/** The change to run at one point of the next read of `path`; it runs once. */
const interruption = vi.hoisted(() => ({
  path: "",
  point: "",
  change: async (): Promise<unknown> => undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    // lstat finds the file by name first and reads its attributes second, so a
    // rename in between makes it describe a file that has just lost its name.
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      const { path, point, change } = interruption;
      if (String(args[0]) !== path || point !== DURING_CHECK) return actual.lstat(...args);
      interruption.path = "";
      const found = await actual.open(path, "r");
      try {
        await change();
        return await found.stat();
      } finally {
        await found.close();
      }
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      if (String(args[0]) !== interruption.path) return actual.open(...args);
      const { point, change } = interruption;
      interruption.path = "";
      if (point === BEFORE_OPEN) await change();
      const handle = await actual.open(...args);
      if (point === AFTER_OPEN) await change();
      if (point !== AFTER_READ) return handle;
      const readFile = handle.readFile.bind(handle);
      return Object.assign(handle, {
        readFile: async (options: Parameters<typeof readFile>[0]) => {
          const contents = await readFile(options);
          await change();
          return contents;
        },
      });
    },
  };
});

function interruptNextRead(path: string, point: string, change: () => Promise<unknown>): void {
  Object.assign(interruption, { path, point, change });
}

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "dacs-replaced-read-"));
});

afterEach(async () => {
  interruption.path = "";
  await rm(root, { recursive: true, force: true });
});

describe("sessions replaced by an ordinary writer during a read", () => {
  const now = 1;
  const sessionFile = (jobId: string) => join(root, "sessions", `${jobId}.json`);
  let reader: FencedSessionStoreV2;
  let writer: FencedSessionStoreV2;

  beforeEach(async () => {
    reader = await createFsFencedSessionStore({ dir: root });
    writer = await createFsFencedSessionStore({ dir: root });
  });

  function binding(digit: string, settlementId: string): SessionPaymentAuthorizationBinding {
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

  /** A session bound to the agreement `digit` names, with a live lease. */
  async function leasedSession(target: FencedSessionStoreV2, jobId: string, digit: string) {
    await target.create({ jobId, agreementHash: digit.repeat(64), now: 0 });
    const leased = await target.acquireLease({ jobId, owner: jobId, ttlMs: 1_000, now: 0 });
    if (!leased.ok) throw new Error(`lease refused: ${leased.reason}`);
    return leased;
  }

  for (const point of POINTS) {
    test(`a lease renewed on another job ${point} does not stop a payment binding`, async () => {
      const other = await leasedSession(writer, "j1", "1");
      const own = await leasedSession(reader, "j2", "2");
      interruptNextRead(sessionFile("j1"), point, () =>
        writer.renewLease({ jobId: "j1", leaseToken: other.lease, ttlMs: 2_000, now }));

      const bound = await reader.bindSessionAuthorization({
        jobId: "j2",
        leaseToken: own.lease,
        binding: binding("2", `demos:${"a".repeat(64)}`),
        now,
      });

      expect(bound.ok).toBe(true);
      expect(await reader.load("j1")).toMatchObject({
        status: "ok",
        record: { lease: { expiresAt: 2_001 } },
      });
    });

    test(`a settlement another job takes ${point} is still refused as a replay`, async () => {
      const settlementId = `demos:${"a".repeat(64)}`;
      const other = await leasedSession(writer, "j1", "1");
      const own = await leasedSession(reader, "j2", "2");
      interruptNextRead(sessionFile("j1"), point, () =>
        writer.bindSessionAuthorization({
          jobId: "j1",
          leaseToken: other.lease,
          binding: binding("1", settlementId),
          now,
        }));

      const replay = await reader.bindSessionAuthorization({
        jobId: "j2",
        leaseToken: own.lease,
        binding: binding("2", settlementId),
        now,
      });

      expect(replay).toMatchObject({ ok: false, reason: "settlement-replay", boundTo: "j1" });
    });

    test(`load returns one complete record when it is replaced ${point}`, async () => {
      const { lease, record: original } = await leasedSession(writer, "j1", "1");
      interruptNextRead(sessionFile("j1"), point, () =>
        writer.renewLease({ jobId: "j1", leaseToken: lease, ttlMs: 2_000, now }));

      const during = await reader.load("j1");
      const after = await reader.load("j1");

      expect(during).toEqual(
        OPENS_THE_REPLACEMENT.includes(point) ? after : { status: "ok", record: original },
      );
      expect(after).toMatchObject({ status: "ok", record: { revision: original.revision + 1 } });
    });

    test(`list returns one complete record when it is replaced ${point}`, async () => {
      const { lease, record: original } = await leasedSession(writer, "j1", "1");
      interruptNextRead(sessionFile("j1"), point, () =>
        writer.renewLease({ jobId: "j1", leaseToken: lease, ttlMs: 2_000, now }));

      const during = await reader.list();
      const after = await reader.list();

      expect(during).toEqual(OPENS_THE_REPLACEMENT.includes(point) ? after : [original]);
      expect(after).toMatchObject([{ revision: original.revision + 1 }]);
    });
  }
});

describe("unsafe files swapped in during a read", () => {
  let path: string;

  beforeEach(async () => {
    path = join(root, "state.json");
    await atomicWritePrivateFile(path, "admitted");
  });

  const unsafeReplacements: Record<string, { place: (at: string) => Promise<void>; refusal: RegExp }> = {
    "a group-writable file": {
      place: async (at) => {
        await writeFile(at, "planted", { mode: 0o600 });
        await chmod(at, 0o620);
      },
      refusal: /group\/world writable/,
    },
    "a file with a second name": {
      place: async (at) => {
        await writeFile(at, "planted", { mode: 0o600 });
        await link(at, join(root, "second-name.json"));
      },
      refusal: /has 2 hard links/,
    },
    "a symbolic link": {
      place: async (at) => {
        await writeFile(join(root, "elsewhere.json"), "planted", { mode: 0o600 });
        await symlink(join(root, "elsewhere.json"), at);
      },
      refusal: /symbolic link/,
    },
  };
  for (const [kind, { place, refusal }] of Object.entries(unsafeReplacements)) {
    test(`refuses ${kind} swapped in between the check and the open`, async () => {
      const planted = join(root, "planted");
      await place(planted);
      interruptNextRead(path, BEFORE_OPEN, () => rename(planted, path));

      await expect(readPrivateFile(path)).rejects.toThrow(refusal);
    });
  }

  test("refuses a directory swapped in between the check and the open", async () => {
    const planted = join(root, "planted");
    await mkdir(planted, { mode: 0o700 });
    interruptNextRead(path, BEFORE_OPEN, async () => {
      await rm(path);
      await rename(planted, path);
    });

    await expect(readPrivateFile(path)).rejects.toThrow(/not a regular file/);
  });

  test("refuses a file that gains a second name while it is read", async () => {
    interruptNextRead(path, AFTER_READ, () => link(path, join(root, "second-name.json")));

    await expect(readPrivateFile(path)).rejects.toThrow(/has 2 hard links/);
  });
});
