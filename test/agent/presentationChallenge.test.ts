import { describe, expect, it } from "vitest";
import {
  acceptedChallenge,
  closeOpenChallenges,
  decideAnswer,
  decideAsk,
  decideCheck,
  nonceIsUsedUp,
  type AskDecision,
  type ChallengeAsk,
  type ChallengeHistory,
  type ChallengeMessage,
  type JobStanding,
  type MessageDecision,
  type SavedChallenge,
} from "../../src/agent/presentationChallenge.js";
import {
  DIRECTIONS,
  challengeDigest,
  type Challenge,
  type Direction,
  type Evaluation,
  type TimeReading,
} from "../../src/identity/presentationContract.js";
import {
  BUYER,
  JOB_DEADLINE,
  KNOWN_DIGESTS,
  NONCES,
  OTHER_JOB,
  SELLER,
  SESSION,
  STRANGER,
  UNTIL,
} from "../identity/presentationCases.js";

const LIFETIME = 600_000;
const SHORT_LIFETIME = 100_000;
const NEW_NONCE = "d4".repeat(32);
const THIRD_NONCE = "e5".repeat(32);
const UNKNOWN_NONCE = "f".repeat(64);
const TABLE_OLD_NONCE = "a7".repeat(32);
const TABLE_OLD_UNTIL = 100;

const IN_TIME: TimeReading = { now: 500_000, uncertainty: 0 };
const REPLACEMENT_IN_TIME: TimeReading = { now: 1_000_100, uncertainty: 0 };
const AT_REPLACE: TimeReading = { now: UNTIL + 1, uncertainty: 0 };
const UNSURE_TIME: TimeReading = { now: UNTIL + 5, uncertainty: 6 };
const EXPIRED_TIME: TimeReading = { now: UNTIL + 1, uncertainty: 0 };
const AFTER_REPLACE_EXPIRED: TimeReading = { now: 1_600_002, uncertainty: 0 };

interface StoreEntry {
  job: JobStanding;
  deadline: number;
  challenges: SavedChallenge[];
}

interface StoreData {
  jobs: Record<string, StoreEntry>;
}

interface BrokenStoreOptions {
  readonly skipConditionalUpdate?: boolean;
  readonly skipUniqueNonce?: boolean;
  readonly skipJobMatch?: boolean;
  readonly partialCommit?: boolean;
}

class ModelStore {
  private data: StoreData = { jobs: {} };
  private readonly broken: BrokenStoreOptions;
  public busy = false;

  constructor(broken: BrokenStoreOptions = {}) {
    this.broken = broken;
  }

  seed(jobId: string, entry: ChallengeHistory): void {
    const cloned = structuredClone(entry.challenges) as SavedChallenge[];
    if (!this.broken.skipUniqueNonce) {
      const seen = this.allNonces(jobId);
      for (const row of cloned) {
        if (seen.has(row.challenge.nonce)) {
          throw new Error("duplicate nonce");
        }
        seen.add(row.challenge.nonce);
      }
    }
    this.data.jobs[jobId] = {
      job: entry.job,
      deadline: entry.deadline,
      challenges: cloned,
    };
  }

  private allNonces(excludeJob?: string): Set<string> {
    const set = new Set<string>();
    for (const [id, entry] of Object.entries(this.data.jobs)) {
      if (id === excludeJob) continue;
      for (const row of entry.challenges) {
        set.add(row.challenge.nonce);
      }
    }
    return set;
  }

  history(jobId: string): ChallengeHistory {
    const entry = this.data.jobs[jobId];
    if (!entry) throw new Error(`unknown job: ${jobId}`);
    return structuredClone(entry);
  }

  historyForNonce(jobId: string, nonce: string | undefined): ChallengeHistory | null {
    if (nonce === undefined) return null;
    for (const [id, entry] of Object.entries(this.data.jobs)) {
      if (!this.broken.skipJobMatch && id !== jobId) continue;
      if (entry.challenges.some((row) => row.challenge.nonce === nonce)) {
        return structuredClone(entry);
      }
    }
    return null;
  }

  saveAsk(jobId: string, decision: AskDecision): boolean {
    if (this.busy) return false;
    if (decision.refusal !== null || decision.save === null) return true;
    const entry = this.data.jobs[jobId];
    if (!entry) throw new Error(`unknown job: ${jobId}`);
    if (!this.broken.skipUniqueNonce) {
      if (this.allNonces().has(decision.save.challenge.nonce)) {
        throw new Error("duplicate nonce");
      }
    }
    entry.challenges.push(structuredClone(decision.save));
    return true;
  }

  saveDecision(jobId: string, decision: MessageDecision): boolean {
    if (this.busy) return false;
    if (decision.changes.length === 0 && !decision.endsJob) return true;
    const entry = this.data.jobs[jobId];
    if (!entry) throw new Error(`unknown job: ${jobId}`);
    const next = structuredClone(entry);
    for (const change of decision.changes) {
      const idx = next.challenges.findIndex(
        (row) => challengeDigest(row.challenge) === change.challenge,
      );
      if (idx === -1) {
        if (this.broken.partialCommit) {
          this.data.jobs[jobId] = next;
        }
        return false;
      }
      const current = next.challenges[idx]!;
      if (
        !this.broken.skipConditionalUpdate &&
        (current.state !== change.from || current.owner !== change.fromOwner)
      ) {
        if (this.broken.partialCommit) {
          this.data.jobs[jobId] = next;
        }
        return false;
      }
      next.challenges[idx] = {
        ...current,
        state: change.to,
        owner: change.owner,
        why: change.why,
      };
    }
    if (decision.endsJob) {
      next.job = "ended";
    }
    this.data.jobs[jobId] = next;
    return true;
  }

  stopJob(jobId: string): boolean {
    if (this.busy) return false;
    const entry = this.data.jobs[jobId];
    if (!entry) throw new Error(`unknown job: ${jobId}`);
    const changes = closeOpenChallenges(this.history(jobId));
    return this.saveDecision(jobId, { refusal: null, changes, endsJob: true });
  }

  setJob(jobId: string, standing: JobStanding): void {
    const entry = this.data.jobs[jobId];
    if (!entry) throw new Error(`unknown job: ${jobId}`);
    entry.job = standing;
  }

  restart(): ModelStore {
    const next = new ModelStore(this.broken);
    next.data = JSON.parse(JSON.stringify(this.data)) as StoreData;
    return next;
  }
}

function directionSetup(direction: Direction) {
  const evaluator = direction === "buyerAboutSeller" ? BUYER : SELLER;
  const subject = direction === "buyerAboutSeller" ? SELLER : BUYER;
  const otherRequirement =
    direction === "buyerAboutSeller" ? KNOWN_DIGESTS.sellerAboutBuyer.requirement : KNOWN_DIGESTS.buyerAboutSeller.requirement;
  const requirement = KNOWN_DIGESTS[direction].requirement;
  const evaluation: Evaluation = {
    session: SESSION,
    evaluator,
    subject,
    requirement,
  };
  const nonce = NONCES[direction];
  const challenge: Challenge = { for: evaluation, nonce, until: UNTIL };
  const otherEvaluation: Evaluation = {
    session: OTHER_JOB,
    evaluator,
    subject,
    requirement,
  };
  const otherChallenge: Challenge = {
    for: otherEvaluation,
    nonce: "e9".repeat(32),
    until: UNTIL,
  };
  const ask = (overrides: Partial<ChallengeAsk> = {}): ChallengeAsk => ({
    request: "req-1",
    evaluation,
    nonce: NEW_NONCE,
    lifetime: LIFETIME,
    ...overrides,
  });
  const msg = (overrides: Partial<ChallengeMessage> = {}): ChallengeMessage => ({
    job: SESSION.job,
    sender: subject,
    nonce,
    owner: "own-1",
    ...overrides,
  });
  const openHistory = (job: JobStanding = "unpaid"): ChallengeHistory => ({
    job,
    deadline: JOB_DEADLINE,
    challenges: [
      { challenge, state: "issued", request: "req-1", owner: null, why: null },
    ],
  });
  const replacedHistory = (
    newestState: SavedChallenge["state"] = "issued",
    overrides?: {
      job?: JobStanding;
      oldNonce?: string;
      oldUntil?: number;
      oldState?: SavedChallenge["state"];
      oldWhy?: SavedChallenge["why"];
      newUntil?: number;
      newOwner?: string | null;
      newWhy?: SavedChallenge["why"];
    },
  ): ChallengeHistory => {
    const oldC: Challenge = {
      for: evaluation,
      nonce: overrides?.oldNonce ?? nonce,
      until: overrides?.oldUntil ?? UNTIL,
    };
    const newC: Challenge = {
      for: evaluation,
      nonce: NEW_NONCE,
      until: overrides?.newUntil ?? UNTIL + 1 + LIFETIME,
    };
    return {
      job: overrides?.job ?? "unpaid",
      deadline: JOB_DEADLINE,
      challenges: [
        {
          challenge: oldC,
          state: overrides?.oldState ?? "issued",
          request: "req-1",
          owner: null,
          why: overrides?.oldWhy ?? null,
        },
        {
          challenge: newC,
          state: newestState,
          request: "req-2",
          owner: overrides?.newOwner ?? (newestState === "attempted" ? "own-new" : null),
          why: overrides?.newWhy ?? (newestState === "failed" ? "late" : null),
        },
      ],
    };
  };
  return {
    evaluator,
    subject,
    requirement,
    otherRequirement,
    evaluation,
    otherEvaluation,
    nonce,
    challenge,
    otherChallenge,
    ask,
    msg,
    openHistory,
    replacedHistory,
  };
}

