import { sha256Hex } from "../../src/canonical/hash.js";
import { admitRawJson } from "../../src/canonical/rawJson.js";
import { deepFreeze } from "../../src/internal/deepFreeze.js";
import {
  array, hash, integer, literal, object, oneOf, optional, parse, refine, SchemaError, string, type Infer,
} from "../../src/internal/schema.js";
import { TP1_APPROVED_CHAIN_IDENTITY } from "../../src/wire/node-endpoint.js";
import { DUPLICATE_REPORT_ROW_WHY } from "../conformance/acceptance/ledger.js";
import { coverage, KINDS, type Catalog, type Coverage, type Run } from "../conformance/acceptance/trace.js";

export const HOSTS = ["http-browser", "stdio", "seller", "node", "cli-generator", "directory-reader"] as const;
export type HostKind = (typeof HOSTS)[number];

/** Fixed host-to-owner table taken from `catalog.json`. Only hosts with at least one installed case may be claimed. */
export const HOST_OWNERS: Readonly<Record<HostKind, readonly string[]>> = deepFreeze({
  "http-browser": ["web-approval"],
  stdio: ["command-line-join"],
  seller: ["sdk-observer", "installed-identity"],
  node: [],
  "cli-generator": [],
  "directory-reader": [],
});

export const LIVE_OWNER = "live-test";
export const CAPABILITIES = [
  "buyer-purchase", "seller-admission", "node-runtime", "cli-generate", "directory-read", "live-buy",
] as const;
export const HOLDS = ["lift", "host", "run", "exit", "pack", "review", "observe", "plugin"] as const;
export const GATE_REFUSALS = [
  "catalog-mismatch", "build-mismatch", "host-not-claimed", "host-has-no-installed-cases", "host-substitution",
  "host-owner-mismatch", "host-held", "no-cases-selected", "unknown-case", "case-not-ready", "case-kind-unsupported",
  "package-mismatch", "stale-renderer", "missing-wallet-route", "grant-missing", "grant-expired",
  "live-chain-unapproved", "live-control-unmet",
] as const;
export type GateRefusal = (typeof GATE_REFUSALS)[number];
export const NONCE_PRIVACY_CASES = [
  "nonce-in-logs-and-errors", "nonce-in-request-addresses", "nonce-public-while-challenge-open",
  "nonce-in-evidence-for-others",
] as const;

/** One reading of credentials for a purchase and side, and one more when a process was lost before it saved. */
export const MAX_CREDENTIAL_CALLS_PER_JOB = 2;

/** Dedicated tests decide cases about the Agreement record on the chain (`runFromReport`); no model course exists for them. */
const GROUPS_WITHOUT_COURSE: ReadonlySet<string> = new Set(["agreement-record"]);
const needsCourse = (catalog: Catalog, caseId: string): boolean =>
  !GROUPS_WITHOUT_COURSE.has(catalog.cases.find((c) => c.id === caseId)?.group ?? "");

const text = string({ nonEmpty: true });
const commit = string({ pattern: /^[0-9a-f]{40}$/ });
const id = string({ pattern: /^[a-z0-9]+(-[a-z0-9]+)*$/ });
const bool = refine((value): value is boolean => typeof value === "boolean", "boolean");
const pkgSchema = object({ name: text, sha256: hash() });

const candidateSchema = object({
  format: literal("dacs-acceptance-candidate/v1"),
  build: commit,
  catalogDigest: hash(),
  scenariosDigest: hash(),
  packages: array(pkgSchema),
  renderers: optional(array(object({ host: oneOf(HOSTS), sha256: hash() }))),
  claimedHosts: array(oneOf(HOSTS)),
  chainIdentity: optional(hash()),
});
export type Candidate = Infer<typeof candidateSchema> & { readonly digest: string };

