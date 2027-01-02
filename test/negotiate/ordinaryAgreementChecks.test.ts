import { expect, test, vi } from "vitest";
import { prepareRfqTranscript } from "../../src/negotiate/rfqTranscript.js";
import { agreedTalk, proposalOf, start } from "../support/negotiationConnection.js";
import { JOB_ID, NOW } from "../support/negotiationTalk.js";

test("ordinary receive returns the saved timeout before checking a seller contribution", async () => {
  const { buyer, seller, clock } = await agreedTalk();
  await start(buyer);
  await seller.deliver();
  const packet = (await seller.record()).outbox.at(-1)!.packet;
  expect(packet.kind).toBe("agreement-contribution");
  clock(NOW + 900_001);
  await buyer.client.sendAbort(JOB_ID);
  const record = await buyer.record();
  expect(record.failure?.class).toBe("timeout");
  expect(await buyer.client.receive(packet)).toStrictEqual({
    status: "rejected", reason: "No answer in time.", record,
  });
});

test("ordinary receive returns a saved delivery failure before comparing another proposal", async () => {
  const { buyer, seller, fates } = await agreedTalk();
  await start(buyer);
  fates.seller.push("refused");
  await seller.deliver();
  const record = await seller.record();
  const other = await proposalOf(buyer, NOW + 1);
  expect(record.agreementProposal!.packet.packetId).not.toBe(other.packetId);
  expect(record.failure?.class).toBe("transport");
  expect(await seller.client.receive(other)).toStrictEqual({
    status: "rejected", reason: "the other side refused it", record,
  });
});

test("ordinary review checks the delivery deadline before verifying the buyer again", async () => {
  const verify = vi.fn(() => "valid" as const);
  const { buyer, seller, clock } = await agreedTalk({
    seller: { mayCosign: () => false, verifyAgreementContribution: verify },
  });
  await start(buyer);
  await seller.deliver();
  const record = await seller.record();
  const packet = record.agreementProposal!.packet;
  expect(verify).toHaveBeenCalledOnce();
  verify.mockClear();
  clock(packet.plan.draft.terms.deadline + 1);
  expect(await seller.client.receive(packet)).toMatchObject({
    status: "rejected", code: "negotiation.turn_late", reason: "the time for the delivery in the Agreement is over", record,
  });
  expect(verify).not.toHaveBeenCalled();
  expect(seller.signAgreement).not.toHaveBeenCalled();
});

test("ordinary transcripts reject undefined replies and inherited prices before verifying a turn", async () => {
  const { buyer, seller } = await agreedTalk();
  await start(buyer);
  await seller.deliver();
  const record = await seller.record();
  const messages = record.transcript.map(entry => JSON.parse(Buffer.from(entry.message, "base64url").toString()));
  const verify = vi.fn(() => "pass" as const);
  for (const patch of [
    { refs: { repliesTo: undefined } },
    { body: Object.assign(Object.create({ price: messages[1].body.price }), { rfqBodyVersion: "1" }) },
  ]) {
    expect(await prepareRfqTranscript({
      session: record.session, agreement: record.agreement!.finalized!, generatedAt: NOW,
      messages: messages.map((message, index) => index === 1 ? { ...message, ...patch } : message),
    }, verify)).toStrictEqual({ decision: "error", reason: "RFQ transcript input is malformed" });
    expect(verify).not.toHaveBeenCalled();
  }
});
