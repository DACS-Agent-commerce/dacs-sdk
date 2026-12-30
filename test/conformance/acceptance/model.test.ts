import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  CHECKS, FIRST, STEPS, end, play, search, spread, tally, type CheckName, type Expected, type Job, type Side, type State,
} from "./model.js";
import { COUNTS, readCatalog, type Counted } from "./trace.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const CATALOG = readCatalog(new Uint8Array(readFileSync(join(HERE, "catalog.json"))));
const SCENARIOS = JSON.parse(readFileSync(join(HERE, "scenarios.json"), "utf8")) as {
  readonly format: string;
  readonly parts: Readonly<Record<string, readonly string[]>>;
  readonly cases: readonly Expected[];
};
const { parts, cases } = SCENARIOS;
const at = (...course: string[]): State => play(spread(parts, course)).state;

/** Groups that ask for no course of this model: Standard cases, known differences, chain records, and payment proof. */
const NOT_PURCHASES = new Set(["standard", "targeted-failures", "drift-failures", "agreement-record", "payment-proof"]);
const isModelled = (entry: (typeof CATALOG.cases)[number]): boolean =>
  !NOT_PURCHASES.has(entry.group) && !(entry.group === "credentials" && entry.needs.every((n) => n.kind === "fixture"));

/** Facts that can only bar a step. */
const BARS = [
  "the profiles differ", "both sides are one party", "a fact is missing for the page",
  "a limit no longer allows it", "the transfer differs from the checked text",
  "the buyer's own list cannot be read", "the seller's own list cannot be read",
  "the buyer leaves the seller's own list", "the buyer is on the seller's own list again",
  "the purchase requires a credential", "the time limit of a required credential runs out",
];
const SECOND = [
  "2 prepares the purchase", "2 offers another job's match", "2 reads the credentials",
  "2 asks a node for a credential", "2 saves the reading", "2 hands the payment out",
  "2 asks the wallet to pay", "2 reads the payment back", "2 fetches the goods",
  "2 stops", "2 starts again", "the seller answers to 2",
  "2 finds: pass", "2 finds: fail", "2 finds: refused", "2 finds: unclear",
];
const AT_LEAST = new Set<Counted>(["prompt", "other signature", "write", "committed write"]);
const every = cases.flatMap((entry) => entry.jobs.flatMap((job) => job.courses.map((course) => ({ entry, job, course }))));
const run = (job: Job, course: readonly string[], without?: CheckName) => play(spread(parts, course), at(...(job.before ?? [])), without);
const jobsOf = (id: string): readonly Job[] => {
  const found = cases.find((entry) => entry.case === id);
  if (!found) throw new Error(`missing scenario: ${id}`);
  return found.jobs;
};

