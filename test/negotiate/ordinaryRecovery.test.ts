import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  createDurableRfqLifecycleClient, createFsDurableRfqLifecycleStore, sweepOverdueRfqTalks, type NegotiationSignature,
} from "../../src/negotiate/index.js";
import { agreedTalk, answer, packetOf, start, status, talk, type Side } from "../support/negotiationConnection.js";
import { JOB_ID, NOW, proposal, seller, openInput } from "../support/negotiationTalk.js";

const numbers = async (side: Side) => (await side.record()).transcript.map(entry => entry.sequence);

describe("ordinary pending turns and stops", () => {
  test("a signed reply proves receipt independently of the counter price", async () => {
    const { buyer: ours, fates } = await talk();
    fates.buyer.push("answer lost");
    await ours.client.sendOffer(JOB_ID, proposal("8"));
    const { channelId } = await ours.record();
    const packet = packetOf(channelId, seller, "counter", 2, { amount: "50", repliesTo: 1 });
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await answer(ours.client.receive(packet))).toBe("price_range");
      const record = await ours.record();
      expect(record.outbox[0]?.state).toBe("acknowledged");
      expect(record.transcript.map(entry => entry.sequence)).toEqual([1]);
      expect(record.inboxPacketIds).toEqual([]);
    }
  });

  test("goes out over a message without a receipt, and nothing after it counts", async () => {
    const { buyer: ours, seller: theirs, fates, sent } = await talk();
    fates.buyer.push("answer lost", "never arrives", "never arrives");
    await ours.client.sendOffer(JOB_ID, proposal("8"));
    await ours.client.sendAbort(JOB_ID, "withdrawn");
    // A second request sends the same stop again.
    await ours.client.sendAbort(JOB_ID, "unspecified");
    expect(ours.signMessage).toHaveBeenCalledTimes(2);
    expect(sent.buyer[2]).toBe(sent.buyer[1]);
    const { channelId } = await ours.record();
    const afterStop = packetOf(channelId, seller, "counter", 500, { amount: "9", repliesTo: 1 });
    expect(await answer(ours.client.receive(afterStop))).toBe("talk_ended");
    await ours.client.resumeOutbox(JOB_ID);
    expect(await status(ours)).toBe("aborted");
    expect(await numbers(ours)).toEqual([101]);
    expect(await answer(theirs.deliver())).toBe("ready");
    expect(await answer(theirs.deliver())).toBe("ready");
    expect(await numbers(theirs)).toEqual([1, 101]);
  });

  test("from both sides at the same time ends the talk on both sides", async () => {
    const { buyer: ours, seller: theirs, offered, fates } = await talk();
    await offered();
    fates.buyer.push("answer lost");
    fates.seller.push("answer lost");
    await ours.client.sendAbort(JOB_ID);
    await theirs.client.sendAbort(JOB_ID);
    expect(await answer(ours.deliver())).toBe("ready");
    expect(await answer(theirs.deliver())).toBe("ready");
    expect([await status(ours), await status(theirs)]).toEqual(["aborted", "aborted"]);
  });
});

test.each([false, true])("sweeps keep the opening rules on disk, hosted %s", { timeout: 30_000 }, async hosted => {
  const parent = await mkdtemp(join(tmpdir(), "ordinary-sweep-"));
  const options = { dir: join(parent, "records"), role: "buyer" as const, integrityKey: randomBytes(32) };
  try {
    const store = await createFsDurableRfqLifecycleStore<NegotiationSignature>(options);
    const { buyer, fates, clock } = await talk({ hosted, buyer: { store } });
    clock(NOW + 100_000);
    fates.buyer.push("never arrives");
    await buyer.client.sendOffer(JOB_ID, proposal("8"));
    const snapshot = await buyer.record();
    expect(snapshot.rules).toBe(hosted ? "hosted" : "ordinary");
    expect(await sweepOverdueRfqTalks(options, () => NOW + 900_001)).toEqual({ ended: hosted ? 0 : 1, unreadable: 0 });
    const reopened = await createFsDurableRfqLifecycleStore<NegotiationSignature>(options);
    const client = createDurableRfqLifecycleClient({ ...buyer.options, store: reopened });
    if (hosted) {
      expect(await sweepOverdueRfqTalks(options, () => NOW + 1_000_001)).toEqual({ ended: 1, unreadable: 0 });
    }
    const result = await client.getStatus(JOB_ID);
    expect(result).toMatchObject({ status: "ok", record: { rules: snapshot.rules, session: { status: "timed-out" } } });
    expect(buyer.signMessage).toHaveBeenCalledTimes(1);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("restarting after a signed out-of-band reply sends no automatic stop", async () => {
  const { buyer, sent, fates } = await talk();
  fates.buyer.push("never arrives");
  await buyer.client.sendOffer(JOB_ID, proposal("8"));
  const { channelId } = await buyer.record();
  const reply = packetOf(channelId, seller, "counter", 2, { amount: "50", repliesTo: 1 });
  const restarted = () => createDurableRfqLifecycleClient(buyer.options);
  expect(await answer(restarted().receive(reply))).toBe("price_range");
  expect(await answer(restarted().resumeOutbox(JOB_ID))).toBe("ready");
  expect(await numbers(buyer)).toEqual([1]);
  expect(sent.buyer).toHaveLength(1);
  expect(buyer.signMessage).toHaveBeenCalledTimes(1);
});

test("a signed response acknowledges the pending proposal on the published wire", async () => {
  const { buyer, seller, fates } = await agreedTalk();
  fates.buyer.push("answer lost");
  expect(await start(buyer)).toBe("indeterminate: no answer");
  await seller.deliver();
  await buyer.deliver();
  const record = await buyer.record();
  expect(record.outbox.at(-1)).toMatchObject({ state: "acknowledged", packet: { kind: "agreement-proposal" } });
  expect(record.outbox.at(-1)?.reason).toBeUndefined();
  expect(record.agreement?.finalized?.signatures).toHaveLength(2);
});

test("an ordinary record cannot be reopened as a hosted duplicate", async () => {
  const { buyer } = await talk();
  const host = createDurableRfqLifecycleClient({
    ...buyer.options,
    numberFloor: () => 0, firstSubmitted: () => null, firstArrival: () => NOW, mayConfirmReply: () => true,
  });
  expect((await host.open(openInput())).status).toBe("conflict");
  expect((await host.getStatus(JOB_ID)).status).toBe("unavailable");
  expect((await buyer.record()).revision).toBe(0);
});
