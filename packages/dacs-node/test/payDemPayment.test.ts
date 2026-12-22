import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createInMemoryWalletSpendStateStore,
  createWalletSpendAuthorityV1,
  settlementKey,
  observePayDemTransferCore,
  type DemosTransferObservation,
  type PayDemRail,
  type PayDemRailResult,
  type PayDemReconciledSettlement,
  type WalletSpendAuthorityV1,
  type WalletSpendReservationV1,
} from "@kynesyslabs/dacs";
import { canonicalize, sha256Hex } from "@kynesyslabs/dacs/canonical";
import { demosAgentClaimRef } from "@kynesyslabs/dacs/identity";
import type {
  DemosWriteJournal,
  DemosWriteJournalLease,
  DemosWriteJournalRecord,
} from "@kynesyslabs/dacs/substrate";
import {
  createFixedPricePayDemBuyerCoordinator,
  FIXED_PRICE_PAY_DEM_COMMERCE_PROFILE,
  FIXED_PRICE_PAY_DEM_REGISTRY_INDEX_REF,
  FIXED_PRICE_PAY_DEM_STANDARD_REVISION,
  type FixedPricePayDemOrderInput,
  type FixedPricePayDemProtocolBinding,
  type FixedPricePayDemTrackOperation,
} from "@kynesyslabs/dacs/commerce";

import { DACS_NODE_LIVE_PROFILE } from "../src/config.js";
import {
  createDacsDemosActorRuntimeV1,
  type DacsDemosAdapterV1,
} from "../src/demosRuntime.js";
import { loadDacsSecretV1 } from "../src/secrets.js";
import {
  createDacsFixedPricePayDemBuyerReconciliationV1,
} from "../src/fixedPricePayDemBuyerPayment.js";
import {
  createDacsPayDemBuyerPaymentTrackV1,
  createDacsPayDemWalletSpendRecoveryAuthenticatorV1,
  type DacsPayDemBuyerPaymentAuthorityV1,
  type DacsPayDemBuyerPaymentInputV1,
  type DacsPayDemBuyerChainReconciliationV1,
  type DacsPayDemBuyerPaymentTrackOptionsV1,
} from "../src/payDemPayment.js";
import { DacsLiveEffectInputControlError } from "../src/liveEffects.js";
import { putDacsLiveOrderInputV1 } from "../src/orderInput.js";
import { markDacsSdkPreparedPayDemRailV1 } from
  "../src/payDemRailCapabilities.js";
import {
  openDacsNodeSqliteDatabase,
  type DacsNodeSqliteDatabase,
} from "../src/sqlite.js";
import {
  createAccountingTestWalletSpendAuthorityV1,
  createPermissiveTestWalletSpendAuthorityV1,
} from "./helpers/walletSpend.js";

const JOB_ID = "01J8ME0SXKQ4T9V2RC5HJ6WX7D";
const BUYER = "did:example:pay-dem-buyer";
const SELLER = "did:example:pay-dem-seller";
const PAYER = "1".repeat(64);
// The Demos adapter, and so every generated wallet policy, names the wallet `0x`-prefixed.
const PAYER_WALLET = `0x${PAYER}`;
const PAYEE = "2".repeat(64);
const TX_HASH = "3".repeat(64);
const PAYER_PUBLIC_KEY = Uint8Array.from({ length: 32 }, () => 0x11);
const PAYER_AUTHORITY = demosAgentClaimRef(PAYER_PUBLIC_KEY);

const PROTOCOL: FixedPricePayDemProtocolBinding = {
  commerceProfile: FIXED_PRICE_PAY_DEM_COMMERCE_PROFILE,
  standardRevision: FIXED_PRICE_PAY_DEM_STANDARD_REVISION,
  phase: "pay-dem",
  orchestratorTopology: "seller-as-phase-orchestrator-v1",
  orchestrator: SELLER,
  rail: {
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
  },
};

const ORDER: FixedPricePayDemOrderInput = {
  jobId: JOB_ID,
  buyer: BUYER,
  seller: SELLER,
  protocol: PROTOCOL,
  sdkJobs: {
    role: "buyer",
    agreement: `buyer:agreement:${JOB_ID}`,
    payment: `buyer:payment:${JOB_ID}`,
    paymentEvidence: `buyer:payment-evidence:${JOB_ID}`,
    buyerReceived: `buyer:received:${JOB_ID}`,
    audit: `buyer:audit:${JOB_ID}`,
  },
};

const AUTHORITY: DacsPayDemBuyerPaymentAuthorityV1 = {
  authorityVersion: "1",
  jobId: JOB_ID,
  phaseIndex: 2,
  railId: PROTOCOL.rail.railId,
  railVersion: PROTOCOL.rail.railVersion,
  railDescriptorHash: PROTOCOL.rail.railDefinitionHash,
  network: "demos",
  payer: PAYER,
  payee: PAYEE,
  amountOs: "1000000000",
  maxTotalDebitOs: "2000000000",
  agreementHash: "6".repeat(64),
  termsHash: "7".repeat(64),
  payoutBindingHash: "8".repeat(64),
};

const success: FixedPricePayDemTrackOperation = async ({ fence }) => {
  await fence.assertCurrent();
  return { status: "final", outcome: "success", reference: fence.track };
};

function recoveryPayment(): Readonly<DacsPayDemBuyerPaymentInputV1> {
  return Object.freeze({
    ...AUTHORITY,
    paymentInputVersion: "1" as const,
    orderBindingHash: "9".repeat(64),
    orderLocalBindingHash: "a".repeat(64),
    settlementKey: settlementKey(
      AUTHORITY.railId,
      AUTHORITY.jobId,
      AUTHORITY.phaseIndex,
    ),
  });
}

function recoveryReservation(
  payment = recoveryPayment(),
  wallet = `0x${payment.payer}`,
): WalletSpendReservationV1 {
  return {
    reservationVersion: "1",
    reservationId: `pay-dem:${payment.settlementKey}`,
    jobId: payment.jobId,
    phaseIndex: payment.phaseIndex,
    phase: "pay-dem",
    agreementHash: payment.agreementHash,
    settlementBindingHash: payment.orderLocalBindingHash,
    railId: payment.railId,
    railDefinitionHash: payment.railDescriptorHash,
    wallet,
    chainId: payment.network,
    payee: payment.payee,
    finality: { model: "bft-final" },
    debits: [
      {
        asset: "DEM",
        purpose: "service",
        expectedAmount: payment.amountOs,
        maximumAmount: payment.amountOs,
      },
      {
        asset: "DEM",
        purpose: "network-fee",
        expectedAmount: "0",
        maximumAmount: (
          BigInt(payment.maxTotalDebitOs) - BigInt(payment.amountOs)
        ).toString(),
      },
    ],
  };
}

function recoveryEffectId(payment = recoveryPayment()): string {
  return sha256Hex(canonicalize({
    localBindingHash: payment.orderLocalBindingHash,
    role: "buyer",
    track: "payment",
    roleLocalJob: `dacs-live:buyer:payment:${payment.jobId}`,
  }));
}

function recoveryEvidenceDatabase(
  payment: Readonly<DacsPayDemBuyerPaymentInputV1>,
  withPreparedCheckpoint: boolean,
  nonce = 7,
): DacsNodeSqliteDatabase {
  const effectId = recoveryEffectId(payment);
  const checkpoint = {
    value: {
      txHash: TX_HASH,
      nonce,
      payer: payment.payer,
      payee: payment.payee,
      amountOs: payment.amountOs,
      denomination: "os",
      network: payment.network,
      maxTotalDebitOs: payment.maxTotalDebitOs,
      confirmedTotalDebitOs: payment.maxTotalDebitOs,
      recovery: {
        railId: payment.railId,
        jobId: payment.jobId,
        phaseIndex: payment.phaseIndex,
        settlementKey: payment.settlementKey,
        network: payment.network,
        payer: payment.payer,
        payee: payment.payee,
        amountOs: payment.amountOs,
      },
    },
  };
  return {
    loadEffectInput: vi.fn((kind: string, candidateEffectId: string) =>
      kind === "payment" && candidateEffectId === effectId ? payment : undefined),
    loadEffectCheckpoint: vi.fn((
      kind: string,
      candidateEffectId: string,
      name: string,
    ) => kind === "payment" && candidateEffectId === effectId &&
        name === "pay-dem-prepared-transfer" && withPreparedCheckpoint
      ? checkpoint : undefined),
  } as unknown as DacsNodeSqliteDatabase;
}

function recoveryWalletAuthority(
  authenticateRecovery: ReturnType<
    typeof createDacsPayDemWalletSpendRecoveryAuthenticatorV1
  >,
  now: { value: number },
  wallet = PAYER_WALLET,
) {
  const ceiling = "999999999999999999999999";
  return createWalletSpendAuthorityV1({
    policyVersion: "1",
    policyId: "pay-dem-recovery-test",
    wallet,
    chainId: "demos",
    maximumConcurrentEffects: 1,
    maximumRetainedReservations: 10,
    assets: [{
      asset: "DEM",
      maximumPerOrderDebit: ceiling,
      maximumNetworkFeeDebit: ceiling,
      minimumReserve: "0",
      rollingWindowMs: 86_400_000,
      maximumRollingEffects: 10,
      maximumRollingDebit: ceiling,
      maximumCumulativeDebit: ceiling,
      maximumCounterpartyDebit: ceiling,
    }],
  }, {
    store: createInMemoryWalletSpendStateStore(),
    readBalance: async () => ceiling,
    authenticateRecovery,
    now: () => now.value,
    owner: "pay-dem-wallet-recovery-test",
    leaseDurationMs: 100,
  });
}

function observeWalletEffectBegin(
  authority: Readonly<WalletSpendAuthorityV1>,
  events: string[],
): WalletSpendAuthorityV1 {
  return Object.freeze({
    policy: authority.policy,
    policyHash: authority.policyHash,
    async reserve(...args: Parameters<WalletSpendAuthorityV1["reserve"]>) {
      const claim = await authority.reserve(...args);
      if (claim.status !== "reserved") return claim;
      events.push("wallet-reserved");
      return Object.freeze({
        status: "reserved" as const,
        permit: Object.freeze({
          ...claim.permit,
          async beginEffect(): Promise<void> {
            events.push("wallet-effect-begun");
            await claim.permit.beginEffect();
          },
        }),
      });
    },
    reconcile: (...args: Parameters<WalletSpendAuthorityV1["reconcile"]>) =>
      authority.reconcile(...args),
    inspect: () => authority.inspect(),
  });
}

function payDemRuntimeConfig(directory: string) {
  return {
    mode: "live-demos" as const,
    profile: DACS_NODE_LIVE_PROFILE,
    role: "buyer" as const,
    dataDirectory: directory,
    demos: { rpcUrl: "http://127.0.0.1:5350" },
    rail: {
      registryIndexRef: "dacs4:registry:v0.1",
      requestedNetwork: "demos",
      enabledProfiles: ["pay-dem"] as const,
    },
    limits: {
      maxServiceAmount: { asset: "DEM", amount: "1" },
      maxSetupSpendDem: "10",
      maxDemosNetworkFeeDem: "2",
      maxEvmNetworkFeeEth: "0",
    },
  };
}

function generatedDemosAdapter(
  wallet: string,
  overrides: Partial<DacsDemosAdapterV1> = {},
): DacsDemosAdapterV1 {
  return {
    raw: {
      getNetworkInfo: vi.fn(async () => ({ chain: "test" })),
      getAddressNonce: vi.fn(async () => 7),
      getAddressInfo: vi.fn(async () => ({ balance: "10" })),
    },
    connect: vi.fn(async () => undefined),
    getChainIdentity: vi.fn(async () => "pay-dem-composition-chain"),
    getAddress: vi.fn(() => wallet),
    getPublicKey: vi.fn(async () => Uint8Array.from(PAYER_PUBLIC_KEY)),
    sign: vi.fn(async () => new Uint8Array(64).fill(7)),
    resolveIdentity: vi.fn(async (ref) => ({
      ref,
      boundTo: ref,
      raw: { identity: "authenticated-test-fixture" },
    })),
    readAnchor: vi.fn(async () => null),
    resolveAnchorByName: vi.fn(async () => ({ status: "absent" as const })),
    scanOwnAnchorsByNamePrefix: vi.fn(async () => ({
      status: "ok" as const,
      anchors: [],
    })),
    anchorWriteOnce: vi.fn(async () => ({ address: "stor:test" })),
    verifyDemosAnchorReceipt: vi.fn(async () => true),
    resolveDemosAnchorReceipt: vi.fn(async () => null),
    reconcileWalletJournal: vi.fn(async () => undefined),
    reconcileNativeTransferJournal: vi.fn(async () => undefined),
    ...overrides,
  };
}

function instrumentJournal(
  journal: DemosWriteJournal,
  events: string[],
): void {
  const acquire = journal.acquire.bind(journal);
  Object.defineProperty(journal, "acquire", {
    configurable: true,
    value: async (...args: Parameters<DemosWriteJournal["acquire"]>) => {
      const lease = await acquire(...args);
      return {
        key: lease.key,
        generation: lease.generation,
        get snapshot() {
          return lease.snapshot;
        },
        async put(record: DemosWriteJournalRecord) {
          if (record.stage === "prepared") events.push("demos-prepared");
          if (record.stage === "broadcast-intent") events.push("broadcast-intent");
          if (record.stage === "canonical-confirmed") events.push("canonical-confirmed");
          await lease.put(record);
        },
        async assertCurrent() {
          events.push("demos-authority-guard");
          await lease.assertCurrent();
        },
        release: () => lease.release(),
      } satisfies DemosWriteJournalLease;
    },
  });
}

