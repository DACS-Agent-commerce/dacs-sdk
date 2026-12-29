import { payDemSigner } from "../../../test/support/payDemSigner.js";
import { signedDebit } from "./helpers/signedDebit.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createInMemoryWalletSpendStateStore,
  createWalletSpendAuthorityV1,
  payDemUnbegunHoldEvidenceHash,
} from "@kynesyslabs/dacs";

import { createDacsFixedPricePayDemBuyerReconciliationV1 } from "../src/fixedPricePayDemBuyerPayment.js";
import { DacsLiveEffectInputControlError } from "../src/liveEffects.js";
import {
  BETWEEN_PASSES_MS,
  JOB_ID,
  LATER_JOB_ID,
  PAID_TOTAL,
  SIGNED,
  closePayDemBuyers,
  payDemBuyer as buyer,
  paymentAuthority,
  type Buyer,
  type BuyerOptions,
  type Reconcile,
} from "./helpers/payDemBuyer.js";
import {
  CONFIRMED_AMOUNT,
  CONFIRMED_HASH,
  CONFIRMED_NONCE,
  DEMOS_PAYEE,
  demosHold,
  demosPolicy,
  demosSettledClaim,
  recordedTransaction,
  selfTransferRecord,
  type DemosNodeState,
} from "./helpers/walletSpendDemosNode.js";

/** Another transaction of the wallet at the payment's nonce. */
const OTHER_HASH = "5".repeat(64);

afterEach(closePayDemBuyers);

/** A wallet authority of a host that believes every claim it is given; `reserve` and `reconcile` record their calls. */
function believingAuthority(policy = demosPolicy(), balance = "12000000000") {
  const authority = createWalletSpendAuthorityV1(policy, {
    store: createInMemoryWalletSpendStateStore(),
    readBalance: async () => balance,
    authenticateRecovery: async () => true,
    now: () => Date.now(),
    owner: "host-authority",
    leaseDurationMs: 5 * 60_000,
  });
  return { ...authority, reserve: vi.fn(authority.reserve), reconcile: vi.fn(authority.reconcile) };
}

/** The wallet's own executed transaction at the payment's nonce; the account nonce is past it. */
function useNonceElsewhere(node: DemosNodeState, payee: string, amountOs: string): void {
  const record = selfTransferRecord(OTHER_HASH, CONFIRMED_NONCE);
  const content = record.content as {
    to: string; amount: number; data: [string, { args: unknown[] }]; gcr_edits: Record<string, unknown>[];
  };
  content.to = `0x${payee}`;
  content.amount = Number(amountOs);
  content.data[1].args = [payee, amountOs];
  const [removed, added] = content.gcr_edits;
  Object.assign(removed!, { amount: amountOs });
  Object.assign(added!, { account: `0x${payee}`, amount: amountOs });
  node.records.set(OTHER_HASH, record);
  node.history = [selfTransferRecord("6".repeat(64), CONFIRMED_NONCE + 1), record];
  node.accountNonce = CONFIRMED_NONCE + 1;
}

const showFailed = (node: DemosNodeState): void => {
  node.records.set(CONFIRMED_HASH, { ...recordedTransaction(CONFIRMED_HASH), status: "failed" });
};
const showExecuted = (node: DemosNodeState): void => {
  node.records.set(CONFIRMED_HASH, recordedTransaction(CONFIRMED_HASH));
};

/** The payment is confirmed, but its record gives no number that can be read. */
const showWithoutNumber = (node: DemosNodeState): void => {
  const record = structuredClone(recordedTransaction(CONFIRMED_HASH));
  delete (record.content as { nonce?: unknown }).nonce;
  node.records.set(CONFIRMED_HASH, record);
};

