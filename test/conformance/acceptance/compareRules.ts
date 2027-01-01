import { play, spread, type Job, type Side, type State } from "./model.js";
import type { Counted, Run } from "./trace.js";

/** Discrepancy produced by a rule helper; `asUnknown` lowers a normally-failing kind when unwatched or uncertain. */
export interface RuleFinding {
  readonly kind:
    | "order-between-sides"
    | "end-mismatch"
    | "end-unknown"
    | "order-mismatch"
    | "missing-restart"
    | "record-used-twice"
    | "failed-and-unclear-mixed-up"
    | "cause-unknown"
    | "stand-in-under-test"
    | "stand-in-unknown";
  readonly job?: string;
  readonly by?: Side;
  readonly ordinal?: number;
  readonly expected?: string;
  readonly actual?: string;
  readonly why: string;
  readonly asUnknown?: boolean;
}

/** True when `actual` fits `expected` even if events of any kind in `mayMiss` may be absent. */
export function orderFits(
  expected: readonly Counted[], actual: readonly Counted[], unbounded: ReadonlySet<Counted>, mayMiss: ReadonlySet<Counted>,
): boolean {
  const cols = actual.length + 1;
  const seen = new Uint8Array((expected.length + 1) * cols);
  const stack = [0];
  seen[0] = 1;
  const visit = (ei: number, ai: number): void => {
    const idx = ei * cols + ai;
    if (seen[idx] === 0) { seen[idx] = 1; stack.push(idx); }
  };
  while (stack.length > 0) {
    const cur = stack.pop()!;
    const ei = Math.floor(cur / cols);
    const ai = cur - ei * cols;
    if (ei === expected.length && ai === actual.length) return true;
    if (ei >= expected.length) continue;
    const exp = expected[ei]!;
    if (mayMiss.has(exp)) visit(ei + 1, ai);
    if (ai < actual.length && exp === actual[ai]) {
      visit(ei + 1, ai + 1);
      if (unbounded.has(exp)) visit(ei, ai + 1);
    }
  }
  return false;
}

interface CrossSidePair {
  readonly guard: string;
  readonly before: { readonly by: Side; readonly event: Run["watched"][number]["event"] };
  readonly after: { readonly by: Side; readonly event: Run["watched"][number]["event"] };
}

function watchedWhole(run: Run, by: Side, event: Run["watched"][number]["event"]): boolean {
  const watches = run.watched.filter((w) => w.event === event && w.by === by);
  return watches.length > 0 && watches.every((w) => w.how === "whole");
}

/**
 * Cross-side ordering pairs taken from model.ts guards and steps:
 * - pairs 1-2: `bothProven` (`model.ts:70-71`)
 * - pair 3: `the seller delivers` (`model.ts:216-219`)
 * - pair 4: `the seller answers to 1` / `2` (`model.ts:351-354`)
 * - pair 5: `the seller reads the credentials` (`model.ts:222-226`)
 * - pair 6: `1 reads the credentials` / `2 reads the credentials` (`model.ts:337-342`)
 */
export const CROSS_SIDE_PAIRS: readonly CrossSidePair[] = [
  { guard: "both checks are proven", before: { by: "seller", event: "vet record" }, after: { by: "buyer", event: "payment" } },
  { guard: "both checks are proven", before: { by: "seller", event: "write" }, after: { by: "buyer", event: "payment" } },
  { guard: "the seller delivers", before: { by: "buyer", event: "payment" }, after: { by: "seller", event: "delivery" } },
  { guard: "the seller answers", before: { by: "buyer", event: "challenge" }, after: { by: "seller", event: "other signature" } },
  { guard: "the seller reads the credentials", before: { by: "buyer", event: "other signature" }, after: { by: "seller", event: "credential call" } },
  { guard: "reads the credentials", before: { by: "seller", event: "other signature" }, after: { by: "buyer", event: "credential call" } },
];

