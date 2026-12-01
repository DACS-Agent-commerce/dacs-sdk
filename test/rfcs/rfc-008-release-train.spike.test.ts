// Spike for RFC 008. This file is the release-manifest verifier.
// It reads package manifests and scripts/release-policy.json only.
// It does not pack, publish, or read environment files.

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "vitest";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

export const REQUIRED_GATES = [
  "typecheck",
  "offlineTests",
  "packedTarballEsmSmoke",
  "secretScan",
  "npmProvenance",
  "slsaProvenance",
] as const;

export type GateName = (typeof REQUIRED_GATES)[number];
export type GateState = "passed" | "missing" | "failed";

export type FindingCode =
  | "schema-invalid"
  | "versioning-policy"
  | "order-mismatch"
  | "version-drift"
  | "internal-pin-mismatch"
  | "workspace-spec-invalid"
  | "dependency-order"
  | "non-registry-dev-dependency"
  | "engine-misaligned"
  | "engine-exception-required"
  | "private-not-releasable"
  | "provenance-missing"
  | "admission-refused"
  | "source-unattested"
  | "gate-missing"
  | "promotion-refused"
  | "deprecation-invalid"
  | "identity-mismatch"
  | "workspace-untracked"
  | "workspace-unlisted";

export type Finding = {
  code: FindingCode;
  package?: string;
  detail: string;
};

export type TrainPackage = {
  name: string;
  directory: string;
  version: string;
  private: boolean;
  enginesNode: string;
  publishAccess?: string;
  publishProvenance?: boolean;
  dependencies: Record<string, string>;
  peerDependencies: Record<string, string>;
  optionalDependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  sha256?: string;
  manifestName?: string;
};

export type ReleaseManifest = {
  schema: string;
  versioning: "lockstep" | "independent";
  plannedVersion: string;
  channel: "canary" | "stable";
  order: string[];
  enginesNode: string;
  gates: Partial<Record<GateName, GateState>>;
  packages: TrainPackage[];
  provenance: {
    schema: string;
    admission: string;
    sourceClean: boolean;
    npmProvenance: boolean;
    slsa?: { buildType?: string; builderId?: string };
  };
  enginesExceptions?: Record<string, { reason: string }>;
  promotedFrom?: { canaryVersion: string; packageSha256: Record<string, string> };
  deprecations?: Array<{ name: string; version: string; message: string }>;
  distTags?: { next?: string; latest?: string };
  workspacePatterns?: string[];
  workspaceDirectories?: string[];
};

export type Report = { ok: boolean; findings: Finding[] };

const PUBLISH_SECTIONS = ["dependencies", "peerDependencies", "optionalDependencies"] as const;
const TRAIN_ENGINES = "^20.19.0 || >=22.12.0";
const PLANNED = "0.1.0-alpha.1";

type Semver = [number, number, number];
type Interval = { min: Semver; maxExclusive: Semver | null };

function nonEmpty(value: string | undefined): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function normalizeRange(range: string): string {
  return range.split("||").map((part) => part.trim()).filter((part) => part.length > 0).join(" || ");
}

function readSemver(match: RegExpExecArray): Semver | undefined {
  const major = match[1];
  const minor = match[2];
  const patch = match[3];
  if (major === undefined || minor === undefined || patch === undefined) return undefined;
  return [Number(major), Number(minor), Number(patch)];
}

function compareSemver(left: Semver, right: Semver): number {
  for (let index = 0; index < 3; index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    if (a !== b) return a < b ? -1 : 1;
  }
  return 0;
}

function caretUpper(version: Semver): Semver {
  const [major, minor, patch] = version;
  if (major > 0) return [major + 1, 0, 0];
  if (minor > 0) return [0, minor + 1, 0];
  return [0, 0, patch + 1];
}

function parseAlternative(spec: string): Interval | undefined {
  const caret = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(spec);
  const caretVersion = caret === null ? undefined : readSemver(caret);
  if (caretVersion !== undefined) return { min: caretVersion, maxExclusive: caretUpper(caretVersion) };
  const atLeast = /^>=(\d+)\.(\d+)\.(\d+)$/.exec(spec);
  const atLeastVersion = atLeast === null ? undefined : readSemver(atLeast);
  if (atLeastVersion !== undefined) return { min: atLeastVersion, maxExclusive: null };
  return undefined;
}

