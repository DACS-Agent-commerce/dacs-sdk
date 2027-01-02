import { NegotiationMessageError } from "../../src/negotiate/negotiationMessage.js";
import { createDurableRfqLifecycleClient, createInMemoryDurableRfqLifecycleStore, durableRfqLifecycleTransitionViolation,
  readNegotiationMessage, buildNegotiationMessage, type NegotiationSignature } from "../../src/negotiate/index.js";
import { negotiationMembers } from "../../src/negotiate/rfqSession.js";
import { approvalOf } from "../support/negotiationApproval.js";
import { expect, test } from "vitest";
import { agreedTalk, answer, packetOf, start, talk } from "../support/negotiationConnection.js";
import { JOB_ID, NOW, proposal, seller, message, openInput } from "../support/negotiationTalk.js";

test.each([false, true])("seller delivers its contribution through the ordinary transport, retry %s", async retry => {
  const { buyer, seller, sent, fates } = await agreedTalk();
  expect(await start(buyer)).toBe("ready");
  if (retry) fates.seller.push("never arrives");
  await seller.deliver();
  if (retry) expect(await answer(seller.client.resumeOutbox(JOB_ID))).toBe("ready");
  expect(sent.seller.filter(p => p === "agreement-contribution")).toHaveLength(retry ? 2 : 1);
  expect(await answer(buyer.deliver())).toBe("ready");
  const final = (await buyer.record()).agreement?.finalized;
  expect(final?.signatures).toHaveLength(2);
  expect((await seller.record()).agreement?.finalized).toEqual(final);
  expect(seller.signAgreement).toHaveBeenCalledTimes(1);
});

test("a signed reply proves receipt independently of the counter price, including after resume", async () => {
  const { buyer, fates, sent } = await talk();
  fates.buyer.push("never arrives");
  await buyer.client.sendOffer(JOB_ID, proposal("8"));
  const packet = packetOf((await buyer.record()).channelId, seller, "counter", 2, { amount: "50", repliesTo: 1 });
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await answer(buyer.client.receive(packet))).toBe("price_range");
    const record = await buyer.record();
    expect(record.outbox[0]?.state).toBe("acknowledged");
    expect(record.transcript.map(entry => entry.sequence)).toEqual([1]);
    expect(record.inboxPacketIds).toEqual([]);
    await buyer.client.resumeOutbox(JOB_ID);
  }
  expect(buyer.signMessage).toHaveBeenCalledTimes(1);
  expect(sent.buyer).toHaveLength(1);
});

test("a stop supersedes even an absent offer on retry", async () => {
  const { buyer, fates, sent } = await talk();
  fates.buyer.push("never arrives", "never arrives", "never arrives");
  await buyer.client.sendOffer(JOB_ID, proposal("8"));
  await buyer.client.sendAbort(JOB_ID, "withdrawn");
  await buyer.client.sendAbort(JOB_ID, "unspecified");
  expect(await answer(buyer.client.resumeOutbox(JOB_ID))).toBe("ready");
  expect(buyer.signMessage).toHaveBeenCalledTimes(2);
  expect(sent.buyer.map(bytes => JSON.parse(Buffer.from(bytes, "base64url").toString()).type))
    .toEqual(["offer", "abort", "abort", "abort"]);
  expect(new Set(sent.buyer.slice(1)).size).toBe(1);
  expect((await buyer.record()).transcript.map(entry => entry.sequence)).toEqual([101]);
});

  test("a message error from the agreement signer remains a local signing refusal", async () => {
    const { buyer: ours, sent } = await agreedTalk();
    const before = await ours.record(), count = sent.buyer.length;
    const error = new NegotiationMessageError("negotiation.message_too_large");
    ours.signAgreement.mockImplementationOnce(() => { throw error; });
    expect(await ours.client.startAgreement(JOB_ID, approvalOf(before, NOW))).toEqual({
      status: "rejected", reason: error.message, record: before,
    });
    expect(ours.signAgreement).toHaveBeenCalledTimes(1);
    expect(await ours.record()).toEqual(before);
    expect(sent.buyer).toHaveLength(count);
  });


test.each(["publish", "reconcile"])("a bare numbered acknowledgement on %s uses the local clock", async via => {
  const { buyer, at } = await talk({ buyer: { transport: {
    publish: async () => via === "publish" ? { disposition: "acknowledged" } : { disposition: "indeterminate", reason: "waiting" },
    reconcile: async () => ({ disposition: "acknowledged" }),
  } } });
  await buyer.client.sendOffer(JOB_ID, proposal("8"));
  if (via === "reconcile") {
    at.buyer += 300;
    expect(await answer(buyer.client.resumeOutbox(JOB_ID))).toBe("ready");
  }
  expect((await buyer.record()).session).toMatchObject({ turnCount: 1, awaitingSince: at.buyer });
});

