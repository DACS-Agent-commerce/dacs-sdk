import "../wire/private/revision.js";
import { describe, expect, test, vi } from "vitest";

// @ts-ignore The seller kit is plain JavaScript.
import { GENERATED_AT_SKEW_MS as SELLER_KIT_SKEW_MS } from "../../packages/dacs-seller/src/dacs/seller-proposal-time.mjs";
import {
  createDurableRfqLifecycleClient,
  createInMemoryDurableRfqLifecycleStore,
  type DurableRfqLifecycleClientOptions,
  type DurableRfqLifecycleStore,
  type NegotiationSignature,
} from "../../src/negotiate/index.js";
import { GENERATED_AT_SKEW_MS } from "../../src/negotiate/rfqAgreement.js";
import { NegotiationMessageError } from "../../src/negotiate/negotiationMessage.js";
import { checkRfqPacketSize } from "../../src/negotiate/rfqPacketSize.js";
import { agreementOf, agreementPacketOf, approvalOf } from "../support/negotiationApproval.js";
import { agreedTalk, answer, directTalk, packetOf, proposalOf, start, status, talk, type Side } from "../support/negotiationConnection.js";
import {
  JOB_ID, NOW,
  agreementSigner, buyer, listing, openInput, proposal, seller,
} from "../support/negotiationTalk.js";

type ClientOptions = DurableRfqLifecycleClientOptions<NegotiationSignature>;
type Approval = Parameters<Side["client"]["startAgreement"]>[1];

const HOUR = 3_600_000;
const TOO_LATE = NOW + 901_000 + 30_000;
const WAITS = "seller_deciding";
const NOT_CONFIRMED = "the buyer's signature on the Agreement was not confirmed";
const FAR_FROM_CLOCK = "rejected: RFQ agreement generation time is too far from this side's clock";

