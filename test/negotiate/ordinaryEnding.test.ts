import "../wire/private/revision.js";
import { describe, expect, test, vi } from "vitest";

import {
  createDurableRfqLifecycleClient,
  type DurableRfqLifecycleTransport,
  type NegotiationSignature,
} from "../../src/negotiate/index.js";
import { approvalOf } from "../support/negotiationApproval.js";
import { agreedTalk, answer, start, status, talk, type Side } from "../support/negotiationConnection.js";
import { JOB_ID, NOW, buyer, listing, openInput, proposal } from "../support/negotiationTalk.js";

/** The talk's 900 seconds from the accept, and the 30 seconds of the buyer's last read. */
const LIMIT = NOW + 930_000;
const REFUSED = "The transport reported that delivery was refused.";
const NO_ANSWER = "No answer in time.";

describe("a buyer who has signed the Agreement", () => {
  /** Without a way, no packet of the buyer reaches the seller. "kept" is confirmed and never answered. */
  type Way = "none" | "kept" | "answered" | "refused";

  /** The buyer has signed at NOW. An answered packet gets what the seller's client says to it. */
  async function signed(way: Way, validFor = 100_000_000) {
    const now: { way: Way; yes: boolean } = { way: "answered", yes: false };
    let theirs: Side;
    const deliver: DurableRfqLifecycleTransport<NegotiationSignature>["publish"] = async (packet) => {
      if (now.way === "refused") return { disposition: "rejected", reason: "Payment sent. ".repeat(80_000) };
      if (now.way === "none") return { disposition: "indeterminate", reason: "no answer" };
      if (now.way === "kept") return { disposition: "acknowledged" };
      const result = await theirs.client.receive(packet);
      if (!("reason" in result)) return { disposition: "acknowledged" };
      return { disposition: result.status === "rejected" ? "rejected" : "indeterminate", reason: result.reason };
    };
    const opened = await talk({ hosted: false,
      offered: {
        ...listing(),
        terms: { deadlineSecAfterCommit: 7_200 },
        validity: { notBefore: NOW - 10_000, notAfter: NOW + validFor },
      },
      buyer: { transport: { publish: deliver, reconcile: deliver } },
      seller: { mayCosign: () => now.yes },
    });
    theirs = opened.seller;
    const ours = opened.buyer;
    await ours.client.sendOffer(JOB_ID, proposal("8"));
    await opened.countered();
    await ours.client.sendAccept(JOB_ID);
    now.way = way;
    const started = await ours.client.startAgreement(JOB_ID, approvalOf(await ours.record(), NOW));
    return { ...opened, now, started };
  }

  /** After a restart the same record is there, nothing is signed or sent again, and it says why the wait ended. */
  async function endsWith({ buyer: ours }: Awaited<ReturnType<typeof signed>>, failure: { class: string; reason: string }) {
    const signatures = ours.signAgreement.mock.calls.length;
    const ended = await ours.record();
    expect(ended.failure).toMatchObject(failure);
    expect(ended.session.status).toBe("accepted");
    expect(ended.agreement?.contributions).toHaveLength(1);
    expect(ended.agreement?.finalized).toBeUndefined();
    const restarted = createDurableRfqLifecycleClient(ours.options);
    expect(await restarted.getStatus(JOB_ID)).toEqual({ status: "ok", record: ended });
    expect(await restarted.resumeOutbox(JOB_ID)).toEqual({ status: "rejected", reason: failure.reason, record: ended });
    expect(await answer(restarted.startAgreement(JOB_ID, approvalOf(ended, NOW)))).toBe(`rejected: ${failure.reason}`);
    expect(await ours.record()).toEqual(ended);
    expect(ours.signAgreement).toHaveBeenCalledTimes(signatures);
  }

  /** The buyer negotiates another purchase with the same stores, up to both signatures. */
  async function buysAnew({ buyer: ours, seller: theirs, network, now, at }: Awaited<ReturnType<typeof signed>>) {
    const before = await ours.record();
    const jobId = "01KD9Q0V3M0000000000000002";
    const input = { ...openInput(), jobId, buyerNonce: "3".repeat(64), sellerNonce: "4".repeat(64) };
    const restarted = createDurableRfqLifecycleClient(ours.options);
    while (network.take(buyer.claim) !== undefined);
    Object.assign(now, { way: "answered", yes: true });
    for (const client of [restarted, theirs.client]) expect((await client.open(input)).status).toBe("ready");
    expect(await answer(restarted.sendOffer(jobId, proposal("9")))).toBe("ready");
    expect(await answer(theirs.client.sendAccept(jobId))).toBe("ready");
    expect(await answer(restarted.receive(network.take(buyer.claim)))).toBe("ready");
    const agreed = await restarted.getStatus(jobId);
    if (agreed.status !== "ok") throw new Error(agreed.status);
    expect(await answer(restarted.startAgreement(jobId, approvalOf(agreed.record, at.buyer)))).toBe("ready");
    expect(await answer(restarted.receive(network.take(buyer.claim)))).toBe("ready");
    const bought = await restarted.getStatus(jobId);
    expect(bought.status === "ok" && bought.record.agreement?.finalized?.signatures).toHaveLength(2);
    expect(await ours.record()).toEqual(before);
  }

  test.each<Way>(["none", "kept"])("waits for a silent seller until the time limit of the talk (way: %s)", { timeout: 30_000 }, async (way) => {
    const opened = await signed(way);
    const { buyer: ours } = opened;
    const waits = await ours.record();
    opened.clock(LIMIT);
    expect(await status(ours)).toBe("accepted");
    expect(await ours.record()).toEqual(waits);
    opened.clock(LIMIT + 1);
    expect(await status(ours)).toBe("accepted");
    expect(await ours.record()).toMatchObject({ session: waits.session, agreement: waits.agreement });
    await endsWith(opened, { class: "timeout", reason: NO_ANSWER });
    await buysAnew(opened);
  });

  test("learns that the seller refuses", { timeout: 30_000 }, async () => {
    const opened = await signed("answered");
    const { buyer: ours, seller: theirs } = opened;
    expect(await answer(theirs.client.sendAbort(JOB_ID))).toBe("ready");
    expect(await status(theirs)).toBe("aborted");
    expect(await answer(ours.deliver())).toBe("talk_accepted");
    expect((await ours.client.resumeOutbox(JOB_ID)).status).toBe("rejected");
    await endsWith(opened, { class: "transport", reason: REFUSED });
    opened.clock(LIMIT + 1);
    await endsWith(opened, { class: "transport", reason: REFUSED });
    await buysAnew(opened);
  });

});

