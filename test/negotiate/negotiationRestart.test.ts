import "../wire/private/revision.js";
// A side of a negotiation is a real process here. It is killed after each of its steps and started again.
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterAll, beforeAll, expect, test } from "vitest";

import {
  createDurableRfqLifecycleClient, createFsDurableRfqLifecycleStore, negotiationChannelId, sweepOverdueRfqTalks,
  type NegotiationSignature,
} from "../../src/negotiate/index.js";
import {
  buildNegotiationChild, linesOf, runNegotiationChild,
  type ChildAnswer, type ChildMove, type ChildWork,
} from "../support/negotiationChild.js";
import { agreedTalk, answer, packetOf, proposalOf, start, talk } from "../support/negotiationConnection.js";
import {
  BUYER_NONCE, JOB_ID, NOTHING_HAPPENED, NOW, SELLER_NONCE,
  buyer, listing, openInput, proposal, seller,
  type MessageFields, type Party,
} from "../support/negotiationTalk.js";

const PROCESS_TIMEOUT_MS = 120_000;
const CHILDREN_AT_A_TIME = 4;
const MINUTE = 60_000;
// The delivery has an hour, so that a late yes of the seller is still in time for it.
const input = openInput({ ...listing(), terms: { deadlineSecAfterCommit: 3_600 } });
const channelId = negotiationChannelId({
  jobId: JOB_ID, listingRef: input.verifiedListing.pin,
  buyer: buyer.claim, seller: seller.claim, buyerNonce: BUYER_NONCE, sellerNonce: SELLER_NONCE,
});

let root: string;
let built: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "dacs-negotiation-"));
  built = await folder("built");
  buildNegotiationChild(built);
  await writeFile(join(built, "src/wire/revision.js"), "export const phaseOneWire = true;");
}, PROCESS_TIMEOUT_MS);
afterAll(() => rm(root, { recursive: true, force: true }));

/** A message of the other side as its packet. */
const received = (author: Party, type: string, sequence: number, fields: MessageFields): ChildMove =>
  ({ receive: packetOf(channelId, author, type, sequence, fields) });

const BUYER_SEED = Array<number>(32).fill(1);
const SELLER_SEED = Array<number>(32).fill(2);
const sides: Record<"buyer" | "seller", Pick<ChildWork, "role" | "seed" | "claim" | "moves">> = {
  buyer: {
    role: "buyer", seed: BUYER_SEED, claim: buyer.claim,
    moves: [
      { send: "offer", number: 1, amount: "8" },
      received(seller, "counter", 2, { amount: "9", repliesTo: 1 }),
      { send: "accept", number: 3 },
      { approve: NOW + MINUTE },
      { signedByOther: NOW + MINUTE, seed: SELLER_SEED, claim: seller.claim },
    ],
  },
  seller: {
    role: "seller", seed: SELLER_SEED, claim: seller.claim,
    moves: [
      received(buyer, "offer", 1, { amount: "8" }),
      { send: "counter", number: 2, amount: "9" },
      received(buyer, "accept", 3, { acceptedSequence: 2, repliesTo: 2 }),
      { signedByOther: NOW + MINUTE, seed: BUYER_SEED, claim: buyer.claim },
      { signedByOther: NOW + MINUTE + 1, seed: BUYER_SEED, claim: buyer.claim },
    ],
  },
};

async function folder(name: string): Promise<string> {
  const path = join(root, name);
  await mkdir(path, { mode: 0o700 });
  return path;
}

const buyerSteps = [
  "save", "sign", "save", "submitted", "send", "proofs", "save", "save", "save", "sign", "save", "submitted", "send", "proofs", "save",
  "save", "sign", "save", "send", "save", "save",
];

/** The signing of the Agreement is saved first. Killed before the signature is saved too, a side never signs again. */
function signatureLost(steps: readonly string[], at: number): boolean {
  const sign = steps.lastIndexOf("sign");
  return at === sign - 1 || at === sign;
}
/** How often the signer saw the Agreement in all processes of a run: never if the kill came before it, else once. */
const agreementSignatures = (signed: readonly string[]) => signed.filter((line) => line.startsWith("agreement ")).length;
const signedOnce = (steps: readonly string[], at: number) => at === steps.lastIndexOf("sign") - 1 ? 0 : 1;