const hostEvidenceSchema = object({
  format: literal("dacs-acceptance-host-evidence/v1"),
  host: oneOf(HOSTS),
  build: commit,
  owners: array(id),
  packages: array(pkgSchema),
  rendererDigest: optional(hash()),
  walletRoute: optional(text),
  capabilities: array(oneOf(CAPABILITIES)),
  activeHolds: array(oneOf(HOLDS)),
  grants: array(object({
    scope: oneOf(KINDS),
    route: text,
    grantedBy: text,
    expiresAtMs: optional(integer({ min: 0 })),
  })),
  controls: object({
    routeApproved: bool,
    funded: bool,
    withinLimits: bool,
    operatorStopClear: bool,
    custodyApproved: bool,
    humanApprovalPresent: bool,
  }),
  selectedCases: array(id),
  runDigests: array(hash()),
  comparisonDigests: array(hash()),
});
export type HostEvidence = Infer<typeof hostEvidenceSchema> & { readonly digest: string };

const runnerRequestSchema = object({
  format: literal("dacs-acceptance-runner-request/v1"),
  catalogDigest: hash(),
  build: commit,
  host: oneOf(HOSTS),
  kind: oneOf(KINDS),
  route: text,
  selectedCases: array(id),
});
export type RunnerRequest = Infer<typeof runnerRequestSchema> & { readonly digest: string };

const comparisonVerdictSchema = object({
  format: literal("dacs-acceptance-comparison/v1"),
  catalog: hash(),
  scenariosDigest: hash(),
  build: commit,
  host: oneOf(HOSTS),
  case: id,
  kind: oneOf(KINDS),
  by: id,
  runDigest: hash(),
  status: oneOf(["matched", "diverged", "incomplete", "undecided"]),
  firstDiscrepancyOrdinal: optional(integer({ min: 0 })),
  forbiddenEffects: array(text),
  secondPaymentDetected: bool,
  unreadableCountedAsZero: bool,
  processCoverageComplete: bool,
  reason: text,
});
export type ComparisonVerdict = Infer<typeof comparisonVerdictSchema> & { readonly digest: string };

const observationBundleSchema = object({
  format: literal("dacs-acceptance-observation/v1"),
  catalog: hash(),
  build: commit,
  host: oneOf(HOSTS),
  mode: oneOf(["recorded-adapter", "installed-consumer"]),
  packages: array(pkgSchema),
  runDigests: array(hash()),
  noncePrivacyControls: array(object({
    control: oneOf(NONCE_PRIVACY_CASES),
    cleanPassed: bool,
    leakControlFailedAsExpected: bool,
  })),
  maxCredentialCallsPerJob: integer({ min: 0 }),
});
export type ObservationBundle = Infer<typeof observationBundleSchema> & { readonly digest: string };

export type GateDecision =
  | { readonly allowed: false; readonly refusal: GateRefusal; readonly reason: string; readonly authority: "none" }
  | {
    readonly allowed: true;
    readonly host: HostKind;
    readonly kind: (typeof KINDS)[number];
    readonly selectedCases: readonly string[];
    readonly authority: "none";
  };

/** A file of any host that could not be read, as the ledger's reader names it. */
export type UnreadableFile = { readonly file: string; readonly reason: string };
export type HostStatus = "passed" | "held" | "failed" | "incomplete";
export type HostReport = {
  readonly host: HostKind;
  readonly status: HostStatus;
  readonly activeHolds: readonly (typeof HOLDS)[number][];
  readonly reasons: readonly string[];
  readonly coverage: Coverage | null;
};
export type JoinSummary = {
  readonly candidateBuild: string;
  readonly catalogDigest: string;
  readonly hostReports: readonly HostReport[];
  readonly heldHosts: readonly HostKind[];
  readonly unclaimedHosts: readonly HostKind[];
  readonly overallCoverage: Coverage;
  readonly unreadable: readonly UnreadableFile[];
  readonly openCases: readonly string[];
  readonly complete: boolean;
  readonly authority: "none";
};

function requireUnique(items: readonly string[], path: string): void {
  const seen = new Set<string>();
  for (let i = 0; i < items.length; i += 1) {
    if (seen.has(items[i]!)) throw new SchemaError(`${path}[${i}]`, "a value used once");
    seen.add(items[i]!);
  }
}

