/**
 * A DEM payment is held at the wallet and counted against its limits before it is signed, and saved before
 * the node gets its signed bytes. Each test stops the buyer's process at one step, starts a new one and counts signatures,
 * confirmations and broadcasts. The rail, the adapter, the payment track and the wallet authority are the
 * real ones; the node, its chain and the buyer's stores are in memory and outlive every process.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createInMemoryWalletSpendStateStore,
  createWalletSpendAuthorityV1,
  observePayDemTransferCore,
} from "@kynesyslabs/dacs";
import {
  createFixedPricePayDemBuyerCoordinator,
  createInMemoryFixedPricePayDemCoordinatorStore,
  FIXED_PRICE_PAY_DEM_COMMERCE_PROFILE,
  FIXED_PRICE_PAY_DEM_REGISTRY_INDEX_REF,
  FIXED_PRICE_PAY_DEM_STANDARD_REVISION,
  type FixedPricePayDemOrderInput,
  type FixedPricePayDemTrackOperation,
} from "@kynesyslabs/dacs/commerce";
import { contentHash, sha256Hex } from "@kynesyslabs/dacs/canonical";
import { demosAgentClaimRef } from "@kynesyslabs/dacs/identity";
import {
  createInMemoryDemosWriteJournal,
  DemosAdapter,
  type DemosWriteJournal,
  type DemosWriteJournalLease,
} from "@kynesyslabs/dacs/substrate";

import { nodeBroadcastAnswer } from "../../../test/helpers/node-transaction-answer.mjs";
import { DACS_NODE_LIVE_PROFILE } from "../src/config.js";
import { createDacsDemosActorRuntimeV1, type DacsDemosAdapterV1 } from "../src/demosRuntime.js";
import { createDacsFixedPricePayDemBuyerReconciliationV1 } from "../src/fixedPricePayDemBuyerPayment.js";
import { putDacsLiveOrderInputV1 } from "../src/orderInput.js";
import {
  createDacsPayDemBuyerPaymentTrackV1,
  createDacsPayDemWalletSpendRecoveryAuthenticatorV1,
  type DacsPayDemBuyerPaymentAuthorityV1,
} from "../src/payDemPayment.js";
import { generateKeyPairSync, sign as ed25519Sign } from "node:crypto";
import { createMemoryEffectDatabase } from "./helpers/memoryEffectDatabase.js";
import { retainAgreement, signedAgreement } from "./helpers/payDemAgreement.js";

const JOB_ID = "01J8ME0SXKQ4T9V2RC5HJ6WX7D";
const OTHER_JOB_ID = "01J8ME0SXKQ4T9V2RC5HJ6WX7E";
const BUYER = "did:example:pay-dem-buyer";
const SELLER = "did:example:pay-dem-seller";
const PAYER_KEYS = generateKeyPairSync("ed25519");
const PAYER_PUBLIC_KEY = Uint8Array.from(
  PAYER_KEYS.publicKey.export({ format: "der", type: "spki" }).subarray(12),
);
const PAYER = Buffer.from(PAYER_PUBLIC_KEY).toString("hex");
const PAYEE = "22".repeat(32);
const WALLET = `0x${PAYER}`;
const AMOUNT_OS = "1000000000";
const FEE_OS = "500000000";
const PAID_OS = "1500000000";
const MAX_TOTAL_OS = "2000000000";
const BLOCK = 42;
/** Longer than every lease of a stopped process. */
const RESTART_MS = 10 * 60_000;
const STARTED_AT = 1_780_000_000_000;
const HOUR_MS = 60 * 60_000;
/** The second purchase has more time than the first, so it can still pay when the first has run out. */
const deadlineOf = (jobId: string): number => STARTED_AT + (jobId === JOB_ID ? 6 : 12) * HOUR_MS;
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

const order = (jobId: string): FixedPricePayDemOrderInput => ({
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
});

