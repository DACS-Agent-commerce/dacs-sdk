/**
 * Offline boundary coverage for the settlement rails.
 *
 * Every case calls an exported function from src/rails and stays on the
 * injected-client side of the network. Amount, key, receipt, chain, and
 * corrupt-state failures must close before a second effect is authorized.
 */
import { describe, expect, test } from "vitest";

import { canonicalize, sha256Hex } from "../../src/canonical/index.js";
import { CounterpartyError, DacsError } from "../../src/errors.js";
import type { SettleRequest, SettleResult } from "../../src/agent/runSessionCore.js";
import {
  admitAp2MandateChain,
  advanceAp2Settlement,
  ap2CheckoutSignaturePolicy,
  ap2RegistrationEligibility,
  deriveAp2IdempotencyKey,
  deriveAp2TransactionId,
  evaluateAp2TransactionBinding,
  type Ap2BindingStore,
  type Ap2CapturedSettlement,
  type Ap2ProviderAdapter,
  type Ap2SettlementIntent,
  type Ap2VerifiedCheckoutMandate,
  type Ap2VerifiedPaymentMandate,
} from "../../src/rails/ap2.js";
import {
  assertStripeAp2CredentialsAreSplit,
  createStripeAp2Integration,
  stripeAp2ProviderStatusUrl,
} from "../../src/rails/ap2Stripe.js";
import {
  demosAddressFromClaim,
  normalizeDemosNativeAddress,
} from "../../src/rails/demosAddress.js";
import {
  DEMOS_TRANSACTION_RECORD_MAX_BYTES,
  readBoundedDemosJson,
  readDemosTransactionRecord,
} from "../../src/rails/demosRpc.js";
import {
  ERC20_TRANSFER_EVENT_TOPIC,
  verifyEvmTransferFinality,
  type EvmTransferFinalityClient,
} from "../../src/rails/evmTransferFinality.js";
import {
  evmErc20SettleCore,
  type EvmTransferClient,
} from "../../src/rails/evmErc20.js";
import {
  createIdempotencyStore,
  createInMemorySettlementLog,
  settlementBindingHash,
  settlementKey,
  type SettlementBinding,
  type SettlementLog,
} from "../../src/rails/idempotency.js";
import {
  createPayD402Rail,
  payD402Settle,
  payD402SettleCore,
  termsMatchD402,
  type D402ClientLike,
  type PayD402Rail,
} from "../../src/rails/payD402.js";
import {
  PayDemIncludedNonceVisibilityError,
  createPayDemRail,
  observeDemosExecutionByHash,
  payDemSettle,
  payDemSettleCore,
  type DemosNativeClient,
  type PayDemRail,
} from "../../src/rails/payDem.js";
import {
  advanceSolanaSplSettlement,
  createSolanaSplSettlementIntent,
  solanaSplSettlementKey,
  type SolanaSplAdapter,
  type SolanaSplSettlementAuthority,
  type SolanaSplSettlementIntent,
  type SolanaSplSettlementStore,
} from "../../src/rails/solanaSpl.js";
import {
  createInMemoryWalletSpendStateStore,
  createWalletSpendAuthorityV1,
  executeWalletSpendEffectV1,
  validateWalletSpendAuthorityOperationV1,
  validateWalletSpendStateV1,
  type WalletSpendPolicyV1,
  type WalletSpendReservationV1,
  type WalletSpendStateV1,
  type WalletSpendStoredReservationV1,
} from "../../src/rails/walletSpendAuthority.js";
import { termsMatch, x402SettleCore, type X402ClientLike, type X402SettleCoreDeps } from "../../src/rails/x402.js";
import {
  assertX402BuyerSettlementIntent,
  createX402BuyerSettlementIntent,
  x402BuyerSettlementKey,
  type X402BuyerSettlementIntentDraft,
} from "../../src/rails/x402BuyerSettlement.js";
import {
  assertDacsPublicHttpsUrlV1,
  snapshotX402OutboundTransportPolicyV1,
} from "../../src/rails/x402Outbound.js";
import {
  x402PaywallFulfilmentKey,
  x402PaywallSettlementKey,
} from "../../src/rails/x402Paywall.js";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const HASH_C = "c".repeat(64);
const EVM_PAYER = `0x${"11".repeat(20)}`;
const EVM_PAYEE = `0x${"22".repeat(20)}`;
const EVM_TOKEN = `0x${"33".repeat(20)}`;
const TX_HASH = `0x${"ab".repeat(32)}`;
const BLOCK_HASH = `0x${"bb".repeat(32)}`;
const PARENT_HASH = `0x${"cc".repeat(32)}`;
const SELLER_HEX = "ab".repeat(32);
const PAYER_HEX = "cd".repeat(32);
const SELLER_CLAIM = `did:demos:agent:${SELLER_HEX}`;
const CHECKOUT_JWS = "e30.e30.e30";
const SPL_PAYER = "1".repeat(32);
const SPL_PAYEE = `${"1".repeat(31)}2`;
const SPL_MINT = `${"1".repeat(31)}3`;
const SPL_SIGNATURE = "1".repeat(64);
const OVERFLOW_PHASE = Number.MAX_SAFE_INTEGER + 1;
const OVERFLOW_CHAIN = `eip155:${BigInt(Number.MAX_SAFE_INTEGER) + 1n}`;

function settlementBinding(
  override: Partial<SettlementBinding> = {},
): Readonly<SettlementBinding> {
  return Object.freeze({
    bindingVersion: "1",
    railId: "evm-erc20-usdc",
    jobId: "job-edge",
    phaseIndex: 0,
    phase: "pay-evm-erc20",
    amount: "1000000",
    agreementAsset: "USDC",
    settlementAsset: EVM_TOKEN,
    payer: EVM_PAYER,
    payee: EVM_PAYEE,
    network: "eip155:84532",
    finality: Object.freeze({ model: "block-depth", finalityBlocks: 12 }),
    ...override,
  });
}

function settled(txHash = TX_HASH): SettleResult {
  return {
    ok: true,
    txHash,
    chainId: "eip155:84532",
    payer: EVM_PAYER,
    payee: EVM_PAYEE,
    finality: { model: "block-depth", finalityBlocks: 12 },
  };
}

function spendPolicy(
  override: Partial<WalletSpendPolicyV1> = {},
): WalletSpendPolicyV1 {
  return {
    policyVersion: "1",
    policyId: "edge-policy",
    wallet: "wallet-edge",
    chainId: "demos:testnet",
    maximumConcurrentEffects: 1,
    maximumRetainedReservations: 4,
    assets: [{
      asset: "DEM-OS",
      maximumPerOrderDebit: "120",
      maximumNetworkFeeDebit: "20",
      minimumReserve: "100",
      rollingWindowMs: 86_400_000,
      maximumRollingEffects: 2,
      maximumRollingDebit: "300",
      maximumCumulativeDebit: "1000",
      maximumCounterpartyDebit: "250",
    }],
    ...override,
  };
}

function spendReservation(
  override: Partial<WalletSpendReservationV1> = {},
): WalletSpendReservationV1 {
  return {
    reservationVersion: "1",
    reservationId: "reservation-edge",
    jobId: "job-edge",
    phaseIndex: 0,
    phase: "pay-dem",
    agreementHash: HASH_A,
    settlementBindingHash: HASH_C,
    railId: "pay-dem",
    railDefinitionHash: HASH_B,
    wallet: "wallet-edge",
    chainId: "demos:testnet",
    payee: "seller-edge",
    finality: { model: "bft-final" },
    debits: [{
      asset: "DEM-OS",
      purpose: "service",
      expectedAmount: "100",
      maximumAmount: "100",
    }],
    ...override,
  };
}

function walletHash(reservation: WalletSpendReservationV1): string {
  return sha256Hex(`dacs-wallet-spend-reservation:v1:${canonicalize(reservation)}`);
}

function policyHash(policy: WalletSpendPolicyV1): string {
  return sha256Hex(`dacs-wallet-spend-policy:v1:${canonicalize(policy)}`);
}

function storedReservation(
  reservation: WalletSpendReservationV1,
  override: Partial<WalletSpendStoredReservationV1> = {},
): WalletSpendStoredReservationV1 {
  return {
    reservationId: reservation.reservationId,
    bindingHash: walletHash(reservation),
    reservation,
    stage: "reserved",
    generation: 1,
    owner: "worker-edge",
    leaseExpiresAt: 5_000,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...override,
  };
}

function emptyWalletState(policy: WalletSpendPolicyV1): WalletSpendStateV1 {
  return {
    stateVersion: 1,
    policyHash: policyHash(policy),
    generation: 0,
    reservations: [],
    totals: [],
    rollingEvents: [],
  };
}

function payDemRequest(override: Partial<SettleRequest> = {}): SettleRequest {
  return {
    rail: "pay-dem",
    phase: "pay-dem",
    amount: "1",
    asset: "DEM",
    payee: SELLER_CLAIM,
    expectedPayee: SELLER_CLAIM,
    jobId: "job-edge",
    phaseIndex: 0,
    ...override,
  };
}

function offlinePayDemRail(): PayDemRail & { calls: number } {
  const rail: PayDemRail & { calls: number } = {
    address: PAYER_HEX,
    calls: 0,
    async settle() {
      rail.calls += 1;
      throw new Error("pay-dem rail settle must not run");
    },
  };
  return rail;
}

function splAuthority(
  override: Partial<SolanaSplSettlementAuthority> = {},
): SolanaSplSettlementAuthority {
  return {
    jobId: "job-edge",
    phaseIndex: 0,
    railId: "solana-devnet-usdc",
    railDescriptorHash: HASH_A,
    agreementHash: HASH_B,
    assetKind: "spl",
    cluster: "devnet",
    payer: SPL_PAYER,
    payee: SPL_PAYEE,
    mint: SPL_MINT,
    assetSymbol: "USDC",
    amount: "1.25",
    currency: "USDC",
    tokenDecimals: 6,
    ...override,
  };
}