test.each([
  ["buyer", buyerSteps, ["1", "3", "agreement"]],
  ["seller", [
    "save", "save", "sign", "save", "submitted", "send", "proofs", "save", "save",
    "save proposal", "save proposal", "sign", "save",
  ], ["2", "agreement"]],
] as const)("the %s resumes after interruption without repeating a saved signature or a confirmed send", async (role, steps, own) => {
  const whole = await runNegotiationChild(built, { ...sides[role], dir: await folder(role), input, now: NOW });
  const agreed = {
    status: "accepted", agreed: "9", turnCount: 2, numbers: [1, 2, 3], numberGiven: Number(own.at(-2)), drafts: 0,
  };
  const end = {
    ...agreed,
    signatures: 2,
    ...(role === "seller" && {
      refusal: {
        code: "negotiation.talk_accepted",
        sentence: "A price was already agreed. The new message was ignored.",
        reason: "negotiation refused: negotiation.talk_accepted",
      },
    }),
  };
  expect(whole.answer).toMatchObject(end);

  const taken = whole.answer!.steps;
  const proposalSaved = taken.indexOf("save proposal");
  /** The proposal is saved with its arrival, so the seller may then decide more than ten minutes later. */
  const waits = (at: number) => proposalSaved >= 0 && at >= proposalSaved;
  const results: { answer?: ChildAnswer; signed: string[]; sent: string[] }[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: CHILDREN_AT_A_TIME }, async () => {
    while (next < taken.length) {
      const at = next;
      next += 1;
      const dir = await folder(`${role}-${at}`);
      const work = { ...sides[role], dir, input };
      expect(await runNegotiationChild(built, { ...work, now: NOW, stopAfter: at + 1 })).toEqual({ signal: "SIGKILL" });
      // The second process starts at least a minute later, so a message that is built anew is another message.
      const { answer } = await runNegotiationChild(built, { ...work, now: NOW + (waits(at) ? 14 : 1) * MINUTE });
      results[at] = { answer, signed: await linesOf(dir, "signed"), sent: await linesOf(dir, "sent") };
    }
  }));
  for (const [at, { answer, signed, sent }] of results.entries()) {
    const kill = `killed after step ${at + 1}, ${taken[at]}`;
    const lost = signatureLost(taken, at);
    const once = signedOnce(taken, at);
    expect(answer, kill).toMatchObject(lost ? { ...agreed, signatures: 0 } : end);
    if (role === "seller") expect(answer?.arrivedAt, kill).toBe(waits(at) ? NOW : NOW + MINUTE);
    expect([...new Set(signed)].map((line) => line.split(" ")[0]), kill).toEqual(once ? own : own.slice(0, -1));
    expect(agreementSignatures(signed), kill).toBe(once);
    // Only a kill between the signature of a message and its saving shows the same text to the signer again.
    expect(signed, kill).toHaveLength(own.length - 1 + once + (taken[at] === "sign" && !lost ? 1 : 0));
    // Seller holds agreement-contribution in outbox until host closure and binding. A lost signature sends nothing.
    expect(sent, kill).toHaveLength(role === "seller" || lost ? own.length - 1 : own.length);
  }
  expect(whole.answer?.steps).toEqual(["save opening", ...steps]);
}, PROCESS_TIMEOUT_MS);
test.each([
  [1, "indeterminate", 2],
  [3, "rejected", 3],
] as const)("a buyer resumes an aggregate proposal after step %i", async (stopAfter, proposalStatus, signed) => {
  const dir = await folder("aggregate-" + stopAfter);
  const work = { ...sides.buyer, dir, input, now: NOW, aggregateBytes: 13_000 };
  const prepared = await runNegotiationChild(built, { ...work, moves: work.moves.slice(0, 3) });
  expect(prepared.answer?.status).toBe("accepted");
  const approval = { ...work, moves: [{ approve: NOW }] };
  expect(await runNegotiationChild(built, { ...approval, stopAfter })).toEqual({ signal: "SIGKILL" });
  const { answer } = await runNegotiationChild(built, approval);
  expect(answer).toMatchObject({ status: "accepted", steps: [], proposalStatus, signatures: 0 });
  expect(answer?.failureReason).toBe(stopAfter === 1
    ? undefined : "negotiation message refused: negotiation.message_too_large");
  expect(await linesOf(dir, "signed")).toHaveLength(signed);
  expect(await linesOf(dir, "sent")).toHaveLength(2);
}, PROCESS_TIMEOUT_MS);


/**
 * Runs `work` once whole and once per step from `first` on, where it is killed
 * after that step and started again with the changes in `again`.
 */
