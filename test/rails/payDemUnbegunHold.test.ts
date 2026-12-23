import { describe, expect, test } from "vitest";

import { payDemUnbegunHoldEvidenceHash } from "../../src/rails/payDemUnbegunHold.js";
import {
  createInMemoryWalletSpendStateStore,
  createWalletSpendAuthorityV1,
  type WalletSpendAuthorityDependenciesV1,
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

/** One wallet store with as many workers as a test needs; every recovery claim is believed unless a test decides. */
function wallet(
  store = createInMemoryWalletSpendStateStore(), policy = POLICY,
  rules: Partial<WalletSpendAuthorityDependenciesV1> = {},
) {
  const clock = { now: 1_000 };
  const worker = (owner: string) => createWalletSpendAuthorityV1(policy, {
    store,
    readBalance: async () => "1000",
    authenticateRecovery: async () => true,
    now: () => clock.now,
    leaseDurationMs: LEASE_MS,
    owner,
    ...rules,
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
});

describe("a DEM order that ends unpaid without a hold", () => {
  const UNPAID = claimFor(HOLD, "unpaid");
  const ENDED = { status: "released", evidenceHash: UNPAID.evidenceHash };
  const PAID = {
    disposition: "settled" as const, evidenceHash: "c".repeat(64),
    debits: [{ asset: "DEM", purpose: "service" as const, amount: "100" }],
  };

  test("is stored as ended, so no worker can ever hold it; asking again stores nothing more", async () => {
    const world = wallet();
    const authority = world.worker("worker");
    await expect(authority.reconcile(HOLD, UNPAID)).resolves.toBe("released");
    const stored = await authority.inspect();
    expect(stored).toMatchObject({ revision: 1, retainedReservations: 1, activeEffects: 0 });
    await expect(world.worker("other").reconcile(HOLD, UNPAID)).resolves.toBe("existing");
    await expect(world.worker("other").reserve(HOLD)).resolves.toMatchObject(ENDED);
    await expect(authority.inspect()).resolves.toEqual(stored);
  });

  test("is not ended once another worker holds it", async () => {
    const world = wallet();
    const permit = await reserved(world.worker("early"));
    await expect(world.worker("late").reconcile(HOLD, UNPAID)).rejects.toThrow("cannot supersede a live worker");
    await permit.beginEffect();
    await permit.settle(PAID);
    await expect(world.worker("late").reconcile(HOLD, UNPAID)).rejects.toThrow("settled wallet spend reservation");
  });

  test.each([["hold first", 0], ["end first", 1]] as const)(
    "goes one way when a hold and the end are asked for at once, %s", async (_name, first) => {
      const world = wallet();
      const calls = [
        () => world.worker("early").reserve(HOLD), () => world.worker("late").reconcile(HOLD, UNPAID),
      ] as const;
      const started = first === 0 ? [calls[0](), calls[1]()] : [calls[1](), calls[0]()].reverse();
      const [hold, end] = await Promise.allSettled(started);
      const holds = hold?.status === "fulfilled" && (hold.value as { status: string }).status === "reserved";
      expect(end?.status).toBe(holds ? "rejected" : "fulfilled");
      await expect(world.worker("next").reserve(HOLD)).resolves.toMatchObject(holds ? { status: "held" } : ENDED);
    },
  );

  test("is not ended when a hold is taken while the claim is checked", async () => {
    const store = createInMemoryWalletSpendStateStore();
    const early = wallet(store).worker("early");
    const late = wallet(store, POLICY, { authenticateRecovery: async (_reservation, _claim, hold) => {
      expect(hold).toBeUndefined();
      await reserved(early);
      return true;
    } }).worker("late");
    await expect(late.reconcile(HOLD, UNPAID)).rejects.toThrow("was checked against another hold");
    await expect(early.reserve(HOLD)).resolves.toMatchObject({ status: "held", stage: "reserved" });
  });

  test("is not ended, and nothing is stored, when the claim is not authenticated", async () => {
    const authority = wallet(undefined, POLICY, { authenticateRecovery: async () => false }).worker("worker");
    await expect(authority.reconcile(HOLD, UNPAID)).rejects.toThrow("wallet spend recovery authentication failed");
    await expect(authority.inspect()).resolves.toMatchObject({ revision: 0, retainedReservations: 0 });
  });

  test("is refused by a wallet that can retain no more, and stays open there", async () => {
    const authority = wallet(undefined, { ...POLICY, maximumRetainedReservations: 1 }).worker("worker");
    await expect(authority.reconcile(OTHER, claimFor(OTHER, "unpaid"))).resolves.toBe("released");
    const full = await authority.inspect();
    await expect(authority.reconcile(HOLD, UNPAID)).rejects.toThrow("cannot retain another reservation");
    await expect(authority.reserve(HOLD)).resolves.toEqual({ status: "denied", reason: "retention-limit" });
    await expect(authority.inspect()).resolves.toEqual(full);
  });

  test("uses a retained place like every ended hold, and no other limit", async () => {
    const [asset] = POLICY.assets;
    if (asset === undefined) throw new Error("expected one asset");
    const single = {
      ...POLICY, maximumRetainedReservations: 4,
      assets: [{
        ...asset, maximumRollingEffects: 1, maximumRollingDebit: "100", maximumCumulativeDebit: "100",
        maximumCounterpartyDebit: "100",
      }],
    };
    const world = wallet(undefined, single);
    const authority = world.worker("worker");
    for (const id of ["a", "b"]) {
      await expect(authority.reconcile(hold(id), claimFor(hold(id), "unpaid"))).resolves.toBe("released");
    }
    const permit = await reserved(authority);
    await expect(authority.inspect()).resolves.toMatchObject({
      activeEffects: 1, retainedReservations: 3, operatorActionReservations: [],
      assets: [{ reservedWorstCaseDebit: "100", rollingSettledDebit: "0", cumulativeSettledDebit: "0" }],
    });
    await permit.beginEffect();
    await permit.settle(PAID);
    world.clock.now += asset.rollingWindowMs + 1;
    await expect(authority.reconcile(OTHER, claimFor(OTHER, "unpaid"))).resolves.toBe("released");
    // The settled payment left the rolling window; every reservation, however it ended, is still retained.
    await expect(authority.inspect()).resolves.toMatchObject({
      activeEffects: 0, retainedReservations: 4,
      assets: [{ reservedWorstCaseDebit: "0", rollingSettledDebit: "0", cumulativeSettledDebit: "100" }],
    });
  });

  test("needs no operator approval, which only a hold can carry", async () => {
    const approved = { ...POLICY, assets: POLICY.assets.map((asset) => ({ ...asset, operatorApprovalThreshold: "50" })) };
    const authority = wallet(undefined, approved).worker("worker");
    await expect(authority.reconcile(HOLD, UNPAID)).resolves.toBe("released");
    await expect(authority.reserve(HOLD, { operatorApproval: "approval" })).resolves.toMatchObject(ENDED);
    await expect(authority.reserve(OTHER)).resolves.toEqual({ status: "denied", reason: "operator-approval-required" });
  });

  describe("is the only reservation above the approval limit that a wallet takes without its approval", () => {
    type Authority = ReturnType<ReturnType<typeof wallet>["worker"]>;
    type World = ReturnType<typeof wallet>;
    const APPROVED = { ...POLICY, assets: POLICY.assets.map((asset) => ({ ...asset, operatorApprovalThreshold: "50" })) };
    const X402 = hold("first", "pay-x402");
    const approvedHold = async (authority: Authority, reservation = HOLD) => {
      const claim = await authority.reserve(reservation, { operatorApproval: "approval" });
      if (claim.status !== "reserved") throw new Error(`expected a hold, got ${claim.status}`);
      return claim.permit;
    };
    /** The wallet's only stored row after `prepare`, changed by `change` and read again. */
    async function readChanged(
      policy: WalletSpendPolicyV1, prepare: (authority: Authority, world: World) => Promise<unknown>,
      change: (row: { approvalHash?: string }) => void,
    ) {
      const store = createInMemoryWalletSpendStateStore();
      let scope = "";
      const transact: WalletSpendStateStore["transact"] = (name, action) => { scope = name; return store.transact(name, action); };
      const world = wallet({ transact }, policy, { verifyOperatorApproval: async () => true });
      const authority = world.worker("worker");
      await prepare(authority, world);
      await expect(authority.inspect()).resolves.toMatchObject({ retainedReservations: 1 });
      await store.transact(scope, (state) => {
        if (state === null) throw new Error("expected a stored state");
        const reservations = structuredClone(state.reservations);
        for (const row of reservations) change(row as { approvalHash?: string });
        return { state: { ...state, reservations }, value: undefined };
      });
      return authority.inspect();
    }
    const INCONSISTENT = "wallet spend reservation approval evidence is inconsistent";

    test.each<{ row: string; prepare: (authority: Authority, world: World) => Promise<unknown> }>([
      { row: "a hold", prepare: (authority) => approvedHold(authority) },
      { row: "a begun payment", prepare: async (authority) => (await approvedHold(authority)).beginEffect() },
      { row: "a settled payment", prepare: async (authority) => {
        const permit = await approvedHold(authority);
        await permit.beginEffect();
        await permit.settle(PAID);
      } },
      { row: "a hold ended for another try", prepare: async (authority, world) => {
        await approvedHold(authority);
        world.endLease();
        await authority.reconcile(HOLD, claimFor(HOLD, "retake"));
      } },
      { row: "an ended hold of another rail", prepare: async (authority, world) => {
        await approvedHold(authority, X402);
        world.endLease();
        await authority.reconcile(X402, claimFor(X402, "unpaid"));
      } },
    ])("not $row", async ({ prepare }) => {
      await expect(readChanged(APPROVED, prepare, (row) => { delete row.approvalHash; })).rejects.toThrow(INCONSISTENT);
    });

    test("and never with an approval it did not need", async () => {
      await expect(readChanged(POLICY, (authority) => authority.reconcile(HOLD, UNPAID), (row) => { row.approvalHash = "c".repeat(64); }))
        .rejects.toThrow(INCONSISTENT);
    });
  });

  test("is not ended for another try, and no other rail's order is ended", async () => {
    const authority = wallet().worker("worker");
    await expect(authority.reconcile(HOLD, claimFor(HOLD, "retake"))).rejects.toThrow("does not match a reservation");
    const x402 = hold("first", "pay-x402");
    await expect(authority.reconcile(x402, claimFor(x402, "unpaid"))).rejects.toThrow("does not match a reservation");
    await expect(authority.inspect()).resolves.toMatchObject({ retainedReservations: 0 });
  });

  test("is answered as not-held, with nothing stored, for a payment that had taken a hold", async () => {
    const world = wallet();
    const authority = world.worker("worker");
    const held = { ...UNPAID, requiresHold: true as const };
    await expect(authority.reconcile(HOLD, held)).resolves.toBe("not-held");
    await expect(authority.inspect()).resolves.toMatchObject({ revision: 0, retainedReservations: 0 });
    await reserved(authority);
    world.endLease();
    await expect(authority.reconcile(HOLD, held)).resolves.toBe("released");
    await expect(authority.reconcile(HOLD, held)).resolves.toBe("existing");
  });

  test.each([
    { name: "a claim for another try", claim: { ...claimFor(HOLD, "retake"), requiresHold: true } },
    { name: "a claim of terminal absence", claim: { disposition: "terminal-absent", evidenceHash: "c".repeat(64), requiresHold: true } },
    { name: "any other value", claim: { ...UNPAID, requiresHold: false } },
  ])("refuses the mark of a payment that had taken a hold on $name", async ({ claim }) => {
    const authority = wallet().worker("worker");
    await reserved(authority);
    await expect(authority.reconcile(HOLD, claim as typeof UNPAID)).rejects.toThrow("invalid shape");
  });
});