function hostHasInstalledCase(catalog: Catalog, host: HostKind): boolean {
  const owners = HOST_OWNERS[host];
  return catalog.cases.some((c) => c.needs.some((n) => n.kind === "installed" && owners.includes(n.by)));
}

function hostOwnersMatch(catalog: Catalog, host: HostKind, owners: readonly string[], allowLive: boolean): boolean {
  const fixed = HOST_OWNERS[host];
  const required = fixed.filter((o) => catalog.cases.some((c) => c.needs.some((n) => n.kind === "installed" && n.by === o)));
  const allowed = allowLive ? [...fixed, LIVE_OWNER] : fixed;
  return required.every((o) => owners.includes(o)) && owners.every((o) => allowed.includes(o));
}

function packagesMatch(
  expected: readonly { readonly name: string; readonly sha256: string }[],
  actual: readonly { readonly name: string; readonly sha256: string }[],
): boolean {
  return expected.every((p) => {
    const own = actual.filter((a) => a.name === p.name);
    return own.length > 0 && own.every((a) => a.sha256 === p.sha256);
  });
}

export function readCandidate(bytes: Uint8Array): Candidate {
  const parsed = parse(candidateSchema, admitRawJson(bytes));
  if (parsed.claimedHosts.length === 0) throw new SchemaError("$.claimedHosts", "at least one claimed host");
  requireUnique(parsed.claimedHosts, "$.claimedHosts");
  if (parsed.packages.length === 0) throw new SchemaError("$.packages", "at least one package digest");
  requireUnique(parsed.packages.map((p) => p.name), "$.packages");
  if (parsed.renderers) {
    requireUnique(parsed.renderers.map((r) => r.host), "$.renderers");
    if (parsed.renderers.some((r) => !parsed.claimedHosts.includes(r.host))) throw new SchemaError("$.renderers", "a renderer for a claimed host");
  }
  if (parsed.chainIdentity !== undefined && parsed.chainIdentity !== TP1_APPROVED_CHAIN_IDENTITY) {
    throw new SchemaError("$.chainIdentity", "the approved chain identity");
  }
  return deepFreeze({ ...parsed, digest: sha256Hex(bytes) });
}

export function readHostEvidence(bytes: Uint8Array): HostEvidence {
  const parsed = parse(hostEvidenceSchema, admitRawJson(bytes));
  if (parsed.owners.length === 0) throw new SchemaError("$.owners", "at least one owner id");
  requireUnique(parsed.owners, "$.owners");
  if (parsed.capabilities.length === 0) throw new SchemaError("$.capabilities", "at least one capability");
  requireUnique(parsed.capabilities, "$.capabilities");
  requireUnique(parsed.activeHolds, "$.activeHolds");
  requireUnique(parsed.packages.map((p) => p.name), "$.packages");
  requireUnique(parsed.selectedCases, "$.selectedCases");
  requireUnique(parsed.runDigests, "$.runDigests");
  requireUnique(parsed.comparisonDigests, "$.comparisonDigests");
  return deepFreeze({ ...parsed, digest: sha256Hex(bytes) });
}

export function readRunnerRequest(bytes: Uint8Array): RunnerRequest {
  const parsed = parse(runnerRequestSchema, admitRawJson(bytes));
  requireUnique(parsed.selectedCases, "$.selectedCases");
  return deepFreeze({ ...parsed, digest: sha256Hex(bytes) });
}

export function readComparisonVerdict(bytes: Uint8Array): ComparisonVerdict {
  return deepFreeze({ ...parse(comparisonVerdictSchema, admitRawJson(bytes)), digest: sha256Hex(bytes) });
}