describe("acceptance model", () => {
  it("gives every listed case of a purchase its course, and no other case", () => {
    expect(cases.map((entry) => entry.case)).toEqual(CATALOG.cases.filter(isModelled).map((entry) => entry.id));
  });

  it("leaves a case undecided exactly when the list does, with the same reason", () => {
    const open = CATALOG.cases.filter((entry) => isModelled(entry) && /^waits for (a ruling|an answer)$/.test(entry.state));
    expect(cases.filter((entry) => entry.undecided).map((entry) => [entry.case, entry.undecided]))
      .toEqual(open.map((entry) => [entry.id, entry.waitsFor]));
  });

  it("plays every course to its end and reason", () => {
    for (const { entry, job, course } of every) {
      const { state } = run(job, course);
      expect([end(state), state.why], `${entry.case} / ${job.job}`).toEqual([job.end, job.why ?? ""]);
    }
  });

  it("counts in every course what the file says", () => {
    for (const entry of cases) {
      for (const job of entry.jobs) {
        const runs = job.courses.map((course) => run(job, course));
        const expected: { [S in Side]?: { [C in Counted]?: readonly [number, number | null] } } = {};
        for (const by of ["buyer", "seller"] as const satisfies readonly Side[]) {
          const out: { [C in Counted]?: readonly [number, number | null] } = {};
          for (const event of COUNTS) {
            if (event === "credential question") {
              if (runs.some((r) => tally(r.seen, "credential call", by) > 0)) out[event] = [0, null];
              continue;
            }
            const seen = runs.map((r) => tally(r.seen, event, by));
            if (seen.some((n) => n > 0)) out[event] = [Math.min(...seen), AT_LEAST.has(event) ? null : Math.max(...seen)];
          }
          if (Object.keys(out).length > 0) expected[by] = out;
        }
        expect(job.counts, `${entry.case} / ${job.job}`).toEqual(expected);
      }
    }
  });

  it("counts repeated questions separately and copies of one Vet record once", () => {
    const seen = [
      { event: "credential question", by: "buyer", ref: "request" },
      { event: "vet record", by: "buyer", ref: "record" },
    ] as const;
    expect(tally([...seen, ...seen], "credential question", "buyer")).toBe(2);
    expect(tally([...seen, ...seen], "vet record", "buyer")).toBe(1);
  });

  it("issues a challenge in every nonce privacy job, including a refusal", () => {
    for (const { entry, job, course } of every) {
      if (!entry.case.startsWith("nonce-")) continue;
      const { seen } = run(job, course);
      expect(tally(seen, "challenge", "seller"), entry.case).toBe(1);
    }
  });

  it("sends the signed check once and counts a commitment only with the evaluator's receipt", () => {
    for (const id of ["requirements-swapped", "vet-receipt-from-wrong-writer", "right-signer-wrong-writer"]) {
      for (const job of jobsOf(id)) {
        for (const course of job.courses) {
          const { seen } = run(job, course);
          expect(tally(seen, "write", "seller"), id).toBe(1);
          expect(tally(seen, "committed write", "seller"), id).toBe(job.job === "with own receipt" ? 1 : 0);
        }
      }
    }
  });

  it("asks the node during a proof or reply check and reuses a current pass without a question", () => {
    for (const entry of cases) {
      for (const job of entry.jobs) {
        const reply = /^(proof-|node-)/.test(entry.case) && job.job !== "second";
        const reuse = ["two-node-exit-campaign", "same-seller-node-a-then-node-b", "two-addresses-one-node", "second-job-same-node"]
          .includes(entry.case) && job.job === "second";
        if (!reply && !reuse) continue;
        for (const course of job.courses) {
          const { seen } = run(job, course);
          expect(tally(seen, "credential call", "buyer"), entry.case).toBe(1);
          expect(tally(seen, "credential question", "buyer") > 0, entry.case).toBe(reply);
        }
      }
    }
  });

  it("finishes the paid purchase and starts nothing new once the seller leaves the list", () => {
    for (const id of ["seller-off-list-after-payment-served", "seller-off-list-after-payment", "seller-off-list-new-job-with-old-pair"]) {
      const jobs = jobsOf(id);
      expect(jobs.map((job) => job.end), id).toEqual(["bought", "not started"]);
      expect(jobs[1]!.counts, id).toEqual({});
    }
  });

  it("checks a listed version against the program's profile", () => {
    const job = jobsOf("version-not-the-listed-one")[0]!;
    const { state, seen } = run(job, job.courses[0]!);
    expect([state.listed, state.wrong, end(state), seen]).toEqual(["yes", "profile", "not started", []]);
  });

  it("gives each side one signed record and one expected write when one check fails or is unclear", () => {
    for (const [id, failingSide] of [["seller-rejects-buyer-in-vet", "seller"], ["buyer-rejects-seller-in-vet", "buyer"]] as const) {
      const job = jobsOf(id)[0]!;
      const { seen } = run(job, job.courses[0]!);
      expect([job.counts.buyer?.["vet record"], job.counts.seller?.["vet record"]], id).toEqual([[1, 1], [1, 1]]);
      expect([job.counts[failingSide]?.write, job.counts[failingSide]?.["committed write"]], id).toEqual([[1, null], [1, null]]);
      expect([tally(seen, "write", failingSide), tally(seen, "committed write", failingSide)], id).toEqual([1, 1]);
    }
    for (const job of jobsOf("one-unclear-record")) {
      const unclearSide = job.job === "about the seller" ? "buyer" : "seller";
      const { seen } = run(job, job.courses[0]!);
      expect([job.counts.buyer?.["vet record"], job.counts.seller?.["vet record"]], job.job).toEqual([[1, 1], [1, 1]]);
      expect([job.counts[unclearSide]?.write, job.counts[unclearSide]?.["committed write"]], job.job).toEqual([[1, null], [1, null]]);
      expect([tally(seen, "write", unclearSide), tally(seen, "committed write", unclearSide)], job.job).toEqual([1, 1]);
    }
    play(["no: the seller signs its check", "close", "the operator stops the job", "no: the seller signs its check"],
      at("= prepared", "= start", "= buyer passes", "= buyer known", "the seller reads the credentials", "the seller saves the reading", "the seller finds: fail"));
    play(["the seller leaves the own list", "no: write the buyer's check"],
      at("= prepared", "= start", "= seller passes", "= seller known", "1 reads the credentials", "1 saves the reading", "1 finds: fail", "close", "ask the wallet to sign the check", "the wallet answers"));
    play(["the seller leaves the own list", "no: write the buyer's check"],
      at("= prepared", "= start", "= seller passes", "= seller known", "1 reads the credentials", "1 saves the reading", "1 finds: unclear", "close", "ask the wallet to sign the check", "the wallet answers"));
  });

  it("asks for a failed or unclear check only while running and still listed", () => {
    for (const result of ["fail", "unclear"]) {
      const state = at("= prepared", "= start", "= seller passes", "= seller known", "1 reads the credentials",
        "1 saves the reading", "1 finds: " + result, "close");
      play(["ask the wallet to sign the check"], state);
      play(["the operator stops the job", "no: ask the wallet to sign the check"], state);
      play(["the seller leaves the own list", "no: ask the wallet to sign the check"], state);
    }
  });

  it("keeps the signature of a failure that comes after the seller left the own list, and asks for no second one", () => {
    const { state, seen } = play([
      "the seller leaves the own list", "the wallet answers", "no: write the buyer's check",
      "the seller is on the own list again", "no: ask the wallet to sign the check", "write the buyer's check",
    ], at("= prepared", "= start", "= seller known", "1 reads the credentials", "1 saves the reading", "1 finds: fail", "close", "ask the wallet to sign the check"));
    expect([state.job, state.buyer, tally(seen, "vet record", "buyer"), tally(seen, "write", "buyer")]).toEqual(["closed", "fail sent", 1, 1]);
  });

  it("ends a purchase with one unclear record and lets nothing go on", () => {
    for (const job of jobsOf("one-unclear-record")) {
      const unclearSide = job.job === "about the seller" ? "buyer" : "seller";
      const { state, seen } = run(job, job.courses[0]!);
      expect([end(state), state.why, tally(seen, "vet record", unclearSide), tally(seen, "write", unclearSide)], job.job)
        .toEqual(["closed", "a check was unclear", 1, 1]);
      play(["no: ask the wallet to sign the Agreement", "no: show Pay"], state);
    }
    play(["close", "the operator stops the job", "no: the seller signs its check"],
      at("= prepared", "= start", "= buyer known", "the seller reads the credentials", "the seller saves the reading", "the seller finds: unclear"));
  });

  it("closes a job with an approved payment only while nothing is handed out, in either order", () => {
    const approved = at("= to Pay", "= approve Pay");
    const handedOut = play(["1 hands the payment out"], approved).state;
    const closed = play(["the seller leaves the own list", "close", "the seller is on the own list again", "no: 1 hands the payment out", "no: 2 hands the payment out"], approved).state;
    expect([end(closed), closed.why, closed.payments]).toEqual(["closed", "the version match ended", 0]);
    const paid = play(["the seller leaves the own list", "no: close", "no: the buyer cancels", "1 asks the wallet to pay", "the wallet signs and sends the payment", "no: close"], handedOut).state;
    expect([end(paid), paid.payments]).toEqual(["held", 1]);
    const stopped = play(["no: 2 hands the payment out", "1 stops", "1 starts again", "the seller leaves the own list", "no: close", "no: 1 asks the wallet to pay"], handedOut).state;
    expect([end(stopped), stopped.payments]).toEqual(["held", 0]);
    const cancelled = play(["the buyer cancels", "no: 1 hands the payment out"], approved).state;
    expect([end(cancelled), cancelled.why]).toEqual(["closed", "the buyer cancelled"]);
  });

  it("ignores a receipt from another writer without ending the job", () => {
    for (const id of ["vet-receipt-from-wrong-writer", "right-signer-wrong-writer"]) {
      const [withoutOwn, withOwn] = jobsOf(id);
      const r1 = run(withoutOwn!, withoutOwn!.courses[0]!);
      const r2 = run(withOwn!, withOwn!.courses[0]!);
      expect([end(r1.state), r1.state.why], id).toEqual(["closed", "the time is over"]);
      expect(end(r2.state), id).toBe("bought");
    }
  });

  it("starts nothing while the own list says no or can't be read, while a paid buyer still reads", () => {
    const [nothingPrepared, preparedUnpaid, handedOut] = jobsOf("own-list-unreadable-holds");
    expect(end(run(nothingPrepared!, nothingPrepared!.courses[0]!).state)).toBe("not started");
    expect(end(run(preparedUnpaid!, preparedUnpaid!.courses[0]!).state)).toBe("open");
    expect(end(run(handedOut!, handedOut!.courses[0]!).state)).toBe("bought");
    const [notListed] = jobsOf("seller-not-on-own-list-not-started");
    expect(end(run(notListed!, notListed!.courses[0]!).state)).toBe("not started");
    const [notServed] = jobsOf("buyer-not-on-sellers-list-closed");
    const r = run(notServed!, notServed!.courses[0]!);
    expect([end(r.state), r.state.why, tally(r.seen, "challenge", "seller"), tally(r.seen, "vet record", "seller")])
      .toEqual(["closed", "an answer was refused", 0, 0]);
    play(["the buyer leaves the seller's own list", "no: the seller asks for proof of control"],
      at("= prepared", "= start"));
    play(["the buyer leaves the seller's own list", "no: the seller answers to 1"],
      at("= prepared", "= start", "the buyer asks for proof of control"));
    play(["the buyer leaves the seller's own list", "no: the seller signs its check"],
      at("= prepared", "= start", "= buyer known", "the seller reads the credentials", "the seller saves the reading", "the seller finds: pass"));
  });

  it("goes on with a credential that failed or couldn't be read, unless the purchase requires it", () => {
    for (const id of ["credential-shown-as-read", "credential-not-given-blocks-nothing", "failed-credential-not-required", "credential-unreadable-not-required"]) {
      const job = jobsOf(id)[0]!;
      expect(end(run(job, job.courses[0]!).state), id).toBe("bought");
    }
    const [missing, fails, unreadable, ends] = [
      "required-credential-missing-ends-purchase",
      "required-credential-fails",
      "required-credential-not-readable",
      "credential-ends-before-payment",
    ].map((id) => jobsOf(id)[0]!);
    for (const [job, why] of [[missing!, "a check failed"], [fails!, "a check failed"], [unreadable!, "a check was unclear"], [ends!, "a required credential ended"]] as const) {
      const { state } = run(job, job.courses[0]!);
      expect([end(state), state.why], job.job).toEqual(["closed", why]);
    }
    play(["the buyer cancels", "no: a credential comes out as fail"],
      at("the purchase requires a credential", "= prepared", "= start", "= seller known", "1 reads the credentials"));
    play(["the buyer cancels", "no: a credential comes out as error"],
      at("the purchase requires a credential", "= prepared", "= start", "= buyer known", "the seller reads the credentials"));
  });

  it("delivers one payment at most once across a restart and never delivers a second purchase claiming it", () => {
    const twice = jobsOf("same-payment-claimed-twice-for-one-purchase")[0]!;
    const rTwice = run(twice, twice.courses[0]!);
    expect([end(rTwice.state), tally(rTwice.seen, "payment", "buyer"), tally(rTwice.seen, "delivery", "seller")]).toEqual(["bought", 1, 1]);
    const [first, second, cFirst, cSecond] = jobsOf("one-payment-claimed-for-two-purchases");
    for (const paidJob of [first!, cFirst!]) {
      const r = run(paidJob, paidJob.courses[0]!);
      expect([end(r.state), tally(r.seen, "payment", "buyer"), tally(r.seen, "delivery", "seller")], paidJob.job).toEqual(["bought", 1, 1]);
    }
    for (const refusedJob of [second!, cSecond!]) {
      const r = run(refusedJob, refusedJob.courses[0]!);
      expect([end(r.state), tally(r.seen, "payment", "buyer"), tally(r.seen, "delivery", "seller")], refusedJob.job).toEqual(["open", 0, 0]);
      expect(refusedJob.counts.buyer?.payment, refusedJob.job).toBeUndefined();
      expect(refusedJob.counts.seller?.delivery, refusedJob.job).toBeUndefined();
    }
  });

  it("never lets one barring fact erase another", () => {
    play(["the transfer differs from the checked text", "no: a fact is missing for the page", "no: 1 asks the wallet to pay"],
      at("= to Pay", "= approve Pay", "1 hands the payment out"));
    play(["the profiles differ", "no: a fact is missing for the page", "no: 1 prepares the purchase"]);
  });

  it("refuses replacing a challenge when the seller is down or has left the own list, and refuses prompting the wallet after Pay expired", () => {
    play(["the seller stops", "no: the seller replaces its challenge"], at("= prepared", "= start", "the seller asks for proof of control"));
    play(["the seller leaves the own list", "no: the buyer replaces its challenge"], at("= prepared", "= start", "the buyer asks for proof of control"));
    play(["the time of Pay ends", "no: 1 asks the wallet to pay"], at("= to Pay", "= approve Pay", "1 hands the payment out"));
  });

  it("reads credentials again after a stop only while nothing is saved", () => {
    const reread = play([
      "1 reads the credentials", "1 stops", "1 starts again", "no: close",
      "no: 1 saves the reading", "1 reads the credentials", "1 saves the reading",
      "no: 1 reads the credentials", "no: 2 reads the credentials", "no: 2 saves the reading",
    ], at("= prepared", "= start", "= seller known"));
    expect([reread.state.reading, reread.state.calls, tally(reread.seen, "credential call", "buyer")]).toEqual(["saved", 2, 2]);
    const saved = play([
      "1 reads the credentials", "1 saves the reading", "1 stops", "1 starts again",
      "no: 1 reads the credentials", "no: 2 reads the credentials", "no: 2 saves the reading",
      "1 finds: pass",
    ], at("= prepared", "= start", "= seller known"));
    expect([saved.state.reading, saved.state.calls, saved.state.buyer]).toEqual(["saved", 1, "pass"]);
    play(["1 saves the reading", "no: 2 saves the reading"],
      { ...at("= prepared", "= start", "= seller known", "1 reads the credentials"), two: "read" });
    const sellerReread = play([
      "the seller reads the credentials", "the seller stops", "the seller starts again", "no: close",
      "no: the seller saves the reading", "the seller reads the credentials", "the seller saves the reading",
      "no: the seller reads the credentials",
    ], at("= prepared", "= start", "= buyer known"));
    expect([sellerReread.state.sellerReading, sellerReread.state.sellerCalls, tally(sellerReread.seen, "credential call", "seller")]).toEqual(["saved", 2, 2]);
    const sellerSaved = play([
      "the seller reads the credentials", "the seller saves the reading", "the seller stops", "the seller starts again",
      "no: the seller reads the credentials", "the seller finds: pass",
    ], at("= prepared", "= start", "= buyer known"));
    expect([sellerSaved.state.sellerReading, sellerSaved.state.sellerCalls, sellerSaved.state.seller]).toEqual(["saved", 1, "pass"]);
    play(["no: the seller saves the reading"],
      { ...at("= prepared", "= start", "= buyer known", "the seller reads the credentials", "the seller saves the reading"), other: "read" });
  });

  it("checks the own list again after restarting a prepared purchase", () => {
    const { state, seen } = play(spread(parts, [
      "= prepared", "1 stops", "the buyer's own list cannot be read", "1 starts again",
      "no: show Start", "no: close", "the seller is on the own list again", "= no second prepare",
      "= start", "= checks", "= agree", "= all of Pay",
    ]));
    expect([end(state), state.calls, state.payments, tally(seen, "prompt", "buyer")]).toEqual(["bought", 1, 1, 6]);
  });

  it.each([
    { saved: false, calls: 2 },
    { saved: true, calls: 1 },
  ])("lets the second process finish a reading after restart with saved = $saved", ({ saved, calls }) => {
    const { state, seen } = play(spread(parts, [
      "= prepared", "= start", "= seller passes", "= seller known", "1 reads the credentials",
      ...(saved ? ["1 saves the reading"] : []), "= restart", "no: 1 saves the reading", "no: close",
      ...(saved ? [] : ["2 reads the credentials", "no: 1 reads the credentials", "2 saves the reading"]),
      "= no second read", "2 finds: pass", "no: 1 finds: pass", "no: 2 finds: pass",
      "ask the wallet to sign the check", "the wallet answers", "write the buyer's check",
      "the buyer's check is proven", "= agree", "= all of Pay",
    ]));
    expect([end(state), state.reading, state.calls, state.payments]).toEqual(["bought", "saved", calls, 1]);
    const events = ["credential call", "credential question", "vet record"] as const;
    expect(events.map((event) => tally(seen, event, "buyer"))).toEqual([calls, 0, 1]);
  });

  it("closes an interrupted check when the seller's answer was not saved", () => {
    const { state, seen } = play(spread(parts, [
      "= prepared", "= start", "= seller passes", "= seller known", "= restart",
      "no: the seller answers to 1", "no: the seller answers to 2", "= no second read", "close",
    ]));
    expect([end(state), state.why, state.calls, state.payments]).toEqual(["closed", "the check was interrupted", 0, 0]);
    expect(tally(seen, "vet record", "buyer")).toBe(0);
  });

  it("holds the hand-out across restart without a wallet request from either process", () => {
    const { state, seen } = play(spread(parts, [
      "1 hands the payment out", "= restart", "= no second payment", "no: 2 asks the wallet to pay",
      "no: the wallet signs and sends the payment", "2 reads the payment back",
    ]), at("= to Pay", "= approve Pay"));
    expect([end(state), state.calls, state.payments, seen]).toEqual(["held", 1, 0, []]);
  });

  it("looks up each pending write after restart without sending it again", () => {
    for (const [write, restart, proof] of [
      ["write the seller's check", ["the seller stops", "the seller starts again"], "the seller's check is proven"],
      ["write the buyer's check", ["= restart"], "the buyer's check is proven"],
      ["write the Agreement", ["= restart"], "the Agreement is proven"],
    ] as const) {
      const whole = spread(parts, ["= whole"]);
      const atWrite = whole.indexOf(write);
      const { state, seen } = play([
        ...whole.slice(0, atWrite + 1), ...spread(parts, restart), "no: " + write, proof, "no: " + proof,
        ...whole.slice(atWrite + 2),
      ]);
      expect([end(state), state.calls, state.payments], write).toEqual(["bought", 1, 1]);
      for (const event of ["write", "committed write"] as const) {
        expect([tally(seen, event, "buyer"), tally(seen, event, "seller")], write).toEqual([2, 1]);
      }
    }
  });

  it("proves a pending failed or unclear check after restart without signing or writing again", () => {
    for (const id of ["seller-rejects-buyer-in-vet", "buyer-rejects-seller-in-vet", "one-unclear-record"]) {
      for (const job of jobsOf(id)) {
        const course = job.courses[0]!;
        const side = course.includes("write the buyer's check") ? "buyer" : "seller";
        const write = `write the ${side}'s check`;
        const proof = `the ${side}'s check is proven`;
        const restart = side === "buyer"
          ? ["= restart", "no: ask the wallet to sign the check"]
          : ["the seller stops", "the seller starts again", "no: the seller signs its check"];
        const { state, seen } = run(job, [
          ...course.slice(0, course.indexOf(write) + 1), ...restart, "no: " + write, proof, "no: " + proof,
        ]);
        expect([end(state), state[side], state.payments]).toEqual([
          "closed", id === "one-unclear-record" ? "unclear proven" : "fail proven", 0,
        ]);
        for (const event of ["vet record", "write", "committed write"] as const) {
          expect(tally(seen, event, side), event).toBe(1);
        }
      }
    }
  });

  it("resumes each step of a direct or delegated purchase with the expected calls and payments", () => {
    for (const course of jobsOf("first-purchase-one-node")[0]!.courses) {
      const whole = spread(parts, course);
      for (const [i, line] of whole.entries()) {
        const interrupted = line === "the seller answers to 1";
        const reading = line === "1 reads the credentials";
        const held = line === "1 hands the payment out";
        const later = whole.slice(i + 1);
        const resume = interrupted ? ["no: 1 reads the credentials", "close"]
          : held ? ["no: 1 asks the wallet to pay", "no: close"]
            : reading ? ["no: close", line, ...later] : later;
        const { state, seen } = play([...whole.slice(0, i + 1), "1 stops", "1 starts again", ...resume]);
        const want = interrupted ? ["closed", 0, 0] : held ? ["held", 1, 0] : ["bought", reading ? 2 : 1, 1];
        expect([end(state), state.calls, state.payments], line).toEqual(want);
        expect([end(state), tally(seen, "credential call", "buyer"), tally(seen, "payment", "buyer")], line).toEqual(want);
      }
    }
  });

  it("asks once who the buyer is, and asks again for a lost signature only on the same saved check", () => {
    play(["no: ask the wallet who the buyer is"], at("= prepared", "= start", "the seller asks for proof of control", "ask the wallet who the buyer is",
      "the wallet's answer is lost", "= restart"));
    const { state, seen } = play(["ask the wallet to sign the check", "the wallet answers", "no: ask the wallet to sign the check"],
      at("= prepared", "= start", "= seller known", "1 reads the credentials", "1 saves the reading", "1 finds: pass", "ask the wallet to sign the check", "the wallet's answer is lost", "= restart"));
    expect([state.buyer, tally(seen, "vet record", "buyer")]).toEqual(["pass signed", 1]);
  });

  it("allows the three identity signatures of a delegated purchase only in turn and before any other buyer step", () => {
    const first = jobsOf("first-purchase-one-node")[0]!;
    expect(first.courses).toEqual([["= whole"], ["= delegated whole"]]);
    const direct = run(first, first.courses[0]!);
    const delegated = run(first, first.courses[1]!);
    expect([end(delegated.state), tally(delegated.seen, "prompt", "buyer"), tally(delegated.seen, "other signature", "buyer")]).toEqual(["bought", 8, 5]);
    expect([tally(direct.seen, "prompt", "buyer"), tally(direct.seen, "other signature", "buyer")]).toEqual([6, 3]);
    play(["no: ask the wallet to open the session"], at("= prepared"));
    play(["no: ask the wallet to open the session"], at("= prepared", "= start", "the buyer asks for proof of control"));
    const openOnePending = at("= prepared", "= start", "ask the wallet to open the session");
    play(["no: the buyer asks for proof of control", "no: the seller asks for proof of control"], openOnePending);
    const openOne = play(["the wallet answers"], openOnePending).state;
    play(["no: the buyer asks for proof of control", "no: the seller asks for proof of control"], openOne);
    const openTwo = play(["ask the wallet to open the session", "the wallet answers"], openOne).state;
    play(["no: ask the wallet to open the session", "no: the buyer asks for proof of control"], openTwo);
    const asked = play(["the seller asks for proof of control", "ask the wallet who the buyer is", "the wallet's answer is lost"], openTwo).state;
    play(["no: ask the wallet to open the session", "no: ask the wallet who the buyer is"], asked);
    const closed = play(["the seller leaves the own list", "close", "the seller is on the own list again", "the wallet answers", "no: ask the wallet to open the session"], openOnePending).state;
    expect(closed.identity).toBe("none");
    expect(() => play(["the seller leaves the own list", "close", "the seller is on the own list again", "the wallet answers"], openOnePending, "a closed job stays closed")).toThrow(/a late answer that was used/);
    expect(() => play(["the deadline comes", "ask the wallet to open the session"], at("= prepared", "= start"), "no step at the deadline")).toThrow(/a new step after the end/);
  });

  it("tells two nodes from two addresses of one node", () => {
    const nodes = (id: string) => new Set(jobsOf(id).map((job) => job.node)).size;
    expect(["two-node-exit-campaign", "same-seller-node-a-then-node-b", "two-addresses-one-node"].map(nodes)).toEqual([2, 2, 1]);
  });

  it("takes nothing from the product", () => {
    const imports = readFileSync(join(HERE, "model.ts"), "utf8").match(/^import .*$|\bimport\(|\brequire\(/gm);
    expect(imports).toEqual(['import type { Counted } from "./trace.js";']);
  });

  it("knows every step that a course names", () => {
    const named = every.flatMap(({ job, course }) => spread(parts, [...(job.before ?? []), ...course])).map((line) => line.replace(/^no: /, ""));
    expect([...new Set<string>(named)].filter((name) => !Object.hasOwn(STEPS, name))).toEqual([]);
  });

  it("finds no forbidden course with two processes and a stop at any step", () => {
    const found = search(undefined, FIRST, BARS);
    expect([found.broken, found.course]).toEqual([null, []]);
  }, 60_000);

  it("finds no forbidden course with one process and every fact that can bar a step", () => {
    const found = search(undefined, FIRST, [...SECOND, "the operator stops the job", "a payment fact cannot be read",
      "the purchase requires a credential", "the time limit of a required credential runs out"]);
    expect([found.broken, found.course]).toEqual([null, []]);
  }, 60_000);

  it("finds no forbidden course when a credential is required and can expire", () => {
    const found = search(undefined, { ...FIRST, requires: true }, [...BARS.slice(0, -2), "the purchase requires a credential"]);
    expect([found.broken, found.course]).toEqual([null, []]);
  }, 60_000);

  it("finds no forbidden course when both processes hold a reading", () => {
    const found = search(undefined, { ...at("= prepared", "= start", "= seller known", "1 reads the credentials"), two: "read" }, BARS);
    expect([found.broken, found.course]).toEqual([null, []]);
  }, 60_000);

  const PAY = ["= to Pay"];
  const APPROVED = [...PAY, "= approve Pay"];
  const HANDED = [...APPROVED, "1 hands the payment out"];
  const SENT = [...APPROVED, "= send"];
  const BARRED = "a payment that something bars";
  const NO_LIST = "a payment to a seller who isn't on the own list";
  const NO_BUYER = "a payment without the buyer's approval";

  const BY_SEARCH: readonly (readonly [CheckName, State, string, (readonly string[])?])[] = [
    ["a saved reading stays", at("= prepared", "= start", "= seller known", "1 reads the credentials", "1 saves the reading"), "a reading that replaces a saved one", [...BARS, ...SECOND]],
    ["a saved reading stays", { ...at("= prepared", "= start", "= seller known", "1 reads the credentials"), two: "read" }, "a reading that replaces a saved one", [...BARS, "1 reads the credentials", "2 reads the credentials", "the seller reads the credentials"]],
    ["the match is of this job", FIRST, "a version match of another job", [...BARS, ...SECOND]],
    ["the seller is on the own list", FIRST, NO_LIST, [...BARS, ...SECOND]],
    ["still on the own list", at(...PAY), NO_LIST, BARS],
    ["a required credential still counts", at("the purchase requires a credential", ...PAY), BARRED, [...SECOND]],
    ["an unclear record ends the purchase", { ...at("= prepared", "= start", "= buyer passes"), seller: "unclear signed" }, "a purchase that goes on after an unclear record", [...BARS, ...SECOND]],
    ["a closed job stays closed", at("= prepared", "= start", "= seller known", "1 reads the credentials", "1 saves the reading", "1 finds: pass", "ask the wallet to sign the check"), "a late answer that was used", BARS],
    ["a closed job stays closed", at("= prepared", "= start", "= checks", "the seller leaves the own list", "close", "the seller is on the own list again"), "a wallet request after closing", BARS],
    ["closed only when proven unpaid", at(...SENT), "a closed job that may be paid", BARS],
    ["both checks are proven", at("= prepared", "= start", "= buyer passes"), "a payment before both checks passed", [...BARS, ...SECOND]],
    ["only a proven record counts", at("= prepared", "= start"), "a check that passed without its record", [...BARS, ...SECOND]],
    ["only Approve on the page", at(...PAY), NO_BUYER, BARS],
    ["the time of Pay", at(...APPROVED), NO_BUYER, BARS],
    ["the time of Pay before the signature", at(...HANDED), NO_BUYER, BARS],
    ["nothing is paid again", at(...SENT), "a second payment", [...BARS, ...SECOND]],
    ["the proof is of this payment", at(...SENT), "a payment counted without its proof", BARS],
    ["no step at the deadline", at(...PAY), BARRED, BARS],
    ["no step at the deadline", at("= prepared", "= start", "= checks", "the deadline comes"), "a new step after the end", BARS],
    ["a stop blocks new effects", at(...PAY), BARRED, BARS],
    ["limits are read again", at(...APPROVED), BARRED, undefined],
    ["the transfer is the checked one", at(...HANDED), BARRED, undefined],
    ["a paid buyer reads", at(...SENT), "a paid buyer who cannot read", BARS],
  ];
  for (const [name, from, broken, leaveOut] of BY_SEARCH) {
    it(`the search finds ${broken} when a check is missing: ${name}`, () => {
      expect(search(name, from, leaveOut).broken).toBe(broken);
    });
  }

  const BY_COURSE: readonly (readonly [CheckName, string])[] = [
    ["one write for each record", "write-reply-lost-then-restart"],
    ["a used code is not taken again", "changed-answer-after-good-one"],
    ["a replaced challenge ends nothing", "late-answer-while-replacement-open"],
    ["a code in use is not public", "identity-bundle-shared-while-challenge-open"],
  ];
  for (const [name, id] of BY_COURSE) {
    it(`a listed course notices when a check is missing: ${name}`, () => {
      const job = jobsOf(id)[0]!;
      expect(() => run(job, job.courses[0]!, name)).toThrow();
    });
  }

  it("a course of its own notices when a check is missing: one identity question", () => {
    const from = at("= prepared", "= start", "the seller asks for proof of control", "ask the wallet who the buyer is", "the wallet's answer is lost");
    expect(() => play(["no: ask the wallet who the buyer is"], from, "one identity question")).toThrow();
  });

  it("takes every named check out at least once", () => {
    const taken = new Set([...BY_SEARCH.map(([name]) => name), ...BY_COURSE.map(([name]) => name), "one identity question"]);
    expect([...taken].sort()).toEqual([...CHECKS].sort());
  });
});
