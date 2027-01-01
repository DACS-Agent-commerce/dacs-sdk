import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

type Manifest = { name: string; exports: Record<string, { types?: unknown; import?: unknown }> };
type ImportResult = { specifier: string; ok: boolean; code?: string; message?: string };
type Check = {
  lowestAllowedVersion(range: string): string;
  entryPointSpecifiers(manifest: Manifest): string[];
  importEntryPoints(options: { projectDir: string; specifiers: string[]; nodePath?: string }): ImportResult[];
};

const modulePath = "../../scripts/verify-packed-entry-imports.mjs";
const check = (await import(modulePath)) as Check;
const repoRoot = resolve(fileURLToPath(import.meta.url), "../../..");
const COMMAND_TIMEOUT_MS = 180_000;
const INGRESS_SPECIFIER = "@kynesyslabs/dacs/ingress/v1";
const INGRESS_ENTRY = "dist/ingress/v1/index.js";
const EXPECTED_INGRESS_EXPORTS = [
  "CREDENTIAL_AGE_DAYS",
  "MAX_INPUT_BYTES",
  "MODULE_NAMES",
  "PHASE1_MODULE_VERSIONS",
  "PHASE1_PROFILE_REVISION",
  "PLACEHOLDER_SIGNATURE_VALUE",
  "SIGNING_PAIRS",
  "admissionRefusal",
  "admitParticipant",
  "approvedPolicy",
  "capture",
  "checkAddress",
  "checkAmount",
  "checkClaim",
  "checkJobId",
  "expectParticipant",
  "onePolicy",
  "peerCode",
  "peerRefusalText",
  "profileGate",
  "refusal",
  "signingBytes",
  "signingBytesFor",
  "stillAdmitted",
];
const FORBIDDEN_INGRESS_EXPORTS = [
  "AUTHORITY_MEMBER_NAMES",
  "ADMISSION_REFUSALS",
  "DEFAULT_RAW_JSON_MAX_BYTES",
  "MAX_AMOUNT_BYTES",
  "PHASE1_POLICY",
  "admitRawJson",
  "canonicalize",
  "copyRawBytes",
  "createProfileGate",
  "isAccount",
  "isProxy",
  "readProblem",
  "sha256Hex",
  "trustRoot",
  "trustRoots",
  "trustSource",
  "trustedBlock",
  "trustedNode",
];
const UNEXPORTED_PATHS = [
  "@kynesyslabs/dacs/ingress",
  "@kynesyslabs/dacs/ingress/v1/bytes/capture",
  "@kynesyslabs/dacs/ingress/v1/bytes/values",
  "@kynesyslabs/dacs/ingress/v1/signing/signing-bytes",
  "@kynesyslabs/dacs/ingress/v1/contract/types",
  "@kynesyslabs/dacs/ingress/v1/profile/gate",
  "@kynesyslabs/dacs/dist/ingress/v1/index.js",
  "@kynesyslabs/dacs/package.json",
  "@kynesyslabs/dacs/nonexistent",
];

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function writePackage(projectDir: string, name: string, files: Record<string, string>) {
  const root = join(projectDir, "node_modules", name);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name, type: "module", exports: "./index.js" }));
  for (const [file, source] of Object.entries(files)) {
    mkdirSync(join(root, file, ".."), { recursive: true });
    writeFileSync(join(root, file), source);
  }
}

