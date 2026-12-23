import { describe, expect, test } from "vitest";

import { payDemUnbegunHoldEvidenceHash } from "../../src/rails/payDemUnbegunHold.js";
import {
  createInMemoryWalletSpendStateStore,
  createWalletSpendAuthorityV1,
  type WalletSpendPermitV1,
  type WalletSpendPolicyV1,
  type WalletSpendStateStore,
  type WalletSpendReservationV1,
} from "../../src/rails/walletSpendAuthority.js";

const WALLET = `0x${"1d".repeat(32)}`;
const LEASE_MS = 100;

const POLICY: WalletSpendPolicyV1 = {
  policyVersion: "1",
  policyId: "unbegun-hold",
  wallet: WALLET,
  chainId: "demos",
  maximumConcurrentEffects: 1,
  maximumRetainedReservations: 10,
  assets: [{
    asset: "DEM",
    maximumPerOrderDebit: "120",
    maximumNetworkFeeDebit: "20",
    minimumReserve: "0",
    rollingWindowMs: 86_400_000,
    maximumRollingEffects: 10,
    maximumRollingDebit: "1000",
    maximumCumulativeDebit: "1000",
    maximumCounterpartyDebit: "1000",
  }],
};

function hold(id: string, phase = "pay-dem"): WalletSpendReservationV1 {
  return {
    reservationVersion: "1",
    reservationId: `${phase}:${id}`,
    jobId: `job-${id}`,
    phaseIndex: 0,
    phase,
    agreementHash: "a".repeat(64),
    settlementBindingHash: "b".repeat(64),
    railId: `${phase}-native`,
    railDefinitionHash: "d".repeat(64),
    wallet: WALLET,
    chainId: "demos",
    payee: "e".repeat(64),
    finality: { model: "bft-final" },
    debits: [{ asset: "DEM", purpose: "service", expectedAmount: "100", maximumAmount: "100" }],
  };
}
const HOLD = hold("first");
const OTHER = hold("other");

const claimFor = (reservation: WalletSpendReservationV1, end: "retake" | "unpaid") => ({
  disposition: "not-invoked" as const,
  evidenceHash: payDemUnbegunHoldEvidenceHash(reservation.reservationId, end),
});

/** One wallet store with as many workers as a test needs; every recovery claim is believed. */
function wallet(store = createInMemoryWalletSpendStateStore()) {
  const clock = { now: 1_000 };
  const worker = (owner: string) => createWalletSpendAuthorityV1(POLICY, {
    store,
    readBalance: async () => "1000",
    authenticateRecovery: async () => true,
    now: () => clock.now,
    leaseDurationMs: LEASE_MS,
    owner,
  });
  return { clock, worker, endLease: () => { clock.now += LEASE_MS + 1; } };
}

async function reserved(
  authority: ReturnType<ReturnType<typeof wallet>["worker"]>, reservation = HOLD,
): Promise<WalletSpendPermitV1> {
  const claim = await authority.reserve(reservation);
  if (claim.status !== "reserved") throw new Error(`expected a hold, got ${claim.status}`);
  return claim.permit;
}

