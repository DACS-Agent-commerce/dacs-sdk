import "../wire/private/revision.js";
import { describe, expect, test, vi } from "vitest";

import {
  createDurableRfqLifecycleClient,
  type DurableRfqLifecycleTransport,
  type NegotiationSignature,
} from "../../src/negotiate/index.js";
import { endingClass } from "../../src/negotiate/durableRfqLifecycle.js";
import { approvalOf } from "../support/negotiationApproval.js";
import { agreedTalk, answer, directTalk, packetOf, start, status, talk, type Side } from "../support/negotiationConnection.js";
import { JOB_ID, NOW, buyer, listing, openInput, proposal, seller } from "../support/negotiationTalk.js";

const MINUTE = 60_000;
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
    const opened = await talk({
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

  test.each<Way>(["none", "kept"])("waits for a silent seller until the time limit of the talk (way: %s)", async (way) => {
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

  test("asks again while the seller decides, and gets the seller's yes", async () => {
    const opened = await signed("answered");
    const { buyer: ours, started, now } = opened;
    expect(started).toMatchObject({ status: "indeterminate", reason: "The transport could not confirm delivery." });
    opened.clock(NOW + 14 * MINUTE);
    expect((await ours.client.resumeOutbox(JOB_ID)).status).toBe("indeterminate");
    expect((await ours.record()).failure).toBeUndefined();
    now.yes = true;
    expect((await ours.client.resumeOutbox(JOB_ID)).status).toBe("ready");
    expect(await answer(ours.deliver())).toBe("ready");
    const signedByBoth = await ours.record();
    expect(signedByBoth.agreement?.finalized?.signatures).toHaveLength(2);
    // An Agreement with both signatures waits for nothing more.
    opened.clock(LIMIT + 1);
    expect(await status(ours)).toBe("accepted");
    expect(await ours.record()).toEqual(signedByBoth);
  });

  test("keeps local delivery sentences through reconciliation and restart", async () => {
    const opened = await signed("none");
    const { buyer: ours, started, now } = opened;
    const pending = "The transport could not confirm delivery.";
    expect(started).toMatchObject({ status: "indeterminate", reason: pending });
    expect((await ours.record()).outbox.at(-1)?.reason).toBe(pending);
    now.way = "refused";
    const result = await ours.client.resumeOutbox(JOB_ID);
    expect(result).toMatchObject({ status: "rejected", reason: REFUSED });
    const saved = await ours.record();
    expect(saved.outbox.at(-1)?.reason).toBe(REFUSED);
    expect(JSON.stringify(saved)).not.toContain("Payment sent.");
    await endsWith(opened, { class: "transport", reason: REFUSED });
  });

  test("learns that the seller refuses", async () => {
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

  test("refuses the seller's stop, and no path of the seller signs after it", async () => {
    const decision = { yes: false };
    const mayCosign = vi.fn(() => decision.yes);
    const { buyer: ours, seller: theirs, agreed } = await directTalk({ seller: { mayCosign } });
    await agreed();
    const started = await ours.client.startAgreement(JOB_ID, approvalOf(await ours.record(), NOW));
    expect(started.status).toBe("indeterminate");
    const { packet } = (await theirs.record()).agreementProposal!;

    expect(await answer(theirs.client.sendAbort(JOB_ID))).toBe(`rejected: ${REFUSED}`);
    expect((await ours.record()).session.status).toBe("accepted");
    const stopped = await theirs.record();
    expect(stopped.session).toMatchObject({ status: "aborted", terminalReason: "Seller ended the negotiation." });
    expect(stopped.outbox.at(-1)?.state).toBe("rejected");
    expect(endingClass(stopped)).toBeNull();

    // From here on the seller's rules would say yes.
    decision.yes = true;
    const restarted = createDurableRfqLifecycleClient(theirs.options);
    for (const client of [theirs.client, restarted]) {
      await client.resumeOutbox(JOB_ID);
      expect(await answer(client.receive(packet))).toBe("talk_ended");
    }
    for (const client of [ours.client, createDurableRfqLifecycleClient(ours.options)]) {
      expect(await answer(client.resumeOutbox(JOB_ID))).toBe(`rejected: ${REFUSED}`);
    }
    expect((await ours.record()).failure?.class).toBe("transport");
    expect(mayCosign).toHaveBeenCalledTimes(1);
    expect(theirs.signAgreement).toHaveBeenCalledTimes(0);
    expect(await theirs.record()).toEqual(stopped);
  });

  test("learns that the seller's yes came too late", async () => {
    const opened = await signed("answered", 12 * MINUTE);
    opened.clock(NOW + 12 * MINUTE + 1);
    opened.now.yes = true;
    expect((await opened.buyer.client.resumeOutbox(JOB_ID)).status).toBe("rejected");
    expect(opened.seller.signAgreement).toHaveBeenCalledTimes(0);
    await endsWith(opened, { class: "transport", reason: REFUSED });
  });

  test.each([[LIMIT, "ready", 2], [LIMIT + 1, "turn_late", 1]])(
    "takes the seller's signature until the limit and not after it (%i)",
    async (time, expected, signatures) => {
      const opened = await signed("answered");
      const { buyer: ours, now, clock } = opened;
      now.yes = true;
      await ours.client.resumeOutbox(JOB_ID);
      const packet = opened.network.take(buyer.claim);
      clock(time);
      expect(await answer(ours.client.receive(packet))).toBe(expected);
      expect(await answer(ours.client.receive(packet))).toBe(expected === "ready" ? "duplicate" : expected);
      expect((await ours.record()).agreement?.contributions).toHaveLength(signatures);
      if (expected === "ready") return;
      await endsWith(opened, { class: "timeout", reason: NO_ANSWER });
      await buysAnew(opened);
    },
  );
});

describe("an Agreement with both signatures", () => {
  const refusing = () => {
    const publish = vi.fn(async () => ({ disposition: "rejected" as const, reason: "the other side refused it" }));
    return { publish, reconcile: publish };
  };

  test("confirms the buyer's proposal, whose receipt nobody asks for again", async () => {
    const { buyer: ours, seller: theirs, fates } = await agreedTalk();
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

  test("has no failure when the seller's packet is refused, and the packet goes out again", async () => {
    const { buyer: ours, seller: theirs, fates } = await agreedTalk();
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

describe("the class of an ending", () => {
  type Talk = Awaited<ReturnType<typeof talk>>;
  const agree = (opened: Talk) => opened.agreed();
  const sign = async ({ buyer: ours }: Talk) => {
    await ours.client.startAgreement(JOB_ID, approvalOf(await ours.record(), NOW));
  };
  const late = ({ clock }: Talk) => clock(NOW + 3_600_000);

  test.each<[string, ((opened: Talk) => unknown)[], string, string | null, string | null]>([
    ["none, before the first offer", [], "open", null, null],
    ["none, with an agreed price", [agree], "accepted", null, null],
    ["none, with both signatures", [agree, sign, ({ seller: to }) => to.deliver(), ({ buyer: to }) => to.deliver(), late],
      "accepted", null, null],
    ["the buyer declines", [
      (opened) => opened.offered(), (opened) => opened.countered(),
      ({ buyer: by }) => by.client.sendReject(JOB_ID), ({ seller: to }) => to.deliver(),
    ], "rejected", null, "counterparty"],
    ["the seller declines", [
      (opened) => opened.offered(), ({ seller: by }) => by.client.sendReject(JOB_ID), ({ buyer: to }) => to.deliver(),
    ], "rejected", "counterparty", null],
    ["the buyer stops on the seller's turn", [
      (opened) => opened.offered(), ({ buyer: by }) => by.client.sendAbort(JOB_ID), ({ seller: to }) => to.deliver(),
    ], "aborted", null, "counterparty"],
    ["the seller stops before the first offer", [
      ({ seller: by }) => by.client.sendAbort(JOB_ID), ({ buyer: to }) => to.deliver(),
    ], "aborted", "counterparty", null],
    ["no offer in time", [late], "timed-out", null, "counterparty"],
    ["no answer to the offer in time", [(opened) => opened.offered(), late], "timed-out", "counterparty", null],
    ["no answer to the counter in time", [(opened) => opened.offered(), (opened) => opened.countered(), late],
      "timed-out", null, "counterparty"],
    ["no Agreement after the buyer's accept", [agree, late], "timed-out", null, "counterparty"],
    ["no Agreement after the seller's accept", [
      (opened) => opened.offered(), ({ seller: by }) => by.client.sendAccept(JOB_ID), ({ buyer: to }) => to.deliver(), late,
    ], "timed-out", null, "counterparty"],
  ])("%s", async (_case, steps, ending, forBuyer, forSeller) => {
    const opened = await talk({ seller: { mayCosign: () => true } });
    for (const step of steps) await step(opened);
    for (const [side, expected] of [[opened.buyer, forBuyer], [opened.seller, forSeller]] as const) {
      expect(await status(side)).toBe(ending);
      expect(endingClass(await side.record())).toBe(expected);
    }
  });

  test.each([
    ["buyer", 3, [["counter", 2, { amount: "9", repliesTo: 1 }], ["counter", 4, { amount: "9", repliesTo: 3 }]]],
    ["seller", 2, [["offer", 1, { amount: "8" }], ["counter", 3, { amount: "8.5", repliesTo: 2 }]]],
  ] as const)("no more turns, for the %s", async (role, maxTurns, received) => {
    const opened = await talk({ parameters: { maxTurns } });
    const side = opened[role];
    const { channelId } = await side.record();
    if (role === "buyer") await side.client.sendOffer(JOB_ID, proposal("8"));
    for (const [type, sequence, fields] of received) {
      await side.client.receive(packetOf(channelId, role === "buyer" ? seller : buyer, type, sequence, fields));
      if (sequence < maxTurns) await side.client.sendCounter(JOB_ID, proposal("9"));
    }
    expect(await status(side)).toBe("max-turns");
    const ended = await side.record();
    expect(ended.session.turnCount).toBe(maxTurns + 1);
    expect(ended.session.standingProposal).toBeUndefined();
    expect(ended.outbox).toHaveLength(role === "buyer" ? 2 : 1);
    expect(endingClass(await side.record())).toBe("counterparty");
  });

  test("the seller leaves the signed proposal without a decision", async () => {
    const opened = await talk();
    await agree(opened);
    await sign(opened);
    await opened.seller.deliver();
    late(opened);
    expect([await status(opened.buyer), await status(opened.seller)]).toEqual(["accepted", "timed-out"]);
    expect(endingClass(await opened.buyer.record())).toBe("counterparty");
    expect(endingClass(await opened.seller.record())).toBeNull();
  });
});