function idleSplAdapter(): SolanaSplAdapter & { calls: number } {
  const adapter: SolanaSplAdapter & { calls: number } = {
    calls: 0,
    async preflight() {
      adapter.calls += 1;
      throw new Error("solana preflight must not run");
    },
    async prepareSignedTransfer() {
      adapter.calls += 1;
      throw new Error("solana prepare must not run");
    },
    async broadcastRetained() {
      adapter.calls += 1;
      throw new Error("solana broadcast must not run");
    },
    async reconcile() {
      adapter.calls += 1;
      throw new Error("solana reconcile must not run");
    },
  };
  return adapter;
}

function splStore(claim: Awaited<ReturnType<SolanaSplSettlementStore["claim"]>>): SolanaSplSettlementStore {
  return {
    async claim() {
      return claim;
    },
    async isCurrent() {
      return false;
    },
    async recordAttempt() {
      return { status: "corrupt", reason: "unused" };
    },
    async markAttemptExpired() {
      return { status: "corrupt", reason: "unused" };
    },
    async recordSettlement() {
      return { status: "corrupt", reason: "unused" };
    },
  };
}

const AP2_CAPABILITIES = Object.freeze({
  createCredential: true,
  statusOnlyCredential: true,
  credentialsDistinct: true,
  createCredentialRelayed: false,
  providerMetadataWritable: true,
  providerMetadataReadable: true,
  providerIdempotencyKeys: true,
});

function ap2Provider(submit: Ap2ProviderAdapter["submit"]): Ap2ProviderAdapter {
  return {
    capabilities: AP2_CAPABILITIES,
    submit,
    async readAttestedStatus() {
      throw new Error("ap2 status must not run");
    },
  };
}

function addressTopic(address: string): string {
  return `0x${address.slice(2).padStart(64, "0")}`;
}

function uintWord(amount: bigint): string {
  return `0x${amount.toString(16).padStart(64, "0")}`;
}

function finalityClient(
  receipt: unknown,
  blocks: ReadonlyMap<bigint, unknown> = new Map(),
  chainId = 84532,
): EvmTransferFinalityClient & { waits: number; receipts: number; blocksRead: number } {
  const client = {
    waits: 0,
    receipts: 0,
    blocksRead: 0,
    async getChainId() {
      return chainId;
    },
    async waitForTransactionReceipt() {
      client.waits += 1;
      return undefined;
    },
    async getTransactionReceipt() {
      client.receipts += 1;
      return receipt;
    },
    async getBlock(input: Readonly<{ blockNumber: bigint }>) {
      client.blocksRead += 1;
      return blocks.get(input.blockNumber);
    },
  };
  return client;
}

function transferLog(amount: bigint, override: Record<string, unknown> = {}) {
  return {
    address: EVM_TOKEN,
    topics: [
      ERC20_TRANSFER_EVENT_TOPIC,
      addressTopic(EVM_PAYER),
      addressTopic(EVM_PAYEE),
    ],
    data: uintWord(amount),
    transactionHash: TX_HASH,
    blockNumber: 10n,
    blockHash: BLOCK_HASH,
    logIndex: 0,
    ...override,
  };
}

function successReceipt(logs: readonly unknown[]) {
  return {
    transactionHash: TX_HASH,
    blockNumber: 10n,
    blockHash: BLOCK_HASH,
    status: "success" as const,
    logs,
  };
}

function canonicalBlock(number: bigint, hash: string, parentHash: string, timestamp: bigint) {
  return { number, hash, parentHash, timestamp };
}

function buyerDraft(
  override: Partial<X402BuyerSettlementIntentDraft> = {},
): X402BuyerSettlementIntentDraft {
  return {
    jobId: "job-edge",
    phaseIndex: 0,
    railId: "x402-usdc",
    railVersion: "1",
    railDescriptorHash: HASH_A,
    agreementHash: HASH_B,
    termsHash: HASH_C,
    sessionBindingHash: "d".repeat(64),
    network: "eip155:84532",
    payer: EVM_PAYER,
    payee: EVM_PAYEE,
    asset: EVM_TOKEN,
    amount: "1000000",
    httpResource: "https://seller.example/resource",
    method: "GET",
    chosenRequirements: {
      scheme: "exact",
      network: "eip155:84532",
      amount: "1000000",
      asset: EVM_TOKEN,
      payTo: EVM_PAYEE,
      maxTimeoutSeconds: 60,
      extra: {},
    },
    signedPaymentPayload: {},
    paymentHeader: { name: "PAYMENT-SIGNATURE", value: "e30=" },
    authorizationNonce: `0x${"ab".repeat(32)}`,
    ...override,
  };
}

describe("idempotency journal boundaries", () => {
  test("rejects unsafe keys before a binding can be hashed", () => {
    expect(settlementKey("evm-erc20-usdc", "job-edge", 0)).toBe("evm-erc20-usdc:job-edge:0");
    expect(settlementKey("evm-erc20-usdc", "job-edge", Number.MAX_SAFE_INTEGER))
      .toBe(`evm-erc20-usdc:job-edge:${Number.MAX_SAFE_INTEGER}`);
    expect(() => settlementKey("evm-erc20-usdc", "job:edge", 0)).toThrow(/colon-free/);
    expect(() => settlementKey("evm-erc20-usdc", "job-edge", -1)).toThrow(/non-negative/);
    expect(() => settlementKey("evm-erc20-usdc", "job-edge", -0)).toThrow(/non-negative/);
    expect(() => settlementKey("evm-erc20-usdc", "job-edge", OVERFLOW_PHASE)).toThrow(/non-negative/);
    expect(() => settlementKey("evm-erc20-usdc", "e\u0301", 0)).toThrow(/NFC/);
    expect(() => settlementBindingHash(settlementBinding({ phaseIndex: -1 }))).toThrow(/phase index/);
    expect(() => settlementBindingHash(settlementBinding({ jobId: "job:edge" }))).toThrow(/colon-free/);
    expect(() => settlementBindingHash(settlementBinding({
      finality: { model: "block-depth", finalityBlocks: 0 },
    }))).toThrow(/finalityBlocks must be positive/);
    expect(() => settlementBindingHash(settlementBinding({
      extra: true,
    } as Partial<SettlementBinding>))).toThrow(/invalid shape/);
  });

  test("a duplicate key under changed amount, asset, or chain conflicts and does not resubmit", async () => {
    const log = createInMemorySettlementLog();
    const store = createIdempotencyStore(log, {
      owner: "worker-edge",
      leaseDurationMs: 1_000,
      now: () => 1_000,
    });
    const key = settlementKey("evm-erc20-usdc", "job-edge", 0);
    let submits = 0;
    const submit = async () => {
      submits += 1;
      return settled();
    };
    await expect(store.once(key, settlementBinding(), submit)).resolves.toMatchObject({
      ok: true,
      txHash: TX_HASH,
    });
    await expect(store.once(key, settlementBinding({ amount: "0" }), submit))
      .rejects.toThrow(/different terms/);
    await expect(store.once(key, settlementBinding({ agreementAsset: "USDT" }), submit))
      .rejects.toThrow(/different terms/);
    await expect(store.once(key, settlementBinding({ network: "eip155:1" }), submit))
      .rejects.toThrow(/different terms/);
    await expect(store.once(key, settlementBinding(), submit)).resolves.toMatchObject({
      txHash: TX_HASH,
    });
    expect(submits).toBe(1);
    expect(settlementBindingHash(settlementBinding({ amount: "0" })))
      .not.toBe(settlementBindingHash(settlementBinding()));
  });

  test("an in-flight key rejects a concurrent binding change before the second submit", async () => {
    const store = createIdempotencyStore(createInMemorySettlementLog(), {
      owner: "worker-edge",
      leaseDurationMs: 1_000,
      now: () => 1_000,
    });
    const key = settlementKey("evm-erc20-usdc", "job-edge", 0);
    let release!: (result: SettleResult) => void;
    const gate = new Promise<SettleResult>((resolve) => {
      release = resolve;
    });
    let secondSubmits = 0;
    const first = store.once(key, settlementBinding(), async () => gate);
    const second = store.once(key, settlementBinding({ amount: "999" }), async () => {
      secondSubmits += 1;
      return settled("0xsecond");
    });
    await expect(second).rejects.toThrow(/different terms/);
    release(settled());
    await expect(first).resolves.toMatchObject({ txHash: TX_HASH });
    expect(secondSubmits).toBe(0);
  });

  test("refuses to record a blank, mismatched, or finality-free receipt", async () => {
    const cases: Array<readonly [string, SettleResult, RegExp]> = [
      ["blank hash", { ...settled(), txHash: "   " }, /transaction identity and finality/],
      ["missing hash", { ...settled(), txHash: "" }, /transaction identity and finality/],
      ["wrong chain", { ...settled(), chainId: "eip155:1" }, /network or parties/],
      ["wrong payer", { ...settled(), payer: EVM_PAYEE }, /network or parties/],
      ["missing finality", (() => {
        const { finality: _finality, ...withoutFinality } = settled();
        return withoutFinality;
      })(), /transaction identity and finality/],
    ];
    for (const [label, result, message] of cases) {
      const store = createIdempotencyStore(createInMemorySettlementLog(), {
        owner: "worker-edge",
        leaseDurationMs: 1_000,
        now: () => 1_000,
      });
      const key = settlementKey("evm-erc20-usdc", "job-edge", 0);
      let submits = 0;
      await expect(store.once(key, settlementBinding(), async () => {
        submits += 1;
        return result;
      }), label).rejects.toThrow(message);
      await expect(store.once(key, settlementBinding(), async () => settled()), label)
        .rejects.toThrow(/unresolved|double-pay/);
      expect(submits, label).toBe(1);
    }
  });

  test("a not-invoked receipt that still names a transaction is rejected", async () => {
    const store = createIdempotencyStore(createInMemorySettlementLog(), {
      owner: "worker-edge",
      leaseDurationMs: 1_000,
      now: () => 1_000,
    });
    await expect(store.once(
      settlementKey("evm-erc20-usdc", "job-edge", 0),
      settlementBinding(),
      async () => ({
        disposition: "not-invoked" as const,
        result: {
          ok: false,
          txHash: TX_HASH,
          chainId: "eip155:84532",
          payer: EVM_PAYER,
          payee: EVM_PAYEE,
        },
      }),
    )).rejects.toThrow(/cannot claim success or transaction identity/);
  });

  test("fails closed on a corrupt claim, a bad clock, and a key that does not match its binding", async () => {
    const corrupt: SettlementLog = {
      async readOutcome() {
        return null;
      },
      async claimIntent() {
        return { status: "outcome", outcome: { bindingHash: "zz", result: { ok: true } } } as never;
      },
      async isCurrent() {
        return true;
      },
      async grantRecovery() {
        return { status: "stale" };
      },
      async putOutcome() {
        return { status: "stale" };
      },
      async releaseIntent() {
        return "stale";
      },
    };
    let submits = 0;
    await expect(createIdempotencyStore(corrupt, {
      owner: "worker-edge",
      leaseDurationMs: 1_000,
      now: () => 1_000,
    }).once(settlementKey("evm-erc20-usdc", "job-edge", 0), settlementBinding(), async () => {
      submits += 1;
      return settled();
    })).rejects.toThrow(/invalid shape/);
    expect(submits).toBe(0);

    await expect(createIdempotencyStore(createInMemorySettlementLog(), {
      owner: "worker-edge",
      leaseDurationMs: 1_000,
      now: () => -1,
    }).once(settlementKey("evm-erc20-usdc", "job-edge", 0), settlementBinding(), async () => settled()))
      .rejects.toThrow(/invalid timestamp/);
    await expect(createIdempotencyStore(createInMemorySettlementLog(), {
      owner: "worker-edge",
      leaseDurationMs: 1_000,
      now: () => Number.MAX_SAFE_INTEGER,
    }).once(settlementKey("evm-erc20-usdc", "job-edge", 0), settlementBinding(), async () => settled()))
      .rejects.toThrow(/invalid timestamp/);
    expect(() => createIdempotencyStore(createInMemorySettlementLog(), {
      owner: "worker-edge",
      leaseDurationMs: 0,
      now: () => 1_000,
    })).toThrow(/lease options are invalid/);

    const key = settlementKey("evm-erc20-usdc", "job-edge", 0);
    await expect(createIdempotencyStore().once(
      key,
      settlementBinding({ phaseIndex: 1 }),
      async () => settled(),
    )).rejects.toThrow(/does not match its idempotency key/);
    await expect(createIdempotencyStore().readOutcome!(
      key,
      settlementBinding({ jobId: "other-job" }),
    )).rejects.toThrow(/does not match its idempotency key/);
  });
});

