import { describe, expect, test } from "vitest";

import { canonicalize } from "../../src/canonical/index.js";
import { payDemUnbegunHoldEvidenceHash } from "../../src/rails/payDemUnbegunHold.js";
import {
  createInMemoryWalletSpendStateStore,
  createWalletSpendAuthorityV1,
  resumeWalletSpendAuthorityOperationV1,
  type WalletSpendPermitV1,
  type WalletSpendPolicyV1,
  type WalletSpendReservationV1,
  type WalletSpendStateStore,
  type WalletSpendStateV1,
  type WalletSpendStoredReservationV1,
} from "../../src/rails/walletSpendAuthority.js";

const WALLET = `0x${"1d".repeat(32)}`;
const LEASE_MS = 100;
const START_MS = 1_000;
const TRANSFER_HASH = "c".repeat(64);

const POLICY: WalletSpendPolicyV1 = {
  policyVersion: "1",
  policyId: "dem-preparation",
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
    debits: [
      { asset: "DEM", purpose: "service", expectedAmount: "100", maximumAmount: "100" },
      { asset: "DEM", purpose: "network-fee", expectedAmount: "0", maximumAmount: "10" },
    ],
  };
}
const HOLD = hold("first");

const neverBegun = (end: "retake" | "unpaid") => ({
  disposition: "not-invoked" as const,
  evidenceHash: payDemUnbegunHoldEvidenceHash(HOLD.reservationId, end),
});
const ABSENCE_CLAIMS = [
  { claim: "a retake", observation: neverBegun("retake") },
  { claim: "an unpaid end", observation: neverBegun("unpaid") },
  { claim: "another absence", observation: { disposition: "not-invoked" as const, evidenceHash: TRANSFER_HASH } },
  { claim: "a proven absence", observation: { disposition: "terminal-absent" as const, evidenceHash: TRANSFER_HASH } },
];
const PAID = {
  disposition: "settled" as const,
  evidenceHash: TRANSFER_HASH,
  debits: [
    { asset: "DEM", purpose: "service" as const, amount: "100" },
    { asset: "DEM", purpose: "network-fee" as const, amount: "3" },
  ],
};

/** An authority that believes every recovery claim, over a store whose states the test can read and replace. */
function wallet() {
  const retained = createInMemoryWalletSpendStateStore();
  const written: WalletSpendStateV1[] = [];
  let scope = "";
  const store: WalletSpendStateStore = {
    transact(selected, operation) {
      scope = selected;
      return retained.transact(selected, (current, now) => {
        const result = operation(current, now);
        written.push(result.state);
        return result;
      });
    },
  };
  const clock = { now: START_MS };
  const authority = createWalletSpendAuthorityV1(POLICY, {
    store,
    readBalance: async () => "1000",
    authenticateRecovery: async () => true,
    now: () => clock.now,
    leaseDurationMs: LEASE_MS,
    owner: "worker",
  });
  const state = async (): Promise<WalletSpendStateV1> => {
    const current = await retained.read?.(scope);
    if (!current) throw new Error("expected a state");
    return current;
  };
  return {
    authority, written, state,
    endLease: () => { clock.now += LEASE_MS + 1; },
    async row(): Promise<WalletSpendStoredReservationV1> {
      const [row] = (await state()).reservations;
      if (row === undefined) throw new Error("expected a stored hold");
      return row;
    },
    async changeRow(change: (row: WalletSpendStoredReservationV1) => WalletSpendStoredReservationV1): Promise<void> {
      const current = await state();
      await retained.transact(scope, () => (
        { state: { ...current, reservations: current.reservations.map(change) }, value: undefined }));
    },
  };
}
type Wallet = ReturnType<typeof wallet>;

async function reserved({ authority }: Wallet, reservation = HOLD): Promise<WalletSpendPermitV1> {
  const claim = await authority.reserve(reservation);
  if (claim.status !== "reserved") throw new Error(`expected a hold, got ${claim.status}`);
  return claim.permit;
}

const withoutPreparation = (row: WalletSpendStoredReservationV1): WalletSpendStoredReservationV1 => {
  const earlier = { ...row };
  delete earlier.demPreparation;
  return earlier;
};
const releasedWith = (evidenceHash: string) =>
  (row: WalletSpendStoredReservationV1): WalletSpendStoredReservationV1 => {
    const ended = withoutPreparation(row);
    delete ended.owner;
    delete ended.leaseExpiresAt;
    return { ...ended, stage: "released", evidenceHash };
  };

