// One process that saves or reads one file of the shared file store, started by test/support/privateStoreChild.ts.
// argv[2] is its work as JSON. It counts the filesystem calls of the operation and, right after the call that
// `stopAfter` names, whether that call succeeded or not, kills itself or holds.
import { existsSync, writeFileSync } from "node:fs";
import fileSystem, { type FileHandle } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";

import type { ChildAnswer, ChildWork } from "../support/privateStoreChild.js";

type FileSystemCall = (...args: unknown[]) => Promise<unknown>;

const work = JSON.parse(process.argv[2] ?? "") as ChildWork;
const answer: ChildAnswer = { steps: [] };
let counting = false;

function stop(): void {
  const idle = new Int32Array(new SharedArrayBuffer(4));
  if (work.holdFile === undefined) process.kill(process.pid, "SIGKILL");
  else writeFileSync(work.holdFile, "");
  while (work.holdFile === undefined || existsSync(work.holdFile)) Atomics.wait(idle, 0, 0, 2);
}

/** Counts every call of `target[name]`; `file` is the base name behind a file handle. */
function count(target: object, name: string, file?: string): void {
  const call = Reflect.get(target, name) as FileSystemCall;
  const counted: FileSystemCall = async (...args) => {
    if (!counting) return call.apply(target, args);
    const files = file === undefined
      ? args.filter((arg) => typeof arg === "string").map((path) => basename(path))
      : [file];
    const step = answer.steps.push([file === undefined ? name : `handle.${name}`, ...files].join(" "));
    try {
      const result = await call.apply(target, args);
      if (name === "open") {
        for (const method of ["chmod", "close", "readFile", "stat", "sync", "writeFile"]) {
          count(result as FileHandle, method, files[0]);
        }
      }
      return result;
    } finally {
      if (step === work.stopAfter) stop();
    }
  };
  Object.assign(target, { [name]: counted });
}
for (const name of ["link", "lstat", "open", "readdir", "readFile", "rename", "statfs", "unlink"]) {
  count(fileSystem, name);
}
syncBuiltinESMExports();

const { exclusiveWritePrivateFile, readPrivateFile } = await import("../../src/filesystem/privateStore.js");
counting = true;
try {
  if (work.operation === "save") await exclusiveWritePrivateFile(work.path, work.text);
  else answer.text = await readPrivateFile(work.path);
} catch (error) {
  answer.error = String(error);
}
counting = false;
process.stdout.write(JSON.stringify(answer));