describe("packed entry point import check", () => {
  it("takes the lowest allowed demosdk from the peer range", () => {
    expect(check.lowestAllowedVersion("^4.0.17")).toBe("4.0.17");
    expect(check.lowestAllowedVersion("^4.0.16")).toBe("4.0.16");
  });

  it("imports every entry point named in the exports map", () => {
    const manifest = { name: "pkg", exports: { ".": { import: "./a.js" }, "./sub": { import: "./b.js" } } };
    expect(check.entryPointSpecifiers(manifest)).toEqual(["pkg", "pkg/sub"]);
  });

  it("refuses an exports entry with no import target", () => {
    const manifest = { name: "pkg", exports: { ".": { import: "./a.js" }, "./sub": {} } };
    expect(() => check.entryPointSpecifiers(manifest)).toThrow("export ./sub has no import target");
  });

  it("reports an entry point whose import fails, with its error code", () => {
    const projectDir = mkdtempSync(join(tmpdir(), "packed-entry-"));
    directories.push(projectDir);
    writePackage(projectDir, "loads-fine", { "index.js": "export const loaded = true;\n" });
    // The failure demosdk 4.0.16 has: an ES module importing a directory.
    writePackage(projectDir, "imports-a-directory", {
      "index.js": 'import { inner } from "./operations";\nexport { inner };\n',
      "operations/index.js": "export const inner = 1;\n",
    });

    const results = check.importEntryPoints({ projectDir, specifiers: ["loads-fine", "imports-a-directory"] });

    expect(results[0]).toEqual({ specifier: "loads-fine", ok: true });
    expect(results[1]).toMatchObject({ specifier: "imports-a-directory", ok: false, code: "ERR_UNSUPPORTED_DIR_IMPORT" });
  });

  // The copy's manifest has a peer range that allows no version, so a run that
  // starts fails at once, before any pack or install.
  it.each(["directly", "through a symlink"])("runs when started %s", (how) => {
    const root = mkdtempSync(join(tmpdir(), "packed-entry-main-"));
    directories.push(root);
    mkdirSync(join(root, "scripts"));
    copyFileSync(fileURLToPath(new URL(modulePath, import.meta.url)), join(root, "scripts", "check.mjs"));
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ peerDependencies: { "@kynesyslabs/demosdk": ">2.0.0 <1.0.0" } }),
    );
    symlinkSync(fileURLToPath(new URL("../../node_modules", import.meta.url)), join(root, "node_modules"));
    const entry = join(root, "scripts", "check.mjs");
    const started = how === "directly" ? entry : join(root, "link.mjs");
    if (how !== "directly") symlinkSync(entry, started);

    const run = spawnSync(process.execPath, [started], { encoding: "utf8" });

    expect(run.stderr).toContain("range allows no version");
    expect(run.status).toBe(1);
  });
});

function runChecked(command: string, args: string[], cwd: string): string {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", timeout: COMMAND_TIMEOUT_MS });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed: ${result.error?.message ?? result.stderr}`);
  }
  return result.stdout;
}

function linkEntries(from: string, to: string, except: string[]): void {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from)) {
    if (!entry.startsWith(".") && !except.includes(entry)) {
      symlinkSync(join(from, entry), join(to, entry));
    }
  }
}