/** Checks cross-side ordering only when the earlier kind is watched whole, both events were surely seen, and no earlier matching event is uncertain. */
export function checkOrderBetweenSides(run: Run, job: string): RuleFinding[] {
  const out: RuleFinding[] = [];
  for (const pair of CROSS_SIDE_PAIRS) {
    if (!watchedWhole(run, pair.before.by, pair.before.event)) continue;
    const afterIdx = run.seen.findIndex(
      (e) => e.job === job && e.by === pair.after.by && e.event === pair.after.event && e.happened === "yes",
    );
    const matchBefore = (e: Run["seen"][number]): boolean =>
      e.job === job && e.by === pair.before.by && e.event === pair.before.event && e.happened === "yes";
    let beforeIdx = run.seen.findIndex(matchBefore);
    if (pair.before.event === "challenge" && beforeIdx !== -1) {
      for (let i = run.seen.length - 1; i > beforeIdx; i -= 1) {
        if (matchBefore(run.seen[i]!)) { beforeIdx = i; break; }
      }
    }
    if (afterIdx === -1 || beforeIdx === -1 || afterIdx >= beforeIdx) continue;
    const uncertainBefore = run.seen.slice(0, afterIdx).some(
      (e) => (e.job === undefined || (e.job === job && e.happened === "unknown"))
        && e.by === pair.before.by && e.event === pair.before.event,
    );
    if (uncertainBefore) continue;
    out.push({
      kind: "order-between-sides",
      job,
      by: pair.after.by,
      ordinal: afterIdx,
      expected: `${pair.before.by} ${pair.before.event}`,
      actual: `${pair.after.by} ${pair.after.event}`,
      why: `${pair.guard}: ${pair.after.by} ${pair.after.event} before ${pair.before.by} ${pair.before.event}`,
    });
  }
  return out;
}

const PAID_ENDS: ReadonlySet<Job["end"]> = new Set(["bought", "delivery due", "held"]);
const UNPAID_ENDS: ReadonlySet<Job["end"]> = new Set(["closed", "not started", "open"]);
export const PAID_STATUSES: ReadonlySet<string> = new Set([
  "bought", "paid", "payment-evidenced", "delivery-due", "delivery due", "delivered", "settled_verified",
]);
export const UNPAID_ENDED_STATUSES: ReadonlySet<string> = new Set([
  "closed", "cancelled", "canceled", "not-started", "not started", "rejected",
  "agreement_rejected", "expired", "terms_changed", "superseded",
]);
export const OTHER_KNOWN_STATUSES: ReadonlySet<string> = new Set([
  "open", "held",
  "agreement_pending", "awaiting_approval", "approved", "payment_handoff",
  "broadcast_reported", "payment_uncertain", "payment_failed", "payment_mismatch",
]);
const UNPAID_PAYMENT_STATUSES: ReadonlySet<string> = new Set([
  "payment_uncertain", "payment_failed", "payment_mismatch", "payment_handoff", "broadcast_reported",
]);

/** Checks buyer answer statuses against Job.end, failing only on plain contradictions and holding unknown words. */
export function checkJobEnd(run: Run, job: Job): RuleFinding[] {
  const out: RuleFinding[] = [];
  for (const a of run.answers) {
    if (a.job !== job.job || a.by !== "buyer") continue;
    if (PAID_ENDS.has(job.end) && UNPAID_ENDED_STATUSES.has(a.status)) {
      out.push({ kind: "end-mismatch", job: job.job, by: "buyer", expected: job.end, actual: a.status, why: "buyer answer contradicts paid or finished job end" });
    } else if (UNPAID_ENDS.has(job.end) && PAID_STATUSES.has(a.status)) {
      out.push({ kind: "end-mismatch", job: job.job, by: "buyer", expected: job.end, actual: a.status, why: "buyer answer contradicts unpaid job end" });
    } else if ((job.end === "bought" || job.end === "delivery due") && !PAID_STATUSES.has(a.status) && a.status !== "open" && a.status !== "held") {
      out.push({ kind: "end-unknown", job: job.job, by: "buyer", expected: job.end, actual: a.status, why: "buyer answer status does not confirm a finished purchase" });
    } else if (UNPAID_ENDS.has(job.end) && UNPAID_PAYMENT_STATUSES.has(a.status)) {
      out.push({ kind: "end-unknown", job: job.job, by: "buyer", expected: job.end, actual: a.status, why: "buyer answer leaves payment outcome unresolved on an unpaid job" });
    } else if (!PAID_STATUSES.has(a.status) && !UNPAID_ENDED_STATUSES.has(a.status) && !OTHER_KNOWN_STATUSES.has(a.status)) {
      out.push({ kind: "end-unknown", job: job.job, by: "buyer", expected: job.end, actual: a.status, why: "buyer answer status is not in the known list" });
    }
  }
  return out;
}

