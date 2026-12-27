/**
 * A DEM buyer over its real parts: the payment track, the SQLite database, the coordinator and the testnet
 * wallet-spend service with its files. Only the node and the signing rail are stand-ins. A test can stop a
 * worker at one step, start the next one, and open a second buyer database on the same wallet.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import BetterSqlite3 from "better-sqlite3";
import { vi } from "vitest";

import {
  createPayDemSellerObserver,
  payDemUnbegunHoldEnd,
  settlementKey,
  type PayDemRail,
  type WalletSpendAuthorityV1,
  type WalletSpendStoredReservationV1,
} from "@kynesyslabs/dacs";
import { contentHash } from "@kynesyslabs/dacs/canonical";
import {
  createFixedPricePayDemBuyerCoordinator,
  FIXED_PRICE_PAY_DEM_COMMERCE_PROFILE,
  FIXED_PRICE_PAY_DEM_REGISTRY_INDEX_REF,
  FIXED_PRICE_PAY_DEM_STANDARD_REVISION,
  type FixedPricePayDemOrderInput,
  type FixedPricePayDemTrackOperation,
} from "@kynesyslabs/dacs/commerce";
import { TP1_APPROVED_IDENTITY_RECORD } from "@kynesyslabs/dacs/wire";

import { DACS_NODE_LIVE_PROFILE } from "../../src/config.js";
import { createDacsFixedPricePayDemBuyerReconciliationV1 } from "../../src/fixedPricePayDemBuyerPayment.js";
import { putDacsLiveOrderInputV1 } from "../../src/orderInput.js";
import { DacsPayDemDeadlinePassedError } from "../../src/payDemOrderDeadline.js";
import {
  createDacsPayDemBuyerPaymentTrackV1,
  type DacsPayDemBuyerPaymentAuthorityV1,
  loadDacsPayDemUnconfirmedPaymentV1,
  type DacsPayDemBuyerPaymentTrackOptionsV1,
} from "../../src/payDemPayment.js";
import { markDacsSdkPreparedPayDemRailV1 } from "../../src/payDemRailCapabilities.js";
import { openDacsNodeSqliteDatabase, type DacsNodeSqliteDatabase } from "../../src/sqlite.js";
import { openDacsWalletSpendFileAuthorityStoresV1 } from "../../src/walletSpendFileAuthorityStores.js";
import { startDacsWalletSpendTestnetAuthorityV1 } from "../../src/walletSpendTestnetService.js";
import { loadDacsWalletSpendTestnetAuthoritySettingsV1 } from "../../src/walletSpendTestnetSettings.js";
import {
  PAY_DEM_BUYER as BUYER,
  PAY_DEM_SELLER as SELLER,
  retainAgreement,
  signedAgreement,
} from "./payDemAgreement.js";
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
  demosLaneSettings,
  demosPolicy,
  demosNodeStub,
  fetchRoutingDemosNodeTo,
  recordedDemosState,
  withoutX402Lane,
  type DemosNodeState,
} from "./walletSpendDemosNode.js";
import { headStateFile } from "./walletSpendFileAuthorityStores.js";
import { serviceSettings } from "./walletSpendTestnetChain.js";

export const JOB_ID = "01J8ME0SXKQ4T9V2RC5HJ6WX7D";
export const LATER_JOB_ID = "01J8ME0SXKQ4T9V2RC5HJ6WX7E";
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
export const MAX_TOTAL = (BigInt(CONFIRMED_AMOUNT) + BigInt(DEMOS_FEE_CEILING)).toString();
export const PAID_TOTAL = (BigInt(CONFIRMED_AMOUNT) + BigInt(CONFIRMED_FEE)).toString();
interface Transfer { readonly txHash: string; readonly nonce: number }
/** What each new signature of the wallet would produce: the recorded transfer first. */
export const SIGNED: readonly [Transfer, Transfer] = [
  { txHash: CONFIRMED_HASH, nonce: CONFIRMED_NONCE },
  { txHash: "8".repeat(64), nonce: CONFIRMED_NONCE + 2 },
];
/** Longer than the service's hold lease of five minutes, so each pass finds every lease ended. */
export const BETWEEN_PASSES_MS = 6 * 60_000;
const RETRY_DELAY_MS = 1;
/** The buyer's clock starts this far before the real one, so that its deadline can pass without waiting. */
const BEHIND_MS = 24 * 60 * 60_000;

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
      agreement: `dacs-live:buyer:agreement:${jobId}`,
      payment: `dacs-live:buyer:payment:${jobId}`,
      paymentEvidence: `dacs-live:buyer:payment-evidence:${jobId}`,
      buyerReceived: `dacs-live:buyer:received:${jobId}`,
      audit: `dacs-live:buyer:audit:${jobId}`,
    },
  };
}

