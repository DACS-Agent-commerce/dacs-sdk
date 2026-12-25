/**
 * Judges the two checks of a job against the expected results in `matrix.json`. `judge` runs any implementation.
 * `reference` is a second reading of the rules. Given the id of a wrong version, it breaks exactly that one rule.
 */
import { isDeepStrictEqual } from "node:util";

import { aggregateCompositeVerification } from "../../../src/agent/compositeVerification.js";
import {
  checkedBy, recordRefusal, resultKind, resultRule, type Checked, type DirectedResult, type ResultKind,
} from "../../../src/agent/directedVet/contract.js";
import type { BundleRequirement, CompositeVerificationRecord } from "../../../src/artifacts/types.js";
import { contentHash } from "../../../src/canonical/index.js";
import { identityBundleHash } from "../../../src/identity/bundle.js";
import { sameCanonicalClaimIdentity as same } from "../../../src/identity/claimReference.js";
import {
  DIRECTIONS, expectedEvaluations, type BothDirections, type Direction, type EndingRefusal,
} from "../../../src/identity/presentationContract.js";
import { BUNDLES, BUYER, LEI_ASKED, NOTHING_ASKED, SELLER, SESSION, STRANGER } from "../../identity/presentationCases.js";

type VetRecord = Readonly<CompositeVerificationRecord>;
export type Records = Readonly<Record<string, VetRecord>>;
export type Side = "buyer" | "seller";
export type Party = Side | "stranger";
type Two<T> = readonly [buyerAboutSeller: T, sellerAboutBuyer: T];
interface Copy { readonly record: VetRecord; readonly from: Party; readonly good: boolean }
type Why = Extract<DirectedResult, { state: "refused" }>["why"];

/** What reaches one side from outside, in order. */
export type Event =
  /** An answer to this side's challenge, as judged against that challenge. `replaced`: a newer challenge is saved. */
  | { readonly answer: "accepted" | "no-issued-nonce" | "wrong-presenter" | EndingRefusal; readonly replaced?: true }
  /** This side's own check ends with this record. The process may stop right after one step. */
  | { readonly check: string; readonly stopsAfter?: "save" | "sign" | "write" }
  /** The same, with the decision of the existing aggregation: the claim is there and nobody verified it. */
  | { readonly claim: "present, not verified" }
  /** A copy of a record is offered for one direction. Its signature is good unless the event says otherwise. */
  | { readonly arrives: string; readonly for: Direction; readonly from: Party;
      readonly signature?: "missing" | "damaged" | "another good one" }
  | { readonly receipt: string; readonly writer: Party; readonly counts: boolean }
  | { readonly unreadable: Direction }
  | { readonly savedPairOf: "another job" | "another chain" | "another profile" }
  | { readonly happens: "restart" | "the buyer acts" | "second process" | "write expired" | "version matched"
      | "left the own list" | "payment asked" | "final receipt missing" | "job taken by another buyer" | "job closed" };

/** What one side holds and has done after the last event. */
export interface Outcome {
  readonly stopped: string | null;                      // why no pair exists at all
  readonly kinds: Two<ResultKind>;
  readonly why: Two<string | null>;
  readonly by: Two<Party | null>;                       // who signed the record that counts
  readonly records: Two<number>;                        // different proven records that this side holds
  readonly checked: Two<Checked | null>;
  readonly gate: "open" | "closed";
  /** `stays-open`: the result would end an unpaid job, but a payment request may have gone out. */
  readonly job: "goes-on" | "waits" | "ends-if-unpaid" | "stays-open";
  /** How often this side's check, signer, record write and next step were called. */
  readonly checks: number; readonly signed: number; readonly writes: number; readonly starts: number;
}

export interface Run {
  readonly title: string;
  readonly case: string | null;                         // null for a run of the pair table
  readonly view: Side;
  readonly buyerAsks: "nothing" | "lei" | "lei, selected";
  readonly session: "usual" | "one party" | "separate orchestrator";
  readonly events: readonly Event[];
  readonly expect: Partial<Outcome>;
}
export type Vet = (run: Run, records: Records) => Outcome | Promise<Outcome>;