describe("an Agreement with both signatures", () => {
  const refusing = () => {
    const publish = vi.fn(async () => ({ disposition: "rejected" as const, reason: "the other side refused it" }));
    return { publish, reconcile: publish };
  };

  test("confirms the buyer's proposal, whose receipt nobody asks for again", async () => {
    const { buyer: ours, seller: theirs, fates } = await agreedTalk({ hosted: false });
    fates.buyer.push("answer lost");
    expect(await start(ours)).toBe("indeterminate: The transport could not confirm delivery.");
    expect(await answer(theirs.deliver())).toBe("ready");
    expect(await answer(ours.deliver())).toBe("ready");
    const signed = await ours.record();
    expect(signed.agreement?.finalized?.signatures).toHaveLength(2);
    expect(signed.outbox.at(-1)).toMatchObject({ packet: { kind: "agreement-proposal" }, state: "acknowledged" });
    expect(signed.outbox.at(-1)?.reason).toBeUndefined();
    const transport = refusing();
    const restarted = createDurableRfqLifecycleClient({ ...ours.options, transport });
    expect(await restarted.resumeOutbox(JOB_ID)).toEqual({ status: "ready", record: signed });
    expect(transport.publish).toHaveBeenCalledTimes(0);
  });

  test("has no failure when the seller's packet is refused, and the packet goes out again", { timeout: 30_000 }, async () => {
    const { buyer: ours, seller: theirs, fates } = await agreedTalk({ hosted: false });
    expect(await start(ours)).toBe("ready");
    fates.seller.push("refused");
    const unconfirmed = "indeterminate: The transport could not confirm delivery.";
    expect(await answer(theirs.deliver())).toBe(unconfirmed);
    const restarted = createDurableRfqLifecycleClient({ ...theirs.options, transport: refusing() });
    expect(await answer(restarted.resumeOutbox(JOB_ID))).toBe(unconfirmed);
    const signed = await theirs.record();
    expect(signed.agreement?.finalized?.signatures).toHaveLength(2);
    expect(signed.outbox.at(-1)?.state).toBe("indeterminate");
    expect(signed.failure).toBeUndefined();
    expect(await answer(theirs.client.resumeOutbox(JOB_ID))).toBe("ready");
    expect(await answer(ours.deliver())).toBe("ready");
    expect((await ours.record()).agreement?.finalized).toEqual(signed.agreement?.finalized);
    expect(theirs.signAgreement).toHaveBeenCalledTimes(1);
  });
});

test("two-sided buyer has the final read after an unconfirmed offer", async () => {
  const { buyer, fates, clock } = await talk({ hosted: false });
  clock(NOW + 800_000);
  fates.buyer.push("never arrives");
  await buyer.client.sendOffer(JOB_ID, proposal("8"));
  clock(NOW + 1_730_000);
  expect(await status(buyer)).toBe("open");
  clock(NOW + 1_730_001);
  expect(await status(buyer)).toBe("timed-out");
});
