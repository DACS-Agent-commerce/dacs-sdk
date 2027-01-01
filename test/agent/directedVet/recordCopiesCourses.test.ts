import { describe, expect, it, vi } from "vitest";

import { keepCopy, otherSide, UNPROVEN_LIMIT, type CopyList } from "../../../src/agent/directedVet/recordCopies.js";
import { isAnchorReceipt } from "../../../src/artifacts/validators.js";
import { contentHash } from "../../../src/canonical/index.js";
import { DIRECTIONS } from "../../../src/identity/presentationContract.js";
import { OTHER_JOB } from "../../identity/presentationCases.js";
import { CopiesModel, MOST_BYTES, type ModelCopy, type ModelMoment } from "./recordCopiesModel.js";
import {
  bytesOf,
  BUYER,
  DEPS,
  fetched,
  idOf,
  makeRows,
  makeWorld,
  NO_RECEIPT,
  range,
  STRANGER,
  type Copy,
} from "./recordCopiesWorld.js";

type Check = (...asked: unknown[]) => Promise<unknown>;

/**
 * A full check of one copy takes about a millisecond, and most courses check the same copies. So the two checks answer
 * each text once for each question and each state of the key, and give that same answer again.
 */
const answered = vi.hoisted(() => ({
  keyReadable: true,
  once(check: Check): Check {
    const answers = new Map<string, Promise<unknown>>();
    return (record, asked, ...rest) => {
      const text = JSON.stringify([this.keyReadable, record, typeof asked === "string" ? null : asked]);
      const known = answers.get(text) ?? check(record, asked, ...rest);
      answers.set(text, known);
      return known;
    };
  },
}));
vi.mock("../../../src/agent/compositeVerification.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, Check>>();
  return { ...actual, verifyCompositeVerificationRecord: answered.once(actual.verifyCompositeVerificationRecord!) };
});
vi.mock("../../../src/artifacts/signatures.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, Check>>();
  return { ...actual, verifyComponentSignature: answered.once(actual.verifyComponentSignature!) };
});

/** The same numbers in every run. */
function numbersFrom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const COURSES = 20_000;
const COURSES_AT_A_TIME = 250;
const SEED = 20_261_225;

interface CoursePool {
  readonly world: ReturnType<typeof makeWorld>;
  readonly genuine: readonly CourseCopy[];
  readonly small: readonly CourseCopy[];
  readonly large: readonly CourseCopy[];
}
interface CourseCopy {
  readonly record: Copy;
  readonly model: ModelCopy;
}

const POOLS: readonly CoursePool[] = DIRECTIONS.map((direction) => {
  const world = makeWorld(direction);
  const entry = (record: Copy, content: string | null): CourseCopy =>
    ({ record, model: { id: idOf(record), bytes: bytesOf(record), content } });
  const labeled = {
    jobId: world.question.evaluation.session.job, evaluatedParty: world.subject.claim,
    signature: { signer: world.evaluator.claim },
  };
  const ignored = (record: Copy): CourseCopy =>
    ({ record, model: { id: "", bytes: Infinity, content: null } });
  const signed = [{}, { generatedAt: 700_001 }, { bundleHash: "1".repeat(64) }]
    .flatMap((change) => [undefined, `${world.evaluator.claim}?jurisdiction=GB`].map((name) => world.genuine(change, name)));
  return {
    world,
    genuine: signed.map((record) => entry(record, contentHash(record))),
    small: [
      ...range(30).map((at) => entry({ ...labeled, at }, null)),
      ...range(4).map((at) => entry(world.forged(at), null)),
      ignored(world.recordOf(world.question, STRANGER)),
      ignored(world.genuine({ jobId: OTHER_JOB.job })),
      { record: { number: Number.NaN }, model: { id: "", bytes: Infinity, content: null } },
    ],
    large: [
      ...range(12).map((at) => entry({ ...labeled, at, text: "x".repeat(130_000) }, null)),
      entry({ ...labeled, text: "x".repeat(MOST_BYTES) }, null),
    ],
  };
});

const FORGED_VALUES = new Set(POOLS.flatMap(({ small }) =>
  small.map(({ record }) => (record.signature as { value: string } | undefined)?.value)));
