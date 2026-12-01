import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const requireFromRepo = createRequire(join(repoRoot, "package.json"));

/** Workspace packages whose public exports must be ESM-only. */
const WORKSPACE_PACKAGES = [
  { directory: ".", name: "@kynesyslabs/dacs" },
  { directory: "packages/dacs-node", name: "@kynesyslabs/dacs-node" },
  { directory: "packages/dacs-client", name: "@kynesyslabs/dacs-client" },
  { directory: "packages/dacs-seller", name: "@kynesyslabs/dacs-seller" },
  { directory: "packages/create-dacs-agent", name: "create-dacs-agent" },
] as const;

const ALLOWED_CONDITIONS = new Set(["import", "types"]);

/**
 * One concrete subpath for each wildcard export. `require()` of the pattern
 * key itself is not a package load; the failure contract is about specifiers
 * a caller can actually pass.
 */
const WILDCARD_SPECIFIERS = [
  "@kynesyslabs/dacs-seller/src/index.mjs",
  "@kynesyslabs/dacs-seller/src/host.mjs",
] as const;

interface PackageManifest {
  readonly name: string;
  readonly exports: Record<string, unknown>;
}

function readManifest(directory: string): PackageManifest {
  return JSON.parse(readFileSync(join(repoRoot, directory, "package.json"), "utf8")) as PackageManifest;
}

function assertEsmOnly(value: unknown, path: string): void {
  expect(value, path).toEqual(expect.any(Object));
  expect(Array.isArray(value), path).toBe(false);
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  expect(keys.length, path).toBeGreaterThan(0);
  if (keys.every((key) => key.startsWith("."))) {
    for (const key of keys) assertEsmOnly(record[key], `${path} ${key}`);
    return;
  }
  expect(keys.some((key) => key.startsWith(".")), path).toBe(false);
  expect(keys, path).toContain("import");
  for (const key of keys) {
    expect(ALLOWED_CONDITIONS.has(key), `${path} condition ${key}`).toBe(true);
    expect(record[key], `${path} ${key}`).toEqual(expect.stringMatching(/^\.\//));
  }
}

function publicSpecifiers(name: string, exportsMap: Record<string, unknown>): string[] {
  return Object.keys(exportsMap)
    .filter((key) => !key.includes("*"))
    .map((key) => (key === "." ? name : `${name}${key.slice(1)}`));
}

function requireCode(specifier: string): string {
  try {
    requireFromRepo(specifier);
    return "LOADED";
  } catch (error) {
    return error instanceof Error && "code" in error && typeof error.code === "string"
      ? error.code
      : "UNKNOWN";
  }
}

describe("workspace packages are ESM-only", () => {
  const manifests = WORKSPACE_PACKAGES.map(({ directory, name }) => {
    const manifest = readManifest(directory);
    return { directory, name, manifest };
  });

  it("every export is an import condition, with types only beside a declaration", () => {
    for (const { name, manifest } of manifests) {
      expect(manifest.name).toBe(name);
      assertEsmOnly(manifest.exports, name);
    }
  });

  it("require() of every public specifier fails with ERR_PACKAGE_PATH_NOT_EXPORTED", () => {
    const specifiers = manifests.flatMap(({ name, manifest }) =>
      publicSpecifiers(name, manifest.exports),
    );
    expect(specifiers).toEqual(expect.arrayContaining([
      "@kynesyslabs/dacs",
      "@kynesyslabs/dacs/substrate",
      "@kynesyslabs/dacs-node",
      "@kynesyslabs/dacs-node/demos-loader",
      "@kynesyslabs/dacs-node/vectors/dacs-http-envelope-v1.json",
      "@kynesyslabs/dacs-client",
      "@kynesyslabs/dacs-client/wallet/durable-journal",
      "@kynesyslabs/dacs-seller",
      "@kynesyslabs/dacs-seller/package.json",
      "@kynesyslabs/dacs-seller/PROFILE.json",
      "create-dacs-agent",
    ]));
    for (const specifier of [...specifiers, ...WILDCARD_SPECIFIERS]) {
      expect(requireCode(specifier), specifier).toBe("ERR_PACKAGE_PATH_NOT_EXPORTED");
    }
  });

  it("import still resolves the source and JSON entries require() refuses", () => {
    const script = `
      const specs = [
        "@kynesyslabs/dacs-client",
        "@kynesyslabs/dacs-client/wallet/durable-journal",
        "@kynesyslabs/dacs-seller",
        "@kynesyslabs/dacs-seller/src/index.mjs",
        "@kynesyslabs/dacs-seller/package.json",
        "@kynesyslabs/dacs-seller/PROFILE.json",
        "@kynesyslabs/dacs-node/vectors/dacs-http-envelope-v1.json",
      ];
      const resolved = Object.fromEntries(specs.map((spec) => [spec, import.meta.resolve(spec)]));
      const profile = await import("@kynesyslabs/dacs-seller/PROFILE.json", { with: { type: "json" } });
      const seller = await import("@kynesyslabs/dacs-seller/package.json", { with: { type: "json" } });
      const vector = await import("@kynesyslabs/dacs-node/vectors/dacs-http-envelope-v1.json", { with: { type: "json" } });
      console.log(JSON.stringify({
        resolved,
        profile: profile.default.standardRevision !== undefined,
        seller: seller.default.name,
        vector: vector.default.vectorVersion,
      }));
    `;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    expect(child.status, child.stderr).toBe(0);
    const result = JSON.parse(child.stdout) as {
      resolved: Record<string, string>;
      profile: boolean;
      seller: string;
      vector: number;
    };
    expect(result.seller).toBe("@kynesyslabs/dacs-seller");
    expect(result.profile).toBe(true);
    expect(result.vector).toBe(1);
    expect(result.resolved["@kynesyslabs/dacs-client"]).toMatch(/packages\/dacs-client\/src\/index\.mjs$/);
    expect(result.resolved["@kynesyslabs/dacs-seller/PROFILE.json"]).toMatch(/PROFILE\.json$/);
    expect(result.resolved["@kynesyslabs/dacs-node/vectors/dacs-http-envelope-v1.json"]).toMatch(/\.json$/);
  });
});