function parseRange(range: string): Interval[] | undefined {
  const parts = normalizeRange(range).split(" || ");
  if (parts.length === 0) return undefined;
  const intervals: Interval[] = [];
  for (const part of parts) {
    const interval = parseAlternative(part);
    if (interval === undefined) return undefined;
    intervals.push(interval);
  }
  return intervals;
}

function contains(outer: Interval, inner: Interval): boolean {
  if (compareSemver(inner.min, outer.min) < 0) return false;
  if (outer.maxExclusive === null) return true;
  if (inner.maxExclusive === null) return false;
  return compareSemver(inner.maxExclusive, outer.maxExclusive) <= 0;
}

function rangeRelation(packageRange: string, trainRange: string): "equal" | "stricter" | "divergent" | "unparsed" {
  const left = normalizeRange(packageRange);
  const right = normalizeRange(trainRange);
  if (left.length === 0 || right.length === 0) return "unparsed";
  if (left === right) return "equal";
  const inner = parseRange(left);
  const outer = parseRange(right);
  if (inner === undefined || outer === undefined) return "unparsed";
  const subset = inner.every((part) => outer.some((candidate) => contains(candidate, part)));
  return subset ? "stricter" : "divergent";
}

function registrySpec(spec: string): boolean {
  return spec.length > 0 && !/^(workspace:|file:|link:|git\+|git:|github:|http:|https:)/.test(spec);
}

function workspaceCovers(patterns: readonly string[], directory: string): boolean {
  return patterns.some((pattern) => {
    if (pattern.endsWith("/*")) {
      const prefix = pattern.slice(0, -1);
      const rest = directory.startsWith(prefix) ? directory.slice(prefix.length) : "";
      return rest.length > 0 && !rest.includes("/");
    }
    return pattern === directory;
  });
}

function push(findings: Finding[], code: FindingCode, detail: string, packageName?: string): void {
  findings.push(packageName === undefined ? { code, detail } : { code, package: packageName, detail });
}

function checkWorkspace(manifest: ReleaseManifest, findings: Finding[]): void {
  const patterns = manifest.workspacePatterns;
  const directories = manifest.workspaceDirectories;
  if (patterns === undefined || directories === undefined) return;
  const covered = new Set(manifest.packages.filter((pkg) => pkg.directory !== ".").map((pkg) => pkg.directory));
  for (const directory of directories) {
    if (!covered.has(directory)) {
      push(findings, "workspace-untracked", `${directory} is a workspace package outside the release policy`);
    }
  }
  for (const pkg of manifest.packages) {
    if (pkg.directory === "." || workspaceCovers(patterns, pkg.directory)) continue;
    push(findings, "workspace-unlisted", `${pkg.directory} is not covered by workspaces`, pkg.name);
  }
}

function checkDependencies(manifest: ReleaseManifest, findings: Finding[]): void {
  const position = new Map(manifest.order.map((name, index) => [name, index]));
  for (const pkg of manifest.packages) {
    const declaredAt = position.get(pkg.name);
    for (const section of PUBLISH_SECTIONS) {
      for (const [dependency, spec] of Object.entries(pkg[section])) {
        const dependencyAt = position.get(dependency);
        if (dependencyAt !== undefined && (declaredAt === undefined || dependencyAt >= declaredAt)) {
          push(findings, "dependency-order", `${dependency} does not precede ${pkg.name}`, pkg.name);
        }
        if (dependencyAt !== undefined) {
          if (!registrySpec(spec)) push(findings, "workspace-spec-invalid", `${dependency} uses ${spec}`, pkg.name);
          else if (spec !== manifest.plannedVersion) {
            push(findings, "internal-pin-mismatch", `${dependency} must equal ${manifest.plannedVersion}`, pkg.name);
          }
        } else if (!registrySpec(spec)) {
          push(findings, "workspace-spec-invalid", `${section} ${dependency} uses ${spec}`, pkg.name);
        }
      }
    }
    for (const [dependency, spec] of Object.entries(pkg.devDependencies)) {
      if (!registrySpec(spec)) push(findings, "non-registry-dev-dependency", `${dependency} uses ${spec}`, pkg.name);
    }
  }
}