const yes = () => true;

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

  // Most of the time of these cases goes into checking the whole saved record again at every load and save.
  test("an oversized proposal is refused before signing or sending", { timeout: 30_000 }, async () => {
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
    const { buyer: ours, sent } = await agreedTalk({ hosted: false, input: boundOffer(13_000), buyer: { agreementSigner: signer } });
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

  test("a message error inside the agreement signer leaves the signing outcome unknown", async () => {
    const { buyer: ours, sent } = await agreedTalk();
    const before = await ours.record(), count = sent.buyer.length;
    const error = new NegotiationMessageError("negotiation.message_too_large");
    ours.signAgreement.mockImplementationOnce(() => { throw error; });
    const reserved = { ...before, revision: before.revision + 1, agreementSigning: "reserved" };
    expect(await ours.client.startAgreement(JOB_ID, approvalOf(before, NOW))).toEqual({
      status: "indeterminate", reason: "Agreement signing outcome is unknown", record: reserved,
    });
    expect(ours.signAgreement).toHaveBeenCalledTimes(1);
    expect(await ours.record()).toEqual(reserved);
    expect(sent.buyer).toHaveLength(count);
  });

  test("an unknown proposal save keeps the buyer from signing again", async () => {
    const base = createInMemoryDurableRfqLifecycleStore<NegotiationSignature>();
    const store: DurableRfqLifecycleStore<NegotiationSignature> = {
      ...base,
      compareAndSwap(role, jobId, revision, next) {
        if (next.failure?.class === "proposal") throw new Error("no space");
        return base.compareAndSwap(role, jobId, revision, next);
      },
    };
    const sign = vi.fn(() => new Uint8Array(13_000));
    const { buyer: ours, sent } = await agreedTalk({
      buyer: { store, agreementSigner: { party: buyer.claim, algorithm: "sr1-aggregate", sign } },
    });
    const approval = approvalOf(await ours.record(), NOW);
    expect(await ours.client.startAgreement(JOB_ID, approval)).toMatchObject({
      status: "indeterminate", code: "negotiation.not_saved",
    });
    const restarted = createDurableRfqLifecycleClient({ ...ours.options, store: base });
    expect((await restarted.startAgreement(JOB_ID, approval)).status).toBe("indeterminate");
    expect((await restarted.resumeOutbox(JOB_ID)).status).toBe("indeterminate");
    expect(sign).toHaveBeenCalledTimes(1);
    expect(sent.buyer).not.toContain("agreement-proposal");
  });

  test.each([
    [16384, 64, 0, false],
    [13000, 64, 1, true],
    [13000, 12000, 1, false],
  ] as const)("checks proposal size with %i-byte addresses and a %i-byte signature", { timeout: 30_000 }, async (width, length, calls, fits) => {
    const sign = vi.fn(() => new Uint8Array(length));
    const { buyer: ours, network } = await agreedTalk({
      input: boundOffer(width), buyer: { agreementSigner: { party: buyer.claim, algorithm: "sr1-aggregate", sign } },
    });
    const before = await ours.record();
    const result = await ours.client.startAgreement(JOB_ID, approvalOf(before, NOW));
    expect(sign).toHaveBeenCalledTimes(calls);
    expect(network.pending(seller.claim)).toBe(fits ? 1 : 0);
    if (fits) {
      expect(result.status).toBe("ready");
      expect((await ours.record()).revision).toBe(before.revision + 3);
    } else {
      expect(result).toMatchObject({ status: "rejected", code: "negotiation.message_too_large",
        sentence: "Your Agreement proposal is too long. It wasn't sent." });
      if (calls === 0) expect(await ours.record()).toEqual(before);
      else {
        const saved = await ours.record();
        expect(saved.failure?.class).toBe("proposal");
        expect(saved.agreement).toBeUndefined();
        expect(saved.outbox).toEqual(before.outbox);
      }
    }
  });

  test("is given only for the Agreement that was approved", async () => {
    const { buyer: ours, network } = await agreedTalk();
    const before = await ours.record();
    const right = approvalOf(before, NOW);
    const throwing = { generatedAt: NOW, get approvedAgreementHash(): string { throw new Error("no hash"); } };
    const others: unknown[] = [
      undefined, null, {}, { generatedAt: NOW }, { ...right, approvedAgreementHash: null }, throwing,
      approvalOf(before, NOW, "9.5"),
      { ...right, generatedAt: NOW + 1 },
    ];
    for (const approval of others) {
      expect(await answer(ours.client.startAgreement(JOB_ID, approval as Approval))).toBe("agreement_not_approved");
    }
    expect(ours.signAgreement).toHaveBeenCalledTimes(0);
    expect(network.pending(seller.claim)).toBe(0);
    expect(await ours.record()).toEqual(before);

    expect(await answer(ours.client.startAgreement(JOB_ID, right))).toBe("ready");
    expect(ours.signAgreement).toHaveBeenCalledTimes(1);
    expect(network.pending(seller.claim)).toBe(1);
    expect((await ours.record()).agreement?.plan.draft.terms.price).toEqual({ amount: "9", currency: "DEM" });
  });

  test("needs an approval that was right when it was handed over", async () => {
    const { buyer: ours } = await agreedTalk();
    const record = await ours.record();
    const approval = approvalOf(record, NOW, "9.5");
    const started = ours.client.startAgreement(JOB_ID, approval);
    Object.assign(approval, approvalOf(record, NOW));
    expect(await answer(started)).toBe("agreement_not_approved");
    expect(ours.signAgreement).toHaveBeenCalledTimes(0);
  });

  test("is given once", async () => {
    const { buyer: ours, sent } = await agreedTalk();
    expect(await start(ours)).toBe("ready");
    const saved = await ours.record();
    expect(await start(ours)).toBe("duplicate");
    expect(await start(ours, NOW + 1)).toBe("agreement_not_approved");
    const without = { generatedAt: NOW } as Approval;
    expect(await answer(ours.client.startAgreement(JOB_ID, without))).toBe("agreement_not_approved");
    expect(ours.signAgreement).toHaveBeenCalledTimes(1);
    expect(sent.buyer.filter((kind) => kind === "agreement-proposal")).toHaveLength(1);
    expect(await ours.record()).toEqual(saved);
  });

  test("that is asked for twice at the same time is sent once", async () => {
    const { buyer: ours, sent } = await agreedTalk();
    const answers = await Promise.all([start(ours), start(ours)]);
    expect(answers.map((text) => text.split(":")[0]).sort()).toEqual(["conflict", "ready"]);
    expect(ours.signAgreement).toHaveBeenCalledTimes(1);
    expect(sent.buyer.filter((kind) => kind === "agreement-proposal")).toHaveLength(1);
  });

  test("that couldn't be saved is not sent, and a new start doesn't sign again by itself", async () => {
    const base = createInMemoryDurableRfqLifecycleStore<NegotiationSignature>();
    const store: DurableRfqLifecycleStore<NegotiationSignature> = {
      load: (...values) => base.load(...values),
      create: (record) => base.create(record),
      compareAndSwap(role, jobId, revision, next) {
        if (next.agreement !== undefined) throw new Error("disk full");
        return base.compareAndSwap(role, jobId, revision, next);
      },
    };
    const { buyer: ours, network } = await agreedTalk({ buyer: { store } });
    expect(await start(ours)).toBe("not_saved");
    const restarted = createDurableRfqLifecycleClient({ ...ours.options, store: base });
    await restarted.open(openInput());
    await restarted.resumeOutbox(JOB_ID);
    expect((await restarted.startAgreement(JOB_ID, approvalOf(await ours.record(), NOW))).status).toBe("indeterminate");
    expect(ours.signAgreement).toHaveBeenCalledTimes(1);
    expect(network.pending(seller.claim)).toBe(0);
    expect((await ours.record()).agreement).toBeUndefined();
  });
});

