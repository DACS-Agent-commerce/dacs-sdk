import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createInMemoryWalletSpendStateStore,
  createPayDemSellerObserver,
  createWalletSpendAuthorityV1,
  type PayDemRail,
  type WalletSpendAuthorityV1,
} from "@kynesyslabs/dacs";
import {
  createFixedPricePayDemBuyerCoordinator,
  FIXED_PRICE_PAY_DEM_COMMERCE_PROFILE,
  FIXED_PRICE_PAY_DEM_REGISTRY_INDEX_REF,
  FIXED_PRICE_PAY_DEM_STANDARD_REVISION,
  type FixedPricePayDemOrderInput,
  type FixedPricePayDemTrackOperation,
} from "@kynesyslabs/dacs/commerce";
import { TP1_APPROVED_IDENTITY_RECORD } from "@kynesyslabs/dacs/wire";

import { DACS_NODE_LIVE_PROFILE } from "../src/config.js";
import { createDacsFixedPricePayDemBuyerReconciliationV1 } from "../src/fixedPricePayDemBuyerPayment.js";
import { DacsLiveEffectInputControlError } from "../src/liveEffects.js";
import { putDacsLiveOrderInputV1 } from "../src/orderInput.js";
import {
  createDacsPayDemBuyerPaymentTrackV1,
  type DacsPayDemBuyerPaymentAuthorityV1,
  type DacsPayDemBuyerPaymentTrackOptionsV1,
} from "../src/payDemPayment.js";
import { markDacsSdkPreparedPayDemRailV1 } from "../src/payDemRailCapabilities.js";
import { openDacsNodeSqliteDatabase, type DacsNodeSqliteDatabase } from "../src/sqlite.js";
import { startDacsWalletSpendTestnetAuthorityV1 } from "../src/walletSpendTestnetService.js";
import {
  CONFIRMED_AMOUNT,
  CONFIRMED_BLOCK,
  CONFIRMED_FEE,
  CONFIRMED_HASH,
  CONFIRMED_NONCE,
  DEMOS_FEE_CEILING,
  DEMOS_NODE_URL,
  DEMOS_PAYEE,
  DEMOS_PAYER,
  closeDemosNodeStubs,
  demosAuthorityClient,
  demosHold,
  demosLaneSettings,
  demosNodeStub,
  demosPolicy,
  demosSettledClaim,
  fetchRoutingDemosNodeTo,
  recordedDemosState,
  recordedTransaction,
  selfTransferRecord,
  withoutX402Lane,
  type DemosNodeState,
} from "./helpers/walletSpendDemosNode.js";
import { headStateFile } from "./helpers/walletSpendFileAuthorityStores.js";
import { serviceSettings } from "./helpers/walletSpendTestnetChain.js";

const JOB_ID = "01J8ME0SXKQ4T9V2RC5HJ6WX7D";
const LATER_JOB_ID = "01J8ME0SXKQ4T9V2RC5HJ6WX7E";
const BUYER = "did:example:pay-dem-buyer";
const SELLER = "did:example:pay-dem-seller";
const RAIL = {
  registryIndexRef: FIXED_PRICE_PAY_DEM_REGISTRY_INDEX_REF,
  registryIndexHash: "4".repeat(64),
  railDefinitionRef: "dacs4:rail:demos-native%3ADEM:1",
  railDefinitionHash: "5".repeat(64),
  railId: "demos-native:DEM",
  railVersion: 1,
  railType: "demos-native",
  phaseHandler: "pay-dem",
  network: "demos",
  availability: "live",
} as const;
const MAX_TOTAL = (BigInt(CONFIRMED_AMOUNT) + BigInt(DEMOS_FEE_CEILING)).toString();
const PAID_TOTAL = (BigInt(CONFIRMED_AMOUNT) + BigInt(CONFIRMED_FEE)).toString();
/** Another transaction of the wallet at the payment's nonce. */
const OTHER_HASH = "5".repeat(64);
/** What each new signature of the wallet would produce: the recorded transfer first. */
const SIGNED = [
  { txHash: CONFIRMED_HASH, nonce: CONFIRMED_NONCE },
  { txHash: "8".repeat(64), nonce: CONFIRMED_NONCE + 2 },
] as const;
/** Longer than the service's hold lease of five minutes, so each pass finds every lease ended. */
const BETWEEN_PASSES_MS = 6 * 60_000;
const RETRY_DELAY_MS = 1;

