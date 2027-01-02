import { expect, test, vi } from "vitest";
import { resolveExchange, type LocalView } from "../../src/negotiate/directAgreementResolution.js";
import { generatedAt } from "../support/directAgreement.js";
import { exchangeViews } from "../support/directAgreementExchange.js";
import { sixHours } from "../support/directAgreementExamples.js";

const { agreementHash, draft, signatures } = sixHours;
const jobId = draft.jobId;
const valid = () => "valid" as const;

async function finals() {
  const { closed, returning, response } = await exchangeViews();
  returning.record.inboxPacketIds.push(response.packetId);
  returning.record.agreement = structuredClone(closed.record.agreement!);
  returning.closedAt = generatedAt;
  return [returning, closed].map((view: Omit<typeof closed, "purchase">, index): LocalView => ({
    ...view, storeVersion: 1, operationId: index ? jobId : "order",
    signatureSlots: { agreement: { generatedAt, agreementHash, signature: signatures[index]! } },
  }));
}

test("Local only returns the accepted session and the exact private phase on both sides", async () => {
  for (const view of await finals()) {
    const verify = vi.fn(valid);
    const output = { agreementHash, turnCount: 2 };
    expect(await resolveExchange(view, agreementHash, verify)).toEqual({ ok: true, value: {
      agreement: { ...draft, signatures }, agreementHash, rfqSession: view.record.session,
      output, contextDelta: { "negotiate-rfq": output },
      phaseSummary: [{ index: 0, kind: "negotiate-rfq", outcome: "ok" }],
    } });
    expect(verify.mock.calls).toMatchObject([[{ role: "buyer" }], [{ role: "seller" }]]);
  }
});

test("Local only checks both packet IDs, contributions, slot and requested hash", async () => {
  for (const saved of await finals()) {
    const alter = [
      (v: LocalView) => v.record.inboxPacketIds.pop(),
      (v: LocalView) => v.record.outbox.pop(),
      (v: LocalView) => { v.record.outbox.at(-1)!.packet.packetId = "a".repeat(64); },
      (v: LocalView) => { v.record.agreement!.contributions.reverse(); },
      (v: LocalView) => { delete v.signatureSlots.agreement!.signature; },
      (v: LocalView) => { v.signatureSlots.agreement!.signature = signatures[v.record.role === "buyer" ? 1 : 0]!; },
      (v: LocalView) => { delete v.agreementApproval; },
      (v: LocalView) => { delete v.closedAt; },
    ];
    for (const corrupt of alter) {
      const view = structuredClone(saved);
      corrupt(view);
      expect((await resolveExchange(view, agreementHash, valid)).ok).toBe(false);
    }
    expect((await resolveExchange(saved, "b".repeat(64), valid)).ok).toBe(false);
    for (const role of ["buyer", "seller"]) {
      expect(await resolveExchange(saved, agreementHash, input => input.role === role ? "invalid" : "valid"))
        .toEqual({ ok: false, code: "agreement" });
    }
    expect(await resolveExchange(saved, agreementHash, () => { throw new Error(); }))
      .toEqual({ ok: false, code: "proof" });
  }
});

test("Pointer, session and commitment match the same retained final and generation", async () => {
  for (const view of await finals()) {
    view.purchase = { jobId, operationId: view.operationId, agreementHash };
    view.generation = 1;
    view.agreementBinding = { agreementHash, generation: 1 };
    view.session = { agreementHash, agreement: { ...draft, signatures } };
    view.commitment = { agreementHash, pattern: "rfq" };
    expect((await resolveExchange(view, agreementHash, valid)).ok).toBe(true);
    for (const change of [
      { purchase: { ...view.purchase, operationId: "other" } },
      { purchase: { ...view.purchase, jobId: "other" } },
      { purchase: { ...view.purchase, agreementHash: "other" } },
      { generation: 2 }, { agreementBinding: { agreementHash: "other", generation: 1 } },
      { session: { agreementHash: "other" } },
      { session: { agreementHash, agreement: { ...draft, signatures: [] } } },
      { commitment: { agreementHash, pattern: "fixed-price" } },
      { commitment: { agreementHash: "other", pattern: "rfq" } },
    ]) {
      expect((await resolveExchange({ ...view, ...change }, agreementHash, valid)).ok).toBe(false);
    }
  }
});

