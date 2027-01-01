import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SIGNING_PAIRS } from "../../src/ingress/v1/signing/signing-bytes.js";
// @ts-expect-error stand-in.mjs is a plain Node ESM test helper without a separate declaration file
import * as rawStandIn from "./cases/v2/stand-in.mjs";
import {
  ALL_PRODUCERS,
  MAX_RESULT_FILE_BYTES,
  NO_CANONICAL_OUTPUT_CASES,
  NO_CAUSE_CASES,
  PHASE1_OFF_CASES,
  PHASE1_OFF_CLAIM_CASES,
  PHASE1_OFF_SIGNING_CASES,
  PINNED_CONTRACT_SHA256,
  PINNED_COUNTS,
  PINNED_COVERAGE_SHA256,
  PINNED_DIRECTORY_COMMIT,
  PINNED_MANIFEST_SHA256,
  PINNED_NON_INGRESS_RULES,
  PRODUCER_SPEC,
  RESULT_FILE_VERSION,
  RESULT_RUN_ENV,
  RESULTS_DIR_ENV,
  RULE_COVERAGE_TABLE,
  SDK_PRODUCERS,
  UNSUPPORTED_CAUSE,
  buildCoverageMap,
  checkResultRows,
  compareConsumerResults,
  compareFixtureResults,
  coverageDigest,
  exampleHash,
  packageCase,
  readResultFile,
  resultFilePath,
  resultRun,
  resultsDir,
  verifyAuthority,
  writeResultFile,
  type ComparisonProblem,
  type OracleExample,
  type ProducerId,
  type ResultFile,
  type ResultRow,
} from "./result-rows.mjs";

const { examples: readRuleExamples, manifest: readManifest, rules: readRules } = rawStandIn as {
  examples(rule?: string): readonly OracleExample[];
  manifest(): { examplesSha256: string; contracts: Readonly<Record<string, string>> };
  rules(): Readonly<Record<string, unknown>>;
};

const COMPARE_LIMIT_MS = 5_000;
const HEX64 = /^[0-9a-f]{64}$/;
const HEX_EVEN = /^(?:[0-9a-f]{2})+$/;
const SECRET_MARKER = "secret-marker-f00dfeed";
const NON_INGRESS_SET = new Set(PINNED_NON_INGRESS_RULES);
const OFF_SET = new Set(PHASE1_OFF_CASES);

const allRuleNames = (): string[] => Object.keys(readRules());
const allSharedExamples = (): OracleExample[] => allRuleNames().flatMap((rule) => readRuleExamples(rule));

function stableJson(v: unknown): string {
  if (v === null || typeof v === "boolean" || typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number") return Number.isFinite(v) ? (Object.is(v, -0) ? "-0" : String(v)) : "null";
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  if (typeof v === "object") {
    const rec = v as Record<string, unknown>;
    return `{${Object.keys(rec).sort().map((k) => `${JSON.stringify(k)}:${stableJson(rec[k])}`).join(",")}}`;
  }
  return "null";
}

function deriveCanonicalSha256(ex: OracleExample): string | null {
  const w = ex.want;
  if (!w || typeof w !== "object" || Array.isArray(w)) return null;
  if (typeof w.canonicalSha256 === "string" && HEX64.test(w.canonicalSha256)) return w.canonicalSha256;
  if (typeof w.canonicalUtf8Hex === "string" && HEX_EVEN.test(w.canonicalUtf8Hex)) {
    return createHash("sha256").update(Buffer.from(w.canonicalUtf8Hex, "hex")).digest("hex");
  }
  if (typeof w.signedBytesHex === "string" && HEX_EVEN.test(w.signedBytesHex)) {
    return createHash("sha256").update(Buffer.from(w.signedBytesHex, "hex")).digest("hex");
  }
  if (typeof w.recordHash === "string" && HEX64.test(w.recordHash)) return w.recordHash;
  if (Object.keys(w).length > 0) {
    return createHash("sha256").update(stableJson(w), "utf8").digest("hex");
  }
  return null;
}

const NON_BYTE_OPPOSITE_ANSWERS: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  "account.spelling/canonical-valid": { valid: false },
  "account.spelling/length-63": { valid: true },
  "account.spelling/length-65": { valid: true },
  "account.spelling/missing-0x": { valid: true },
  "account.spelling/uppercase-hex": { valid: true },
  "amount.units/exact-precision": { units: "2" },
  "amount.write/canonicalize-valid": { canonical: "1.50" },
  "claim.canonical/same-identity-ignores-params": { sameIdentity: false },
  "claim.demos-agent/demos-address-not-alias": { aliasesDemosAgentDid: true, schemeStatus: "unknown" },
  "claim.unknown/verbatim-text": { schemeStatus: "known" },
  "profile.act/paid-buyer-sign-request": { allowed: false },
  "profile.act/paid-seller-claim-receipt": { allowed: false },
  "profile.act/read-back-seller-read-back": { allowed: false },
  "profile.job/expectation-without-admitted-at": { scope: "read-back" },
  "profile.job/job-saved-false-with-saved": { scope: "finish-paid" },
  "profile.job/job-saved-undefined-with-saved": { scope: "finish-paid" },
  "profile.job/new-unpaid-admit": { scope: "read-back" },
  "profile.job/not-known-read-back": { scope: "finish-paid" },
  "profile.job/paid-finish-paid": { scope: "read-back" },
  "profile.job/payment-other-job-proof": { scope: "finish-paid" },
  "profile.job/payment-other-job-started": { scope: "finish-paid" },
  "profile.job/payment-other-job-started-with-proof": { scope: "finish-paid" },
  "profile.job/proof-short-hash-63": { scope: "finish-paid" },
  "profile.job/proof-without-start": { scope: "finish-paid" },
  "profile.job/seller-new-unpaid-admit": { scope: "read-back" },
  "profile.peer/noncanonical-outer-exact-modules": { scope: "read-back" },
  "sign.value/canonical-base64url": { byteLength: 63, charLength: 85 },
  "sign.value/ecdsa-secp256k1-value-96": { byteLength: 73, charLength: 98 },
  "sign.value/sr1-aggregate-long-value": { byteLength: 191, charLength: 255 },
};