function orderInput(jobId: string): FixedPricePayDemOrderInput {
  return {
    jobId,
    buyer: BUYER,
    seller: SELLER,
    protocol: {
      commerceProfile: FIXED_PRICE_PAY_DEM_COMMERCE_PROFILE,
      standardRevision: FIXED_PRICE_PAY_DEM_STANDARD_REVISION,
      phase: "pay-dem",
      orchestratorTopology: "seller-as-phase-orchestrator-v1",
      orchestrator: SELLER,
      rail: RAIL,
    },
    sdkJobs: {
      role: "buyer",
      agreement: `buyer:agreement:${jobId}`,
      payment: `buyer:payment:${jobId}`,
      paymentEvidence: `buyer:payment-evidence:${jobId}`,
      buyerReceived: `buyer:received:${jobId}`,
      audit: `buyer:audit:${jobId}`,
    },
  };
}

function paymentAuthority(jobId: string): DacsPayDemBuyerPaymentAuthorityV1 {
  return {
    authorityVersion: "1",
    jobId,
    phaseIndex: 2,
    railId: RAIL.railId,
    railVersion: RAIL.railVersion,
    railDescriptorHash: RAIL.railDefinitionHash,
    network: "demos",
    payer: DEMOS_PAYER,
    payee: DEMOS_PAYEE,
    amountOs: CONFIRMED_AMOUNT,
    maxTotalDebitOs: MAX_TOTAL,
    agreementHash: "6".repeat(64),
    termsHash: "7".repeat(64),
    payoutBindingHash: "8".repeat(64),
  };
}

const success: FixedPricePayDemTrackOperation = async ({ fence }) => {
  await fence.assertCurrent();
  return { status: "final", outcome: "success", reference: fence.track };
};

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await closeDemosNodeStubs();
});

/** What the rail did: one entry per signature and one per transfer handed to the node. */
interface RailRecord { signed: string[]; sent: string[] }

/**
 * Signs the next transfer, saves it and hands it over for its confirmation, as the SDK's rail does. The
 * answer to the broadcast is lost unless the node shows the transfer; with `confirms: false` the
 * confirmation fails and nothing is broadcast.
 */
function handingOverRail(record: RailRecord, node: DemosNodeState, confirms: boolean): PayDemRail {
  return {
    address: DEMOS_PAYER,
    async settle(input) {
      const transfer = SIGNED[record.signed.length];
      if (transfer === undefined || input.journalPreparedTransfer === undefined ||
          input.assertCurrentBeforeBroadcast === undefined || input.recovery === undefined) {
        throw new Error("expected a planned transfer and the SDK's prepared-transfer hooks");
      }
      record.signed.push(transfer.txHash);
      await input.journalPreparedTransfer({
        ...transfer, payer: DEMOS_PAYER, payee: DEMOS_PAYEE, amountOs: CONFIRMED_AMOUNT, denomination: "os",
        network: "demos", maxTotalDebitOs: MAX_TOTAL, recovery: input.recovery,
      });
      record.sent.push(transfer.txHash);
      if (!confirms) throw new Error("the node did not confirm it");
      await input.assertCurrentBeforeBroadcast();
      if (!node.records.has(transfer.txHash)) throw new Error("the node's answer was lost");
      return {
        ok: true, execution: "executed", txHash: transfer.txHash, chainId: "demos", payer: DEMOS_PAYER,
        payee: DEMOS_PAYEE, finality: { model: "bft-final" }, blockNumber: CONFIRMED_BLOCK, txRefKind: "demos",
        networkFeeOs: CONFIRMED_FEE,
      };
    },
  };
}

type Reconcile = DacsPayDemBuyerPaymentTrackOptionsV1["reconcile"];

interface BuyerOptions {
  /** The host's own wallet authority; without it the testnet wallet-spend service is started. */
  hostAuthority?: Readonly<WalletSpendAuthorityV1>;
  reconcile?: Reconcile;
  resolveAuthority?: DacsPayDemBuyerPaymentTrackOptionsV1["resolveAuthority"];
  /** False for a host's own rail, whose wallet hold is taken before it signs. */
  preparedRail?: boolean;
  /** False when the node never confirms a transfer it was given. */
  confirms?: boolean;
}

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

