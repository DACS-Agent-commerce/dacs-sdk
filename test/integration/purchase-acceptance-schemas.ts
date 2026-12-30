import { sha256Hex } from "../../src/canonical/hash.js";
import { admitRawJson } from "../../src/canonical/rawJson.js";
import { deepFreeze } from "../../src/internal/deepFreeze.js";
import {
  array, hash, integer, literal, object, oneOf, optional, parse, refine, SchemaError, string, type Infer,
} from "../../src/internal/schema.js";
import { TP1_APPROVED_CHAIN_IDENTITY } from "../../src/wire/node-endpoint.js";
import { KINDS, type Catalog, type Coverage } from "../conformance/acceptance/trace.js";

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

/** Key recorded in host report reasons when a case matched more than one report row without a failure. */
export const DUPLICATE_REPORT_ROW_REASON = "duplicate-report-row";

/** Checks reserved for the second acceptance stage and not performed by `joinHostEvidence`. */
export const UNCHECKED_IN_STEP_1 = deepFreeze([
  "observations",
  "nonce-checks",
  "course-replay",
  "switch-proof",
  "signed-open-cases",
  "vet-matrix",
] as const);
export type UncheckedStep1Check = (typeof UNCHECKED_IN_STEP_1)[number];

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
  readonly unchecked: readonly UncheckedStep1Check[];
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

export function hostHasInstalledCase(catalog: Catalog, host: HostKind): boolean {
  const owners = HOST_OWNERS[host];
  return catalog.cases.some((c) => c.needs.some((n) => n.kind === "installed" && owners.includes(n.by)));
}

export function hostOwnersMatch(catalog: Catalog, host: HostKind, owners: readonly string[], allowLive: boolean): boolean {
  const fixed = HOST_OWNERS[host];
  const required = fixed.filter((o) => catalog.cases.some((c) => c.needs.some((n) => n.kind === "installed" && n.by === o)));
  const allowed = allowLive ? [...fixed, LIVE_OWNER] : fixed;
  return required.every((o) => owners.includes(o)) && owners.every((o) => allowed.includes(o));
}

export function packagesMatch(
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

const acceptanceFields = {
  format: literal("dacs-acceptance-open-cases/v1"),
  catalog: hash(), build: commit, cases: array(id), signature: string({ pattern: /^[0-9a-f]{128}$/ }),
};
const openCaseAcceptanceSchema = object(acceptanceFields);
export const digestedAcceptanceSchema = object({ ...acceptanceFields, digest: hash() });
export type OpenCaseAcceptance = Infer<typeof digestedAcceptanceSchema>;

export function readOpenCaseAcceptance(bytes: Uint8Array): OpenCaseAcceptance {
  const parsed = parse(openCaseAcceptanceSchema, admitRawJson(bytes));
  requireUnique(parsed.cases, "$.cases");
  return deepFreeze({ ...parsed, digest: sha256Hex(bytes) });
}

export const candidateProofSchema = object({
  build: commit, packages: array(pkgSchema), selfVetRefused: bool, oldApprovalSourceAbsent: bool, switchOff: bool,
});
export const evidenceComparisonSchema = object({
  build: commit, unexpectedDifferences: integer({ min: 0 }), forbiddenCalls: integer({ min: 0 }), testNames: array(text),
});
export const identityCountsSchema = object({
  build: commit, totalTests: integer({ min: 0 }), passedTests: integer({ min: 0 }), testNames: array(text),
});
export const vetMatrixSchema = object({
  build: commit, totalCases: integer({ min: 0 }), failedCases: integer({ min: 0 }), testNames: array(text),
});
