// A side of a negotiation is a real process here. It is killed after each of its steps and started again.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, expect, test } from "vitest";

import { negotiationChannelId } from "../../src/negotiate/index.js";
import {
  buildNegotiationChild, linesOf, runNegotiationChild,
  type ChildAnswer, type ChildMove, type ChildWork,
} from "../support/negotiationChild.js";
import { packetOf } from "../support/negotiationConnection.js";
import {
  BUYER_NONCE, JOB_ID, NOW, SELLER_NONCE,
  buyer, listing, openInput, seller,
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
      { approve: NOW },
      { signedByOther: NOW, seed: SELLER_SEED, claim: seller.claim },
    ],
  },
  seller: {
    role: "seller", seed: SELLER_SEED, claim: seller.claim,
    moves: [
      received(buyer, "offer", 1, { amount: "8" }),
      { send: "counter", number: 2, amount: "9" },
      received(buyer, "accept", 3, { amount: "9", repliesTo: 2 }),
      { signedByOther: NOW, seed: BUYER_SEED, claim: buyer.claim },
    ],
  },
};

async function folder(name: string): Promise<string> {
  const path = join(root, name);
  await mkdir(path, { mode: 0o700 });
  return path;
}

test.each([
  ["buyer", [
    "save", "sign", "save", "send", "save", "save", "save", "sign", "save", "send", "save",
    "sign", "save", "send", "save", "save",
  ], ["1", "3", "agreement"]],
  ["seller", [
    "save", "save", "sign", "save", "send", "save", "save",
    "save proposal", "sign", "save", "send", "save",
  ], ["2", "agreement"]],
] as const)("the %s signs and sends each message and the Agreement once, whichever step it is killed after", async (role, steps, own) => {
  const whole = await runNegotiationChild(built, { ...sides[role], dir: await folder(role), input, now: NOW });
  const end = {
    status: "accepted", agreed: "9", turnCount: 3, numbers: [1, 2, 3], numberGiven: Number(own.at(-2)), drafts: 0,
    signatures: 2,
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
