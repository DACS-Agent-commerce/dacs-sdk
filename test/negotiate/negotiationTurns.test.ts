import { refuseTurn } from "../../src/negotiate/negotiationRefusals.js";
import { describe, expect, test, vi } from "vitest";

import {
  advanceRfqSession,
  openRfqSession,
  rfqSessionCheckpointHash,
  type RfqSessionState,
} from "../../src/index.js";
import {
  createInMemoryDurableRfqLifecycleStore,
  durableRfqLifecycleRecordViolation,
  rfqLifecyclePacketId,
  type DurableRfqLifecycleStore,
  type NegotiationSignature,
} from "../../src/negotiate/index.js";
import {
  JOB_ID, NOTHING_HAPPENED, NOW,
  buyer, listing, message, openInput, openTalk, party, proposal, seller,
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

describe("two sides with saved records", () => {
  test("agree on a price without a signature on an Agreement", async () => {
    const { network, ...sides } = await openTalk();
    await sides.buyer.client.sendOffer(JOB_ID, proposal("8"));
    await sides.seller.deliver();
    await sides.seller.client.sendCounter(JOB_ID, proposal("9"));
    await sides.buyer.deliver();
    await sides.buyer.client.sendAccept(JOB_ID);
    await sides.seller.deliver();
    const [ours, theirs] = [await sides.buyer.record(), await sides.seller.record()];
    expect(ours.session).toMatchObject({ status: "accepted", turnCount: 2, agreed: { amount: "9", sequence: 3 } });
    expect(theirs.session.agreed).toEqual(ours.session.agreed);
    const accept = JSON.parse(Buffer.from(ours.transcript[2]!.message, "base64url").toString("utf8"));
    expect(accept.body).toEqual({ rfqBodyVersion: "1", acceptedSequence: 2 });
    expect(accept.refs).toEqual({ repliesTo: 2 });
    expect(ours.session.agreed?.messageHash).toBe(ours.transcript[2]!.messageHash);
    expect(theirs.transcript).toEqual(ours.transcript);
    expect(ours.agreement ?? theirs.agreement).toBeUndefined();
    expect(sides.buyer.signAgreement).not.toHaveBeenCalled();
    expect(sides.seller.signAgreement).not.toHaveBeenCalled();
    expect(network.pending(buyer.claim) + network.pending(seller.claim)).toBe(0);
  });

  test("the saved length includes each acceptance and ending once", async () => {
    const { buyer: ours, seller: theirs } = await openTalk();
    await ours.client.sendOffer(JOB_ID, proposal("8"));
    await theirs.deliver();
    await theirs.client.sendAccept(JOB_ID);
    await ours.deliver();
    await ours.client.sendAbort(JOB_ID);
    const record = await ours.record();
    expect(record.session).toMatchObject({ status: "aborted", turnCount: 1 });
    expect(record.transcript).toHaveLength(3);
    expect(durableRfqLifecycleRecordViolation(record)).toBeNull();
    const [offer, accept] = record.transcript;
    const bad = { ...record, session: { ...record.session, turnCount: 2 } };
    expect(durableRfqLifecycleRecordViolation(bad)).toBeTruthy();
    for (const transcript of [[offer], [offer, accept], record.transcript.slice(1)]) {
      expect(durableRfqLifecycleRecordViolation({ ...record, transcript })).toBeTruthy();
    }
  });

  test("save the received bytes, also those of a field this version doesn't know", async () => {
    const { buyer: ours, network } = await openTalk();
    await ours.client.sendOffer(JOB_ID, proposal("8"));
    const offer = network.take(seller.claim)!;
    const bytes = message(offer.channelId, seller, "counter", 2, { amount: "9", repliesTo: 1, newField: { a: 1 } });
    const answer = {
      packetVersion: "1" as const,
      kind: "turn" as const,
      jobId: JOB_ID,
      channelId: offer.channelId,
      sender: seller.claim,
      recipient: buyer.claim,
      message: Buffer.from(bytes).toString("base64url"),
    };
    const packet = { ...answer, packetId: rfqLifecyclePacketId(answer) };
    await expect(ours.client.receive(packet)).resolves.toMatchObject({ status: "ready" });
    const { transcript, session } = await ours.record();
    expect(transcript[1]).toEqual({ sequence: 2, messageHash: session.lastMessageHash, message: answer.message });
    await expect(ours.client.sendAccept(JOB_ID)).resolves.toMatchObject({ status: "ready" });
  });

  test("a full disk leaves the talk as it was and the message can come again", async () => {
    let full = false;
    const base = createInMemoryDurableRfqLifecycleStore<NegotiationSignature>();
    const store: DurableRfqLifecycleStore<NegotiationSignature> = {
      ...base,
      compareAndSwap: (...values) =>
        full ? { status: "unavailable", reason: "no space left" } : base.compareAndSwap(...values),
    };
    const { network, ...sides } = await openTalk({ seller: { store } });
    await sides.buyer.client.sendOffer(JOB_ID, proposal("8"));
    const packet = network.take(seller.claim);
    const before = await sides.seller.record();
    full = true;
    await expect(sides.seller.client.receive(packet)).resolves.toEqual({
      status: "indeterminate",
      code: "negotiation.not_saved",
      sentence: "The negotiation couldn't be saved, so the message wasn't accepted.",
      reason: "no space left",
    });
    expect(await sides.seller.record()).toEqual(before);
    full = false;
    await expect(sides.seller.client.receive(packet)).resolves.toMatchObject({ status: "ready" });
  });

  test("a talk that isn't here is named as such", async () => {
    const { buyer: ours } = await openTalk();
    await expect(ours.client.sendAccept("01KD9Q0V3M0000000000000002")).resolves.toMatchObject({
      status: "rejected",
      code: "negotiation.talk_unknown",
      sentence: "This negotiation wasn't found here.",
    });
  });
});

describe("before this side signs a message of its own", () => {
  test.each(["turn_not_yours", "talk_accepted", "talk_ended"])(
    "a local counter reports %s before checking its price", async (code) => {
      const { buyer: ours, seller: theirs } = await openTalk();
      await ours.client.sendOffer(JOB_ID, proposal("8"));
      await theirs.deliver();
      if (code !== "turn_not_yours") {
        if (code === "talk_accepted") await theirs.client.sendAccept(JOB_ID);
        else await theirs.client.sendReject(JOB_ID);
        await ours.deliver();
      }
      const before = await ours.record();
      await expect(ours.client.sendCounter(JOB_ID, proposal("50"))).resolves.toMatchObject({
        status: "rejected", code: "negotiation." + code,
      });
      expect(await ours.record()).toEqual(before);
      expect(ours.signMessage).toHaveBeenCalledTimes(1);
    },
  );

  test("a local proposal is checked in full before signing", async () => {
    const { buyer: ours } = await openTalk();
    for (const fields of [{ meteredQuantity: "1" }, { extra: true }, { rfqProposalVersion: "2" }]) {
      const input = { ...proposal("8"), ...fields };
      await expect(ours.client.sendOffer(JOB_ID, input as ReturnType<typeof proposal>))
        .resolves.toMatchObject({ code: "negotiation.price_range" });
    }
    expect(ours.signMessage).not.toHaveBeenCalled();
    expect((await ours.record()).numberGiven).toBe(0);
  });

  test.each(["reject", "abort"])("a local %s defaults to unspecified", async (type) => {
    const { buyer: ours, seller: theirs } = await openTalk();
    await ours.client.sendOffer(JOB_ID, proposal("8"));
    await theirs.deliver();
    if (type === "reject") await theirs.client.sendReject(JOB_ID);
    else await theirs.client.sendAbort(JOB_ID);
    const draft = theirs.signMessage.mock.calls[0]![0];
    expect(draft.message.body).toEqual({ rfqBodyVersion: "1", reason: "unspecified" });
    expect(draft.message.refs).toEqual(type === "reject" ? { repliesTo: 1 } : undefined);
  });

  test("the same checks run, and a refused message is never shown to the signer", async () => {
    const { buyer: ours, seller: theirs } = await openTalk({ parameters: { maxTurns: 2 } });
    const code = async (result: Promise<{ status: string; code?: string }>) => (await result).code;
    expect(await code(ours.client.sendAccept(JOB_ID))).toBe("negotiation.turn_type");
    expect(await code(ours.client.sendOffer(JOB_ID, proposal("6.999999999")))).toBe("negotiation.price_range");
    expect(await code(theirs.client.sendOffer(JOB_ID, proposal("8")))).toBe("negotiation.turn_not_yours");
    expect(ours.signMessage).not.toHaveBeenCalled();
    await ours.client.sendOffer(JOB_ID, proposal("8"));
    await theirs.deliver();
    await theirs.client.sendCounter(JOB_ID, proposal("9"));
    await ours.deliver();
    const before = await ours.record();
    expect(before.session).toMatchObject({ turnCount: 2, status: "open" });
    expect(await code(ours.client.sendCounter(JOB_ID, proposal("8")))).toBe("negotiation.turn_last");
    expect(ours.signMessage).toHaveBeenCalledTimes(1);
    expect(await ours.record()).toEqual(before);
    await expect(ours.client.sendAccept(JOB_ID)).resolves.toMatchObject({
      record: { session: { status: "accepted", turnCount: 2, agreed: { amount: "9" } } },
    });
  });

  test("a signature with another key is refused, nothing is sent and only the unsigned message is saved", async () => {
    const { buyer: ours, network } = await openTalk();
    const before = await ours.record();
    ours.signMessage.mockImplementationOnce(({ messageHash }) => ({
      signatureVersion: "1",
      signer: buyer.claim,
      algorithm: "ed25519",
      value: Buffer.from(party(3).sign(Buffer.from(messageHash))).toString("base64url"),
    }));
    await expect(ours.client.sendOffer(JOB_ID, proposal("8"))).resolves.toMatchObject({
      status: "rejected",
      reason: "RFQ channel signing failed",
    });
    const { draft, ...after } = await ours.record();
    expect(draft).toMatchObject({ type: "offer", sequence: 1 });
    expect(after).toEqual({ ...before, revision: 1, numberGiven: 1 });
    expect(network.pending(seller.claim)).toBe(0);
  });

  test("the answer of a policy counts only for the message it has seen", async () => {
    const { buyer: ours, seller: theirs } = await openTalk();
    await ours.client.sendOffer(JOB_ID, proposal("8"));
    await theirs.deliver();
    const policy = vi.fn(async () => {
      await theirs.client.sendCounter(JOB_ID, proposal("10"));
      await ours.deliver();
      await ours.client.sendCounter(JOB_ID, proposal("7"));
      await theirs.deliver();
      return { action: "accept" as const };
    });
    await expect(theirs.client.respond(JOB_ID, policy)).resolves.toMatchObject({ code: "negotiation.turn_reply" });
    expect((await theirs.record()).session.status).toBe("open");
    await expect(theirs.client.respond(JOB_ID, () => ({ action: "reject", reason: "unspecified" }))).resolves
      .toMatchObject({ record: { session: { status: "rejected" } } });
  });
});
