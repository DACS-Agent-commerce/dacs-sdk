import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, test, vi } from "vitest";

import { readPrivateFile } from "../../src/filesystem/privateStore.js";

/** The owner that lstat reports for each path here instead of the real one. */
const owners = vi.hoisted(() => new Map<string, number>());

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    lstat: async (path: string) => {
      const metadata = await actual.lstat(path);
      const uid = owners.get(String(path));
      return uid === undefined ? metadata : Object.assign(metadata, { uid });
    },
  };
});

const posix = process.platform !== "win32" && typeof process.getuid === "function";
const UNMAPPED_UID = 65534;
const roots: string[] = [];

afterEach(async () => {
  owners.clear();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

test.runIf(posix)("names the owner it found and the owners it accepts", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "dacs-store-owner-")));
  roots.push(root);
  const uid = process.getuid!();
  const refusal = async () => readPrivateFile(join(root, "state.json")).then(() => "", (error: Error) => error.message);

  // A rootless container without a mapping for the owner of its root directory.
  owners.set("/", UNMAPPED_UID);
  expect(await refusal()).toContain(
    `path component has an unsafe owner: / is owned by uid ${UNMAPPED_UID}, but only root or uid ${uid} (this process) may own it`);

  owners.clear();
  owners.set(root, UNMAPPED_UID);
  expect(await refusal()).toContain(
    `path component has an unsafe owner: ${root} is owned by uid ${UNMAPPED_UID}, but only uid ${uid} (this process) may own it`);
});