function checkEngines(manifest: ReleaseManifest, findings: Finding[]): void {
  if (parseRange(manifest.enginesNode) === undefined) {
    push(findings, "engine-misaligned", "train engines.node is empty or unsupported");
    return;
  }
  for (const pkg of manifest.packages) {
    const relation = rangeRelation(pkg.enginesNode, manifest.enginesNode);
    if (relation === "equal") continue;
    if (relation === "stricter") {
      const reason = manifest.enginesExceptions?.[pkg.name]?.reason;
      if (nonEmpty(reason)) continue;
      push(findings, "engine-exception-required", `${pkg.enginesNode} is stricter than ${manifest.enginesNode} and has no exception reason`, pkg.name);
      continue;
    }
    push(findings, "engine-misaligned", `${pkg.enginesNode || "missing"} is not the train range ${manifest.enginesNode}`, pkg.name);
  }
}

function checkProvenance(manifest: ReleaseManifest, findings: Finding[]): void {
  for (const pkg of manifest.packages) {
    if (pkg.version !== manifest.plannedVersion) {
      push(findings, "version-drift", `${pkg.version} differs from planned ${manifest.plannedVersion}`, pkg.name);
    }
    if (pkg.manifestName !== undefined && pkg.manifestName !== pkg.name) {
      push(findings, "identity-mismatch", `manifest name is ${pkg.manifestName}`, pkg.name);
    }
    if (pkg.private) push(findings, "private-not-releasable", "private package is not releasable", pkg.name);
    if (pkg.publishAccess !== "public" || pkg.publishProvenance !== true) {
      push(findings, "provenance-missing", "publishConfig.access must be public and publishConfig.provenance must be true", pkg.name);
    }
  }
  if (manifest.provenance.schema !== "dacs-release-set/v1") {
    push(findings, "provenance-missing", "provenance.schema must be dacs-release-set/v1");
  }
  if (manifest.provenance.admission !== "strict-five") {
    push(findings, "admission-refused", "publish admission must be strict-five");
  }
  if (manifest.provenance.sourceClean !== true) {
    push(findings, "source-unattested", "provenance.sourceClean must be true");
  }
  if (manifest.provenance.npmProvenance !== true) {
    push(findings, "provenance-missing", "provenance.npmProvenance must be true");
  }
  const slsa = manifest.provenance.slsa;
  if (!nonEmpty(slsa?.buildType) || !nonEmpty(slsa?.builderId)) {
    push(findings, "provenance-missing", "slsa.buildType and slsa.builderId are required");
  }
  for (const gate of REQUIRED_GATES) {
    if (manifest.gates[gate] !== "passed") push(findings, "gate-missing", `${gate} must be passed`);
  }
}

function checkPromotion(manifest: ReleaseManifest, findings: Finding[]): void {
  const prerelease = manifest.plannedVersion.includes("-");
  if (manifest.channel !== "canary" && manifest.channel !== "stable") {
    push(findings, "promotion-refused", "channel must be canary or stable");
  }
  if (manifest.channel === "canary" && !prerelease) {
    push(findings, "promotion-refused", "canary plannedVersion must include a prerelease identifier");
  }
  if (manifest.channel === "stable" && prerelease) {
    push(findings, "promotion-refused", "stable plannedVersion must not include a prerelease identifier");
  }
  if (manifest.channel === "canary" && manifest.distTags?.latest === manifest.plannedVersion) {
    push(findings, "promotion-refused", "canary must not move the latest dist-tag to plannedVersion");
  }
  if (manifest.channel === "stable") {
    const from = manifest.promotedFrom;
    if (from === undefined || !from.canaryVersion.includes("-")) {
      push(findings, "promotion-refused", "stable promotion requires promotedFrom.canaryVersion");
    }
    for (const pkg of manifest.packages) {
      const expected = from?.packageSha256[pkg.name];
      if (pkg.sha256 === undefined || expected === undefined || expected !== pkg.sha256) {
        push(findings, "promotion-refused", "stable sha256 does not match the canary receipt", pkg.name);
      }
    }
    if (manifest.distTags?.latest !== manifest.plannedVersion) {
      push(findings, "promotion-refused", "stable distTags.latest must equal plannedVersion");
    }
  }
  for (const item of manifest.deprecations ?? []) {
    if (!manifest.order.includes(item.name)) {
      push(findings, "deprecation-invalid", "deprecated name is outside the train", item.name);
    }
    if (item.version === manifest.plannedVersion) {
      push(findings, "deprecation-invalid", "deprecation targets plannedVersion", item.name);
    }
    if (item.message.trim().length === 0) {
      push(findings, "deprecation-invalid", "deprecation message is empty", item.name);
    }
  }
  if ((manifest.deprecations?.length ?? 0) > 0) {
    if (manifest.channel === "canary" && manifest.distTags?.next !== manifest.plannedVersion) {
      push(findings, "deprecation-invalid", "rollback distTags.next must equal plannedVersion");
    }
    if (manifest.channel === "stable" && manifest.distTags?.latest !== manifest.plannedVersion) {
      push(findings, "deprecation-invalid", "rollback distTags.latest must equal plannedVersion");
    }
  }
}

