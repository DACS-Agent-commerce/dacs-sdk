import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
const root = resolve(import.meta.dirname, "../..");
const fixture = join(root, "test/scripts/fixtures/registry-container-5c27c28");
describe("captured evidence scope", () => {
  it("lists the digest of every file, and only the two filtered files differ from it", () => {
    const readme = readFileSync(join(fixture, "README.md"), "utf8");
    const recorded = new Map([...readme.matchAll(/^- `([^`]+)`: `([0-9a-f]{64})`$/gm)].map(([, name, digest]) => [name, digest]));
    const files = readdirSync(fixture).filter(name => name !== "README.md").sort();
    expect([...recorded.keys()].sort()).toEqual(files);
    const changed = files.filter(name => createHash("sha256").update(readFileSync(join(fixture, name))).digest("hex") !== recorded.get(name));
    expect(changed).toEqual(["generated-package-lock.json", "runtime-image-inventory.json"]);
  });
  it("keeps the narrow replay free of unused future-stage scaffolding", () => {
    const result = spawnSync(process.execPath, ["node_modules/typescript/bin/tsc", "--noEmit", "--noUnusedLocals", "--module", "NodeNext",
      "--target", "ES2022", "--skipLibCheck", "--strict", "--types", "node", "test/scripts/registry-container-upstream-findings.test.ts"],
      { cwd: root, encoding: "utf8" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
  }, 30_000);
});
