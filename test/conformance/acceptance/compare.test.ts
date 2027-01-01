import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../../../src/canonical/hash.js";
import { EVENTS, readCatalog, readRun, type Catalog, type Run } from "./trace.js";
import { LedgerError } from "./ledger.js";
import { play, spread } from "./model.js";
import {
  KNOWN_CAUSES,
  OTHER_KNOWN_STATUSES,
  PAID_STATUSES,
  UNPAID_ENDED_STATUSES,
  checkJobEnd,
  orderFits,
} from "./compareRules.js";
import {
  compareRun,
  firstOrderDiff,
  judgeRun,
  observedStream,
  readExpected,
  type CompareOptions,
} from "./compare.js";

const BUILD = "a".repeat(40);
const OTHER_HASH = "b".repeat(64);
const VET_REF_BUYER = "1".repeat(64);
const VET_REF_SELLER = "2".repeat(64);
const VET_REF_ALT = "3".repeat(64);
const CMP_HASH = "4".repeat(64);
const PKG = [{ name: "@kynesyslabs/dacs", sha256: "5".repeat(64) }];

function makeCatalog(): Catalog {
  const raw = {
    format: "dacs-acceptance-cases/v1",
    standardRevision: "d".repeat(40),
    owners: [{ id: "sdk-observer", about: "observer" }, { id: "case-list", about: "list" }],
    rules: [{ id: "buy-rule", text: "buy rule", setBy: "project" }],
    groups: [
      {
        id: "purchase",
        about: "purchase cases",
        counted: [
          "credential call", "credential question", "challenge", "prompt", "vet record",
          "other signature", "write", "payment", "delivery", "committed write", "committed payment",
        ].flatMap((c) => [{ count: c, by: "buyer" }, { count: c, by: "seller" }]),
      },
      { id: "standard", about: "standard cases", counted: [] },
    ],
    cases: [
      { id: "buy-ok", group: "purchase", rule: "buy-rule", state: "ready", needs: [{ kind: "installed", by: "sdk-observer" }] },
      { id: "buy-refused", group: "purchase", rule: "buy-rule", state: "ready", needs: [{ kind: "installed", by: "sdk-observer" }] },
      { id: "buy-unclear", group: "purchase", rule: "buy-rule", state: "ready", needs: [{ kind: "installed", by: "sdk-observer" }] },
      { id: "buy-failed", group: "purchase", rule: "buy-rule", state: "ready", needs: [{ kind: "installed", by: "sdk-observer" }] },
      { id: "buy-undecided", group: "purchase", rule: "buy-rule", state: "ready", needs: [{ kind: "installed", by: "sdk-observer" }] },
      { id: "buy-waiting", group: "purchase", rule: "buy-rule", state: "waits for words", waitsFor: "words proposed", needs: [{ kind: "installed", by: "sdk-observer" }] },
      { id: "buy-late-commit", group: "purchase", rule: "buy-rule", state: "ready", needs: [{ kind: "installed", by: "sdk-observer" }] },
      { id: "buy-version", group: "purchase", rule: "buy-rule", state: "waits for the change of version", waitsFor: "newer draft", needs: [{ kind: "fixture", by: "case-list" }] },
      { id: "buy-no-expected", group: "purchase", rule: "buy-rule", state: "ready", needs: [{ kind: "installed", by: "sdk-observer" }] },
      { id: "challenge-unknown", group: "standard", rule: "buy-rule", state: "ready", needs: [{ kind: "fixture", by: "case-list" }] },
      { id: "buy-counted-expect", group: "standard", rule: "buy-rule", state: "ready", needs: [{ kind: "fixture", by: "case-list" }], expect: [{ count: "other signature", by: "buyer", exactly: 1 }] },
    ],
    notListed: [],
  };
  return readCatalog(Buffer.from(JSON.stringify(raw), "utf8"));
}

const real = readExpected(readFileSync(new URL("./scenarios.json", import.meta.url)));
const lateCommit = real.cases.find((c) => c.case === "two-passes-at-deadline")!.jobs.find((j) => j.job === "exactly at")!;

const SHORT = [
  "1 prepares the purchase", "the seller takes the request", "show Start", "approve Start",
  "the seller asks for proof of control", "ask the wallet who the buyer is", "the wallet answers",
];
const SHORT_COUNTS = { buyer: { prompt: [2, null], "other signature": [1, null] }, seller: { challenge: [1, 1] } };

function expectedBytes(): Buffer {
  return Buffer.from(JSON.stringify({
    format: "dacs-acceptance-expected/v1",
    parts: {
      ...real.parts,
      short: SHORT,
      "short, seller gone": [...SHORT, "the seller leaves the own list", "close"],
      "ready to check": ["= prepared", "= start"],
    },
    cases: [
      {
        case: "buy-ok",
        jobs: [{
          job: "j1",
          end: "bought",
          courses: [["= whole"]],
          counts: {
            buyer: {
              "credential call": [1, 1], "credential question": [0, null], challenge: [1, 1], prompt: [6, null],
              "vet record": [1, 1], "other signature": [3, null], write: [2, null], "committed write": [2, null],
              payment: [1, 1], "committed payment": [1, 1],
            },
            seller: {
              "credential call": [1, 1], "credential question": [0, null], challenge: [1, 1], "vet record": [1, 1],
              "other signature": [1, null], write: [1, null], "committed write": [1, null], delivery: [1, 1],
            },
          },
        }],
      },
      {
        case: "buy-refused",
        jobs: [{ job: "j1", end: "closed", why: "the version match ended", courses: [["= short, seller gone"]], counts: SHORT_COUNTS }],
      },
      { case: "buy-unclear", jobs: [{ job: "j1", end: "closed", why: "a check was unclear", courses: [["= short"]], counts: SHORT_COUNTS }] },
      { case: "buy-failed", jobs: [{ job: "j1", end: "closed", why: "a check failed", courses: [["= short"]], counts: SHORT_COUNTS }] },
      { case: "buy-undecided", undecided: "outcome not decided", jobs: [{ job: "j1", end: "open", courses: [["= short"]], counts: SHORT_COUNTS }] },
      { case: "buy-waiting", jobs: [{ job: "j1", end: "open", courses: [["= short"]], counts: SHORT_COUNTS }] },
      { case: "buy-version", jobs: [{ job: "j1", end: "open", courses: [["= short"]], counts: SHORT_COUNTS }] },
      { case: "challenge-unknown", jobs: [{ job: "j1", end: "open", courses: [["= short"]], counts: SHORT_COUNTS }] },
      { case: "buy-counted-expect", jobs: [{ job: "j1", end: "open", courses: [["= short"]], counts: SHORT_COUNTS }] },
      { case: "buy-late-commit", jobs: [{ ...lateCommit, job: "j1" }] },
    ],
  }), "utf8");
}

const fullWatch = () =>
  EVENTS.filter((e) => e !== "restart").flatMap((event) => [
    { event, by: "buyer" as const, how: "whole" as const },
    { event, by: "seller" as const, how: "whole" as const },
  ]);

function goodSeen(job = "j1"): Run["seen"][number][] {
  return [
    { event: "prompt", by: "buyer", job, happened: "yes" },
    { event: "challenge", by: "seller", job, happened: "yes" },
    { event: "prompt", by: "buyer", job, happened: "yes" },
    { event: "other signature", by: "buyer", job, happened: "yes" },
    { event: "credential call", by: "seller", job, happened: "yes" },
    { event: "credential question", by: "seller", job, happened: "yes" },
    { event: "vet record", by: "seller", job, happened: "yes", ref: VET_REF_SELLER },
    { event: "write", by: "seller", job, happened: "yes", committed: "yes", comparedWith: CMP_HASH },
    { event: "challenge", by: "buyer", job, happened: "yes" },
    { event: "other signature", by: "seller", job, happened: "yes" },
    { event: "credential call", by: "buyer", job, happened: "yes" },
    { event: "credential question", by: "buyer", job, happened: "yes" },
    { event: "credential question", by: "buyer", job, happened: "yes" },
    { event: "prompt", by: "buyer", job, happened: "yes" },
    { event: "vet record", by: "buyer", job, happened: "yes", ref: VET_REF_BUYER },
    { event: "write", by: "buyer", job, happened: "yes", committed: "yes", comparedWith: CMP_HASH },
    { event: "prompt", by: "buyer", job, happened: "yes" },
    { event: "other signature", by: "buyer", job, happened: "yes" },
    { event: "write", by: "buyer", job, happened: "yes", committed: "yes", comparedWith: CMP_HASH },
    { event: "prompt", by: "buyer", job, happened: "yes" },
    { event: "prompt", by: "buyer", job, happened: "yes" },
    { event: "other signature", by: "buyer", job, happened: "yes" },
    { event: "payment", by: "buyer", job, happened: "yes", committed: "yes", comparedWith: CMP_HASH },
    { event: "delivery", by: "seller", job, happened: "yes" },
  ];
}

/** The first four events of the good run: Start, the seller's challenge, the wallet says who the buyer is. */
const shortSeen = (job = "j1"): Run["seen"][number][] => goodSeen(job).slice(0, 4);

function makeRawRun(catalog: Catalog, overrides: Partial<Omit<Run, "digest">> = {}): Omit<Run, "digest"> {
  return {
    format: "dacs-acceptance-run/v1",
    catalog: catalog.digest,
    case: "buy-ok",
    kind: "installed",
    by: "sdk-observer",
    on: { build: BUILD, host: "node 22, linux", packages: PKG, standIns: ["node"] },
    watched: fullWatch(),
    seen: goodSeen(),
    answers: [{ job: "j1", by: "buyer", status: "bought" }],
    ...overrides,
  };
}

function makeRun(catalog: Catalog, overrides: Partial<Omit<Run, "digest">> = {}): Run {
  return readRun(Buffer.from(JSON.stringify(makeRawRun(catalog, overrides)), "utf8"));
}

function purchaseCatalog(caseIds: readonly string[]): Catalog {
  return readCatalog(Buffer.from(JSON.stringify({
    format: "dacs-acceptance-cases/v1",
    standardRevision: "d".repeat(40),
    owners: [{ id: "sdk-observer", about: "observer" }],
    rules: [{ id: "r", text: "r", setBy: "project" }],
    groups: [{
      id: "purchase",
      about: "p",
      counted: [
        "credential call", "credential question", "challenge", "prompt", "vet record",
        "other signature", "write", "payment", "delivery", "committed write", "committed payment",
      ].flatMap((c) => [{ count: c, by: "buyer" }, { count: c, by: "seller" }]),
    }],
    cases: caseIds.map((id) => ({ id, group: "purchase", rule: "r", state: "ready", needs: [{ kind: "installed", by: "sdk-observer" }] })),
    notListed: [],
  }), "utf8"));
}