describe("native DEM buyer payment track", () => {
  const roots: string[] = [];
  const databases: DacsNodeSqliteDatabase[] = [];

  function root(): string {
    const value = mkdtempSync(join(tmpdir(), "dacs-node-pay-dem-"));
    roots.push(value);
    return value;
  }

  async function open(path: string): Promise<DacsNodeSqliteDatabase> {
    const database = await openDacsNodeSqliteDatabase({
      databasePath: path,
      mode: "live-demos",
      profile: DACS_NODE_LIVE_PROFILE,
      role: "buyer",
      authority: BUYER,
    });
    databases.push(database);
    return database;
  }

  async function composedGeneratedRail(
    directory: string,
    innerRail: Readonly<PayDemRail>,
    events: string[],
  ): Promise<Readonly<{
    rail: Readonly<PayDemRail>;
    journal: DemosWriteJournal;
  }>> {
    const secretPath = join(directory, "demos.secret");
    writeFileSync(secretPath, "test-only-secret\n", { mode: 0o600 });
    const secret = await loadDacsSecretV1({
      name: "buyer-demos-identity",
      mode: "live-demos",
      filePath: secretPath,
    });
    let journal!: DemosWriteJournal;
    const adapter = generatedDemosAdapter(PAYER_WALLET, {
      async reconcileWalletJournal(lease) {
        const intent = lease.snapshot.records.find((record) =>
          record.kind === "native-transfer" && record.stage === "broadcast-intent");
        if (intent === undefined) return;
        await lease.put({
          ...intent,
          stage: "canonical-confirmed",
          blockNumber: 42,
          blockHash: "a".repeat(64),
          blockTimestamp: 1_780_000_000_000,
          finalityProof: "test-only-finality-proof",
          finalityProofHash: "b".repeat(64),
          updatedAt: Date.now(),
        });
      },
    });
    const runtime = await createDacsDemosActorRuntimeV1({
      config: payDemRuntimeConfig(directory),
      role: "buyer",
      authority: PAYER_AUTHORITY,
      demosIdentity: secret,
      createAdapter: async (input) => {
        if (input.writeJournal === undefined) throw new Error("expected a write journal");
        journal = input.writeJournal;
        instrumentJournal(journal, events);
        return adapter;
      },
      createPayDemRail: async () => innerRail,
    });
    if (runtime.payDem === undefined) throw new Error("expected native DEM rail");
    // T1 independently proves the default factory marks this exact frozen
    // wrapper. Marking here composes that capability with a deterministic
    // inner-rail fixture without replacing the real wrapper or journal.
    return Object.freeze({
      rail: markDacsSdkPreparedPayDemRailV1(runtime.payDem.rail),
      journal,
    });
  }

  function instrumentPaymentDatabase(
    database: DacsNodeSqliteDatabase,
    events: string[],
    staleAfterBroadcastIntent = false,
  ): void {
    const recordEffectCheckpoint = database.recordEffectCheckpoint.bind(database);
    Object.defineProperty(database, "recordEffectCheckpoint", {
      configurable: true,
      value: (...args: Parameters<DacsNodeSqliteDatabase["recordEffectCheckpoint"]>) => {
        const result = recordEffectCheckpoint(...args);
        if (args[0].name === "pay-dem-prepared-transfer") events.push("checkpoint");
        return result;
      },
    });
    const isCurrentEffect = database.isCurrentEffect.bind(database);
    Object.defineProperty(database, "isCurrentEffect", {
      configurable: true,
      value: (...args: Parameters<DacsNodeSqliteDatabase["isCurrentEffect"]>) => {
        if (staleAfterBroadcastIntent && events.includes("broadcast-intent")) {
          return false;
        }
        const result = isCurrentEffect(...args);
        if (events.at(-1) === "wallet-effect-begun") {
          events.push("outer-authority-guard");
        }
        return result;
      },
    });
  }

  afterEach(() => {
    for (const database of databases.splice(0)) database.close();
    for (const directory of roots.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ["", {}],
    [" and keeps a lagging nonce read's diagnostic out of the settlement", {
      message: "pay-dem: account nonce read for 7 was rejected; payment is final",
    }],
  ] as const)("commits the signed hash and rechecks its fence before broadcast%s", async (_case, diagnostic) => {
    const database = await open(join(root(), "buyer.sqlite"));
    putDacsLiveOrderInputV1({ database, order: ORDER, application: {} });
    const events: string[] = [];
    const rail = markDacsSdkPreparedPayDemRailV1<PayDemRail>({
      address: PAYER,
      async settle(input, effectFence) {
        expect(input.maxTotalDebitOs).toBe(AUTHORITY.maxTotalDebitOs);
        const prepared = {
          txHash: TX_HASH,
          nonce: 7,
          payer: PAYER,
          payee: PAYEE,
          amountOs: AUTHORITY.amountOs,
          denomination: "os",
          network: "demos",
          maxTotalDebitOs: AUTHORITY.maxTotalDebitOs,
          recovery: input.recovery!,
        } as const;
        await input.journalPreparedTransfer!(prepared);
        events.push("journal-committed");
        await input.assertCurrentBeforeBroadcast!();
        await effectFence!.assertCurrent();
        events.push("broadcast");
        return {
          ok: true,
          execution: "executed",
          txHash: TX_HASH,
          chainId: "demos",
          payer: PAYER,
          payee: PAYEE,
          finality: { model: "bft-final" },
          blockNumber: 42,
          txRefKind: "demos",
          networkFeeOs: "1000000000",
          ...diagnostic,
        };
      },
    });
    const walletSpendAuthority = observeWalletEffectBegin(
      createAccountingTestWalletSpendAuthorityV1({
        wallet: PAYER_WALLET,
        chainId: "demos",
        asset: "DEM",
        maximumConcurrentEffects: 1,
      }),
      events,
    );
    const payment = createDacsPayDemBuyerPaymentTrackV1({
      walletSpendAuthority,
      database,
      workerId: "buyer-dem-worker",
      rail,
      resolveAuthority: () => AUTHORITY,
      reconcile: () => ({ status: "indeterminate", reasonCode: "not-required" }),
      publishNotice: ({ notice }) => {
        expect(notice).toMatchObject({
          paymentNoticeVersion: "1",
          payment: { jobId: JOB_ID, amountOs: AUTHORITY.amountOs },
          settlement: { txHash: TX_HASH, blockNumber: 42 },
        });
        events.push("notice-queued");
      },
    });
    const coordinator = createFixedPricePayDemBuyerCoordinator({
      store: database.createPayDemCoordinatorStore("buyer"),
      workerId: "buyer-coordinator",
      operations: {
        agreement: success,
        payment,
        "payment-evidence": success,
        "buyer-received": success,
        audit: success,
      },
    });
    await coordinator.startOrder(ORDER);
    await coordinator.runPending({ limit: 2 });

    expect(events).toEqual([
      "journal-committed",
      "wallet-reserved",
      "wallet-effect-begun",
      "broadcast",
      "notice-queued",
    ]);
    expect((await coordinator.getOrderStatus(JOB_ID))?.tracks.payment)
      .toMatchObject({ state: "final", outcome: "success" });
    expect(await walletSpendAuthority.inspect()).toMatchObject({
      activeEffects: 0,
      retainedReservations: 1,
      assets: [{ cumulativeSettledDebit: AUTHORITY.maxTotalDebitOs }],
    });
  });

  describe("replaying a completed native payment", () => {
    const RAIL_RESULT = {
      ok: true,
      txHash: TX_HASH,
      chainId: "demos",
      payer: PAYER,
      payee: PAYEE,
      finality: { model: "bft-final" as const },
      blockNumber: 42,
      txRefKind: "demos" as const,
      networkFeeOs: "1000000000",
      execution: "executed" as const,
    };
    const SETTLEMENT = { ...RAIL_RESULT, amountOs: AUTHORITY.amountOs };

    async function completedPayment(
      reconcile: DacsPayDemBuyerPaymentTrackOptionsV1["reconcile"],
    ) {
      const database = await open(join(root(), "buyer.sqlite"));
      putDacsLiveOrderInputV1({ database, order: ORDER, application: {} });
      const settle = vi.fn(async (input: Parameters<PayDemRail["settle"]>[0]) => {
        await input.journalPreparedTransfer!({
          txHash: TX_HASH,
          nonce: 7,
          payer: PAYER,
          payee: PAYEE,
          amountOs: AUTHORITY.amountOs,
          network: "demos",
          maxTotalDebitOs: AUTHORITY.maxTotalDebitOs,
          recovery: input.recovery!,
        });
        await input.assertCurrentBeforeBroadcast!();
        return RAIL_RESULT as PayDemRailResult;
      });
      const publishNotice = vi.fn();
      const baseWallet = createAccountingTestWalletSpendAuthorityV1({
        wallet: PAYER_WALLET,
        chainId: "demos",
        asset: "DEM",
        maximumConcurrentEffects: 1,
      });
      const walletReconcile = vi.fn(baseWallet.reconcile);
      const payment = createDacsPayDemBuyerPaymentTrackV1({
        walletSpendAuthority: { ...baseWallet, reconcile: walletReconcile },
        database,
        workerId: "buyer-dem-replay",
        rail: markDacsSdkPreparedPayDemRailV1<PayDemRail>({ address: PAYER, settle }),
        resolveAuthority: () => AUTHORITY,
        reconcile,
        publishNotice,
        retryDelayMs: 1,
      });
      let operation: Parameters<typeof payment>[0] | undefined;
      const coordinator = createFixedPricePayDemBuyerCoordinator({
        store: database.createPayDemCoordinatorStore("buyer"),
        workerId: "buyer-coordinator-replay",
        operations: {
          agreement: success,
          payment: (input) => {
            operation = input;
            return payment(input);
          },
        },
      });
      await coordinator.startOrder(ORDER);
      await coordinator.runPending({ limit: 2 });
      expect((await coordinator.getOrderStatus(JOB_ID))?.tracks.payment)
        .toMatchObject({ state: "final", outcome: "success" });
      if (operation === undefined) throw new Error("payment was not run");
      return {
        replay: () => payment(operation!),
        settle,
        publishNotice,
        walletReconcile,
      };
    }

    it("reports completion when the node still shows the recorded transfer", async () => {
      const reconcile = vi.fn(() => ({
        status: "completed" as const,
        settlement: SETTLEMENT,
      }));
      const { replay, settle, publishNotice, walletReconcile } =
        await completedPayment(reconcile);
      const noticesBefore = publishNotice.mock.calls.length;

      await expect(replay()).resolves.toMatchObject({
        status: "final",
        outcome: "success",
        reference: `demos:${TX_HASH}:42`,
      });
      expect(reconcile).toHaveBeenCalledTimes(1);
      expect(reconcile).toHaveBeenCalledWith(expect.objectContaining({
        prepared: expect.objectContaining({ txHash: TX_HASH, nonce: 7 }),
      }));
      expect(settle).toHaveBeenCalledTimes(1);
      expect(publishNotice).toHaveBeenCalledTimes(noticesBefore);
      expect(walletReconcile).not.toHaveBeenCalled();
    });

    it("keeps a recorded payment unconfirmed, not failed, when the node finds no such transfer", async () => {
      const reconcile = vi.fn(() => ({
        status: "absent" as const,
        absenceProofHash: "7".repeat(64),
      }));
      const { replay, settle, walletReconcile } = await completedPayment(reconcile);

      await expect(replay()).resolves.toMatchObject({
        status: "indeterminate",
        reasonCode: "pay-dem-recorded-transfer-unconfirmed",
      });
      expect(settle).toHaveBeenCalledTimes(1);
      expect(walletReconcile).not.toHaveBeenCalled();
    });

    it("retries a payment that landed when one node read fails while its replay is checked", async () => {
      const database = await open(join(root(), "buyer.sqlite"));
      putDacsLiveOrderInputV1({ database, order: ORDER, application: {} });
      const settle = vi.fn(async (input: Parameters<PayDemRail["settle"]>[0]) => {
        await input.journalPreparedTransfer!({
          txHash: TX_HASH,
          nonce: 7,
          payer: PAYER,
          payee: PAYEE,
          amountOs: AUTHORITY.amountOs,
          network: "demos",
          confirmedTotalDebitOs: AUTHORITY.maxTotalDebitOs,
          maxTotalDebitOs: AUTHORITY.maxTotalDebitOs,
          recovery: input.recovery!,
        });
        await input.assertCurrentBeforeBroadcast!();
        return RAIL_RESULT as PayDemRailResult;
      });
      // The transfer landed, so the wallet's nonce is past the prepared nonce.
      let nodeReply: "unavailable" | "included" = "unavailable";
      const observe = vi.fn(async (): Promise<DemosTransferObservation> =>
        nodeReply === "included"
          ? {
              status: "included",
              execution: "executed",
              nonce: 7,
              txHash: TX_HASH,
              payer: PAYER,
              payee: PAYEE,
              amountOs: AUTHORITY.amountOs,
              blockNumber: 42,
              includedAt: 1_000,
            }
          : { status: "unavailable" });
      const readAccountNonce = vi.fn(async () => 8);
      const wallet = createAccountingTestWalletSpendAuthorityV1({
        wallet: PAYER_WALLET,
        chainId: "demos",
        asset: "DEM",
        maximumConcurrentEffects: 1,
      });
      const paymentFor = (workerId: string) => createDacsPayDemBuyerPaymentTrackV1({
        walletSpendAuthority: wallet,
        database,
        workerId,
        rail: markDacsSdkPreparedPayDemRailV1<PayDemRail>({ address: PAYER, settle }),
        resolveAuthority: () => AUTHORITY,
        reconcile: createDacsFixedPricePayDemBuyerReconciliationV1(observe, readAccountNonce),
        publishNotice: vi.fn(),
        retryDelayMs: 1,
      });

      // The first process records the payment and stops before the coordinator
      // records it.
      const store = database.createPayDemCoordinatorStore("buyer");
      const firstCoordinator = createFixedPricePayDemBuyerCoordinator({
        store: {
          ...store,
          record: async (input: Parameters<typeof store.record>[0]) => {
            if (input.track === "payment") throw new Error("process stopped");
            return store.record(input);
          },
        },
        workerId: "buyer-coordinator-first",
        operations: { agreement: success, payment: paymentFor("buyer-payment-first") },
        leaseDurationMs: 500,
      });
      await firstCoordinator.startOrder(ORDER);
      await expect(firstCoordinator.runPending({ limit: 2 })).rejects.toThrow("process stopped");
      expect(settle).toHaveBeenCalledTimes(1);

      // After a restart and once the first coordinator's lease has run out, the
      // recorded payment is replayed while the node does not answer.
      await new Promise((resolve) => setTimeout(resolve, 600));
      const secondCoordinator = createFixedPricePayDemBuyerCoordinator({
        store: database.createPayDemCoordinatorStore("buyer"),
        workerId: "buyer-coordinator-second",
        operations: { payment: paymentFor("buyer-payment-second") },
      });
      await secondCoordinator.runPending({ limit: 1 });
      expect(observe).toHaveBeenCalledTimes(1);
      expect(readAccountNonce).toHaveBeenCalledTimes(1);
      const held = (await secondCoordinator.getOrderStatus(JOB_ID))?.tracks.payment;
      expect(held).toMatchObject({
        state: "indeterminate",
        reasonCode: "pay-dem-recorded-transfer-unconfirmed",
      });

      // The next read succeeds: the order completes without a second payment.
      nodeReply = "included";
      await new Promise((resolve) => setTimeout(resolve, 20));
      await secondCoordinator.runPending({ limit: 1 });
      expect((await secondCoordinator.getOrderStatus(JOB_ID))?.tracks.payment)
        .toMatchObject({ state: "final", outcome: "success" });
      expect(settle).toHaveBeenCalledTimes(1);
    });

    it("does not report a recorded payment complete when the node shows another block", async () => {
      const { replay } = await completedPayment(() => ({
        status: "completed" as const,
        settlement: { ...SETTLEMENT, blockNumber: 99 },
      }));

      await expect(replay()).resolves.toEqual({
        status: "operator-action",
        reasonCode: "effect-replay-result-mismatch",
      });
    });

    it("does not report a recorded payment complete when the node read fails", async () => {
      const { replay } = await completedPayment(() => {
        throw new Error("node unreachable");
      });

      await expect(replay()).resolves.toMatchObject({
        status: "indeterminate",
        reasonCode: "effect-reauthentication-unavailable",
      });
    });
  });

  it.each([
    ["missing network fee", undefined, "executed"],
    ["missing execution", "1000000000", undefined],
    ["inclusion-only execution", "1000000000", "included"],
    ["confirmed alias execution", "1000000000", "confirmed"],
    ["boolean execution", "1000000000", true],
    ["null execution", "1000000000", null],
  ])("keeps funded wallet settlement indeterminate with %s", async (
    _label, networkFeeOs, execution,
  ) => {
    const database = await open(join(root(), "buyer.sqlite"));
    putDacsLiveOrderInputV1({ database, order: ORDER, application: {} });
    const publishNotice = vi.fn();
    const walletSpendAuthority = createAccountingTestWalletSpendAuthorityV1({
      wallet: PAYER_WALLET,
      chainId: "demos",
      asset: "DEM",
      maximumConcurrentEffects: 1,
    });
    let submissions = 0;
    const rail = markDacsSdkPreparedPayDemRailV1<PayDemRail>({
      address: PAYER,
      async settle(input) {
        submissions += 1;
        await input.journalPreparedTransfer!({
          txHash: TX_HASH,
          nonce: 7,
          payer: PAYER,
          payee: PAYEE,
          amountOs: AUTHORITY.amountOs,
          network: "demos",
          maxTotalDebitOs: AUTHORITY.maxTotalDebitOs,
          recovery: input.recovery!,
        });
        await input.assertCurrentBeforeBroadcast!();
        return {
          ok: true,
          ...(execution === undefined ? {} : { execution }),
          txHash: TX_HASH,
          chainId: "demos",
          payer: PAYER,
          payee: PAYEE,
          finality: { model: "bft-final" },
          blockNumber: 42,
          txRefKind: "demos",
          ...(networkFeeOs === undefined ? {} : { networkFeeOs }),
        } as unknown as PayDemRailResult;
      },
    });
    const payment = createDacsPayDemBuyerPaymentTrackV1({
      walletSpendAuthority,
      database,
      workerId: "buyer-dem-missing-fee",
      rail,
      resolveAuthority: () => AUTHORITY,
      reconcile: () => ({ status: "indeterminate", reasonCode: "not-required" }),
      publishNotice,
    });
    const coordinator = createFixedPricePayDemBuyerCoordinator({
      store: database.createPayDemCoordinatorStore("buyer"),
      workerId: "buyer-coordinator-missing-fee",
      operations: { agreement: success, payment },
    });

    await coordinator.startOrder(ORDER);
    await coordinator.runPending({ limit: 2 });

    expect((await coordinator.getOrderStatus(JOB_ID))?.tracks.payment)
      .toMatchObject({ state: "indeterminate" });
    expect(publishNotice).not.toHaveBeenCalled();
    expect(await walletSpendAuthority.inspect()).toMatchObject({
      activeEffects: 1,
      assets: [{ cumulativeSettledDebit: "0" }],
    });
    await coordinator.runPending({ limit: 2 });
    expect(submissions).toBe(1);
    expect(publishNotice).not.toHaveBeenCalled();
  });

  it("composes the generated Demos wrapper through the wallet pre-broadcast boundary", async () => {
    const directory = root();
    const database = await open(join(directory, "buyer.sqlite"));
    putDacsLiveOrderInputV1({ database, order: ORDER, application: {} });
    const events: string[] = [];
    instrumentPaymentDatabase(database, events);
    const innerRail: PayDemRail = {
      address: PAYER,
      async settle(input, effectFence) {
        expect(effectFence).toBeDefined();
        await effectFence!.assertCurrent();
        await input.journalPreparedTransfer!({
          txHash: TX_HASH,
          nonce: 7,
          payer: PAYER,
          payee: PAYEE,
          amountOs: AUTHORITY.amountOs,
          denomination: "os",
          network: "demos",
          maxTotalDebitOs: AUTHORITY.maxTotalDebitOs,
          confirmedTotalDebitOs: AUTHORITY.maxTotalDebitOs,
          recovery: input.recovery!,
        });
        await input.assertCurrentBeforeBroadcast!();
        events.push("rail-effect-guard");
        await effectFence!.assertCurrent();
        events.push("broadcast");
        return {
          ok: true,
          execution: "executed",
          txHash: TX_HASH,
          chainId: "demos",
          payer: PAYER,
          payee: PAYEE,
          finality: { model: "bft-final" },
          blockNumber: 42,
          txRefKind: "demos",
          networkFeeOs: "1000000000",
        };
      },
    };
    const generated = await composedGeneratedRail(directory, innerRail, events);
    const walletSpendAuthority = observeWalletEffectBegin(
      createAccountingTestWalletSpendAuthorityV1({
        wallet: PAYER_WALLET,
        chainId: "demos",
        asset: "DEM",
        maximumConcurrentEffects: 1,
      }),
      events,
    );
    const payment = createDacsPayDemBuyerPaymentTrackV1({
      walletSpendAuthority,
      database,
      workerId: "buyer-dem-generated-composition",
      rail: generated.rail,
      resolveAuthority: () => AUTHORITY,
      reconcile: () => ({ status: "indeterminate", reasonCode: "not-required" }),
      publishNotice: () => { events.push("notice-queued"); },
    });
    const coordinator = createFixedPricePayDemBuyerCoordinator({
      store: database.createPayDemCoordinatorStore("buyer"),
      workerId: "buyer-coordinator-generated-composition",
      operations: { agreement: success, payment },
    });

    await coordinator.startOrder(ORDER);
    await coordinator.runPending({ limit: 2 });

    expect(events).toEqual([
      "checkpoint",
      "demos-prepared",
      "wallet-reserved",
      "wallet-effect-begun",
      "outer-authority-guard",
      "demos-authority-guard",
      "broadcast-intent",
      "rail-effect-guard",
      "broadcast",
      "canonical-confirmed",
      "notice-queued",
    ]);
    expect((await coordinator.getOrderStatus(JOB_ID))?.tracks.payment)
      .toMatchObject({ state: "final", outcome: "success" });
    expect(await walletSpendAuthority.inspect()).toMatchObject({
      activeEffects: 0,
      assets: [{ cumulativeSettledDebit: AUTHORITY.maxTotalDebitOs }],
    });
    const retained = await generated.journal.acquire({
      chainIdentity: "pay-dem-composition-chain",
      wallet: PAYER_WALLET,
    });
    expect(retained.snapshot.records).toMatchObject([{
      stage: "canonical-confirmed",
      txRef: TX_HASH,
    }]);
    await retained.release();
  });

  it.each(["actor", "wallet"] as const)(
    "does not broadcast when the %s fence goes stale during the Demos intent journal",
    async (staleFence) => {
      const directory = root();
      const database = await open(join(directory, "buyer.sqlite"));
      putDacsLiveOrderInputV1({ database, order: ORDER, application: {} });
      const events: string[] = [];
      instrumentPaymentDatabase(database, events, staleFence === "actor");
      let broadcasts = 0;
      const publishNotice = vi.fn();
      const innerRail: PayDemRail = {
        address: PAYER,
        async settle(input, effectFence) {
          await effectFence?.assertCurrent();
          await input.journalPreparedTransfer!({
            txHash: TX_HASH,
            nonce: 7,
            payer: PAYER,
            payee: PAYEE,
            amountOs: AUTHORITY.amountOs,
            denomination: "os",
            network: "demos",
            maxTotalDebitOs: AUTHORITY.maxTotalDebitOs,
            confirmedTotalDebitOs: AUTHORITY.maxTotalDebitOs,
            recovery: input.recovery!,
          });
          await input.assertCurrentBeforeBroadcast!();
          events.push("rail-effect-guard");
          await effectFence?.assertCurrent();
          broadcasts += 1;
          return {
            ok: true,
            execution: "executed",
            txHash: TX_HASH,
            chainId: "demos",
            payer: PAYER,
            payee: PAYEE,
            finality: { model: "bft-final" },
            blockNumber: 42,
            txRefKind: "demos",
            networkFeeOs: "1000000000",
          };
        },
      };
      const generated = await composedGeneratedRail(directory, innerRail, events);
      const authority = createAccountingTestWalletSpendAuthorityV1({
        wallet: PAYER_WALLET,
        chainId: "demos",
        asset: "DEM",
        maximumConcurrentEffects: 1,
      });
      const walletSpendAuthority: WalletSpendAuthorityV1 = staleFence === "actor"
        ? authority
        : Object.freeze({
            policy: authority.policy,
            policyHash: authority.policyHash,
            async reserve(...args: Parameters<WalletSpendAuthorityV1["reserve"]>) {
              const claim = await authority.reserve(...args);
              if (claim.status !== "reserved") return claim;
              return Object.freeze({
                status: "reserved" as const,
                permit: Object.freeze({
                  ...claim.permit,
                  async assertCurrent(): Promise<void> {
                    if (events.includes("broadcast-intent")) {
                      throw new Error("wallet fence became stale after intent journal");
                    }
                    await claim.permit.assertCurrent();
                  },
                }),
              });
            },
            reconcile: (...args: Parameters<WalletSpendAuthorityV1["reconcile"]>) =>
              authority.reconcile(...args),
            inspect: () => authority.inspect(),
          });
      const payment = createDacsPayDemBuyerPaymentTrackV1({
        walletSpendAuthority,
        database,
        workerId: "buyer-dem-stale-after-intent",
        rail: generated.rail,
        resolveAuthority: () => AUTHORITY,
        reconcile: () => ({ status: "indeterminate", reasonCode: "not-required" }),
        publishNotice,
      });
      const coordinator = createFixedPricePayDemBuyerCoordinator({
        store: database.createPayDemCoordinatorStore("buyer"),
        workerId: "buyer-coordinator-stale-after-intent",
        operations: { agreement: success, payment },
      });

      await coordinator.startOrder(ORDER);
      await coordinator.runPending({ limit: 2 });

      expect(events).toContain("broadcast-intent");
      expect(events).toContain("rail-effect-guard");
      expect(broadcasts).toBe(0);
      expect(publishNotice).not.toHaveBeenCalled();
      expect((await coordinator.getOrderStatus(JOB_ID))?.tracks.payment)
        .toMatchObject({ state: "indeterminate" });
      expect(await walletSpendAuthority.inspect()).toMatchObject({ activeEffects: 1 });
      const retained = await generated.journal.acquire({
        chainIdentity: "pay-dem-composition-chain",
        wallet: PAYER_WALLET,
      });
      expect(retained.snapshot.records).toMatchObject([{ stage: "broadcast-intent" }]);
      await retained.release();
    },
  );

  it("names a refused wallet reservation instead of reporting an ambiguous settlement", async () => {
    const directory = root();
    const database = await open(join(directory, "buyer.sqlite"));
    putDacsLiveOrderInputV1({ database, order: ORDER, application: {} });
    const events: string[] = [];
    instrumentPaymentDatabase(database, events);
    let broadcasts = 0;
    const innerRail: PayDemRail = {
      address: PAYER,
      async settle(input) {
        await input.journalPreparedTransfer!({
          txHash: TX_HASH,
          nonce: 8,
          payer: PAYER,
          payee: PAYEE,
          amountOs: AUTHORITY.amountOs,
          denomination: "os",
          network: "demos",
          maxTotalDebitOs: AUTHORITY.maxTotalDebitOs,
          confirmedTotalDebitOs: AUTHORITY.maxTotalDebitOs,
          recovery: input.recovery!,
        });
        await input.assertCurrentBeforeBroadcast!();
        broadcasts += 1;
        throw new Error("unreachable broadcast fixture");
      },
    };
    const generated = await composedGeneratedRail(directory, innerRail, events);
    // An authority whose reserve throws leaves its own state unchanged.
    const accounting = createAccountingTestWalletSpendAuthorityV1({
      wallet: PAYER_WALLET,
      chainId: "demos",
      asset: "DEM",
      maximumConcurrentEffects: 1,
    });
    const authority: WalletSpendAuthorityV1 = Object.freeze({
      ...accounting,
      async reserve(): Promise<never> {
        throw new Error("wallet authority store unavailable");
      },
    });
    const payment = createDacsPayDemBuyerPaymentTrackV1({
      walletSpendAuthority: authority,
      database,
      workerId: "buyer-dem-reserve-refused",
      rail: generated.rail,
      resolveAuthority: () => AUTHORITY,
      reconcile: () => ({ status: "indeterminate", reasonCode: "not-required" }),
      publishNotice: vi.fn(),
    });
    const coordinator = createFixedPricePayDemBuyerCoordinator({
      store: database.createPayDemCoordinatorStore("buyer"),
      workerId: "buyer-coordinator-reserve-refused",
      operations: { agreement: success, payment },
    });

    await coordinator.startOrder(ORDER);
    await coordinator.runPending({ limit: 2 });

    expect(broadcasts).toBe(0);
    expect((await coordinator.getOrderStatus(JOB_ID))?.tracks.payment).toMatchObject({
      state: "indeterminate",
      reasonCode: "pay-dem-wallet-reservation-failed",
    });
    expect(await authority.inspect()).toMatchObject({ activeEffects: 0 });
    const retained = await generated.journal.acquire({
      chainIdentity: "pay-dem-composition-chain",
      wallet: PAYER_WALLET,
    });
    expect(retained.snapshot.records).toMatchObject([{
      stage: "prepared",
      txRef: TX_HASH,
    }]);
    await retained.release();
  });

  it("refuses to broadcast a DEM transfer signed with any nonce but the hold's planned nonce", async () => {
    const signedNonce = 7;
    /** One purchase whose rail signs `signedNonce`, against an authority that plans `plannedNonce`. */
    const purchase = async (plannedNonce: number | undefined) => {
      const database = await open(join(root(), "buyer.sqlite"));
      putDacsLiveOrderInputV1({ database, order: ORDER, application: {} });
      const ceiling = "999999999999999999999999";
      const core = createWalletSpendAuthorityV1({
        policyVersion: "1", policyId: "pay-dem-planned-nonce-test", wallet: PAYER_WALLET, chainId: "demos",
        maximumConcurrentEffects: 1, maximumRetainedReservations: 10,
        assets: [{ asset: "DEM", maximumPerOrderDebit: ceiling, maximumNetworkFeeDebit: ceiling, minimumReserve: "0",
          rollingWindowMs: 86_400_000, maximumRollingEffects: 10, maximumRollingDebit: ceiling,
          maximumCumulativeDebit: ceiling, maximumCounterpartyDebit: ceiling }],
      }, {
        store: createInMemoryWalletSpendStateStore(), readBalance: async () => ceiling,
        authenticateRecovery: async () => false, owner: "pay-dem-planned-nonce-test", leaseDurationMs: 60_000,
        ...(plannedNonce === undefined ? {} : { bindPlannedTransferNonce: async () => plannedNonce }),
      });
      let begun = 0;
      const walletSpendAuthority: WalletSpendAuthorityV1 = Object.freeze({
        policy: core.policy,
        policyHash: core.policyHash,
        reconcile: (...args: Parameters<WalletSpendAuthorityV1["reconcile"]>) => core.reconcile(...args),
        inspect: () => core.inspect(),
        reserve: async (...args: Parameters<WalletSpendAuthorityV1["reserve"]>) => {
          const claim = await core.reserve(...args);
          if (claim.status !== "reserved") return claim;
          return { status: "reserved" as const, permit: Object.freeze({ ...claim.permit, beginEffect: async () => {
            begun += 1;
            await claim.permit.beginEffect();
          } }) };
        },
      });
      let broadcasts = 0;
      const rail = markDacsSdkPreparedPayDemRailV1<PayDemRail>({
        address: PAYER,
        async settle(input) {
          await input.journalPreparedTransfer!({
            txHash: TX_HASH, nonce: signedNonce, payer: PAYER, payee: PAYEE, amountOs: AUTHORITY.amountOs,
            denomination: "os", network: "demos", maxTotalDebitOs: AUTHORITY.maxTotalDebitOs,
            confirmedTotalDebitOs: AUTHORITY.maxTotalDebitOs, recovery: input.recovery!,
          });
          await input.assertCurrentBeforeBroadcast!();
          broadcasts += 1;
          throw new Error("broadcast answer lost");
        },
      });
      const payment = createDacsPayDemBuyerPaymentTrackV1({
        walletSpendAuthority, database, workerId: "buyer-dem-planned-nonce", rail,
        resolveAuthority: () => AUTHORITY,
        reconcile: () => ({ status: "indeterminate", reasonCode: "not-required" }),
        publishNotice: vi.fn(),
      });
      const coordinator = createFixedPricePayDemBuyerCoordinator({
        store: database.createPayDemCoordinatorStore("buyer"),
        workerId: "buyer-coordinator-planned-nonce",
        operations: { agreement: success, payment },
      });
      await coordinator.startOrder(ORDER);
      await coordinator.runPending({ limit: 2 });
      return { begun, broadcasts, track: (await coordinator.getOrderStatus(JOB_ID))?.tracks.payment };
    };

    const otherNonce = await purchase(signedNonce + 1);
    expect(otherNonce).toMatchObject({ begun: 0, broadcasts: 0 });
    expect(otherNonce.track).toMatchObject({ state: "indeterminate", reasonCode: "pay-dem-stopped-before-broadcast" });
    expect(await purchase(signedNonce)).toMatchObject({ begun: 1, broadcasts: 1 });
    expect(await purchase(undefined)).toMatchObject({ begun: 1, broadcasts: 1 });
  });

  it("keeps a rail that skips the pre-broadcast hook ambiguous, not stopped", async () => {
    const directory = root();
    const database = await open(join(directory, "buyer.sqlite"));
    putDacsLiveOrderInputV1({ database, order: ORDER, application: {} });
    let broadcasts = 0;
    // The hook is optional on the rail type: this rail prepares, never calls
    // it, broadcasts, then fails. Nothing may claim no DEM moved.
    const rail: PayDemRail = {
      address: PAYER,
      async settle(input) {
        await input.journalPreparedTransfer!({
          txHash: TX_HASH,
          nonce: 8,
          payer: PAYER,
          payee: PAYEE,
          amountOs: AUTHORITY.amountOs,
          denomination: "os",
          network: "demos",
          maxTotalDebitOs: AUTHORITY.maxTotalDebitOs,
          confirmedTotalDebitOs: AUTHORITY.maxTotalDebitOs,
          recovery: input.recovery!,
        });
        broadcasts += 1;
        throw new Error("lost response after broadcast");
      },
    };
    const payment = createDacsPayDemBuyerPaymentTrackV1({
      walletSpendAuthority: createAccountingTestWalletSpendAuthorityV1({
        wallet: PAYER_WALLET,
        chainId: "demos",
        asset: "DEM",
        maximumConcurrentEffects: 1,
      }),
      database,
      workerId: "buyer-dem-hook-skipped",
      rail,
      resolveAuthority: () => AUTHORITY,
      reconcile: () => ({ status: "indeterminate", reasonCode: "not-required" }),
      publishNotice: vi.fn(),
    });
    const coordinator = createFixedPricePayDemBuyerCoordinator({
      store: database.createPayDemCoordinatorStore("buyer"),
      workerId: "buyer-coordinator-hook-skipped",
      operations: { agreement: success, payment },
    });

    await coordinator.startOrder(ORDER);
    await coordinator.runPending({ limit: 2 });

    expect(broadcasts).toBe(1);
    expect((await coordinator.getOrderStatus(JOB_ID))?.tracks.payment).toMatchObject({
      state: "indeterminate",
      reasonCode: "pay-dem-settlement-ambiguous",
    });
  });

  it("keeps the generated Demos record prepared when wallet reserve is denied", async () => {
    const directory = root();
    const database = await open(join(directory, "buyer.sqlite"));
    putDacsLiveOrderInputV1({ database, order: ORDER, application: {} });
    const events: string[] = [];
    instrumentPaymentDatabase(database, events);
    let broadcasts = 0;
    const innerRail: PayDemRail = {
      address: PAYER,
      async settle(input) {
        await input.journalPreparedTransfer!({
          txHash: TX_HASH,
          nonce: 8,
          payer: PAYER,
          payee: PAYEE,
          amountOs: AUTHORITY.amountOs,
          denomination: "os",
          network: "demos",
          maxTotalDebitOs: AUTHORITY.maxTotalDebitOs,
          confirmedTotalDebitOs: AUTHORITY.maxTotalDebitOs,
          recovery: input.recovery!,
        });
        await input.assertCurrentBeforeBroadcast!();
        broadcasts += 1;
        throw new Error("unreachable broadcast fixture");
      },
    };
    const generated = await composedGeneratedRail(directory, innerRail, events);
    const authority = createAccountingTestWalletSpendAuthorityV1({
      wallet: PAYER_WALLET,
      chainId: "demos",
      asset: "DEM",
      maximumConcurrentEffects: 1,
    });
    const blocker = await authority.reserve({
      ...recoveryReservation(),
      reservationId: "pay-dem:existing-wallet-effect",
      jobId: "01J8ME0SXKQ4T9V2RC5HJ6WX7F",
    });
    expect(blocker.status).toBe("reserved");
    const walletSpendAuthority = observeWalletEffectBegin(authority, events);
    const payment = createDacsPayDemBuyerPaymentTrackV1({
      walletSpendAuthority,
      database,
      workerId: "buyer-dem-generated-denial",
      rail: generated.rail,
      resolveAuthority: () => AUTHORITY,
      reconcile: () => ({ status: "indeterminate", reasonCode: "not-required" }),
      publishNotice: vi.fn(),
    });
    const coordinator = createFixedPricePayDemBuyerCoordinator({
      store: database.createPayDemCoordinatorStore("buyer"),
      workerId: "buyer-coordinator-generated-denial",
      operations: { agreement: success, payment },
    });

    await coordinator.startOrder(ORDER);
    await coordinator.runPending({ limit: 2 });

    expect(events).toEqual(["checkpoint", "demos-prepared"]);
    expect(broadcasts).toBe(0);
    expect((await coordinator.getOrderStatus(JOB_ID))?.tracks.payment).toMatchObject({
      state: "operator-action",
      reasonCode: "wallet-spend-concurrency-limit",
    });
    expect(await authority.inspect()).toMatchObject({ activeEffects: 1, revision: 1 });
    const retained = await generated.journal.acquire({
      chainIdentity: "pay-dem-composition-chain",
      wallet: PAYER_WALLET,
    });
    expect(retained.snapshot.records).toMatchObject([{
      stage: "prepared",
      txRef: TX_HASH,
    }]);
    await retained.release();
  });

  describe("when the wallet's balance cannot be read", () => {
    /** The order of balance reads: one before signing, one when the hold is asked for. */
    type BalanceRead = "ok" | "unreadable" | "too-low";
    const FIRST_TRANSFER = "1".repeat(64);
    const SECOND_TRANSFER = "2".repeat(64);

    /**
     * One purchase whose balance reads answer from `reads`, then stay readable.
     * The rail signs a new transfer each time and fails after sending when
     * `replies.lost` is set. `restart` reopens the database under a new worker.
     */
    async function purchase(
      reads: BalanceRead[],
      settle?: (directory: string, rail: PayDemRail) => Promise<Readonly<PayDemRail>>,
    ) {
      const directory = root();
      const signed: string[] = [];
      const sent: string[] = [];
      const replies = { lost: false };
      const deadline = { passed: false };
      const wallet = { ...createAccountingTestWalletSpendAuthorityV1({
        wallet: PAYER_WALLET,
        chainId: "demos",
        asset: "DEM",
        readBalance: async () => {
          const read = reads.shift() ?? "ok";
          if (read === "unreadable") throw new Error("balance read failed");
          return read === "too-low" ? "1" : "999999999999";
        },
      }) };
      const innerRail: PayDemRail = {
        address: PAYER,
        async settle(input) {
          const txHash = String(signed.length + 1).repeat(64);
          signed.push(txHash);
          await input.journalPreparedTransfer!({
            txHash,
            nonce: 8,
            payer: PAYER,
            payee: PAYEE,
            amountOs: AUTHORITY.amountOs,
            denomination: "os",
            network: "demos",
            maxTotalDebitOs: AUTHORITY.maxTotalDebitOs,
            confirmedTotalDebitOs: AUTHORITY.maxTotalDebitOs,
            recovery: input.recovery!,
          });
          await input.assertCurrentBeforeBroadcast!();
          sent.push(txHash);
          if (replies.lost) throw new Error("the transfer was sent but its reply was lost");
          return {
            ok: true,
            execution: "executed",
            txHash,
            chainId: "demos",
            payer: PAYER,
            payee: PAYEE,
            finality: { model: "bft-final" },
            blockNumber: 42,
            txRefKind: "demos",
            networkFeeOs: "1000000000",
          };
        },
      };
      const rail = settle === undefined
        ? markDacsSdkPreparedPayDemRailV1(innerRail)
        : await settle(directory, innerRail);
      const lookedUp: (string | undefined)[] = [];
      const reconcile: DacsPayDemBuyerPaymentTrackOptionsV1["reconcile"] = ({ prepared }) => {
        lookedUp.push(prepared?.txHash);
        return { status: "indeterminate", reasonCode: "chain-not-yet" };
      };
      let starts = 0;
      const start = async (
        intercept: (database: DacsNodeSqliteDatabase) => void = () => undefined,
      ) => {
        starts += 1;
        const database = await open(join(directory, "buyer.sqlite"));
        if (starts === 1) putDacsLiveOrderInputV1({ database, order: ORDER, application: {} });
        intercept(database);
        const coordinator = createFixedPricePayDemBuyerCoordinator({
          store: database.createPayDemCoordinatorStore("buyer"),
          workerId: `buyer-coordinator-${starts}`,
          operations: {
            agreement: success,
            payment: createDacsPayDemBuyerPaymentTrackV1({
              walletSpendAuthority: wallet,
              database,
              workerId: `buyer-dem-${starts}`,
              rail,
              resolveAuthority: () => {
                if (deadline.passed) {
                  throw new DacsLiveEffectInputControlError(
                    "operator-action", "pay-dem-payment-authority-invalid",
                  );
                }
                return AUTHORITY;
              },
              reconcile,
              publishNotice: vi.fn(),
              retryDelayMs: 1,
            }),
          },
        });
        if (starts === 1) {
          await coordinator.startOrder(ORDER);
          await coordinator.runPending({ limit: 1 });
        }
        return { database, coordinator };
      };
      let current: Awaited<ReturnType<typeof start>> | undefined;
      return {
        signed, sent, lookedUp, replies, deadline, wallet,
        start: async (intercept?: Parameters<typeof start>[0]) => { current = await start(intercept); },
        restart: async () => {
          current!.database.close();
          databases.splice(databases.indexOf(current!.database), 1);
          current = await start();
        },
        /** Runs the payment once more and returns how its track stands. */
        next: async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          await current!.coordinator.runPending({ limit: 1 });
          return (await current!.coordinator.getOrderStatus(JOB_ID))?.tracks.payment;
        },
      };
    }

    const paid = { state: "final", outcome: "success" };

    it.each([
      ["", false],
      [", also after a restart", true],
    ])("waits with nothing signed or held, then pays once%s", async (_label, restarts) => {
      const order = await purchase(["unreadable", "unreadable"]);
      await order.start();

      for (let pass = 0; pass < 2; pass += 1) {
        expect(await order.next()).toMatchObject({
          state: "pending-retry", reasonCode: "wallet-spend-balance-unavailable",
        });
        if (restarts) await order.restart();
      }
      expect(order.signed).toEqual([]);
      expect(await order.wallet.inspect()).toMatchObject({ retainedReservations: 0 });

      expect(await order.next()).toMatchObject(paid);
      expect(order.sent).toEqual([FIRST_TRANSFER]);
    });

    it("waits when the wallet authority does not answer before signing", async () => {
      const order = await purchase([]);
      vi.spyOn(order.wallet, "inspect").mockRejectedValueOnce(new Error("authority unreachable"));
      await order.start();

      expect(await order.next()).toMatchObject({
        state: "pending-retry", reasonCode: "wallet-spend-authority-unavailable",
      });
      expect(order.signed).toEqual([]);
      expect(await order.next()).toMatchObject(paid);
      expect(order.sent).toEqual([FIRST_TRANSFER]);
    });

    it.each([
      ["without a restart", -1],
      ["restarted after the hold was refused", 0],
      ["restarted after the transfer was reconciled as never sent", 1],
      ["restarted while the balance is still unreadable", 2],
    ])("never sends a transfer signed before the balance became unreadable, %s", async (_label, restartAfter) => {
      const order = await purchase(["ok", "unreadable", "unreadable"]);
      await order.start();

      const passes = [
        { state: "indeterminate", reasonCode: "wallet-spend-balance-unavailable" },
        { state: "pending-retry", reasonCode: "effect-authoritatively-absent" },
        { state: "pending-retry", reasonCode: "wallet-spend-balance-unavailable" },
      ];
      for (const [pass, expected] of passes.entries()) {
        expect(await order.next()).toMatchObject(expected);
        expect(order.signed).toEqual([FIRST_TRANSFER]);
        expect(order.sent).toEqual([]);
        if (pass === restartAfter) await order.restart();
      }
      expect(await order.wallet.inspect()).toMatchObject({ retainedReservations: 0 });

      expect(await order.next()).toMatchObject(paid);
      expect(order.sent).toEqual([SECOND_TRANSFER]);
      expect(order.lookedUp).toEqual([]);
    });

    it("asks the chain about a later transfer that may have been sent and never signs again", async () => {
      const order = await purchase(["ok", "unreadable"]);
      await order.start();
      await order.next();
      await order.next();
      order.replies.lost = true;
      expect(await order.next()).toMatchObject({ state: "indeterminate", reasonCode: "pay-dem-settlement-ambiguous" });

      await order.restart();
      for (let pass = 0; pass < 2; pass += 1) {
        expect(await order.next()).toMatchObject({ state: "indeterminate", reasonCode: "chain-not-yet" });
      }
      expect(order.lookedUp).toEqual([SECOND_TRANSFER, SECOND_TRANSFER]);
      expect(order.sent).toEqual([SECOND_TRANSFER]);
      expect(order.signed).toEqual([FIRST_TRANSFER, SECOND_TRANSFER]);
      expect(await order.wallet.inspect()).toMatchObject({ activeEffects: 1 });
    });

    it("keeps the outcome unknown when the process stops before recording that nothing was sent", async () => {
      const order = await purchase(["ok", "unreadable"]);
      await order.start((database) => {
        const record = database.recordEffectCheckpoint.bind(database);
        Object.defineProperty(database, "recordEffectCheckpoint", {
          configurable: true,
          value: (...args: Parameters<DacsNodeSqliteDatabase["recordEffectCheckpoint"]>) => {
            if (args[0].name === "pay-dem-unsent-transfer") throw new Error("the process stopped");
            return record(...args);
          },
        });
      });
      expect(await order.next()).toMatchObject({ state: "indeterminate" });

      await order.restart();
      expect(await order.next()).toMatchObject({ state: "indeterminate", reasonCode: "chain-not-yet" });
      expect(order.signed).toEqual([FIRST_TRANSFER]);
      expect(order.sent).toEqual([]);
    });

    it("ends the purchase when the balance was read and is too low", async () => {
      const order = await purchase(["too-low", "too-low"]);
      await order.start();

      expect(await order.next()).toMatchObject({
        state: "operator-action", reasonCode: "wallet-spend-insufficient-reserve",
      });
      expect(order.sent).toEqual([]);
    });

    it("checks the purchase's deadline again before it signs a second time", async () => {
      const order = await purchase(["ok", "unreadable"]);
      await order.start();
      await order.next();
      await order.next();
      order.deadline.passed = true;

      expect(await order.next()).toMatchObject({
        state: "operator-action", reasonCode: "pay-dem-payment-authority-invalid",
      });
      expect(order.signed).toEqual([FIRST_TRANSFER]);
      expect(order.sent).toEqual([]);
    });

    it("pays although the unsent transfer stays in the wallet's write journal", async () => {
      let journal!: DemosWriteJournal;
      const order = await purchase(["ok", "unreadable"], async (directory, innerRail) => {
        const generated = await composedGeneratedRail(directory, innerRail, []);
        journal = generated.journal;
        return generated.rail;
      });
      await order.start();
      await order.next();
      await order.next();

      expect(await order.next()).toMatchObject(paid);
      const retained = await journal.acquire({
        chainIdentity: "pay-dem-composition-chain",
        wallet: PAYER_WALLET,
      });
      expect(retained.snapshot.records).toMatchObject([
        { stage: "prepared", txRef: FIRST_TRANSFER, nonce: 8 },
        { stage: "canonical-confirmed", txRef: SECOND_TRANSFER, nonce: 8 },
      ]);
      await retained.release();
    });
  });

  it("keeps a reserved row fail-closed when beginEffect acknowledgement fails", async () => {
    const database = await open(join(root(), "buyer.sqlite"));
    const secondJobId = "01J8ME0SXKQ4T9V2RC5HJ6WX7G";
    const secondOrder: FixedPricePayDemOrderInput = {
      ...ORDER,
      jobId: secondJobId,
      sdkJobs: {
        role: "buyer",
        agreement: `buyer:agreement:${secondJobId}`,
        payment: `buyer:payment:${secondJobId}`,
        paymentEvidence: `buyer:payment-evidence:${secondJobId}`,
        buyerReceived: `buyer:received:${secondJobId}`,
        audit: `buyer:audit:${secondJobId}`,
      },
    };
    putDacsLiveOrderInputV1({ database, order: ORDER, application: {} });
    putDacsLiveOrderInputV1({ database, order: secondOrder, application: {} });
    const now = { value: 1_000 };
    const authenticateRecovery = vi.fn(async () => true);
    const authority = recoveryWalletAuthority(authenticateRecovery, now);
    const events: string[] = [];
    const walletSpendAuthority: WalletSpendAuthorityV1 = Object.freeze({
      policy: authority.policy,
      policyHash: authority.policyHash,
      async reserve(...args: Parameters<WalletSpendAuthorityV1["reserve"]>) {
        const claim = await authority.reserve(...args);
        if (claim.status !== "reserved") return claim;
        events.push("wallet-reserved");
        return Object.freeze({
          status: "reserved" as const,
          permit: Object.freeze({
            ...claim.permit,
            async beginEffect(): Promise<void> {
              events.push("wallet-begin-ack-unknown");
              throw new Error("simulated remote begin acknowledgement failure");
            },
          }),
        });
      },
      reconcile: (...args: Parameters<WalletSpendAuthorityV1["reconcile"]>) =>
        authority.reconcile(...args),
      inspect: () => authority.inspect(),
    });
    let broadcasts = 0;
    const rail = markDacsSdkPreparedPayDemRailV1<PayDemRail>({
      address: PAYER,
      async settle(input) {
        await input.journalPreparedTransfer!({
          txHash: TX_HASH,
          nonce: 9,
          payer: PAYER,
          payee: PAYEE,
          amountOs: AUTHORITY.amountOs,
          denomination: "os",
          network: "demos",
          maxTotalDebitOs: AUTHORITY.maxTotalDebitOs,
          confirmedTotalDebitOs: AUTHORITY.maxTotalDebitOs,
          recovery: input.recovery!,
        });
        await input.assertCurrentBeforeBroadcast!();
        broadcasts += 1;
        throw new Error("unreachable broadcast fixture");
      },
    });
    const payment = createDacsPayDemBuyerPaymentTrackV1({
      walletSpendAuthority,
      database,
      workerId: "buyer-dem-begin-ack-unknown",
      rail,
      resolveAuthority: ({ operation }) => ({
        ...AUTHORITY,
        jobId: operation.order.jobId,
      }),
      reconcile: () => ({ status: "operator-action",
        reasonCode: "pay-dem-prepared-transfer-checkpoint-missing" }),
      publishNotice: vi.fn(),
    });
    const coordinator = createFixedPricePayDemBuyerCoordinator({
      store: database.createPayDemCoordinatorStore("buyer"),
      workerId: "buyer-coordinator-begin-ack-unknown",
      operations: { agreement: success, payment },
    });

    await coordinator.startOrder(ORDER);
    await coordinator.runPending({ limit: 2 });
    expect(events).toEqual(["wallet-reserved", "wallet-begin-ack-unknown"]);
    expect((await coordinator.getOrderStatus(JOB_ID))?.tracks.payment)
      .toMatchObject({ state: "indeterminate" });
    // The remote acknowledgement is uncertain and no independent terminal
    // chain observation proves non-invocation. Expiry therefore escalates the
    // exact reservation for operator action; it never authorizes release.
    now.value = 1_101;
    expect(await authority.inspect()).toMatchObject({
      activeEffects: 1,
      operatorActionReservations: [expect.any(String)],
    });

    await coordinator.startOrder(secondOrder);
    await coordinator.runPending({ limit: 2 });
    expect(broadcasts).toBe(0);
    expect((await coordinator.getOrderStatus(secondJobId))?.tracks.payment).toMatchObject({
      state: "operator-action",
      reasonCode: "wallet-spend-concurrency-limit",
    });
    expect(authenticateRecovery).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "generated SDK rail leaves no wallet reservation when preparation fails",
      sdkDefaultRail: true,
      expectedRevision: 0,
      expectedActiveEffects: 0,
      expectedPreparationCalls: 2,
      expectedSecondState: "indeterminate",
    },
    {
      name: "custom rail retains wallet ambiguity when preparation fails",
      sdkDefaultRail: false,
      expectedRevision: 1,
      expectedActiveEffects: 1,
      expectedPreparationCalls: 1,
      expectedSecondState: "operator-action",
    },
  ])("$name", async ({
    sdkDefaultRail,
    expectedRevision,
    expectedActiveEffects,
    expectedPreparationCalls,
    expectedSecondState,
  }) => {
    const database = await open(join(root(), "buyer.sqlite"));
    const secondJobId = "01J8ME0SXKQ4T9V2RC5HJ6WX7E";
    const secondOrder: FixedPricePayDemOrderInput = {
      ...ORDER,
      jobId: secondJobId,
      sdkJobs: {
        role: "buyer",
        agreement: `buyer:agreement:${secondJobId}`,
        payment: `buyer:payment:${secondJobId}`,
        paymentEvidence: `buyer:payment-evidence:${secondJobId}`,
        buyerReceived: `buyer:received:${secondJobId}`,
        audit: `buyer:audit:${secondJobId}`,
      },
    };
    putDacsLiveOrderInputV1({ database, order: ORDER, application: {} });
    putDacsLiveOrderInputV1({ database, order: secondOrder, application: {} });
    const events: string[] = [];
    let broadcasts = 0;
    const prepareTransfer = vi.fn(async () => {
      throw new Error("signing failed before a transfer was prepared");
    });
    const publishNotice = vi.fn();
    const walletSpendAuthority = observeWalletEffectBegin(
      createAccountingTestWalletSpendAuthorityV1({
        wallet: PAYER_WALLET,
        chainId: "demos",
        asset: "DEM",
        maximumConcurrentEffects: 1,
      }),
      events,
    );
    const rawRail: PayDemRail = {
      address: PAYER,
      async settle() {
        events.push("rail-preparation-started");
        await prepareTransfer();
        broadcasts += 1;
        return {
          ok: true,
          execution: "executed",
          txHash: TX_HASH,
          chainId: "demos",
          payer: PAYER,
          payee: PAYEE,
          finality: { model: "bft-final" },
          blockNumber: 42,
          txRefKind: "demos",
          networkFeeOs: "1000000000",
        };
      },
    };
    const rail = sdkDefaultRail
      ? markDacsSdkPreparedPayDemRailV1(rawRail)
      : rawRail;
    const payment = createDacsPayDemBuyerPaymentTrackV1({
      walletSpendAuthority,
      database,
      workerId: "buyer-dem-preparation-failure",
      rail,
      // A caller-supplied lookalike cannot activate the private capability.
      ...(sdkDefaultRail ? {} : { deferWalletReservationUntilPrepared: true }),
      resolveAuthority: ({ operation }) => ({
        ...AUTHORITY,
        jobId: operation.order.jobId,
      }),
      reconcile: () => ({ status: "indeterminate", reasonCode: "not-required" }),
      publishNotice,
    });
    const coordinator = createFixedPricePayDemBuyerCoordinator({
      store: database.createPayDemCoordinatorStore("buyer"),
      workerId: "buyer-coordinator-preparation-failure",
      operations: { agreement: success, payment },
    });

    await coordinator.startOrder(ORDER);
    await coordinator.runPending({ limit: 2 });

    expect(events).toEqual(sdkDefaultRail
      ? ["rail-preparation-started"]
      : ["wallet-reserved", "rail-preparation-started"]);
    expect(prepareTransfer).toHaveBeenCalledOnce();
    expect(broadcasts).toBe(0);
    expect(publishNotice).not.toHaveBeenCalled();
    expect((await coordinator.getOrderStatus(JOB_ID))?.tracks.payment)
      .toMatchObject({ state: "indeterminate" });
    expect(await walletSpendAuthority.inspect()).toMatchObject({
      revision: expectedRevision,
      activeEffects: expectedActiveEffects,
      assets: [{ cumulativeSettledDebit: "0" }],
    });
    await coordinator.startOrder(secondOrder);
    await coordinator.runPending({ limit: 2 });

    expect(prepareTransfer).toHaveBeenCalledTimes(expectedPreparationCalls);
    expect(broadcasts).toBe(0);
    expect((await coordinator.getOrderStatus(secondJobId))?.tracks.payment)
      .toMatchObject({ state: expectedSecondState });
  });

  it("rejects custom rail success that never invokes the pre-broadcast fence", async () => {
    const database = await open(join(root(), "buyer.sqlite"));
    putDacsLiveOrderInputV1({ database, order: ORDER, application: {} });
    const events: string[] = [];
    const publishNotice = vi.fn();
    const walletSpendAuthority = observeWalletEffectBegin(
      createAccountingTestWalletSpendAuthorityV1({
        wallet: PAYER_WALLET,
        chainId: "demos",
        asset: "DEM",
      }),
      events,
    );
    const payment = createDacsPayDemBuyerPaymentTrackV1({
      walletSpendAuthority,
      database,
      workerId: "buyer-dem-missing-pre-broadcast-fence",
      rail: {
        address: PAYER,
        async settle() {
          return {
            ok: true,
            execution: "executed",
            txHash: TX_HASH,
            chainId: "demos",
            payer: PAYER,
            payee: PAYEE,
            finality: { model: "bft-final" },
            blockNumber: 42,
            txRefKind: "demos",
            networkFeeOs: "1000000000",
          };
        },
      },
      resolveAuthority: () => AUTHORITY,
      reconcile: () => ({ status: "indeterminate", reasonCode: "not-required" }),
      publishNotice,
    });
    const coordinator = createFixedPricePayDemBuyerCoordinator({
      store: database.createPayDemCoordinatorStore("buyer"),
      workerId: "buyer-coordinator-missing-pre-broadcast-fence",
      operations: { agreement: success, payment },
    });

    await coordinator.startOrder(ORDER);
    await coordinator.runPending({ limit: 2 });

    expect(events).toEqual(["wallet-reserved"]);
    expect(publishNotice).not.toHaveBeenCalled();
    expect((await coordinator.getOrderStatus(JOB_ID))?.tracks.payment)
      .toMatchObject({ state: "indeterminate" });
    expect(await walletSpendAuthority.inspect()).toMatchObject({
      revision: 1,
      assets: [{ cumulativeSettledDebit: "0" }],
    });
  });

  it.each([
    ["executed", { execution: "executed" }],
    ["missing", {}],
    ["undefined", { execution: undefined }],
    ["failed", { execution: "failed" }],
    ["unknown", { execution: "unknown" }],
    ["null", { execution: null }],
    ["boolean", { execution: true }],
    ["missing with invalid payee", { payee: "a".repeat(64) }],
    ["missing with invalid fee", { networkFeeOs: "NaN" }],
  ] as const)("reconciles after notice queue failure with %s execution evidence", async (_label, attestation) => {
    const databasePath = join(root(), "buyer.sqlite");
    const first = await open(databasePath);
    putDacsLiveOrderInputV1({ database: first, order: ORDER, application: {} });
    const firstRail: PayDemRail = {
      address: PAYER,
      async settle(input) {
        await input.journalPreparedTransfer!({
          txHash: TX_HASH,
          nonce: 9,
          payer: PAYER,
          payee: PAYEE,
          amountOs: AUTHORITY.amountOs,
          network: "demos",
          maxTotalDebitOs: AUTHORITY.maxTotalDebitOs,
          recovery: input.recovery!,
        });
        await input.assertCurrentBeforeBroadcast!();
        return {
          ok: true,
          execution: "executed",
          txHash: TX_HASH,
          chainId: "demos",
          payer: PAYER,
          payee: PAYEE,
          finality: { model: "bft-final" },
          blockNumber: 43,
          txRefKind: "demos",
          networkFeeOs: "1000000000",
        };
      },
    };
    const firstPayment = createDacsPayDemBuyerPaymentTrackV1({
      walletSpendAuthority: createPermissiveTestWalletSpendAuthorityV1(PAYER),
      database: first,
      workerId: "buyer-dem-before-restart",
      rail: firstRail,
      resolveAuthority: () => AUTHORITY,
      reconcile: () => ({ status: "indeterminate", reasonCode: "not-yet" }),
      publishNotice: async () => {
        throw new Error("notice queue unavailable");
      },
      retryDelayMs: 1,
    });
    const initial = createFixedPricePayDemBuyerCoordinator({
      store: first.createPayDemCoordinatorStore("buyer"),
      workerId: "buyer-coordinator-before-restart",
      operations: { agreement: success, payment: firstPayment },
    });
    await initial.startOrder(ORDER);
    await initial.runPending({ limit: 2 });
    expect((await initial.getOrderStatus(JOB_ID))?.tracks.payment?.state)
      .toBe("indeterminate");
    first.checkpoint();
    first.close();
    databases.splice(databases.indexOf(first), 1);

    await new Promise((resolve) => setTimeout(resolve, 5));
    const restarted = await open(databasePath);
    const settle: PayDemRail["settle"] = vi.fn(async () => {
      throw new Error("settle must not run during reconciliation");
    });
    const reconcile = vi.fn(async ({ prepared }) => ({
      status: "completed" as const,
      settlement: {
        ok: true,
        txHash: prepared!.txHash,
        chainId: "demos",
        payer: PAYER,
        payee: PAYEE,
        finality: { model: "bft-final" as const },
        blockNumber: 43,
        txRefKind: "demos" as const,
        amountOs: AUTHORITY.amountOs,
        networkFeeOs: "1000000000",
        ...attestation,
      },
    }));
    const publishNotice = vi.fn();
    const baseRecoveryWallet = createPermissiveTestWalletSpendAuthorityV1(PAYER);
    const walletReconcile = vi.fn(baseRecoveryWallet.reconcile);
    const recoveryWallet = { ...baseRecoveryWallet, reconcile: walletReconcile };
    const resumedPayment = createDacsPayDemBuyerPaymentTrackV1({
      walletSpendAuthority: recoveryWallet,
      database: restarted,
      workerId: "buyer-dem-after-restart",
      rail: { address: PAYER, settle },
      resolveAuthority: () => AUTHORITY,
      reconcile: reconcile as never,
      publishNotice,
      retryDelayMs: 1,
    });
    const resumed = createFixedPricePayDemBuyerCoordinator({
      store: restarted.createPayDemCoordinatorStore("buyer"),
      workerId: "buyer-coordinator-after-restart",
      operations: { payment: resumedPayment },
    });
    await resumed.runPending({ limit: 1 });

    expect(settle).not.toHaveBeenCalled();
    expect(reconcile).toHaveBeenCalledWith(expect.objectContaining({
      prepared: expect.objectContaining({
        txHash: TX_HASH,
        nonce: 9,
      }),
    }));
    expect(vi.mocked(reconcile).mock.calls[0]?.[0].prepared)
      .not.toHaveProperty("denomination");
    if (!("execution" in attestation) || attestation.execution !== "executed") {
      expect(publishNotice).not.toHaveBeenCalled();
      expect(walletReconcile).not.toHaveBeenCalled();
      expect((await resumed.getOrderStatus(JOB_ID))?.tracks.payment)
        .toMatchObject({ state: "indeterminate", reasonCode:
          _label === "missing" || _label === "undefined"
            ? "pay-dem-chain-execution-unconfirmed" : "effect-reconciliation-unavailable" });
      return;
    }
    expect(walletReconcile).toHaveBeenCalledTimes(1);
    // The policy names the wallet bare; the reconciled reservation keeps that spelling.
    expect(walletReconcile.mock.calls[0]?.[0]).toMatchObject({ wallet: PAYER });
    expect(publishNotice).toHaveBeenCalledWith(expect.objectContaining({
      notice: expect.objectContaining({ settlement: {
        ok: true,
        txHash: TX_HASH,
        chainId: "demos",
        payer: PAYER,
        payee: PAYEE,
        finality: { model: "bft-final" },
        blockNumber: 43,
        txRefKind: "demos",
      } }),
    }));
    expect(vi.mocked(publishNotice).mock.calls[0]?.[0].notice.settlement)
      .not.toHaveProperty("networkFeeOs");
    expect(vi.mocked(publishNotice).mock.calls[0]?.[0].notice.settlement)
      .not.toHaveProperty("execution");
    expect((await resumed.getOrderStatus(JOB_ID))?.tracks.payment)
      .toMatchObject({ state: "final", outcome: "success" });
  });

  it("holds wallet budget when an older actor checkpoint is restored after transfer", async () => {
    const directory = root();
    const databasePath = join(directory, "buyer.sqlite");
    const first = await open(databasePath);
    putDacsLiveOrderInputV1({ database: first, order: ORDER, application: {} });
    let actorDatabase = first;
    const recoveryDatabase = {
      loadEffectInput(...args: Parameters<DacsNodeSqliteDatabase["loadEffectInput"]>) {
        return actorDatabase.loadEffectInput(...args);
      },
      loadEffectCheckpoint(
        ...args: Parameters<DacsNodeSqliteDatabase["loadEffectCheckpoint"]>
      ) {
        return actorDatabase.loadEffectCheckpoint(...args);
      },
    } as unknown as DacsNodeSqliteDatabase;
    const observeDemosTransfer = vi.fn(async () => ({
      status: "included" as const,
      execution: "executed" as const,
      nonce: 11,
      txHash: TX_HASH,
      payer: PAYER,
      payee: PAYEE,
      amountOs: AUTHORITY.amountOs,
      blockNumber: 44,
      includedAt: 1_780_000_000_000,
    }));
    const authenticateRecovery =
      createDacsPayDemWalletSpendRecoveryAuthenticatorV1({
        database: recoveryDatabase,
        observeDemosTransfer,
      });
    const walletNow = { value: 1_000 };
    const walletSpendAuthority = recoveryWalletAuthority(authenticateRecovery, walletNow);
    let transfers = 0;
    const firstPayment = createDacsPayDemBuyerPaymentTrackV1({
      walletSpendAuthority,
      database: first,
      workerId: "buyer-before-actor-restore",
      rail: {
        address: PAYER,
        async settle(input) {
          await input.journalPreparedTransfer!({
            txHash: TX_HASH,
            nonce: 11,
            payer: PAYER,
            payee: PAYEE,
            amountOs: AUTHORITY.amountOs,
            network: "demos",
            maxTotalDebitOs: AUTHORITY.maxTotalDebitOs,
            confirmedTotalDebitOs: AUTHORITY.maxTotalDebitOs,
            recovery: input.recovery!,
          });
          await input.assertCurrentBeforeBroadcast!();
          transfers += 1;
          throw new Error("transfer completed but response was lost");
        },
      },
      resolveAuthority: () => AUTHORITY,
      reconcile: createDacsFixedPricePayDemBuyerReconciliationV1(
        observeDemosTransfer,
      ),
      publishNotice: vi.fn(),
      effectLeaseDurationMs: 500,
      retryDelayMs: 1,
    });
    const initial = createFixedPricePayDemBuyerCoordinator({
      store: first.createPayDemCoordinatorStore("buyer"),
      workerId: "buyer-coordinator-before-actor-restore",
      operations: { agreement: success, payment: firstPayment },
    });
    await initial.startOrder(ORDER);
    await initial.runPending({ limit: 2 });
    expect(transfers).toBe(1);
    expect((await initial.getOrderStatus(JOB_ID))?.tracks.payment?.state)
      .toBe("indeterminate");
    Object.defineProperty(first, "loadEffectCheckpoint", {
      configurable: true,
      value: () => undefined,
    });

    await new Promise((resolve) => setTimeout(resolve, 510));
    actorDatabase = first;
    walletNow.value = 1_101;
    const settle = vi.fn(async () => {
      throw new Error("restored actor must not rebroadcast");
    });
    const resumedPayment = createDacsPayDemBuyerPaymentTrackV1({
      walletSpendAuthority,
      database: first,
      workerId: "buyer-after-actor-restore",
      rail: { address: PAYER, settle },
      resolveAuthority: () => AUTHORITY,
      reconcile: createDacsFixedPricePayDemBuyerReconciliationV1(
        observeDemosTransfer,
      ),
      publishNotice: vi.fn(),
      effectLeaseDurationMs: 500,
      retryDelayMs: 1,
    });
    const resumed = createFixedPricePayDemBuyerCoordinator({
      store: first.createPayDemCoordinatorStore("buyer"),
      workerId: "buyer-coordinator-after-actor-restore",
      operations: { payment: resumedPayment },
    });
    await resumed.runPending({ limit: 1 });

    expect(settle).not.toHaveBeenCalled();
    expect(observeDemosTransfer).not.toHaveBeenCalled();
    expect((await resumed.getOrderStatus(JOB_ID))?.tracks.payment).toMatchObject({
      state: "operator-action",
    });
    expect(await walletSpendAuthority.inspect()).toMatchObject({
      activeEffects: 1,
      assets: [{ reservedWorstCaseDebit: AUTHORITY.maxTotalDebitOs }],
    });
  });

  async function runPaymentUnderWalletAuthority(
    walletSpendAuthority: WalletSpendAuthorityV1,
  ) {
    const database = await open(join(root(), "buyer.sqlite"));
    putDacsLiveOrderInputV1({ database, order: ORDER, application: {} });
    let broadcasts = 0;
    const rail: PayDemRail = {
      address: PAYER,
      async settle(input) {
        await input.journalPreparedTransfer!({
          txHash: TX_HASH,
          nonce: 7,
          payer: PAYER,
          payee: PAYEE,
          amountOs: AUTHORITY.amountOs,
          denomination: "os",
          network: "demos",
          maxTotalDebitOs: AUTHORITY.maxTotalDebitOs,
          confirmedTotalDebitOs: AUTHORITY.maxTotalDebitOs,
          recovery: input.recovery!,
        });
        await input.assertCurrentBeforeBroadcast!();
        broadcasts += 1;
        return {
          ok: true,
          execution: "executed",
          txHash: TX_HASH,
          chainId: "demos",
          payer: PAYER,
          payee: PAYEE,
          finality: { model: "bft-final" },
          blockNumber: 42,
          txRefKind: "demos",
          networkFeeOs: "1000000000",
        };
      },
    };
    const coordinator = createFixedPricePayDemBuyerCoordinator({
      store: database.createPayDemCoordinatorStore("buyer"),
      workerId: "buyer-coordinator-wallet-spelling",
      operations: {
        agreement: success,
        payment: createDacsPayDemBuyerPaymentTrackV1({
          walletSpendAuthority,
          database,
          workerId: "buyer-dem-wallet-spelling",
          rail,
          resolveAuthority: () => AUTHORITY,
          reconcile: () => ({ status: "indeterminate", reasonCode: "not-required" }),
          publishNotice: vi.fn(),
        }),
      },
    });
    await coordinator.startOrder(ORDER);
    await coordinator.runPending({ limit: 2 });
    return {
      broadcasts,
      track: (await coordinator.getOrderStatus(JOB_ID))?.tracks.payment,
    };
  }

  it.each([
    ["0x-prefixed", PAYER_WALLET],
    ["bare", PAYER],
  ])("reserves and settles under a policy naming the wallet %s", async (_label, wallet) => {
    const walletSpendAuthority = createAccountingTestWalletSpendAuthorityV1({
      wallet,
      chainId: "demos",
      asset: "DEM",
    });

    const { broadcasts, track } = await runPaymentUnderWalletAuthority(walletSpendAuthority);

    expect(broadcasts).toBe(1);
    expect(track).toMatchObject({ state: "final", outcome: "success" });
    expect(await walletSpendAuthority.inspect()).toMatchObject({
      activeEffects: 0,
      retainedReservations: 1,
      assets: [{ cumulativeSettledDebit: AUTHORITY.maxTotalDebitOs }],
    });
  });

  it.each([
    ["another wallet", `0x${"9".repeat(64)}`],
    ["an address that is not a Demos wallet", `0x${"9".repeat(40)}`],
  ])("refuses a policy naming %s before any reservation or broadcast", async (_label, wallet) => {
    const walletSpendAuthority = createAccountingTestWalletSpendAuthorityV1({
      wallet,
      chainId: "demos",
      asset: "DEM",
    });

    const { broadcasts, track } = await runPaymentUnderWalletAuthority(walletSpendAuthority);

    expect(broadcasts).toBe(0);
    expect(track).toMatchObject({
      state: "indeterminate",
      reasonCode: "pay-dem-wallet-policy-mismatch",
    });
    expect(await walletSpendAuthority.inspect()).toMatchObject({
      activeEffects: 0,
      retainedReservations: 0,
    });
  });

  it("sends a stored payment to operator action when a restart finds a policy naming another wallet", async () => {
    const first = await open(join(root(), "buyer.sqlite"));
    putDacsLiveOrderInputV1({ database: first, order: ORDER, application: {} });
    const lostResponseRail: PayDemRail = {
      address: PAYER,
      async settle(input) {
        await input.journalPreparedTransfer!({
          txHash: TX_HASH,
          nonce: 7,
          payer: PAYER,
          payee: PAYEE,
          amountOs: AUTHORITY.amountOs,
          denomination: "os",
          network: "demos",
          maxTotalDebitOs: AUTHORITY.maxTotalDebitOs,
          confirmedTotalDebitOs: AUTHORITY.maxTotalDebitOs,
          recovery: input.recovery!,
        });
        await input.assertCurrentBeforeBroadcast!();
        throw new Error("transfer completed but response was lost");
      },
    };
    const initial = createFixedPricePayDemBuyerCoordinator({
      store: first.createPayDemCoordinatorStore("buyer"),
      workerId: "buyer-coordinator-before-policy-change",
      operations: {
        agreement: success,
        payment: createDacsPayDemBuyerPaymentTrackV1({
          walletSpendAuthority: createPermissiveTestWalletSpendAuthorityV1(PAYER_WALLET),
          database: first,
          workerId: "buyer-dem-before-policy-change",
          rail: lostResponseRail,
          resolveAuthority: () => AUTHORITY,
          reconcile: () => ({ status: "indeterminate", reasonCode: "not-yet" }),
          publishNotice: vi.fn(),
          retryDelayMs: 1,
        }),
      },
    });
    await initial.startOrder(ORDER);
    await initial.runPending({ limit: 2 });
    await new Promise((resolve) => setTimeout(resolve, 5));

    const reconcile = vi.fn();
    const otherWalletPolicy = createPermissiveTestWalletSpendAuthorityV1(
      `0x${"9".repeat(64)}`,
    );
    const walletReconcile = vi.fn(otherWalletPolicy.reconcile);
    const changedPolicyWallet = { ...otherWalletPolicy, reconcile: walletReconcile };
    const resumed = createFixedPricePayDemBuyerCoordinator({
      store: first.createPayDemCoordinatorStore("buyer"),
      workerId: "buyer-coordinator-after-policy-change",
      operations: {
        payment: createDacsPayDemBuyerPaymentTrackV1({
          walletSpendAuthority: changedPolicyWallet,
          database: first,
          workerId: "buyer-dem-after-policy-change",
          rail: { address: PAYER, settle: vi.fn() },
          resolveAuthority: () => AUTHORITY,
          reconcile,
          publishNotice: vi.fn(),
          retryDelayMs: 1,
        }),
      },
    });
    await resumed.runPending({ limit: 1 });

    expect(reconcile).not.toHaveBeenCalled();
    expect(walletReconcile).not.toHaveBeenCalled();
    expect((await resumed.getOrderStatus(JOB_ID))?.tracks.payment).toMatchObject({
      state: "operator-action",
      reasonCode: "pay-dem-wallet-policy-mismatch",
    });
  });

  it.each([
    ["0x-prefixed", PAYER_WALLET],
    ["bare", PAYER],
  ])("authenticates recovery of a stored reservation naming the wallet %s", async (
    _label, wallet,
  ) => {
    const payment = recoveryPayment();
    const authenticateRecovery = createDacsPayDemWalletSpendRecoveryAuthenticatorV1({
      database: recoveryEvidenceDatabase(payment, true),
      observeDemosTransfer: async () => ({
        status: "included", execution: "executed", nonce: 7, txHash: TX_HASH,
        payer: PAYER, payee: PAYEE, amountOs: payment.amountOs, blockNumber: 42,
        includedAt: 1_780_000_000_000,
      }),
    });
    const walletSpendAuthority = recoveryWalletAuthority(
      authenticateRecovery,
      { value: 1_000 },
      wallet,
    );
    const claim = await walletSpendAuthority.reserve(recoveryReservation(payment, wallet));
    if (claim.status !== "reserved") throw new Error("expected wallet permit");
    await claim.permit.beginEffect();

    await expect(claim.permit.settle({
      disposition: "settled",
      evidenceHash: TX_HASH,
      debits: [
        { asset: "DEM", purpose: "service", amount: payment.amountOs },
        { asset: "DEM", purpose: "network-fee",
          amount: (BigInt(payment.maxTotalDebitOs) - BigInt(payment.amountOs)).toString() },
      ],
    })).resolves.toBeUndefined();
    expect(await walletSpendAuthority.inspect()).toMatchObject({ activeEffects: 0 });
  });

  it("refuses recovery of a stored reservation naming a different wallet", async () => {
    const payment = recoveryPayment();
    const observeDemosTransfer = vi.fn();
    const authenticateRecovery = createDacsPayDemWalletSpendRecoveryAuthenticatorV1({
      database: recoveryEvidenceDatabase(payment, true),
      observeDemosTransfer,
    });

    await expect(authenticateRecovery(
      recoveryReservation(payment, `0x${"9".repeat(64)}`),
      { disposition: "settled", evidenceHash: TX_HASH, debits: [] },
    )).resolves.toBe(false);
    expect(observeDemosTransfer).not.toHaveBeenCalled();
  });

  it("authenticates the complete DEM service and confirmed fee debit", async () => {
    const payment = recoveryPayment();
    const reservation = recoveryReservation(payment);
    const database = recoveryEvidenceDatabase(payment, true);
    let chain: DemosTransferObservation = {
      status: "unavailable",
      reason: "temporary RPC failure",
    };
    const authenticateRecovery =
      createDacsPayDemWalletSpendRecoveryAuthenticatorV1({
        database,
        observeDemosTransfer: async () => chain,
      });
    const now = { value: 1_000 };
    const wallet = recoveryWalletAuthority(authenticateRecovery, now);
    const claim = await wallet.reserve(reservation);
    expect(claim.status).toBe("reserved");
    if (claim.status !== "reserved") throw new Error("expected wallet permit");
    await claim.permit.beginEffect();
    const exact = {
      disposition: "settled" as const,
      evidenceHash: TX_HASH,
      debits: [
        { asset: "DEM", purpose: "service" as const, amount: payment.amountOs },
        { asset: "DEM", purpose: "network-fee" as const,
          amount: (BigInt(payment.maxTotalDebitOs) - BigInt(payment.amountOs)).toString() },
      ],
    };

    await expect(claim.permit.settle(exact)).rejects.toThrow(/authentication failed/);
    expect((await wallet.inspect()).activeEffects).toBe(1);

    chain = {
      status: "included",
      execution: "executed",
      nonce: 7,
      txHash: TX_HASH,
      payer: PAYER,
      payee: PAYEE,
      amountOs: payment.amountOs,
      blockNumber: 42,
      includedAt: 1_780_000_000_000,
    };
    await expect(claim.permit.settle({
      ...exact,
      debits: [exact.debits[0]!, { ...exact.debits[1]!, amount: "0" }],
    })).rejects.toThrow(/authentication failed/);
    expect((await wallet.inspect()).activeEffects).toBe(1);

    await expect(claim.permit.settle(exact)).resolves.toBeUndefined();
    expect(await wallet.inspect()).toMatchObject({
      activeEffects: 0,
      assets: [{ cumulativeSettledDebit: payment.maxTotalDebitOs }],
    });
  });

  it.each([
    ["missing", {}],
    ["undefined", { execution: undefined }],
    ["failed", { execution: "failed" }],
    ["unknown", { execution: "unknown" }],
    ["null", { execution: null }],
    ["boolean", { execution: true }],
  ] as const)("holds wallet accounting for %s execution evidence", async (_label, attestation) => {
    const payment = recoveryPayment();
    const authenticateRecovery = createDacsPayDemWalletSpendRecoveryAuthenticatorV1({
      database: recoveryEvidenceDatabase(payment, true),
      observeDemosTransfer: async () => ({
        status: "included", nonce: 7, txHash: TX_HASH, payer: PAYER, payee: PAYEE,
        amountOs: payment.amountOs, blockNumber: 42, includedAt: 1_780_000_000_000,
        ...attestation,
      }) as DemosTransferObservation,
    });
    const wallet = recoveryWalletAuthority(authenticateRecovery, { value: 1_000 });
    const claim = await wallet.reserve(recoveryReservation(payment));
    if (claim.status !== "reserved") throw new Error("expected wallet permit");
    await claim.permit.beginEffect();
    const before = await wallet.inspect();
    await expect(claim.permit.settle({
      disposition: "settled", evidenceHash: TX_HASH,
      debits: [
        { asset: "DEM", purpose: "service", amount: payment.amountOs },
        { asset: "DEM", purpose: "network-fee", amount:
          (BigInt(payment.maxTotalDebitOs) - BigInt(payment.amountOs)).toString() },
      ],
    })).rejects.toThrow(/authentication failed/);
    expect(await wallet.inspect()).toEqual(before);
    expect(before).toMatchObject({ activeEffects: 1,
      assets: [{ cumulativeSettledDebit: "0", reservedWorstCaseDebit: payment.maxTotalDebitOs }] });
  });

  it.each([
    ["missing", {}],
    ["undefined", { nonce: undefined }],
    ["wrong", { nonce: 8 }],
    ["zero", { nonce: 0 }],
    ["negative zero", { nonce: -0 }],
    ["negative", { nonce: -1 }],
    ["fractional", { nonce: 7.5 }],
    ["unsafe", { nonce: Number.MAX_SAFE_INTEGER + 1 }],
    ["NaN", { nonce: NaN }],
    ["infinite", { nonce: Infinity }],
    ["string", { nonce: "7" }],
    ["bigint", { nonce: 7n }],
    ["null", { nonce: null }],
    ["boolean", { nonce: true }],
  ] as const)("retains the wallet hold for %s observed nonce", async (_label, nonce) => {
    const payment = recoveryPayment();
    const reservation = recoveryReservation(payment);
    const authenticateRecovery = createDacsPayDemWalletSpendRecoveryAuthenticatorV1({
      database: recoveryEvidenceDatabase(payment, true, _label === "negative zero" ? 0 : 7),
      observeDemosTransfer: async () => ({
        status: "included", execution: "executed", txHash: TX_HASH,
        payer: PAYER, payee: PAYEE, amountOs: payment.amountOs,
        blockNumber: 42, includedAt: 1_780_000_000_000, ...nonce,
      }) as DemosTransferObservation,
    });
    const wallet = recoveryWalletAuthority(authenticateRecovery, { value: 1_000 });
    const claim = await wallet.reserve(reservation);
    if (claim.status !== "reserved") throw new Error("expected wallet permit");
    await claim.permit.beginEffect();
    const before = await wallet.inspect();
    await expect(claim.permit.settle({
      disposition: "settled", evidenceHash: TX_HASH,
      debits: [
        { asset: "DEM", purpose: "service", amount: payment.amountOs },
        { asset: "DEM", purpose: "network-fee", amount:
          (BigInt(payment.maxTotalDebitOs) - BigInt(payment.amountOs)).toString() },
      ],
    })).rejects.toThrow(/authentication failed/);
    expect(await wallet.inspect()).toEqual(before);
    expect(before).toMatchObject({ activeEffects: 1,
      assets: [{ cumulativeSettledDebit: "0", reservedWorstCaseDebit: payment.maxTotalDebitOs }] });
    await expect(wallet.reserve(reservation)).resolves.toMatchObject({
      status: "held", stage: "effect-pending",
    });
  });

  it.each([
    { preparedNonce: 7, recordNonce: 7, accepted: true },
    { preparedNonce: 7, recordNonce: 8, accepted: false },
    { preparedNonce: 0, recordNonce: 0, accepted: true },
    { preparedNonce: Number.MAX_SAFE_INTEGER, recordNonce: Number.MAX_SAFE_INTEGER,
      accepted: true },
  ])("binds default-observer nonce $recordNonce to prepared nonce $preparedNonce", async ({
    preparedNonce, recordNonce, accepted,
  }) => {
    const payment = recoveryPayment();
    const reservation = recoveryReservation(payment);
    const chain = await observePayDemTransferCore(TX_HASH, {
      getTransactionStatus: async () => ({ state: "included", blockNumber: 42 }),
      getTxByHash: async () => ({
        hash: TX_HASH, status: "confirmed", blockNumber: 42,
        content: {
          type: "native", nonce: String(recordNonce), from: PAYER, to: PAYEE,
          amount: payment.amountOs,
          data: ["native", { nativeOperation: "send", args: [PAYEE, payment.amountOs] }],
        },
      }),
      getBlockByNumber: async () => ({
        number: 42, status: "confirmed",
        content: { timestamp: 1, ordered_transactions: [TX_HASH] },
      }),
    });
    expect(chain).toMatchObject({ status: "included", execution: "executed", nonce: recordNonce });
    const authenticateRecovery = createDacsPayDemWalletSpendRecoveryAuthenticatorV1({
      database: recoveryEvidenceDatabase(payment, true, preparedNonce),
      observeDemosTransfer: async () => chain,
    });
    const wallet = recoveryWalletAuthority(authenticateRecovery, { value: 1_000 });
    const claim = await wallet.reserve(reservation);
    if (claim.status !== "reserved") throw new Error("expected wallet permit");
    await claim.permit.beginEffect();
    const before = await wallet.inspect();
    const exact = {
      disposition: "settled" as const, evidenceHash: TX_HASH,
      debits: [
        { asset: "DEM", purpose: "service" as const, amount: payment.amountOs },
        { asset: "DEM", purpose: "network-fee" as const, amount:
          (BigInt(payment.maxTotalDebitOs) - BigInt(payment.amountOs)).toString() },
      ],
    };
    await expect(authenticateRecovery(reservation, exact)).resolves.toBe(accepted);
    if (accepted) {
      await expect(claim.permit.settle(exact)).resolves.toBeUndefined();
      expect(await wallet.inspect()).toMatchObject({ activeEffects: 0,
        assets: [{ cumulativeSettledDebit: payment.maxTotalDebitOs, reservedWorstCaseDebit: "0" }] });
    } else {
      await expect(claim.permit.settle(exact)).rejects.toThrow(/authentication failed/);
      expect(await wallet.inspect()).toEqual(before);
    }
  });

  it("captures DEM recovery capabilities once with their original receivers", async () => {
    const payment = recoveryPayment();
    const retained = recoveryEvidenceDatabase(payment, true);
    const database = {
      loadEffectInput(...args: Parameters<DacsNodeSqliteDatabase["loadEffectInput"]>) {
        expect(this).toBe(database);
        return retained.loadEffectInput(...args);
      },
      loadEffectCheckpoint(
        ...args: Parameters<DacsNodeSqliteDatabase["loadEffectCheckpoint"]>
      ) {
        expect(this).toBe(database);
        return retained.loadEffectCheckpoint(...args);
      },
    } as unknown as DacsNodeSqliteDatabase;
    const chain: DemosTransferObservation = {
      status: "included",
      execution: "executed",
      nonce: 7,
      txHash: TX_HASH,
      payer: PAYER,
      payee: PAYEE,
      amountOs: payment.amountOs,
      blockNumber: 42,
      includedAt: 1_780_000_000_000,
    };
    const options = {
      database,
      async observeDemosTransfer() {
        expect(this).toBe(options);
        return chain;
      },
    };
    const metadataGetter = vi.fn(() => "swapped");
    Object.defineProperty(options.observeDemosTransfer, "name", {
      configurable: true,
      get: metadataGetter,
    });
    const authenticateRecovery =
      createDacsPayDemWalletSpendRecoveryAuthenticatorV1(options);
    expect(Object.isFrozen(authenticateRecovery)).toBe(true);
    expect(metadataGetter).not.toHaveBeenCalled();
    Object.assign(database, {
      loadEffectInput: vi.fn(() => undefined),
      loadEffectCheckpoint: vi.fn(() => undefined),
    });
    Object.assign(options, {
      observeDemosTransfer: vi.fn(async () => ({
        status: "unavailable" as const,
        reason: "swapped",
      })),
    });
    const exact = {
      disposition: "settled" as const,
      evidenceHash: TX_HASH,
      debits: [
        { asset: "DEM", purpose: "service" as const, amount: payment.amountOs },
        { asset: "DEM", purpose: "network-fee" as const,
          amount: (BigInt(payment.maxTotalDebitOs) - BigInt(payment.amountOs)).toString() },
      ],
    };

    await expect(authenticateRecovery(recoveryReservation(payment), exact))
      .resolves.toBe(true);
    expect(metadataGetter).not.toHaveBeenCalled();
  });

  it("rejects DEM recovery option accessors and proxies without invoking them", () => {
    const getter = vi.fn(() => recoveryEvidenceDatabase(recoveryPayment(), true));
    const accessorOptions = {
      observeDemosTransfer: vi.fn(),
    } as Record<string, unknown>;
    Object.defineProperty(accessorOptions, "database", {
      enumerable: true,
      get: getter,
    });
    expect(() => createDacsPayDemWalletSpendRecoveryAuthenticatorV1(
      accessorOptions as unknown as Parameters<
        typeof createDacsPayDemWalletSpendRecoveryAuthenticatorV1
      >[0],
    )).toThrow(/options are invalid/);
    expect(getter).not.toHaveBeenCalled();
    expect(() => createDacsPayDemWalletSpendRecoveryAuthenticatorV1(
      new Proxy(accessorOptions, {}) as unknown as Parameters<
        typeof createDacsPayDemWalletSpendRecoveryAuthenticatorV1
      >[0],
    )).toThrow(/options are invalid/);
  });

  it("retains wallet budget after an actor restore omits the prepared checkpoint", async () => {
    const payment = recoveryPayment();
    const reservation = recoveryReservation(payment);
    const current = recoveryEvidenceDatabase(payment, true);
    const restored = recoveryEvidenceDatabase(payment, false);
    let actorDatabase = current;
    const database = {
      loadEffectInput(...args: Parameters<DacsNodeSqliteDatabase["loadEffectInput"]>) {
        return actorDatabase.loadEffectInput(...args);
      },
      loadEffectCheckpoint(
        ...args: Parameters<DacsNodeSqliteDatabase["loadEffectCheckpoint"]>
      ) {
        return actorDatabase.loadEffectCheckpoint(...args);
      },
    } as unknown as DacsNodeSqliteDatabase;
    const observeDemosTransfer = vi.fn(async () => ({
      status: "included" as const,
      execution: "executed" as const,
      txHash: TX_HASH,
      payer: PAYER,
      payee: PAYEE,
      amountOs: payment.amountOs,
      blockNumber: 42,
      includedAt: 1_780_000_000_000,
    }));
    const authenticateRecovery =
      createDacsPayDemWalletSpendRecoveryAuthenticatorV1({
        database,
        observeDemosTransfer,
      });
    const now = { value: 1_000 };
    const wallet = recoveryWalletAuthority(authenticateRecovery, now);
    const claim = await wallet.reserve(reservation);
    if (claim.status !== "reserved") throw new Error("expected wallet permit");
    await claim.permit.beginEffect();

    // The actor database is restored to an older authenticated backup while
    // the independent wallet authority retains the ambiguous effect.
    actorDatabase = restored;
    now.value = 1_101;

    await expect(wallet.reconcile(reservation, {
      disposition: "terminal-absent",
      evidenceHash: "f".repeat(64),
    })).rejects.toThrow(/authentication failed/);

    const absenceProofHash = sha256Hex(canonicalize({
      disposition: "no-prepared-transfer",
      settlementKey: payment.settlementKey,
      orderLocalBindingHash: payment.orderLocalBindingHash,
    }));
    await expect(wallet.reconcile(reservation, {
      disposition: "terminal-absent",
      evidenceHash: absenceProofHash,
    })).rejects.toThrow(/authentication failed/);
    expect(observeDemosTransfer).not.toHaveBeenCalled();
    expect(await wallet.inspect()).toMatchObject({
      activeEffects: 1,
      assets: [{ reservedWorstCaseDebit: payment.maxTotalDebitOs }],
    });
    await expect(wallet.reserve(reservation)).resolves.toMatchObject({
      status: "held",
      stage: "effect-pending",
    });
  });
});


it("types completed custom reconciliation with mandatory execution evidence", async () => {
  const settlement = {
    ok: true, txHash: TX_HASH, chainId: "demos", payer: PAYER, payee: PAYEE,
    amountOs: "1", finality: { model: "bft-final" }, blockNumber: 43,
  } satisfies Omit<PayDemReconciledSettlement, "execution">;
  type Completed = Extract<DacsPayDemBuyerChainReconciliationV1, { status: "completed" }>;
  const completed: Completed = {
    status: "completed", settlement: { ...settlement, execution: "executed" },
  };
  const reconcile: DacsPayDemBuyerPaymentTrackOptionsV1["reconcile"] = () => completed;
  // @ts-expect-error Completed native recovery must carry executed evidence.
  const missing: Completed["settlement"] = settlement;
  void missing;
  expect(typeof reconcile).toBe("function");
});