/** What the order's payment is authorised for, under the Agreement with this deadline. */
export function paymentAuthority(
  jobId: string, deadline = Number.MAX_SAFE_INTEGER,
): DacsPayDemBuyerPaymentAuthorityV1 {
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
    agreementHash: contentHash(signedAgreement(jobId, deadline)),
    termsHash: "7".repeat(64),
    payoutBindingHash: "8".repeat(64),
  };
}

const success: FixedPricePayDemTrackOperation = async ({ fence }) => {
  await fence.assertCurrent();
  return { status: "final", outcome: "success", reference: fence.track };
};

const cleanups: (() => Promise<void> | void)[] = [];

/** Undoes everything the buyers of a test opened; call it after each test. */
export async function closePayDemBuyers(): Promise<void> {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await closeDemosNodeStubs();
}

/** What the rail did: one entry per signature and one per transfer handed to the node. */
export interface RailRecord { signed: string[]; sent: string[] }

/** Where a worker can be stopped, in the order in which a payment gets there. */
export const STEPS = [
  "before the hold", "after the hold", "after the stored input", "before signing", "after signing",
  "after the prepared checkpoint", "after sending began", "after the broadcast",
] as const;
/** Besides the steps of a payment, a worker can stop once the wallet has stored that its order ends unpaid. */
export type Step = (typeof STEPS)[number] | "after the unpaid end is stored";
type At = (step: Step) => Promise<void>;

/**
 * Signs the next transfer, saves it and hands it over for its confirmation, as the SDK's rail does. The
 * answer to the broadcast is lost unless the node shows the transfer; with `confirms: false` the
 * confirmation fails and nothing is broadcast.
 */
function handingOverRail(input: Readonly<{
  payer: string; record: RailRecord; node: DemosNodeState; confirms: boolean; transfers: readonly Transfer[]; at: At;
}>): PayDemRail {
  const { record, node, at, payer } = input;
  return {
    address: payer,
    async settle(payment, fence) {
      const transfer = input.transfers[record.signed.length];
      if (payment.journalPreparedTransfer === undefined || fence === undefined ||
          payment.assertCurrentBeforeBroadcast === undefined || payment.recovery === undefined) {
        throw new Error("expected the SDK's prepared-transfer hooks");
      }
      await at("before signing");
      await fence.assertCurrent();
      if (transfer === undefined) throw new Error("expected a planned transfer");
      record.signed.push(transfer.txHash);
      await at("after signing");
      await payment.journalPreparedTransfer({
        ...transfer, payer, payee: DEMOS_PAYEE, amountOs: CONFIRMED_AMOUNT, denomination: "os",
        network: "demos", maxTotalDebitOs: MAX_TOTAL, recovery: payment.recovery,
      });
      record.sent.push(transfer.txHash);
      if (!input.confirms) throw new Error("the node did not confirm it");
      await payment.assertCurrentBeforeBroadcast();
      await at("after the broadcast");
      if (!node.records.has(transfer.txHash)) throw new Error("the node's answer was lost");
      return {
        ok: true, execution: "executed", txHash: transfer.txHash, chainId: "demos", payer,
        payee: DEMOS_PAYEE, finality: { model: "bft-final" }, blockNumber: CONFIRMED_BLOCK, txRefKind: "demos",
        networkFeeOs: CONFIRMED_FEE,
      };
    },
  };
}

/** The wallet authority as a worker sees it, with the steps around its hold. */
function watchedWallet(wallet: Readonly<WalletSpendAuthorityV1>, at: At): Readonly<WalletSpendAuthorityV1> {
  return {
    ...wallet,
    async reserve(reservation, options) {
      await at("before the hold");
      const claim = await wallet.reserve(reservation, options);
      if (claim.status !== "reserved") return claim;
      await at("after the hold");
      return { ...claim, permit: { ...claim.permit, async beginEffect() {
        await at("after the prepared checkpoint");
        await claim.permit.beginEffect();
        await at("after sending began");
      } } };
    },
    async reconcile(reservation, observation) {
      const answer = await wallet.reconcile(reservation, observation);
      if (payDemUnbegunHoldEnd(reservation.reservationId, observation.evidenceHash) === "unpaid") {
        await at("after the unpaid end is stored");
      }
      return answer;
    },
  };
}

