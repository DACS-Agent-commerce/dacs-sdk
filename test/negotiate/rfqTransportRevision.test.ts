import { expect, it, vi } from "vitest";

it.each([false, true])("transport reasons and rejected turns with Phase 1 = %s", async phaseOneWire => {
  vi.resetModules();
  vi.doMock("../../src/wire/revision.js", () => ({ phaseOneWire }));
  const { openTalk, JOB_ID, proposal } = await import("../support/negotiationTalk.js");
  const { buyer } = await openTalk({ hosted: false, buyer: { transport: {
    publish: async () => ({ disposition: "indeterminate", reason: "waiting for transport" }),
    reconcile: async () => ({ disposition: "rejected", reason: "transport declined" }),
  } } });
  const result = await buyer.client.sendOffer(JOB_ID, proposal("8"));
  expect(result).toMatchObject({
    status: "indeterminate",
    reason: phaseOneWire ? expect.stringContaining("could not confirm delivery") : "waiting for transport",
  });
  const rejected = await buyer.client.resumeOutbox(JOB_ID);
  expect(rejected).toMatchObject({
    status: "rejected",
    reason: phaseOneWire ? expect.stringContaining("delivery was refused") : "transport declined",
  });
  const { failure } = await buyer.record();
  if (phaseOneWire) expect(failure).toBeUndefined();
  else expect(failure).toMatchObject({ class: "transport", reason: "transport declined" });
  await buyer.client.sendAbort(JOB_ID, "unspecified");
  expect(buyer.signMessage).toHaveBeenCalledTimes(phaseOneWire ? 2 : 1);
}, 30_000);