describe("the seller's signature on the Agreement", () => {
  test("comes after the check of the buyer's signature and the seller's own decision", async () => {
    const order: string[] = [];
    const { buyer: ours, seller: theirs } = await agreedTalk({
      seller: {
        verifyAgreementContribution: ({ role }) => { order.push(`check ${role}`); return "valid"; },
        mayCosign: (agreed) => { order.push(`decide ${agreed.amount} ${agreed.currency}`); return true; },
        agreementSigner: {
          ...agreementSigner(seller),
          sign(bytes) { order.push("sign"); return seller.sign(bytes); },
        },
      },
    });
    await start(ours);
    expect(await answer(theirs.deliver())).toBe("ready");
    expect(order.slice(0, 3)).toEqual(["check buyer", "decide 9 DEM", "sign"]);
    const held = (await theirs.record()).outbox.find(({ packet }) => packet.kind === "agreement-contribution");
    expect(held).toMatchObject({ state: "pending", attempts: 0 });
    expect(await answer(ours.client.receive(held!.packet))).toBe("ready");
    const { agreement } = await ours.record();
    expect(agreement?.finalized?.signatures).toHaveLength(2);
    expect((await theirs.record()).agreement?.finalized).toEqual(agreement?.finalized);
  });

  test.each<[string, string, Partial<ClientOptions>]>([
    ["is another party's", `rejected: ${NOT_CONFIRMED}`, {}],
    ["can't be checked now", `indeterminate: ${NOT_CONFIRMED}`, { verifyAgreementContribution: () => "indeterminate" }],
    ["gives a check without a result", `indeterminate: ${NOT_CONFIRMED}`, { verifyAgreementContribution: () => "error" }],
    ["makes the check fail", `indeterminate: ${NOT_CONFIRMED}`, {
      verifyAgreementContribution() { throw new Error("no key"); },
    }],
  ])("is not given when the buyer's signature %s", async (_case, expected, changes) => {
    const mayCosign = vi.fn(yes);
    const { seller: theirs, network } = await agreedTalk({ seller: { mayCosign, ...changes } });
    const before = await theirs.record();
    const signedByAnother = { ...agreementSigner(buyer), sign: seller.sign };
    const packet = await agreementPacketOf(before, "buyer", signedByAnother, NOW);
    const result = await answer(theirs.client.receive(packet));
    expect(mayCosign).toHaveBeenCalledTimes(0);
    expect(theirs.signAgreement).toHaveBeenCalledTimes(0);
    expect(result).toBe(expected);
    expect(network.pending(buyer.claim)).toBe(0);
    expect(await theirs.record()).toEqual(before);
  });

  test("is not given for other terms than the agreed ones", async () => {
    const mayCosign = vi.fn(yes);
    const { seller: theirs } = await agreedTalk({ seller: { mayCosign } });
    expect(await answer(theirs.client.receive(await proposalOf(theirs, NOW, "9.5"))))
      .toBe("rejected: buyer substituted the RFQ agreement signing plan");
    expect(mayCosign).toHaveBeenCalledTimes(0);
    expect(theirs.signAgreement).toHaveBeenCalledTimes(0);
  });

  test.each<[string, ClientOptions["mayCosign"]]>([
    ["there is no function for it", undefined],
    ["it says no", () => false],
    ["it gives something else than true", (() => "yes") as unknown as ClientOptions["mayCosign"]],
    ["it fails", () => { throw new Error("rules not loaded"); }],
    ["it fails later", () => Promise.reject(new Error("rules not loaded"))],
  ])("waits for the seller's own decision when %s", async (_case, mayCosign) => {
    const { seller: theirs, network } = await agreedTalk({ seller: { mayCosign } });
    const before = await theirs.record();
    const packet = await proposalOf(theirs);
    // Only the proposal and its arrival are saved, and asking again changes nothing.
    const kept = { ...before, revision: before.revision + 1, agreementProposal: { packet, arrivedAt: NOW } };
    for (let asked = 0; asked < 2; asked += 1) {
      expect(await theirs.client.receive(packet)).toEqual({
        status: "indeterminate",
        code: "negotiation.seller_deciding",
        sentence: "The seller hasn't decided yet.",
        reason: "the Agreement waits for the seller's own approval",
        record: kept,
      });
    }
    expect(theirs.signAgreement).toHaveBeenCalledTimes(0);
    expect(network.pending(buyer.claim)).toBe(0);
    expect(await theirs.record()).toEqual(kept);

    // The same proposal is taken once the seller has decided, and the response stays held in outbox.
    const decided = createDurableRfqLifecycleClient({ ...theirs.options, mayCosign: yes });
    expect(await answer(decided.receive(packet))).toBe("ready");
    expect(theirs.signAgreement).toHaveBeenCalledTimes(1);
    expect(network.pending(buyer.claim)).toBe(0);
    expect((await theirs.record()).outbox.filter(({ packet: item }) => item.kind === "agreement-contribution"))
      .toHaveLength(1);
  });

  type Fault = "signer" | "own check" | "check" | "missing" | "corrupt" | "unsupported" | "unwritable";
  /** A seller with one fault that the test switches on and off, and a buyer that gets its real answers. */
  async function faulty(kind: Fault) {
    const fault = { on: false };
    const base = createInMemoryDurableRfqLifecycleStore<NegotiationSignature>();
    const sign = vi.fn((bytes: Uint8Array) => {
      if (fault.on && kind === "signer") throw new Error("the signer is locked");
      return seller.sign(bytes);
    });
    const opened = await directTalk({
      seller: {
        mayCosign: yes,
        agreementSigner: { ...agreementSigner(seller), sign },
        verifyAgreementContribution({ role }) {
          if (fault.on && (kind === "check" || (kind === "own check" && role === "seller"))) throw new Error("no key");
          return "valid";
        },
        store: {
          create: (record) => base.create(record),
          load(role, jobId) {
            if (fault.on && kind === "missing") return { status: kind };
            if (fault.on && kind === "corrupt") return { status: kind, reason: "the record is damaged" };
            if (fault.on && kind === "unsupported") return { status: kind, version: 1 };
            return base.load(role, jobId);
          },
          compareAndSwap: (...values) => fault.on && kind === "unwritable"
            ? { status: "corrupt", reason: "the record is damaged" }
            : base.compareAndSwap(...values),
        },
      },
    });
    await opened.agreed();
    return { ...opened, fault, sign };
  }

  test.each<Fault>(["signer", "own check", "check", "missing", "corrupt", "unsupported", "unwritable"])(
    "can resume only if the seller has not attempted to sign (%s)",
    async (kind) => {
      const { buyer: ours, seller: theirs, fault, sign } = await faulty(kind);
      fault.on = true;
      expect(await start(ours)).toBe("indeterminate: The transport could not confirm delivery.");
      const waits = await ours.record();
      expect(waits.failure).toBeUndefined();
      expect(waits.outbox.at(-1)?.state).toBe("indeterminate");
      fault.on = false;
      const afterFault = await theirs.record();
      expect(afterFault.agreement).toBeUndefined();
      if (kind === "signer" || kind === "own check") {
        expect(afterFault.agreementSigning).toBe("reserved");
        expect((await ours.client.resumeOutbox(JOB_ID)).status).toBe("indeterminate");
        const restarted = createDurableRfqLifecycleClient(theirs.options);
        expect((await restarted.receive(afterFault.agreementProposal!.packet)).status).toBe("indeterminate");
        expect(await theirs.record()).toEqual(afterFault);
        expect((await ours.record()).failure).toBeUndefined();
        expect((await ours.record()).agreement?.contributions).toHaveLength(1);
        expect(ours.signAgreement).toHaveBeenCalledTimes(1);
        expect(sign).toHaveBeenCalledTimes(1);
        expect(sign.mock.results[0]?.type).toBe(kind === "signer" ? "throw" : "return");
        expect(afterFault.outbox.some(({ packet }) => packet.kind === "agreement-contribution")).toBe(false);
        return;
      }
      expect(sign).not.toHaveBeenCalled();
      expect(await answer(ours.client.resumeOutbox(JOB_ID))).toBe("ready");
      const held = (await theirs.record()).outbox.at(-1)!;
      expect(held).toMatchObject({ state: "pending", attempts: 0, packet: { kind: "agreement-contribution" } });
      expect((await ours.record()).agreement?.finalized).toBeUndefined();
      expect(await answer(ours.client.receive(held.packet))).toBe("ready");
      const { agreement } = await ours.record();
      expect(agreement?.finalized?.signatures).toHaveLength(2);
      expect((await theirs.record()).agreement?.finalized).toEqual(agreement?.finalized);
      expect(ours.signAgreement).toHaveBeenCalledTimes(1);
      expect(sign).toHaveBeenCalledTimes(1);
      expect(new Set(sign.mock.calls.map(([bytes]) => Buffer.from(bytes).toString("base64url"))).size).toBe(1);
      expect(sign.mock.results.filter(({ type }) => type === "return")).toHaveLength(1);
    },
  );

  test("does not infer permission to sign from a missing signing state", async () => {
    const { seller: theirs } = await agreedTalk({ seller: { mayCosign: () => false } });
    const packet = await proposalOf(theirs);
    expect(await answer(theirs.client.receive(packet))).toBe(WAITS);
    const { agreementSigning, ...legacy } = await theirs.record();
    expect(agreementSigning).toBe("unattempted");
    const store = createInMemoryDurableRfqLifecycleStore<NegotiationSignature>();
    expect((await store.create(legacy)).status).toBe("created");
    const restarted = createDurableRfqLifecycleClient({ ...theirs.options, store, mayCosign: yes });
    expect((await restarted.receive(packet)).status).toBe("indeterminate");
    expect(theirs.signAgreement).not.toHaveBeenCalled();
  });

  test("keeps the signing reservation if the final write fails", async () => {
    const base = createInMemoryDurableRfqLifecycleStore<NegotiationSignature>();
    const store: DurableRfqLifecycleStore<NegotiationSignature> = {
      load: (...args) => base.load(...args),
      create: (record) => base.create(record),
      compareAndSwap(role, id, revision, next) {
        if (next.agreement?.finalized) throw new Error("disk full");
        return base.compareAndSwap(role, id, revision, next);
      },
    };
    const { seller: theirs } = await agreedTalk({ seller: { store } });
    const packet = await proposalOf(theirs);
    expect((await theirs.client.receive(packet)).status).toBe("indeterminate");
    const saved = await theirs.record();
    expect(saved.agreementSigning).toBe("reserved");
    const restarted = createDurableRfqLifecycleClient({ ...theirs.options, store: base });
    expect((await restarted.receive(packet)).status).toBe("indeterminate");
    expect(theirs.signAgreement).toHaveBeenCalledTimes(1);
    expect((await base.compareAndSwap("seller", JOB_ID, saved.revision, {
      ...saved, revision: saved.revision + 1, agreementSigning: "unattempted",
    })).status).toBe("corrupt");
    expect(await theirs.record()).toEqual(saved);
  });

  test("is not refused by a buyer that can't check it now", async () => {
    let fails = true;
    const { buyer: ours, seller: theirs } = await agreedTalk({
      buyer: { verifyAgreementContribution() { if (fails) throw new Error("no key"); return "valid"; } },
    });
    await start(ours);
    expect(await answer(theirs.deliver())).toBe("ready");
    const packet = (await theirs.record()).outbox.at(-1)!.packet;
    const before = await ours.record();
    expect((await ours.client.receive(packet)).status).toBe("indeterminate");
    expect(await ours.record()).toEqual(before);
    fails = false;
    expect(await answer(ours.client.receive(packet))).toBe("ready");
    expect((await ours.record()).agreement?.finalized).toEqual((await theirs.record()).agreement?.finalized);
  });

  test("comes for a proposal that names the seller's own accept without a receipt", async () => {
    const { buyer: ours, seller: theirs, fates, offered } = await talk({ seller: { mayCosign: yes } });
    await offered("9");
    fates.seller.push("answer lost");
    await theirs.client.sendAccept(JOB_ID);
    await ours.deliver();
    expect(await status(theirs)).toBe("open");
    expect(await start(ours)).toBe("ready");
    expect(await answer(theirs.deliver())).toBe("ready");
    expect(await theirs.record()).toMatchObject({
      session: { status: "accepted", turnCount: 1 },
      transcript: [{ sequence: 1 }, { sequence: 2 }],
      outbox: [
        { state: "acknowledged" },
        { state: "pending", attempts: 0, packet: { kind: "agreement-contribution" } },
      ],
    });
    expect((await ours.record()).agreement?.finalized).toBeUndefined();
    expect(await answer(ours.client.receive((await theirs.record()).outbox[1]!.packet))).toBe("ready");
    const { agreement } = await ours.record();
    expect(agreement?.finalized?.signatures).toHaveLength(2);
    expect((await theirs.record()).agreement?.finalized).toEqual(agreement?.finalized);
    expect([ours, theirs].map((side) => side.signAgreement.mock.calls.length)).toEqual([1, 1]);
    expect(theirs.signMessage).toHaveBeenCalledTimes(1);
  });

  test.each<[string, "accept" | "counter" | undefined]>([
    ["with no message of the seller", undefined],
    ["with a counter of the seller", "counter"],
    ["with another accept of the seller", "accept"],
  ])("waits when the proposal names no accept that is known, %s", async (_case, own) => {
    const packet = await proposalOf((await agreedTalk()).buyer);
    const { seller: theirs, fates, offered } = await talk({ seller: { mayCosign: yes } });
    await offered("9");
    fates.seller.push("answer lost");
    if (own === "accept") await theirs.client.sendAccept(JOB_ID);
    if (own === "counter") await theirs.client.sendCounter(JOB_ID, proposal("10"));
    const before = await theirs.record();
    expect(await answer(theirs.client.receive(packet)))
      .toBe("indeterminate: the proposal names no accept that is known here");
    expect(await theirs.record()).toEqual(before);
    expect(theirs.signAgreement).toHaveBeenCalledTimes(0);
  });

  test("does not confirm a matching accept hash for substituted terms", async () => {
    const { buyer: ours, seller: theirs, fates, offered } = await talk({ seller: { mayCosign: yes } });
    await offered("9");
    fates.seller.push("answer lost");
    await theirs.client.sendAccept(JOB_ID);
    await ours.deliver();
    const before = await theirs.record();
    expect(await answer(theirs.client.receive(await proposalOf(ours, NOW, "9.5"))))
      .toBe("rejected: buyer substituted the RFQ agreement signing plan");
    expect(await theirs.record()).toEqual(before);
    expect(theirs.signAgreement).not.toHaveBeenCalled();
  });

  test("is not given for an accept without a receipt when the buyer's signature is wrong", async () => {
    const { buyer: ours, seller: theirs, fates, offered } = await talk({ seller: { mayCosign: yes } });
    await offered("9");
    fates.seller.push("answer lost");
    await theirs.client.sendAccept(JOB_ID);
    await ours.deliver();
    const before = await theirs.record();
    const signedByAnother = { ...agreementSigner(buyer), sign: seller.sign };
    const packet = await agreementPacketOf(await ours.record(), "buyer", signedByAnother, NOW);
    expect(await answer(theirs.client.receive(packet))).toBe(`rejected: ${NOT_CONFIRMED}`);
    expect(await theirs.record()).toEqual(before);
  });

  test("is given for one Agreement", async () => {
    const mayCosign = vi.fn(yes);
    const { seller: theirs, sent } = await agreedTalk({ seller: { mayCosign } });
    const first = await proposalOf(theirs);
    const second = await proposalOf(theirs, NOW + 1);
    expect(await answer(theirs.client.receive(first))).toBe("ready");
    const saved = await theirs.record();
    expect(await answer(theirs.client.receive(second))).toBe("talk_accepted");
    expect(await answer(theirs.client.receive(first))).toBe("duplicate");
    expect(mayCosign).toHaveBeenCalledTimes(1);
    expect(theirs.signAgreement).toHaveBeenCalledTimes(1);
    expect(sent.seller.filter((kind) => kind === "agreement-contribution")).toHaveLength(0);
    expect(saved.outbox.filter(({ packet: item, state, attempts }) =>
      item.kind === "agreement-contribution" && state === "pending" && attempts === 0)).toHaveLength(1);
    expect(await theirs.record()).toEqual(saved);
  });
});

