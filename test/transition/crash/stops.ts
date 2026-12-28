import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import type { openPilot } from "../../adapters/store/sqlite/pilot/commit.js";

/** The points every successful pilot call passes, in order, between taking the writer lock and COMMIT. */
export const points = [
  "C1", // The writer lock is held and nothing has been read.
  "C2", // The action has succeeded and its rows are staged. The stored sequence is unchanged.
  "C3", // The stored sequence is advanced, still uncommitted.
  "C4", // The pending counter file exists and is empty.
  "C5", // The pending counter file is written and synced.
  "C6", // The pending file has replaced the published counter.
  "C7", // The counter's directory is synced and COMMIT has not started.
] as const;
export type Point = typeof points[number];

/**
 * Runs one synchronous pilot call and reports each point as the call reaches it. Returns or throws what the call does.
 * The pilot itself is untouched: its handle and the file functions it publishes with are wrapped until the call ends.
 */
export function watch<T>(db: ReturnType<typeof openPilot>, call: () => T, reached: (point: Point) => void): T {
  const { exec, prepare } = db;
  const { openSync, fsyncSync, renameSync } = fs;
  let renamed = false;

  function install(handle: object, files: object) {
    Object.assign(db, handle);
    Object.assign(fs, files);
    syncBuiltinESMExports();
  }

  install({
    exec(sql: string) {
      exec.call(db, sql);
      if (sql === "BEGIN IMMEDIATE") reached("C1");
    },
    prepare(sql: string) {
      if (sql === "UPDATE pilot_meta SET seq=?") reached("C2");
      return prepare.call(db, sql);
    },
  }, {
    openSync(...args: Parameters<typeof openSync>) {
      const pending = args[1] === "wx";
      if (pending) reached("C3");
      const file = openSync(...args);
      if (pending) reached("C4");
      return file;
    },
    fsyncSync(file: number) {
      fsyncSync(file);
      reached(renamed ? "C7" : "C5");
    },
    renameSync(...args: Parameters<typeof renameSync>) {
      renameSync(...args);
      renamed = true;
      reached("C6");
    },
  });
  try {
    return call();
  } finally {
    install({ exec, prepare }, { openSync, fsyncSync, renameSync });
  }
}