function courseHasRestart(steps: readonly string[], side: Side): boolean {
  return side === "buyer"
    ? steps.some((s) => s === "1 starts again" || s === "2 starts again")
    : steps.some((s) => s === "the seller starts again");
}

function restartWatchedWhole(run: Run, side: Side): boolean {
  return watchedWhole(run, side, "restart");
}

/** Requires a restart when every course of a job includes one; fails only when wholly watched and surely absent. */
export function checkMissingRestart(run: Run, parts: Readonly<Record<string, readonly string[]>>, job: Job): RuleFinding[] {
  if (job.courses.length === 0) return [];
  const expanded = job.courses.map((c) => spread(parts, c));
  const allBuyer = expanded.every((s) => courseHasRestart(s, "buyer"));
  const allSeller = expanded.every((s) => courseHasRestart(s, "seller"));
  const out: RuleFinding[] = [];
  const checkSide = (side: Side): void => {
    const sure = run.seen.some((e) => e.event === "restart" && e.by === side && e.job === job.job && e.happened === "yes");
    if (sure) return;
    const unsure = run.seen.some(
      (e) => e.event === "restart" && e.by === side
        && ((e.job === job.job && e.happened === "unknown") || e.job === undefined),
    );
    const whole = !unsure && restartWatchedWhole(run, side);
    out.push({
      kind: "missing-restart",
      job: job.job,
      by: side,
      why: whole ? "expected restart was not observed" : "expected restart could not be confirmed",
      ...(whole ? {} : { asUnknown: true }),
    });
  };
  if (allBuyer) checkSide("buyer");
  if (allSeller) checkSide("seller");
  return out;
}

/** Fails when a signed vet record ref is used by both sides or across two different jobs. */
export function checkRecordReuse(run: Run): RuleFinding[] {
  const out: RuleFinding[] = [];
  const seenByRef = new Map<string, Array<{ readonly by: Run["seen"][number]["by"]; readonly job?: string }>>();
  for (const e of run.seen) {
    if (e.event !== "vet record" || e.happened !== "yes" || e.ref === undefined) continue;
    const prev = seenByRef.get(e.ref);
    if (prev) {
      if (prev.some((p) => p.by !== e.by)) {
        out.push({
          kind: "record-used-twice",
          job: e.job,
          by: e.by === "other" ? undefined : e.by,
          why: "a vet record was used by both sides",
        });
      } else if (e.job !== undefined && prev.some((p) => p.job !== undefined && p.job !== e.job)) {
        out.push({
          kind: "record-used-twice",
          job: e.job,
          by: e.by === "other" ? undefined : e.by,
          why: "a vet record was reused across purchases",
        });
      }
      prev.push({ by: e.by, job: e.job });
    } else {
      seenByRef.set(e.ref, [{ by: e.by, job: e.job }]);
    }
  }
  return out;
}