function buildValidRow(producer: ProducerId, ex: OracleExample): ResultRow {
  const exSha = exampleHash(ex);
  const local = packageCase(producer, ex.id);
  if (local) {
    const { outcome, cause, canonicalSha256 } = local;
    return { consumer: producer, caseId: ex.id, exampleSha256: exSha, outcome, cause, canonicalSha256, calls: [] };
  }
  if (OFF_SET.has(ex.id)) {
    return {
      consumer: producer,
      caseId: ex.id,
      exampleSha256: exSha,
      outcome: "unsupported",
      cause: UNSUPPORTED_CAUSE,
      canonicalSha256: null,
      calls: [],
    };
  }
  if (ex.expected === "refused") {
    return {
      consumer: producer,
      caseId: ex.id,
      exampleSha256: exSha,
      outcome: "refused",
      cause: (ex.cause ?? "invalid") as ResultRow["cause"],
      canonicalSha256: null,
      calls: [],
    };
  }
  return {
    consumer: producer,
    caseId: ex.id,
    exampleSha256: exSha,
    outcome: "accepted",
    cause: null,
    canonicalSha256: Object.prototype.hasOwnProperty.call(NO_CANONICAL_OUTPUT_CASES, ex.id)
      ? null
      : deriveCanonicalSha256(ex),
    calls: [],
  };
}

function buildPassingFiles(includeDirectory: boolean): ResultFile[] {
  const examples = allSharedExamples();
  const byId = new Map(examples.map((e) => [e.id, e]));
  const map = buildCoverageMap(examples);
  const byProducer = new Map<ProducerId, string[]>(ALL_PRODUCERS.map((p) => [p, []]));
  for (const [id, producers] of Object.entries(map)) {
    for (const p of producers) byProducer.get(p)!.push(id);
  }
  const producers = includeDirectory ? ALL_PRODUCERS : SDK_PRODUCERS;
  return producers.map((producer) => {
    const spec = PRODUCER_SPEC[producer];
    const ids = [...(byProducer.get(producer) ?? [])].sort();
    const artifacts: Record<string, string> = spec.source === "external-repo"
      ? { directoryCommit: PINNED_DIRECTORY_COMMIT }
      : { [`fixture:${producer}`]: createHash("sha256").update(producer, "utf8").digest("hex") };
    return {
      formatVersion: RESULT_FILE_VERSION,
      producer,
      group: spec.group,
      source: spec.source,
      manifestSha256: PINNED_MANIFEST_SHA256,
      contractSha256: spec.source === "external-repo" ? null : PINNED_CONTRACT_SHA256,
      artifacts,
      rows: ids.map((id) => buildValidRow(producer, byId.get(id)!)),
    };
  });
}

function cloneFiles(files: readonly ResultFile[]): ResultFile[] {
  return structuredClone(files) as ResultFile[];
}

function findFile(files: ResultFile[], producer: ProducerId): ResultFile {
  const hit = files.find((f) => f.producer === producer);
  if (!hit) throw new Error(`missing fixture file for ${producer}`);
  return hit;
}

function mutateRow(files: ResultFile[], producer: ProducerId, caseId: string, patch: Partial<ResultRow>): void {
  const rows = findFile(files, producer).rows as ResultRow[];
  const idx = rows.findIndex((r) => r.caseId === caseId);
  if (idx < 0) throw new Error(`missing fixture row ${producer}:${caseId}`);
  rows[idx] = { ...rows[idx]!, ...patch };
}

function mutateAllRunners(files: ResultFile[], caseId: string, patch: Partial<ResultRow>): ProducerId[] {
  const touched: ProducerId[] = [];
  for (const file of files) {
    const rows = file.rows as ResultRow[];
    const idx = rows.findIndex((r) => r.caseId === caseId);
    if (idx >= 0) {
      rows[idx] = { ...rows[idx]!, ...patch };
      touched.push(file.producer);
    }
  }
  if (touched.length < 2) throw new Error(`expected multiple runners for ${caseId}`);
  return touched;
}

function independentCoverageDigest(examples: readonly OracleExample[]): string {
  const map = buildCoverageMap(examples);
  const sortCodeUnits = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const payload = {
    nonIngressRules: [...new Set(PINNED_NON_INGRESS_RULES)].sort(sortCodeUnits),
    phase1OffCases: [...new Set(PHASE1_OFF_CASES)].sort(sortCodeUnits),
    noCanonicalOutputCases: Object.keys(NO_CANONICAL_OUTPUT_CASES)
      .sort(sortCodeUnits)
      .map((k) => [k, NO_CANONICAL_OUTPUT_CASES[k]]),
    noCauseCases: Object.keys(NO_CAUSE_CASES)
      .sort(sortCodeUnits)
      .map((k) => [k, NO_CAUSE_CASES[k]]),
    cases: Object.keys(map)
      .sort(sortCodeUnits)
      .map((id) => [id, [...new Set(map[id]!)].sort(sortCodeUnits)]),
  };
  return createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex");
}

function hasProblem(problems: readonly ComparisonProblem[], code: ComparisonProblem["code"], producer?: string | null, caseId?: string | null): boolean {
  return problems.some((p) => (
    p.code === code &&
    (producer === undefined || p.producer === producer) &&
    (caseId === undefined || p.caseId === caseId)
  ));
}

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "dacs-xrun-"));
}