async function killedAfterEach(
  name: string, work: Omit<ChildWork, "dir">, again: Partial<ChildWork> = {}, first = "save opening",
) {
  const whole = (await runNegotiationChild(built, { ...work, dir: await folder(name) })).answer!;
  const runs: { at: number; kill: string; answer?: ChildAnswer; signed: string[]; sent: string[] }[] = [];
  let next = whole.steps.indexOf(first);
  await Promise.all(Array.from({ length: CHILDREN_AT_A_TIME }, async () => {
    while (next < whole.steps.length) {
      const at = next;
      next += 1;
      const dir = await folder(`${name}-${at}`);
      expect(await runNegotiationChild(built, { ...work, dir, stopAfter: at + 1 })).toEqual({ signal: "SIGKILL" });
      const { answer } = await runNegotiationChild(built, { ...work, ...again, dir });
      const kill = `killed after step ${at + 1}, ${whole.steps[at]}`;
      runs.push({ at, kill, answer, signed: await linesOf(dir, "signed"), sent: await linesOf(dir, "sent") });
    }
  }));
  return { whole, runs };
}

test("a seller that saved the accept after the buyer's time signs once, whatever step it is killed after", async () => {
  const moves = [...sides.seller.moves.slice(0, 3), { signedByOther: NOW - 5_000, seed: BUYER_SEED, claim: buyer.claim }];
  const { whole, runs } = await killedAfterEach("earlier", { ...sides.seller, moves, input, now: NOW });
  const end = { status: "accepted", agreed: "9", signatures: 2, arrivedAt: NOW };
  expect(whole).toMatchObject(end);
  expect(runs).toHaveLength(whole.steps.length);
  for (const { at, kill, answer, signed, sent } of runs) {
    const once = signedOnce(whole.steps, at);
    expect(answer, kill).toMatchObject(signatureLost(whole.steps, at) ? { ...end, signatures: 0 } : end);
    expect([...new Set(signed)].map((line) => line.split(" ")[0]), kill).toEqual(once ? ["2", "agreement"] : ["2"]);
    expect(agreementSignatures(signed), kill).toBe(once);
    expect(sent, kill).toHaveLength(1);
    expect(JSON.parse(sent[0]!).kind, kill).toBe("turn");
  }
}, PROCESS_TIMEOUT_MS);

test("a seller whose signer fails signs after a restart only if it was killed before the signing was saved", async () => {
  const work = { ...sides.seller, moves: sides.seller.moves.slice(0, 4), input, now: NOW, locked: true };
  const { whole, runs } = await killedAfterEach("locked", work, { locked: false }, "save proposal");
  expect(whole).toMatchObject({ status: "accepted", signatures: 0, arrivedAt: NOW });
  // The proposal, and then the signing, before the signer fails.
  expect(whole.steps.slice(-3)).toEqual(["save", "save proposal", "save proposal"]);
  expect(runs).toHaveLength(2);
  for (const { at, kill, answer, signed, sent } of runs) {
    const signs = at === whole.steps.length - 2;
    expect(answer, kill).toMatchObject({ status: "accepted", signatures: signs ? 2 : 0, arrivedAt: NOW });
    expect(signed.map((line) => line.split(" ")[0]), kill).toEqual(signs ? ["2", "agreement"] : ["2"]);
    expect(sent, kill).toHaveLength(1);
    expect(JSON.parse(sent[0]!).kind, kill).toBe("turn");
  }
}, PROCESS_TIMEOUT_MS);

test("a seller without a receipt for its accept signs the proposal that names it, whatever step it is killed after", async () => {
  const { buyer: ours, seller: theirs, network } = await talk({ offered: input.verifiedListing.listing });
  await ours.client.sendOffer(JOB_ID, proposal("9"));
  const offer = network.take(seller.claim);
  await theirs.client.receive(offer);
  await theirs.client.sendAccept(JOB_ID);
  await ours.deliver();
  expect(await start(ours)).toBe("ready");
  const moves: ChildMove[] = [{ receive: offer }, { send: "accept", number: 2 }, { receive: network.take(seller.claim) }];
  const { whole, runs } = await killedAfterEach("unconfirmed", { ...sides.seller, moves, input, now: NOW, silent: true });
  const end = { status: "accepted", agreed: "9", numbers: [1, 2], signatures: 2, arrivedAt: NOW };
  expect(whole).toMatchObject(end);
  expect(runs).toHaveLength(whole.steps.length);
  for (const { at, kill, answer, signed, sent } of runs) {
    const once = signedOnce(whole.steps, at);
    expect(answer, kill).toMatchObject(signatureLost(whole.steps, at) ? { ...end, signatures: 0 } : end);
    expect([...new Set(signed)].map((line) => line.split(" ")[0]), kill).toEqual(once ? ["2", "agreement"] : ["2"]);
    expect(agreementSignatures(signed), kill).toBe(once);
    expect(sent, kill).toHaveLength(1);
    expect(JSON.parse(sent[0]!).kind, kill).toBe("turn");
  }
}, PROCESS_TIMEOUT_MS);

