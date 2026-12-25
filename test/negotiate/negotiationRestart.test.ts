// A side of a negotiation is a real process here. It is killed after each of its steps and started again.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, expect, test } from "vitest";

import { negotiationChannelId, rfqLifecyclePacketId } from "../../src/negotiate/index.js";
import {
  linesOf, runNegotiationChild,
  type ChildAnswer, type ChildMove, type ChildWork,
} from "../support/negotiationChild.js";
import {
  BUYER_NONCE, JOB_ID, NOW, SELLER_NONCE,
  buyer, message, openInput, seller,
  type MessageFields, type Party,
} from "../support/negotiationTalk.js";

const PROCESS_TIMEOUT_MS = 120_000;
const CHILDREN_AT_A_TIME = 4;
const input = openInput();
const channelId = negotiationChannelId({
  jobId: JOB_ID, listingRef: input.verifiedListing.pin,
  buyer: buyer.claim, seller: seller.claim, buyerNonce: BUYER_NONCE, sellerNonce: SELLER_NONCE,
});

let root: string;
beforeAll(async () => { root = await mkdtemp(join(tmpdir(), "dacs-negotiation-")); });
afterAll(() => rm(root, { recursive: true, force: true }));

/** A message of the other side as its packet. */
function received(author: Party, type: string, sequence: number, fields: MessageFields): ChildMove {
  const packet = {
    packetVersion: "1" as const,
    kind: "turn" as const,
    jobId: JOB_ID,
    channelId,
    sender: author.claim,
    recipient: author === buyer ? seller.claim : buyer.claim,
    message: Buffer.from(message(channelId, author, type, sequence, fields)).toString("base64url"),
  };
  return { receive: { ...packet, packetId: rfqLifecyclePacketId(packet) } };
}

const sides: Record<"buyer" | "seller", Pick<ChildWork, "role" | "seed" | "claim" | "moves">> = {
  buyer: {
    role: "buyer", seed: Array<number>(32).fill(1), claim: buyer.claim,
    moves: [
      { send: "offer", number: 1, amount: "8" },
      received(seller, "counter", 2, { amount: "9", repliesTo: 1 }),
      { send: "accept", number: 3 },
    ],
  },
  seller: {
    role: "seller", seed: Array<number>(32).fill(2), claim: seller.claim,
    moves: [
      received(buyer, "offer", 1, { amount: "8" }),
      { send: "counter", number: 2, amount: "9" },
      received(buyer, "accept", 3, { amount: "9", repliesTo: 2 }),
    ],
  },
};

async function folder(name: string): Promise<string> {
  const path = join(root, name);
  await mkdir(path, { mode: 0o700 });
  return path;
}

test.each([
  ["buyer", ["save", "sign", "save", "send", "save", "save", "save", "sign", "save", "send", "save"], [1, 3]],
  ["seller", ["save", "save", "sign", "save", "send", "save", "save"], [2]],
] as const)("the %s signs and sends one message per number, whichever step it is killed after", async (role, steps, own) => {
  const whole = await runNegotiationChild({ ...sides[role], dir: await folder(role), input, now: NOW });
  const end ={ status: "accepted", agreed: "9", turnCount: 3, numbers: [1, 2, 3], numberGiven: own.at(-1), drafts: 0 };
  expect(whole.answer).toMatchObject(end);

  const taken = whole.answer!.steps;
  const results: { answer?: ChildAnswer; signed: string[]; sent: string[] }[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: CHILDREN_AT_A_TIME }, async () => {
    while (next < taken.length) {
      const at = next;
      next += 1;
      const dir = await folder(`${role}-${at}`);
      const work = { ...sides[role], dir, input };
      expect(await runNegotiationChild({ ...work, now: NOW, stopAfter: at + 1 })).toEqual({ signal: "SIGKILL" });
      // The second process starts a minute later, so a message that is built anew is another message.
      const { answer } = await runNegotiationChild({ ...work, now: NOW + 60_000 });
      results[at] = { answer, signed: await linesOf(dir, "signed"), sent: await linesOf(dir, "sent") };
    }
  }));
  for (const [at, { answer, signed, sent }] of results.entries()) {
    const kill = `killed after step ${at + 1}, ${taken[at]}`;
    expect(answer, kill).toMatchObject(end);
    expect([...new Set(signed)].map((line) => Number(line.split(" ")[0])), kill).toEqual(own);
    // Only a kill between the signature and its saving shows the same text to the signer again.
    expect(signed, kill).toHaveLength(own.length + (taken[at] === "sign" ? 1 : 0));
    // What has arrived is looked up first, so nothing is sent a second time.
    expect(sent, kill).toHaveLength(own.length);
  }
  expect(whole.answer?.steps).toEqual(["save opening", ...steps]);
}, PROCESS_TIMEOUT_MS);