test("Two waits check the saved mark against queue or arrival and the local clock", async () => {
  for (const view of await finals()) {
    const end = generatedAt + (view.record.role === "buyer" ? 330_000 : 300_000);
    view.lastClock = end + 1;
    view.closedAt = end;
    expect((await resolveExchange(view, agreementHash, valid)).ok).toBe(true);
    for (const closedAt of [end + 1, generatedAt - 1, NaN]) {
      expect((await resolveExchange({ ...view, closedAt }, agreementHash, valid)).ok).toBe(false);
    }
    expect((await resolveExchange({ ...view, B: end - 1 }, agreementHash, valid)).ok).toBe(false);
    expect((await resolveExchange({ ...view, lastClock: end - 1 }, agreementHash, valid)).ok).toBe(false);
  }
});

function mark(view: LocalView, time: number) {
  view.record.updatedAt = time;
  view.lastClock = time;
  view.closedAt = time;
}

test.each(["buyer", "seller"] as const)("%s proposal must fit the wait after acceptance", async role => {
  const view = (await finals())[role === "buyer" ? 0 : 1]!;
  const { session, agreementProposal, outbox } = view.record;
  const end = session.awaitingSince + session.timeoutMs;
  for (const time of [end, end + 1]) {
    if (agreementProposal) agreementProposal.arrivedAt = time;
    Object.assign(outbox.at(-1)!, { queuedAt: time, updatedAt: time });
    mark(view, time);
    expect((await resolveExchange(view, agreementHash, valid)).ok).toBe(time === end);
  }
});

test("Buyer queue time is bounded by generation and the last proposal time", async () => {
  const view = (await finals())[0]!;
  const { session, outbox } = view.record;
  view.B = generatedAt + session.timeoutMs + 30_000;
  mark(view, generatedAt + 1);
  outbox.at(-1)!.updatedAt = generatedAt + 1;
  for (const time of [generatedAt - 1, generatedAt, generatedAt + 1]) {
    outbox.at(-1)!.queuedAt = time;
    expect((await resolveExchange(view, agreementHash, valid)).ok).toBe(time === generatedAt);
  }
});

test("Seller response follows arrival and closure follows acceptance", async () => {
  const view = (await finals())[1]!;
  const { session, agreementProposal } = view.record;
  mark(view, generatedAt + 1);
  agreementProposal!.arrivedAt = generatedAt + 1;
  expect((await resolveExchange(view, agreementHash, valid)).ok).toBe(false);
  agreementProposal!.arrivedAt = generatedAt;
  session.awaitingSince = generatedAt + 2;
  expect((await resolveExchange(view, agreementHash, valid)).ok).toBe(false);
});

test("Seller resolution checks the proposal target cutoff and first arrival skew", async () => {
  const view = (await finals())[1]!;
  const { session, agreementProposal, outbox } = view.record;
  view.B = generatedAt + session.timeoutMs + 30_000 - 1;
  expect((await resolveExchange(view, agreementHash, valid)).ok).toBe(false);
  session.timeoutMs = 900_000;
  view.B = generatedAt + session.timeoutMs + 30_000;
  for (const delay of [600_000, 600_001]) {
    const time = generatedAt + delay;
    agreementProposal!.arrivedAt = time;
    Object.assign(outbox.at(-1)!, { queuedAt: time, updatedAt: time });
    mark(view, time);
    expect((await resolveExchange(view, agreementHash, valid)).ok).toBe(delay === 600_000);
  }
});