function makeTableCells(direction: Direction) {
  const s = directionSetup(direction);
  const oldChallenge: Challenge = {
    for: s.evaluation,
    nonce: TABLE_OLD_NONCE,
    until: TABLE_OLD_UNTIL,
  };
  const baseChallenge: Challenge = {
    for: s.evaluation,
    nonce: s.nonce,
    until: UNTIL,
  };

  const makeCol = (
    name: string,
    hist: ChallengeHistory,
    time: TimeReading,
    checkHist?: ChallengeHistory,
  ) => ({ name, hist, time, checkHist: checkHist ?? hist });

  const oldRow = (state: SavedChallenge["state"], why: SavedChallenge["why"]): SavedChallenge => ({
    challenge: oldChallenge,
    state,
    request: "req-old",
    owner: null,
    why,
  });

  const columns = [
    makeCol("none", { job: "unpaid", deadline: JOB_DEADLINE, challenges: [] }, IN_TIME),
    makeCol("open", {
      job: "unpaid",
      deadline: JOB_DEADLINE,
      challenges: [
        oldRow("issued", null),
        { challenge: baseChallenge, state: "issued", request: "req-1", owner: null, why: null },
      ],
    }, IN_TIME),
    makeCol("unsure", {
      job: "unpaid",
      deadline: JOB_DEADLINE,
      challenges: [
        oldRow("issued", null),
        { challenge: baseChallenge, state: "issued", request: "req-1", owner: null, why: null },
      ],
    }, UNSURE_TIME),
    makeCol("expired", {
      job: "unpaid",
      deadline: JOB_DEADLINE,
      challenges: [
        oldRow("issued", null),
        { challenge: baseChallenge, state: "issued", request: "req-1", owner: null, why: null },
      ],
    }, EXPIRED_TIME),
    makeCol("checking", {
      job: "unpaid",
      deadline: JOB_DEADLINE,
      challenges: [
        oldRow("issued", null),
        { challenge: baseChallenge, state: "attempted", request: "req-1", owner: "own-cur", why: null },
      ],
    }, IN_TIME),
    makeCol("good", {
      job: "unpaid",
      deadline: JOB_DEADLINE,
      challenges: [
        oldRow("issued", null),
        { challenge: baseChallenge, state: "accepted", request: "req-1", owner: null, why: null },
      ],
    }, IN_TIME),
    makeCol("failed", {
      job: "ended",
      deadline: JOB_DEADLINE,
      challenges: [
        oldRow("failed", "job-stopped"),
        { challenge: baseChallenge, state: "failed", request: "req-1", owner: null, why: "late" },
      ],
    }, IN_TIME),
    makeCol(
      "may-be-paid",
      {
        job: "may-be-paid",
        deadline: JOB_DEADLINE,
        challenges: [
          oldRow("issued", null),
          { challenge: baseChallenge, state: "issued", request: "req-1", owner: null, why: null },
        ],
      },
      IN_TIME,
      {
        job: "may-be-paid",
        deadline: JOB_DEADLINE,
        challenges: [
          oldRow("issued", null),
          { challenge: baseChallenge, state: "attempted", request: "req-1", owner: "own-cur", why: null },
        ],
      },
    ),
    makeCol(
      "ended",
      {
        job: "ended",
        deadline: JOB_DEADLINE,
        challenges: [
          oldRow("issued", null),
          { challenge: baseChallenge, state: "issued", request: "req-1", owner: null, why: null },
        ],
      },
      IN_TIME,
      {
        job: "ended",
        deadline: JOB_DEADLINE,
        challenges: [
          oldRow("issued", null),
          { challenge: baseChallenge, state: "attempted", request: "req-1", owner: "own-cur", why: null },
        ],
      },
    ),
  ];

  const noncesUsed = [s.nonce, NEW_NONCE, THIRD_NONCE, TABLE_OLD_NONCE, s.otherChallenge.nonce];
  return { s, oldChallenge, baseChallenge, columns, noncesUsed };
}

