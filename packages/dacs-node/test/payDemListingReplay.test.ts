import { expect, it, vi } from "vitest";

import { settlementKey } from "@kynesyslabs/dacs";

import { DacsLiveEffectInputControlError } from "../src/liveEffects.js";
import {
  createDacsPayDemBuyerPaymentTrackV1, type DacsPayDemBuyerPaymentTrackOptionsV1,
} from "../src/payDemPayment.js";
import { createMemoryEffectDatabase } from "./helpers/memoryEffectDatabase.js";
import { JOB_ID, paymentAuthority, SIGNED } from "./helpers/payDemBuyer.js";
import { createPermissiveTestWalletSpendAuthorityV1 } from "./helpers/walletSpend.js";

it("retries the saved payment notice and reads back completion with the original authority", async () => {
  let now = 1_000;
  const database = createMemoryEffectDatabase({ authority: "did:example:buyer", now: () => now });
  const authority = paymentAuthority(JOB_ID);
  const { railId, phaseIndex, network, payer, payee, amountOs, maxTotalDebitOs } = authority;
  const key = settlementKey(railId, JOB_ID, phaseIndex);
  const effect = { kind: "payment" as const, effectId: "payment:test", bindingHash: "a".repeat(64) };
  database.putEffectIntent({
    ...effect, jobId: JOB_ID, idempotencyKey: effect.effectId,
    input: {
      ...authority, paymentInputVersion: "1", settlementKey: key,
      orderBindingHash: "b".repeat(64), orderLocalBindingHash: effect.bindingHash,
    },
  });
  const claim = database.claimEffect({ ...effect, owner: "first", leaseDurationMs: 1 });
  if (claim.status !== "acquired") throw new Error("expected a payment claim");
  const prepared = {
    ...SIGNED[0], payer, payee, amountOs, network, maxTotalDebitOs,
    recovery: { railId, jobId: JOB_ID, phaseIndex, settlementKey: key, network, payer, payee, amountOs },
  };
  database.recordEffectCheckpoint({ ...effect, lease: claim.lease, name: "pay-dem-prepared-transfer", value: prepared });
  const resolveAuthority = vi.fn(() => {
    throw new DacsLiveEffectInputControlError("operator-action", "pay-dem-listing-revoked");
  });
  const settle = vi.fn(async () => { throw new Error("expected readback"); });
  const publishNotice = vi.fn<DacsPayDemBuyerPaymentTrackOptionsV1["publishNotice"]>()
    .mockRejectedValueOnce(new Error("notice pending"));
  const reconcile = vi.fn<DacsPayDemBuyerPaymentTrackOptionsV1["reconcile"]>(() => ({
    status: "completed",
    settlement: {
      ok: true, execution: "executed", txHash: prepared.txHash, payer, payee, amountOs,
      chainId: "demos", finality: { model: "bft-final" }, blockNumber: 42, txRefKind: "demos", networkFeeOs: "1",
    },
  }));
  const walletSpendAuthority = createPermissiveTestWalletSpendAuthorityV1(payer);
  function resume() {
    now += 10;
    const payment = createDacsPayDemBuyerPaymentTrackV1({
      database, walletSpendAuthority, workerId: `buyer-${now}`, rail: { address: payer, settle },
      resolveAuthority, reconcile, publishNotice, retryDelayMs: 1,
    });
    return payment({
      order: { role: "buyer", jobId: JOB_ID },
      fence: {
        role: "buyer", jobId: JOB_ID, track: "payment", idempotencyKey: effect.effectId,
        localBindingHash: effect.bindingHash, assertCurrent: async () => undefined,
      },
    } as never);
  }
  await expect(resume()).resolves.toMatchObject({ status: "indeterminate", reasonCode: "pay-dem-payment-notice-pending" });
  const completed = { status: "final", outcome: "success", reference: `demos:${prepared.txHash}:42` };
  await expect(resume()).resolves.toMatchObject(completed);
  await expect(resume()).resolves.toMatchObject(completed);
  expect(reconcile.mock.calls.map(([input]) => input.prepared)).toEqual([prepared, prepared, prepared]);
  expect(publishNotice).toHaveBeenCalledTimes(2);
  expect(publishNotice.mock.calls[1]![0].notice).toEqual(publishNotice.mock.calls[0]![0].notice);
  expect(resolveAuthority).not.toHaveBeenCalled();
  expect(settle).not.toHaveBeenCalled();
});
