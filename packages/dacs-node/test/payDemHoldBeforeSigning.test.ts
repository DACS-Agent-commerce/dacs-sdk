/**
 * A DEM payment takes its hold at the wallet before anything of it is stored or signed. These tests stop
 * workers between the steps, wake them up late, move the clocks and put two databases on one wallet, over
 * the real track, buyer database and wallet-spend service.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { payDemUnbegunHoldEvidenceHash } from "@kynesyslabs/dacs";

import { DacsPayDemDeadlinePassedError } from "../src/payDemOrderDeadline.js";
import {
  BETWEEN_PASSES_MS,
  JOB_ID,
  LATER_JOB_ID,
  SIGNED,
  closePayDemBuyers,
  payDemBuyer,
  paymentAuthority,
  type Buyer,
} from "./helpers/payDemBuyer.js";
import {
  CONFIRMED_HASH,
  demosHold,
  recordedTransaction,
  type DemosNodeState,
} from "./helpers/walletSpendDemosNode.js";

const PAID = { state: "final", outcome: "success" };
const UNPAID = { state: "operator-action", reasonCode: "pay-dem-deadline-passed-unpaid" };
const UNCONFIRMED_AFTER_DEADLINE = { state: "indeterminate", reasonCode: "pay-dem-unconfirmed-after-deadline" };
const UNSIGNED_OPEN = { state: "indeterminate", reasonCode: "pay-dem-prepared-transfer-checkpoint-missing" };
const SAVED_OPEN = { state: "indeterminate", reasonCode: "pay-dem-prepared-transfer-pending" };
const BEHIND_ANOTHER = { state: "pending-retry", reasonCode: "wallet-spend-concurrency-limit" };
const HOLD_UNCLEAR = { state: "indeterminate", reasonCode: "wallet-spend-reconciliation-required" };
const NOTHING = { signed: [], sent: [] };
const PAID_ONCE = { signed: [CONFIRMED_HASH], sent: [CONFIRMED_HASH] };
const WORKER_LEASE_MS = 700;
afterEach(closePayDemBuyers);

const showExecuted = (node: DemosNodeState): void => {
  node.records.set(CONFIRMED_HASH, recordedTransaction(CONFIRMED_HASH));
};
const endWalletLeases = (): void => { vi.setSystemTime(Date.now() + BETWEEN_PASSES_MS); };
function unpaidEvidence(subject: Buyer): string {
  const hold = subject.hold();
  if (!hold) throw new Error("expected a stored reservation");
  return payDemUnbegunHoldEvidenceHash(hold.reservationId, "unpaid");
}
/** The wallet takes a hold of another order, so nothing holds it any more. */
const expectWalletFree = (subject: Buyer) =>
  expect(subject.wallet().reserve(demosHold("job-other"))).resolves.toMatchObject({ status: "reserved" });
const expectWalletHeld = (subject: Buyer) =>
  expect(subject.wallet().reserve(demosHold("job-other")))
    .resolves.toEqual({ status: "denied", reason: "concurrency-limit" });

describe("the hold of a DEM payment", { timeout: 60_000 }, () => {
  it("is taken before the payment is stored, and the payment is stored before it is signed", async () => {
    const subject = await payDemBuyer();
    showExecuted(subject.node);
    const resume = await subject.startUntil("after the hold");
    expect(subject.hold()).toMatchObject({ stage: "reserved" });
    expect(subject.storedPayment()).toBeUndefined();
    expect(subject.record).toEqual(NOTHING);
    await resume();
    expect(await subject.paymentTrack()).toMatchObject(PAID);
    expect(subject.record).toEqual(PAID_ONCE);
    expect(subject.hold()).toMatchObject({ stage: "settled" });
  });

  it("goes to one of two orders that start at the same moment; the other waits unsigned and pays next", async () => {
    const subject = await payDemBuyer();
    const other = await subject.secondDatabase();
    await Promise.all([subject.start(JOB_ID), other.start(LATER_JOB_ID)]);
    const [first, second] = subject.hold(JOB_ID) === undefined ? [other, subject] : [subject, other];
    const [firstJob, secondJob] = first === subject ? [JOB_ID, LATER_JOB_ID] : [LATER_JOB_ID, JOB_ID];
    expect(subject.record).toEqual(PAID_ONCE);
    expect(await second.paymentTrack(secondJob)).toMatchObject(BEHIND_ANOTHER);
    expect(subject.hold(secondJob)).toBeUndefined();
    expect(second.storedPayment(secondJob)).toBeUndefined();

    showExecuted(subject.node);
    subject.node.accountNonce = SIGNED[1].nonce - 1;
    await first.cycle();
    expect(await first.paymentTrack(firstJob)).toMatchObject(PAID);
    await second.cycle();
    expect(subject.record.signed).toEqual(SIGNED.map(({ txHash }) => txHash));
    expect(subject.hold(secondJob)).toMatchObject({ stage: "effect-pending" });
  });
});