test("a seller's refused stop ends its talk, whatever step it is killed after", async () => {
  const proposed = { receive: await proposalOf((await agreedTalk({ offered: input.verifiedListing.listing })).seller) };
  const ends: ChildMove[] = [{ send: "abort", number: 103 }, proposed];
  const work = {
    ...sides.seller, moves: [...sides.seller.moves.slice(0, 3), proposed, ...ends], input, now: NOW,
    decline: true, stopRefused: true,
  };
  // After the restart the seller's rules would say yes.
  const { whole, runs } = await killedAfterEach("stopped", work, { decline: false, moves: ends }, "save proposal");
  const end = { status: "aborted", numbers: [1, 2, 3, 103], signatures: 0, terminalReason: "Seller ended the negotiation." };
  expect(whole).toMatchObject(end);
  expect(whole.steps.slice(-7)).toEqual(["save proposal", "save proposal", "sign", "save proposal", "submitted", "send", "save proposal"]);
  expect(runs).toHaveLength(7);
  for (const { kill, answer, signed, sent } of runs) {
    expect(answer, kill).toMatchObject(end);
    expect([...new Set(signed)].map((line) => line.split(" ")[0]), kill).toEqual(["2", "103"]);
    expect(sent, kill).toHaveLength(2);
  }
}, PROCESS_TIMEOUT_MS);

test("a refused packet ends no Agreement with both signatures, whatever step the seller is killed after", async () => {
  const work = { ...sides.seller, moves: sides.seller.moves.slice(0, 4), input, now: NOW, agreementAnswer: "rejected" as const };
  const { whole, runs } = await killedAfterEach("refused", work, {}, "save proposal");
  for (const { at, kill, answer, signed, sent } of [{ at: -1, kill: "whole", answer: whole, signed: [], sent: [] }, ...runs]) {
    expect(answer, kill).toMatchObject({ status: "accepted", signatures: signatureLost(whole.steps, at) ? 0 : 2 });
    expect(answer, kill).not.toHaveProperty("failureReason");
    if (kill === "whole") continue;
    const once = signedOnce(whole.steps, at);
    expect([...new Set(signed)].map((line) => line.split(" ")[0]), kill).toEqual(once ? ["2", "agreement"] : ["2"]);
    expect(agreementSignatures(signed), kill).toBe(once);
    expect(sent, kill).toHaveLength(1);
    expect(JSON.parse(sent[0]!).kind, kill).toBe("turn");
  }
  expect(whole.steps.slice(-4)).toEqual(["save proposal", "save proposal", "sign", "save"]);
  expect(runs).toHaveLength(4);
}, PROCESS_TIMEOUT_MS);

test("a buyer killed after saving the seller's signature asks for no receipt of its proposal", async () => {
  const work = { ...sides.buyer, input, now: NOW, agreementAnswer: "indeterminate" as const };
  const whole = await runNegotiationChild(built, { ...work, dir: await folder("receipt") });
  const dir = await folder("receipt-killed");
  const stopAfter = whole.answer!.steps.length;
  expect(await runNegotiationChild(built, { ...work, dir, stopAfter })).toEqual({ signal: "SIGKILL" });
  const { answer } = await runNegotiationChild(built, { ...work, dir, moves: [], agreementAnswer: "rejected" });
  expect(answer).toMatchObject({ steps: [], status: "accepted", signatures: 2 });
  expect(answer).not.toHaveProperty("failureReason");
  expect(await linesOf(dir, "signed")).toHaveLength(3);
  expect(await linesOf(dir, "sent")).toHaveLength(3);
}, PROCESS_TIMEOUT_MS);

