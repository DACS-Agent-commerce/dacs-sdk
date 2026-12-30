import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("a strict consumer can pass on a refusal from the public signing result", () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const consumer = mkdtempSync(join(tmpdir(), "ingress-refusal-"));
  try {
    for (const file of ["package.json", "tsconfig.json"]) {
      copyFileSync(join(root, "test/package-consumer", file), join(consumer, file));
    }
    const deps = join(consumer, "node_modules");
    mkdirSync(join(deps, "@kynesyslabs"), { recursive: true });
    symlinkSync(root, join(deps, "@kynesyslabs/dacs"), "junction");
    mkdirSync(join(deps, "@types"));
    symlinkSync(join(root, "node_modules/@types/node"), join(deps, "@types/node"), "junction");
    writeFileSync(join(consumer, "index.ts"), `
      import { refusal, signingBytesFor, type Refusal } from "@kynesyslabs/dacs/ingress/v1";
      const result = signingBytesFor({}, "Listing", () => false);
      const rejected: Refusal = result.ok ? refusal("SIGNING-RECORD-INVALID") : result;
      const stopped: false = rejected.ok;
      const code: string = rejected.error.code;
    `);
    const tsc = join(root, "node_modules/typescript/bin/tsc");
    const run = spawnSync(process.execPath, [tsc, "-p", "tsconfig.json"], {
      cwd: consumer, encoding: "utf8", timeout: 60_000,
    });
    expect(run.status, run.stdout + run.stderr).toBe(0);
  } finally {
    rmSync(consumer, { recursive: true, force: true });
  }
}, 90_000);
