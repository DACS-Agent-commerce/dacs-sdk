import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import type { DurableRfqLifecycleRole, OpenDurableRfqLifecycleInput } from "../../src/negotiate/index.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const CHILD = "test/fixtures/negotiation-child";

/** Puts the child and all it imports into `dir` as JavaScript, so that each process starts fast. */
export function buildNegotiationChild(dir: string): void {
  buildTestChild(dir, CHILD, "test/fixtures/negotiation-sweep");
}

export function buildTestChild(dir: string, ...entries: string[]): void {
  const build = (path: string) => {
    const target = join(dir, `${path}.js`);
    if (existsSync(target)) return;
    const { outputText } = ts.transpileModule(readFileSync(join(ROOT, `${path}.ts`), "utf8"), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    });
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, outputText);
    for (const { fileName } of ts.preProcessFile(outputText).importedFiles) {
      if (fileName.startsWith(".")) build(join(dirname(path), fileName).replace(/\.js$/, ""));
    }
  };
  entries.forEach(build);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
  symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"));
}

export type ChildMove =
  | { receive: unknown }
  | { send: "accept"; number: number }
  | { send: "abort"; number: number }
  | { send: "offer" | "counter"; number: number; amount: string }
  /** The buyer's approval of the Agreement of this time. */
  | { approve: number }
  /** The other side's signature on the Agreement of this time, made with its test key. */
  | { signedByOther: number; seed: number[]; claim: string };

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
  decline?: boolean;
  aggregateBytes?: number;
  receipt?: "indeterminate";
  loseTurns?: boolean;
  /** The signer of the Agreement fails. */
  locked?: boolean;
  /** What this side sends arrives, and no receipt ever comes back. */
  silent?: boolean;
  /** The other side refuses a stop of this side. */
  stopRefused?: boolean;
  /** What the transport says to a packet of the Agreement that arrived. */
  agreementAnswer?: "indeterminate" | "rejected";
  /** The host's price rules now: a message that was saved earlier may name no higher price. */
  most?: number;
  /** The process kills itself right after this step; the first step is 1. */
  stopAfter?: number;
}

export interface ChildAnswer {
  /** Every save, signature and sending of this process. */
  steps: string[];
  status: string;
  turnCount: number;
  agreed?: string;
  /** First arrival of the saved proposal. */
  arrivedAt?: number;
  numberGiven: number;
  drafts: number;
  /** Signatures on the finished Agreement. */
  signatures: number;
  refusal?: { code: string; sentence: string; reason: string };
  terminalReason?: string;
  failureReason?: string;
  proposalStatus?: string;
  delivery?: { state: string };
  numbers: number[];
}

/** Runs one side in its own process from the files in `built`. Without an answer it was killed by `signal`. */
export function runNegotiationChild(
  built: string,
  work: ChildWork,
): Promise<{ signal: NodeJS.Signals | null; answer?: ChildAnswer }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(built, `${CHILD}.js`), JSON.stringify(work)], {
      stdio: ["ignore", "pipe", "pipe"],
    });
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

/** Durable events saved by the child processes. */
export async function linesOf(dir: string, name: "sent" | "signed" | "submitted" | "proofs"): Promise<string[]> {
  return (await readFile(join(dir, name), "utf8")).split("\n").filter((line) => line !== "");
}
