import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  createOwnRecord,
  isWritten,
  signedRecord,
  vetKey,
  type OwnRecordQuestion,
  type OwnRecordRow,
} from "../../../src/agent/directedVet/ownRecord.js";
import { verifyCompositeVerificationRecord } from "../../../src/agent/compositeVerification.js";
import { sessionRegistry } from "../inCodeSession.js";
import { partyVetCompositeAddress } from "../../../src/agent/partyVetPlan.js";
import type {
  AnchorReceipt,
  BundleRequirement,
  CompositeVerificationRecord,
  VerificationDecision,
} from "../../../src/artifacts/types.js";
import { contentHash, sha256Hex } from "../../../src/canonical/index.js";
import {
  ed25519Sign,
  ed25519Verify,
  publicKeyFromRaw,
  rawPublicKey,
} from "../../../src/crypto/ed25519.js";
import { DacsError } from "../../../src/errors.js";
import { identityBundleHash } from "../../../src/identity/bundle.js";
import {
  DIRECTIONS,
  expectedEvaluations,
  type Direction,
  type Evaluation,
  type PresentationSession,
} from "../../../src/identity/presentationContract.js";
import {
  LEI_ASKED,
  NONCES,
  NOTHING_ASKED,
  OTHER_JOB,
  SESSION,
} from "../../identity/presentationCases.js";

interface Party {
  readonly claim: string;
  readonly key: KeyObject;
}

const AGENT = "did:demos:agent:";
const JOB = SESSION.job;
const registry = await sessionRegistry(JOB);
const LEI = "lei:5493001KJTIIGC8Y1R12";
const DECISIONS: readonly VerificationDecision[] = ["pass", "fail", "indeterminate", "error"];
const OTHER_RESULTS: readonly VerificationDecision[] = ["fail", "indeterminate", "error"];
const DID_PRESENT: BundleRequirement = {
  requirementVersion: "1",
  required: [{ scheme: "did", verificationRequired: false }],
  primaryClaimSelector: "did",
};
const CHANGED = { code: "vet.record_changed", message: "the saved Vet record is missing or was changed" };

function makeParty(): Party {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { claim: `${AGENT}${Buffer.from(rawPublicKey(publicKey)).toString("hex")}`, key: privateKey };
}

// The keys exist only while the tests run.
const BUYER = makeParty();
const SELLER = makeParty();
const STRANGER = makeParty();

class Stop extends Error {}
const JOB_CLOSED = new Error("the job is not open");
const NOT_ALLOWED = new Error("the other party is not on the list");
const JOB_MISSING = new Error("the job's own row is missing");

/** The text whose signature makes a record valid, built here without the code under test. */
const signedText = (body: OwnRecordRow["body"]): string => `dacs-composite:v1:${contentHash({ ...body })}`;
const idOf = (body: OwnRecordRow["body"]): string => `vet-signature-${sha256Hex(signedText(body))}`;
const signedWith = ({ key }: Party, text: string): string =>
  Buffer.from(ed25519Sign(Buffer.from(text, "utf8"), key)).toString("base64url");

interface Asked {
  readonly requirement?: BundleRequirement;
  readonly session?: PresentationSession;
  readonly presentedFor?: (evaluation: Evaluation) => Evaluation;
  readonly presentedBy?: string;
  readonly claims?: readonly string[];
}

