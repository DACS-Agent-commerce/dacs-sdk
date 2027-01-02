import "../wire/private/revision.js";
import { describe, expect, test, vi } from "vitest";

import {
  advanceRfqSession,
  openRfqSession,
  rfqSessionCheckpointHash,
  type RfqSessionState,
} from "../../src/index.js";
import {
  createDurableRfqLifecycleClient,
  deriveRfqAgreement,
  durableRfqLifecycleRecordViolation,
  prepareRfqTranscript,
  readNegotiationMessage,
  rfqLifecyclePacketId,
  signRfqAgreement,
  type DurableRfqLifecycleRecord,
  type NegotiationMember,
  type NegotiationSignature,
  type RfqLifecyclePacket,
} from "../../src/negotiate/index.js";
import { negotiationMembers, turnRefusal } from "../../src/negotiate/rfqSession.js";
import {
  JOB_ID,
  NOW,
  agreementSigner,
  buyer,
  channelSigner,
  listing,
  message,
  openInput,
  openTalk,
  proposal,
  seller,
  type MessageFields,
  type Party,
} from "../support/negotiationTalk.js";

function packetOf(
  channelId: string,
  author: Party,
  type: string,
  sequence: number,
  fields?: MessageFields,
): Readonly<RfqLifecyclePacket<NegotiationSignature>> {
  const bytes = message(channelId, author, type, sequence, fields);
  const unsigned = {
    packetVersion: "1" as const,
    jobId: JOB_ID,
    channelId,
    sender: author.claim,
    recipient: author.claim === buyer.claim ? seller.claim : buyer.claim,
    kind: "turn" as const,
    message: Buffer.from(bytes).toString("base64url"),
  };
  return { ...unsigned, packetId: rfqLifecyclePacketId(unsigned) };
}

async function sessionTalk(parameters: Record<string, unknown> = {}) {
  const opened = await openRfqSession({ ...openInput(listing(parameters)), startedAt: NOW }, () => "pass");
  if (opened.decision !== "pass") throw new Error(opened.reason);
  const { channelId } = opened.state;
  let state = opened.state as RfqSessionState;
  const saved: { sequence: number; messageHash: string }[] = [];
  return {
    channelId,
    state: () => state,
    saved: () => saved,
    async take(bytes: Uint8Array, at = NOW) {
      const result = await advanceRfqSession(state, bytes, at, saved);
      if (result.decision !== "pass") return result;
      if (!result.repeated) {
        state = result.state as RfqSessionState;
        saved.push({ sequence: state.lastSequence, messageHash: state.lastMessageHash! });
      }
      return result;
    },
    say(author: Party, type: string, sequence: number, fields?: MessageFields, at = NOW) {
      return this.take(message(channelId, author, type, sequence, fields), at);
    },
  };
}

async function transcriptInput({ session, transcript }: DurableRfqLifecycleRecord<NegotiationSignature>) {
  const { verifiedListing, buyer: buyerParty, seller: sellerParty } = openInput();
  const agreement = await signRfqAgreement(
    deriveRfqAgreement({ session, verifiedListing, buyer: buyerParty, seller: sellerParty, generatedAt: NOW }),
    agreementSigner(buyer), agreementSigner(seller),
  );
  const messages = transcript.map((entry) => JSON.parse(Buffer.from(entry.message, "base64url").toString()));
  return { session, agreement, messages, generatedAt: NOW };
}