const paymentAuthority = (jobId: string): DacsPayDemBuyerPaymentAuthorityV1 => ({
  authorityVersion: "1",
  jobId,
  phaseIndex: 2,
  railId: RAIL.railId,
  railVersion: RAIL.railVersion,
  railDescriptorHash: RAIL.railDefinitionHash,
  network: "demos",
  payer: PAYER,
  payee: PAYEE,
  amountOs: AMOUNT_OS,
  maxTotalDebitOs: MAX_TOTAL_OS,
  agreementHash: contentHash(signedAgreement(jobId, deadlineOf(jobId))),
  termsHash: "7".repeat(64),
  payoutBindingHash: "8".repeat(64),
});

const STOPS = [
  { stop: "before signing", saved: false, signed: 0, confirms: 0, broadcasts: 0 },
  { stop: "after signing and before the save", saved: false, signed: 1, confirms: 0, broadcasts: 0 },
  { stop: "after the save and before confirm", saved: true, signed: 1, confirms: 0, broadcasts: 0 },
  { stop: "during confirm", saved: true, signed: 1, confirms: 1, broadcasts: 0 },
  { stop: "after confirm and before the broadcast mark", saved: true, signed: 1, confirms: 1, broadcasts: 0 },
  { stop: "after the broadcast mark", saved: true, signed: 1, confirms: 1, broadcasts: 0 },
  { stop: "after the broadcast", saved: true, signed: 1, confirms: 1, broadcasts: 1 },
] as const;
const INSIDE_THE_SAVE = "between the wallet hold and the wallet's journal row";
const BEFORE_THE_BEGIN = "after the payment is saved and before the wallet records that sending begins";
type Stop = (typeof STOPS)[number]["stop"] | typeof INSIDE_THE_SAVE | typeof BEFORE_THE_BEGIN;

interface Signed {
  hash: string;
  content: Record<string, unknown>;
  signature: { type: "ed25519"; data: string };
}
type ConfirmAnswer = (signed: Signed) => Promise<unknown>;

/** The fee a wallet signs into each write; a write under a ceiling must show one. */
const SIGNED_FEE = { network_fee: FEE_OS, rpc_fee: "0", additional_fee: "0" };

const confirmed: ConfirmAnswer = async (signed) => ({
  response: {
    data: {
      valid: true,
      transaction: signed,
      gas_operation: { fees: SIGNED_FEE },
    },
  },
});

/** The node and its chain. A broadcast transaction executes only when a test says so or `executes` is set. */
function fakeNode() {
  const signed: Signed[] = [];
  const chain = new Map<string, Signed["content"]>();
  const node = {
    signed,
    confirms: 0,
    broadcasts: 0,
    executes: false,
    confirmAnswer: confirmed,
    sign(content: Signed["content"]): Signed {
      const hash = sha256Hex(JSON.stringify(content));
      const signature = {
        type: "ed25519" as const,
        data: `0x${ed25519Sign(null, Buffer.from(hash, "utf8"), PAYER_KEYS.privateKey).toString("hex")}`,
      };
      const write = { hash, content, signature };
      signed.push(write);
      return write;
    },
    execute(write: Signed) {
      chain.set(write.hash, write.content);
    },
    accountNonce: () => chain.size,
    status: (hash: string) => (chain.has(hash) ? { state: "included", blockNumber: BLOCK } : { state: "unknown" }),
    record: (hash: string) =>
      chain.has(hash) ? { hash, status: "confirmed", blockNumber: BLOCK, signature: signed.find((tx) => tx.hash === hash)?.signature, content: chain.get(hash) } : null,
    block: () => ({
      number: BLOCK,
      hash: "block-42",
      status: "confirmed",
      content: { timestamp: 1_780_000_000, ordered_transactions: [...chain.keys()] },
      validation_data: { signatures: ["validator-test-signature"] },
    }),
    program(address: string) {
      const found = [...chain].find(([, content]) => content.to === address);
      if (found === undefined) throw Object.assign(new Error("not found"), { response: { status: 404 } });
      const [hash, content] = found;
      const { programName, data, metadata } = (content.data as [string, Record<string, unknown>])[1];
      return {
        success: true, storageAddress: address, owner: WALLET, programName, data, metadata,
        createdByTx: hash, lastModifiedByTx: hash, interactionTxs: [hash],
      };
    },
  };
  return node;
}

/** The process that opens a Demos client next, and the wallet's write journal behind its runtime. */
const current = vi.hoisted(() => ({
  process: undefined as unknown as { node: ReturnType<typeof fakeNode>; halt(at: string): Promise<void> },
  journal: undefined as unknown,
}));