type Situation = readonly [name: string, change: (node: DemosNodeState) => void];
const NOT_FOUND: readonly Situation[] = [
  ["not found, with the account nonce past it", (node) => { node.accountNonce = CONFIRMED_NONCE + 1; }],
  ["not found, with its nonce used to pay someone else", (node) =>
    useNonceElsewhere(node, "ab".repeat(32), CONFIRMED_AMOUNT)],
  ["not found, with its nonce used to pay the same payee another amount", (node) =>
    useNonceElsewhere(node, DEMOS_PAYEE, "1000000000")],
];
const UNKNOWN: readonly Situation[] = [...NOT_FOUND, ["confirmed without a readable number", showWithoutNumber]];
const RECORDED_FAILED: readonly Situation[] = [
  ["recorded as failed, with its nonce unused", showFailed],
  ["recorded as failed, with its nonce used elsewhere", (node) => {
    useNonceElsewhere(node, "ab".repeat(32), CONFIRMED_AMOUNT);
    showFailed(node);
  }],
];
const PENDING = { state: "indeterminate", reasonCode: "pay-dem-prepared-transfer-pending" };
const STOPPED = { state: "operator-action", reasonCode: "pay-dem-prepared-transfer-invalid" };
const UNCERTAIN = [
  ...UNKNOWN.map(([name, change]) => [name, change, PENDING] as const),
  ...RECORDED_FAILED.map(([name, change]) => [name, change, STOPPED] as const),
];

/** The wallet is locked for this payment, and the only signature is the first one. */
async function expectLocked(subject: Buyer, track: Readonly<{ state: string; reasonCode: string }>): Promise<void> {
  expect(subject.record).toEqual({ signed: [CONFIRMED_HASH], sent: [CONFIRMED_HASH] });
  expect(await subject.paymentTrack()).toMatchObject(track);
  const hold = subject.hold();
  if (hold === undefined) throw new Error("expected the purchase's hold");
  for (const disposition of ["terminal-absent", "not-invoked"] as const) {
    await expect(subject.wallet().reconcile(hold.reservation, { disposition, evidenceHash: CONFIRMED_HASH }))
      .rejects.toMatchObject({ reasonCode: "wallet-spend-authority-request-rejected" });
  }
  await expect(subject.wallet().reserve(demosHold("job-other")))
    .resolves.toEqual({ status: "denied", reason: "concurrency-limit" });
  expect(subject.hold()).toMatchObject({ stage: "effect-pending", plannedTransferNonce: CONFIRMED_NONCE });
}

/** The payment was counted once and the wallet takes a new hold. */
async function expectSettledOnce(subject: Buyer): Promise<void> {
  expect(subject.record.signed).toEqual([CONFIRMED_HASH]);
  expect(subject.hold()).toMatchObject({ stage: "settled", evidenceHash: CONFIRMED_HASH });
  expect((await subject.wallet().inspect()).assets[0]?.cumulativeSettledDebit).toBe(PAID_TOTAL);
  await expect(subject.wallet().reserve(demosHold("job-other"))).resolves.toMatchObject({ status: "reserved" });
}