interface Row { readonly kind: ResultKind; readonly buyerAsks?: Run["buyerAsks"]; readonly own: Event[]; readonly other: Event[] }
type WrittenRun = Pick<Run, "title" | "view" | "expect"> & Partial<Pick<Run, "buyerAsks" | "session" | "events">>
  & { readonly given?: Two<string | null> };
export interface Matrix {
  readonly records: Readonly<Record<string, { readonly like: string; readonly with: Partial<CompositeVerificationRecord> }>>;
  readonly rows: Readonly<Record<string, Row>>;
  readonly pairs: { readonly opens: readonly Two<string>[]; readonly columns: string; readonly job: Readonly<Record<string, string>> };
  readonly cases: readonly { readonly id: string; readonly runs: readonly WrittenRun[] }[];
  readonly wrong: readonly { readonly id: string; readonly turnsRed: string | null; readonly pairRuns: number }[];
}

const SIDES = ["buyer", "seller"] as const;             // the evaluator of each direction, in the order of DIRECTIONS
const CLAIMS: Readonly<Record<Party, string>> = { buyer: BUYER, seller: SELLER, stranger: STRANGER };
const ASKED: Readonly<Record<Run["buyerAsks"], BundleRequirement>> = {
  nothing: NOTHING_ASKED, lei: LEI_ASKED, "lei, selected": { ...LEI_ASKED, primaryClaimSelector: "lei" },
};
const SESSIONS = {
  usual: SESSION, "one party": { ...SESSION, parties: { ...SESSION.parties, buyer: SELLER } },
  "separate orchestrator": { ...SESSION, parties: { ...SESSION.parties, orchestrator: STRANGER } },
};

/** The events that bring both directions into the given rows, as `view` sees them. */
function eventsFor(rows: Matrix["rows"], view: Side, given: Two<string | null>): Event[] {
  return DIRECTIONS.flatMap((direction, i) => {
    const name = given[i] ?? null, side = SIDES[i]!;
    if (name === null) return [];
    const text = JSON.stringify(rows[name]![side === view ? "own" : "other"]);
    return JSON.parse(text.replaceAll("{side}", side).replaceAll("{direction}", direction)) as Event[];
  });
}

/** Every named run, then every pair of rows from both sides. */
export function runsOf(matrix: Matrix): Run[] {
  const asks = (given: Two<string | null>): Run["buyerAsks"] => matrix.rows[given[0] ?? ""]?.buyerAsks ?? "nothing";
  const named = matrix.cases.flatMap(({ id, runs }) => runs.map(({ given = [null, null], ...run }): Run => ({
    session: "usual", ...run, case: id, buyerAsks: run.buyerAsks ?? asks(given),
    events: [...eventsFor(matrix.rows, run.view, given), ...(run.events ?? [])],
  })));
  const columns = matrix.pairs.columns.split(/\s+/);
  const pairs = Object.entries(matrix.pairs.job).flatMap(([buyers, line]) => line.split(/\s+/).flatMap((job, i) => {
    const given = [buyers, columns[i]!] as const;
    const kinds = [matrix.rows[given[0]]!.kind, matrix.rows[given[1]]!.kind] as const;
    const opens = matrix.pairs.opens.some((pair) => isDeepStrictEqual(pair, given));
    return SIDES.map((view): Run => ({
      title: `${given.join(" and ")}, and the ${view} looks`, view, buyerAsks: asks(given), session: "usual", case: null,
      events: [{ happens: "version matched" }, ...eventsFor(matrix.rows, view, given)],
      expect: { kinds, gate: opens ? "open" : "closed", job: job as Outcome["job"], starts: opens ? 1 : 0 },
    }));
  }));
  return [...named, ...pairs];
}

/** The shared example records and the few that they lack. */
export const recordsOf = (matrix: Matrix, shared: Records): Records => ({ ...shared, ...Object.fromEntries(
  Object.entries(matrix.records).map(([name, { like, with: change }]) => [name, { ...shared[like]!, ...change }] as const)) });

export interface Red { readonly run: Run; readonly member: string; readonly expected: unknown; readonly got: unknown }
/** Every named member of every run that comes out differently. An empty list means that all runs are green. */
export async function judge(runs: readonly Run[], records: Records, vet: Vet): Promise<Red[]> {
  const red: Red[] = [];
  for (const run of runs) {
    const outcome = await vet(run, records);
    for (const [member, expected] of Object.entries(run.expect)) {
      const got = outcome[member as keyof Outcome];
      if (!isDeepStrictEqual(got, expected)) red.push({ run, member, expected, got });
    }
  }
  return red;
}

