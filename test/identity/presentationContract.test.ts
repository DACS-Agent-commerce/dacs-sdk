import { describe, expect, it } from "vitest";

import { isIdentityBundle } from "../../src/artifacts/validators.js";
import { identityBundleHash } from "../../src/identity/bundle.js";
import {
  CHECK_OUTCOMES,
  CONTROL_PROVED,
  DIRECTIONS,
  ENDING_REFUSALS,
  challengeDigest,
  evaluationDigest,
  expectedEvaluations,
  hasPassed,
  isInTime,
  isSupportedKind,
  isUsedUp,
  judgeAnswer,
  newChallengeRefusal,
  presentedRefusal,
  replacementRefusal,
  type BothDirections,
  type ChallengeRecord,
  type ChallengeState,
  type Direction,
  type Evaluation,
} from "../../src/identity/presentationContract.js";
import {
  ANSWER_CASES,
  BUNDLES,
  BUYER,
  EXPECTATION_CASES,
  JOB_DEADLINE,
  KNOWN_DIGESTS,
  LEI_ASKED,
  NONCES,
  OTHER_JOB,
  OTHER_KINDS,
  OTHER_ORCHESTRATOR,
  PRESENTED_CASES,
  REPLACEMENT_CASES,
  REQUIREMENTS,
  SELLER,
  SESSION,
  STRANGER,
  UNTIL,
} from "./presentationCases.js";

function mustEvaluations(): BothDirections<Evaluation> {
  const result = expectedEvaluations(SESSION, REQUIREMENTS);
  if (!result.ok) {
    throw new Error(`expected evaluations, got ${result.refusal}`);
  }
  return result.evaluations;
}

const EVALUATIONS = mustEvaluations();

function challengeOf(
  direction: Direction,
  overrides: {
    readonly evaluation?: Evaluation;
    readonly nonce?: string;
    readonly until?: number;
  } = {},
) {
  return {
    for: overrides.evaluation ?? EVALUATIONS[direction],
    nonce: overrides.nonce ?? NONCES[direction],
    until: overrides.until ?? UNTIL,
  };
}

describe("presentation contract constants", () => {
  it("freezes shared constant lists and outcome records", () => {
    expect(DIRECTIONS).toEqual(["buyerAboutSeller", "sellerAboutBuyer"]);
    expect(Object.isFrozen(DIRECTIONS)).toBe(true);
    expect(ENDING_REFUSALS).toEqual([
      "wrong-sender",
      "late",
      "unsupported-kind",
      "control-failed",
      "check-lost",
    ]);
    expect(Object.isFrozen(ENDING_REFUSALS)).toBe(true);
    expect(CONTROL_PROVED).toBe("control proved");
    expect(Object.isFrozen(CHECK_OUTCOMES)).toBe(true);
    expect(Object.isFrozen(CHECK_OUTCOMES.proved)).toBe(true);
    expect(Object.isFrozen(CHECK_OUTCOMES.unsupported)).toBe(true);
    expect(Object.isFrozen(CHECK_OUTCOMES.failed)).toBe(true);
    expect(Object.isFrozen(CHECK_OUTCOMES.lost)).toBe(true);
  });
});