describe("a DEM payment that was handed to the node", { timeout: 60_000 }, () => {
  it.each(UNCERTAIN)("keeps the wallet locked and is signed once while it is %s", async (_name, change, track) => {
    const subject = await buyer();
    await subject.start();
    change(subject.node);
    await subject.pass(3);
    await expectLocked(subject, track);
  });

  it.each(UNCERTAIN)("stays locked over a restart of buyer and wallet authority while it is %s", async (
    _name, change, track,
  ) => {
    const subject = await buyer();
    await subject.start();
    change(subject.node);
    await subject.restartBuyer();
    await subject.pass(2);
    await expectLocked(subject, track);
    await subject.restartWalletAuthority();
    await subject.pass(2);
    await expectLocked(subject, track);
  });

  it.each(UNKNOWN)("is settled once when it is found after it was %s", async (_name, change) => {
    const subject = await buyer();
    await subject.start();
    change(subject.node);
    await subject.pass(2);
    showExecuted(subject.node);
    await subject.restartBuyer();
    await subject.pass(2);
    expect(await subject.paymentTrack()).toMatchObject({ state: "final", outcome: "success" });
    await expectSettledOnce(subject);
  });

  it.each(RECORDED_FAILED)("ends its hold once when the wallet authority sees it executed after it was %s", async (
    _name, change,
  ) => {
    const subject = await buyer();
    await subject.start();
    change(subject.node);
    await subject.pass(2);
    showExecuted(subject.node);
    const reservation = subject.hold()!.reservation;
    await expect(subject.wallet().reconcile(reservation, demosSettledClaim())).resolves.toBe("settled");
    await expect(subject.wallet().reconcile(reservation, demosSettledClaim())).resolves.toBe("existing");
    await subject.pass(2);
    await expectSettledOnce(subject);
  });

  it("is held over a restart of buyer and wallet authority when it was never confirmed, and settled once when found", async () => {
    const subject = await buyer({ confirms: false });
    await subject.start();
    await expectLocked(subject, { state: "indeterminate", reasonCode: "pay-dem-transfer-not-confirmed" });
    await subject.restartBuyer();
    await subject.restartWalletAuthority();
    await subject.pass(2);
    await expectLocked(subject, PENDING);
    showExecuted(subject.node);
    await subject.pass(2);
    expect(await subject.paymentTrack()).toMatchObject({ state: "final", outcome: "success" });
    await expectSettledOnce(subject);
  });

  it("keeps its hold at a host's own wallet authority while it is not found", async () => {
    const wallet = believingAuthority();
    const subject = await buyer({ hostAuthority: wallet });
    await subject.start();
    subject.node.accountNonce = CONFIRMED_NONCE + 1;
    await subject.pass(3);
    expect(subject.record.signed).toEqual([CONFIRMED_HASH]);
    expect(await subject.paymentTrack()).toMatchObject(PENDING);
    expect(wallet.reconcile).not.toHaveBeenCalled();
    expect((await wallet.inspect()).activeEffects).toBe(1);
  });

  it("keeps its hold when the host's own reconcile calls the transfer absent", async () => {
    const wallet = believingAuthority();
    // A host written for an earlier version may still answer this.
    const absent = { status: "absent", absenceProofHash: CONFIRMED_HASH } as unknown as Awaited<ReturnType<Reconcile>>;
    const subject = await buyer({ hostAuthority: wallet, reconcile: () => absent });
    await subject.start();
    await subject.pass(3);
    expect(subject.record.signed).toEqual([CONFIRMED_HASH]);
    expect(await subject.paymentTrack())
      .toMatchObject({ state: "indeterminate", reasonCode: "pay-dem-absence-not-accepted" });
    expect(wallet.reconcile).not.toHaveBeenCalled();
    expect((await wallet.inspect()).activeEffects).toBe(1);
  });
});

/** What the payment's track says after the deadline, and what the buyer is shown with it. */
const AFTER_DEADLINE = { state: "indeterminate", reasonCode: "pay-dem-unconfirmed-after-deadline" };
const SHOWN = {
  code: "pay-dem-unconfirmed-after-deadline",
  message: "Your payment was sent but can't be confirmed yet. Don't pay again. Your wallet stays locked. " +
    "Check again with this transaction hash.",
  txHash: CONFIRMED_HASH,
};

/** The payment is still open and locked, and the buyer is shown its hash with the text for after the deadline. */
async function expectShownAfterDeadline(subject: Buyer): Promise<void> {
  await expectLocked(subject, AFTER_DEADLINE);
  expect(await subject.unconfirmedPayment()).toEqual(SHOWN);
}

/** The found payment settled the order, and nothing is shown about it any more. */
async function expectSettledAfterDeadline(subject: Buyer): Promise<void> {
  expect(await subject.paymentTrack()).toMatchObject({ state: "final", outcome: "success" });
  expect(await subject.unconfirmedPayment()).toBeUndefined();
  await expectSettledOnce(subject);
}