/** One job of one party: its saved rows, its own row, a wallet and a chain that outlive a restart. */
function makeWorld(direction: Direction) {
  const [evaluator, subject] = direction === "buyerAboutSeller" ? [BUYER, SELLER] : [SELLER, BUYER];
  const session: PresentationSession = {
    ...SESSION,
    parties: { buyer: BUYER.claim, seller: SELLER.claim },
  };
  const key = vetKey(evaluator.claim, JOB);
  const address = partyVetCompositeAddress(JOB, subject.claim);
  const saved = new Map<string, string>();
  const jobs = new Map<string, string | null>([[JOB, null]]);
  const chain = new Map<string, Readonly<CompositeVerificationRecord>>();
  const keptAnswers = new Map<string, Uint8Array | string>();
  let clock = 700_000;
  let place = 0;

  const receiptFor = (record: Readonly<CompositeVerificationRecord>): AnchorReceipt => ({
    receiptVersion: "1",
    substrate: "demos",
    finalityProfile: "test",
    logicalAddress: address,
    nativeAddress: `stor-${"0".repeat(40)}`,
    contentHash: contentHash({ ...record }),
    transactionRef: { kind: "transaction-hash", value: "a".repeat(64) },
    writer: evaluator.claim,
    state: "finalized",
    observationDisposition: "established",
    observedAt: 710_000,
    blockRef: { id: "block" },
    evidence: { kind: "local-only", value: "b".repeat(64) },
  });

  const world = {
    evaluator,
    subject,
    session,
    key,
    address,
    saved,
    jobs,
    chain,
    receiptFor,
    open: true,
    allowed: true,
    /** `allowed` refuses from this call on, counted from 1. */
    refuseFrom: Infinity,
    /** Whether the signing port keeps the wallet's answer under its operation id. */
    keepsAnswers: false,
    portCalls: 0,
    requests: [] as { operationId: string; text: string }[],
    writes: [] as Readonly<CompositeVerificationRecord>[],
    /** Stops the process at this call to the rows, the signer or the writer, counted from 1. */
    stop: null as { at: number; when: "before" | "after" } | null,
    beforeAsking: () => {},
    afterSave: () => {},
    resolve: (signer: string): KeyObject | null => publicKeyFromRaw(Buffer.from(signer.slice(AGENT.length), "hex")),
    wallet: async (bytes: Uint8Array): Promise<string | Uint8Array> => ed25519Sign(bytes, evaluator.key),
    writer: (receipt: AnchorReceipt): AnchorReceipt | null => receipt,

    row: (): OwnRecordRow | null => {
      const text = saved.get(key);
      return text === undefined ? null : JSON.parse(text) as OwnRecordRow;
    },
    question: (asked: Asked = {}): OwnRecordQuestion => {
      const requirement = asked.requirement ?? DID_PRESENT;
      // The other direction always asks for something else, so using its requirement shows.
      const other = requirement === NOTHING_ASKED ? LEI_ASKED : NOTHING_ASKED;
      const requirements = { buyerAboutSeller: other, sellerAboutBuyer: other, [direction]: requirement };
      const expected = expectedEvaluations(session, requirements);
      if (!expected.ok) throw new Error(`unexpected setup failure: ${expected.refusal}`);
      const evaluation = expected.evaluations[direction];
      const claims = asked.claims ?? [subject.claim];
      return {
        registry,
        session: asked.session ?? session,
        requirements,
        presented: {
          for: (asked.presentedFor ?? ((same) => same))(evaluation),
          challenge: "d".repeat(64),
          bundle: {
            bundleVersion: "1",
            presentedBy: asked.presentedBy ?? subject.claim,
            presentedAt: 500_000,
            sessionNonce: NONCES[direction],
            claims: claims.map((ref) => ({ ref })),
            presentation: {
              kind: "per-claim",
              signatures: claims.map((ref) => ({ ref, signature: "A".repeat(86) })),
            },
          },
        },
      };
    },
    /** A decided and unsigned row together with its kept id, as a check with the recipe registry leaves it. */
    put: (overallDecision: VerificationDecision): OwnRecordQuestion => {
      const question = world.question({ requirement: LEI_ASKED });
      const body: OwnRecordRow["body"] = {
        recordVersion: "1",
        jobId: JOB,
        evaluatedParty: subject.claim,
        bundleHash: identityBundleHash(question.presented.bundle),
        requirementHash: question.presented.for.requirement,
        freshness: [],
        supplementary: [],
        dealSpecific: [],
        overallDecision,
        generatedAt: 699_000,
      };
      const evaluation = question.presented.for;
      saved.set(key, JSON.stringify({
        evaluator: evaluator.claim,
        evaluation: sha256Hex(canonicalText(evaluation)),
        body,
        operationId: idOf(body),
        signature: null,
        writing: false,
        receipt: null,
      }));
      jobs.set(JOB, idOf(body));
      return question;
    },

    /** Starts the process: only what is saved outlives the one before. */
    start: () => {
      const asking = new Map<string, Promise<string | Uint8Array>>();
      const at = async <T>(run: () => T | Promise<T>): Promise<T> => {
        place += 1;
        const { stop } = world;
        const here = stop?.at === place;
        if (here && stop.when === "before") throw new Stop();
        const answer = await run();
        if (here) throw new Stop();
        return answer;
      };
      let allowedCalls = 0;
      const own = createOwnRecord<KeyObject>(direction, {
        rows: {
          read: (rowKey) => at(() => {
            const text = saved.get(rowKey);
            return text === undefined ? null : JSON.parse(text);
          }),
          update: (rowKey, change) => at(() => {
            const text = saved.get(rowKey);
            const jobsBefore = new Map(jobs);
            try {
              const next = change(text === undefined ? null : JSON.parse(text));
              if (next !== undefined) {
                saved.set(rowKey, JSON.stringify(next));
                world.afterSave();
              }
            } catch (error) {
              for (const [job, kept] of jobsBefore) jobs.set(job, kept);
              throw error;
            }
            const now = saved.get(rowKey);
            return now === undefined ? null : JSON.parse(now);
          }),
          entries: () => [...saved].map(([rowKey, text]) => [rowKey, JSON.parse(text)] as const),
        },
        mark: {
          read: (jobId) => {
            const kept = jobs.get(jobId);
            if (kept === undefined) throw JOB_MISSING;
            return kept;
          },
          keep: (jobId, operationId) => {
            if (jobs.get(jobId) !== null) throw new Error("the job takes no record now");
            jobs.set(jobId, operationId);
          },
        },
        jobOpen: () => {
          if (!world.open) throw JOB_CLOSED;
        },
        allowed: () => {
          allowedCalls += 1;
          if (!world.allowed || allowedCalls >= world.refuseFrom) throw NOT_ALLOWED;
        },
        sign: ({ operationId, bytes, lastCheck }) => at(() => {
          world.portCalls += 1;
          const kept = keptAnswers.get(operationId);
          if (kept !== undefined) return kept;
          const running = asking.get(operationId);
          if (running !== undefined) return running;
          const asked = (async () => {
            world.beforeAsking();
            lastCheck();
            world.requests.push({ operationId, text: Buffer.from(bytes).toString("utf8") });
            const answer = await world.wallet(bytes);
            if (world.keepsAnswers) keptAnswers.set(operationId, answer);
            return answer;
          })().finally(() => asking.delete(operationId));
          asking.set(operationId, asked);
          return asked;
        }),
        write(request) {
          expect(chain.has(request.logicalAddress)).toBe(false);
          return this.recover(request);
        },
        recover: ({ logicalAddress, record, lastCheck }) => at(() => {
          const earlier = chain.get(logicalAddress);
          if (earlier !== undefined) return world.writer(receiptFor(earlier));
          lastCheck();
          chain.set(logicalAddress, record);
          world.writes.push(record);
          return world.writer(receiptFor(record));
        }),
        signatures: {
          resolvePublicKey: ({ signer }) => world.resolve(signer),
          verify: ({ signedBytes, signature, publicKey }) =>
            ed25519Verify(signedBytes, Buffer.from(signature.value, "base64url"), publicKey),
        },
        now: () => (clock += 1_000),
      });
      place = 0;
      return own;
    },
  };
  return world;
}

/** The canonical text of an evaluation: its members sorted by name at every level. */
function canonicalText(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1));
  return `{${entries.map(([name, member]) => `${JSON.stringify(name)}:${canonicalText(member)}`).join(",")}}`;
}

async function decidedRow(own: ReturnType<ReturnType<typeof makeWorld>["start"]>, question: OwnRecordQuestion) {
  const answer = await own.decide(question);
  if (!answer.ok) throw new Error(`unexpected refusal: ${answer.refusal}`);
  return answer.row;
}

