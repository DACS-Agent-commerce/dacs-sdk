import { spawn } from "node:child_process";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { vi } from "vitest";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

/** What one child process does with the shared file store. */
export type ChildWork = ({ operation: "save"; text: string } | { operation: "read" }) & {
  path: string;
  /** Stop right after this filesystem call of the operation; the first call is 1. */
  stopAfter?: number;
  /** Stop by holding until this file, which the child creates, is removed. Without it the child kills itself. */
  holdFile?: string;
};

export interface ChildAnswer {
  /** Every filesystem call of the operation, with the base names it was given. */
  steps: string[];
  text?: string;
  error?: string;
}

export interface FinishedChild {
  signal: NodeJS.Signals | null;
  /** Absent when the child was killed. */
  answer?: ChildAnswer;
}

/** Runs `work` in its own Node process. Rejects when the child ends without an answer and without being killed. */
export function runPrivateStoreChild(work: ChildWork): Promise<FinishedChild> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      "--no-warnings",
      "--loader",
      join(ROOT, "test/fixtures/wire-typescript-loader.mjs"),
      join(ROOT, "test/fixtures/private-store-child.ts"),
      JSON.stringify(work),
    ], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let errors = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { errors += chunk; });
    child.once("error", reject);
    child.once("close", (_code, signal) => {
      if (signal !== null) resolve({ signal });
      else if (output === "") reject(new Error(`child gave no answer: ${errors}`));
      else resolve({ signal, answer: JSON.parse(output) as ChildAnswer });
    });
  });
}

/** Resolves once a child started with this `holdFile` holds. */
export function childHolds(holdFile: string): Promise<void> {
  return vi.waitFor(() => access(holdFile), { timeout: 30_000, interval: 5 });
}