test("a draft that was saved before a kill is signed only while the host's rules allow it", async () => {
  const dir = await folder("draft");
  const work = { ...sides.buyer, moves: sides.buyer.moves.slice(0, 1), dir, input, now: NOW };
  // The opening is saved first, and then the draft of the offer of 8.
  expect(await runNegotiationChild(built, { ...work, stopAfter: 2 })).toEqual({ signal: "SIGKILL" });
  for (const most of [7.5, 7]) {
    expect((await runNegotiationChild(built, { ...work, moves: [], most })).answer)
      .toMatchObject({ steps: [], status: "open", drafts: 1, numberGiven: 1, turnCount: 0 });
  }
  expect((await runNegotiationChild(built, { ...work, moves: [], most: 8 })).answer)
    .toMatchObject({ status: "open", drafts: 0, numberGiven: 1, numbers: [1] });
  expect(await linesOf(dir, "signed")).toHaveLength(1);
  expect(await linesOf(dir, "sent")).toHaveLength(1);
}, PROCESS_TIMEOUT_MS);

test.each(["before", "after"])("a buyer interrupted %s saving its signature reaches the time limit", async (when) => {
  const dir = await folder(when);
  const work = { ...sides.buyer, dir, input, now: NOW };
  const signed = buyerSteps.lastIndexOf("sign") + 2; // The opening is saved first.
  const stopAfter = when === "before" ? signed : signed + 1;
  expect(await runNegotiationChild(built, { ...work, stopAfter })).toEqual({ signal: "SIGKILL" });
  const expired = { ...work, moves: [], now: NOW + 16 * MINUTE };
  expect(await runNegotiationChild(built, { ...expired, stopAfter: 1 })).toEqual({ signal: "SIGKILL" });
  const reason = `No answer in time. ${NOTHING_HAPPENED}`;
  expect((await runNegotiationChild(built, expired)).answer).toMatchObject({
    steps: [], signatures: 0,
    ...(when === "before"
      ? { status: "timed-out", terminalReason: reason, failureReason: reason }
      : { status: "accepted", failureReason: "No answer in time." }),
  });
  expect(await linesOf(dir, "signed")).toHaveLength(3);
  expect(await linesOf(dir, "sent")).toHaveLength(2);
}, PROCESS_TIMEOUT_MS);

test.each(["Buyer", "Seller", "Timeout"])("a seller keeps the signed proposal when the talk ends (%s)", async (by) => {
  const dir = await folder(by);
  const work = { ...sides.seller, dir, input, now: NOW, decline: true, moves: sides.seller.moves.slice(0, -1) };
  const waiting = (await runNegotiationChild(built, work)).answer;
  expect(waiting).toMatchObject({ status: "accepted", arrivedAt: NOW, signatures: 0 });
  const stop: ChildMove[] = by === "Seller" ? [{ send: "abort", number: 103 }]
    : by === "Buyer" ? [received(buyer, "abort", 103, {})] : [];
  const end = { ...work, moves: stop, now: by === "Timeout" ? NOW + 16 * MINUTE : NOW };
  // A local abort saves a draft, the signed packet and its receipt.
  for (const stopAfter of by === "Seller" ? [1, 2, 2, 2] : [1]) {
    expect(await runNegotiationChild(built, { ...end, stopAfter })).toEqual({ signal: "SIGKILL" });
  }
  const ended = (await runNegotiationChild(built, { ...end, moves: [] })).answer;
  expect(ended).toMatchObject({
    steps: [], arrivedAt: NOW, signatures: 0,
    ...(by === "Timeout"
      ? { status: "timed-out", terminalReason: "No answer in time.", failureReason: "No answer in time." }
      : { status: "aborted", terminalReason: `${by} ended the negotiation.` }),
  });
  expect(await linesOf(dir, "signed")).toHaveLength(by === "Seller" ? 2 : 1);
  expect(await linesOf(dir, "sent")).toHaveLength(by === "Seller" ? 2 : 1);
}, PROCESS_TIMEOUT_MS);

test("a counter outside the range confirms only the offer it names across restart", async () => {
  const dir = await folder("counter-receipt");
  const work: ChildWork = {
    ...sides.buyer, dir, input, now: NOW, receipt: "indeterminate",
    moves: [sides.buyer.moves[0]!, received(seller, "counter", 2, { amount: "50", repliesTo: 1 })],
  };
  // The joint save confirms the offer and counts the invalid reply before the stop.
  expect(await runNegotiationChild(built, { ...work, stopAfter: 8 })).toEqual({ signal: "SIGKILL" });
  expect(await linesOf(dir, "signed")).toHaveLength(1);
  expect(await linesOf(dir, "sent")).toHaveLength(1);
  const resumed = { ...work, moves: [] };
  const { answer } = await runNegotiationChild(built, resumed);
  expect(answer).toMatchObject({
    status: "aborted", turnCount: 2, numbers: [1], delivery: { state: "acknowledged" }, numberGiven: 102,
  });
  const signed = await linesOf(dir, "signed");
  expect(signed.map(line => line.split(" ")[0])).toEqual(["1", "102"]);
  expect(await linesOf(dir, "sent")).toHaveLength(2);
  const settled = await runNegotiationChild(built, resumed);
  expect(settled.answer).toMatchObject({ status: "aborted", numbers: [1, 102], delivery: { state: "acknowledged" } });
  expect(await linesOf(dir, "signed")).toEqual(signed);
  expect(await linesOf(dir, "sent")).toHaveLength(2);
}, PROCESS_TIMEOUT_MS);

