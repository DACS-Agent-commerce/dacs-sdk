import { refuseTurn } from "../../src/negotiate/negotiationRefusals.js";
import { describe, expect, test } from "vitest";

import {
  advanceRfqSession,
  openRfqSession,
  rfqSessionCheckpointHash,
  type RfqSessionState,
} from "../../src/index.js";
import {
  NOTHING_HAPPENED, NOW,
  buyer, listing, message, openInput, party, seller,
  type MessageFields, type Party,
} from "../support/negotiationTalk.js";

const LIMIT = 900_000;

/** One side of a talk with the range 7 to 11: its state, the messages it saved, and what it says to each new one. */
async function talk(parameters: Record<string, unknown> = {}) {
  const opened = await openRfqSession({ ...openInput(listing(parameters)), startedAt: NOW }, () => "pass");
  if (opened.decision !== "pass") throw new Error(opened.reason);
  const { channelId } = opened.state;
  let state = opened.state as RfqSessionState;
  const saved: { sequence: number; messageHash: string }[] = [];
  const side = {
    channelId,
    state: () => state,
    agreementSigned: false,
    async receive(bytes: Uint8Array, at = NOW): Promise<string> {
      const result = await advanceRfqSession(state, bytes, at, saved, side.agreementSigned);
      if (result.decision !== "pass") {
        if ("state" in result && result.state !== undefined) state = result.state as RfqSessionState;
        return result.code?.replace("negotiation.", "") ?? result.reason;
      }
      expect(result).not.toHaveProperty("outcome");
      if (result.repeated) {
        expect(result.state).toEqual(state);
        return "same result";
      }
      state = result.state as RfqSessionState;
      saved.push({ sequence: state.lastSequence, messageHash: state.lastMessageHash! });
      return state.status;
    },
    says: (author: Party, type: string, sequence: number, fields?: MessageFields, at?: number) =>
      side.receive(message(channelId, author, type, sequence, fields), at),
    offer: (amount = "8", sequence = 1) => side.says(buyer, "offer", sequence, { amount }),
    counter: (amount = "9", sequence = 2) => side.says(seller, "counter", sequence, { amount, repliesTo: 1 }),
    accept: (fields: MessageFields = {}, at?: number) =>
      side.says(buyer, "accept", 3, { acceptedSequence: 2, repliesTo: 2, ...fields }, at),
  };
  return side;
}

