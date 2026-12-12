import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";

// Keep the production gate executable as plain Node ESM; a computed import lets
// this TypeScript suite exercise it without shipping a second declaration API.
const auditModulePath = "../../scripts/check-npm-advisories.mjs";
const cliPath = resolve(import.meta.dirname, auditModulePath);
const {
  collectAuditVersions,
  decodeAuditResponse,
  directDependencyEntries,
  requestBulkAdvisories,
  requestOsvAdvisories,
  validateAdvisories,
  validateOsvResults,
  violationsAtThreshold,
} = await import(auditModulePath);

const lockfile = {
  packages: {
    "": {
      dependencies: { direct: "1.0.0" },
      optionalDependencies: { optional: "2.0.0" },
    },
    "node_modules/direct": { version: "1.0.0" },
    "node_modules/optional": { version: "2.0.0", optional: true },
    "node_modules/transitive": { version: "3.0.0" },
    "node_modules/dev-only": { version: "4.0.0", dev: true },
    "node_modules/shared-optional-dev": { version: "5.0.0", devOptional: true },
    "packages/host": { optionalDependencies: { native: "6.0.0" } },
    "node_modules/native": { version: "6.0.0", optional: true },
  },
};

describe("npm bulk advisory gate", () => {
  it("collects exact repository-wide direct production versions without peers", () => {
    expect(collectAuditVersions(lockfile, { scope: "direct", omit: ["dev"] })).toEqual({
      direct: ["1.0.0"],
      native: ["6.0.0"],
      optional: ["2.0.0"],
    });
  });

  it("honours npm dev and optional omission flags for the installed tree", () => {
    expect(
      collectAuditVersions(lockfile, {
        scope: "all",
        omit: ["dev", "optional"],
      }),
    ).toEqual({ direct: ["1.0.0"], transitive: ["3.0.0"] });
    expect(
      collectAuditVersions(lockfile, { scope: "all", omit: ["dev"] }),
    ).toMatchObject({
      direct: ["1.0.0"],
      native: ["6.0.0"],
      optional: ["2.0.0"],
      "shared-optional-dev": ["5.0.0"],
    });
  });

  it("resolves a dependency upward to its lock location, and on request past omitted entries, absent optional ones and links", () => {
    const packages = {
      "": { dependencies: { a: "1.0.0" } },
      "node_modules/a": { version: "1.0.0", dependencies: { b: "^1.0.0" } },
      "node_modules/a/node_modules/b": { version: "2.0.0", optional: true },
      "node_modules/b": { version: "1.0.0" },
      "node_modules/linked": { resolved: "../linked", link: true },
    };
    const resolveFrom = (location: string, dependencies: Record<string, string>, options?: object) =>
      directDependencyEntries(packages, location, { dependencies }, new Set(["optional"]), options);
    expect(resolveFrom("node_modules/a", { b: "^1.0.0" })).toEqual([{ name: "b", version: "2.0.0", location: "node_modules/a/node_modules/b" }]);
    expect(resolveFrom("node_modules/a", { b: "^1.0.0" }, { skipOmitted: true })).toEqual([{ name: "b", version: "1.0.0", location: "node_modules/b" }]);
    expect(() => resolveFrom("node_modules/a", { absent: "1.0.0" })).toThrow("cannot resolve direct dependency absent from node_modules/a");
    expect(resolveFrom("node_modules/a", { absent: "1.0.0" }, { allowMissing: true })).toEqual([]);
    expect(resolveFrom("", { linked: "1.0.0" })).toEqual([]);
    expect(resolveFrom("", { linked: "1.0.0" }, { includeLinks: true })).toEqual([{ name: "linked", version: undefined, location: "node_modules/linked" }]);
  });

  it("decodes both ordinary JSON and unlabelled gzip responses", () => {
    const payload = { direct: [] };
    expect(decodeAuditResponse(Buffer.from(JSON.stringify(payload)))).toEqual(payload);
    expect(decodeAuditResponse(gzipSync(JSON.stringify(payload)))).toEqual(payload);
  });

  it("bounds decompressed output as well as response bytes", () => {
    const compressed = gzipSync(JSON.stringify({ direct: ["x".repeat(1_000)] }));
    expect(() => decodeAuditResponse(compressed, 32)).toThrow();
  });

  it("fails closed on malformed or unrequested advisory data", () => {
    expect(() => decodeAuditResponse(Buffer.from("not-json"))).toThrow(/invalid audit JSON/);
    expect(() => validateAdvisories({ surprise: [] }, { direct: ["1.0.0"] })).toThrow(
      /unrequested package/,
    );
    expect(() =>
      validateAdvisories(
        { direct: [{ id: 1, severity: "unknown" }] },
        { direct: ["1.0.0"] },
      ),
    ).toThrow(/invalid severity/);
  });

  it("blocks only advisories at or above the selected threshold", () => {
    const advisories = validateAdvisories(
      {
        direct: [
          { id: 1, severity: "moderate", title: "moderate" },
          { id: 2, severity: "high", title: "high" },
          { id: 3, severity: "critical", title: "critical" },
        ],
      },
      { direct: ["1.0.0"] },
    );
    expect(
      violationsAtThreshold(advisories, "high").map(
        ({ id }: { id: number | string }) => id,
      ),
    ).toEqual([2, 3]);
    expect(violationsAtThreshold(advisories, "none")).toEqual([]);
  });

  it("treats every OSV exact-version fallback match as blocking", () => {
    const advisories = validateOsvResults(
      {
        results: [
          { vulns: [{ id: "GHSA-test-0001" }] },
          { vulns: [{ id: "GHSA-test-0001" }] },
          {},
        ],
      },
      [
        { packageName: "direct", version: "1.0.0" },
        { packageName: "direct", version: "1.0.1" },
        { packageName: "safe", version: "2.0.0" },
      ],
    );
    expect(advisories).toHaveLength(1);
    expect(advisories[0]).toMatchObject({
      packageName: "direct",
      id: "GHSA-test-0001",
      severity: "unknown",
    });
    expect(violationsAtThreshold(advisories, "critical")).toEqual(advisories);
    expect(violationsAtThreshold(advisories, "none")).toEqual([]);
  });

  it("fails closed when OSV omits an exact-version result", () => {
    expect(() =>
      validateOsvResults(
        { results: [] },
        [{ packageName: "direct", version: "1.0.0" }],
      ),
    ).toThrow(/does not match/);
  });

  it("retries transient failures and accepts a gzip-magic response", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockResolvedValueOnce(
        new Response(gzipSync(JSON.stringify({ direct: [] })), { status: 200 }),
      );
    await expect(
      requestBulkAdvisories(
        { direct: ["1.0.0"] },
        {
          registry: "http://127.0.0.1:1/",
          attempts: 2,
          timeoutMs: 1_000,
          fetchImpl,
        },
      ),
    ).resolves.toEqual({ direct: [] });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("fails closed after the bounded retry budget", async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error("socket closed"));
    await expect(
      requestBulkAdvisories(
        { direct: ["1.0.0"] },
        {
          registry: "http://127.0.0.1:1/",
          attempts: 2,
          timeoutMs: 1_000,
          fetchImpl,
        },
      ),
    ).rejects.toThrow(/failed after 2 attempts/);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("rejects an oversized response", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ direct: [] }), { status: 200 }),
    );
    await expect(
      requestBulkAdvisories(
        { direct: ["1.0.0"] },
        {
          registry: "http://127.0.0.1:1/",
          attempts: 1,
          timeoutMs: 1_000,
          maximumResponseBytes: 4,
          fetchImpl,
        },
      ),
    ).rejects.toThrow(/exceeded 4 bytes/);
  });

  it("queries OSV with exact npm package versions", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          results: [{ vulns: [{ id: "GHSA-test-0002" }] }, {}],
        }),
        { status: 200 },
      ),
    );
    const advisories = await requestOsvAdvisories(
      { direct: ["1.0.0", "1.0.1"] },
      { attempts: 1, timeoutMs: 1_000, fetchImpl },
    );
    expect(advisories).toHaveLength(1);
    const request = fetchImpl.mock.calls[0]?.[1];
    expect(JSON.parse(String(request?.body))).toEqual({
      queries: [
        { package: { ecosystem: "npm", name: "direct" }, version: "1.0.0" },
        { package: { ecosystem: "npm", name: "direct" }, version: "1.0.1" },
      ],
    });
  });

  it("bulk-advisory function and CLI defaults ignore hostile npm_config_registry while an explicit loopback registry works", async () => {
    const hostile = "https://registry.example.invalid/";
    const bulkUrl = (registry: string) => `${registry}-/npm/v1/security/advisories/bulk`;
    const recorded = (registry?: string) => {
      const fetchImpl = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
      return { fetchImpl, request: requestBulkAdvisories({ direct: ["1.0.0"] }, { ...(registry ? { registry } : {}), attempts: 1, fetchImpl }) };
    };
    vi.stubEnv("npm_config_registry", hostile);
    try {
      const byDefault = recorded();
      await byDefault.request;
      expect(String(byDefault.fetchImpl.mock.calls[0]?.[0])).toBe(bulkUrl("https://registry.npmjs.org/"));
      const loopback = recorded("http://127.0.0.1:4873/");
      await loopback.request;
      expect(String(loopback.fetchImpl.mock.calls[0]?.[0])).toBe(bulkUrl("http://127.0.0.1:4873/"));
    } finally { vi.unstubAllEnvs(); }

    // The command line, with a preloaded fetch that records each URL and answers without the network.
    const directory = mkdtempSync(join(tmpdir(), "dacs-advisory-registry-"));
    try {
      const log = join(directory, "urls.log"), stub = join(directory, "record-fetch.mjs");
      writeFileSync(join(directory, "package-lock.json"), JSON.stringify(lockfile));
      writeFileSync(stub, `import { appendFileSync } from "node:fs";
globalThis.fetch = async (url) => { appendFileSync(${JSON.stringify(log)}, String(url) + "\\n"); return new Response("{}", { status: 200 }); };\n`);
      const firstUrl = (registryArguments: string[]) => {
        rmSync(log, { force: true });
        spawnSync(process.execPath, ["--import", stub, cliPath, "--prefix", directory, "--scope", "all", "--threshold", "none", ...registryArguments],
          { encoding: "utf8", env: { PATH: process.env.PATH ?? "", npm_config_registry: hostile } });
        return readFileSync(log, "utf8").split("\n")[0];
      };
      expect(firstUrl([])).toBe(bulkUrl("https://registry.npmjs.org/"));
      expect(firstUrl(["--registry", "http://127.0.0.1:4873/"])).toBe(bulkUrl("http://127.0.0.1:4873/"));
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});
