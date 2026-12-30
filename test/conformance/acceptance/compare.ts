import { sha256Hex } from "../../../src/canonical/hash.js";
import { admitRawJson } from "../../../src/canonical/rawJson.js";
import { deepFreeze } from "../../../src/internal/deepFreeze.js";
import { isRecord } from "../../../src/internal/isRecord.js";
import { array, literal, object, oneOf, optional, parse, refine, SchemaError, string } from "../../../src/internal/schema.js";
import { encodeRun, LedgerError, MAX_RUN_BYTES } from "./ledger.js";
import { COUNTS, count, shows, type Catalog, type Count, type Counted, type Run } from "./trace.js";
import { play, spread, type Expected, type Job, type Side } from "./model.js";
import {
  checkCauses, checkCourseOrder, checkJobEnd, checkMissingRestart, checkOrderBetweenSides, checkRecordReuse, checkStandIns,
  type RuleFinding,
} from "./compareRules.js";

/** Exact refusal and discrepancy words produced by the ordered trace comparator. */
export const DISCREPANCY_KINDS = [
  "catalog-mismatch", "case-unknown", "case-not-ready", "case-undecided", "expected-missing",
  "second-payment", "forbidden-effect", "unreadable-copy", "missing-watch",
  "unexpected-job", "missing-job", "count-mismatch", "order-mismatch", "order-between-sides",
  "end-mismatch", "end-unknown", "missing-restart", "record-used-twice",
  "direction-mismatch", "failed-and-unclear-mixed-up", "cause-unknown",
  "stand-in-under-test", "stand-in-unknown", "run-not-asked-for", "answer-missing",
] as const;
export type DiscrepancyKind = (typeof DISCREPANCY_KINDS)[number];

const FAILURE_KINDS = new Set<DiscrepancyKind>([
  "catalog-mismatch", "case-unknown", "second-payment", "forbidden-effect",
  "unexpected-job", "missing-job", "count-mismatch", "order-mismatch", "order-between-sides",
  "end-mismatch", "missing-restart", "record-used-twice", "direction-mismatch",
  "failed-and-unclear-mixed-up", "stand-in-under-test",
]);

export interface ExpectedFile {
  readonly format: "dacs-acceptance-expected/v1";
  readonly parts: Readonly<Record<string, readonly string[]>>;
  readonly cases: readonly Expected[];
}
export interface UnreadableCopy { readonly job: string; readonly by: Side; readonly what: Counted; readonly why: string }
export interface CompareOptions {
  readonly unreadableCopies?: readonly UnreadableCopy[];
}
export interface Discrepancy {
  readonly kind: DiscrepancyKind;
  readonly job?: string;
  readonly by?: Side;
  readonly ordinal?: number;
  readonly expected?: string;
  readonly actual?: string;
  readonly why: string;
}
export interface CompareOutcome {
  readonly case: string;
  readonly result: "passed" | "failed" | "unknown";
  readonly first: Discrepancy | null;
  readonly all: readonly Discrepancy[];
  readonly judged: NonNullable<Run["judged"]>;
}

const isParts = (v: unknown): v is Record<string, readonly string[]> =>
  isRecord(v) && Object.values(v).every((a) => Array.isArray(a) && a.every((s) => typeof s === "string"));
const isRange = (v: unknown): v is readonly [number, number | null] =>
  Array.isArray(v) && v.length === 2 && Number.isSafeInteger(v[0]) && v[0] >= 0
  && (v[1] === null || (Number.isSafeInteger(v[1]) && v[1] >= v[0]));
const isCounts = (v: unknown): v is Job["counts"] => isRecord(v) && Object.entries(v).every(([s, m]) =>
  (s === "buyer" || s === "seller") && isRecord(m)
  && Object.entries(m).every(([k, r]) => (COUNTS as readonly string[]).includes(k) && isRange(r)));

const expectedFileSchema = object({
  format: literal("dacs-acceptance-expected/v1"),
  parts: refine(isParts, "map of part names to string arrays"),
  cases: array(object({
    case: string({ nonEmpty: true }),
    undecided: optional(string({ nonEmpty: true })),
    jobs: array(object({
      job: string({ nonEmpty: true }),
      node: optional(string({ nonEmpty: true })),
      end: oneOf(["bought", "delivery due", "held", "closed", "not started", "open"] as const),
      why: optional(string({ nonEmpty: true })),
      before: optional(array(string({ nonEmpty: true }))),
      courses: array(array(string({ nonEmpty: true }))),
      counts: refine(isCounts, "per-side expected count ranges"),
    })),
  })),
});

