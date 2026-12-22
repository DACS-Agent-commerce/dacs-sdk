import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  FIXED_PRICE_X402_COMMERCE_PROFILE,
  FIXED_PRICE_X402_COORDINATOR_STORE_VERSION,
  FIXED_PRICE_X402_REGISTRY_INDEX_REF,
  FIXED_PRICE_X402_STANDARD_REVISION,
  EIP3009_AUTHORIZATION_CANCELED_TOPIC,
  EIP3009_AUTHORIZATION_USED_TOPIC,
  ERC20_TRANSFER_TOPIC,
  createInMemoryWalletSpendStateStore,
  createInMemoryX402BuyerSettlementStore,
  createWalletSpendAuthorityV1,
  createX402BuyerEvmAuthorizationProvider,
  createX402BuyerSettlementIntent,
  x402BuyerSettlementAuthenticationHash,
  x402BuyerUnsignedIntentHash,
  type X402BuyerUnsignedIntentScope,
  type FixedPriceX402EffectFence,
  type FixedPriceX402OrderRecord,
  type FixedPriceX402TrackOperationInput,
  type X402BuyerAuthorizationProvider,
  type X402BuyerAuthorizationReconciliation,
  type X402BuyerCapturedSettlement,
  type X402BuyerEffectFence,
  type X402BuyerEvmLog,
  type X402BuyerEvmReadClient,
  type X402BuyerEvmTransactionReceipt,
  type X402BuyerPaidRequestTransport,
  type X402BuyerSettlementIntent,
  type X402BuyerSettlementStore,
  type WalletSpendAuthorityDependenciesV1,
  type WalletSpendAuthorityV1,
  type WalletSpendReservationV1,
} from "@kynesyslabs/dacs";
import { canonicalize, sha256Hex } from "@kynesyslabs/dacs/canonical";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DACS_NODE_LIVE_PROFILE,
  createDacsX402BuyerPaymentTrackV1,
  type DacsX402BuyerPaymentTrackOptionsV1,
  createDacsX402WalletSpendRecoveryAuthenticatorV1,
} from "../src/index.js";
import { DacsLiveEffectInputControlError } from "../src/liveEffects.js";
import {
  openDacsNodeSqliteDatabase,
  type DacsNodeSqliteDatabase,
} from "../src/sqlite.js";
import {
  createAccountingTestWalletSpendAuthorityV1,
  createPermissiveTestWalletSpendAuthorityV1,
} from "./helpers/walletSpend.js";

const JOB_ID = "01J8ME0SXKQ4T9V2RC5HJ6WX7D";
const BUYER = `did:demos:agent:${"11".repeat(32)}`;
const SELLER = `did:demos:agent:${"22".repeat(32)}`;
const BINDING_HASH = "a".repeat(64);
const LOCAL_BINDING_HASH = "b".repeat(64);
const PAYER = `0x${"11".repeat(20)}`;
const PAYEE = `0x${"22".repeat(20)}`;
const ASSET = `0x${"33".repeat(20)}`;
const TX = `0x${"aa".repeat(32)}`;
const BLOCK_HASH = `0x${"bb".repeat(32)}`;
const HEAD_HASH = `0x${"cc".repeat(32)}`;
const RESOURCE = "https://seller.example/deliver/test";
const PHASE_INDEX = 2;

function nonce(): `0x${string}` {
  return `0x${sha256Hex(`dacs-sb3:v1:${JOB_ID}:${PHASE_INDEX}`)}`;
}

function intent(validBefore = 4_102_444_800): Readonly<X402BuyerSettlementIntent> {
  const chosenRequirements = {
    scheme: "exact",
    network: "eip155:84532" as const,
    amount: "1000",
    asset: ASSET,
    payTo: PAYEE,
    maxTimeoutSeconds: 120,
    extra: { name: "USD Coin", version: "2", assetTransferMethod: "eip3009" },
  };
  const signedPaymentPayload = {
    x402Version: 2,
    resource: { url: RESOURCE },
    accepted: chosenRequirements,
    payload: {
      authorization: {
        from: PAYER,
        to: PAYEE,
        value: "1000",
        validAfter: "0",
        validBefore: String(validBefore),
        nonce: nonce(),
      },
      signature: `0x${"44".repeat(65)}`,
    },
  };
  return createX402BuyerSettlementIntent({
    jobId: JOB_ID,
    phaseIndex: PHASE_INDEX,
    railId: "x402:default",
    railVersion: "1",
    railDescriptorHash: "c".repeat(64),
    agreementHash: "d".repeat(64),
    termsHash: "e".repeat(64),
    sessionBindingHash: "f".repeat(64),
    network: "eip155:84532",
    payer: PAYER,
    payee: PAYEE,
    asset: ASSET,
    amount: "1000",
    httpResource: RESOURCE,
    method: "GET",
    chosenRequirements,
    signedPaymentPayload,
    paymentHeader: {
      name: "PAYMENT-SIGNATURE",
      value: Buffer.from(JSON.stringify(signedPaymentPayload), "utf8").toString("base64"),
    },
    authorizationNonce: nonce(),
  });
}

function responseBody() {
  return {
    success: true,
    transaction: TX,
    network: "eip155:84532",
    payer: PAYER,
    amount: "1000",
  };
}

function disclosure() {
  return {
    protocolVersion: "2" as const,
    headerName: "PAYMENT-RESPONSE" as const,
    encodedSettlementHeader: Buffer.from(
      JSON.stringify(responseBody()),
      "utf8",
    ).toString("base64"),
    httpResource: RESOURCE,
  };
}

function captured(retained: Readonly<X402BuyerSettlementIntent>): X402BuyerCapturedSettlement {
  const signedEvent = {
    kind: "x402-event" as const,
    httpResource: RESOURCE,
    paymentReceiptHash: sha256Hex(canonicalize(responseBody())),
    protocolVersion: "2" as const,
    settlementTxHash: TX.slice(2),
    chainId: 84532,
    logIndex: 7,
  };
  return {
    captureVersion: "1",
    protocolVersion: "2",
    headerName: "PAYMENT-RESPONSE",
    encodedSettlementHeader: disclosure().encodedSettlementHeader,
    httpResource: RESOURCE,
    signedEvent,
    authenticationHash: x402BuyerSettlementAuthenticationHash({
      intent: retained,
      signedEvent,
    }),
  };
}

function addressTopic(address: string): string {
  return `0x${address.slice(2).toLowerCase().padStart(64, "0")}`;
}

function uintData(value: string): string {
  return `0x${BigInt(value).toString(16).padStart(64, "0")}`;
}

function authorizationLog(
  overrides: Partial<X402BuyerEvmLog> = {},
): X402BuyerEvmLog {
  return {
    address: ASSET,
    topics: [EIP3009_AUTHORIZATION_USED_TOPIC, addressTopic(PAYER), nonce()],
    data: "0x",
    transactionHash: TX,
    blockNumber: 100,
    blockHash: BLOCK_HASH,
    logIndex: 5,
    removed: false,
    ...overrides,
  };
}

function transferLog(
  overrides: Partial<X402BuyerEvmLog> = {},
): X402BuyerEvmLog {
  return authorizationLog({
    topics: [ERC20_TRANSFER_TOPIC, addressTopic(PAYER), addressTopic(PAYEE)],
    data: uintData("1000"),
    logIndex: 7,
    ...overrides,
  });
}

function transactionReceipt(
  overrides: Partial<X402BuyerEvmTransactionReceipt> = {},
): X402BuyerEvmTransactionReceipt {
  return {
    transactionHash: TX,
    blockNumber: 100,
    blockHash: BLOCK_HASH,
    status: "success",
    logs: [authorizationLog(), transferLog()],
    ...overrides,
  };
}

interface RecoveryReaderState {
  headBlock: number;
  timestamp: number;
  used: boolean;
  cancelled: boolean;
  throwAt?: "head" | "logs" | "state" | "receipt" | "ancestry";
}

function recoveryReader(
  overrides: Partial<RecoveryReaderState> = {},
): X402BuyerEvmReadClient {
  const state: RecoveryReaderState = {
    headBlock: 110,
    timestamp: 2_000,
    used: true,
    cancelled: false,
    ...overrides,
  };
  const cancelledLog = () => authorizationLog({
    topics: [EIP3009_AUTHORIZATION_CANCELED_TOPIC, addressTopic(PAYER), nonce()],
  });
  return {
    async getFinalityHead() {
      if (state.throwAt === "head") throw new Error("head unavailable");
      return {
        chainId: 84532,
        blockNumber: state.headBlock,
        blockHash: HEAD_HASH,
        timestamp: state.timestamp,
      };
    },
    async getLogs(input) {
      if (state.throwAt === "logs") throw new Error("logs unavailable");
      if (input.topics[0] === EIP3009_AUTHORIZATION_CANCELED_TOPIC) {
        return state.cancelled ? [cancelledLog()] : [];
      }
      return state.used && !state.cancelled ? [authorizationLog()] : [];
    },
    async getTransactionReceipt() {
      if (state.throwAt === "receipt") throw new Error("receipt unavailable");
      return state.cancelled
        ? transactionReceipt({ logs: [cancelledLog()] })
        : transactionReceipt();
    },
    async readAuthorizationState(input) {
      if (state.throwAt === "state") throw new Error("state unavailable");
      return {
        used: state.used || state.cancelled,
        blockNumber: input.blockNumber,
        blockHash: input.blockHash,
      };
    },
    async confirmBlockAncestor(input) {
      if (state.throwAt === "ancestry") throw new Error("ancestry unavailable");
      return { canonical: true, ...input };
    },
  };
}