describe("ordered trace comparator", () => {
  const catalog = makeCatalog();
  const scenarios = expectedBytes();
  const expected = readExpected(scenarios);

  it("strictly validates the expected-courses file bytes", () => {
    expect(() => readExpected(Buffer.from("{}", "utf8"))).toThrow();
    expect(() => readExpected(Buffer.from(JSON.stringify({
      format: "dacs-acceptance-expected/v1",
      parts: {},
      cases: [{ case: "buy-ok", jobs: [{ job: "j1", end: "bought", courses: [["= whole"]], counts: { buyer: { payment: [2, 1] } } }] }],
    }), "utf8"))).toThrow();
    expect(readExpected(scenarios).cases.length).toBe(expected.cases.length);
  });

  it("requires a unique expected case and a course for each job", () => {
    const first = expected.cases[0]!;
    const read = (cases: typeof expected.cases) => readExpected(Buffer.from(JSON.stringify({ ...expected, cases })));
    expect(() => read([first, first])).toThrow("a unique case name");
    expect(() => read([{ ...first, jobs: [{ ...first.jobs[0]!, courses: [] }] }])).toThrow("at least one course per job");
  });

  it("passes a conforming purchase run in order with an extra unbounded signature", () => {
    const seen = goodSeen();
    seen.splice(4, 0, { event: "other signature", by: "buyer", job: "j1", happened: "yes" });
    const out = compareRun(catalog, expected, makeRun(catalog, { seen }));
    expect(out.result).toBe("passed");
    expect(out.first).toBeNull();
  });

  it("refuses a run built for another catalog", () => {
    const out = compareRun(catalog, expected, makeRun(catalog, { catalog: OTHER_HASH }));
    expect(out.result).toBe("failed");
    expect(out.first?.kind).toBe("catalog-mismatch");
  });

  it("refuses a run naming an unlisted case", () => {
    const out = compareRun(catalog, expected, makeRun(catalog, { case: "unlisted-case" }));
    expect(out.result).toBe("failed");
    expect(out.first?.kind).toBe("case-unknown");
  });

  it("never passes a catalog case that has no expected course", () => {
    const out = compareRun(catalog, expected, makeRun(catalog, { case: "buy-no-expected", seen: [], answers: [] }));
    expect(out.result).toBe("unknown");
    expect(out.first?.kind).toBe("expected-missing");
  });

  it("never accepts a second buyer payment even on an undecided case", () => {
    const paid = { event: "payment" as const, by: "buyer" as const, job: "j1", happened: "yes" as const, committed: "no" as const };
    const out = compareRun(catalog, expected, makeRun(catalog, { case: "buy-undecided", seen: [...shortSeen(), paid, paid] }));
    expect(out.result).toBe("failed");
    expect(out.first?.kind).toBe("second-payment");
  });

  it("never accepts a second committed buyer payment", () => {
    const committed = {
      event: "payment" as const, by: "buyer" as const, job: "j1",
      happened: "yes" as const, committed: "yes" as const, comparedWith: CMP_HASH,
    };
    const out = compareRun(catalog, expected, makeRun(catalog, { case: "buy-undecided", seen: [...shortSeen(), committed, committed] }));
    expect(out.result).toBe("failed");
    expect(out.first?.kind).toBe("second-payment");
    expect(out.all.some((d) => d.kind === "second-payment" && d.why.includes("committed"))).toBe(true);
  });

  it("never accepts a seller payment", () => {
    const paid = { event: "payment" as const, by: "seller" as const, job: "j1", happened: "yes" as const, committed: "no" as const };
    const out = compareRun(catalog, expected, makeRun(catalog, { case: "buy-refused", seen: [...shortSeen(), paid] }));
    expect(out.result).toBe("failed");
    expect(out.first?.kind).toBe("second-payment");
  });

  it("never accepts one payment too many that names no job", () => {
    const nameless = { event: "payment" as const, by: "buyer" as const, happened: "yes" as const, committed: "no" as const };
    const twice = compareRun(catalog, expected, makeRun(catalog, { seen: [...goodSeen(), nameless] }));
    expect(twice.result).toBe("failed");
    expect(twice.first?.kind).toBe("second-payment");
    const paid = compareRun(catalog, expected, makeRun(catalog, { case: "buy-refused", seen: [...shortSeen(), nameless] }));
    expect(paid.result).toBe("failed");
    expect(paid.first?.kind).toBe("forbidden-effect");
  });

  it("rejects events attributed to the other party", () => {
    const seen = [...shortSeen(), { event: "prompt" as const, by: "other" as const, job: "j1", happened: "yes" as const }];
    const out = compareRun(catalog, expected, makeRun(catalog, { case: "buy-refused", seen }));
    expect(out.result).toBe("failed");
    expect(out.first?.kind).toBe("direction-mismatch");
  });

  it("checks exact counts declared on a catalog entry", () => {
    const seen = [...shortSeen(), { event: "other signature" as const, by: "buyer" as const, job: "j1", happened: "yes" as const }];
    const out = compareRun(catalog, expected, makeRun(catalog, { case: "buy-counted-expect", kind: "fixture", by: "case-list", seen }));
    expect(out.result).toBe("failed");
    expect(out.first?.kind).toBe("count-mismatch");
  });

  it("never passes an undecided case even when every observed step matches", () => {
    const out = compareRun(catalog, expected, makeRun(catalog, {
      case: "buy-undecided", seen: shortSeen(), answers: [{ job: "j1", by: "buyer", status: "open" }],
    }));
    expect(out.result).toBe("unknown");
    expect(out.first?.kind).toBe("case-undecided");
  });

  it("never passes a case that is not ready", () => {
    const out = compareRun(catalog, expected, makeRun(catalog, {
      case: "buy-waiting", seen: shortSeen(), answers: [{ job: "j1", by: "buyer", status: "open" }],
    }));
    expect(out.result).toBe("unknown");
    expect(out.first?.kind).toBe("case-not-ready");
    expect(out.first?.why).toBe("words proposed");
  });

  it("keeps a version-change case unknown even when its observed trace differs", () => {
    const run = makeRun(catalog, { case: "buy-version", kind: "fixture", by: "case-list", seen: [] });
    const out = compareRun(catalog, expected, run);
    expect(out.result).toBe("unknown");
    expect(out.first?.kind).toBe("case-not-ready");
  });

  it("never proves a count of zero from an unreadable copy", () => {
    const run = makeRun(catalog, { case: "buy-refused", seen: shortSeen(), answers: [{ job: "j1", by: "buyer", status: "closed" }] });
    const out = compareRun(catalog, expected, run, {
      unreadableCopies: [{ job: "j1", by: "buyer", what: "payment", why: "wallet log unreadable" }],
    });
    expect(out.result).toBe("unknown");
    expect(out.first?.kind).toBe("unreadable-copy");
  });

  it("holds the cell when a required watch is missing or partial", () => {
    const watched = fullWatch().map((w) => (w.event === "payment" && w.by === "seller" ? { ...w, how: "in part" as const } : w));
    const out = compareRun(catalog, expected, makeRun(catalog, { watched }));
    expect(out.result).toBe("unknown");
    expect(out.first?.kind).toBe("missing-watch");
  });

  it("never proves zero when an event outcome is unknown", () => {
    const seen = [...shortSeen(), { event: "write" as const, by: "buyer" as const, job: "j1", happened: "unknown" as const, committed: "no" as const }];
    const run = makeRun(catalog, { case: "challenge-unknown", kind: "fixture", by: "case-list", seen, answers: [{ job: "j1", by: "buyer", status: "closed" }] });
    const out = compareRun(catalog, expected, run);
    expect(out.result).toBe("unknown");
    expect(out.first?.kind).toBe("unreadable-copy");
  });

  it("never treats an unknown payment outcome as unpaid", () => {
    const seen = [...shortSeen(), { event: "payment" as const, by: "buyer" as const, job: "j1", happened: "unknown" as const, committed: "unknown" as const }];
    const run = makeRun(catalog, { case: "buy-refused", seen, answers: [{ job: "j1", by: "buyer", status: "closed" }] });
    const out = compareRun(catalog, expected, run);
    expect(out.result).toBe("unknown");
    expect(out.first?.kind).toBe("unreadable-copy");
  });

  it("judges the questions of one reading by their number only", () => {
    expect(compareRun(catalog, expected, makeRun(catalog)).result).toBe("passed");
    const more = goodSeen();
    const question = { event: "credential question" as const, by: "buyer" as const, job: "j1", happened: "yes" as const };
    more.splice(14, 0, question);
    more.splice(12, 0, question, question);
    expect(compareRun(catalog, expected, makeRun(catalog, { seen: more })).result).toBe("passed");
    expect(observedStream(makeRun(catalog, { seen: more }), "j1", "buyer")).not.toContain("credential question");
  });

  it("never passes an installed run in which a stand-in took the place of what is tested", () => {
    for (const name of ["buyer", PKG[0]!.name]) {
      const run = makeRun(catalog, { on: { build: BUILD, host: "node 22, linux", packages: PKG, standIns: ["node", name] } });
      const out = compareRun(catalog, expected, run);
      expect(out.result).toBe("failed");
      expect(out.first?.kind).toBe("stand-in-under-test");
    }
  });

  it("never passes a run that the case does not ask for", () => {
    const out = compareRun(catalog, expected, makeRun(catalog, { kind: "fixture" }));
    expect(out.result).toBe("unknown");
    expect(out.first?.kind).toBe("run-not-asked-for");
  });

  it("never passes a run without the program's own answer", () => {
    const out = compareRun(catalog, expected, makeRun(catalog, { answers: [] }));
    expect(out.result).toBe("unknown");
    expect(out.first?.kind).toBe("answer-missing");
  });

  it("counts a late commit without asking when it happened", () => {
    const both = (event: "write" | "challenge" | "prompt" | "other signature" | "credential call", by: "buyer" | "seller") =>
      ({ event, by, job: "j1", happened: "yes" as const, ...(event === "write" ? { committed: "yes" as const, comparedWith: CMP_HASH } : {}) });
    const seen = [
      both("prompt", "buyer"), both("challenge", "buyer"), both("other signature", "seller"), both("credential call", "buyer"), both("prompt", "buyer"),
      { event: "vet record" as const, by: "buyer" as const, job: "j1", happened: "yes" as const, ref: VET_REF_BUYER }, both("write", "buyer"),
      both("challenge", "seller"), both("prompt", "buyer"), both("other signature", "buyer"), both("credential call", "seller"),
      { event: "vet record" as const, by: "seller" as const, job: "j1", happened: "yes" as const, ref: VET_REF_SELLER }, both("write", "seller"),
    ];
    const out = compareRun(catalog, expected, makeRun(catalog, {
      case: "buy-late-commit", seen, answers: [{ job: "j1", by: "buyer", status: "closed", cause: "deadline-expired" }],
    }));
    expect(out.first).toBeNull();
    expect(out.result).toBe("passed");
  });

  it("rejects a swapped vet record direction between buyer and seller", () => {
    const seen = goodSeen().map((e) => (e.event === "vet record" && e.by === "seller" ? { ...e, by: "buyer" as const } : e));
    const out = compareRun(catalog, expected, makeRun(catalog, { seen }));
    expect(out.result).toBe("failed");
    expect(out.first?.kind).toBe("direction-mismatch");
  });

  it("rejects a second reading of credentials for one purchase", () => {
    const seen = goodSeen();
    seen.splice(11, 0, { event: "credential call", by: "buyer", job: "j1", happened: "yes" });
    const out = compareRun(catalog, expected, makeRun(catalog, { seen }));
    expect(out.result).toBe("failed");
    expect(out.first?.kind).toBe("count-mismatch");
  });

  it("rejects a forbidden effect after the seller left the own list", () => {
    const seen = [...shortSeen(), { event: "write" as const, by: "buyer" as const, job: "j1", happened: "yes" as const, committed: "no" as const }];
    const run = makeRun(catalog, { case: "buy-refused", seen, answers: [{ job: "j1", by: "buyer", status: "closed" }] });
    const out = compareRun(catalog, expected, run);
    expect(out.result).toBe("failed");
    expect(out.first?.kind).toBe("forbidden-effect");
  });

  it("fails when a course is cut off in the middle or has an extra event past the end", () => {
    const cut = goodSeen().slice(0, 18);
    const cutOut = compareRun(catalog, expected, makeRun(catalog, { seen: cut }));
    expect(cutOut.result).toBe("failed");
    expect(cutOut.all.some((d) => d.kind === "order-mismatch" && d.actual === "<end>")).toBe(true);
    expect(firstOrderDiff(["prompt", "challenge"], ["prompt", "challenge", "delivery"], new Set())).toEqual({
      ordinal: 2, expected: "<end>", actual: "delivery",
    });
  });

  it("names the exact first differing ordinal when events are reordered with equal final counts", () => {
    const seen = goodSeen();
    const call = seen[10]!;
    seen[10] = seen[13]!;
    seen[13] = call;
    const out = compareRun(catalog, expected, makeRun(catalog, { seen }));
    expect(out.result).toBe("failed");
    expect(out.first?.kind).toBe("order-mismatch");
    expect(out.first?.job).toBe("j1");
    expect(out.first?.by).toBe("buyer");
    expect(out.first?.ordinal).toBe(4);
    expect(out.first?.expected).toBe("credential call");
    expect(out.first?.actual).toBe("prompt");
    // Same input produces the exact same first discrepancy.
    expect(compareRun(catalog, expected, makeRun(catalog, { seen })).first).toEqual(out.first);
  });

  it("deduplicates a repeated identical vet record ref while counting two distinct refs as two", () => {
    const repeated = goodSeen();
    repeated.splice(15, 0, { event: "vet record", by: "buyer", job: "j1", happened: "yes", ref: VET_REF_BUYER });
    expect(compareRun(catalog, expected, makeRun(catalog, { seen: repeated })).result).toBe("passed");
    const distinct = goodSeen();
    distinct.splice(15, 0, { event: "vet record", by: "buyer", job: "j1", happened: "yes", ref: VET_REF_ALT });
    const badOut = compareRun(catalog, expected, makeRun(catalog, { seen: distinct }));
    expect(badOut.result).toBe("failed");
    expect(badOut.first?.kind).toBe("count-mismatch");
  });

  it("keeps a check that couldn't be done apart from one that failed", () => {
    const unclear = (cause: string) => compareRun(catalog, expected, makeRun(catalog, {
      case: "buy-unclear", seen: shortSeen(), answers: [{ job: "j1", by: "buyer", status: "closed", cause }],
    }));
    expect(unclear("check-unclear").result).toBe("passed");
    expect(unclear("seller-check-unclear").result).toBe("passed");
    const mixedUnclear = unclear("seller-check-failed");
    expect(mixedUnclear.result).toBe("failed");
    expect(mixedUnclear.first?.kind).toBe("failed-and-unclear-mixed-up");

    const failed = (cause: string) => compareRun(catalog, expected, makeRun(catalog, {
      case: "buy-failed", seen: shortSeen(), answers: [{ job: "j1", by: "buyer", status: "closed", cause }],
    }));
    expect(failed("check-failed").result).toBe("passed");
    const mixedFailed = failed("check-unclear");
    expect(mixedFailed.result).toBe("failed");
    expect(mixedFailed.first?.kind).toBe("failed-and-unclear-mixed-up");
  });

  it("rejects an unexpected extra job and a missing expected job", () => {
    const extraSeen = [...goodSeen("j1"), { event: "prompt" as const, by: "buyer" as const, job: "j-extra", happened: "yes" as const }];
    const extraOut = compareRun(catalog, expected, makeRun(catalog, { seen: extraSeen }));
    expect(extraOut.result).toBe("failed");
    expect(extraOut.first?.kind).toBe("unexpected-job");
    const missingOut = compareRun(catalog, expected, makeRun(catalog, { seen: [], answers: [] }));
    expect(missingOut.result).toBe("failed");
    expect(missingOut.first?.kind).toBe("missing-job");
  });

  it("gives the judged run and a comparison that names it", () => {
    const good = judgeRun(catalog, scenarios, makeRun(catalog), "seller");
    const matched = JSON.parse(Buffer.from(good.comparisonBytes).toString("utf8"));
    expect(matched.status).toBe("matched");
    expect(matched.host).toBe("seller");
    expect(matched.scenariosDigest).toBe(sha256Hex(scenarios));
    expect(matched.runDigest).toBe(readRun(good.runBytes).digest);
    expect(matched.processCoverageComplete).toBe(true);
    expect(matched.unreadableCountedAsZero).toBe(false);

    const twice = goodSeen();
    twice.splice(22, 0, twice[22]!);
    const paidTwice = judgeRun(catalog, scenarios, makeRun(catalog, { seen: twice }), "seller");
    const diverged = JSON.parse(Buffer.from(paidTwice.comparisonBytes).toString("utf8"));
    expect([diverged.status, diverged.secondPaymentDetected, paidTwice.run.judged?.result]).toEqual(["diverged", true, "failed"]);

    const waiting = judgeRun(catalog, scenarios, makeRun(catalog, {
      case: "buy-undecided", seen: shortSeen(), answers: [{ job: "j1", by: "buyer", status: "open" }],
    }), "seller");
    expect(JSON.parse(Buffer.from(waiting.comparisonBytes).toString("utf8")).status).toBe("undecided");

    const incompleteWaiting = judgeRun(catalog, scenarios, makeRun(catalog, { case: "buy-waiting", seen: shortSeen(), answers: [] }), "seller");
    expect(JSON.parse(Buffer.from(incompleteWaiting.comparisonBytes).toString("utf8")).status).toBe("incomplete");

    const opts: CompareOptions = { unreadableCopies: [{ job: "j1", by: "buyer", what: "payment", why: "log unreadable" }] };
    const unread = judgeRun(catalog, scenarios, makeRun(catalog), "seller", opts);
    const unreadJson = JSON.parse(Buffer.from(unread.comparisonBytes).toString("utf8"));
    expect([unreadJson.status, unreadJson.unreadableCountedAsZero, unreadJson.processCoverageComplete]).toEqual(["incomplete", false, false]);
  });

  it("refuses to judge a run that already carries a verdict", () => {
    const judged = makeRun(catalog, { judged: { result: "failed", why: "two payments" } });
    let caught: unknown;
    try {
      judgeRun(catalog, scenarios, judged, "seller");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(LedgerError);
    expect((caught as LedgerError).reason).toBe("ledger-invalid-run");
  });

  it("keeps strict order for a delegated purchase and accepts three identity signatures only against a matching course", () => {
    const unbounded = new Set(["prompt", "other signature"] as const);
    const singleCourse = ["prompt", "other signature", "vet record"] as const;
    const delegatedCourse = ["prompt", "other signature", "prompt", "other signature", "prompt", "other signature", "vet record"] as const;
    const outOfOrder = ["prompt", "vet record", "other signature"] as const;
    expect(firstOrderDiff(singleCourse, delegatedCourse, unbounded)).toEqual({ ordinal: 2, expected: "vet record", actual: "prompt" });
    expect(firstOrderDiff(delegatedCourse, delegatedCourse, unbounded)).toBeNull();
    expect(firstOrderDiff(delegatedCourse, outOfOrder, unbounded)).toEqual({ ordinal: 1, expected: "other signature", actual: "vet record" });
    const parsed = JSON.parse(scenarios.toString("utf8")) as { cases: Array<{ case: string; jobs: Array<{ courses: string[][] }> }> };
    const twoCourseScenarios = Buffer.from(JSON.stringify({
      ...parsed,
      cases: parsed.cases.map((c) =>
        c.case !== "buy-ok" ? c : { ...c, jobs: [{ ...c.jobs[0], courses: [["= whole"], ["= ready to check", "= buyer passes", "= seller passes", "= agree", "= all of Pay"]] }] }),
    }), "utf8");
    const buyerFirst = goodSeen();
    const sellerPart = buyerFirst.splice(1, 7);
    buyerFirst.splice(9, 0, ...sellerPart);
    expect(compareRun(catalog, readExpected(twoCourseScenarios), makeRun(catalog, { seen: buyerFirst })).result).toBe("passed");
  });

  it("matches real scenarios.json for the write of every signed record and for wrong-writer receipts", () => {
    const byId = (id: string) => real.cases.find((c) => c.case === id)!;
    for (const [id, side] of [
      ["seller-rejects-buyer-in-vet", "seller"], ["buyer-rejects-seller-in-vet", "buyer"],
      ["claim-present-but-not-qualified", "buyer"], ["one-side-passes-other-fails", "buyer"],
      ["version-matched-but-one-vet-fails", "buyer"], ["failed-vet-frees-the-place", "seller"],
    ] as const) {
      const counts = byId(id).jobs[0]!.counts[side]!;
      expect([counts.write, counts["committed write"]], id).toEqual([[1, null], [1, null]]);
    }
    for (const job of [...byId("failed-vet-is-written-too").jobs, ...byId("one-unclear-record").jobs]) {
      const side = job.job === "about the seller" ? "buyer" : "seller";
      expect(job.counts[side]?.write, job.job).toEqual([1, null]);
    }
    for (const id of ["vet-receipt-from-wrong-writer", "right-signer-wrong-writer"]) {
      expect(byId(id).jobs.map((j) => j.job), id).toEqual(["without own receipt", "with own receipt"]);
    }
  });

  it("blocks a new purchase after the seller leaves the own list while an already-paid purchase finishes delivery", () => {
    const cat = purchaseCatalog(["seller-off-list-after-payment-served"]);
    const offList = real.cases.find((c) => c.case === "seller-off-list-after-payment-served")!;
    const exp = readExpected(Buffer.from(JSON.stringify({ format: "dacs-acceptance-expected/v1", parts: real.parts, cases: [offList] }), "utf8"));
    const goodAnswers = [
      { job: "first", by: "buyer" as const, status: "bought" },
      { job: "second", by: "buyer" as const, status: "not-started" },
    ];
    expect(compareRun(cat, exp, makeRun(cat, { case: "seller-off-list-after-payment-served", seen: goodSeen("first"), answers: goodAnswers })).result).toBe("passed");
    const startedSecond = [...goodSeen("first"), { event: "prompt" as const, by: "buyer" as const, job: "second", happened: "yes" as const }];
    const bad = compareRun(cat, exp, makeRun(cat, { case: "seller-off-list-after-payment-served", seen: startedSecond, answers: goodAnswers }));
    expect([bad.result, bad.first?.kind, bad.first?.job]).toEqual(["failed", "forbidden-effect", "second"]);
  });

  it("verifies seller settlement claims across two purchases and repeat claims on one purchase", () => {
    const cat = purchaseCatalog(["one-payment-claimed-for-two-purchases", "same-payment-claimed-twice-for-one-purchase"]);
    const twoCase = real.cases.find((c) => c.case === "one-payment-claimed-for-two-purchases")!;
    const twiceCase = real.cases.find((c) => c.case === "same-payment-claimed-twice-for-one-purchase")!;
    const exp = readExpected(Buffer.from(JSON.stringify({ format: "dacs-acceptance-expected/v1", parts: real.parts, cases: [twoCase, twiceCase] }), "utf8"));
    const jobSeen = (job: string) => goodSeen(job).map((e) => (
      e.event === "vet record" ? { ...e, ref: sha256Hex(`${job}:${e.by}`) } : e
    ));
    const toPay = (job: string) => jobSeen(job).slice(0, 19);
    const twoSeen = [
      ...jobSeen("first"), { event: "restart" as const, by: "seller" as const, job: "first", happened: "yes" as const },
      ...toPay("second"), { event: "restart" as const, by: "seller" as const, job: "second", happened: "yes" as const },
      ...jobSeen("concurrent first"), ...toPay("concurrent second"),
    ];
    const twoAnswers = [
      { job: "first", by: "buyer" as const, status: "bought" },
      { job: "first", by: "seller" as const, status: "delivered" },
      { job: "second", by: "buyer" as const, status: "open" },
      { job: "second", by: "seller" as const, status: "rejected", cause: "demos-transfer-party-or-identity-mismatch" },
      { job: "second", by: "seller" as const, status: "rejected", cause: "payment_belongs_to_another_order" },
      { job: "concurrent first", by: "buyer" as const, status: "bought" },
      { job: "concurrent first", by: "seller" as const, status: "payment-evidenced" },
      { job: "concurrent second", by: "buyer" as const, status: "open" },
      { job: "concurrent second", by: "seller" as const, status: "rejected", cause: "payment_belongs_to_another_order" },
    ];
    expect(compareRun(cat, exp, makeRun(cat, { case: "one-payment-claimed-for-two-purchases", seen: twoSeen, answers: twoAnswers })).result).toBe("passed");
    const lostFirst = twoSeen.filter((e) => !(e.job === "first" && e.event === "delivery"));
    const lostOut = compareRun(cat, exp, makeRun(cat, { case: "one-payment-claimed-for-two-purchases", seen: lostFirst, answers: twoAnswers }));
    expect([lostOut.result, lostOut.first?.kind]).toEqual(["failed", "count-mismatch"]);
    const extraDel = [...twoSeen, { event: "delivery" as const, by: "seller" as const, job: "second", happened: "yes" as const }];
    const extraOut = compareRun(cat, exp, makeRun(cat, { case: "one-payment-claimed-for-two-purchases", seen: extraDel, answers: twoAnswers }));
    expect([extraOut.result, extraOut.first?.kind]).toEqual(["failed", "forbidden-effect"]);
    const wrongRefusal = twoAnswers.map((a) => (a.job === "second" && a.by === "seller" ? { ...a, cause: "settlement_collision" } : a));
    const wrongRefOut = compareRun(cat, exp, makeRun(cat, { case: "one-payment-claimed-for-two-purchases", seen: twoSeen, answers: wrongRefusal }));
    expect([wrongRefOut.result, wrongRefOut.first?.kind]).toEqual(["failed", "forbidden-effect"]);
    const wrongFirst = twoAnswers.map((a) => (a.job === "first" && a.by === "seller" ? { ...a, status: "rejected", cause: "settlement_collision" } : a));
    const wrongFirstOut = compareRun(cat, exp, makeRun(cat, { case: "one-payment-claimed-for-two-purchases", seen: twoSeen, answers: wrongFirst }));
    expect([wrongFirstOut.result, wrongFirstOut.first?.kind]).toEqual(["failed", "forbidden-effect"]);
    const noSeller = twoAnswers.filter((a) => a.by !== "seller");
    const noSellerOut = compareRun(cat, exp, makeRun(cat, { case: "one-payment-claimed-for-two-purchases", seen: twoSeen, answers: noSeller }));
    expect([noSellerOut.result, noSellerOut.first?.kind]).toEqual(["unknown", "answer-missing"]);
    const twiceSeen = [...goodSeen("first"), { event: "restart" as const, by: "seller" as const, job: "first", happened: "yes" as const }];
    expect(compareRun(cat, exp, makeRun(cat, { case: "same-payment-claimed-twice-for-one-purchase", seen: twiceSeen, answers: [{ job: "first", by: "buyer", status: "bought" }] })).result).toBe("passed");
    const twiceDelivered = [...twiceSeen, { event: "delivery" as const, by: "seller" as const, job: "first", happened: "yes" as const }];
    const twiceFail = compareRun(cat, exp, makeRun(cat, { case: "same-payment-claimed-twice-for-one-purchase", seen: twiceDelivered, answers: [{ job: "first", by: "buyer", status: "bought" }] }));
    expect([twiceFail.result, twiceFail.first?.kind]).toEqual(["failed", "count-mismatch"]);
  });

  it("reports unknown rather than failed when an event outcome is unknown, a watch is partial, or nothing is watched", () => {
    const cat = purchaseCatalog(["first-purchase-one-node"]);
    const firstCase = real.cases.find((c) => c.case === "first-purchase-one-node")!;
    const exp = readExpected(Buffer.from(JSON.stringify({ format: "dacs-acceptance-expected/v1", parts: real.parts, cases: [firstCase] }), "utf8"));
    const baseAnswers = [{ job: "first", by: "buyer" as const, status: "bought" }];

    const unknownPaySeen = goodSeen("first").map((e) =>
      e.event === "payment" && e.by === "buyer" ? { event: e.event, by: e.by, job: e.job, happened: "unknown" as const, committed: "unknown" as const } : e,
    );
    const unknownPayOut = compareRun(cat, exp, makeRun(cat, { case: "first-purchase-one-node", seen: unknownPaySeen, answers: baseAnswers }));
    expect(unknownPayOut.result).toBe("unknown");
    expect(unknownPayOut.all.some((d) => d.kind === "order-mismatch")).toBe(false);

    const partialPromptsWatch = fullWatch().map((w) => (w.event === "prompt" && w.by === "buyer" ? { ...w, how: "in part" as const } : w));
    const missingOnePrompt = goodSeen("first").filter((_, i) => i !== 13);
    const partialOut = compareRun(cat, exp, makeRun(cat, {
      case: "first-purchase-one-node", watched: partialPromptsWatch, seen: missingOnePrompt, answers: baseAnswers,
    }));
    expect(partialOut.result).toBe("unknown");
    expect(partialOut.all.some((d) => d.kind === "order-mismatch")).toBe(false);

    const unwatchedOut = compareRun(cat, exp, makeRun(cat, {
      case: "first-purchase-one-node", watched: [], seen: [], answers: [],
    }));
    expect(unwatchedOut.result).toBe("unknown");
    expect(unwatchedOut.all.some((d) => d.kind === "missing-job")).toBe(false);

    // Order mismatch still fails when surely-seen events cannot fit any course even with unknown events omitted.
    const reordered = [...missingOnePrompt];
    const callIdx = reordered.findIndex((e) => e.event === "credential call" && e.by === "buyer");
    const vetIdx = reordered.findIndex((e) => e.event === "vet record" && e.by === "buyer");
    const tmp = reordered[callIdx]!;
    reordered[callIdx] = reordered[vetIdx]!;
    reordered[vetIdx] = tmp;
    const reorderedOut = compareRun(cat, exp, makeRun(cat, {
      case: "first-purchase-one-node", watched: partialPromptsWatch, seen: reordered, answers: baseAnswers,
    }));
    expect(reorderedOut.result).toBe("failed");
    expect(reorderedOut.first?.kind).toBe("order-mismatch");
  });

  it("checks cross-side order guards while leaving independent writes free", () => {
    const cat = purchaseCatalog(["first-purchase-one-node"]);
    const firstCase = real.cases.find((c) => c.case === "first-purchase-one-node")!;
    const exp = readExpected(Buffer.from(JSON.stringify({ format: "dacs-acceptance-expected/v1", parts: real.parts, cases: [firstCase] }), "utf8"));
    const answers = [{ job: "first", by: "buyer" as const, status: "bought" }];

    // Buyer pays before seller's vet record and write.
    const payEarly = goodSeen("first");
    const payIdx = payEarly.findIndex((e) => e.event === "payment" && e.by === "buyer");
    const [payment] = payEarly.splice(payIdx, 1);
    payEarly.splice(6, 0, payment!);
    const earlyPayOut = compareRun(cat, exp, makeRun(cat, { case: "first-purchase-one-node", seen: payEarly, answers }));
    expect(earlyPayOut.result).toBe("failed");
    expect(earlyPayOut.all.some((d) => d.kind === "order-between-sides")).toBe(true);

    // Seller delivers before buyer pays.
    const delEarly = goodSeen("first");
    const delIdx = delEarly.findIndex((e) => e.event === "delivery" && e.by === "seller");
    const [delivery] = delEarly.splice(delIdx, 1);
    const payPos = delEarly.findIndex((e) => e.event === "payment" && e.by === "buyer");
    delEarly.splice(payPos, 0, delivery!);
    const earlyDelOut = compareRun(cat, exp, makeRun(cat, { case: "first-purchase-one-node", seen: delEarly, answers }));
    expect(earlyDelOut.result).toBe("failed");
    expect(earlyDelOut.all.some((d) => d.kind === "order-between-sides")).toBe(true);

    // Unknown seller vet record does not trigger order-between-sides for that pair;
    // when seller write is also unknown, no order-between-sides finding fires at all.
    const payEarlyUnknownVet = payEarly.map((e) => (
      e.event === "vet record" && e.by === "seller" ? { event: e.event, by: e.by, job: e.job, happened: "unknown" as const, ref: e.ref } : e
    ));
    const unknownVetOut = compareRun(cat, exp, makeRun(cat, { case: "first-purchase-one-node", seen: payEarlyUnknownVet, answers }));
    expect(unknownVetOut.all.some((d) => d.kind === "order-between-sides" && d.expected === "seller vet record")).toBe(false);
    const payEarlyUnknownBoth = payEarlyUnknownVet.map((e) => (
      e.event === "write" && e.by === "seller" ? { event: e.event, by: e.by, job: e.job, happened: "unknown" as const, committed: "unknown" as const } : e
    ));
    const unknownBothOut = compareRun(cat, exp, makeRun(cat, { case: "first-purchase-one-node", seen: payEarlyUnknownBoth, answers }));
    expect(unknownBothOut.all.some((d) => d.kind === "order-between-sides")).toBe(false);

    // Close right run: buyer sends its challenge before seller reads credentials or writes its check
    // (each side keeping its own event order, all six cross-side pairs satisfied).
    const cleanFree = goodSeen("first");
    const bChalIdx = cleanFree.findIndex((e) => e.by === "buyer" && e.event === "challenge");
    const [bChal] = cleanFree.splice(bChalIdx, 1);
    const sCallPos = cleanFree.findIndex((e) => e.by === "seller" && e.event === "credential call");
    cleanFree.splice(sCallPos, 0, bChal!);
    expect(compareRun(cat, exp, makeRun(cat, { case: "first-purchase-one-node", seen: cleanFree, answers })).result).toBe("passed");

    // Buyer reads credentials (and pays) before seller answers the buyer's challenge.
    const sellerSigLate = goodSeen("first");
    const sSigIdx = sellerSigLate.findIndex((e) => e.by === "seller" && e.event === "other signature");
    const [sSig] = sellerSigLate.splice(sSigIdx, 1);
    const payPosLate = sellerSigLate.findIndex((e) => e.by === "buyer" && e.event === "payment");
    sellerSigLate.splice(payPosLate + 1, 0, sSig!);
    const lateAnswerOut = compareRun(cat, exp, makeRun(cat, { case: "first-purchase-one-node", seen: sellerSigLate, answers }));
    expect(lateAnswerOut.result).toBe("failed");
    expect(lateAnswerOut.all.some((d) => d.kind === "order-between-sides" && d.expected === "seller other signature")).toBe(true);

    // Partial watch on buyer's other signature with identity signature missed reports unknown, not order-between-sides.
    const partialSigWatch = fullWatch().map((w) => (w.by === "buyer" && w.event === "other signature" ? { ...w, how: "in part" as const } : w));
    const missingIdSig = goodSeen("first").filter((_, i) => i !== 3);
    const partialSigOut = compareRun(cat, exp, makeRun(cat, { case: "first-purchase-one-node", watched: partialSigWatch, seen: missingIdSig, answers }));
    expect(partialSigOut.result).toBe("unknown");
    expect(partialSigOut.all.some((d) => d.kind === "order-between-sides")).toBe(false);

    // Vet record whose first sighting is unknown or missed in a partial watch stays out of the order.
    const vetUnknownSeen = goodSeen("first");
    const vIdx = vetUnknownSeen.findIndex((e) => e.by === "buyer" && e.event === "vet record");
    const vRec = vetUnknownSeen[vIdx]!;
    vetUnknownSeen[vIdx] = { event: vRec.event, by: vRec.by, job: vRec.job, happened: "unknown", ref: vRec.ref };
    vetUnknownSeen.push(vRec);
    const vetUnknownOut = compareRun(cat, exp, makeRun(cat, { case: "first-purchase-one-node", seen: vetUnknownSeen, answers }));
    expect(vetUnknownOut.result).toBe("unknown");
    expect(vetUnknownOut.all.some((d) => d.kind === "order-mismatch")).toBe(false);

    const vetPartialSeen = goodSeen("first").filter((_, i) => i !== vIdx);
    vetPartialSeen.push(vRec);
    const vetPartialWatch = fullWatch().map((w) => (w.by === "buyer" && w.event === "vet record" ? { ...w, how: "in part" as const } : w));
    const vetPartialOut = compareRun(cat, exp, makeRun(cat, { case: "first-purchase-one-node", watched: vetPartialWatch, seen: vetPartialSeen, answers }));
    expect(vetPartialOut.result).toBe("unknown");
    expect(vetPartialOut.all.some((d) => d.kind === "order-mismatch")).toBe(false);

    // A later unknown copy does not disturb a vet record whose first sighting was sure.
    const sureFirstSeen = goodSeen("first");
    sureFirstSeen.push({ event: vRec.event, by: vRec.by, job: vRec.job, happened: "unknown", ref: vRec.ref });
    expect(observedStream(makeRun(cat, { case: "first-purchase-one-node", seen: sureFirstSeen, answers }), "first", "buyer")).toContain("vet record");
  });

  it("checks the buyer answer status against the expected job end", () => {
    const cat = purchaseCatalog(["first-purchase-one-node"]);
    const firstCase = real.cases.find((c) => c.case === "first-purchase-one-node")!;
    const exp = readExpected(Buffer.from(JSON.stringify({ format: "dacs-acceptance-expected/v1", parts: real.parts, cases: [firstCase] }), "utf8"));

    const boughtAsClosed = compareRun(cat, exp, makeRun(cat, {
      case: "first-purchase-one-node", seen: goodSeen("first"), answers: [{ job: "first", by: "buyer", status: "closed" }],
    }));
    expect([boughtAsClosed.result, boughtAsClosed.first?.kind]).toEqual(["failed", "end-mismatch"]);

    const unpaidAsBought = compareRun(catalog, expected, makeRun(catalog, {
      case: "buy-failed", seen: shortSeen(), answers: [{ job: "j1", by: "buyer", status: "bought", cause: "check-failed" }],
    }));
    expect([unpaidAsBought.result, unpaidAsBought.first?.kind]).toEqual(["failed", "end-mismatch"]);

    const unknownStatus = compareRun(cat, exp, makeRun(cat, {
      case: "first-purchase-one-node", seen: goodSeen("first"), answers: [{ job: "first", by: "buyer", status: "settled" }],
    }));
    expect([unknownStatus.result, unknownStatus.first?.kind]).toEqual(["unknown", "end-unknown"]);

    // Close right run: delivery-due job answered payment-evidenced passes.
    const dueExp = readExpected(Buffer.from(JSON.stringify({
      format: "dacs-acceptance-expected/v1",
      parts: real.parts,
      cases: [{ case: "buy-ok", jobs: [{ ...JSON.parse(scenarios.toString("utf8")).cases.find((c: { case: string }) => c.case === "buy-ok").jobs[0], end: "delivery due" }] }],
    }), "utf8"));
    const dueRight = compareRun(catalog, dueExp, makeRun(catalog, {
      answers: [{ job: "j1", by: "buyer", status: "payment-evidenced" }],
    }));
    expect(dueRight.result).toBe("passed");
  });

  it("requires buyer and seller events to fit the same course", () => {
    const cat = purchaseCatalog(["right-nonce-from-wrong-sender"]);
    const nonceCase = real.cases.find((c) => c.case === "right-nonce-from-wrong-sender")!;
    const exp = readExpected(Buffer.from(JSON.stringify({ format: "dacs-acceptance-expected/v1", parts: real.parts, cases: [nonceCase] }), "utf8"));
    const answers = [
      { job: "about the seller", by: "buyer" as const, status: "closed", cause: "answer-refused" },
      { job: "about the buyer", by: "buyer" as const, status: "closed", cause: "answer-refused" },
    ];
    const sellerJobShort: Run["seen"][number][] = [
      { event: "prompt", by: "buyer", job: "about the seller", happened: "yes" },
      { event: "challenge", by: "buyer", job: "about the seller", happened: "yes" },
    ];
    const buyerJobCourse0: Run["seen"][number][] = [
      { event: "prompt", by: "buyer", job: "about the buyer", happened: "yes" },
      { event: "challenge", by: "seller", job: "about the buyer", happened: "yes" },
    ];
    // Buyer follows course 0 while seller follows course 1 (reads/answers despite no buyer proof).
    const mismatched: Run["seen"][number][] = [
      ...sellerJobShort,
      { event: "prompt", by: "buyer", job: "about the buyer", happened: "yes" },
      { event: "other signature", by: "seller", job: "about the buyer", happened: "yes" },
      { event: "challenge", by: "seller", job: "about the buyer", happened: "yes" },
    ];
    const bad = compareRun(cat, exp, makeRun(cat, { case: "right-nonce-from-wrong-sender", seen: mismatched, answers }));
    expect([bad.result, bad.first?.kind]).toEqual(["failed", "order-mismatch"]);

    // Close right run: both sides follow course 0.
    const good = compareRun(cat, exp, makeRun(cat, {
      case: "right-nonce-from-wrong-sender", seen: [...sellerJobShort, ...buyerJobCourse0], answers,
    }));
    expect(good.result).toBe("passed");
  });

  it("requires a restart when every course of a job includes one", () => {
    const cat = purchaseCatalog(["restart-before-read"]);
    const restartCase = real.cases.find((c) => c.case === "restart-before-read")!;
    const exp = readExpected(Buffer.from(JSON.stringify({ format: "dacs-acceptance-expected/v1", parts: real.parts, cases: [restartCase] }), "utf8"));
    const answers = [{ job: "first", by: "buyer" as const, status: "bought" }];
    const watchWithRestart = EVENTS.flatMap((event) => [
      { event, by: "buyer" as const, how: "whole" as const },
      { event, by: "seller" as const, how: "whole" as const },
    ]);

    const missingWatched = compareRun(cat, exp, makeRun(cat, {
      case: "restart-before-read", watched: watchWithRestart, seen: goodSeen("first"), answers,
    }));
    expect([missingWatched.result, missingWatched.first?.kind]).toEqual(["failed", "missing-restart"]);

    const missingUnwatched = compareRun(cat, exp, makeRun(cat, {
      case: "restart-before-read", watched: fullWatch(), seen: goodSeen("first"), answers,
    }));
    expect([missingUnwatched.result, missingUnwatched.first?.kind]).toEqual(["unknown", "missing-restart"]);

    const withRestart = [...goodSeen("first"), { event: "restart" as const, by: "buyer" as const, job: "first", happened: "yes" as const }];
    const right = compareRun(cat, exp, makeRun(cat, {
      case: "restart-before-read", watched: watchWithRestart, seen: withRestart, answers,
    }));
    expect(right.result).toBe("passed");
  });

  it("rejects a vet record reused by both sides or across two purchases", () => {
    const cat = purchaseCatalog(["first-purchase-one-node", "one-payment-claimed-for-two-purchases"]);
    const firstCase = real.cases.find((c) => c.case === "first-purchase-one-node")!;
    const twoCase = real.cases.find((c) => c.case === "one-payment-claimed-for-two-purchases")!;
    const exp = readExpected(Buffer.from(JSON.stringify({ format: "dacs-acceptance-expected/v1", parts: real.parts, cases: [firstCase, twoCase] }), "utf8"));
    const answers = [{ job: "first", by: "buyer" as const, status: "bought" }];

    // Same vet record ref used for both buyer and seller.
    const sameSideRef = goodSeen("first").map((e) => (e.event === "vet record" ? { ...e, ref: VET_REF_BUYER } : e));
    const bothSides = compareRun(cat, exp, makeRun(cat, { case: "first-purchase-one-node", seen: sameSideRef, answers }));
    expect([bothSides.result, bothSides.first?.kind]).toEqual(["failed", "record-used-twice"]);

    // Close right run: repeated identical buyer vet record ref on the same job and side passes.
    const dupCopy = goodSeen("first");
    dupCopy.splice(15, 0, { event: "vet record", by: "buyer", job: "first", happened: "yes", ref: VET_REF_BUYER });
    expect(compareRun(cat, exp, makeRun(cat, { case: "first-purchase-one-node", seen: dupCopy, answers })).result).toBe("passed");

    // Same buyer vet record ref reused across two purchases.
    const jobSeen = (job: string) => goodSeen(job).map((e) => (
      e.event === "vet record" ? { ...e, ref: sha256Hex(`${job}:${e.by}`) } : e
    ));
    const sharedAcrossJobs = [
      ...jobSeen("first"), { event: "restart" as const, by: "seller" as const, job: "first", happened: "yes" as const },
      ...jobSeen("second").slice(0, 19).map((e) => (e.event === "vet record" && e.by === "buyer" ? { ...e, ref: sha256Hex("first:buyer") } : e)),
      { event: "restart" as const, by: "seller" as const, job: "second", happened: "yes" as const },
      ...jobSeen("concurrent first"), ...jobSeen("concurrent second").slice(0, 19),
    ];
    const twoAnswers = [
      { job: "first", by: "buyer" as const, status: "bought" },
      { job: "first", by: "seller" as const, status: "delivered" },
      { job: "second", by: "buyer" as const, status: "open" },
      { job: "second", by: "seller" as const, status: "rejected", cause: "payment_belongs_to_another_order" },
      { job: "concurrent first", by: "buyer" as const, status: "bought" },
      { job: "concurrent first", by: "seller" as const, status: "payment-evidenced" },
      { job: "concurrent second", by: "buyer" as const, status: "open" },
      { job: "concurrent second", by: "seller" as const, status: "rejected", cause: "payment_belongs_to_another_order" },
    ];
    const crossJob = compareRun(cat, exp, makeRun(cat, { case: "one-payment-claimed-for-two-purchases", seen: sharedAcrossJobs, answers: twoAnswers }));
    expect([crossJob.result, crossJob.first?.kind]).toEqual(["failed", "record-used-twice"]);
  });

  it("holds runs whose cause is outside the closed list or missing when a reason is expected", () => {
    const check = (answer: Run["answers"][number]) => compareRun(catalog, expected, makeRun(catalog, {
      case: "buy-unclear", seen: shortSeen(), answers: [answer],
    }));
    for (const badAnswer of [
      { job: "j1", by: "buyer" as const, status: "closed", cause: "check-unclear " },
      { job: "j1", by: "buyer" as const, status: "closed", cause: "CHECK-UNCLEAR" },
      { job: "j1", by: "buyer" as const, status: "closed", kind: "check-unclear" },
      { job: "j1", by: "buyer" as const, status: "closed" },
    ]) {
      const out = check(badAnswer);
      expect([out.result, out.first?.kind]).toEqual(["unknown", "cause-unknown"]);
    }
    expect(check({ job: "j1", by: "buyer", status: "closed", cause: "check-unclear" }).result).toBe("passed");
    expect(check({ job: "j1", by: "buyer", status: "closed", cause: "seller-check-unclear" }).result).toBe("passed");
    // Unknown cause word is also rejected on a job that expects no reason.
    const unexpectedCause = compareRun(catalog, expected, makeRun(catalog, {
      answers: [{ job: "j1", by: "buyer", status: "bought", cause: "unexpected-reason" }],
    }));
    expect([unexpectedCause.result, unexpectedCause.first?.kind]).toEqual(["unknown", "cause-unknown"]);
  });

  it("holds runs that name an unknown stand-in", () => {
    for (const name of ["Buyer", "buyer ", `${PKG[0]!.name}@1.0.0`]) {
      const out = compareRun(catalog, expected, makeRun(catalog, {
        on: { build: BUILD, host: "node 22, linux", packages: PKG, standIns: [name] },
      }));
      expect([out.result, out.first?.kind]).toEqual(["unknown", "stand-in-unknown"]);
    }
    for (const known of ["node", "chain", "registry"]) {
      const out = compareRun(catalog, expected, makeRun(catalog, {
        on: { build: BUILD, host: "node 22, linux", packages: PKG, standIns: [known] },
      }));
      expect(out.result).toBe("passed");
    }
  });

  it("guards partial-watch second payment, seller order, mixed check causes, seller stand-in, before state, unknown upper bound, and comparison fields", () => {
    // 1. Second payment in a partly watched run still fails as second-payment.
    const partialPayWatch = fullWatch().map((w) => (w.event === "payment" && w.by === "buyer" ? { ...w, how: "in part" as const } : w));
    const paid = { event: "payment" as const, by: "buyer" as const, job: "j1", happened: "yes" as const, committed: "no" as const };
    const partialTwice = compareRun(catalog, expected, makeRun(catalog, {
      case: "buy-undecided", watched: partialPayWatch, seen: [...shortSeen(), paid, paid],
      answers: [{ job: "j1", by: "buyer", status: "open" }],
    }));
    expect([partialTwice.result, partialTwice.first?.kind]).toEqual(["failed", "second-payment"]);

    // 2. Seller event order mismatch is caught.
    const sellerSwapped = goodSeen();
    const sCallIdx = sellerSwapped.findIndex((e) => e.event === "credential call" && e.by === "seller");
    const sVetIdx = sellerSwapped.findIndex((e) => e.event === "vet record" && e.by === "seller");
    const tmpSeller = sellerSwapped[sCallIdx]!;
    sellerSwapped[sCallIdx] = sellerSwapped[sVetIdx]!;
    sellerSwapped[sVetIdx] = tmpSeller;
    const sellerOrderOut = compareRun(catalog, expected, makeRun(catalog, { seen: sellerSwapped }));
    expect([sellerOrderOut.result, sellerOrderOut.first?.kind, sellerOrderOut.first?.by]).toEqual(["failed", "order-mismatch", "seller"]);

    // 3. check-failed and seller-check-unclear are both enforced as opposite ends.
    const unclearAsFailed = compareRun(catalog, expected, makeRun(catalog, {
      case: "buy-unclear", seen: shortSeen(), answers: [{ job: "j1", by: "buyer", status: "closed", cause: "check-failed" }],
    }));
    expect([unclearAsFailed.result, unclearAsFailed.first?.kind]).toEqual(["failed", "failed-and-unclear-mixed-up"]);
    const failedAsSellerUnclear = compareRun(catalog, expected, makeRun(catalog, {
      case: "buy-failed", seen: shortSeen(), answers: [{ job: "j1", by: "buyer", status: "closed", cause: "seller-check-unclear" }],
    }));
    expect([failedAsSellerUnclear.result, failedAsSellerUnclear.first?.kind]).toEqual(["failed", "failed-and-unclear-mixed-up"]);

    // 4. Seller named as a stand-in in an installed run fails as stand-in-under-test.
    const sellerStandIn = compareRun(catalog, expected, makeRun(catalog, {
      on: { build: BUILD, host: "node 22, linux", packages: PKG, standIns: ["node", "seller"] },
    }));
    expect([sellerStandIn.result, sellerStandIn.first?.kind]).toEqual(["failed", "stand-in-under-test"]);

    // 5. Job `before` state is applied before replaying courses.
    const beforeCat = purchaseCatalog(["purchase-approved-step-by-step"]);
    const beforeCase = real.cases.find((c) => c.case === "purchase-approved-step-by-step")!;
    const beforeExp = readExpected(Buffer.from(JSON.stringify({ format: "dacs-acceptance-expected/v1", parts: real.parts, cases: [beforeCase] }), "utf8"));
    const beforeOut = compareRun(beforeCat, beforeExp, makeRun(beforeCat, {
      case: "purchase-approved-step-by-step", seen: goodSeen("first"), answers: [{ job: "first", by: "buyer", status: "bought" }],
    }));
    expect(beforeOut.result).toBe("passed");

    // 6. An unknown count's upper limit (`atMost < min`) fails as count-mismatch.
    const writeIndices = goodSeen().flatMap((e, i) => (e.event === "write" && e.by === "buyer" ? [i] : []));
    const tooFewWrites = goodSeen()
      .filter((_, i) => i !== writeIndices[1])
      .map((e, i) => (i === writeIndices[0] ? { event: e.event, by: e.by, job: e.job, happened: "unknown" as const, committed: "unknown" as const } : e));
    const upperOut = compareRun(catalog, expected, makeRun(catalog, { seen: tooFewWrites }));
    expect([upperOut.result, upperOut.all.some((d) => d.kind === "count-mismatch" && d.by === "buyer")]).toEqual(["failed", true]);

    // 7. Comparison output records build, case, forbiddenEffects, and firstDiscrepancyOrdinal.
    const matched = JSON.parse(Buffer.from(judgeRun(catalog, scenarios, makeRun(catalog), "seller").comparisonBytes).toString("utf8"));
    expect([matched.build, matched.case]).toEqual([BUILD, "buy-ok"]);
    const forbiddenRun = makeRun(catalog, {
      case: "buy-refused",
      seen: [...shortSeen(), { event: "write", by: "buyer", job: "j1", happened: "yes", committed: "no" }],
      answers: [{ job: "j1", by: "buyer", status: "closed", cause: "version-mismatch" }],
    });
    const forbiddenJson = JSON.parse(Buffer.from(judgeRun(catalog, scenarios, forbiddenRun, "seller").comparisonBytes).toString("utf8"));
    expect(forbiddenJson.forbiddenEffects.length).toBeGreaterThan(0);
    const reordered = goodSeen();
    const callEvt = reordered[10]!;
    reordered[10] = reordered[13]!;
    reordered[13] = callEvt;
    const reorderedJson = JSON.parse(Buffer.from(judgeRun(catalog, scenarios, makeRun(catalog, { seen: reordered }), "seller").comparisonBytes).toString("utf8"));
    expect(reorderedJson.firstDiscrepancyOrdinal).toBe(4);
  });

  const buildReadyRightRuns = (): { fullCat: Catalog; runs: Run[] } => {
    const fullCat = readCatalog(readFileSync(new URL("./catalog.json", import.meta.url)));
    const statusByEnd: Record<string, string> = {
      bought: "bought", "delivery due": "payment-evidenced", held: "open", closed: "closed", "not started": "not-started", open: "open",
    };
    const causeByWhy: Record<string, string> = {
      "a check failed": "check-failed", "a check was unclear": "check-unclear", "the version match ended": "version-mismatch",
      "an answer was refused": "answer-refused", "the time is over": "deadline-expired", "the check was interrupted": "check-interrupted",
      "undecided records": "undecided-records", "another buyer was first": "another-buyer-first", "a required credential ended": "credential-ended",
      "the buyer cancelled": "cancelled",
    };
    const allWatch = EVENTS.flatMap((event) => [{ event, by: "buyer" as const, how: "whole" as const }, { event, by: "seller" as const, how: "whole" as const }]);
    const ready = fullCat.cases.filter((c) => c.state === "ready" && real.cases.some((e) => e.case === c.id) && c.needs[0]!.kind !== "live");
    const runs: Run[] = [];
    for (const entry of ready) {
      const expCase = real.cases.find((e) => e.case === entry.id)!;
      const maxC = Math.max(...expCase.jobs.map((j) => j.courses.length));
      for (let ci = 0; ci < maxC; ci += 1) {
        const seen: Run["seen"][number][] = [];
        const answers: Run["answers"][number][] = [];
        for (const job of expCase.jobs) {
          const steps = spread(real.parts, job.courses[ci % job.courses.length]!);
          const from = job.before ? play(spread(real.parts, job.before)).state : undefined;
          const played = play(steps, from);
          const writeLeft = new Map<string, number>();
          const payLeft = new Map<string, number>();
          for (const s of played.seen) {
            if (s.event === "committed write") writeLeft.set(s.by, (writeLeft.get(s.by) ?? 0) + 1);
            if (s.event === "committed payment") payLeft.set(s.by, (payLeft.get(s.by) ?? 0) + 1);
          }
          for (const s of played.seen) {
            if (s.event.startsWith("committed ")) continue;
            const item: Record<string, unknown> = { event: s.event, by: s.by, job: job.job, happened: "yes" };
            if (s.event === "vet record") item.ref = sha256Hex(`${job.job}:${s.by}:${s.ref ?? "first"}`);
            if (s.event === "write" || s.event === "payment") {
              const map = s.event === "write" ? writeLeft : payLeft;
              const left = map.get(s.by) ?? 0;
              if (left > 0) { item.committed = "yes"; item.comparedWith = CMP_HASH; map.set(s.by, left - 1); }
              else item.committed = "no";
            }
            seen.push(item as Run["seen"][number]);
          }
          if (steps.some((st) => st === "1 starts again" || st === "2 starts again")) seen.push({ event: "restart", by: "buyer", job: job.job, happened: "yes" });
          if (steps.some((st) => st === "the seller starts again")) seen.push({ event: "restart", by: "seller", job: job.job, happened: "yes" });
          const cause = job.why ? causeByWhy[job.why] : undefined;
          answers.push({ job: job.job, by: "buyer", status: statusByEnd[job.end]!, ...(cause ? { cause } : {}) });
          if (entry.id === "one-payment-claimed-for-two-purchases") {
            answers.push(job.end === "bought"
              ? { job: job.job, by: "seller", status: "delivered" }
              : { job: job.job, by: "seller", status: "rejected", cause: "payment_belongs_to_another_order" });
          }
        }
        const need = entry.needs[0]!;
        runs.push(makeRun(fullCat, {
          case: entry.id, kind: need.kind, by: need.by, watched: allWatch, seen, answers,
          on: { build: BUILD, host: "node 22, linux", ...(need.kind !== "fixture" ? { packages: PKG } : {}), standIns: ["node"] },
        }));
      }
    }
    return { fullCat, runs };
  };

  let cachedReady: { fullCat: Catalog; runs: Run[] } | null = null;
  const getReadyRightRuns = (): { fullCat: Catalog; runs: Run[] } => {
    cachedReady ??= buildReadyRightRuns();
    return cachedReady;
  };

  for (const [label, side, half] of [
    ["first half of buyer events", "buyer", 0],
    ["second half of buyer events", "buyer", 1],
    ["seller events", "seller", -1],
  ] as const) {
    it(`never fails ready runs for one missed event in a partial watch (${label})`, () => {
      const { fullCat, runs } = getReadyRightRuns();
      const slice = half === -1 ? runs : half === 0 ? runs.slice(0, 101) : runs.slice(101);
      let checked = 0;
      for (const run of slice) {
        for (let i = 0; i < run.seen.length; i += 1) {
          const ev = run.seen[i]!;
          if (ev.by !== side) continue;
          const watched = run.watched.map((w) => (w.event === ev.event && w.by === ev.by ? { ...w, how: "in part" as const } : w));
          const out = compareRun(fullCat, real, { ...run, watched, seen: run.seen.filter((_, idx) => idx !== i) });
          expect(out.result, `missed ${run.case} ${ev.by} ${ev.event}`).not.toBe("failed");
          checked += 1;
        }
      }
      expect(checked).toBeGreaterThan(1000);
    });
  }

  for (const [label, side, mode, half] of [
    ["first half, buyer in part", "buyer", "in part", 0],
    ["second half, buyer in part", "buyer", "in part", 1],
    ["first half, buyer absent", "buyer", "absent", 0],
    ["second half, buyer absent", "buyer", "absent", 1],
    ["seller in part", "seller", "in part", -1],
    ["seller absent", "seller", "absent", -1],
  ] as const) {
    it(`never fails ready runs for a late observer (${label})`, () => {
      const { fullCat, runs } = getReadyRightRuns();
      const slice = half === -1 ? runs : half === 0 ? runs.slice(0, 101) : runs.slice(101);
      let checked = 0;
      for (const run of slice) {
        const indices = run.seen.flatMap((e, i) => (e.by === side ? [i] : []));
        const watched = mode === "in part"
          ? run.watched.map((w) => (w.by === side ? { ...w, how: "in part" as const } : w))
          : run.watched.filter((w) => w.by !== side);
        for (let k = 1; k <= indices.length; k += 1) {
          const drop = new Set(indices.slice(0, k));
          const out = compareRun(fullCat, real, { ...run, watched, seen: run.seen.filter((_, idx) => !drop.has(idx)) });
          expect(out.result, `late ${run.case} ${side} ${mode} k=${k}`).not.toBe("failed");
          checked += 1;
        }
      }
      expect(checked).toBeGreaterThan(1000);
    });
  }

  const readDirectRejects = (src: string): string[] =>
    [...new Set([...src.matchAll(/reject\(\s*(?:"([^"]+)"|'([^']+)')\s*,?\s*\)/g)].map((m) => (m[1] ?? m[2])!))];

  const readPaymentReasonsFromSources = (): string[] => {
    const intakeSrc = readFileSync(new URL("../../../src/seller/paymentIntake.ts", import.meta.url), "utf8");
    const directRejects = readDirectRejects(intakeSrc);
    expect(directRejects.length).toBe(31);
    const listingReasons = [...new Set([...intakeSrc.matchAll(/return "(phase-[^"]+)"/g)].map((m) => m[1]!))];
    const conflictReasons = [...new Set([...intakeSrc.matchAll(/"(settlement-[^"]+)"/g)].map((m) => m[1]!))];

    const sellerSrc = readFileSync(new URL("../../../packages/dacs-seller/src/dacs/seller-agent.mjs", import.meta.url), "utf8");
    const refusedBlock = sellerSrc.match(/const refusedPayment = [\s\S]*?\n {2}\};/)?.[0];
    expect(refusedBlock).toBeDefined();
    const handedOn = [...new Set([...refusedBlock!.matchAll(/reason: '([^']+)'/g)].map((m) => m[1]!))];
    expect(handedOn).toContain("payment_belongs_to_another_order");
    return [...new Set([...directRejects, ...listingReasons, ...conflictReasons, ...handedOn])];
  };

  it("contains every buyer status and seller payment intake reason read from source files", () => {
    const readBuyerStatuses = (block: string): string[] =>
      [...block.matchAll(/^\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_]+))\s*:/gm)].map((m) => (m[1] ?? m[2] ?? m[3])!);

    expect(readBuyerStatuses('  "quoted_status": \'a\',\n  \'single_2\': \'b\',\n  plain_3: \'c\','))
      .toEqual(["quoted_status", "single_2", "plain_3"]);
    expect(readDirectRejects('reject("one")\nreject(\n  "two-line"\n)\nreject(\n  \'single-two-line\',\n)'))
      .toEqual(["one", "two-line", "single-two-line"]);

    const purchasesSrc = readFileSync(new URL("../../../packages/dacs-client/src/purchase-status.mjs", import.meta.url), "utf8");
    const helpBlock = purchasesSrc.match(/export const PURCHASE_STATUS_HELP = Object\.freeze\(\{([\s\S]*?)\n\}\);/)?.[1];
    expect(helpBlock).toBeDefined();
    const buyerStatuses = readBuyerStatuses(helpBlock!);
    expect(buyerStatuses.length).toBe(14);
    const knownStatuses = new Set([...PAID_STATUSES, ...UNPAID_ENDED_STATUSES, ...OTHER_KNOWN_STATUSES]);
    expect(buyerStatuses.filter((s) => !knownStatuses.has(s))).toEqual([]);
    expect(PAID_STATUSES.has("settled_verified")).toBe(true);
    for (const s of ["agreement_rejected", "expired", "terms_changed", "superseded"]) {
      expect(UNPAID_ENDED_STATUSES.has(s), s).toBe(true);
    }

    const allCauses = readPaymentReasonsFromSources();
    expect(allCauses.filter((c) => !KNOWN_CAUSES.has(c))).toEqual([]);

    // Exercise classified buyer statuses and seller-handed-on intake reasons through compareRun.
    expect(compareRun(catalog, expected, makeRun(catalog, {
      answers: [{ job: "j1", by: "buyer", status: "settled_verified" }],
    })).result).toBe("passed");
    for (const unpaidStatus of ["agreement_rejected", "expired", "terms_changed", "superseded"]) {
      const badPaid = compareRun(catalog, expected, makeRun(catalog, {
        answers: [{ job: "j1", by: "buyer", status: unpaidStatus }],
      }));
      expect([badPaid.result, badPaid.first?.kind], unpaidStatus).toEqual(["failed", "end-mismatch"]);
      const goodUnpaid = compareRun(catalog, expected, makeRun(catalog, {
        case: "buy-refused", seen: shortSeen(), answers: [{ job: "j1", by: "buyer", status: unpaidStatus, cause: "version-mismatch" }],
      }));
      expect(goodUnpaid.result, unpaidStatus).toBe("passed");
    }
    const unpaidSettled = compareRun(catalog, expected, makeRun(catalog, {
      case: "buy-refused", seen: shortSeen(), answers: [{ job: "j1", by: "buyer", status: "settled_verified", cause: "version-mismatch" }],
    }));
    expect([unpaidSettled.result, unpaidSettled.first?.kind]).toEqual(["failed", "end-mismatch"]);

    for (const cause of ["payment-before-finalized-commitment", "settlement-identity-replay"]) {
      expect(compareRun(catalog, expected, makeRun(catalog, {
        answers: [{ job: "j1", by: "buyer", status: "settled_verified", cause }],
      })).result, cause).toBe("passed");
    }
  });

  it("enforces cross-side pairs 1, 2, 4, and 5 individually and skips uncertain earlier events", () => {
    const cat = purchaseCatalog(["first-purchase-one-node"]);
    const firstCase = real.cases.find((c) => c.case === "first-purchase-one-node")!;
    const exp = readExpected(Buffer.from(JSON.stringify({ format: "dacs-acceptance-expected/v1", parts: real.parts, cases: [firstCase] }), "utf8"));
    const answers = [{ job: "first", by: "buyer" as const, status: "bought" }];
    const moveAfter = (seen: Run["seen"][number][], match: (e: Run["seen"][number], i: number) => boolean, target: (e: Run["seen"][number]) => boolean) => {
      const next = [...seen];
      const from = next.findIndex(match);
      const [item] = next.splice(from, 1);
      const to = next.findIndex(target);
      next.splice(to + 1, 0, item!);
      return next;
    };

    const p1 = moveAfter(goodSeen("first"), (e) => e.by === "seller" && e.event === "vet record", (e) => e.by === "buyer" && e.event === "payment");
    expect(compareRun(cat, exp, makeRun(cat, { case: "first-purchase-one-node", seen: p1, answers })).all
      .some((d) => d.kind === "order-between-sides" && d.expected === "seller vet record" && d.actual === "buyer payment")).toBe(true);

    const p2 = moveAfter(goodSeen("first"), (e) => e.by === "seller" && e.event === "write", (e) => e.by === "buyer" && e.event === "payment");
    expect(compareRun(cat, exp, makeRun(cat, { case: "first-purchase-one-node", seen: p2, answers })).all
      .some((d) => d.kind === "order-between-sides" && d.expected === "seller write" && d.actual === "buyer payment")).toBe(true);

    const p4 = moveAfter(goodSeen("first"), (e) => e.by === "buyer" && e.event === "challenge", (e) => e.by === "seller" && e.event === "other signature");
    expect(compareRun(cat, exp, makeRun(cat, { case: "first-purchase-one-node", seen: p4, answers })).all
      .some((d) => d.kind === "order-between-sides" && d.expected === "buyer challenge" && d.actual === "seller other signature")).toBe(true);

    const idSigIdx = goodSeen("first").findIndex((e) => e.by === "buyer" && e.event === "other signature");
    const p5 = moveAfter(goodSeen("first"), (_, i) => i === idSigIdx, (e) => e.by === "seller" && e.event === "credential call");
    expect(compareRun(cat, exp, makeRun(cat, { case: "first-purchase-one-node", seen: p5, answers })).all
      .some((d) => d.kind === "order-between-sides" && d.expected === "buyer other signature" && d.actual === "seller credential call")).toBe(true);

    const unsureChallenge = [...p4];
    unsureChallenge.unshift({ event: "challenge", by: "buyer", job: "first", happened: "unknown" });
    expect(compareRun(cat, exp, makeRun(cat, { case: "first-purchase-one-node", seen: unsureChallenge, answers })).all
      .some((d) => d.kind === "order-between-sides" && d.expected === "buyer challenge")).toBe(false);
  });

  it("checks job end contradictions for held, open, and not started", () => {
    const baseJob = JSON.parse(scenarios.toString("utf8")).cases.find((c: { case: string }) => c.case === "buy-ok").jobs[0];
    const makeEndExp = (end: "held" | "open" | "not started") => readExpected(Buffer.from(JSON.stringify({
      format: "dacs-acceptance-expected/v1", parts: real.parts,
      cases: [{ case: "buy-ok", jobs: [{ ...baseJob, end }] }],
    }), "utf8"));

    const heldAsClosed = compareRun(catalog, makeEndExp("held"), makeRun(catalog, {
      answers: [{ job: "j1", by: "buyer", status: "closed" }],
    }));
    expect([heldAsClosed.result, heldAsClosed.first?.kind]).toEqual(["failed", "end-mismatch"]);

    const openAsBought = compareRun(catalog, makeEndExp("open"), makeRun(catalog, {
      answers: [{ job: "j1", by: "buyer", status: "bought" }],
    }));
    expect([openAsBought.result, openAsBought.first?.kind]).toEqual(["failed", "end-mismatch"]);

    const notStartedAsBought = compareRun(catalog, makeEndExp("not started"), makeRun(catalog, {
      answers: [{ job: "j1", by: "buyer", status: "bought" }],
    }));
    expect([notStartedAsBought.result, notStartedAsBought.first?.kind]).toEqual(["failed", "end-mismatch"]);
  });

  it("checks missing seller restarts and lowers unsure restarts to unknown", () => {
    const watchAll = EVENTS.flatMap((event) => [
      { event, by: "buyer" as const, how: "whole" as const },
      { event, by: "seller" as const, how: "whole" as const },
    ]);
    const sellerCat = purchaseCatalog(["crash-after-nonce-used-up"]);
    const crashCase = real.cases.find((c) => c.case === "crash-after-nonce-used-up")!;
    const crashExp = readExpected(Buffer.from(JSON.stringify({
      format: "dacs-acceptance-expected/v1", parts: real.parts, cases: [crashCase],
    }), "utf8"));
    const crashAnswers = [
      { job: "about the seller", by: "buyer" as const, status: "closed", cause: "check-interrupted" },
      { job: "about the buyer", by: "buyer" as const, status: "closed", cause: "check-interrupted" },
    ];
    const missingSellerRestart = compareRun(sellerCat, crashExp, makeRun(sellerCat, {
      case: "crash-after-nonce-used-up",
      watched: watchAll,
      seen: [{ event: "restart", by: "buyer", job: "about the seller", happened: "yes" }],
      answers: crashAnswers,
    }));
    expect(missingSellerRestart.all.some((d) => d.kind === "missing-restart" && d.job === "about the buyer" && d.by === "seller")).toBe(true);
    expect(missingSellerRestart.result).toBe("failed");

    const buyerCat = purchaseCatalog(["restart-before-read"]);
    const restartCase = real.cases.find((c) => c.case === "restart-before-read")!;
    const restartExp = readExpected(Buffer.from(JSON.stringify({
      format: "dacs-acceptance-expected/v1", parts: real.parts, cases: [restartCase],
    }), "utf8"));
    const unsureRestart = compareRun(buyerCat, restartExp, makeRun(buyerCat, {
      case: "restart-before-read",
      watched: watchAll,
      seen: [...goodSeen("first"), { event: "restart", by: "buyer", job: "first", happened: "unknown" }],
      answers: [{ job: "first", by: "buyer", status: "bought" }],
    }));
    expect([unsureRestart.result, unsureRestart.first?.kind]).toEqual(["unknown", "missing-restart"]);
  });

  it("skips only unknown event kinds and accepts repeated unbounded events in orderFits", () => {
    expect(orderFits(["prompt", "challenge", "payment"], ["prompt", "payment"], new Set(), new Set(["prompt"]))).toBe(false);
    expect(orderFits(["prompt", "challenge", "payment"], ["prompt", "payment"], new Set(), new Set(["challenge"]))).toBe(true);
    expect(orderFits(["prompt", "challenge"], ["prompt", "prompt", "challenge"], new Set(["prompt"]), new Set(["vet record"]))).toBe(true);
    expect(orderFits(["prompt", "challenge"], ["prompt", "prompt", "challenge"], new Set(), new Set(["vet record"]))).toBe(false);
  });

  it("treats event kinds named in unreadableCopies as skippable without order-mismatch", () => {
    const cat = purchaseCatalog(["first-purchase-one-node"]);
    const firstCase = real.cases.find((c) => c.case === "first-purchase-one-node")!;
    const exp = readExpected(Buffer.from(JSON.stringify({ format: "dacs-acceptance-expected/v1", parts: real.parts, cases: [firstCase] }), "utf8"));
    const movedPrompt = goodSeen("first");
    const [prompt] = movedPrompt.splice(13, 1);
    movedPrompt.splice(16, 0, prompt!);
    const out = compareRun(cat, exp, makeRun(cat, {
      case: "first-purchase-one-node", seen: movedPrompt, answers: [{ job: "first", by: "buyer", status: "bought" }],
    }), { unreadableCopies: [{ job: "first", by: "buyer", what: "prompt", why: "log entry corrupt" }] });
    expect(out.result).toBe("unknown");
    expect(out.all.some((d) => d.kind === "order-mismatch")).toBe(false);
  });

  const checkFinishedStatuses = (sliceIndex: number, sliceCount: number): void => {
    const allStatuses = [...PAID_STATUSES, ...UNPAID_ENDED_STATUSES, ...OTHER_KNOWN_STATUSES, "settled"];
    const { fullCat, runs } = getReadyRightRuns();
    const pairs: { run: Run; job: (typeof real.cases)[number]["jobs"][number] }[] = [];
    for (const run of runs) {
      const expCase = real.cases.find((c) => c.case === run.case)!;
      for (const job of expCase.jobs) {
        if (job.end === "bought" || job.end === "delivery due") pairs.push({ run, job });
      }
    }
    expect(pairs.length).toBe(155);
    const size = Math.ceil(pairs.length / sliceCount);
    const chunk = pairs.slice(sliceIndex * size, (sliceIndex + 1) * size);
    for (const { run, job } of chunk) {
      for (const status of allStatuses) {
        const answers = run.answers.map((a) => (a.job === job.job && a.by === "buyer" ? { ...a, status } : a));
        const out = compareRun(fullCat, real, { ...run, answers });
        if (PAID_STATUSES.has(status) || status === "open" || status === "held") {
          expect(out.result, `${run.case} ${job.job} ${status}`).toBe("passed");
        } else if (UNPAID_ENDED_STATUSES.has(status)) {
          expect(out.result, `${run.case} ${job.job} ${status}`).toBe("failed");
          expect(out.all.some((d) => d.kind === "end-mismatch" && d.job === job.job), `${run.case} ${job.job} ${status}`).toBe(true);
        } else {
          expect([out.result, out.first?.kind], `${run.case} ${job.job} ${status}`).toEqual(["unknown", "end-unknown"]);
        }
      }
    }
  };

  for (let i = 0; i < 4; i += 1) {
    it(`checks every status word against ready finished purchases (part ${i + 1} of 4)`, () => {
      checkFinishedStatuses(i, 4);
    });
  }

  it("checks every status word against every finished purchase in scenarios.json", () => {
    const allStatuses = [...PAID_STATUSES, ...UNPAID_ENDED_STATUSES, ...OTHER_KNOWN_STATUSES, "settled"];
    const baseRun = makeRun(catalog);
    let scenarioJobs = 0;
    for (const expCase of real.cases) {
      for (const job of expCase.jobs) {
        if (job.end !== "bought" && job.end !== "delivery due") continue;
        scenarioJobs += 1;
        for (const status of allStatuses) {
          const findings = checkJobEnd({ ...baseRun, answers: [{ job: job.job, by: "buyer", status }] }, job);
          if (PAID_STATUSES.has(status) || status === "open" || status === "held") {
            expect(findings, `${expCase.case} ${job.job} ${status}`).toEqual([]);
          } else if (UNPAID_ENDED_STATUSES.has(status)) {
            expect(findings.map((f) => f.kind), `${expCase.case} ${job.job} ${status}`).toEqual(["end-mismatch"]);
          } else {
            expect(findings.map((f) => f.kind), `${expCase.case} ${job.job} ${status}`).toEqual(["end-unknown"]);
          }
        }
      }
    }
    expect(scenarioJobs).toBe(89);
  });

  it("holds an unpaid purchase answered with any payment status word as end-unknown", () => {
    const baseJob = expected.cases.find((c) => c.case === "buy-refused")!.jobs[0]!;
    const paymentStatuses = [
      "payment_uncertain",
      "payment_failed",
      "payment_mismatch",
      "payment_handoff",
      "broadcast_reported",
    ];
    for (const end of ["closed", "not started", "open"] as const) {
      const endExp = readExpected(Buffer.from(JSON.stringify({
        format: "dacs-acceptance-expected/v1",
        parts: expected.parts,
        cases: [{ case: "buy-refused", jobs: [{ ...baseJob, end }] }],
      }), "utf8"));
      for (const status of paymentStatuses) {
        const out = compareRun(catalog, endExp, makeRun(catalog, {
          case: "buy-refused", seen: shortSeen(), answers: [{ job: "j1", by: "buyer", status, cause: "version-mismatch" }],
        }));
        expect([out.result, out.first?.kind], `${end} ${status}`).toEqual(["unknown", "end-unknown"]);
      }
    }
  });

  it("holds an unpaid purchase given any payment reason as cause-unknown", () => {
    const baseJob = expected.cases.find((c) => c.case === "buy-refused")!.jobs[0]!;
    const paymentReasons = readPaymentReasonsFromSources();
    expect(paymentReasons.length).toBe(37);
    for (const end of ["closed", "not started", "open"] as const) {
      const endExp = readExpected(Buffer.from(JSON.stringify({
        format: "dacs-acceptance-expected/v1",
        parts: expected.parts,
        cases: [{ case: "buy-refused", jobs: [{ ...baseJob, end }] }],
      }), "utf8"));
      for (const cause of paymentReasons) {
        const out = compareRun(catalog, endExp, makeRun(catalog, {
          case: "buy-refused", seen: shortSeen(), answers: [{ job: "j1", by: "buyer", status: "closed", cause }],
        }));
        expect([out.result, out.first?.kind], `${end} ${cause}`).toEqual(["unknown", "cause-unknown"]);
      }
    }
  });

  it("fails when a replacement buyer challenge occurs after the seller answer", () => {
    const { fullCat, runs } = getReadyRightRuns();
    const targetCases = new Set(["late-answer-while-replacement-open", "late-answer-after-replacement-accepted"]);
    const targetRuns = runs.filter((r) => targetCases.has(r.case));
    expect(targetRuns.length).toBe(4);
    for (const run of targetRuns) {
      expect(compareRun(fullCat, real, run).result, `right ${run.case}`).toBe("passed");
      const seen = [...run.seen];
      const chals = seen.flatMap((e, i) => (e.job === "about the seller" && e.by === "buyer" && e.event === "challenge" ? [i] : []));
      expect(chals.length, run.case).toBe(2);
      const [secondChal] = seen.splice(chals[1]!, 1);
      const sSigIdx = seen.findIndex((e) => e.job === "about the seller" && e.by === "seller" && e.event === "other signature");
      expect(sSigIdx, run.case).toBeGreaterThan(-1);
      seen.splice(sSigIdx + 1, 0, secondChal!);
      const out = compareRun(fullCat, real, { ...run, seen });
      expect(out.result, `swapped ${run.case}`).toBe("failed");
      expect(
        out.all.some((d) => d.kind === "order-between-sides" && d.job === "about the seller" && d.expected === "buyer challenge" && d.actual === "seller other signature"),
        `finding ${run.case}`,
      ).toBe(true);
    }
  });

  it("accepts all 22 plain-buyer courses where the seller challenges before answering", () => {
    const statusByEnd: Record<string, string> = {
      bought: "bought", "delivery due": "payment-evidenced", held: "open", closed: "closed", "not started": "not-started", open: "open",
    };
    const causeByWhy: Record<string, string> = {
      "a check failed": "check-failed", "a check was unclear": "check-unclear", "the version match ended": "version-mismatch",
      "an answer was refused": "answer-refused", "the time is over": "deadline-expired", "the check was interrupted": "check-interrupted",
      "undecided records": "undecided-records", "another buyer was first": "another-buyer-first", "a required credential ended": "credential-ended",
      "the buyer cancelled": "cancelled",
    };
    const allWatch = EVENTS.flatMap((event) => [
      { event, by: "buyer" as const, how: "whole" as const },
      { event, by: "seller" as const, how: "whole" as const },
    ]);
    const targets: readonly [string, string][] = [
      ["vet-receipt-from-wrong-writer", "without own receipt"],
      ["vet-receipt-from-wrong-writer", "with own receipt"],
      ["crash-after-nonce-used-up", "about the buyer"],
      ["control-signed-with-another-key", "about the buyer"],
      ["control-without-signature-or-key", "about the buyer"],
      ["control-with-malformed-key", "about the buyer"],
      ["control-key-written-as-key-claim", "about the buyer"],
      ["failed-vet-is-written-too", "about the buyer"],
      ["right-signer-wrong-writer", "without own receipt"],
      ["right-signer-wrong-writer", "with own receipt"],
      ["requirements-swapped", "first"],
      ["presenter-is-not-the-subject", "about the buyer"],
      ["presentation-expired", "about the buyer"],
      ["claim-present-but-not-qualified", "about the buyer"],
      ["one-side-passes-other-fails", "about the buyer"],
      ["other-record-unreadable", "until the deadline"],
      ["other-record-unreadable", "readable again"],
      ["two-passes-at-deadline", "exactly at"],
      ["two-passes-at-deadline", "one tick after"],
      ["version-matched-but-one-vet-fails", "about the buyer"],
      ["failed-vet-frees-the-place", "first"],
      ["one-unclear-record", "about the buyer"],
    ];
    for (const [cid, jid] of targets) {
      const cat = purchaseCatalog([cid]);
      const expCase = real.cases.find((c) => c.case === cid)!;
      const seen: Run["seen"][number][] = [];
      const answers: Run["answers"][number][] = [];
      for (const job of expCase.jobs) {
        const isTarget = job.job === jid;
        const steps = spread(real.parts, job.courses[isTarget && job.courses.length === 5 ? 1 : 0]!);
        const from = job.before ? play(spread(real.parts, job.before)).state : undefined;
        const played = play(steps, from);
        const writeLeft = new Map<string, number>();
        const payLeft = new Map<string, number>();
        for (const s of played.seen) {
          if (s.event === "committed write") writeLeft.set(s.by, (writeLeft.get(s.by) ?? 0) + 1);
          if (s.event === "committed payment") payLeft.set(s.by, (payLeft.get(s.by) ?? 0) + 1);
        }
        const jobEvents: Run["seen"][number][] = [];
        for (const s of played.seen) {
          if (s.event.startsWith("committed ")) continue;
          const item: Record<string, unknown> = { event: s.event, by: s.by, job: job.job, happened: "yes" };
          if (s.event === "vet record") item.ref = sha256Hex(`${job.job}:${s.by}:${s.ref ?? "first"}`);
          if (s.event === "write" || s.event === "payment") {
            const map = s.event === "write" ? writeLeft : payLeft;
            const left = map.get(s.by) ?? 0;
            if (left > 0) { item.committed = "yes"; item.comparedWith = CMP_HASH; map.set(s.by, left - 1); }
            else item.committed = "no";
          }
          jobEvents.push(item as Run["seen"][number]);
        }
        if (steps.some((st) => st === "1 starts again" || st === "2 starts again")) jobEvents.push({ event: "restart", by: "buyer", job: job.job, happened: "yes" });
        if (steps.some((st) => st === "the seller starts again")) jobEvents.push({ event: "restart", by: "seller", job: job.job, happened: "yes" });
        if (isTarget) {
          const chalIdx = jobEvents.findIndex((e) => e.by === "seller" && e.event === "challenge");
          const sigIdx = jobEvents.findIndex((e) => e.by === "seller" && e.event === "other signature");
          const [chalEv] = jobEvents.splice(chalIdx, 1);
          jobEvents.splice(sigIdx, 0, chalEv!);
        }
        seen.push(...jobEvents);
        const cause = job.why ? causeByWhy[job.why] : undefined;
        answers.push({ job: job.job, by: "buyer", status: statusByEnd[job.end]!, ...(cause ? { cause } : {}) });
      }
      const out = compareRun(cat, real, makeRun(cat, { case: cid, watched: allWatch, seen, answers }));
      expect(out.result, `${cid} / ${jid}`).toBe("passed");
    }
  });

  it("requires every matching watch entry to be whole", () => {
    const cat = purchaseCatalog(["first-purchase-one-node"]);
    const firstCase = real.cases.find((c) => c.case === "first-purchase-one-node")!;
    const exp = readExpected(Buffer.from(JSON.stringify({ format: "dacs-acceptance-expected/v1", parts: real.parts, cases: [firstCase] }), "utf8"));
    const answers = [{ job: "first", by: "buyer" as const, status: "bought" }];

    // Mixed whole and in-part watch on buyer payment disables cross-side pair 3 failure without reordering either side.
    const delEarly = goodSeen("first");
    const delIdx = delEarly.findIndex((e) => e.by === "seller" && e.event === "delivery");
    const [delEv] = delEarly.splice(delIdx, 1);
    const payIdx = delEarly.findIndex((e) => e.by === "buyer" && e.event === "payment");
    delEarly.splice(payIdx, 0, delEv!);
    const mixedPayWatch = [...fullWatch(), { event: "payment" as const, by: "buyer" as const, how: "in part" as const }];
    const payOut = compareRun(cat, exp, makeRun(cat, { case: "first-purchase-one-node", watched: mixedPayWatch, seen: delEarly, answers }));
    expect(payOut.result).toBe("unknown");
    expect(payOut.all.some((d) => d.kind === "order-between-sides" && d.expected === "buyer payment")).toBe(false);

    // Mixed whole and in-part watch on buyer vet record keeps a re-ordered copy out of order-mismatch.
    const vetLate = goodSeen("first");
    const vetIdx = vetLate.findIndex((e) => e.by === "buyer" && e.event === "vet record");
    const [vetEv] = vetLate.splice(vetIdx, 1);
    vetLate.push(vetEv!);
    const mixedVetWatch = [...fullWatch(), { event: "vet record" as const, by: "buyer" as const, how: "in part" as const }];
    const vetOut = compareRun(cat, exp, makeRun(cat, { case: "first-purchase-one-node", watched: mixedVetWatch, seen: vetLate, answers }));
    expect(vetOut.result).toBe("unknown");
    expect(vetOut.all.some((d) => d.kind === "order-mismatch")).toBe(false);

    // Mixed whole and in-part watch on buyer prompt prevents a count-mismatch failure.
    const fewerPrompts = goodSeen().filter((_, i) => i !== 0);
    const mixedPromptWatch = [...fullWatch(), { event: "prompt" as const, by: "buyer" as const, how: "in part" as const }];
    const promptOut = compareRun(catalog, expected, makeRun(catalog, { watched: mixedPromptWatch, seen: fewerPrompts }));
    expect(promptOut.result).toBe("unknown");
    expect(promptOut.all.some((d) => d.kind === "count-mismatch")).toBe(false);
  });

  it("handles records and earlier events without a job name as uncertain", () => {
    const cat = purchaseCatalog(["first-purchase-one-node", "restart-before-read"]);
    const firstCase = real.cases.find((c) => c.case === "first-purchase-one-node")!;
    const restartCase = real.cases.find((c) => c.case === "restart-before-read")!;
    const exp = readExpected(Buffer.from(JSON.stringify({
      format: "dacs-acceptance-expected/v1", parts: real.parts, cases: [firstCase, restartCase],
    }), "utf8"));
    const answers = [{ job: "first", by: "buyer" as const, status: "bought" }];

    // Earlier buyer challenge without a job skips cross-side pair 4 failure.
    const challengeLate = goodSeen("first");
    const bChalIdx = challengeLate.findIndex((e) => e.by === "buyer" && e.event === "challenge");
    const [bChal] = challengeLate.splice(bChalIdx, 1);
    const sSigIdx = challengeLate.findIndex((e) => e.by === "seller" && e.event === "other signature");
    challengeLate.splice(sSigIdx + 1, 0, bChal!);
    challengeLate.unshift({ event: "challenge", by: "buyer", happened: "yes" });
    const chalOut = compareRun(cat, exp, makeRun(cat, { case: "first-purchase-one-node", seen: challengeLate, answers }));
    expect(chalOut.all.some((d) => d.kind === "order-between-sides" && d.expected === "buyer challenge")).toBe(false);

    // Earlier vet record without a job marks the ref uncertain instead of failing order-mismatch or record-used-twice.
    const vetReordered = goodSeen("first");
    const vetIdx = vetReordered.findIndex((e) => e.by === "buyer" && e.event === "vet record");
    const [vetEv] = vetReordered.splice(vetIdx, 1);
    vetReordered.push(vetEv!);
    vetReordered.unshift({ event: "vet record", by: "buyer", happened: "yes", ref: VET_REF_BUYER });
    const vetOut = compareRun(cat, exp, makeRun(cat, { case: "first-purchase-one-node", seen: vetReordered, answers }));
    expect(vetOut.result).toBe("unknown");
    expect(vetOut.all.some((d) => d.kind === "order-mismatch" || d.kind === "record-used-twice")).toBe(false);

    // Later vet record without a job does not trigger cross-job record-used-twice.
    const vetAfterNoJob = [...goodSeen("first"), { event: "vet record" as const, by: "buyer" as const, happened: "yes" as const, ref: VET_REF_BUYER }];
    const reuseOut = compareRun(cat, exp, makeRun(cat, { case: "first-purchase-one-node", seen: vetAfterNoJob, answers }));
    expect(reuseOut.all.some((d) => d.kind === "record-used-twice")).toBe(false);

    // Restart without a job lowers missing-restart to unknown.
    const watchAll = EVENTS.flatMap((event) => [
      { event, by: "buyer" as const, how: "whole" as const },
      { event, by: "seller" as const, how: "whole" as const },
    ]);
    const restartNoJob = compareRun(cat, exp, makeRun(cat, {
      case: "restart-before-read",
      watched: watchAll,
      seen: [...goodSeen("first"), { event: "restart", by: "buyer", happened: "yes" }],
      answers,
    }));
    expect([restartNoJob.result, restartNoJob.first?.kind]).toEqual(["unknown", "missing-restart"]);
  });
});