vi.mock("@kynesyslabs/dacs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@kynesyslabs/dacs")>()),
  createFsDemosWriteJournal: async () => current.journal,
}));

vi.mock("@kynesyslabs/demosdk/websdk", () => ({
  Demos: class MockDemos {
    readonly process = current.process;
    readonly _doPost = vi.fn();
    readonly connect = async () => true;
    readonly connectWallet = async () => WALLET;
    readonly getAddress = () => WALLET;
    readonly getNetworkInfo = async () => ({
      forks: {
        osDenomination: { activationHeight: 0, activated: true, currentHeight: 198175 },
        signatureDomain: { activationHeight: null, activated: false, currentHeight: 198175 },
      },
      chainId: 1,
    });
    readonly getAddressInfo = async () => ({ balance: 1_000_000_000_000n, nonce: this.process.node.accountNonce() });
    readonly getAddressNonce = async () => this.process.node.accountNonce();
    readonly getTxByHash = async (hash: string) => this.process.node.record(hash);
    readonly getBlockByNumber = async () => this.process.node.block();
    readonly waitForNonce = async () => undefined;
    readonly nodeCall = async (message: string, data?: { hash: string }) => {
      if (message === "getNetworkInfo") return this.getNetworkInfo();
      if (message === "getAddressNonce") return this.process.node.accountNonce();
      if (message === "getNetworkParameters") return { networkFee: 1, rpcFee: 1 };
      if (message !== "getTransactionStatus") return BLOCK;
      if (this.process.node.broadcasts > 0) await this.process.halt("after the broadcast");
      return this.process.node.status(data!.hash);
    };
    readonly transfer = async (to: string, amount: bigint) => {
      const { node, halt } = this.process;
      await halt("before signing");
      const edit = { type: "balance", isRollback: false, txhash: "" };
      const write = node.sign({
        type: "native",
        from: WALLET,
        from_ed25519_address: WALLET,
        to,
        amount: amount.toString(),
        nonce: node.accountNonce() + 1,
        transaction_fee: SIGNED_FEE,
        data: ["native", { nativeOperation: "send", args: [to, amount.toString()] }],
        gcr_edits: [
          { ...edit, operation: "remove", account: WALLET, amount: amount.toString() },
          { ...edit, operation: "add", account: to, amount: amount.toString() },
          { ...edit, operation: "remove", account: WALLET, amount: FEE_OS },
          { type: "nonce", operation: "add", isRollback: false, account: WALLET, txhash: "", amount: 1 },
        ],
      });
      await halt("after signing and before the save");
      return write;
    };
    readonly storagePrograms = {
      read: async (address: string) => this.process.node.program(address),
      sign: async (payload: { storageAddress: string }, options: { nonce: number }) => this.process.node.sign({
        type: "storageProgram", from: WALLET, to: payload.storageAddress, nonce: options.nonce,
        transaction_fee: SIGNED_FEE,
        data: ["storageProgram", payload],
      }),
    };
    readonly broadcast = async (validity: { response: { data: { transaction: Signed } } }) => {
      const { node } = this.process;
      node.broadcasts += 1;
      if (node.executes) node.execute(validity.response.data.transaction);
      return nodeBroadcastAnswer(validity.response.data.transaction.hash);
    };
    readonly tx = {
      confirm: async (signed: Signed) => {
        this.process.node.confirms += 1;
        await this.process.halt("during confirm");
        return this.process.node.confirmAnswer(signed);
      },
      broadcast: this.broadcast,
    };
  },
}));

const roots: string[] = [];
let processCount = 0;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const success: FixedPricePayDemTrackOperation = async ({ fence }) => {
  await fence.assertCurrent();
  return { status: "final", outcome: "success", reference: fence.track };
};