test("a legacy ordinary offer survives reopening without another signature", async () => {
  const { buyer, fates } = await talk();
  fates.buyer.push("never arrives");
  await buyer.client.sendOffer(JOB_ID, proposal("8"));
  const before = await buyer.record();
  const old: Record<string, unknown> = { ...before };
  delete old.rules;
  delete old.processedMessages;
  expect(before.rules).toBe("ordinary");
  const store = createInMemoryDurableRfqLifecycleStore<NegotiationSignature>();
  expect(await store.create(old as unknown as typeof before)).toMatchObject({ status: "created" });
  const again = createDurableRfqLifecycleClient({ ...buyer.options, store });
  expect(await answer(again.resumeOutbox(JOB_ID))).toBe("ready");
  expect(buyer.signMessage).toHaveBeenCalledTimes(1);
  const loaded = await store.load("buyer", JOB_ID);
  if (loaded.status !== "ok") throw new Error(loaded.status);
  expect(loaded.record.outbox[0]?.packet).toEqual(before.outbox[0]?.packet);
  expect(loaded.record.transcript).toHaveLength(1);
});

test("a shared store refuses to reopen or change a negotiation under other rules", async () => {
  for (const hosted of [false, true]) {
    const { buyer } = await talk({ hosted });
    const before = await buyer.record();
    expect(before.rules).toBe(hosted ? "hosted" : "ordinary");
    const plain = { ...buyer.options };
    for (const hook of ["firstSubmitted", "firstArrival", "mayConfirmReply", "numberFloor"] as const) delete plain[hook];
    const client = createDurableRfqLifecycleClient(hosted ? plain : {
      ...plain, firstSubmitted: () => NOW, firstArrival: () => NOW, mayConfirmReply: () => true, numberFloor: () => 0,
    });
    expect((await client.open(openInput())).status).not.toBe("ready");
    expect((await client.resumeOutbox(JOB_ID)).status).not.toBe("ready");
    expect(await buyer.record()).toEqual(before);
    expect(durableRfqLifecycleTransitionViolation(before, { ...before, revision: 1, rules: hosted ? "ordinary" : "hosted" })).not.toBeNull();
  }
});

test("an inconsistent acceptance fails both on construction and on authenticated receipt", async () => {
  const { buyer } = await talk();
  const { channelId, session } = await buyer.record();
  const bytes = message(channelId, seller, "accept", 3, { repliesTo: 1, acceptedSequence: 2 });
  const unsigned = JSON.parse(bytes.toString());
  delete unsigned.signature;
  expect(() => buildNegotiationMessage(unsigned)).toThrow();
  expect(readNegotiationMessage(bytes, channelId, negotiationMembers(session))).toMatchObject({ code: "negotiation.message_body" });
  expect(() => buildNegotiationMessage({ ...unsigned, type: "abort", body: { rfqBodyVersion: "1", reason: "withdrawn" } })).toThrow();
});

test("a wrong-turn reject uses the sender and reply checks before ending", async () => {
  const { buyer } = await talk();
  const { channelId } = await buyer.record();
  const reject = (repliesTo: number) => packetOf(channelId, seller, "reject", 3, { repliesTo, reason: "unspecified" });
  expect(await answer(buyer.client.receive(reject(1)))).toBe("turn_not_yours");
  await buyer.client.sendOffer(JOB_ID, proposal("8"));
  expect(await answer(buyer.client.receive(reject(2)))).toBe("turn_reply");
  expect((await buyer.record()).session.status).toBe("open");
});

test("a refused transport and a channel signer exception remain definite refusals", async () => {
  const { buyer, fates } = await talk();
  buyer.signMessage.mockImplementationOnce(() => { throw new Error("declined"); });
  expect(await answer(buyer.client.sendOffer(JOB_ID, proposal("8")))).toBe("rejected: RFQ channel signing failed");
  fates.buyer.push("refused");
  expect(await answer(buyer.client.resumeOutbox(JOB_ID))).toBe("rejected: the other side refused it");
});

test("invalid-message remains an explicit ordinary abort reason", async () => {
  const { buyer } = await talk();
  expect(await answer(buyer.client.sendAbort(JOB_ID, "invalid-message"))).toBe("ready");
  expect((await buyer.record()).session.status).toBe("aborted");
});

test("seller signing can be retried after a local fault", async () => {
  const { buyer, seller, network } = await agreedTalk();
  await start(buyer);
  const packet = network.take(seller.options.agreementSigner.party)!;
  seller.signAgreement.mockImplementationOnce(() => { throw new Error("local refusal"); });
  expect(await answer(seller.client.receive(packet))).toContain("indeterminate:");
  expect(await answer(seller.client.receive(packet))).toBe("ready");
  expect(await answer(buyer.deliver())).toBe("ready");
  expect(seller.signAgreement).toHaveBeenCalledTimes(2);
});