/** Strictly decodes the independent expected-courses file from raw UTF-8 JSON bytes. */
export function readExpected(bytes: Uint8Array): ExpectedFile {
  const file = parse(expectedFileSchema, admitRawJson(bytes));
  const names = new Set<string>();
  for (const [i, entry] of file.cases.entries()) {
    if (names.has(entry.case)) throw new SchemaError(`$.cases[${i}].case`, "a unique case name");
    names.add(entry.case);
    if (entry.jobs.some(job => job.courses.length === 0)) throw new SchemaError(`$.cases[${i}].jobs`, "at least one course per job");
  }
  return file;
}

const exceeds = (c: Count, limit: number): boolean => (c.known ? c.n > limit : c.atLeast > limit);
const impossibleCount = (c: Count, min: number, max: number | null): boolean =>
  (c.known ? c.n < min || (max !== null && c.n > max) : (max !== null && c.atLeast > max) || (c.atMost !== undefined && c.atMost < min));
const formatRange = (min: number, max: number | null): string => (max === null ? `>=${min}` : min === max ? `${min}` : `${min}..${max}`);
const formatCount = (c: Count): string => (c.known ? `${c.n}` : c.atMost === undefined ? `>=${c.atLeast}` : `${c.atLeast}..${c.atMost}`);

/** Counted and never ordered: how many questions one reading asks depends on what the other side presents. */
const NOT_ORDERED: ReadonlySet<string> = new Set(["credential question"]);

function vetWatchedWhole(run: Run, side: Side): boolean {
  const watches = run.watched.filter((w) => w.event === "vet record" && w.by === side);
  return watches.length > 0 && watches.every((w) => w.how === "whole");
}

function uncertainFirstVetRefs(run: Run, job: string, side: Side): Set<string> {
  const seen = new Set<string>();
  const uncertain = new Set<string>();
  for (const e of run.seen) {
    if (e.event !== "vet record" || e.by !== side || e.ref === undefined) continue;
    if (e.job === undefined || (e.job === job && e.happened === "unknown")) {
      if (!seen.has(e.ref)) uncertain.add(e.ref);
    } else if (e.job === job && e.happened === "yes" && !uncertain.has(e.ref)) {
      seen.add(e.ref);
    }
  }
  return uncertain;
}

/** The ordered events observed for one job and one party. A run doesn't say when an effect was committed, so commits are only counted. */
export function observedStream(run: Run, job: string, side: Side): Counted[] {
  const out: Counted[] = [];
  const vetWhole = vetWatchedWhole(run, side);
  const uncertainRefs = uncertainFirstVetRefs(run, job, side);
  const seenVetRefs = new Set<string>();
  for (const e of run.seen) {
    if (e.job !== job || e.by !== side || e.happened !== "yes" || e.event === "restart" || NOT_ORDERED.has(e.event)) continue;
    if (e.event === "vet record") {
      if (!vetWhole) continue;
      if (e.ref !== undefined && (uncertainRefs.has(e.ref) || seenVetRefs.has(e.ref))) continue;
      if (e.ref !== undefined) seenVetRefs.add(e.ref);
      out.push("vet record");
    } else {
      out.push(e.event);
    }
  }
  return out;
}

/** Finds the first differing 0-based ordinal between an expected and observed event stream. */
export function firstOrderDiff(
  expected: readonly Counted[], actual: readonly Counted[], unbounded: ReadonlySet<Counted>,
): { readonly ordinal: number; readonly expected: string; readonly actual: string } | null {
  let ei = 0;
  let ai = 0;
  while (ei < expected.length || ai < actual.length) {
    if (ei < expected.length && ai < actual.length && expected[ei] === actual[ai]) { ei += 1; ai += 1; continue; }
    if (ai < actual.length && ei > 0 && actual[ai] === expected[ei - 1] && unbounded.has(actual[ai]!)) { ai += 1; continue; }
    return { ordinal: ai, expected: expected[ei] ?? "<end>", actual: actual[ai] ?? "<end>" };
  }
  return null;
}