export type Reconcile = DacsPayDemBuyerPaymentTrackOptionsV1["reconcile"];

export interface BuyerOptions {
  payments?: { payer: string; transfers: readonly Transfer[] };
  /** The host's own wallet authority; without it the testnet wallet-spend service is started. */
  hostAuthority?: Readonly<WalletSpendAuthorityV1>;
  reconcile?: Reconcile;
  resolveAuthority?: DacsPayDemBuyerPaymentTrackOptionsV1["resolveAuthority"];
  /** False for a host's own rail, whose wallet hold is taken before it signs. */
  preparedRail?: boolean;
  /** False when the node never confirms a transfer it was given. */
  confirms?: boolean;
  /** The lease of a worker on its order, for tests in which one worker follows another. */
  workerLeaseMs?: number;
}

/** One buyer wallet with its database, wallet authority and node, which can each be restarted. */
export async function payDemBuyer(options: Readonly<BuyerOptions> = {}) {
  const { payer, transfers } = options.payments ?? { payer: DEMOS_PAYER, transfers: SIGNED };
  const policy = demosPolicy({ wallet: `0x${payer}` });
  const node = await demosNodeStub(recordedDemosState(TP1_APPROVED_IDENTITY_RECORD.chainIdentity));
  node.state.records.delete(CONFIRMED_HASH);
  const routed = fetchRoutingDemosNodeTo(node.url);
  vi.stubGlobal("fetch", routed);
  vi.useFakeTimers({ toFake: ["Date"], now: 1_900_000_000_000 });
  // Only the SQLite clock query uses the test clock. The database still serializes and checks each lease.
  const prepare = BetterSqlite3.prototype.prepare;
  const time = vi.spyOn(BetterSqlite3.prototype, "prepare").mockImplementation(function (
    this: BetterSqlite3.Database, sql: string,
  ) {
    return prepare.call(this, sql.includes("julianday('now')") ? `SELECT ${Date.now()} AS now` : sql);
  });
  cleanups.push(() => { time.mockRestore(); });

  const settings = await serviceSettings({ rpcUrl: "https://base-sepolia.unused.example/" });
  cleanups.push(() => settings.remove());
  const lane = await demosLaneSettings({ root: settings.root, rpcUrl: DEMOS_NODE_URL, policy });
  const environment = { ...withoutX402Lane(settings.environment), ...lane.environment };
  let stopService: () => Promise<void> = async () => undefined;
  cleanups.push(() => stopService());
  const connectWallet = async (): Promise<Readonly<WalletSpendAuthorityV1>> => {
    if (options.hostAuthority !== undefined) return options.hostAuthority;
    const authority = await startDacsWalletSpendTestnetAuthorityV1({ environment });
    stopService = () => authority.stop();
    return demosAuthorityClient({ authority, tokenFile: settings.tokenFile, policy });
  };
  let wallet = await connectWallet();

  const root = mkdtempSync(join(tmpdir(), "dacs-pay-dem-hold-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const record: RailRecord = { signed: [], sent: [] };
  const observer = createPayDemSellerObserver({ rpc: DEMOS_NODE_URL, fetchImpl: routed });
  const reconcile = options.reconcile ??
    createDacsFixedPricePayDemBuyerReconciliationV1(observer.observeDemosTransfer);
  const clock = { behindMs: BEHIND_MS };
  const deadline = Date.now() - BEHIND_MS / 2;
  const hold = (jobId = JOB_ID) => headStateFile(lane.dataDirectory).reservations
    .find(({ reservation }) => reservation.jobId === jobId);

  /** How far a buyer's clock is behind when it shows this many milliseconds after the deadline. */
  const behindAt = (afterDeadlineMs: number): number => Date.now() - deadline - afterDeadlineMs;

  async function openBuyer(name: string, clockOfDatabase = clock) {
    let databaseName = name;
    const openDatabase = async () => {
      const opened = await openDacsNodeSqliteDatabase({
        databasePath: join(root, databaseName), mode: "live-demos", profile: DACS_NODE_LIVE_PROFILE,
        role: "buyer", authority: BUYER,
      });
      const readTime = opened.readTime.bind(opened);
      vi.spyOn(opened, "readTime").mockImplementation(() => readTime() - clockOfDatabase.behindMs);
      return opened;
    };
    let database = await openDatabase();
    cleanups.push(() => database.close());

    interface Worker { stop?: Readonly<{ step: Step; reached(): void; resumed: Promise<void> }> }
    let current: Worker = {};
    let workers = 0;
    /** The payment operation each order last ran; its fence names the order's stored effect. */
    const operations = new Map<string, Parameters<FixedPricePayDemTrackOperation>[0]>();
    const payment = (jobId = JOB_ID) => {
      const operation = operations.get(jobId);
      if (operation === undefined) throw new Error("expected a payment that was started");
      return operation;
    };
    const startWorker = () => {
      const worker: Worker = {};
      const at: At = async (step) => {
        if (worker.stop?.step !== step) return;
        const { reached, resumed } = worker.stop;
        delete worker.stop;
        reached();
        await resumed;
      };
      current = worker;
      workers += 1;
      const rail = handingOverRail({
        record, node: node.state, confirms: options.confirms ?? true, payer, transfers, at,
      });
      const workersDatabase = database;
      const track = createDacsPayDemBuyerPaymentTrackV1({
        walletSpendAuthority: watchedWallet(wallet, at),
        database: workersDatabase,
        workerId: `payment-${name}-${workers}`,
        rail: options.preparedRail === false ? rail : markDacsSdkPreparedPayDemRailV1(rail),
        resolveAuthority: options.resolveAuthority ?? (({ operation }) => {
          const authority = { ...paymentAuthority(operation.order.jobId, deadline), payer };
          if (workersDatabase.readTime() > deadline) throw new DacsPayDemDeadlinePassedError(authority);
          return authority;
        }),
        reconcile,
        publishNotice: () => undefined,
        retryDelayMs: RETRY_DELAY_MS,
        ...(options.workerLeaseMs === undefined ? {} : { effectLeaseDurationMs: options.workerLeaseMs }),
      });
      return createFixedPricePayDemBuyerCoordinator({
        store: database.createPayDemCoordinatorStore("buyer"),
        workerId: `coordinator-${name}-${workers}`,
        operations: {
          agreement: success,
          payment: async (operation) => {
            operations.set(operation.order.jobId, operation);
            try {
              return await track(operation);
            } catch (error) {
              // A worker stopped by its database, which cannot wait, waits here.
              await at("after the stored input");
              throw error;
            }
          },
          "payment-evidence": success,
          "buyer-received": success,
          audit: success,
        },
        ...(options.workerLeaseMs === undefined ? {} : { leaseDurationMs: options.workerLeaseMs }),
      });
    };
    let coordinator = startWorker();

    const start = async (jobId = JOB_ID) => {
      const order = orderInput(jobId);
      putDacsLiveOrderInputV1({ database, order, application: {} });
      retainAgreement(database, jobId, deadline);
      await coordinator.startOrder(order);
      // The first pass ends the agreement; the second is the payment's.
      await coordinator.runPending({ limit: 2 });
    };
    /** Runs `work` until the worker stops at the step; `resume` lets that worker go on. */
    const until = async (step: Step, work: () => Promise<unknown>) => {
      if (step === "after the stored input") {
        // The claim of the stored input comes right after it.
        vi.spyOn(database, "claimEffect").mockImplementationOnce(() => { throw new Error("stopped before the claim"); });
      }
      let resume!: () => void;
      let ended: Promise<unknown> = Promise.resolve();
      const resumed = new Promise<void>((resolve) => { resume = resolve; });
      await new Promise<void>((resolve, reject) => {
        current.stop = { step, reached: resolve, resumed };
        ended = work().then(() => reject(new Error(`the worker never got to: ${step}`)), reject);
      });
      return async () => { resume(); await ended; };
    };
    const buyer = {
      start,
      startUntil: (step: Step, jobId = JOB_ID) => until(step, () => start(jobId)),
      paymentTrack: async (jobId = JOB_ID) => (await coordinator.getOrderStatus(jobId))?.tracks.payment,
      /** What the buyer is shown about an order's payment while it stays unconfirmed after the deadline. */
      async unconfirmedPayment(jobId = JOB_ID) {
        const status = await coordinator.getOrderStatus(jobId);
        if (status === null) throw new Error("expected an order that was started");
        return loadDacsPayDemUnconfirmedPaymentV1(database, status);
      },
      database: (): DacsNodeSqliteDatabase => database,
      storedPayment: (jobId = JOB_ID) => database.loadEffectInput("payment", payment(jobId).fence.idempotencyKey),
      /** Stores the payment of a started order as it is, optionally claimed by a worker that then stopped. */
      storePaymentWithoutHold(claimed: boolean, jobId = JOB_ID) {
        const { order, fence } = payment(jobId);
        const effect = { kind: "payment" as const, effectId: fence.idempotencyKey, bindingHash: order.localBindingHash };
        database.putEffectIntent({
          ...effect, idempotencyKey: effect.effectId, jobId,
          input: {
            ...paymentAuthority(jobId, deadline), payer, paymentInputVersion: "1", orderBindingHash: order.bindingHash,
            orderLocalBindingHash: order.localBindingHash, settlementKey: settlementKey(RAIL.railId, jobId, 2),
          },
        });
        if (claimed) database.claimEffect({ ...effect, owner: "stopped-worker", leaseDurationMs: 1 });
      },
      async pass(count = 1) {
        for (let done = 0; done < count; done += 1) {
          vi.setSystemTime(Date.now() + BETWEEN_PASSES_MS);
          await coordinator.runPending({ limit: 1 });
        }
      },
      /** One turn of the worker while every lease at the wallet still runs. */
      passAtOnce: async () => { await coordinator.runPending({ limit: 1 }); },
      /** Runs every order whose next try is due, once each. The store's own clock decides what is due. */
      async cycle(count = 1) {
        for (let done = 0; done < count; done += 1) {
          vi.setSystemTime(Date.now() + BETWEEN_PASSES_MS);
          await coordinator.runPending({ limit: 10 });
        }
      },
      /** Closes the database and opens it again for a new worker. */
      async restartBuyer() {
        database.close();
        database = await openDatabase();
        coordinator = startWorker();
      },
      /** Starts a new worker on the open database once the leases of the stopped one have ended. */
      async replaceWorker() {
        vi.setSystemTime(Date.now() + (options.workerLeaseMs ?? 0) + RETRY_DELAY_MS);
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
        database = await openDatabase();
        coordinator = startWorker();
      },
    };
    return buyer;
  }

  return {
    ...await openBuyer("buyer.sqlite"),
    deadline,
    node: node.state,
    record,
    wallet: () => wallet,
    hold,
    stopWalletAuthority: () => stopService(),
    /** Stops the wallet authority, stores each hold as `change` makes it, and starts the authority again. */
    async changeStoredHolds(change: (row: WalletSpendStoredReservationV1) => WalletSpendStoredReservationV1) {
      await stopService();
      const { settings: { payDem, authorityId, epoch }, witnessSeed } =
        await loadDacsWalletSpendTestnetAuthoritySettingsV1(environment);
      if (payDem === undefined) throw new Error("expected the settings of the DEM lane");
      const stores = await openDacsWalletSpendFileAuthorityStoresV1({
        directory: payDem.dataDirectory, policy: payDem.policy, authorityId, epoch, seed: witnessSeed,
      });
      try {
        await stores.stateStore().transact(stores.lineageKey, (state) => {
          if (state === null) throw new Error("expected a stored state");
          const reservations = state.reservations.map(change);
          return { state: { ...state, generation: state.generation + 1, reservations }, value: undefined };
        });
      } finally {
        await stores.close();
      }
      wallet = await connectWallet();
    },
    /** Another database of the same buyer, on the same wallet authority; with a time of its own if one is given. */
    secondDatabase: (afterDeadlineMs?: number) => openBuyer(
      "second.sqlite", afterDeadlineMs === undefined ? clock : { behindMs: behindAt(afterDeadlineMs) }),
    /** Sets the buyer's clock to this many milliseconds after the orders' deadline, or before it when negative. */
    setClock: (afterDeadlineMs: number) => { clock.behindMs = behindAt(afterDeadlineMs); },
    /** Moves the buyer's clock past the orders' deadline. */
    passDeadline: () => { clock.behindMs = 0; },
    /** Moves the buyer's clock back to before the deadline. */
    turnClockBack: () => { clock.behindMs = BEHIND_MS; },
  };
}

export type Buyer = Awaited<ReturnType<typeof payDemBuyer>>;