describe("outgoing refs.repliesTo", () => {
  test("opening offer carries no refs; counter, accept and reject name the answered turn", async () => {
    const { buyer: ours, seller: theirs } = await openTalk();
    await ours.client.sendOffer(JOB_ID, proposal("8"));
    const offerDraft = ours.signMessage.mock.calls[0]![0];
    expect(offerDraft.message.type).toBe("offer");
    expect(offerDraft.message).not.toHaveProperty("refs");

    await theirs.deliver();
    await theirs.client.sendCounter(JOB_ID, proposal("9"));
    const counterDraft = theirs.signMessage.mock.calls[0]![0];
    expect(counterDraft.message.refs).toEqual({ repliesTo: 1 });

    await ours.deliver();
    await ours.client.sendAccept(JOB_ID);
    const acceptDraft = ours.signMessage.mock.calls[1]![0];
    expect(acceptDraft.message.refs).toEqual({ repliesTo: 2 });

    const other = await openTalk();
    await other.buyer.client.sendOffer(JOB_ID, proposal("8"));
    await other.seller.deliver();
    await other.seller.client.sendReject(JOB_ID, "price");
    const rejectDraft = other.seller.signMessage.mock.calls[0]![0];
    expect(rejectDraft.message.refs).toEqual({ repliesTo: 1 });
  });

  test("abort names the other member's unanswered offer or counter", async () => {
    const afterOffer = await openTalk();
    await afterOffer.buyer.client.sendOffer(JOB_ID, proposal("8"));
    await afterOffer.seller.deliver();
    await afterOffer.seller.client.sendAbort(JOB_ID, "withdrawn");
    expect(afterOffer.seller.signMessage.mock.calls[0]![0].message.refs).toEqual({ repliesTo: 1 });

    const afterCounter = await openTalk();
    await afterCounter.buyer.client.sendOffer(JOB_ID, proposal("8"));
    await afterCounter.seller.deliver();
    await afterCounter.seller.client.sendCounter(JOB_ID, proposal("9"));
    await afterCounter.buyer.deliver();
    await afterCounter.buyer.client.sendAbort(JOB_ID, "withdrawn");
    expect(afterCounter.buyer.signMessage.mock.calls[1]![0].message.refs).toEqual({ repliesTo: 2 });
  });

  test("abort omits refs before any message or after our own turn and names a peer acceptance", async () => {
    const beforeAny = await openTalk();
    await beforeAny.buyer.client.sendAbort(JOB_ID, "withdrawn");
    expect(beforeAny.buyer.signMessage.mock.calls[0]![0].message).not.toHaveProperty("refs");

    const afterOwn = await openTalk();
    await afterOwn.buyer.client.sendOffer(JOB_ID, proposal("8"));
    await afterOwn.seller.deliver();
    await afterOwn.buyer.client.sendAbort(JOB_ID, "withdrawn");
    expect(afterOwn.buyer.signMessage.mock.calls[1]![0].message).not.toHaveProperty("refs");

    const afterUnconfirmed = await openTalk({
      seller: {
        transport: {
          publish: async () => ({ disposition: "indeterminate", reason: "lost" }),
          reconcile: async () => ({ disposition: "indeterminate", reason: "lost" }),
        },
      },
    });
    await afterUnconfirmed.buyer.client.sendOffer(JOB_ID, proposal("8"));
    await afterUnconfirmed.seller.deliver();
    await afterUnconfirmed.seller.client.sendCounter(JOB_ID, proposal("9"));
    await afterUnconfirmed.seller.client.sendAbort(JOB_ID, "withdrawn");
    expect(afterUnconfirmed.seller.signMessage.mock.calls[1]![0].message).not.toHaveProperty("refs");

    const afterAccept = await openTalk();
    await afterAccept.buyer.client.sendOffer(JOB_ID, proposal("8"));
    await afterAccept.seller.deliver();
    await afterAccept.seller.client.sendAccept(JOB_ID);
    await afterAccept.buyer.deliver();
    await afterAccept.buyer.client.sendAbort(JOB_ID, "withdrawn");
    expect(afterAccept.buyer.signMessage.mock.calls[1]![0].message.refs).toEqual({ repliesTo: 2 });
  });

  test("abort answers the latest failed acceptance and reject answers a counter without terms", async () => {
    const { buyer: ours } = await openTalk();
    const { channelId } = await ours.record();
    await ours.client.sendOffer(JOB_ID, proposal("8"));
    await ours.client.receive(packetOf(channelId, seller, "accept", 7, { acceptedSequence: 1 }));
    await ours.client.sendAbort(JOB_ID);
    expect(ours.signMessage.mock.calls[1]![0].message.refs).toEqual({ repliesTo: 7 });

    const other = await openTalk();
    await other.buyer.client.sendOffer(JOB_ID, proposal("8"));
    await other.buyer.client.receive(packetOf((await other.buyer.record()).channelId, seller, "counter", 5, { amount: "9" }));
    await other.buyer.client.sendReject(JOB_ID);
    expect(other.buyer.signMessage.mock.calls[1]![0].message.refs).toEqual({ repliesTo: 5 });
  });

  test("abort saved earlier without refs is re-sent with its exact saved bytes", async () => {
    const sent: RfqLifecyclePacket<NegotiationSignature>[] = [];
    const reconciled: RfqLifecyclePacket<NegotiationSignature>[] = [];
    const { buyer: ours, seller: theirs } = await openTalk({ hosted: false,
      seller: {
        transport: {
          publish: async (packet) => {
            sent.push(packet);
            return { disposition: "indeterminate", reason: "lost" };
          },
          reconcile: async (packet) => {
            reconciled.push(packet);
            return { disposition: "indeterminate", reason: "lost" };
          },
        },
      },
    });
    await ours.client.sendOffer(JOB_ID, proposal("8"));
    await theirs.deliver();
    const record = await theirs.record();
    const legacyAbort = {
      canonicalChannelMessageVersion: "1" as const,
      channelId: record.channelId,
      sequence: 101,
      sender: seller.claim,
      sentAt: NOW + 10,
      type: "abort" as const,
      body: { rfqBodyVersion: "1" as const, reason: "withdrawn" as const },
    };
    const legacyDraftRecord: DurableRfqLifecycleRecord<NegotiationSignature> = {
      ...structuredClone(record),
      revision: record.revision + 1,
      numberGiven: 101,
      draft: legacyAbort,
    };
    expect(durableRfqLifecycleRecordViolation(legacyDraftRecord)).toBeNull();
    expect((await theirs.options.store.compareAndSwap("seller", JOB_ID, record.revision, legacyDraftRecord)).status).toBe("written");

    const restarted = createDurableRfqLifecycleClient({
      ...theirs.options,
      signChannelMessage: channelSigner(seller),
    });
    const resumed = await restarted.resumeOutbox(JOB_ID);
    expect(resumed.status).toBe("indeterminate");
    expect(sent).toHaveLength(1);
    const packet = sent[0]!;
    if (packet.kind !== "turn") throw new Error("expected turn packet");
    const sentDecoded = JSON.parse(Buffer.from(packet.message, "base64url").toString("utf8")) as Record<string, unknown>;
    expect(sentDecoded).not.toHaveProperty("refs");
    expect(sentDecoded.sequence).toBe(101);
    expect(sentDecoded.sentAt).toBe(NOW + 10);
    // Re-calling resumeOutbox / sendAbort re-drives the exact same saved signed bytes.
    await restarted.resumeOutbox(JOB_ID);
    expect(reconciled).toHaveLength(1);
    expect(reconciled[0]).toEqual(sent[0]);
    await restarted.sendAbort(JOB_ID, "withdrawn");
    expect(reconciled).toHaveLength(2);
    expect(reconciled[1]).toEqual(sent[0]);
  });
});