describe("without an approval", () => {
  test("no message, repeat, restart or clock signs an Agreement", async () => {
    const { buyer: ours, seller: theirs, fates, clock, offered, countered } = await talk();
    const settle = async () => {
      for (const { client, options } of [ours, theirs]) {
        const restarted = createDurableRfqLifecycleClient(options);
        await restarted.open(openInput());
        await restarted.resumeOutbox(JOB_ID);
        await client.resumeOutbox(JOB_ID);
        await client.getStatus(JOB_ID);
      }
    };
    await offered();
    await countered();
    fates.buyer.push("answer lost");
    await ours.client.sendAccept(JOB_ID);
    await settle();
    await theirs.deliver();
    const { channelId } = await theirs.record();
    const accept = packetOf(channelId, buyer, "accept", 3, { acceptedSequence: 2, repliesTo: 2 });
    for (const time of [NOW, NOW - HOUR, NOW + 60_000]) {
      clock(time);
      await settle();
      await theirs.client.receive(accept);
      await ours.client.sendAccept(JOB_ID);
      expect(await answer(theirs.client.receive(await proposalOf(theirs)))).toBe(WAITS);
    }
    expect([await status(ours), await status(theirs)]).toEqual(["accepted", "accepted"]);
    clock(TOO_LATE);
    await settle();
    expect([await status(ours), await status(theirs)]).toEqual(["timed-out", "timed-out"]);
    expect(ours.signAgreement).toHaveBeenCalledTimes(0);
    expect(theirs.signAgreement).toHaveBeenCalledTimes(0);
  });
});