for (const direction of DIRECTIONS) {
  describe(`presentationChallenge (${direction})`, () => {
    describe("the whole table", () => {
      it("every event in every state gives the listed result", () => {
        const { s, columns, noncesUsed } = makeTableCells(direction);

        const expected: Record<string, Record<string, string>> = {
          newAsk: {
            none: "new",
            open: "still-open",
            unsure: "still-open",
            expired: "new",
            checking: "already-answered",
            good: "already-answered",
            failed: "job-closed",
            "may-be-paid": "job-closed",
            ended: "job-closed",
          },
          sameAsk: {
            none: "new",
            open: "same",
            unsure: "request-used",
            expired: "request-used",
            checking: "already-answered",
            good: "already-answered",
            failed: "job-closed",
            "may-be-paid": "job-closed",
            ended: "job-closed",
          },
          rightAnswer: {
            none: "no-issued-nonce",
            open: "checking",
            unsure: "late:ends",
            expired: "late:ends",
            checking: "already-used",
            good: "already-used",
            failed: "already-used",
            "may-be-paid": "checking",
            ended: "job-closed:closed",
          },
          strangerAnswer: {
            none: "no-issued-nonce",
            open: "wrong-sender:ends",
            unsure: "wrong-sender:ends",
            expired: "wrong-sender:ends",
            checking: "already-used",
            good: "already-used",
            failed: "already-used",
            "may-be-paid": "wrong-sender:goes-on",
            ended: "job-closed:closed",
          },
          replacedRight: {
            none: "no-issued-nonce",
            open: "late:goes-on",
            unsure: "late:goes-on",
            expired: "late:goes-on",
            checking: "late:goes-on",
            good: "late:goes-on",
            failed: "already-used",
            "may-be-paid": "late:goes-on",
            ended: "job-closed:closed",
          },
          replacedStranger: {
            none: "no-issued-nonce",
            open: "wrong-sender:goes-on",
            unsure: "wrong-sender:goes-on",
            expired: "wrong-sender:goes-on",
            checking: "wrong-sender:goes-on",
            good: "wrong-sender:goes-on",
            failed: "already-used",
            "may-be-paid": "wrong-sender:goes-on",
            ended: "job-closed:closed",
          },
          noIssuedNonce: {
            none: "no-issued-nonce",
            open: "no-issued-nonce",
            unsure: "no-issued-nonce",
            expired: "no-issued-nonce",
            checking: "no-issued-nonce",
            good: "no-issued-nonce",
            failed: "no-issued-nonce",
            "may-be-paid": "no-issued-nonce",
            ended: "no-issued-nonce",
          },
          checkProved: {
            none: "check-superseded",
            open: "check-superseded",
            unsure: "check-superseded",
            expired: "check-superseded",
            checking: "accepted",
            good: "check-superseded",
            failed: "check-superseded",
            "may-be-paid": "accepted",
            ended: "job-closed:closed",
          },
          checkUnsupported: {
            none: "check-superseded",
            open: "check-superseded",
            unsure: "check-superseded",
            expired: "check-superseded",
            checking: "unsupported-kind:ends",
            good: "check-superseded",
            failed: "check-superseded",
            "may-be-paid": "unsupported-kind:goes-on",
            ended: "job-closed:closed",
          },
          checkFailed: {
            none: "check-superseded",
            open: "check-superseded",
            unsure: "check-superseded",
            expired: "check-superseded",
            checking: "control-failed:ends",
            good: "check-superseded",
            failed: "check-superseded",
            "may-be-paid": "control-failed:goes-on",
            ended: "job-closed:closed",
          },
          checkLost: {
            none: "check-superseded",
            open: "check-superseded",
            unsure: "check-superseded",
            expired: "check-superseded",
            checking: "check-lost:ends",
            good: "check-superseded",
            failed: "check-superseded",
            "may-be-paid": "check-lost:goes-on",
            ended: "job-closed:closed",
          },
          stopJob: {
            none: "0",
            open: "2",
            unsure: "2",
            expired: "2",
            checking: "2",
            good: "1",
            failed: "0",
            "may-be-paid": "2",
            ended: "2",
          },
        };

        const summarize = (decision: MessageDecision): string => {
          if (decision.refusal === null && decision.changes.length === 1) {
            const c = decision.changes[0]!;
            if (c.to === "attempted") return "checking";
            if (c.to === "accepted") return "accepted";
          }
          if (decision.refusal !== null && decision.changes.length === 0) {
            return decision.refusal;
          }
          if (decision.refusal === "job-closed") {
            return decision.changes.length > 0 && !decision.endsJob
              ? "job-closed:closed"
              : "job-closed:other";
          }
          return `${decision.refusal}:${decision.endsJob ? "ends" : "goes-on"}`;
        };

        let cellCount = 0;
        for (const col of columns) {
          const histOrNull = col.name === "none" ? null : col.hist;

          const newAsk = decideAsk(
            col.hist,
            s.ask({ request: "req-new", nonce: NEW_NONCE, lifetime: SHORT_LIFETIME }),
            col.time,
          );
          expect(
            newAsk.refusal ?? (newAsk.save ? "new" : "same"),
            `newAsk/${col.name}`,
          ).toBe(expected.newAsk![col.name]);
          cellCount++;

          const sameAsk = decideAsk(
            col.hist,
            s.ask({ request: "req-1", nonce: NEW_NONCE, lifetime: SHORT_LIFETIME }),
            col.time,
          );
          expect(
            sameAsk.refusal ?? (sameAsk.save ? "new" : "same"),
            `sameAsk/${col.name}`,
          ).toBe(expected.sameAsk![col.name]);
          cellCount++;

          expect(
            summarize(decideAnswer(histOrNull, s.msg(), col.time)),
            `rightAnswer/${col.name}`,
          ).toBe(expected.rightAnswer![col.name]);
          cellCount++;

          expect(
            summarize(decideAnswer(histOrNull, s.msg({ sender: STRANGER }), col.time)),
            `strangerAnswer/${col.name}`,
          ).toBe(expected.strangerAnswer![col.name]);
          cellCount++;

          const oldRes = decideAnswer(histOrNull, s.msg({ nonce: TABLE_OLD_NONCE }), col.time);
          expect(summarize(oldRes), `replacedRight/${col.name}`).toBe(
            expected.replacedRight![col.name],
          );
          if (col.name !== "none" && col.name !== "failed" && col.name !== "ended") {
            expect(oldRes.changes).toHaveLength(1);
            expect(oldRes.changes[0]!.challenge).toBe(
              challengeDigest(col.hist.challenges[0]!.challenge),
            );
          }
          cellCount++;

          const oldStrRes = decideAnswer(
            histOrNull,
            s.msg({ nonce: TABLE_OLD_NONCE, sender: STRANGER }),
            col.time,
          );
          expect(summarize(oldStrRes), `replacedStranger/${col.name}`).toBe(
            expected.replacedStranger![col.name],
          );
          if (col.name !== "none" && col.name !== "failed" && col.name !== "ended") {
            expect(oldStrRes.changes).toHaveLength(1);
          }
          cellCount++;

          for (const badNonce of [undefined, UNKNOWN_NONCE, s.otherChallenge.nonce]) {
            const badHist = badNonce === s.otherChallenge.nonce ? null : histOrNull;
            const res = decideAnswer(badHist, s.msg({ nonce: badNonce }), col.time);
            expect(summarize(res), `noIssuedNonce/${col.name}/${String(badNonce)}`).toBe(
              expected.noIssuedNonce![col.name],
            );
          }
          cellCount++;

          expect(
            summarize(decideCheck(col.checkHist, { owner: "own-cur", outcome: "proved" })),
            `checkProved/${col.name}`,
          ).toBe(expected.checkProved![col.name]);
          cellCount++;

          expect(
            summarize(decideCheck(col.checkHist, { owner: "own-cur", outcome: "unsupported" })),
            `checkUnsupported/${col.name}`,
          ).toBe(expected.checkUnsupported![col.name]);
          cellCount++;

          expect(
            summarize(decideCheck(col.checkHist, { owner: "own-cur", outcome: "failed" })),
            `checkFailed/${col.name}`,
          ).toBe(expected.checkFailed![col.name]);
          cellCount++;

          expect(
            summarize(decideCheck(col.checkHist, { owner: "own-cur", outcome: "lost" })),
            `checkLost/${col.name}`,
          ).toBe(expected.checkLost![col.name]);
          cellCount++;

          const closed = closeOpenChallenges(col.hist);
          expect(String(closed.length), `stopJob/${col.name}`).toBe(
            expected.stopJob![col.name],
          );
          cellCount++;
        }

        expect(cellCount).toBe(108);
        expect(noncesUsed.length).toBe(5);
      });
    });

    describe("who uses up a challenge", () => {
      it("the issued nonce from the wrong sender uses up the challenge and ends the unpaid job", () => {
        const s = directionSetup(direction);
        const store = new ModelStore();
        store.seed(SESSION.job, s.openHistory());

        const res = decideAnswer(
          store.historyForNonce(SESSION.job, s.nonce),
          s.msg({ sender: STRANGER }),
          IN_TIME,
        );
        expect(res.refusal).toBe("wrong-sender");
        expect(res.endsJob).toBe(true);
        expect(res.changes).toHaveLength(1);
        expect(res.changes[0]).toMatchObject({ from: "issued", to: "failed", owner: null, why: "wrong-sender" });

        expect(store.saveDecision(SESSION.job, res)).toBe(true);
        const after = store.history(SESSION.job);
        expect(after.job).toBe("ended");
        expect(after.challenges[0]!.state).toBe("failed");
        expect(after.challenges[0]!.why).toBe("wrong-sender");
      });

      it("after a wrong sender the right party is refused with the same nonce", () => {
        const s = directionSetup(direction);
        const store = new ModelStore();
        store.seed(SESSION.job, s.openHistory());

        const first = decideAnswer(
          store.historyForNonce(SESSION.job, s.nonce),
          s.msg({ sender: STRANGER }),
          IN_TIME,
        );
        expect(store.saveDecision(SESSION.job, first)).toBe(true);

        const second = decideAnswer(
          store.historyForNonce(SESSION.job, s.nonce),
          s.msg({ sender: s.subject, owner: "own-2" }),
          IN_TIME,
        );
        expect(second).toEqual({ refusal: "already-used", changes: [], endsJob: false });
        expect(store.history(SESSION.job).challenges[0]!.state).toBe("failed");
      });

      it("a message without the issued nonce changes nothing, whoever sends it", () => {
        const s = directionSetup(direction);
        const store = new ModelStore();
        store.seed(SESSION.job, s.openHistory());

        for (const sender of [s.subject, STRANGER]) {
          for (const badNonce of [undefined, UNKNOWN_NONCE, s.nonce.toUpperCase()]) {
            const res = decideAnswer(
              store.historyForNonce(SESSION.job, badNonce),
              s.msg({ sender, nonce: badNonce }),
              IN_TIME,
            );
            expect(res).toEqual({ refusal: "no-issued-nonce", changes: [], endsJob: false });
          }
          for (const badNonce of [undefined, UNKNOWN_NONCE, s.nonce.toUpperCase()]) {
            const res = decideAnswer(
              store.history(SESSION.job),
              s.msg({ sender, nonce: badNonce }),
              IN_TIME,
            );
            expect(res).toEqual({ refusal: "no-issued-nonce", changes: [], endsJob: false });
          }
        }

        expect(store.history(SESSION.job).challenges[0]!.state).toBe("issued");
        const good = decideAnswer(
          store.historyForNonce(SESSION.job, s.nonce),
          s.msg(),
          IN_TIME,
        );
        expect(good.refusal).toBeNull();
        expect(good.changes[0]!.to).toBe("attempted");
      });

      it("a message for another job with this nonce changes nothing in either job", () => {
        const s = directionSetup(direction);
        const store = new ModelStore();
        store.seed(SESSION.job, s.openHistory());
        store.seed(OTHER_JOB.job, {
          job: "unpaid",
          deadline: JOB_DEADLINE,
          challenges: [
            { challenge: s.otherChallenge, state: "issued", request: "req-o", owner: null, why: null },
          ],
        });

        for (const sender of [s.subject, STRANGER]) {
          const viaStore = decideAnswer(
            store.historyForNonce(OTHER_JOB.job, s.nonce),
            s.msg({ job: OTHER_JOB.job, sender }),
            IN_TIME,
          );
          expect(viaStore).toEqual({ refusal: "no-issued-nonce", changes: [], endsJob: false });

          const direct = decideAnswer(
            store.history(SESSION.job),
            s.msg({ job: OTHER_JOB.job, sender }),
            IN_TIME,
          );
          expect(direct).toEqual({ refusal: "no-issued-nonce", changes: [], endsJob: false });
        }

        expect(store.history(SESSION.job).job).toBe("unpaid");
        expect(store.history(SESSION.job).challenges[0]!.state).toBe("issued");
        expect(store.history(OTHER_JOB.job).job).toBe("unpaid");
        expect(store.history(OTHER_JOB.job).challenges[0]!.state).toBe("issued");

        const rightA = decideAnswer(store.historyForNonce(SESSION.job, s.nonce), s.msg(), IN_TIME);
        expect(rightA.refusal).toBeNull();
        const rightB = decideAnswer(
          store.historyForNonce(OTHER_JOB.job, s.otherChallenge.nonce),
          s.msg({ job: OTHER_JOB.job, nonce: s.otherChallenge.nonce, owner: "own-o" }),
          IN_TIME,
        );
        expect(rightB.refusal).toBeNull();
      });

      it("in a job that may be paid a wrong sender uses up the challenge and the job goes on", () => {
        const s = directionSetup(direction);
        const store = new ModelStore();
        store.seed(SESSION.job, s.openHistory("may-be-paid"));

        const res = decideAnswer(
          store.historyForNonce(SESSION.job, s.nonce),
          s.msg({ sender: STRANGER }),
          IN_TIME,
        );
        expect(res.refusal).toBe("wrong-sender");
        expect(res.endsJob).toBe(false);
        expect(store.saveDecision(SESSION.job, res)).toBe(true);
        const after = store.history(SESSION.job);
        expect(after.job).toBe("may-be-paid");
        expect(after.challenges[0]!.state).toBe("failed");
        expect(after.challenges[0]!.why).toBe("wrong-sender");
      });

      it("the nonce of the newest challenge from a stranger still ends the unpaid job after a replacement", () => {
        const s = directionSetup(direction);
        const store = new ModelStore();
        store.seed(SESSION.job, s.replacedHistory("issued"));

        const res = decideAnswer(
          store.historyForNonce(SESSION.job, NEW_NONCE),
          s.msg({ sender: STRANGER, nonce: NEW_NONCE }),
          REPLACEMENT_IN_TIME,
        );
        expect(res.refusal).toBe("wrong-sender");
        expect(res.endsJob).toBe(true);
        expect(store.saveDecision(SESSION.job, res)).toBe(true);

        const after = store.history(SESSION.job);
        expect(after.job).toBe("ended");
        expect(after.challenges.map((c) => [c.state, c.why])).toEqual([
          ["failed", "job-stopped"],
          ["failed", "wrong-sender"],
        ]);

        const retry = decideAnswer(
          store.historyForNonce(SESSION.job, NEW_NONCE),
          s.msg({ nonce: NEW_NONCE, owner: "own-2" }),
          REPLACEMENT_IN_TIME,
        );
        expect(retry).toEqual({ refusal: "already-used", changes: [], endsJob: false });

        const third = decideAsk(
          store.history(SESSION.job),
          s.ask({ request: "req-3", nonce: THIRD_NONCE, lifetime: SHORT_LIFETIME }),
          REPLACEMENT_IN_TIME,
        );
        expect(third.refusal).toBe("job-closed");
      });

      it("a broken saved row without a nonce is refused and never compared", () => {
        const s = directionSetup(direction);
        for (const brokenNonce of [undefined, null, ""]) {
          const brokenRow: SavedChallenge = {
            challenge: {
              for: s.evaluation,
              nonce: brokenNonce as unknown as string,
              until: UNTIL,
            },
            state: "issued",
            request: "req-broken",
            owner: null,
            why: null,
          };
          const hist: ChallengeHistory = {
            job: "unpaid",
            deadline: JOB_DEADLINE,
            challenges: [brokenRow],
          };
          const res = decideAnswer(
            hist,
            s.msg({ nonce: brokenNonce as unknown as string | undefined }),
            IN_TIME,
          );
          expect(res).toEqual({ refusal: "no-issued-nonce", changes: [], endsJob: false });
          expect(
            nonceIsUsedUp(
              { ...hist, challenges: [{ ...brokenRow, state: "accepted" }] },
              brokenNonce as unknown as string,
            ),
          ).toBe(false);
        }
      });
    });

    describe("a stranger with the nonce of a replaced challenge", () => {
      it("after a stranger used the old nonce the new challenge is still answered and accepted", () => {
        const s = directionSetup(direction);
        for (const withRestart of [false, true]) {
          // While new is open
          let store = new ModelStore();
          store.seed(SESSION.job, s.replacedHistory("issued"));
          const hit = decideAnswer(
            store.historyForNonce(SESSION.job, s.nonce),
            s.msg({ sender: STRANGER }),
            REPLACEMENT_IN_TIME,
          );
          expect(hit.refusal).toBe("wrong-sender");
          expect(hit.endsJob).toBe(false);
          expect(store.saveDecision(SESSION.job, hit)).toBe(true);
          if (withRestart) store = store.restart();

          const ans = decideAnswer(
            store.historyForNonce(SESSION.job, NEW_NONCE),
            s.msg({ nonce: NEW_NONCE, owner: "own-new" }),
            REPLACEMENT_IN_TIME,
          );
          expect(ans.refusal).toBeNull();
          expect(store.saveDecision(SESSION.job, ans)).toBe(true);
          const proved = decideCheck(store.history(SESSION.job), { owner: "own-new", outcome: "proved" });
          expect(proved.refusal).toBeNull();
          expect(store.saveDecision(SESSION.job, proved)).toBe(true);
          expect(store.history(SESSION.job).job).toBe("unpaid");
          expect(store.history(SESSION.job).challenges.map((c) => c.state)).toEqual(["failed", "accepted"]);
          expect(acceptedChallenge(store.history(SESSION.job))?.challenge.nonce).toBe(NEW_NONCE);

          // While new is being checked
          store = new ModelStore();
          store.seed(SESSION.job, s.replacedHistory("attempted"));
          const hitChecking = decideAnswer(
            store.historyForNonce(SESSION.job, s.nonce),
            s.msg({ sender: STRANGER }),
            REPLACEMENT_IN_TIME,
          );
          expect(hitChecking.refusal).toBe("wrong-sender");
          expect(hitChecking.endsJob).toBe(false);
          expect(store.saveDecision(SESSION.job, hitChecking)).toBe(true);
          if (withRestart) store = store.restart();
          const proved2 = decideCheck(store.history(SESSION.job), { owner: "own-new", outcome: "proved" });
          expect(store.saveDecision(SESSION.job, proved2)).toBe(true);
          expect(store.history(SESSION.job).job).toBe("unpaid");
          expect(acceptedChallenge(store.history(SESSION.job))?.challenge.nonce).toBe(NEW_NONCE);

          // While new is accepted
          store = new ModelStore();
          store.seed(SESSION.job, s.replacedHistory("accepted"));
          const hitAccepted = decideAnswer(
            store.historyForNonce(SESSION.job, s.nonce),
            s.msg({ sender: STRANGER }),
            REPLACEMENT_IN_TIME,
          );
          expect(hitAccepted.refusal).toBe("wrong-sender");
          expect(hitAccepted.endsJob).toBe(false);
          expect(store.saveDecision(SESSION.job, hitAccepted)).toBe(true);
          if (withRestart) store = store.restart();
          expect(store.history(SESSION.job).job).toBe("unpaid");
          expect(acceptedChallenge(store.history(SESSION.job))?.challenge.nonce).toBe(NEW_NONCE);
        }
      });

      it("a stranger with the old nonce leaves the job and the new challenge as they were", () => {
        const s = directionSetup(direction);
        const cases: { state: SavedChallenge["state"]; time: TimeReading; job: JobStanding }[] = [
          { state: "issued", time: REPLACEMENT_IN_TIME, job: "unpaid" },
          { state: "issued", time: AFTER_REPLACE_EXPIRED, job: "unpaid" },
          { state: "attempted", time: REPLACEMENT_IN_TIME, job: "unpaid" },
          { state: "accepted", time: REPLACEMENT_IN_TIME, job: "unpaid" },
          { state: "issued", time: REPLACEMENT_IN_TIME, job: "may-be-paid" },
          { state: "issued", time: AFTER_REPLACE_EXPIRED, job: "may-be-paid" },
          { state: "attempted", time: REPLACEMENT_IN_TIME, job: "may-be-paid" },
          { state: "accepted", time: REPLACEMENT_IN_TIME, job: "may-be-paid" },
        ];

        for (const c of cases) {
          const store = new ModelStore();
          store.seed(SESSION.job, s.replacedHistory(c.state, { job: c.job }));
          const before = store.history(SESSION.job);
          const reqs = ["req-1", "req-2", "req-3"].map((request) =>
            decideAsk(before, s.ask({ request, nonce: THIRD_NONCE, lifetime: SHORT_LIFETIME }), c.time),
          );

          const hit = decideAnswer(
            store.historyForNonce(SESSION.job, s.nonce),
            s.msg({ sender: STRANGER }),
            c.time,
          );
          expect(hit.refusal).toBe("wrong-sender");
          expect(hit.endsJob).toBe(false);
          expect(hit.changes).toHaveLength(1);
          expect(store.saveDecision(SESSION.job, hit)).toBe(true);

          const after = store.history(SESSION.job);
          expect(after.job).toBe(before.job);
          expect(after.challenges[1]).toEqual(before.challenges[1]);
          expect(after.challenges[0]).toEqual({
            ...before.challenges[0]!,
            state: "failed",
            why: "wrong-sender",
          });

          const reqsAfter = ["req-1", "req-2", "req-3"].map((request) =>
            decideAsk(after, s.ask({ request, nonce: THIRD_NONCE, lifetime: SHORT_LIFETIME }), c.time),
          );
          expect(reqsAfter).toEqual(reqs);
        }
      });

      it("many answers of a stranger with the old nonce use up nothing of the right party", () => {
        const s = directionSetup(direction);
        const store = new ModelStore();
        store.seed(SESSION.job, s.replacedHistory("issued"));
        const beforeNew = structuredClone(store.history(SESSION.job).challenges[1]);

        let totalChanges = 0;
        for (let i = 0; i < 25; i++) {
          const res = decideAnswer(
            store.historyForNonce(SESSION.job, s.nonce),
            s.msg({ sender: STRANGER, owner: `s-${i}` }),
            REPLACEMENT_IN_TIME,
          );
          expect(res.refusal).toBe(i === 0 ? "wrong-sender" : "already-used");
          expect(res.endsJob).toBe(false);
          totalChanges += res.changes.length;
          expect(store.saveDecision(SESSION.job, res)).toBe(true);
        }

        expect(totalChanges).toBe(1);
        const mid = store.history(SESSION.job);
        expect(mid.job).toBe("unpaid");
        expect(mid.challenges).toHaveLength(2);
        expect(mid.challenges[1]).toEqual(beforeNew);

        const right = decideAnswer(
          store.historyForNonce(SESSION.job, NEW_NONCE),
          s.msg({ nonce: NEW_NONCE, owner: "own-right" }),
          { now: 1_600_000, uncertainty: 0 },
        );
        expect(right.refusal).toBeNull();
        expect(right.changes).toHaveLength(1);
        expect(right.changes[0]).toMatchObject({ to: "attempted", owner: "own-right" });
        expect(store.saveDecision(SESSION.job, right)).toBe(true);
        const proved = decideCheck(store.history(SESSION.job), { owner: "own-right", outcome: "proved" });
        expect(store.saveDecision(SESSION.job, proved)).toBe(true);
        expect(store.history(SESSION.job).challenges[1]!.state).toBe("accepted");
      });
    });

    describe("a kind that is not read", () => {
      it("an answer of a kind that is not read uses up the challenge first and then ends the unpaid job", () => {
        const s = directionSetup(direction);
        const store = new ModelStore();
        store.seed(SESSION.job, s.openHistory());

        const ans = decideAnswer(store.historyForNonce(SESSION.job, s.nonce), s.msg({ owner: "own-u" }), IN_TIME);
        expect(ans.refusal).toBeNull();
        expect(ans.changes[0]).toMatchObject({ from: "issued", to: "attempted", owner: "own-u" });
        expect(store.saveDecision(SESSION.job, ans)).toBe(true);

        const chk = decideCheck(store.history(SESSION.job), { owner: "own-u", outcome: "unsupported" });
        expect(chk.refusal).toBe("unsupported-kind");
        expect(chk.endsJob).toBe(true);
        expect(store.saveDecision(SESSION.job, chk)).toBe(true);

        const after = store.history(SESSION.job);
        expect(after.job).toBe("ended");
        expect(after.challenges[0]!.state).toBe("failed");
        expect(after.challenges[0]!.why).toBe("unsupported-kind");
        expect(acceptedChallenge(after)).toBeNull();
      });

      it("a repeat after a kind that is not read gets the same word, before and after a restart", () => {
        const s = directionSetup(direction);
        let store = new ModelStore();
        store.seed(SESSION.job, s.openHistory());

        expect(store.saveDecision(SESSION.job, decideAnswer(store.historyForNonce(SESSION.job, s.nonce), s.msg({ owner: "own-u" }), IN_TIME))).toBe(true);
        const chk = decideCheck(store.history(SESSION.job), { owner: "own-u", outcome: "unsupported" });
        expect(chk.refusal).toBe("unsupported-kind");
        expect(store.saveDecision(SESSION.job, chk)).toBe(true);

        const r1 = decideAnswer(store.historyForNonce(SESSION.job, s.nonce), s.msg({ owner: "own-u2" }), IN_TIME);
        expect(r1).toEqual({ refusal: "unsupported-kind", changes: [], endsJob: false });

        store = store.restart();
        const r2 = decideAnswer(store.historyForNonce(SESSION.job, s.nonce), s.msg({ owner: "own-u3" }), IN_TIME);
        expect(r2).toEqual({ refusal: "unsupported-kind", changes: [], endsJob: false });
      });
    });

    describe("repeats", () => {
      it("a repeat after a good answer is refused and the first result stands, before and after a restart", () => {
        const s = directionSetup(direction);
        let store = new ModelStore();
        store.seed(SESSION.job, s.openHistory());

        expect(store.saveDecision(SESSION.job, decideAnswer(store.historyForNonce(SESSION.job, s.nonce), s.msg(), IN_TIME))).toBe(true);
        expect(store.saveDecision(SESSION.job, decideCheck(store.history(SESSION.job), { owner: "own-1", outcome: "proved" }))).toBe(true);

        const r1 = decideAnswer(store.historyForNonce(SESSION.job, s.nonce), s.msg({ owner: "own-2" }), IN_TIME);
        expect(r1).toEqual({ refusal: "already-used", changes: [], endsJob: false });
        store = store.restart();
        const r2 = decideAnswer(store.historyForNonce(SESSION.job, s.nonce), s.msg({ owner: "own-3" }), IN_TIME);
        expect(r2).toEqual({ refusal: "already-used", changes: [], endsJob: false });
        expect(acceptedChallenge(store.history(SESSION.job))?.challenge.nonce).toBe(s.nonce);
      });

      it("another sender after a good answer changes nothing", () => {
        const s = directionSetup(direction);
        const store = new ModelStore();
        store.seed(SESSION.job, s.openHistory());

        expect(store.saveDecision(SESSION.job, decideAnswer(store.historyForNonce(SESSION.job, s.nonce), s.msg(), IN_TIME))).toBe(true);
        expect(store.saveDecision(SESSION.job, decideCheck(store.history(SESSION.job), { owner: "own-1", outcome: "proved" }))).toBe(true);

        const res = decideAnswer(
          store.historyForNonce(SESSION.job, s.nonce),
          s.msg({ sender: STRANGER }),
          EXPIRED_TIME,
        );
        expect(res).toEqual({ refusal: "already-used", changes: [], endsJob: false });
        expect(store.history(SESSION.job).challenges[0]!.state).toBe("accepted");
      });

      it("a good answer in time starts the check of the message that brought it", () => {
        const s = directionSetup(direction);
        const res = decideAnswer(s.openHistory(), s.msg({ owner: "own-check" }), IN_TIME);
        expect(res.refusal).toBeNull();
        expect(res.endsJob).toBe(false);
        expect(res.changes).toHaveLength(1);
        expect(res.changes[0]).toMatchObject({
          challenge: challengeDigest(s.challenge),
          from: "issued",
          fromOwner: null,
          to: "attempted",
          owner: "own-check",
          why: null,
        });
      });
    });

    describe("two processes at once", () => {
      it("two copies at the same moment: one is checked, the other is refused, and the job goes on", () => {
        const s = directionSetup(direction);
        const store = new ModelStore();
        store.seed(SESSION.job, s.openHistory());

        const snapshot = store.historyForNonce(SESSION.job, s.nonce);
        const d1 = decideAnswer(snapshot, s.msg({ owner: "own-a" }), IN_TIME);
        const d2 = decideAnswer(snapshot, s.msg({ owner: "own-b" }), IN_TIME);

        expect(store.saveDecision(SESSION.job, d1)).toBe(true);
        expect(store.saveDecision(SESSION.job, d2)).toBe(false);

        const reread = decideAnswer(
          store.historyForNonce(SESSION.job, s.nonce),
          s.msg({ owner: "own-b" }),
          IN_TIME,
        );
        expect(reread).toEqual({ refusal: "already-used", changes: [], endsJob: false });

        const proved = decideCheck(store.history(SESSION.job), { owner: "own-a", outcome: "proved" });
        expect(store.saveDecision(SESSION.job, proved)).toBe(true);
        expect(store.history(SESSION.job).job).toBe("unpaid");
        expect(store.history(SESSION.job).challenges[0]!.state).toBe("accepted");
      });

      it("a wrong sender and the right party at the same moment: only the first saved one counts", () => {
        const s = directionSetup(direction);

        // Stranger commits first
        const s1 = new ModelStore();
        s1.seed(SESSION.job, s.openHistory());
        const snap1 = s1.historyForNonce(SESSION.job, s.nonce);
        const dStr1 = decideAnswer(snap1, s.msg({ sender: STRANGER, owner: "s" }), IN_TIME);
        const dSub1 = decideAnswer(snap1, s.msg({ owner: "r" }), IN_TIME);
        expect(s1.saveDecision(SESSION.job, dStr1)).toBe(true);
        expect(s1.saveDecision(SESSION.job, dSub1)).toBe(false);
        expect(s1.history(SESSION.job).challenges[0]!.state).toBe("failed");
        expect(s1.history(SESSION.job).job).toBe("ended");

        // Subject commits first
        const s2 = new ModelStore();
        s2.seed(SESSION.job, s.openHistory());
        const snap2 = s2.historyForNonce(SESSION.job, s.nonce);
        const dSub2 = decideAnswer(snap2, s.msg({ owner: "r" }), IN_TIME);
        const dStr2 = decideAnswer(snap2, s.msg({ sender: STRANGER, owner: "s" }), IN_TIME);
        expect(s2.saveDecision(SESSION.job, dSub2)).toBe(true);
        expect(s2.saveDecision(SESSION.job, dStr2)).toBe(false);
        expect(s2.history(SESSION.job).challenges[0]!.state).toBe("attempted");
        expect(s2.history(SESSION.job).job).toBe("unpaid");
      });

      it("an answer to the old challenge and the good check of the new one at the same moment keep the good answer in both orders", () => {
        const s = directionSetup(direction);
        for (const [sender, expectedRefusal] of [
          [s.subject, "late"],
          [STRANGER, "wrong-sender"],
        ] as const) {
          for (const oldFirst of [true, false]) {
            const store = new ModelStore();
            store.seed(SESSION.job, s.replacedHistory("attempted"));
            const snap = store.history(SESSION.job);
            const dOld = decideAnswer(snap, s.msg({ sender, owner: "own-old" }), REPLACEMENT_IN_TIME);
            const dChk = decideCheck(snap, { owner: "own-new", outcome: "proved" });

            expect(dOld.refusal).toBe(expectedRefusal);
            expect(dChk.refusal).toBeNull();
            if (oldFirst) {
              expect(store.saveDecision(SESSION.job, dOld)).toBe(true);
              expect(store.saveDecision(SESSION.job, dChk)).toBe(true);
            } else {
              expect(store.saveDecision(SESSION.job, dChk)).toBe(true);
              expect(store.saveDecision(SESSION.job, dOld)).toBe(true);
            }
            const after = store.history(SESSION.job);
            expect(after.job).toBe("unpaid");
            expect(after.challenges.map((c) => c.state)).toEqual(["failed", "accepted"]);
          }
        }
      });

      it("a late old answer and a new request at the same moment give one new challenge in both orders", () => {
        const s = directionSetup(direction);
        for (const oldFirst of [true, false]) {
          const store = new ModelStore();
          store.seed(SESSION.job, s.replacedHistory("issued"));
          if (oldFirst) {
            const dOld = decideAnswer(
              store.historyForNonce(SESSION.job, s.nonce),
              s.msg(),
              AFTER_REPLACE_EXPIRED,
            );
            expect(dOld.refusal).toBe("late");
            expect(store.saveDecision(SESSION.job, dOld)).toBe(true);
            const dAsk = decideAsk(
              store.history(SESSION.job),
              s.ask({ request: "req-3", nonce: THIRD_NONCE, lifetime: SHORT_LIFETIME }),
              AFTER_REPLACE_EXPIRED,
            );
            expect(dAsk.refusal).toBeNull();
            expect(store.saveAsk(SESSION.job, dAsk)).toBe(true);
          } else {
            const dAsk = decideAsk(
              store.history(SESSION.job),
              s.ask({ request: "req-3", nonce: THIRD_NONCE, lifetime: SHORT_LIFETIME }),
              AFTER_REPLACE_EXPIRED,
            );
            expect(dAsk.refusal).toBeNull();
            expect(store.saveAsk(SESSION.job, dAsk)).toBe(true);
            const dOld = decideAnswer(
              store.historyForNonce(SESSION.job, s.nonce),
              s.msg(),
              AFTER_REPLACE_EXPIRED,
            );
            expect(dOld.refusal).toBe("late");
            expect(store.saveDecision(SESSION.job, dOld)).toBe(true);
          }
          const after = store.history(SESSION.job);
          expect(after.job).toBe("unpaid");
          expect(after.challenges.map((c) => c.state)).toEqual(["failed", "issued", "issued"]);
        }
      });

      it("a late answer to the newest challenge and a new request at the same moment: the first saved one counts", () => {
        const s = directionSetup(direction);

        // Answer commits first
        const s1 = new ModelStore();
        s1.seed(SESSION.job, s.openHistory());
        const dAns1 = decideAnswer(s1.historyForNonce(SESSION.job, s.nonce), s.msg(), AT_REPLACE);
        expect(dAns1.refusal).toBe("late");
        expect(s1.saveDecision(SESSION.job, dAns1)).toBe(true);
        const dAsk1 = decideAsk(s1.history(SESSION.job), s.ask({ request: "req-2", nonce: NEW_NONCE }), AT_REPLACE);
        expect(dAsk1.refusal).toBe("job-closed");
        expect(s1.history(SESSION.job).challenges).toHaveLength(1);
        expect(s1.history(SESSION.job).job).toBe("ended");

        // Request commits first
        const s2 = new ModelStore();
        s2.seed(SESSION.job, s.openHistory());
        const dAsk2 = decideAsk(s2.history(SESSION.job), s.ask({ request: "req-2", nonce: NEW_NONCE }), AT_REPLACE);
        expect(dAsk2.refusal).toBeNull();
        expect(s2.saveAsk(SESSION.job, dAsk2)).toBe(true);
        const dAns2 = decideAnswer(s2.historyForNonce(SESSION.job, s.nonce), s.msg(), AT_REPLACE);
        expect(dAns2.refusal).toBe("late");
        expect(dAns2.endsJob).toBe(false);
        expect(s2.saveDecision(SESSION.job, dAns2)).toBe(true);
        expect(s2.history(SESSION.job).job).toBe("unpaid");
        expect(s2.history(SESSION.job).challenges.map((c) => c.state)).toEqual(["failed", "issued"]);
      });

      it("two new requests at the same moment give one replacement", () => {
        const s = directionSetup(direction);
        const store = new ModelStore();
        store.seed(SESSION.job, s.openHistory());

        const a = decideAsk(store.history(SESSION.job), s.ask({ request: "a", nonce: NEW_NONCE }), AT_REPLACE);
        expect(a.refusal).toBeNull();
        expect(store.saveAsk(SESSION.job, a)).toBe(true);

        const b = decideAsk(store.history(SESSION.job), s.ask({ request: "b", nonce: THIRD_NONCE }), AT_REPLACE);
        expect(b.refusal).toBe("still-open");
        expect(store.history(SESSION.job).challenges).toHaveLength(2);
      });

      it("the same request twice gives one challenge", () => {
        const s = directionSetup(direction);
        const store = new ModelStore();
        store.seed(SESSION.job, { job: "unpaid", deadline: JOB_DEADLINE, challenges: [] });

        const a = decideAsk(store.history(SESSION.job), s.ask({ request: "req-1", nonce: s.nonce }), IN_TIME);
        expect(a.refusal).toBeNull();
        expect(store.saveAsk(SESSION.job, a)).toBe(true);

        const b = decideAsk(store.history(SESSION.job), s.ask({ request: "req-1", nonce: NEW_NONCE }), IN_TIME);
        expect(b.refusal).toBeNull();
        expect(b.save).toBeNull();
        expect(b.challenge?.nonce).toBe(s.nonce);
        expect(store.history(SESSION.job).challenges).toHaveLength(1);
      });

      it("a check that finishes after another process closed it is ignored", () => {
        const s = directionSetup(direction);
        const store = new ModelStore();
        store.seed(SESSION.job, s.openHistory());
        expect(store.saveDecision(SESSION.job, decideAnswer(store.historyForNonce(SESSION.job, s.nonce), s.msg({ owner: "own-1" }), IN_TIME))).toBe(true);
        expect(store.saveDecision(SESSION.job, decideCheck(store.history(SESSION.job), { owner: "own-1", outcome: "lost" }))).toBe(true);

        const late = decideCheck(store.history(SESSION.job), { owner: "own-1", outcome: "proved" });
        expect(late).toEqual({ refusal: "check-superseded", changes: [], endsJob: false });
        expect(store.history(SESSION.job).challenges[0]!.state).toBe("failed");
      });

      it("only the check that owns the challenge can finish it", () => {
        const s = directionSetup(direction);
        const store = new ModelStore();
        store.seed(SESSION.job, s.openHistory());
        expect(store.saveDecision(SESSION.job, decideAnswer(store.historyForNonce(SESSION.job, s.nonce), s.msg({ owner: "own-1" }), IN_TIME))).toBe(true);

        const wrong = decideCheck(store.history(SESSION.job), { owner: "own-other", outcome: "proved" });
        expect(wrong).toEqual({ refusal: "check-superseded", changes: [], endsJob: false });
        expect(store.history(SESSION.job).challenges[0]!.state).toBe("attempted");
      });
    });

    describe("crashes", () => {
      it("a crash after the nonce is used up and before the check ends leaves it used up", () => {
        const s = directionSetup(direction);
        let store = new ModelStore();
        store.seed(SESSION.job, s.openHistory());
        expect(store.saveDecision(SESSION.job, decideAnswer(store.historyForNonce(SESSION.job, s.nonce), s.msg({ owner: "own-1" }), IN_TIME))).toBe(true);

        store = store.restart();
        expect(decideAnswer(store.historyForNonce(SESSION.job, s.nonce), s.msg({ owner: "own-2" }), IN_TIME)).toEqual({
          refusal: "already-used",
          changes: [],
          endsJob: false,
        });

        const lost = decideCheck(store.history(SESSION.job), { owner: "own-1", outcome: "lost" });
        expect(lost.refusal).toBe("check-lost");
        expect(lost.endsJob).toBe(true);
        expect(store.saveDecision(SESSION.job, lost)).toBe(true);

        expect(decideAnswer(store.historyForNonce(SESSION.job, s.nonce), s.msg({ owner: "own-3" }), IN_TIME)).toEqual({
          refusal: "already-used",
          changes: [],
          endsJob: false,
        });
      });

      it("a crash after a good answer is saved keeps the good answer", () => {
        const s = directionSetup(direction);
        let store = new ModelStore();
        store.seed(SESSION.job, s.openHistory());
        expect(store.saveDecision(SESSION.job, decideAnswer(store.historyForNonce(SESSION.job, s.nonce), s.msg({ owner: "own-1" }), IN_TIME))).toBe(true);
        expect(store.saveDecision(SESSION.job, decideCheck(store.history(SESSION.job), { owner: "own-1", outcome: "proved" }))).toBe(true);

        store = store.restart();
        expect(acceptedChallenge(store.history(SESSION.job))?.challenge.nonce).toBe(s.nonce);
        expect(decideCheck(store.history(SESSION.job), { owner: "own-1", outcome: "lost" })).toEqual({
          refusal: "check-superseded",
          changes: [],
          endsJob: false,
        });
      });

      it("a crash after a new challenge is saved and before it is sent gives the same challenge again", () => {
        const s = directionSetup(direction);
        let store = new ModelStore();
        store.seed(SESSION.job, { job: "unpaid", deadline: JOB_DEADLINE, challenges: [] });
        const first = decideAsk(store.history(SESSION.job), s.ask({ request: "req-1", nonce: s.nonce }), IN_TIME);
        expect(first.refusal).toBeNull();
        expect(store.saveAsk(SESSION.job, first)).toBe(true);

        store = store.restart();
        const again = decideAsk(store.history(SESSION.job), s.ask({ request: "req-1", nonce: NEW_NONCE }), IN_TIME);
        expect(again.refusal).toBeNull();
        expect(again.save).toBeNull();
        expect(again.challenge?.nonce).toBe(s.nonce);
      });

      it("shows what a stop between each pair of steps leaves behind", () => {
        const s = directionSetup(direction);

        // 1. Before new challenge committed
        let st = new ModelStore();
        st.seed(SESSION.job, { job: "unpaid", deadline: JOB_DEADLINE, challenges: [] });
        decideAsk(st.history(SESSION.job), s.ask({ request: "req-1", nonce: s.nonce }), IN_TIME);
        st = st.restart();
        expect(st.history(SESSION.job).challenges).toHaveLength(0);
        const retryAsk = decideAsk(st.history(SESSION.job), s.ask({ request: "req-1", nonce: s.nonce }), IN_TIME);
        expect(retryAsk.save).not.toBeNull();

        // 2. After challenge committed, before sent
        expect(st.saveAsk(SESSION.job, retryAsk)).toBe(true);
        st = st.restart();
        expect(st.history(SESSION.job).challenges[0]!.state).toBe("issued");
        expect(decideAsk(st.history(SESSION.job), s.ask({ request: "req-1", nonce: NEW_NONCE }), IN_TIME).challenge?.nonce).toBe(s.nonce);

        // 3. After sent, before answer committed
        decideAnswer(st.historyForNonce(SESSION.job, s.nonce), s.msg({ owner: "own-1" }), IN_TIME);
        st = st.restart();
        expect(st.history(SESSION.job).challenges[0]!.state).toBe("issued");
        const takeOnce = decideAnswer(st.historyForNonce(SESSION.job, s.nonce), s.msg({ owner: "own-1" }), IN_TIME);
        expect(takeOnce.refusal).toBeNull();

        // 4. After nonce used up, before check ends (also before kind is looked at)
        expect(st.saveDecision(SESSION.job, takeOnce)).toBe(true);
        st = st.restart();
        expect(st.history(SESSION.job).challenges[0]!.state).toBe("attempted");
        expect(decideAnswer(st.historyForNonce(SESSION.job, s.nonce), s.msg({ owner: "own-2" }), IN_TIME).refusal).toBe("already-used");

        // 5. After check runs, before result committed
        const checkDone = decideCheck(st.history(SESSION.job), { owner: "own-1", outcome: "proved" });
        st = st.restart();
        expect(st.history(SESSION.job).challenges[0]!.state).toBe("attempted");
        expect(decideCheck(st.history(SESSION.job), { owner: "own-1", outcome: "lost" }).refusal).toBe("check-lost");

        // 6. After good result committed, before handed on
        expect(st.saveDecision(SESSION.job, checkDone)).toBe(true);
        st = st.restart();
        expect(acceptedChallenge(st.history(SESSION.job))?.challenge.nonce).toBe(s.nonce);
        expect(decideAnswer(st.historyForNonce(SESSION.job, s.nonce), s.msg({ owner: "own-3" }), IN_TIME).refusal).toBe("already-used");

        // 7. After refusal of answer to replaced challenge committed
        let stRep = new ModelStore();
        stRep.seed(SESSION.job, s.replacedHistory("issued"));
        expect(stRep.saveDecision(SESSION.job, decideAnswer(stRep.historyForNonce(SESSION.job, s.nonce), s.msg({ sender: STRANGER }), REPLACEMENT_IN_TIME))).toBe(true);
        stRep = stRep.restart();
        expect(stRep.history(SESSION.job).job).toBe("unpaid");
        expect(stRep.history(SESSION.job).challenges.map((c) => [c.state, c.why])).toEqual([
          ["failed", "wrong-sender"],
          ["issued", null],
        ]);

        // 8. After unsupported kind refused and committed
        let stUns = new ModelStore();
        stUns.seed(SESSION.job, s.openHistory());
        expect(stUns.saveDecision(SESSION.job, decideAnswer(stUns.historyForNonce(SESSION.job, s.nonce), s.msg({ owner: "own-u" }), IN_TIME))).toBe(true);
        expect(stUns.saveDecision(SESSION.job, decideCheck(stUns.history(SESSION.job), { owner: "own-u", outcome: "unsupported" }))).toBe(true);
        stUns = stUns.restart();
        expect(stUns.history(SESSION.job).job).toBe("ended");
        expect(decideAnswer(stUns.historyForNonce(SESSION.job, s.nonce), s.msg({ owner: "own-u2" }), IN_TIME).refusal).toBe("unsupported-kind");

        // 9. Before commit that ends job
        let stEnd = new ModelStore();
        stEnd.seed(SESSION.job, s.openHistory());
        const endDecision = decideAnswer(stEnd.historyForNonce(SESSION.job, s.nonce), s.msg({ sender: STRANGER }), IN_TIME);
        stEnd = stEnd.restart();
        expect(stEnd.history(SESSION.job).job).toBe("unpaid");
        expect(stEnd.history(SESSION.job).challenges[0]!.state).toBe("issued");

        // 10. After commit that ends job
        expect(stEnd.saveDecision(SESSION.job, endDecision)).toBe(true);
        stEnd = stEnd.restart();
        expect(stEnd.history(SESSION.job).job).toBe("ended");
        expect(stEnd.history(SESSION.job).challenges[0]!.state).toBe("failed");
        expect(decideAnswer(stEnd.historyForNonce(SESSION.job, s.nonce), s.msg(), IN_TIME).refusal).toBe("already-used");

        // 11. During restart's own commit (nothing saved, next restart retries)
        let stRst = new ModelStore();
        stRst.seed(SESSION.job, s.openHistory());
        expect(stRst.saveDecision(SESSION.job, decideAnswer(stRst.historyForNonce(SESSION.job, s.nonce), s.msg({ owner: "own-r" }), IN_TIME))).toBe(true);
        decideCheck(stRst.history(SESSION.job), { owner: "own-r", outcome: "lost" });
        stRst = stRst.restart();
        expect(stRst.history(SESSION.job).challenges[0]!.state).toBe("attempted");
        const retryLost = decideCheck(stRst.history(SESSION.job), { owner: "own-r", outcome: "lost" });
        expect(stRst.saveDecision(SESSION.job, retryLost)).toBe(true);
        expect(stRst.history(SESSION.job).challenges[0]!.why).toBe("check-lost");
      });
    });

    describe("replacing a challenge", () => {
      it("a late answer to a replaced challenge is refused and the open new challenge and the job go on", () => {
        const s = directionSetup(direction);
        for (const withRestart of [false, true]) {
          let store = new ModelStore();
          store.seed(SESSION.job, s.replacedHistory("issued"));
          if (withRestart) store = store.restart();

          const oldAns = decideAnswer(store.historyForNonce(SESSION.job, s.nonce), s.msg(), REPLACEMENT_IN_TIME);
          expect(oldAns.refusal).toBe("late");
          expect(oldAns.endsJob).toBe(false);
          expect(store.saveDecision(SESSION.job, oldAns)).toBe(true);
          expect(store.history(SESSION.job).job).toBe("unpaid");
          expect(store.history(SESSION.job).challenges.map((c) => [c.state, c.why])).toEqual([
            ["failed", "late"],
            ["issued", null],
          ]);

          if (withRestart) store = store.restart();
          const newAns = decideAnswer(
            store.historyForNonce(SESSION.job, NEW_NONCE),
            s.msg({ nonce: NEW_NONCE, owner: "own-new" }),
            REPLACEMENT_IN_TIME,
          );
          expect(newAns.refusal).toBeNull();
          expect(store.saveDecision(SESSION.job, newAns)).toBe(true);
          expect(store.history(SESSION.job).challenges[1]!.state).toBe("attempted");
        }
      });

      it("a late answer to a replaced challenge does not stop the check of the new one", () => {
        const s = directionSetup(direction);
        const store = new ModelStore();
        store.seed(SESSION.job, s.replacedHistory("attempted"));

        const oldAns = decideAnswer(store.historyForNonce(SESSION.job, s.nonce), s.msg(), REPLACEMENT_IN_TIME);
        expect(oldAns.refusal).toBe("late");
        expect(store.saveDecision(SESSION.job, oldAns)).toBe(true);

        const proved = decideCheck(store.history(SESSION.job), { owner: "own-new", outcome: "proved" });
        expect(store.saveDecision(SESSION.job, proved)).toBe(true);
        expect(store.history(SESSION.job).job).toBe("unpaid");
        expect(store.history(SESSION.job).challenges.map((c) => c.state)).toEqual(["failed", "accepted"]);
      });

      it("a late answer to a replaced challenge after a good answer is refused and the job goes on, also after a restart", () => {
        const s = directionSetup(direction);
        let store = new ModelStore();
        store.seed(SESSION.job, s.replacedHistory("accepted"));
        store = store.restart();

        const first = decideAnswer(store.historyForNonce(SESSION.job, s.nonce), s.msg(), REPLACEMENT_IN_TIME);
        expect(first.refusal).toBe("late");
        expect(store.saveDecision(SESSION.job, first)).toBe(true);

        store = store.restart();
        const second = decideAnswer(store.historyForNonce(SESSION.job, s.nonce), s.msg(), REPLACEMENT_IN_TIME);
        expect(second).toEqual({ refusal: "already-used", changes: [], endsJob: false });
        expect(store.history(SESSION.job).job).toBe("unpaid");
        expect(store.history(SESSION.job).challenges.map((c) => c.state)).toEqual(["failed", "accepted"]);
        expect(acceptedChallenge(store.history(SESSION.job))?.challenge.nonce).toBe(NEW_NONCE);
      });

      it("a late answer to a replaced challenge after the new one expired leaves the job open for one more", () => {
        const s = directionSetup(direction);
        const store = new ModelStore();
        store.seed(SESSION.job, s.replacedHistory("issued"));

        const oldAns = decideAnswer(store.historyForNonce(SESSION.job, s.nonce), s.msg(), AFTER_REPLACE_EXPIRED);
        expect(oldAns.refusal).toBe("late");
        expect(store.saveDecision(SESSION.job, oldAns)).toBe(true);
        expect(store.history(SESSION.job).job).toBe("unpaid");

        const third = decideAsk(
          store.history(SESSION.job),
          s.ask({ request: "req-3", nonce: THIRD_NONCE, lifetime: SHORT_LIFETIME }),
          AFTER_REPLACE_EXPIRED,
        );
        expect(third.refusal).toBeNull();
        expect(third.save).not.toBeNull();
      });

      it("a late answer to the newest challenge ends the unpaid job and closes the replaced one", () => {
        const s = directionSetup(direction);
        const store = new ModelStore();
        store.seed(SESSION.job, s.replacedHistory("issued"));

        const res = decideAnswer(
          store.historyForNonce(SESSION.job, NEW_NONCE),
          s.msg({ nonce: NEW_NONCE }),
          { now: 1_600_001, uncertainty: 0 },
        );
        expect(res.refusal).toBe("late");
        expect(res.endsJob).toBe(true);
        expect(store.saveDecision(SESSION.job, res)).toBe(true);
        const after = store.history(SESSION.job);
        expect(after.job).toBe("ended");
        expect(after.challenges.map((c) => [c.state, c.why])).toEqual([
          ["failed", "job-stopped"],
          ["failed", "late"],
        ]);
        expect(
          decideAsk(after, s.ask({ request: "req-3", nonce: THIRD_NONCE, lifetime: SHORT_LIFETIME }), AFTER_REPLACE_EXPIRED).refusal,
        ).toBe("job-closed");
      });

      it("the same request still gets the open new challenge after a late answer to the old one", () => {
        const s = directionSetup(direction);
        const store = new ModelStore();
        store.seed(SESSION.job, s.replacedHistory("issued"));

        expect(store.saveDecision(SESSION.job, decideAnswer(store.historyForNonce(SESSION.job, s.nonce), s.msg(), REPLACEMENT_IN_TIME))).toBe(true);
        const again = decideAsk(store.history(SESSION.job), s.ask({ request: "req-2", nonce: THIRD_NONCE }), REPLACEMENT_IN_TIME);
        expect(again.refusal).toBeNull();
        expect(again.save).toBeNull();
        expect(again.challenge?.nonce).toBe(NEW_NONCE);
      });

      it("a replaced challenge stays late when the clock is set back", () => {
        const s = directionSetup(direction);
        const store = new ModelStore();
        store.seed(SESSION.job, s.replacedHistory("issued"));

        const res = decideAnswer(
          store.historyForNonce(SESSION.job, s.nonce),
          s.msg(),
          { now: UNTIL - 500, uncertainty: 0 },
        );
        expect(res.refusal).toBe("late");
        expect(res.endsJob).toBe(false);
        expect(store.saveDecision(SESSION.job, res)).toBe(true);
        expect(store.history(SESSION.job).challenges.map((c) => c.state)).toEqual(["failed", "issued"]);
      });

      it("a new request while the first challenge is open is refused", () => {
        const s = directionSetup(direction);
        const store = new ModelStore();
        store.seed(SESSION.job, s.openHistory());

        expect(decideAsk(store.history(SESSION.job), s.ask({ request: "req-2" }), { now: UNTIL - 1, uncertainty: 0 }).refusal).toBe("still-open");
        expect(decideAsk(store.history(SESSION.job), s.ask({ request: "req-2" }), UNSURE_TIME).refusal).toBe("still-open");
        expect(store.history(SESSION.job).challenges).toHaveLength(1);
      });

      it("an expired challenge is not replaced by asking the same way again", () => {
        const s = directionSetup(direction);
        const store = new ModelStore();
        store.seed(SESSION.job, s.openHistory());

        expect(decideAsk(store.history(SESSION.job), s.ask({ request: "req-1" }), EXPIRED_TIME).refusal).toBe("request-used");
        const short = decideAsk(store.history(SESSION.job), s.ask({ request: "req-1", lifetime: 2 }), { now: UNTIL + 3, uncertainty: 2 });
        expect(short.refusal).toBe("request-used");
        expect(short.save).toBeNull();
        expect(store.history(SESSION.job).challenges).toHaveLength(1);
      });

      it("the request of a replaced challenge gets nothing, also while the new one is open", () => {
        const s = directionSetup(direction);
        const store = new ModelStore();
        store.seed(SESSION.job, s.replacedHistory("issued"));

        const res = decideAsk(
          store.history(SESSION.job),
          s.ask({ request: "req-1", nonce: THIRD_NONCE }),
          { now: UNTIL - 500, uncertainty: 0 },
        );
        expect(res.refusal).toBe("request-used");
        expect(res.save).toBeNull();
      });

      it("a request made for another evaluation is refused", () => {
        const s = directionSetup(direction);
        const hist = s.openHistory();
        expect(decideAsk(hist, s.ask({ request: "req-2", evaluation: { ...s.evaluation, session: OTHER_JOB } }), AT_REPLACE).refusal).toBe("other-evaluation");
        expect(decideAsk(hist, s.ask({ request: "req-2", evaluation: { ...s.evaluation, requirement: s.otherRequirement } }), AT_REPLACE).refusal).toBe("other-evaluation");
        expect(decideAsk(hist, s.ask({ request: "req-2", evaluation: { ...s.evaluation, subject: STRANGER } }), AT_REPLACE).refusal).toBe("other-evaluation");
      });

      it("after any answer no other challenge is issued for this job", () => {
        const s = directionSetup(direction);
        for (const state of ["attempted", "accepted"] as const) {
          const hist: ChallengeHistory = {
            job: "unpaid",
            deadline: JOB_DEADLINE,
            challenges: [{ challenge: s.challenge, state, request: "req-1", owner: state === "attempted" ? "own-1" : null, why: null }],
          };
          expect(decideAsk(hist, s.ask({ request: "req-1" }), EXPIRED_TIME).refusal).toBe("already-answered");
          expect(decideAsk(hist, s.ask({ request: "req-2" }), EXPIRED_TIME).refusal).toBe("already-answered");
        }
        const store = new ModelStore();
        store.seed(SESSION.job, s.openHistory());
        expect(store.saveDecision(SESSION.job, decideAnswer(store.historyForNonce(SESSION.job, s.nonce), s.msg({ sender: STRANGER }), IN_TIME))).toBe(true);
        expect(decideAsk(store.history(SESSION.job), s.ask({ request: "req-2" }), EXPIRED_TIME).refusal).toBe("job-closed");
      });
    });

    describe("the end of a challenge", () => {
      function issuedUntil(until: number): SavedChallenge[] {
        return directionSetup(direction).openHistory().challenges.map(row => ({
          ...row, challenge: { ...row.challenge, until },
        }));
      }

      it.each(["first", "replacement"])("a refused %s challenge leaves the request and nonce free", (kind) => {
        const s = directionSetup(direction);
        const store = new ModelStore();
        const time = { now: 10, uncertainty: 0 };
        const before: ChallengeHistory = { job: "unpaid", deadline: 100, challenges: kind === "first" ? [] : issuedUntil(9) };
        store.seed(SESSION.job, before);
        const ask = s.ask({ request: "req-2", lifetime: -1 });
        const refused = decideAsk(store.history(SESSION.job), ask, time);
        expect(refused).toEqual({ refusal: "already-ended", challenge: null, save: null });
        expect(store.saveAsk(SESSION.job, refused)).toBe(true);

        const message = s.msg({ nonce: ask.nonce });
        const missing = store.historyForNonce(SESSION.job, ask.nonce);
        expect(missing).toBeNull();
        const answer = decideAnswer(missing, message, time);
        expect(answer).toEqual({ refusal: "no-issued-nonce", changes: [], endsJob: false });
        expect(store.saveDecision(SESSION.job, answer)).toBe(true);
        expect(store.history(SESSION.job)).toEqual(before);
        expect(acceptedChallenge(store.history(SESSION.job))).toBeNull();

        const retry = decideAsk(store.history(SESSION.job), { ...ask, lifetime: 90 }, time);
        expect(retry.refusal).toBeNull();
        expect(retry.challenge?.until).toBe(100);
        expect(store.saveAsk(SESSION.job, retry)).toBe(true);
        const issued = store.historyForNonce(SESSION.job, ask.nonce);
        const attempt = decideAnswer(issued, message, time);
        expect(attempt.refusal).toBeNull();
        expect(store.saveDecision(SESSION.job, attempt)).toBe(true);
        const proved = decideCheck(store.history(SESSION.job), { owner: message.owner, outcome: "proved" });
        expect(store.saveDecision(SESSION.job, proved)).toBe(true);
        const after = store.history(SESSION.job);
        expect(after.job).toBe("unpaid");
        expect(acceptedChallenge(after)?.challenge).toEqual(retry.challenge);
      });

      it("can issue a challenge with one millisecond left beyond clock uncertainty", () => {
        const s = directionSetup(direction);
        const time = { now: 10, uncertainty: 2 };
        for (const challenges of [[], issuedUntil(8)]) {
          const history: ChallengeHistory = { job: "unpaid", deadline: 13, challenges };
          const ask = s.ask({ request: "req-2", lifetime: 2 });
          expect(decideAsk(history, ask, time).refusal).toBe("already-ended");
          const decision = decideAsk(history, { ...ask, lifetime: 3 }, time);
          expect(decision.save?.challenge.until).toBe(13);
          expect(decideAsk({ ...history, deadline: 12 }, ask, time).refusal).toBe("job-deadline-passed");
        }
      });

      it("a challenge ends after its lifetime when the job lasts longer", () => {
        const s = directionSetup(direction);
        const res = decideAsk(
          { job: "unpaid", deadline: JOB_DEADLINE, challenges: [] },
          s.ask({ nonce: s.nonce }),
          IN_TIME,
        );
        expect(res.refusal).toBeNull();
        expect(res.challenge?.until).toBe(1_100_000);
        expect(res.save).toEqual({
          challenge: { for: s.evaluation, nonce: s.nonce, until: 1_100_000 },
          state: "issued",
          request: "req-1",
          owner: null,
          why: null,
        });
      });

      it("a challenge that would end after the job is refused, the first one and a replacement", () => {
        const s = directionSetup(direction);
        const empty: ChallengeHistory = { job: "unpaid", deadline: JOB_DEADLINE, challenges: [] };
        const withOld = s.openHistory();

        for (const hist of [empty, withOld]) {
          const tooLate = decideAsk(hist, s.ask({ request: "req-n" }), { now: JOB_DEADLINE - 10, uncertainty: 0 });
          expect(tooLate.refusal).toBe("ends-after-job");
          expect(tooLate.save).toBeNull();

          const exact = decideAsk(hist, s.ask({ request: "req-n" }), { now: JOB_DEADLINE - LIFETIME, uncertainty: 0 });
          expect(exact.refusal).toBeNull();
          expect(exact.challenge?.until).toBe(JOB_DEADLINE);
        }
      });

      it("no challenge is issued once the deadline of the job may have passed", () => {
        const s = directionSetup(direction);
        const empty: ChallengeHistory = { job: "unpaid", deadline: JOB_DEADLINE, challenges: [] };
        const withOld = s.openHistory();

        for (const hist of [empty, withOld]) {
          expect(decideAsk(hist, s.ask({ request: "req-n" }), { now: JOB_DEADLINE, uncertainty: 0 }).refusal).toBe("job-deadline-passed");
          expect(decideAsk(hist, s.ask({ request: "req-n" }), { now: JOB_DEADLINE - 3, uncertainty: 3 }).refusal).toBe("job-deadline-passed");
          expect(decideAsk(hist, s.ask({ request: "req-n" }), { now: JOB_DEADLINE - 1, uncertainty: 0 }).refusal).toBe("ends-after-job");
        }
      });
    });

    describe("when the job stops", () => {
      it("a job that stops for another reason closes its open challenges", () => {
        const s = directionSetup(direction);
        const store = new ModelStore();
        store.seed(SESSION.job, s.replacedHistory("attempted"));

        expect(store.stopJob(SESSION.job)).toBe(true);
        const after = store.history(SESSION.job);
        expect(after.job).toBe("ended");
        expect(after.challenges.map((c) => [c.state, c.why])).toEqual([
          ["failed", "job-stopped"],
          ["failed", "job-stopped"],
        ]);
        expect(decideAnswer(store.historyForNonce(SESSION.job, NEW_NONCE), s.msg({ nonce: NEW_NONCE }), IN_TIME).refusal).toBe("already-used");
        expect(decideCheck(after, { owner: "own-new", outcome: "proved" }).refusal).toBe("check-superseded");
      });

      it("an answer to a job that already ended starts no check and closes the challenge", () => {
        const s = directionSetup(direction);
        const res = decideAnswer(s.openHistory("ended"), s.msg(), IN_TIME);
        expect(res.refusal).toBe("job-closed");
        expect(res.endsJob).toBe(false);
        expect(res.changes).toHaveLength(1);
        expect(res.changes[0]).toMatchObject({ from: "issued", to: "failed", why: "job-stopped" });
      });

      it("a good check in a job that already ended hands nothing on", () => {
        const s = directionSetup(direction);
        const hist: ChallengeHistory = {
          job: "ended",
          deadline: JOB_DEADLINE,
          challenges: [{ challenge: s.challenge, state: "attempted", request: "req-1", owner: "own-1", why: null }],
        };
        const res = decideCheck(hist, { owner: "own-1", outcome: "proved" });
        expect(res.refusal).toBe("job-closed");
        expect(res.endsJob).toBe(false);
        expect(res.changes[0]).toMatchObject({ from: "attempted", to: "failed", why: "job-stopped" });
        expect(acceptedChallenge(hist)).toBeNull();
      });

      it("the good answer of a job that ended is not handed on again", () => {
        const s = directionSetup(direction);
        const make = (job: JobStanding): ChallengeHistory => ({
          job,
          deadline: JOB_DEADLINE,
          challenges: [{ challenge: s.challenge, state: "accepted", request: "req-1", owner: null, why: null }],
        });
        expect(acceptedChallenge(make("unpaid"))?.challenge.nonce).toBe(s.nonce);
        expect(acceptedChallenge(make("may-be-paid"))?.challenge.nonce).toBe(s.nonce);
        expect(acceptedChallenge(make("ended"))).toBeNull();
      });
    });

    describe("keeping the nonce private", () => {
      it("a bundle may be shared only once its challenge is used up", () => {
        const s = directionSetup(direction);
        for (const [state, allowed] of [
          ["issued", false],
          ["attempted", true],
          ["accepted", true],
          ["failed", true],
        ] as const) {
          const hist: ChallengeHistory = {
            job: "unpaid",
            deadline: JOB_DEADLINE,
            challenges: [{ challenge: s.challenge, state, request: "req-1", owner: state === "attempted" ? "o" : null, why: state === "failed" ? "late" : null }],
          };
          expect(nonceIsUsedUp(hist, s.nonce)).toBe(allowed);
        }
        expect(nonceIsUsedUp(s.openHistory(), UNKNOWN_NONCE)).toBe(false);
        expect(nonceIsUsedUp(null, s.nonce)).toBe(false);
        expect(nonceIsUsedUp(s.replacedHistory("accepted"), s.nonce)).toBe(false);
      });

      it("no refusal and no change contains a nonce", () => {
        const { s, columns, noncesUsed } = makeTableCells(direction);
        const chunks: string[] = [];
        for (const n of noncesUsed) {
          for (let i = 0; i + 16 <= n.length; i += 1) {
            chunks.push(n.slice(i, i + 16));
          }
        }
        const assertNoNonce = (value: unknown) => {
          const text = JSON.stringify(value);
          for (const chunk of chunks) {
            expect(text.includes(chunk)).toBe(false);
          }
        };

        for (const col of columns) {
          const histOrNull = col.name === "none" ? null : col.hist;
          const ask1 = decideAsk(col.hist, s.ask({ request: "req-new", nonce: NEW_NONCE, lifetime: SHORT_LIFETIME }), col.time);
          if (ask1.refusal !== null) assertNoNonce(ask1);
          const ask2 = decideAsk(col.hist, s.ask({ request: "req-1", nonce: NEW_NONCE, lifetime: SHORT_LIFETIME }), col.time);
          if (ask2.refusal !== null) assertNoNonce(ask2);

          assertNoNonce(decideAnswer(histOrNull, s.msg(), col.time));
          assertNoNonce(decideAnswer(histOrNull, s.msg({ sender: STRANGER }), col.time));
          assertNoNonce(decideAnswer(histOrNull, s.msg({ nonce: TABLE_OLD_NONCE }), col.time));
          assertNoNonce(decideAnswer(histOrNull, s.msg({ nonce: TABLE_OLD_NONCE, sender: STRANGER }), col.time));
          assertNoNonce(decideAnswer(histOrNull, s.msg({ nonce: undefined }), col.time));
          assertNoNonce(decideAnswer(histOrNull, s.msg({ nonce: UNKNOWN_NONCE }), col.time));
          assertNoNonce(decideCheck(col.checkHist, { owner: "own-cur", outcome: "proved" }));
          assertNoNonce(decideCheck(col.checkHist, { owner: "own-cur", outcome: "unsupported" }));
          assertNoNonce(decideCheck(col.checkHist, { owner: "own-cur", outcome: "failed" }));
          assertNoNonce(decideCheck(col.checkHist, { owner: "own-cur", outcome: "lost" }));
          assertNoNonce(closeOpenChallenges(col.hist));
        }
      });
    });

    describe("store conditions", () => {
      it("a store that drops the conditional update lets a second copy overwrite the first", () => {
        const s = directionSetup(direction);
        const broken = new ModelStore({ skipConditionalUpdate: true });
        broken.seed(SESSION.job, s.openHistory());
        const snap = broken.historyForNonce(SESSION.job, s.nonce);
        const d1 = decideAnswer(snap, s.msg({ owner: "own-a" }), IN_TIME);
        const d2 = decideAnswer(snap, s.msg({ owner: "own-b" }), IN_TIME);
        expect(broken.saveDecision(SESSION.job, d1)).toBe(true);
        expect(broken.saveDecision(SESSION.job, d2)).toBe(true);
        expect(broken.history(SESSION.job).challenges[0]!.owner).toBe("own-b");
      });

      it("a store that drops nonce uniqueness accepts a duplicate nonce across jobs", () => {
        const s = directionSetup(direction);
        const good = new ModelStore();
        good.seed(SESSION.job, s.openHistory());
        expect(() => good.seed(OTHER_JOB.job, {
          job: "unpaid",
          deadline: JOB_DEADLINE,
          challenges: [{ challenge: { for: s.otherEvaluation, nonce: s.nonce, until: UNTIL }, state: "issued", request: "req-o", owner: null, why: null }],
        })).toThrow(/duplicate nonce/);

        const broken = new ModelStore({ skipUniqueNonce: true });
        broken.seed(SESSION.job, s.openHistory());
        expect(() => broken.seed(OTHER_JOB.job, {
          job: "unpaid",
          deadline: JOB_DEADLINE,
          challenges: [{ challenge: { for: s.otherEvaluation, nonce: s.nonce, until: UNTIL }, state: "issued", request: "req-o", owner: null, why: null }],
        })).not.toThrow();
      });

      it("a store that ignores the job name when looking up a nonce hands the wrong job history", () => {
        const s = directionSetup(direction);
        const broken = new ModelStore({ skipJobMatch: true });
        broken.seed(SESSION.job, s.openHistory());
        expect(broken.historyForNonce(OTHER_JOB.job, s.nonce)).not.toBeNull();
      });

      it("a store that saves changes only partly leaves inconsistent rows on conflict", () => {
        const s = directionSetup(direction);
        const base = s.replacedHistory("issued");

        const good = new ModelStore();
        good.seed(SESSION.job, base);
        const goodDecision = decideAnswer(good.historyForNonce(SESSION.job, NEW_NONCE), s.msg({ nonce: NEW_NONCE, sender: STRANGER }), REPLACEMENT_IN_TIME);
        const badSecondChange: MessageDecision = {
          ...goodDecision,
          changes: [
            goodDecision.changes[1]!,
            { ...goodDecision.changes[0]!, from: "accepted" },
          ],
        };
        expect(good.saveDecision(SESSION.job, badSecondChange)).toBe(false);
        expect(good.history(SESSION.job).challenges.map((c) => c.state)).toEqual(["issued", "issued"]);

        const broken = new ModelStore({ partialCommit: true });
        broken.seed(SESSION.job, base);
        expect(broken.saveDecision(SESSION.job, badSecondChange)).toBe(false);
        expect(broken.history(SESSION.job).challenges.map((c) => c.state)).toEqual(["failed", "issued"]);
      });

      it("a busy store leaves the challenge untouched so the message or check can retry", () => {
        const s = directionSetup(direction);
        const store = new ModelStore();
        store.seed(SESSION.job, s.openHistory());
        store.busy = true;
        const ans = decideAnswer(store.historyForNonce(SESSION.job, s.nonce), s.msg({ owner: "own-1" }), IN_TIME);
        expect(store.saveDecision(SESSION.job, ans)).toBe(false);
        expect(store.history(SESSION.job).challenges[0]!.state).toBe("issued");

        store.busy = false;
        expect(store.saveDecision(SESSION.job, ans)).toBe(true);
        store.busy = true;
        const proved = decideCheck(store.history(SESSION.job), { owner: "own-1", outcome: "proved" });
        expect(store.saveDecision(SESSION.job, proved)).toBe(false);
        expect(store.history(SESSION.job).challenges[0]!.state).toBe("attempted");
        expect(store.history(SESSION.job).challenges[0]!.owner).toBe("own-1");
      });
    });
  });
}
