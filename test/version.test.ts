import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import {
  DACS_MVP_TARGET,
  DACS_STANDARD_PIN,
  FIXED_PRICE_X402_STANDARD_REVISION,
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

  it("tests demosdk at the floor of its published peer range", async () => {
    // The compatibility workflow resolves its newest-in-range leg from the
    // peer range and its locked leg from package-lock.json.
    const packageJson = await import("../package.json", { with: { type: "json" } });
    const peer = packageJson.default.peerDependencies["@kynesyslabs/demosdk"];
    const lock = await import("../package-lock.json", { with: { type: "json" } });
    const floor = peer.match(/^\^(\d+\.\d+\.\d+)$/);
    expect(floor).not.toBeNull();
    expect(packageJson.default.devDependencies["@kynesyslabs/demosdk"]).toBe(peer);
    expect(lock.default.packages["node_modules/@kynesyslabs/demosdk"].version).toBe(floor?.[1]);
  });

  it("documents the published demosdk peer range in SECURITY.md", async () => {
    const packageJson = await import("../package.json", { with: { type: "json" } });
    const peer = packageJson.default.peerDependencies["@kynesyslabs/demosdk"];
    const security = await readFile(new URL("../SECURITY.md", import.meta.url), "utf8");
    expect(security).toContain(`peerDependencies: { "@kynesyslabs/demosdk": "${peer}" }`);
  });

  it("limits compatibility PR runs to workflow or dependency changes", async () => {
    const workflow = await readFile(new URL("../.github/workflows/demosdk-compat.yml", import.meta.url), "utf8");
    const paths = workflow.match(/  pull_request:\n    paths:\n([\s\S]*?)\n\npermissions:/)?.[1];
    expect(paths?.trim().split("\n").map((line) => line.trim())).toEqual([
      '- ".github/workflows/demosdk-compat.yml"', '- "package.json"', '- "package-lock.json"',
    ]);
    expect(workflow).not.toContain("ordinary CI never compiles");
    expect(workflow).toContain("update the matrix entry here too");
  });

  it("keeps runtime and template version literals aligned with workspace package versions", async () => {
    const source = (relativePath: string) =>
      readFile(new URL(relativePath, import.meta.url), "utf8");
    const literal = (text: string, declaration: string) => {
      const matches = [
        ...text.matchAll(new RegExp(`^${declaration} = "([^"]+)";$`, "gm")),
      ];
      expect(matches, declaration).toHaveLength(1);
      return matches[0]?.[1];
    };
    const [sdk, generator, offlineTemplate, liveTemplate] = await Promise.all([
      source("../src/version.ts").then((text) => literal(text, "export const VERSION")),
      source("../packages/create-dacs-agent/src/index.ts").then((text) =>
        literal(text, "export const CREATE_DACS_AGENT_VERSION")),
      source("../packages/create-dacs-agent/src/templates.ts").then((text) =>
        literal(text, "const SDK_VERSION")),
      source("../packages/create-dacs-agent/src/liveTemplates.ts").then((text) =>
        literal(text, "const SDK_VERSION")),
    ]);
    const manifests = await Promise.all(
      [
        "../package.json",
        "../packages/dacs-node/package.json",
        "../packages/dacs-client/package.json",
        "../packages/dacs-seller/package.json",
        "../packages/create-dacs-agent/package.json",
      ].map(async (relativePath) =>
        JSON.parse(await source(relativePath)) as { name: string; version: string },
      ),
    );
    const packageVersions = manifests.map((manifest) => manifest.version);
    const packageVersion = packageVersions[0];
    expect(packageVersions, manifests.map((manifest) => `${manifest.name}@${manifest.version}`).join(", "))
      .toEqual(manifests.map(() => packageVersion));
    expect({
      "src/version.ts VERSION": sdk,
      "create-dacs-agent CREATE_DACS_AGENT_VERSION": generator,
      "templates.ts SDK_VERSION": offlineTemplate,
      "liveTemplates.ts SDK_VERSION": liveTemplate,
    }).toEqual({
      "src/version.ts VERSION": packageVersion,
      "create-dacs-agent CREATE_DACS_AGENT_VERSION": packageVersion,
      "templates.ts SDK_VERSION": packageVersion,
      "liveTemplates.ts SDK_VERSION": packageVersion,
    });
  });
});