export function verifyReleaseTrain(manifest: ReleaseManifest): Report {
  const findings: Finding[] = [];
  if (manifest.schema !== "dacs-release-train/v1") {
    push(findings, "schema-invalid", "schema must be dacs-release-train/v1");
  }
  if (manifest.versioning !== "lockstep") {
    push(findings, "versioning-policy", "the release train versions packages in lockstep");
  }
  const names = manifest.packages.map((pkg) => pkg.name);
  const unique = new Set(names);
  if (unique.size !== names.length || names.length !== manifest.order.length || names.some((name, index) => manifest.order[index] !== name)) {
    push(findings, "order-mismatch", "packages must follow the policy order once");
  }
  checkWorkspace(manifest, findings);
  checkDependencies(manifest, findings);
  checkEngines(manifest, findings);
  checkProvenance(manifest, findings);
  checkPromotion(manifest, findings);
  findings.sort((left, right) => left.code.localeCompare(right.code)
    || (left.package ?? "").localeCompare(right.package ?? "")
    || left.detail.localeCompare(right.detail));
  return { ok: findings.length === 0, findings };
}

type PackageJson = {
  name?: string;
  version?: string;
  private?: boolean;
  engines?: { node?: string };
  publishConfig?: { access?: string; provenance?: boolean };
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  workspaces?: string[];
};

function readJson(path: string): PackageJson {
  return JSON.parse(readFileSync(path, "utf8")) as PackageJson;
}

function dependencyMap(value: Record<string, string> | undefined): Record<string, string> {
  return value ?? {};
}

