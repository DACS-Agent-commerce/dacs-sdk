/**
 * A host can keep its wallet authority beside the buyer's database and let that database say how a payment
 * went. These tests run the real track, database and wallet authority, and ask when the database lets a
 * hold end as never begun.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createInMemoryWalletSpendStateStore,
  createWalletSpendAuthorityV1,
  payDemUnbegunHoldEvidenceHash,
  type WalletSpendReservationV1,
} from "@kynesyslabs/dacs";

import { createDacsPayDemWalletSpendRecoveryAuthenticatorV1 } from "../src/payDemPayment.js";
import type { DacsNodeSqliteDatabase } from "../src/sqlite.js";
import { closePayDemBuyers, payDemBuyer, type Buyer, type Step } from "./helpers/payDemBuyer.js";
import { CONFIRMED_HASH, DEMOS_PAYER, recordedTransaction } from "./helpers/walletSpendDemosNode.js";

const PAID = { state: "final", outcome: "success" };
const UNPAID = { state: "operator-action", reasonCode: "pay-dem-deadline-passed-unpaid" };
const CEILING = "999999999999999999999999";

afterEach(closePayDemBuyers);

/** A buyer whose own database answers the wallet authority; `reservation` is the last hold asked for. */
async function buyerWithOwnWallet() {
  let subject: Buyer | undefined;
  let asked: Readonly<WalletSpendReservationV1> | undefined;
  const database = (): DacsNodeSqliteDatabase => {
    if (subject === undefined) throw new Error("expected an open buyer");
    return subject.database();
  };
  const authenticator = (records: Partial<DacsNodeSqliteDatabase> = {}) =>
    createDacsPayDemWalletSpendRecoveryAuthenticatorV1({
      database: Object.assign(Object.create(null), {
        loadEffectInput: database().loadEffectInput.bind(database()),
        loadEffectCheckpoint: database().loadEffectCheckpoint.bind(database()),
        ...records,
      }) as DacsNodeSqliteDatabase,
      observeDemosTransfer: async () => ({ status: "not-found" as const }),
    });
  const wallet = createWalletSpendAuthorityV1({
    policyVersion: "1", policyId: "own-wallet", wallet: `0x${DEMOS_PAYER}`, chainId: "demos",
    maximumConcurrentEffects: 1, maximumRetainedReservations: 10,
    assets: [{
      asset: "DEM", maximumPerOrderDebit: CEILING, maximumNetworkFeeDebit: CEILING, minimumReserve: "0",
      rollingWindowMs: 86_400_000, maximumRollingEffects: 10, maximumRollingDebit: CEILING,
      maximumCumulativeDebit: CEILING, maximumCounterpartyDebit: CEILING,
    }],
  }, {
    store: createInMemoryWalletSpendStateStore(), readBalance: async () => CEILING, now: () => Date.now(),
    authenticateRecovery: (reservation, observation) => {
      asked = reservation;
      return authenticator()(reservation, observation);
    },
    owner: "own-wallet", leaseDurationMs: 60_000,
  });
  const reconcile = vi.fn(wallet.reconcile);
  subject = await payDemBuyer({ workerLeaseMs: 700, hostAuthority: {
    ...wallet, reconcile,
    reserve: (reservation, options) => { asked = reservation; return wallet.reserve(reservation, options); },
  } });
  const reservation = () => {
    if (asked === undefined) throw new Error("expected a hold");
    return asked;
  };
  return { ...subject, reservation, authenticator, reconcile, activeEffects: async () => (await wallet.inspect()).activeEffects };
}

const neverBegun = (reservation: Readonly<WalletSpendReservationV1>, end: "retake" | "unpaid") => ({
  disposition: "not-invoked" as const,
  evidenceHash: payDemUnbegunHoldEvidenceHash(reservation.reservationId, end),
});

/** A buyer whose first worker stopped at this step and whose next worker has not run yet. */
async function stoppedAt(step: Step) {
  const subject = await buyerWithOwnWallet();
  await subject.startUntil(step);
  await subject.replaceWorker();
  return subject;
}