/** What outlives a process: the chain, the buyer's database, the journal and the wallet's spending state. */
function openWorld() {
  const root = mkdtempSync(join(tmpdir(), "dacs-node-saved-first-"));
  roots.push(root);
  const node = fakeNode();
  const clock = { now: STARTED_AT };
  const now = () => clock.now;
  // The rail reads the transaction record over plain HTTP.
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const { params } = JSON.parse(String(init.body)) as { params: [{ data: { hash: string } }] };
    return new Response(JSON.stringify({ result: 200, response: node.record(params[0].data.hash) }));
  });
  return {
    root, node, clock, now, notices: [] as string[],
    database: createMemoryEffectDatabase({ authority: BUYER, now }),
    coordinatorStore: createInMemoryFixedPricePayDemCoordinatorStore({ now }),
    journal: createInMemoryDemosWriteJournal(),
    spending: createInMemoryWalletSpendStateStore(),
  };
}
type World = ReturnType<typeof openWorld>;

/**
 * One buyer process. With `stop`, the call at that step does not return until `resume`; without it `kill`
 * ends the process.
 */
async function startBuyer(world: World, stop?: Stop) {
  const { node, database, now } = world;
  processCount += 1;
  let reached!: () => void;
  const stopped = new Promise<void>((resolve) => { reached = resolve; });
  let resume!: () => void;
  const resumed = new Promise<void>((resolve) => { resume = resolve; });
  const journalRows: string[] = [];
  const halt = async (at: string) => {
    if (at !== stop) return;
    reached();
    await resumed;
  };
  const refusedBegins: string[] = [];
  const leases: DemosWriteJournalLease[] = [];
  const journal: DemosWriteJournal = {
    async acquire(key) {
      const lease = await world.journal.acquire(key);
      leases.push(lease);
      const put = lease.put.bind(lease);
      lease.put = async (record) => {
        if (record.stage === "prepared") await halt(INSIDE_THE_SAVE);
        if (record.stage === "broadcast-intent") await halt("after confirm and before the broadcast mark");
        await put(record);
        journalRows.push(record.stage);
        if (record.stage === "prepared") await halt("after the save and before confirm");
        if (record.stage === "broadcast-intent") await halt("after the broadcast mark");
      };
      return lease;
    },
  };
  Object.assign(current, { process: { node, halt }, journal });

  const runtime = await createDacsDemosActorRuntimeV1({
    config: {
      mode: "live-demos",
      profile: DACS_NODE_LIVE_PROFILE,
      role: "buyer",
      dataDirectory: world.root,
      // Writes of one address queue inside a process, so each process has its own address.
      demos: { rpcUrl: `https://node-${processCount}.test` },
      rail: { registryIndexRef: "dacs4:registry:v0.1", requestedNetwork: "demos", enabledProfiles: ["pay-dem"] },
      limits: {
        maxServiceAmount: { asset: "DEM", amount: "1" }, maxSetupSpendDem: "10",
        maxDemosNetworkFeeDem: "2", maxEvmNetworkFeeEth: "0",
      },
    },
    role: "buyer",
    authority: demosAgentClaimRef(PAYER_PUBLIC_KEY),
    demosIdentity: {
      source: "file", warningCodes: [], destroyed: false, text: () => "test wallet words",
      bytes: () => new Uint8Array(), redact: (value) => value, destroy: () => undefined,
      toJSON: () => { throw new Error("not used"); },
    },
    createAdapter: async (input) => {
      const adapter = new DemosAdapter(input);
      vi.spyOn(adapter, "getChainIdentity").mockResolvedValue("test-chain");
      vi.spyOn(adapter, "getChainIdentityDetails").mockResolvedValue({
        chainId: null, genesisHash: "test-chain", genesisDataHash: null, source: "genesis-read",
      });
      vi.spyOn(adapter, "getPublicKey").mockImplementation(async () => Uint8Array.from(PAYER_PUBLIC_KEY));
      vi.spyOn(adapter, "resolveAnchorByName").mockResolvedValue({ status: "absent" });
      const reconcile = adapter.reconcileWalletJournal.bind(adapter);
      vi.spyOn(adapter, "reconcileWalletJournal").mockImplementation((lease) => reconcile(lease, 50, { pollMs: 1 }));
      return adapter as DacsDemosAdapterV1;
    },
  });
  const observe = (txHash: string) => observePayDemTransferCore(txHash, {
    getNetworkInfo: async () => ({ forks: { signatureDomain: { activated: false } } }),
    getTransactionStatus: async (hash) => node.status(hash),
    getTxByHash: async (hash) => node.record(hash),
    getBlockByNumber: async () => node.block(),
  });
  const wallet = createWalletSpendAuthorityV1({
    policyVersion: "1",
    policyId: "saved-first",
    wallet: WALLET,
    chainId: "demos",
    maximumConcurrentEffects: 2,
    maximumRetainedReservations: 10,
    assets: [{
      asset: "DEM",
      maximumPerOrderDebit: MAX_TOTAL_OS,
      maximumNetworkFeeDebit: MAX_TOTAL_OS,
      minimumReserve: "0",
      rollingWindowMs: 86_400_000,
      maximumRollingEffects: 10,
      // One payment at its maximum and one at its real debit fit; two at their maximum do not.
      maximumRollingDebit: "3500000000",
      maximumCumulativeDebit: "3500000000",
      maximumCounterpartyDebit: "3500000000",
    }],
  }, {
    store: world.spending,
    readBalance: async () => "100000000000",
    authenticateRecovery: createDacsPayDemWalletSpendRecoveryAuthenticatorV1({ database, observeDemosTransfer: observe }),
    now,
    owner: `wallet-${processCount}`,
    leaseDurationMs: 1_000,
  });
  const coordinator = createFixedPricePayDemBuyerCoordinator({
    store: world.coordinatorStore,
    workerId: `coordinator-${processCount}`,
    operations: {
      agreement: success,
      payment: createDacsPayDemBuyerPaymentTrackV1({
        walletSpendAuthority: {
          ...wallet,
          async reserve(reservation, options) {
            const claim = await wallet.reserve(reservation, options);
            if (claim.status !== "reserved") return claim;
            return { ...claim, permit: { ...claim.permit, async beginEffect() {
              await halt(BEFORE_THE_BEGIN);
              await claim.permit.beginEffect().catch((error: Error) => {
                refusedBegins.push(error.message);
                throw error;
              });
            } } };
          },
        },
        database,
        workerId: `payment-${processCount}`,
        rail: runtime.payDem!.rail,
        resolveAuthority: ({ operation }) => paymentAuthority(operation.order.jobId),
        reconcile: createDacsFixedPricePayDemBuyerReconciliationV1(observe),
        publishNotice: ({ notice }) => { world.notices.push(notice.settlement.txHash); },
        retryDelayMs: 1,
      }),
    },
  });
  return {
    stopped,
    resume,
    journalRows,
    refusedBegins,
    wallet,
    async pay(jobId: string) {
      putDacsLiveOrderInputV1({ database, order: order(jobId), application: {} });
      retainAgreement(database, jobId, deadlineOf(jobId));
      await coordinator.startOrder(order(jobId));
      await coordinator.runPending({ limit: 10 });
      return (await coordinator.getOrderStatus(jobId))?.tracks.payment;
    },
    async pass() {
      world.clock.now += RESTART_MS;
      await coordinator.runPending({ limit: 10 });
    },
    paymentTrack: async (jobId: string) => (await coordinator.getOrderStatus(jobId))?.tracks.payment,
    writeRecord: (name: string) => runtime.adapter.anchorWriteOnce(name, { value: 1 }, { timeoutMs: 1_000, pollMs: 1 }),
    async kill() {
      for (const lease of leases) await lease.release();
      world.clock.now += RESTART_MS;
    },
  };
}
type Buyer = Awaited<ReturnType<typeof startBuyer>>;

