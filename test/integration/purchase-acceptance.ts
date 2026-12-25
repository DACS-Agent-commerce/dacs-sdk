import { deepFreeze } from "../../src/internal/deepFreeze.js";
import { TP1_APPROVED_CHAIN_IDENTITY } from "../../src/wire/node-endpoint.js";
import { DUPLICATE_REPORT_ROW_WHY } from "../conformance/acceptance/ledger.js";
import { count, coverage, type Catalog, type Count, type Run } from "../conformance/acceptance/trace.js";
import {
  DUPLICATE_REPORT_ROW_REASON,
  hostHasInstalledCase,
  hostOwnersMatch,
  packagesMatch,
  UNCHECKED_IN_STEP_1,
  type Candidate,
  type ComparisonVerdict,
  type GateDecision,
  type GateRefusal,
  type HostEvidence,
  type HostKind,
  type HostReport,
  type HostStatus,
  type JoinSummary,
  type RunnerRequest,
  type UnreadableFile,
} from "./purchase-acceptance-schemas.js";

export {
  CAPABILITIES,
  DUPLICATE_REPORT_ROW_REASON,
  GATE_REFUSALS,
  HOLDS,
  HOST_OWNERS,
  HOSTS,
  LIVE_OWNER,
  MAX_CREDENTIAL_CALLS_PER_JOB,
  NONCE_PRIVACY_CASES,
  readCandidate,
  readComparisonVerdict,
  readHostEvidence,
  readObservationBundle,
  readRunnerRequest,
  UNCHECKED_IN_STEP_1,
  type Candidate,
  type ComparisonVerdict,
  type GateDecision,
  type GateRefusal,
  type HostEvidence,
  type HostKind,
  type HostReport,
  type HostStatus,
  type JoinSummary,
  type ObservationBundle,
  type RunnerRequest,
  type UncheckedStep1Check,
  type UnreadableFile,
} from "./purchase-acceptance-schemas.js";

/** Dedicated tests decide cases about the Agreement record on the chain (`runFromReport`); no model course exists for them. */
const GROUPS_WITHOUT_COURSE: ReadonlySet<string> = new Set(["agreement-record"]);
const needsCourse = (catalog: Catalog, caseId: string): boolean =>
  !GROUPS_WITHOUT_COURSE.has(catalog.cases.find((c) => c.id === caseId)?.group ?? "");

function deny(refusal: GateRefusal, reason: string): GateDecision {
  return deepFreeze({ allowed: false, refusal, reason, authority: "none" });
}

const exceeds = (c: Count, limit: number): boolean => (c.known ? c.n : c.atLeast) > limit;

function hasSecondPayment(run: Run): boolean {
  const jobs = new Set<string>([
    ...run.seen.map((e) => e.job).filter((j): j is string => j !== undefined),
    ...run.answers.map((a) => a.job),
  ]);
  for (const job of jobs.size > 0 ? jobs : [undefined]) {
    if (exceeds(count(run, "payment", "buyer", job), 1)) return true;
    if (exceeds(count(run, "committed payment", "buyer", job), 1)) return true;
    if (exceeds(count(run, "payment", "seller", job), 0)) return true;
  }
  if (jobs.size > 0) {
    const noJob = (by: "buyer" | "seller", committedOnly: boolean): number =>
      run.seen.filter((e) => e.event === "payment" && e.by === by && e.job === undefined && (committedOnly ? e.committed === "yes" : e.happened === "yes")).length;
    if (noJob("buyer", false) > 1 || noJob("buyer", true) > 1 || noJob("seller", false) > 0) return true;
  }
  return false;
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
  "catalog-mismatch", "duplicate-host", "host-has-no-installed-cases", "host-owner-mismatch", "build-mismatch",
  "package-mismatch", "stale-renderer", "host-substitution", "owner-mismatch", "unknown-case", "unowned-case",
  "run-build-mismatch", "run-catalog-mismatch", "case-failed", "comparison-digest-mismatch",
  "comparison-host-substitution", "second-payment", "unreadable-counted-as-zero", "forbidden-effect",
  "comparison-not-matched", "run-package-mismatch", "comparison-run-mismatch",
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
  const listedComparisons = new Set([...hostMap.values()].flatMap((h) => h.comparisonDigests));
  const caseState = new Map(catalog.cases.map((c) => [c.id, c.state]));
  const hostReports: HostReport[] = [];
  for (const claimed of candidate.claimedHosts) {
    const hasInstalled = hostHasInstalledCase(catalog, claimed);
    const ev = hostMap.get(claimed);
    if (!ev) {
      const reasons: string[] = [];
      if (candidate.catalogDigest !== catalog.digest) reasons.push("catalog-mismatch");
      if (!hasInstalled) reasons.push("host-has-no-installed-cases");
      reasons.push("missing-host-evidence");
      hostReports.push({
        host: claimed,
        status: reasons.some((r) => HARD_FAILURES.has(r)) ? "failed" : "incomplete",
        activeHolds: [],
        reasons,
        coverage: null,
      });
      continue;
    }
    const reasons: string[] = [];
    const add = (r: string) => { if (!reasons.includes(r)) reasons.push(r); };
    if (candidate.catalogDigest !== catalog.digest) add("catalog-mismatch");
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
    if ([...cmpMap.values()].some((c) => ev.owners.includes(c.by) && c.build === candidate.build && c.catalog === catalog.digest && !ev.comparisonDigests.includes(c.digest))) add("unlisted-comparison");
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
      if (hasSecondPayment(run)) add("second-payment");
      if (caseState.get(run.case) !== "waits for the change of version" && run.judged?.result === "failed") add("case-failed");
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
        if (lines.some((l) => l.result === "unknown" && l.why === DUPLICATE_REPORT_ROW_WHY)) add(DUPLICATE_REPORT_ROW_REASON);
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
  const hasUnlistedNonMatchedCmp = [...cmpMap.values()].some(
    (c) => c.build === candidate.build && c.catalog === catalog.digest && c.status !== "matched" && !listedComparisons.has(c.digest),
  );
  const hasLeftOutFailedRun = overallCoverage.leftOut.some((item) => {
    const r = runMap.get(item.run);
    return r !== undefined
      && r.on.build === candidate.build
      && r.catalog === catalog.digest
      && caseState.get(r.case) !== "waits for the change of version"
      && r.judged?.result === "failed";
  });
  const hasFixtureSecondPayment = [...runMap.values()].some(
    (r) => r.kind === "fixture" && r.on.build === candidate.build && r.catalog === catalog.digest && hasSecondPayment(r),
  );
  if (hasUnlistedNonMatchedCmp || hasLeftOutFailedRun || hasFixtureSecondPayment) complete = false;
  return deepFreeze({
    candidateBuild: candidate.build,
    catalogDigest: catalog.digest,
    hostReports,
    heldHosts,
    unclaimedHosts,
    overallCoverage,
    unreadable: [...unreadable],
    openCases,
    unchecked: UNCHECKED_IN_STEP_1,
    complete,
    authority: "none",
  });
}
