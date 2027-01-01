import { generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { contentHash, sha256Hex } from "../../src/canonical/hash.js";
import { rawPublicKey } from "../../src/crypto/ed25519Verify.js";
import { RawJsonAdmissionError } from "../../src/canonical/rawJson.js";
import { SchemaError } from "../../src/internal/schema.js";
import { TP1_APPROVED_CHAIN_IDENTITY } from "../../src/wire/node-endpoint.js";
import { DUPLICATE_REPORT_ROW_WHY, runFromReport } from "../conformance/acceptance/ledger.js";
import { judgeRun, readExpected } from "../conformance/acceptance/compare.js";
import { play, spread, tally } from "../conformance/acceptance/model.js";
import { EVENTS, readCatalog, readRun, type Catalog, type Run } from "../conformance/acceptance/trace.js";
import {
  EXPECTED_EVIDENCE_TESTS,
  EXPECTED_IDENTITY_TESTS,
  EXPECTED_VET_MATRIX_CASES,
  OPEN_CASE_ACCEPTANCE_DOMAIN,
  observedDigest,
  readOpenCaseAcceptance,
  repeatJointCandidate,
  type JointRepeatInput,
  type ObservationBundle,
  checkRunnerGate,
  DUPLICATE_REPORT_ROW_REASON,
  joinHostEvidence,
  MAX_CREDENTIAL_CALLS_PER_JOB,
  readCandidate,
  readComparisonVerdict,
  readHostEvidence,
  readObservationBundle,
  readRunnerRequest,
  UNCHECKED_IN_STEP_1,
  type Candidate,
  type ComparisonVerdict,
  type HostEvidence,
  type RunnerRequest,
} from "./purchase-acceptance.js";

const BUILD_A = "a".repeat(40);
const BUILD_B = "b".repeat(40);
const SCENARIOS_DIGEST = "c".repeat(64);
const PKG_SHA_A = "1".repeat(64);
const PKG_SHA_B = "2".repeat(64);
const RENDERER_SHA_A = "3".repeat(64);
const RENDERER_SHA_B = "4".repeat(64);
const UNKNOWN_DIGEST = "9".repeat(64);
const BAD_CHAIN = "f".repeat(64);
const ROUTE = "https://seller.example.test/pay";

const toBytes = (value: unknown): Uint8Array => Buffer.from(JSON.stringify(value), "utf8");
const stripDigest = <T extends { digest: string }>(value: T): Omit<T, "digest"> => {
  const rest: Partial<T> = { ...value };
  delete rest.digest;
  return rest as Omit<T, "digest">;
};

interface CatalogOptions {
  completeOnly?: boolean;
  includeAgreement?: boolean;
  agreementGroup?: string;
}

function makeCatalog(options: CatalogOptions = {}): Catalog {
  const cases: Record<string, unknown>[] = [
    {
      id: "c-web",
      group: "purchase",
      rule: "rule-main",
      state: "ready",
      needs: [{ kind: "installed", by: "web-approval" }],
    },
    {
      id: "c-stdio",
      group: "purchase",
      rule: "rule-main",
      state: "ready",
      needs: [{ kind: "installed", by: "command-line-join" }],
    },
    {
      id: "c-prep",
      group: "purchase",
      rule: "rule-main",
      state: "ready",
      needs: [{ kind: "fixture", by: "case-list" }],
    },
  ];
  if (!options.completeOnly) {
    cases.push(
      {
        id: "c-open",
        group: "purchase",
        rule: "rule-main",
        state: "waits for words",
        waitsFor: "waiting for specification text",
        needs: [{ kind: "installed", by: "web-approval" }],
      },
      {
        id: "c-live",
        group: "purchase",
        rule: "rule-main",
        state: "ready",
        needs: [{ kind: "live", by: "live-test" }],
      },
    );
  }
  if (options.includeAgreement) {
    cases.push({
      id: "c-agreement",
      group: options.agreementGroup ?? "agreement-record",
      rule: "rule-main",
      state: "ready",
      needs: [{ kind: "installed", by: "web-approval" }],
    });
  }
  const groups: Record<string, unknown>[] = [
    { id: "purchase", about: "Standard purchase cases.", counted: [] },
  ];
  if (options.includeAgreement) {
    groups.push({
      id: "agreement-record",
      about: "Agreement record cases.",
      counted: [],
    });
  }
  return readCatalog(toBytes({
    format: "dacs-acceptance-cases/v1",
    standardRevision: "d".repeat(40),
    owners: [
      { id: "web-approval", about: "Browser host owner" },
      { id: "command-line-join", about: "Stdio host owner" },
      { id: "case-list", about: "Fixture owner" },
      { id: "live-test", about: "Live testnet owner" },
      { id: "sdk-observer", about: "Seller observer owner" },
      { id: "installed-identity", about: "Installed identity owner" },
    ],
    rules: [{ id: "rule-main", text: "Main rule.", setBy: "project" }],
    groups,
    cases,
    notListed: [],
  }));
}

function makeRun(
  catalog: Catalog,
  overrides: Record<string, unknown> = {},
): Run {
  return readRun(toBytes({
    format: "dacs-acceptance-run/v1",
    catalog: catalog.digest,
    case: "c-web",
    kind: "installed",
    by: "web-approval",
    on: {
      build: BUILD_A,
      host: "http-browser",
      packages: [{ name: "@kynesyslabs/dacs", sha256: PKG_SHA_A }],
      standIns: [],
    },
    watched: [],
    seen: [],
    answers: [],
    judged: { result: "passed", why: "matched expected course" },
    ...overrides,
  }));
}

function makeCmp(
  catalog: Catalog,
  run: Run,
  host: string,
  overrides: Record<string, unknown> = {},
): ComparisonVerdict {
  return readComparisonVerdict(toBytes({
    format: "dacs-acceptance-comparison/v1",
    catalog: catalog.digest,
    scenariosDigest: SCENARIOS_DIGEST,
    build: BUILD_A,
    host,
    case: run.case,
    kind: run.kind,
    by: run.by,
    runDigest: run.digest,
    status: "matched",
    forbiddenEffects: [],
    secondPaymentDetected: false,
    unreadableCountedAsZero: false,
    processCoverageComplete: true,
    reason: "matched",
    ...overrides,
  }));
}

interface Baseline {
  catalog: Catalog;
  candidateRaw: Record<string, unknown>;
  candidate: Candidate;
  webRun: Run;
  stdioRun: Run;
  prepRun: Run;
  webCmp: ComparisonVerdict;
  stdioCmp: ComparisonVerdict;
  webHostRaw: Record<string, unknown>;
  stdioHostRaw: Record<string, unknown>;
  webHost: HostEvidence;
  stdioHost: HostEvidence;
  requestRaw: Record<string, unknown>;
  request: RunnerRequest;
}

function baseline(options: CatalogOptions = {}): Baseline {
  const catalog = makeCatalog(options);
  const webRun = makeRun(catalog, { case: "c-web", kind: "installed", by: "web-approval" });
  const stdioRun = makeRun(catalog, {
    case: "c-stdio",
    kind: "installed",
    by: "command-line-join",
    on: {
      build: BUILD_A,
      host: "stdio",
      packages: [{ name: "@kynesyslabs/dacs", sha256: PKG_SHA_A }],
      standIns: [],
    },
  });
  const prepRun = makeRun(catalog, {
    case: "c-prep",
    kind: "fixture",
    by: "case-list",
    on: { build: BUILD_A, host: "unit", standIns: ["memory"] },
  });
  const webCmp = makeCmp(catalog, webRun, "http-browser");
  const stdioCmp = makeCmp(catalog, stdioRun, "stdio");

  const candidateRaw: Record<string, unknown> = {
    format: "dacs-acceptance-candidate/v1",
    build: BUILD_A,
    catalogDigest: catalog.digest,
    scenariosDigest: SCENARIOS_DIGEST,
    packages: [{ name: "@kynesyslabs/dacs", sha256: PKG_SHA_A }],
    renderers: [{ host: "http-browser", sha256: RENDERER_SHA_A }],
    claimedHosts: ["http-browser", "stdio"],
    chainIdentity: TP1_APPROVED_CHAIN_IDENTITY,
  };
  const webHostRaw: Record<string, unknown> = {
    format: "dacs-acceptance-host-evidence/v1",
    host: "http-browser",
    build: BUILD_A,
    owners: ["web-approval"],
    packages: [{ name: "@kynesyslabs/dacs", sha256: PKG_SHA_A }],
    rendererDigest: RENDERER_SHA_A,
    walletRoute: ROUTE,
    capabilities: ["buyer-purchase"],
    activeHolds: [],
    grants: [{ scope: "installed", route: ROUTE, grantedBy: "owner", expiresAtMs: 2000 }],
    controls: {
      routeApproved: true,
      funded: true,
      withinLimits: true,
      operatorStopClear: true,
      custodyApproved: true,
      humanApprovalPresent: true,
    },
    selectedCases: ["c-web"],
    runDigests: [webRun.digest],
    comparisonDigests: [webCmp.digest],
  };
  const stdioHostRaw: Record<string, unknown> = {
    format: "dacs-acceptance-host-evidence/v1",
    host: "stdio",
    build: BUILD_A,
    owners: ["command-line-join"],
    packages: [{ name: "@kynesyslabs/dacs", sha256: PKG_SHA_A }],
    capabilities: ["buyer-purchase"],
    walletRoute: ROUTE,
    activeHolds: [],
    grants: [{ scope: "installed", route: ROUTE, grantedBy: "owner", expiresAtMs: 2000 }],
    controls: {
      routeApproved: true,
      funded: true,
      withinLimits: true,
      operatorStopClear: true,
      custodyApproved: true,
      humanApprovalPresent: true,
    },
    selectedCases: ["c-stdio"],
    runDigests: [stdioRun.digest],
    comparisonDigests: [stdioCmp.digest],
  };
  const requestRaw: Record<string, unknown> = {
    format: "dacs-acceptance-runner-request/v1",
    catalogDigest: catalog.digest,
    build: BUILD_A,
    host: "http-browser",
    kind: "installed",
    route: ROUTE,
    selectedCases: ["c-web"],
  };

  return {
    catalog,
    candidateRaw,
    candidate: readCandidate(toBytes(candidateRaw)),
    webRun,
    stdioRun,
    prepRun,
    webCmp,
    stdioCmp,
    webHostRaw,
    stdioHostRaw,
    webHost: readHostEvidence(toBytes(webHostRaw)),
    stdioHost: readHostEvidence(toBytes(stdioHostRaw)),
    requestRaw,
    request: readRunnerRequest(toBytes(requestRaw)),
  };
}

function makeObservationRaw(catalog: Catalog, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    format: "dacs-acceptance-observation/v1",
    catalog: catalog.digest,
    build: BUILD_A,
    host: "http-browser",
    mode: "installed-consumer",
    packages: [{ name: "@kynesyslabs/dacs", sha256: PKG_SHA_A }],
    runDigests: [],
    noncePrivacyControls: [
      { control: "nonce-in-logs-and-errors", cleanPassed: true, leakControlFailedAsExpected: true },
      { control: "nonce-in-request-addresses", cleanPassed: true, leakControlFailedAsExpected: true },
      { control: "nonce-public-while-challenge-open", cleanPassed: true, leakControlFailedAsExpected: true },
      { control: "nonce-in-evidence-for-others", cleanPassed: true, leakControlFailedAsExpected: true },
    ],
    maxCredentialCallsPerJob: 2,
    ...overrides,
  };
}

function expectSchemaPath(fn: () => unknown, path: string): void {
  try {
    fn();
    expect.fail(`expected SchemaError at ${path}`);
  } catch (err) {
    expect(err).toBeInstanceOf(SchemaError);
    expect((err as SchemaError).message).toContain(path);
  }
}

describe("purchase acceptance byte readers", () => {
  it("refuses candidate with no claimed hosts", () => {
    const b = baseline();
    expectSchemaPath(() => readCandidate(toBytes({ ...b.candidateRaw, claimedHosts: [] })), "$.claimedHosts");
  });

  it("refuses candidate with no packages", () => {
    const b = baseline();
    expectSchemaPath(() => readCandidate(toBytes({ ...b.candidateRaw, packages: [] })), "$.packages");
  });

  it("refuses candidate renderer for an unclaimed host", () => {
    const b = baseline();
    const raw = {
      ...b.candidateRaw,
      claimedHosts: ["http-browser"],
      renderers: [{ host: "stdio", sha256: RENDERER_SHA_A }],
    };
    expectSchemaPath(() => readCandidate(toBytes(raw)), "$.renderers");
  });

  it("refuses candidate with unapproved chain identity", () => {
    const b = baseline();
    expectSchemaPath(() => readCandidate(toBytes({ ...b.candidateRaw, chainIdentity: BAD_CHAIN })), "$.chainIdentity");
  });

  it("refuses host evidence with no owners", () => {
    const b = baseline();
    expectSchemaPath(() => readHostEvidence(toBytes({ ...b.webHostRaw, owners: [] })), "$.owners");
  });

  it("refuses host evidence with no capabilities", () => {
    const b = baseline();
    expectSchemaPath(() => readHostEvidence(toBytes({ ...b.webHostRaw, capabilities: [] })), "$.capabilities");
  });

  it("refuses a case that is selected twice", () => {
    const b = baseline();
    expectSchemaPath(
      () => readHostEvidence(toBytes({ ...b.webHostRaw, selectedCases: ["c-web", "c-web"] })),
      "$.selectedCases[1]",
    );
  });

  it("refuses candidate with duplicate claimed hosts", () => {
    const b = baseline();
    expectSchemaPath(
      () => readCandidate(toBytes({ ...b.candidateRaw, claimedHosts: ["http-browser", "http-browser"] })),
      "$.claimedHosts[1]",
    );
  });

  it("refuses candidate with duplicate package names", () => {
    const b = baseline();
    expectSchemaPath(
      () => readCandidate(toBytes({
        ...b.candidateRaw,
        packages: [
          { name: "@kynesyslabs/dacs", sha256: PKG_SHA_A },
          { name: "@kynesyslabs/dacs", sha256: PKG_SHA_B },
        ],
      })),
      "$.packages[1]",
    );
  });

  it("refuses candidate with duplicate renderer host", () => {
    const b = baseline();
    expectSchemaPath(
      () => readCandidate(toBytes({
        ...b.candidateRaw,
        renderers: [
          { host: "http-browser", sha256: RENDERER_SHA_A },
          { host: "http-browser", sha256: RENDERER_SHA_B },
        ],
      })),
      "$.renderers[1]",
    );
  });

  it("refuses raw JSON with duplicate keys", () => {
    const b = baseline();
    const raw = `{"format":"dacs-acceptance-candidate/v1","build":"${BUILD_A}","build":"${BUILD_A}","catalogDigest":"${b.catalog.digest}","scenariosDigest":"${SCENARIOS_DIGEST}","packages":[{"name":"@kynesyslabs/dacs","sha256":"${PKG_SHA_A}"}],"claimedHosts":["http-browser"]}`;
    expect(() => readCandidate(Buffer.from(raw, "utf8"))).toThrow(RawJsonAdmissionError);
  });

  it("refuses raw JSON with a UTF-8 byte order mark", () => {
    const b = baseline();
    const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), toBytes(b.candidateRaw)]);
    expect(() => readCandidate(withBom)).toThrow(RawJsonAdmissionError);
  });

  it("refuses host evidence with duplicate active holds", () => {
    const b = baseline();
    expectSchemaPath(
      () => readHostEvidence(toBytes({ ...b.webHostRaw, activeHolds: ["lift", "lift"] })),
      "$.activeHolds[1]",
    );
  });

  it("refuses host evidence with duplicate owners", () => {
    const b = baseline();
    expectSchemaPath(
      () => readHostEvidence(toBytes({ ...b.webHostRaw, owners: ["web-approval", "web-approval"] })),
      "$.owners[1]",
    );
  });

  it("refuses host evidence with duplicate run digests", () => {
    const b = baseline();
    expectSchemaPath(
      () => readHostEvidence(toBytes({ ...b.webHostRaw, runDigests: [b.webRun.digest, b.webRun.digest] })),
      "$.runDigests[1]",
    );
  });

  it("refuses host evidence with duplicate comparison digests", () => {
    const b = baseline();
    expectSchemaPath(
      () => readHostEvidence(toBytes({ ...b.webHostRaw, comparisonDigests: [b.webCmp.digest, b.webCmp.digest] })),
      "$.comparisonDigests[1]",
    );
  });

  it("refuses observation bundle with duplicate nonce privacy controls", () => {
    const b = baseline();
    const raw = makeObservationRaw(b.catalog, {
      noncePrivacyControls: [
        { control: "nonce-in-logs-and-errors", cleanPassed: true, leakControlFailedAsExpected: true },
        { control: "nonce-in-logs-and-errors", cleanPassed: true, leakControlFailedAsExpected: true },
      ],
    });
    expectSchemaPath(() => readObservationBundle(toBytes(raw)), "$.noncePrivacyControls[1]");
  });

  it("refuses negative credential call counts and removed approval question field in observation bundle", () => {
    const b = baseline();
    expect(MAX_CREDENTIAL_CALLS_PER_JOB).toBe(2);
    expect(readObservationBundle(toBytes(makeObservationRaw(b.catalog, { maxCredentialCallsPerJob: 0 }))).maxCredentialCallsPerJob).toBe(0);
    expectSchemaPath(
      () => readObservationBundle(toBytes(makeObservationRaw(b.catalog, { maxCredentialCallsPerJob: -1 }))),
      "$.maxCredentialCallsPerJob",
    );
    expectSchemaPath(
      () => readObservationBundle(toBytes(makeObservationRaw(b.catalog, { maxApprovalQuestionsPerJob: 2 }))),
      "expected object with exactly the keys",
    );
  });

  it("refuses removed reader report field on host evidence", () => {
    const b = baseline();
    expectSchemaPath(
      () => readHostEvidence(toBytes({ ...b.webHostRaw, readerReport: {} })),
      "expected object with exactly the keys",
    );
  });

  it("refuses removed reader hold name on host evidence", () => {
    const b = baseline();
    expectSchemaPath(
      () => readHostEvidence(toBytes({ ...b.webHostRaw, activeHolds: ["reader"] })),
      "$.activeHolds[0]",
    );
  });
});