function unpackInto(dir: string, tarball: string): void {
  const target = join(dir, "node_modules", "@kynesyslabs", "dacs");
  mkdirSync(target, { recursive: true });
  runChecked("tar", ["-xzf", tarball, "-C", target, "--strip-components=1"], dir);
  writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name: "packed-consumer", private: true, type: "module" })}\n`);
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

function collectClosureIssues(distRoot: string, entryPath: string): string[] {
  const seen = new Set<string>();
  const issues: string[] = [];
  const queue = [entryPath];
  const specifierPatterns = [
    /(?:^|[\s;])import\s*["']([^"']+)["']/g,
    /(?:^|[\s;])(?:import|export)\s+[^;"']*?\bfrom\s*["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  while (queue.length > 0) {
    const file = queue.pop();
    if (!file || seen.has(file)) continue;
    seen.add(file);
    const code = stripComments(readFileSync(file, "utf8"));
    const label = relative(distRoot, file);
    if (/\bBuffer\b/.test(code)) issues.push(`Buffer reference in ${label}`);
    if (/\brequire\s*\(/.test(code)) issues.push(`require call in ${label}`);
    for (const pattern of specifierPatterns) {
      pattern.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(code)) !== null) {
        const specifier = match[1] ?? "";
        if (specifier.startsWith("node:")) {
          issues.push(`node built-in import ${specifier} in ${label}`);
        } else if (!specifier.startsWith(".")) {
          issues.push(`external import ${specifier} in ${label}`);
        } else {
          const next = resolve(dirname(file), specifier);
          if (!next.startsWith(`${distRoot}/`) || !existsSync(next)) {
            issues.push(`import outside dist ${specifier} in ${label}`);
          } else {
            queue.push(next);
          }
        }
      }
    }
  }
  return issues;
}

describe("packed package public entry points", () => {
  let scratch = "";
  let fullConsumer = "";
  let bareConsumer = "";
  let packedFiles: string[] = [];
  let manifest: Manifest;
  let releasePolicy: { packages: Array<{ name: string; requiredExports: string[] }> };
  const nodeBinaries = process.env.DACS_NODE20_BIN
    ? [process.execPath, process.env.DACS_NODE20_BIN]
    : [process.execPath];

  beforeAll(() => {
    if (!existsSync(join(repoRoot, INGRESS_ENTRY))) {
      throw new Error(`${INGRESS_ENTRY} is missing; run \`npm run build\` first`);
    }
    manifest = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as Manifest;
    releasePolicy = JSON.parse(readFileSync(join(repoRoot, "scripts", "release-policy.json"), "utf8")) as {
      packages: Array<{ name: string; requiredExports: string[] }>;
    };
    scratch = mkdtempSync(join(tmpdir(), "packed-entry-points-"));
    const [pack] = JSON.parse(
      runChecked("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", scratch], repoRoot),
    ) as Array<{ filename: string; files: Array<{ path: string }> }>;
    if (!pack) throw new Error("npm pack returned no package");
    packedFiles = pack.files.map((file) => file.path);
    const tarball = join(scratch, pack.filename);

    fullConsumer = join(scratch, "full-consumer");
    linkEntries(join(repoRoot, "node_modules"), join(fullConsumer, "node_modules"), ["@kynesyslabs"]);
    const repoDemosdk = join(repoRoot, "node_modules", "@kynesyslabs", "demosdk");
    if (existsSync(repoDemosdk)) {
      const demosdk = join(fullConsumer, "node_modules", "@kynesyslabs", "demosdk");
      mkdirSync(demosdk, { recursive: true });
      cpSync(join(repoDemosdk, "package.json"), join(demosdk, "package.json"));
      cpSync(join(repoDemosdk, "build"), join(demosdk, "build"), {
        recursive: true,
        filter: (source) => !source.endsWith(".map") && !source.endsWith(".d.ts"),
      });
      linkEntries(join(repoDemosdk, "node_modules"), join(demosdk, "node_modules"), []);
    }
    unpackInto(fullConsumer, tarball);

    bareConsumer = join(scratch, "bare-consumer");
    unpackInto(bareConsumer, tarball);
  }, 240_000);

  afterAll(() => {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  });

  it("loads every public entry point from the packed package", () => {
    const specifiers = check.entryPointSpecifiers(manifest);
    for (const nodePath of nodeBinaries) {
      const results = check.importEntryPoints({ projectDir: fullConsumer, specifiers, nodePath });
      expect(results).toEqual(specifiers.map((specifier) => ({ specifier, ok: true })));
    }
  }, 180_000);

  it("loads the ingress subpath from the packed package with no other packages installed and exports only the expected names", () => {
    const program = `
      const mod = await import(${JSON.stringify(INGRESS_SPECIFIER)});
      const captured = mod.capture(new TextEncoder().encode('{"a":1}'));
      const signed = captured.ok ? mod.signingBytes(captured.value, "dacs-listing:v1:", "Listing") : null;
      const gateResult = mod.profileGate.verify({ role: "buyer" });
      const ownListResult = mod.expectParticipant(undefined, undefined, undefined);
      console.log(JSON.stringify({
        keys: Object.keys(mod).sort(),
        capturedOk: captured.ok,
        signedOk: signed !== null && typeof signed === "object" && "ok" in signed,
        gateOk: gateResult.ok,
        gateCode: gateResult.ok ? null : gateResult.error.code,
        ownListOk: ownListResult.ok,
        ownListCode: ownListResult.ok ? null : ownListResult.error.code,
        peerCodeOk: mod.peerCode("job_closed") === "job_closed" && mod.peerCode("A") === "seller_refusal_invalid",
        peerRefusalOk: mod.peerRefusalText("job_closed") === "the seller refused this request: job_closed"
          && mod.peerRefusalText("bad\\ncode") === "the seller refused this request: seller_refusal_invalid",
        limit: mod.MAX_INPUT_BYTES,
      }));
    `;
    const out = JSON.parse(runChecked(process.execPath, ["--input-type=module", "-e", program], bareConsumer)) as {
      keys: string[];
      capturedOk: boolean;
      signedOk: boolean;
      gateOk: boolean;
      gateCode: string | null;
      ownListOk: boolean;
      ownListCode: string | null;
      peerCodeOk: boolean;
      peerRefusalOk: boolean;
      limit: number;
    };
    expect(out.keys).toEqual(EXPECTED_INGRESS_EXPORTS);
    for (const forbidden of FORBIDDEN_INGRESS_EXPORTS) {
      expect(out.keys).not.toContain(forbidden);
    }
    expect(out.capturedOk).toBe(true);
    expect(out.signedOk).toBe(true);
    expect(out.gateOk).toBe(false);
    expect(out.gateCode).toBe("PROFILE-LOCAL-MISSING");
    expect(out.ownListOk).toBe(false);
    expect(out.ownListCode).toBe("ADMISSION-LIST-UNREADABLE");
    expect(out.peerCodeOk).toBe(true);
    expect(out.peerRefusalOk).toBe(true);
    expect(out.limit).toBe(1_048_576);
  }, 60_000);

  it("canonicalizes bytes and rejects proxied bytes without Node globals", () => {
    const program = `
      delete globalThis.process;
      delete globalThis.Buffer;
      const { capture } = await import(${JSON.stringify(INGRESS_SPECIFIER)});
      const bytes = new TextEncoder().encode(JSON.stringify("e\\u0301"));
      const result = capture(bytes);
      const proxy = capture(new Proxy(bytes, {}));
      console.log(JSON.stringify([result.ok && new TextDecoder().decode(result.value.canonical()),
        !proxy.ok && proxy.error.code]));
    `;
    const output = runChecked(process.execPath, ["--input-type=module", "-e", program], bareConsumer);
    expect(JSON.parse(output)).toEqual([JSON.stringify("é"), "BYTE-INPUT-REQUIRED"]);
  });

  it("refuses unexported internal subpaths from the packed package", () => {
    const program = `
      const targets = ${JSON.stringify(UNEXPORTED_PATHS)};
      const results = [];
      for (const target of targets) {
        try {
          await import(target);
          results.push({ target, code: "LOADED" });
        } catch (error) {
          results.push({ target, code: error?.code ?? "UNKNOWN" });
        }
      }
      console.log(JSON.stringify(results));
    `;
    for (const nodePath of nodeBinaries) {
      const results = JSON.parse(runChecked(nodePath, ["--input-type=module", "-e", program], bareConsumer)) as Array<{
        target: string;
        code: string;
      }>;
      expect(results).toEqual(UNEXPORTED_PATHS.map((target) => ({ target, code: "ERR_PACKAGE_PATH_NOT_EXPORTED" })));
    }
  }, 60_000);

  it("refuses CommonJS require of the ingress subpath and accepts dynamic import", () => {
    const requireScript = `
      try {
        require(${JSON.stringify(INGRESS_SPECIFIER)});
        console.log("LOADED");
      } catch (error) {
        console.log(error?.code ?? "UNKNOWN");
      }
    `;
    const importScript = `
      import(${JSON.stringify(INGRESS_SPECIFIER)}).then((mod) => {
        console.log(JSON.stringify(Object.keys(mod).sort()));
      });
    `;
    for (const nodePath of nodeBinaries) {
      expect(runChecked(nodePath, ["-e", requireScript], bareConsumer).trim()).toBe("ERR_PACKAGE_PATH_NOT_EXPORTED");
      expect(JSON.parse(runChecked(nodePath, ["-e", importScript], bareConsumer))).toEqual(EXPECTED_INGRESS_EXPORTS);
    }
  }, 60_000);

  it("typechecks a strict consumer importing the ingress subpath from the packed package without optional peers", () => {
    const consumer = join(scratch, "ts-consumer");
    const sourceDir = join(repoRoot, "test", "package-consumer");
    mkdirSync(consumer, { recursive: true });
    for (const file of ["package.json", "tsconfig.json", "index.ts"]) {
      copyFileSync(join(sourceDir, file), join(consumer, file));
    }
    const packedRoot = join(bareConsumer, "node_modules", "@kynesyslabs", "dacs");
    const consumerDacs = join(consumer, "node_modules", "@kynesyslabs", "dacs");
    mkdirSync(join(consumer, "node_modules", "@kynesyslabs"), { recursive: true });
    symlinkSync(packedRoot, consumerDacs);
    symlinkSync(join(repoRoot, "node_modules", "typescript"), join(consumer, "node_modules", "typescript"));
    mkdirSync(join(consumer, "node_modules", "@types"), { recursive: true });
    symlinkSync(join(repoRoot, "node_modules", "@types", "node"), join(consumer, "node_modules", "@types", "node"));

    const tsc = join(repoRoot, "node_modules", "typescript", "bin", "tsc");
    const ok = spawnSync(process.execPath, [tsc, "-p", "tsconfig.json"], { cwd: consumer, encoding: "utf8", timeout: COMMAND_TIMEOUT_MS });
    expect(ok.status, ok.stdout + ok.stderr).toBe(0);

    const negative = join(consumer, "negative.ts");
    writeFileSync(negative, 'import { capture } from "@kynesyslabs/dacs/ingress/v1/bytes/capture";\nvoid capture;\n');
    const badConfig = join(consumer, "tsconfig.negative.json");
    writeFileSync(
      badConfig,
      JSON.stringify({
        extends: "./tsconfig.json",
        include: ["negative.ts"],
      }),
    );
    const bad = spawnSync(process.execPath, [tsc, "-p", "tsconfig.negative.json"], { cwd: consumer, encoding: "utf8", timeout: COMMAND_TIMEOUT_MS });
    expect(bad.status).not.toBe(0);
    expect(bad.stdout + bad.stderr).toMatch(/Cannot find module|TS2307/);
  }, 120_000);

  it("the packed ingress subpath imports no Node built-in, Buffer or require call", () => {
    const distRoot = join(bareConsumer, "node_modules", "@kynesyslabs", "dacs", "dist");
    const entry = join(distRoot, "ingress", "v1", "index.js");
    expect(collectClosureIssues(distRoot, entry)).toEqual([]);
  });

  it("package exports, release policy and packed files all match the ingress subpath", () => {
    expect(manifest.exports["./ingress/v1"]).toEqual({
      types: "./dist/ingress/v1/index.d.ts",
      import: "./dist/ingress/v1/index.js",
    });
    for (const key of Object.keys(manifest.exports)) {
      expect(key).not.toContain("*");
    }
    const corePolicy = releasePolicy.packages.find((pkg) => pkg.name === "@kynesyslabs/dacs");
    expect(corePolicy?.requiredExports).toContain("./ingress/v1");
    expect(packedFiles).toContain("dist/ingress/v1/index.js");
    expect(packedFiles).toContain("dist/ingress/v1/index.d.ts");
    expect(packedFiles.filter((file) => file.startsWith("test/"))).toEqual([]);
  });
});