describe("a DEM hold whose payment was never begun", () => {
  test("is taken again under a new number, and the earlier number can no longer begin", async () => {
    const world = wallet();
    // Both workers have one name, so only the number of the hold tells them apart.
    const late = await reserved(world.worker("worker"));
    world.endLease();
    const next = world.worker("worker");
    await expect(next.reconcile(HOLD, claimFor(HOLD, "retake"))).resolves.toBe("released");
    await expect(late.beginEffect()).rejects.toThrow("wallet spend reservation cannot begin an effect");

    const permit = await reserved(next);
    expect(permit.generation).toBeGreaterThan(late.generation);
    await expect(late.beginEffect()).rejects.toThrow("wallet spend reservation cannot begin an effect");
    await expect(late.assertCurrent()).rejects.toThrow("no longer current");
    await permit.beginEffect();
    await expect(next.reserve(HOLD)).resolves.toMatchObject({ status: "held", stage: "effect-pending" });
  });

  test("cannot begin if the wallet no longer has the reservation", async () => {
    let store = createInMemoryWalletSpendStateStore();
    const transact: WalletSpendStateStore["transact"] = (scope, action) => store.transact(scope, action);
    const permit = await reserved(wallet({ transact }).worker("worker"));
    store = createInMemoryWalletSpendStateStore();
    await expect(permit.beginEffect()).rejects.toThrow("wallet spend reservation cannot begin an effect");
  });

  test("begins once", async () => {
    const permit = await reserved(wallet().worker("worker"));
    await permit.beginEffect();
    await expect(permit.beginEffect()).rejects.toThrow("wallet spend reservation cannot begin an effect");
  });

  test("is not ended while its worker's lease runs or once its payment has begun", async () => {
    const world = wallet();
    const authority = world.worker("worker");
    const permit = await reserved(authority);
    for (const end of ["retake", "unpaid"] as const) {
      await expect(authority.reconcile(HOLD, claimFor(HOLD, end))).rejects.toThrow("cannot supersede a live worker");
    }
    await permit.beginEffect();
    world.endLease();
    for (const end of ["retake", "unpaid"] as const) {
      await expect(authority.reconcile(HOLD, claimFor(HOLD, end))).rejects.toThrow("requires terminal absence proof");
    }
    await expect(authority.reserve(HOLD)).resolves.toMatchObject({ status: "held", stage: "effect-pending" });
  });

  test("stays ended once it was ended unpaid, also after it was first ended for another try", async () => {
    const world = wallet();
    const authority = world.worker("worker");
    await reserved(authority);
    world.endLease();
    await expect(authority.reconcile(HOLD, claimFor(HOLD, "retake"))).resolves.toBe("released");
    await expect(authority.reconcile(HOLD, claimFor(HOLD, "retake"))).resolves.toBe("existing");
    await expect(authority.reconcile(HOLD, claimFor(HOLD, "unpaid"))).resolves.toBe("released");
    await expect(authority.reconcile(HOLD, claimFor(HOLD, "unpaid"))).resolves.toBe("existing");
    await expect(authority.reconcile(HOLD, claimFor(HOLD, "retake"))).rejects.toThrow("conflicts with durable accounting");
    await expect(authority.reserve(HOLD)).resolves.toMatchObject({
      status: "released", evidenceHash: claimFor(HOLD, "unpaid").evidenceHash,
    });
  });

  test.each([
    { name: "another evidence hash", evidenceHash: "c".repeat(64) },
    { name: "the evidence of another hold", evidenceHash: claimFor(OTHER, "retake").evidenceHash },
  ])("stays ended when it was released with $name", async ({ evidenceHash }) => {
    const world = wallet();
    const authority = world.worker("worker");
    await reserved(authority);
    world.endLease();
    await expect(authority.reconcile(HOLD, { disposition: "not-invoked", evidenceHash })).resolves.toBe("released");
    await expect(authority.reserve(HOLD)).resolves.toMatchObject({ status: "released", evidenceHash });
  });

  test.each(["retake", "unpaid"] as const)("cannot be claimed absent with the %s evidence", async (end) => {
    const world = wallet();
    const authority = world.worker("worker");
    const permit = await reserved(authority);
    await permit.beginEffect();
    world.endLease();
    await expect(authority.reconcile(HOLD, { ...claimFor(HOLD, end), disposition: "terminal-absent" }))
      .rejects.toThrow("wallet spend recovery evidence names a hold that was never begun");
    await expect(authority.reserve(HOLD)).resolves.toMatchObject({ status: "held", stage: "effect-pending" });
  });

  test("answers not-held only for an unpaid DEM claim without a hold, and stores nothing", async () => {
    const world = wallet();
    const authority = world.worker("worker");
    await expect(authority.reconcile(HOLD, claimFor(HOLD, "unpaid"))).resolves.toBe("not-held");
    expect((await authority.inspect()).retainedReservations).toBe(0);
    await expect(authority.reconcile(HOLD, claimFor(HOLD, "retake"))).rejects.toThrow("does not match a reservation");
    const x402 = hold("first", "pay-x402");
    await expect(authority.reconcile(x402, claimFor(x402, "unpaid"))).rejects.toThrow("does not match a reservation");
  });
});