describe("checkRunnerGate", () => {
  it("allows runner when every condition is met and grants no authority", () => {
    const b = baseline();
    const decision = checkRunnerGate(b.catalog, b.candidate, b.webHost, b.request, 1000);
    expect(decision).toEqual({
      allowed: true,
      host: "http-browser",
      kind: "installed",
      selectedCases: ["c-web"],
      authority: "none",
    });
    expect(Object.isFrozen(decision)).toBe(true);
  });

  it("refuses runner on catalog digest mismatch", () => {
    const b = baseline();
    const req = readRunnerRequest(toBytes({ ...b.requestRaw, catalogDigest: UNKNOWN_DIGEST }));
    const decision = checkRunnerGate(b.catalog, b.candidate, b.webHost, req, 1000);
    expect(decision).toMatchObject({ allowed: false, refusal: "catalog-mismatch", authority: "none" });
  });

  it("refuses runner on build commit mismatch", () => {
    const b = baseline();
    const ev = readHostEvidence(toBytes({ ...b.webHostRaw, build: BUILD_B }));
    const decision = checkRunnerGate(b.catalog, b.candidate, ev, b.request, 1000);
    expect(decision).toMatchObject({ allowed: false, refusal: "build-mismatch", authority: "none" });
  });

  it("refuses runner when host is not claimed by candidate", () => {
    const b = baseline();
    const cand = readCandidate(toBytes({ ...b.candidateRaw, claimedHosts: ["stdio"], renderers: [] }));
    const decision = checkRunnerGate(b.catalog, cand, b.webHost, b.request, 1000);
    expect(decision).toMatchObject({ allowed: false, refusal: "host-not-claimed", authority: "none" });
  });

  it("refuses runner on host substitution", () => {
    const b = baseline();
    const decision = checkRunnerGate(b.catalog, b.candidate, b.stdioHost, b.request, 1000);
    expect(decision).toMatchObject({ allowed: false, refusal: "host-substitution", authority: "none" });
  });

  it("refuses runner when host has an active hold", () => {
    const b = baseline();
    const ev = readHostEvidence(toBytes({ ...b.webHostRaw, activeHolds: ["lift"] }));
    const decision = checkRunnerGate(b.catalog, b.candidate, ev, b.request, 1000);
    expect(decision).toMatchObject({ allowed: false, refusal: "host-held", authority: "none" });
  });

  it("refuses runner when zero cases are selected", () => {
    const b = baseline();
    const req = readRunnerRequest(toBytes({ ...b.requestRaw, selectedCases: [] }));
    const decision = checkRunnerGate(b.catalog, b.candidate, b.webHost, req, 1000);
    expect(decision).toMatchObject({ allowed: false, refusal: "no-cases-selected", authority: "none" });
  });

  it("refuses runner when a selected case is unknown", () => {
    const b = baseline();
    const req = readRunnerRequest(toBytes({ ...b.requestRaw, selectedCases: ["not-a-case"] }));
    const decision = checkRunnerGate(b.catalog, b.candidate, b.webHost, req, 1000);
    expect(decision).toMatchObject({ allowed: false, refusal: "unknown-case", authority: "none" });
  });

  it("refuses runner when a selected case is not ready", () => {
    const b = baseline();
    const req = readRunnerRequest(toBytes({ ...b.requestRaw, selectedCases: ["c-open"] }));
    const decision = checkRunnerGate(b.catalog, b.candidate, b.webHost, req, 1000);
    expect(decision).toMatchObject({ allowed: false, refusal: "case-not-ready", authority: "none" });
  });

  it("refuses runner when a later selected case is not ready", () => {
    const b = baseline();
    const req = readRunnerRequest(toBytes({ ...b.requestRaw, selectedCases: ["c-web", "c-open"] }));
    const decision = checkRunnerGate(b.catalog, b.candidate, b.webHost, req, 1000);
    expect(decision).toMatchObject({ allowed: false, refusal: "case-not-ready", authority: "none" });
  });

  it("refuses runner when case does not request this kind for this host owner", () => {
    const b = baseline();
    const req = readRunnerRequest(toBytes({ ...b.requestRaw, selectedCases: ["c-stdio"] }));
    const decision = checkRunnerGate(b.catalog, b.candidate, b.webHost, req, 1000);
    expect(decision).toMatchObject({ allowed: false, refusal: "case-kind-unsupported", authority: "none" });
  });

  it("refuses installed runner on package digest mismatch", () => {
    const b = baseline();
    const ev = readHostEvidence(toBytes({
      ...b.webHostRaw,
      packages: [{ name: "@kynesyslabs/dacs", sha256: PKG_SHA_B }],
    }));
    const decision = checkRunnerGate(b.catalog, b.candidate, ev, b.request, 1000);
    expect(decision).toMatchObject({ allowed: false, refusal: "package-mismatch", authority: "none" });
  });

  it("refuses runner on stale renderer digest", () => {
    const b = baseline();
    const ev = readHostEvidence(toBytes({ ...b.webHostRaw, rendererDigest: RENDERER_SHA_B }));
    const decision = checkRunnerGate(b.catalog, b.candidate, ev, b.request, 1000);
    expect(decision).toMatchObject({ allowed: false, refusal: "stale-renderer", authority: "none" });
  });

  it("refuses buyer runner when wallet route is missing", () => {
    const b = baseline();
    const raw = { ...b.webHostRaw };
    delete raw.walletRoute;
    const ev = readHostEvidence(toBytes(raw));
    const decision = checkRunnerGate(b.catalog, b.candidate, ev, b.request, 1000);
    expect(decision).toMatchObject({ allowed: false, refusal: "missing-wallet-route", authority: "none" });
  });

  it("refuses runner when matching grant is absent", () => {
    const b = baseline();
    const ev = readHostEvidence(toBytes({ ...b.webHostRaw, grants: [] }));
    const decision = checkRunnerGate(b.catalog, b.candidate, ev, b.request, 1000);
    expect(decision).toMatchObject({ allowed: false, refusal: "grant-missing", authority: "none" });
  });

  it("refuses runner when matching grant has expired or clock is invalid", () => {
    const b = baseline();
    expect(checkRunnerGate(b.catalog, b.candidate, b.webHost, b.request, 1999)).toMatchObject({ allowed: true });
    expect(checkRunnerGate(b.catalog, b.candidate, b.webHost, b.request, 2000)).toMatchObject({ allowed: false, refusal: "grant-expired" });
    expect(checkRunnerGate(b.catalog, b.candidate, b.webHost, b.request, Number.NaN)).toMatchObject({ allowed: false, refusal: "grant-expired" });
    expect(checkRunnerGate(b.catalog, b.candidate, b.webHost, b.request, Number.POSITIVE_INFINITY)).toMatchObject({ allowed: false, refusal: "grant-expired" });
  });

  it("refuses live runner when approved chain identity is absent", () => {
    const b = baseline();
    const candRaw = { ...b.candidateRaw };
    delete candRaw.chainIdentity;
    const cand = readCandidate(toBytes(candRaw));
    const ev = readHostEvidence(toBytes({
      ...b.webHostRaw,
      owners: ["web-approval", "live-test"],
      grants: [{ scope: "live", route: ROUTE, grantedBy: "owner", expiresAtMs: 2000 }],
    }));
    const req = readRunnerRequest(toBytes({ ...b.requestRaw, kind: "live", selectedCases: ["c-live"] }));
    const decision = checkRunnerGate(b.catalog, cand, ev, req, 1000);
    expect(decision).toMatchObject({ allowed: false, refusal: "live-chain-unapproved", authority: "none" });
  });

  it("refuses live runner when any live control is unmet", () => {
    const b = baseline();
    const ev = readHostEvidence(toBytes({
      ...b.webHostRaw,
      owners: ["web-approval", "live-test"],
      grants: [{ scope: "live", route: ROUTE, grantedBy: "owner", expiresAtMs: 2000 }],
      controls: {
        routeApproved: true,
        funded: true,
        withinLimits: true,
        operatorStopClear: false,
        custodyApproved: true,
        humanApprovalPresent: true,
      },
    }));
    const req = readRunnerRequest(toBytes({ ...b.requestRaw, kind: "live", selectedCases: ["c-live"] }));
    const decision = checkRunnerGate(b.catalog, b.candidate, ev, req, 1000);
    expect(decision).toMatchObject({ allowed: false, refusal: "live-control-unmet", authority: "none" });
  });

  it("refuses installed runner carrying the live owner", () => {
    const b = baseline();
    const ev = readHostEvidence(toBytes({
      ...b.webHostRaw,
      owners: ["web-approval", "live-test"],
    }));
    const decision = checkRunnerGate(b.catalog, b.candidate, ev, b.request, 1000);
    expect(decision).toMatchObject({ allowed: false, refusal: "host-owner-mismatch", authority: "none" });
  });

  it("refuses runner when host has no installed cases or names an owner outside its fixed table", () => {
    const b = baseline();
    const cand = readCandidate(toBytes({ ...b.candidateRaw, claimedHosts: ["http-browser", "node"] }));
    const nodeEv = readHostEvidence(toBytes({ ...b.webHostRaw, host: "node", owners: ["web-approval"] }));
    const nodeReq = readRunnerRequest(toBytes({ ...b.requestRaw, host: "node" }));
    expect(checkRunnerGate(b.catalog, cand, nodeEv, nodeReq, 1000)).toMatchObject({
      allowed: false,
      refusal: "host-has-no-installed-cases",
    });

    const badOwner = readHostEvidence(toBytes({ ...b.webHostRaw, owners: ["sdk-observer"] }));
    expect(checkRunnerGate(b.catalog, b.candidate, badOwner, b.request, 1000)).toMatchObject({
      allowed: false,
      refusal: "host-owner-mismatch",
    });
  });

  it("reads the frozen catalog and gates real purchase and own-list cases", () => {
    const catalogPath = resolve("test/conformance/acceptance/catalog.json");
    const realCatalog = readCatalog(readFileSync(catalogPath));
    const cand = readCandidate(toBytes({
      format: "dacs-acceptance-candidate/v1",
      build: BUILD_A,
      catalogDigest: realCatalog.digest,
      scenariosDigest: SCENARIOS_DIGEST,
      packages: [{ name: "@kynesyslabs/dacs", sha256: PKG_SHA_A }],
      claimedHosts: ["seller"],
    }));
    const ev = readHostEvidence(toBytes({
      format: "dacs-acceptance-host-evidence/v1",
      host: "seller",
      build: BUILD_A,
      owners: ["sdk-observer", "installed-identity"],
      packages: [{ name: "@kynesyslabs/dacs", sha256: PKG_SHA_A }],
      capabilities: ["seller-admission"],
      activeHolds: [],
      grants: [{ scope: "installed", route: ROUTE, grantedBy: "owner", expiresAtMs: 2000 }],
      controls: {
        routeApproved: true,
        funded: true,
        withinLimits: true,
        operatorStopClear: true,
        custodyApproved: true,
        humanApprovalPresent: true,
      },
      selectedCases: ["same-seller-node-a-then-node-b"],
      runDigests: [],
      comparisonDigests: [],
    }));
    const readyReq = readRunnerRequest(toBytes({
      format: "dacs-acceptance-runner-request/v1",
      catalogDigest: realCatalog.digest,
      build: BUILD_A,
      host: "seller",
      kind: "installed",
      route: ROUTE,
      selectedCases: ["same-seller-node-a-then-node-b", "seller-not-on-own-list-not-started"],
    }));
    expect(checkRunnerGate(realCatalog, cand, ev, readyReq, 1000)).toMatchObject({ allowed: true, authority: "none" });

    const waitingReq = readRunnerRequest(toBytes({
      ...stripDigest(readyReq),
      selectedCases: ["seller-off-list-after-payment-served"],
    }));
    expect(checkRunnerGate(realCatalog, cand, ev, waitingReq, 1000)).toMatchObject({
      allowed: false,
      refusal: "case-not-ready",
    });

    const wrongDigestReq = readRunnerRequest(toBytes({
      ...stripDigest(readyReq),
      catalogDigest: UNKNOWN_DIGEST,
    }));
    expect(checkRunnerGate(realCatalog, cand, ev, wrongDigestReq, 1000)).toMatchObject({
      allowed: false,
      refusal: "catalog-mismatch",
    });
  });
});