describe("wallet spend authority boundaries", () => {
  test("rejects zero, negative, non-canonical, and overflowing reservation amounts", () => {
    const policy = spendPolicy();
    const reject = (reservation: WalletSpendReservationV1, message: RegExp) => {
      expect(() => validateWalletSpendAuthorityOperationV1(policy, "reserve", {
        reservation,
        options: {},
      })).toThrow(message);
    };
    reject(spendReservation({
      debits: [{ asset: "DEM-OS", purpose: "service", expectedAmount: "0", maximumAmount: "0" }],
    }), /must be positive/);
    reject(spendReservation({
      debits: [{ asset: "DEM-OS", purpose: "service", expectedAmount: "-1", maximumAmount: "100" }],
    }), /canonical non-negative integer/);
    reject(spendReservation({
      debits: [{ asset: "DEM-OS", purpose: "service", expectedAmount: "01", maximumAmount: "100" }],
    }), /canonical non-negative integer/);
    reject(spendReservation({
      debits: [{ asset: "DEM-OS", purpose: "service", expectedAmount: "1.5", maximumAmount: "100" }],
    }), /canonical non-negative integer/);
    reject(spendReservation({ phaseIndex: -0 }), /stable canonical JSON|safe integer/);
    reject(spendReservation({ phaseIndex: OVERFLOW_PHASE }), /safe integer|stable canonical JSON/);
    reject(spendReservation({ chainId: "eip155:1" }), /shape or scope/);
    reject(spendReservation({
      debits: [{ asset: "USDC", purpose: "service", expectedAmount: "100", maximumAmount: "100" }],
    }), /outside policy/);
    expect(() => validateWalletSpendAuthorityOperationV1(policy, "inspect", { extra: true }))
      .toThrow(/inspect payload is invalid/);
    expect(() => validateWalletSpendAuthorityOperationV1(policy, "inspect", {}))
      .not.toThrow();
    expect(() => validateWalletSpendAuthorityOperationV1(policy, "reserve", null))
      .toThrow(/payload is invalid/);
  });

  test("fails closed on corrupt retained state and denies a debit past the per-order ceiling", async () => {
    const policy = spendPolicy();
    expect(validateWalletSpendStateV1(emptyWalletState(policy), policy)).toMatchObject({
      stateVersion: 1,
      generation: 0,
      reservations: [],
    });
    expect(() => validateWalletSpendStateV1({
      ...emptyWalletState(policy),
      stateVersion: 2 as never,
    }, policy)).toThrow(/corrupt or belongs to another policy/);
    expect(() => validateWalletSpendStateV1({
      ...emptyWalletState(policy),
      policyHash: HASH_A,
    }, policy)).toThrow(/corrupt or belongs to another policy/);
    expect(() => validateWalletSpendStateV1({
      ...emptyWalletState(policy),
      totals: [{ asset: "USDC", cumulativeDebit: "0", counterpartyDebits: {} }],
    }, policy)).toThrow(/duplicate or unknown totals/);
    expect(() => validateWalletSpendStateV1({
      ...emptyWalletState(policy),
      totals: [{ asset: "DEM-OS", cumulativeDebit: "5", counterpartyDebits: {} }],
    }, policy)).toThrow(/do not match retained settlements/);

    const reservation = spendReservation();
    const row = storedReservation(reservation);
    expect(() => validateWalletSpendStateV1({
      ...emptyWalletState(policy),
      generation: 1,
      reservations: [row, { ...row }],
    }, policy)).toThrow(/duplicate reservations/);
    expect(() => validateWalletSpendStateV1({
      ...emptyWalletState(policy),
      generation: 1,
      reservations: [{ ...row, generation: 2 }],
    }, policy)).toThrow(/from the future/);

    const wallet = createWalletSpendAuthorityV1(policy, {
      store: createInMemoryWalletSpendStateStore(),
      readBalance: async () => "1000",
      authenticateRecovery: async () => false,
      now: () => 1_000,
      owner: "worker-edge",
      leaseDurationMs: 100,
    });
    let effects = 0;
    await expect(executeWalletSpendEffectV1({
      authority: wallet,
      reservation: spendReservation({
        debits: [{
          asset: "DEM-OS",
          purpose: "service",
          expectedAmount: "121",
          maximumAmount: "121",
        }],
      }),
      async effect() {
        effects += 1;
        return "sent";
      },
      async settlement() {
        throw new Error("settlement projection must not run");
      },
    })).resolves.toEqual({ status: "denied", reason: "per-order-limit" });
    expect(effects).toBe(0);

    const starved = createWalletSpendAuthorityV1(policy, {
      store: createInMemoryWalletSpendStateStore(),
      readBalance: async () => "-1",
      authenticateRecovery: async () => false,
      now: () => 1_000,
      owner: "worker-edge",
      leaseDurationMs: 100,
    });
    await expect(starved.reserve(spendReservation())).resolves.toEqual({
      status: "denied",
      reason: "balance-unavailable",
    });
    const zeroBalance = createWalletSpendAuthorityV1(policy, {
      store: createInMemoryWalletSpendStateStore(),
      readBalance: async () => "0",
      authenticateRecovery: async () => false,
      now: () => 1_000,
      owner: "worker-edge",
      leaseDurationMs: 100,
    });
    await expect(zeroBalance.reserve(spendReservation())).resolves.toEqual({
      status: "denied",
      reason: "insufficient-reserve",
    });

    const shared = createWalletSpendAuthorityV1(policy, {
      store: createInMemoryWalletSpendStateStore(),
      readBalance: async () => "1000",
      authenticateRecovery: async () => false,
      now: () => 1_000,
      owner: "worker-edge",
      leaseDurationMs: 100,
    });
    await expect(shared.reserve(spendReservation())).resolves.toMatchObject({ status: "reserved" });
    await expect(shared.reserve(spendReservation({ payee: "other-seller" }))).resolves.toMatchObject({
      status: "conflict",
    });
  });
});