const CHECK_FAILED: ReadonlySet<string> = new Set(["check-failed", "seller-check-failed"]);
const CHECK_UNCLEAR: ReadonlySet<string> = new Set(["check-unclear", "seller-check-unclear"]);
const SELLER_PAYMENT_CAUSES: ReadonlySet<string> = new Set([
  "payment_belongs_to_another_order",
  "demos-transfer-party-or-identity-mismatch",
  "demos-transfer-payee-mismatch",
]);
const PAYMENT_INTAKE_CAUSES: ReadonlySet<string> = new Set([
  "agreement-listing-conformance-failed",
  "commitment-agreement-mismatch",
  "demos-finality-invalid",
  "demos-transfer-failed",
  "demos-transfer-invalid",
  "listing-at-commit-admission-mismatch",
  "party-bundle-agreement-mismatch",
  "payee-destination-binding-mismatch",
  "payer-address-not-demos-bound",
  "payer-paying-key-not-in-bundle",
  "payload-verification-producer-admission-mismatch",
  "payload-verification-producer-admission-unexpected",
  "payment-after-deadline",
  "payment-amount-invalid",
  "payment-amount-mismatch",
  "payment-asset-mismatch",
  "payment-before-finalized-commitment",
  "payout-binding-mismatch",
  "phase-is-not-supported-payment",
  "phase-rail-mismatch",
  "receipt-rail-kind-mismatch",
  "settlement-authorization-scope-conflict",
  "settlement-identity-replay",
  "settlement-winner-conflict-after-consumption",
  "unsupported-or-malformed-agreement",
  "unsupported-or-mismatched-rail",
  "x402-asset-mismatch",
  "x402-chain-mismatch",
  "x402-finality-mismatch",
  "x402-finality-policy-invalid",
  "x402-http-resource-mismatch",
  "x402-session-binding-mismatch",
  "x402-transfer-failed",
  "x402-transfer-party-or-identity-mismatch",
]);
export const KNOWN_CAUSES: ReadonlySet<string> = new Set([
  ...CHECK_FAILED,
  ...CHECK_UNCLEAR,
  "version-mismatch",
  "answer-refused",
  "deadline-expired",
  "check-interrupted",
  "undecided-records",
  "another-buyer-first",
  "credential-ended",
  ...SELLER_PAYMENT_CAUSES,
  ...PAYMENT_INTAKE_CAUSES,
]);

/** Enforces a closed cause vocabulary and checks failed-vs-unclear separation and presence when job.why is set. */
export function checkCauses(run: Run, job: Job): RuleFinding[] {
  const out: RuleFinding[] = [];
  for (const a of run.answers) {
    if (a.job !== job.job || a.cause === undefined) continue;
    if (!KNOWN_CAUSES.has(a.cause)) {
      out.push({
        kind: "cause-unknown",
        job: job.job,
        by: a.by === "other" ? undefined : a.by,
        actual: a.cause,
        why: "answer cause is not in the known list",
      });
    } else if (
      UNPAID_ENDS.has(job.end)
      && (PAYMENT_INTAKE_CAUSES.has(a.cause) || (a.by === "buyer" && SELLER_PAYMENT_CAUSES.has(a.cause)))
    ) {
      out.push({
        kind: "cause-unknown",
        job: job.job,
        by: a.by === "other" ? undefined : a.by,
        actual: a.cause,
        why: "payment reason does not confirm an unpaid job",
      });
    }
  }
  if (job.why === undefined) return out;
  const buyerAnswers = run.answers.filter((a) => a.job === job.job && a.by === "buyer");
  if (buyerAnswers.length === 0) return out;
  const expectedEnd = job.why === "a check failed" ? CHECK_FAILED : job.why === "a check was unclear" ? CHECK_UNCLEAR : null;
  const otherEnd = job.why === "a check failed" ? CHECK_UNCLEAR : job.why === "a check was unclear" ? CHECK_FAILED : null;
  if (otherEnd !== null && buyerAnswers.some((a) => a.cause !== undefined && otherEnd.has(a.cause))) {
    out.push({
      kind: "failed-and-unclear-mixed-up",
      job: job.job,
      by: "buyer",
      why: "a check that couldn't be done was shown as failed, or a failed one as unclear",
    });
  } else if (expectedEnd !== null && !buyerAnswers.some((a) => a.cause !== undefined && expectedEnd.has(a.cause))) {
    out.push({
      kind: "cause-unknown",
      job: job.job,
      by: "buyer",
      why: "expected check cause is missing or not valid for this case",
    });
  } else if (expectedEnd === null && !buyerAnswers.some((a) => a.cause !== undefined)) {
    out.push({
      kind: "cause-unknown",
      job: job.job,
      by: "buyer",
      why: "expected cause is missing where the case names a reason",
    });
  }
  return out;
}