describe("joinHostEvidence", () => {
  it("reports a held host as held, never as passed, even when all runs pass", () => {
    const b = baseline({ completeOnly: true });
    const webHost = readHostEvidence(toBytes({ ...b.webHostRaw, activeHolds: ["lift", "host"] }));
    const summary = joinHostEvidence(b.catalog, b.candidate, [webHost, b.stdioHost], [b.webRun, b.stdioRun, b.prepRun], [b.webCmp, b.stdioCmp], []);
    const webReport = summary.hostReports.find((r) => r.host === "http-browser");
    expect(webReport).toMatchObject({ host: "http-browser", status: "held", reasons: [], activeHolds: ["lift", "host"] });
    expect(summary.heldHosts).toEqual(["http-browser"]);
    expect(summary.complete).toBe(false);
    expect(summary.authority).toBe("none");
  });

  it("reports a held host with an incomplete run as held and not complete", () => {
    const b = baseline({ completeOnly: true });
    const webHost = readHostEvidence(toBytes({
      ...b.webHostRaw,
      activeHolds: ["lift"],
      runDigests: [],
      comparisonDigests: [],
    }));
    const summary = joinHostEvidence(b.catalog, b.candidate, [webHost, b.stdioHost], [b.stdioRun, b.prepRun], [b.stdioCmp], []);
    const webReport = summary.hostReports.find((r) => r.host === "http-browser");
    expect(webReport).toMatchObject({ host: "http-browser", status: "held", reasons: ["incomplete-run"] });
    expect(summary.heldHosts).toEqual(["http-browser"]);
    expect(summary.complete).toBe(false);
  });

  it("fails a held host instead of hiding a hard failure", () => {
    const b = baseline();
    const failedRun = makeRun(b.catalog, { judged: { result: "failed", why: "extra payment" } });
    const webCmp = makeCmp(b.catalog, failedRun, "http-browser");
    const webHost = readHostEvidence(toBytes({
      ...b.webHostRaw,
      activeHolds: ["lift"],
      runDigests: [failedRun.digest],
      comparisonDigests: [webCmp.digest],
    }));
    const summary = joinHostEvidence(b.catalog, b.candidate, [webHost, b.stdioHost], [failedRun, b.stdioRun, b.prepRun], [webCmp, b.stdioCmp], []);
    expect(summary.hostReports.find((r) => r.host === "http-browser")).toMatchObject({ status: "failed", reasons: ["case-failed"] });
  });

  it("records unclaimed hosts and refuses completeness", () => {
    const b = baseline({ completeOnly: true });
    const sellerHost = readHostEvidence(toBytes({
      ...b.webHostRaw,
      host: "seller",
      owners: ["sdk-observer", "installed-identity"],
      capabilities: ["seller-admission"],
      selectedCases: [],
      runDigests: [],
      comparisonDigests: [],
    }));
    const summary = joinHostEvidence(b.catalog, b.candidate, [b.webHost, b.stdioHost, sellerHost], [b.webRun, b.stdioRun, b.prepRun], [b.webCmp, b.stdioCmp], []);
    expect(summary.unclaimedHosts).toEqual(["seller"]);
    expect(summary.complete).toBe(false);
  });

  it("fails duplicate host evidence entries", () => {
    const b = baseline();
    const summary = joinHostEvidence(b.catalog, b.candidate, [b.webHost, b.webHost, b.stdioHost], [b.webRun, b.stdioRun, b.prepRun], [b.webCmp, b.stdioCmp], []);
    expect(summary.hostReports.find((r) => r.host === "http-browser")).toMatchObject({ status: "failed", reasons: ["duplicate-host"] });
  });

  it("marks claimed host incomplete when its evidence is missing", () => {
    const b = baseline();
    const summary = joinHostEvidence(b.catalog, b.candidate, [b.stdioHost], [b.webRun, b.stdioRun, b.prepRun], [b.webCmp, b.stdioCmp], []);
    expect(summary.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "incomplete",
      reasons: ["missing-host-evidence"],
      coverage: null,
    });
  });

  it("rejects a run that two hosts hand in", () => {
    const b = baseline();
    const stdioHost = readHostEvidence(toBytes({
      ...b.stdioHostRaw,
      runDigests: [b.stdioRun.digest, b.webRun.digest],
    }));
    const summary = joinHostEvidence(b.catalog, b.candidate, [b.webHost, stdioHost], [b.webRun, b.stdioRun, b.prepRun], [b.webCmp, b.stdioCmp], []);
    expect(summary.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "failed",
      reasons: ["host-substitution", "incomplete-run"],
    });
  });

  it("rejects run attributed to another catalog owner", () => {
    const b = baseline();
    const badRun = makeRun(b.catalog, { by: "command-line-join" });
    const badCmp = makeCmp(b.catalog, badRun, "http-browser");
    const webHost = readHostEvidence(toBytes({
      ...b.webHostRaw,
      runDigests: [badRun.digest],
      comparisonDigests: [badCmp.digest],
    }));
    const summary = joinHostEvidence(b.catalog, b.candidate, [webHost, b.stdioHost], [badRun, b.stdioRun, b.prepRun], [badCmp, b.stdioCmp], []);
    expect(summary.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "failed",
      reasons: ["owner-mismatch", "incomplete-run"],
    });
  });

  it("rejects host evidence with stale renderer digest", () => {
    const b = baseline();
    const webHost = readHostEvidence(toBytes({ ...b.webHostRaw, rendererDigest: RENDERER_SHA_B }));
    const summary = joinHostEvidence(b.catalog, b.candidate, [webHost, b.stdioHost], [b.webRun, b.stdioRun, b.prepRun], [b.webCmp, b.stdioCmp], []);
    expect(summary.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "failed",
      reasons: ["stale-renderer"],
    });
  });

  it("marks buyer host incomplete when wallet route is absent", () => {
    const b = baseline();
    const raw = { ...b.webHostRaw };
    delete raw.walletRoute;
    const webHost = readHostEvidence(toBytes(raw));
    const summary = joinHostEvidence(b.catalog, b.candidate, [webHost, b.stdioHost], [b.webRun, b.stdioRun, b.prepRun], [b.webCmp, b.stdioCmp], []);
    expect(summary.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "incomplete",
      reasons: ["missing-wallet-route"],
    });
  });

  it("marks host incomplete when zero cases are selected", () => {
    const b = baseline();
    const webHost = readHostEvidence(toBytes({ ...b.webHostRaw, selectedCases: [] }));
    const summary = joinHostEvidence(b.catalog, b.candidate, [webHost, b.stdioHost], [b.webRun, b.stdioRun, b.prepRun], [b.webCmp, b.stdioCmp], []);
    expect(summary.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "incomplete",
      reasons: ["no-cases-selected", "case-not-selected"],
    });
  });

  it("fails host when a second payment is detected in comparison", () => {
    const b = baseline();
    const badCmp = makeCmp(b.catalog, b.webRun, "http-browser", { secondPaymentDetected: true });
    const webHost = readHostEvidence(toBytes({ ...b.webHostRaw, comparisonDigests: [badCmp.digest] }));
    const summary = joinHostEvidence(b.catalog, b.candidate, [webHost, b.stdioHost], [b.webRun, b.stdioRun, b.prepRun], [badCmp, b.stdioCmp], []);
    expect(summary.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "failed",
      reasons: ["second-payment"],
    });
  });

  it("fails host when unreadable copy was counted as zero", () => {
    const b = baseline();
    const badCmp = makeCmp(b.catalog, b.webRun, "http-browser", { unreadableCountedAsZero: true });
    const webHost = readHostEvidence(toBytes({ ...b.webHostRaw, comparisonDigests: [badCmp.digest] }));
    const summary = joinHostEvidence(b.catalog, b.candidate, [webHost, b.stdioHost], [b.webRun, b.stdioRun, b.prepRun], [badCmp, b.stdioCmp], []);
    expect(summary.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "failed",
      reasons: ["unreadable-counted-as-zero"],
    });
  });

  it("fails host when comparison reports forbidden effects", () => {
    const b = baseline();
    const badCmp = makeCmp(b.catalog, b.webRun, "http-browser", { forbiddenEffects: ["extra-write"] });
    const webHost = readHostEvidence(toBytes({ ...b.webHostRaw, comparisonDigests: [badCmp.digest] }));
    const summary = joinHostEvidence(b.catalog, b.candidate, [webHost, b.stdioHost], [b.webRun, b.stdioRun, b.prepRun], [badCmp, b.stdioCmp], []);
    expect(summary.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "failed",
      reasons: ["forbidden-effect"],
    });
  });

  it("fails host when comparison belongs to another host", () => {
    const b = baseline();
    const badCmp = makeCmp(b.catalog, b.webRun, "stdio");
    const webHost = readHostEvidence(toBytes({ ...b.webHostRaw, comparisonDigests: [badCmp.digest] }));
    const summary = joinHostEvidence(b.catalog, b.candidate, [webHost, b.stdioHost], [b.webRun, b.stdioRun, b.prepRun], [badCmp, b.stdioCmp], []);
    expect(summary.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "failed",
      reasons: ["comparison-host-substitution"],
    });
  });

  it("fails host when the comparison found a difference", () => {
    const b = baseline();
    const badCmp = makeCmp(b.catalog, b.webRun, "http-browser", { status: "diverged", firstDiscrepancyOrdinal: 0 });
    const webHost = readHostEvidence(toBytes({ ...b.webHostRaw, comparisonDigests: [badCmp.digest] }));
    const summary = joinHostEvidence(b.catalog, b.candidate, [webHost, b.stdioHost], [b.webRun, b.stdioRun, b.prepRun], [badCmp, b.stdioCmp], []);
    expect(summary.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "failed",
      reasons: ["comparison-not-matched"],
    });
  });

  it("joins full passing hosts against a complete catalog deterministically across restarts", () => {
    const b = baseline({ completeOnly: true });
    const first = joinHostEvidence(b.catalog, b.candidate, [b.webHost, b.stdioHost], [b.webRun, b.stdioRun, b.prepRun], [b.webCmp, b.stdioCmp], []);
    const second = joinHostEvidence(b.catalog, b.candidate, [b.webHost, b.stdioHost], [b.webRun, b.stdioRun, b.prepRun], [b.webCmp, b.stdioCmp], []);
    expect(first.complete).toBe(true);
    expect(second).toEqual(first);

    const heldWeb = readHostEvidence(toBytes({ ...b.webHostRaw, activeHolds: ["observe"] }));
    const held = joinHostEvidence(b.catalog, b.candidate, [heldWeb, b.stdioHost], [b.webRun, b.stdioRun, b.prepRun], [b.webCmp, b.stdioCmp], []);
    expect(held.complete).toBe(false);
  });

  it("fails host join on build commit mismatch", () => {
    const b = baseline();
    const webHost = readHostEvidence(toBytes({ ...b.webHostRaw, build: BUILD_B }));
    const summary = joinHostEvidence(b.catalog, b.candidate, [webHost, b.stdioHost], [b.webRun, b.stdioRun, b.prepRun], [b.webCmp, b.stdioCmp], []);
    expect(summary.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "failed",
      reasons: ["build-mismatch"],
    });
  });

  it("fails host join on package digest mismatch", () => {
    const b = baseline();
    const webHost = readHostEvidence(toBytes({
      ...b.webHostRaw,
      packages: [{ name: "@kynesyslabs/dacs", sha256: PKG_SHA_B }],
    }));
    const summary = joinHostEvidence(b.catalog, b.candidate, [webHost, b.stdioHost], [b.webRun, b.stdioRun, b.prepRun], [b.webCmp, b.stdioCmp], []);
    expect(summary.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "failed",
      reasons: ["package-mismatch"],
    });
  });

  it("marks host incomplete when a referenced run is missing", () => {
    const b = baseline();
    const webHost = readHostEvidence(toBytes({
      ...b.webHostRaw,
      runDigests: [UNKNOWN_DIGEST],
      comparisonDigests: [],
    }));
    const summary = joinHostEvidence(b.catalog, b.candidate, [webHost, b.stdioHost], [b.stdioRun, b.prepRun], [b.stdioCmp], []);
    expect(summary.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "incomplete",
      reasons: ["missing-run", "incomplete-run"],
    });
  });

  it("fails host join when a run belongs to another build", () => {
    const b = baseline();
    const badRun = makeRun(b.catalog, {
      on: {
        build: BUILD_B,
        host: "http-browser",
        packages: [{ name: "@kynesyslabs/dacs", sha256: PKG_SHA_A }],
        standIns: [],
      },
    });
    const badCmp = makeCmp(b.catalog, badRun, "http-browser");
    const webHost = readHostEvidence(toBytes({
      ...b.webHostRaw,
      runDigests: [badRun.digest],
      comparisonDigests: [badCmp.digest],
    }));
    const summary = joinHostEvidence(b.catalog, b.candidate, [webHost, b.stdioHost], [badRun, b.stdioRun, b.prepRun], [badCmp, b.stdioCmp], []);
    expect(summary.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "failed",
      reasons: ["run-build-mismatch", "incomplete-run"],
    });
  });

  it("fails host join when a run was made for another catalog", () => {
    const b = baseline();
    const badRun = makeRun(b.catalog, { catalog: UNKNOWN_DIGEST });
    const badCmp = makeCmp(b.catalog, badRun, "http-browser");
    const webHost = readHostEvidence(toBytes({
      ...b.webHostRaw,
      runDigests: [badRun.digest],
      comparisonDigests: [badCmp.digest],
    }));
    const summary = joinHostEvidence(b.catalog, b.candidate, [webHost, b.stdioHost], [badRun, b.stdioRun, b.prepRun], [badCmp, b.stdioCmp], []);
    expect(summary.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "failed",
      reasons: ["run-catalog-mismatch", "incomplete-run"],
    });
  });

  it("fails host join when a selected case is unknown", () => {
    const b = baseline();
    const webHost = readHostEvidence(toBytes({ ...b.webHostRaw, selectedCases: ["c-web", "not-in-catalog"] }));
    const summary = joinHostEvidence(b.catalog, b.candidate, [webHost, b.stdioHost], [b.webRun, b.stdioRun, b.prepRun], [b.webCmp, b.stdioCmp], []);
    expect(summary.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "failed",
      reasons: ["unknown-case"],
    });
  });

  it("fails host join when a selected case is owned by another host", () => {
    const b = baseline();
    const webHost = readHostEvidence(toBytes({ ...b.webHostRaw, selectedCases: ["c-web", "c-stdio"] }));
    const summary = joinHostEvidence(b.catalog, b.candidate, [webHost, b.stdioHost], [b.webRun, b.stdioRun, b.prepRun], [b.webCmp, b.stdioCmp], []);
    expect(summary.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "failed",
      reasons: ["unowned-case"],
    });
  });

  it("marks host incomplete when a ready case has not passed", () => {
    const b = baseline();
    const webHost = readHostEvidence(toBytes({ ...b.webHostRaw, runDigests: [], comparisonDigests: [] }));
    const summary = joinHostEvidence(b.catalog, b.candidate, [webHost, b.stdioHost], [b.stdioRun, b.prepRun], [b.stdioCmp], []);
    expect(summary.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "incomplete",
      reasons: ["incomplete-run"],
    });
  });

  it("never counts skipped, todo, cancelled, or unjudged runs as passed", () => {
    const b = baseline({ completeOnly: true });
    const cases: Array<Record<string, unknown>> = [
      { judged: { result: "unknown", why: "skipped" } },
      { judged: { result: "unknown", why: "todo" } },
      { judged: { result: "unknown", why: "cancelled" } },
      { judged: undefined },
    ];
    for (const override of cases) {
      const runRaw: Record<string, unknown> = {
        format: "dacs-acceptance-run/v1",
        catalog: b.catalog.digest,
        case: "c-web",
        kind: "installed",
        by: "web-approval",
        on: {
          build: BUILD_A,
          host: "http-browser",
          packages: [{ name: "@kynesyslabs/dacs", sha256: PKG_SHA_A }],
          standIns: [],
        },
        watched: [],
        seen: [],
        answers: [],
        ...override,
      };
      if (override.judged === undefined) delete runRaw.judged;
      const run = readRun(toBytes(runRaw));
      const cmp = makeCmp(b.catalog, run, "http-browser");
      const webHost = readHostEvidence(toBytes({
        ...b.webHostRaw,
        runDigests: [run.digest],
        comparisonDigests: [cmp.digest],
      }));
      const summary = joinHostEvidence(b.catalog, b.candidate, [webHost, b.stdioHost], [run, b.stdioRun, b.prepRun], [cmp, b.stdioCmp], []);
      expect(summary.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
        status: "incomplete",
        reasons: ["incomplete-run"],
      });
      expect(summary.complete).toBe(false);
    }
  });

  it("never counts a run with partial watch coverage on a counted group as passed", () => {
    const catalog = readCatalog(toBytes({
      format: "dacs-acceptance-cases/v1",
      standardRevision: "d".repeat(40),
      owners: [
        { id: "web-approval", about: "Browser host owner" },
      ],
      rules: [{ id: "rule-main", text: "Main rule.", setBy: "project" }],
      groups: [{ id: "counted-purchase", about: "Counted purchase cases.", counted: [{ count: "payment", by: "buyer" }] }],
      cases: [{
        id: "c-counted",
        group: "counted-purchase",
        rule: "rule-main",
        state: "ready",
        needs: [{ kind: "installed", by: "web-approval" }],
      }],
      notListed: [],
    }));
    const partialRun = readRun(toBytes({
      format: "dacs-acceptance-run/v1",
      catalog: catalog.digest,
      case: "c-counted",
      kind: "installed",
      by: "web-approval",
      on: {
        build: BUILD_A,
        host: "http-browser",
        packages: [{ name: "@kynesyslabs/dacs", sha256: PKG_SHA_A }],
        standIns: [],
      },
      watched: [{ event: "payment", by: "buyer", how: "in part" }],
      seen: [],
      answers: [],
      judged: { result: "passed", why: "reported passed" },
    }));
    const cmp = makeCmp(catalog, partialRun, "http-browser");
    const cand = readCandidate(toBytes({
      format: "dacs-acceptance-candidate/v1",
      build: BUILD_A,
      catalogDigest: catalog.digest,
      scenariosDigest: SCENARIOS_DIGEST,
      packages: [{ name: "@kynesyslabs/dacs", sha256: PKG_SHA_A }],
      claimedHosts: ["http-browser"],
    }));
    const webHost = readHostEvidence(toBytes({
      format: "dacs-acceptance-host-evidence/v1",
      host: "http-browser",
      build: BUILD_A,
      owners: ["web-approval"],
      packages: [{ name: "@kynesyslabs/dacs", sha256: PKG_SHA_A }],
      walletRoute: ROUTE,
      capabilities: ["buyer-purchase"],
      activeHolds: [],
      grants: [{ scope: "installed", route: ROUTE, grantedBy: "owner", expiresAtMs: 2000 }],
      controls: {
        routeApproved: true,
        funded: true,
        withinLimits: true,
        operatorStopClear: true,
        custodyApproved: true,
        humanApprovalPresent: true,
      },
      selectedCases: ["c-counted"],
      runDigests: [partialRun.digest],
      comparisonDigests: [cmp.digest],
    }));
    const summary = joinHostEvidence(catalog, cand, [webHost], [partialRun], [cmp], []);
    expect(summary.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "incomplete",
      reasons: ["incomplete-run"],
    });
    expect(summary.complete).toBe(false);
  });

  it("marks host incomplete when a referenced comparison is missing", () => {
    const b = baseline();
    const webHost = readHostEvidence(toBytes({ ...b.webHostRaw, comparisonDigests: [UNKNOWN_DIGEST] }));
    const summary = joinHostEvidence(b.catalog, b.candidate, [webHost, b.stdioHost], [b.webRun, b.stdioRun, b.prepRun], [b.stdioCmp], []);
    expect(summary.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "incomplete",
      reasons: ["run-not-compared", "incomplete-run", "missing-comparison"],
    });
  });

  it("fails host join when comparison digests do not match candidate", () => {
    const b = baseline();
    const badCmp = makeCmp(b.catalog, b.webRun, "http-browser", { scenariosDigest: UNKNOWN_DIGEST });
    const webHost = readHostEvidence(toBytes({ ...b.webHostRaw, comparisonDigests: [badCmp.digest] }));
    const summary = joinHostEvidence(b.catalog, b.candidate, [webHost, b.stdioHost], [b.webRun, b.stdioRun, b.prepRun], [badCmp, b.stdioCmp], []);
    expect(summary.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "failed",
      reasons: ["comparison-digest-mismatch"],
    });
  });

  it("fails host join when comparison build or catalog differs", () => {
    const b = baseline();
    for (const override of [{ build: BUILD_B }, { catalog: UNKNOWN_DIGEST }]) {
      const badCmp = makeCmp(b.catalog, b.webRun, "http-browser", override);
      const webHost = readHostEvidence(toBytes({ ...b.webHostRaw, comparisonDigests: [badCmp.digest] }));
      const summary = joinHostEvidence(b.catalog, b.candidate, [webHost, b.stdioHost], [b.webRun, b.stdioRun, b.prepRun], [badCmp, b.stdioCmp], []);
      expect(summary.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
        status: "failed",
        reasons: ["comparison-digest-mismatch"],
      });
    }
  });

  it("marks host incomplete when comparison reports incomplete process coverage", () => {
    const b = baseline();
    const badCmp = makeCmp(b.catalog, b.webRun, "http-browser", { processCoverageComplete: false });
    const webHost = readHostEvidence(toBytes({ ...b.webHostRaw, comparisonDigests: [badCmp.digest] }));
    const summary = joinHostEvidence(b.catalog, b.candidate, [webHost, b.stdioHost], [b.webRun, b.stdioRun, b.prepRun], [badCmp, b.stdioCmp], []);
    expect(summary.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "incomplete",
      reasons: ["incomplete-process-coverage"],
    });
  });

  it("fails host join when a run used another package file or a duplicate name with another hash", () => {
    const b = baseline();
    const wrongPkgRun = makeRun(b.catalog, {
      on: {
        build: BUILD_A,
        host: "http-browser",
        packages: [{ name: "@kynesyslabs/dacs", sha256: PKG_SHA_B }],
        standIns: [],
      },
    });
    const wrongCmp = makeCmp(b.catalog, wrongPkgRun, "http-browser");
    const wrongHost = readHostEvidence(toBytes({
      ...b.webHostRaw,
      runDigests: [wrongPkgRun.digest],
      comparisonDigests: [wrongCmp.digest],
    }));
    const first = joinHostEvidence(b.catalog, b.candidate, [wrongHost, b.stdioHost], [wrongPkgRun, b.stdioRun, b.prepRun], [wrongCmp, b.stdioCmp], []);
    expect(first.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "failed",
      reasons: ["run-package-mismatch", "incomplete-run"],
    });

    const dupPkgRun = makeRun(b.catalog, {
      on: {
        build: BUILD_A,
        host: "http-browser",
        packages: [
          { name: "@kynesyslabs/dacs", sha256: PKG_SHA_A },
          { name: "@kynesyslabs/dacs", sha256: PKG_SHA_B },
        ],
        standIns: [],
      },
    });
    const dupCmp = makeCmp(b.catalog, dupPkgRun, "http-browser");
    const dupHost = readHostEvidence(toBytes({
      ...b.webHostRaw,
      runDigests: [dupPkgRun.digest],
      comparisonDigests: [dupCmp.digest],
    }));
    const second = joinHostEvidence(b.catalog, b.candidate, [dupHost, b.stdioHost], [dupPkgRun, b.stdioRun, b.prepRun], [dupCmp, b.stdioCmp], []);
    expect(second.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "failed",
      reasons: ["run-package-mismatch", "incomplete-run"],
    });
  });

  it("fails host join when an installed run omits packages", () => {
    const b = baseline();
    const noPkgRun: Run = {
      ...b.webRun,
      on: { build: BUILD_A, host: "http-browser", standIns: [] },
      digest: sha256Hex("no-pkg-run"),
    };
    const cmp = makeCmp(b.catalog, noPkgRun, "http-browser");
    const webHost = readHostEvidence(toBytes({
      ...b.webHostRaw,
      runDigests: [noPkgRun.digest],
      comparisonDigests: [cmp.digest],
    }));
    const summary = joinHostEvidence(b.catalog, b.candidate, [webHost, b.stdioHost], [noPkgRun, b.stdioRun, b.prepRun], [cmp, b.stdioCmp], []);
    expect(summary.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "failed",
      reasons: ["run-package-mismatch", "incomplete-run"],
    });
  });

  it("marks host incomplete when an installed run was never compared", () => {
    const b = baseline();
    const webHost = readHostEvidence(toBytes({ ...b.webHostRaw, comparisonDigests: [] }));
    const summary = joinHostEvidence(b.catalog, b.candidate, [webHost, b.stdioHost], [b.webRun, b.stdioRun, b.prepRun], [b.stdioCmp], []);
    expect(summary.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "incomplete",
      reasons: ["run-not-compared", "incomplete-run"],
    });
  });

  it("fails host join when a comparison is about another run or differs in case, kind, or owner", () => {
    const b = baseline();
    const extraCmp = makeCmp(b.catalog, b.stdioRun, "http-browser", { runDigest: UNKNOWN_DIGEST });
    const webHost1 = readHostEvidence(toBytes({ ...b.webHostRaw, comparisonDigests: [b.webCmp.digest, extraCmp.digest] }));
    const res1 = joinHostEvidence(b.catalog, b.candidate, [webHost1, b.stdioHost], [b.webRun, b.stdioRun, b.prepRun], [b.webCmp, extraCmp, b.stdioCmp], []);
    expect(res1.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "failed",
      reasons: ["comparison-run-mismatch"],
    });

    for (const override of [{ case: "c-open" }, { kind: "fixture" }, { by: "command-line-join" }]) {
      const badCmp = makeCmp(b.catalog, b.webRun, "http-browser", override);
      const webHost2 = readHostEvidence(toBytes({ ...b.webHostRaw, comparisonDigests: [badCmp.digest] }));
      const res2 = joinHostEvidence(b.catalog, b.candidate, [webHost2, b.stdioHost], [b.webRun, b.stdioRun, b.prepRun], [badCmp, b.stdioCmp], []);
      const expectedReasons = override.case === "c-open"
        ? ["comparison-run-mismatch", "comparison-not-matched"]
        : ["comparison-run-mismatch"];
      expect(res2.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
        status: "failed",
        reasons: expectedReasons,
      });
    }
  });

  it("marks host incomplete when a comparison could not be finished or is undecided for a ready case", () => {
    const b = baseline();
    for (const status of ["incomplete", "undecided"] as const) {
      const badCmp = makeCmp(b.catalog, b.webRun, "http-browser", { status });
      const webHost = readHostEvidence(toBytes({ ...b.webHostRaw, comparisonDigests: [badCmp.digest] }));
      const summary = joinHostEvidence(b.catalog, b.candidate, [webHost, b.stdioHost], [b.webRun, b.stdioRun, b.prepRun], [badCmp, b.stdioCmp], []);
      expect(summary.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
        status: "incomplete",
        reasons: ["comparison-incomplete"],
      });
    }
  });

  it("does not hold an honest run of a waiting case against its host", () => {
    const b = baseline();
    const openRun = makeRun(b.catalog, { case: "c-open", judged: { result: "unknown", why: "waiting" } });
    const openCmp = makeCmp(b.catalog, openRun, "http-browser", { status: "undecided" });
    const webHost = readHostEvidence(toBytes({
      ...b.webHostRaw,
      selectedCases: ["c-web", "c-open"],
      runDigests: [b.webRun.digest, openRun.digest],
      comparisonDigests: [b.webCmp.digest, openCmp.digest],
    }));
    const summary = joinHostEvidence(b.catalog, b.candidate, [webHost, b.stdioHost], [b.webRun, openRun, b.stdioRun, b.prepRun], [b.webCmp, openCmp, b.stdioCmp], []);
    expect(summary.hostReports.find((r) => r.host === "http-browser")).toMatchObject({ status: "passed", reasons: [] });
  });

  it("marks host incomplete when it leaves out one of its ready cases", () => {
    const b = baseline();
    const webHost = readHostEvidence(toBytes({ ...b.webHostRaw, selectedCases: ["c-open"] }));
    const summary = joinHostEvidence(b.catalog, b.candidate, [webHost, b.stdioHost], [b.webRun, b.stdioRun, b.prepRun], [b.webCmp, b.stdioCmp], []);
    expect(summary.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "incomplete",
      reasons: ["case-not-selected"],
    });
  });

  it("marks host incomplete when it does not list one of its runs", () => {
    const b = baseline();
    const unlisted = makeRun(b.catalog, { judged: { result: "failed", why: "unlisted failure" } });
    const summary = joinHostEvidence(b.catalog, b.candidate, [b.webHost, b.stdioHost], [b.webRun, unlisted, b.stdioRun, b.prepRun], [b.webCmp, b.stdioCmp], []);
    expect(summary.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "incomplete",
      reasons: ["unlisted-run"],
    });
  });

  it("is never complete while a file could not be read", () => {
    const b = baseline({ completeOnly: true });
    const unreadable = [{ file: "bad.json", reason: "ledger-unreadable" }];
    const summary = joinHostEvidence(b.catalog, b.candidate, [b.webHost, b.stdioHost], [b.webRun, b.stdioRun, b.prepRun], [b.webCmp, b.stdioCmp], unreadable);
    expect(summary.complete).toBe(false);
    expect(summary.unreadable).toEqual(unreadable);
  });

  it("names the cases that nobody has decided", () => {
    const b = baseline();
    const summary = joinHostEvidence(b.catalog, b.candidate, [b.webHost, b.stdioHost], [b.webRun, b.stdioRun, b.prepRun], [b.webCmp, b.stdioCmp], []);
    expect(summary.openCases).toEqual(["c-open"]);
  });

  it("counts no run that a check refused", () => {
    const b = baseline();
    const webHost = readHostEvidence(toBytes({ ...b.webHostRaw, comparisonDigests: [] }));
    const summary = joinHostEvidence(b.catalog, b.candidate, [webHost, b.stdioHost], [b.webRun, b.stdioRun, b.prepRun], [b.stdioCmp], []);
    const line = summary.overallCoverage.lines.find((l) => l.case === "c-web");
    expect(line?.result).toBe("not run");
  });

  it("does not let an unclaimed host hide an unlisted run of a claimed host", () => {
    const b = baseline();
    const unlisted = makeRun(b.catalog, { judged: { result: "failed", why: "hidden failure" } });
    const sellerHost = readHostEvidence(toBytes({
      ...b.webHostRaw,
      host: "seller",
      owners: ["sdk-observer", "installed-identity"],
      capabilities: ["seller-admission"],
      selectedCases: [],
      runDigests: [unlisted.digest],
      comparisonDigests: [],
    }));
    const summary = joinHostEvidence(b.catalog, b.candidate, [b.webHost, b.stdioHost, sellerHost], [b.webRun, unlisted, b.stdioRun, b.prepRun], [b.webCmp, b.stdioCmp], []);
    expect(summary.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "incomplete",
      reasons: ["unlisted-run"],
    });
  });

  it("fails host when a comparison claims matched on a waiting case or names an unknown case", () => {
    const b = baseline();
    const openRun = makeRun(b.catalog, { case: "c-open", judged: { result: "unknown", why: "waiting" } });
    const matchedOpenCmp = makeCmp(b.catalog, openRun, "http-browser", { status: "matched" });
    const webHost1 = readHostEvidence(toBytes({
      ...b.webHostRaw,
      selectedCases: ["c-web", "c-open"],
      runDigests: [b.webRun.digest, openRun.digest],
      comparisonDigests: [b.webCmp.digest, matchedOpenCmp.digest],
    }));
    const res1 = joinHostEvidence(b.catalog, b.candidate, [webHost1, b.stdioHost], [b.webRun, openRun, b.stdioRun, b.prepRun], [b.webCmp, matchedOpenCmp, b.stdioCmp], []);
    expect(res1.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "failed",
      reasons: ["comparison-not-matched"],
    });

    const unknownRun = makeRun(b.catalog, { case: "not-a-case" });
    const unknownCmp = makeCmp(b.catalog, unknownRun, "http-browser", { status: "undecided" });
    const webHost2 = readHostEvidence(toBytes({
      ...b.webHostRaw,
      runDigests: [b.webRun.digest, unknownRun.digest],
      comparisonDigests: [b.webCmp.digest, unknownCmp.digest],
    }));
    const res2 = joinHostEvidence(b.catalog, b.candidate, [webHost2, b.stdioHost], [b.webRun, unknownRun, b.stdioRun, b.prepRun], [b.webCmp, unknownCmp, b.stdioCmp], []);
    expect(res2.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "failed",
      reasons: ["unknown-case"],
    });
  });

  it("fails host join when candidate claims a host with no installed cases or host evidence names a wrong owner", () => {
    const b = baseline();
    const cand = readCandidate(toBytes({ ...b.candidateRaw, claimedHosts: ["http-browser", "stdio", "node"] }));
    const resMissing = joinHostEvidence(b.catalog, cand, [b.webHost, b.stdioHost], [b.webRun, b.stdioRun, b.prepRun], [b.webCmp, b.stdioCmp], []);
    expect(resMissing.hostReports.find((r) => r.host === "node")).toMatchObject({
      status: "failed",
      reasons: ["host-has-no-installed-cases", "missing-host-evidence"],
    });

    const nodeEv = readHostEvidence(toBytes({
      ...b.webHostRaw,
      host: "node",
      owners: ["web-approval"],
      selectedCases: [],
      runDigests: [],
      comparisonDigests: [],
    }));
    const resPresent = joinHostEvidence(b.catalog, cand, [b.webHost, b.stdioHost, nodeEv], [b.webRun, b.stdioRun, b.prepRun], [b.webCmp, b.stdioCmp], []);
    expect(resPresent.hostReports.find((r) => r.host === "node")).toMatchObject({
      status: "failed",
      reasons: ["host-has-no-installed-cases", "host-owner-mismatch", "no-cases-selected", "case-not-selected", "unlisted-comparison"],
    });

    const wrongOwner = readHostEvidence(toBytes({ ...b.webHostRaw, owners: ["command-line-join"] }));
    const resOwner = joinHostEvidence(b.catalog, b.candidate, [wrongOwner, b.stdioHost], [b.webRun, b.stdioRun, b.prepRun], [b.webCmp, b.stdioCmp], []);
    expect(resOwner.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "failed",
      reasons: ["host-owner-mismatch", "case-not-selected", "unlisted-comparison", "owner-mismatch", "unowned-case"],
    });
  });

  it("marks host incomplete when a matching comparison is not listed by its host", () => {
    const b = baseline({ completeOnly: true });
    const unlistedRun = makeRun(b.catalog, { judged: { result: "failed", why: "extra payment" } });
    const badUnlistedCmp = makeCmp(b.catalog, unlistedRun, "http-browser", {
      status: "diverged",
      secondPaymentDetected: true,
      firstDiscrepancyOrdinal: 0,
    });
    const resUnlistedRun = joinHostEvidence(
      b.catalog,
      b.candidate,
      [b.webHost, b.stdioHost],
      [b.webRun, b.stdioRun, b.prepRun],
      [b.webCmp, badUnlistedCmp, b.stdioCmp],
      [],
    );
    expect(resUnlistedRun.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "incomplete",
      reasons: ["unlisted-comparison"],
    });
    expect(resUnlistedRun.complete).toBe(false);

    const badListedRunCmp = makeCmp(b.catalog, b.webRun, "http-browser", {
      status: "diverged",
      secondPaymentDetected: true,
      firstDiscrepancyOrdinal: 0,
    });
    const resListedRun = joinHostEvidence(
      b.catalog,
      b.candidate,
      [b.webHost, b.stdioHost],
      [b.webRun, b.stdioRun, b.prepRun],
      [b.webCmp, badListedRunCmp, b.stdioCmp],
      [],
    );
    expect(resListedRun.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "incomplete",
      reasons: ["unlisted-comparison"],
    });
    expect(resListedRun.complete).toBe(false);

    const otherOwnerCmp = makeCmp(b.catalog, b.stdioRun, "stdio", {
      status: "diverged",
      secondPaymentDetected: true,
      firstDiscrepancyOrdinal: 0,
    });
    const otherBuildCmp = makeCmp(b.catalog, b.webRun, "http-browser", {
      build: BUILD_B,
      status: "diverged",
      secondPaymentDetected: true,
      firstDiscrepancyOrdinal: 0,
    });
    const otherCatalogCmp = makeCmp(b.catalog, b.webRun, "http-browser", {
      catalog: UNKNOWN_DIGEST,
      status: "diverged",
      secondPaymentDetected: true,
      firstDiscrepancyOrdinal: 0,
    });
    const resIgnored = joinHostEvidence(
      b.catalog,
      b.candidate,
      [b.webHost, b.stdioHost],
      [b.webRun, b.stdioRun, b.prepRun],
      [b.webCmp, b.stdioCmp, otherBuildCmp, otherCatalogCmp],
      [],
    );
    expect(resIgnored.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "passed",
      reasons: [],
    });
    expect(resIgnored.complete).toBe(true);

    const resOtherOwner = joinHostEvidence(
      b.catalog,
      b.candidate,
      [b.webHost, b.stdioHost],
      [b.webRun, b.stdioRun, b.prepRun],
      [b.webCmp, b.stdioCmp, otherOwnerCmp],
      [],
    );
    expect(resOtherOwner.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "passed",
      reasons: [],
    });
    expect(resOtherOwner.hostReports.find((r) => r.host === "stdio")).toMatchObject({
      status: "incomplete",
      reasons: ["unlisted-comparison"],
    });
  });

  it("fails host join when candidate targets another catalog and passes on the matching catalog", () => {
    const b = baseline({ completeOnly: true });
    const otherCatalogCandidate = readCandidate(toBytes({ ...b.candidateRaw, catalogDigest: UNKNOWN_DIGEST }));
    const mismatch = joinHostEvidence(
      b.catalog,
      otherCatalogCandidate,
      [b.webHost, b.stdioHost],
      [b.webRun, b.stdioRun, b.prepRun],
      [b.webCmp, b.stdioCmp],
      [],
    );
    expect(mismatch.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "failed",
      reasons: ["catalog-mismatch"],
    });
    expect(mismatch.hostReports.find((r) => r.host === "stdio")).toMatchObject({
      status: "failed",
      reasons: ["catalog-mismatch"],
    });
    expect(mismatch.complete).toBe(false);

    const matching = joinHostEvidence(
      b.catalog,
      b.candidate,
      [b.webHost, b.stdioHost],
      [b.webRun, b.stdioRun, b.prepRun],
      [b.webCmp, b.stdioCmp],
      [],
    );
    expect(matching.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "passed",
      reasons: [],
    });
    expect(matching.hostReports.find((r) => r.host === "stdio")).toMatchObject({
      status: "passed",
      reasons: [],
    });
    expect(matching.complete).toBe(true);
  });

  it("lists the fixed checks not performed by the host join on complete and incomplete results", () => {
    const b = baseline({ completeOnly: true });
    const expected = [
      "observations",
      "nonce-checks",
      "course-replay",
      "switch-proof",
      "signed-open-cases",
      "vet-matrix",
    ];
    expect(UNCHECKED_IN_STEP_1).toEqual(expected);
    expect(Object.isFrozen(UNCHECKED_IN_STEP_1)).toBe(true);

    const complete = joinHostEvidence(
      b.catalog,
      b.candidate,
      [b.webHost, b.stdioHost],
      [b.webRun, b.stdioRun, b.prepRun],
      [b.webCmp, b.stdioCmp],
      [],
    );
    expect(complete.complete).toBe(true);
    expect(complete.unchecked).toEqual(expected);
    expect(Object.isFrozen(complete.unchecked)).toBe(true);

    const incomplete = joinHostEvidence(
      b.catalog,
      b.candidate,
      [b.stdioHost],
      [b.stdioRun, b.prepRun],
      [b.stdioCmp],
      [],
    );
    expect(incomplete.complete).toBe(false);
    expect(incomplete.unchecked).toEqual(expected);
  });

  it("is not complete when a prepared fixture case is missing even if all claimed hosts pass", () => {
    const b = baseline({ completeOnly: true });
    const summary = joinHostEvidence(
      b.catalog,
      b.candidate,
      [b.webHost, b.stdioHost],
      [b.webRun, b.stdioRun],
      [b.webCmp, b.stdioCmp],
      [],
    );
    expect(summary.hostReports.every((r) => r.status === "passed")).toBe(true);
    expect(summary.unclaimedHosts).toEqual([]);
    expect(summary.unreadable).toEqual([]);
    expect(summary.overallCoverage.complete).toBe(false);
    expect(summary.complete).toBe(false);
  });

  it("rejects a second package whose digest differs from the candidate", () => {
    const b = baseline({ completeOnly: true });
    const twoPkgs = [
      { name: "@kynesyslabs/dacs", sha256: PKG_SHA_A },
      { name: "@kynesyslabs/dacs-node", sha256: PKG_SHA_A },
    ];
    const mismatchedPkgs = [
      { name: "@kynesyslabs/dacs", sha256: PKG_SHA_A },
      { name: "@kynesyslabs/dacs-node", sha256: PKG_SHA_B },
    ];
    const cand = readCandidate(toBytes({ ...b.candidateRaw, packages: twoPkgs }));
    const webBadPkg = readHostEvidence(toBytes({ ...b.webHostRaw, packages: mismatchedPkgs }));
    const stdioOkPkg = readHostEvidence(toBytes({ ...b.stdioHostRaw, packages: twoPkgs }));
    const webGoodRun = makeRun(b.catalog, {
      on: { build: BUILD_A, host: "http-browser", packages: twoPkgs, standIns: [] },
    });
    const webGoodCmp = makeCmp(b.catalog, webGoodRun, "http-browser");
    const webWithGoodRun = readHostEvidence(toBytes({
      ...b.webHostRaw,
      packages: mismatchedPkgs,
      runDigests: [webGoodRun.digest],
      comparisonDigests: [webGoodCmp.digest],
    }));

    expect(checkRunnerGate(b.catalog, cand, webBadPkg, b.request, 1000)).toMatchObject({
      allowed: false,
      refusal: "package-mismatch",
    });

    const hostMismatch = joinHostEvidence(
      b.catalog,
      cand,
      [webWithGoodRun, stdioOkPkg],
      [webGoodRun, b.stdioRun, b.prepRun],
      [webGoodCmp, b.stdioCmp],
      [],
    );
    expect(hostMismatch.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "failed",
      reasons: ["package-mismatch"],
    });
    expect(hostMismatch.complete).toBe(false);

    const webBadRun = makeRun(b.catalog, {
      on: { build: BUILD_A, host: "http-browser", packages: mismatchedPkgs, standIns: [] },
    });
    const webBadCmp = makeCmp(b.catalog, webBadRun, "http-browser");
    const webHostOk = readHostEvidence(toBytes({
      ...b.webHostRaw,
      packages: twoPkgs,
      runDigests: [webBadRun.digest],
      comparisonDigests: [webBadCmp.digest],
    }));
    const runMismatch = joinHostEvidence(
      b.catalog,
      cand,
      [webHostOk, stdioOkPkg],
      [webBadRun, b.stdioRun, b.prepRun],
      [webBadCmp, b.stdioCmp],
      [],
    );
    expect(runMismatch.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "failed",
      reasons: ["run-package-mismatch", "incomplete-run"],
    });
    expect(runMismatch.complete).toBe(false);
  });

  it("rejects a run also listed by an unclaimed host", () => {
    const b = baseline({ completeOnly: true });
    const unclaimedSeller = readHostEvidence(toBytes({
      ...b.webHostRaw,
      host: "seller",
      owners: ["sdk-observer", "installed-identity"],
      capabilities: ["seller-admission"],
      selectedCases: [],
      runDigests: [b.webRun.digest],
      comparisonDigests: [],
    }));
    const summary = joinHostEvidence(
      b.catalog,
      b.candidate,
      [b.webHost, b.stdioHost, unclaimedSeller],
      [b.webRun, b.stdioRun, b.prepRun],
      [b.webCmp, b.stdioCmp],
      [],
    );
    expect(summary.unclaimedHosts).toEqual(["seller"]);
    expect(summary.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "failed",
      reasons: ["host-substitution", "incomplete-run"],
    });
    expect(summary.complete).toBe(false);
  });

  it("treats host-owner-mismatch and host-has-no-installed-cases as hard failures on their own", () => {
    const b = baseline({ completeOnly: true });
    const extraOwner = readHostEvidence(toBytes({
      ...b.webHostRaw,
      owners: ["web-approval", "command-line-join"],
    }));
    const ownerRes = joinHostEvidence(
      b.catalog,
      b.candidate,
      [extraOwner, b.stdioHost],
      [b.webRun, b.stdioRun, b.prepRun],
      [b.webCmp, b.stdioCmp],
      [],
    );
    expect(ownerRes.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "failed",
      reasons: ["host-owner-mismatch", "case-not-selected", "unlisted-comparison"],
    });
    expect(ownerRes.complete).toBe(false);

    const candWithNode = readCandidate(toBytes({
      ...b.candidateRaw,
      claimedHosts: ["http-browser", "stdio", "node"],
    }));
    const nodeRes = joinHostEvidence(
      b.catalog,
      candWithNode,
      [b.webHost, b.stdioHost],
      [b.webRun, b.stdioRun, b.prepRun],
      [b.webCmp, b.stdioCmp],
      [],
    );
    expect(nodeRes.hostReports.find((r) => r.host === "node")).toMatchObject({
      status: "failed",
      reasons: ["host-has-no-installed-cases", "missing-host-evidence"],
    });
    expect(nodeRes.complete).toBe(false);
  });

  it("asks for no comparison of a case about the Agreement record on the chain", () => {
    const bAgr = baseline({ includeAgreement: true, agreementGroup: "agreement-record" });
    const agrCase = bAgr.catalog.cases.find((c) => c.id === "c-agreement")!;
    const agrRun = readRun(toBytes(runFromReport(
      {
        catalog: bAgr.catalog,
        build: BUILD_A,
        host: "http-browser",
        by: "web-approval",
        kind: "installed",
        standIns: [],
        packages: [{ name: "@kynesyslabs/dacs", sha256: PKG_SHA_A }],
      },
      agrCase,
      [{ file: "agreement.test.ts", title: "c-agreement", outcome: "passed" }],
    )));
    const webAgr = readHostEvidence(toBytes({
      ...bAgr.webHostRaw,
      selectedCases: ["c-web", "c-agreement"],
      runDigests: [bAgr.webRun.digest, agrRun.digest],
      comparisonDigests: [bAgr.webCmp.digest],
    }));
    const ok = joinHostEvidence(bAgr.catalog, bAgr.candidate, [webAgr, bAgr.stdioHost], [bAgr.webRun, agrRun, bAgr.stdioRun, bAgr.prepRun], [bAgr.webCmp, bAgr.stdioCmp], []);
    expect(ok.hostReports.find((r) => r.host === "http-browser")).toMatchObject({ status: "passed", reasons: [] });

    const bOther = baseline({ includeAgreement: true, agreementGroup: "purchase" });
    const otherCase = bOther.catalog.cases.find((c) => c.id === "c-agreement")!;
    const otherRun = readRun(toBytes(runFromReport(
      {
        catalog: bOther.catalog,
        build: BUILD_A,
        host: "http-browser",
        by: "web-approval",
        kind: "installed",
        standIns: [],
        packages: [{ name: "@kynesyslabs/dacs", sha256: PKG_SHA_A }],
      },
      otherCase,
      [{ file: "agreement.test.ts", title: "c-agreement", outcome: "passed" }],
    )));
    const webOther = readHostEvidence(toBytes({
      ...bOther.webHostRaw,
      selectedCases: ["c-web", "c-agreement"],
      runDigests: [bOther.webRun.digest, otherRun.digest],
      comparisonDigests: [bOther.webCmp.digest],
    }));
    const refused = joinHostEvidence(bOther.catalog, bOther.candidate, [webOther, bOther.stdioHost], [bOther.webRun, otherRun, bOther.stdioRun, bOther.prepRun], [bOther.webCmp, bOther.stdioCmp], []);
    expect(refused.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "incomplete",
      reasons: ["run-not-compared", "incomplete-run"],
    });
  });

  it("marks agreement-record cases unknown on duplicate report rows, passes the reason through joinHostEvidence, and keeps failed on failure", () => {
    const b = baseline({ includeAgreement: true, agreementGroup: "agreement-record" });
    const agrCase = b.catalog.cases.find((c) => c.id === "c-agreement")!;
    const ctx = {
      catalog: b.catalog,
      build: BUILD_A,
      host: "http-browser",
      by: "web-approval",
      kind: "installed" as const,
      standIns: [],
      packages: [{ name: "@kynesyslabs/dacs", sha256: PKG_SHA_A }],
    };
    const singlePassed = runFromReport(ctx, agrCase, [
      { file: "a.test.ts", title: "c-agreement", outcome: "passed" },
    ]);
    expect(singlePassed.judged).toEqual({ result: "passed", why: "reported passed" });

    const bothPassed = runFromReport(ctx, agrCase, [
      { file: "a.test.ts", title: "c-agreement", outcome: "passed" },
      { file: "b.test.ts", title: "c-agreement", outcome: "passed" },
    ]);
    expect(bothPassed.judged).toEqual({ result: "unknown", why: DUPLICATE_REPORT_ROW_WHY });

    const oneFailed = runFromReport(ctx, agrCase, [
      { file: "a.test.ts", title: "c-agreement", outcome: "passed" },
      { file: "b.test.ts", title: "c-agreement", outcome: "failed" },
    ]);
    expect(oneFailed.judged).toEqual({ result: "failed", why: "test failed" });

    const oneSkipped = runFromReport(ctx, agrCase, [
      { file: "a.test.ts", title: "c-agreement", outcome: "passed" },
      { file: "b.test.ts", title: "c-agreement", outcome: "skipped" },
    ]);
    expect(oneSkipped.judged).toEqual({ result: "unknown", why: DUPLICATE_REPORT_ROW_WHY });

    const dupRun = readRun(toBytes(bothPassed));
    const webDup = readHostEvidence(toBytes({
      ...b.webHostRaw,
      selectedCases: ["c-web", "c-agreement"],
      runDigests: [b.webRun.digest, dupRun.digest],
      comparisonDigests: [b.webCmp.digest],
    }));
    const summary = joinHostEvidence(b.catalog, b.candidate, [webDup, b.stdioHost], [b.webRun, dupRun, b.stdioRun, b.prepRun], [b.webCmp, b.stdioCmp], []);
    const webReport = summary.hostReports.find((r) => r.host === "http-browser");
    expect(webReport).toMatchObject({
      status: "incomplete",
      reasons: ["incomplete-run", DUPLICATE_REPORT_ROW_REASON],
    });
    expect(webReport?.coverage?.lines.find((l) => l.case === "c-agreement")).toMatchObject({
      result: "unknown",
      why: DUPLICATE_REPORT_ROW_WHY,
    });
    expect(summary.complete).toBe(false);
  });

  it("bars candidate on any unlisted non-matched comparison on this build and catalog", () => {
    const b = baseline({ completeOnly: true });
    for (const status of ["diverged", "incomplete", "undecided"] as const) {
      const prepCmp = makeCmp(b.catalog, b.prepRun, "http-browser", { status });
      const prepRes = joinHostEvidence(
        b.catalog,
        b.candidate,
        [b.webHost, b.stdioHost],
        [b.webRun, b.stdioRun, b.prepRun],
        [b.webCmp, b.stdioCmp, prepCmp],
        [],
      );
      expect(prepRes.complete, `prepared ${status}`).toBe(false);

      const unownedCmp = makeCmp(b.catalog, b.webRun, "node", {
        by: "no-host-owner",
        status,
      });
      const unownedRes = joinHostEvidence(
        b.catalog,
        b.candidate,
        [b.webHost, b.stdioHost],
        [b.webRun, b.stdioRun, b.prepRun],
        [b.webCmp, b.stdioCmp, unownedCmp],
        [],
      );
      expect(unownedRes.complete, `unowned ${status}`).toBe(false);
    }

    const matchedPrepCmp = makeCmp(b.catalog, b.prepRun, "http-browser", { status: "matched" });
    const otherBuildUnownedCmp = makeCmp(b.catalog, b.webRun, "node", {
      by: "no-host-owner",
      build: BUILD_B,
      status: "diverged",
    });
    const otherCatalogUnownedCmp = makeCmp(b.catalog, b.webRun, "node", {
      by: "no-host-owner",
      catalog: UNKNOWN_DIGEST,
      status: "diverged",
    });
    const stillComplete = joinHostEvidence(
      b.catalog,
      b.candidate,
      [b.webHost, b.stdioHost],
      [b.webRun, b.stdioRun, b.prepRun],
      [b.webCmp, b.stdioCmp, matchedPrepCmp, otherBuildUnownedCmp, otherCatalogUnownedCmp],
      [],
    );
    expect(stillComplete.complete).toBe(true);
  });

  it("fails candidate when a failed agreement-record run is listed by another host or left out", () => {
    const b = baseline({ completeOnly: true, includeAgreement: true, agreementGroup: "agreement-record" });
    const agrCase = b.catalog.cases.find((c) => c.id === "c-agreement")!;
    const webAgrRun = readRun(toBytes(runFromReport(
      {
        catalog: b.catalog,
        build: BUILD_A,
        host: "http-browser",
        by: "web-approval",
        kind: "installed",
        standIns: [],
        packages: [{ name: "@kynesyslabs/dacs", sha256: PKG_SHA_A }],
      },
      agrCase,
      [{ file: "agreement.test.ts", title: "c-agreement", outcome: "passed" }],
    )));
    const stdioBadAgr = readRun(toBytes(runFromReport(
      {
        catalog: b.catalog,
        build: BUILD_A,
        host: "stdio",
        by: "command-line-join",
        kind: "installed",
        standIns: [],
        packages: [{ name: "@kynesyslabs/dacs", sha256: PKG_SHA_A }],
      },
      agrCase,
      [{ file: "agreement.test.ts", title: "c-agreement", outcome: "failed" }],
    )));
    const webWithAgr = readHostEvidence(toBytes({
      ...b.webHostRaw,
      selectedCases: ["c-web", "c-agreement"],
      runDigests: [b.webRun.digest, webAgrRun.digest],
      comparisonDigests: [b.webCmp.digest],
    }));
    const stdioWithBadAgr = readHostEvidence(toBytes({
      ...b.stdioHostRaw,
      runDigests: [b.stdioRun.digest, stdioBadAgr.digest],
    }));
    const crossHost = joinHostEvidence(
      b.catalog,
      b.candidate,
      [webWithAgr, stdioWithBadAgr],
      [b.webRun, webAgrRun, b.stdioRun, stdioBadAgr, b.prepRun],
      [b.webCmp, b.stdioCmp],
      [],
    );
    expect(crossHost.hostReports.find((r) => r.host === "stdio")).toMatchObject({
      status: "failed",
      reasons: ["case-failed"],
    });
    expect(crossHost.complete).toBe(false);

    const fixtureBadAgr = readRun(toBytes(runFromReport(
      {
        catalog: b.catalog,
        build: BUILD_A,
        host: "fixture",
        by: "case-list",
        kind: "fixture",
        standIns: [],
      },
      agrCase,
      [{ file: "agreement.test.ts", title: "c-agreement", outcome: "failed" }],
    )));
    const leftOutFixture = joinHostEvidence(
      b.catalog,
      b.candidate,
      [webWithAgr, b.stdioHost],
      [b.webRun, webAgrRun, b.stdioRun, b.prepRun, fixtureBadAgr],
      [b.webCmp, b.stdioCmp],
      [],
    );
    expect(leftOutFixture.overallCoverage.leftOut.some((item) => item.run === fixtureBadAgr.digest)).toBe(true);
    expect(leftOutFixture.complete).toBe(false);

    const clean = joinHostEvidence(
      b.catalog,
      b.candidate,
      [webWithAgr, b.stdioHost],
      [b.webRun, webAgrRun, b.stdioRun, b.prepRun],
      [b.webCmp, b.stdioCmp],
      [],
    );
    expect(clean.complete).toBe(true);
  });

  it("rejects runs with two payments even when judged passed", () => {
    const b = baseline({ completeOnly: true });
    const payYes = { event: "payment", by: "buyer", happened: "yes", committed: "no" };
    const payCommitted = { event: "payment", by: "buyer", happened: "yes", committed: "yes", comparedWith: PKG_SHA_A };
    const sellerPay = { event: "payment", by: "seller", happened: "yes", committed: "no" };
    const badSeenCases: { label: string; seen: Record<string, unknown>[] }[] = [
      { label: "same job", seen: [{ ...payYes, job: "j1" }, { ...payYes, job: "j1" }] },
      { label: "no job", seen: [payYes, payYes] },
      { label: "two committed", seen: [{ ...payCommitted, job: "j1" }, { ...payCommitted, job: "j1" }] },
      { label: "seller payment", seen: [{ ...sellerPay, job: "j1" }] },
      { label: "no job alongside named job", seen: [payYes, payYes, { ...payYes, job: "j1" }] },
    ];
    for (const tc of badSeenCases) {
      const badRun = makeRun(b.catalog, { seen: tc.seen, judged: { result: "passed", why: "claimed passed" } });
      const badCmp = makeCmp(b.catalog, badRun, "http-browser", { status: "matched", secondPaymentDetected: false });
      const webBad = readHostEvidence(toBytes({
        ...b.webHostRaw,
        runDigests: [badRun.digest],
        comparisonDigests: [badCmp.digest],
      }));
      const res = joinHostEvidence(
        b.catalog,
        b.candidate,
        [webBad, b.stdioHost],
        [badRun, b.stdioRun, b.prepRun],
        [badCmp, b.stdioCmp],
        [],
      );
      expect(res.hostReports.find((r) => r.host === "http-browser"), tc.label).toMatchObject({
        status: "failed",
        reasons: ["second-payment"],
      });
      expect(res.complete, tc.label).toBe(false);
    }

    const badPrep = makeRun(b.catalog, {
      case: "c-prep",
      kind: "fixture",
      by: "case-list",
      on: { build: BUILD_A, host: "node 22", standIns: [] },
      seen: [{ ...payYes, job: "j1" }, { ...payYes, job: "j1" }],
      judged: { result: "passed", why: "claimed passed" },
    });
    const prepRes = joinHostEvidence(
      b.catalog,
      b.candidate,
      [b.webHost, b.stdioHost],
      [b.webRun, b.stdioRun, badPrep],
      [b.webCmp, b.stdioCmp],
      [],
    );
    expect(prepRes.complete).toBe(false);

    const twoJobsRun = makeRun(b.catalog, {
      seen: [{ ...payYes, job: "j1" }, { ...payYes, job: "j2" }],
      judged: { result: "passed", why: "matched expected course" },
    });
    const twoJobsCmp = makeCmp(b.catalog, twoJobsRun, "http-browser");
    const webTwoJobs = readHostEvidence(toBytes({
      ...b.webHostRaw,
      runDigests: [twoJobsRun.digest],
      comparisonDigests: [twoJobsCmp.digest],
    }));
    const twoJobsRes = joinHostEvidence(
      b.catalog,
      b.candidate,
      [webTwoJobs, b.stdioHost],
      [twoJobsRun, b.stdioRun, b.prepRun],
      [twoJobsCmp, b.stdioCmp],
      [],
    );
    expect(twoJobsRes.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "passed",
      reasons: [],
    });
    expect(twoJobsRes.complete).toBe(true);
  });

  it("fails claimed host with catalog-mismatch when host evidence is missing", () => {
    const b = baseline({ completeOnly: true });
    const otherCatalogCandidate = readCandidate(toBytes({ ...b.candidateRaw, catalogDigest: UNKNOWN_DIGEST }));
    const res = joinHostEvidence(
      b.catalog,
      otherCatalogCandidate,
      [b.stdioHost],
      [b.stdioRun, b.prepRun],
      [b.stdioCmp],
      [],
    );
    expect(res.hostReports.find((r) => r.host === "http-browser")).toMatchObject({
      status: "failed",
      reasons: ["catalog-mismatch", "missing-host-evidence"],
    });
    expect(res.complete).toBe(false);
  });
});