function isSwappedDirection(run: Run, job: Job, what: Counted, side: Side): boolean {
  const other: Side = side === "buyer" ? "seller" : "buyer";
  const otherMin = job.counts[other]?.[what]?.[0] ?? 0;
  if (otherMin <= 0) return false;
  const otherActual = count(run, what, other, job.job);
  return otherActual.known ? otherActual.n < otherMin : (otherActual.atMost !== undefined && otherActual.atMost < otherMin);
}

/** Compares a recorded run in order against independent expectations and returns the first discrepancy. */
export function compareRun(
  catalog: Catalog, expectedFile: ExpectedFile, run: Run, options: CompareOptions = {},
): CompareOutcome {
  const all: Discrepancy[] = [];
  const unknownItems = new Set<Discrepancy>();
  const push = (d: Discrepancy): void => { all.push(d); };
  const pushFindings = (items: readonly RuleFinding[]): void => {
    for (const { asUnknown, ...d } of items) {
      all.push(d);
      if (asUnknown) unknownItems.add(d);
    }
  };
  const isFailure = (d: Discrepancy): boolean => FAILURE_KINDS.has(d.kind) && !unknownItems.has(d);
  const finish = (entry?: Catalog["cases"][number]): CompareOutcome => {
    const firstFailure = all.find(isFailure) ?? null;
    const firstUnknown = all.find((d) => !isFailure(d)) ?? null;
    let result: "passed" | "failed" | "unknown" = firstFailure ? "failed" : firstUnknown ? "unknown" : "passed";
    if (entry?.state === "waits for the change of version") result = "unknown";
    let first = result === "unknown" ? firstUnknown : firstFailure ?? firstUnknown;
    let judged: NonNullable<Run["judged"]> = { result, why: first ? `${first.kind}: ${first.why}` : "matched expected trace" };
    if (entry) {
      const shown = shows(catalog, entry, { ...run, judged });
      if (shown.result !== judged.result && !(judged.result === "failed" && shown.result === "unknown")) {
        judged = { result: shown.result, why: shown.why };
        first ??= { kind: "case-not-ready", why: shown.why };
      }
    }
    return deepFreeze({ case: run.case, result: judged.result, first, all, judged });
  };
  if (run.catalog !== catalog.digest) { push({ kind: "catalog-mismatch", why: "run targets another catalog" }); return finish(); }
  const entry = catalog.cases.find((c) => c.id === run.case);
  if (!entry) { push({ kind: "case-unknown", why: "case is not in catalog" }); return finish(); }
  const observedJobs = new Set<string>([
    ...run.seen.map((e) => e.job).filter((j): j is string => j !== undefined),
    ...run.answers.map((a) => a.job),
  ]);
  const jobsToCheck = observedJobs.size > 0 ? [...observedJobs] : [undefined];
  for (const job of jobsToCheck) {
    if (exceeds(count(run, "payment", "buyer", job), 1)) push({ kind: "second-payment", job, by: "buyer", why: "buyer sent more than one payment" });
    if (exceeds(count(run, "committed payment", "buyer", job), 1)) push({ kind: "second-payment", job, by: "buyer", why: "buyer committed more than one payment" });
    if (exceeds(count(run, "payment", "seller", job), 0)) push({ kind: "second-payment", job, by: "seller", why: "seller must never send a payment" });
  }
  if (run.seen.some((e) => e.by === "other")) push({ kind: "direction-mismatch", why: "unexpected event attributed to other party" });
  pushFindings(checkStandIns(run));
  pushFindings(checkRecordReuse(run));
  if (!entry.needs.some((n) => n.kind === run.kind && n.by === run.by)) push({ kind: "run-not-asked-for", why: "the case asks for no run of this kind from this owner" });
  for (const exp of entry.expect ?? []) {
    if (impossibleCount(count(run, exp.count, exp.by), exp.exactly, exp.exactly)) {
      push({ kind: "count-mismatch", by: exp.by === "other" ? undefined : exp.by, expected: `${exp.exactly}`, why: "differs from catalog expectation" });
    }
  }
  const expected = expectedFile.cases.find((c) => c.case === run.case);
  if (!expected) push({ kind: "expected-missing", why: "no expected course for this case" });
  // A payment without a job name belongs to no job for certain, so all payments together are counted as well.
  const payable = expected?.jobs.reduce((n, j) => n + (j.counts.buyer?.payment?.[1] ?? 0), 0) ?? Infinity;
  if (exceeds(count(run, "payment", "buyer"), payable)) push({ kind: payable > 0 ? "second-payment" : "forbidden-effect", by: "buyer", why: "more payments than the case allows" });
  for (const copy of options.unreadableCopies ?? []) push({ kind: "unreadable-copy", job: copy.job, by: copy.by, why: copy.why });
  const group = catalog.groups.find((g) => g.id === entry.group);
  for (const req of group?.counted ?? []) {
    const total = count(run, req.count, req.by);
    const watchGap = !total.known && (total.why === "not watched" || total.why === "watched only in part");
    if (watchGap) push({ kind: "missing-watch", by: req.by === "other" ? undefined : req.by, why: `${req.count} by ${req.by}: ${total.why}` });
    if (!total.known && !watchGap) push({ kind: "unreadable-copy", by: req.by === "other" ? undefined : req.by, why: `${req.count} by ${req.by}: ${total.why}` });
  }
  if (expected) {
    const expectedJobIds = new Set(expected.jobs.map((j) => j.job));
    for (const jobId of observedJobs) {
      if (!expectedJobIds.has(jobId)) push({ kind: "unexpected-job", job: jobId, why: "observed job is not expected" });
    }
    for (const job of expected.jobs) {
      const fromState = job.before ? play(spread(expectedFile.parts, job.before)).state : undefined;
      if (!run.answers.some((a) => a.job === job.job && a.by === "buyer")) push({ kind: "answer-missing", job: job.job, by: "buyer", why: "no answer of the buyer's program was recorded" });
      const needsActivity = (["buyer", "seller"] as const).some((s) => COUNTS.some((k) => {
        const min = job.counts[s]?.[k]?.[0] ?? 0;
        if (min <= 0) return false;
        const c = count(run, k, s, job.job);
        return c.known && c.n === 0;
      }));
      if (needsActivity && !observedJobs.has(job.job)) push({ kind: "missing-job", job: job.job, why: "expected job was not observed" });
      const sideData: Record<Side, { unbounded: Set<Counted>; mayMiss: Set<Counted>; actual: Counted[] }> = {
        buyer: { unbounded: new Set(), mayMiss: new Set(), actual: observedStream(run, job.job, "buyer") },
        seller: { unbounded: new Set(), mayMiss: new Set(), actual: observedStream(run, job.job, "seller") },
      };
      for (const side of ["buyer", "seller"] as const) {
        const { unbounded, mayMiss } = sideData[side];
        if (uncertainFirstVetRefs(run, job.job, side).size > 0) {
          mayMiss.add("vet record");
          if (count(run, "vet record", side, job.job).known) {
            push({ kind: "unreadable-copy", job: job.job, by: side, why: "vet record: first sighting is not known" });
          }
        }
        for (const copy of options.unreadableCopies ?? []) if (copy.job === job.job && copy.by === side) mayMiss.add(copy.what);
        for (const what of COUNTS) {
          const [min, max] = job.counts[side]?.[what] ?? [0, 0];
          if (max === null) unbounded.add(what);
          const actual = count(run, what, side, job.job);
          if (!actual.known) mayMiss.add(what);
          let flagged = false;
          if ((what === "vet record" || what === "challenge") && max !== null && exceeds(actual, max) && isSwappedDirection(run, job, what, side)) { push({ kind: "direction-mismatch", job: job.job, by: side, expected: formatRange(min, max), actual: formatCount(actual), why: `${what} attributed to wrong side` }); flagged = true; }
          if (!flagged && max === 0 && exceeds(actual, 0)) { push({ kind: "forbidden-effect", job: job.job, by: side, expected: "0", actual: formatCount(actual), why: `forbidden ${what} by ${side}` }); flagged = true; }
          if (!flagged && impossibleCount(actual, min, max)) { push({ kind: "count-mismatch", job: job.job, by: side, expected: formatRange(min, max), actual: formatCount(actual), why: `${what} out of expected range` }); flagged = true; }
          if (!flagged && !actual.known) push({ kind: "unreadable-copy", job: job.job, by: side, expected: formatRange(min, max), actual: formatCount(actual), why: `${what}: ${actual.why}` });
        }
      }
      pushFindings(checkCourseOrder(expectedFile.parts, job, fromState, sideData, NOT_ORDERED, firstOrderDiff));
      pushFindings(checkOrderBetweenSides(run, job.job));
      pushFindings(checkJobEnd(run, job));
      pushFindings(checkMissingRestart(run, expectedFile.parts, job));
      pushFindings(checkCauses(run, job));
      if (run.case === "one-payment-claimed-for-two-purchases") {
        const sellerAnswers = run.answers.filter((a) => a.job === job.job && a.by === "seller");
        if (sellerAnswers.length === 0) push({ kind: "answer-missing", job: job.job, by: "seller", why: "no answer of the seller was recorded" });
        else if (job.end === "bought" && !sellerAnswers.some((a) => a.status === "delivered" || a.status === "payment-evidenced")) push({ kind: "forbidden-effect", job: job.job, by: "seller", why: "first purchase must record seller delivery" });
        else if (job.end !== "bought" && !sellerAnswers.some((a) => a.status === "rejected" && a.cause === "payment_belongs_to_another_order")) push({ kind: "forbidden-effect", job: job.job, by: "seller", why: "second purchase must record payment_belongs_to_another_order refusal" });
      }
    }
    if (expected.undecided !== undefined) push({ kind: "case-undecided", why: expected.undecided });
  }
  if (entry.state !== "ready") push({ kind: "case-not-ready", why: entry.waitsFor ?? entry.state });
  return finish(entry);
}