describe("the end of an accepted talk", () => {
  const abortOf = async (side: Side) => {
    const { channelId, role } = await side.record();
    return packetOf(channelId, role === "buyer" ? seller : buyer, "abort", 104, {});
  };
  /** Puts the side's own signature on the Agreement. */
  const signOn = async (role: "buyer" | "seller", side: Side) =>
    role === "buyer" ? start(side) : answer(side.client.receive(await proposalOf(side)));

  test("a buyer without a reply ends only its wait at the deadline", async () => {
    const opened = await agreedTalk();
    const side = opened.buyer;
    expect(await signOn("buyer", side)).toBe("ready");
    const saved = await side.record();
    opened.clock(NOW + 901_000);
    expect(await status(side)).toBe("accepted");
    expect(await side.record()).toEqual(saved);
    opened.clock(TOO_LATE);
    expect(await status(side)).toBe("accepted");
    const { session, agreement, failure } = await side.record();
    expect({ session, agreement }).toEqual({ session: saved.session, agreement: saved.agreement });
    expect(failure?.class).toBe("timeout");
    expect(await answer(side.client.receive(await abortOf(side)))).toBe("turn_late");
  });

  describe.each(["buyer", "seller"] as const)("for the %s", (role) => {
    test("can't come after its signature on the Agreement", async () => {
      const opened = await agreedTalk();
      const side = opened[role];
      expect(await signOn(role, side)).toBe("ready");
      const saved = await side.record();
      expect(await answer(side.client.sendAbort(JOB_ID))).toBe("talk_accepted");
      const abort = await abortOf(side);
      if (role === "buyer") {
        expect(await answer(side.client.receive(abort))).toBe("talk_accepted");
        expect(await side.record()).toEqual(saved);
        expect(await answer(side.client.receive(abort))).toBe("talk_accepted");
        opened.clock(TOO_LATE);
        expect(await status(side)).toBe("accepted");
        expect(await side.record()).toMatchObject({
          session: saved.session, agreement: saved.agreement, outbox: saved.outbox,
          inboxPacketIds: saved.inboxPacketIds, failure: { class: "timeout", reason: "No answer in time." },
        });
        return;
      }
      expect(await answer(side.client.receive(abort))).toBe("talk_accepted");
      opened.clock(NOW + 901_000);
      expect(await status(side)).toBe("accepted");
      expect(await side.record()).toEqual(saved);
      opened.clock(TOO_LATE);
      expect(await status(side)).toBe("accepted");
      expect(await side.record()).toEqual(saved);
      expect(await answer(side.client.receive(abort))).toBe("talk_accepted");
    });

    test("comes with a stop or the end of the time before its signature", { timeout: 30_000 }, async () => {
      const stopped = (await agreedTalk())[role];
      expect(await answer(stopped.client.receive(await abortOf(stopped)))).toBe("ready");
      expect(await status(stopped)).toBe("aborted");
      const late = await agreedTalk();
      late.clock(TOO_LATE);
      expect(await status(late[role])).toBe("timed-out");
      for (const side of [stopped, late[role]]) {
        expect(await answer(role === "buyer"
          ? side.client.startAgreement(JOB_ID, { generatedAt: NOW, approvedAgreementHash: "a".repeat(64) })
          : side.client.receive(await proposalOf((await agreedTalk()).seller)))).not.toBe("ready");
        expect(side.signAgreement).toHaveBeenCalledTimes(0);
      }
    });

    test("that this side asked for leaves no way to sign", async () => {
      const opened = await agreedTalk();
      const side = opened[role];
      opened.fates[role].push("answer lost");
      await side.client.sendAbort(JOB_ID);
      expect(await status(side)).toBe("accepted");
      expect(await signOn(role, side)).toBe("turn_not_yours");
      expect(side.signAgreement).toHaveBeenCalledTimes(0);
    });

    test.each([
      ["a stop", "talk_ended"],
      ["the end of the time", "turn_late"],
    ])("counts when %s comes while its signer works", async (event, expected) => {
      let meanwhile = async () => {};
      const self = role === "buyer" ? buyer : seller;
      const sign = vi.fn(async (bytes: Uint8Array) => { await meanwhile(); return self.sign(bytes); });
      const opened = await agreedTalk({ hosted: false, [role]: { agreementSigner: { ...agreementSigner(self), sign } } });
      const side = opened[role];
      const abort = await abortOf(side);
      meanwhile = async () => {
        if (event === "a stop") await side.client.receive(abort);
        else opened.clock(TOO_LATE);
      };
      const sentBefore = opened.sent[role].length;
      expect(await signOn(role, side)).toBe(expected);
      expect(sign).toHaveBeenCalledTimes(1);
      expect((await side.record()).agreement).toBeUndefined();
      expect(opened.sent[role]).toHaveLength(sentBefore);
    });
  });

  test.each([
    ["a stop", "talk_ended"],
    ["the end of the time", "turn_late"],
  ])("counts when %s comes while the seller decides", async (event, expected) => {
    let meanwhile = async () => {};
    const { seller: theirs, clock } = await agreedTalk({
      seller: { mayCosign: async () => { await meanwhile(); return true; } },
    });
    const packet = await proposalOf(theirs);
    const abort = await abortOf(theirs);
    meanwhile = async () => {
      if (event === "a stop") await theirs.client.receive(abort);
      else clock(TOO_LATE);
    };
    expect(await answer(theirs.client.receive(packet))).toBe(expected);
    expect(theirs.signAgreement).toHaveBeenCalledTimes(0);
  });
});