/** One buyer wallet with its database, wallet authority and node, which can each be restarted. */
async function buyer(options: Readonly<BuyerOptions> = {}) {
  const node = await demosNodeStub(recordedDemosState(TP1_APPROVED_IDENTITY_RECORD.chainIdentity));
  node.state.records.delete(CONFIRMED_HASH);
  const routed = fetchRoutingDemosNodeTo(node.url);
  vi.stubGlobal("fetch", routed);
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });

  const settings = await serviceSettings({ rpcUrl: "https://base-sepolia.unused.example/" });
  cleanups.push(() => settings.remove());
  const lane = await demosLaneSettings({ root: settings.root, rpcUrl: DEMOS_NODE_URL });
  let stopService: () => Promise<void> = async () => undefined;
  cleanups.push(() => stopService());
  const connectWallet = async (): Promise<Readonly<WalletSpendAuthorityV1>> => {
    if (options.hostAuthority !== undefined) return options.hostAuthority;
    const authority = await startDacsWalletSpendTestnetAuthorityV1({
      environment: { ...withoutX402Lane(settings.environment), ...lane.environment },
    });
    stopService = () => authority.stop();
    return demosAuthorityClient({ authority, tokenFile: settings.tokenFile });
  };

  const root = mkdtempSync(join(tmpdir(), "dacs-pay-dem-hold-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const openDatabase = (name: string) => openDacsNodeSqliteDatabase({
    databasePath: join(root, name), mode: "live-demos", profile: DACS_NODE_LIVE_PROFILE, role: "buyer", authority: BUYER,
  });
  const record: RailRecord = { signed: [], sent: [] };
  const rail = handingOverRail(record, node.state, options.confirms ?? true);
  const observer = createPayDemSellerObserver({ rpc: DEMOS_NODE_URL, fetchImpl: routed });
  const reconcile = options.reconcile ??
    createDacsFixedPricePayDemBuyerReconciliationV1(observer.observeDemosTransfer);

  let databaseName = "buyer.sqlite";
  let database = await openDatabase(databaseName);
  cleanups.push(() => database.close());
  let wallet = await connectWallet();
  let worker = 0;
  const startWorker = () => {
    worker += 1;
    return createFixedPricePayDemBuyerCoordinator({
      store: database.createPayDemCoordinatorStore("buyer"),
      workerId: `coordinator-${worker}`,
      operations: {
        agreement: success,
        payment: createDacsPayDemBuyerPaymentTrackV1({
          walletSpendAuthority: wallet,
          database,
          workerId: `payment-${worker}`,
          rail: options.preparedRail === false ? rail : markDacsSdkPreparedPayDemRailV1(rail),
          resolveAuthority: options.resolveAuthority ?? (({ operation }) => paymentAuthority(operation.order.jobId)),
          reconcile,
          publishNotice: () => undefined,
          retryDelayMs: RETRY_DELAY_MS,
        }),
        "payment-evidence": success,
        "buyer-received": success,
        audit: success,
      },
    });
  };
  let coordinator = startWorker();

  const start = async (jobId = JOB_ID) => {
    const order = orderInput(jobId);
    putDacsLiveOrderInputV1({ database, order, application: {} });
    await coordinator.startOrder(order);
    // The first pass ends the agreement; the second is the payment's.
    await coordinator.runPending({ limit: 2 });
  };
  const paymentTrack = async (jobId = JOB_ID) => (await coordinator.getOrderStatus(jobId))?.tracks.payment;
  return {
    node: node.state,
    record,
    start,
    paymentTrack,
    wallet: () => wallet,
    database: (): DacsNodeSqliteDatabase => database,
    hold: (jobId = JOB_ID) => headStateFile(lane.dataDirectory).reservations
      .find(({ reservation }) => reservation.jobId === jobId),
    async pass(count = 1) {
      for (let done = 0; done < count; done += 1) {
        vi.setSystemTime(Date.now() + BETWEEN_PASSES_MS);
        await coordinator.runPending({ limit: 1 });
      }
    },
    /** Runs every order whose next try is due, once each. The store's own clock decides what is due. */
    async cycle(count = 1) {
      for (let done = 0; done < count; done += 1) {
        const startedAt = database.readTime();
        while (database.readTime() <= startedAt + RETRY_DELAY_MS) {
          await new Promise((resolve) => setImmediate(resolve));
        }
        vi.setSystemTime(Date.now() + BETWEEN_PASSES_MS);
        await coordinator.runPending({ limit: 10 });
      }
    },
    /** Closes the database and opens it again for a new worker. */
    async restartBuyer() {
      database.close();
      database = await openDatabase(databaseName);
      coordinator = startWorker();
    },
    async restartWalletAuthority() {
      await stopService();
      wallet = await connectWallet();
      coordinator = startWorker();
    },
    /** Starts over with an empty database, as after the loss of the first one. */
    async loseDatabase() {
      database.close();
      databaseName = "replaced.sqlite";
      database = await openDatabase(databaseName);
      coordinator = startWorker();
    },
  };
}