export const COMPARISON_FORMAT = "dacs-acceptance-comparison/v1";
export interface JudgedRun { readonly run: Run; readonly runBytes: Uint8Array; readonly comparisonBytes: Uint8Array; readonly outcome: CompareOutcome }

/**
 * Judges one observed run and gives the two files to hand on: the run with its verdict, and the comparison.
 * `scenarios` are the exact bytes of the expected-courses file, `host` is the claimed host that made the run.
 */
export function judgeRun(
  catalog: Catalog, scenarios: Uint8Array, observed: Run, host: string, options: CompareOptions = {},
): JudgedRun {
  if (observed.judged !== undefined) throw new LedgerError("ledger-invalid-run", "an observed run carries no verdict");
  const outcome = compareRun(catalog, readExpected(scenarios), observed, options);
  const { digest, ...unjudged } = observed;
  void digest;
  const { bytes: runBytes, parsed: run } = encodeRun({ ...unjudged, judged: outcome.judged });
  const has = (...kinds: DiscrepancyKind[]): boolean => outcome.all.some((d) => kinds.includes(d.kind));
  const open = has("case-undecided", "case-not-ready") && outcome.all.every((d) => d.kind === "case-undecided" || d.kind === "case-not-ready") ? "undecided" : "incomplete";
  const ordinal = outcome.all.find((d) => d.ordinal !== undefined)?.ordinal;
  const comparisonBytes = Buffer.from(JSON.stringify({
    format: COMPARISON_FORMAT, catalog: catalog.digest, scenariosDigest: sha256Hex(scenarios),
    build: run.on.build, host, case: run.case, kind: run.kind, by: run.by, runDigest: run.digest,
    status: outcome.result === "passed" ? "matched" : outcome.result === "failed" ? "diverged" : open,
    ...(outcome.result === "failed" && ordinal !== undefined ? { firstDiscrepancyOrdinal: ordinal } : {}),
    forbiddenEffects: outcome.all.filter((d) => d.kind === "forbidden-effect").map((d) => d.why),
    secondPaymentDetected: has("second-payment"),
    unreadableCountedAsZero: outcome.result === "passed" && has("unreadable-copy"),
    processCoverageComplete: !has("missing-watch", "unreadable-copy"),
    reason: outcome.judged.why,
  }), "utf8");
  if (comparisonBytes.byteLength > MAX_RUN_BYTES) throw new LedgerError("ledger-oversized", "comparison exceeds byte limit");
  return { run, runBytes, comparisonBytes, outcome };
}
