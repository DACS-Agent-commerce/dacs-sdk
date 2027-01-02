import { expect, test } from "vitest";
import {
  createDurableRfqLifecycleClient, createInMemoryDurableRfqLifecycleStore, type NegotiationSignature,
} from "../../src/negotiate/index.js";
import { prepareRfqTranscript } from "../../src/negotiate/rfqTranscript.js";
import { phaseOneWire } from "../../src/wire/revision.js";
import { agreedTalk, proposalOf, start, talk, type Side } from "../support/negotiationConnection.js";
import { JOB_ID, NOW, openInput, proposal } from "../support/negotiationTalk.js";

test("ordinary seller saves a transport rejection of its finalized Agreement contribution", async () => {
  expect(phaseOneWire).toBe(false);
  const reason = "contribution refused";
  let before: Awaited<ReturnType<Side["record"]>> | undefined;
  let opened: Awaited<ReturnType<typeof talk>>;
  opened = await talk({
    seller: {
      mayCosign: () => true,
      transport: {
        async publish(packet) {
          if (packet.kind !== "agreement-contribution") return opened.network.transport.publish(packet);
          before = await opened.seller.record();
          return { disposition: "rejected", reason };
        },
        reconcile: (packet) => opened.network.transport.reconcile(packet),
      },
    },
  });
  await opened.agreed();
  expect(await start(opened.buyer)).toBe("ready");
  const result = await opened.seller.deliver();
  const saved = await opened.seller.record();

  const entry = saved.outbox.at(-1);
  expect(saved.agreement?.finalized?.signatures).toHaveLength(2);
  expect(entry?.packet.kind).toBe("agreement-contribution");
  if (result.record !== undefined) expect(result.record).toEqual(saved);
  if (before !== undefined) {
    expect(before.agreement?.finalized).toEqual(saved.agreement?.finalized);
    expect(before.outbox.at(-1)).toMatchObject({ packet: entry?.packet, state: "pending", attempts: 0 });
  }

  expect({
    published: before !== undefined,
    status: result.status,
    reason: "reason" in result ? result.reason : undefined,
    returnedRecord: result.record !== undefined,
    state: entry?.state,
    attempts: entry?.attempts,
    entryReason: entry?.reason,
    failure: saved.failure?.class,
  }).toEqual({
    published: true,
    status: "rejected",
    reason,
    returnedRecord: true,
    state: "rejected",
    attempts: 1,
    entryReason: reason,
    failure: "transport",
  });
  expect(saved.failure).toMatchObject({ packetId: entry?.packet.packetId, reason });
});

test("Duplicate, refusal and write preserve legacy record fields", async () => {
  const { buyer } = await talk();
  const old = { ...await buyer.record() };
  Reflect.deleteProperty(old, "rules");
  Reflect.deleteProperty(old, "processedMessages");
  const store = createInMemoryDurableRfqLifecycleStore<NegotiationSignature>();
  expect((await store.create(old)).status).toBe("created");
  const client = createDurableRfqLifecycleClient({ ...buyer.options, store });
  expect.soft(await client.open(openInput())).toStrictEqual({ status: "duplicate", record: old });
  const result = await client.respond(JOB_ID, () => ({ action: "accept" }));
  expect.soft(result).toMatchObject({ status: "rejected" });
  expect.soft("record" in result && result.record).toStrictEqual(old);
  expect((await client.sendOffer(JOB_ID, proposal("8"))).status).toBe("ready");
  const saved = await store.load("buyer", JOB_ID);
  if (saved.status !== "ok") throw new Error(saved.status);
  expect(saved.record.transcript).toHaveLength(1);
  expect(Object.keys(saved.record).sort()).toEqual(Object.keys(old).sort());
});

test("an ordinary Agreement start for an unknown job is rejected", async () => {
  const { buyer } = await agreedTalk();
  const client = createDurableRfqLifecycleClient({ ...buyer.options, store: createInMemoryDurableRfqLifecycleStore<NegotiationSignature>() });
  const agreementHash = "a".repeat(64);
  const result = await client.startAgreement(JOB_ID, { generatedAt: NOW, approvedAgreementHash: agreementHash });
  expect(result).toMatchObject({ status: "rejected", code: "negotiation.talk_unknown" });
});

test("Ordinary clients have no local proof entry point", async () => {
  const { buyer } = await talk();
  expect(buyer.client).not.toHaveProperty("applySavedProof");
});

test("A timeout saved during publish gives only the saved reason and record", async () => {
  const side = await talk();
  const { options, client } = side.buyer;
  const sending = createDurableRfqLifecycleClient({
    ...options,
    transport: {
      ...options.transport,
      async publish() {
        side.clock(NOW + 900_001);
        await client.sendOffer(JOB_ID, proposal("8"));
        return { disposition: "acknowledged" };
      },
    },
  });
  const result = await sending.sendOffer(JOB_ID, proposal("8"));
  const record = await side.buyer.record();
  expect(record.failure?.class).toBe("timeout");
  expect(result).toStrictEqual({ status: "rejected", reason: record.failure!.reason, record });
});