describe("pay-dem offline failure boundaries", () => {
  test("rejects non-positive, signed, and over-precise DEM amounts before any rail call", async () => {
    const rail = offlinePayDemRail();
    const settle = payDemSettle(rail);
    await expect(settle(payDemRequest({ amount: "0" }))).rejects.toThrow(/amount must be > 0/);
    await expect(settle(payDemRequest({ amount: "0.000000000" }))).rejects.toThrow(/amount must be > 0/);
    await expect(settle(payDemRequest({ amount: "-1" }))).rejects.toThrow(/invalid decimal/);
    await expect(settle(payDemRequest({ amount: "1e9" }))).rejects.toThrow(/invalid decimal/);
    await expect(settle(payDemRequest({ amount: "0.0000000001" }))).rejects.toThrow(/more precision/);
    await expect(settle(payDemRequest({ asset: "USDC" }))).rejects.toThrow(/DEM only/);
    await expect(settle(payDemRequest({ phase: "pay-x402" }))).rejects.toThrow(/phase "pay-dem"/);
    await expect(settle(payDemRequest({ phaseIndex: undefined }))).rejects.toThrow(/phaseIndex/);
    await expect(settle(payDemRequest({ phaseIndex: OVERFLOW_PHASE }))).rejects.toThrow(/non-negative/);
    await expect(settle(payDemRequest({
      payee: `did:ethr:${SELLER_HEX}`,
    }))).rejects.toThrow(/does not intrinsically resolve/);
    await expect(settle(payDemRequest({
      expectedPayee: `did:demos:agent:${PAYER_HEX}`,
    }))).rejects.toThrow(/destination mismatch/);
    expect(rail.calls).toBe(0);
  });

  test("rejects malformed, missing, conflicting, and wrong-network recovery hashes", async () => {
    const rail = offlinePayDemRail();
    const settle = payDemSettle(rail, { network: "demos:testnet" });
    const request = payDemRequest();
    await expect(settle({ ...request, priorAttempts: [] })).rejects.toThrow(/1–256/);
    await expect(settle({
      ...request,
      priorAttempts: [{ txHash: "not-a-hash", chainId: "demos:testnet", ok: false }],
    })).rejects.toThrow(/invalid transaction identity or network/);
    await expect(settle({
      ...request,
      priorAttempts: [{ txHash: HASH_A, chainId: "eip155:84532", ok: false }],
    })).rejects.toThrow(/invalid transaction identity or network/);
    await expect(settle({
      ...request,
      priorAttempts: [
        { txHash: HASH_A, chainId: "demos:testnet", ok: false },
        { txHash: HASH_B, chainId: "demos:testnet", ok: false },
      ],
    })).rejects.toThrow(/conflicting native transactions/);
    expect(rail.calls).toBe(0);
  });

  test("an unregistered rail and an unregistered native client fail closed before transfer", async () => {
    const rail = offlinePayDemRail();
    await expect(payDemSettle(rail)(payDemRequest())).rejects.toThrow(
      /SDK-owned record-verifying capability/,
    );
    expect(rail.calls).toBe(0);

    let transferred = 0;
    const client: DemosNativeClient = {
      address: PAYER_HEX,
      async transfer() {
        transferred += 1;
        return { ok: true, hash: HASH_A, state: "included", blockNumber: 1 };
      },
    };
    await expect(payDemSettleCore({
      recipient: SELLER_HEX,
      amount: "0",
      network: "demos:testnet",
    }, client)).rejects.toThrow(/amount must be > 0/);
    await expect(payDemSettleCore({
      recipient: SELLER_HEX,
      amount: "-1",
      network: "demos:testnet",
    }, client)).rejects.toThrow(/amount must be > 0/);
    await expect(payDemSettleCore({
      recipient: SELLER_HEX,
      amount: "1.5",
      network: "demos:testnet",
    }, client)).rejects.toThrow(/invalid OS base-unit amount/);
    await expect(payDemSettleCore({
      recipient: SELLER_HEX,
      amount: "1000000000",
      network: "demos:testnet",
      maxTotalDebitOs: "0",
    }, client)).rejects.toThrow(/positive integer OS text/);
    await expect(payDemSettleCore({
      recipient: SELLER_HEX,
      amount: "1000000000",
      network: "demos:testnet",
    }, client)).rejects.toThrow(/SDK-owned record-verifying capability/);
    expect(transferred).toBe(0);
  });

  test("constructor gates and record readers reject bad amounts, hashes, and envelopes offline", async () => {
    await expect(createPayDemRail({
      rpc: "   ",
      secret: "offline-placeholder",
    })).rejects.toThrow(/non-empty stable string/);
    await expect(createPayDemRail({
      rpc: "https://rpc.invalid/offline",
      secret: "offline-placeholder",
      maxTotalDebitOs: 0n,
    })).rejects.toThrow(/maxTotalDebitOs must be positive/);
    await expect(createPayDemRail({
      rpc: "https://rpc.invalid/offline",
      secret: "offline-placeholder",
      maxTotalDebitOs: -1n,
    })).rejects.toThrow(/maxTotalDebitOs must be positive/);
    await expect(createPayDemRail({
      rpc: "https://rpc.invalid/offline",
      secret: "offline-placeholder",
      inclusionTimeoutMs: 0,
    })).rejects.toThrow(/positive safe integer/);

    expect(demosAddressFromClaim(SELLER_CLAIM)).toBe(SELLER_HEX);
    expect(demosAddressFromClaim(`did:ethr:${SELLER_HEX}`)).toBeNull();
    expect(demosAddressFromClaim(`cci-xm:evm:mainnet:0x${SELLER_HEX}`)).toBeNull();
    expect(normalizeDemosNativeAddress(`0x${SELLER_HEX.toUpperCase()}`)).toBe(SELLER_HEX);
    expect(normalizeDemosNativeAddress("zz")).toBeNull();
    expect(normalizeDemosNativeAddress("")).toBeNull();

    const missing = await observeDemosExecutionByHash(
      HASH_A,
      async () => {
        throw new Error("reader must not run when the budget is already spent");
      },
      {
        blockNumber: 9,
        transfer: {
          payer: PAYER_HEX,
          payee: SELLER_HEX,
          amountOs: 0n,
          nonce: 4,
          postFork: true,
        },
      },
      {
        transactionRecordTimeoutMs: 0,
        inclusionPollIntervalMs: 1,
        statusRequestTimeoutMs: 1,
      },
    );
    expect(missing).toEqual({
      state: "indeterminate",
      reason: "transaction record was not observed",
    });

    const unbound = await observeDemosExecutionByHash(
      HASH_A,
      async () => ({
        hash: HASH_A,
        status: "confirmed",
        blockNumber: 9,
        content: { nonce: 3, type: "native" },
      }),
      {
        blockNumber: 9,
        transfer: {
          payer: PAYER_HEX,
          payee: SELLER_HEX,
          amountOs: 1_000_000_000n,
          nonce: 4,
          postFork: true,
        },
      },
      {
        transactionRecordTimeoutMs: 5_000,
        inclusionPollIntervalMs: 1,
        statusRequestTimeoutMs: 1_000,
      },
    );
    expect(unbound).toEqual({
      state: "indeterminate",
      reason: "transaction record does not bind the signed nonce",
    });

    const mismatched = await observeDemosExecutionByHash(
      HASH_A,
      async () => ({
        hash: HASH_A,
        status: "confirmed",
        blockNumber: 8,
        content: { nonce: "4", type: "native" },
      }),
      {
        blockNumber: 9,
        transfer: {
          payer: PAYER_HEX,
          payee: SELLER_HEX,
          amountOs: 1_000_000_000n,
          nonce: 4,
          postFork: true,
        },
      },
      {
        transactionRecordTimeoutMs: 5_000,
        inclusionPollIntervalMs: 1,
        statusRequestTimeoutMs: 1_000,
      },
    );
    expect(mismatched).toEqual({
      state: "indeterminate",
      reason: "transaction record block does not match the observed inclusion",
    });

    const wrongBody = await observeDemosExecutionByHash(
      HASH_A,
      async () => ({
        hash: "0x" + HASH_A.toUpperCase(),
        status: "failed",
        blockNumber: 9,
        content: { nonce: 4, type: "token", amount: 0 },
      }),
      {
        blockNumber: 9,
        transfer: {
          payer: PAYER_HEX,
          payee: SELLER_HEX,
          amountOs: 1_000_000_000n,
          nonce: 4,
          postFork: true,
        },
      },
      {
        transactionRecordTimeoutMs: 5_000,
        inclusionPollIntervalMs: 1,
        statusRequestTimeoutMs: 1_000,
      },
    );
    expect(wrongBody).toEqual({
      state: "indeterminate",
      reason: "transaction record does not match the prepared transfer",
    });

    const controller = new AbortController();
    controller.abort();
    await expect(readBoundedDemosJson(new Response("{}"), 32, controller.signal)).rejects.toThrow();
    await expect(readBoundedDemosJson(
      new Response("{}", { headers: { "content-length": "-1" } }),
      32,
      new AbortController().signal,
    )).rejects.toThrow(/exceeds maxResponseBytes/);
    await expect(readBoundedDemosJson(
      new Response("{}", { headers: { "content-length": String(DEMOS_TRANSACTION_RECORD_MAX_BYTES + 1) } }),
      DEMOS_TRANSACTION_RECORD_MAX_BYTES,
      new AbortController().signal,
    )).rejects.toThrow(/exceeds maxResponseBytes/);
    await expect(readBoundedDemosJson(
      new Response("not-json", { headers: { "content-length": "8" } }),
      32,
      new AbortController().signal,
    )).rejects.toThrow();

    const rpc = "https://rpc.invalid/offline";
    await expect(readDemosTransactionRecord(rpc, HASH_A, 1_000, async () =>
      new Response("offline", { status: 503 }))).rejects.toThrow(/HTTP 503/);
    await expect(readDemosTransactionRecord(rpc, HASH_A, 1_000, async () =>
      new Response(JSON.stringify({ result: 200 }), { status: 200 }))).rejects.toThrow(/envelope is malformed/);
    await expect(readDemosTransactionRecord(rpc, "", 1_000, async () =>
      new Response(JSON.stringify({ result: 404, response: null }), { status: 200 })))
      .rejects.toThrow(/RPC returned 404/);
    await expect(readDemosTransactionRecord(rpc, HASH_A, 1_000, async () =>
      new Response(JSON.stringify({ result: 200, response: { hash: HASH_A } }), { status: 200 })))
      .resolves.toEqual({ hash: HASH_A });

    const visibility = new PayDemIncludedNonceVisibilityError({
      txHash: "",
      blockNumber: -1,
      nonce: 0,
    });
    expect(visibility).toBeInstanceOf(DacsError);
    expect(visibility.txHash).toBe("");
    expect(visibility.blockNumber).toBeUndefined();
    expect(visibility.category).toBe("permanent");
  });
});