/** The refused step changes nothing that is stored. */
async function expectUnchanged(subject: Wallet, step: () => Promise<unknown>): Promise<void> {
  const before = canonicalize(await subject.state());
  await step();
  expect(canonicalize(await subject.state())).toBe(before);
}

describe("the preparation record of a DEM hold", () => {
  test("stores a new hold as unsigned in the write that creates it", async () => {
    const subject = wallet();
    await reserved(subject);
    const first = subject.written.find(({ reservations }) => reservations.length > 0);
    expect(first?.reservations[0]).toMatchObject({ stage: "reserved", demPreparation: "unsigned" });
  });

  test("goes from unsigned to signing to checkpoint and in no other order", async () => {
    const subject = wallet();
    const permit = await reserved(subject);
    const refused = async (step: "signing" | "checkpoint") =>
      expect(permit.recordDemPreparation?.(step)).rejects.toThrow("DEM hold cannot authorize this preparation step");
    expect((await subject.row()).demPreparation).toBe("unsigned");
    await expectUnchanged(subject, () => refused("checkpoint"));
    await permit.recordDemPreparation?.("signing");
    expect((await subject.row()).demPreparation).toBe("signing");
    await permit.recordDemPreparation?.("checkpoint");
    expect((await subject.row()).demPreparation).toBe("checkpoint");
    await expectUnchanged(subject, () => refused("signing"));
  });

  test("is taken again while no signature was claimed", async () => {
    const subject = wallet();
    const first = await reserved(subject);
    subject.endLease();
    await expect(subject.authority.reconcile(HOLD, neverBegun("retake"))).resolves.toBe("released");
    const next = await reserved(subject);
    expect(next.generation).toBeGreaterThan(first.generation);
    expect(await subject.row()).toMatchObject({ stage: "reserved", demPreparation: "unsigned" });
  });

  test("ends for good at checkpoint only while sending has not begun and its lease has ended", async () => {
    const subject = wallet();
    const permit = await reserved(subject);
    await permit.recordDemPreparation?.("signing");
    await permit.recordDemPreparation?.("checkpoint");
    await expectUnchanged(subject, () =>
      expect(subject.authority.reconcile(HOLD, neverBegun("unpaid"))).rejects.toThrow("cannot supersede a live worker"));
    subject.endLease();
    await expectUnchanged(subject, () =>
      expect(subject.authority.reconcile(HOLD, neverBegun("retake"))).rejects.toThrow("prevents release"));
    await expect(subject.authority.reconcile(HOLD, neverBegun("unpaid"))).resolves.toBe("released");
    await expectUnchanged(subject, async () => {
      await expect(permit.beginEffect()).rejects.toThrow("cannot begin an effect");
      await expect(subject.authority.reserve(HOLD)).resolves.toMatchObject({ status: "released" });
    });
    await expect(subject.authority.reserve(hold("other"))).resolves.toMatchObject({ status: "reserved" });
  });

  test("keeps a hold whose sending began, whatever absence is claimed after its lease", async () => {
    const subject = wallet();
    const permit = await reserved(subject);
    await permit.recordDemPreparation?.("signing");
    await permit.recordDemPreparation?.("checkpoint");
    await permit.beginEffect();
    subject.endLease();
    for (const end of ["retake", "unpaid"] as const) {
      await expectUnchanged(subject, () => expect(subject.authority.reconcile(HOLD, neverBegun(end)))
        .rejects.toThrow("effect-pending ambiguity requires terminal absence proof"));
    }
  });

  test("stores a hold of another phase without it", async () => {
    const subject = wallet();
    const reservation = hold("first", "pay-x402");
    const { generation, bindingHash } = await reserved(subject, reservation);
    expect(canonicalize(await subject.row())).toBe(canonicalize({
      reservationId: reservation.reservationId, bindingHash, reservation, stage: "reserved", generation,
      owner: "worker", leaseExpiresAt: START_MS + LEASE_MS, createdAt: START_MS, updatedAt: START_MS,
    }));
  });

  test.each([
    { row: "a DEM hold has an unknown value", phase: "pay-dem", demPreparation: "signed" },
    { row: "a DEM hold has no value", phase: "pay-dem", demPreparation: null },
    { row: "a hold of another phase has it", phase: "pay-x402", demPreparation: "unsigned" },
  ])("refuses a state in which $row", async ({ phase, demPreparation }) => {
    const subject = wallet();
    await reserved(subject, hold("first", phase));
    await subject.changeRow((row) => (
      { ...row, demPreparation: demPreparation as WalletSpendStoredReservationV1["demPreparation"] }));
    await expect(subject.authority.inspect()).rejects.toThrow("wallet spend state has invalid DEM preparation");
  });
});