const counts = ({ node }: World) => ({ signed: node.signed.length, confirms: node.confirms, broadcasts: node.broadcasts });
const dem = async (buyer: Buyer) => (await buyer.wallet.inspect()).assets[0];

/** Asks the wallet to hold the maximum of one more payment. */
const reserveAnother = (buyer: Buyer) => buyer.wallet.reserve({
  reservationVersion: "1", reservationId: "another-hold", jobId: "another-hold", phaseIndex: 0, phase: "pay-dem",
  agreementHash: "6".repeat(64), settlementBindingHash: "9".repeat(64), railId: RAIL.railId,
  railDefinitionHash: RAIL.railDefinitionHash, wallet: WALLET, chainId: "demos", payee: PAYEE,
  finality: { model: "bft-final" },
  debits: [{ asset: "DEM", purpose: "service", expectedAmount: MAX_TOTAL_OS, maximumAmount: MAX_TOTAL_OS }],
});

/** Pays the first job in a process that ends at `stop`. */
async function payAndStop(world: World, stop: Stop) {
  const first = await startBuyer(world, stop);
  void first.pay(JOB_ID).catch(() => undefined);
  await first.stopped;
  await first.kill();
}

/** The payment waits for its transaction, counts at its maximum, and nothing else of the wallet is signed. */
async function expectPaymentHeld(world: World) {
  const before = counts(world);
  const buyer = await startBuyer(world);
  await buyer.pass();
  expect(await buyer.paymentTrack(JOB_ID)).toMatchObject({
    state: "indeterminate", reasonCode: "pay-dem-prepared-transfer-pending",
  });
  expect(await buyer.wallet.inspect()).toMatchObject({ activeEffects: 1 });
  expect(await dem(buyer)).toMatchObject({ reservedWorstCaseDebit: MAX_TOTAL_OS, cumulativeSettledDebit: "0" });
  expect(await reserveAnother(buyer)).toEqual({ status: "denied", reason: "rolling-limit" });
  await expect(buyer.writeRecord("record-one")).rejects.toMatchObject({
    code: "demos-write-unresolved", message: expect.stringContaining(world.node.signed[0]!.hash),
  });
  await buyer.pay(OTHER_JOB_ID);
  expect(counts(world)).toEqual(before);
  await buyer.kill();
}