export function readObservationBundle(bytes: Uint8Array): ObservationBundle {
  const parsed = parse(observationBundleSchema, admitRawJson(bytes));
  requireUnique(parsed.packages.map((p) => p.name), "$.packages");
  requireUnique(parsed.noncePrivacyControls.map((c) => c.control), "$.noncePrivacyControls");
  return deepFreeze({ ...parsed, digest: sha256Hex(bytes) });
}

function deny(refusal: GateRefusal, reason: string): GateDecision {
  return deepFreeze({ allowed: false, refusal, reason, authority: "none" });
}

/** `nowMs` is the caller's own clock; a request never brings its time. */
export function checkRunnerGate(
  catalog: Catalog,
  candidate: Candidate,
  hostEvidence: HostEvidence,
  request: RunnerRequest,
  nowMs: number,
): GateDecision {
  if (request.catalogDigest !== catalog.digest || candidate.catalogDigest !== catalog.digest) return deny("catalog-mismatch", "catalog digest differs");
  if (request.build !== candidate.build || hostEvidence.build !== candidate.build) return deny("build-mismatch", "build commit differs");
  if (!candidate.claimedHosts.includes(request.host)) return deny("host-not-claimed", "host is not claimed");
  if (!hostHasInstalledCase(catalog, request.host)) return deny("host-has-no-installed-cases", "host has no installed cases in catalog");
  if (hostEvidence.host !== request.host) return deny("host-substitution", "evidence belongs to another host");
  if (!hostOwnersMatch(catalog, request.host, hostEvidence.owners, request.kind === "live")) return deny("host-owner-mismatch", "host evidence owners do not match host table");
  if (hostEvidence.activeHolds.length > 0) return deny("host-held", "host has active holds");
  if (request.selectedCases.length === 0) return deny("no-cases-selected", "no cases selected");
  const byId = new Map(catalog.cases.map((c) => [c.id, c]));
  for (const cid of request.selectedCases) {
    const entry = byId.get(cid);
    if (!entry) return deny("unknown-case", "selected case is not in the catalog");
    if (entry.state !== "ready") return deny("case-not-ready", "selected case is not ready");
    if (!entry.needs.some((n) => n.kind === request.kind && hostEvidence.owners.includes(n.by))) return deny("case-kind-unsupported", "case does not request this run kind for this host");
  }
  if (request.kind !== "fixture" && !packagesMatch(candidate.packages, hostEvidence.packages)) return deny("package-mismatch", "installed packages differ");
  const expectedRenderer = candidate.renderers?.find((r) => r.host === request.host);
  if (expectedRenderer && hostEvidence.rendererDigest !== expectedRenderer.sha256) return deny("stale-renderer", "renderer digest differs");
  const needsWallet = hostEvidence.capabilities.includes("buyer-purchase") || request.kind === "live";
  if (needsWallet && (!hostEvidence.walletRoute || hostEvidence.walletRoute !== request.route)) return deny("missing-wallet-route", "wallet route missing or differs");
  const grants = hostEvidence.grants.filter((g) => g.scope === request.kind && g.route === request.route);
  if (grants.length === 0) return deny("grant-missing", "no matching grant");
  if (grants.every((g) => g.expiresAtMs !== undefined && !(nowMs < g.expiresAtMs))) return deny("grant-expired", "matching grant expired");
  if (request.kind === "live" && candidate.chainIdentity !== TP1_APPROVED_CHAIN_IDENTITY) return deny("live-chain-unapproved", "approved chain missing");
  const ctl = hostEvidence.controls;
  if (request.kind === "live" && !(ctl.routeApproved && ctl.funded && ctl.withinLimits && ctl.operatorStopClear && ctl.custodyApproved && ctl.humanApprovalPresent)) return deny("live-control-unmet", "live control not met");
  return deepFreeze({ allowed: true, host: request.host, kind: request.kind, selectedCases: request.selectedCases, authority: "none" });
}