describe("x402 and pay-d402 term boundaries", () => {
  test("termsMatch closes network, asset, recipient, and non-integer amount gaps", () => {
    const expected = {
      network: "eip155:84532",
      recipientEvm: EVM_PAYEE,
      amount: "1000000",
      asset: EVM_TOKEN,
    };
    expect(termsMatch(expected, {
      network: "eip155:84532",
      payTo: EVM_PAYEE.toUpperCase(),
      amount: "0001000000",
      asset: EVM_TOKEN.toUpperCase(),
    })).toEqual({ ok: true });
    expect(termsMatch(expected, {
      network: "eip155:1",
      payTo: EVM_PAYEE,
      amount: "1000000",
      asset: EVM_TOKEN,
    }).ok).toBe(false);
    expect(termsMatch(expected, {
      network: "eip155:84532",
      payTo: EVM_PAYER,
      amount: "1000000",
      asset: EVM_TOKEN,
    }).reason).toMatch(/recipient mismatch/);
    expect(termsMatch(expected, {
      network: "eip155:84532",
      payTo: EVM_PAYEE,
      amount: "0",
      asset: EVM_TOKEN,
    }).reason).toMatch(/amount mismatch/);
    expect(termsMatch(expected, {
      network: "eip155:84532",
      payTo: EVM_PAYEE,
      amount: "-1",
      asset: EVM_TOKEN,
    }).reason).toMatch(/amount mismatch/);
    expect(termsMatch(expected, {
      network: "eip155:84532",
      payTo: EVM_PAYEE,
      amount: "1e6",
      asset: EVM_TOKEN,
    }).reason).toMatch(/amount mismatch/);
    expect(termsMatch(expected, {
      network: "eip155:84532",
      payTo: EVM_PAYEE,
      amount: "1000000",
      asset: EVM_PAYER,
    }).reason).toMatch(/asset mismatch/);
    expect(termsMatch(expected, {
      network: "eip155:84532",
      payTo: EVM_PAYEE,
      amount: "1000000",
    }).reason).toMatch(/omits asset/);
    expect(termsMatch(
      { network: "eip155:84532", recipientEvm: EVM_PAYEE, amount: "0" },
      { network: "eip155:84532", payTo: EVM_PAYEE, amount: "-0" },
    )).toEqual({ ok: true });

    expect(termsMatchD402(
      { recipient: ` ${SELLER_HEX.toUpperCase()} `, amount: "000100" },
      { recipient: SELLER_HEX, amount: "100" },
    )).toEqual({ ok: true });
    expect(termsMatchD402(
      { recipient: SELLER_HEX, amount: "100" },
      { recipient: PAYER_HEX, amount: "100" },
    ).reason).toMatch(/recipient mismatch/);
    expect(termsMatchD402(
      { recipient: SELLER_HEX, amount: "100" },
      { recipient: SELLER_HEX, amount: "0" },
    ).reason).toMatch(/amount mismatch/);
    expect(termsMatchD402(
      { recipient: SELLER_HEX, amount: "-1" },
      { recipient: SELLER_HEX, amount: "1" },
    ).reason).toMatch(/amount mismatch/);
  });

  test("x402SettleCore rejects bad amounts, chains, and addresses before fetch", async () => {
    let fetches = 0;
    let authorizations = 0;
    const fetchImpl = (async () => {
      fetches += 1;
      throw new Error("x402 fetch must not run");
    }) as typeof fetch;
    const client: X402ClientLike = {
      getPaymentRequiredResponse() {
        throw new Error("x402 decoder must not run");
      },
      async createPaymentPayload() {
        authorizations += 1;
        throw new Error("x402 signer must not run");
      },
      encodePaymentSignatureHeader() {
        throw new Error("x402 encoder must not run");
      },
      getPaymentSettleResponse() {
        throw new Error("x402 settle decoder must not run");
      },
    };
    const deps = (payerAddress = EVM_PAYER): X402SettleCoreDeps => ({
      client,
      fetchImpl,
      payerAddress,
      async assertFinalityContext() {
        throw new Error("finality preflight must not run");
      },
      async authenticateTransfer() {
        throw new Error("transfer authenticator must not run");
      },
    });
    const params = {
      paywallUrl: "https://seller.example/paid",
      network: "eip155:84532",
      recipientEvm: EVM_PAYEE,
      amount: "1000000",
      asset: EVM_TOKEN,
      finalityBlocks: 12,
    };
    await expect(x402SettleCore({ ...params, amount: "0" }, deps())).rejects.toThrow(/must be positive/);
    await expect(x402SettleCore({ ...params, amount: "-1" }, deps())).rejects.toThrow(/must be positive/);
    await expect(x402SettleCore({ ...params, amount: "-0" }, deps())).rejects.toThrow(/must be positive/);
    await expect(x402SettleCore({ ...params, amount: "" }, deps())).rejects.toThrow(/must be positive/);
    await expect(x402SettleCore({ ...params, amount: "nope" }, deps())).rejects.toThrow(/not base-unit integer/);
    await expect(x402SettleCore({ ...params, amount: "1.5" }, deps())).rejects.toThrow(/not base-unit integer/);
    await expect(x402SettleCore({ ...params, finalityBlocks: 0 }, deps())).rejects.toThrow(/positive safe integer/);
    await expect(x402SettleCore({ ...params, finalityBlocks: OVERFLOW_PHASE }, deps()))
      .rejects.toThrow(/positive safe integer/);
    await expect(x402SettleCore({ ...params, asset: "usdc" }, deps())).rejects.toThrow(/address is invalid/);
    await expect(x402SettleCore({ ...params, recipientEvm: "0xdead" }, deps())).rejects.toThrow(/address is invalid/);
    await expect(x402SettleCore({ ...params, network: "solana:devnet" }, deps())).rejects.toThrow(/unsupported network/);
    await expect(x402SettleCore({ ...params, network: "eip155:0" }, deps())).rejects.toThrow(/unsupported network/);
    await expect(x402SettleCore({ ...params, network: OVERFLOW_CHAIN }, deps()))
      .rejects.toThrow(/outside the safe range/);
    expect(fetches).toBe(0);
    expect(authorizations).toBe(0);

    expect(() => x402PaywallFulfilmentKey({ jobId: "job-edge", phaseIndex: -0 })).toThrow(/phaseIndex/);
    expect(() => x402PaywallSettlementKey({ jobId: "job-edge", phaseIndex: OVERFLOW_PHASE })).toThrow(/phaseIndex/);
    expect(x402BuyerSettlementKey({ railId: "x402", jobId: "job:edge", phaseIndex: 0 }))
      .not.toBe(x402BuyerSettlementKey({ railId: "x402:job", jobId: "edge", phaseIndex: 0 }));
    expect(() => x402BuyerSettlementKey({ railId: "x402", jobId: "job-edge", phaseIndex: -1 }))
      .toThrow(/safe integer/);
    expect(() => createX402BuyerSettlementIntent(buyerDraft({ amount: "0" })))
      .toThrow(/positive integer base units/);
    expect(() => createX402BuyerSettlementIntent(buyerDraft({ amount: "-1" })))
      .toThrow(/positive integer base units/);
    expect(() => createX402BuyerSettlementIntent(buyerDraft({ amount: "01" })))
      .toThrow(/positive integer base units/);
    expect(() => createX402BuyerSettlementIntent(buyerDraft({ network: "eip155:84532 " as "eip155:84532" })))
      .toThrow(/eip155/);
    expect(() => createX402BuyerSettlementIntent(buyerDraft({ network: OVERFLOW_CHAIN as "eip155:1" })))
      .toThrow(/eip155/);
    expect(() => createX402BuyerSettlementIntent(buyerDraft({ phaseIndex: -0 }))).toThrow(/safe integer/);
    expect(() => assertX402BuyerSettlementIntent(null)).toThrow(/non-proxy record/);
    expect(() => assertX402BuyerSettlementIntent({ amount: "0" })).toThrow(/is required/);
    expect(() => assertDacsPublicHttpsUrlV1("http://seller.example/paid")).toThrow(/url-unsafe/);
    expect(() => assertDacsPublicHttpsUrlV1("https://user:secret@seller.example/paid")).toThrow(/url-unsafe/);
    expect(() => assertDacsPublicHttpsUrlV1("not a url")).toThrow(/url-invalid/);
    expect(() => snapshotX402OutboundTransportPolicyV1({ timeoutMs: 0 })).toThrow(/policy is invalid/);
    expect(() => snapshotX402OutboundTransportPolicyV1({ maxResponseBytes: -1 })).toThrow(/policy is invalid/);
  });

  test("pay-d402 aborts on a bad 402 body, a blank receipt, and an unacknowledged rail", async () => {
    const bodyFor = (body: unknown, status = 402) => (async () => ({
      status,
      json: async () => body,
    })) as unknown as typeof fetch;
    const clientFor = (): D402ClientLike & { payments: number; settlements: number } => {
      const client = {
        payments: 0,
        settlements: 0,
        async createPayment() {
          client.payments += 1;
          return { payment: true };
        },
        async settle() {
          client.settlements += 1;
          return { success: true, hash: HASH_A };
        },
      };
      return client;
    };
    const params = {
      paywallUrl: "https://seller.example/d402",
      recipient: SELLER_HEX,
      amount: "100",
      network: "demos:testnet",
    };

    const numbered = clientFor();
    await expect(payD402SettleCore(params, {
      client: numbered,
      fetchImpl: bodyFor({ recipient: SELLER_HEX, amount: 1, resourceId: "item" }),
      payerAddress: PAYER_HEX,
    })).rejects.toThrow(CounterpartyError);
    await expect(payD402SettleCore(params, {
      client: numbered,
      fetchImpl: bodyFor({ recipient: SELLER_HEX, amount: 1, resourceId: "item" }),
      payerAddress: PAYER_HEX,
    })).rejects.toThrow(/bare number/);
    expect(numbered.payments).toBe(0);

    const mismatched = clientFor();
    await expect(payD402SettleCore(params, {
      client: mismatched,
      fetchImpl: bodyFor({ recipient: PAYER_HEX, amount: "100", resourceId: "item" }),
      payerAddress: PAYER_HEX,
    })).rejects.toThrow(/does not match negotiated agreement/);
    await expect(payD402SettleCore({ ...params, amount: "0" }, {
      client: mismatched,
      fetchImpl: bodyFor({ recipient: SELLER_HEX, amount: "100", resourceId: "item" }),
      payerAddress: PAYER_HEX,
    })).rejects.toThrow(/amount mismatch/);
    await expect(payD402SettleCore(params, {
      client: mismatched,
      fetchImpl: bodyFor({ recipient: "", amount: "100", resourceId: "item" }),
      payerAddress: PAYER_HEX,
    })).rejects.toThrow(/missing a string `recipient`/);
    await expect(payD402SettleCore(params, {
      client: mismatched,
      fetchImpl: bodyFor({ recipient: SELLER_HEX, amount: "100" }),
      payerAddress: PAYER_HEX,
    })).rejects.toThrow(/resourceId/);
    await expect(payD402SettleCore(params, {
      client: mismatched,
      fetchImpl: bodyFor({ recipient: SELLER_HEX, amount: "100", resourceId: "item" }, 200),
      payerAddress: PAYER_HEX,
    })).rejects.toThrow(/expected HTTP 402/);
    expect(mismatched.payments).toBe(0);

    const blank = clientFor();
    blank.settle = async () => {
      blank.settlements += 1;
      return { success: true, hash: "   " };
    };
    await expect(payD402SettleCore(params, {
      client: blank,
      fetchImpl: bodyFor({ recipient: SELLER_HEX, amount: "100", resourceId: "item" }),
      payerAddress: PAYER_HEX,
    })).resolves.toEqual({
      ok: false,
      txHash: "",
      chainId: "demos:testnet",
      payer: PAYER_HEX,
      payee: SELLER_HEX,
    });
    const missingHash = clientFor();
    missingHash.settle = async () => {
      missingHash.settlements += 1;
      return { success: true, hash: undefined as unknown as string };
    };
    await expect(payD402SettleCore(params, {
      client: missingHash,
      fetchImpl: bodyFor({ recipient: SELLER_HEX, amount: "0100", resourceId: "item" }),
      payerAddress: PAYER_HEX,
    })).resolves.toMatchObject({ ok: false, txHash: "" });
    const failed = clientFor();
    failed.settle = async () => {
      failed.settlements += 1;
      return { success: false, hash: HASH_A };
    };
    await expect(payD402SettleCore(params, {
      client: failed,
      fetchImpl: bodyFor({ recipient: SELLER_HEX, amount: "100", resourceId: "item" }),
      payerAddress: PAYER_HEX,
    })).resolves.toMatchObject({ ok: false, txHash: HASH_A });

    await expect(createPayD402Rail({
      rpc: "https://rpc.invalid/offline",
      secret: "offline-placeholder",
      acknowledgeExperimental: false,
    })).rejects.toThrow(/EXPERIMENTAL/);
    await expect(createPayD402Rail({
      rpc: "",
      secret: "offline-placeholder",
      acknowledgeExperimental: true,
    })).rejects.toThrow(/rpc URL/);
    await expect(createPayD402Rail({
      rpc: "https://rpc.invalid/offline",
      secret: "",
      acknowledgeExperimental: true,
    })).rejects.toThrow(/wallet secret/);

    let railSettles = 0;
    const rail: PayD402Rail = {
      address: PAYER_HEX,
      async settle() {
        railSettles += 1;
        throw new Error("pay-d402 rail settle must not run");
      },
    };
    expect(() => payD402Settle(rail, {
      url: "https://seller.example/d402",
      recipient: SELLER_HEX,
    })({
      ...payDemRequest(),
      rail: "pay-d402",
      phase: "pay-d402",
      expectedPayee: PAYER_HEX,
    })).toThrow(/destination mismatch/);
    expect(railSettles).toBe(0);
  });
});

