import { expect, it, vi } from "vitest";

it.each([false, true])("status and buyer deadline with Phase 1 = %s", async phaseOneWire => {
  vi.resetModules();
  vi.doMock("../../src/wire/revision.js", () => ({ phaseOneWire }));
  const { talk } = await import("../support/negotiationConnection.js");
  const { NOW, JOB_ID } = await import("../support/negotiationTalk.js");
  const { buyer, seller, offered, clock } = await talk();
  await offered();
  const saved = await seller.record();
  clock(NOW + 900_001);
  await seller.client.getStatus(JOB_ID);
  if (phaseOneWire) expect((await seller.record()).failure?.class).toBe("timeout");
  else expect(await seller.record()).toEqual(saved);

  // The buyer has one last read only under the newer revision.
  await buyer.client.sendAbort(JOB_ID, "unspecified");
  expect((await buyer.record()).session.status).toBe(phaseOneWire ? "aborted" : "timed-out");
}, 30_000);