describe("a DEM payment whose worker stops", { timeout: 60_000 }, () => {
  /** A worker that stops at the step for good; the next one starts when its leases have ended. */
  async function stoppedAt(step: Parameters<Buyer["startUntil"]>[0]) {
    const subject = await payDemBuyer({ workerLeaseMs: WORKER_LEASE_MS });
    await subject.startUntil(step);
    const number = subject.hold()?.generation;
    await subject.replaceWorker();
    return { subject, number };
  }

  it.each(["before the hold", "after the hold", "after the stored input"] as const)(
    "%s is paid once by the next worker, under a hold with a new number",
    async (step) => {
      const { subject, number } = await stoppedAt(step);
      expect(subject.record).toEqual(NOTHING);
      showExecuted(subject.node);
      await subject.pass();
      expect(await subject.paymentTrack()).toMatchObject(PAID);
      expect(subject.record).toEqual(PAID_ONCE);
      expect(subject.hold()?.generation).toBeGreaterThan(number ?? 0);
    },
  );

  it("after the hold waits while the lease of that hold still runs", async () => {
    const { subject } = await stoppedAt("after the hold");
    await subject.passAtOnce();
    expect(await subject.paymentTrack())
      .toMatchObject({ state: "pending-retry", reasonCode: "wallet-spend-reconciliation-required" });
    expect(subject.record).toEqual(NOTHING);
    expect(subject.storedPayment()).toBeUndefined();
  });

  it.each([
    { next: "a new worker", go: async () => undefined },
    { next: "a restarted buyer", go: (subject: Buyer) => subject.restartBuyer() },
  ])("after the stored input waits for the lease of its hold, then $next holds again and pays once", async ({ go }) => {
    const { subject, number } = await stoppedAt("after the stored input");
    await go(subject);
    showExecuted(subject.node);
    await subject.passAtOnce();
    expect(await subject.paymentTrack())
      .toMatchObject({ state: "pending-retry", reasonCode: "wallet-spend-reconciliation-required" });
    expect(subject.record).toEqual(NOTHING);
    expect(subject.hold()).toMatchObject({ stage: "reserved", generation: number });

    await subject.pass();
    expect(await subject.paymentTrack()).toMatchObject(PAID);
    expect(subject.record).toEqual(PAID_ONCE);
    expect(subject.hold()?.generation).toBeGreaterThan(number ?? 0);
  });

  it("after the stored input waits while the wallet does not answer, and then pays once", async () => {
    const { subject } = await stoppedAt("after the stored input");
    showExecuted(subject.node);
    await subject.stopWalletAuthority();
    await subject.pass();
    expect(await subject.paymentTrack())
      .toMatchObject({ state: "pending-retry", reasonCode: "wallet-spend-authority-unavailable" });
    expect(subject.record).toEqual(NOTHING);
    await subject.restartWalletAuthority();
    await subject.pass();
    expect(await subject.paymentTrack()).toMatchObject(PAID);
    expect(subject.record).toEqual(PAID_ONCE);
  });

  it("after the stored input is not signed again once another database began to send it", async () => {
    const { subject } = await stoppedAt("after the stored input");
    const second = await subject.secondDatabase();
    endWalletLeases();
    await second.start();
    expect(subject.record).toEqual(PAID_ONCE);
    await subject.pass(2);
    expect(await subject.paymentTrack()).toMatchObject(HOLD_UNCLEAR);
    subject.passDeadline();
    await subject.pass();
    expect(await subject.paymentTrack()).toMatchObject(HOLD_UNCLEAR);
    expect(subject.record).toEqual(PAID_ONCE);
    expect(subject.hold()).toMatchObject({ stage: "effect-pending" });
  });

  it.each([
    { step: "before signing" as const, signed: [] },
    { step: "after signing" as const, signed: [CONFIRMED_HASH] },
    { step: "after the prepared checkpoint" as const, signed: [CONFIRMED_HASH], open: SAVED_OPEN },
  ])("$step is not signed again; it stays open with its hold and ends unpaid at the deadline", async ({ step, signed, open = UNSIGNED_OPEN }) => {
    const { subject, number } = await stoppedAt(step);
    await subject.pass(2);
    expect(await subject.paymentTrack()).toMatchObject(open);
    expect(subject.hold()).toMatchObject({ stage: "reserved", generation: number });
    await expectWalletHeld(subject);

    subject.passDeadline();
    await subject.pass();
    expect(await subject.paymentTrack()).toMatchObject(UNPAID);
    expect(subject.record).toEqual({ signed, sent: [] });
    expect(subject.hold()).toMatchObject({ stage: "released", evidenceHash: unpaidEvidence(subject) });
    await expectWalletFree(subject);
  });

  it.each([
    { step: "after sending began" as const },
    { step: "after the broadcast" as const },
  ])("$step keeps its hold past the deadline and settles once when it is found", async ({ step }) => {
    const { subject } = await stoppedAt(step);
    const sent = step === "after the broadcast" ? [CONFIRMED_HASH] : [];
    expect(subject.record.sent).toEqual(sent);
    subject.passDeadline();
    await subject.pass(3);
    expect(await subject.paymentTrack()).toMatchObject(UNCONFIRMED_AFTER_DEADLINE);
    expect(subject.hold()).toMatchObject({ stage: "effect-pending" });
    await expectWalletHeld(subject);

    showExecuted(subject.node);
    await subject.pass(2);
    expect(await subject.paymentTrack()).toMatchObject(PAID);
    expect(subject.hold()).toMatchObject({ stage: "settled", evidenceHash: CONFIRMED_HASH });
    expect(subject.record).toEqual({ signed: [CONFIRMED_HASH], sent });
  });
});