describe("a saved open negotiation with an implicit reply", () => {
  async function restart(role: "buyer" | "seller") {
    let now = NOW;
    const talk = await openTalk({ nowMs: () => now });
    await talk.buyer.client.sendOffer(JOB_ID, proposal("8"));
    await talk.seller.deliver();
    const side = talk[role];
    const prior = await side.record();
    const { channelId, session } = prior;
    const bytes = message(channelId, seller, "counter", 2, { amount: "9" });
    const read = readNegotiationMessage(bytes, channelId, negotiationMembers(session));
    if (read.decision !== "pass") throw new Error(read.code);
    const next: DurableRfqLifecycleRecord<NegotiationSignature> = {
      ...prior, revision: prior.revision + 1,
      session: {
        ...session, turnCount: 2, lastSequence: 2, lastMessageHash: read.messageHash, expectedSender: buyer.claim,
        standingProposal: { ...proposal("9"), sequence: 2, proposer: seller.claim },
      },
      transcript: [...prior.transcript, {
        sequence: 2, messageHash: read.messageHash, message: Buffer.from(bytes).toString("base64url"),
      }],
    };
    const saved = await side.options.store.compareAndSwap(role, JOB_ID, prior.revision, next);
    expect(saved.status).toBe("written");
    const client = createDurableRfqLifecycleClient(side.options);
    expect(await client.getStatus(JOB_ID)).toMatchObject({ status: "ok", record: next });
    return { ...side, client, channelId, expire() { now += session.timeoutMs + 30_001; } };
  }

  test("refuses new peer turns without a write and allows a peer rejection", async () => {
    const side = await restart("seller");
    const before = await side.record();
    for (const packet of [
      packetOf(side.channelId, buyer, "accept", 3, { acceptedSequence: 2 }),
      packetOf(side.channelId, buyer, "accept", 3, { acceptedSequence: 2, repliesTo: 2 }),
      packetOf(side.channelId, buyer, "counter", 3, { amount: "8", repliesTo: 2 }),
    ]) {
      expect(await side.client.receive(packet)).toMatchObject({ status: "rejected", code: "negotiation.talk_legacy" });
      expect(await side.record()).toStrictEqual(before);
    }
    const rejected = await side.client.receive(packetOf(side.channelId, buyer, "reject", 3));
    expect(rejected).toMatchObject({ status: "ready", record: { session: { status: "rejected" } } });
  });

  test("offers no price turn to the policy or signer and permits a local decline", async () => {
    const side = await restart("buyer");
    const before = await side.record();
    const policy = vi.fn(() => ({ action: "accept" as const }));
    const refusal = { status: "rejected", code: "negotiation.talk_legacy" };
    expect(await side.client.respond(JOB_ID, policy)).toMatchObject(refusal);
    expect(policy).not.toHaveBeenCalled();
    expect(await side.client.sendAccept(JOB_ID)).toMatchObject(refusal);
    expect(await side.client.sendCounter(JOB_ID, proposal("8"))).toMatchObject(refusal);
    expect(side.signMessage).toHaveBeenCalledTimes(1);
    expect(await side.record()).toStrictEqual(before);
    expect(await side.client.sendReject(JOB_ID)).toMatchObject({ status: "ready", record: { session: { status: "rejected" } } });
  });

  test("allows an abort or expiry and leaves a pending acceptance unsigned", async () => {
    const side = await restart("buyer");
    const before = await side.record();
    const saved = await side.options.store.compareAndSwap("buyer", JOB_ID, before.revision, {
      ...before, revision: before.revision + 1, numberGiven: 3,
      draft: {
        canonicalChannelMessageVersion: "1", channelId: side.channelId, sequence: 3, sender: buyer.claim, sentAt: NOW,
        type: "accept", body: { rfqBodyVersion: "1", acceptedSequence: 2 }, refs: { repliesTo: 2 },
      },
    });
    expect(saved.status).toBe("written");
    expect(await side.client.resumeOutbox(JOB_ID)).toMatchObject({ status: "rejected", code: "negotiation.talk_legacy" });
    expect(side.signMessage).toHaveBeenCalledTimes(1);
    expect(await side.client.sendAbort(JOB_ID)).toMatchObject({ status: "ready", record: { session: { status: "aborted" } } });
    const other = await restart("seller");
    other.expire();
    expect(await other.client.getStatus(JOB_ID)).toMatchObject({ status: "ok", record: { session: { status: "timed-out" } } });
  });
});