const observerModule = "../kit-client/acceptance-observer.mjs";
const { createAcceptanceObserver, buildObservation } = await import(observerModule);
const acceptanceFile = (name: string) => readFileSync(new URL("../conformance/acceptance/" + name, import.meta.url));
const courses = acceptanceFile("scenarios.json");
const expected = readExpected(courses);
const purchase = expected.cases.find((c) => c.case === "first-purchase-one-node")!.jobs[0]!;

function sampleCourses(ids: string[]) {
  return toBytes({ ...expected, cases: ids.map((id) => ({ case: id, jobs: [purchase] })) });
}

function sampleRepeat(options: CatalogOptions = {}) {
  const { catalog, candidateRaw, webRun, stdioRun, prepRun, webHostRaw, stdioHostRaw } = baseline(options);
  const scenarios = sampleCourses(options.completeOnly ? ["c-web", "c-stdio"] : ["c-web", "c-stdio", "c-open", "c-live"]);
  const scenariosDigest = sha256Hex(scenarios);
  const candidate = readCandidate(toBytes({ ...candidateRaw, scenariosDigest }));
  const web = makeCmp(catalog, webRun, "http-browser", { scenariosDigest });
  const stdio = makeCmp(catalog, stdioRun, "stdio", { scenariosDigest });
  const agreement = options.includeAgreement ? [makeRun(catalog, { case: "c-agreement" })] : [];
  const hosts = [
    readHostEvidence(toBytes({
      ...webHostRaw, comparisonDigests: [web.digest], selectedCases: ["c-web", ...agreement.map((r) => r.case)],
      runDigests: [webRun.digest, ...agreement.map((r) => r.digest)],
    })),
    readHostEvidence(toBytes({ ...stdioHostRaw, comparisonDigests: [stdio.digest] })),
  ];
  const observe = (changes: Record<string, unknown>) => readObservationBundle(toBytes(makeObservationRaw(catalog, changes)));
  const adapter = observe({ mode: "recorded-adapter", packages: [], runDigests: [observedDigest(prepRun)] });
  const browser = observe({ runDigests: [observedDigest(webRun)] });
  const command = observe({ host: "stdio", runDigests: [observedDigest(stdioRun)] });
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pin = Buffer.from(rawPublicKey(publicKey)).toString("hex");
  function signed(cases: string[], build = BUILD_A, list = catalog.digest) {
    const doc = { format: "dacs-acceptance-open-cases/v1" as const, catalog: list, build, cases };
    const payload = Buffer.from("dacs-acceptance-open-cases:v1:" + contentHash(doc));
    const signature = sign(null, payload, privateKey).toString("hex");
    return { ...doc, signature };
  }
  const input: JointRepeatInput = {
    catalog, candidate, scenarios, hosts, runs: [webRun, stdioRun, prepRun, ...agreement], comparisons: [web, stdio],
    candidateProof: { build: BUILD_A, packages: candidate.packages, selfVetRefused: true, oldApprovalSourceAbsent: true, switchOff: true },
    evidenceComparison: { build: BUILD_A, unexpectedDifferences: 0, forbiddenCalls: 0, testNames: EXPECTED_EVIDENCE_TESTS },
    identityCounts: { build: BUILD_A, totalTests: 10, passedTests: 10, testNames: EXPECTED_IDENTITY_TESTS },
    vetMatrix: { build: BUILD_A, totalCases: 30, failedCases: 0, testNames: EXPECTED_VET_MATRIX_CASES },
    observations: [adapter, browser, command], unreadable: [],
    acceptedOpenCases: options.completeOnly ? undefined : readOpenCaseAcceptance(toBytes(signed(["c-open"]))),
  };
  const repeat = (changes: Partial<JointRepeatInput> = {}) => repeatJointCandidate({ ...input, ...changes }, pin);
  const withBrowser = (changes: Partial<ObservationBundle>) => repeat({ observations: [adapter, { ...browser, ...changes }, command] });
  return { input, signed, repeat, withBrowser, browser, adapter, pin };
}