describe("cross-consumer result comparator", () => {
  it("agrees across all producers on the shared examples and counts off-set kinds separately", () => {
    const examples = allSharedExamples();
    expect(independentCoverageDigest(examples)).toBe(PINNED_COVERAGE_SHA256);
    expect(coverageDigest(buildCoverageMap(examples))).toBe(PINNED_COVERAGE_SHA256);

    const fixtureFiles = buildPassingFiles(false);
    const startFixture = performance.now();
    const fixtureReport = compareFixtureResults(fixtureFiles);
    const fixtureElapsed = performance.now() - startFixture;

    expect(fixtureElapsed).toBeLessThan(COMPARE_LIMIT_MS);
    expect(fixtureReport.ok).toBe(true);
    expect(fixtureReport.problems).toEqual([]);
    expect(fixtureReport.counts.totalExamples).toBe(PINNED_COUNTS.examples);
    expect(fixtureReport.counts.ingressExamples).toBe(PINNED_COUNTS.ingressExamples);
    expect(fixtureReport.counts.nonIngressExamples).toBe(PINNED_COUNTS.nonIngressExamples);
    expect(fixtureReport.counts.unrun).toBe(0);
    expect(fixtureReport.counts.mismatched).toBe(0);
    expect(fixtureReport.counts.unsupported).toBe(PHASE1_OFF_CASES.length);
    expect(PHASE1_OFF_SIGNING_CASES).toHaveLength(21);
    expect(PHASE1_OFF_CLAIM_CASES).toHaveLength(4);
    expect(PHASE1_OFF_CASES).toHaveLength(25);

    const fullFiles = buildPassingFiles(true);
    const fullReport = compareConsumerResults(fullFiles);
    expect(fullReport.ok).toBe(true);
    expect(fullReport.problems).toEqual([]);
    expect(fullReport.producers.directory?.source).toBe("external-repo");
    expect(fullReport.producers.directory?.artifacts.directoryCommit).toBe(PINNED_DIRECTORY_COMMIT);
    for (const file of fullFiles) {
      expect(fullReport.producers[file.producer]?.artifacts).toEqual(file.artifacts);
    }
    expect(fullReport.counts.unsupported).toBe(25);

    const sharedPkgFiles = cloneFiles(fullFiles);
    const sharedDigest = "1".repeat(64);
    (findFile(sharedPkgFiles, "sdk-wire") as { artifacts: Record<string, string> }).artifacts = { "@kynesyslabs/dacs": sharedDigest };
    (findFile(sharedPkgFiles, "sdk-client") as { artifacts: Record<string, string> }).artifacts = { "@kynesyslabs/dacs": sharedDigest };
    const sharedPkgReport = compareConsumerResults(sharedPkgFiles);
    expect(sharedPkgReport.ok).toBe(true);
    expect(sharedPkgReport.producers["sdk-wire"]?.artifacts["@kynesyslabs/dacs"]).toBe(sharedDigest);
    expect(sharedPkgReport.producers["sdk-client"]?.artifacts["@kynesyslabs/dacs"]).toBe(sharedDigest);

    for (const id of ["sign.two-part/session-binding", "sign.two-part/auto-accept-instance"]) {
      const ex = examples.find((e) => e.id === id);
      expect(ex?.expected).toBe("accepted");
      const row = fullReport.table.find((r) => r.caseId === id);
      expect(row?.expectedOutcome).toBe("unsupported");
      expect(row?.outcome).toBe("unsupported");
    }

    const pairKeys = new Set(SIGNING_PAIRS.map((p) => `${p.recordType}|${p.domain}`));
    const offSigningSet = new Set(PHASE1_OFF_SIGNING_CASES);
    for (const ex of examples.filter((e) => e.rule === "sign.pair" || e.rule === "sign.two-part")) {
      const rt = ex.input.recordType;
      const dom = ex.input.domain;
      if (typeof rt === "string" && typeof dom === "string") {
        expect(pairKeys.has(`${rt}|${dom}`), ex.id).toBe(!offSigningSet.has(ex.id));
      }
    }
    expect(offSigningSet.has("sign.pair/verifyresult")).toBe(false);
    expect(offSigningSet.has("sign.pair/recipe")).toBe(false);
    expect(offSigningSet.has("sign.unknown-pair/table-row")).toBe(false);

    const map = buildCoverageMap(examples);
    const acceptedJsonObject = examples.find((e) => e.id === "bytes.raw/unknown-and-proto-kept");
    expect(acceptedJsonObject).toBeDefined();
    expect(map["bytes.raw/unknown-and-proto-kept"]).toContain("directory-client");
    expect(map["bytes.raw/duplicate-member-escaped"]).toContain("directory-hint");
    expect(Object.keys(NO_CANONICAL_OUTPUT_CASES)).toHaveLength(19);
    expect(Object.keys(NON_BYTE_OPPOSITE_ANSWERS)).toHaveLength(29);
  });

  it("counts each package without a reader separately and requires an answer for every active example", () => {
    const files = buildPassingFiles(true);
    const report = compareConsumerResults(files);
    expect(report.ok).toBe(true);
    expect(report.counts.notAsked).toBe(109);
    expect(report.producers["sdk-node"]?.notAsked).toBe(7);
    expect(report.producers["sdk-seller"]?.notAsked).toBe(64);
    expect(report.producers["sdk-client"]?.notAsked).toBe(38);
    const absent = report.table.flatMap(row => row.notAsked);
    expect(absent).toHaveLength(109);
    expect(absent.every(entry => entry.outcome === "not asked" && entry.reason.length > 0)).toBe(true);
    const id = "profile.job/new-unpaid-admit";
    expect(report.table.find(row => row.caseId === id)?.runners).toEqual(["sdk-wire"]);

    const listed = cloneFiles(files);
    const answer = findFile(files, "sdk-wire").rows.find(row => row.caseId === id)!;
    mutateRow(listed, "sdk-seller", id, { ...answer, consumer: "sdk-seller" });
    expect(hasProblem(compareConsumerResults(listed).problems, "CROSS-ORACLE-MISMATCH", "sdk-seller", id)).toBe(true);

    const missing = cloneFiles(files);
    mutateRow(missing, "sdk-wire", id, { outcome: "not asked", cause: null, canonicalSha256: null });
    const result = compareConsumerResults(missing);
    expect(hasProblem(result.problems, "CROSS-ORACLE-MISMATCH", "sdk-wire", id)).toBe(true);
    expect(hasProblem(result.problems, "CROSS-CASE-UNRUN", null, id)).toBe(true);
  });

  it("compares exact byte and amount limits, object depth digests and local profile causes", () => {
    const files = buildPassingFiles(true);
    const changed: ResultRow[] = [];
    for (const file of files) {
      for (const row of file.rows) {
        const local = packageCase(file.producer, row.caseId);
        if (!local || local.outcome === "not asked") continue;
        changed.push(row);
        if (row.canonicalSha256) {
          const first = row.canonicalSha256[0] === "a" ? "b" : "a";
          mutateRow(files, row.consumer, row.caseId, { canonicalSha256: first + row.canonicalSha256.slice(1) });
        } else {
          mutateRow(files, row.consumer, row.caseId, { cause: row.cause === "invalid" ? "conflict" : "invalid" });
        }
      }
    }
    expect(changed).toHaveLength(15);
    const report = compareConsumerResults(files);
    expect(report.ok).toBe(false);
    for (const { consumer, caseId } of changed) {
      expect(hasProblem(report.problems, "CROSS-ORACLE-MISMATCH", consumer, caseId), caseId).toBe(true);
    }
  });

  it("refuses the opposite answer or null for every accepted non-byte example that carries want", () => {
    const examples = allSharedExamples();
    const byId = new Map(examples.map((e) => [e.id, e]));
    const coverageMap = buildCoverageMap(examples);
    const base = buildPassingFiles(true);
    const expectedIds = Object.keys(NON_BYTE_OPPOSITE_ANSWERS).sort();

    for (const caseId of expectedIds) {
      const ex = byId.get(caseId);
      expect(ex, caseId).toBeDefined();
      expect(Object.prototype.hasOwnProperty.call(NO_CANONICAL_OUTPUT_CASES, caseId), caseId).toBe(false);
      const wrongAnswer = NON_BYTE_OPPOSITE_ANSWERS[caseId]!;
      const wrongHash = createHash("sha256").update(stableJson(wrongAnswer), "utf8").digest("hex");
      const rightHash = deriveCanonicalSha256(ex!);
      expect(rightHash, caseId).not.toBeNull();
      expect(wrongHash, caseId).not.toBe(rightHash);

      const runners = coverageMap[caseId]!.filter(p => packageCase(p, caseId)?.outcome !== "not asked");
      expect(runners.length, caseId).toBeGreaterThan(0);
      const mutatedOpposite = cloneFiles(base);
      mutateRow(mutatedOpposite, runners[0]!, caseId, { canonicalSha256: wrongHash });
      const oppReport = compareConsumerResults(mutatedOpposite);
      expect(oppReport.ok, `${caseId} opposite`).toBe(false);
      expect(hasProblem(oppReport.problems, "CROSS-ORACLE-MISMATCH", runners[0]!, caseId), `${caseId} opposite oracle`).toBe(true);
      if (runners.length > 1) {
        expect(hasProblem(oppReport.problems, "CROSS-CONSUMER-DISAGREEMENT", null, caseId), `${caseId} opposite disagree`).toBe(true);
      }

      const mutatedNull = cloneFiles(base);
      mutateAllRunners(mutatedNull, caseId, { canonicalSha256: null });
      const nullReport = compareConsumerResults(mutatedNull);
      expect(nullReport.ok, `${caseId} null`).toBe(false);
      for (const p of runners) {
        expect(hasProblem(nullReport.problems, "CROSS-ORACLE-MISMATCH", p, caseId), `${caseId} null ${p}`).toBe(true);
      }
    }
  });

  it("refuses every wrong-file case including shared wrong answers and unknown text without echoing it", () => {
    const examples = allSharedExamples();
    const coverageMap = buildCoverageMap(examples);
    const base = buildPassingFiles(true);
    const byId = new Map(examples.map((e) => [e.id, e]));
    const cases: readonly {
      readonly name: string;
      readonly run: (files: ResultFile[]) => unknown[];
      readonly check: (problems: readonly ComparisonProblem[], report: ReturnType<typeof compareConsumerResults>) => void;
    }[] = [
      {
        name: "single consumer outcome flip",
        run: (files) => {
          mutateRow(files, "browser", "bytes.raw/duplicate-member-escaped", { outcome: "accepted", cause: null, canonicalSha256: null });
          return files;
        },
        check: (problems) => {
          expect(hasProblem(problems, "CROSS-ORACLE-MISMATCH", "browser", "bytes.raw/duplicate-member-escaped")).toBe(true);
          expect(hasProblem(problems, "CROSS-CONSUMER-DISAGREEMENT", null, "bytes.raw/duplicate-member-escaped")).toBe(true);
        },
      },
      {
        name: "all consumers wrong on outcome alike",
        run: (files) => {
          mutateAllRunners(files, "bytes.raw/duplicate-member-escaped", { outcome: "accepted", cause: null, canonicalSha256: null });
          return files;
        },
        check: (problems, report) => {
          const runners = coverageMap["bytes.raw/duplicate-member-escaped"]!;
          for (const p of runners) expect(hasProblem(problems, "CROSS-ORACLE-MISMATCH", p, "bytes.raw/duplicate-member-escaped")).toBe(true);
          expect(hasProblem(problems, "CROSS-CONSUMER-DISAGREEMENT", null, "bytes.raw/duplicate-member-escaped")).toBe(false);
          expect(report.table.find((r) => r.caseId === "bytes.raw/duplicate-member-escaped")?.outcome).toBe("mismatch");
        },
      },
      {
        name: "all consumers wrong on refusal cause alike",
        run: (files) => {
          mutateAllRunners(files, "bytes.raw/duplicate-member-escaped", { cause: "conflict" });
          return files;
        },
        check: (problems) => {
          const runners = coverageMap["bytes.raw/duplicate-member-escaped"]!;
          for (const p of runners) expect(hasProblem(problems, "CROSS-ORACLE-MISMATCH", p, "bytes.raw/duplicate-member-escaped")).toBe(true);
          expect(hasProblem(problems, "CROSS-CONSUMER-DISAGREEMENT", null, "bytes.raw/duplicate-member-escaped")).toBe(false);
        },
      },
      {
        name: "all consumers wrong on canonical digest alike",
        run: (files) => {
          mutateAllRunners(files, "bytes.raw/unknown-and-proto-kept", { canonicalSha256: "f".repeat(64) });
          return files;
        },
        check: (problems) => {
          const runners = coverageMap["bytes.raw/unknown-and-proto-kept"]!;
          for (const p of runners) expect(hasProblem(problems, "CROSS-ORACLE-MISMATCH", p, "bytes.raw/unknown-and-proto-kept")).toBe(true);
          expect(hasProblem(problems, "CROSS-CONSUMER-DISAGREEMENT", null, "bytes.raw/unknown-and-proto-kept")).toBe(false);
        },
      },
      {
        name: "all consumers report unsupported outside off-set alike",
        run: (files) => {
          mutateAllRunners(files, "bytes.raw/unknown-and-proto-kept", { outcome: "unsupported", cause: UNSUPPORTED_CAUSE, canonicalSha256: null });
          return files;
        },
        check: (problems) => {
          const runners = coverageMap["bytes.raw/unknown-and-proto-kept"]!;
          for (const p of runners) expect(hasProblem(problems, "CROSS-ORACLE-MISMATCH", p, "bytes.raw/unknown-and-proto-kept")).toBe(true);
          expect(hasProblem(problems, "CROSS-CONSUMER-DISAGREEMENT", null, "bytes.raw/unknown-and-proto-kept")).toBe(false);
        },
      },
      {
        name: "single consumer wrong canonical digest",
        run: (files) => {
          mutateRow(files, "directory-client", "bytes.raw/unknown-and-proto-kept", { canonicalSha256: "0".repeat(64) });
          return files;
        },
        check: (problems) => {
          expect(hasProblem(problems, "CROSS-ORACLE-MISMATCH", "directory-client", "bytes.raw/unknown-and-proto-kept")).toBe(true);
          expect(hasProblem(problems, "CROSS-CONSUMER-DISAGREEMENT", null, "bytes.raw/unknown-and-proto-kept")).toBe(true);
        },
      },
      {
        name: "forbidden call on refused row",
        run: (files) => {
          mutateRow(files, "sdk-wire", "bytes.raw/duplicate-member-escaped", { calls: ["sign"] });
          return files;
        },
        check: (problems) => expect(hasProblem(problems, "CROSS-FORBIDDEN-CALL", "sdk-wire", "bytes.raw/duplicate-member-escaped")).toBe(true),
      },
      {
        name: "forbidden call on unsupported row",
        run: (files) => {
          mutateRow(files, "sdk-wire", "sign.pair/channelmsg", { calls: ["fetch"] });
          return files;
        },
        check: (problems) => expect(hasProblem(problems, "CROSS-FORBIDDEN-CALL", "sdk-wire", "sign.pair/channelmsg")).toBe(true),
      },
      {
        name: "off-set signing pair reported as refused",
        run: (files) => {
          mutateRow(files, "sdk-client", "sign.pair/channelmsg", { outcome: "refused", cause: "invalid", canonicalSha256: null });
          return files;
        },
        check: (problems) => expect(hasProblem(problems, "CROSS-ORACLE-MISMATCH", "sdk-client", "sign.pair/channelmsg")).toBe(true),
      },
      {
        name: "off-set two-part session binding reported as accepted",
        run: (files) => {
          mutateRow(files, "sdk-wire", "sign.two-part/session-binding", { outcome: "accepted", cause: null, canonicalSha256: null });
          return files;
        },
        check: (problems) => expect(hasProblem(problems, "CROSS-ORACLE-MISMATCH", "sdk-wire", "sign.two-part/session-binding")).toBe(true),
      },
      {
        name: "off-set two-part auto-accept instance reported as accepted",
        run: (files) => {
          mutateRow(files, "sdk-seller", "sign.two-part/auto-accept-instance", { outcome: "accepted", cause: null, canonicalSha256: null });
          return files;
        },
        check: (problems) => expect(hasProblem(problems, "CROSS-ORACLE-MISMATCH", "sdk-seller", "sign.two-part/auto-accept-instance")).toBe(true),
      },
      {
        name: "missing row from one producer",
        run: (files) => {
          const rows = findFile(files, "sdk-node").rows as ResultRow[];
          const idx = rows.findIndex((r) => r.caseId === "bytes.raw/duplicate-member-escaped");
          rows.splice(idx, 1);
          return files;
        },
        check: (problems) => expect(hasProblem(problems, "CROSS-ROW-MISSING", "sdk-node", "bytes.raw/duplicate-member-escaped")).toBe(true),
      },
      {
        name: "unrun ingress example dropped from sole runner",
        run: (files) => {
          const rows = findFile(files, "browser").rows as ResultRow[];
          const idx = rows.findIndex((r) => r.caseId === "prompt.approval/valid");
          rows.splice(idx, 1);
          return files;
        },
        check: (problems, report) => {
          expect(hasProblem(problems, "CROSS-ROW-MISSING", "browser", "prompt.approval/valid")).toBe(true);
          expect(hasProblem(problems, "CROSS-CASE-UNRUN", null, "prompt.approval/valid")).toBe(true);
          expect(report.counts.unrun).toBe(1);
        },
      },
      {
        name: "duplicate row in one producer",
        run: (files) => {
          const rows = findFile(files, "sdk-wire").rows as ResultRow[];
          rows.push({ ...rows[0]! });
          return files;
        },
        check: (problems) => expect(hasProblem(problems, "CROSS-ROW-DUPLICATE", "sdk-wire")).toBe(true),
      },
      {
        name: "extra valid row outside producer coverage",
        run: (files) => {
          const rows = findFile(files, "cli-core").rows as ResultRow[];
          rows.push(buildValidRow("cli-core", byId.get("prompt.approval/valid")!));
          return files;
        },
        check: (problems) => expect(hasProblem(problems, "CROSS-ROW-EXTRA", "cli-core", "prompt.approval/valid")).toBe(true),
      },
      {
        name: "unknown caseId carrying secret marker",
        run: (files) => {
          const rows = findFile(files, "sdk-wire").rows as ResultRow[];
          rows.push({
            consumer: "sdk-wire",
            caseId: SECRET_MARKER,
            exampleSha256: "a".repeat(64),
            outcome: "refused",
            cause: "invalid",
            canonicalSha256: null,
            calls: [],
          });
          return files;
        },
        check: (problems) => {
          expect(hasProblem(problems, "CROSS-ROW-UNKNOWN-CASE", "sdk-wire", null)).toBe(true);
          expect(JSON.stringify(problems)).not.toContain(SECRET_MARKER);
        },
      },
      {
        name: "directory nickname instead of shared id",
        run: (files) => {
          const rows = findFile(files, "directory").rows as ResultRow[];
          const idx = rows.findIndex((r) => r.caseId === "directory.row/authority-member-rejected");
          rows[idx] = { ...rows[idx]!, caseId: "peer-names-trust-source" };
          return files;
        },
        check: (problems) => {
          expect(hasProblem(problems, "CROSS-ROW-UNKNOWN-CASE", "directory", null)).toBe(true);
          expect(hasProblem(problems, "CROSS-ROW-MISSING", "directory", "directory.row/authority-member-rejected")).toBe(true);
          expect(JSON.stringify(problems)).not.toContain("peer-names-trust-source");
        },
      },
      {
        name: "legacy directory envelope",
        run: (files) => {
          const out = files.filter((f) => f.producer !== "directory") as unknown[];
          out.push({ directoryCommit: PINNED_DIRECTORY_COMMIT, manifestSha256: PINNED_MANIFEST_SHA256, rows: [] });
          return out;
        },
        check: (problems) => {
          expect(hasProblem(problems, "CROSS-FILE-INVALID", null, null)).toBe(true);
          expect(hasProblem(problems, "CROSS-PRODUCER-MISSING", "directory", null)).toBe(true);
        },
      },
      {
        name: "legacy ok boolean row",
        run: (files) => {
          const rows = findFile(files, "directory").rows as unknown[];
          rows[0] = { consumer: "directory", caseId: "directory.row/active-valid", ok: false };
          return files;
        },
        check: (problems) => expect(hasProblem(problems, "CROSS-ROW-INVALID", "directory", null)).toBe(true),
      },
      {
        name: "missing browser producer",
        run: (files) => files.filter((f) => f.producer !== "browser"),
        check: (problems) => expect(hasProblem(problems, "CROSS-PRODUCER-MISSING", "browser", null)).toBe(true),
      },
      {
        name: "missing external directory producer",
        run: (files) => files.filter((f) => f.producer !== "directory"),
        check: (problems) => expect(hasProblem(problems, "CROSS-PRODUCER-MISSING", "directory", null)).toBe(true),
      },
      {
        name: "duplicate browser producer file",
        run: (files) => [...files, structuredClone(findFile(files, "browser"))],
        check: (problems) => expect(hasProblem(problems, "CROSS-PRODUCER-DUPLICATE", "browser", null)).toBe(true),
      },
      {
        name: "unknown producer carrying secret marker",
        run: (files) => [
          ...files,
          {
            ...structuredClone(findFile(files, "sdk-wire")),
            producer: SECRET_MARKER as unknown as ProducerId,
          },
        ],
        check: (problems) => {
          expect(hasProblem(problems, "CROSS-PRODUCER-UNKNOWN", null, null)).toBe(true);
          expect(JSON.stringify(problems)).not.toContain(SECRET_MARKER);
        },
      },
      {
        name: "producer group mismatch on browser",
        run: (files) => {
          const f = findFile(files, "browser") as { group: string };
          f.group = "sdk";
          return files;
        },
        check: (problems) => expect(hasProblem(problems, "CROSS-PRODUCER-UNKNOWN", "browser", null)).toBe(true),
      },
      {
        name: "swapped execution source on browser",
        run: (files) => {
          const f = findFile(files, "browser") as { source: string };
          f.source = "installed-package";
          return files;
        },
        check: (problems) => expect(hasProblem(problems, "CROSS-SOURCE-WRONG", "browser", null)).toBe(true),
      },
      {
        name: "stale manifestSha256 on file",
        run: (files) => {
          const f = findFile(files, "sdk-seller") as { manifestSha256: string };
          f.manifestSha256 = "b".repeat(64);
          return files;
        },
        check: (problems) => expect(hasProblem(problems, "CROSS-MANIFEST-MISMATCH", "sdk-seller", null)).toBe(true),
      },
      {
        name: "stale contractSha256 on sdk file",
        run: (files) => {
          const f = findFile(files, "sdk-client") as { contractSha256: string };
          f.contractSha256 = "c".repeat(64);
          return files;
        },
        check: (problems) => expect(hasProblem(problems, "CROSS-CONTRACT-MISMATCH", "sdk-client", null)).toBe(true),
      },
      {
        name: "stale non-null contractSha256 on directory file",
        run: (files) => {
          const f = findFile(files, "directory") as { contractSha256: string | null };
          f.contractSha256 = "d".repeat(64);
          return files;
        },
        check: (problems) => expect(hasProblem(problems, "CROSS-CONTRACT-MISMATCH", "directory", null)).toBe(true),
      },
      {
        name: "wrong directoryCommit in join mode",
        run: (files) => {
          const f = findFile(files, "directory") as { artifacts: Record<string, string> };
          f.artifacts.directoryCommit = "f".repeat(40);
          return files;
        },
        check: (problems) => expect(hasProblem(problems, "CROSS-DIRECTORY-COMMIT-MISMATCH", "directory", null)).toBe(true),
      },
      {
        name: "stale exampleSha256 on row",
        run: (files) => {
          mutateRow(files, "sdk-wire", "bytes.raw/unknown-and-proto-kept", { exampleSha256: "e".repeat(64) });
          return files;
        },
        check: (problems) => expect(hasProblem(problems, "CROSS-EXAMPLE-HASH-MISMATCH", "sdk-wire", "bytes.raw/unknown-and-proto-kept")).toBe(true),
      },
      {
        name: "two different builds of the same package name across producers",
        run: (files) => {
          (findFile(files, "sdk-client") as { artifacts: Record<string, string> }).artifacts = { "@kynesyslabs/dacs": "1".repeat(64) };
          (findFile(files, "sdk-wire") as { artifacts: Record<string, string> }).artifacts = { "@kynesyslabs/dacs": "2".repeat(64) };
          return files;
        },
        check: (problems, report) => {
          expect(hasProblem(problems, "CROSS-ARTIFACT-MISMATCH", "sdk-wire", null)).toBe(true);
          expect(report.producers["sdk-client"]?.artifacts["@kynesyslabs/dacs"]).toBe("1".repeat(64));
          expect(report.producers["sdk-wire"]?.artifacts["@kynesyslabs/dacs"]).toBe("2".repeat(64));
        },
      },
      {
        name: "two different builds under same secret package name do not echo it",
        run: (files) => {
          (findFile(files, "sdk-client") as { artifacts: Record<string, string> }).artifacts = { [SECRET_MARKER]: "1".repeat(64) };
          (findFile(files, "sdk-wire") as { artifacts: Record<string, string> }).artifacts = { [SECRET_MARKER]: "2".repeat(64) };
          return files;
        },
        check: (problems) => {
          expect(hasProblem(problems, "CROSS-ARTIFACT-MISMATCH", "sdk-wire", null)).toBe(true);
          expect(JSON.stringify(problems)).not.toContain(SECRET_MARKER);
        },
      },
      {
        name: "two different builds under one producer name",
        run: (files) => {
          const dup = structuredClone(findFile(files, "sdk-wire")) as { artifacts: Record<string, string> };
          dup.artifacts = { "@kynesyslabs/dacs": "3".repeat(64) };
          return [...files, dup];
        },
        check: (problems) => expect(hasProblem(problems, "CROSS-PRODUCER-DUPLICATE", "sdk-wire", null)).toBe(true),
      },
    ];

    expect(cases.length).toBeGreaterThanOrEqual(20);
    for (const tc of cases) {
      const mutated = tc.run(cloneFiles(base));
      const report = compareConsumerResults(mutated);
      expect(report.ok, tc.name).toBe(false);
      tc.check(report.problems, report);
    }
  });

  it("refuses authority tampering, incomplete oracles and caller overrides before comparing rows", () => {
    const rules = allRuleNames();
    const examples = allSharedExamples();
    const coverageMap = buildCoverageMap(examples);
    const validManifest = readManifest().examplesSha256;

    expect(() => (compareConsumerResults as (...a: unknown[]) => unknown)()).toThrow(TypeError);
    expect(() => (compareConsumerResults as (...a: unknown[]) => unknown)([], {})).toThrow("CROSS-AUTHORITY-OVERRIDE");
    expect(() => compareConsumerResults({ files: [], phase1UnsupportedCases: [] } as unknown as unknown[])).toThrow("CROSS-AUTHORITY-OVERRIDE");
    expect(() => (compareFixtureResults as (...a: unknown[]) => unknown)([], {})).toThrow("CROSS-AUTHORITY-OVERRIDE");

    const okAuth = verifyAuthority({ manifestSha256: validManifest, rules, examples, coverageMap });
    expect(okAuth.issues).toEqual([]);

    const onlySeller = { ...coverageMap, "profile.parties/same-buyer-seller": ["sdk-seller"] as const };
    const unread = verifyAuthority({ manifestSha256: validManifest, rules, examples, coverageMap: onlySeller });
    expect(unread.issues).toContainEqual({
      code: "CROSS-COVERAGE-MISMATCH", producer: null, caseId: null, detail: "no reader for profile.parties",
    });

    const badManifest = verifyAuthority({ manifestSha256: "a".repeat(64), rules, examples, coverageMap });
    expect(hasProblem(badManifest.issues, "CROSS-MANIFEST-MISMATCH")).toBe(true);

    const shortRules = rules.filter((r) => r !== "account.spelling");
    const badRules = verifyAuthority({ manifestSha256: validManifest, rules: shortRules, examples, coverageMap });
    expect(hasProblem(badRules.issues, "CROSS-MANIFEST-COUNT-MISMATCH")).toBe(true);

    const shortExamples = examples.slice(0, examples.length - 1);
    const badCount = verifyAuthority({ manifestSha256: validManifest, rules, examples: shortExamples, coverageMap });
    expect(hasProblem(badCount.issues, "CROSS-MANIFEST-COUNT-MISMATCH")).toBe(true);

    const missingCoverage = { ...coverageMap } as Record<string, readonly ProducerId[]>;
    delete missingCoverage["bytes.raw/unknown-and-proto-kept"];
    const badMissingCov = verifyAuthority({ manifestSha256: validManifest, rules, examples, coverageMap: missingCoverage });
    expect(hasProblem(badMissingCov.issues, "CROSS-COVERAGE-MISMATCH", null, "bytes.raw/unknown-and-proto-kept")).toBe(true);

    const tamperedCoverage = { ...coverageMap, "prompt.approval/valid": ["sdk-wire"] as const };
    expect(coverageDigest(tamperedCoverage)).not.toBe(PINNED_COVERAGE_SHA256);
    const badPin = verifyAuthority({ manifestSha256: validManifest, rules, examples, coverageMap: tamperedCoverage });
    expect(hasProblem(badPin.issues, "CROSS-COVERAGE-PIN-MISMATCH")).toBe(true);

    const strippedCause = examples.map((ex) => (
      ex.id === "bytes.raw/duplicate-member-escaped" ? { ...ex, cause: undefined } : ex
    ));
    const badCause = verifyAuthority({ manifestSha256: validManifest, rules, examples: strippedCause, coverageMap });
    expect(hasProblem(badCause.issues, "CROSS-ORACLE-INCOMPLETE", null, "bytes.raw/duplicate-member-escaped")).toBe(true);

    const strippedWant = examples.map((ex) => (
      ex.id === "bytes.raw/unknown-and-proto-kept" ? { ...ex, want: undefined } : ex
    ));
    const badWant = verifyAuthority({ manifestSha256: validManifest, rules, examples: strippedWant, coverageMap });
    expect(hasProblem(badWant.issues, "CROSS-ORACLE-INCOMPLETE", null, "bytes.raw/unknown-and-proto-kept")).toBe(true);

    expect(Object.keys(RULE_COVERAGE_TABLE)).toHaveLength(PINNED_COUNTS.ingressRules);
    expect(PINNED_NON_INGRESS_RULES).toHaveLength(PINNED_COUNTS.nonIngressRules);
    expect(NON_INGRESS_SET.has("account.spelling")).toBe(false);
  });

  it("writes result files silently when unset, atomically when set, and enforces size and utf8 bounds", () => {
    const dir = makeTempDir();
    try {
      const sample = findFile(buildPassingFiles(false), "cli-core");
      expect(resultsDir({})).toBeNull();
      expect(resultRun("cli-core", {})).toBeNull();
      expect(writeResultFile(sample, { env: {} })).toBeNull();
      expect(readdirSync(dir)).toEqual([]);

      expect(() => checkResultRows("cli-core", [{ consumer: "cli-core", caseId: "x", ok: false }])).toThrow("CROSS-ROW-INVALID");
      expect(() => checkResultRows("cli-core", [sample.rows[0]!, sample.rows[0]!])).toThrow("CROSS-ROW-DUPLICATE");
      expect(() => writeResultFile({ directoryCommit: PINNED_DIRECTORY_COMMIT, manifestSha256: PINNED_MANIFEST_SHA256, rows: [] } as unknown as ResultFile, { env: {} })).toThrow("CROSS-FILE-INVALID");
      expect(() => resultFilePath("", "cli-core")).toThrow("CROSS-FILE-INVALID");
      expect(() => resultFilePath(dir, SECRET_MARKER as unknown as ProducerId)).toThrow("CROSS-PRODUCER-UNKNOWN");

      const runEnv = {
        [RESULTS_DIR_ENV]: dir,
        [RESULT_RUN_ENV]: JSON.stringify({
          packageRoot: "file:///tmp/pkg/",
          contractSha256: PINNED_CONTRACT_SHA256,
          artifacts: { "@kynesyslabs/dacs": "a".repeat(64) },
        }),
      };
      const info = resultRun("cli-core", runEnv);
      expect(info?.packageRoot).toBe("file:///tmp/pkg/");
      expect(() => resultRun("cli-core", { [RESULTS_DIR_ENV]: dir, [RESULT_RUN_ENV]: "{" })).toThrow("CROSS-FILE-INVALID");

      const written = writeResultFile(sample, { dir });
      expect(written).toBe(resultFilePath(dir, "cli-core"));
      expect(readdirSync(dir)).toEqual(["cli-core.json"]);
      expect(readResultFile(written!)).toEqual(sample);

      const bigRow: ResultRow = {
        consumer: "cli-core",
        caseId: "x".repeat(MAX_RESULT_FILE_BYTES),
        exampleSha256: "a".repeat(64),
        outcome: "refused",
        cause: "invalid",
        canonicalSha256: null,
        calls: [],
      };
      expect(() => writeResultFile({ ...sample, rows: [bigRow] }, { dir })).toThrow("CROSS-FILE-TOO-LARGE");

      const bigPath = join(dir, "oversized.json");
      writeFileSync(bigPath, Buffer.alloc(MAX_RESULT_FILE_BYTES + 1, 0x20));
      expect(() => readResultFile(bigPath)).toThrow("CROSS-FILE-TOO-LARGE");

      const badUtf8Path = join(dir, "bad-utf8.json");
      writeFileSync(badUtf8Path, Buffer.from([0x22, 0xff, 0x22]));
      expect(() => readResultFile(badUtf8Path)).toThrow("CROSS-FILE-INVALID");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