describe("evm erc-20 receipt and chain boundaries", () => {
  test("verifyEvmTransferFinality rejects malformed, missing, mismatched, and overflowing receipts", async () => {
    await expect(verifyEvmTransferFinality({
      chainId: 84532,
      transactionHash: "0xabc",
      tokenAddress: EVM_TOKEN,
      payerAddress: EVM_PAYER,
      payeeAddress: EVM_PAYEE,
      amount: 1n,
      minimumConfirmations: 1,
    }, finalityClient(null))).rejects.toThrow(/not a 32-byte hash/);
    await expect(verifyEvmTransferFinality({
      chainId: 84532,
      transactionHash: "",
      tokenAddress: EVM_TOKEN,
      payerAddress: EVM_PAYER,
      payeeAddress: EVM_PAYEE,
      amount: 1n,
      minimumConfirmations: 1,
    }, finalityClient(null))).rejects.toThrow(/not a 32-byte hash/);
    await expect(verifyEvmTransferFinality({
      chainId: 84532,
      transactionHash: TX_HASH,
      tokenAddress: EVM_TOKEN,
      payerAddress: EVM_PAYER,
      payeeAddress: EVM_PAYEE,
      amount: 0n,
      minimumConfirmations: 1,
    }, finalityClient(null))).rejects.toThrow(/amount must be positive/);
    await expect(verifyEvmTransferFinality({
      chainId: 84532,
      transactionHash: TX_HASH,
      tokenAddress: EVM_TOKEN,
      payerAddress: EVM_PAYER,
      payeeAddress: EVM_PAYEE,
      amount: -1n,
      minimumConfirmations: 1,
    }, finalityClient(null))).rejects.toThrow(/amount must be positive/);
    await expect(verifyEvmTransferFinality({
      chainId: 0,
      transactionHash: TX_HASH,
      tokenAddress: EVM_TOKEN,
      payerAddress: EVM_PAYER,
      payeeAddress: EVM_PAYEE,
      amount: 1n,
      minimumConfirmations: 1,
    }, finalityClient(null))).rejects.toThrow(/positive safe integer/);

    const wrongChain = finalityClient(successReceipt([]), new Map(), 1);
    await expect(verifyEvmTransferFinality({
      chainId: 84532,
      transactionHash: TX_HASH,
      tokenAddress: EVM_TOKEN,
      payerAddress: EVM_PAYER,
      payeeAddress: EVM_PAYEE,
      amount: 1n,
      minimumConfirmations: 1,
    }, wrongChain)).rejects.toThrow(/chain id does not match/);
    expect(wrongChain.waits).toBe(0);

    const malformed = finalityClient({ status: "success", logs: [] });
    await expect(verifyEvmTransferFinality({
      chainId: 84532,
      transactionHash: TX_HASH,
      tokenAddress: EVM_TOKEN,
      payerAddress: EVM_PAYER,
      payeeAddress: EVM_PAYEE,
      amount: 1n,
      minimumConfirmations: 1,
    }, malformed)).rejects.toThrow(/receipt is malformed/);
    expect(malformed.blocksRead).toBe(0);

    const reverted = finalityClient({ ...successReceipt([]), status: "reverted" });
    await expect(verifyEvmTransferFinality({
      chainId: 84532,
      transactionHash: TX_HASH,
      tokenAddress: EVM_TOKEN,
      payerAddress: EVM_PAYER,
      payeeAddress: EVM_PAYEE,
      amount: 1n,
      minimumConfirmations: 1,
    }, reverted)).rejects.toThrow(/reverted/);
    expect(reverted.blocksRead).toBe(0);

    const blocks = new Map<bigint, unknown>([
      [10n, canonicalBlock(10n, BLOCK_HASH, PARENT_HASH, 1_700_000_000n)],
    ]);
    await expect(verifyEvmTransferFinality({
      chainId: 84532,
      transactionHash: TX_HASH,
      tokenAddress: EVM_TOKEN,
      payerAddress: EVM_PAYER,
      payeeAddress: EVM_PAYEE,
      amount: 1n,
      minimumConfirmations: 1,
    }, finalityClient(successReceipt([]), blocks))).rejects.toThrow(/Transfer event is missing/);
    await expect(verifyEvmTransferFinality({
      chainId: 84532,
      transactionHash: TX_HASH,
      tokenAddress: EVM_TOKEN,
      payerAddress: EVM_PAYER,
      payeeAddress: EVM_PAYEE,
      amount: 1n,
      minimumConfirmations: 1,
    }, finalityClient(successReceipt([transferLog(2n)]), blocks))).rejects.toThrow(/Transfer event is missing/);
    await expect(verifyEvmTransferFinality({
      chainId: 84532,
      transactionHash: TX_HASH,
      tokenAddress: EVM_TOKEN,
      payerAddress: EVM_PAYER,
      payeeAddress: EVM_PAYEE,
      amount: 1n,
      minimumConfirmations: 1,
    }, finalityClient(successReceipt([transferLog(1n, { removed: true })]), blocks)))
      .rejects.toThrow(/Transfer event is missing/);
    await expect(verifyEvmTransferFinality({
      chainId: 84532,
      transactionHash: TX_HASH,
      tokenAddress: EVM_TOKEN,
      payerAddress: EVM_PAYER,
      payeeAddress: EVM_PAYEE,
      amount: 1n,
      minimumConfirmations: 1,
    }, finalityClient(successReceipt([
      transferLog(1n, { logIndex: 0 }),
      transferLog(1n, { logIndex: 1 }),
    ]), blocks))).rejects.toThrow(/ambiguous/);

    const forked = new Map<bigint, unknown>([
      [10n, canonicalBlock(10n, BLOCK_HASH, PARENT_HASH, 1_700_000_000n)],
      [11n, canonicalBlock(11n, `0x${"dd".repeat(32)}`, `0x${"ee".repeat(32)}`, 1_700_000_001n)],
    ]);
    await expect(verifyEvmTransferFinality({
      chainId: 84532,
      transactionHash: TX_HASH,
      tokenAddress: EVM_TOKEN,
      payerAddress: EVM_PAYER,
      payeeAddress: EVM_PAYEE,
      amount: 1n,
      minimumConfirmations: 2,
    }, finalityClient(successReceipt([transferLog(1n)]), forked)))
      .rejects.toThrow(/does not descend/);

    const overflowTime = new Map<bigint, unknown>([
      [10n, canonicalBlock(
        10n,
        BLOCK_HASH,
        PARENT_HASH,
        BigInt(Number.MAX_SAFE_INTEGER) + 1n,
      )],
    ]);
    await expect(verifyEvmTransferFinality({
      chainId: 84532,
      transactionHash: TX_HASH,
      tokenAddress: EVM_TOKEN,
      payerAddress: EVM_PAYER,
      payeeAddress: EVM_PAYEE,
      amount: 1n,
      minimumConfirmations: 1,
    }, finalityClient(successReceipt([transferLog(1n)]), overflowTime)))
      .rejects.toThrow(/outside the safe integer range/);
  });

  test("evmErc20SettleCore rejects bad amounts and chain ids before transfer", async () => {
    let transfers = 0;
    const client = (chainId: number): EvmTransferClient => ({
      address: EVM_PAYER,
      async transfer() {
        transfers += 1;
        return TX_HASH;
      },
      finalityClient: {
        async getChainId() {
          return chainId;
        },
        async waitForTransactionReceipt() {
          throw new Error("receipt wait must not run");
        },
        async getTransactionReceipt() {
          throw new Error("receipt read must not run");
        },
        async getBlock() {
          throw new Error("block read must not run");
        },
      },
    });
    const params = {
      network: "eip155:84532",
      tokenAddress: EVM_TOKEN,
      recipientEvm: EVM_PAYEE,
      amount: "1000000",
      finalityBlocks: 12,
    };
    await expect(evmErc20SettleCore({ ...params, amount: "0" }, client(84532))).rejects.toThrow(/amount must be > 0/);
    await expect(evmErc20SettleCore({ ...params, amount: "-1" }, client(84532))).rejects.toThrow(/amount must be > 0/);
    await expect(evmErc20SettleCore({ ...params, amount: "1.5" }, client(84532))).rejects.toThrow(/invalid base-unit amount/);
    await expect(evmErc20SettleCore({ ...params, amount: "1e6" }, client(84532))).rejects.toThrow(/invalid base-unit amount/);
    await expect(evmErc20SettleCore({ ...params, finalityBlocks: 0 }, client(84532))).rejects.toThrow(/positive safe integer/);
    await expect(evmErc20SettleCore({ ...params, finalityBlocks: OVERFLOW_PHASE }, client(84532)))
      .rejects.toThrow(/positive safe integer/);
    await expect(evmErc20SettleCore({ ...params, network: "solana:devnet" }, client(84532)))
      .rejects.toThrow(/unsupported network/);
    await expect(evmErc20SettleCore(params, client(1))).rejects.toThrow(/chain id does not match/);
    expect(transfers).toBe(0);
  });
});