describe("a DEM worker that wakes up late", { timeout: 60_000 }, () => {
  it.each(["after signing", "after the prepared checkpoint"] as const)(
    "another database cannot retake the hold %s, even after the lease ends",
    async (step) => {
      const subject = await payDemBuyer();
      const resume = await subject.startUntil(step);
      const number = subject.hold()?.generation;
      const next = await subject.secondDatabase();
      endWalletLeases();
      await next.start();
      expect(next.storedPayment()).toBeUndefined();
      expect(subject.hold()).toMatchObject({ stage: "reserved", generation: number });
      expect(subject.record).toEqual({ signed: [CONFIRMED_HASH], sent: [] });
      subject.passDeadline();
      await next.pass();
      expect(subject.hold()).toMatchObject({ stage: "released", evidenceHash: unpaidEvidence(subject) });
      await resume();
      expect(subject.record).toEqual({ signed: [CONFIRMED_HASH], sent: [] });
      expect(subject.hold()).toMatchObject({ stage: "released", evidenceHash: unpaidEvidence(subject) });
    },
  );

  it("does not sign once its hold was taken again", async () => {
    const subject = await payDemBuyer();
    const resume = await subject.startUntil("before signing");
    const next = await subject.secondDatabase();
    endWalletLeases();
    await next.start();
    expect(subject.record).toEqual(PAID_ONCE);
    await resume();
    expect(subject.record).toEqual(PAID_ONCE);
  });

  it("does not sign when the deadline passes just before signing", async () => {
    const subject = await payDemBuyer();
    const resume = await subject.startUntil("before signing");
    subject.passDeadline();
    await resume();
    expect(subject.record).toEqual(NOTHING);
    await subject.pass();
    expect(await subject.paymentTrack()).toMatchObject(UNPAID);
  });

  it("cannot send after a clock that jumped forward ended its order unpaid", async () => {
    const subject = await payDemBuyer({ workerLeaseMs: WORKER_LEASE_MS });
    const resume = await subject.startUntil("after the hold");
    await subject.replaceWorker();
    subject.passDeadline();
    await subject.pass();
    expect(await subject.paymentTrack()).toMatchObject(UNPAID);

    subject.turnClockBack();
    await resume();
    expect(subject.record).toEqual(NOTHING);
    expect(subject.hold()).toMatchObject({ stage: "released", evidenceHash: unpaidEvidence(subject) });
  });
});

describe("two buyer databases on one wallet", { timeout: 60_000 }, () => {
  it("see the same payment that began, so the second neither signs nor ends its hold", async () => {
    const subject = await payDemBuyer();
    await subject.start();
    const second = await subject.secondDatabase();
    endWalletLeases();
    await second.start();
    expect(await second.paymentTrack()).toMatchObject(HOLD_UNCLEAR);
    subject.passDeadline();
    await second.pass(2);
    expect(await second.paymentTrack()).toMatchObject(HOLD_UNCLEAR);
    expect(subject.record).toEqual(PAID_ONCE);
    expect(subject.hold()).toMatchObject({ stage: "effect-pending" });
  });

  it("see the same end, so an order that ended unpaid is not paid from the second", async () => {
    const subject = await payDemBuyer({ workerLeaseMs: WORKER_LEASE_MS });
    await subject.startUntil("after the hold");
    await subject.replaceWorker();
    subject.passDeadline();
    await subject.pass();
    expect(await subject.paymentTrack()).toMatchObject(UNPAID);

    subject.turnClockBack();
    const second = await subject.secondDatabase();
    await second.start();
    expect(await second.paymentTrack()).toMatchObject(UNPAID);
    expect(subject.record).toEqual(NOTHING);
  });
});

