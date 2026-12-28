/**
 * A stored DEM hold without a preparation record does not say whether its payment was signed. These tests put
 * such a hold into the files of the real wallet-spend service, after a first buyer signed for it, and let a
 * second buyer database that knows nothing of it start the same order.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { payDemUnbegunHoldEvidenceHash, type WalletSpendStoredReservationV1 } from "@kynesyslabs/dacs";

import {
  BETWEEN_PASSES_MS,
  PAID_TOTAL,
  closePayDemBuyers,
  payDemBuyer,
  type Step,
} from "./helpers/payDemBuyer.js";
import {
  CONFIRMED_AMOUNT,
  CONFIRMED_FEE,
  CONFIRMED_HASH,
  demosHold,
  recordedTransaction,
} from "./helpers/walletSpendDemosNode.js";

const HOLD_WAITS = { state: "pending-retry", reasonCode: "wallet-spend-reconciliation-required" };
const HOLD_UNCLEAR = { state: "indeterminate", reasonCode: "wallet-spend-reconciliation-required" };
const PAID = { state: "final", outcome: "success" };
const SIGNED_ONCE = { signed: [CONFIRMED_HASH], sent: [] };

let printed: string[];
beforeEach(() => {
  printed = [];
  vi.spyOn(process.stderr, "write").mockImplementation((text) => { printed.push(String(text)); return true; });
});
afterEach(async () => {
  await closePayDemBuyers();
  vi.restoreAllMocks();
});

const withoutPreparation = (row: WalletSpendStoredReservationV1): WalletSpendStoredReservationV1 => {
  const earlier = { ...row };
  delete earlier.demPreparation;
  return earlier;
};
const released = (end: "retake" | "unpaid") => (row: WalletSpendStoredReservationV1): WalletSpendStoredReservationV1 => {
  const ended = withoutPreparation(row);
  delete ended.owner;
  delete ended.leaseExpiresAt;
  return { ...ended, stage: "released", evidenceHash: payDemUnbegunHoldEvidenceHash(row.reservationId, end) };
};

/** A first buyer stopped at the step, and its hold is stored as `change` makes it. */
async function stoppedAt(step: Step, change = withoutPreparation) {
  const subject = await payDemBuyer({ workerLeaseMs: 700 });
  await subject.startUntil(step);
  await subject.changeStoredHolds(change);
  const stored = subject.hold();
  if (stored === undefined) throw new Error("expected a stored hold");
  expect(stored).not.toHaveProperty("demPreparation");
  return { subject, stored };
}
const endWalletLeases = (): void => { vi.setSystemTime(Date.now() + BETWEEN_PASSES_MS); };
const reportOf = ({ reservationId }: WalletSpendStoredReservationV1): string => `${JSON.stringify({
  status: "hold-needs-operator", reasonCode: "wallet-spend-dem-held-until-payment-found", reservationId,
})}\n`;

describe("a DEM hold stored without its preparation", { timeout: 60_000 }, () => {
  it.each([
    { hold: "reserved", change: withoutPreparation },
    { hold: "released for another try", change: released("retake") },
    { hold: "released as unpaid", change: released("unpaid") },
  ])("that is $hold is not signed for by a second buyer database, also after a restart", async ({ change }) => {
    const { subject, stored } = await stoppedAt("after signing", change);
    const second = await subject.secondDatabase();
    endWalletLeases();
    await second.start();
    expect(await second.paymentTrack()).toMatchObject(HOLD_WAITS);
    expect(printed).toContain(reportOf(stored));

    await subject.restartWalletAuthority();
    await second.restartBuyer();
    await second.pass(2);
    expect(await second.paymentTrack()).toMatchObject(HOLD_WAITS);
    expect(second.storedPayment()).toBeUndefined();
    expect(subject.record).toEqual(SIGNED_ONCE);
    expect(subject.hold()).toEqual(stored);
  });

  it.each([
    { hold: "reserved", change: withoutPreparation },
    { hold: "released for another try", change: released("retake") },
    { hold: "released as unpaid", change: released("unpaid") },
  ])("that is $hold does not let its order be called unpaid at the deadline", async ({ change }) => {
    const { subject, stored } = await stoppedAt("after signing", change);
    const second = await subject.secondDatabase();
    endWalletLeases();
    await second.start();
    subject.passDeadline();
    await second.pass(2);
    expect(await second.paymentTrack()).toMatchObject(HOLD_UNCLEAR);
    expect(subject.hold()).toEqual(stored);
  });

  it("keeps the wallet held for other orders", async () => {
    const { subject } = await stoppedAt("after signing");
    endWalletLeases();
    await expect(subject.wallet().reserve(demosHold("job-other")))
      .resolves.toEqual({ status: "denied", reason: "concurrency-limit" });
  });

  it("whose sending began stays held for a second buyer database", async () => {
    const { subject, stored } = await stoppedAt("after sending began");
    const second = await subject.secondDatabase();
    endWalletLeases();
    await second.start();
    expect(await second.paymentTrack()).toMatchObject(HOLD_UNCLEAR);
    subject.passDeadline();
    await second.pass(2);
    expect(await second.paymentTrack()).toMatchObject(HOLD_UNCLEAR);
    expect(subject.record).toEqual(SIGNED_ONCE);
    expect(subject.hold()).toEqual(stored);
  });

  it.each(["after the prepared checkpoint", "after sending began"] as const)(
    "%s settles once, with the exact debits, when its payment is found", async (step) => {
      const { subject, stored } = await stoppedAt(step);
      await subject.replaceWorker();
      await subject.pass();
      expect(subject.hold()).toEqual(stored);

      subject.node.records.set(CONFIRMED_HASH, recordedTransaction(CONFIRMED_HASH));
      await subject.pass(2);
      expect(await subject.paymentTrack()).toMatchObject(PAID);
      expect(subject.record).toEqual(SIGNED_ONCE);
      const settled = subject.hold();
      expect(settled).toMatchObject({ stage: "settled", evidenceHash: CONFIRMED_HASH, actualDebits: [
        { asset: "DEM", purpose: "service", amount: CONFIRMED_AMOUNT },
        { asset: "DEM", purpose: "network-fee", amount: CONFIRMED_FEE },
      ] });
      expect(settled).not.toHaveProperty("demPreparation");
      expect((await subject.wallet().inspect()).assets[0]?.cumulativeSettledDebit).toBe(PAID_TOTAL);
    });
});