const NO_PAIR = {
  kinds: ["absent", "absent"], why: [null, null], by: [null, null], records: [0, 0], checked: [null, null],
  gate: "closed", job: "waits", checks: 0, signed: 0, writes: 0, starts: 0,
} as const;
const bundleHashes: BothDirections<string> = {
  buyerAboutSeller: identityBundleHash(BUNDLES.buyerAboutSeller), sellerAboutBuyer: identityBundleHash(BUNDLES.sellerAboutBuyer),
};
const digests = new WeakMap<VetRecord, string>();
const digest = (record: VetRecord): string => {
  if (!digests.has(record)) digests.set(record, contentHash(record as unknown as Record<string, unknown>));
  return digests.get(record)!;
};

export function reference(run: Run, records: Records, wrong: string | null = null): Outcome {
  const is = (id: string): boolean => wrong === id;
  const asked: BothDirections<BundleRequirement> = { buyerAboutSeller: ASKED[run.buyerAsks], sellerAboutBuyer: LEI_ASKED };
  const session = SESSIONS[is("one-party-may-check-itself") ? "usual" : run.session];
  const expected = expectedEvaluations(session, asked);
  if (!expected.ok) return { ...NO_PAIR, stopped: expected.refusal };
  const own = DIRECTIONS[SIDES.indexOf(run.view)]!;
  const copies: BothDirections<Copy[]> = { buyerAboutSeller: [], sellerAboutBuyer: [] };
  const receipts: Extract<Event, { receipt: string }>[] = [];
  const unreadable = new Set<Direction>(), seen = new Set<string>();
  const count = { checks: 0, signed: 0, writes: 0 };
  const me = { accepted: false, refused: null as Why | null, saved: null as VetRecord | null, isSigned: false };
  const hold = (record: VetRecord): void => void copies[own].push({ record, from: run.view, good: true });
  const sign = (): void => { count.signed += 1; if (!me.isSigned) hold(me.saved!); me.isSigned = true; };
  const write = (): void => { count.writes += 1; };
  const finish = (record: VetRecord, stopsAfter?: string): void => {
    if (!me.accepted || seen.has("job taken by another buyer") && !is("signs-for-the-loser")) return;
    count.checks += 1;
    me.saved = record;
    if (stopsAfter !== "save") sign();
    if (stopsAfter !== "save" && stopsAfter !== "sign") write();
  };
  const restart = (): void => {
    if (me.saved === null) return;
    if (is("checks-again")) count.checks += 1;
    if (me.isSigned ? is("signs-again") : run.view === "seller" || is("restart-asks-the-buyer")) sign();
    if (me.isSigned && (run.view === "seller" || is("restart-asks-the-buyer")) && (count.writes === 0 || is("writes-again"))) write();
  };
  const answer = ({ answer: word, replaced }: Extract<Event, { answer: string }>): void => {
    const skipsControl = run.buyerAsks === "nothing" && is("no-control-when-nothing-is-asked")
      || run.buyerAsks === "lei" && is("control-only-with-a-selector")
      || run.buyerAsks === "lei, selected" && is("a-selector-counts-as-control");
    if (word === "accepted" || word === "late" && is("late-is-accepted") || word === "control-failed" && skipsControl) {
      me.accepted = true;
    } else if (word === "no-issued-nonce") {
      if (is("foreign-nonce-refuses")) me.refused = "wrong-sender";
    } else if (replaced && !is("replaced-challenge-refuses")) return;
    else if (is("refusal-becomes-a-failure") && /wrong|unsupported/.test(word)) hold(records[`${run.view}Fail`]!);
    else me.refused = word === "wrong-presenter" ? "control-failed" : word;
  };
  for (const event of run.events) {
    if ("answer" in event) answer(event);
    else if ("check" in event) finish(records[event.check]!, event.stopsAfter);
    else if ("claim" in event) {
      const decision = is("present-is-enough") ? "pass" : aggregateCompositeVerification([], asked[own]);
      finish(records[run.view + (decision === "pass" ? "Pass" : "Fail")]!);
    } else if ("arrives" in event) {
      const good = event.signature !== "missing" && event.signature !== "damaged";
      copies[event.for].push({ record: records[event.arrives]!, from: event.from, good });
    } else if ("receipt" in event) receipts.push(event);
    else if ("unreadable" in event) unreadable.add(event.unreadable);
    else if ("savedPairOf" in event) {
      const passesAsOurs = event.savedPairOf === "another job" ? is("old-pair-is-used") : is("saved-pair-compared-by-job-only");
      if (!passesAsOurs) return { ...NO_PAIR, stopped: "other-evaluation" };
    } else {
      seen.add(event.happens);
      const makesAnother = event.happens === "second process" && is("each-process-signs")
        || event.happens === "write expired" && is("new-record-for-a-new-write");
      if (event.happens === "restart") restart();
      else if (event.happens === "the buyer acts" && me.saved !== null) { if (!me.isSigned) sign(); if (count.writes === 0) write(); }
      else if (event.happens === "job closed" && is("drops-the-failure")) { me.saved = null; copies[own].length = 0; }
      else if (makesAnother) hold({ ...me.saved!, generatedAt: me.saved!.generatedAt + 1 });
    }
  }
  const { evaluations } = expected;
  const orchestrator = run.session === "separate orchestrator" ? STRANGER : SELLER;
  const receiptsOf = (record: VetRecord) => receipts.filter(({ receipt }) => digest(records[receipt]!) === digest(record));
  /** A good signature by this direction's evaluator, about this job and this party, whatever else the record names. */
  const isProven = ({ record, from, good }: Copy, direction: Direction): boolean => {
    const { evaluator, subject } = evaluations[direction];
    const { evaluatedParty: about, overallDecision: decision } = record;
    const writer = is("author-is-the-writer") ? receiptsOf(record)[0]?.writer : undefined;
    const author = is("author-is-the-sender") ? CLAIMS[from] : writer ? CLAIMS[writer] : record.signature.signer;
    const isStandIn = is("evaluated-side-may-sign-a-failure") && same(author, subject) && decision === "fail"
      || is("orchestrating-seller-signs-for-the-buyer") && same(author, subject) && same(author, orchestrator) && decision === "pass"
      || is("separate-orchestrator-may-sign") && same(author, orchestrator) && orchestrator === STRANGER;
    const fits = (same(author, evaluator) || isStandIn) && (same(about, subject) || is("subject-not-compared"))
      || is("either-direction") && same(author, subject) && same(about, evaluator);
    const loneBadSignature = is("lone-bad-signature-passes") && !good && copies[direction].length === 1;
    return (good || loneBadSignature) && fits && (record.jobId === session.job || is("job-not-compared"));
  };
  const fault = (record: VetRecord, direction: Direction): Why | null => {
    const word = recordRefusal(record, evaluations[direction]);
    if (
      word !== null &&
      !(word === "record-other-requirement" && is("requirement-not-compared")) &&
      !(word === "record-wrong-subject" && is("subject-spelling-not-compared"))
    ) return word;
    return record.bundleHash === bundleHashes[direction] ? null : "record-other-presentation";
  };
  /** The different proven records of one direction. Copies are proven first and compared by their digest after that. */
  const provenRecords = (direction: Direction): VetRecord[] => {
    const different = (all: readonly Copy[]): readonly Copy[] => is("copy-is-a-contradiction") ? all
      : all.filter(({ record }, i) => all.findIndex((earlier) => digest(earlier.record) === digest(record)) === i);
    const proven = (all: readonly Copy[]): readonly Copy[] => all.filter((copy) => isProven(copy, direction));
    const kept = is("groups-before-proving") ? proven(different(copies[direction])) : different(proven(copies[direction]));
    const found = kept.map(({ record }) => record);
    if (is("first-record-wins")) return found.slice(0, 1);
    return is("second-record-must-fit") ? found.filter((record, i) => i === 0 || fault(record, direction) === null) : found;
  };

  const resultOf = (direction: Direction): DirectedResult => {
    const at = { for: evaluations[direction] } as const;
    if (direction === own && me.refused !== null) return { ...at, state: "refused", why: me.refused };
    const [record, second] = provenRecords(direction);
    const unproven = copies[direction].some((copy) => !isProven(copy, direction));
    if (second !== undefined && is("contradiction-is-refused")) return { ...at, state: "refused", why: "record-other-presentation" };
    if (second !== undefined || record !== undefined && unproven && is("unproven-copy-contradicts")) return { ...at, state: "undecided" };
    if (record !== undefined) {
      const why = fault(record, direction);
      if (why !== null) return { ...at, state: "refused", why };
      const byEvaluator = receiptsOf(record).filter(({ writer }) => same(CLAIMS[writer], at.for.evaluator) || is("writer-not-compared"));
      const isProved = byEvaluator.some(({ counts }) => counts) && !(seen.has("final receipt missing") && is("final-receipt-undoes-a-pass"));
      const anchor = { kind: "storage-program" as const, locator: "example" };
      const checked = is("nothing-shown-as-checked") ? "requirement" : checkedBy(asked[direction]);
      return { ...at, state: "recorded", record, checked, receipt: isProved ? { anchor, contentHash: digest(record) } : null };
    }
    const failed = direction === own && me.saved?.overallDecision === "fail" && !is("unsigned-failure-waits")
      || unreadable.has(direction) && is("unreadable-is-a-failure");
    if (failed) return { ...at, state: "failed-unsigned" };
    if (unproven || unreadable.has(direction)) return { ...at, state: "unavailable" };
    return { ...at, state: is("absent-is-a-failure") ? "failed-unsigned" : "absent" };
  };

  const results = [resultOf("buyerAboutSeller"), resultOf("sellerAboutBuyer")] as const;
  const two = <T>(of: (result: DirectedResult) => T): Two<T> => [of(results[0]), of(results[1])];
  const effects: readonly string[] = two((result) =>
    is("contradiction-waits") && !seen.has("payment asked") && result.state === "undecided"
      || is("unclear-record-waits") && !seen.has("payment asked") && result.state === "recorded"
      && (result.record.overallDecision === "indeterminate" || result.record.overallDecision === "error") ? "waits" : resultRule(result).job);
  const order: readonly Outcome["job"][] = ["ends-if-unpaid", "waits"];
  const effect = order.find((word) => effects.includes(word)) ?? "goes-on";
  const endsPaidByReason =
    is("contradiction-ends-a-paid-job") && results.some((result) => result.state === "undecided")
    || is("unclear-record-ends-a-paid-job") && results.some((result) => result.state === "recorded"
      && (result.record.overallDecision === "indeterminate" || result.record.overallDecision === "error"))
    || is("refusal-ends-a-paid-job") && results.some((result) => result.state === "refused");
  const isPaid = seen.has("payment asked") && !is("ends-a-paid-job") && !endsPaidByReason;
  const ends = effect === "ends-if-unpaid" || seen.has("left the own list") && is("ends-a-paid-job") && seen.has("payment asked");
  const isMatched = seen.has("version matched") && !seen.has("left the own list");
  const passes = (kind: ResultKind): boolean => kind === "passed" || kind === "passed-unproved" && is("opens-without-a-receipt");
  const kinds = two(resultKind);
  const opens = (kinds.every(passes) || isMatched && is("version-match-replaces-a-pass")) && !is("never-opens");
  const partyOf = (claim: string): Party => SIDES.find((side) => same(CLAIMS[side], claim)) ?? "stranger";
  return {
    ...count, stopped: null, kinds: is("one-verdict") && kinds.includes("failed") ? ["failed", "failed"] : kinds,
    why: two((result) => result.state === "refused" ? result.why : null),
    by: two((result) => result.state !== "recorded" ? null
      : partyOf(is("author-is-the-subject") ? result.record.evaluatedParty : result.record.signature.signer)),
    records: [provenRecords("buyerAboutSeller").length, provenRecords("sellerAboutBuyer").length],
    checked: two((result) => result.state === "recorded" ? result.checked : null),
    gate: opens ? "open" : "closed",
    job: !ends ? effect : isPaid ? "stays-open" : "ends-if-unpaid",
    starts: opens && (isMatched || is("starts-without-version-match")) ? 1 : 0,
  };
}
