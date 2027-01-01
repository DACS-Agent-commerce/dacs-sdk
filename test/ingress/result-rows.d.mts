// Types of result-rows.mjs, the test-only result writer and comparator.
export const RESULT_FILE_VERSION: 1;
export const RESULTS_DIR_ENV: "DACS_INGRESS_RESULTS_DIR";
export const RESULT_RUN_ENV: "DACS_INGRESS_RUN_INFO";
export const MAX_RESULT_FILE_BYTES: 1048576;
export const UNSUPPORTED_CAUSE: "unsupported-kind";
export const PINNED_COUNTS: Readonly<{
  rules: 34;
  examples: 379;
  ingressRules: 26;
  ingressExamples: 277;
  nonIngressRules: 8;
  nonIngressExamples: 102;
}>;
export const PINNED_MANIFEST_SHA256: string;
export const PINNED_COVERAGE_SHA256: string;
export const PINNED_CONTRACT_SHA256: string;
export const PINNED_DIRECTORY_COMMIT: string;

export type ConsumerGroup = "sdk" | "browser" | "cli" | "directory";
export type ExecutionSource = "installed-package" | "source-checkout" | "external-repo";
export type RowOutcome = "accepted" | "refused" | "unsupported" | "not asked";
export type ForbiddenCall = "sign" | "persist" | "fetch" | "send";
export type ContractCause = "invalid" | "conflict" | "missing" | "unavailable" | "unsupported" | "expired" | "denied";
export type ProducerId =
  | "sdk-wire"
  | "sdk-node"
  | "sdk-seller"
  | "sdk-client"
  | "browser"
  | "cli-core"
  | "cli-seller"
  | "directory-client"
  | "directory-hint"
  | "directory";
export type ComparisonRefusalCode =
  | "CROSS-MANIFEST-COUNT-MISMATCH"
  | "CROSS-ORACLE-INCOMPLETE"
  | "CROSS-COVERAGE-PIN-MISMATCH"
  | "CROSS-COVERAGE-MISMATCH"
  | "CROSS-FILE-INVALID"
  | "CROSS-FILE-TOO-LARGE"
  | "CROSS-PRODUCER-UNKNOWN"
  | "CROSS-SOURCE-WRONG"
  | "CROSS-PRODUCER-DUPLICATE"
  | "CROSS-MANIFEST-MISMATCH"
  | "CROSS-CONTRACT-MISMATCH"
  | "CROSS-ARTIFACT-MISMATCH"
  | "CROSS-DIRECTORY-COMMIT-MISMATCH"
  | "CROSS-PRODUCER-MISSING"
  | "CROSS-ROW-INVALID"
  | "CROSS-ROW-DUPLICATE"
  | "CROSS-ROW-UNKNOWN-CASE"
  | "CROSS-ROW-EXTRA"
  | "CROSS-EXAMPLE-HASH-MISMATCH"
  | "CROSS-FORBIDDEN-CALL"
  | "CROSS-ORACLE-MISMATCH"
  | "CROSS-ROW-MISSING"
  | "CROSS-CONSUMER-DISAGREEMENT"
  | "CROSS-CASE-UNRUN";

export const PRODUCER_SPEC: Readonly<Record<ProducerId, Readonly<{ group: ConsumerGroup; source: ExecutionSource }>>>;
export const ALL_PRODUCERS: readonly ProducerId[];
export const SDK_PRODUCERS: readonly ProducerId[];
export const CONTRACT_CAUSES: readonly ContractCause[];
export const FORBIDDEN_CALLS: readonly ForbiddenCall[];
export const ROW_OUTCOMES: readonly RowOutcome[];
export const PINNED_NON_INGRESS_RULES: readonly string[];
export const PHASE1_OFF_SIGNING_CASES: readonly string[];
export const PHASE1_OFF_CLAIM_CASES: readonly string[];
export const PHASE1_OFF_CASES: readonly string[];
export const NO_CANONICAL_OUTPUT_CASES: Readonly<Record<string, string>>;
export const NO_CAUSE_CASES: Readonly<Record<string, string>>;
export const RULE_COVERAGE_TABLE: Readonly<Record<string, (example: OracleExample) => readonly ProducerId[]>>;