describe("both evaluations", () => {
  it("two different requirements give two evaluations", () => {
    const result = expectedEvaluations(SESSION, REQUIREMENTS);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.evaluations.buyerAboutSeller.evaluator).toBe(BUYER);
    expect(result.evaluations.buyerAboutSeller.subject).toBe(SELLER);
    expect(result.evaluations.sellerAboutBuyer.evaluator).toBe(SELLER);
    expect(result.evaluations.sellerAboutBuyer.subject).toBe(BUYER);
    expect(evaluationDigest(result.evaluations.buyerAboutSeller)).not.toBe(
      evaluationDigest(result.evaluations.sellerAboutBuyer),
    );
  });

  it("the same requirement on both sides still gives two different evaluations", () => {
    const result = expectedEvaluations(SESSION, {
      buyerAboutSeller: LEI_ASKED,
      sellerAboutBuyer: LEI_ASKED,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.evaluations.buyerAboutSeller.evaluator).toBe(BUYER);
    expect(result.evaluations.buyerAboutSeller.subject).toBe(SELLER);
    expect(result.evaluations.sellerAboutBuyer.evaluator).toBe(SELLER);
    expect(result.evaluations.sellerAboutBuyer.subject).toBe(BUYER);
    expect(evaluationDigest(result.evaluations.buyerAboutSeller)).not.toBe(
      evaluationDigest(result.evaluations.sellerAboutBuyer),
    );
  });

  for (const testCase of EXPECTATION_CASES) {
    it(testCase.title, () => {
      const result = expectedEvaluations(
        testCase.session,
        testCase.requirements,
      );
      if (testCase.expected === "ok") {
        expect(result.ok).toBe(true);
      } else {
        expect(result).toEqual({ ok: false, refusal: testCase.expected });
      }
    });
  }

  for (const direction of DIRECTIONS) {
    it(`each example has its known digest (${direction})`, () => {
      const evaluation = EVALUATIONS[direction];
      const challenge = challengeOf(direction);
      const bundle = BUNDLES[direction];
      expect({
        requirement: evaluation.requirement,
        evaluation: evaluationDigest(evaluation),
        challenge: challengeDigest(challenge),
        bundle: identityBundleHash(bundle),
      }).toEqual(KNOWN_DIGESTS[direction]);
    });

    it(`another job gives another evaluation (${direction})`, () => {
      const other = expectedEvaluations(OTHER_JOB, REQUIREMENTS);
      expect(other.ok).toBe(true);
      if (!other.ok) return;
      expect(evaluationDigest(other.evaluations[direction])).not.toBe(
        evaluationDigest(EVALUATIONS[direction]),
      );
    });

    it(`another orchestrator gives another evaluation (${direction})`, () => {
      const other = expectedEvaluations(OTHER_ORCHESTRATOR, REQUIREMENTS);
      expect(other.ok).toBe(true);
      if (!other.ok) return;
      expect(evaluationDigest(other.evaluations[direction])).not.toBe(
        evaluationDigest(EVALUATIONS[direction]),
      );
    });
  }

  it("one nonce in both directions still gives two challenges", () => {
    const result = expectedEvaluations(SESSION, {
      buyerAboutSeller: LEI_ASKED,
      sellerAboutBuyer: LEI_ASKED,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const first = challengeDigest({
      for: result.evaluations.buyerAboutSeller,
      nonce: "x",
      until: 1,
    });
    const second = challengeDigest({
      for: result.evaluations.sellerAboutBuyer,
      nonce: "x",
      until: 1,
    });
    expect(first).not.toBe(second);
  });
});

describe("one message", () => {
  for (const direction of DIRECTIONS) {
    const evaluation = EVALUATIONS[direction];
    const issued = NONCES[direction];
    const subject = evaluation.subject;
    const evaluator = evaluation.evaluator;

    for (const testCase of ANSWER_CASES) {
      it(`${testCase.title} (${direction})`, () => {
        const record: ChallengeRecord = {
          challenge: challengeOf(direction),
          state: testCase.state,
        };
        const outcome = judgeAnswer(
          record,
          {
            sender: testCase.sender(subject, evaluator),
            job: testCase.job,
            nonce: testCase.nonce(issued),
          },
          testCase.time,
          testCase.replaced,
        );
        expect(outcome).toEqual(testCase.expected);
      });
    }

    it(`the nonce of another job uses up neither job's challenge (${direction})`, () => {
      const otherEvaluations = expectedEvaluations(OTHER_JOB, REQUIREMENTS);
      expect(otherEvaluations.ok).toBe(true);
      if (!otherEvaluations.ok) return;
      const firstRecord: ChallengeRecord = {
        challenge: challengeOf(direction),
        state: "issued",
      };
      const secondRecord: ChallengeRecord = {
        challenge: {
          for: otherEvaluations.evaluations[direction],
          nonce: "e".repeat(64),
          until: UNTIL,
        },
        state: "issued",
      };
      const answer = {
        sender: subject,
        job: OTHER_JOB.job,
        nonce: issued,
      };
      const time = { now: 1, uncertainty: 0 };
      expect(judgeAnswer(firstRecord, answer, time, false)).toEqual({
        state: "issued",
        refusal: "no-issued-nonce",
        job: "goes-on",
      });
      expect(judgeAnswer(secondRecord, answer, time, false)).toEqual({
        state: "issued",
        refusal: "no-issued-nonce",
        job: "goes-on",
      });
    });
  }
});

describe("a late answer to a replaced challenge", () => {
  for (const direction of DIRECTIONS) {
    const evaluation = EVALUATIONS[direction];
    const oldNonce = NONCES[direction];
    const newerNonce = "d".repeat(64);
    const oldChallenge = challengeOf(direction);
    const newerChallenge = challengeOf(direction, {
      nonce: newerNonce,
      until: JOB_DEADLINE - 1,
    });
    const lateAnswer = {
      sender: evaluation.subject,
      job: SESSION.job,
      nonce: oldNonce,
    };

    it(`a late answer while the replacement is open changes only the old challenge (${direction})`, () => {
      const oldOutcome = judgeAnswer(
        { challenge: oldChallenge, state: "issued" },
        lateAnswer,
        { now: UNTIL + 20, uncertainty: 0 },
        true,
      );
      expect(oldOutcome).toEqual({
        state: "failed",
        refusal: "late",
        job: "goes-on",
      });

      const newerOnLate = judgeAnswer(
        { challenge: newerChallenge, state: "issued" },
        lateAnswer,
        { now: UNTIL + 20, uncertainty: 0 },
        false,
      );
      expect(newerOnLate).toEqual({
        state: "issued",
        refusal: "no-issued-nonce",
        job: "goes-on",
      });

      const newerOnAnswer = judgeAnswer(
        { challenge: newerChallenge, state: "issued" },
        { sender: evaluation.subject, job: SESSION.job, nonce: newerNonce },
        { now: UNTIL + 30, uncertainty: 0 },
        false,
      );
      expect(newerOnAnswer).toEqual({
        state: "attempted",
        refusal: null,
        job: "goes-on",
      });
      expect(CHECK_OUTCOMES.proved).toEqual({
        state: "accepted",
        refusal: null,
        job: "goes-on",
      });
    });

    it(`a late answer after the replacement was accepted changes only the old challenge (${direction})`, () => {
      const accepted = {
        for: evaluation,
        challenge: challengeDigest(newerChallenge),
        bundle: { ...BUNDLES[direction], sessionNonce: newerNonce },
      };
      const oldOutcome = judgeAnswer(
        { challenge: oldChallenge, state: "issued" },
        lateAnswer,
        { now: UNTIL + 20, uncertainty: 0 },
        true,
      );
      expect(oldOutcome).toEqual({
        state: "failed",
        refusal: "late",
        job: "goes-on",
      });

      const newerOutcome = judgeAnswer(
        { challenge: newerChallenge, state: "accepted" },
        lateAnswer,
        { now: UNTIL + 20, uncertainty: 0 },
        false,
      );
      expect(newerOutcome).toEqual({
        state: "accepted",
        refusal: "no-issued-nonce",
        job: "goes-on",
      });
      expect(presentedRefusal(accepted, evaluation)).toBeNull();
    });

    it(`the late answer again changes nothing, also once read back (${direction})`, () => {
      const first = judgeAnswer(
        { challenge: oldChallenge, state: "issued" },
        lateAnswer,
        { now: UNTIL + 20, uncertainty: 0 },
        true,
      );
      const reloaded = JSON.parse(
        JSON.stringify({ challenge: oldChallenge, state: first.state }),
      ) as ChallengeRecord;
      expect(
        judgeAnswer(
          reloaded,
          lateAnswer,
          { now: UNTIL + 40, uncertainty: 0 },
          true,
        ),
      ).toEqual({
        state: "failed",
        refusal: "already-used",
        job: "goes-on",
      });
    });

    it(`the same late answer to a challenge that was not replaced ends the unpaid job (${direction})`, () => {
      expect(
        judgeAnswer(
          { challenge: oldChallenge, state: "issued" },
          lateAnswer,
          { now: UNTIL + 20, uncertainty: 0 },
          false,
        ),
      ).toEqual({
        state: "failed",
        refusal: "late",
        job: "ends-if-unpaid",
      });
    });

    it(`a replaced challenge is late even when the clock reads an earlier time (${direction})`, () => {
      expect(
        judgeAnswer(
          { challenge: oldChallenge, state: "issued" },
          lateAnswer,
          { now: 1, uncertainty: 0 },
          true,
        ),
      ).toEqual({
        state: "failed",
        refusal: "late",
        job: "goes-on",
      });
    });

    it(`a stranger with the nonce of a replaced challenge does not end the job (${direction})`, () => {
      expect(
        judgeAnswer(
          { challenge: oldChallenge, state: "issued" },
          { sender: STRANGER, job: SESSION.job, nonce: oldNonce },
          { now: UNTIL + 20, uncertainty: 0 },
          true,
        ),
      ).toEqual({
        state: "failed",
        refusal: "wrong-sender",
        job: "goes-on",
      });
    });
  }
});

describe("how a check ends, and what counts as used up", () => {
  it("a proved control accepts the answer", () => {
    expect(CHECK_OUTCOMES.proved).toEqual({
      state: "accepted",
      refusal: null,
      job: "goes-on",
    });
  });

  it("a failed control ends the unpaid job", () => {
    expect(CHECK_OUTCOMES.failed).toEqual({
      state: "failed",
      refusal: "control-failed",
      job: "ends-if-unpaid",
    });
  });

  it("a lost check ends the unpaid job", () => {
    expect(CHECK_OUTCOMES.lost).toEqual({
      state: "failed",
      refusal: "check-lost",
      job: "ends-if-unpaid",
    });
  });

  it("an unsupported kind ends the unpaid job", () => {
    expect(CHECK_OUTCOMES.unsupported).toEqual({
      state: "failed",
      refusal: "unsupported-kind",
      job: "ends-if-unpaid",
    });
  });

  it("only an unanswered challenge is not used up", () => {
    const states: readonly ChallengeState[] = [
      "issued",
      "attempted",
      "accepted",
      "failed",
    ];
    expect(states.map(isUsedUp)).toEqual([false, true, true, true]);
  });
});

describe("the kind of presentation", () => {
  for (const direction of DIRECTIONS) {
    const evaluation = EVALUATIONS[direction];
    const challenge = challengeOf(direction);
    const bundle = BUNDLES[direction];

    it(`only a per-claim presentation is supported (${direction})`, () => {
      const candidates = [
        bundle,
        ...OTHER_KINDS.map((presentation) => ({ ...bundle, presentation })),
      ];
      for (const candidate of candidates) {
        expect(isIdentityBundle(candidate)).toBe(true);
      }
      expect(candidates.map(isSupportedKind)).toEqual([
        true,
        false,
        false,
        false,
      ]);
    });

    it(`a requirement that only prefers another kind still accepts per-claim (${direction})`, () => {
      const preferred = {
        ...LEI_ASKED,
        preferredPresentation: "siwd" as const,
      };
      const result = expectedEvaluations(SESSION, {
        buyerAboutSeller: preferred,
        sellerAboutBuyer: preferred,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const outcome = judgeAnswer(
        { challenge: { for: result.evaluations[direction], nonce: NONCES[direction], until: UNTIL }, state: "issued" },
        { sender: evaluation.subject, job: SESSION.job, nonce: NONCES[direction] },
        { now: 1, uncertainty: 0 },
        false,
      );
      expect(outcome).toEqual({
        state: "attempted",
        refusal: null,
        job: "goes-on",
      });
      expect(isSupportedKind(bundle)).toBe(true);
    });

    it(`an unsupported kind uses up the challenge first, then ends the unpaid job (${direction})`, () => {
      const outcome = judgeAnswer(
        { challenge, state: "issued" },
        { sender: evaluation.subject, job: SESSION.job, nonce: NONCES[direction] },
        { now: 1, uncertainty: 0 },
        false,
      );
      expect(outcome).toEqual({
        state: "attempted",
        refusal: null,
        job: "goes-on",
      });
      expect(isSupportedKind({ ...bundle, presentation: OTHER_KINDS[0] })).toBe(
        false,
      );
      expect(CHECK_OUTCOMES.unsupported).toEqual({
        state: "failed",
        refusal: "unsupported-kind",
        job: "ends-if-unpaid",
      });
    });

    it(`a repeat after an unsupported kind changes nothing, also once read back (${direction})`, () => {
      const reloaded = JSON.parse(
        JSON.stringify({
          challenge,
          state: CHECK_OUTCOMES.unsupported.state,
        }),
      ) as ChallengeRecord;
      expect(
        judgeAnswer(
          reloaded,
          { sender: evaluation.subject, job: SESSION.job, nonce: NONCES[direction] },
          { now: 2, uncertainty: 0 },
          false,
        ),
      ).toEqual({
        state: "failed",
        refusal: "already-used",
        job: "goes-on",
      });
    });
  }
});

describe("issuing a challenge", () => {
  const previous: ChallengeRecord = {
    challenge: challengeOf("buyerAboutSeller", { until: 7 }),
    state: "issued",
  };

  it.each([
    { uncertainty: 0, until: 9, expected: "already-ended" },
    { uncertainty: 0, until: 10, expected: "already-ended" },
    { uncertainty: 0, until: 11, expected: null },
    { uncertainty: 2, until: 9, expected: "already-ended" },
    { uncertainty: 2, until: 10, expected: "already-ended" },
    { uncertainty: 2, until: 11, expected: "already-ended" },
    { uncertainty: 2, until: 12, expected: "already-ended" },
    { uncertainty: 2, until: 13, expected: null },
  ])("first and replacement at 10 with uncertainty $uncertainty and deadline $until", ({
    uncertainty, until, expected,
  }) => {
    const time = { now: 10, uncertainty };
    expect(newChallengeRefusal({ until }, time, 100)).toBe(expected);
    expect(replacementRefusal([previous], { until }, time, 100)).toBe(expected);
  });

  it.each([
    { now: -1, uncertainty: 0 },
    { now: 10, uncertainty: -1 },
    { now: NaN, uncertainty: 0 },
    { now: 10, uncertainty: 0.5 },
  ])("refuses issuance with an invalid reading of $now and uncertainty $uncertainty", (time) => {
    expect(newChallengeRefusal({ until: 20 }, time, 100)).toBe("already-ended");
    expect(replacementRefusal([previous], { until: 20 }, time, 100)).toBe("still-open");
  });

  it("checks the job limit and earlier records before the proposed deadline", () => {
    const time = { now: 10, uncertainty: 0 };
    expect(newChallengeRefusal({ until: -1 }, time, 100)).toBe("already-ended");
    expect(newChallengeRefusal({ until: 9.5 }, time, 100)).toBe("ends-after-job");
    expect(newChallengeRefusal({ until: 9 }, time, 8)).toBe("ends-after-job");
    expect(replacementRefusal([previous], { until: 9 }, time, 10)).toBe("job-deadline-passed");
    expect(replacementRefusal([previous], { until: 6 }, { now: 6, uncertainty: 0 }, 100)).toBe("still-open");
    expect(replacementRefusal([{ ...previous, state: "attempted" }], { until: 9 }, time, 100)).toBe("already-answered");
  });
});

describe("replacing a challenge", () => {
  for (const direction of DIRECTIONS) {
    for (const testCase of REPLACEMENT_CASES) {
      it(`${testCase.title} (${direction})`, () => {
        const records = testCase.entries.map((entry, index) => ({
          challenge: challengeOf(direction, {
            nonce: index === 0 ? NONCES[direction] : `d${index}`.repeat(32),
            until: entry.until,
          }),
          state: entry.state,
        })) as [ChallengeRecord, ...ChallengeRecord[]];
        expect(
          replacementRefusal(
            records,
            { until: testCase.nextUntil },
            testCase.time,
            JOB_DEADLINE,
          ),
        ).toBe(testCase.expected);
      });
    }
  }

  it("a first challenge that would end after the job is refused", () => {
    const time = { now: 10, uncertainty: 0 };
    expect(newChallengeRefusal({ until: JOB_DEADLINE }, time, JOB_DEADLINE)).toBeNull();
    expect(newChallengeRefusal({ until: JOB_DEADLINE + 1 }, time, JOB_DEADLINE)).toBe(
      "ends-after-job",
    );
  });

  it("a deadline that is not a whole number is never in time and has never passed", () => {
    const badDeadlines: readonly unknown[] = [
      "2000000",
      Infinity,
      NaN,
      0.5,
      undefined,
    ];
    for (const deadline of badDeadlines) {
      expect(isInTime({ now: 0, uncertainty: 0 }, deadline as number)).toBe(
        false,
      );
      expect(
        hasPassed({ now: 3_000_000, uncertainty: 0 }, deadline as number),
      ).toBe(false);
    }
  });
});

describe("handing an answer on", () => {
  for (const direction of DIRECTIONS) {
    const expected = EVALUATIONS[direction];
    const baseBundle = BUNDLES[direction];

    for (const testCase of PRESENTED_CASES) {
      it(`${testCase.title} (${direction})`, () => {
        const presentedFor = testCase.presentedFor(direction, EVALUATIONS);
        const presentedBy = testCase.presentedBy(
          expected.subject,
          expected.evaluator,
        );
        expect(
          presentedRefusal(
            {
              for: presentedFor,
              challenge: challengeDigest(challengeOf(direction)),
              bundle: { ...baseBundle, presentedBy },
            },
            expected,
          ),
        ).toBe(testCase.expected);
      });
    }
  }
});
