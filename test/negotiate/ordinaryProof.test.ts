import { expect, test } from "vitest";
import { talk } from "../support/negotiationConnection.js";
import { JOB_ID, proposal } from "../support/negotiationTalk.js";

test("ordinary saved proof cannot confirm a pending packet", async () => {
  const { buyer, fates } = await talk();
  fates.buyer.push("never arrives");
  await buyer.client.sendOffer(JOB_ID, proposal("8"));
  const record = await buyer.record();
  const entry = record.outbox[0]!;
  expect(entry).toMatchObject({ state: "indeterminate", attempts: 1 });
  expect(buyer.client).not.toHaveProperty("applySavedProof");
  expect(await buyer.record()).toStrictEqual(record);
});