describe("solana spl boundaries", () => {
  test("rejects zero, negative, mismatched currency, and unsafe phase indexes", () => {
    expect(() => createSolanaSplSettlementIntent(splAuthority({ amount: "0" }))).toThrow(/MUST be > 0/);
    expect(() => createSolanaSplSettlementIntent(splAuthority({ amount: "-1" }))).toThrow(/invalid decimal/);
    expect(() => createSolanaSplSettlementIntent(splAuthority({ currency: "SOL" }))).toThrow(/currency does not match/);
    expect(() => createSolanaSplSettlementIntent(splAuthority({ tokenDecimals: 256 }))).toThrow(/unsigned byte/);
    expect(() => createSolanaSplSettlementIntent(splAuthority({ tokenDecimals: -1 }))).toThrow(/unsigned byte/);
    expect(() => createSolanaSplSettlementIntent(splAuthority({ cluster: "localnet" as "devnet" })))
      .toThrow(/unsupported cluster/);
    expect(() => solanaSplSettlementKey({
      jobId: "job-edge",
      railId: "solana-devnet-usdc",
      phaseIndex: -1,
    })).toThrow(/non-negative/);
    expect(() => solanaSplSettlementKey({
      jobId: "job-edge",
      railId: "solana-devnet-usdc",
      phaseIndex: OVERFLOW_PHASE,
    })).toThrow(/non-negative/);
    expect(solanaSplSettlementKey({ jobId: "a:b", railId: "c", phaseIndex: 1 }))
      .not.toBe(solanaSplSettlementKey({ jobId: "a", railId: "b:c", phaseIndex: 1 }));
  });

  test("advance fails closed on a bad authority, a corrupt attempt list, and a mismatched retained receipt", async () => {
    const adapter = idleSplAdapter();
    await expect(advanceSolanaSplSettlement({
      authority: splAuthority({ amount: "0" }),
      owner: "worker-edge",
      store: splStore({ status: "corrupt", reason: "unused" }),
      adapter,
      now: () => 1_000,
      leaseDurationMs: 100,
    })).resolves.toMatchObject({ status: "failed", errorClass: "permanent" });
    await expect(advanceSolanaSplSettlement({
      authority: splAuthority({ currency: "SOL" }),
      owner: "worker-edge",
      store: splStore({ status: "corrupt", reason: "unused" }),
      adapter,
      now: () => 1_000,
    })).resolves.toMatchObject({
      status: "failed",
      reason: expect.stringMatching(/currency does not match/),
    });
    await expect(advanceSolanaSplSettlement({
      authority: splAuthority(),
      owner: "",
      store: splStore({ status: "corrupt", reason: "unused" }),
      adapter,
      now: () => 1_000,
    })).resolves.toMatchObject({ status: "failed" });
    await expect(advanceSolanaSplSettlement({
      authority: splAuthority(),
      owner: "worker-edge",
      store: splStore({ status: "corrupt", reason: "unused" }),
      adapter,
      now: () => -1,
    })).resolves.toEqual({
      status: "indeterminate",
      reason: "solana-spl-settlement-store-unavailable",
    });
    expect(adapter.calls).toBe(0);

    const intent: SolanaSplSettlementIntent = createSolanaSplSettlementIntent(splAuthority());
    const corruptAttempts = await advanceSolanaSplSettlement({
      authority: splAuthority(),
      owner: "worker-edge",
      store: splStore({
        status: "acquired",
        intent,
        lease: { owner: "worker-edge", generation: 1, expiresAt: 5_000 },
        attempts: undefined as unknown as readonly never[],
        expiredSignatures: [],
      }),
      adapter,
      now: () => 1_000,
      leaseDurationMs: 100,
    });
    expect(corruptAttempts).toEqual({
      status: "indeterminate",
      reason: "solana-spl-retained-state-corrupt",
    });

    const mismatchedReceipt = await advanceSolanaSplSettlement({
      authority: splAuthority(),
      owner: "worker-edge",
      store: splStore({
        status: "settled",
        intent,
        settlement: {
          txRef: {
            kind: "solana-instruction",
            cluster: "devnet",
            signature: "not-a-signature",
            instructionIndex: 0,
          },
          paymentAmount: { amount: "9", currency: "SOL" },
          settlementFinality: {
            model: "commitment-level",
            finalityCommitmentLevel: "confirmed",
            finalityObservedAt: 1,
          },
          authenticationHash: HASH_C,
        },
      }),
      adapter,
      now: () => 1_000,
    });
    expect(mismatchedReceipt).toEqual({
      status: "indeterminate",
      reason: "solana-spl-stored-settlement-mismatch",
    });
    expect(adapter.calls).toBe(0);
  });
});