function recoveryReservation(
  retained = intent(),
): WalletSpendReservationV1 {
  return {
    reservationVersion: "1",
    reservationId: `x402:${retained.settlementKey}`,
    jobId: retained.jobId,
    phaseIndex: retained.phaseIndex,
    phase: "pay-x402",
    agreementHash: retained.agreementHash,
    settlementBindingHash: x402BuyerUnsignedIntentHash(retained),
    railId: retained.railId,
    railDefinitionHash: retained.railDescriptorHash,
    wallet: retained.payer.toLowerCase(),
    chainId: retained.network,
    payee: retained.payee.toLowerCase(),
    finality: { model: "confirmation-depth", finalityBlocks: 5 },
    debits: [{
      asset: retained.asset.toLowerCase(),
      purpose: "service",
      expectedAmount: retained.amount,
      maximumAmount: retained.amount,
    }],
  };
}

async function retainRecoveryIntent(
  store: X402BuyerSettlementStore,
  retained: Readonly<X402BuyerSettlementIntent>,
  candidate?: ReturnType<typeof disclosure>,
  settlement?: Readonly<X402BuyerCapturedSettlement>,
): Promise<void> {
  const claim = await store.claim({
    intent: retained,
    owner: "wallet-recovery-fixture",
    now: 1_000,
    leaseDurationMs: 10_000,
  });
  if (claim.status !== "acquired") throw new Error("expected x402 settlement lease");
  if (settlement !== undefined) {
    const write = await store.recordOutcome({
      settlementKey: retained.settlementKey,
      bindingHash: retained.bindingHash,
      lease: claim.lease,
      outcome: {
        outcomeVersion: "1",
        status: "captured",
        settlement,
      },
      now: 1_000,
    });
    if (write.status !== "recorded") throw new Error("expected captured settlement");
    return;
  }
  if (candidate === undefined) return;
  const write = await store.recordDisclosure({
    settlementKey: retained.settlementKey,
    bindingHash: retained.bindingHash,
    lease: claim.lease,
    disclosure: candidate,
    now: 1_000,
  });
  if (write.status !== "recorded") throw new Error("expected retained disclosure");
}

const validSignature = async (input: Readonly<{
  authorization: Readonly<{ from: string }>;
}>) => ({
  disposition: "valid" as const,
  signer: input.authorization.from,
});

const safeUnused = async (input: Readonly<{
  intent: Readonly<X402BuyerSettlementIntent>;
}>) => ({
  disposition: "safe" as const,
  bindingHash: input.intent.bindingHash,
});

async function authenticatedUnusedHash(
  retained: Readonly<X402BuyerSettlementIntent>,
  client: X402BuyerEvmReadClient,
): Promise<string> {
  const recovered = await authenticatedReconciliation(retained, client);
  if (recovered.disposition !== "unused") throw new Error("expected unused proof");
  return recovered.authenticationHash;
}

async function authenticatedReconciliation(
  retained: Readonly<X402BuyerSettlementIntent>,
  client: X402BuyerEvmReadClient,
): Promise<X402BuyerAuthorizationReconciliation> {
  const provider = createX402BuyerEvmAuthorizationProvider({
    chainId: 84532,
    minimumConfirmations: 5,
    authorizationSearchFromBlock: 1,
    client,
    authorizeIntent: async ({ intent: candidate }) => ({
      disposition: "authorized",
      bindingHash: candidate.bindingHash,
    }),
    verifySignature: validSignature,
    confirmUnused: safeUnused,
  });
  const fence: Readonly<X402BuyerEffectFence> = Object.freeze({
    owner: "proof-fixture",
    generation: 1,
    settlementKey: retained.settlementKey,
    bindingHash: retained.bindingHash,
    idempotencyKey: retained.settlementKey,
    assertCurrent: async () => undefined,
  });
  const lookup = await provider.lookup(retained, undefined, fence);
  if (lookup.disposition !== "observed") throw new Error("expected observation");
  return provider.authenticate(retained, lookup, undefined, fence);
}

function terminalRecoveryReader(
  disposition: "cancelled" | "expired-unused",
  overrides: Partial<RecoveryReaderState> = {},
): X402BuyerEvmReadClient {
  return disposition === "cancelled"
    ? recoveryReader({ cancelled: true, ...overrides })
    : recoveryReader({
        used: false,
        timestamp: 4_102_444_800,
        ...overrides,
      });
}

