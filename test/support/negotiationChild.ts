import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { DurableRfqLifecycleRole, OpenDurableRfqLifecycleInput } from "../../src/negotiate/index.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

export type ChildMove =
  | { receive: unknown }
  | { send: "accept"; number: number }
  | { send: "offer" | "counter"; number: number; amount: string };

/** One side of a negotiation and everything it does, in order. A move that is done already is not done again. */
export interface ChildWork {
  dir: string;
  role: DurableRfqLifecycleRole;
  /** 32 bytes of a fixed test key. */
  seed: number[];
  claim: string;
  input: OpenDurableRfqLifecycleInput;
  now: number;
  moves: ChildMove[];
  /** The process kills itself right after this step; the first step is 1. */
  stopAfter?: number;
}

export interface ChildAnswer {
  /** Every save, signature and sending of this process. */
  steps: string[];
  status: string;
  turnCount: number;
  agreed?: string;
  numberGiven: number;
  drafts: number;
  numbers: number[];
}

/** Runs one side in its own process. Without an answer the process was killed by `signal`. */
export function runNegotiationChild(
  work: ChildWork,
): Promise<{ signal: NodeJS.Signals | null; answer?: ChildAnswer }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      "--no-warnings",
      "--loader",
      join(ROOT, "test/fixtures/wire-typescript-loader.mjs"),
      join(ROOT, "test/fixtures/negotiation-child.ts"),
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

/** The lines the processes left in `sent` or `signed`. */
export async function linesOf(dir: string, name: "sent" | "signed"): Promise<string[]> {
  return (await readFile(join(dir, name), "utf8")).split("\n").filter((line) => line !== "");
}