describe("a DEM payment that is unconfirmed after the order's deadline", { timeout: 60_000 }, () => {
  it.each(UNKNOWN)("has its own code, text and hash only after the deadline while it is %s", async (_name, change) => {
    const subject = await buyer();
    await subject.start();
    change(subject.node);
    await subject.pass(2);
    await expectLocked(subject, PENDING);
    expect(await subject.unconfirmedPayment()).toBeUndefined();
    subject.passDeadline();
    await subject.pass(3);
    await expectShownAfterDeadline(subject);
  });

  it("has the same code after the deadline while the node does not answer", async () => {
    const subject = await buyer({
      reconcile: createDacsFixedPricePayDemBuyerReconciliationV1(() => Promise.reject(new Error("no answer"))),
    });
    await subject.start();
    await subject.pass();
    await expectLocked(subject, { state: "indeterminate", reasonCode: "pay-dem-chain-observation-unavailable" });
    subject.passDeadline();
    await subject.pass(2);
    await expectShownAfterDeadline(subject);
  });

  it.each(UNKNOWN)("is settled once by a proof that arrives after it was shown as unconfirmed, %s", async (
    _name, change,
  ) => {
    const subject = await buyer();
    await subject.start();
    change(subject.node);
    subject.passDeadline();
    await subject.pass(2);
    await expectShownAfterDeadline(subject);
    showExecuted(subject.node);
    await subject.pass(2);
    await expectSettledAfterDeadline(subject);
  });

  it.each(UNKNOWN)("keeps its code over a restart, %s", async (_name, change) => {
    const subject = await buyer();
    await subject.start();
    change(subject.node);
    subject.passDeadline();
    await subject.restartBuyer();
    await subject.pass(2);
    await expectShownAfterDeadline(subject);
    await subject.restartBuyer();
    expect(await subject.unconfirmedPayment()).toEqual(SHOWN);
    await subject.pass();
    await expectShownAfterDeadline(subject);
    showExecuted(subject.node);
    await subject.restartBuyer();
    await subject.pass(2);
    await expectSettledAfterDeadline(subject);
  });

  it.each(UNKNOWN)("keeps its code when the clock is set back to before the deadline, %s", async (_name, change) => {
    const subject = await buyer();
    await subject.start();
    change(subject.node);
    subject.passDeadline();
    await subject.pass();
    subject.turnClockBack();
    await subject.pass(2);
    await expectShownAfterDeadline(subject);
    await subject.restartBuyer();
    await subject.pass();
    await expectShownAfterDeadline(subject);
    showExecuted(subject.node);
    await subject.pass(2);
    await expectSettledAfterDeadline(subject);
  });

  it.each(RECORDED_FAILED)("still stops for an operator when it is %s", async (_name, change) => {
    const subject = await buyer();
    await subject.start();
    change(subject.node);
    subject.passDeadline();
    await subject.pass(2);
    await expectLocked(subject, STOPPED);
    expect(await subject.unconfirmedPayment()).toBeUndefined();
  });

  it("keeps the code of a host's own rail", async () => {
    const subject = await buyer({ preparedRail: false });
    await subject.start();
    subject.passDeadline();
    await subject.pass(2);
    await expectLocked(subject, PENDING);
    expect(await subject.unconfirmedPayment()).toBeUndefined();
  });

  it("keeps the time at which the host's own reconcile wants to be asked again", async () => {
    let retryAt = 0;
    const subject = await buyer({ reconcile: () => {
      retryAt = Date.now() + 40 * BETWEEN_PASSES_MS;
      return Promise.resolve({ status: "indeterminate", reasonCode: "host-node-busy", retryAt });
    } });
    await subject.start();
    subject.passDeadline();
    await subject.pass();
    expect(await subject.paymentTrack()).toMatchObject({ ...AFTER_DEADLINE, nextAttemptAt: retryAt });
  });
});