describe("a received message", () => {
  test("turn refusals give the base sentence for each decision", () => {
    expect(refuseTurn("negotiation.number_conflict").sentence).toBe("Two different messages used the same number. The new one was ignored.");
    expect(refuseTurn("negotiation.turn_not_yours").sentence).toBe("A message came out of turn.");
    expect(refuseTurn("negotiation.turn_type").sentence).toBe(`This kind of message isn't possible at this point. ${NOTHING_HAPPENED}`);
    expect(refuseTurn("negotiation.turn_reply").sentence).toBe("The reply does not name the current offer.");
    expect(refuseTurn("negotiation.turn_last").sentence).toBe(`No further price can be proposed. You can accept, decline or stop. ${NOTHING_HAPPENED}`);
    expect(refuseTurn("negotiation.price_mismatch").sentence).toBe(`The acceptance names a different offer. ${NOTHING_HAPPENED}`);
  });

  test("offer 8, counter 9 and accept 9 end in an agreed price of 9", async () => {
    const side = await talk();
    expect(await side.offer()).toBe("open");
    expect(side.state()).toMatchObject({ expectedSender: seller.claim, turnCount: 1 });
    expect(await side.counter()).toBe("open");
    expect(side.state()).toMatchObject({ expectedSender: buyer.claim, turnCount: 2 });
    expect(await side.accept({}, NOW + 5)).toBe("accepted");
    const { lastMessageHash } = side.state();
    expect(side.state()).toMatchObject({
      turnCount: 2,
      awaitingSince: NOW + 5,
      agreed: { amount: "9", currency: "DEM", sequence: 3, messageHash: lastMessageHash },
    });
    expect(side.state().terminalReason).toBeUndefined();
  });

  test("a repeat gives the same result and uses no turn, also after the end", async () => {
    const side = await talk();
    const offer = message(side.channelId, buyer, "offer", 1, { amount: "8" });
    expect(await side.receive(offer)).toBe("open");
    expect(await side.receive(offer, NOW + 7)).toBe("same result");
    expect(side.state().awaitingSince).toBe(NOW);
    expect(await side.counter()).toBe("open");
    expect(await side.receive(offer)).toBe("same result");
    expect(side.state().turnCount).toBe(2);

    expect(await side.says(buyer, "reject", 3, { repliesTo: 2 })).toBe("rejected");
    expect(await side.receive(offer, NOW + 10 * LIMIT)).toBe("same result");
    expect(side.state().status).toBe("rejected");
    expect(await side.says(buyer, "offer", 4, { amount: "8" })).toBe("talk_ended");
  });

  test("a second message with the same number is refused and the first one stays", async () => {
    const side = await talk();
    await side.offer("8");
    expect(await side.offer("9")).toBe("number_conflict");
    expect(side.state().standingProposal?.price.amount).toBe("8");
    expect(await (await talk()).offer("9")).toBe("open");
  });

  test("a message that comes too early is refused and not kept", async () => {
    const side = await talk();
    await side.offer();
    expect(await side.accept()).toBe("turn_not_yours");
    expect(await side.counter()).toBe("open");
    expect(side.state()).toMatchObject({ status: "open", turnCount: 2 });
    expect(await side.accept()).toBe("accepted");
  });

  test("an answer to an older message is refused", async () => {
    const side = await talk();
    await side.offer();
    await side.counter();
    expect(await side.accept({ acceptedSequence: 1, repliesTo: 1 })).toBe("turn_reply");
    expect(await side.accept({ acceptedSequence: 2, repliesTo: 2 })).toBe("accepted");
  });

  test("an acceptance without a reply must name the standing proposal", async () => {
    const side = await talk();
    await side.offer();
    await side.counter();
    expect(await side.says(buyer, "accept", 3, { acceptedSequence: 1 })).toBe("price_mismatch");
    expect(side.state()).toMatchObject({ status: "open", turnCount: 2 });
    expect(side.state().agreed).toBeUndefined();
  });

  test.each([false, true])("same price twice, with reply field %s", async (withReply) => {
    for (const acceptedSequence of [1, 3]) {
      const side = await talk({ maxTurns: 4 });
      expect(await side.offer("8")).toBe("open");
      expect(await side.counter("9")).toBe("open");
      expect(await side.says(buyer, "counter", 3, { amount: "8", repliesTo: 2 })).toBe("open");
      const before = side.state();
      const answer = await side.says(seller, "accept", 4, {
        acceptedSequence, ...(withReply ? { repliesTo: acceptedSequence } : {}),
      });
      if (acceptedSequence === 1) {
        expect(answer).toBe(withReply ? "turn_reply" : "price_mismatch");
        expect(side.state()).toEqual(before);
      } else {
        expect(answer).toBe("accepted");
        expect(side.state()).toMatchObject({ turnCount: 3, agreed: {
          amount: "8", currency: "DEM", sequence: 4, messageHash: side.state().lastMessageHash,
        } });
      }
    }
  });

  test.each([2, 4])("the proposal at limit %i can be accepted", async (maxTurns) => {
    const side = await talk({ maxTurns });
    await side.offer();
    for (let n = 2; n <= maxTurns; n++) {
      expect(await side.says(n % 2 ? buyer : seller, "counter", n, { amount: "9", repliesTo: n - 1 })).toBe("open");
    }
    expect(await side.says(buyer, "accept", maxTurns + 1, { acceptedSequence: maxTurns })).toBe("accepted");
    expect(side.state()).toMatchObject({ turnCount: maxTurns, agreed: { amount: "9", sequence: maxTurns + 1 } });
    expect(rfqSessionCheckpointHash(side.state())).toMatch(/^[0-9a-f]{64}$/);
  });

  test("a Listing with two turns takes an offer and an accept", async () => {
    const accepted = await talk({ maxTurns: 2 });
    await accepted.offer();
    expect(await accepted.says(seller, "accept", 2, { acceptedSequence: 1, repliesTo: 1 })).toBe("accepted");
  });

  test.each([
    ["exactly at the limit", LIMIT, "accepted", "accepted"],
    ["a millisecond later", LIMIT + 1, "turn_late", "timed-out"],
  ])("an accept that is saved %s", async (_name, wait, answer, status) => {
    const side = await talk();
    await side.offer();
    await side.counter();
    expect(await side.accept({}, NOW + wait)).toBe(answer);
    expect(side.state().status).toBe(status);
  });

  test("the time its sender wrote on a message decides nothing", async () => {
    const side = await talk();
    await side.offer();
    await side.counter();
    expect(await side.accept({ sentAt: NOW + 1 }, NOW + LIMIT + 1)).toBe("turn_late");
    expect(side.state()).toMatchObject({ status: "timed-out", terminalReason: `No answer in time. ${NOTHING_HAPPENED}` });
    expect(await side.says(buyer, "accept", 4, { acceptedSequence: 2, repliesTo: 2 }, NOW)).toBe("turn_late");
    const early = await talk();
    await early.offer();
    await early.counter();
    expect(await early.accept({ sentAt: NOW + 100 * LIMIT }, NOW + 1)).toBe("accepted");
  });

  test("numbers may jump up and never go down", async () => {
    const side = await talk();
    await side.offer("8", 5);
    expect(await side.says(seller, "counter", 3, { amount: "9", repliesTo: 2 })).toBe("number_old");
    expect(await side.says(seller, "counter", Number.MAX_SAFE_INTEGER, { amount: "9", repliesTo: 5 })).toBe("open");
    expect(side.state().lastSequence).toBe(Number.MAX_SAFE_INTEGER);
    const other = await talk();
    await other.offer();
    await other.counter();
    expect(await other.says(buyer, "accept", 7, { acceptedSequence: 2, repliesTo: 2 })).toBe("accepted");
  });

  test("an abort comes from either side on anybody's turn and uses no turn", async () => {
    const side = await talk();
    await side.offer();
    expect(await side.counter()).toBe("open");
    expect(await side.says(seller, "abort", 101)).toBe("aborted");
    expect(side.state()).toMatchObject({
      turnCount: 2,
      lastSequence: 101,
      standingProposal: { sequence: 2 },
      terminalReason: `Seller ended the negotiation. ${NOTHING_HAPPENED}`,
    });
    const crossed = await talk();
    await crossed.offer();
    await crossed.counter();
    expect(await crossed.says(buyer, "abort", 2)).toBe("number_conflict");
    const first = await talk();
    expect(await first.says(seller, "abort", 1)).toBe("aborted");
    expect(rfqSessionCheckpointHash(first.state())).toMatch(/^[0-9a-f]{64}$/);
  });

  test("a price is compared to the last digit and a refused price uses no turn", async () => {
    const side = await talk();
    expect(await side.offer("6.999999999")).toBe("price_range");
    expect(await side.offer("11.000000001")).toBe("price_range");
    expect(side.state().turnCount).toBe(0);
    expect(await side.offer("7", 2)).toBe("open");
    expect(await (await talk()).offer("11")).toBe("open");
  });

  test("after an accept only an abort or the time limit ends the talk", async () => {
    const accepted = async () => {
      const side = await talk();
      await side.offer();
      await side.counter();
      await side.accept();
      return side;
    };
    const side = await accepted();
    expect(await side.says(seller, "counter", 4, { amount: "10", repliesTo: 3 })).toBe("talk_accepted");
    expect(side.state().agreed?.amount).toBe("9");
    expect(await side.says(seller, "abort", 104)).toBe("aborted");
    expect(side.state().agreed).toBeUndefined();
    expect(rfqSessionCheckpointHash(side.state())).toMatch(/^[0-9a-f]{64}$/);

    const late = await accepted();
    expect(await late.says(seller, "abort", 104, {}, NOW + LIMIT + 1)).toBe("turn_late");
    expect(late.state().status).toBe("timed-out");

    const signed = await accepted();
    signed.agreementSigned = true;
    const before = signed.state();
    expect(await signed.says(seller, "abort", 104, {}, NOW + LIMIT + 1)).toBe("talk_accepted");
    expect(await signed.accept({}, NOW + LIMIT + 1)).toBe("same result");
    expect(signed.state()).toBe(before);
  });

  test("a message for another talk changes nothing", async () => {
    const side = await talk();
    const before = side.state();
    expect(await side.receive(message("0".repeat(64), buyer, "offer", 1, { amount: "8" }))).toBe("message_other_talk");
    expect(side.state()).toBe(before);
    expect(await side.offer()).toBe("open");
  });

  test("a key counts only for the claim that holds it", async () => {
    const side = await talk();
    const forged = message(side.channelId, { ...party(3), claim: buyer.claim }, "offer", 1, { amount: "8" });
    expect(await side.receive(forged)).toBe("message_signature");
    expect(await side.says(party(3), "offer", 1, { amount: "8" })).toBe("message_not_member");
    expect(await side.offer()).toBe("open");
    expect(await side.counter()).toBe("open");
  });

  test("the reason of the other side is replaced by a sentence of this app", async () => {
    const side = await talk();
    await side.offer();
    expect(await side.says(seller, "reject", 2, { repliesTo: 1, reason: "listing-terms" })).toBe("rejected");
    expect(side.state().terminalReason).toBe(`Seller declined. ${NOTHING_HAPPENED}`);
  });

  test("the first check that fails decides", async () => {
    const side = await talk();
    await side.offer("8", 5);
    // Each message fails its own check and every later one that can apply to it.
    expect(await side.says(buyer, "counter", 5, { amount: "99", repliesTo: 4 })).toBe("number_conflict");
    expect(await side.says(buyer, "counter", 4, { amount: "99", repliesTo: 3 })).toBe("number_old");
    expect(await side.says(buyer, "offer", 6, { amount: "99" })).toBe("turn_not_yours");
    expect(await side.says(seller, "offer", 6, { amount: "99" })).toBe("turn_type");
    expect(await side.says(seller, "counter", 6, { amount: "99", repliesTo: 4 })).toBe("turn_reply");
    expect(await side.says(seller, "counter", 6, { amount: "99", repliesTo: 5 })).toBe("price_range");
    expect(await side.says(buyer, "counter", 5, { amount: "99", repliesTo: 4 }, NOW + LIMIT + 1)).toBe("number_conflict");
    expect(await side.says(buyer, "counter", 4, { amount: "99", repliesTo: 3 }, NOW + LIMIT + 1)).toBe("turn_late");
  });
});