type Buyer = Awaited<ReturnType<typeof buyer>>;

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

/** The recorded transfer as the wallet's second one: the same parties and amount under its own hash and nonce. */
function showLaterExecuted(node: DemosNodeState): void {
  const record = recordedTransaction(CONFIRMED_HASH);
  const later = SIGNED[1];
  record.hash = later.txHash;
  (record.content as { nonce: string }).nonce = String(later.nonce);
  node.records.set(later.txHash, record);
}

describe("a DEM payment behind another payment of its wallet", { timeout: 60_000 }, () => {
  const HELD = { state: "pending-retry", reasonCode: "wallet-spend-concurrency-limit" };
  const PAID = { state: "final", outcome: "success" };
  const UNREADABLE = { state: "pending-retry", reasonCode: "wallet-spend-balance-unavailable" };

  /** The first payment is handed over and not found, so it holds the wallet; then the later purchase starts. */
  async function overlapping(options: Readonly<BuyerOptions> = {}) {
    const subject = await buyer(options);
    showLaterExecuted(subject.node);
    await subject.start();
    await subject.start(LATER_JOB_ID);
    await subject.cycle();
    return subject;
  }

  /** The node shows the first payment, and the wallet's next nonce is the later transfer's. */
  function findFirst(node: DemosNodeState): void {
    showExecuted(node);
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
    expect(subject.record).toEqual({ signed: [CONFIRMED_HASH], sent: [CONFIRMED_HASH] });
    expect(subject.hold(LATER_JOB_ID)).toBeUndefined();

    findFirst(subject.node);
    await subject.cycle(3);
    expect(await subject.paymentTrack()).toMatchObject(PAID);
    expect(await subject.paymentTrack(LATER_JOB_ID)).toMatchObject(PAID);
    const transfers = SIGNED.map(({ txHash }) => txHash);
    expect(subject.record).toEqual({ signed: transfers, sent: transfers });
    expect(subject.hold(LATER_JOB_ID)).toMatchObject({ stage: "settled", evidenceHash: SIGNED[1].txHash });
  });

  it.each([
    { when: "while the wallet is still held", change: () => undefined },
    { when: "as the wallet becomes free", change: findFirst },
  ])("ends unsigned when its deadline passes $when", async ({ change }) => {
    let deadline = Number.MAX_SAFE_INTEGER;
    const subject = await overlapping({
      resolveAuthority: ({ operation }) => {
        if (Date.now() > deadline) {
          throw new DacsLiveEffectInputControlError("operator-action", "pay-dem-payment-authority-invalid");
        }
        return paymentAuthority(operation.order.jobId);
      },
    });
    expect(await subject.paymentTrack(LATER_JOB_ID)).toMatchObject(HELD);

    deadline = Date.now();
    change(subject.node);
    await subject.cycle(2);
    expect(await subject.paymentTrack(LATER_JOB_ID))
      .toMatchObject({ state: "operator-action", reasonCode: "pay-dem-payment-authority-invalid" });
    expect(subject.record.signed).toEqual([CONFIRMED_HASH]);
    expect(subject.hold(LATER_JOB_ID)).toBeUndefined();
  });

  it("does not wait while the wallet has room for another hold", async () => {
    const wallet = believingAuthority(demosPolicy({ maximumConcurrentEffects: 2 }), "24000000000");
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
    expect(subject.record).toEqual({ signed: [CONFIRMED_HASH], sent: [] });
  });
});
