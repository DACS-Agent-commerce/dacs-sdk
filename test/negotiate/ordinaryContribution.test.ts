import { expect, test } from "vitest";
import { agreedTalk, start } from "../support/negotiationConnection.js";
import { JOB_ID, NOW } from "../support/negotiationTalk.js";

test("ordinary seller saves and reloads a refused contribution after finalizing", async () => {
  const { buyer, seller, fates } = await agreedTalk();
  expect(await start(buyer)).toBe("ready");
  fates.seller.push("refused");
  const result = await seller.deliver();
  const reason = "the other side refused it";
  expect(result.status).toBe("rejected");
  const saved = await seller.record();
  expect(saved.agreement?.finalized?.signatures).toHaveLength(2);
  const entry = saved.outbox.at(-1)!;
  expect(entry).toMatchObject({ packet: { kind: "agreement-contribution" }, state: "rejected", reason });
  expect(saved.failure).toEqual({ failureVersion: "1", class: "transport", packetId: entry.packet.packetId, reason, recordedAt: NOW });
  expect(result).toEqual({ status: "rejected", reason, record: saved });
  expect(await seller.options.store.load("seller", JOB_ID)).toEqual({ status: "ok", record: saved });
});