/** recordCopies.test.ts checks real signatures. Here a list of false values stands for them, and the key can be missing. */
const courseDeps = (moment: ModelMoment): typeof DEPS => ({
  ...DEPS,
  resolvePublicKey: () => moment.keyReadable ? BUYER.key : null,
  verify: ({ signature: { value } }) => !FORGED_VALUES.has(value),
});
/** Compares texts, because one assertion takes longer than one step. */
function same(found: unknown, expected: unknown, course: number, step: number): void {
  const [left, right] = [JSON.stringify(found), JSON.stringify(expected)];
  if (left !== right) throw new Error(`course ${course}, step ${step}: ${left} instead of ${right}`);
}

/** The list that the saved row must hold. */
const listOf = (model: CopiesModel): CopyList => ({
  proven: model.proven.map(({ id, content, bytes }) => ({
    id, content: content!, ...(model.pending.has(id) && { bytes, pending: true as const }),
  })),
  unproven: model.unproven.map(({ id, bytes }) => ({
    id, bytes, ...(model.pending.has(id) && { pending: true as const }),
  })),
  leftOut: model.leftOut,
  notKept: model.waitedFor,
});

describe("made-up courses of arrivals against the model", () => {
  it.each(range(COURSES / COURSES_AT_A_TIME))("part %i saves and answers what the model says", async (part) => {
    const seen = { limit: 0, undecided: 0, waited: 0, fetched: 0, absent: 0 };
    for (const at of range(COURSES_AT_A_TIME)) {
      const course = part * COURSES_AT_A_TIME + at;
      const next = numbersFrom(SEED + course);
      const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
      const { world, genuine, small, large } = POOLS[course % 2]!;
      const strangers = course % 501 === 0 ? large : small;
      // Two of twenty courses begin with nothing. The others begin with some saved copies, so they soon reach the limit.
      const fromNothing = course % 20 < 2;
      const moment = { keyReadable: true, copyIsSaved: true, listIsSaved: true };
      const deps = courseDeps(moment);
      const rows = makeRows();
      const { update } = rows;
      rows.update = async (key, change) => {
        const works = key === world.key ? moment.listIsSaved : moment.copyIsSaved;
        return update(key, (saved) => {
          const changed = change(saved);
          if (changed !== undefined && !works) throw new Error("the store is busy");
          return changed;
        });
      };
      const model = new CopiesModel();
      for (const { record, model: copy } of strangers.slice(0, fromNothing ? 0 : pick([0, 3, 14, 15, 16]))) {
        if (model.arrives(copy, moment)) rows.saved.set(`${world.key}/${copy.id}`, JSON.stringify(record));
      }
      rows.saved.set(world.key, JSON.stringify(listOf(model)));
      const steps = fromNothing ? 17 + Math.floor(next() * 10) : 2 + Math.floor(next() * 8);
      for (let step = 0; step < steps; step += 1) {
        moment.keyReadable = next() < 0.93;
        answered.keyReadable = moment.keyReadable;
        moment.copyIsSaved = next() < 0.95;
        moment.listIsSaved = next() < 0.95;
        const arrive = (): CourseCopy => next() < (fromNothing ? 0.12 : 0.3) ? pick(genuine) : pick(strangers);
        // Each course begins and ends with a question, the first one before anything arrives.
        if (step > 0 && step < steps - 1 && next() < 0.8) {
          const { record, model: copy } = arrive();
          const kept = await keepCopy(rows, record, world.question, deps);
          same(kept, model.arrives(copy, moment), course, step);
        } else {
          const arrived = range(step === 0 ? 0 : Math.floor(next() * 4)).map(arrive);
          const side = await otherSide(rows, arrived.map(({ record }) => ({ from: "evaluator", record })), world.question, deps, NO_RECEIPT);
          const handedIn = arrived.map(({ model: copy }) => ({ copy, kept: model.arrives(copy, moment) }));
          const answer = model.answers(handedIn, moment);
          if (typeof answer === "string") {
            same(side, { for: world.question.evaluation, state: answer }, course, step);
          } else {
            const contents = new Set(genuine.filter(({ model: { id } }) => moment.keyReadable && answer.includes(id))
              .map(({ model: { content } }) => content));
            const { copies } = fetched(side);
            const proven = copies.filter(({ verification, signed }) => verification.status === "valid" || signed !== null);
            const hashes = new Set(proven.map(({ verification, signed }) =>
              contentHash({ ...(verification.status === "valid" ? verification.record : signed) })));
            same([copies.length, [...hashes].sort()], [answer.length, [...contents].sort()], course, step);
            if (contents.size > 1) seen.undecided += 1;
            seen.fetched += 1;
          }
          if (answer === "absent") seen.absent += 1;
          if (answer === "unavailable") seen.waited += 1;
        }
        const saved = world.list(rows);
        same(saved, listOf(model), course, step);
        const unsaved = [...saved.proven, ...saved.unproven].filter(({ id, pending }) => !pending && !rows.saved.has(`${world.key}/${id}`));
        same(unsaved, [], course, step);
        if (saved.unproven.length === UNPROVEN_LIMIT.copies) seen.limit += 1;
      }
    }
    for (const [what, count] of Object.entries(seen)) expect(count, `no course came to: ${what}`).toBeGreaterThan(0);
  });
});

