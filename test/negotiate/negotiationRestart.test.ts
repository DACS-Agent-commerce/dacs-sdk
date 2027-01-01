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
  "save", "sign", "save", "send", "save", "save", "save", "sign", "save", "send", "save",
  "sign", "save", "send", "save", "save",
];

test.each([
  ["buyer", buyerSteps, ["1", "3", "agreement"]],
  ["seller", [
    "save", "save", "sign", "save", "send", "save", "save",
    "save proposal", "sign", "save", "send", "save",
  ], ["2", "agreement"]],
] as const)("the %s resumes after interruption without repeating a saved signature or a confirmed send", async (role, steps, own) => {
  const whole = await runNegotiationChild(built, { ...sides[role], dir: await folder(role), input, now: NOW });
  const end = {
    status: "accepted", agreed: "9", turnCount: 2, numbers: [1, 2, 3], numberGiven: Number(own.at(-2)), drafts: 0,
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
    expect(answer, kill).toMatchObject(end);
    if (role === "seller") expect(answer?.arrivedAt, kill).toBe(waits(at) ? NOW : NOW + MINUTE);
    expect([...new Set(signed)].map((line) => line.split(" ")[0]), kill).toEqual(own);
    // Only a kill between the signature and its saving shows the same text to the signer again.
    expect(signed, kill).toHaveLength(own.length + (taken[at] === "sign" ? 1 : 0));
    // What has arrived is looked up first, so nothing is sent a second time.
    expect(sent, kill).toHaveLength(own.length);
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
  const runs: { kill: string; answer?: ChildAnswer; signed: string[]; sent: string[] }[] = [];
  let next = whole.steps.indexOf(first);
  await Promise.all(Array.from({ length: CHILDREN_AT_A_TIME }, async () => {
    while (next < whole.steps.length) {
      const at = next;
      next += 1;
      const dir = await folder(`${name}-${at}`);
      expect(await runNegotiationChild(built, { ...work, dir, stopAfter: at + 1 })).toEqual({ signal: "SIGKILL" });
      const { answer } = await runNegotiationChild(built, { ...work, ...again, dir });
      const kill = `killed after step ${at + 1}, ${whole.steps[at]}`;
      runs.push({ kill, answer, signed: await linesOf(dir, "signed"), sent: await linesOf(dir, "sent") });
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
  for (const { kill, answer, signed, sent } of runs) {
    expect(answer, kill).toMatchObject(end);
    expect([...new Set(signed)].map((line) => line.split(" ")[0]), kill).toEqual(["2", "agreement"]);
    expect(sent, kill).toHaveLength(2);
  }
}, PROCESS_TIMEOUT_MS);

test("a seller whose signer fails signs once after a restart, whatever step it was killed after", async () => {
  const work = { ...sides.seller, moves: sides.seller.moves.slice(0, 4), input, now: NOW, locked: true };
  const { whole, runs } = await killedAfterEach("locked", work, { locked: false }, "save proposal");
  expect(whole).toMatchObject({ status: "accepted", signatures: 0, arrivedAt: NOW });
  expect(whole.steps.at(-1)).toBe("save proposal");
  expect(runs).toHaveLength(1);
  for (const { kill, answer, signed, sent } of runs) {
    expect(answer, kill).toMatchObject({ status: "accepted", signatures: 2, arrivedAt: NOW });
    expect(signed.map((line) => line.split(" ")[0]), kill).toEqual(["2", "agreement"]);
    expect(sent, kill).toHaveLength(2);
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
  for (const { kill, answer, signed, sent } of runs) {
    expect(answer, kill).toMatchObject(end);
    expect([...new Set(signed)].map((line) => line.split(" ")[0]), kill).toEqual(["2", "agreement"]);
    expect(sent, kill).toHaveLength(2);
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
  expect(whole.steps.slice(-6)).toEqual(["save proposal", "save proposal", "sign", "save proposal", "send", "save proposal"]);
  expect(runs).toHaveLength(6);
  for (const { kill, answer, signed, sent } of runs) {
    expect(answer, kill).toMatchObject(end);
    expect([...new Set(signed)].map((line) => line.split(" ")[0]), kill).toEqual(["2", "103"]);
    expect(sent, kill).toHaveLength(2);
  }
}, PROCESS_TIMEOUT_MS);

test("a refused packet ends no Agreement with both signatures, whatever step the seller is killed after", async () => {
  const work = { ...sides.seller, moves: sides.seller.moves.slice(0, 4), input, now: NOW, agreementAnswer: "rejected" as const };
  const { whole, runs } = await killedAfterEach("refused", work, {}, "save proposal");
  for (const { kill, answer, signed, sent } of [{ kill: "whole", answer: whole, signed: [], sent: [] }, ...runs]) {
    expect(answer, kill).toMatchObject({ status: "accepted", signatures: 2 });
    expect(answer, kill).not.toHaveProperty("failureReason");
    if (kill === "whole") continue;
    expect([...new Set(signed)].map((line) => line.split(" ")[0]), kill).toEqual(["2", "agreement"]);
    expect(sent, kill).toHaveLength(2);
  }
  expect(runs).toHaveLength(5);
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
  for (const stopAfter of by === "Seller" ? [1, 2, 2] : [1]) {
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
  // Opening, draft, sign, signed offer, send, pending receipt, confirmed receipt.
  expect(await runNegotiationChild(built, { ...work, stopAfter: 7 })).toEqual({ signal: "SIGKILL" });
  const { answer } = await runNegotiationChild(built, work);
  expect(answer).toMatchObject({
    status: "open", turnCount: 1, numbers: [1], delivery: { state: "acknowledged" }, steps: [],
  });
  expect(await linesOf(dir, "signed")).toHaveLength(1);
  expect(await linesOf(dir, "sent")).toHaveLength(1);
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

test("a sweep ends a seller's unsigned acceptance after the last on-time millisecond", async () => {
  const { options, store } = await savedSide("accepted", "seller");
  const { seller: theirs } = await agreedTalk({ seller: { store } });
  const before = await theirs.record();
  expect(before.session.status).toBe("accepted");
  expect(await sweepOverdueRfqTalks(options, () => NOW + 900_000)).toEqual({ ended: 0, unreadable: 0 });
  expect(await sweepOverdueRfqTalks(options, () => NOW + 900_001)).toEqual({ ended: 1, unreadable: 0 });
  expect((await theirs.record()).session.status).toBe("timed-out");
  expect(theirs.signAgreement).not.toHaveBeenCalled();
});

test("a buyer keeps its signature and wait outcome across restart and ignores a late countersignature", async () => {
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
  const packet = network.take(buyer.claim);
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