const KNOWN_STAND_INS: ReadonlySet<string> = new Set(["node", "chain", "fixtures", "registry"]);

/** Rejects stand-ins that replace code under test and flags unknown stand-in names as unknown. */
export function checkStandIns(run: Run): RuleFinding[] {
  const out: RuleFinding[] = [];
  const underTest = new Set(["buyer", "seller", ...(run.on.packages ?? []).map((p) => p.name)]);
  for (const name of run.on.standIns) {
    if (run.kind !== "fixture" && underTest.has(name)) {
      out.push({ kind: "stand-in-under-test", actual: name, why: "a stand-in took the place of what is tested" });
    } else if (!KNOWN_STAND_INS.has(name)) {
      out.push({ kind: "stand-in-unknown", actual: name, why: "stand-in name is not in the known list" });
    }
  }
  return out;
}

export type OrderDiffFn = (
  expected: readonly Counted[], actual: readonly Counted[], unbounded: ReadonlySet<Counted>,
) => { readonly ordinal: number; readonly expected: string; readonly actual: string } | null;

/** Checks that buyer and seller events fit the same course (tolerating kinds in `mayMiss`). */
export function checkCourseOrder(
  parts: Readonly<Record<string, readonly string[]>>,
  job: Job,
  fromState: State | undefined,
  sideData: Record<Side, { readonly unbounded: ReadonlySet<Counted>; readonly mayMiss: ReadonlySet<Counted>; readonly actual: readonly Counted[] }>,
  notOrdered: ReadonlySet<string>,
  diffFn: OrderDiffFn,
): RuleFinding[] {
  const playedCourses = job.courses.map((course) =>
    play(spread(parts, course), fromState).seen.filter((s) => !s.event.startsWith("committed ") && !notOrdered.has(s.event)));
  if (playedCourses.length === 0) return [];
  const sideMatched: Record<Side, boolean> = { buyer: false, seller: false };
  const bestDiff: Record<Side, { readonly ordinal: number; readonly expected: string; readonly actual: string } | null> = { buyer: null, seller: null };
  for (const seenCourse of playedCourses) {
    let bothFit = true;
    for (const side of ["buyer", "seller"] as const) {
      const expStream = seenCourse.filter((s) => s.by === side).map((s) => s.event);
      const { unbounded, mayMiss, actual } = sideData[side];
      const diff = diffFn(expStream, actual, unbounded);
      const fits = diff === null || (mayMiss.size > 0 && orderFits(expStream, actual, unbounded, mayMiss));
      if (fits) sideMatched[side] = true;
      else {
        bothFit = false;
        if (diff !== null && (bestDiff[side] === null || diff.ordinal > bestDiff[side]!.ordinal)) bestDiff[side] = diff;
      }
    }
    if (bothFit) return [];
  }
  if (sideMatched.buyer && sideMatched.seller) {
    return [{ kind: "order-mismatch", job: job.job, why: "buyer and seller events do not fit the same course" }];
  }
  const out: RuleFinding[] = [];
  for (const side of ["buyer", "seller"] as const) {
    const diff = bestDiff[side];
    if (!sideMatched[side] && diff !== null) {
      out.push({ kind: "order-mismatch", job: job.job, by: side, ordinal: diff.ordinal, expected: diff.expected, actual: diff.actual, why: `first order difference at ordinal ${diff.ordinal}` });
    }
  }
  return out;
}