describe.each(DIRECTIONS)("concurrent arrivals and a restart, %s", (direction) => {
  const { world, genuine, small } = POOLS[DIRECTIONS.indexOf(direction)]!;
  it.each([1, 2])("keeps both genuine records in view across a stop after write %i", async (stop) => {
    const first = genuine[0]!;
    const second = genuine[2]!;
    const moment = { keyReadable: true, copyIsSaved: true, listIsSaved: true };
    answered.keyReadable = true;
    const deps = courseDeps(moment);
    const simultaneous = small.slice(0, 20);
    const next = numbersFrom(SEED + stop);
    const base = world.receiptOf(first.record, world.question, { finalityProfile: "" });
    const minimum = Buffer.byteLength(JSON.stringify(base));
    // A receipt without a finality profile is not a receipt, so the smallest one is a byte longer.
    expect(isAnchorReceipt(base)).toBe(false);
    const sizes = [minimum + 1, minimum + 1 + Math.floor(next() * 120_000), 129_987, 129_988, 129_989, 262_144, 262_145];
    for (const from of ["evaluator", "chain"] as const) {
      for (const bytes of sizes) {
        const model = new CopiesModel();
        let rows = makeRows();
        const results = await Promise.all(simultaneous.map(({ record }) => keepCopy(rows, record, world.question, deps)));
        const expected = simultaneous.map(({ model: copy }) => model.arrives(copy, moment));
        expect(results.filter(Boolean)).toHaveLength(expected.filter(Boolean).length);
        expect(rows.saved.size).toBe(17);
        const ask = async (chain: CourseCopy | null, sent: readonly CourseCopy[]) => {
          const arrived = sent.map(({ record }) => ({ from: "evaluator" as const, record }));
          const side = await otherSide(rows, chain ? [...arrived, { from: "chain", record: chain.record }] : arrived,
            world.question, deps, async (record) => ({
              from, receipt: world.receiptOf(record, world.question, { finalityProfile: "x".repeat(bytes - minimum) }),
            }));
          const answer = model.batch(chain?.model ?? null, sent.map(({ model: copy }) => copy), moment);
          for (const { content } of model.proven) model.observe(content!, from, bytes);
          const list = world.list(rows);
          expect(list.unchecked === true).toBe(model.unchecked);
          expect(list.notKept).toEqual(model.waitedFor);
          expect(list.proven.map(({ content, receipt }) =>
            [content, receipt && Buffer.byteLength(JSON.stringify(receipt))])).toEqual(
            model.proven.map(({ content }) => [content, model.receipts.get(content!)]));
          if (typeof answer === "string") {
            expect(answer).toBe("unavailable");
            expect(side.state).toBe("unavailable");
          } else {
            const { copies } = fetched(side);
            expect(copies).toHaveLength(answer.length);
            const proven = copies.filter(({ verification }) => verification.status === "valid");
            expect(proven.map(({ receipt }) => receipt?.contentHash)).toEqual([first.model.content, second.model.content]);
            expect(proven.map(({ receipt }) => Buffer.byteLength(JSON.stringify(receipt)))).toEqual([bytes, bytes]);
          }
        };
        await ask(first, [...simultaneous.slice(0, 16), second]);
        rows = makeRows(rows.saved);
        await ask(null, []);
        let writes = 0;
        rows.afterWrite = () => { if (++writes === stop) throw new Error("stop"); };
        expect(await keepCopy(rows, second.record, world.question, deps)).toBe(false);
        model.arrives(second.model, { ...moment, copyIsSaved: false });
        rows = makeRows(rows.saved);
        expect(rows.saved.size).toBe(17 + stop);
        await ask(null, []);
        await ask(second, simultaneous);
        rows = makeRows(rows.saved);
        await ask(null, []);
        expect(rows.saved.size).toBe(19);
      }
    }
  });
});