describe("the deadline of a DEM order", { timeout: 60_000 }, () => {
  it.each([
    { step: "after the hold" as const, open: HOLD_UNCLEAR, signed: [] },
    { step: "after signing" as const, open: UNSIGNED_OPEN, signed: [CONFIRMED_HASH] },
  ])("stays passed when the clock jumps back before an order stopped $step could end", async ({ step, open, signed }) => {
    const subject = await payDemBuyer({ workerLeaseMs: WORKER_LEASE_MS });
    await subject.startUntil(step);
    await subject.replaceWorker();
    subject.passDeadline();
    await subject.passAtOnce();
    // The lease of the hold still runs, so the hold stays and the order is not called unpaid.
    expect(await subject.paymentTrack()).toMatchObject(open);
    expect(subject.hold()).toMatchObject({ stage: "reserved" });

    subject.turnClockBack();
    await subject.restartBuyer();
    await subject.pass();
    expect(await subject.paymentTrack()).toMatchObject(UNPAID);
    expect(subject.record).toEqual({ signed, sent: [] });
    await expectWalletFree(subject);
  });

  it("has passed once the payment authority saw it pass, whatever the clock says a moment later", async () => {
    const subject = await payDemBuyer({ resolveAuthority: ({ operation }) => {
      throw new DacsPayDemDeadlinePassedError(paymentAuthority(operation.order.jobId));
    } });
    await subject.start();
    expect(await subject.paymentTrack()).toMatchObject(UNPAID);
    expect(subject.record).toEqual(NOTHING);
  });

  it("leaves the order open while the wallet authority does not answer", async () => {
    const subject = await payDemBuyer({ workerLeaseMs: WORKER_LEASE_MS });
    await subject.startUntil("after the hold");
    await subject.replaceWorker();
    await subject.stopWalletAuthority();
    subject.passDeadline();
    await subject.pass();
    expect(await subject.paymentTrack()).toMatchObject(HOLD_UNCLEAR);
    await subject.restartWalletAuthority();
    await subject.pass();
    expect(await subject.paymentTrack()).toMatchObject(UNPAID);
    expect(subject.record).toEqual(NOTHING);
  });

  it("passed before a stored payment was signed: it is not signed any more", async () => {
    const subject = await payDemBuyer({ workerLeaseMs: WORKER_LEASE_MS });
    await subject.startUntil("after the stored input");
    await subject.replaceWorker();
    subject.passDeadline();
    await subject.pass();
    expect(await subject.paymentTrack()).toMatchObject(UNPAID);
    expect(subject.record).toEqual(NOTHING);
    await expectWalletFree(subject);
  });
});

describe("a DEM payment stored without a hold", { timeout: 60_000 }, () => {
  async function storedWithoutHold(claimed: boolean) {
    const subject = await payDemBuyer({ workerLeaseMs: WORKER_LEASE_MS });
    await subject.startUntil("before the hold");
    await subject.replaceWorker();
    subject.storePaymentWithoutHold(claimed);
    return subject;
  }

  it("is held, signed and paid once when no worker had claimed it", async () => {
    const subject = await storedWithoutHold(false);
    showExecuted(subject.node);
    await subject.pass();
    expect(await subject.paymentTrack()).toMatchObject(PAID);
    expect(subject.record).toEqual(PAID_ONCE);
  });

  it("ends unpaid at the deadline when no worker had claimed it, and the wallet stores that end", async () => {
    const subject = await storedWithoutHold(false);
    subject.passDeadline();
    await subject.pass();
    expect(await subject.paymentTrack()).toMatchObject(UNPAID);
    expect(subject.hold()).toMatchObject({ stage: "released", evidenceHash: unpaidEvidence(subject) });
    expect(subject.record).toEqual(NOTHING);
  });

  it("stops for an operator at the deadline when a worker had claimed it, and is never called unpaid", async () => {
    const subject = await storedWithoutHold(true);
    await subject.pass();
    expect(await subject.paymentTrack()).toMatchObject(UNSIGNED_OPEN);
    subject.passDeadline();
    await subject.pass();
    expect(await subject.paymentTrack())
      .toMatchObject({ state: "operator-action", reasonCode: UNSIGNED_OPEN.reasonCode });
    expect(subject.record).toEqual(NOTHING);
    expect(subject.hold()).toBeUndefined();
  });
});