function listWorkspacePackageDirs(root: string, patterns: readonly string[]): string[] {
  const dirs: string[] = [];
  for (const pattern of patterns) {
    if (pattern.endsWith("/*")) {
      const parent = join(root, pattern.slice(0, -2));
      for (const entry of readdirSync(parent, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const directory = `${pattern.slice(0, -2)}/${entry.name}`;
        if (existsSync(join(root, directory, "package.json"))) dirs.push(directory);
      }
    } else if (existsSync(join(root, pattern, "package.json"))) dirs.push(pattern);
  }
  return dirs.sort();
}

export function loadCheckoutTrain(root: string): ReleaseManifest {
  const policy = JSON.parse(readFileSync(join(root, "scripts/release-policy.json"), "utf8")) as {
    plannedVersion: string;
    packages: Array<{ name: string; directory: string }>;
  };
  const rootManifest = readJson(join(root, "package.json"));
  const patterns = rootManifest.workspaces ?? [];
  const packages: TrainPackage[] = policy.packages.map((entry) => {
    const manifest = readJson(join(root, entry.directory, "package.json"));
    return {
      name: entry.name,
      directory: entry.directory,
      version: manifest.version ?? "",
      private: manifest.private === true,
      enginesNode: manifest.engines?.node ?? "",
      ...(manifest.publishConfig?.access === undefined ? {} : { publishAccess: manifest.publishConfig.access }),
      ...(manifest.publishConfig?.provenance === undefined ? {} : { publishProvenance: manifest.publishConfig.provenance }),
      dependencies: dependencyMap(manifest.dependencies),
      peerDependencies: dependencyMap(manifest.peerDependencies),
      optionalDependencies: dependencyMap(manifest.optionalDependencies),
      devDependencies: dependencyMap(manifest.devDependencies),
      ...(manifest.name === undefined ? {} : { manifestName: manifest.name }),
    };
  });
  const gates = Object.fromEntries(REQUIRED_GATES.map((gate) => [gate, "missing"])) as ReleaseManifest["gates"];
  return {
    schema: "dacs-release-train/v1",
    versioning: "lockstep",
    plannedVersion: policy.plannedVersion,
    channel: "canary",
    order: policy.packages.map((entry) => entry.name),
    enginesNode: rootManifest.engines?.node ?? "",
    gates,
    packages,
    provenance: {
      schema: "dacs-release-set/v1",
      admission: packages.some((pkg) => pkg.private) ? "preparation" : "strict-five",
      sourceClean: false,
      npmProvenance: false,
    },
    workspacePatterns: patterns,
    workspaceDirectories: listWorkspacePackageDirs(root, patterns),
  };
}

function passedGates(): ReleaseManifest["gates"] {
  return Object.fromEntries(REQUIRED_GATES.map((gate) => [gate, "passed"])) as ReleaseManifest["gates"];
}

function packageOf(name: string, directory: string, extras: Partial<TrainPackage> = {}): TrainPackage {
  return {
    name,
    directory,
    version: PLANNED,
    private: false,
    enginesNode: TRAIN_ENGINES,
    publishAccess: "public",
    publishProvenance: true,
    dependencies: {},
    peerDependencies: {},
    optionalDependencies: {},
    devDependencies: {},
    manifestName: name,
    ...extras,
  };
}

function canary(): ReleaseManifest {
  return {
    schema: "dacs-release-train/v1",
    versioning: "lockstep",
    plannedVersion: PLANNED,
    channel: "canary",
    order: [
      "@kynesyslabs/dacs",
      "@kynesyslabs/dacs-node",
      "@kynesyslabs/dacs-client",
      "@kynesyslabs/dacs-seller",
      "create-dacs-agent",
    ],
    enginesNode: TRAIN_ENGINES,
    gates: passedGates(),
    packages: [
      packageOf("@kynesyslabs/dacs", "."),
      packageOf("@kynesyslabs/dacs-node", "packages/dacs-node", {
        peerDependencies: { "@kynesyslabs/dacs": PLANNED },
      }),
      packageOf("@kynesyslabs/dacs-client", "packages/dacs-client", {
        dependencies: { "@kynesyslabs/dacs-node": PLANNED },
        peerDependencies: { "@kynesyslabs/dacs": PLANNED },
      }),
      packageOf("@kynesyslabs/dacs-seller", "packages/dacs-seller", {
        dependencies: { "@kynesyslabs/dacs-node": PLANNED },
        peerDependencies: { "@kynesyslabs/dacs": PLANNED },
      }),
      packageOf("create-dacs-agent", "packages/create-dacs-agent"),
    ],
    provenance: {
      schema: "dacs-release-set/v1",
      admission: "strict-five",
      sourceClean: true,
      npmProvenance: true,
      slsa: { buildType: "slsa-provenance", builderId: "github-actions:publish-prerelease-gated" },
    },
    workspacePatterns: ["packages/*"],
    workspaceDirectories: [
      "packages/create-dacs-agent",
      "packages/dacs-client",
      "packages/dacs-node",
      "packages/dacs-seller",
    ],
  };
}

function withVersion(manifest: ReleaseManifest, version: string): ReleaseManifest {
  const next = structuredClone(manifest);
  next.plannedVersion = version;
  for (const pkg of next.packages) {
    pkg.version = version;
    for (const section of PUBLISH_SECTIONS) {
      for (const dependency of Object.keys(pkg[section])) {
        if (next.order.includes(dependency)) pkg[section][dependency] = version;
      }
    }
  }
  return next;
}

function stampSha(manifest: ReleaseManifest, sha = "a".repeat(64)): ReleaseManifest {
  const next = structuredClone(manifest);
  const packageSha256: Record<string, string> = {};
  for (const pkg of next.packages) {
    pkg.sha256 = sha;
    packageSha256[pkg.name] = sha;
  }
  next.promotedFrom = { canaryVersion: PLANNED, packageSha256 };
  return next;
}

function count(report: Report, code: FindingCode, packageName?: string): number {
  return report.findings.filter((finding) => finding.code === code
    && (packageName === undefined || finding.package === packageName)).length;
}

function assertAccepted(report: Report): void {
  assert.equal(report.ok, true, JSON.stringify(report.findings, null, 2));
}

describe("release train verifier", () => {
  test("accepts a lockstep canary with aligned engines and passed gates", () => {
    assertAccepted(verifyReleaseTrain(canary()));
  });

  test("treats an equivalent engines string as aligned", () => {
    const manifest = canary();
    const host = manifest.packages[1];
    assert.ok(host);
    host.enginesNode = "^20.19.0|| >=22.12.0";
    assertAccepted(verifyReleaseTrain(manifest));
  });

  test("accepts a stricter client range only when the exception reason is present", () => {
    const refused = canary();
    const client = refused.packages[2];
    assert.ok(client);
    client.enginesNode = "^22.13.0 || >=23.4.0";
    const refusal = verifyReleaseTrain(refused);
    assert.equal(refusal.ok, false);
    assert.equal(count(refusal, "engine-exception-required", "@kynesyslabs/dacs-client"), 1);

    const accepted = canary();
    const acceptedClient = accepted.packages[2];
    assert.ok(acceptedClient);
    acceptedClient.enginesNode = "^22.13.0 || >=23.4.0";
    accepted.enginesExceptions = {
      "@kynesyslabs/dacs-client": {
        reason: "Purchase factories refuse Node 20.19.0. The packed import smoke covers that floor.",
      },
    };
    assertAccepted(verifyReleaseTrain(accepted));
  });

  test("refuses a wider engine range, independent versioning, and a drifted pin", () => {
    const wider = canary();
    const core = wider.packages[0];
    assert.ok(core);
    core.enginesNode = ">=18.0.0";
    assert.equal(count(verifyReleaseTrain(wider), "engine-misaligned", "@kynesyslabs/dacs"), 1);

    const independent = canary();
    independent.versioning = "independent";
    assert.equal(count(verifyReleaseTrain(independent), "versioning-policy"), 1);

    const pinned = canary();
    const node = pinned.packages[1];
    assert.ok(node);
    node.peerDependencies["@kynesyslabs/dacs"] = "^0.1.0-alpha.1";
    assert.equal(count(verifyReleaseTrain(pinned), "internal-pin-mismatch", "@kynesyslabs/dacs-node"), 1);

    const linked = canary();
    const seller = linked.packages[3];
    assert.ok(seller);
    seller.dependencies["@kynesyslabs/dacs-node"] = "file:../dacs-node";
    assert.equal(count(verifyReleaseTrain(linked), "workspace-spec-invalid", "@kynesyslabs/dacs-seller"), 1);

    const devLink = canary();
    const host = devLink.packages[1];
    assert.ok(host);
    host.devDependencies["@kynesyslabs/dacs"] = "file:../..";
    assert.equal(count(verifyReleaseTrain(devLink), "non-registry-dev-dependency", "@kynesyslabs/dacs-node"), 1);

    const later = canary();
    const root = later.packages[0];
    assert.ok(root);
    root.dependencies["@kynesyslabs/dacs-node"] = PLANNED;
    assert.equal(count(verifyReleaseTrain(later), "dependency-order", "@kynesyslabs/dacs"), 1);
  });

  test("refuses a missing gate, a private package, and absent provenance", () => {
    const gated = canary();
    gated.gates.typecheck = "failed";
    assert.equal(count(verifyReleaseTrain(gated), "gate-missing"), 1);

    const hidden = canary();
    const client = hidden.packages[2];
    assert.ok(client);
    client.private = true;
    const hiddenReport = verifyReleaseTrain(hidden);
    assert.equal(count(hiddenReport, "private-not-releasable", "@kynesyslabs/dacs-client"), 1);
    assert.equal(count(hiddenReport, "provenance-missing", "@kynesyslabs/dacs-client"), 0);

    const unsigned = canary();
    unsigned.provenance.npmProvenance = false;
    delete unsigned.provenance.slsa;
    assert.equal(count(verifyReleaseTrain(unsigned), "provenance-missing"), 2);
  });

  test("accepts stable promotion and a canary rollback, and refuses a bad tag move", () => {
    const stable = stampSha(withVersion(canary(), "0.1.0"));
    stable.channel = "stable";
    stable.distTags = { latest: "0.1.0" };
    assertAccepted(verifyReleaseTrain(stable));

    const unpromoted = withVersion(canary(), "0.1.0");
    unpromoted.channel = "stable";
    assert.ok(count(verifyReleaseTrain(unpromoted), "promotion-refused") > 0);

    const claimed = canary();
    claimed.distTags = { latest: PLANNED };
    assert.equal(count(verifyReleaseTrain(claimed), "promotion-refused"), 1);

    const rolled = withVersion(canary(), "0.1.0-alpha.2");
    rolled.deprecations = [{
      name: "@kynesyslabs/dacs",
      version: PLANNED,
      message: "canary integrity conflict; install 0.1.0-alpha.2",
    }];
    rolled.distTags = { next: "0.1.0-alpha.2" };
    assertAccepted(verifyReleaseTrain(rolled));

    const self = canary();
    self.deprecations = [{ name: "@kynesyslabs/dacs", version: PLANNED, message: "no" }];
    self.distTags = { next: PLANNED };
    assert.equal(count(verifyReleaseTrain(self), "deprecation-invalid", "@kynesyslabs/dacs"), 1);

    const blank = canary();
    blank.deprecations = [{ name: "@kynesyslabs/dacs", version: "0.1.0-alpha.0", message: "  " }];
    blank.distTags = { next: PLANNED };
    assert.equal(count(verifyReleaseTrain(blank), "deprecation-invalid", "@kynesyslabs/dacs"), 1);
  });

  test("refuses a workspace package that the policy does not name", () => {
    const manifest = canary();
    manifest.workspaceDirectories = [...(manifest.workspaceDirectories ?? []), "packages/extra"];
    assert.equal(count(verifyReleaseTrain(manifest), "workspace-untracked"), 1);
  });
});

describe("checkout release manifest", () => {
  test("fails closed on this tree's version, engine, provenance, and gate gaps", () => {
    const manifest = loadCheckoutTrain(repoRoot);
    const report = verifyReleaseTrain(manifest);
    assert.deepEqual(manifest.order, [
      "@kynesyslabs/dacs",
      "@kynesyslabs/dacs-node",
      "@kynesyslabs/dacs-client",
      "@kynesyslabs/dacs-seller",
      "create-dacs-agent",
    ]);
    assert.equal(manifest.plannedVersion, "0.1.0-alpha.1");
    assert.equal(manifest.enginesNode, "^20.19.0 || >=22.12.0");
    assert.deepEqual(manifest.packages.map((pkg) => pkg.version), [
      "0.1.0-alpha.0",
      "0.1.0-alpha.0",
      "0.1.0-alpha.0",
      "0.1.0-alpha.0",
      "0.1.0-alpha.0",
    ]);
    const client = manifest.packages.find((pkg) => pkg.name === "@kynesyslabs/dacs-client");
    const host = manifest.packages.find((pkg) => pkg.name === "@kynesyslabs/dacs-node");
    assert.equal(client?.enginesNode, "^22.13.0 || >=23.4.0");
    assert.equal(client?.private, true);
    assert.equal(host?.devDependencies["@kynesyslabs/dacs"], "file:../..");
    assert.equal(report.ok, false);
    assert.equal(report.findings.length, 26);
    assert.equal(count(report, "version-drift"), 5);
    assert.equal(count(report, "internal-pin-mismatch", "@kynesyslabs/dacs-node"), 1);
    assert.equal(count(report, "internal-pin-mismatch", "@kynesyslabs/dacs-client"), 2);
    assert.equal(count(report, "internal-pin-mismatch", "@kynesyslabs/dacs-seller"), 2);
    assert.equal(count(report, "non-registry-dev-dependency", "@kynesyslabs/dacs-node"), 1);
    assert.equal(count(report, "engine-exception-required", "@kynesyslabs/dacs-client"), 1);
    assert.equal(count(report, "engine-misaligned"), 0);
    assert.equal(count(report, "private-not-releasable"), 2);
    assert.equal(count(report, "provenance-missing"), 4);
    assert.equal(count(report, "provenance-missing", "@kynesyslabs/dacs-client"), 1);
    assert.equal(count(report, "provenance-missing", "@kynesyslabs/dacs-seller"), 1);
    assert.equal(report.findings.filter((finding) => finding.code === "provenance-missing" && finding.package === undefined).length, 2);
    assert.equal(count(report, "gate-missing"), REQUIRED_GATES.length);
    assert.equal(count(report, "admission-refused"), 1);
    assert.equal(count(report, "source-unattested"), 1);
    assert.equal(count(report, "workspace-untracked"), 0);
    assert.equal(count(report, "dependency-order"), 0);
  });
});
