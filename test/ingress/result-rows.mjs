// Result-row writer, reader and comparator for the shared ingress examples. For tests only.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { examples as readRuleExamples, manifest as readManifest, rules as readRules } from "./cases/v1/stand-in.mjs";

export const RESULT_FILE_VERSION = 1;
export const RESULTS_DIR_ENV = "DACS_INGRESS_RESULTS_DIR";
export const RESULT_RUN_ENV = "DACS_INGRESS_RUN_INFO";
export const MAX_RESULT_FILE_BYTES = 1_048_576;
export const UNSUPPORTED_CAUSE = "unsupported-kind";

// Pinned values worked out from the shared example set via stand-in.mjs:
// - PINNED_COUNTS: count of rules() keys and examples(rule), partitioned into PINNED_NON_INGRESS_RULES (8) and RULE_COVERAGE_TABLE (26).
// - PINNED_MANIFEST_SHA256: exact manifest().examplesSha256 (SHA-256 of sorted-key JSON of the full example array).
// - PINNED_CONTRACT_SHA256: SHA-256 of sorted-key UTF-8 JSON of manifest().contracts (the frozen contract file digests).
// - PINNED_COVERAGE_SHA256: coverageDigest(buildCoverageMap(allExamples)) — SHA-256 of UTF-8 JSON of
//   { nonIngressRules, phase1OffCases, noCanonicalOutputCases, noCauseCases, cases } with sorted keys and unique sorted producer lists.
// - PINNED_DIRECTORY_COMMIT: stays all-zero until the external Directory build commit is pinned for the all-consumer join.
export const PINNED_COUNTS = Object.freeze({
  rules: 34,
  examples: 379,
  ingressRules: 26,
  ingressExamples: 277,
  nonIngressRules: 8,
  nonIngressExamples: 102,
});
export const PINNED_MANIFEST_SHA256 = "c80a276e3fc0ec933ef990b68cef9744199d782cb7256747ab1134bf75ff3e66";
export const PINNED_COVERAGE_SHA256 = "04ee11c7ca8922589ee0f0f3b48249e51b18968ebb623682fc616f5013566aa4";
export const PINNED_CONTRACT_SHA256 = "886c141eaae661eeedb5d6940ae92c7304e63be5683363e4ca22acc0e6bb4804";
export const PINNED_DIRECTORY_COMMIT = "0000000000000000000000000000000000000000";

const pkg = (group) => Object.freeze({ group, source: "installed-package" });
export const PRODUCER_SPEC = Object.freeze({
  "sdk-wire": pkg("sdk"),
  "sdk-node": pkg("sdk"),
  "sdk-seller": pkg("sdk"),
  "sdk-client": pkg("sdk"),
  browser: Object.freeze({ group: "browser", source: "source-checkout" }),
  "cli-core": pkg("cli"),
  "cli-seller": pkg("cli"),
  "directory-client": pkg("directory"),
  "directory-hint": pkg("directory"),
  directory: Object.freeze({ group: "directory", source: "external-repo" }),
});
export const ALL_PRODUCERS = Object.freeze(Object.keys(PRODUCER_SPEC));
export const SDK_PRODUCERS = Object.freeze(ALL_PRODUCERS.filter((p) => PRODUCER_SPEC[p].source !== "external-repo"));
export const CONTRACT_CAUSES = Object.freeze(["invalid", "conflict", "missing", "unavailable", "unsupported", "expired", "denied"]);
export const FORBIDDEN_CALLS = Object.freeze(["sign", "persist", "fetch", "send"]);
export const ROW_OUTCOMES = Object.freeze(["accepted", "refused", "unsupported"]);
export const PINNED_NON_INGRESS_RULES = Object.freeze([
  "admission.record",
  "challenge.nonce",
  "challenge.replace",
  "contract.policy",
  "contract.refusal",
  "credential.requirement",
  "credential.result",
  "vet.presentation",
]);
export const PHASE1_OFF_SIGNING_CASES = Object.freeze([
  "sign.pair/channelmsg",
  "sign.pair/agreement",
  "sign.pair/identity-bound-agreement",
  "sign.pair/identity-bound-payee-agreement",
  "sign.pair/commitment",
  "sign.pair/transcript",
  "sign.pair/amendment",
  "sign.pair/entitlement",
  "sign.pair/payload-attestation",
  "sign.pair/prior-payment-disposition",
  "sign.pair/bundle",
  "sign.pair/fault-bundle",
  "sign.pair/evidence-bound-fault-bundle",
  "sign.pair/bundle-binding",
  "sign.pair/fault-bundle-pointer",
  "sign.pair/evidence-bound-fault-bundle-pointer",
  "sign.pair/rating",
  "sign.pair/auto-accept-commitment",
  "sign.two-part/session-binding",
  "sign.two-part/auto-accept-instance",
  "sign.hash-tag/signature-separator",
]);
export const PHASE1_OFF_CLAIM_CASES = Object.freeze([
  "claim.canonical/parameters-sorted",
  "claim.canonical/colon-in-parameter",
  "claim.canonical/scheme-case-on-read",
  "claim.demos-agent/scheme-case-on-read",
]);
export const PHASE1_OFF_CASES = Object.freeze([...PHASE1_OFF_SIGNING_CASES, ...PHASE1_OFF_CLAIM_CASES]);

