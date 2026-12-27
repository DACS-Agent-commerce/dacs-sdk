import { afterEach, describe, expect, it, vi } from "vitest";

import { DacsLiveEffectInputControlError } from "../src/liveEffects.js";
import { closePayDemBuyers, JOB_ID, payDemBuyer, paymentAuthority } from "./helpers/payDemBuyer.js";
import { CONFIRMED_HASH, recordedTransaction } from "./helpers/walletSpendDemosNode.js";

const UNAVAILABLE = "pay-dem-listing-recheck-unavailable";
const REVOKED = "pay-dem-listing-revoked";
const NOTHING = { signed: [], sent: [] };
const PAID_ONCE = { signed: [CONFIRMED_HASH], sent: [CONFIRMED_HASH] };

function firstReadUnavailable() {
  return vi.fn<() => ReturnType<typeof paymentAuthority>>().mockImplementationOnce(() => {
    throw new DacsLiveEffectInputControlError("pending-retry", UNAVAILABLE);
  });
}

afterEach(closePayDemBuyers);

describe("the Listing and the DEM buyer's saved payment", { timeout: 60_000 }, () => {
  it.each([REVOKED, "pay-dem-listing-terms-changed"])(
    "keeps the order stopped across a reopen for %s", async (reason) => {
      const resolveAuthority = firstReadUnavailable().mockImplementationOnce(() => {
        throw new DacsLiveEffectInputControlError("operator-action", reason);
      });
      const buyer = await payDemBuyer({ resolveAuthority });
      resolveAuthority.mockReturnValue(paymentAuthority(JOB_ID, buyer.deadline));
      await buyer.start();
      expect(await buyer.paymentTrack()).toMatchObject({ state: "pending-retry", reasonCode: UNAVAILABLE });
      await buyer.restartBuyer();
      await buyer.pass();
      const stopped = { state: "operator-action", reasonCode: reason };
      expect(await buyer.paymentTrack()).toMatchObject(stopped);
      await buyer.restartBuyer();
      await buyer.pass();
      expect(await buyer.paymentTrack()).toMatchObject(stopped);
      expect(resolveAuthority).toHaveBeenCalledTimes(2);
      expect(buyer.storedPayment()).toBeUndefined();
      expect(buyer.hold()).toBeUndefined();
      expect(buyer.record).toEqual(NOTHING);
    },
  );

  it("tries an unanswered Listing read again after a reopen and pays once", async () => {
    const resolveAuthority = firstReadUnavailable();
    const buyer = await payDemBuyer({ resolveAuthority });
    resolveAuthority.mockReturnValue(paymentAuthority(JOB_ID, buyer.deadline));
    await buyer.start();
    expect(await buyer.paymentTrack()).toMatchObject({ state: "pending-retry", reasonCode: UNAVAILABLE });
    expect(buyer.storedPayment()).toBeUndefined();
    expect(buyer.hold()).toBeUndefined();
    expect(buyer.record).toEqual(NOTHING);
    await buyer.restartBuyer();
    buyer.node.records.set(CONFIRMED_HASH, recordedTransaction(CONFIRMED_HASH));
    await buyer.pass();
    expect(await buyer.paymentTrack()).toMatchObject({ state: "final", outcome: "success" });
    expect(resolveAuthority).toHaveBeenCalledTimes(2);
    expect(buyer.record).toEqual(PAID_ONCE);
  });

  it.each(["after the stored input", "after signing", "after the prepared checkpoint", "after the broadcast"] as const)(
    "uses the saved authority on reopening %s", async (step) => {
      const resolveAuthority = vi.fn<() => ReturnType<typeof paymentAuthority>>();
      const buyer = await payDemBuyer({ resolveAuthority, workerLeaseMs: 700 });
      const authority = paymentAuthority(JOB_ID, buyer.deadline);
      resolveAuthority.mockReturnValue(authority);
      await buyer.startUntil(step);
      expect(buyer.storedPayment()).toMatchObject({ jobId: JOB_ID, authorityVersion: "1" });
      expect(buyer.storedPayment()).toMatchObject({ agreementHash: authority.agreementHash });
      resolveAuthority.mockImplementation(() => {
        throw new DacsLiveEffectInputControlError("operator-action", REVOKED);
      });
      await buyer.restartBuyer();
      if (step === "after signing" || step === "after the prepared checkpoint") {
        await buyer.pass(2);
        expect(await buyer.paymentTrack()).toMatchObject({
          state: "indeterminate", reasonCode: step === "after signing"
            ? "pay-dem-prepared-transfer-checkpoint-missing" : "pay-dem-prepared-transfer-pending",
        });
        expect(buyer.hold()).toMatchObject({ stage: "reserved" });
        expect(buyer.record).toEqual({ signed: [CONFIRMED_HASH], sent: [] });
      } else {
        buyer.node.records.set(CONFIRMED_HASH, recordedTransaction(CONFIRMED_HASH));
        await buyer.pass(2);
        expect(await buyer.paymentTrack()).toMatchObject({ state: "final", outcome: "success" });
        expect(buyer.hold()).toMatchObject({ stage: "settled", evidenceHash: CONFIRMED_HASH });
        expect(buyer.record).toEqual(PAID_ONCE);
      }
      expect(resolveAuthority).toHaveBeenCalledTimes(1);
    },
  );
});