describe.each(DIRECTIONS)("our own record, %s", (direction) => {
  it.each(["saved", "finish"] as const)("%s sees one snapshot during the first decision", async (method) => {
    const world = makeWorld(direction);
    const own = world.start();
    const reading = own[method](world.evaluator.claim, JOB);
    const decided = await decidedRow(own, world.question());
    expect(await reading).toBeNull();
    expect(await own.saved(world.evaluator.claim, JOB)).toEqual(decided);
    expect([world.requests.length, world.writes.length]).toEqual([0, 0]);
  });

  it("a pass is saved, signed once and written once", async () => {
    const world = makeWorld(direction);
    const own = world.start();
    const question = world.question();
    const decided = await decidedRow(own, question);
    expect(decided).toMatchObject({ signature: null, writing: false, receipt: null });
    expect(decided.operationId).toBe(idOf(decided.body));
    expect(world.jobs.get(JOB)).toBe(decided.operationId);
    expect(decided.body).toEqual({
      recordVersion: "1",
      jobId: JOB,
      evaluatedParty: world.subject.claim,
      bundleHash: identityBundleHash(question.presented.bundle),
      requirementHash: question.presented.for.requirement,
      freshness: [],
      supplementary: [],
      dealSpecific: [],
      overallDecision: "pass",
      generatedAt: 701_000,
    });

    const finished = await own.finish(world.evaluator.claim, JOB);
    expect(finished?.signature?.signer).toBe(world.evaluator.claim);
    expect(finished?.receipt?.contentHash).toBe(contentHash({ ...signedRecord(finished!)! }));
    expect(world.writes).toEqual([signedRecord(finished!)]);
    expect([world.portCalls, world.requests.length]).toEqual([1, 1]);

    expect(await own.finish(world.evaluator.claim, JOB)).toEqual(finished);
    expect([world.portCalls, world.requests.length, world.writes.length]).toEqual([1, 1, 1]);
    expect(await own.unsigned()).toEqual([]);
  });

  it("a stop after the wallet signed and before its answer is kept leaves one record and asks for the same bytes", async () => {
    const world = makeWorld(direction);
    const first = await decidedRow(world.start(), world.question());
    world.wallet = async (bytes) => {
      ed25519Sign(bytes, world.evaluator.key);
      throw new Stop();
    };
    await expect(world.start().finish(world.evaluator.claim, JOB)).rejects.toThrow(Stop);
    expect(world.row()).toEqual(first);

    world.wallet = async (bytes) => ed25519Sign(bytes, world.evaluator.key);
    const own = world.start();
    expect(await decidedRow(own, world.question())).toEqual(first);
    const finished = await own.finish(world.evaluator.claim, JOB);
    expect(finished?.body).toEqual(first.body);
    expect(await world.start().finish(world.evaluator.claim, JOB)).toEqual(finished);
    expect(world.requests).toHaveLength(2);
    expect(world.requests[1]).toEqual(world.requests[0]);
    expect([world.saved.size, world.writes.length]).toEqual([1, 1]);
  });

  it.each([
    ["raw bytes", (raw: Buffer) => raw, null],
    ["unpadded Base64URL", (raw: Buffer) => raw.toString("base64url"), null],
    ["hexadecimal with 0x", (raw: Buffer) => `0x${raw.toString("hex")}`, { code: "signature.signer_output_invalid" }],
    ["padded Base64", (raw: Buffer) => raw.toString("base64"), { code: "signature.signer_output_invalid" }],
    ["hexadecimal without 0x", (raw: Buffer) => raw.toString("hex"),
      { message: "the wallet's signature of the saved Vet record is not valid" }],
  ] as const)("the wallet signs the separator and the content hash, and answers %s", async (_form, form, refused) => {
    const world = makeWorld(direction);
    const own = world.start();
    const decided = await decidedRow(own, world.question());
    world.wallet = async (bytes) => form(Buffer.from(ed25519Sign(bytes, world.evaluator.key)));
    const finishing = own.finish(world.evaluator.claim, JOB);
    if (refused !== null) {
      await expect(finishing).rejects.toMatchObject(refused);
      expect(world.row()).toEqual(decided);
      expect(world.writes).toEqual([]);
      return;
    }
    const finished = await finishing;
    expect(world.requests).toEqual([{ operationId: decided.operationId, text: signedText(decided.body) }]);
    expect(world.requests[0]?.text).toHaveLength(82);
    expect(Object.keys(finished!.signature!).sort()).toEqual(["algorithm", "signer", "value"]);
    expect(finished?.signature).toMatchObject({ algorithm: "ed25519", signer: world.evaluator.claim });
    expect(finished?.signature?.value).toHaveLength(86);
  });

  const DAMAGE: readonly [string, (world: ReturnType<typeof makeWorld>, row: OwnRecordRow) => void][] = [
    ["a receipt without a signature", (world, row) => {
      world.saved.set(world.key, JSON.stringify({ ...row, signature: null, receipt: {} }));
    }],
    ["another evaluator", (world, row) => {
      world.saved.set(world.key, JSON.stringify({ ...row, evaluator: STRANGER.claim }));
    }],
    ["a missing evaluation", (world, row) => {
      world.saved.set(world.key, JSON.stringify({ ...row, evaluation: undefined }));
    }],
    ["a record and kept id for another job", (world, row) => {
      const body = { ...row.body, jobId: OTHER_JOB.job };
      world.saved.set(world.key, JSON.stringify({ ...row, body, operationId: idOf(body) }));
      world.jobs.set(JOB, idOf(body));
    }],
    ["the body alone changed", (world, row) => {
      world.saved.set(world.key, JSON.stringify({ ...row, body: { ...row.body, generatedAt: 1 } }));
    }],
    ["the body and the row's operation id changed together", (world, row) => {
      const body = { ...row.body, generatedAt: 1 };
      world.saved.set(world.key, JSON.stringify({ ...row, body, operationId: idOf(body) }));
    }],
    ["the body taken out", (world, row) => {
      world.saved.set(world.key, JSON.stringify({ ...row, body: undefined }));
    }],
    ["the whole row taken out", (world) => {
      world.saved.delete(world.key);
    }],
    ["the kept id taken out", (world) => {
      world.jobs.set(JOB, null);
    }],
  ];
  it.each(DAMAGE)("a saved record that is missing or was changed is never signed and never replaced: %s", async (_what, damage) => {
    for (const signed of [false, true]) {
      const world = makeWorld(direction);
      const own = world.start();
      await decidedRow(own, world.question());
      if (signed) {
        world.refuseFrom = 4;
        await expect(own.finish(world.evaluator.claim, JOB)).rejects.toThrow(NOT_ALLOWED);
        world.refuseFrom = Infinity;
      }
      const row = world.row()!;
      expect(row.signature !== null).toBe(signed);
      damage(world, row);
      const found = [world.saved.get(world.key), world.jobs.get(JOB)];
      const asked = world.requests.length;

      const restarted = world.start();
      await expect(restarted.decide(world.question())).rejects.toMatchObject(CHANGED);
      await expect(restarted.finish(world.evaluator.claim, JOB)).rejects.toMatchObject(CHANGED);
      await expect(restarted.saved(world.evaluator.claim, JOB)).rejects.toMatchObject(CHANGED);
      expect([world.saved.get(world.key), world.jobs.get(JOB)]).toEqual(found);
      expect([world.requests.length, world.writes.length]).toEqual([asked, 0]);
    }
  });

  it("a kept id that goes before the wallet is asked, or a row that changes meanwhile, stops the signature", async () => {
    const gone = makeWorld(direction);
    await decidedRow(gone.start(), gone.question());
    gone.beforeAsking = () => gone.jobs.set(JOB, null);
    await expect(gone.start().finish(gone.evaluator.claim, JOB)).rejects.toMatchObject(CHANGED);
    expect([gone.requests.length, gone.row()?.signature]).toEqual([0, null]);

    const swapped = makeWorld(direction);
    const row = await decidedRow(swapped.start(), swapped.question());
    const other = { ...row, body: { ...row.body, generatedAt: 1 } };
    swapped.wallet = async (bytes) => {
      swapped.saved.set(swapped.key, JSON.stringify(other));
      return ed25519Sign(bytes, swapped.evaluator.key);
    };
    await expect(swapped.start().finish(swapped.evaluator.claim, JOB)).rejects.toMatchObject(CHANGED);
    expect([swapped.requests.length, swapped.row(), swapped.writes.length]).toEqual([1, other, 0]);
  });

  it("the nonce is in nothing that is saved, signed or written", async () => {
    const world = makeWorld(direction);
    const own = world.start();
    const question = world.question();
    await decidedRow(own, question);
    await own.finish(world.evaluator.claim, JOB);
    const everything = JSON.stringify([[...world.saved], [...world.jobs], world.requests, world.writes]);
    expect(everything).toContain(identityBundleHash(question.presented.bundle));
    expect(everything).not.toContain(NONCES[direction]);
  });

  it("a restart between any two steps ends with the same record, one signature and one write", async () => {
    for (let at = 1; at <= 7; at += 1) {
      for (const when of ["before", "after"] as const) {
        const world = makeWorld(direction);
        world.keepsAnswers = true;
        const run = async () => {
          const own = world.start();
          await decidedRow(own, world.question());
          return own.finish(world.evaluator.claim, JOB);
        };
        world.stop = { at, when };
        await expect(run(), `${when} ${at}`).rejects.toThrow(Stop);
        const stopped = world.row();
        world.stop = null;
        const finished = await run();
        if (stopped !== null) expect(finished?.body).toEqual(stopped.body);
        if (stopped?.signature) expect(finished?.signature).toEqual(stopped.signature);
        expect(finished?.receipt).not.toBeNull();
        expect([world.requests.length, world.writes.length, world.saved.size], `${when} ${at}`).toEqual([1, 1, 1]);
        expect(world.writes).toEqual([signedRecord(finished!)]);
      }
    }
  });

  it("a failed check is signed once and written once, after its job was closed", async () => {
    const world = makeWorld(direction);
    const question = world.question({ requirement: LEI_ASKED });
    const own = world.start();
    const decided = await decidedRow(own, question);
    expect(decided.body.overallDecision).toBe("fail");
    world.open = false;
    const finished = await own.finish(world.evaluator.claim, JOB);
    expect(await own.finish(world.evaluator.claim, JOB)).toEqual(finished);
    expect(finished?.body).toEqual(decided.body);
    expect(finished?.receipt?.contentHash).toBe(contentHash({ ...signedRecord(finished!)! }));
    expect(world.writes).toEqual([signedRecord(finished!)]);
    expect(world.requests).toHaveLength(1);
    expect(await own.unsigned()).toEqual([]);
    expect(DECISIONS.map(isWritten)).toEqual([true, true, true, true]);
  });

  it("a failed write leaves a saved pass as it is", async () => {
    const world = makeWorld(direction);
    const own = world.start();
    const decided = await decidedRow(own, world.question());
    world.writer = () => null;
    const waiting = await own.finish(world.evaluator.claim, JOB);
    expect(waiting).toMatchObject({ body: decided.body, writing: true, receipt: null });
    expect(waiting?.signature).not.toBeNull();
    world.writer = () => {
      throw new Stop();
    };
    await expect(own.finish(world.evaluator.claim, JOB)).rejects.toThrow(Stop);
    expect(world.row()).toEqual(waiting);
    expect([world.requests.length, world.writes.length]).toEqual([1, 1]);
  });

  it.each(["indeterminate", "error"] as const)("a record that says %s is signed and written with that word", async (word) => {
    const world = makeWorld(direction);
    world.put(word);
    world.open = false;
    const finished = await world.start().finish(world.evaluator.claim, JOB);
    expect(finished?.receipt).not.toBeNull();
    expect(world.writes.map((record) => record.overallDecision)).toEqual([word]);
  });

  it("a saved failure is signed after a restart, also when the job has stopped", async () => {
    const world = makeWorld(direction);
    world.put("fail");
    const body = world.row()?.body;
    world.saved.set(`${world.key}/copies`, JSON.stringify([{ record: null }]));
    world.open = false;
    const own = world.start();
    const open = [{ evaluator: world.evaluator.claim, jobId: JOB }];
    expect(await own.unsigned()).toEqual(open);
    expect((await own.finish(world.evaluator.claim, JOB))?.body).toEqual(body);
    expect([world.requests.length, world.writes.length]).toEqual([1, 1]);
    expect(await own.unsigned()).toEqual([]);
  });

  it.each(OTHER_RESULTS)("a signed %s stays in unsigned until it is written", async (word) => {
    const world = makeWorld(direction);
    world.put(word);
    world.open = false;
    world.writer = () => null;
    await world.start().finish(world.evaluator.claim, JOB);
    const own = world.start();
    expect(await own.unsigned()).toEqual([{ evaluator: world.evaluator.claim, jobId: JOB }]);
    world.writer = (receipt) => receipt;
    expect((await own.finish(world.evaluator.claim, JOB))?.receipt).not.toBeNull();
    expect(await own.unsigned()).toEqual([]);
    expect([world.requests.length, world.writes.length]).toEqual([1, 1]);
  });

  it("a pass of a job that stopped meanwhile is neither signed nor written", async () => {
    const world = makeWorld(direction);
    const decided = await decidedRow(world.start(), world.question());
    expect(await world.start().unsigned()).toEqual([{ evaluator: world.evaluator.claim, jobId: JOB }]);
    world.open = false;
    const own = world.start();
    await expect(own.finish(world.evaluator.claim, JOB)).rejects.toThrow(JOB_CLOSED);
    expect([world.requests.length, world.writes.length, world.row()]).toEqual([0, 0, decided]);
    expect(await own.unsigned()).toEqual([]);
  });

  it("a late answer to a pass whose job was closed is never saved or used", async () => {
    const world = makeWorld(direction);
    const decided = await decidedRow(world.start(), world.question());
    world.wallet = async (bytes) => {
      world.open = false;
      return ed25519Sign(bytes, world.evaluator.key);
    };
    await expect(world.start().finish(world.evaluator.claim, JOB)).rejects.toThrow(JOB_CLOSED);
    await expect(world.start().finish(world.evaluator.claim, JOB)).rejects.toThrow(JOB_CLOSED);
    expect([world.requests.length, world.writes.length, world.row()]).toEqual([1, 0, decided]);
  });

  it("a signed pass of a job that stopped before the write is not written", async () => {
    const world = makeWorld(direction);
    const own = world.start();
    await decidedRow(own, world.question());
    world.stop = { at: 5, when: "before" };
    await expect(own.finish(world.evaluator.claim, JOB)).rejects.toThrow(Stop);
    world.stop = null;
    expect(world.row()?.signature).not.toBeNull();
    world.open = false;
    await expect(world.start().finish(world.evaluator.claim, JOB)).rejects.toThrow(JOB_CLOSED);
    expect([world.writes.length, world.row()?.writing]).toEqual([0, false]);
  });

  it.each([
    ["not sent yet", "before", 0],
    ["on the chain already", "after", 1],
  ] as const)("a pass whose write had begun is not sent again once its job has closed: %s", async (_where, when, writes) => {
    const world = makeWorld(direction);
    const own = world.start();
    await decidedRow(own, world.question());
    world.stop = { at: 6, when };
    await expect(own.finish(world.evaluator.claim, JOB)).rejects.toThrow(Stop);
    world.stop = null;
    expect(world.row()).toMatchObject({ writing: true, receipt: null });
    world.open = false;
    const finishing = world.start().finish(world.evaluator.claim, JOB);
    if (writes === 0) await expect(finishing).rejects.toThrow(JOB_CLOSED);
    else expect((await finishing)?.receipt).not.toBeNull();
    expect([world.requests.length, world.writes.length]).toEqual([1, writes]);
  });

  it("a job that is not ours saves nothing", async () => {
    const world = makeWorld(direction);
    world.open = false;
    await expect(world.start().decide(world.question())).rejects.toThrow(JOB_CLOSED);
    expect([world.saved.size, world.jobs.get(JOB)]).toEqual([0, null]);
    expect([world.requests.length, world.writes.length]).toEqual([0, 0]);
  });

  it("without permission nothing is decided, signed or written, and the same record follows once it is back", async () => {
    const world = makeWorld(direction);
    const refusedFrom = async (call: number, run: (own: ReturnType<typeof world.start>) => Promise<unknown>) => {
      world.refuseFrom = call;
      await expect(run(world.start())).rejects.toThrow(NOT_ALLOWED);
      world.refuseFrom = Infinity;
    };
    const finish = (own: ReturnType<typeof world.start>) => own.finish(world.evaluator.claim, JOB);

    await refusedFrom(1, (own) => own.decide(world.question()));
    expect([world.saved.size, world.jobs.get(JOB)]).toEqual([0, null]);
    const decided = await decidedRow(world.start(), world.question());

    await refusedFrom(1, finish);
    expect([world.requests.length, world.row()]).toEqual([0, decided]);
    await refusedFrom(2, finish);
    expect([world.requests.length, world.row()]).toEqual([1, decided]);
    await refusedFrom(3, finish);
    expect(world.row()?.signature).not.toBeNull();
    expect([world.writes.length, world.row()?.writing]).toEqual([0, false]);
    await refusedFrom(2, finish);
    expect([world.writes.length, world.row()?.writing]).toEqual([0, true]);

    const finished = await finish(world.start());
    expect(finished?.body).toEqual(decided.body);
    expect([world.saved.size, world.writes.length]).toEqual([1, 1]);
  });

  it("a failed check whose permission is gone before the signature asks no wallet, and is signed once it is back", async () => {
    const world = makeWorld(direction);
    world.put("fail");
    const decided = world.row();
    world.open = false;
    world.allowed = false;
    await expect(world.start().finish(world.evaluator.claim, JOB)).rejects.toThrow(NOT_ALLOWED);
    const own = world.start();
    await expect(own.finish(world.evaluator.claim, JOB)).rejects.toThrow(NOT_ALLOWED);
    expect([world.requests.length, world.row()]).toEqual([0, decided]);
    expect(await own.unsigned()).toHaveLength(1);
    world.allowed = true;
    expect((await own.finish(world.evaluator.claim, JOB))?.body).toEqual(decided?.body);
    expect([world.requests.length, world.writes.length]).toEqual([1, 1]);
    expect(await own.unsigned()).toEqual([]);
  });

  it("an answer to a failed check is kept although the permission ended while the question was open", async () => {
    const world = makeWorld(direction);
    world.put("fail");
    world.open = false;
    world.wallet = async (bytes) => {
      world.allowed = false;
      return ed25519Sign(bytes, world.evaluator.key);
    };
    await expect(world.start().finish(world.evaluator.claim, JOB)).rejects.toThrow(NOT_ALLOWED);
    expect(world.row()?.signature).not.toBeNull();
    expect(world.row()).toMatchObject({ writing: false, receipt: null });
    expect([world.requests.length, world.writes.length]).toEqual([1, 0]);
  });

  it("an answer to another check, of somebody else or between one and the same party saves nothing", async () => {
    const world = makeWorld(direction);
    const own = world.start();
    const same: PresentationSession = {
      ...world.session,
      parties: { buyer: world.evaluator.claim, seller: world.evaluator.claim },
    };
    const cases: readonly [Asked, string][] = [
      [{ presentedFor: (evaluation) => ({ ...evaluation, session: { ...world.session, job: OTHER_JOB.job } }) }, "other-evaluation"],
      [{ presentedBy: STRANGER.claim }, "wrong-presenter"],
      [{ session: same }, "same-party"],
    ];
    for (const [asked, refusal] of cases) {
      expect(await own.decide(world.question(asked))).toEqual({ ok: false, refusal });
    }
    expect([world.saved.size, world.jobs.get(JOB)]).toEqual([0, null]);
  });

  it("a claim that needs a result saves nothing while nobody can make the result", async () => {
    const world = makeWorld(direction);
    const question = world.question({ requirement: LEI_ASKED, claims: [world.subject.claim, LEI] });
    await expect(world.start().decide(question)).rejects.toThrow(
      "party Vet attempts must cover every verifiable requirement path in deterministic order",
    );
    expect([world.saved.size, world.jobs.get(JOB)]).toEqual([0, null]);
  });

  it.each([
    ["an empty requirement", NOTHING_ASKED],
    ["a claim that has to be present", DID_PRESENT],
    ["a checked claim that the other party does not have", LEI_ASKED],
    ["one of several checked claims", { requirementVersion: "1", required: [], oneOf: [LEI_ASKED.required] }],
    ["only the kind of the presenter's claim", { requirementVersion: "1", required: [], primaryClaimSelector: "did" }],
  ] satisfies [string, BundleRequirement][])(
    "without the session's recipe registry nothing is decided, saved or signed: %s",
    async (_what, requirement) => {
      const world = makeWorld(direction);
      const own = world.start();
      const question = world.question({ requirement });
      await expect(own.decide({ ...question, registry: undefined })).rejects.toThrow(
        "requires the authenticated session registry snapshot",
      );
      expect(await own.finish(world.evaluator.claim, JOB)).toBeNull();
      expect([world.saved.size, world.jobs.get(JOB), world.requests.length]).toEqual([0, null, 0]);
      const row = await decidedRow(own, question);
      expect(row.body.overallDecision).toBe(requirement === DID_PRESENT ? "pass" : "fail");
      expect([world.saved.size, world.jobs.get(JOB), world.requests.length]).toEqual([1, row.operationId, 0]);
    },
  );

  it("replays the saved expectations and session hash with the strict reader", async () => {
    const world = makeWorld(direction);
    const own = world.start();
    const question = world.question();
    const decided = await decidedRow(own, question);
    expect(decided).toMatchObject({
      registryHash: registry.snapshotHash, presence: { sessionRecipeRegistrySnapshotHash: registry.snapshotHash },
      freshness: [], dealSpecific: [],
    });
    const row = (await world.start().finish(world.evaluator.claim, JOB))!;
    const expected = {
      jobId: JOB, evaluatedParty: world.subject.claim, verifier: world.evaluator.claim,
      bundleHash: identityBundleHash(question.presented.bundle), requirement: question.requirements[direction],
      freshness: [...row.freshness!], dealSpecific: [...row.dealSpecific!],
      presence: { ...row.presence!, bundle: question.presented.bundle },
    };
    const read = (hash: string) => verifyCompositeVerificationRecord<KeyObject>(signedRecord(row), expected, {
      nowMs: () => 710_000, resolve: async () => null, resolveRecipe: async () => null,
      isRecipeSignerAuthorized: () => false, isVerifyResultSignerAuthorized: () => false,
      verifyAuthorityAttestation: () => "unresolved",
      resolvePublicKey: ({ signer }) => world.resolve(signer),
      verify: ({ signedBytes, signature, publicKey }) =>
        ed25519Verify(signedBytes, Buffer.from(signature.value, "base64url"), publicKey),
      isSessionRecipeRegistrySnapshotAuthenticated: (asked) => asked === hash,
      verifyIdentityPresentation: ({ bundleHash }) => bundleHash === expected.bundleHash,
      isPresentedClaimControlled: ({ claim }) => claim.ref === world.subject.claim,
    });
    expect(await read(registry.snapshotHash)).toMatchObject({ status: "valid", record: { overallDecision: "pass" } });
    expect(await read("0".repeat(64))).toMatchObject({ status: "invalid" });
    expect(world.requests[0]?.text).toBe(signedText(decided.body));
  });

  it("counts a requested account only when the claim is present", async () => {
    for (const present of [true, false]) {
      const world = makeWorld(direction);
      const requirement: BundleRequirement = {
        ...DID_PRESENT, required: [...DID_PRESENT.required, { scheme: "cci-web2", verificationRequired: false }],
      };
      const claims = present ? [world.subject.claim, "cci-web2:github:example"] : [world.subject.claim];
      const row = await decidedRow(world.start(), world.question({ requirement, claims }));
      expect(row.body.overallDecision).toBe(present ? "pass" : "fail");
      expect(row.registryHash).toBe(registry.snapshotHash);
    }
  });

  it("saves the credential binding once with the complete registry evidence", async () => {
    const world = makeWorld(direction);
    const question = world.question();
    const own = world.start();
    const bindings: unknown[] = [];
    const save = (binding: unknown) => { bindings.push(binding); };
    const made = await own.decide(question, save);
    if (!made.ok) throw new Error(made.refusal);
    const { row } = made;
    expect(Object.keys(row).sort()).toEqual([
      "body", "dealSpecific", "evaluation", "evaluator", "freshness", "operationId", "presence",
      "receipt", "registryHash", "signature", "writing",
    ]);
    expect(row.registryHash).toBe(registry.snapshotHash);
    expect(await world.start().decide(question, save)).toEqual(made);
    expect(bindings).toEqual([{ jobId: JOB, bundleHash: row.body.bundleHash, requirementHash: row.body.requirementHash }]);
  });

  it("keeps a saved decision bound to the selected registry", async () => {
    const world = makeWorld(direction);
    const question = world.question();
    const own = world.start();
    await expect(own.decide({ ...question, registry: { ...registry } })).rejects.toThrow(/authenticated/);
    expect([world.saved.size, world.jobs.get(JOB)]).toEqual([0, null]);
    const decided = await decidedRow(own, question);
    await expect(world.start().decide({ ...question, registry: await sessionRegistry(JOB) })).rejects.toMatchObject(CHANGED);
    expect(world.row()).toEqual(decided);
    expect(world.requests).toHaveLength(0);
  });

  it("reads a saved decision without registry fields byte for byte", async () => {
    const world = makeWorld(direction);
    const question = world.put("fail");
    const saved = world.row()!;
    const own = world.start();
    expect(await own.saved(world.evaluator.claim, JOB)).toEqual(saved);
    expect(await decidedRow(own, { ...question, registry: undefined })).toEqual(saved);
    const finished = await own.finish(world.evaluator.claim, JOB);
    expect(finished?.body).toEqual(saved.body);
    expect(world.requests).toEqual([{ operationId: saved.operationId, text: signedText(saved.body) }]);
  });

  it("holds a row with incomplete or inconsistent replay expectations before signing", async () => {
    const world = makeWorld(direction);
    const row = await decidedRow(world.start(), world.question());
    for (const change of [{ registryHash: undefined }, { registryHash: "0".repeat(64) }, { presence: null },
      { presence: { ...row.presence, extra: true } },
      { freshness: [1] }, { dealSpecific: undefined }]) {
      world.saved.set(world.key, JSON.stringify({ ...row, ...change }));
      await expect(world.start().finish(world.evaluator.claim, JOB)).rejects.toMatchObject(CHANGED);
      expect(world.requests).toHaveLength(0);
    }
  });

  it("two checks at once keep the first body, and another requirement later is refused", async () => {
    const world = makeWorld(direction);
    const own = world.start();
    const [first, second] = await Promise.all([
      decidedRow(own, world.question()),
      decidedRow(world.start(), world.question()),
    ]);
    expect(second).toEqual(first);
    const other = await own.decide(world.question({ requirement: LEI_ASKED }));
    expect(other).toEqual({ ok: false, refusal: "other-evaluation" });
    expect(world.row()).toEqual(first);

    const finished = await Promise.all([1, 2].map(() => own.finish(world.evaluator.claim, JOB)));
    expect(finished[1]).toEqual(finished[0]);
    expect([world.requests.length, world.writes.length]).toEqual([1, 1]);
  });

  it("a second answer of the wallet does not take the place of the saved signature", async () => {
    const world = makeWorld(direction);
    await decidedRow(world.start(), world.question());
    let answerLate = () => {};
    const late = new Promise<void>((resolve) => {
      answerLate = resolve;
    });
    world.wallet = async (bytes) => {
      if (world.requests.length === 1) await late;
      return ed25519Sign(bytes, world.evaluator.key);
    };
    const waiting = world.start().finish(world.evaluator.claim, JOB);
    await expect.poll(() => world.requests.length).toBe(1);
    const finished = await world.start().finish(world.evaluator.claim, JOB);
    world.open = false;
    answerLate();
    expect(await waiting).toEqual(finished);
    expect(world.requests[1]).toEqual(world.requests[0]);
    expect([world.requests.length, world.writes.length]).toEqual([2, 1]);
  });

  it.each(["throws", "finds no key"])("a key lookup that %s can be retried on the saved signature", async (failure) => {
    const world = makeWorld(direction);
    world.put("fail");
    const finish = () => world.start().finish(world.evaluator.claim, JOB);
    world.writer = () => null;
    const signed = await finish();
    const resolve = world.resolve;
    world.resolve = () => {
      world.resolve = resolve;
      if (failure === "throws") throw new Error("unavailable");
      return null;
    };
    world.writer = (receipt) => receipt;
    await expect(finish()).rejects.toMatchObject({ code: "vet.signature_unresolved", category: "transient" });
    expect(world.row()).toEqual(signed);
    expect(await finish()).toEqual({ ...signed, receipt: world.receiptFor(world.writes[0]!) });
    expect([world.requests.length, world.writes.length]).toEqual([1, 1]);
  });

  it("an unresolved wallet signature is checked again on the kept answer", async () => {
    const world = makeWorld(direction);
    world.put("pass");
    world.keepsAnswers = true;
    const resolve = world.resolve;
    world.resolve = () => null;
    const own = world.start();
    await expect(own.finish(world.evaluator.claim, JOB)).rejects.toMatchObject({
      code: "vet.signature_unresolved", category: "transient",
    });
    expect(world.row()?.signature).toBeNull();
    expect(world.writes).toEqual([]);
    world.resolve = resolve;
    expect((await own.finish(world.evaluator.claim, JOB))?.receipt?.state).toBe("finalized");
    expect([world.requests.length, world.writes.length]).toEqual([1, 1]);
  });

  it.each(["before", "after", "receipt"])("each write uses the checked signature at the save step %s", async (when) => {
    const world = makeWorld(direction);
    world.put("pass");
    const finish = () => world.start().finish(world.evaluator.claim, JOB);
    world.refuseFrom = 3;
    await expect(finish()).rejects.toThrow(NOT_ALLOWED);
    const row = world.row()!;
    expect(row.signature).not.toBeNull();
    world.refuseFrom = Infinity;
    const replace = () => {
      const signature = { ...row.signature, value: signedWith(STRANGER, signedText(row.body)) };
      world.saved.set(world.key, JSON.stringify({ ...world.row(), signature }));
    };
    if (when === "before") {
      const resolve = world.resolve;
      world.resolve = (signer) => { replace(); return resolve(signer); };
    }
    if (when === "after") world.afterSave = replace;
    if (when === "receipt") world.writer = (receipt) => { replace(); return receipt; };
    await expect(finish()).rejects.toMatchObject({ ...CHANGED, category: "permanent" });
    expect(world.row()).toMatchObject({ writing: when !== "before", receipt: null });
    expect([world.requests.length, world.writes.length]).toEqual([1, when === "receipt" ? 1 : 0]);
  });

  it("a signature that does not verify is not saved", async () => {
    const world = makeWorld(direction);
    const own = world.start();
    const decided = await decidedRow(own, world.question());
    world.wallet = async (bytes) => ed25519Sign(bytes, STRANGER.key);
    await expect(own.finish(world.evaluator.claim, JOB)).rejects.toThrow(
      "the wallet's signature of the saved Vet record is not valid",
    );
    expect([world.row(), world.writes.length]).toEqual([decided, 0]);
  });

  it.each([
    ["another writer", (receipt: AnchorReceipt) => ({ ...receipt, writer: STRANGER.claim })],
    ["other content", (receipt: AnchorReceipt) => ({ ...receipt, contentHash: "0".repeat(64) })],
    ["another address", (receipt: AnchorReceipt) => ({ ...receipt, logicalAddress: `${receipt.logicalAddress}0` })],
    ["nobody", () => null],
  ])("a receipt of %s is not saved", async (_whose, writer) => {
    const world = makeWorld(direction);
    const own = world.start();
    await decidedRow(own, world.question());
    world.writer = writer;
    expect(await own.finish(world.evaluator.claim, JOB)).toMatchObject({ writing: true, receipt: null });
    expect(world.row()).toMatchObject({ writing: true, receipt: null });
  });

  it.each([
    "submitted", "accepted", "included", "rejected", "dropped", "replaced", "expired", "reorged",
  ] as const)("a receipt whose state is %s is not saved, and the final one is", async (state) => {
    const world = makeWorld(direction);
    const own = world.start();
    await decidedRow(own, world.question());
    world.writer = (receipt) => ({ ...receipt, state });
    expect(await own.finish(world.evaluator.claim, JOB)).toMatchObject({ writing: true, receipt: null });
    expect(world.row()).toMatchObject({ writing: true, receipt: null });
    world.writer = (receipt) => receipt;
    expect((await own.finish(world.evaluator.claim, JOB))?.receipt?.state).toBe("finalized");
    expect(world.writes).toHaveLength(1);
  });

  it("a saved receipt is not replaced by a later one", async () => {
    const world = makeWorld(direction);
    const own = world.start();
    await decidedRow(own, world.question());
    const finished = await own.finish(world.evaluator.claim, JOB);
    world.writer = (receipt) => ({ ...receipt, observedAt: receipt.observedAt + 1 });
    expect(await own.finish(world.evaluator.claim, JOB)).toEqual(finished);
    expect(world.row()).toEqual(finished);
  });

  it.each([
    ["block", { blockRef: undefined }],
    ["native address", { nativeAddress: undefined }],
    ["substrate", { substrate: undefined }],
    ["transaction value missing", { transactionRef: { kind: "transaction-hash", value: "" } }],
    ["state", { state: "included" }],
    ["address", { logicalAddress: "other" }],
    ["content", { contentHash: "0".repeat(64) }],
    ["writer", { writer: STRANGER.claim }],
    ["version", { receiptVersion: "2" }],
    ["observation", { observationDisposition: "indeterminate" }],
    ["transaction", { transactionRef: null }],
    ["transaction kind", { transactionRef: { kind: "", value: "tx" } }],
    ["transaction value", { transactionRef: { kind: "transaction-hash", value: 7 } }],
  ] as const)("a receipt with the wrong %s is named and only a fitting receipt is saved", async (_what, fields) => {
    const world = makeWorld(direction);
    world.put("fail");
    const finish = () => world.start().finish(world.evaluator.claim, JOB);
    const finished = await finish();
    const damaged = { ...finished!.receipt!, ...fields };
    world.saved.set(world.key, JSON.stringify({ ...finished, receipt: damaged }));
    expect(await world.start().unsigned()).toEqual([{ damaged: world.key }]);
    world.writer = () => damaged as AnchorReceipt;
    expect((await finish())?.receipt).toBeNull();
    expect(world.row()?.receipt).toBeNull();
    world.writer = (receipt) => receipt;
    expect(await finish()).toEqual(finished);
    expect([world.requests.length, world.writes.length]).toEqual([1, 1]);
  });

  it("a receipt needs a begun write and a readable party address", async () => {
    const world = makeWorld(direction);
    world.put("fail");
    const finished = await world.start().finish(world.evaluator.claim, JOB);
    const body = { ...finished!.body, evaluatedParty: "" };
    for (const fields of [{ writing: false }, { body, operationId: idOf(body) }]) {
      world.saved.set(world.key, JSON.stringify({ ...finished, ...fields }));
      expect(await world.start().unsigned()).toEqual([{ damaged: world.key }]);
    }
  });

  it("a receipt for another record of the same party is named and replaced with the writer's proof", async () => {
    const world = makeWorld(direction);
    const question = world.put("fail");
    const finish = () => world.start().finish(world.evaluator.claim, JOB);
    const finished = await finish();
    const other = makeWorld(direction);
    other.put("error");
    const receipt = (await other.start().finish(other.evaluator.claim, JOB))!.receipt!;
    expect(receipt.writer).toBe(finished!.receipt!.writer);
    expect(receipt.contentHash).not.toBe(finished!.receipt!.contentHash);
    world.saved.set(world.key, JSON.stringify({ ...finished, receipt }));
    const pending = { ...finished, receipt: null };
    expect(await world.start().saved(world.evaluator.claim, JOB)).toEqual(pending);
    expect(await decidedRow(world.start(), question)).toEqual(pending);
    expect(world.row()?.receipt).toEqual(receipt);
    expect(await world.start().unsigned()).toEqual([{ damaged: world.key }]);
    expect(await finish()).toEqual(finished);
    expect(world.row()).toEqual(finished);
    expect([world.requests.length, world.writes.length]).toEqual([1, 1]);
  });

  const SIGNATURES: readonly [string, (world: ReturnType<typeof makeWorld>, row: OwnRecordRow) => unknown][] = [
    ["with another algorithm", (_world, row) => ({ ...row.signature, algorithm: "ecdsa-secp256k1" })],
    ["made with another key", (_world, row) => ({ ...row.signature, value: signedWith(STRANGER, signedText(row.body)) })],
    ["over another body", (world, row) => ({
      ...row.signature,
      value: signedWith(world.evaluator, signedText({ ...row.body, generatedAt: 1 })),
    })],
    ["of another signer", (_world, row) => ({
      ...row.signature,
      signer: STRANGER.claim,
      value: signedWith(STRANGER, signedText(row.body)),
    })],
    ["with an empty value", (_world, row) => ({ ...row.signature, value: "" })],
    ["with nothing in it", () => ({})],
    ["taken out", () => undefined],
  ];
  it.each(SIGNATURES)("a record is not handed to the writer with a saved signature %s", async (_what, signatureOf) => {
    for (const writing of [false, true]) {
      const world = makeWorld(direction);
      const own = world.start();
      await decidedRow(own, world.question());
      world.refuseFrom = 4;
      await expect(own.finish(world.evaluator.claim, JOB)).rejects.toThrow(NOT_ALLOWED);
      world.refuseFrom = Infinity;
      const row = world.row()!;
      expect(row.signature).not.toBeNull();
      world.saved.set(world.key, JSON.stringify({ ...row, writing, signature: signatureOf(world, row) }));
      const found = world.saved.get(world.key);

      await expect(world.start().finish(world.evaluator.claim, JOB)).rejects.toMatchObject(CHANGED);
      expect([world.saved.get(world.key), world.requests.length, world.chain.size]).toEqual([found, 1, 0]);
    }
  });

  it.each(["pass", "fail"] as const)("the list names an invalid signature on a %s by its key", async (decision) => {
    const world = makeWorld(direction);
    world.put(decision);
    world.writer = () => null;
    const row = (await world.start().finish(world.evaluator.claim, JOB))!;
    const signature = { ...row.signature, value: signedWith(STRANGER, signedText(row.body)) };
    world.saved.set(world.key, JSON.stringify({ ...row, signature }));
    expect(await world.start().unsigned()).toEqual([{ damaged: world.key }]);
    expect([world.requests.length, world.writes.length]).toEqual([1, 1]);
  });

  it("a pending failure waits for signature lookup without being marked damaged", async () => {
    const world = makeWorld(direction);
    world.put("fail");
    world.writer = () => null;
    await world.start().finish(world.evaluator.claim, JOB);
    world.resolve = () => null;
    const own = world.start();
    expect(await own.unsigned()).toEqual([{ evaluator: world.evaluator.claim, jobId: JOB }]);
    await expect(own.finish(world.evaluator.claim, JOB)).rejects.toMatchObject({ code: "vet.signature_unresolved" });
    expect([world.requests.length, world.writes.length]).toEqual([1, 1]);
  });

  it("the list names a truncated record key alongside the open job and skips copy keys", async () => {
    const world = makeWorld(direction);
    world.put("fail");
    const key = world.key.slice(0, -1);
    world.saved.set(key, world.saved.get(world.key)!);
    world.saved.set(`${world.key}/copies`, "[]");
    expect(await world.start().unsigned()).toEqual([{ evaluator: world.evaluator.claim, jobId: JOB }, { damaged: key }]);
  });

  const DAMAGED: readonly [string, (row: OwnRecordRow) => unknown][] = [
    ["with a cut evaluation", (row) => ({ ...row, evaluation: row.evaluation.slice(1) })],
    ["with an unreadable evaluation", (row) => ({ ...row, evaluation: [row.evaluation] })],
    ["without its writing flag", (row) => ({ ...row, writing: undefined })],
    ["writing without its signature", (row) => ({ ...row, writing: true })],
    ["with nothing in it", () => null],
    ["without its body", (row) => ({ ...row, body: undefined })],
    ["without its evaluator", (row) => ({ ...row, evaluator: undefined })],
    ["of another evaluator", (row) => ({ ...row, evaluator: STRANGER.claim })],
    ["with another decision", (row) => ({ ...row, body: { ...row.body, overallDecision: "pass" } })],
    ["without the place of its signature", (row) => ({ ...row, signature: undefined })],
    ["without the place of its receipt", (row) => ({ ...row, receipt: undefined })],
  ];
  it.each(DAMAGED)("a damaged row is named by its key and hides no other open record: %s", async (_what, damage) => {
    const world = makeWorld(direction);
    world.put("fail");
    world.open = false;
    const row = world.row()!;
    const body = { ...row.body, jobId: OTHER_JOB.job };
    const second: OwnRecordRow = { ...row, body, operationId: idOf(body) };
    const key = vetKey(world.evaluator.claim, OTHER_JOB.job);
    const open = { evaluator: world.evaluator.claim, jobId: JOB };
    // The second row stands before the other one.
    world.saved.clear();
    world.saved.set(key, JSON.stringify(second));
    world.saved.set(world.key, JSON.stringify(row));
    const own = world.start();
    expect(await own.unsigned()).toEqual([{ ...open, jobId: OTHER_JOB.job }, open]);
    world.saved.set(key, JSON.stringify(damage(second)));
    expect(await own.unsigned()).toEqual([open, { damaged: key }]);
  });

  it("a closed job is named before a missing permission", async () => {
    const world = makeWorld(direction);
    world.open = false;
    world.allowed = false;
    await expect(world.start().decide(world.question())).rejects.toThrow(JOB_CLOSED);
    expect([world.saved.size, world.jobs.get(JOB)]).toEqual([0, null]);
  });

  it("the record names the party as the session writes it, not as the bundle does", async () => {
    const world = makeWorld(direction);
    const presentedBy = `${world.subject.claim}?jurisdiction=GB`;
    const decided = await decidedRow(world.start(), world.question({ presentedBy }));
    expect(decided.body.evaluatedParty).toBe(world.subject.claim);
  });

  it("neither a row nor a kept id means that nothing was decided, and a job without its own row is an error", async () => {
    const world = makeWorld(direction);
    const own = world.start();
    expect(await own.finish(world.evaluator.claim, JOB)).toBeNull();
    expect(await own.saved(world.evaluator.claim, JOB)).toBeNull();
    world.jobs.delete(JOB);
    await expect(own.finish(world.evaluator.claim, JOB)).rejects.toThrow(JOB_MISSING);
    await expect(own.decide(world.question())).rejects.toThrow(JOB_MISSING);
    expect(world.saved.size).toBe(0);
  });
});

it("a missing or changed record has its own error code, and a retry does not help", async () => {
  const world = makeWorld("buyerAboutSeller");
  world.jobs.set(JOB, `vet-signature-${"0".repeat(64)}`);
  const refused = await world.start().finish(BUYER.claim, JOB).catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(DacsError);
  expect(refused).toMatchObject({ ...CHANGED, category: "permanent" });
});