// Accepted ingress examples with no canonical output bytes (exact example id -> reason).
export const NO_CANONICAL_OUTPUT_CASES = Object.freeze({
  "account.spelling/canonical-valid": "boolean spelling predicate with no canonical output bytes",
  "account.spelling/length-63": "boolean spelling predicate with no canonical output bytes",
  "account.spelling/length-65": "boolean spelling predicate with no canonical output bytes",
  "account.spelling/missing-0x": "boolean spelling predicate with no canonical output bytes",
  "account.spelling/uppercase-hex": "boolean spelling predicate with no canonical output bytes",
  "address.logical/commit-valid": "acceptance check with no canonical output bytes",
  "address.logical/listing-valid": "acceptance check with no canonical output bytes",
  "address.logical/payment-valid": "acceptance check with no canonical output bytes",
  "amount.read/canonical-95": "decimal admission check with no canonical output bytes",
  "amount.read/canonical-tiny": "decimal admission check with no canonical output bytes",
  "amount.read/canonical-valid": "decimal admission check with no canonical output bytes",
  "amount.read/max-78-digits": "decimal admission check with no canonical output bytes",
  "amount.units/exact-precision": "scalar units result with no canonical output bytes",
  "amount.write/canonicalize-valid": "scalar decimal text result with no canonical output digest",
  "claim.canonical/demos-agent": "claim admission check with no canonical output bytes",
  "claim.canonical/domain-253-chars": "claim admission check with no canonical output bytes",
  "claim.canonical/domain-ascii": "claim admission check with no canonical output bytes",
  "claim.canonical/domain-punycode": "claim admission check with no canonical output bytes",
  "claim.canonical/erc8004": "claim admission check with no canonical output bytes",
  "claim.canonical/params-canonical": "claim admission check with no canonical output bytes",
  "claim.canonical/params-encoded-colon": "claim admission check with no canonical output bytes",
  "claim.canonical/same-identity-ignores-params": "boolean identity equality check with no canonical output bytes",
  "claim.demos-agent/demos-address-not-alias": "claim status predicate with no canonical output bytes",
  "claim.unknown/verbatim-text": "claim status predicate with no canonical output bytes",
  "directory.row/active-valid": "row admission decision with no canonical output bytes",
  "job.id/canonical": "job identifier admission check with no canonical output bytes",
  "job.id/highest": "job identifier admission check with no canonical output bytes",
  "job.id/lowest": "job identifier admission check with no canonical output bytes",
  "profile.act/paid-buyer-sign-request": "boolean act decision with no canonical output bytes",
  "profile.act/paid-seller-claim-receipt": "boolean act decision with no canonical output bytes",
  "profile.act/read-back-seller-read-back": "boolean act decision with no canonical output bytes",
  "profile.job/expectation-without-admitted-at": "scope decision with no canonical output bytes",
  "profile.job/job-saved-false-with-saved": "scope decision with no canonical output bytes",
  "profile.job/job-saved-undefined-with-saved": "scope decision with no canonical output bytes",
  "profile.job/new-unpaid-admit": "scope decision with no canonical output bytes",
  "profile.job/not-known-read-back": "scope decision with no canonical output bytes",
  "profile.job/paid-finish-paid": "scope decision with no canonical output bytes",
  "profile.job/payment-other-job-proof": "scope decision with no canonical output bytes",
  "profile.job/payment-other-job-started": "scope decision with no canonical output bytes",
  "profile.job/payment-other-job-started-with-proof": "scope decision with no canonical output bytes",
  "profile.job/proof-short-hash-63": "scope decision with no canonical output bytes",
  "profile.job/proof-without-start": "scope decision with no canonical output bytes",
  "profile.job/seller-new-unpaid-admit": "scope decision with no canonical output bytes",
  "profile.peer/noncanonical-outer-exact-modules": "scope decision with no canonical output bytes",
  "prompt.approval/valid": "approval prompt decision with no canonical output bytes",
  "sign.value/canonical-base64url": "signature spelling and length check with no canonical output bytes",
  "sign.value/ecdsa-secp256k1-value-96": "signature spelling and length check with no canonical output bytes",
  "sign.value/sr1-aggregate-long-value": "signature spelling and length check with no canonical output bytes",
});