/** Once found as executed the payment settles one time at its real debit, and the wallet can be used again. */
async function expectSettledOnce(world: World) {
  world.node.executes = true;
  world.node.execute(world.node.signed[0]!);
  const buyer = await startBuyer(world);
  await buyer.pass();
  await buyer.pass();
  expect(await buyer.paymentTrack(JOB_ID)).toMatchObject({ state: "final", outcome: "success" });
  expect(world.notices).toEqual([world.node.signed[0]!.hash]);
  expect(await buyer.wallet.inspect()).toMatchObject({ activeEffects: 0 });
  expect(await dem(buyer)).toMatchObject({ reservedWorstCaseDebit: "0", cumulativeSettledDebit: PAID_OS });
  await buyer.writeRecord("record-one");
  expect(world.node.signed).toHaveLength(2);
}

describe("a DEM payment whose process stops", () => {
  it.each(STOPS.filter(({ saved }) => !saved))(
    "$stop: nothing was handed out; the wallet is held until the deadline and then pays another purchase",
    async ({ stop, signed }) => {
      const world = openWorld();
      await payAndStop(world, stop);
      expect(counts(world)).toEqual({ signed, confirms: 0, broadcasts: 0 });

      world.node.executes = true;
      const buyer = await startBuyer(world);
      await buyer.pass();
      // Without a saved hash nothing shows what was signed, so it is not signed again.
      expect(await buyer.paymentTrack(JOB_ID)).toMatchObject({
        state: "indeterminate", reasonCode: "pay-dem-prepared-transfer-checkpoint-missing",
      });
      expect(await buyer.wallet.inspect()).toMatchObject({ activeEffects: 1 });

      world.clock.now = deadlineOf(JOB_ID);
      await buyer.pass();
      expect(await buyer.paymentTrack(JOB_ID)).toMatchObject({
        state: "operator-action", reasonCode: "pay-dem-deadline-passed-unpaid",
      });
      expect(await buyer.wallet.inspect()).toMatchObject({ activeEffects: 0 });
      expect(await buyer.pay(OTHER_JOB_ID)).toMatchObject({ state: "final", outcome: "success" });
      expect(counts(world)).toEqual({ signed: signed + 1, confirms: 1, broadcasts: 1 });
    },
  );

  it.each(STOPS.filter(({ saved }) => saved))(
    "$stop: held and counted until found as executed, never signed again",
    async ({ stop, signed, confirms, broadcasts }) => {
      const world = openWorld();
      await payAndStop(world, stop);
      expect(counts(world)).toEqual({ signed, confirms, broadcasts });
      await expectPaymentHeld(world);
      await expectPaymentHeld(world);
      await expectSettledOnce(world);
    },
  );

  it("between the wallet hold and the wallet's journal row: the node got nothing, and the payment stays counted", async () => {
    const world = openWorld();
    await payAndStop(world, INSIDE_THE_SAVE);
    const buyer = await startBuyer(world);
    await buyer.pass();
    expect(await buyer.paymentTrack(JOB_ID)).toMatchObject({ state: "indeterminate" });
    expect(await dem(buyer)).toMatchObject({ reservedWorstCaseDebit: MAX_TOTAL_OS });
    expect(counts(world)).toEqual({ signed: 1, confirms: 0, broadcasts: 0 });
  });
});