describe("a DEM payment whose hold was already ended", { timeout: 60_000 }, () => {
  const EARLIER_TRANSFER = { state: "operator-action", reasonCode: "pay-dem-earlier-transfer-unresolved" };

  /** A payment handed to the node, whose hold the host then ended without finding it. */
  async function releasedPayment(options: Readonly<BuyerOptions> = {}) {
    const wallet = believingAuthority();
    const subject = await buyer({ ...options, hostAuthority: wallet });
    const claims = vi.spyOn(subject.database(), "claimEffect");
    await subject.start();
    const payment = claims.mock.calls.find(([claim]) => claim.kind === "payment")?.[0];
    const reservation = wallet.reserve.mock.calls[0]?.[0];
    if (payment === undefined || reservation === undefined) throw new Error("expected a claimed and reserved payment");
    vi.setSystemTime(Date.now() + BETWEEN_PASSES_MS);
    await expect(wallet.reconcile(reservation, { disposition: "terminal-absent", evidenceHash: CONFIRMED_HASH }))
      .resolves.toBe("released");
    return { subject, payment };
  }

  it("stops for an operator without a signature when its stored effect was set back to unsent", async () => {
    const { subject, payment } = await releasedPayment();
    const claim = subject.database().claimEffect({ ...payment, owner: "earlier-worker" });
    if (claim.status !== "acquired" || claim.mode !== "reconcile") throw new Error("expected a reconcile claim");
    expect(subject.database().recordEffectReconciliation({
      kind: payment.kind, effectId: payment.effectId, bindingHash: payment.bindingHash,
      lease: claim.lease as typeof claim.lease & { mode: "reconcile" },
      result: { disposition: "absent", absenceProofHash: CONFIRMED_HASH },
    }).status).toBe("recorded");

    await subject.restartBuyer();
    await subject.pass(2);
    expect(subject.record.signed).toEqual([CONFIRMED_HASH]);
    expect(await subject.paymentTrack()).toMatchObject(EARLIER_TRANSFER);
    await subject.restartBuyer();
    await subject.pass(2);
    expect(subject.record.signed).toEqual([CONFIRMED_HASH]);
    expect(await subject.paymentTrack()).toMatchObject(EARLIER_TRANSFER);
  });

  it("is not signed again by a host rail when its database is lost", async () => {
    const { subject } = await releasedPayment({ preparedRail: false });
    await subject.loseDatabase();
    await subject.start();
    await subject.pass(2);
    expect(subject.record.signed).toEqual([CONFIRMED_HASH]);
    expect(await subject.paymentTrack())
      .toMatchObject({ state: "operator-action", reasonCode: "wallet-spend-released" });
  });

  it("is not sent again by the SDK rail when its database is lost", async () => {
    const { subject } = await releasedPayment();
    await subject.loseDatabase();
    await subject.start();
    await subject.pass(2);
    expect(subject.record.sent).toEqual([CONFIRMED_HASH]);
    expect(await subject.paymentTrack())
      .toMatchObject({ state: "operator-action", reasonCode: "wallet-spend-released" });
  });
});

describe("a DEM payment that never left the process", { timeout: 60_000 }, () => {
  it("leaves the wallet free, and a later purchase pays", async () => {
    const subject = await buyer({
      resolveAuthority: ({ operation }) => {
        if (operation.order.jobId === JOB_ID) {
          throw new DacsLiveEffectInputControlError("operator-action", "pay-dem-payment-authority-invalid");
        }
        return paymentAuthority(operation.order.jobId);
      },
    });
    showExecuted(subject.node);
    await subject.start();
    expect(subject.record.signed).toEqual([]);
    expect(subject.hold()).toBeUndefined();

    await subject.start(LATER_JOB_ID);
    expect(await subject.paymentTrack(LATER_JOB_ID)).toMatchObject({ state: "final", outcome: "success" });
    expect(subject.record).toEqual({ signed: [CONFIRMED_HASH], sent: [CONFIRMED_HASH] });
    expect(subject.hold(LATER_JOB_ID)).toMatchObject({ stage: "settled", evidenceHash: CONFIRMED_HASH });
  });
});