// Refused ingress examples with no closed contract cause (empty while every refused case carries one).
export const NO_CAUSE_CASES = Object.freeze({});

const isJsonObjectDocument = (ex) => {
  let b;
  if (typeof ex?.input?.rawUtf8Text === "string") b = Buffer.from(ex.input.rawUtf8Text, "utf8");
  else if (typeof ex?.input?.rawHex === "string") b = Buffer.from(ex.input.rawHex, "hex");
  else return false;
  let i = 0;
  while (i < b.length && (b[i] === 0x20 || b[i] === 0x09 || b[i] === 0x0a || b[i] === 0x0d)) i += 1;
  return i < b.length && b[i] === 0x7b;
};
const syntaxBytesProducers = (ex) => {
  if (ex.input?.nonBytesKind !== undefined || ex.input?.options !== undefined) {
    return Object.freeze(["sdk-wire", "sdk-node", "sdk-seller", "sdk-client", "browser"]);
  }
  return Object.freeze([
    "sdk-wire",
    "sdk-node",
    "sdk-seller",
    "sdk-client",
    "browser",
    "directory",
    ...(ex.expected === "refused" || isJsonObjectDocument(ex) ? ["directory-client"] : []),
    ...(ex.expected === "refused" ? ["directory-hint"] : []),
  ]);
};
const byRules = (names, fn) => Object.fromEntries(names.map((r) => [r, fn]));
const fixed = (list) => () => Object.freeze(list);
export const RULE_COVERAGE_TABLE = Object.freeze({
  "bytes.raw": syntaxBytesProducers,
  "bytes.hash": fixed(["sdk-wire", "sdk-node", "sdk-seller", "sdk-client", "browser"]),
  "bytes.listing-size": fixed(["sdk-wire"]),
  ...byRules(
    ["account.spelling", "job.id", "claim.canonical", "claim.demos-agent", "claim.unknown", "address.logical", "amount.read", "amount.write", "amount.units"],
    fixed(["sdk-wire", "sdk-client", "sdk-seller"]),
  ),
  ...byRules(
    ["sign.pair", "sign.cross-domain", "sign.two-part", "sign.unknown-pair", "sign.hash-tag", "sign.record-invalid", "sign.value"],
    fixed(["sdk-wire", "sdk-client", "sdk-seller", "directory"]),
  ),
  "profile.local": fixed(["sdk-wire", "sdk-seller"]),
  "profile.peer": fixed(["sdk-wire", "sdk-seller", "cli-core", "cli-seller"]),
  ...byRules(["profile.parties", "profile.job", "profile.act"], fixed(["sdk-wire", "sdk-seller"])),
  "directory.row": fixed(["directory-client", "directory-hint", "directory"]),
  "prompt.approval": fixed(["browser"]),
});

const FILE_KEYS = Object.freeze(["formatVersion", "producer", "group", "source", "manifestSha256", "contractSha256", "artifacts", "rows"]);
const ROW_KEYS = Object.freeze(["consumer", "caseId", "exampleSha256", "outcome", "cause", "canonicalSha256", "calls"]);
const HEX64 = /^[0-9a-f]{64}$/;
const HEX40 = /^[0-9a-f]{40}$/;
const HEX_EVEN = /^(?:[0-9a-f]{2})+$/;
const UTF8_STRICT = new TextDecoder("utf-8", { fatal: true });
const NON_INGRESS_SET = new Set(PINNED_NON_INGRESS_RULES);
const PHASE1_OFF_SET = new Set(PHASE1_OFF_CASES);
let writeSequence = 0;

