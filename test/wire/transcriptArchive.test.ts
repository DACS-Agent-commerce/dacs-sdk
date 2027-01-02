import { expect, test } from "vitest";
import { deriveRfqAgreement } from "../../src/negotiate/rfqAgreement.js";
import { purchaseDeal } from "../../src/wire/purchaseDeal.js";
import { transcriptPurchase } from "../support/transcriptPurchase.js";

const roles = ["buyer", "seller"] as const;

test("The plan comes from the saved talk, and strict ends gate the first purchase pointer on both sides", async () => {
  const p = await transcriptPurchase({ strict: true });
  const { jobId, preparedAt, generatedAt, side } = p;
  const { source: buyerSource } = side("buyer");
  const { ends, record } = buyerSource;
  expect(record.session.timeoutMs).toBe(60_000);
  expect(ends.session).toBe(preparedAt + 3_600_000);
  expect(ends.session).toBe(buyerSource.talk.endsAt + 1_800_000);
  const plan = deriveRfqAgreement({ ...record.authority, session: record.session, generatedAt: preparedAt + 1 });
  expect(plan).toEqual(record.agreement!.plan.draft);
  expect(plan.generatedAt).toBe(generatedAt);
  type Host = Parameters<typeof purchaseDeal>[0];
  type Job = Parameters<Host["swap"]>[0];
  for (const role of roles) {
    const fields: (keyof Job["ends"])[] = ["session", "command", "delegation"];
    if (role === "buyer") fields.push("approval");
    for (const field of fields) for (const delta of [-1, 0, 1]) {
      const { source, value } = side(role);
      const { agreementHash, talk, record: local } = source;
      const deadline = value.agreement.terms.deadline;
      const now = talk.closedAt! + 1;
      const job: Job = {
        jobId, role, operationId: role === "buyer" ? "order" : jobId, authority: local.authority,
        lifecycle: { revision: local.revision, session: local.session, finalized: value.agreement },
        talk: { revision: talk.revision, endsAt: talk.endsAt, closedAt: talk.closedAt }, ends: source.ends, stopped: false,
        ...(role === "buyer" ? { preparedAt, queuedAt: generatedAt, topPrice: "2.4" } :
          { arrivedAt: generatedAt, boundHash: agreementHash, admission: { agreementHash, admittedAt: now } }),
      };
      job.ends[field] = deadline + delta;
      let pointers = 0;
      const host: Host = {
        withJob: (_id, run) => run(), clock: () => now, read: () => job,
        authorized: () => true, talkAllowed: () => true, resolve: async () => ({ ok: true, value }),
        swap: (current, pointer) => { pointers++; current.talk.purchase = pointer; return true; },
      };
      const result = await purchaseDeal(host, jobId, agreementHash, "adopt");
      expect(result, role + " " + field).toEqual(delta < 0 ? { ok: true, value } : { ok: false, code: "agreement" });
      expect(pointers).toBe(delta < 0 ? 1 : 0);
    }
  }
});