describe("a DEM payment behind another payment of its wallet", { timeout: 60_000 }, () => {
  const owner = payDemSigner();
  const first = signedDebit(owner), later = signedDebit(owner, SIGNED[1].nonce);
  const transfers = [first, later].map(({ hash, content }) => ({ txHash: hash, nonce: content.nonce }));
  const HELD = { state: "pending-retry", reasonCode: "wallet-spend-concurrency-limit" };
  const PAID = { state: "final", outcome: "success" };
  const UNREADABLE = { state: "pending-retry", reasonCode: "wallet-spend-balance-unavailable" };

  /** The first payment is handed over and not found, so it holds the wallet; then the later purchase starts. */
  async function overlapping(options: Readonly<BuyerOptions> = {}) {
    const subject = await buyer({ ...options, payments: { payer: owner.address, transfers } });
    subject.node.records.set(later.hash, later);
    await subject.start();
    await subject.start(LATER_JOB_ID);
    await subject.cycle();
    return subject;
  }

  /** The node shows the first payment, and the wallet's next nonce is the later transfer's. */
  function findFirst(node: DemosNodeState): void {
    node.records.set(first.hash, first);
    node.accountNonce = SIGNED[1].nonce - 1;
  }

  it.each([
    { during: "without a restart", interrupt: async () => undefined },
    { during: "over a restart", interrupt: (subject: Buyer) => subject.restartBuyer() },
    {
      during: "with the balance unreadable for a while",
      interrupt: async (subject: Buyer) => {
        const { balance } = subject.node;
        subject.node.balance = null;
        await subject.cycle();
        expect(await subject.paymentTrack(LATER_JOB_ID)).toMatchObject(UNREADABLE);
        subject.node.balance = balance;
      },
    },
  ])("waits unsigned while the first holds the wallet, $during, then pays once", async ({ interrupt }) => {
    const subject = await overlapping();
    expect(await subject.paymentTrack(LATER_JOB_ID)).toMatchObject(HELD);
    await interrupt(subject);
    await subject.cycle(2);
    expect(await subject.paymentTrack(LATER_JOB_ID)).toMatchObject(HELD);
    expect(subject.record).toEqual({ signed: [first.hash], sent: [first.hash] });
    expect(subject.hold(LATER_JOB_ID)).toBeUndefined();

    findFirst(subject.node);
    await subject.cycle(3);
    expect(await subject.paymentTrack()).toMatchObject(PAID);
    expect(await subject.paymentTrack(LATER_JOB_ID)).toMatchObject(PAID);
    const hashes = transfers.map(({ txHash }) => txHash);
    expect(subject.record).toEqual({ signed: hashes, sent: hashes });
    expect(subject.hold(LATER_JOB_ID)).toMatchObject({ stage: "settled", evidenceHash: later.hash });
  });

  it.each([
    { when: "while the wallet is still held", change: () => undefined },
    { when: "as the wallet becomes free", change: findFirst },
  ])("ends unsigned when its deadline passes $when", async ({ change }) => {
    const subject = await overlapping();
    expect(await subject.paymentTrack(LATER_JOB_ID)).toMatchObject(HELD);

    subject.passDeadline();
    change(subject.node);
    await subject.cycle(2);
    expect(await subject.paymentTrack(LATER_JOB_ID))
      .toMatchObject({ state: "operator-action", reasonCode: "pay-dem-deadline-passed-unpaid" });
    expect(subject.record.signed).toEqual([first.hash]);
    const pendingHold = subject.hold(LATER_JOB_ID);
    expect(pendingHold).toMatchObject({
      stage: "released", evidenceHash: payDemUnbegunHoldEvidenceHash(pendingHold?.reservationId ?? "", "unpaid"),
    });
  });

  it("does not wait while the wallet has room for another hold", async () => {
    const wallet = believingAuthority(demosPolicy({ maximumConcurrentEffects: 2, wallet: `0x${owner.address}` }), "24000000000");
    const subject = await overlapping({ hostAuthority: wallet });
    expect(await subject.paymentTrack(LATER_JOB_ID)).toMatchObject(PAID);
    expect(await subject.paymentTrack()).toMatchObject(PENDING);
  });

  it("ends when a spending limit refuses it", async () => {
    const [asset] = demosPolicy().assets;
    if (asset === undefined) throw new Error("expected the DEM asset policy");
    const wallet = believingAuthority(demosPolicy({ assets: [{ ...asset, maximumPerOrderDebit: CONFIRMED_AMOUNT }] }));
    const subject = await buyer({ hostAuthority: wallet });
    await subject.start();
    await subject.cycle(2);
    expect(await subject.paymentTrack())
      .toMatchObject({ state: "operator-action", reasonCode: "wallet-spend-per-order-limit" });
    expect(subject.record).toEqual({ signed: [], sent: [] });
  });
});