export interface ResultRow {
  readonly consumer: ProducerId;
  readonly caseId: string;
  readonly exampleSha256: string;
  readonly outcome: RowOutcome;
  readonly cause: ContractCause | typeof UNSUPPORTED_CAUSE | null;
  readonly canonicalSha256: string | null;
  readonly calls: readonly ForbiddenCall[];
}
export interface ResultFile {
  readonly formatVersion: 1;
  readonly producer: ProducerId;
  readonly group: ConsumerGroup;
  readonly source: ExecutionSource;
  readonly manifestSha256: string;
  readonly contractSha256: string | null;
  readonly artifacts: Readonly<Record<string, string>>;
  readonly rows: readonly ResultRow[];
}
export interface OracleExample {
  readonly id: string;
  readonly rule: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly expected: "accepted" | "refused";
  readonly word: string | null;
  readonly cause?: string;
  readonly next?: string;
  readonly want?: Readonly<Record<string, unknown>>;
}
export interface AuthoritySnapshot {
  readonly manifestSha256: string;
  readonly rules: readonly string[];
  readonly examples: readonly OracleExample[];
  readonly coverageMap: Readonly<Record<string, readonly ProducerId[]>>;
}
export interface ComparisonProblem {
  readonly code: ComparisonRefusalCode;
  readonly producer: string | null;
  readonly caseId: string | null;
  readonly detail: string;
}
export interface CaseSummaryRow {
  readonly caseId: string;
  readonly rule: string;
  readonly exampleSha256: string;
  readonly expectedOutcome: RowOutcome;
  readonly runners: readonly ProducerId[];
  readonly notAsked: readonly Readonly<{ producer: ProducerId; outcome: "not asked"; reason: string }>[];
  readonly outcome: RowOutcome | "unrun" | "mismatch";
}
export interface ComparisonCounts {
  readonly totalExamples: number;
  readonly nonIngressExamples: number;
  readonly ingressExamples: number;
  readonly accepted: number;
  readonly refused: number;
  readonly unsupported: number;
  readonly notAsked: number;
  readonly unrun: number;
  readonly mismatched: number;
  readonly rowsChecked: number;
}
export interface ProducerSummary {
  readonly group: ConsumerGroup;
  readonly source: ExecutionSource;
  readonly artifacts: Readonly<Record<string, string>>;
  readonly rowCount: number;
  readonly accepted: number;
  readonly refused: number;
  readonly unsupported: number;
  readonly notAsked: number;
}
export interface ComparisonReport {
  readonly ok: boolean;
  readonly manifestSha256: string;
  readonly contractSha256: string;
  readonly producers: Readonly<Record<string, ProducerSummary>>;
  readonly counts: ComparisonCounts;
  readonly table: readonly CaseSummaryRow[];
  readonly problems: readonly ComparisonProblem[];
}

export interface ResultRunInfo {
  readonly packageRoot: string;
  readonly contractSha256: string;
  readonly artifacts: Readonly<Record<string, string>>;
}
export function packageCase(producer: ProducerId, caseId: string): Readonly<
  Pick<ResultRow, "outcome" | "cause" | "canonicalSha256"> & { reason: string }
> | undefined;
export function exampleHash(example: OracleExample): string;
export function buildCoverageMap(allExamples: readonly OracleExample[]): Readonly<Record<string, readonly ProducerId[]>>;
export function coverageDigest(expectedProducersByCase: Readonly<Record<string, readonly ProducerId[]>>): string;
export function verifyAuthority(snapshot: AuthoritySnapshot): Readonly<{
  issues: readonly ComparisonProblem[];
  oracleByName: Map<string, OracleExample>;
  byProducer: Record<ProducerId, string[]>;
}>;
export function resultsDir(env?: Record<string, string | undefined>): string | null;
export function resultRun(producer: ProducerId, env?: Record<string, string | undefined>): ResultRunInfo | null;
export function checkResultRows(producer: ProducerId, rows: readonly unknown[]): void;
export function resultFilePath(dir: string, producer: ProducerId): string;
export function writeResultFile(
  file: ResultFile,
  options?: { dir?: string | null; env?: Record<string, string | undefined> },
): string | null;
export function readResultFile(filePath: string): unknown;
export function compareConsumerResults(files: readonly unknown[]): ComparisonReport;
export function compareFixtureResults(files: readonly unknown[]): ComparisonReport;