it("a DEM process that wakes up after its order ended unpaid cannot begin: the node gets nothing and nothing is stored", async () => {
  const world = openWorld();
  const late = await startBuyer(world, BEFORE_THE_BEGIN);
  const payment = late.pay(JOB_ID).catch(() => undefined);
  await late.stopped;

  world.clock.now = deadlineOf(JOB_ID);
  const next = await startBuyer(world);
  await next.pass();
  const unpaid = { state: "operator-action", reasonCode: "pay-dem-deadline-passed-unpaid" };
  expect(await next.paymentTrack(JOB_ID)).toMatchObject(unpaid);
  const ended = await next.wallet.inspect();
  expect(ended).toMatchObject({ activeEffects: 0, retainedReservations: 1 });

  late.resume();
  await payment;
  expect(late.refusedBegins).toEqual(["wallet spend reservation cannot begin an effect"]);
  expect(counts(world)).toEqual({ signed: 1, confirms: 0, broadcasts: 0 });
  expect(late.journalRows).toEqual([]);
  expect(await next.wallet.inspect()).toEqual(ended);
  expect(await next.paymentTrack(JOB_ID)).toMatchObject(unpaid);
});

describe("a DEM payment that the node does not confirm", () => {
  it.each([
    { answer: "says no", confirm: async () => ({ response: { data: { valid: false, message: "balance" } } }) },
    { answer: "throws", confirm: async () => { throw new Error("connection reset"); } },
    { answer: "times out", confirm: async () => { throw new Error("timeout of 120000ms exceeded"); } },
  ])("confirm $answer: not broadcast, held with a clear message, also after a restart", async ({ confirm }) => {
    const world = openWorld();
    world.node.confirmAnswer = confirm;
    const first = await startBuyer(world);
    expect(await first.pay(JOB_ID)).toMatchObject({
      state: "indeterminate", reasonCode: "pay-dem-transfer-not-confirmed",
    });
    await first.kill();
    expect(counts(world)).toEqual({ signed: 1, confirms: 1, broadcasts: 0 });
    await expectPaymentHeld(world);

    world.node.confirmAnswer = confirmed;
    await expectSettledOnce(world);
  });
});

it("a DEM payment is not signed while a record write of its wallet is unresolved", async () => {
  const world = openWorld();
  world.node.confirmAnswer = async () => { throw new Error("connection reset"); };
  const first = await startBuyer(world);
  await expect(first.writeRecord("record-one")).rejects.toThrow(/may have been sent/);
  await first.kill();

  world.node.confirmAnswer = confirmed;
  const second = await startBuyer(world);
  expect(await second.pay(JOB_ID)).not.toMatchObject({ state: "final" });
  expect(await second.wallet.inspect()).toMatchObject({ activeEffects: 1 });
  expect(counts(world)).toEqual({ signed: 1, confirms: 1, broadcasts: 0 });
});

it("a DEM payment refused by the wallet's limits is not signed and leaves no journal row", async () => {
  const world = openWorld();
  world.node.executes = true;
  const buyer = await startBuyer(world);
  expect(await reserveAnother(buyer)).toMatchObject({ status: "reserved" });

  expect(await buyer.pay(JOB_ID)).toMatchObject({ state: "operator-action", reasonCode: "wallet-spend-rolling-limit" });
  expect(counts(world)).toEqual({ signed: 0, confirms: 0, broadcasts: 0 });
  await buyer.writeRecord("record-one");
  expect(counts(world)).toEqual({ signed: 1, confirms: 1, broadcasts: 1 });
});
