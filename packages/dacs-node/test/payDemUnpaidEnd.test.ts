/**
 * Two databases of one buyer pay the same order from one wallet, one with a clock just past the order's
 * deadline and one just before it. Over every kind of wallet authority the order is either unpaid or paid.
 */
import { afterEach, describe, expect, it } from "vitest";

import {
  createFsWalletSpendStateStoreV1, createInMemoryWalletSpendStateStore, type WalletSpendStateStore,
} from "@kynesyslabs/dacs";

import { localWallet, privateFolder, removeBuyerWallets, v1Wallet, v2Wallet } from "./helpers/buyerWallets.js";
import { closePayDemBuyers, payDemBuyer, type BuyerOptions } from "./helpers/payDemBuyer.js";
import { CONFIRMED_HASH } from "./helpers/walletSpendDemosNode.js";

const UNPAID = { state: "operator-action", reasonCode: "pay-dem-deadline-passed-unpaid" };
const HOLD_UNCLEAR = { state: "indeterminate", reasonCode: "wallet-spend-reconciliation-required" };
const NOTHING = { signed: [], sent: [] };
const SENT_ONCE = { signed: [CONFIRMED_HASH], sent: [CONFIRMED_HASH] };

afterEach(async () => {
  await closePayDemBuyers();
  await removeBuyerWallets();
});

const WALLETS: readonly Readonly<{ name: string; open(): Promise<Pick<BuyerOptions, "hostAuthority">> }>[] = [
  { name: "a local authority", open: async () => ({ hostAuthority: localWallet() }) },
  { name: "a local authority with its own files", open: async () => ({
    hostAuthority: localWallet(await createFsWalletSpendStateStoreV1({
      dir: await privateFolder(), integrityKey: new Uint8Array(32).fill(5),
    })),
  }) },
  { name: "a V1 service", open: async () => ({ hostAuthority: await v1Wallet() }) },
  { name: "a V2 service over a continuity store", open: async () => ({ hostAuthority: await v2Wallet() }) },
  { name: "the testnet V2 service with its files", open: async () => ({}) },
];

describe.each(WALLETS)("an order seen from both sides of its deadline over $name", ({ open }) => {
  const WORKER_LEASE_MS = 700;
  async function twoBuyers() {
    const late = await payDemBuyer({ ...await open(), workerLeaseMs: WORKER_LEASE_MS });
    const early = await late.secondDatabase(-1);
    late.setClock(1);
    return { late, early };
  }

  it("stays unpaid once the later clock ended it", async () => {
    const { late, early } = await twoBuyers();
    await late.start();
    expect(await late.paymentTrack()).toMatchObject(UNPAID);
    await early.start();
    expect(await early.paymentTrack()).toMatchObject(UNPAID);
    expect(late.record).toEqual(NOTHING);
  });

  it("is not called unpaid once the earlier clock paid it", async () => {
    const { late, early } = await twoBuyers();
    await early.start();
    expect(late.record).toEqual(SENT_ONCE);
    await late.start();
    expect(await late.paymentTrack()).toMatchObject(HOLD_UNCLEAR);
    await late.pass();
    expect(await late.paymentTrack()).toMatchObject(HOLD_UNCLEAR);
    expect(late.record).toEqual(SENT_ONCE);
  });

  it.each(["late", "early"] as const)("ends one way when both start at once, the %s one first", async (first) => {
    const { late, early } = await twoBuyers();
    await Promise.all(first === "late" ? [late.start(), early.start()] : [early.start(), late.start()]);
    const paid = late.record.signed.length > 0;
    expect(late.record).toEqual(paid ? SENT_ONCE : NOTHING);
    expect(await late.paymentTrack()).toMatchObject(paid ? HOLD_UNCLEAR : UNPAID);
    if (!paid) expect(await early.paymentTrack()).toMatchObject(UNPAID);
  });

  it("stays unpaid when the buyer stopped after the wallet stored the end and before its own save", async () => {
    const { late, early } = await twoBuyers();
    await late.startUntil("after the unpaid end is stored");
    const stored = await late.wallet().inspect();
    expect(stored).toMatchObject({ retainedReservations: 1, activeEffects: 0 });
    await early.start();
    expect(await early.paymentTrack()).toMatchObject(UNPAID);
    await late.restartBuyer();
    await late.pass();
    expect(await late.paymentTrack()).toMatchObject(UNPAID);
    expect(late.record).toEqual(NOTHING);
    expect((await late.wallet().inspect()).revision).toBe(stored.revision);
  });
});

it("leaves an order open when its wallet has no record of the hold that the order took", async () => {
  let store = createInMemoryWalletSpendStateStore();
  const transact: WalletSpendStateStore["transact"] = (scope, action) => store.transact(scope, action);
  const wallet = localWallet({ transact });
  const subject = await payDemBuyer({ workerLeaseMs: 700, hostAuthority: wallet });
  const resume = await subject.startUntil("after the hold");
  store = createInMemoryWalletSpendStateStore();
  subject.passDeadline();
  await resume();
  expect(await subject.paymentTrack()).toMatchObject(HOLD_UNCLEAR);
  expect(subject.record).toEqual(NOTHING);
  expect(await wallet.inspect()).toMatchObject({ revision: 0, retainedReservations: 0 });
});

describe("a wallet that answers not-held without storing the end", () => {
  const answersNotHeld = async () => {
    const wallet = localWallet();
    return payDemBuyer({ workerLeaseMs: 700, hostAuthority: { ...wallet, reconcile: async () => "not-held" } });
  };

  it("leaves an order open that never took a hold", async () => {
    const subject = await answersNotHeld();
    subject.setClock(1);
    await subject.start();
    expect(await subject.paymentTrack()).toMatchObject(HOLD_UNCLEAR);
    expect(subject.record).toEqual(NOTHING);
  });

  it("leaves an order open whose deadline passes between its hold and its signature", async () => {
    const subject = await answersNotHeld();
    const resume = await subject.startUntil("after the hold");
    subject.passDeadline();
    await resume();
    expect(await subject.paymentTrack()).toMatchObject(HOLD_UNCLEAR);
    expect(subject.record).toEqual(NOTHING);
  });

  it("leaves an order open whose payment is stored and not claimed", async () => {
    const subject = await answersNotHeld();
    await subject.startUntil("before the hold");
    await subject.replaceWorker();
    subject.storePaymentWithoutHold(false);
    subject.passDeadline();
    await subject.pass();
    expect(await subject.paymentTrack()).toMatchObject(HOLD_UNCLEAR);
    expect(subject.record).toEqual(NOTHING);
  });
});
