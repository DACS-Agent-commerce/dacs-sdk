import "../wire/private/revision.js";
import { describe, expect, test, vi } from "vitest";

import {
  createDurableRfqLifecycleClient,
  createInMemoryDurableRfqLifecycleStore,
  durableRfqLifecycleRecordViolation,
  durableRfqLifecycleTransitionViolation,
  rfqLifecyclePacketId,
  type DurableRfqLifecycleClientOptions,
  type DurableRfqLifecycleStore,
  type NegotiationSignature,
} from "../../src/negotiate/index.js";
import { agreementPacketOf } from "../support/negotiationApproval.js";
import { agreedTalk, answer, proposalOf, start, status } from "../support/negotiationConnection.js";
import { JOB_ID, NOW, agreementSigner, listing, openInput, seller } from "../support/negotiationTalk.js";

type ClientOptions = DurableRfqLifecycleClientOptions<NegotiationSignature>;

const MINUTE = 60_000;
const WAITS = "seller_deciding";

describe("a seller who decides late", () => {
  /** A Listing with four hours for each turn, valid and with time for the delivery as given. */
  const offered = ({ timeoutSec = 14_400, deliverySec = 7_200, notAfter = NOW + 100_000_000 } = {}) => ({
    ...listing({ timeoutSec }),
    terms: { deadlineSecAfterCommit: deliverySec },
    validity: { notBefore: NOW - 10_000, notAfter },
  });

  /** The buyer has signed at NOW, and its proposal waits for the seller's decision. */
  async function waiting(terms: Parameters<typeof offered>[0] = {}, sellerOptions: Partial<ClientOptions> = {}) {
    const decision = { yes: false };
    const mayCosign = vi.fn(() => decision.yes);
    const opened = await agreedTalk({ offered: offered(terms), seller: { mayCosign, ...sellerOptions } });
    expect(await start(opened.buyer)).toBe("ready");
    return { ...opened, decision, mayCosign };
  }

  test("may take longer than ten minutes, and nothing moves the first arrival", async () => {
    const { buyer: ours, seller: theirs, at, decision } = await waiting();
    at.seller = NOW + 9 * MINUTE;
    expect(await answer(theirs.deliver())).toBe(WAITS);
    const saved = await theirs.record();
    expect(saved.agreementProposal?.arrivedAt).toBe(NOW + 9 * MINUTE);
    const { packet } = saved.agreementProposal!;

    for (const time of [NOW + 11 * MINUTE, NOW, NOW + 110 * MINUTE]) {
      at.seller = time;
      const restarted = createDurableRfqLifecycleClient(theirs.options);
      expect((await restarted.open(openInput(offered()))).status).toBe("duplicate");
      expect(await answer(restarted.resumeOutbox(JOB_ID))).toBe("ready");
      expect(await answer(restarted.receive(packet))).toBe(WAITS);
      expect(await theirs.record()).toEqual(saved);
    }
    expect(theirs.signAgreement).toHaveBeenCalledTimes(0);

    decision.yes = true;
    expect(await answer(theirs.client.receive(packet))).toBe("ready");
    expect(theirs.signAgreement).toHaveBeenCalledTimes(1);
    expect((await theirs.record()).agreementProposal).toEqual(saved.agreementProposal);
    expect(await answer(ours.deliver())).toBe("ready");
    expect((await ours.record()).agreement?.finalized).toEqual((await theirs.record()).agreement?.finalized);
  });

  test("is asked only after the proposal and its arrival are saved", async () => {
    const base = createInMemoryDurableRfqLifecycleStore<NegotiationSignature>();
    const disk = { full: true };
    const savedWhenAsked: unknown[] = [];
    const store: DurableRfqLifecycleStore<NegotiationSignature> = {
      load: (...values) => base.load(...values),
      create: (record) => base.create(record),
      compareAndSwap(role, jobId, revision, next) {
        if (disk.full && next.agreementProposal !== undefined) throw new Error("disk full");
        return base.compareAndSwap(role, jobId, revision, next);
      },
    };
    const mayCosign = vi.fn(async () => {
      const loaded = await base.load("seller", JOB_ID);
      savedWhenAsked.push(loaded.status === "ok" && loaded.record.agreementProposal?.arrivedAt);
      return true;
    });
    const { seller: theirs } = await waiting({}, { store, mayCosign });
    const packet = await proposalOf(theirs);
    const before = await theirs.record();
    expect(await answer(theirs.client.receive(packet))).toBe("not_saved");
    expect(mayCosign).toHaveBeenCalledTimes(0);
    expect(await theirs.record()).toEqual(before);
    disk.full = false;
    expect(await answer(theirs.client.receive(packet))).toBe("ready");
    expect(savedWhenAsked).toEqual([NOW]);
  });

  test("answers the first proposal, not another one", async () => {
    const { seller: theirs, mayCosign } = await waiting();
    expect(await answer(theirs.deliver())).toBe(WAITS);
    const saved = await theirs.record();
    expect(await answer(theirs.client.receive(await proposalOf(theirs, NOW + 1)))).toBe("talk_accepted");
    expect(mayCosign).toHaveBeenCalledTimes(1);
    expect(await theirs.record()).toEqual(saved);
  });

  const HALF_HOUR = NOW + 30 * MINUTE;
  describe.each<[string, Parameters<typeof offered>[0], string, string]>([
    ["the Listing", { notAfter: HALF_HOUR }, "the Listing has run out", "accepted"],
    ["the time for the delivery", { deliverySec: 1_800 }, "the time for the delivery in the Agreement is over", "accepted"],
    ["the accepted offer", { timeoutSec: 1_800 }, "negotiation refused: negotiation.turn_late", "timed-out"],
  ])("says yes while %s still runs", (_what, terms, reason, endStatus) => {
    test("and no longer", async () => {
      const onTime = await waiting(terms);
      const late = await waiting(terms);
      for (const { seller: theirs, decision } of [onTime, late]) {
        expect(await answer(theirs.deliver())).toBe(WAITS);
        decision.yes = true;
      }
      const again = async ({ seller: theirs }: typeof late) =>
        theirs.client.receive((await theirs.record()).agreementProposal!.packet);
      onTime.clock(HALF_HOUR);
      expect((await again(onTime)).status).toBe("ready");

      late.clock(HALF_HOUR + 1);
      const refusal = { status: "rejected", code: "negotiation.turn_late", reason };
      expect(await again(late)).toMatchObject(refusal);
      expect(await again(late)).toMatchObject(refusal);
      expect(await status(late.seller)).toBe(endStatus);
      expect(late.mayCosign).toHaveBeenCalledTimes(1);
      expect(late.seller.signAgreement).toHaveBeenCalledTimes(0);
      expect(late.sent.seller).not.toContain("agreement-contribution");
    });

    test.each([["decides", 0], ["signs", 1]])("also when it ends while the seller %s", async (doing, signatures) => {
      let meanwhile = () => {};
      const sign = vi.fn((bytes: Uint8Array) => { if (doing === "signs") meanwhile(); return seller.sign(bytes); });
      const opened = await waiting(terms, {
        mayCosign: () => { if (doing === "decides") meanwhile(); return true; },
        agreementSigner: { ...agreementSigner(seller), sign },
      });
      meanwhile = () => opened.clock(HALF_HOUR + 1);
      expect(await opened.seller.deliver()).toMatchObject({ status: "rejected", code: "negotiation.turn_late", reason });
      expect(sign).toHaveBeenCalledTimes(signatures);
      expect((await opened.seller.record()).agreement).toBeUndefined();
      expect(opened.sent.seller).not.toContain("agreement-contribution");
    });
  });

  test("keeps a record whose store takes no other proposal and no answer without one", async () => {
    const { buyer: ours, seller: theirs, decision } = await waiting();
    const before = await theirs.record();
    await theirs.deliver();
    const waits = await theirs.record();
    decision.yes = true;
    await theirs.client.receive(waits.agreementProposal!.packet);
    const signed = await theirs.record();
    const next = (from: typeof waits, changes: object) =>
      durableRfqLifecycleTransitionViolation(from, { ...from, revision: from.revision + 1, ...changes });
    const { agreementProposal, agreement, inboxPacketIds } = signed;
    const outbox = signed.outbox.map((entry, at) =>
      at < waits.outbox.length ? entry : { ...entry, state: "pending" as const, attempts: 0 });
    const other = { packet: await proposalOf(theirs, NOW + 1), arrivedAt: NOW };
    const { kind, packetVersion, jobId, channelId, sender, plan, buyerContribution } = waits.agreementProposal!.packet;
    const rerouted = {
      kind, packetVersion, jobId, channelId, sender, plan, buyerContribution, recipient: "did:demos:agent:other",
    };
    const replaced = "agreement proposal was not saved before its answer, or was replaced";

    expect(next(before, { agreementProposal })).toBeNull();
    expect(next(waits, { agreement, inboxPacketIds, outbox })).toBeNull();
    expect(next(before, { agreementProposal, agreement, inboxPacketIds, outbox })).toBe(replaced);
    expect(next(waits, { agreementProposal: other })).toBe(replaced);
    expect(next(waits, { agreementProposal: { ...agreementProposal, arrivedAt: NOW + 1 }, updatedAt: NOW + 1 })).toBe(replaced);
    const removed: Record<string, unknown> = { ...waits, revision: waits.revision + 1 };
    delete removed.agreementProposal;
    expect(durableRfqLifecycleTransitionViolation(waits, removed)).toBe(replaced);

    const violation = (changes: object) => durableRfqLifecycleRecordViolation({ ...signed, ...changes });
    expect(violation({})).toBeNull();
    const unanswered: Record<string, unknown> = { ...signed };
    delete unanswered.agreementProposal;
    for (const wrong of [{ ...signed, agreementProposal: other }, unanswered]) {
      expect(durableRfqLifecycleRecordViolation(wrong)).toBe("agreement does not match the saved proposal");
    }
    for (const wrong of [
      { arrivedAt: NOW - 1 }, { arrivedAt: signed.updatedAt + 1 }, { arrivedAt: String(NOW) },
      { packet: await agreementPacketOf(before, "seller", agreementSigner(seller), NOW) }, { extra: 1 },
      { packet: { ...rerouted, packetId: rfqLifecyclePacketId(rerouted) } },
    ]) {
      expect(violation({ agreementProposal: { ...agreementProposal, ...wrong } })).toBe("agreement proposal is inconsistent");
    }
    const tooFar = NOW + 10 * MINUTE + 1;
    expect(violation({ updatedAt: tooFar, agreementProposal: { ...agreementProposal, arrivedAt: tooFar } }))
      .toBe("agreement proposal is inconsistent");
    expect(violation({ agreementProposal: { ...agreementProposal, packet: { kind: "agreement-proposal" } } }))
      .toBe("agreement proposal is malformed");
    expect(durableRfqLifecycleRecordViolation({ ...await ours.record(), agreementProposal }))
      .toBe("agreement proposal is inconsistent");
  });
});