describe("a DEM hold that the buyer's own database answers for", { timeout: 60_000 }, () => {
  it.each(["after the hold", "after the stored input"] as const)(
    "%s it is ended as never begun: it is taken again and paid once", async (step) => {
      const subject = await stoppedAt(step);
      subject.node.records.set(CONFIRMED_HASH, recordedTransaction(CONFIRMED_HASH));
      await subject.pass();
      expect(subject.record.sent).toEqual([CONFIRMED_HASH]);
    });

  it("after signing it stays until the deadline and then ends unpaid", async () => {
    const subject = await stoppedAt("after signing");
    await subject.pass();
    expect(await subject.activeEffects()).toBe(1);
    subject.passDeadline();
    await subject.pass();
    expect(await subject.paymentTrack()).toMatchObject(UNPAID);
    expect(await subject.activeEffects()).toBe(0);
    expect(subject.record.sent).toEqual([]);
  });

  it("after the prepared checkpoint it ends unpaid past the deadline, with nothing sent", async () => {
    const subject = await stoppedAt("after the prepared checkpoint");
    expect(await subject.activeEffects()).toBe(1);
    subject.passDeadline();
    await subject.pass(2);
    expect(await subject.paymentTrack()).toMatchObject(UNPAID);
    expect(await subject.activeEffects()).toBe(0);
    expect(subject.record.sent).toEqual([]);
  });

  it("after sending began it stays, also past the deadline", async () => {
    const subject = await stoppedAt("after sending began");
    subject.passDeadline();
    await subject.pass(2);
    expect(await subject.paymentTrack()).not.toMatchObject(PAID);
    expect(await subject.paymentTrack()).not.toMatchObject(UNPAID);
    expect(await subject.activeEffects()).toBe(1);
  });

  it.each([["retake", false], ["unpaid", true]] as const)("with a saved signed transfer is let go for %s: %s", async (end, letGo) => {
    const stored = await stoppedAt("after signing");
    const claim = neverBegun(stored.reservation(), end);
    await expect(stored.authenticator()(stored.reservation(), claim)).resolves.toBe(true);
    const checkpoint = {
      name: "pay-dem-prepared-transfer", generation: 1, valueHash: "a".repeat(64), value: {}, recordedAt: 1,
    };
    await expect(stored.authenticator({ loadEffectCheckpoint: () => checkpoint })(stored.reservation(), claim))
      .resolves.toBe(letGo);
  });

  it.each([
    ["the stored payment cannot be read", { loadEffectInput: () => { throw new Error("unreadable"); } }],
    ["the stored payment is not one", { loadEffectInput: () => ({ paymentInputVersion: "1" }) }],
    ["the saved transfer cannot be read", { loadEffectCheckpoint: () => { throw new Error("unreadable"); } }],
  ] as const)("stays when %s", async (_when, records) => {
    const subject = await stoppedAt("after signing");
    const claim = neverBegun(subject.reservation(), "unpaid");
    await expect(subject.authenticator(records)(subject.reservation(), claim)).resolves.toBe(false);
  });

  it("stays for a claim about another hold, another payment or another ending", async () => {
    const subject = await stoppedAt("after signing");
    const authenticate = subject.authenticator();
    const reservation = subject.reservation();
    const claim = neverBegun(reservation, "unpaid");
    await expect(authenticate(reservation, { ...claim, evidenceHash: "a".repeat(64) })).resolves.toBe(false);
    await expect(authenticate({ ...reservation, payee: "f".repeat(64) }, claim)).resolves.toBe(false);
    await expect(authenticate(reservation, { ...claim, disposition: "terminal-absent" })).resolves.toBe(false);
  });
});

it("does not ask the node before a hold is let go as never begun", async () => {
  const observeDemosTransfer = vi.fn();
  const subject = await stoppedAt("after signing");
  const authenticate = createDacsPayDemWalletSpendRecoveryAuthenticatorV1({
    database: subject.database(), observeDemosTransfer,
  });
  await authenticate(subject.reservation(), neverBegun(subject.reservation(), "retake"));
  expect(observeDemosTransfer).not.toHaveBeenCalled();
});