describe("the time in the Agreement", () => {
  const WINDOW = 600_000;
  /** Accepted 800 seconds after the start, so the window lies inside the validity of the Listing. */
  async function acceptedLater(sellerClock = NOW + 800_000) {
    const opened = await talk({
      offered: { ...listing(), terms: { deadlineSecAfterCommit: 3_600 } },
      seller: { mayCosign: yes },
    });
    opened.at.buyer = NOW + 800_000;
    // In two steps, because each side waits 900 seconds at most.
    opened.at.seller = Math.min(sellerClock, NOW + 800_000);
    await opened.offered();
    opened.at.seller = sellerClock;
    await opened.countered();
    await opened.buyer.client.sendAccept(JOB_ID);
    await opened.seller.deliver();
    return opened;
  }

  test.each([
    [-WINDOW, "ready"], [WINDOW, "ready"], [-WINDOW - 1, FAR_FROM_CLOCK], [WINDOW + 1, FAR_FROM_CLOCK],
  ])("checks a difference of %i ms against each clock", async (distance, expected) => {
    expect(GENERATED_AT_SKEW_MS).toBe(WINDOW);
    expect(SELLER_KIT_SKEW_MS).toBe(WINDOW);
    const { buyer: ours, seller: theirs, clock } = await acceptedLater();
    const generatedAt = NOW + 800_000 + Math.max(0, distance);
    clock(generatedAt - distance);
    const approval = approvalOf(await ours.record(), generatedAt);
    expect(await answer(ours.client.startAgreement(JOB_ID, approval)), `buyer ${distance}`).toBe(expected);
    const packet = await proposalOf(theirs, generatedAt);
    const before = await theirs.record();
    const sellerResult = await theirs.client.receive(packet);
    if (Math.abs(distance) > WINDOW) {
      expect(sellerResult, `seller ${distance}`).toMatchObject({
        status: "indeterminate",
        reason: "RFQ agreement generation time is too far from this side's clock",
      });
      expect(await theirs.record()).toEqual(before);
      expect(sellerResult.record?.draft).toBeUndefined();
      expect(sellerResult.record?.agreementProposal).toBeUndefined();
    } else {
      expect(await answer(Promise.resolve(sellerResult)), `seller ${distance}`).toBe(expected);
    }
  });

  test.each([
    ["behind", -WINDOW, "ready"],
    ["ahead", WINDOW, "ready"],
    ["too far behind", -WINDOW - 1, "indeterminate: RFQ agreement generation time is too far from this side's clock"],
    ["too far ahead", WINDOW + 1, "indeterminate: RFQ agreement generation time is invalid"],
  ])("is checked by the seller's own clock, here %s", async (_case, distance, expected) => {
    const { buyer: ours, seller: theirs } = await acceptedLater(NOW + 800_000 + distance);
    expect(await start(ours, NOW + 800_000)).toBe("ready");
    const before = await theirs.record();
    const result = await theirs.deliver();
    expect(await answer(Promise.resolve(result))).toBe(expected);
    if (distance > WINDOW) expect(result).toMatchObject({
      status: "indeterminate", reason: "RFQ agreement generation time is invalid",
    });
    expect(theirs.signAgreement).toHaveBeenCalledTimes(expected === "ready" ? 1 : 0);
    if (expected !== "ready") {
      expect(result.record?.draft).toBeUndefined();
      expect(await theirs.record()).toEqual(before);
      expect(result.record?.agreementProposal).toBeUndefined();
    }
  });

  test("may lie before the seller saved the accept, and both sides finalize", async () => {
    const opened = await talk({ seller: { mayCosign: yes } });
    const { buyer: ours, seller: theirs, at } = opened;
    await opened.offered();
    await opened.countered();
    await ours.client.sendAccept(JOB_ID);
    // The seller reads its mailbox 5 seconds after the buyer's accept.
    at.seller = NOW + 5_000;
    await theirs.deliver();
    expect((await theirs.record()).session.awaitingSince).toBe(NOW + 5_000);
    expect(await start(ours, NOW)).toBe("ready");
    expect(await answer(theirs.deliver())).toBe("ready");
    at.buyer = NOW + 6_000;
    const held = (await theirs.record()).outbox.find(({ packet }) => packet.kind === "agreement-contribution");
    expect(held).toMatchObject({ state: "pending", attempts: 0 });
    expect(await answer(ours.client.receive(held!.packet))).toBe("ready");
    const { agreement } = await ours.record();
    expect(agreement?.finalized?.generatedAt).toBe(NOW);
    expect(agreement?.finalized?.signatures).toHaveLength(2);
    expect((await theirs.record()).agreement?.finalized).toEqual(agreement?.finalized);
  });

  test("allows generation at the saved accept and refuses one millisecond earlier for the buyer", async () => {
    const { buyer: ours, clock } = await acceptedLater();
    clock(NOW + 1_600_000);
    expect(await start(ours, NOW + 800_000)).toBe(FAR_FROM_CLOCK);
    const record = await ours.record();
    expect(agreementOf(record, NOW + 800_000).generatedAt).toBe(NOW + 800_000);
    expect(() => agreementOf(record, NOW + 799_999)).toThrow("generation time is invalid");
    expect(() => agreementOf(record, NOW + 200_000)).toThrow("generation time is invalid");
  });

  test("lies inside the validity of the Listing to the millisecond", async () => {
    const { buyer: ours } = await agreedTalk();
    const record = await ours.record();
    const { notBefore, notAfter } = record.authority.verifiedListing.listing.validity;
    const at = (awaitingSince: number) => ({ ...record, session: { ...record.session, startedAt: Math.min(NOW, awaitingSince), awaitingSince } });
    expect(agreementOf(at(notBefore), notBefore).generatedAt).toBe(notBefore);
    expect(() => agreementOf(at(notBefore - 1), notBefore - 1)).toThrow("generation time is invalid");
    expect(agreementOf(at(notAfter!), notAfter!).generatedAt).toBe(notAfter);
    expect(() => agreementOf(at(notAfter!), notAfter! + 1)).toThrow("generation time is invalid");
  });
});

test("an offer at the agreed price signs nothing", async () => {
  const { buyer: ours, seller: theirs } = await talk({ seller: { mayCosign: yes } });
  await ours.client.sendOffer(JOB_ID, proposal("9"));
  await theirs.deliver();
  expect(await answer(ours.client.startAgreement(JOB_ID, { generatedAt: NOW, approvedAgreementHash: "a".repeat(64) })))
    .toBe("rejected: buyer may start agreement only after RFQ acceptance");
  expect(ours.signAgreement).toHaveBeenCalledTimes(0);
  expect(theirs.signAgreement).toHaveBeenCalledTimes(0);
});
