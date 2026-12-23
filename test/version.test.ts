import { readFile } from "node:fs/promises";

import { parse } from "yaml";
import { describe, expect, it } from "vitest";

import {
  DACS_MVP_TARGET,
  DACS_STANDARD_PIN,
  FIXED_PRICE_X402_STANDARD_REVISION,
  VERSION,
} from "../src/index.js";

describe("public version metadata", () => {
  it("separates the SDK product target from the Standard oracle pin", () => {
    expect(DACS_MVP_TARGET).toBe("0.1");
    expect(DACS_STANDARD_PIN).toMatch(/^[0-9a-f]{40}$/);
    expect(FIXED_PRICE_X402_STANDARD_REVISION).toBe(DACS_STANDARD_PIN);
  });

  it("matches the immutable default used by the vector sync", async () => {
    const syncScript = await readFile(
      new URL("../scripts/sync-vectors.mjs", import.meta.url),
      "utf8",
    );

    expect(syncScript).toContain(
      `process.env.DACS_STANDARD_REF || "${DACS_STANDARD_PIN}"`,
    );
  });

  it("pins the demosdk peer, development dependency and lock to one exact release", async () => {
    const packageJson = await import("../package.json", { with: { type: "json" } });
    const peer = packageJson.default.peerDependencies["@kynesyslabs/demosdk"];
    const lock = await import("../package-lock.json", { with: { type: "json" } });
    expect(peer).toMatch(/^\d+\.\d+\.\d+$/);
    expect(packageJson.default.devDependencies["@kynesyslabs/demosdk"]).toBe(peer);
    expect(lock.default.packages["node_modules/@kynesyslabs/demosdk"].version).toBe(peer);
  });

  it("documents the exact demosdk peer in SECURITY.md", async () => {
    const packageJson = await import("../package.json", { with: { type: "json" } });
    const peer = packageJson.default.peerDependencies["@kynesyslabs/demosdk"];
    const security = await readFile(new URL("../SECURITY.md", import.meta.url), "utf8");
    expect(security).toContain(`peerDependencies: { "@kynesyslabs/demosdk": "${peer}" }`);
  });

  it("runs the demosdk compatibility workflow on pull requests that change source, tests, type configuration or dependencies", async () => {
    const workflow = parse(
      await readFile(new URL("../.github/workflows/demosdk-compat.yml", import.meta.url), "utf8"),
    ) as { on: { pull_request: { paths: string[] } } };
    expect(workflow.on.pull_request.paths).toEqual([
      ".github/workflows/demosdk-compat.yml",
      "package.json",
      "package-lock.json",
      "tsconfig*.json",
      "src/**",
      "test/**",
      "packages/dacs-client/**",
      "packages/dacs-node/**",
    ]);
  });

  it("keeps the package.json Standard revision equal to the exported Standard pin", async () => {
    const packageJson = await import("../package.json", { with: { type: "json" } });
    expect(packageJson.default.dacs.standardRevision).toBe(DACS_STANDARD_PIN);
  });

  it("gives every package, internal pin, lock entry, version constant and the planned release one version", async () => {
    const read = (path: string) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
    type Manifest = { name: string; version: string } & Record<string, Record<string, string> | undefined>;
    const policy = JSON.parse(await read("scripts/release-policy.json")) as {
      plannedVersion: string;
      packages: { name: string; directory: string }[];
    };
    const lock = JSON.parse(await read("package-lock.json")) as { version: string; packages: Record<string, Manifest> };
    const names = policy.packages.map(({ name }) => name);
    const found: Record<string, string | undefined> = {
      "planned release": policy.plannedVersion,
      "package-lock.json": lock.version,
    };
    const collect = (label: string, manifest: Manifest) => {
      found[label] = manifest.version;
      for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
        for (const name of names) {
          const pin = manifest[section]?.[name];
          if (pin !== undefined) found[`${label} ${section} ${name}`] = pin;
        }
      }
    };
    for (const { name, directory } of policy.packages) {
      const path = directory === "." ? "" : directory;
      collect(name, JSON.parse(await read(`${directory}/package.json`)) as Manifest);
      collect(`${name} in the lock`, lock.packages[path]!);
    }
    for (const [file, constant] of [
      ["index.ts", "export const CREATE_DACS_AGENT_VERSION"],
      ["templates.ts", "const SDK_VERSION"],
      ["liveTemplates.ts", "const SDK_VERSION"],
    ] as const) {
      const source = await read(`packages/create-dacs-agent/src/${file}`);
      found[`create-dacs-agent ${file}`] = source.split("\n").find((line) => line.startsWith(`${constant} = "`))?.split('"')[1];
    }
    expect(names).toHaveLength(5);
    expect(found).toEqual(Object.fromEntries(Object.keys(found).map((label) => [label, VERSION])));
  });
});