describe("pay-ap2 boundaries", () => {
  test("rejects unsafe idempotency inputs, malformed checkout JWTs, and conflicting bindings", () => {
    expect(deriveAp2IdempotencyKey("job-edge", 0)).toBe(deriveAp2IdempotencyKey("job-edge", 0));
    expect(deriveAp2IdempotencyKey("job-edge", 0)).not.toBe(deriveAp2IdempotencyKey("job-edge", 1));
    expect(() => deriveAp2IdempotencyKey("", 0)).toThrow(/jobId/);
    expect(() => deriveAp2IdempotencyKey("job-edge", -1)).toThrow(/non-negative/);
    expect(deriveAp2IdempotencyKey("job-edge", -0)).toBe(deriveAp2IdempotencyKey("job-edge", 0));
    expect(() => deriveAp2IdempotencyKey("job-edge", OVERFLOW_PHASE)).toThrow(/non-negative/);
    expect(() => deriveAp2TransactionId("only.two", undefined)).toThrow(/three-segment/);
    expect(() => deriveAp2TransactionId("e30=.e30.e30")).toThrow(/unpadded/);
    expect(() => deriveAp2TransactionId(CHECKOUT_JWS, "sha-512")).toThrow(/unsupported CheckoutMandate/);
    const transactionId = deriveAp2TransactionId(CHECKOUT_JWS);
    expect(admitAp2MandateChain({
      algorithm: "ES256",
      signatureGeneration: "non-deterministic",
      checkoutMandatePresent: false,
      checkoutMandateVerified: true,
      paymentMandatePresent: true,
      paymentMandateVerified: true,
      checkoutJws: CHECKOUT_JWS,
      paymentTransactionId: transactionId,
    })).toMatchObject({
      decision: "fail",
      reserveAp2Binding: false,
      submitProviderPayment: false,
    });
    const deterministic = admitAp2MandateChain({
      algorithm: "ES256",
      signatureGeneration: "deterministic",
      checkoutMandatePresent: true,
      checkoutMandateVerified: true,
      paymentMandatePresent: true,
      paymentMandateVerified: true,
      checkoutJws: CHECKOUT_JWS,
      paymentTransactionId: transactionId,
    });
    expect(deterministic.decision).toBe("fail");
    if (deterministic.decision === "pass") {
      throw new Error("deterministic checkout signature must be rejected");
    }
    expect(deterministic.reason).toBe("checkout-signature-policy-rejected");
    expect(admitAp2MandateChain({
      algorithm: "ES256",
      signatureGeneration: "non-deterministic",
      checkoutMandatePresent: true,
      checkoutMandateVerified: true,
      paymentMandatePresent: true,
      paymentMandateVerified: true,
      checkoutJws: CHECKOUT_JWS,
      paymentTransactionId: "other-transaction",
    })).toMatchObject({
      decision: "fail",
      reason: "payment-mandate-transaction-id-mismatch",
      derivedTransactionId: transactionId,
      submitProviderPayment: false,
    });
    expect(ap2CheckoutSignaturePolicy({ algorithm: "", signatureGeneration: "non-deterministic" })).toBe("fail");
    expect(ap2RegistrationEligibility({
      ...AP2_CAPABILITIES,
      providerIdempotencyKeys: false,
    })).toBe("fail");
    expect(evaluateAp2TransactionBinding({
      transactionId,
      jobId: "job-edge",
      phaseIndex: 0,
      priorBindings: [
        { transactionId, jobId: "job-edge", phaseIndex: 0, state: "in-flight" },
        { transactionId, jobId: "job-edge", phaseIndex: 0, state: "settled" },
      ],
    })).toEqual({ decision: "error", action: "refuse-conflict", submitNewPayment: false });
    expect(evaluateAp2TransactionBinding({
      transactionId,
      jobId: "job-edge",
      phaseIndex: 0,
      priorBindings: [{
        transactionId: "other-transaction",
        jobId: "job-edge",
        phaseIndex: 0,
        state: "settled",
      }],
    })).toEqual({ decision: "fail", action: "reject-replay", submitNewPayment: false });
    expect(evaluateAp2TransactionBinding({
      transactionId,
      jobId: "other-job",
      phaseIndex: 0,
      priorBindings: [{ transactionId, jobId: "job-edge", phaseIndex: 0, state: "failed" }],
    }).action).toBe("reject-replay");
  });

  test("advance fails closed on a zero amount, a currency mismatch, and a corrupt or zero receipt", async () => {
    const transactionId = deriveAp2TransactionId(CHECKOUT_JWS);
    let submits = 0;
    let verifications = 0;
    const checkout: Ap2VerifiedCheckoutMandate = {
      checkoutJws: CHECKOUT_JWS,
      algorithm: "ES256",
      signatureGeneration: "non-deterministic",
    };
    const payment = (override: Partial<Ap2VerifiedPaymentMandate> = {}): Ap2VerifiedPaymentMandate => ({
      transactionId,
      mandateId: "mandate-edge",
      payee: "merchant-edge",
      amount: "1.00",
      currency: "USD",
      paymentInstrumentId: "instrument-edge",
      ...override,
    });
    const verifier = (mandate: Ap2VerifiedPaymentMandate) => ({
      async verifyCheckoutMandate() {
        verifications += 1;
        return { disposition: "verified" as const, mandate: checkout };
      },
      async verifyPaymentMandate() {
        verifications += 1;
        return { disposition: "verified" as const, mandate };
      },
    });
    const store = (claim: Awaited<ReturnType<Ap2BindingStore["claim"]>>): Ap2BindingStore => ({
      async claim() {
        return claim;
      },
      async isCurrent() {
        return false;
      },
      async recordProviderRef() {
        return { status: "corrupt", reason: "unused" };
      },
      async recordSettlement() {
        return { status: "corrupt", reason: "unused" };
      },
      async recordFailure() {
        return { status: "corrupt", reason: "unused" };
      },
    });
    const provider = ap2Provider(async () => {
      submits += 1;
      return { disposition: "accepted", providerRef: "provider-edge" };
    });
    const base = {
      jobId: "job-edge",
      phaseIndex: 0,
      agreementHash: HASH_A,
      protocolVersion: "ap2-0.2",
      checkoutMandate: { checkout: true },
      paymentMandate: { payment: true },
      owner: "worker-edge",
      provider,
      now: () => 1_000,
      leaseDurationMs: 100,
    };

    await expect(advanceAp2Settlement({
      ...base,
      expected: { payee: "merchant-edge", amount: "0", currency: "USD" },
      verifier: verifier(payment({ amount: "0" })),
      store: store({ status: "corrupt", reason: "unused" }),
    })).resolves.toMatchObject({
      status: "failed",
      reason: expect.stringMatching(/MUST be > 0/),
    });
    await expect(advanceAp2Settlement({
      ...base,
      expected: { payee: "merchant-edge", amount: "1.00", currency: "EUR" },
      verifier: verifier(payment()),
      store: store({ status: "corrupt", reason: "unused" }),
    })).resolves.toEqual({
      status: "failed",
      reason: "ap2-payment-mandate-terms-mismatch",
    });
    expect(submits).toBe(0);

    const ineligible = await advanceAp2Settlement({
      ...base,
      expected: { payee: "merchant-edge", amount: "1.00", currency: "USD" },
      verifier: verifier(payment()),
      provider: {
        ...provider,
        capabilities: { ...AP2_CAPABILITIES, credentialsDistinct: false },
      },
      store: store({ status: "corrupt", reason: "unused" }),
    });
    expect(ineligible).toEqual({
      status: "failed",
      reason: "ap2-provider-registration-ineligible",
    });

    const corrupt = await advanceAp2Settlement({
      ...base,
      expected: { payee: "merchant-edge", amount: "1.00", currency: "USD" },
      verifier: verifier(payment()),
      store: store({ status: "corrupt", reason: "ap2-binding-record-corrupt" }),
    });
    expect(corrupt).toEqual({ status: "failed", reason: "ap2-binding-record-corrupt" });

    const unsignedIntent = {
      intentVersion: "1" as const,
      transactionId,
      jobId: "job-edge",
      phaseIndex: 0,
      agreementHash: HASH_A,
      idempotencyKey: deriveAp2IdempotencyKey("job-edge", 0),
      mandateId: "mandate-edge",
      payee: "merchant-edge",
      amount: "1",
      currency: "USD",
      protocolVersion: "ap2-0.2",
      paymentInstrumentId: "instrument-edge",
    };
    const intent: Ap2SettlementIntent = {
      ...unsignedIntent,
      bindingHash: sha256Hex(canonicalize(unsignedIntent)),
    };
    const zeroReceipt: Ap2CapturedSettlement = {
      providerRef: "provider-edge",
      mandateId: "mandate-edge",
      protocolVersion: "ap2-0.2",
      receiptAttestation: {
        anchor: { kind: "https", locator: "https://receipt.example/edge" },
        contentHash: HASH_B,
      },
      payee: "merchant-edge",
      amount: "0",
      currency: "USD",
      capturedAt: 1_000,
    };
    const retained = await advanceAp2Settlement({
      ...base,
      expected: { payee: "merchant-edge", amount: "1.00", currency: "USD" },
      verifier: verifier(payment()),
      store: store({ status: "settled", intent, settlement: zeroReceipt }),
    });
    expect(retained).toEqual({
      status: "failed",
      reason: "ap2-binding-store-settlement-mismatch",
    });
    expect(submits).toBe(0);
    expect(verifications).toBeGreaterThan(0);

    expect(() => assertStripeAp2CredentialsAreSplit({
      createCredential: "rk_test_a",
      statusCredential: "rk_test_a",
    })).toThrow(/must be distinct/);
    expect(() => assertStripeAp2CredentialsAreSplit({
      createCredential: "rk_test_a",
      statusCredential: "rk_test_b",
    })).not.toThrow();
    expect(() => createStripeAp2Integration({
      createCredential: "rk_live_a",
      statusCredential: "rk_test_b",
      payeeId: "merchant-edge",
      currencyMinorUnits: 2,
      allowLive: false,
      substrate: {
        async proxyFetch() {
          throw new Error("stripe transport must not run");
        },
      },
    })).toThrow(/live/);
    expect(() => assertStripeAp2CredentialsAreSplit({
      createCredential: "sk_test_a",
      statusCredential: "rk_test_b",
    })).toThrow(/restricted API key/);
    expect(() => stripeAp2ProviderStatusUrl("not-a-payment-intent")).toThrow(/PaymentIntent/);
    expect(() => stripeAp2ProviderStatusUrl("")).toThrow(/PaymentIntent/);
    expect(stripeAp2ProviderStatusUrl("pi_edgecase1")).toContain("pi_edgecase1");
    expect(() => createStripeAp2Integration({
      createCredential: "rk_test_a",
      statusCredential: "rk_test_b",
      payeeId: "merchant-edge",
      currencyMinorUnits: 4,
      substrate: {
        async proxyFetch() {
          throw new Error("stripe transport must not run");
        },
      },
    })).toThrow(/ISO-4217/);
    expect(() => createStripeAp2Integration({
      createCredential: "rk_test_a",
      statusCredential: "rk_test_b",
      payeeId: "merchant-edge",
      currencyMinorUnits: -1,
      substrate: {
        async proxyFetch() {
          throw new Error("stripe transport must not run");
        },
      },
    })).toThrow(/ISO-4217/);
  });
});
