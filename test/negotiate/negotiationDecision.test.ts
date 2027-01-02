import "../wire/private/revision.js";
import { describe, expect, test, vi } from "vitest";

import {
  createDurableRfqLifecycleClient,
  createInMemoryDurableRfqLifecycleStore,
  deadlineOf,
  durableRfqLifecycleRecordViolation,
  durableRfqLifecycleTransitionViolation,
  rfqLifecyclePacketId,
  type DurableRfqLifecycleClientOptions,
  type DurableRfqLifecycleStore,
  type DurableRfqLifecycleTransport,
  type NegotiationSignature,
  type RfqLifecycleTurnPacket,
} from "../../src/negotiate/index.js";
import { preStopDeadline } from "../../src/negotiate/rfqLifecycleTurns.js";
import { agreementPacketOf, approvalOf } from "../support/negotiationApproval.js";
import { agreedTalk, answer, packetOf, proposalOf, start, status, talk } from "../support/negotiationConnection.js";
import { JOB_ID, NOW, agreementSigner, buyer, listing, openInput, proposal, seller } from "../support/negotiationTalk.js";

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

  test("may take longer than ten minutes, and nothing moves the first arrival", { timeout: 30_000 }, async () => {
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
    const held = (await theirs.record()).outbox.find(({ packet: item }) => item.kind === "agreement-contribution");
    expect(held).toMatchObject({ state: "pending", attempts: 0 });
    expect(await answer(ours.client.receive(held!.packet))).toBe("ready");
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
    ["the accepted offer", { timeoutSec: 1_800 }, "No answer in time.", "timed-out"],
  ])("says yes while %s still runs", (_what, terms, reason, endStatus) => {
    test("and no longer", { timeout: 30_000 }, async () => {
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
      // After reservation and signing, a late seller stays indeterminate.
      const expected = doing === "signs"
        ? { status: "indeterminate", reason: "Agreement signing outcome is unknown" }
        : { status: "rejected", code: "negotiation.turn_late", reason };
      const result = await opened.seller.deliver();
      expect(result).toMatchObject(expected);
      if (doing === "signs") expect(result).not.toHaveProperty("code");
      expect(sign).toHaveBeenCalledTimes(signatures);
      const after = await opened.seller.record();
      expect(after.agreement).toBeUndefined();
      expect(after.agreementSigning).toBe(doing === "signs" ? "reserved" : "unattempted");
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

describe("split waits, authenticated skew, and deadlineOf", () => {
  const TURN_MS = 300_000;
  const LAST_READ_MS = 30_000;
  const WINDOW = 600_000;
  const receipt = (verifiedAt: number) => ({ disposition: "acknowledged" as const, verifiedAt });
  const hooks = (extra: Partial<Pick<ClientOptions, "numberFloor" | "firstArrival" | "firstSubmitted">> = {}) => ({
    numberFloor: () => 0,
    mayConfirmReply: () => true,
    firstArrival: () => NOW,
    firstSubmitted: () => null,
    ...extra,
  });

  test("exports deadlineOf for open, accepted, pending, reviewing, awaiting-complete, and overflow", async () => {
    const { buyer: ours, seller: theirs, fates, clock, offered } = await talk({
      parameters: { timeoutSec: 300 },
      seller: { mayCosign: () => false },
    });
    expect(deadlineOf(await ours.record())).toBe(NOW + TURN_MS);
    expect(deadlineOf(await theirs.record())).toBe(NOW + TURN_MS);

    await offered();
    expect(deadlineOf(await ours.record())).toBe(NOW + TURN_MS + LAST_READ_MS);
    expect(deadlineOf(await theirs.record())).toBe(NOW + TURN_MS);

    clock(NOW + 2_000);
    fates.seller.push("never arrives");
    await theirs.client.sendCounter(JOB_ID, proposal("9"));
    const pending = await theirs.record();
    const pendingId = pending.outbox[0]!.packet.packetId;
    expect(deadlineOf(pending)).toBe(NOW + 2_000 + TURN_MS);
    expect(deadlineOf(pending, (id) => (id === pendingId ? NOW + 7_000 : null), NOW + 10_000)).toBe(NOW + 7_000 + TURN_MS);
    expect(() => deadlineOf({
      ...pending,
      session: { ...pending.session, awaitingSince: Number.MAX_SAFE_INTEGER - 10 },
    })).toThrow(RangeError);
    const buyerOpen = await ours.record();
    expect(() => preStopDeadline({
      ...buyerOpen,
      session: { ...buyerOpen.session, expectedSender: buyerOpen.session.seller.primaryClaim, timeoutMs: Number.MAX_SAFE_INTEGER - 10 },
    })).toThrow(RangeError);

    // Clear pending counter and move to accepted at +20 s.
    expect((await theirs.client.applySavedProof!(JOB_ID, pendingId, receipt(NOW + 2_000))).status).toBe("ready");
    expect(await answer(ours.client.receive(pending.outbox[0]!.packet))).toBe("ready");
    clock(NOW + 20_000);
    await ours.client.sendAccept(JOB_ID);
    await theirs.deliver();
    expect(deadlineOf(await ours.record())).toBe(NOW + 20_000 + TURN_MS);
    expect(deadlineOf(await theirs.record())).toBe(NOW + 20_000 + TURN_MS);

    // Buyer signs slowly so proposal queuedAt is +280 s; seller first receives at +280 s.
    const slowBuyer = createDurableRfqLifecycleClient({
      ...ours.options,
      agreementSigner: {
        ...agreementSigner(buyer),
        sign(bytes) {
          clock(NOW + 280_000);
          return buyer.sign(bytes);
        },
      },
    });
    expect(await answer(slowBuyer.startAgreement(JOB_ID, approvalOf(await ours.record(), NOW + 20_000)))).toBe("ready");
    const buyerAwaiting = await ours.record();
    expect(deadlineOf(buyerAwaiting)).toBe(NOW + 280_000 + TURN_MS + LAST_READ_MS);
    expect(() => deadlineOf({
      ...buyerAwaiting,
      outbox: buyerAwaiting.outbox.map((entry) =>
        entry.packet.kind === "agreement-proposal"
          ? { ...entry, queuedAt: Number.MAX_SAFE_INTEGER - 10 }
          : entry),
    })).toThrow(RangeError);

    expect(await answer(theirs.deliver())).toBe(WAITS);
    const sellerReviewing = await theirs.record();
    expect(deadlineOf(sellerReviewing)).toBe(NOW + 280_000 + TURN_MS);
    expect(() => deadlineOf({
      ...sellerReviewing,
      agreementProposal: { ...sellerReviewing.agreementProposal!, arrivedAt: Number.MAX_SAFE_INTEGER - 10 },
    })).toThrow(RangeError);

    // Exact bounds ±1 ms for both sides; duplicates and restarts do not move either base.
    const proposalPacket = (await theirs.record()).agreementProposal!.packet;
    clock(NOW + 580_000);
    expect(await status(theirs)).toBe("accepted");
    expect(await answer(createDurableRfqLifecycleClient(theirs.options).receive(proposalPacket))).toBe(WAITS);
    expect(deadlineOf(await theirs.record())).toBe(NOW + 580_000);
    clock(NOW + 580_001);
    expect(await status(theirs)).toBe("timed-out");

    clock(NOW + 610_000);
    expect((await ours.record()).failure).toBeUndefined();
    expect(await status(ours)).toBe("accepted");
    clock(NOW + 610_001);
    expect(await status(ours)).toBe("accepted");
    expect((await ours.record()).failure).toMatchObject({ class: "timeout" });
  });

  describe("proposal confirming a pending seller acceptance", () => {
    const submitted = NOW + 10_000;
    const arrived = NOW + 12_000;
    const paused = NOW + 670_000;
    const timeout = 840_000;

    async function pending(firstArrival: () => number | null = () => arrived, generatedAt = submitted) {
      const approve = vi.fn(() => true);
      const ctx = await talk({
        offered: { ...listing({ maxTurns: 2, timeoutSec: 840 }), terms: { deadlineSecAfterCommit: 3_600 } },
        seller: { ...hooks({ firstArrival, firstSubmitted: () => submitted }), mayCosign: approve },
      });
      await ctx.offered();
      ctx.clock(submitted);
      ctx.fates.seller.push("never arrives");
      await ctx.seller.client.sendAccept(JOB_ID);
      const { options, record, signAgreement } = ctx.seller;
      const before = await record();
      expect(before.session.status).toBe("open");
      expect(await answer(ctx.buyer.client.receive(before.outbox[0]!.packet))).toBe("ready");
      const packet = await proposalOf(ctx.buyer, generatedAt);
      const receive = (at: number, afterVerify = at) => {
        ctx.clock(at);
        return createDurableRfqLifecycleClient({
          ...options,
          verifyAgreementContribution(input) {
            ctx.clock(afterVerify);
            return options.verifyAgreementContribution(input);
          },
        }).receive(packet);
      };
      return { receive, record, signAgreement, approve, before, ctx };
    }

    test("a send attempt after proposal arrival moves neither the confirmation nor the review deadline", async () => {
      const { ctx, receive, record, signAgreement, before } = await pending();
      const retried = arrived + 1_000;
      ctx.clock(retried);
      ctx.fates.seller.push("never arrives");
      await ctx.seller.client.resumeOutbox(JOB_ID);
      const waiting = await record();
      expect(waiting.outbox[0]).toMatchObject({ state: "indeterminate", attempts: 2, updatedAt: retried });
      expect(deadlineOf(waiting, () => submitted)).toBe(deadlineOf(before, () => submitted));
      expect(await receive(paused)).toMatchObject({ status: "ready" });
      const saved = await record();
      expect(saved.outbox[0]).toMatchObject({ state: "acknowledged", attempts: 2, updatedAt: retried });
      expect(saved.session.awaitingSince).toBe(arrived);
      expect(saved.agreementProposal?.arrivedAt).toBe(arrived);
      expect(deadlineOf(saved)).toBe(arrived + timeout);
      expect(saved.agreement?.finalized).toBeDefined();
      expect(durableRfqLifecycleRecordViolation(saved)).toBeNull();
      expect(signAgreement).toHaveBeenCalledTimes(1);
    });

    test.each([arrived, paused])("uses first arrival when verification starts at %i", async at => {
      const { receive, record, signAgreement } = await pending();
      expect(await receive(at, paused)).toMatchObject({ status: "ready" });
      const saved = await record();
      expect(saved.session.awaitingSince).toBe(arrived);
      expect(saved.agreementProposal?.arrivedAt).toBe(arrived);
      expect(saved.outbox[0]).toMatchObject({ state: "acknowledged", updatedAt: arrived });
      expect(saved.updatedAt).toBe(paused);
      expect(saved.agreement?.finalized).toBeDefined();
      expect(durableRfqLifecycleRecordViolation(saved)).toBeNull();
      expect(signAgreement).toHaveBeenCalledTimes(1);
    });

    const badArrivals: [string, () => number | null, number][] = [
      ["before submission", () => submitted - 1, submitted],
      ["after receipt", () => paused + 1, submitted],
      ["too late for generation", () => submitted + WINDOW + 1, submitted],
      ["too early for generation", () => arrived, arrived + WINDOW + 1],
      ["unavailable", () => null, submitted],
      ["unreadable", () => { throw new Error("unreadable"); }, submitted],
    ];
    test.each(badArrivals)("does not confirm an arrival %s", async (_, arrival, generated) => {
      const { receive, record, before, signAgreement, approve } = await pending(arrival, generated);
      expect((await receive(paused)).status).not.toBe("ready");
      expect(await record()).toEqual(before);
      expect(approve).not.toHaveBeenCalled();
      expect(signAgreement).not.toHaveBeenCalled();
    });

    test("checks the confirmation window again after verification", async () => {
      const { receive, record, signAgreement, approve } = await pending();
      await receive(arrived, submitted + timeout + 1);
      expect((await record()).failure?.class).toBe("timeout");
      expect(approve).not.toHaveBeenCalled();
      expect(signAgreement).not.toHaveBeenCalled();
    });

    test("checks the review deadline again while waiting for approval", async () => {
      const { receive, record, signAgreement, approve } = await pending();
      approve.mockReturnValueOnce(false);
      expect(await answer(receive(arrived))).toBe(WAITS);
      expect(deadlineOf(await record())).toBe(arrived + timeout);
      await receive(arrived + timeout + 1);
      expect((await record()).failure?.class).toBe("timeout");
      expect(approve).toHaveBeenCalledTimes(1);
      expect(signAgreement).not.toHaveBeenCalled();
    });

    test("a clock moving backwards during verification gives no permission", async () => {
      const { receive, record, before, signAgreement, approve } = await pending();
      expect((await receive(arrived + 2, arrived + 1)).status).toBe("indeterminate");
      expect(await record()).toEqual(before);
      expect(approve).not.toHaveBeenCalled();
      expect(signAgreement).not.toHaveBeenCalled();
    });

    test("a clock moving backwards during verification also blocks an already confirmed acceptance", async () => {
      const { ctx, receive, record, before, signAgreement, approve } = await pending();
      ctx.clock(arrived);
      const proof = await ctx.seller.client.applySavedProof!(JOB_ID, before.outbox[0]!.packet.packetId, receipt(arrived));
      expect(proof.status).toBe("ready");
      const confirmed = await record();
      expect(confirmed.session.status).toBe("accepted");
      expect(await receive(arrived + 2, arrived + 1)).toMatchObject({ status: "indeterminate", reason: "RFQ clock failed" });
      expect(await record()).toEqual(confirmed);
      expect(approve).not.toHaveBeenCalled();
      expect(signAgreement).not.toHaveBeenCalled();
    });
  });

  test("confirms the saved accept by proposal at +25 s and ends review at +825 s", async () => {
    const T = 800_000;
    const submitted = new Map<string, number>();
    const arrivals = new Map<string, number | null>();
    let now = NOW;
    const held = await talk({
      offered: { ...listing({ timeoutSec: 800 }), terms: { deadlineSecAfterCommit: 3_600 } },
      buyer: { nowMs: () => now },
      seller: {
        ...hooks({
          firstSubmitted: (id) => submitted.get(id) ?? null,
          firstArrival: (id) => (arrivals.has(id) ? arrivals.get(id)! : null),
        }),
        nowMs: () => now,
        mayCosign: () => false,
      },
    });
    now = NOW;
    await held.offered();
    now = NOW + 20_000;
    held.fates.seller.push("never arrives");
    await held.seller.client.sendAccept(JOB_ID);
    const sellerAcceptPacket = (await held.seller.record()).outbox[0]!.packet;
    const sellerAcceptId = sellerAcceptPacket.packetId;
    submitted.set(sellerAcceptId, NOW + 20_000);
    // Proposal generated at +20 s, arrived at +25 s while seller accept is still pending.
    const buyerAgreed = await held.buyer.record();
    expect(buyerAgreed.session.status).toBe("open");
    expect(await answer(held.buyer.client.receive(sellerAcceptPacket))).toBe("ready");
    const proposalPacket = await proposalOf(held.buyer, NOW + 20_000);

    // No reliable arrival means no confirmation, even with a matching proposal.
    now = NOW + 25_000;
    const before = await held.seller.record();
    expect(await held.seller.client.receive(proposalPacket)).toMatchObject({
      status: "indeterminate",
      reason: "RFQ arrival time unavailable",
    });
    expect(await held.seller.record()).toEqual(before);
    arrivals.set(proposalPacket.packetId, NOW + 25_000);
    expect(await answer(held.seller.client.receive(proposalPacket))).toBe(WAITS);
    const confirmed = await held.seller.record();
    expect(confirmed.session.awaitingSince).toBe(NOW + 25_000);
    expect(confirmed.outbox[0]?.state).toBe("acknowledged");

    // A later receipt cannot move the saved accept or the review window.
    now = NOW + 640_000;
    expect((await held.seller.client.applySavedProof!(JOB_ID, sellerAcceptId, receipt(NOW + 640_000))).status).toBe("ready");
    expect(await held.seller.record()).toEqual(confirmed);
    expect(await answer(held.seller.client.receive(proposalPacket))).toBe(WAITS);
    const saved = await held.seller.record();
    expect(saved.agreementProposal?.arrivedAt).toBe(NOW + 25_000);
    expect(saved.agreementProposal?.packet.plan.draft.generatedAt).toBe(NOW + 20_000);
    expect(durableRfqLifecycleRecordViolation(saved)).toBeNull();
    expect(deadlineOf(saved)).toBe(NOW + 25_000 + T);

    now = NOW + 825_000;
    expect(await status(held.seller)).toBe("accepted");
    now = NOW + 825_001;
    expect(await status(held.seller)).toBe("timed-out");
  });

  test("checks Listing expiry before release, during verification, and save/queue times after signing on a held proposal", { timeout: 30_000 }, async () => {
    const setupHeld = async (notAfter: number, sellerExtra: Partial<ClientOptions> = {}, confirmAt = NOW + 620_000) => {
      const submitted = new Map<string, number>();
      const arrivals = new Map<string, number | null>();
      let now = NOW;
      const base = listing({ timeoutSec: 800 });
      const ctx = await talk({
        offered: { ...base, validity: { ...base.validity, notAfter }, terms: { deadlineSecAfterCommit: 3_600 } },
        buyer: { nowMs: () => now },
        seller: {
          ...hooks({
            firstSubmitted: (id) => submitted.get(id) ?? null,
            firstArrival: (id) => (arrivals.has(id) ? arrivals.get(id)! : null),
          }),
          nowMs: () => now,
          mayCosign: () => true,
          ...sellerExtra,
        },
      });
      await ctx.offered();
      now = NOW + 20_000;
      ctx.fates.seller.push("never arrives");
      await ctx.seller.client.sendAccept(JOB_ID);
      const acceptPacket = (await ctx.seller.record()).outbox[0]!.packet;
      submitted.set(acceptPacket.packetId, NOW + 20_000);
      expect(await answer(ctx.buyer.client.receive(acceptPacket))).toBe("ready");
      const proposalPacket = await proposalOf(ctx.buyer, NOW + 20_000);
      now = NOW + 25_000;
      // A receipt confirms first when the proposal's arrival proof is unavailable.
      expect((await ctx.seller.client.receive(proposalPacket)).status).toBe("indeterminate");
      arrivals.set(proposalPacket.packetId, NOW + 25_000);
      now = confirmAt;
      expect((await ctx.seller.client.applySavedProof!(JOB_ID, acceptPacket.packetId, receipt(confirmAt))).status).toBe("ready");
      return { ...ctx, proposalPacket, setNow: (t: number) => { now = t; } };
    };

    // Generation at +20 s is outside the saved accept bound at +640 s,
    // even though the original +25 s arrival was close enough.
    const outside = await setupHeld(NOW + 650_000, {}, NOW + 640_000);
    const before = await outside.seller.record();
    const old = { ...before, agreementProposal: { packet: outside.proposalPacket, arrivedAt: NOW + 25_000 } };
    expect(durableRfqLifecycleRecordViolation(old)).toBe("agreement proposal does not match the saved accept");
    expect(durableRfqLifecycleTransitionViolation(before, { ...old, revision: before.revision + 1 }))
      .toBe("agreement proposal does not match the saved accept");
    for (const time of [NOW + 640_000, NOW + 650_001]) {
      outside.setNow(time);
      expect(await outside.seller.client.receive(outside.proposalPacket)).toMatchObject({
        status: "indeterminate", reason: "RFQ agreement generation time is invalid",
      });
      expect(await outside.seller.record()).toEqual(before);
    }
    expect(outside.seller.signAgreement).not.toHaveBeenCalled();

    // Exactly ten minutes is valid. Keep the independent Listing expiry checks.
    const expiredBeforeRelease = await setupHeld(NOW + 650_000);
    expiredBeforeRelease.setNow(NOW + 650_001);
    expect(await expiredBeforeRelease.seller.client.receive(expiredBeforeRelease.proposalPacket)).toMatchObject({
      status: "rejected",
      code: "negotiation.turn_late",
      reason: "the Listing has run out",
    });
    expect(expiredBeforeRelease.seller.signAgreement).not.toHaveBeenCalled();

    let ref: Awaited<ReturnType<typeof setupHeld>>;
    const expiredDuringVerify = await setupHeld(NOW + 650_000, {
      verifyAgreementContribution() {
        ref.setNow(NOW + 650_001);
        return "valid";
      },
    });
    ref = expiredDuringVerify;
    expect(await expiredDuringVerify.seller.client.receive(expiredDuringVerify.proposalPacket)).toMatchObject({
      status: "rejected",
      code: "negotiation.turn_late",
      reason: "the Listing has run out",
    });
    expect((await expiredDuringVerify.seller.record()).agreementProposal).toBeUndefined();
    expect(expiredDuringVerify.seller.signAgreement).not.toHaveBeenCalled();

    let signedRef: Awaited<ReturnType<typeof setupHeld>>;
    const slowSign = await setupHeld(NOW + 900_000, {
      agreementSigner: {
        ...agreementSigner(seller),
        sign(bytes) {
          signedRef.setNow(NOW + 680_000);
          return seller.sign(bytes);
        },
      },
    });
    signedRef = slowSign;
    expect(await answer(slowSign.seller.client.receive(slowSign.proposalPacket))).toBe("ready");
    const finalized = await slowSign.seller.record();
    expect(finalized.agreementProposal?.arrivedAt).toBe(NOW + 25_000);
    expect(finalized.updatedAt).toBe(NOW + 680_000);
    expect(finalized.outbox.find((entry) => entry.packet.kind === "agreement-contribution")?.queuedAt).toBe(NOW + 680_000);
  });

  test("bars signing when verification crosses arrivedAt + T before agreementProposal is saved", async () => {
    const arrival = NOW + 25_000;
    let now = NOW;
    const mayCosign = vi.fn(() => true);
    const { buyer: ours, seller: theirs } = await talk({
      offered: { ...listing({ timeoutSec: 300 }), terms: { deadlineSecAfterCommit: 3_600 } },
      buyer: { nowMs: () => now },
      seller: {
        nowMs: () => now,
        mayCosign,
        verifyAgreementContribution() {
          now = arrival + 300_001;
          return "valid";
        },
      },
    });
    await ours.client.sendOffer(JOB_ID, proposal("8"));
    await theirs.deliver();
    await theirs.client.sendCounter(JOB_ID, proposal("9"));
    await ours.deliver();
    // Accept is saved at +100 s while the proposal's firstArrival was +25 s, so arrivedAt + T (325 s) < accept + T (400 s).
    now = NOW + 100_000;
    await ours.client.sendAccept(JOB_ID);
    await theirs.deliver();
    const packet = await proposalOf(ours, NOW + 100_000);
    const hookedSeller = createDurableRfqLifecycleClient({
      ...theirs.options,
      ...hooks({ firstArrival: () => arrival }),
    });
    expect(await hookedSeller.receive(packet)).toMatchObject({
      status: "rejected",
      code: "negotiation.turn_late",
      reason: "No answer in time.",
    });
    expect(await status(theirs)).toBe("timed-out");
    // Without a saved proposal or agreement, hosted timeout appends "Nothing was bought or paid."
    expect((await theirs.record()).failure).toMatchObject({
      class: "timeout",
      reason: "No answer in time. Nothing was bought or paid.",
    });
    expect(mayCosign).not.toHaveBeenCalled();
    expect((await theirs.record()).agreementProposal).toBeUndefined();
    expect(theirs.signAgreement).not.toHaveBeenCalled();

    // A second valid proposal arriving before awaitingSince + T must not revive or sign.
    now = arrival + 301_000;
    const second = await proposalOf(ours, NOW + 150_000);
    const secondSeller = createDurableRfqLifecycleClient({
      ...theirs.options,
      ...hooks({ firstArrival: () => now }),
    });
    expect(await secondSeller.receive(second)).toMatchObject({
      status: "rejected",
      code: "negotiation.turn_late",
      reason: "No answer in time. Nothing was bought or paid.",
    });
    expect(mayCosign).not.toHaveBeenCalled();
    expect((await theirs.record()).agreementProposal).toBeUndefined();
    expect(theirs.signAgreement).not.toHaveBeenCalled();
  });

  test("fails closed without claiming timeout when reviewLimit overflows", async () => {
    const base = Number.MAX_SAFE_INTEGER - 100_000;
    let now = base;
    const mayCosign = vi.fn(() => true);
    const opened = await talk({
      offered: {
        ...listing({ timeoutSec: 60 }),
        validity: { notBefore: base - 10_000, notAfter: Number.MAX_SAFE_INTEGER },
        terms: { deadlineSecAfterCommit: 60 },
      },
      buyer: { nowMs: () => now },
      seller: { nowMs: () => now, mayCosign },
    });
    await opened.offered();
    await opened.countered();
    await opened.buyer.client.sendAccept(JOB_ID);
    await opened.seller.deliver();
    const packet = await proposalOf(opened.buyer, base);
    now = Number.MAX_SAFE_INTEGER - 50_000;
    const hookedSeller = createDurableRfqLifecycleClient({
      ...opened.seller.options,
      ...hooks({ firstArrival: () => now }),
    });
    expect(await hookedSeller.receive(packet)).toMatchObject({
      status: "indeterminate",
      reason: "RFQ clock failed",
    });
    expect(await status(opened.seller)).toBe("accepted");
    expect((await opened.seller.record()).failure).toBeUndefined();
    expect(mayCosign).not.toHaveBeenCalled();
    expect(opened.seller.signAgreement).not.toHaveBeenCalled();
  });

  async function setupStaleProposal(
    sellerOptions: Partial<ClientOptions> = {},
    deadlineSecAfterCommit = 3_600,
    clockOffset = WINDOW + 1,
  ) {
    const opened = await talk({
      offered: { ...listing(), terms: { deadlineSecAfterCommit } },
      seller: { mayCosign: () => true, ...sellerOptions },
    });
    await opened.offered();
    await opened.countered();
    await opened.buyer.client.sendAccept(JOB_ID);
    await opened.seller.deliver();
    opened.clock(NOW + clockOffset);
    return opened;
  }

  test.each([
    ["past skew", WINDOW + 1, NOW],
    ["future skew", 0, NOW + WINDOW + 1],
  ])("keeps the talk unchanged for authenticated %s on receipt, repeat and restart", async (_label, clockOffset, generatedAt) => {
    const stale = await setupStaleProposal({}, 3_600, clockOffset);
    const packet = await proposalOf(stale.buyer, generatedAt);
    const before = await stale.seller.record();
    const restarted = createDurableRfqLifecycleClient(stale.seller.options);
    for (const client of [stale.seller.client, restarted]) {
      expect(await client.receive(packet)).toMatchObject({
        status: "indeterminate",
        reason: "RFQ agreement generation time is too far from this side's clock",
      });
      expect(await client.resumeOutbox(JOB_ID)).toEqual({ status: "ready", record: before });
    }
    expect(await stale.seller.record()).toEqual(before);
    expect(before.session.status).toBe("accepted");
    expect(before.draft).toBeUndefined();
    expect(before.agreementProposal).toBeUndefined();
    expect(stale.sent.seller).toHaveLength(1);
    expect(stale.seller.signAgreement).not.toHaveBeenCalled();
  });

  test("does not reserve a stop for authenticated past skew on a 600 s delivery deadline", async () => {
    const stale = await setupStaleProposal({}, 600, WINDOW + 1);
    const packet = await proposalOf(stale.buyer, NOW);
    const before = await stale.seller.record();
    expect(await stale.seller.client.receive(packet)).toMatchObject({
      status: "indeterminate",
      reason: "RFQ agreement generation time is too far from this side's clock",
    });
    expect(await stale.seller.record()).toEqual(before);
    expect((await stale.seller.record()).draft).toBeUndefined();
    expect((await stale.seller.record()).agreementProposal).toBeUndefined();
    expect(stale.seller.signAgreement).not.toHaveBeenCalled();

    const badSig = await setupStaleProposal({ verifyAgreementContribution: () => "invalid" }, 600, WINDOW + 1);
    expect((await badSig.seller.client.receive(await proposalOf(badSig.buyer, NOW))).status).toBe("rejected");
    expect((await badSig.seller.record()).draft).toBeUndefined();
  });

  test("does not reserve an abort draft for an unverified signature or substituted plan", async () => {
    const badSig = await setupStaleProposal({ verifyAgreementContribution: () => "invalid" });
    expect((await badSig.seller.client.receive(await proposalOf(badSig.buyer, NOW))).status).toBe("rejected");
    expect((await badSig.seller.record()).draft).toBeUndefined();

    const subPlan = await setupStaleProposal();
    expect((await subPlan.seller.client.receive(await proposalOf(subPlan.buyer, NOW, "9.5"))).status).toBe("rejected");
    expect((await subPlan.seller.record()).draft).toBeUndefined();
  });

  test("never reaches a failing draft store or exhausted number floor on clock disagreement", async () => {
    const base = createInMemoryDurableRfqLifecycleStore<NegotiationSignature>();
    const reserve = vi.fn();
    const failingStore: DurableRfqLifecycleStore<NegotiationSignature> = {
      load: (...args) => base.load(...args),
      create: (rec) => base.create(rec),
      compareAndSwap(role, jobId, rev, next) {
        if (next.draft?.type === "abort") {
          reserve();
          throw new Error("disk full");
        }
        return base.compareAndSwap(role, jobId, rev, next);
      },
    };
    const diskFail = await setupStaleProposal({ store: failingStore });
    expect(await diskFail.seller.client.receive(await proposalOf(diskFail.buyer, NOW))).toMatchObject({
      status: "indeterminate",
      reason: "RFQ agreement generation time is too far from this side's clock",
    });
    expect(reserve).not.toHaveBeenCalled();
    expect((await diskFail.seller.record()).draft).toBeUndefined();

    const exhausted = await setupStaleProposal();
    const numberFloor = vi.fn(() => Number.MAX_SAFE_INTEGER);
    const exhaustedClient = createDurableRfqLifecycleClient({
      ...exhausted.seller.options,
      ...hooks({ numberFloor, firstArrival: () => NOW + WINDOW + 1 }),
    });
    expect(await exhaustedClient.receive(await proposalOf(exhausted.buyer, NOW))).toMatchObject({
      status: "indeterminate",
      reason: "RFQ agreement generation time is too far from this side's clock",
    });
    expect(numberFloor).not.toHaveBeenCalled();
    expect((await exhausted.seller.record()).draft).toBeUndefined();
  });

  test.each([false, true])("rebuilds preStopDeadline with buyer 30 s scan on restart (joint confirmation: %s)", async (joint) => {
    let now = NOW;
    const submitted = new Map<string, number>();
    const sent: RfqLifecycleTurnPacket<NegotiationSignature>[] = [];
    const transport: DurableRfqLifecycleTransport<NegotiationSignature> = {
      async publish(packet) {
        if (packet.kind !== "turn") throw new Error("expected turn");
        if (!submitted.has(packet.packetId)) submitted.set(packet.packetId, now);
        sent.push(packet);
        return { disposition: "indeterminate", reason: "no answer" };
      },
      async reconcile() { return { disposition: "absent" }; },
    };
    const opened = await talk({
      parameters: { timeoutSec: 300 },
      buyer: {
        ...hooks({ firstSubmitted: (id) => submitted.get(id) ?? null }),
        transport,
        nowMs: () => now,
      },
    });
    if (joint) {
      now = NOW + 2_000;
      await opened.buyer.client.sendOffer(JOB_ID, proposal("8"));
      now = NOW + 10_000;
      const bad = packetOf((await opened.buyer.record()).channelId, seller, "counter", 2, { amount: "12", repliesTo: 1 });
      await opened.buyer.client.receive(bad);
    } else {
      await opened.buyer.client.sendOffer(JOB_ID, proposal("8"));
      const offer = (await opened.buyer.record()).outbox[0]!.packet;
      expect((await opened.buyer.client.applySavedProof!(JOB_ID, offer.packetId, receipt(NOW))).status).toBe("ready");
      now = NOW + 290_000;
      const bad = packetOf((await opened.buyer.record()).channelId, seller, "counter", 2, { amount: "12", repliesTo: 1 });
      await opened.buyer.client.receive(bad);
    }
    const base = joint ? NOW + 10_000 : NOW;
    const cap = base + 300_000 + 30_000;
    const stop = sent.at(-1)!;
    // Set stop submission at base + 290 s so the stop's own 300 s window cannot end before preStopDeadline.
    submitted.set(stop.packetId, base + 290_000);
    const restart = () => createDurableRfqLifecycleClient(opened.buyer.options);
    const countBefore = sent.length;
    now = cap;
    await restart().resumeOutbox(JOB_ID);
    expect(sent.length).toBe(countBefore + 1);
    now = cap + 1;
    await restart().resumeOutbox(JOB_ID);
    expect(sent.length).toBe(countBefore + 1);
    expect((await restart().applySavedProof!(JOB_ID, stop.packetId, receipt(cap + 1))).status).toBe("rejected");
    expect((await restart().applySavedProof!(JOB_ID, stop.packetId, receipt(cap))).status).toBe("ready");
  });
});