const isPlain = (v) => {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const isHex64 = (v) => typeof v === "string" && HEX64.test(v);
const isHex40 = (v) => typeof v === "string" && HEX40.test(v);
const isDigest = (v, src) => isHex64(v) || (src === "external-repo" && isHex40(v));
const hasExactKeys = (o, keys) => Object.keys(o).length === keys.length && keys.every((k) => hasOwn(o, k));
const sortedUnique = (arr) => [...new Set(arr)].sort();
const sameSorted = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const problem = (code, producer, caseId, detail) => Object.freeze({ code, producer, caseId, detail });
const sortedEntries = (rec) => Object.keys(rec).sort().map((k) => [k, rec[k]]);
const stableJson = (v) => {
  if (v === null || typeof v === "boolean" || typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number") return Number.isFinite(v) ? (Object.is(v, -0) ? "-0" : String(v)) : "null";
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  if (isPlain(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableJson(v[k])}`).join(",")}}`;
  return "null";
};

export const exampleHash = (ex) => createHash("sha256").update(stableJson(ex), "utf8").digest("hex");

const expectedCanonicalSha256 = (ex) => {
  const w = ex.want;
  if (!isPlain(w)) return null;
  if (isHex64(w.canonicalSha256)) return w.canonicalSha256;
  if (typeof w.canonicalUtf8Hex === "string" && HEX_EVEN.test(w.canonicalUtf8Hex)) {
    return createHash("sha256").update(Buffer.from(w.canonicalUtf8Hex, "hex")).digest("hex");
  }
  if (typeof w.signedBytesHex === "string" && HEX_EVEN.test(w.signedBytesHex)) {
    return createHash("sha256").update(Buffer.from(w.signedBytesHex, "hex")).digest("hex");
  }
  if (isHex64(w.recordHash)) return w.recordHash;
  return null;
};

export function buildCoverageMap(allExamples) {
  if (!Array.isArray(allExamples)) throw new TypeError("invalid example list");
  const map = {};
  for (const ex of allExamples) {
    if (!isPlain(ex) || typeof ex.id !== "string" || typeof ex.rule !== "string" || (ex.expected !== "accepted" && ex.expected !== "refused")) {
      throw new TypeError("invalid oracle example");
    }
    if (!NON_INGRESS_SET.has(ex.rule) && hasOwn(RULE_COVERAGE_TABLE, ex.rule)) {
      map[ex.id] = RULE_COVERAGE_TABLE[ex.rule](ex);
    }
  }
  return Object.freeze(map);
}

export function coverageDigest(expectedProducersByCase) {
  if (!isPlain(expectedProducersByCase)) throw new TypeError("invalid coverage map");
  const cases = Object.keys(expectedProducersByCase).sort().map((id) => {
    if (!Array.isArray(expectedProducersByCase[id])) throw new TypeError("invalid coverage map");
    return [id, sortedUnique(expectedProducersByCase[id])];
  });
  return createHash("sha256").update(JSON.stringify({
    nonIngressRules: sortedUnique(PINNED_NON_INGRESS_RULES),
    phase1OffCases: sortedUnique(PHASE1_OFF_CASES),
    noCanonicalOutputCases: sortedEntries(NO_CANONICAL_OUTPUT_CASES),
    noCauseCases: sortedEntries(NO_CAUSE_CASES),
    cases,
  }), "utf8").digest("hex");
}

export function verifyAuthority(snapshot) {
  if (!isPlain(snapshot) || !Array.isArray(snapshot.rules) || !Array.isArray(snapshot.examples) || !isPlain(snapshot.coverageMap)) {
    throw new TypeError("invalid authority snapshot");
  }
  const issues = [];
  const oracleByName = new Map();
  if (snapshot.manifestSha256 !== PINNED_MANIFEST_SHA256) {
    issues.push(problem("CROSS-MANIFEST-MISMATCH", null, null, "stand-in manifest digest differs from pinned manifest"));
  }
  const expectedRules = sortedUnique([...Object.keys(RULE_COVERAGE_TABLE), ...PINNED_NON_INGRESS_RULES]);
  if (
    snapshot.rules.length !== PINNED_COUNTS.rules ||
    Object.keys(RULE_COVERAGE_TABLE).length !== PINNED_COUNTS.ingressRules ||
    PINNED_NON_INGRESS_RULES.length !== PINNED_COUNTS.nonIngressRules ||
    !sameSorted(sortedUnique(snapshot.rules), expectedRules)
  ) {
    issues.push(problem("CROSS-MANIFEST-COUNT-MISMATCH", null, null, "rule count or rule set differs from pinned rules"));
  }
  let ingressCount = 0;
  let nonIngressCount = 0;
  for (const ex of snapshot.examples) {
    if (!isPlain(ex) || typeof ex.id !== "string" || typeof ex.rule !== "string" || !isPlain(ex.input) || (ex.word !== null && typeof ex.word !== "string") || oracleByName.has(ex.id)) {
      issues.push(problem("CROSS-ORACLE-INCOMPLETE", null, null, "malformed or duplicate oracle example"));
      continue;
    }
    oracleByName.set(ex.id, ex);
    if (NON_INGRESS_SET.has(ex.rule)) {
      nonIngressCount += 1;
      continue;
    }
    ingressCount += 1;
    if (PHASE1_OFF_SET.has(ex.id)) {
      if (ex.expected !== "accepted") issues.push(problem("CROSS-ORACLE-INCOMPLETE", null, ex.id, "off-set case must be accepted in oracle"));
    } else if (ex.expected === "refused") {
      if (!hasOwn(NO_CAUSE_CASES, ex.id) && !CONTRACT_CAUSES.includes(ex.cause)) {
        issues.push(problem("CROSS-ORACLE-INCOMPLETE", null, ex.id, "refused example missing closed contract cause"));
      }
    } else if (ex.expected === "accepted") {
      if (!hasOwn(NO_CANONICAL_OUTPUT_CASES, ex.id) && expectedCanonicalSha256(ex) === null) {
        issues.push(problem("CROSS-ORACLE-INCOMPLETE", null, ex.id, "accepted example missing expected canonical output"));
      }
    } else {
      issues.push(problem("CROSS-ORACLE-INCOMPLETE", null, ex.id, "oracle expected must be accepted or refused"));
    }
  }
  if (oracleByName.size !== PINNED_COUNTS.examples || ingressCount !== PINNED_COUNTS.ingressExamples || nonIngressCount !== PINNED_COUNTS.nonIngressExamples) {
    issues.push(problem("CROSS-MANIFEST-COUNT-MISMATCH", null, null, "example counts differ from pinned counts"));
  }
  for (const id of PHASE1_OFF_CASES) {
    if (!oracleByName.has(id)) issues.push(problem("CROSS-ORACLE-INCOMPLETE", null, id, "off-set case missing from manifest"));
  }
  for (const [id, reason] of Object.entries(NO_CANONICAL_OUTPUT_CASES)) {
    const ex = oracleByName.get(id);
    if (
      typeof reason !== "string" || reason.trim().length === 0 || !ex ||
      NON_INGRESS_SET.has(ex.rule) || PHASE1_OFF_SET.has(id) ||
      ex.expected !== "accepted" || ex.rule.startsWith("bytes.") ||
      (ex.rule.startsWith("sign.") && ex.rule !== "sign.value")
    ) {
      issues.push(problem("CROSS-ORACLE-INCOMPLETE", null, ex ? id : null, "invalid no-canonical-output exception entry"));
    }
  }
  for (const [id, reason] of Object.entries(NO_CAUSE_CASES)) {
    const ex = oracleByName.get(id);
    if (typeof reason !== "string" || reason.trim().length === 0 || !ex || NON_INGRESS_SET.has(ex.rule) || ex.expected !== "refused") {
      issues.push(problem("CROSS-ORACLE-INCOMPLETE", null, ex ? id : null, "invalid no-cause exception entry"));
    }
  }
  const byProducer = Object.fromEntries(ALL_PRODUCERS.map((p) => [p, []]));
  for (const [id, producers] of Object.entries(snapshot.coverageMap)) {
    const ex = oracleByName.get(id);
    if (!ex || NON_INGRESS_SET.has(ex.rule) || !Array.isArray(producers) || producers.length === 0 || producers.some((p) => !hasOwn(PRODUCER_SPEC, p)) || new Set(producers).size !== producers.length) {
      issues.push(problem("CROSS-COVERAGE-MISMATCH", null, ex ? id : null, "invalid coverage map entry"));
      continue;
    }
    for (const p of producers) byProducer[p].push(id);
  }
  for (const ex of oracleByName.values()) {
    if (!NON_INGRESS_SET.has(ex.rule) && !hasOwn(snapshot.coverageMap, ex.id)) {
      issues.push(problem("CROSS-COVERAGE-MISMATCH", null, ex.id, "ingress example missing from coverage map"));
    }
  }
  if (coverageDigest(snapshot.coverageMap) !== PINNED_COVERAGE_SHA256) {
    issues.push(problem("CROSS-COVERAGE-PIN-MISMATCH", null, null, "coverage map digest differs from pinned digest"));
  }
  return Object.freeze({ issues: Object.freeze(issues), oracleByName, byProducer });
}

function validateFileHeader(raw) {
  if (!isPlain(raw)) return [problem("CROSS-FILE-INVALID", null, null, "result file must be a plain object")];
  const producer = typeof raw.producer === "string" && hasOwn(PRODUCER_SPEC, raw.producer) ? raw.producer : null;
  if (!hasExactKeys(raw, FILE_KEYS) || raw.formatVersion !== RESULT_FILE_VERSION || !isHex64(raw.manifestSha256) || !Array.isArray(raw.rows)) {
    return [problem("CROSS-FILE-INVALID", producer, null, "result file envelope fields are missing, extra or malformed")];
  }
  if (producer === null) return [problem("CROSS-PRODUCER-UNKNOWN", null, null, "unknown producer")];
  const spec = PRODUCER_SPEC[producer];
  if (raw.group !== spec.group) return [problem("CROSS-PRODUCER-UNKNOWN", producer, null, "producer group mismatch")];
  if (raw.source !== spec.source) return [problem("CROSS-SOURCE-WRONG", producer, null, `expected source ${spec.source}`)];
  if (spec.source === "external-repo" ? (raw.contractSha256 !== null && !isHex64(raw.contractSha256)) : !isHex64(raw.contractSha256)) {
    return [problem("CROSS-FILE-INVALID", producer, null, "invalid contractSha256")];
  }
  if (
    !isPlain(raw.artifacts) || Object.keys(raw.artifacts).length === 0 ||
    !Object.entries(raw.artifacts).every(([k, v]) => k.length > 0 && isDigest(v, spec.source)) ||
    (spec.source === "external-repo" && !isHex40(raw.artifacts.directoryCommit))
  ) {
    return [problem("CROSS-FILE-INVALID", producer, null, "artifacts must hold valid digests and directoryCommit for external-repo")];
  }
  return [];
}

function validateRowShape(row, producer) {
  if (!isPlain(row) || !hasExactKeys(row, ROW_KEYS)) return "row must be a plain object with exact ResultRow fields";
  if (row.consumer !== producer || typeof row.caseId !== "string" || row.caseId.length === 0 || !isHex64(row.exampleSha256) || !ROW_OUTCOMES.includes(row.outcome)) {
    return "invalid row identity or outcome";
  }
  if (row.outcome === "accepted" && (row.cause !== null || (row.canonicalSha256 !== null && !isHex64(row.canonicalSha256)))) {
    return "invalid accepted row fields";
  }
  if (row.outcome === "refused" && (!CONTRACT_CAUSES.includes(row.cause) || row.canonicalSha256 !== null)) {
    return "invalid refused row fields";
  }
  if (row.outcome === "unsupported" && (row.cause !== UNSUPPORTED_CAUSE || row.canonicalSha256 !== null)) {
    return "invalid unsupported row fields";
  }
  if (!Array.isArray(row.calls) || !row.calls.every((c) => FORBIDDEN_CALLS.includes(c))) {
    return "calls must list known side-effect names";
  }
  return null;
}

export function resultsDir(env = process.env) {
  const raw = env?.[RESULTS_DIR_ENV];
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
}

export function resultRun(producer, env = process.env) {
  if (typeof producer !== "string" || !hasOwn(PRODUCER_SPEC, producer)) throw new TypeError("CROSS-PRODUCER-UNKNOWN");
  if (resultsDir(env) === null) return null;
  let p;
  try {
    p = JSON.parse(env?.[RESULT_RUN_ENV] ?? "");
  } catch {
    throw new TypeError("CROSS-FILE-INVALID");
  }
  if (
    !isPlain(p) || typeof p.packageRoot !== "string" || !p.packageRoot.startsWith("file://") || !p.packageRoot.endsWith("/") ||
    !isHex64(p.contractSha256) || !isPlain(p.artifacts) || Object.keys(p.artifacts).length === 0 ||
    !Object.entries(p.artifacts).every(([k, v]) => k.length > 0 && isHex64(v))
  ) {
    throw new TypeError("CROSS-FILE-INVALID");
  }
  return Object.freeze({ packageRoot: p.packageRoot, contractSha256: p.contractSha256, artifacts: Object.freeze({ ...p.artifacts }) });
}

export function checkResultRows(producer, rows) {
  if (typeof producer !== "string" || !hasOwn(PRODUCER_SPEC, producer)) throw new TypeError("CROSS-PRODUCER-UNKNOWN");
  if (!Array.isArray(rows)) throw new TypeError("CROSS-ROW-INVALID");
  const seen = new Set();
  for (const row of rows) {
    if (validateRowShape(row, producer) !== null) throw new TypeError("CROSS-ROW-INVALID");
    if (seen.has(row.caseId)) throw new TypeError("CROSS-ROW-DUPLICATE");
    seen.add(row.caseId);
  }
}

export function resultFilePath(dir, producer) {
  if (typeof dir !== "string" || dir.trim().length === 0) throw new TypeError("CROSS-FILE-INVALID");
  if (typeof producer !== "string" || !hasOwn(PRODUCER_SPEC, producer)) throw new TypeError("CROSS-PRODUCER-UNKNOWN");
  return join(dir, `${producer}.json`);
}

export function writeResultFile(file, options = {}) {
  const headerProblems = validateFileHeader(file);
  if (headerProblems.length > 0) throw new TypeError(headerProblems[0].code);
  checkResultRows(file.producer, file.rows);
  const dir = options.dir !== undefined ? options.dir : resultsDir(options.env);
  if (dir === null) return null;
  const target = resultFilePath(dir, file.producer);
  const text = `${JSON.stringify(file, null, 2)}\n`;
  if (Buffer.byteLength(text, "utf8") > MAX_RESULT_FILE_BYTES) throw new RangeError("CROSS-FILE-TOO-LARGE");
  mkdirSync(dir, { recursive: true });
  const temp = `${target}.tmp.${process.pid}.${++writeSequence}`;
  try {
    writeFileSync(temp, text, "utf8");
    renameSync(temp, target);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch { /* ignore cleanup failure */ }
    throw error;
  }
  return target;
}

export function readResultFile(filePath) {
  if (statSync(filePath).size > MAX_RESULT_FILE_BYTES) throw new RangeError("CROSS-FILE-TOO-LARGE");
  const bytes = readFileSync(filePath);
  if (bytes.byteLength > MAX_RESULT_FILE_BYTES) throw new RangeError("CROSS-FILE-TOO-LARGE");
  try {
    return JSON.parse(UTF8_STRICT.decode(bytes));
  } catch {
    throw new Error("CROSS-FILE-INVALID");
  }
}

function compareWithMode(files, mode) {
  const requiredProducers = mode === "join" ? ALL_PRODUCERS : SDK_PRODUCERS;
  const ruleNames = Object.keys(readRules());
  const allExamples = ruleNames.flatMap((rule) => readRuleExamples(rule));
  const { issues: authIssues, oracleByName, byProducer } = verifyAuthority({
    manifestSha256: readManifest().examplesSha256,
    rules: ruleNames,
    examples: allExamples,
    coverageMap: buildCoverageMap(allExamples),
  });
  const counts = {
    totalExamples: oracleByName.size,
    nonIngressExamples: 0,
    ingressExamples: 0,
    accepted: 0,
    refused: 0,
    unsupported: 0,
    unrun: 0,
    mismatched: 0,
    rowsChecked: 0,
  };
  if (authIssues.length > 0) {
    return Object.freeze({
      ok: false,
      manifestSha256: PINNED_MANIFEST_SHA256,
      contractSha256: PINNED_CONTRACT_SHA256,
      producers: Object.freeze({}),
      counts: Object.freeze(counts),
      table: Object.freeze([]),
      problems: authIssues,
    });
  }
  const expectedOf = (ex) => (PHASE1_OFF_SET.has(ex.id) ? "unsupported" : ex.expected);
  const hashById = new Map();
  const hashOf = (ex) => {
    let h = hashById.get(ex.id);
    if (h === undefined) {
      h = exampleHash(ex);
      hashById.set(ex.id, h);
    }
    return h;
  };
  const problems = [];
  const validFiles = new Map();
  for (const raw of files) {
    const hp = validateFileHeader(raw);
    if (hp.length > 0) {
      problems.push(...hp);
      continue;
    }
    if (validFiles.has(raw.producer)) {
      problems.push(problem("CROSS-PRODUCER-DUPLICATE", raw.producer, null, "duplicate producer result file"));
      continue;
    }
    validFiles.set(raw.producer, raw);
    if (raw.manifestSha256 !== PINNED_MANIFEST_SHA256) {
      problems.push(problem("CROSS-MANIFEST-MISMATCH", raw.producer, null, "manifest digest differs"));
    }
    if (raw.contractSha256 !== null && raw.contractSha256 !== PINNED_CONTRACT_SHA256) {
      problems.push(problem("CROSS-CONTRACT-MISMATCH", raw.producer, null, "contract digest differs"));
    }
    if (raw.source === "external-repo" && mode === "join" && raw.artifacts.directoryCommit !== PINNED_DIRECTORY_COMMIT) {
      problems.push(problem("CROSS-DIRECTORY-COMMIT-MISMATCH", raw.producer, null, "directoryCommit differs from pinned commit"));
    }
  }
  for (const producer of requiredProducers) {
    if (!validFiles.has(producer)) problems.push(problem("CROSS-PRODUCER-MISSING", producer, null, "required producer file is missing"));
  }
  const rowsByCase = new Map();
  const producerSummaries = {};
  for (const producer of [...validFiles.keys()].sort()) {
    const file = validFiles.get(producer);
    const expectedCases = new Set(byProducer[producer] ?? []);
    const seen = new Map();
    let accepted = 0;
    let refused = 0;
    let unsupported = 0;
    for (const row of file.rows) {
      const shapeIssue = validateRowShape(row, producer);
      if (shapeIssue !== null) {
        problems.push(problem("CROSS-ROW-INVALID", producer, null, shapeIssue));
        continue;
      }
      const oracle = oracleByName.get(row.caseId);
      if (seen.has(row.caseId)) {
        problems.push(problem("CROSS-ROW-DUPLICATE", producer, oracle ? row.caseId : null, "duplicate caseId in producer file"));
        continue;
      }
      seen.set(row.caseId, row);
      counts.rowsChecked += 1;
      if (row.outcome === "accepted") accepted += 1;
      else if (row.outcome === "refused") refused += 1;
      else unsupported += 1;
      if (!oracle) {
        problems.push(problem("CROSS-ROW-UNKNOWN-CASE", producer, null, "caseId is not in the shared set"));
        continue;
      }
      if (!expectedCases.has(row.caseId)) {
        problems.push(problem("CROSS-ROW-EXTRA", producer, row.caseId, "caseId is outside producer coverage"));
      }
      if (row.exampleSha256 !== hashOf(oracle)) {
        problems.push(problem("CROSS-EXAMPLE-HASH-MISMATCH", producer, row.caseId, "exampleSha256 differs from manifest"));
      }
      if (row.outcome !== "accepted" && row.calls.length > 0) {
        problems.push(problem("CROSS-FORBIDDEN-CALL", producer, row.caseId, "forbidden side-effect call recorded"));
      }
      const exp = expectedOf(oracle);
      const digestMismatch = exp === "accepted" && (
        hasOwn(NO_CANONICAL_OUTPUT_CASES, oracle.id)
          ? row.canonicalSha256 !== null
          : row.canonicalSha256 !== expectedCanonicalSha256(oracle)
      );
      const causeMismatch = exp === "refused" && !hasOwn(NO_CAUSE_CASES, oracle.id) && row.cause !== oracle.cause;
      const unsupportedMismatch = exp === "unsupported" && (row.cause !== UNSUPPORTED_CAUSE || row.canonicalSha256 !== null);
      if (row.outcome !== exp || digestMismatch || causeMismatch || unsupportedMismatch) {
        problems.push(problem("CROSS-ORACLE-MISMATCH", producer, row.caseId, "row differs from shared example answer"));
      }
      if (!rowsByCase.has(row.caseId)) rowsByCase.set(row.caseId, []);
      rowsByCase.get(row.caseId).push(row);
    }
    for (const caseId of [...expectedCases].sort()) {
      if (!seen.has(caseId)) problems.push(problem("CROSS-ROW-MISSING", producer, caseId, "required caseId missing from producer file"));
    }
    producerSummaries[producer] = Object.freeze({
      group: file.group,
      source: file.source,
      artifacts: Object.freeze({ ...file.artifacts }),
      rowCount: seen.size,
      accepted,
      refused,
      unsupported,
    });
  }
  const table = [];
  for (const oracle of [...oracleByName.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    if (NON_INGRESS_SET.has(oracle.rule)) {
      counts.nonIngressExamples += 1;
      continue;
    }
    counts.ingressExamples += 1;
    const expectedOutcome = expectedOf(oracle);
    const rows = rowsByCase.get(oracle.id) ?? [];
    const runners = Object.freeze(rows.map((r) => r.consumer));
    const exHash = hashOf(oracle);
    if (rows.length === 0) {
      counts.unrun += 1;
      problems.push(problem("CROSS-CASE-UNRUN", null, oracle.id, "no consumer ran this ingress example"));
      table.push(Object.freeze({ caseId: oracle.id, rule: oracle.rule, exampleSha256: exHash, expectedOutcome, runners, outcome: "unrun" }));
      continue;
    }
    const disagree =
      new Set(rows.map((r) => r.outcome)).size > 1 ||
      new Set(rows.map((r) => r.canonicalSha256)).size > 1 ||
      new Set(rows.filter((r) => r.outcome === "refused").map((r) => r.cause)).size > 1;
    if (disagree) problems.push(problem("CROSS-CONSUMER-DISAGREEMENT", null, oracle.id, "consumers disagree on outcome, digest or cause"));
    const outcome = disagree || problems.some((p) => p.caseId === oracle.id) ? "mismatch" : expectedOutcome;
    counts[outcome === "mismatch" ? "mismatched" : outcome] += 1;
    table.push(Object.freeze({ caseId: oracle.id, rule: oracle.rule, exampleSha256: exHash, expectedOutcome, runners, outcome }));
  }
  return Object.freeze({
    ok: problems.length === 0,
    manifestSha256: PINNED_MANIFEST_SHA256,
    contractSha256: PINNED_CONTRACT_SHA256,
    producers: Object.freeze(producerSummaries),
    counts: Object.freeze(counts),
    table: Object.freeze(table),
    problems: Object.freeze(problems),
  });
}

export function compareConsumerResults(files) {
  if (arguments.length !== 1 || !Array.isArray(files)) throw new TypeError("CROSS-AUTHORITY-OVERRIDE");
  return compareWithMode(files, "join");
}

export function compareFixtureResults(files) {
  if (arguments.length !== 1 || !Array.isArray(files)) throw new TypeError("CROSS-AUTHORITY-OVERRIDE");
  return compareWithMode(files, "fixture");
}
