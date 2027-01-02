import { NegotiationMessageError } from "../../src/negotiate/negotiationMessage.js";
import { describe, expect, test, vi } from "vitest";
import { createDurableRfqLifecycleClient } from "../../src/negotiate/index.js";
import { checkRfqPacketSize } from "../../src/negotiate/rfqPacketSize.js";
import { agreementPacketOf, approvalOf } from "../support/negotiationApproval.js";
import { agreedTalk, answer, proposalOf, start } from "../support/negotiationConnection.js";
import { buyer, JOB_ID, listing, NOW, openInput } from "../support/negotiationTalk.js";
import { GENERATED_AT_SKEW_MS } from "../../src/negotiate/rfqAgreement.js";

describe("the buyer's signature on the Agreement", () => {
  function boundOffer(length: number) {
    const offered = listing();
    const railId = "x402:base-sepolia";
    const selectedRail = { railId, railVersion: 1, parameters: { network: "eip155:84532" } };
    offered.acceptedRails = [selectedRail];
    const payoutBindings = [2, 3, 4, 5].map((phaseIndex) => ({
      railId, phaseIndex, payeeAddress: "a".repeat(length),
    }));
    offered.pipeline.splice(1, 1, { kind: "commit-payee-bound-agreement" },
      ...payoutBindings.map(() => ({ kind: "pay-x402" as const, parameters: { rail: railId } })));
    return { ...openInput(offered), selectedRail, payoutBindings };
  }

  test("an oversized proposal is refused before signing or sending", async () => {
    const { buyer: ours, sent } = await agreedTalk({ input: boundOffer(16 * 1024) });
    const before = await ours.record();
    const count = sent.buyer.length;
    const result = await ours.client.startAgreement(JOB_ID, approvalOf(before, NOW));
    expect(ours.signAgreement).not.toHaveBeenCalled();
    expect(result).toEqual({
      status: "rejected",
      code: "negotiation.message_too_large",
      sentence: "Your Agreement proposal is too long. It wasn't sent.",
      reason: "negotiation message refused: negotiation.message_too_large",
      record: before,
    });
    expect(await ours.record()).toEqual(before);
    expect(sent.buyer).toHaveLength(count);
  });

  test("a fitting aggregate proposal is signed and sent once", { timeout: 30_000 }, async () => {
    const sign = vi.fn(async () => new Uint8Array(64));
    const agreementSigner = { party: buyer.claim, algorithm: "sr1-aggregate" as const, sign };
    const { buyer: ours, sent } = await agreedTalk({ input: boundOffer(13_000), buyer: { agreementSigner } });
    let pending: boolean | undefined;
    sign.mockImplementationOnce(async () => {
      pending = (await ours.record()).proposalPending;
      return new Uint8Array(64);
    });
    expect(await start(ours)).toBe("ready");
    expect(pending).toBe(true);
    expect(await start(ours)).toBe("duplicate");
    expect(sign).toHaveBeenCalledTimes(1);
    expect(sent.buyer.filter(kind => kind === "agreement-proposal")).toHaveLength(1);
    expect((await ours.record()).agreement?.contributions).toHaveLength(1);
  });

  test("the signed aggregate proposal must fit with its packet identifier before saving", { timeout: 30_000 }, async () => {
    let length = 0;
    const sign = vi.fn(() => "A".repeat(length));
    const signer = { party: buyer.claim, algorithm: "sr1-aggregate" as const, sign };
    const { buyer: ours, sent } = await agreedTalk({ input: boundOffer(13_000), buyer: { agreementSigner: signer } });
    const before = await ours.record(), count = sent.buyer.length;
    const sample = await agreementPacketOf(before, "buyer", { ...signer, sign: () => "AA" }, NOW);
    if (sample.kind !== "agreement-proposal") throw new Error("expected a proposal");
    // Find a canonical signature that fits up to the addition of the packet identifier.
    const signature = { ...sample.buyerContribution.signature };
    const packet = { ...sample, buyerContribution: { ...sample.buyerContribution, signature } };
    for (let step = 8192; step >= 4; step /= 2) {
      signature.value = "A".repeat(length + step);
      try {
        checkRfqPacketSize(packet);
        length += step;
      } catch (error) {
        expect(error).toBeInstanceOf(NegotiationMessageError);
      }
    }
    length += 4;
    signature.value = "A".repeat(length);
    const { packetId, ...body } = packet;
    expect(packetId).toBeTruthy();
    checkRfqPacketSize(body);
    const approval = approvalOf(before, NOW);
    const result = await ours.client.startAgreement(JOB_ID, approval);
    const saved = await ours.record();
    const reason = "negotiation message refused: negotiation.message_too_large";
    expect(saved).toEqual({
      ...before, revision: before.revision + 2,
      failure: { failureVersion: "1", class: "proposal", reason, recordedAt: NOW },
    });
    expect(result).toEqual({
      status: "rejected", code: "negotiation.message_too_large",
      sentence: "Your Agreement proposal is too long. It wasn't sent.", reason, record: saved,
    });
    const restarted = createDurableRfqLifecycleClient(ours.options);
    expect(await restarted.startAgreement(JOB_ID, approval)).toEqual(result);
    expect(await restarted.resumeOutbox(JOB_ID)).toEqual(result);
    expect(await ours.record()).toEqual(saved);
    expect(sign).toHaveBeenCalledTimes(1);
    expect(sent.buyer).toHaveLength(count);
  });

});

test.each([-1, 1])("seller refuses a proposal outside its clock window (%i)", async direction => {
  const { buyer, seller, at } = await agreedTalk();
  const packet = await proposalOf(buyer, NOW + GENERATED_AT_SKEW_MS + 1);
  if (direction === -1) at.seller += 2 * (GENERATED_AT_SKEW_MS + 1);
  const before = await seller.record();
  expect(await answer(seller.client.receive(packet))).toBe("rejected: RFQ agreement generation time is too far from this side's clock");
  expect(await seller.record()).toEqual(before);
  expect(seller.signAgreement).not.toHaveBeenCalled();
});