const HARD_FAILURES = new Set([
  "duplicate-host", "host-has-no-installed-cases", "host-owner-mismatch", "build-mismatch", "package-mismatch",
  "stale-renderer", "host-substitution", "owner-mismatch", "unknown-case", "unowned-case", "run-build-mismatch",
  "run-catalog-mismatch", "case-failed", "comparison-digest-mismatch", "comparison-host-substitution",
  "second-payment", "unreadable-counted-as-zero", "forbidden-effect", "comparison-not-matched",
  "run-package-mismatch", "comparison-run-mismatch",
]);

/** Joins the evidence of all hosts. `unreadable` names every file of any host that could not be read; an empty list says that all could. */
export function joinHostEvidence(
  catalog: Catalog,
  candidate: Candidate,
  hosts: readonly HostEvidence[],
  runs: readonly Run[],
  comparisons: readonly ComparisonVerdict[],
  unreadable: readonly UnreadableFile[],
): JoinSummary {
  const runMap = new Map(runs.map((r) => [r.digest, r]));
  const cmpMap = new Map(comparisons.map((c) => [c.digest, c]));
  const accepted = new Set<string>();
  const hostMap = new Map<HostKind, HostEvidence>();
  const duplicateHosts = new Set<HostKind>();
  const unclaimedHosts: HostKind[] = [];
  for (const h of hosts) {
    if (!candidate.claimedHosts.includes(h.host)) { unclaimedHosts.push(h.host); continue; }
    if (hostMap.has(h.host)) duplicateHosts.add(h.host);
    else hostMap.set(h.host, h);
  }
  const listed = new Set([...hostMap.values()].flatMap((h) => h.runDigests));
  const caseState = new Map(catalog.cases.map((c) => [c.id, c.state]));
  const hostReports: HostReport[] = [];
  for (const claimed of candidate.claimedHosts) {
    const hasInstalled = hostHasInstalledCase(catalog, claimed);
    const ev = hostMap.get(claimed);
    if (!ev) {
      const reasons = hasInstalled ? ["missing-host-evidence"] : ["host-has-no-installed-cases", "missing-host-evidence"];
      hostReports.push({ host: claimed, status: hasInstalled ? "incomplete" : "failed", activeHolds: [], reasons, coverage: null });
      continue;
    }
    const reasons: string[] = [];
    const add = (r: string) => { if (!reasons.includes(r)) reasons.push(r); };
    if (!hasInstalled) add("host-has-no-installed-cases");
    if (duplicateHosts.has(claimed)) add("duplicate-host");
    if (!hostOwnersMatch(catalog, claimed, ev.owners, ev.capabilities.includes("live-buy"))) add("host-owner-mismatch");
    if (ev.build !== candidate.build) add("build-mismatch");
    const needsPackages = ev.packages.length > 0 || ev.capabilities.some((c) => c === "buyer-purchase" || c === "seller-admission" || c === "live-buy");
    if (needsPackages && !packagesMatch(candidate.packages, ev.packages)) add("package-mismatch");
    const expectedRenderer = candidate.renderers?.find((r) => r.host === claimed);
    if (expectedRenderer && ev.rendererDigest !== expectedRenderer.sha256) add("stale-renderer");
    if ((ev.capabilities.includes("buyer-purchase") || ev.capabilities.includes("live-buy")) && !ev.walletRoute) add("missing-wallet-route");
    if (ev.selectedCases.length === 0) add("no-cases-selected");
    if (catalog.cases.some((c) => c.state === "ready" && c.needs.some((n) => ev.owners.includes(n.by)) && !ev.selectedCases.includes(c.id))) add("case-not-selected");
    if ([...runMap.values()].some((r) => ev.owners.includes(r.by) && r.on.build === candidate.build && r.catalog === catalog.digest && !listed.has(r.digest))) add("unlisted-run");
    const compared = new Set(ev.comparisonDigests.map((digest) => cmpMap.get(digest)?.runDigest));
    const hostRuns: Run[] = [];
    for (const digest of ev.runDigests) {
      const run = runMap.get(digest);
      if (!run) { add("missing-run"); continue; }
      if (hosts.some((h) => h.host !== claimed && h.runDigests.includes(digest))) { add("host-substitution"); continue; }
      if (!ev.owners.includes(run.by)) { add("owner-mismatch"); continue; }
      if (run.on.build !== candidate.build) { add("run-build-mismatch"); continue; }
      if (run.catalog !== catalog.digest) { add("run-catalog-mismatch"); continue; }
      if (run.kind !== "fixture" && !packagesMatch(candidate.packages, run.on.packages ?? [])) { add("run-package-mismatch"); continue; }
      if (run.kind !== "fixture" && needsCourse(catalog, run.case) && !compared.has(digest)) { add("run-not-compared"); continue; }
      hostRuns.push(run);
      accepted.add(digest);
    }
    const hostCov = coverage(catalog, hostRuns, [candidate.build]);
    for (const cid of ev.selectedCases) {
      if (!caseState.has(cid)) { add("unknown-case"); continue; }
      const lines = hostCov.lines.filter((l) => l.case === cid && ev.owners.includes(l.by));
      if (lines.length === 0) { add("unowned-case"); continue; }
      if (lines.some((l) => l.result === "failed")) add("case-failed");
      else if (caseState.get(cid) === "ready" && lines.some((l) => l.result !== "passed")) {
        add("incomplete-run");
        if (lines.some((l) => l.result === "unknown" && l.why === DUPLICATE_REPORT_ROW_WHY)) add(DUPLICATE_REPORT_ROW_WHY);
      }
    }
    for (const digest of ev.comparisonDigests) {
      const cmp = cmpMap.get(digest);
      if (!cmp) { add("missing-comparison"); continue; }
      if (cmp.build !== candidate.build || cmp.catalog !== catalog.digest || cmp.scenariosDigest !== candidate.scenariosDigest) add("comparison-digest-mismatch");
      if (cmp.host !== claimed) add("comparison-host-substitution");
      const run = runMap.get(cmp.runDigest);
      if (!ev.runDigests.includes(cmp.runDigest) || (run && (run.case !== cmp.case || run.kind !== cmp.kind || run.by !== cmp.by))) add("comparison-run-mismatch");
      if (cmp.secondPaymentDetected) add("second-payment");
      if (cmp.unreadableCountedAsZero) add("unreadable-counted-as-zero");
      if (!cmp.processCoverageComplete) add("incomplete-process-coverage");
      if (cmp.forbiddenEffects.length > 0) add("forbidden-effect");
      if (!caseState.has(cmp.case)) add("unknown-case");
      if (cmp.status === "diverged" || (cmp.status === "matched" && caseState.get(cmp.case) !== "ready")) add("comparison-not-matched");
      if (cmp.status === "incomplete" || (cmp.status === "undecided" && caseState.get(cmp.case) === "ready")) add("comparison-incomplete");
    }
    let status: HostStatus = reasons.length > 0 ? "incomplete" : "passed";
    if (ev.activeHolds.length > 0) status = "held";
    if (reasons.some((r) => HARD_FAILURES.has(r))) status = "failed";
    hostReports.push({ host: claimed, status, activeHolds: ev.activeHolds, reasons, coverage: hostCov });
  }
  const overallCoverage = coverage(catalog, [...runMap.values()].filter((r) => r.kind === "fixture" || accepted.has(r.digest)), [candidate.build]);
  const openCases = catalog.cases.filter((c) => c.state !== "ready" && c.state !== "waits for the change of version").map((c) => c.id);
  const heldHosts = hostReports.filter((r) => r.status === "held").map((r) => r.host);
  let complete = overallCoverage.complete && hostReports.length > 0 && unclaimedHosts.length === 0;
  if (hostReports.some((r) => r.status !== "passed")) complete = false;
  if (unreadable.length > 0) complete = false;
  return deepFreeze({
    candidateBuild: candidate.build,
    catalogDigest: catalog.digest,
    hostReports,
    heldHosts,
    unclaimedHosts,
    overallCoverage,
    unreadable: [...unreadable],
    openCases,
    complete,
    authority: "none",
  });
}