function constrainedWallet(
  retained: Readonly<X402BuyerSettlementIntent>,
  authenticateRecovery: WalletSpendAuthorityDependenciesV1["authenticateRecovery"],
  now: () => number = Date.now,
  bindAuthorizationValidBefore: (() => Promise<number>) | null = async () => 4_102_444_800,
) {
  const ceiling = "999999999999999999999999";
  return createWalletSpendAuthorityV1({
    policyVersion: "1",
    policyId: "x402-recovery-test",
    wallet: retained.payer.toLowerCase(),
    chainId: retained.network,
    maximumConcurrentEffects: 1,
    maximumRetainedReservations: 10,
    assets: [{
      asset: retained.asset.toLowerCase(),
      maximumPerOrderDebit: ceiling,
      maximumNetworkFeeDebit: "0",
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
    ...(bindAuthorizationValidBefore === null ? {} : { bindAuthorizationValidBefore }),
    now,
    owner: "x402-wallet-recovery-test",
    leaseDurationMs: 10,
  });
}

function clockedSettlementStore(now: () => number): X402BuyerSettlementStore {
  const store = createInMemoryX402BuyerSettlementStore();
  const clocked: X402BuyerSettlementStore = {
    load: (settlementKey) => store.load(settlementKey),
    claim: (input) => store.claim({ ...input, now: now() }),
    isCurrent: (input) => store.isCurrent({ ...input, now: now() }),
    grantRecovery: (input) => store.grantRecovery({ ...input, now: now() }),
    recordDisclosure: (input) => store.recordDisclosure({ ...input, now: now() }),
    recordOutcome: (input) => store.recordOutcome({ ...input, now: now() }),
  };
  return Object.freeze(clocked);
}

function order(): FixedPriceX402OrderRecord {
  return {
    storeVersion: FIXED_PRICE_X402_COORDINATOR_STORE_VERSION,
    revision: 0,
    role: "buyer",
    jobId: JOB_ID,
    buyer: BUYER,
    seller: SELLER,
    protocol: {
      commerceProfile: FIXED_PRICE_X402_COMMERCE_PROFILE,
      standardRevision: FIXED_PRICE_X402_STANDARD_REVISION,
      phase: "pay-x402",
      orchestratorTopology: "seller-as-phase-orchestrator-v1",
      orchestrator: SELLER,
      rail: {
        registryIndexRef: FIXED_PRICE_X402_REGISTRY_INDEX_REF,
        registryIndexHash: "1".repeat(64),
        railDefinitionRef: "dacs4:rail:x402%3Adefault:1",
        railDefinitionHash: "c".repeat(64),
        railId: "x402:default",
        railVersion: 1,
        railType: "x402",
        phaseHandler: "pay-x402",
        network: "eip155:84532",
        availability: "live",
      },
    },
    bindingHash: BINDING_HASH,
    localBindingHash: LOCAL_BINDING_HASH,
    sdkJobs: {
      role: "buyer",
      agreement: `buyer:agreement:${JOB_ID}`,
      payment: `buyer:payment:${JOB_ID}`,
      paymentEvidence: `buyer:payment-evidence:${JOB_ID}`,
      buyerReceived: `buyer:received:${JOB_ID}`,
      audit: `buyer:audit:${JOB_ID}`,
    },
    tracks: {},
    createdAt: 1_780_000_000_000,
    updatedAt: 1_780_000_000_000,
  };
}

function operationInput(): FixedPriceX402TrackOperationInput {
  const fence: FixedPriceX402EffectFence = {
    role: "buyer",
    jobId: JOB_ID,
    bindingHash: BINDING_HASH,
    localBindingHash: LOCAL_BINDING_HASH,
    track: "payment",
    owner: "coordinator-worker",
    generation: 1,
    idempotencyKey: "dacs-fixed-price-x402:v1:buyer:payment:test",
    assertCurrent: async () => undefined,
  };
  return { order: order(), fence };
}

function provider(
  retained: Readonly<X402BuyerSettlementIntent>,
  outcomes: Array<
    | { disposition: "settled-same"; settlement: X402BuyerCapturedSettlement }
    | { disposition: "indeterminate"; reason: string }
    | { disposition: "unused"; reason: string; authenticationHash: string }
    | {
        disposition: "used-different" | "cancelled" | "expired-unused";
        reason: string;
        authenticationHash: string;
      }
  >,
): X402BuyerAuthorizationProvider<{ exact: true }> {
  return {
    authorizeIntent: vi.fn(async (candidate, fence) => {
      await fence.assertCurrent();
      return candidate.bindingHash === retained.bindingHash
        ? { disposition: "authorized" as const, bindingHash: candidate.bindingHash }
        : { disposition: "rejected" as const, reason: "binding-mismatch" };
    }),
    lookup: vi.fn(async (_candidate, _disclosure, fence) => {
      await fence.assertCurrent();
      return {
        disposition: "observed" as const,
        observation: { exact: true as const },
      };
    }),
    authenticate: vi.fn(async (_candidate, _lookup, _disclosure, fence) => {
      await fence.assertCurrent();
      return outcomes.shift() ?? {
        disposition: "indeterminate" as const,
        reason: "no-scripted-outcome",
      };
    }),
  };
}

describe("coordinator x402 buyer payment track", () => {
  const roots: string[] = [];
  const databases: DacsNodeSqliteDatabase[] = [];

  async function database() {
    const directory = mkdtempSync(join(tmpdir(), "dacs-x402-track-"));
    roots.push(directory);
    const opened = await openDacsNodeSqliteDatabase({
      databasePath: join(directory, "buyer.sqlite"),
      mode: "live-demos",
      profile: DACS_NODE_LIVE_PROFILE,
      role: "buyer",
      authority: BUYER,
    });
    databases.push(opened);
    return opened;
  }

  async function waitPastRetry(
    opened: DacsNodeSqliteDatabase,
    retryAt: number | undefined,
  ): Promise<void> {
    if (retryAt === undefined) throw new Error("expected retry time");
    while (opened.readTime() <= retryAt) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  }

  afterEach(() => {
    for (const opened of databases.splice(0).reverse()) opened.close();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function unsignedScope(retained: Readonly<X402BuyerSettlementIntent>): X402BuyerUnsignedIntentScope {
    return Object.fromEntries(Object.entries(retained).filter(([key]) =>
      !["bindingHash", "signedPaymentPayload", "paymentHeader"].includes(key))) as X402BuyerUnsignedIntentScope;
  }

  function trackOptions(opened: DacsNodeSqliteDatabase, retained = intent()): DacsX402BuyerPaymentTrackOptionsV1 {
    return {
      database: opened, workerId: "hold-worker", finalityBlocks: 5,
      settlementStore: createInMemoryX402BuyerSettlementStore(),
      authorizationProvider: provider(retained, []),
      transport: { submitRetained: vi.fn(async () => ({ disposition: "indeterminate" as const,
        reason: "response-lost" })) },
      walletSpendAuthority: constrainedWallet(retained, async () => true, () => 1_000),
      prepareIntent: async (_input, bind) => { await bind(unsignedScope(retained)); return retained; },
      authorizePreparedIntent: async () => true,
    };
  }

  it("reserves the hold before signing and signs with the returned validBefore", async () => {
    const opened = await database();
    const retained = intent();
    const options = trackOptions(opened, retained);
    const events: string[] = [];
    const authority = options.walletSpendAuthority;
    const reserve = vi.fn(async (...args: Parameters<WalletSpendAuthorityV1["reserve"]>) => {
      events.push("reserve");
      const claim = await authority.reserve(...args);
      if (claim.status !== "reserved") return claim;
      return { ...claim, permit: { ...claim.permit, beginEffect: async () => {
        events.push("begin-effect"); await claim.permit.beginEffect();
      } } };
    });
    const put = opened.putEffectIntent.bind(opened);
    vi.spyOn(opened, "putEffectIntent").mockImplementation((input) => {
      events.push("put-effect-intent"); return put(input);
    });
    const track = createDacsX402BuyerPaymentTrackV1({ ...options,
      walletSpendAuthority: { ...authority, reserve },
      authorizePreparedIntent: async () => { events.push("authorize-prepared"); return true; },
      prepareIntent: async (_input, bind) => {
        const binding = await bind(unsignedScope(retained));
        events.push("sign");
        return intent(binding.validBefore);
      },
      transport: { submitRetained: async () => {
        events.push("paid-request"); throw new Error("response lost");
      } },
    });
    expect(await track(operationInput())).toMatchObject({ status: "indeterminate", reasonCode: "x402-paid-request-response-indeterminate" });
    expect(events).toEqual(["authorize-prepared", "reserve", "sign", "put-effect-intent", "begin-effect", "paid-request"]);
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(reserve.mock.calls[0]?.[0].settlementBindingHash).toBe(x402BuyerUnsignedIntentHash(retained));
    expect(reserve.mock.calls[0]?.[1]).toEqual({ authorizationWindowSeconds: 120 });
    expect(opened.loadEffectInput("payment", operationInput().fence.idempotencyKey))
      .toMatchObject({ intent: { signedPaymentPayload: { payload: {
        authorization: { validBefore: "4102444800" },
      } } } });
  });

  it("never signs without a reserved hold that carries a bound validBefore", async () => {
    for (const failure of ["unauthorized", "denied", "balance-unread", "unavailable", "unbound", "skipped"] as const) {
      const opened = await database();
      const options = trackOptions(opened);
      const signs = vi.fn();
      const base = createPermissiveTestWalletSpendAuthorityV1();
      const reserve = vi.fn(async (reservation: Readonly<WalletSpendReservationV1>) => {
        if (failure === "denied") return { status: "denied" as const, reason: "per-order-limit" as const };
        if (failure === "balance-unread") return { status: "denied" as const, reason: "balance-unavailable" as const };
        if (failure === "unavailable") throw new Error("reserve failed");
        const claim = await base.reserve(reservation);
        if (claim.status !== "reserved") throw new Error("expected reservation");
        const permit = { ...claim.permit };
        delete permit.authorizationValidBefore;
        return { ...claim, permit };
      });
      const track = createDacsX402BuyerPaymentTrackV1({ ...options,
        walletSpendAuthority: { ...base, reserve },
        authorizePreparedIntent: async () => failure !== "unauthorized",
        prepareIntent: async (_input, bind) => {
          if (failure !== "skipped") { await bind(unsignedScope(intent())); signs(); }
          return intent();
        },
      });
      const expected = {
        unauthorized: ["operator-action", "x402-prepared-intent-unauthorized"],
        denied: ["operator-action", "wallet-spend-per-order-limit"],
        "balance-unread": ["pending-retry", "wallet-spend-balance-unavailable"],
        unavailable: ["pending-retry", "wallet-spend-authority-unavailable"],
        unbound: ["indeterminate", "x402-authorization-valid-before-unbound"],
        skipped: ["operator-action", "x402-authorization-valid-before-unbound"],
      }[failure];
      expect(await track(operationInput())).toMatchObject({ status: expected[0], reasonCode: expected[1] });
      expect(signs).not.toHaveBeenCalled();
      expect(options.transport.submitRetained).not.toHaveBeenCalled();
      expect(opened.loadEffectInput("payment", operationInput().fence.idempotencyKey)).toBeUndefined();
      if (failure === "unauthorized" || failure === "skipped") expect(reserve).not.toHaveBeenCalled();
    }
  });

  it("signs and submits once after a restart when the wallet's balance can be read again", async () => {
    let read: "unreadable" | "ok" = "unreadable";
    const wallet = createAccountingTestWalletSpendAuthorityV1({
      wallet: PAYER, chainId: "eip155:84532", asset: ASSET,
      readBalance: async () => {
        if (read === "unreadable") throw new Error("balance read failed");
        return "1000";
      },
    });
    const signs = vi.fn();
    const submitRetained = vi.fn(async () => ({ disposition: "indeterminate" as const, reason: "response-lost" }));
    const first = await database();
    const databasePath = join(roots.at(-1)!, "buyer.sqlite");
    const trackOver = (opened: DacsNodeSqliteDatabase) => createDacsX402BuyerPaymentTrackV1({
      ...trackOptions(opened),
      walletSpendAuthority: wallet,
      transport: { submitRetained },
      prepareIntent: async (_input, bind) => {
        const binding = await bind(unsignedScope(intent()));
        signs();
        return intent(binding.validBefore);
      },
    });

    expect(await trackOver(first)(operationInput())).toMatchObject({
      status: "pending-retry", reasonCode: "wallet-spend-balance-unavailable",
    });
    expect(signs).not.toHaveBeenCalled();
    expect(await wallet.inspect()).toMatchObject({ retainedReservations: 0 });

    first.close();
    databases.splice(databases.indexOf(first), 1);
    const restarted = await openDacsNodeSqliteDatabase({
      databasePath, mode: "live-demos", profile: DACS_NODE_LIVE_PROFILE, role: "buyer", authority: BUYER,
    });
    databases.push(restarted);
    read = "ok";
    await trackOver(restarted)(operationInput());
    expect(signs).toHaveBeenCalledTimes(1);
    expect(submitRetained).toHaveBeenCalledTimes(1);
    expect(await wallet.inspect()).toMatchObject({ activeEffects: 1 });
  });

  it("ends the purchase when the wallet's balance was read and is too low", async () => {
    const opened = await database();
    const signs = vi.fn();
    const options = trackOptions(opened);
    const track = createDacsX402BuyerPaymentTrackV1({
      ...options,
      walletSpendAuthority: createAccountingTestWalletSpendAuthorityV1({
        wallet: PAYER, chainId: "eip155:84532", asset: ASSET, balance: "999",
      }),
      prepareIntent: async (_input, bind) => { await bind(unsignedScope(intent())); signs(); return intent(); },
    });

    expect(await track(operationInput())).toMatchObject({
      status: "operator-action", reasonCode: "wallet-spend-insufficient-reserve",
    });
    expect(signs).not.toHaveBeenCalled();
  });

  it("releases a hold left by an attempt that stopped before storing, then reserves again", async () => {
    const opened = await database();
    const options = trackOptions(opened);
    let now = 1_000;
    let acceptRelease = false;
    let expiry = 4_102_444_700;
    const held = constrainedWallet(intent(), async () => acceptRelease, () => now,
      async () => expiry);
    const reserve = vi.fn(held.reserve);
    const reconcile = vi.fn(held.reconcile);
    let failSigning = true;
    const signs = vi.fn();
    const track = createDacsX402BuyerPaymentTrackV1({ ...options,
      walletSpendAuthority: { ...held, reserve, reconcile },
      prepareIntent: async (_input, bind) => {
        const binding = await bind(unsignedScope(intent()));
        signs(binding.validBefore);
        if (failSigning) throw new Error("signer unavailable");
        return intent();
      },
    });
    expect(await track(operationInput())).toMatchObject({ status: "indeterminate",
      reasonCode: "x402-signing-after-hold-failed" });
    expect(opened.loadEffectInput("payment", operationInput().fence.idempotencyKey)).toBeUndefined();
    expect(await held.reserve(recoveryReservation())).toMatchObject({ status: "held", stage: "reserved" });
    failSigning = false;
    expect(await track(operationInput())).toMatchObject({ status: "indeterminate",
      reasonCode: "x402-unstored-hold-awaiting-release" });
    expect(signs).toHaveBeenCalledTimes(1);
    now = 1_011;
    acceptRelease = true;
    // The first attempt never produced bytes; a fresh hold gets the fixture expiry.
    expiry = 4_102_444_800;
    await track(operationInput());
    expect(reconcile).toHaveBeenCalledWith(recoveryReservation(), {
      disposition: "not-invoked",
      evidenceHash: sha256Hex(`dacs-x402-unstored-hold:v1:${recoveryReservation().reservationId}`),
    });
    expect(reserve).toHaveBeenCalledTimes(4);
    expect(signs.mock.calls).toEqual([[4_102_444_700], [4_102_444_800]]);
    expect(options.transport.submitRetained).toHaveBeenCalledTimes(1);
  });

  it("a retry without the carried permit sends nothing", async () => {
    for (const begun of [false, true]) {
      const opened = await database();
      const options = trackOptions(opened);
      const claim = await options.walletSpendAuthority.reserve(recoveryReservation());
      if (claim.status !== "reserved") throw new Error("expected reservation");
      if (begun) {
        await claim.permit.beginEffect();
        await options.transport.submitRetained(intent(), {
          owner: "earlier-process", generation: 1, settlementKey: intent().settlementKey,
          bindingHash: intent().bindingHash, idempotencyKey: intent().settlementKey,
          assertCurrent: async () => undefined,
        });
        vi.mocked(options.transport.submitRetained).mockClear();
      }
      const before = await options.walletSpendAuthority.inspect();
      const reserve = vi.fn(options.walletSpendAuthority.reserve);
      const prepareIntent = vi.fn(options.prepareIntent);
      const invocation = operationInput();
      opened.putEffectIntent({ kind: "payment", effectId: invocation.fence.idempotencyKey,
        bindingHash: invocation.fence.localBindingHash, idempotencyKey: invocation.fence.idempotencyKey,
        jobId: JOB_ID, input: { paymentInputVersion: "1", orderBindingHash: BINDING_HASH,
          orderLocalBindingHash: LOCAL_BINDING_HASH, intent: intent() } });
      const track = createDacsX402BuyerPaymentTrackV1({ ...options, prepareIntent,
        walletSpendAuthority: { ...options.walletSpendAuthority, reserve } });
      expect(await track(invocation)).toMatchObject({ status: "indeterminate",
        reasonCode: "x402-wallet-hold-not-carried" });
      expect(prepareIntent).not.toHaveBeenCalled();
      expect(reserve).not.toHaveBeenCalled();
      expect(await options.walletSpendAuthority.inspect()).toEqual(before);
      expect(options.transport.submitRetained).not.toHaveBeenCalled();
    }
  });

  it("a failed input write leaves the hold reserved and sends nothing", async () => {
    const opened = await database();
    const options = trackOptions(opened);
    const held = constrainedWallet(intent(), async () => false, () => 1_000);
    const prepareIntent = vi.fn(options.prepareIntent);
    const originalPut = opened.putEffectIntent.bind(opened);
    const failure = new Error("input write failed");
    const write = vi.spyOn(opened, "putEffectIntent").mockImplementationOnce(() => { throw failure; });
    const track = createDacsX402BuyerPaymentTrackV1({ ...options, prepareIntent, walletSpendAuthority: held });
    await expect(track(operationInput())).rejects.toBe(failure);
    expect(await held.reserve(recoveryReservation())).toMatchObject({ status: "held", stage: "reserved" });
    expect(opened.loadEffectInput("payment", operationInput().fence.idempotencyKey)).toBeUndefined();
    write.mockImplementation(originalPut);
    expect(await track(operationInput())).toMatchObject({ status: "indeterminate",
      reasonCode: "x402-unstored-hold-awaiting-release" });
    expect(options.transport.submitRetained).not.toHaveBeenCalled();
    expect(prepareIntent).toHaveBeenCalledTimes(2);
  });

  it("frees the slot of a hold whose signing was refused through the SDK recovery authenticator", async () => {
    const opened = await database();
    const options = trackOptions(opened);
    let now = 1_000;
    const authenticate = createDacsX402WalletSpendRecoveryAuthenticatorV1({
      settlementStore: options.settlementStore, owner: "x402-wallet-recovery-test", chainId: 84532,
      minimumConfirmations: 5, authorizationSearchFromBlock: 1, client: recoveryReader(),
      verifySignature: validSignature, confirmUnused: safeUnused,
    });
    const wallet = constrainedWallet(intent(), authenticate, () => now);
    let refuse = true;
    const track = createDacsX402BuyerPaymentTrackV1({ ...options, walletSpendAuthority: wallet,
      prepareIntent: async (_input, bind) => {
        await bind(unsignedScope(intent()));
        if (refuse) throw new Error("signer refused");
        return intent();
      } });
    expect(await track(operationInput())).toMatchObject({ status: "indeterminate",
      reasonCode: "x402-signing-after-hold-failed" });
    expect(await wallet.inspect()).toMatchObject({ activeEffects: 1 });
    refuse = false;
    now = 1_011;
    await track(operationInput());
    expect(options.transport.submitRetained).toHaveBeenCalledTimes(1);
    expect(await wallet.inspect()).toMatchObject({ activeEffects: 1 });
  });

  it("the SDK recovery authenticator releases an unstored hold only with its own evidence and a never-begun disposition", async () => {
    const reservation = recoveryReservation();
    const evidenceHash = sha256Hex(`dacs-x402-unstored-hold:v1:${reservation.reservationId}`);
    const authenticate = createDacsX402WalletSpendRecoveryAuthenticatorV1({
      settlementStore: createInMemoryX402BuyerSettlementStore(), owner: "x402-wallet-recovery-test",
      chainId: 84532, minimumConfirmations: 5, authorizationSearchFromBlock: 1,
      client: recoveryReader(), verifySignature: validSignature, confirmUnused: safeUnused,
    });
    expect(await authenticate(reservation, { disposition: "not-invoked", evidenceHash })).toBe(true);
    expect(await authenticate(reservation, { disposition: "not-invoked", evidenceHash: "0".repeat(64) })).toBe(false);
    expect(await authenticate(reservation, { disposition: "terminal-absent", evidenceHash })).toBe(false);
    expect(await authenticate({ ...reservation, reservationId: "not-x402" },
      { disposition: "not-invoked", evidenceHash })).toBe(false);
  });

  it("reports a refusal raised after the hold as retryable and frees the slot on a later attempt", async () => {
    const opened = await database();
    const options = trackOptions(opened);
    let now = 1_000;
    const authenticate = createDacsX402WalletSpendRecoveryAuthenticatorV1({
      settlementStore: options.settlementStore, owner: "x402-wallet-recovery-test", chainId: 84532,
      minimumConfirmations: 5, authorizationSearchFromBlock: 1, client: recoveryReader(),
      verifySignature: validSignature, confirmUnused: safeUnused,
    });
    const wallet = constrainedWallet(intent(), authenticate, () => now);
    let refuse = true;
    const track = createDacsX402BuyerPaymentTrackV1({ ...options, walletSpendAuthority: wallet,
      prepareIntent: async (_input, bind) => {
        await bind(unsignedScope(intent()));
        if (refuse) throw new DacsLiveEffectInputControlError("operator-action", "x402-prepare-test-refusal");
        return intent();
      } });
    expect(await track(operationInput())).toMatchObject({ status: "indeterminate",
      reasonCode: "x402-prepare-test-refusal" });
    expect(options.transport.submitRetained).not.toHaveBeenCalled();
    expect(await wallet.inspect()).toMatchObject({ activeEffects: 1 });
    now = 1_011;
    expect(await track(operationInput())).toMatchObject({ status: "indeterminate",
      reasonCode: "x402-prepare-test-refusal" });
    expect(await wallet.inspect()).toMatchObject({ activeEffects: 1, operatorActionReservations: [] });
    refuse = false;
    now = 1_022;
    await track(operationInput());
    expect(options.transport.submitRetained).toHaveBeenCalledTimes(1);
  });

  it("keeps an operator-action refusal raised before any hold as operator-action", async () => {
    const opened = await database();
    const options = trackOptions(opened);
    const track = createDacsX402BuyerPaymentTrackV1({ ...options,
      prepareIntent: async () => {
        throw new DacsLiveEffectInputControlError("operator-action", "x402-prepare-test-refusal");
      } });
    expect(await track(operationInput())).toMatchObject({ status: "operator-action",
      reasonCode: "x402-prepare-test-refusal" });
    expect(await options.walletSpendAuthority.inspect()).toMatchObject({ activeEffects: 0 });
  });

  it("takes no hold from an authority that cannot bind an expiry", async () => {
    const opened = await database();
    const options = trackOptions(opened);
    const wallet = constrainedWallet(intent(), async () => true, () => 1_000, null);
    const signs = vi.fn();
    const track = createDacsX402BuyerPaymentTrackV1({ ...options, walletSpendAuthority: wallet,
      prepareIntent: async (_input, bind) => { await bind(unsignedScope(intent())); signs(); return intent(); } });
    expect(await track(operationInput())).toMatchObject({ status: "operator-action",
      reasonCode: "wallet-spend-authorization-window-unsupported" });
    expect(signs).not.toHaveBeenCalled();
    expect(await wallet.inspect()).toMatchObject({ activeEffects: 0 });
  });

  it("rejects signed intents that differ from the reserved scope or expiry", async () => {
    for (const changed of ["scope", "expiry"] as const) {
      const opened = await database();
      const options = trackOptions(opened);
      const retained = intent();
      const track = createDacsX402BuyerPaymentTrackV1({ ...options,
        prepareIntent: async (_input, bind) => {
          const scope = unsignedScope(retained);
          await bind(changed === "scope" ? { ...scope, chosenRequirements: {
            ...scope.chosenRequirements, maxTimeoutSeconds: 121,
          } } : scope);
          return changed === "expiry" ? intent(4_102_444_801) : retained;
        },
      });
      expect(await track(operationInput())).toMatchObject({ status: "indeterminate",
        reasonCode: changed === "scope" ? "x402-signed-intent-reservation-mismatch"
          : "x402-authorization-valid-before-mismatch" });
      expect(opened.loadEffectInput("payment", operationInput().fence.idempotencyKey)).toBeUndefined();
      expect(options.transport.submitRetained).not.toHaveBeenCalled();
      expect(await options.walletSpendAuthority.inspect()).toMatchObject({ activeEffects: 1 });
    }
  });

  it("persists the bearer before one paid request and replays the authenticated result", async () => {
    const opened = await database();
    const retained = intent();
    const settlementStore = createInMemoryX402BuyerSettlementStore();
    const prepareIntent = vi.fn(async (_input, bind) => {
      await bind(unsignedScope(retained)); return retained;
    });
    const submitRetained = vi.fn(async () => ({
      disposition: "response" as const,
      disclosure: disclosure(),
    }));
    const walletSpendAuthority = createAccountingTestWalletSpendAuthorityV1({
      wallet: PAYER.toLowerCase(),
      chainId: "eip155:84532",
      asset: ASSET.toLowerCase(),
    });
    const track = createDacsX402BuyerPaymentTrackV1({
      walletSpendAuthority,
      finalityBlocks: 1,
      database: opened,
      workerId: "buyer-payment-worker",
      settlementStore,
      authorizationProvider: provider(retained, [
        {
          disposition: "settled-same",
          settlement: captured(retained),
        },
        {
          disposition: "settled-same",
          settlement: captured(retained),
        },
      ]),
      transport: { submitRetained } satisfies X402BuyerPaidRequestTransport,
      prepareIntent,
      authorizePreparedIntent: async () => true,
      retryDelayMs: 1,
    });

    await expect(track(operationInput())).resolves.toMatchObject({
      status: "final",
      outcome: "success",
      reference: `x402:84532:${TX.slice(2)}:7`,
      authenticationHash: captured(retained).authenticationHash,
    });
    await expect(track(operationInput())).resolves.toMatchObject({ status: "final" });
    expect(prepareIntent).toHaveBeenCalledTimes(1);
    expect(submitRetained).toHaveBeenCalledTimes(1);
    expect(opened.loadEffectInput(
      "payment",
      "dacs-fixed-price-x402:v1:buyer:payment:test",
    )).toMatchObject({ intent: { paymentHeader: retained.paymentHeader } });
    expect(await walletSpendAuthority.inspect()).toMatchObject({
      activeEffects: 0,
      retainedReservations: 1,
      assets: [{ cumulativeSettledDebit: "1000" }],
    });
  });

  it.each([false, true])(
    "checks actor and wallet authority at the paid side-effect boundary (stale=%s)",
    async (staleAtPaidBoundary) => {
      const opened = await database();
      const retained = intent();
      const settlementStore = createInMemoryX402BuyerSettlementStore();
      const events: string[] = [];
      let paidBoundary = false;
      let sideEffects = 0;
      const authority = createAccountingTestWalletSpendAuthorityV1({
        wallet: PAYER.toLowerCase(),
        chainId: "eip155:84532",
        asset: ASSET.toLowerCase(),
        maximumConcurrentEffects: 1,
      });
      const walletSpendAuthority: WalletSpendAuthorityV1 = Object.freeze({
        policy: authority.policy,
        policyHash: authority.policyHash,
        async reserve(...args: Parameters<WalletSpendAuthorityV1["reserve"]>) {
          events.push("reserve");
          const claim = await authority.reserve(...args);
          if (claim.status !== "reserved") return claim;
          return Object.freeze({
            status: "reserved" as const,
            permit: Object.freeze({
              ...claim.permit,
              async beginEffect(): Promise<void> {
                events.push("begin-effect");
                await claim.permit.beginEffect();
              },
              async assertCurrent(): Promise<void> {
                if (paidBoundary) {
                  events.push("wallet-current");
                  if (staleAtPaidBoundary) throw new Error("stale wallet permit");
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
      const invocation = operationInput();
      const actorFence: FixedPriceX402EffectFence = Object.freeze({
        ...invocation.fence,
        async assertCurrent(): Promise<void> {
          if (paidBoundary) events.push("actor-current");
          await invocation.fence.assertCurrent();
        },
      });
      const transport: X402BuyerPaidRequestTransport = {
        async submitRetained(_candidate, fence) {
          paidBoundary = true;
          try {
            await fence.assertCurrent();
          } finally {
            paidBoundary = false;
          }
          events.push("side-effect");
          sideEffects += 1;
          return { disposition: "response", disclosure: disclosure() };
        },
      };
      const track = createDacsX402BuyerPaymentTrackV1({
        walletSpendAuthority,
        finalityBlocks: 1,
        database: opened,
        workerId: "buyer-payment-paid-boundary",
        settlementStore,
        authorizationProvider: provider(retained, [
          { disposition: "settled-same", settlement: captured(retained) },
          { disposition: "settled-same", settlement: captured(retained) },
        ]),
        transport,
        prepareIntent: async (_input, bind) => { await bind(unsignedScope(retained)); return retained; },
        authorizePreparedIntent: async () => true,
        retryDelayMs: 1,
      });

      const outcome = await track({ ...invocation, fence: actorFence });
      expect(events).toEqual(staleAtPaidBoundary
        ? ["reserve", "begin-effect", "actor-current", "wallet-current"]
        : ["reserve", "begin-effect", "actor-current", "wallet-current", "side-effect"]);
      expect(sideEffects).toBe(staleAtPaidBoundary ? 0 : 1);
      expect(outcome).toMatchObject(staleAtPaidBoundary
        ? { status: "indeterminate" }
        : { status: "final", outcome: "success" });
      expect(await walletSpendAuthority.inspect()).toMatchObject({
        activeEffects: staleAtPaidBoundary ? 1 : 0,
        assets: [{ cumulativeSettledDebit: staleAtPaidBoundary ? "0" : "1000" }],
      });
    },
  );

  it("recovers an ambiguous paid response from chain without submitting again", async () => {
    const opened = await database();
    const retained = intent();
    const settlementStore = createInMemoryX402BuyerSettlementStore();
    const submitRetained = vi.fn(async () => ({
      disposition: "response" as const,
      disclosure: disclosure(),
    }));
    const authorizationProvider = provider(retained, [
      { disposition: "indeterminate", reason: "chain-read-unavailable" },
      { disposition: "settled-same", settlement: captured(retained) },
    ]);
    const track = createDacsX402BuyerPaymentTrackV1({
      walletSpendAuthority: createPermissiveTestWalletSpendAuthorityV1(),
      finalityBlocks: 1,
      database: opened,
      workerId: "buyer-payment-worker",
      settlementStore,
      authorizationProvider,
      transport: { submitRetained },
      prepareIntent: async (_input, bind) => { await bind(unsignedScope(retained)); return retained; },
      authorizePreparedIntent: () => true,
      settlementLeaseDurationMs: 30_000,
      retryDelayMs: 1,
    });

    await expect(track(operationInput())).resolves.toMatchObject({
      status: "indeterminate",
    });
    expect(authorizationProvider.authenticate).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    const recovered = await track(operationInput());
    expect(authorizationProvider.authenticate).toHaveBeenCalledTimes(2);
    expect(recovered).toMatchObject({
      status: "final",
      reference: `x402:84532:${TX.slice(2)}:7`,
    });
    await expect(settlementStore.load(retained.settlementKey)).resolves.toMatchObject({
      status: "captured",
      outcome: { status: "captured", settlement: captured(retained) },
    });
    expect(submitRetained).toHaveBeenCalledTimes(1);
  });

  it("does not record a reconciled settlement through an unrelated active lease", async () => {
    const opened = await database();
    const retained = intent();
    const inner = createInMemoryX402BuyerSettlementStore();
    await expect(inner.claim({
      intent: retained,
      owner: "independent-settlement-worker",
      now: opened.readTime(),
      leaseDurationMs: 30_000,
    })).resolves.toMatchObject({ status: "acquired" });
    const recordOutcome = vi.fn((input: Parameters<X402BuyerSettlementStore["recordOutcome"]>[0]) =>
      inner.recordOutcome(input));
    const settlementStore: X402BuyerSettlementStore = {
      load: (settlementKey) => inner.load(settlementKey),
      claim: (input) => inner.claim(input),
      isCurrent: (input) => inner.isCurrent(input),
      grantRecovery: (input) => inner.grantRecovery(input),
      recordDisclosure: (input) => inner.recordDisclosure(input),
      recordOutcome,
    };
    const track = createDacsX402BuyerPaymentTrackV1({
      walletSpendAuthority: createPermissiveTestWalletSpendAuthorityV1(),
      finalityBlocks: 1,
      database: opened,
      workerId: "buyer-payment-worker",
      settlementStore,
      authorizationProvider: provider(retained, [
        { disposition: "settled-same", settlement: captured(retained) },
      ]),
      transport: {
        submitRetained: vi.fn(async () => ({
          disposition: "response" as const,
          disclosure: disclosure(),
        })),
      },
      prepareIntent: async (_input, bind) => { await bind(unsignedScope(retained)); return retained; },
      authorizePreparedIntent: () => true,
      effectLeaseDurationMs: 1_000,
      settlementLeaseDurationMs: 30_000,
      retryDelayMs: 1,
    });

    await expect(track(operationInput())).resolves.toMatchObject({
      status: "indeterminate",
    });
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await expect(track(operationInput())).resolves.toMatchObject({
      status: "indeterminate",
      reasonCode: "x402-store-lease-held",
    });
    expect(recordOutcome).not.toHaveBeenCalled();
    await expect(inner.load(retained.settlementKey)).resolves.toMatchObject({
      status: "held",
      lease: { owner: "independent-settlement-worker" },
    });
  });

  it("does not trust a forged terminal result in the unkeyed inner checkpoint", async () => {
    const opened = await database();
    const retained = intent();
    const inner = createInMemoryX402BuyerSettlementStore();
    let forgeTerminal = false;
    const settlementStore: X402BuyerSettlementStore = {
      load: async (settlementKey) => forgeTerminal
        ? {
            status: "captured" as const,
            intent: retained,
            outcome: {
              outcomeVersion: "1" as const,
              status: "captured" as const,
              settlement: captured(retained),
            },
          }
        : inner.load(settlementKey),
      claim: (input) => inner.claim(input),
      isCurrent: (input) => inner.isCurrent(input),
      grantRecovery: (input) => inner.grantRecovery(input),
      recordDisclosure: (input) => inner.recordDisclosure(input),
      recordOutcome: (input) => inner.recordOutcome(input),
    };
    const submitRetained = vi.fn(async () => ({
      disposition: "response" as const,
      disclosure: disclosure(),
    }));
    const track = createDacsX402BuyerPaymentTrackV1({
      walletSpendAuthority: createPermissiveTestWalletSpendAuthorityV1(),
      finalityBlocks: 1,
      database: opened,
      workerId: "buyer-payment-worker",
      settlementStore,
      authorizationProvider: provider(retained, [
        { disposition: "indeterminate", reason: "chain-read-unavailable" },
        { disposition: "indeterminate", reason: "chain-read-unavailable" },
      ]),
      transport: { submitRetained },
      prepareIntent: async (_input, bind) => { await bind(unsignedScope(retained)); return retained; },
      authorizePreparedIntent: () => true,
      retryDelayMs: 1,
    });

    await expect(track(operationInput())).resolves.toMatchObject({
      status: "indeterminate",
    });
    forgeTerminal = true;
    await new Promise((resolve) => setTimeout(resolve, 50));
    await expect(track(operationInput())).resolves.toMatchObject({
      status: "indeterminate",
      reasonCode: "x402-chain-read-unavailable",
    });
    expect(submitRetained).toHaveBeenCalledTimes(1);
  });

  it("re-authenticates the exact finalized x402 transfer and complete debit", async () => {
    const retained = intent();
    const settlementStore = createInMemoryX402BuyerSettlementStore();
    await retainRecoveryIntent(
      settlementStore,
      retained,
      undefined,
      captured(retained),
    );
    const authenticateRecovery =
      createDacsX402WalletSpendRecoveryAuthenticatorV1({
        settlementStore,
        owner: "x402-wallet-recovery-test",
        chainId: 84532,
        minimumConfirmations: 5,
        authorizationSearchFromBlock: 1,
        client: recoveryReader(),
        verifySignature: validSignature,
        confirmUnused: safeUnused,
      });
    const reservation = recoveryReservation(retained);
    const exact = {
      disposition: "settled" as const,
      evidenceHash: captured(retained).authenticationHash,
      debits: [{
        asset: retained.asset.toLowerCase(),
        purpose: "service" as const,
        amount: retained.amount,
      }],
    };

    await expect(authenticateRecovery(reservation, exact)).resolves.toBe(true);
    await expect(authenticateRecovery(reservation, {
      ...exact,
      evidenceHash: "0".repeat(64),
    })).resolves.toBe(false);
    await expect(authenticateRecovery(reservation, {
      ...exact,
      debits: [{ ...exact.debits[0]!, amount: "999" }],
    })).resolves.toBe(false);
    await expect(authenticateRecovery({
      ...reservation,
      payee: `0x${"99".repeat(20)}`,
    }, exact)).resolves.toBe(false);

    const absent = createDacsX402WalletSpendRecoveryAuthenticatorV1({
      settlementStore: createInMemoryX402BuyerSettlementStore(),
      owner: "x402-wallet-recovery-test",
      chainId: 84532,
      minimumConfirmations: 5,
      authorizationSearchFromBlock: 1,
      client: recoveryReader(),
      verifySignature: validSignature,
      confirmUnused: safeUnused,
    });
    await expect(absent(reservation, exact)).resolves.toBe(false);

    const activeStore = createInMemoryX402BuyerSettlementStore();
    await expect(activeStore.claim({
      intent: retained,
      owner: "paid-request-worker",
      now: Date.now(),
      leaseDurationMs: 10_000,
    })).resolves.toMatchObject({ status: "acquired" });
    const active = createDacsX402WalletSpendRecoveryAuthenticatorV1({
      settlementStore: activeStore,
      owner: "x402-wallet-recovery-test",
      chainId: 84532,
      minimumConfirmations: 5,
      authorizationSearchFromBlock: 1,
      client: recoveryReader(),
      verifySignature: validSignature,
      confirmUnused: safeUnused,
    });
    await expect(active(reservation, exact)).resolves.toBe(false);

    const unavailable = createDacsX402WalletSpendRecoveryAuthenticatorV1({
      settlementStore,
      owner: "x402-wallet-recovery-test",
      chainId: 84532,
      minimumConfirmations: 5,
      authorizationSearchFromBlock: 1,
      client: recoveryReader({ throwAt: "head" }),
      verifySignature: validSignature,
      confirmUnused: safeUnused,
    });
    await expect(unavailable(reservation, exact)).resolves.toBe(false);
  });

  it("captures recovery capabilities once with their original receivers", async () => {
    const retained = intent();
    const innerStore = createInMemoryX402BuyerSettlementStore();
    await retainRecoveryIntent(innerStore, retained, undefined, captured(retained));
    const store = {
      load(settlementKey: string) {
        expect(this).toBe(store);
        return innerStore.load(settlementKey);
      },
      claim(input: Parameters<X402BuyerSettlementStore["claim"]>[0]) {
        expect(this).toBe(store);
        return innerStore.claim(input);
      },
      isCurrent(input: Parameters<X402BuyerSettlementStore["isCurrent"]>[0]) {
        expect(this).toBe(store);
        return innerStore.isCurrent(input);
      },
      grantRecovery: (input: Parameters<X402BuyerSettlementStore["grantRecovery"]>[0]) =>
        innerStore.grantRecovery(input),
      recordDisclosure: (
        input: Parameters<X402BuyerSettlementStore["recordDisclosure"]>[0],
      ) => innerStore.recordDisclosure(input),
      recordOutcome: (input: Parameters<X402BuyerSettlementStore["recordOutcome"]>[0]) =>
        innerStore.recordOutcome(input),
    };
    const innerClient = recoveryReader();
    const client: X402BuyerEvmReadClient = {
      getFinalityHead() {
        expect(this).toBe(client);
        return innerClient.getFinalityHead();
      },
      getLogs(input) {
        expect(this).toBe(client);
        return innerClient.getLogs(input);
      },
      getTransactionReceipt(transactionHash) {
        expect(this).toBe(client);
        return innerClient.getTransactionReceipt(transactionHash);
      },
      readAuthorizationState(input) {
        expect(this).toBe(client);
        return innerClient.readAuthorizationState(input);
      },
      confirmBlockAncestor(input) {
        expect(this).toBe(client);
        return innerClient.confirmBlockAncestor(input);
      },
    };
    const options = {
      settlementStore: store,
      owner: "x402-wallet-recovery-test",
      chainId: 84532,
      minimumConfirmations: 5,
      authorizationSearchFromBlock: 1,
      client,
      verifySignature: validSignature,
      confirmUnused: safeUnused,
    };
    const metadataGetter = vi.fn(() => 0);
    Object.defineProperty(store.load, "length", {
      configurable: true,
      get: metadataGetter,
    });
    const authenticateRecovery =
      createDacsX402WalletSpendRecoveryAuthenticatorV1(options);
    expect(Object.isFrozen(authenticateRecovery)).toBe(true);
    expect(metadataGetter).not.toHaveBeenCalled();
    Object.assign(store, {
      load: vi.fn(async () => ({ status: "absent" as const })),
      claim: vi.fn(async () => ({ status: "corrupt" as const, reason: "swapped" })),
      isCurrent: vi.fn(async () => false),
    });
    Object.assign(client, {
      getFinalityHead: vi.fn(async () => { throw new Error("swapped"); }),
      getLogs: vi.fn(async () => []),
      getTransactionReceipt: vi.fn(async () => { throw new Error("swapped"); }),
      readAuthorizationState: vi.fn(async () => { throw new Error("swapped"); }),
      confirmBlockAncestor: vi.fn(async () => { throw new Error("swapped"); }),
    });
    Object.assign(options, {
      verifySignature: vi.fn(async () => ({ disposition: "invalid" as const })),
    });

    const exact = {
      disposition: "settled" as const,
      evidenceHash: captured(retained).authenticationHash,
      debits: [{
        asset: retained.asset.toLowerCase(),
        purpose: "service" as const,
        amount: retained.amount,
      }],
    };
    await expect(authenticateRecovery(recoveryReservation(retained), exact))
      .resolves.toBe(true);
    expect(metadataGetter).not.toHaveBeenCalled();
  });

  it("rejects accessors, proxies, and non-literal current-fence results", async () => {
    const getter = vi.fn(() => createInMemoryX402BuyerSettlementStore());
    const accessorOptions = {
      owner: "x402-wallet-recovery-test",
      chainId: 84532,
      minimumConfirmations: 5,
      authorizationSearchFromBlock: 1,
      client: recoveryReader(),
    } as Record<string, unknown>;
    Object.defineProperty(accessorOptions, "settlementStore", {
      enumerable: true,
      get: getter,
    });
    expect(() => createDacsX402WalletSpendRecoveryAuthenticatorV1(
      accessorOptions as unknown as Parameters<
        typeof createDacsX402WalletSpendRecoveryAuthenticatorV1
      >[0],
    )).toThrow(/options are invalid/);
    expect(getter).not.toHaveBeenCalled();
    expect(() => createDacsX402WalletSpendRecoveryAuthenticatorV1(
      new Proxy(accessorOptions, {}) as unknown as Parameters<
        typeof createDacsX402WalletSpendRecoveryAuthenticatorV1
      >[0],
    )).toThrow(/options are invalid/);

    const retained = intent();
    const innerStore = createInMemoryX402BuyerSettlementStore();
    await retainRecoveryIntent(innerStore, retained);
    const malformedFenceStore = {
      load: (settlementKey: string) => innerStore.load(settlementKey),
      claim: (input: Parameters<X402BuyerSettlementStore["claim"]>[0]) =>
        innerStore.claim(input),
      isCurrent: vi.fn(async () => ({} as unknown as boolean)),
      grantRecovery: (input: Parameters<X402BuyerSettlementStore["grantRecovery"]>[0]) =>
        innerStore.grantRecovery(input),
      recordDisclosure: (
        input: Parameters<X402BuyerSettlementStore["recordDisclosure"]>[0],
      ) => innerStore.recordDisclosure(input),
      recordOutcome: (input: Parameters<X402BuyerSettlementStore["recordOutcome"]>[0]) =>
        innerStore.recordOutcome(input),
    };
    const authenticateRecovery =
      createDacsX402WalletSpendRecoveryAuthenticatorV1({
        settlementStore: malformedFenceStore,
        owner: "x402-wallet-recovery-test",
        chainId: 84532,
        minimumConfirmations: 5,
        authorizationSearchFromBlock: 1,
        client: recoveryReader(),
        verifySignature: validSignature,
        confirmUnused: safeUnused,
      });
    const exact = {
      disposition: "settled" as const,
      evidenceHash: captured(retained).authenticationHash,
      debits: [{
        asset: retained.asset.toLowerCase(),
        purpose: "service" as const,
        amount: retained.amount,
      }],
    };
    await expect(authenticateRecovery(recoveryReservation(retained), exact))
      .resolves.toBe(false);
    expect(malformedFenceStore.isCurrent).toHaveBeenCalled();
  });

  it.each(["cancelled", "expired-unused"] as const)(
    "keeps a live wallet lease ambiguous on immediate finalized %s",
    async (terminalDisposition) => {
      const opened = await database();
      const retained = intent();
      const reservation = recoveryReservation(retained);
      const walletClock = { value: 1_000 };
      const settlementStore = clockedSettlementStore(() => walletClock.value);
      const client = terminalRecoveryReader(terminalDisposition);
      const proof = await authenticatedReconciliation(retained, client);
      if (proof.disposition !== "cancelled" &&
          proof.disposition !== "expired-unused") {
        throw new Error("expected terminal absence proof");
      }
      const authenticateRecovery =
        createDacsX402WalletSpendRecoveryAuthenticatorV1({
          settlementStore,
          owner: "x402-wallet-recovery-test",
          chainId: 84532,
          minimumConfirmations: 5,
          authorizationSearchFromBlock: 1,
          client,
          verifySignature: validSignature,
          confirmUnused: safeUnused,
        });
      const wallet = constrainedWallet(
        retained,
        authenticateRecovery,
        () => walletClock.value,
      );
      const authorizationProvider = provider(retained, [
        {
          disposition: terminalDisposition,
          reason: `authenticated-${terminalDisposition}`,
          authenticationHash: proof.authenticationHash,
        },
        {
          disposition: terminalDisposition,
          reason: `authenticated-${terminalDisposition}`,
          authenticationHash: proof.authenticationHash,
        },
      ]);
      const submitRetained = vi.fn(async () => ({
        disposition: "response" as const,
        disclosure: disclosure(),
      }));
      const track = createDacsX402BuyerPaymentTrackV1({
        database: opened,
        workerId: "buyer-payment-worker",
        settlementStore,
        authorizationProvider,
        transport: { submitRetained },
        walletSpendAuthority: wallet,
        finalityBlocks: 5,
        prepareIntent: async (_input, bind) => { await bind(unsignedScope(retained)); return retained; },
        authorizePreparedIntent: () => true,
        settlementLeaseDurationMs: 10,
        retryDelayMs: 1,
      });

      const initial = await track(operationInput());
      expect(initial).toMatchObject({
        status: "indeterminate",
        reasonCode: "effect-outcome-ambiguous",
      });
      expect(await wallet.inspect()).toMatchObject({
        activeEffects: 1,
        assets: [{ reservedWorstCaseDebit: "1000" }],
      });
      expect(opened.loadEffect(
        "payment",
        operationInput().fence.idempotencyKey,
      )).toMatchObject({ state: "reconciliation-required" });

      walletClock.value = 1_011;
      await waitPastRetry(opened, "retryAt" in initial ? initial.retryAt : undefined);
      await expect(track(operationInput())).resolves.toEqual({
        status: "operator-action",
        reasonCode: `x402-terminal-${terminalDisposition}`,
      });
      expect(await wallet.inspect()).toMatchObject({
        activeEffects: 0,
        assets: [{
          reservedWorstCaseDebit: "0",
          cumulativeSettledDebit: "0",
        }],
      });
      expect(submitRetained).toHaveBeenCalledTimes(1);
      expect(authorizationProvider.authenticate).toHaveBeenCalledTimes(2);
      await expect(wallet.reserve({
        ...reservation,
        reservationId: `x402:${"9".repeat(64)}`,
        settlementBindingHash: "9".repeat(64),
      })).resolves.toMatchObject({ status: "reserved" });
    },
  );

  it("holds an in-flight wallet reservation through live-unused recovery", async () => {
    const opened = await database();
    const retained = intent();
    const reservation = recoveryReservation(retained);
    const walletClock = { value: 1_000 };
    const innerSettlementStore = clockedSettlementStore(() => walletClock.value);
    const settlementClaims: unknown[] = [];
    const settlementStore: X402BuyerSettlementStore = Object.freeze({
      ...innerSettlementStore,
      async claim(input: Parameters<X402BuyerSettlementStore["claim"]>[0]) {
        const claimed = await innerSettlementStore.claim(input);
        settlementClaims.push(claimed);
        return claimed;
      },
    });
    const liveUnusedHash = await authenticatedUnusedHash(
      retained,
      recoveryReader({ used: false }),
    );
    const authenticateRecovery =
      createDacsX402WalletSpendRecoveryAuthenticatorV1({
        settlementStore,
        owner: "x402-wallet-recovery-test",
        chainId: 84532,
        minimumConfirmations: 5,
        authorizationSearchFromBlock: 1,
        client: recoveryReader(),
        verifySignature: validSignature,
        confirmUnused: safeUnused,
      });
    const wallet = constrainedWallet(
      retained,
      authenticateRecovery,
      () => walletClock.value,
    );
    const authorizationProvider = provider(retained, [
      { disposition: "indeterminate", reason: "chain-read-unavailable" },
      {
        disposition: "unused",
        reason: "authenticated-unused-and-replay-safe",
        authenticationHash: liveUnusedHash,
      },
      { disposition: "settled-same", settlement: captured(retained) },
    ]);
    const submitRetained = vi.fn(async () => ({
      disposition: "response" as const,
      disclosure: disclosure(),
    }));
    const track = createDacsX402BuyerPaymentTrackV1({
      database: opened,
      workerId: "buyer-payment-worker",
      settlementStore,
      authorizationProvider,
      transport: { submitRetained },
      walletSpendAuthority: wallet,
      finalityBlocks: 5,
      prepareIntent: async (_input, bind) => { await bind(unsignedScope(retained)); return retained; },
      authorizePreparedIntent: () => true,
      settlementLeaseDurationMs: 10,
      retryDelayMs: 1,
    });

    const initial = await track(operationInput());
    expect(initial).toMatchObject({
      status: "indeterminate",
      reasonCode: "x402-chain-read-unavailable",
    });
    expect(await wallet.inspect()).toMatchObject({
      activeEffects: 1,
      assets: [{ reservedWorstCaseDebit: "1000" }],
    });
    expect(settlementClaims).toEqual([
      expect.objectContaining({
        status: "acquired",
        lease: expect.objectContaining({
          generation: 1,
          stage: "fresh",
          expiresAt: 1_010,
        }),
      }),
    ]);

    walletClock.value = 1_011;
    await waitPastRetry(opened, "retryAt" in initial ? initial.retryAt : undefined);
    const liveUnused = await track(operationInput());
    expect(liveUnused).toMatchObject({
      status: "indeterminate",
      reasonCode: "x402-live-unused-wallet-reservation-held",
    });
    expect(await wallet.inspect()).toMatchObject({
      activeEffects: 1,
      assets: [{ reservedWorstCaseDebit: "1000" }],
    });

    await expect(wallet.reserve({
      ...reservation,
      reservationId: `x402:${"9".repeat(64)}`,
      settlementBindingHash: "9".repeat(64),
    })).resolves.toMatchObject({
      status: "denied",
      reason: "concurrency-limit",
    });

    await waitPastRetry(
      opened,
      "retryAt" in liveUnused ? liveUnused.retryAt : undefined,
    );
    await expect(track(operationInput())).resolves.toMatchObject({
      status: "final",
      authenticationHash: captured(retained).authenticationHash,
    });
    expect(await wallet.inspect()).toMatchObject({
      activeEffects: 0,
      assets: [{
        reservedWorstCaseDebit: "0",
        cumulativeSettledDebit: "1000",
      }],
    });
    expect(settlementClaims).toEqual([
      expect.objectContaining({
        status: "acquired",
        lease: expect.objectContaining({
          generation: 1,
          stage: "fresh",
          expiresAt: 1_010,
        }),
      }),
      expect.objectContaining({
        status: "acquired",
        lease: expect.objectContaining({
          generation: 2,
          stage: "reconcile",
          expiresAt: 1_021,
        }),
      }),
      expect.objectContaining({ status: "captured" }),
    ]);
    expect(submitRetained).toHaveBeenCalledTimes(1);
  });

  it.each(["cancelled", "expired-unused"] as const)(
    "releases wallet budget for finalized %s proof and makes the effect terminal",
    async (terminalDisposition) => {
      const opened = await database();
      const retained = intent();
      const reservation = recoveryReservation(retained);
      const walletClock = { value: 1_000 };
      const settlementStore = clockedSettlementStore(() => walletClock.value);
      const client = terminalRecoveryReader(terminalDisposition);
      const proof = await authenticatedReconciliation(retained, client);
      if (proof.disposition !== "cancelled" &&
          proof.disposition !== "expired-unused") {
        throw new Error("expected terminal absence proof");
      }
      expect(proof.disposition).toBe(terminalDisposition);
      const authenticateRecovery =
        createDacsX402WalletSpendRecoveryAuthenticatorV1({
          settlementStore,
          owner: "x402-wallet-recovery-test",
          chainId: 84532,
          minimumConfirmations: 5,
          authorizationSearchFromBlock: 1,
          client,
          verifySignature: validSignature,
          confirmUnused: safeUnused,
        });
      const wallet = constrainedWallet(
        retained,
        authenticateRecovery,
        () => walletClock.value,
      );
      const authorizationProvider = provider(retained, [
        { disposition: "indeterminate", reason: "chain-read-unavailable" },
        {
          disposition: terminalDisposition,
          reason: `authenticated-${terminalDisposition}`,
          authenticationHash: proof.authenticationHash,
        },
      ]);
      const submitRetained = vi.fn(async () => ({
        disposition: "response" as const,
        disclosure: disclosure(),
      }));
      const track = createDacsX402BuyerPaymentTrackV1({
        database: opened,
        workerId: "buyer-payment-worker",
        settlementStore,
        authorizationProvider,
        transport: { submitRetained },
        walletSpendAuthority: wallet,
        finalityBlocks: 5,
        prepareIntent: async (_input, bind) => { await bind(unsignedScope(retained)); return retained; },
        authorizePreparedIntent: () => true,
        settlementLeaseDurationMs: 10,
        retryDelayMs: 1,
      });

      const initial = await track(operationInput());
      expect(initial).toMatchObject({
        status: "indeterminate",
      });
      walletClock.value = 1_011;
      await waitPastRetry(opened, "retryAt" in initial ? initial.retryAt : undefined);
      await expect(track(operationInput())).resolves.toEqual({
        status: "operator-action",
        reasonCode: `x402-terminal-${terminalDisposition}`,
      });
      expect(await wallet.inspect()).toMatchObject({
        activeEffects: 0,
        assets: [{
          reservedWorstCaseDebit: "0",
          cumulativeSettledDebit: "0",
        }],
      });
      await expect(wallet.reserve({
        ...reservation,
        reservationId: `x402:${"9".repeat(64)}`,
        settlementBindingHash: "9".repeat(64),
      })).resolves.toMatchObject({ status: "reserved" });
      await expect(track(operationInput())).resolves.toEqual({
        status: "operator-action",
        reasonCode: `x402-terminal-${terminalDisposition}`,
      });
      expect(authorizationProvider.authenticate).toHaveBeenCalledTimes(2);
      expect(submitRetained).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["cancelled", "expired-unused"] as const)(
    "authenticates only exact finalized %s as terminal wallet absence",
    async (terminalDisposition) => {
      const retained = intent();
      const reservation = recoveryReservation(retained);
      const settlementStore = createInMemoryX402BuyerSettlementStore();
      await retainRecoveryIntent(settlementStore, retained);
      const owner = "x402-wallet-recovery-test";
      const client = terminalRecoveryReader(terminalDisposition);
      const authenticateRecovery =
        createDacsX402WalletSpendRecoveryAuthenticatorV1({
          settlementStore,
          owner,
          chainId: 84532,
          minimumConfirmations: 5,
          authorizationSearchFromBlock: 1,
          client,
          verifySignature: validSignature,
          confirmUnused: safeUnused,
        });
      const authenticateLiveUnused =
        createDacsX402WalletSpendRecoveryAuthenticatorV1({
          settlementStore,
          owner,
          chainId: 84532,
          minimumConfirmations: 5,
          authorizationSearchFromBlock: 1,
          client: recoveryReader({ used: false }),
          verifySignature: validSignature,
          confirmUnused: safeUnused,
        });
      const now = { value: 1_000 };
      const wallet = constrainedWallet(retained, authenticateRecovery, () => now.value);
      const claim = await wallet.reserve(reservation);
      if (claim.status !== "reserved") throw new Error("expected wallet reservation");
      await claim.permit.beginEffect();
      now.value = 1_011;

      const liveUnusedHash = await authenticatedUnusedHash(
        retained,
        recoveryReader({ used: false }),
      );
      await expect(authenticateLiveUnused(reservation, {
        disposition: "terminal-absent",
        evidenceHash: liveUnusedHash,
      })).resolves.toBe(false);

      const staleProof = await authenticatedReconciliation(
        retained,
        terminalRecoveryReader(terminalDisposition, { headBlock: 109 }),
      );
      if (staleProof.disposition !== "cancelled" &&
          staleProof.disposition !== "expired-unused") {
        throw new Error("expected stale terminal absence proof");
      }
      await expect(wallet.reconcile(reservation, {
        disposition: "terminal-absent",
        evidenceHash: staleProof.authenticationHash,
      })).rejects.toThrow(/authentication failed/);
      await expect(wallet.reconcile(reservation, {
        disposition: "terminal-absent",
        evidenceHash: "9".repeat(64),
      })).rejects.toThrow(/authentication failed/);
      expect((await wallet.inspect()).activeEffects).toBe(1);

      const exactProof = await authenticatedReconciliation(retained, client);
      if (exactProof.disposition !== "cancelled" &&
          exactProof.disposition !== "expired-unused") {
        throw new Error("expected exact terminal absence proof");
      }
      expect(exactProof.disposition).toBe(terminalDisposition);
      await expect(wallet.reconcile(reservation, {
        disposition: "terminal-absent",
        evidenceHash: exactProof.authenticationHash,
      })).resolves.toBe("released");
      expect((await wallet.inspect()).activeEffects).toBe(0);
    },
  );
});