test("Transcript replay preserves the first failure and accepts empty replies", async () => {
  const { buyer, seller } = await agreedTalk();
  await start(buyer);
  await seller.deliver();
  const record = await seller.record();
  const messages = record.transcript.map(entry => JSON.parse(Buffer.from(entry.message, "base64url").toString()));
  const check = (index: number, patch: object) => prepareRfqTranscript({
    session: record.session, agreement: record.agreement!.finalized!, generatedAt: NOW,
    messages: messages.map((message, i) => index === i ? { ...message, ...patch } : message),
  }, () => "pass");
  const invalid = (reason: string) => ({ decision: "fail", code: "rfq.transcript_invalid", reason });
  expect.soft(await check(2, { refs: { repliesTo: 1 } })).toStrictEqual(invalid("RFQ transcript acceptance is not exact"));
  expect.soft(await check(2, { body: { rfqBodyVersion: "1", acceptedSequence: 1 } })).toStrictEqual(
    invalid("RFQ transcript acceptance is not exact"),
  );
  expect.soft(await check(1, { type: "accept", body: { rfqBodyVersion: "1", acceptedSequence: 1 } })).toStrictEqual(
    invalid("RFQ transcript proposal type is invalid"),
  );
  expect.soft(await check(2, { type: "reject", sender: messages[1].sender })).toStrictEqual({
    decision: "fail", reason: "RFQ transcript member turn order is invalid",
  });
  expect.soft(await check(0, { body: { rfqBodyVersion: "1", price: { currency: "DEM", amount: "bad" } } })).toStrictEqual({
    decision: "fail", reason: "RFQ proposal is malformed",
  });
  expect((await check(1, { refs: {} })).decision).toBe("pass");
});

test.each([false, true])("No second load before signing, resumed %s", async resumed => {
  const { buyer } = await talk();
  const { options } = buyer;
  if (resumed) {
    buyer.signMessage.mockRejectedValueOnce(new Error("offline"));
    await buyer.client.sendOffer(JOB_ID, proposal("8"));
    expect((await buyer.record()).draft).toBeDefined();
  }
  const events: string[] = [];
  const client = createDurableRfqLifecycleClient({
    ...options,
    store: { ...options.store, load(...args) { events.push("load"); return options.store.load(...args); } },
    signChannelMessage(...args) { events.push("sign"); return options.signChannelMessage(...args); },
  });
  const result = await (resumed ? client.resumeOutbox(JOB_ID) : client.sendOffer(JOB_ID, proposal("8")));
  expect(result.status).toBe("ready");
  expect(events.slice(0, 2)).toEqual(["load", "sign"]);
});

test("Finalization and proposal acknowledgement use receipt time before verification", async () => {
  const side = await agreedTalk();
  side.fates.buyer.push("answer lost");
  await start(side.buyer);
  await side.seller.deliver();
  const { options } = side.buyer;
  const client = createDurableRfqLifecycleClient({
    ...options,
    verifyAgreementContribution(input) {
      side.at.buyer += 10;
      return options.verifyAgreementContribution(input);
    },
  });
  const packet = (await side.seller.record()).outbox.at(-1)!.packet;
  expect(packet.kind).toBe("agreement-contribution");
  expect((await client.receive(packet)).status).toBe("ready");
  const saved = await side.buyer.record();
  expect(side.at.buyer).toBeGreaterThan(NOW);
  expect(saved.agreement?.finalized).toBeDefined();
  expect(saved.outbox.at(-1)).toMatchObject({ state: "acknowledged", updatedAt: NOW });
  expect(saved.updatedAt).toBe(NOW);
});

test("A different saved proposal takes precedence over a pending stop", async () => {
  const { buyer, seller, fates } = await agreedTalk({ seller: { mayCosign: () => false } });
  await start(buyer);
  await seller.deliver();
  fates.seller.push("never arrives");
  await seller.client.sendAbort(JOB_ID);
  const record = await seller.record();
  expect(record.agreementProposal).toBeDefined();
  expect(record.outbox.at(-1)).toMatchObject({ state: "indeterminate", packet: { kind: "turn" } });
  const result = await seller.client.receive(await proposalOf(buyer, NOW + 1));
  expect(result).toMatchObject({ status: "rejected", code: "negotiation.talk_accepted", record });
  expect(await seller.record()).toStrictEqual(record);
});

test("A duplicate open rejects a different authority before reloading the job", async () => {
  const { buyer, seller } = await talk();
  const { options } = buyer;
  const existing = await seller.record();
  const conflict = { status: "conflict", reason: "RFQ lifecycle store returned a different job authority" };
  const other = createDurableRfqLifecycleClient({
    ...options, store: { ...options.store, create: () => ({ status: "existing", record: existing }) },
  });
  expect(await other.open(openInput())).toStrictEqual(conflict);
  // Legacy records store only role and binding authority. Later stores also distinguish the opening rules.
  if ("rules" in existing) {
    const hosted = createDurableRfqLifecycleClient({
      ...options, numberFloor: () => 0, firstSubmitted: () => null, firstArrival: () => NOW, mayConfirmReply: () => true,
    });
    expect(await hosted.open(openInput())).toStrictEqual(conflict);
  }
});