describe("a DEM hold stored without its preparation", () => {
  /** A hold whose worker is gone, as it was stored without the record; it may already be signed. */
  async function earlierHold() {
    const subject = wallet();
    const permit = await reserved(subject);
    await subject.changeRow(withoutPreparation);
    return { subject, permit };
  }

  test("is not taken again after its lease ended", async () => {
    const { subject } = await earlierHold();
    subject.endLease();
    await expectUnchanged(subject, async () => {
      await expect(subject.authority.reconcile(HOLD, neverBegun("retake"))).rejects.toThrow("prevents release");
      await expect(subject.authority.reserve(HOLD)).resolves.toMatchObject({ status: "held", stage: "reserved" });
    });
  });

  test.each(ABSENCE_CLAIMS)("is not released by $claim, before or after sending began", async ({ observation }) => {
    const { subject } = await earlierHold();
    subject.endLease();
    for (const stage of ["reserved", "effect-pending"] as const) {
      await subject.changeRow((row) => ({ ...row, stage }));
      await expectUnchanged(subject, () =>
        expect(subject.authority.reconcile(HOLD, observation)).rejects.toThrow("prevents release"));
    }
  });

  test("is not prepared for signing or begun, also not by the worker that took it", async () => {
    const { subject, permit } = await earlierHold();
    const { reservationId, bindingHash, settlementBindingHash, owner, generation, reservation } = permit;
    const replay = (operation: "dem-signing" | "dem-checkpoint" | "begin") =>
      resumeWalletSpendAuthorityOperationV1(subject.authority, { operation, permit: {
        reservationId, bindingHash, settlementBindingHash, owner, generation, reservation,
      } });
    const cannotPrepare = "DEM hold cannot authorize this preparation step";
    await expectUnchanged(subject, async () => {
      await expect(permit.recordDemPreparation?.("signing")).rejects.toThrow(cannotPrepare);
      await expect(permit.recordDemPreparation?.("checkpoint")).rejects.toThrow(cannotPrepare);
      await expect(replay("dem-signing")).rejects.toThrow(cannotPrepare);
      await expect(replay("dem-checkpoint")).rejects.toThrow(cannotPrepare);
      await expect(permit.beginEffect()).rejects.toThrow("wallet spend reservation cannot begin an effect");
      await expect(replay("begin")).rejects.toThrow("wallet spend claimed begin operation is stale");
    });
  });

  test.each([
    { end: "for another try", evidenceHash: neverBegun("retake").evidenceHash },
    { end: "as unpaid", evidenceHash: neverBegun("unpaid").evidenceHash },
    { end: "with other evidence", evidenceHash: TRANSFER_HASH },
  ])("that was released $end is held: not taken again, and its end is not confirmed", async ({ evidenceHash }) => {
    const { subject } = await earlierHold();
    await subject.changeRow(releasedWith(evidenceHash));
    await expectUnchanged(subject, async () => {
      await expect(subject.authority.reserve(HOLD)).resolves.toMatchObject({ status: "held", stage: "reserved" });
      for (const { observation } of ABSENCE_CLAIMS) {
        await expect(subject.authority.reconcile(HOLD, observation)).rejects.toThrow("prevents release");
      }
    });
  });

  test("is counted against the limits and named to the operator", async () => {
    const { subject } = await earlierHold();
    subject.endLease();
    expect(await subject.authority.inspect()).toMatchObject({
      activeEffects: 1, operatorActionReservations: [HOLD.reservationId],
      assets: [expect.objectContaining({ reservedWorstCaseDebit: "110" })],
    });
    await expect(subject.authority.reserve(hold("other")))
      .resolves.toEqual({ status: "denied", reason: "concurrency-limit" });
  });

  test.each(["reserved", "effect-pending"] as const)(
    "settles from %s with the exact debits when its payment is proven", async (stage) => {
      const { subject } = await earlierHold();
      await subject.changeRow((row) => ({ ...row, stage }));
      subject.endLease();
      await expect(subject.authority.reconcile(HOLD, PAID)).resolves.toBe("settled");
      const row = await subject.row();
      expect(row).toMatchObject({ stage: "settled", evidenceHash: TRANSFER_HASH, actualDebits: PAID.debits });
      expect(row).not.toHaveProperty("demPreparation");
      expect((await subject.authority.inspect()).assets[0]).toMatchObject({
        reservedWorstCaseDebit: "0", cumulativeSettledDebit: "103",
      });
      await expect(subject.authority.reserve(HOLD)).resolves.toMatchObject({ status: "settled" });
    });
});