test("only verified delivery survives a restart beyond the first submission cutoff", async () => {
  const opening = openInput(listing({ timeoutSec: 300 }));
  const buyerWork = { ...sides.buyer, moves: sides.buyer.moves.slice(0, 1), input: opening };
  const once = await runNegotiationChild(built, { ...buyerWork, dir: await folder("once"), now: NOW });
  const steps = once.answer!.steps;
  expect(steps).toEqual(["save opening", "save", "sign", "save", "submitted", "send", "proofs", "save"]);
  for (const cut of [4, 5, 6, 7, 8]) {
    const dir = await folder(`offer-${cut}`);
    const work = { ...buyerWork, dir };
    expect(await runNegotiationChild(built, { ...work, now: NOW, stopAfter: cut })).toEqual({ signal: "SIGKILL" });
    const retry = { ...work, moves: [], now: NOW + 300_001 };
    if (cut === 6) {
      expect(await runNegotiationChild(built, { ...retry, stopAfter: 1 })).toEqual({ signal: "SIGKILL" });
    }
    const { answer: after } = await runNegotiationChild(built, retry);
    expect(after).toMatchObject({
      turnCount: cut >= 7 ? 1 : 0, numbers: cut >= 7 ? [1] : [], numberGiven: 1,
      status: cut >= 7 ? "open" : "timed-out",
    });
    for (const [name, step] of [["sent", 6], ["submitted", 5]] as const) {
      if (cut >= step) expect(await linesOf(dir, name)).toHaveLength(1);
      else await expect(linesOf(dir, name)).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(await linesOf(dir, "signed")).toHaveLength(1);
    expect((await runNegotiationChild(built, retry)).answer?.steps).toEqual([]);
  }

  const dir = await folder("delayed");
  const work = { ...buyerWork, dir };
  await runNegotiationChild(built, { ...work, now: NOW, stopAfter: 4 });
  await runNegotiationChild(built, { ...work, moves: [], now: NOW + 200_000, stopAfter: 2 });
  const buyerAt = async (ms: number) =>
    (await runNegotiationChild(built, { ...work, moves: [], now: NOW + ms })).answer;
  const peer = { ...sides.seller, dir: await folder("silent"), moves: [], input: opening };
  await runNegotiationChild(built, { ...peer, now: NOW });
  const sellerEnd = await runNegotiationChild(built, { ...peer, now: NOW + 300_001 });
  expect(sellerEnd.answer?.status).toBe("timed-out");
  expect(await buyerAt(500_001)).toMatchObject({ status: "timed-out", turnCount: 0 });
  expect(await linesOf(dir, "sent")).toHaveLength(1);
  await expect(linesOf(dir, "proofs")).rejects.toMatchObject({ code: "ENOENT" });
}, PROCESS_TIMEOUT_MS);

test("ignored inputs persist with their inbox slots across each restart", async () => {
  const moves = [
    ...sides.seller.moves.slice(0, 2),
    received(buyer, "accept", 5, { acceptedSequence: 2, repliesTo: 2 }),
    received(buyer, "reject", 6, {}),
    received(buyer, "offer", 9, { amount: "8" }),
  ];
  const work = { ...sides.seller, input, moves, now: NOW };
  const read = async (dir: string) => {
    const store = await createFsDurableRfqLifecycleStore<NegotiationSignature>({
      dir: join(dir, "records"), role: "seller", integrityKey: new Uint8Array(32).fill(7),
    });
    const result = await store.load("seller", JOB_ID);
    if (result.status !== "ok") throw new Error(result.status);
    return result.record;
  };
  const dir = await folder("whole");
  const { answer: whole } = await runNegotiationChild(built, { ...work, dir });
  expect(whole).toMatchObject({ status: "accepted", numbers: [1, 2, 5], turnCount: 2, agreed: "9" });
  const expected = await read(dir);
  expect(expected.processedMessages?.map((pair) => pair.sequence)).toEqual([6, 9]);
  for (const remaining of [2, 1, 0]) {
    const cut = await folder(`cut-${remaining}`);
    const stopAfter = whole!.steps.length - remaining;
    expect(await runNegotiationChild(built, { ...work, dir: cut, stopAfter })).toEqual({ signal: "SIGKILL" });
    const saved = await read(cut);
    expect(saved.processedMessages).toEqual(expected.processedMessages!.slice(0, 2 - remaining));
    expect(saved.inboxPacketIds).toEqual(expected.inboxPacketIds.slice(0, 2 + 2 - remaining));
    expect(saved.session).toEqual(expected.session);
    const restarted = await runNegotiationChild(built, { ...work, dir: cut, now: NOW + MINUTE });
    expect(restarted.answer?.steps).toEqual(Array<string>(remaining).fill("save"));
    expect(await read(cut)).toEqual({ ...expected, updatedAt: remaining ? NOW + MINUTE : NOW });
    expect(await linesOf(cut, "signed")).toEqual(await linesOf(dir, "signed"));
    expect(await linesOf(cut, "sent")).toEqual(await linesOf(dir, "sent"));
  }
}, PROCESS_TIMEOUT_MS);

async function savedSide(name: string, role: "buyer" | "seller") {
  const options = { dir: await folder(name), role, integrityKey: new Uint8Array(32).fill(7) };
  const store = await createFsDurableRfqLifecycleStore<NegotiationSignature>(options);
  return { options, store };
}

test("two processes finish an interrupted sweep once per talk and count a damaged record", async () => {
  const { options, store } = await savedSide("interrupted", "buyer");
  const { buyer: ours } = await talk({ buyer: { store } });
  const jobs = [JOB_ID, JOB_ID.slice(0, -1) + "2", JOB_ID.slice(0, -1) + "3"];
  for (const jobId of jobs.slice(1)) expect((await ours.client.open({ ...input, jobId })).status).toBe("ready");
  const revision = (await ours.record()).revision;
  await writeFile(join(options.dir, "records", "8".repeat(64) + ".json"), "{", { mode: 0o600 });
  const limit = NOW + 900_000;
  expect(await sweepOverdueRfqTalks(options, () => limit)).toEqual({ ended: 0, unreadable: 1 });
  const sweep = async (stop = 0) => {
    const { stdout } = await promisify(execFile)(process.execPath, [
      join(built, "test/fixtures/negotiation-sweep.js"), options.dir, String(limit + 1), String(stop),
    ]);
    return JSON.parse(stdout) as { ended: number; unreadable: number };
  };
  await expect(sweep(2)).rejects.toMatchObject({ signal: "SIGKILL" });
  const [first, second] = await Promise.all([sweep(), sweep()]);
  expect([first.unreadable, second.unreadable]).toEqual([1, 1]);
  expect(first.ended + second.ended).toBe(2);
  for (const jobId of jobs) {
    expect(await store.load("buyer", jobId)).toMatchObject({
      status: "ok", record: { revision: revision + 1, session: { status: "timed-out" }, failure: { class: "timeout" } },
    });
  }
});

test("a sweep ends a seller's unsigned acceptance after the last on-time millisecond", { timeout: 30_000 }, async () => {
  const { options, store } = await savedSide("accepted", "seller");
  const { seller: theirs } = await agreedTalk({ seller: { store } });
  const before = await theirs.record();
  expect(before.session.status).toBe("accepted");
  expect(await sweepOverdueRfqTalks(options, () => NOW + 900_000)).toEqual({ ended: 0, unreadable: 0 });
  expect(await sweepOverdueRfqTalks(options, () => NOW + 900_001)).toEqual({ ended: 1, unreadable: 0 });
  expect((await theirs.record()).session.status).toBe("timed-out");
  expect(theirs.signAgreement).not.toHaveBeenCalled();
});

test("a buyer keeps its signature and wait outcome across restart and ignores a late countersignature", { timeout: 30_000 }, async () => {
  const { options, store } = await savedSide("signed", "buyer");
  const opened = await talk({ buyer: { store }, seller: { mayCosign: () => true } });
  const { buyer: ours, seller: theirs, network, clock } = opened;
  await opened.offered();
  expect(await answer(theirs.client.sendAccept(JOB_ID))).toBe("ready");
  expect(await answer(ours.deliver())).toBe("ready");
  expect(await start(ours)).toBe("ready");
  const signed = await ours.record();
  expect(signed.agreement?.contributions).toHaveLength(1);
  expect(await answer(theirs.deliver())).toBe("ready");
  expect(network.pending(buyer.claim)).toBe(0);
  const held = (await theirs.record()).outbox.at(-1)!;
  expect(held).toMatchObject({ packet: { kind: "agreement-contribution" }, state: "pending", attempts: 0 });
  const packet = held.packet;
  for (const elapsed of [901_000, 930_000]) {
    expect(await sweepOverdueRfqTalks(options, () => NOW + elapsed)).toEqual({ ended: 0, unreadable: 0 });
    expect(await ours.record()).toEqual(signed);
  }
  clock(NOW + 930_001);
  expect(await sweepOverdueRfqTalks(options, ours.options.nowMs)).toEqual({ ended: 1, unreadable: 0 });
  const ended = await ours.record();
  expect(ended).toMatchObject({ session: { status: "accepted" }, failure: { class: "timeout" } });
  expect(ended.agreement).toEqual(signed.agreement);
  const reopened = await createFsDurableRfqLifecycleStore<NegotiationSignature>(options);
  const restarted = createDurableRfqLifecycleClient({ ...ours.options, store: reopened });
  expect(await answer(restarted.receive(packet))).toBe("turn_late");
  expect(await restarted.getStatus(JOB_ID)).toEqual({ status: "ok", record: ended });
  expect(ended.agreement?.finalized).toBeUndefined();
  expect(ours.signAgreement).toHaveBeenCalledTimes(1);
  expect(network.take(seller.claim)).toBeUndefined();
});

test.each([1, 2, 3, 4, 5, 6, 7, 8, 9])(
  "a counted offer and its confirmed stop survive two restarts after step %i", async (cut) => {
    const dir = await folder(`invalid-${cut}`);
    const work = { ...sides.seller, input, dir, moves: [received(buyer, "offer", 7, { amount: "12" })] };
    expect(await runNegotiationChild(built, { ...work, now: NOW, stopAfter: cut })).toEqual({ signal: "SIGKILL" });
    for (const delay of [1, 2]) {
      const { answer } = await runNegotiationChild(built, { ...work, now: NOW + delay * MINUTE });
      expect(answer).toMatchObject({ status: "aborted", turnCount: 1, numbers: [107], numberGiven: 107, drafts: 0 });
      if (delay === 2) expect(answer?.steps).toEqual([]);
    }
    expect(new Set(await linesOf(dir, "signed")).size).toBe(1);
    expect(await linesOf(dir, "sent")).toHaveLength(1);
  }, PROCESS_TIMEOUT_MS,
);

test.each([9, 10, 15])(
  "a reserved stop follows the lower packet after a crash at step %i", async (stopAfter) => {
    const dir = await folder(`crossing-${stopAfter}`);
    const work = { ...sides.seller, input, dir, now: NOW, loseTurns: true };
    const moves: ChildMove[] = [...work.moves.slice(0, 2), { send: "abort", number: 102 }];
    expect(await runNegotiationChild(built, { ...work, moves, stopAfter })).toEqual({ signal: "SIGKILL" });
    const resume = { ...work, moves: [], now: NOW + MINUTE };
    const { answer } = await runNegotiationChild(built, resume);
    expect(answer).toMatchObject({ numbers: [1], numberGiven: 102, drafts: 0 });
    expect(answer?.steps).toEqual(stopAfter === 15 ? ["send", "save", "send", "save"]
      : ["send", "save", "sign", "save", "submitted", "send", "save"]);
    const sent = await linesOf(dir, "sent");
    expect(sent.at(-2)).toBe(sent[0]);
    expect(sent.at(-1)).not.toBe(sent[0]);
    if (stopAfter === 15) expect(sent.at(-1)).toBe(sent[2]);
    for (const delay of [2, 3]) {
      const after = await runNegotiationChild(built, { ...resume, loseTurns: false, now: NOW + delay * MINUTE });
      expect(after.answer).toMatchObject({ status: "aborted", numbers: [1, 2, 102], turnCount: 2 });
      if (delay === 3) expect(after.answer?.steps).toEqual([]);
    }
    expect(await linesOf(dir, "submitted")).toHaveLength(2);
    expect(await linesOf(dir, "signed")).toHaveLength(2);
    expect(await linesOf(dir, "sent")).toEqual(sent);
  }, PROCESS_TIMEOUT_MS,
);