describe("received refs.repliesTo", () => {
  test("a failed accept leaves the talk open, a valid one accepts it, and both end when the wait is over", async () => {
    for (const accepted of [false, true]) {
      let now = NOW;
      const { buyer: ours } = await openTalk({ nowMs: () => now });
      await ours.client.sendOffer(JOB_ID, proposal("8"));
      const { channelId } = await ours.record();
      await ours.client.receive(packetOf(channelId, seller, "accept", 2, { acceptedSequence: 1 }));
      if (accepted) {
        await ours.client.receive(packetOf(channelId, seller, "accept", 4, { acceptedSequence: 1, repliesTo: 1 }));
      }
      const before = await ours.record();
      expect(before.session.status).toBe(accepted ? "accepted" : "open");
      now += before.session.timeoutMs + 30_001;
      await ours.client.getStatus(JOB_ID);
      expect((await ours.record()).session.status).toBe("timed-out");
    }
  });

  test("a peer naming the standing counter only in refs uses a turn and still owes the answer", async () => {
    const side = await sessionTalk();
    await side.say(buyer, "offer", 1, { amount: "8" });
    await side.say(seller, "counter", 2, { amount: "9", repliesTo: 1 });
    const standing = side.state().standingProposal;
    expect(turnRefusal(side.state(), {
      sender: buyer.claim, type: "accept", sequence: 3, refs: { repliesTo: 2 },
      body: { rfqBodyVersion: "1", acceptedSequence: 1 },
    }, false)).toBe("negotiation.price_mismatch");
    const result = await side.say(buyer, "accept", 3, { acceptedSequence: 1, repliesTo: 2 });
    expect(result.decision).toBe("pass");
    expect(side.state()).toMatchObject({
      status: "open", turnCount: 3, failedAccepts: 1, lastSequence: 3,
      expectedSender: buyer.claim, standingProposal: standing,
    });
    expect(side.state().agreed).toBeUndefined();
    await side.say(buyer, "accept", 4, { acceptedSequence: 2, repliesTo: 2 });
    expect(side.state()).toMatchObject({ status: "accepted", turnCount: 3, agreed: { amount: "9" } });
  });

  test("vector counter-without-replies-to: gives no terms, counts as a turn, and cannot be accepted", async () => {
    const side = await sessionTalk();
    await side.say(buyer, "offer", 1, { amount: "8.99" });
    const res = await side.say(seller, "counter", 2, { amount: "10.99" });
    expect(res.decision).toBe("pass");
    expect(side.state()).toMatchObject({ status: "open", turnCount: 2, lastSequence: 2 });
    expect(side.state().standingProposal).toBeUndefined();
    expect(rfqSessionCheckpointHash(side.state())).toMatch(/^[0-9a-f]{64}$/);

    const acc = await side.say(buyer, "accept", 3, { acceptedSequence: 2, repliesTo: 2 });
    expect(acc.decision).toBe("pass");
    expect(side.state()).toMatchObject({ status: "open", turnCount: 3, failedAccepts: 1, lastSequence: 3 });
    expect(side.state().agreed).toBeUndefined();
    expect(side.state().standingProposal).toBeUndefined();
  });

  test("vector counter-with-other-replies-to: gives no terms, counts as a turn, and cannot be accepted", async () => {
    const side = await sessionTalk();
    await side.say(buyer, "offer", 1, { amount: "8.99" });
    await side.say(seller, "counter", 2, { amount: "10.99", repliesTo: 1 });
    const res = await side.say(buyer, "counter", 3, { amount: "9.5", repliesTo: 1 });
    expect(res.decision).toBe("pass");
    expect(side.state()).toMatchObject({ status: "open", turnCount: 3, lastSequence: 3 });
    expect(side.state().standingProposal).toBeUndefined();

    const acc = await side.say(seller, "accept", 4, { acceptedSequence: 3, repliesTo: 3 });
    expect(acc.decision).toBe("pass");
    expect(side.state()).toMatchObject({ status: "open", turnCount: 4, failedAccepts: 1, lastSequence: 4 });
    expect(side.state().agreed).toBeUndefined();
  });

  test("vector accept-with-other-replies-to: settles nothing and counts as a turn", async () => {
    const side = await sessionTalk();
    await side.say(buyer, "offer", 1, { amount: "8.99" });
    await side.say(seller, "counter", 2, { amount: "10.99", repliesTo: 1 });
    const res = await side.say(buyer, "accept", 3, { acceptedSequence: 2, repliesTo: 1 });
    expect(res.decision).toBe("pass");
    expect(side.state()).toMatchObject({ status: "open", turnCount: 3, failedAccepts: 1, lastSequence: 3 });
    expect(side.state().agreed).toBeUndefined();
  });

  test("received accept without refs settles nothing and counts as a turn", async () => {
    const side = await sessionTalk();
    await side.say(buyer, "offer", 1, { amount: "8" });
    await side.say(seller, "counter", 2, { amount: "9", repliesTo: 1 });
    const res = await side.say(buyer, "accept", 3, { acceptedSequence: 2 });
    expect(res.decision).toBe("pass");
    expect(side.state()).toMatchObject({ status: "open", turnCount: 3, failedAccepts: 1, lastSequence: 3 });
    expect(side.state().agreed).toBeUndefined();
  });

  test("received reject and abort without refs or with wrong refs end the talk", async () => {
    for (const [kind, fields] of [
      ["reject", {}],
      ["reject", { repliesTo: 1 }],
      ["abort", {}],
      ["abort", { repliesTo: 1 }],
    ] as const) {
      const side = await sessionTalk();
      await side.say(buyer, "offer", 1, { amount: "8" });
      await side.say(seller, "counter", 2, { amount: "9", repliesTo: 1 });
      const res = await side.say(buyer, kind, 3, { reason: "unspecified", ...fields });
      expect(res.decision).toBe("pass");
      expect(side.state().status).toBe(kind === "reject" ? "rejected" : "aborted");
      expect(side.state().turnCount).toBe(2);
    }
  });

  test("turn limit is reached by a counter or accept without matching refs", async () => {
    const viaCounter = await sessionTalk({ maxTurns: 2 });
    await viaCounter.say(buyer, "offer", 1, { amount: "8" });
    await viaCounter.say(seller, "counter", 2, { amount: "9" });
    expect(viaCounter.state()).toMatchObject({ status: "open", turnCount: 2 });
    expect(viaCounter.state().standingProposal).toBeUndefined();
    await viaCounter.say(buyer, "counter", 3, { amount: "8.5", repliesTo: 2 });
    expect(viaCounter.state()).toMatchObject({ status: "max-turns", turnCount: 3 });

    const viaAccept = await sessionTalk({ maxTurns: 2 });
    await viaAccept.say(buyer, "offer", 1, { amount: "8" });
    await viaAccept.say(seller, "counter", 2, { amount: "9", repliesTo: 1 });
    await viaAccept.say(buyer, "accept", 3, { acceptedSequence: 2 });
    expect(viaAccept.state()).toMatchObject({ status: "max-turns", turnCount: 3 });
  });

  test("failed turns and turn limit behave identically after a restart", async () => {
    const { buyer: ours } = await openTalk({ parameters: { maxTurns: 2 } });
    await ours.client.sendOffer(JOB_ID, proposal("8"));
    const { channelId } = await ours.record();

    // Receive a counter without refs.repliesTo: counts as turn 2, gives no terms.
    const badCounter = packetOf(channelId, seller, "counter", 2, { amount: "9" });
    const received = await ours.client.receive(badCounter);
    expect(received.status).toBe("ready");
    expect((await ours.record()).session).toMatchObject({ status: "open", turnCount: 2 });
    expect((await ours.record()).session.standingProposal).toBeUndefined();
    expect(durableRfqLifecycleRecordViolation(await ours.record())).toBeNull();

    // Restart over the same store and verify state, that accept is refused, and abort names sequence 2.
    const restarted = createDurableRfqLifecycleClient(ours.options);
    const loaded = await ours.options.store.load("buyer", JOB_ID);
    expect(loaded.status).toBe("ok");
    if (loaded.status === "ok") {
      expect(loaded.record.session).toMatchObject({ status: "open", turnCount: 2 });
      expect(loaded.record.session.standingProposal).toBeUndefined();
    }
    expect(await restarted.sendAccept(JOB_ID)).toMatchObject({
      status: "rejected",
      code: "negotiation.price_mismatch",
    });
    expect(ours.signMessage).toHaveBeenCalledTimes(1);
    await restarted.sendAbort(JOB_ID, "withdrawn");
    expect(ours.signMessage.mock.calls[1]![0].message.refs).toEqual({ repliesTo: 2 });

    // Also verify max-turns reached after restart via an accept with wrong repliesTo.
    const second = await openTalk({ parameters: { maxTurns: 2 } });
    await second.buyer.client.sendOffer(JOB_ID, proposal("8"));
    await second.seller.deliver();
    await second.seller.client.sendCounter(JOB_ID, proposal("9"));
    await second.buyer.deliver();
    const restartedSeller = createDurableRfqLifecycleClient(second.seller.options);
    const wrongAccept = packetOf((await second.seller.record()).channelId, buyer, "accept", 3, { acceptedSequence: 2, repliesTo: 1 });
    expect((await restartedSeller.receive(wrongAccept)).status).toBe("ready");
    expect((await second.seller.record()).session).toMatchObject({ status: "max-turns", turnCount: 3 });
    expect(durableRfqLifecycleRecordViolation(await second.seller.record())).toBeNull();
  });

  test("replays a counter without terms before a new proposal and acceptance", async () => {
    const { buyer: ours } = await openTalk();
    const { channelId } = await ours.record();
    await ours.client.sendOffer(JOB_ID, proposal("8"));
    const failed = packetOf(channelId, seller, "counter", 2, { amount: "20" });
    expect(await ours.client.receive(failed)).toMatchObject({ status: "ready" });
    expect((await ours.record()).session.standingProposal).toBeUndefined();
    await ours.client.sendCounter(JOB_ID, proposal("9"));
    expect(ours.signMessage.mock.calls[1]![0].message.refs).toEqual({ repliesTo: 2 });
    await ours.client.receive(packetOf(channelId, seller, "accept", 5, { acceptedSequence: 3, repliesTo: 3 }));
    const record = await ours.record();
    expect(record.session).toMatchObject({ status: "accepted", turnCount: 3 });
    const input = await transcriptInput(record);
    expect(await prepareRfqTranscript(input, () => "pass")).toMatchObject({
      decision: "pass", transcript: { messages: input.messages },
    });
    for (const change of [
      { refs: { repliesTo: 1 } }, { refs: { repliesTo: 2 } }, { sender: buyer.claim },
      { body: { rfqBodyVersion: "1", price: { amount: "bad", currency: "DEM" } } },
    ]) {
      const messages = [...input.messages];
      messages[1] = { ...messages[1], ...change };
      expect(await prepareRfqTranscript({ ...input, messages }, () => "pass")).toMatchObject({ decision: "fail" });
    }
  });

  test("replays failed accepts from the same sender through the final allowed answer", async () => {
    const { buyer: ours } = await openTalk();
    const { channelId } = await ours.record();
    await ours.client.sendOffer(JOB_ID, proposal("8"));
    for (const sequence of [2, 4, 6, 8]) {
      const packet = packetOf(channelId, seller, "accept", sequence, {
        acceptedSequence: 1, ...(sequence === 8 ? { repliesTo: 1 } : {}),
      });
      expect(await ours.client.receive(packet)).toMatchObject({ status: "ready" });
    }
    const record = await ours.record();
    expect(record.session).toMatchObject({ status: "accepted", failedAccepts: 3, turnCount: 4 });
    const input = await transcriptInput(record);
    expect(await prepareRfqTranscript(input, () => "pass")).toMatchObject({ decision: "pass" });
    const messages = [...input.messages];
    messages[1] = { ...messages[1], refs: { repliesTo: 1 } };
    expect(await prepareRfqTranscript({ ...input, messages }, () => "pass")).toMatchObject({
      decision: "fail", code: "rfq.transcript_invalid",
    });
    const session = { ...record.session, failedAccepts: 1 };
    expect(durableRfqLifecycleRecordViolation({ ...record, session })).not.toBeNull();
    // validateStoredState rejects standing.sequence < proposals before replay.
    expect(await prepareRfqTranscript({ ...input, session }, () => "pass")).toEqual({
      decision: "error",
      reason: "RFQ transcript input is malformed",
    });
  });

  test("earlier saved record with missing refs on accepted counter/accept still loads after restart", async () => {
    const { seller: theirs } = await openTalk();
    const base = await theirs.record();
    const { channelId } = base;
    const member = (claim: string): NegotiationMember => ({
      claim,
      keyType: "ed25519",
      publicKey: Buffer.from(claim.slice(-64), "hex"),
    });
    const members: [NegotiationMember, NegotiationMember] = [member(buyer.claim), member(seller.claim)];

    const offerBytes = message(channelId, buyer, "offer", 1, { amount: "8" });
    const counterBytes = message(channelId, seller, "counter", 2, { amount: "9" });
    const acceptBytes = message(channelId, buyer, "accept", 3, { acceptedSequence: 2 });
    const r1 = readNegotiationMessage(offerBytes, channelId, members);
    const r2 = readNegotiationMessage(counterBytes, channelId, members);
    const r3 = readNegotiationMessage(acceptBytes, channelId, members);
    if (r1.decision !== "pass" || r2.decision !== "pass" || r3.decision !== "pass") {
      throw new Error("fixture message failed");
    }

    const legacyRecord: DurableRfqLifecycleRecord<NegotiationSignature> = {
      ...structuredClone(base),
      revision: base.revision + 1,
      session: {
        ...base.session,
        status: "accepted",
        turnCount: 2,
        lastSequence: 3,
        lastMessageHash: r3.messageHash,
        expectedSender: buyer.claim,
        standingProposal: {
          rfqProposalVersion: "1",
          price: { amount: "9", currency: "DEM" },
          sequence: 2,
          proposer: seller.claim,
        },
        agreed: { amount: "9", currency: "DEM", sequence: 3, messageHash: r3.messageHash },
      },
      transcript: [
        { sequence: 1, messageHash: r1.messageHash, message: Buffer.from(offerBytes).toString("base64url") },
        { sequence: 2, messageHash: r2.messageHash, message: Buffer.from(counterBytes).toString("base64url") },
        { sequence: 3, messageHash: r3.messageHash, message: Buffer.from(acceptBytes).toString("base64url") },
      ],
    };
    expect(durableRfqLifecycleRecordViolation(legacyRecord)).toBeNull();
    expect(await prepareRfqTranscript(await transcriptInput(legacyRecord), () => "pass")).toMatchObject({
      decision: "fail", code: "rfq.transcript_invalid",
    });
  });

  test("prepareRfqTranscript rejects counter or accept without matching refs.repliesTo", async () => {
    const input = openInput();
    const opened = await openRfqSession({ ...input, startedAt: NOW }, () => "pass");
    if (opened.decision !== "pass") throw new Error(opened.reason);
    const { channelId } = opened.state;
    const offerRaw = message(channelId, buyer, "offer", 1, { amount: "8" });
    const counterRaw = message(channelId, seller, "counter", 2, { amount: "9", repliesTo: 1 });
    const acceptRaw = message(channelId, buyer, "accept", 3, { acceptedSequence: 2, repliesTo: 2 });
    let session = opened.state;
    for (const raw of [offerRaw, counterRaw, acceptRaw]) {
      const next = await advanceRfqSession(session, raw, NOW);
      if (next.decision !== "pass") throw new Error(next.reason);
      session = next.state;
    }
    const agreement = await signRfqAgreement(
      deriveRfqAgreement({ session, verifiedListing: input.verifiedListing, buyer: input.buyer, seller: input.seller, generatedAt: NOW }),
      agreementSigner(buyer),
      agreementSigner(seller),
    );
    const offer = JSON.parse(Buffer.from(offerRaw).toString("utf8"));
    const counterNoRefs = JSON.parse(Buffer.from(message(channelId, seller, "counter", 2, { amount: "9" })).toString("utf8"));
    const counterOk = JSON.parse(Buffer.from(counterRaw).toString("utf8"));
    const acceptNoRefs = JSON.parse(Buffer.from(message(channelId, buyer, "accept", 3, { acceptedSequence: 2 })).toString("utf8"));

    expect(
      await prepareRfqTranscript({ session, agreement, messages: [offer, counterNoRefs, JSON.parse(Buffer.from(acceptRaw).toString("utf8"))], generatedAt: NOW }, () => "pass"),
    ).toMatchObject({ decision: "fail", code: "rfq.transcript_invalid", reason: "RFQ transcript proposal body is malformed" });

    expect(
      await prepareRfqTranscript({ session, agreement, messages: [offer, counterOk, acceptNoRefs], generatedAt: NOW }, () => "pass"),
    ).toMatchObject({ decision: "fail", code: "rfq.transcript_invalid", reason: "RFQ transcript acceptance is not exact" });
  });
});