describe("joint candidate repeat", () => {
  it("keeps passing hosts held and requires every ready selection even under a hold", () => {
    const { input, repeat } = sampleRepeat();
    const [web, stdio] = input.hosts;
    const held = { ...web!, activeHolds: ["observe"] as const };
    const report = repeat({ hosts: [held, stdio!] });
    expect(report).toMatchObject({
      eligibleForCandidateJoin: true, complete: false, heldHosts: ["http-browser"], authority: "none", failures: [],
    });
    expect(report.join.hostReports[0]).toMatchObject({ status: "held", reasons: [] });
    const missing = repeat({ hosts: [{ ...held, selectedCases: ["c-open"] }, stdio!] });
    expect(missing).toMatchObject({ eligibleForCandidateJoin: false, complete: false, failures: [] });
    expect(missing.join.hostReports[0]).toMatchObject({ status: "held", reasons: ["case-not-selected"] });
  });

  it("requires a separately pinned coordinator key even with complete coverage", () => {
    const { input, repeat, pin } = sampleRepeat({ completeOnly: true });
    const report = repeat();
    expect(report).toMatchObject({ eligibleForCandidateJoin: true, complete: true, failures: [], authority: "none" });
    expect(Object.isFrozen(report.failures)).toBe(true);
    expect(repeat()).toEqual(report);
    const embedded = { ...input, coordinatorPublicKey: pin };
    expect(repeatJointCandidate(embedded)).toMatchObject({
      complete: false, eligibleForCandidateJoin: false, failures: ["open-cases-signature-invalid"],
    });
    expect(repeatJointCandidate(input, "bad").complete).toBe(false);
  });

  it.each([
    [{ build: BUILD_B }, "candidate-proof-mismatch"],
    [{ packages: [{ name: "@kynesyslabs/dacs", sha256: PKG_SHA_B }] }, "candidate-proof-mismatch"],
    [{ selfVetRefused: false }, "self-vet-not-refused"],
    [{ oldApprovalSourceAbsent: false }, "old-approval-source-present"],
    [{ switchOff: false }, "switch-not-off"],
  ] as const)("checks the candidate proof for %j", (change, code) => {
    const { input, repeat } = sampleRepeat({ completeOnly: true });
    expect(repeat({ candidateProof: { ...input.candidateProof, ...change } })).toMatchObject({
      eligibleForCandidateJoin: false, complete: false, failures: [code],
    });
  });

  it("replays each end, reason, count and step and requires live courses", () => {
    const { input, repeat } = sampleRepeat();
    const file = readExpected(input.scenarios);
    for (const change of [
      { end: "open" }, { why: "another reason" }, { counts: { buyer: { payment: [0, 0] } } },
      { courses: [["a step outside the model"]] }, { courses: [] },
    ]) {
      const cases = file.cases.map((c) => c.case === "c-live" ? { ...c, jobs: [{ ...purchase, ...change }] } : c);
      const scenarios = toBytes({ ...file, cases });
      const candidate = { ...input.candidate, scenariosDigest: sha256Hex(scenarios) };
      const comparisons = input.comparisons.map((c) => ({ ...c, scenariosDigest: candidate.scenariosDigest }));
      expect(repeat({ scenarios, candidate, comparisons }).failures).toEqual(["model-replay-failed"]);
    }
    expect(repeat({ scenarios: sampleCourses(["c-web", "c-stdio", "c-open"]) }).failures).toContain("model-replay-failed");
  });

  it("requires the ten evidence comparison titles including the transaction sender check", () => {
    const { input, repeat } = sampleRepeat({ completeOnly: true });
    const titles = [
      "both readers agree or differ only as listed",
      "fails when only the new reader finds a receipt",
      "fails on a difference that is not listed",
      "rejects a transaction row from another sender as evidence-contradictory",
      "sends, signs and records nothing while comparing",
      "counts a forbidden call when a reader makes one",
      "asks only for the answers that a case lists",
      "installed readers differ only as listed",
      "checks saved answers again with another trusted block",
      "asks nothing again after a restart",
    ];
    const check = (testNames: string[]) => repeat({ evidenceComparison: { ...input.evidenceComparison, testNames } });
    expect(check(titles)).toMatchObject({ eligibleForCandidateJoin: true, complete: true, failures: [] });
    const others = titles.filter((title) => title !== titles[3]);
    expect(check(others).failures).toEqual(["evidence-comparison-missing-test"]);
    expect(check([...titles, "another"]).failures).toEqual(["evidence-comparison-extra-test"]);
    expect(check([...others, "another"]).failures).toEqual(["evidence-comparison-missing-test", "evidence-comparison-extra-test"]);
  });

  it("requires agreement and zero forbidden calls in the evidence comparison", () => {
    const { input, repeat } = sampleRepeat();
    for (const change of [{ build: BUILD_B }, { forbiddenCalls: 1 }, { unexpectedDifferences: 1 }]) {
      expect(repeat({ evidenceComparison: { ...input.evidenceComparison, ...change } }).failures).toEqual(["evidence-comparison-failed"]);
    }
  });

  it("requires every identity test on this build to pass", () => {
    const { input, repeat } = sampleRepeat();
    for (const change of [{ build: BUILD_B }, { passedTests: 9 }, { totalTests: 9, passedTests: 9 }]) {
      expect(repeat({ identityCounts: { ...input.identityCounts, ...change } }).failures).toEqual(["identity-counts-failed"]);
    }
  });

  it("requires the whole vet matrix to pass on this build", () => {
    const { input, repeat } = sampleRepeat();
    const matrix = JSON.parse(acceptanceFile("../directedVet/matrix.json").toString()).cases as { id: string }[];
    expect(new Set(EXPECTED_VET_MATRIX_CASES)).toEqual(new Set(matrix.map((c) => c.id)));
    for (const change of [{ build: BUILD_B }, { failedCases: 1 }, { totalCases: 29 }]) {
      expect(repeat({ vetMatrix: { ...input.vetMatrix, ...change } }).failures).toEqual(["vet-matrix-failed"]);
    }
  });

  it("requires observations in both modes", () => {
    const { input, repeat, adapter } = sampleRepeat();
    expect(repeat({ observations: [adapter] }).failures).toEqual(["observation-mode-missing", "run-not-observed"]);
    expect(repeat({ observations: input.observations.slice(1) }).failures).toEqual(["observation-mode-missing"]);
  });

  it("requires a known credential count in observation bytes and direct inputs", () => {
    const { input, withBrowser } = sampleRepeat({ completeOnly: true });
    const raw = makeObservationRaw(input.catalog, { maxCredentialCallsPerJob: "unknown" });
    expectSchemaPath(() => readObservationBundle(toBytes(raw)), "$.maxCredentialCallsPerJob");
    for (const calls of ["unknown", null, -1, 1.5]) {
      expect(withBrowser({ maxCredentialCallsPerJob: calls as number })).toMatchObject({
        eligibleForCandidateJoin: false, complete: false, failures: ["credentials-read-too-often"],
      });
    }
  });

  it.each([
    [{ build: BUILD_B }, "observation-digest-mismatch"],
    [{ catalog: UNKNOWN_DIGEST }, "observation-digest-mismatch"],
    [{ maxCredentialCallsPerJob: 3 }, "credentials-read-too-often"],
    [{ noncePrivacyControls: [] }, "nonce-privacy-control-failed"],
  ] as const)("checks recorded adapter evidence for %j", (change, reason) => {
    const { input, repeat, adapter } = sampleRepeat({ completeOnly: true });
    const observations = [{ ...adapter, ...change }, ...input.observations.slice(1)];
    expect(repeat({ observations })).toMatchObject({
      eligibleForCandidateJoin: false, complete: false, failures: [reason],
    });
  });

  it("bars an unclaimed host with otherwise complete evidence", () => {
    const { input, repeat } = sampleRepeat({ completeOnly: true });
    const seller = readHostEvidence(toBytes({
      ...stripDigest(input.hosts[0]!), host: "seller", owners: ["sdk-observer", "installed-identity"],
      capabilities: ["seller-admission"], selectedCases: [], runDigests: [], comparisonDigests: [],
    }));
    expect(repeat({ hosts: [...input.hosts, seller] })).toMatchObject({
      eligibleForCandidateJoin: false, complete: false, join: { unclaimedHosts: ["seller"] },
    });
  });

  it("clears the pending checks after the joint repeat regardless of outcome", () => {
    const { repeat } = sampleRepeat({ completeOnly: true });
    for (const report of [repeat(), repeat({ observations: [] })]) {
      expect(report.join.unchecked).toEqual([]);
      expect(Object.isFrozen(report.join.unchecked)).toBe(true);
    }
  });

  it("allows at most two credential readings per side and job", () => {
    const { withBrowser } = sampleRepeat();
    expect(withBrowser({ maxCredentialCallsPerJob: 3 }).failures).toEqual(["credentials-read-too-often"]);
    expect(withBrowser({ maxCredentialCallsPerJob: 2 }).failures).toEqual([]);
  });

  it("requires a clean pass and a detected leak on every nonce surface", () => {
    const { withBrowser, browser } = sampleRepeat();
    const [first, ...others] = browser.noncePrivacyControls;
    for (const controls of [[{ ...first!, leakControlFailedAsExpected: false }, ...others], [{ ...first!, cleanPassed: false }, ...others], others]) {
      expect(withBrowser({ noncePrivacyControls: controls }).failures).toEqual(["nonce-privacy-control-failed"]);
    }
  });

  it("binds the candidate to the catalog", () => {
    const { input, repeat } = sampleRepeat();
    expect(repeat({ candidate: { ...input.candidate, catalogDigest: UNKNOWN_DIGEST } }).failures).toEqual(["catalog-mismatch"]);
  });

  it("checks the exact scenario bytes", () => {
    const { input, repeat } = sampleRepeat();
    expect(repeat({ scenarios: Buffer.concat([input.scenarios, Buffer.from("\n")]) }).failures).toEqual(["scenarios-mismatch"]);
  });

  it("binds observations to the build and catalog", () => {
    const { withBrowser } = sampleRepeat();
    expect(withBrowser({ build: BUILD_B }).failures).toEqual(["observation-digest-mismatch"]);
    expect(withBrowser({ catalog: UNKNOWN_DIGEST }).failures).toEqual(["observation-digest-mismatch"]);
  });

  it("checks installed observation packages against the candidate", () => {
    const { withBrowser } = sampleRepeat();
    expect(withBrowser({ packages: [{ name: "@kynesyslabs/dacs", sha256: PKG_SHA_B }] }).failures).toEqual(["observation-package-mismatch"]);
  });

  it("keeps unreadable files visible", () => {
    const { repeat } = sampleRepeat();
    expect(repeat({ unreadable: [{ file: "report", reason: "unreadable" }] }).failures).toEqual(["unreadable-file"]);
  });

  it("requires an installed observation on the same host for each installed run", () => {
    const { withBrowser } = sampleRepeat();
    expect(withBrowser({ runDigests: [] }).failures).toEqual(["run-not-observed"]);
    expect(withBrowser({ host: "seller" }).failures).toEqual(["run-not-observed"]);
  });

  it("requires a passing run for every ready non-live case", () => {
    const { repeat, input } = sampleRepeat();
    expect(repeat({ runs: input.runs.slice(0, 2) }).failures).toEqual(["missing-run", "ready-case-not-passed"]);
  });

  it("requires the numbers in each summary", () => {
    const { input, repeat } = sampleRepeat();
    for (const [field, member] of [["vetMatrix", "failedCases"], ["evidenceComparison", "forbiddenCalls"], ["identityCounts", "passedTests"]] as const) {
      const bad: Record<string, unknown> = { ...input[field] };
      delete bad[member];
      expect(() => repeat({ [field]: bad })).toThrow(SchemaError);
    }
  });

  it("requires each candidate proof answer", () => {
    const { input, repeat } = sampleRepeat();
    const { switchOff, ...proof } = input.candidateProof;
    expect(switchOff).toBe(true);
    expect(() => repeat({ candidateProof: proof as JointRepeatInput["candidateProof"] })).toThrow(SchemaError);
  });

  it("plays the catalog courses and checks a changed end", () => {
    const { repeat } = sampleRepeat();
    const catalog = readCatalog(acceptanceFile("catalog.json"));
    expect(repeat({ catalog, scenarios: courses }).failures).not.toContain("model-replay-failed");
    const cases = expected.cases.map((c) => c.case === "first-purchase-one-node" ? { ...c, jobs: [{ ...purchase, end: "open" }] } : c);
    expect(repeat({ catalog, scenarios: toBytes({ ...expected, cases }) }).failures).toContain("model-replay-failed");
  });

  it.each([
    ["evidenceComparison", "evidence-comparison"],
    ["identityCounts", "identity-counts"],
    ["vetMatrix", "vet-matrix"],
  ] as const)("checks missing, additional and repeated names in %s", (key, prefix) => {
    const { input, repeat } = sampleRepeat();
    const summary = input[key];
    const names = summary.testNames;
    const check = (testNames: readonly string[]) => repeat({ [key]: { ...summary, testNames } }).failures;
    expect(check(names.slice(1))).toEqual([prefix + "-missing-test"]);
    expect(check([...names, "additional"])).toEqual([prefix + "-extra-test"]);
    expect(check([...names, names[0]!])).toEqual([prefix + "-duplicate-test"]);
  });

  it("lists open cases and requires acceptance of each one", () => {
    const { repeat, signed } = sampleRepeat();
    for (const acceptedOpenCases of [undefined, readOpenCaseAcceptance(toBytes(signed([])))]) {
      expect(repeat({ acceptedOpenCases })).toMatchObject({
        eligibleForCandidateJoin: false, failures: ["open-cases-unaccepted"], join: { openCases: ["c-open"] },
      });
    }
    expect(repeat()).toMatchObject({ eligibleForCandidateJoin: true, complete: false, failures: [], join: { openCases: ["c-open"] } });
  });

  it("requires the coordinator signature for this list and build and only open cases", () => {
    const { input, repeat, signed, pin } = sampleRepeat();
    const accepted = input.acceptedOpenCases!;
    const invalid = ["open-cases-signature-invalid"];
    expect(OPEN_CASE_ACCEPTANCE_DOMAIN).toBe("dacs-acceptance-open-cases:v1:");
    expect(repeat({ acceptedOpenCases: { ...accepted, signature: "0".repeat(128) } }).failures).toEqual(invalid);
    expect(repeatJointCandidate(input, sampleRepeat().pin).failures).toEqual(invalid);
    const embedded = { ...input, coordinatorPublicKey: pin };
    expect(repeatJointCandidate(embedded).failures).toEqual(invalid);
    for (const doc of [signed(["c-open"], BUILD_B), signed(["c-open"], BUILD_A, UNKNOWN_DIGEST)]) {
      expect(repeat({ acceptedOpenCases: readOpenCaseAcceptance(toBytes(doc)) }).failures).toEqual(invalid);
    }
    const extra = readOpenCaseAcceptance(toBytes(signed(["c-open", "c-web"])));
    expect(repeat({ acceptedOpenCases: extra }).failures).toEqual(["accepted-case-not-open"]);
    const withKey = { ...accepted, coordinatorPublicKey: pin };
    expect(() => repeat({ acceptedOpenCases: withKey })).toThrow(SchemaError);
    expect(() => readOpenCaseAcceptance(toBytes({ ...signed(["c-open"]), coordinatorPublicKey: pin }))).toThrow(SchemaError);
  });

  it("refuses repeated case ids at admission and in the joint repeat", () => {
    const { repeat, signed } = sampleRepeat();
    const doc = signed(["c-open", "c-open"]);
    expectSchemaPath(() => readOpenCaseAcceptance(toBytes(doc)), "$.cases[1]");
    expect(repeat({ acceptedOpenCases: { ...doc, digest: sha256Hex(toBytes(doc)) } }).failures).toEqual(["open-case-duplicate"]);
  });

  it("uses dedicated reports for Agreement records only", () => {
    const dedicated = sampleRepeat({ includeAgreement: true });
    expect(dedicated.repeat()).toMatchObject({ failures: [], eligibleForCandidateJoin: true });
    const modeled = sampleRepeat({ includeAgreement: true, agreementGroup: "purchase" });
    expect(modeled.repeat().failures).toEqual(["model-replay-failed", "run-not-observed", "ready-case-not-passed"]);
  });

  const payment = { event: "payment", by: "buyer", happened: "yes", committed: "no" };
  function extraRun(catalog: Catalog, kind: "live" | "installed", result: "passed" | "failed") {
    return makeRun(catalog, {
      kind, case: kind === "live" ? "c-live" : "c-web", by: kind === "live" ? "live-test" : "case-list",
      ...(kind === "live" ? { on: {
        build: BUILD_A, host: "http-browser", standIns: [],
        packages: [{ name: "@kynesyslabs/dacs", sha256: PKG_SHA_A }],
        chain: { identity: TP1_APPROVED_CHAIN_IDENTITY, block: 1, blockHash: UNKNOWN_DIGEST },
      } } : {}),
      judged: { result, why: "course result" }, seen: result === "failed" ? [payment, payment] : [],
    });
  }

  it.each(["passed", "failed"] as const)("names every unlisted %s run on the candidate build and catalog", (result) => {
    for (const kind of ["live", "installed"] as const) {
      const { input, repeat } = sampleRepeat({ completeOnly: kind === "installed" });
      const run = extraRun(input.catalog, kind, result);
      expect(repeat({ runs: [...input.runs, run] })).toMatchObject({
        eligibleForCandidateJoin: false, complete: false, failures: ["unlisted-run"],
        runFailures: [{ digest: run.digest, reason: "unlisted-run" }],
      });
    }
  });

  it("requires observed runs on the candidate build and catalog", () => {
    const { input, repeat, adapter } = sampleRepeat({ completeOnly: true });
    const run = extraRun(input.catalog, "installed", "passed");
    for (const patch of [{ on: { ...run.on, build: BUILD_B } }, { catalog: UNKNOWN_DIGEST }]) {
      const other = makeRun(input.catalog, { ...stripDigest(run), ...patch });
      const digest = observedDigest(other);
      const observations = input.observations.map((o) => o === adapter ? { ...o, runDigests: [...o.runDigests, digest] } : o);
      expect(repeat({ observations, runs: [...input.runs, other] })).toMatchObject({
        eligibleForCandidateJoin: false, failures: ["missing-run"], runFailures: [{ digest, reason: "missing-run" }],
      });
    }
  });

  it("reports a live run listed only by an unclaimed host", () => {
    const { input, repeat } = sampleRepeat({ completeOnly: true });
    const run = extraRun(input.catalog, "live", "failed");
    const seller = readHostEvidence(toBytes({
      ...stripDigest(input.hosts[0]!), host: "seller", owners: ["sdk-observer", "installed-identity"],
      capabilities: ["seller-admission"], selectedCases: [], runDigests: [run.digest], comparisonDigests: [],
    }));
    expect(repeat({ hosts: [...input.hosts, seller], runs: [...input.runs, run] })).toMatchObject({
      failures: ["unlisted-run"], runFailures: [{ digest: run.digest, reason: "unlisted-run" }],
    });
  });

  it("limits unlisted runs to the candidate build and catalog", () => {
    const { input, repeat } = sampleRepeat({ completeOnly: true });
    const run = extraRun(input.catalog, "installed", "failed");
    const otherBuild = makeRun(input.catalog, { ...stripDigest(run), on: { ...run.on, build: BUILD_B } });
    const otherList = makeRun(input.catalog, { ...stripDigest(run), catalog: UNKNOWN_DIGEST });
    expect(repeat({ runs: [...input.runs, otherBuild, otherList] })).toMatchObject({
      eligibleForCandidateJoin: true, complete: true, failures: [], runFailures: [],
    });
  });

  it.each(["passed", "failed"] as const)("names a missing %s run listed by a host or an observation", (result) => {
    const { input, repeat, browser, adapter } = sampleRepeat({ completeOnly: true });
    const run = extraRun(input.catalog, "installed", result);
    const [web, stdio] = input.hosts;
    const hosts = [{ ...web!, runDigests: [...web!.runDigests, run.digest] }, stdio!];
    expect(repeat({ hosts })).toMatchObject({
      eligibleForCandidateJoin: false, complete: false, failures: ["missing-run"],
      runFailures: [{ digest: run.digest, reason: "missing-run" }],
    });
    const digest = observedDigest(run);
    for (const source of [adapter, browser]) {
      const observations = input.observations.map((o) => o === source ? { ...o, runDigests: [...o.runDigests, digest] } : o);
      expect(repeat({ observations })).toMatchObject({
        eligibleForCandidateJoin: false, complete: false, failures: ["missing-run"],
        runFailures: [{ digest, reason: "missing-run" }],
      });
    }
  });

  it("names all unlisted runs and prepared runs with a second payment together", () => {
    const { input, repeat } = sampleRepeat({ completeOnly: true });
    const live = extraRun(input.catalog, "live", "failed");
    const installed = extraRun(input.catalog, "installed", "failed");
    const prepared = makeRun(input.catalog, { case: "c-prep", kind: "fixture", by: "case-list", seen: [payment, payment] });
    expect(repeat({ runs: [...input.runs, live, installed, prepared] })).toMatchObject({
      eligibleForCandidateJoin: false, complete: false, failures: ["unlisted-run", "second-payment"],
      runFailures: [
        { digest: live.digest, reason: "unlisted-run" },
        { digest: installed.digest, reason: "unlisted-run" },
        { digest: prepared.digest, reason: "second-payment" },
      ],
    });
  });

  it("bars unlisted comparisons from host owners and nonmatching prepared comparisons from any owner", () => {
    const { input, repeat } = sampleRepeat();
    const owner = makeCmp(input.catalog, input.runs[0]!, "http-browser", { scenariosDigest: input.candidate.scenariosDigest, reason: "another" });
    const unlisted = repeat({ comparisons: [...input.comparisons, owner] });
    expect(unlisted.join.hostReports[0]!.reasons).toEqual(["unlisted-comparison"]);
    expect(unlisted.eligibleForCandidateJoin).toBe(false);
    const fixture = makeCmp(input.catalog, input.runs[2]!, "seller", { scenariosDigest: input.candidate.scenariosDigest, status: "incomplete" });
    expect(repeat({ comparisons: [...input.comparisons, fixture] })).toMatchObject({
      eligibleForCandidateJoin: false, failures: ["unlisted-comparison"],
    });
  });

  it("bars failed evidence outside the claimed hosts while live coverage is pending", () => {
    const { input, repeat } = sampleRepeat();
    const failed = makeRun(input.catalog, {
      case: "outside", kind: "fixture", by: "case-list", judged: { result: "failed", why: "diverged" },
    });
    expect(repeat({ runs: [...input.runs, failed] }).eligibleForCandidateJoin).toBe(false);
    const repeated = makeRun(input.catalog, { case: "c-prep", kind: "fixture", by: "case-list", seen: [payment, payment] });
    expect(repeat({ runs: [...input.runs, repeated] })).toMatchObject({
      eligibleForCandidateJoin: false, complete: false, failures: ["second-payment"],
      runFailures: [{ digest: repeated.digest, reason: "second-payment" }],
    });
  });

  it("reports a second payment identified by a listed comparison", () => {
    const { input, repeat } = sampleRepeat();
    const [first, second] = input.comparisons;
    const comparison = readComparisonVerdict(toBytes({ ...stripDigest(first!), secondPaymentDetected: true }));
    const [web, stdio] = input.hosts;
    const report = repeat({
      comparisons: [comparison, second!],
      hosts: [{ ...web!, comparisonDigests: [comparison.digest] }, stdio!],
    });
    expect(report.join.hostReports[0]).toMatchObject({ status: "failed", reasons: ["second-payment"] });
    expect(report.eligibleForCandidateJoin).toBe(false);
  });

  it("joins observed seller runs after judgment and reports a second payment", () => {
    const catalog = readCatalog(acceptanceFile("catalog.json"));
    const { input, repeat } = sampleRepeat({ completeOnly: true });
    const { packages } = input.candidate;
    const candidate = readCandidate(toBytes({
      format: input.candidate.format, build: BUILD_A, packages, claimedHosts: ["seller"],
      catalogDigest: catalog.digest, scenariosDigest: sha256Hex(courses),
    }));
    const owners = ["sdk-observer", "installed-identity"];
    const needs = catalog.cases.filter((c) => c.state === "ready").flatMap((c) =>
      c.needs.filter((n) => n.kind === "installed" && owners.includes(n.by)).map((n) => ({ id: c.id, by: n.by })));
    const appDir = mkdtempSync(resolve(tmpdir(), "purchase-observation-"));
    const folder = resolve(appDir, "node_modules", packages[0]!.name);
    const file = resolve(folder, "index.mjs");
    const nonces = [sha256Hex("synthetic challenge")];
    const causes: Record<string, string> = {
      "a check was unclear": "check-unclear", "the version match ended": "version-mismatch",
      "an answer was refused": "answer-refused", "the time is over": "deadline-expired",
    };
    function observe({ id, by }: { id: string; by: string }, twice = false) {
      const observer = createAcceptanceObserver({
        catalog: catalog.digest, caseId: id, kind: "installed", by, appDir, nonces,
        on: { build: BUILD_A, host: "seller", packages, standIns: [] },
      });
      const processes = ["buyer", "seller"].map((party) => observer.startProcess(party, { watchedEvents: EVENTS, loaded: [file] }));
      for (const job of expected.cases.find((c) => c.case === id)!.jobs) {
        const steps = spread(expected.parts, job.courses[0]!);
        const from = job.before && play(spread(expected.parts, job.before)).state;
        const { seen } = play(steps, from);
        const base = { job: job.job, happened: "yes" };
        const left = new Map<string, number>();
        for (const { event, by: side, ref } of seen) {
          if (event.startsWith("committed ")) continue;
          const item = { ...base, event, by: side };
          if (event === "vet record") {
            observer.recordEvent({ ...item, ref: sha256Hex([job.job, side, ref].join(":")) });
          } else if (event === "payment" || event === "write") {
            const key = side + event;
            const count = left.get(key) ?? tally(seen, event === "write" ? "committed write" : "committed payment", side);
            left.set(key, count - 1);
            observer.recordEvent(count > 0 ? { ...item, committed: "yes", comparedWith: UNKNOWN_DIGEST } : { ...item, committed: "no" });
            if (twice && event === "payment") observer.recordEvent({ ...item, committed: "no" });
          } else observer.recordEvent(item);
        }
        if (steps.some((s) => s === "1 starts again" || s === "2 starts again")) observer.recordEvent({ ...base, event: "restart", by: "buyer" });
        if (steps.includes("the seller starts again")) observer.recordEvent({ ...base, event: "restart", by: "seller" });
        observer.recordAnswer({ job: job.job, by: "buyer", status: job.end, cause: job.why && causes[job.why] });
        if (id === "one-payment-claimed-for-two-purchases") {
          observer.recordAnswer(job.end === "bought"
            ? { job: job.job, by: "seller", status: "delivered" }
            : { job: job.job, by: "seller", status: "rejected", cause: "payment_belongs_to_another_order" });
        }
      }
      for (const process of processes) observer.endProcess(process);
      const raw = observer.buildRun();
      const judged = judgeRun(catalog, courses, readRun(toBytes(raw)), "seller");
      const run = readRun(judged.runBytes);
      const comparison = readComparisonVerdict(judged.comparisonBytes);
      if (!twice) expect(comparison.status, id + ": " + comparison.reason).toBe("matched");
      return { raw, run, comparison };
    }
    function check(rows: ReturnType<typeof observe>[]) {
      const observation = readObservationBundle(toBytes(buildObservation({
        catalog: catalog.digest, build: BUILD_A, host: "seller", mode: "installed-consumer", packages, nonces,
        runs: rows.map((r) => r.raw),
        artifacts: {
          logsAndErrors: [{ surface: "log", text: "done" }], requests: [{ surface: "request", url: "/" }],
          publicRecords: [{ surface: "record", text: "{}", challengeOpen: true }],
          evidenceAndStatus: [{ surface: "result", kind: "evidence", text: "{}" }],
        },
      })));
      const runs = rows.map((r) => r.run);
      const comparisons = rows.map((r) => r.comparison);
      const host = readHostEvidence(toBytes({
        ...stripDigest(input.hosts[1]!), host: "seller", capabilities: ["seller-admission"], owners,
        selectedCases: [...new Set(runs.map((r) => r.case))], runDigests: runs.map((r) => r.digest),
        comparisonDigests: comparisons.map((c) => c.digest),
      }));
      return repeat({ catalog, candidate, scenarios: courses, runs, comparisons, hosts: [host], observations: [observation] });
    }
    try {
      mkdirSync(folder, { recursive: true });
      writeFileSync(file, "export {};");
      const rows = needs.map((need) => observe(need));
      const clean = check(rows);
      expect(clean.join.hostReports[0]).toMatchObject({ status: "passed", reasons: [] });
      expect(clean.failures).toEqual(["observation-mode-missing", "ready-case-not-passed", "open-cases-unaccepted"]);
      const first = needs.findIndex((n) => n.id === "first-purchase-one-node");
      rows[first] = observe(needs[first]!, true);
      expect(rows[first]!.comparison.secondPaymentDetected).toBe(true);
      const failed = check(rows);
      expect(failed.join.hostReports[0]!.status).toBe("failed");
      expect(failed.join.hostReports[0]!.reasons).toContain("second-payment");
      expect(failed.eligibleForCandidateJoin).toBe(false);
    } finally {
      rmSync(appDir, { recursive: true, force: true });
    }
  });
});
