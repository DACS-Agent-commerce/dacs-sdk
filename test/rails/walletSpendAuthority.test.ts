import {
  chmod,
  mkdtemp,
  readFile,
  readdir,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "vitest";

import {
  captureWalletSpendPolicyV1,
  resumeWalletSpendAuthorityOperationV1,
  combineWalletSpendEffectFenceV1,
  createInMemoryWalletSpendStateStore,
  createWalletSpendAuthorityV1,
  executeWalletSpendEffectV1,
  type WalletSpendPolicyV1,
  type WalletSpendAuthorityDependenciesV1,
  type WalletSpendRecoveryObservationV1,
  type WalletSpendReservationV1,
  type WalletSpendStateStore,
} from "../../src/rails/walletSpendAuthority.js";
import { createFsWalletSpendStateStoreV1 } from "../../src/rails/walletSpendAuthorityFs.js";
import { canonicalWalletSpendWalletV1 } from "../../src/rails/walletSpendWallet.js";
import { canonicalize, sha256Hex } from "../../src/canonical/index.js";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const HASH_C = "c".repeat(64);
const WALLET = `0x${"1a".repeat(20)}`;
const KEY = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) =>
    rm(dir, { recursive: true, force: true })));
});

function policy(
  override: Partial<WalletSpendPolicyV1> = {},
): WalletSpendPolicyV1 {
  return {
    policyVersion: "1",
    policyId: "buyer-production-v1",
    wallet: WALLET,
    chainId: "demos:testnet",
    maximumConcurrentEffects: 1,
    maximumRetainedReservations: 100,
    assets: [{
      asset: "DEM-OS",
      maximumPerOrderDebit: "120",
      maximumNetworkFeeDebit: "20",
      minimumReserve: "100",
      rollingWindowMs: 86_400_000,
      maximumRollingEffects: 10,
      maximumRollingDebit: "300",
      maximumCumulativeDebit: "1000",
      maximumCounterpartyDebit: "250",
    }],
    ...override,
  };
}

function reservation(
  id: string,
  override: Partial<WalletSpendReservationV1> = {},
): WalletSpendReservationV1 {
  return {
    reservationVersion: "1",
    reservationId: id,
    jobId: `job-${id}`,
    phaseIndex: 2,
    phase: "pay-dem",
    agreementHash: HASH_A,
    settlementBindingHash: HASH_C,
    railId: "pay-dem-main",
    railDefinitionHash: HASH_B,
    wallet: WALLET,
    chainId: "demos:testnet",
    payee: "seller-1",
    finality: { model: "bft-final" },
    debits: [
      {
        asset: "DEM-OS",
        purpose: "service",
        expectedAmount: "100",
        maximumAmount: "100",
      },
      {
        asset: "DEM-OS",
        purpose: "network-fee",
        expectedAmount: "5",
        maximumAmount: "10",
      },
    ],
    ...override,
  };
}

/** A hold that can be taken again after an authenticated absence, which a DEM payment's hold cannot. */
const retryableReservation = (id: string): WalletSpendReservationV1 => reservation(id, { phase: "pay-x402" });

const settled = (
  evidenceHash = HASH_C,
  networkFee = "7",
): WalletSpendRecoveryObservationV1 => ({
  disposition: "settled",
  evidenceHash,
  debits: [
    { asset: "DEM-OS", purpose: "service", amount: "100" },
    { asset: "DEM-OS", purpose: "network-fee", amount: networkFee },
  ],
});

function authority(input: {
  store?: ReturnType<typeof createInMemoryWalletSpendStateStore>;
  currentTime?: { value: number };
  balance?: string;
  authenticate?: (
    observation: Readonly<WalletSpendRecoveryObservationV1>,
  ) => boolean;
  selectedPolicy?: WalletSpendPolicyV1;
  owner?: string;
}) {
  const clock = input.currentTime ?? { value: 1_000 };
  return createWalletSpendAuthorityV1(input.selectedPolicy ?? policy(), {
    store: input.store ?? createInMemoryWalletSpendStateStore(),
    readBalance: async () => input.balance ?? "1000",
    authenticateRecovery: async (_reservation, observation) =>
      input.authenticate?.(observation) ?? true,
    now: () => clock.value,
    owner: input.owner ?? "worker-1",
    leaseDurationMs: 100,
  });
}

describe("wallet-wide spend authority (#291)", () => {
  test("reserves before effect, authenticates actual debit, and exposes headroom", async () => {
    const wallet = authority({});
    const claim = await wallet.reserve(reservation("one"));
    expect(claim.status).toBe("reserved");
    if (claim.status !== "reserved") throw new Error("expected reservation");

    await claim.permit.beginEffect();
    await claim.permit.assertCurrent();
    await claim.permit.settle(settled() as Extract<
      WalletSpendRecoveryObservationV1,
      { disposition: "settled" }
    >);

    expect(await wallet.inspect()).toEqual({
      revision: 3,
      policyId: "buyer-production-v1",
      policyHash: wallet.policyHash,
      wallet: WALLET,
      chainId: "demos:testnet",
      maximumConcurrentEffects: 1,
      activeEffects: 0,
      retainedReservations: 1,
      maximumRetainedReservations: 100,
      operatorActionReservations: [],
      assets: [{
        asset: "DEM-OS",
        maximumPerOrderDebit: "120",
        maximumNetworkFeeDebit: "20",
        minimumReserve: "100",
        rollingWindowMs: 86_400_000,
        maximumRollingEffects: 10,
        maximumRollingDebit: "300",
        maximumCumulativeDebit: "1000",
        maximumCounterpartyDebit: "250",
        balance: "1000",
        reservedWorstCaseDebit: "0",
        rollingSettledDebit: "107",
        cumulativeSettledDebit: "107",
        availableHeadroom: "193",
      }],
    });
  });

  test("checks current permits in the serialized transaction without mutating state", async () => {
    const retained = createInMemoryWalletSpendStateStore();
    const calls = { reads: 0, transactions: 0 };
    const store: WalletSpendStateStore = {
      async read(scope) {
        calls.reads += 1;
        return retained.read!(scope);
      },
      async transact(scope, operation) {
        calls.transactions += 1;
        return retained.transact(scope, operation);
      },
    };
    const clock = { value: 1_000 };
    const wallet = authority({ store, currentTime: clock });
    const item = reservation("read-current");
    const claim = await wallet.reserve(item);
    if (claim.status !== "reserved") throw new Error("expected reservation");
    const afterReserve = calls.transactions;

    await expect(claim.permit.assertCurrent()).resolves.toBeUndefined();
    expect(calls).toEqual({ reads: 0, transactions: afterReserve + 1 });

    clock.value = 1_101;
    await expect(claim.permit.assertCurrent()).rejects.toThrow(/no longer current/);
    expect(calls).toEqual({ reads: 0, transactions: afterReserve + 2 });
    await expect(wallet.reconcile(item, {
      disposition: "not-invoked",
      evidenceHash: HASH_C,
    })).resolves.toBe("released");
    const afterRelease = calls.transactions;
    await expect(claim.permit.assertCurrent()).rejects.toThrow(/no longer current/);
    expect(calls).toEqual({ reads: 0, transactions: afterRelease + 1 });

    const fallbackRetained = createInMemoryWalletSpendStateStore();
    let fallbackTransactions = 0;
    const fallbackStore: WalletSpendStateStore = {
      async transact(scope, operation) {
        fallbackTransactions += 1;
        return fallbackRetained.transact(scope, operation);
      },
    };
    const fallback = authority({ store: fallbackStore });
    const fallbackClaim = await fallback.reserve(reservation("transaction-current"));
    if (fallbackClaim.status !== "reserved") throw new Error("expected fallback reservation");
    const afterFallbackReserve = fallbackTransactions;
    await expect(fallbackClaim.permit.assertCurrent()).resolves.toBeUndefined();
    expect(fallbackTransactions).toBe(afterFallbackReserve + 1);
  });

  test("samples a legacy store clock only after its transaction wait", async () => {
    const retained = createInMemoryWalletSpendStateStore();
    const clock = { value: 1_000 };
    let delayTransactions = false;
    let releaseTransaction: (() => void) | undefined;
    let transactionEntered: (() => void) | undefined;
    const transactionIsEntered = new Promise<void>((resolve) => {
      transactionEntered = resolve;
    });
    const transactionCanContinue = new Promise<void>((resolve) => {
      releaseTransaction = resolve;
    });
    const store: WalletSpendStateStore = {
      async transact(scope, operation) {
        if (delayTransactions) {
          transactionEntered?.();
          await transactionCanContinue;
        }
        return retained.transact(scope, operation);
      },
    };
    const wallet = authority({ store, currentTime: clock });
    const claim = await wallet.reserve(reservation("transaction-wait"));
    if (claim.status !== "reserved") throw new Error("expected reservation");

    delayTransactions = true;
    const begin = claim.permit.beginEffect();
    await transactionIsEntered;
    clock.value = 1_101;
    releaseTransaction?.();

    await expect(begin).rejects.toThrow(/cannot begin an effect/);
    await expect(wallet.inspect()).resolves.toMatchObject({ revision: 1 });
  });

  test("fails closed when an authoritative store omits its serialized clock", async () => {
    const retained = createInMemoryWalletSpendStateStore();
    const clock = { value: 1_000 };
    let omitSerializedNow = false;
    let releaseTransaction: (() => void) | undefined;
    let transactionEntered: (() => void) | undefined;
    const transactionIsEntered = new Promise<void>((resolve) => {
      transactionEntered = resolve;
    });
    const transactionCanContinue = new Promise<void>((resolve) => {
      releaseTransaction = resolve;
    });
    const store: WalletSpendStateStore = {
      serverNow: async () => clock.value,
      async transact(scope, operation) {
        if (omitSerializedNow) {
          transactionEntered?.();
          await transactionCanContinue;
        }
        return retained.transact(scope, (state) =>
          operation(state, omitSerializedNow ? undefined : clock.value));
      },
    };
    const wallet = authority({ store, currentTime: clock });
    const claim = await wallet.reserve(reservation("serialized-clock"));
    if (claim.status !== "reserved") throw new Error("expected reservation");

    omitSerializedNow = true;
    const begin = claim.permit.beginEffect();
    await transactionIsEntered;
    clock.value = 1_101;
    releaseTransaction?.();

    await expect(begin).rejects.toThrow(/authoritative clock must be sampled after serialization/);
    await expect(claim.permit.assertCurrent()).rejects.toThrow(
      /authoritative clock must be sampled after serialization/,
    );
    omitSerializedNow = false;
    await expect(wallet.inspect()).resolves.toMatchObject({ revision: 1 });
  });

  test("serializes independent authorities and retains ambiguous effects", async () => {
    const store = createInMemoryWalletSpendStateStore();
    const first = authority({ store, owner: "worker-a" });
    const second = authority({ store, owner: "worker-b" });
    const [a, b] = await Promise.all([
      first.reserve(reservation("one")),
      second.reserve(reservation("two")),
    ]);
    expect([a.status, b.status].sort()).toEqual(["denied", "reserved"]);
    expect([a, b].find(({ status }) => status === "denied")).toMatchObject({
      reason: "concurrency-limit",
    });
    const accepted = a.status === "reserved" ? a : b;
    if (accepted.status !== "reserved") throw new Error("expected reservation");
    await accepted.permit.beginEffect();

    expect(await second.reserve(reservation("three"))).toEqual({
      status: "denied",
      reason: "concurrency-limit",
    });
  });

  test("policy labels cannot fork one wallet and chain into a fresh lineage", async () => {
    const retained = createInMemoryWalletSpendStateStore();
    const store: WalletSpendStateStore = {
      ...retained,
      lineageScope: (selected: Readonly<WalletSpendPolicyV1>) => sha256Hex(
        `dacs-wallet-spend-scope:v1:${canonicalize({
          wallet: selected.wallet,
          chainId: selected.chainId,
        })}`,
      ),
    };
    const original = authority({ store, selectedPolicy: policy({ policyId: "policy-a" }) });
    expect((await original.reserve(reservation("one"))).status).toBe("reserved");

    const renamed = authority({ store, selectedPolicy: policy({ policyId: "policy-b" }) });
    await expect(renamed.inspect()).rejects.toThrow(/another policy/);
    await expect(renamed.reserve(reservation("two"))).rejects.toThrow(
      /another policy/,
    );
  });

  test("stores without a lineage override retain the historical policy scope", async () => {
    const retained = createInMemoryWalletSpendStateStore();
    const scopes: string[] = [];
    const store: WalletSpendStateStore = {
      read: async (scope: string) => {
        scopes.push(scope);
        return retained.read!(scope);
      },
      async transact(scope, operation) {
        scopes.push(scope);
        return retained.transact(scope, operation);
      },
    };
    const selected = policy();
    const historicalScope = sha256Hex(
      `dacs-wallet-spend-scope:v1:${canonicalize({
        wallet: selected.wallet,
        chainId: selected.chainId,
        policyId: selected.policyId,
      })}`,
    );
    const first = authority({ store, selectedPolicy: selected });
    expect((await first.reserve(reservation("legacy"))).status).toBe("reserved");
    const restarted = authority({ store, selectedPolicy: selected });
    expect(await restarted.inspect()).toMatchObject({ activeEffects: 1 });
    expect(new Set(scopes)).toEqual(new Set([historicalScope]));
  });

  test("an expired pre-effect lease cannot act or silently free budget", async () => {
    const clock = { value: 1_000 };
    const wallet = authority({ currentTime: clock });
    const claim = await wallet.reserve(reservation("one"));
    if (claim.status !== "reserved") throw new Error("expected reservation");
    clock.value = 1_101;
    await expect(claim.permit.beginEffect()).rejects.toThrow(/cannot begin an effect/);
    await expect(claim.permit.assertCurrent()).rejects.toThrow(/no longer current/);
    expect(await wallet.reserve(reservation("two"))).toMatchObject({
      status: "denied",
      reason: "concurrency-limit",
    });
    expect((await wallet.inspect()).operatorActionReservations).toEqual(["one"]);
  });

  test("changed agreement, rail definition, payee, finality, or run terms conflict", async () => {
    const wallet = authority({});
    expect((await wallet.reserve(reservation("one"))).status).toBe("reserved");
    for (const changed of [
      { agreementHash: HASH_C },
      { railDefinitionHash: HASH_C },
      { payee: "seller-2" },
      { phaseIndex: 3 },
      { finality: { model: "bft-final", finalityBlocks: 2 } },
    ]) {
      expect(await wallet.reserve(reservation("one", changed))).toMatchObject({
        status: "conflict",
      });
    }
  });

  test("replays a terminal decision without depending on a live balance RPC", async () => {
    const store = createInMemoryWalletSpendStateStore();
    const first = authority({ store });
    const item = reservation("one");
    const claim = await first.reserve(item);
    if (claim.status !== "reserved") throw new Error("expected reservation");
    await claim.permit.beginEffect();
    await claim.permit.settle(settled() as Extract<
      WalletSpendRecoveryObservationV1,
      { disposition: "settled" }
    >);

    const restarted = createWalletSpendAuthorityV1(policy(), {
      store,
      readBalance: async () => { throw new Error("RPC offline"); },
      authenticateRecovery: async () => true,
      owner: "restarted",
      now: () => 2_000,
    });
    expect(await restarted.reserve(item)).toMatchObject({
      status: "settled",
      evidenceHash: HASH_C,
    });
    expect(await restarted.reserve(reservation("one", {
      agreementHash: HASH_B,
    }))).toMatchObject({ status: "conflict" });
  });

  test("enforces per-order, fee, reserve, rolling, cumulative and counterparty limits", async () => {
    const cases: readonly [
      Partial<WalletSpendPolicyV1>,
      Partial<WalletSpendReservationV1>,
      string,
      string,
    ][] = [
      [{}, { debits: [{
        asset: "DEM-OS",
        purpose: "service",
        expectedAmount: "121",
        maximumAmount: "121",
      }] }, "1000", "per-order-limit"],
      [{}, { debits: [
        {
          asset: "DEM-OS",
          purpose: "service",
          expectedAmount: "90",
          maximumAmount: "90",
        },
        {
          asset: "DEM-OS",
          purpose: "network-fee",
          expectedAmount: "5",
          maximumAmount: "21",
        },
      ] }, "1000", "network-fee-limit"],
      [{}, {}, "209", "insufficient-reserve"],
    ];
    for (const [policyOverride, reservationOverride, balance, reason] of cases) {
      const wallet = authority({ selectedPolicy: policy(policyOverride), balance });
      expect(await wallet.reserve(reservation("one", reservationOverride))).toEqual({
        status: "denied",
        reason,
      });
    }

    const store = createInMemoryWalletSpendStateStore();
    const wallet = authority({ store, selectedPolicy: policy({ maximumConcurrentEffects: 2 }) });
    const first = await wallet.reserve(reservation("one"));
    if (first.status !== "reserved") throw new Error("expected reservation");
    await first.permit.beginEffect();
    await first.permit.settle(settled() as Extract<
      WalletSpendRecoveryObservationV1,
      { disposition: "settled" }
    >);
    const second = await wallet.reserve(reservation("two"));
    if (second.status !== "reserved") throw new Error("expected second reservation");
    await second.permit.beginEffect();
    await second.permit.settle(settled(HASH_B) as Extract<
      WalletSpendRecoveryObservationV1,
      { disposition: "settled" }
    >);
    expect(await wallet.reserve(reservation("three"))).toEqual({
      status: "denied",
      reason: "rolling-limit",
    });
  });

  test("rate, cumulative, and per-counterparty limits survive new run identifiers", async () => {
    const settleFirst = async (
      selectedPolicy: WalletSpendPolicyV1,
      clock = { value: 1_000 },
    ) => {
      const store = createInMemoryWalletSpendStateStore();
      const wallet = authority({ store, selectedPolicy, currentTime: clock });
      const claim = await wallet.reserve(reservation("first"));
      if (claim.status !== "reserved") throw new Error("expected first reservation");
      await claim.permit.beginEffect();
      await claim.permit.settle(settled() as Extract<
        WalletSpendRecoveryObservationV1,
        { disposition: "settled" }
      >);
      return wallet;
    };

    const ratePolicy = policy({
      assets: [{
        ...policy().assets[0]!,
        maximumRollingDebit: "1000",
        maximumRollingEffects: 1,
      }],
    });
    expect(await (await settleFirst(ratePolicy)).reserve(reservation("new-run")))
      .toEqual({ status: "denied", reason: "rolling-limit" });

    const cumulativePolicy = policy({
      assets: [{
        ...policy().assets[0]!,
        maximumRollingDebit: "1000",
        maximumCumulativeDebit: "210",
      }],
    });
    expect(await (await settleFirst(cumulativePolicy)).reserve(reservation("new-run")))
      .toEqual({ status: "denied", reason: "cumulative-limit" });

    const counterpartyPolicy = policy({
      assets: [{
        ...policy().assets[0]!,
        maximumRollingDebit: "1000",
        maximumCumulativeDebit: "1000",
        maximumCounterpartyDebit: "210",
      }],
    });
    const counterparty = await settleFirst(counterpartyPolicy);
    expect(await counterparty.reserve(reservation("new-run"))).toEqual({
      status: "denied",
      reason: "counterparty-limit",
    });
    expect((await counterparty.reserve(reservation("other-payee", {
      payee: "seller-2",
    }))).status).toBe("reserved");

    const clock = { value: 1_000 };
    const expiryPolicy = policy({
      assets: [{
        ...policy().assets[0]!,
        rollingWindowMs: 100,
        maximumRollingDebit: "110",
        maximumCumulativeDebit: "1000",
        maximumCounterpartyDebit: "1000",
      }],
    });
    const afterWindow = await settleFirst(expiryPolicy, clock);
    expect(await afterWindow.reserve(reservation("inside"))).toEqual({
      status: "denied",
      reason: "rolling-limit",
    });
    clock.value = 1_101;
    expect((await afterWindow.reserve(reservation("outside"))).status).toBe("reserved");
  });

  test("requires and authenticates operator approval at the configured threshold", async () => {
    const selectedPolicy = policy({
      assets: [{ ...policy().assets[0]!, operatorApprovalThreshold: "100" }],
    });
    const wallet = createWalletSpendAuthorityV1(selectedPolicy, {
      store: createInMemoryWalletSpendStateStore(),
      readBalance: async () => "1000",
      authenticateRecovery: async () => true,
      verifyOperatorApproval: async (approval, context) =>
        approval === `approve:${context.bindingHash}`,
      owner: "worker",
      now: () => 1_000,
    });
    expect(await wallet.reserve(reservation("one"))).toEqual({
      status: "denied",
      reason: "operator-approval-required",
    });
    expect(await wallet.reserve(reservation("one"), {
      operatorApproval: "bad",
    })).toEqual({ status: "denied", reason: "operator-approval-invalid" });
    let boundApproval = "";
    const approving = createWalletSpendAuthorityV1(selectedPolicy, {
      store: createInMemoryWalletSpendStateStore(),
      readBalance: async () => "1000",
      authenticateRecovery: async () => true,
      verifyOperatorApproval: async (approval, context) => {
        boundApproval = context.bindingHash;
        return approval === "approved";
      },
      owner: "worker",
      now: () => 1_000,
    });
    expect((await approving.reserve(reservation("one"), {
      operatorApproval: "approved",
    })).status).toBe("reserved");
    expect(boundApproval).toMatch(/^[0-9a-f]{64}$/);
  });

  test("never releases ambiguity without rail-authenticated absence", async () => {
    let authentic = false;
    const clock = { value: 1_000 };
    const wallet = authority({ authenticate: () => authentic, currentTime: clock });
    const item = reservation("one");
    const claim = await wallet.reserve(item);
    if (claim.status !== "reserved") throw new Error("expected reservation");
    await claim.permit.beginEffect();
    const absence = { disposition: "terminal-absent" as const, evidenceHash: HASH_C };
    await expect(wallet.reconcile(item, absence)).rejects.toThrow(/authentication failed/);
    expect((await wallet.inspect()).activeEffects).toBe(1);
    authentic = true;
    await expect(wallet.reconcile(item, absence)).rejects.toThrow(/live worker/);
    clock.value = 1_101;
    expect(await wallet.reconcile(item, absence)).toBe("released");
    expect((await wallet.inspect()).activeEffects).toBe(0);
  });

  test("effect-pending recovery requires terminal protection, not bare absence", async () => {
    const clock = { value: 1_000 };
    const wallet = authority({ currentTime: clock });
    const item = reservation("one");
    const claim = await wallet.reserve(item);
    if (claim.status !== "reserved") throw new Error("expected reservation");
    await claim.permit.beginEffect();
    clock.value = 1_101;
    await expect(claim.permit.assertCurrent()).rejects.toThrow(/no longer current/);
    await expect(wallet.reconcile(item, {
      disposition: "not-invoked",
      evidenceHash: HASH_C,
    })).rejects.toThrow(/terminal absence/);
    expect(await wallet.reconcile(item, {
      disposition: "terminal-absent",
      evidenceHash: HASH_C,
    })).toBe("released");
  });

  test("a terminal absence permits the same immutable authorization to retry", async () => {
    const clock = { value: 1_000 };
    const wallet = authority({
      currentTime: clock,
      selectedPolicy: policy({ maximumRetainedReservations: 1 }),
    });
    const item = retryableReservation("retry-after-authenticated-absence");
    const first = await wallet.reserve(item);
    if (first.status !== "reserved") throw new Error("expected first reservation");
    await first.permit.beginEffect();
    clock.value = 1_101;
    expect(await wallet.reconcile(item, {
      disposition: "terminal-absent",
      evidenceHash: HASH_C,
    })).toBe("released");

    const retried = await wallet.reserve(item);
    expect(retried.status).toBe("reserved");
    if (retried.status !== "reserved") throw new Error("expected retried reservation");
    expect(retried.permit.generation).toBeGreaterThan(first.permit.generation);
    expect((await wallet.inspect()).retainedReservations).toBe(1);
  });

  test.each(["terminal-absent", "not-invoked"] as const)(
    "never takes the hold of a DEM payment again after it was released as %s",
    async (disposition) => {
      const clock = { value: 1_000 };
      const wallet = authority({ currentTime: clock });
      const item = reservation("released-dem-payment");
      expect((await wallet.reserve(item)).status).toBe("reserved");
      clock.value = 1_101;
      expect(await wallet.reconcile(item, { disposition, evidenceHash: HASH_C })).toBe("released");

      const released = { status: "released", bindingHash: expect.stringMatching(/^[0-9a-f]{64}$/), evidenceHash: HASH_C };
      expect(await wallet.reserve(item)).toEqual(released);
      expect(await wallet.reserve(item)).toEqual(released);
      expect((await wallet.inspect()).activeEffects).toBe(0);
      expect((await wallet.reserve(reservation("another-dem-payment"))).status).toBe("reserved");
    },
  );

  test("refuses a DEM payment whose hold was released while its reserve read the balance", async () => {
    const clock = { value: 1_000 };
    const store = createInMemoryWalletSpendStateStore();
    const item = reservation("released-during-reserve");
    const other = authority({ store, currentTime: clock });
    let reads = 0;
    const wallet = createWalletSpendAuthorityV1(policy(), {
      store,
      readBalance: async () => {
        reads += 1;
        if (reads === 1) {
          await other.reserve(item);
          clock.value = 1_101;
          await other.reconcile(item, { disposition: "terminal-absent", evidenceHash: HASH_C });
        }
        return "1000";
      },
      authenticateRecovery: async () => true,
      now: () => clock.value,
      owner: "worker-2",
      leaseDurationMs: 100,
    });
    expect((await wallet.reserve(item)).status).toBe("released");
    expect((await wallet.inspect()).activeEffects).toBe(0);
  });

  test("the execution adapter fences the rail and retains a thrown effect as ambiguous", async () => {
    const first = authority({});
    const calls: string[] = [];
    const completed = await executeWalletSpendEffectV1({
      authority: first,
      reservation: reservation("one"),
      async effect(fence) {
        await fence.assertCurrent();
        calls.push("effect");
        return "rail-finality";
      },
      async settlement(result) {
        expect(result).toBe("rail-finality");
        return settled() as Extract<
          WalletSpendRecoveryObservationV1,
          { disposition: "settled" }
        >;
      },
    });
    expect(completed).toEqual({ status: "completed", result: "rail-finality" });
    expect(calls).toEqual(["effect"]);

    const ambiguous = authority({});
    let ambiguousEffects = 0;
    await expect(executeWalletSpendEffectV1({
      authority: ambiguous,
      reservation: reservation("two"),
      async effect(fence) {
        await fence.assertCurrent();
        ambiguousEffects += 1;
        throw new Error("connection lost after submission");
      },
      async settlement() {
        throw new Error("unreachable");
      },
    })).rejects.toThrow(/connection lost/);
    expect((await ambiguous.inspect()).activeEffects).toBe(1);
    const retry = await executeWalletSpendEffectV1({
      authority: ambiguous,
      reservation: reservation("two"),
      async effect() {
        ambiguousEffects += 1;
        return "must-not-run";
      },
      async settlement() {
        return settled() as Extract<
          WalletSpendRecoveryObservationV1,
          { disposition: "settled" }
        >;
      },
    });
    expect(retry).toMatchObject({ status: "held", stage: "effect-pending" });
    expect(ambiguousEffects).toBe(1);
  });

  test("combines settlement and wallet generations at the irreversible boundary", async () => {
    const wallet = authority({});
    const claim = await wallet.reserve(reservation("one"));
    if (claim.status !== "reserved") throw new Error("expected reservation");
    await claim.permit.beginEffect();
    const calls: string[] = [];
    const combined = combineWalletSpendEffectFenceV1({
      settlementKey: "rail:job:0",
      bindingHash: HASH_C,
      owner: "settlement-worker",
      generation: 7,
      async assertCurrent() {
        calls.push("settlement");
      },
    }, {
      ...claim.permit,
      async assertCurrent() {
        calls.push("wallet");
        await claim.permit.assertCurrent();
      },
    });
    await combined.assertCurrent();
    expect(calls).toEqual(["settlement", "wallet"]);
    expect(combined).toMatchObject({
      settlementKey: "rail:job:0",
      bindingHash: HASH_C,
      owner: "settlement-worker",
      generation: 7,
    });
    expect(() => combineWalletSpendEffectFenceV1({
      settlementKey: "other:job:0",
      bindingHash: HASH_A,
      owner: "settlement-worker",
      generation: 8,
      async assertCurrent() {},
    }, claim.permit)).toThrow(/does not bind/);
  });

  test("rejects accessor/proxy authority inputs before invoking them", async () => {
    expect(() => createWalletSpendAuthorityV1(policy(), new Proxy({
      store: createInMemoryWalletSpendStateStore(),
      readBalance: async () => "1000",
      authenticateRecovery: async () => true,
    }, {}))).toThrow(/stable data/);

    const hostileDependencies = {
      store: createInMemoryWalletSpendStateStore(),
      authenticateRecovery: async () => true,
    } as Record<string, unknown>;
    Object.defineProperty(hostileDependencies, "readBalance", {
      enumerable: true,
      get() {
        throw new Error("must not execute");
      },
    });
    expect(() => createWalletSpendAuthorityV1(
      policy(),
      hostileDependencies as unknown as WalletSpendAuthorityDependenciesV1,
    )).toThrow(/stable/);

    const wallet = authority({});
    const options = {} as { operatorApproval?: string };
    Object.defineProperty(options, "operatorApproval", {
      enumerable: true,
      get() {
        throw new Error("must not execute");
      },
    });
    await expect(wallet.reserve(reservation("one"), options)).rejects.toThrow(/stable/);
  });

  test("rejects over-debit, underpaid service, missing debit, and unauthenticated settlement", async () => {
    for (const observation of [
      settled(HASH_C, "11"),
      { ...settled(), debits: [
        { asset: "DEM-OS", purpose: "service" as const, amount: "99" },
        { asset: "DEM-OS", purpose: "network-fee" as const, amount: "7" },
      ] },
      { ...settled(), debits: [
        { asset: "DEM-OS", purpose: "service" as const, amount: "100" },
      ] },
    ]) {
      const wallet = authority({});
      const claim = await wallet.reserve(reservation("one"));
      if (claim.status !== "reserved") throw new Error("expected reservation");
      await claim.permit.beginEffect();
      await expect(claim.permit.settle(observation as Extract<
        WalletSpendRecoveryObservationV1,
        { disposition: "settled" }
      >)).rejects.toThrow();
    }
    const unauthenticated = authority({ authenticate: () => false });
    const claim = await unauthenticated.reserve(reservation("one"));
    if (claim.status !== "reserved") throw new Error("expected reservation");
    await claim.permit.beginEffect();
    await expect(claim.permit.settle(settled() as Extract<
      WalletSpendRecoveryObservationV1,
      { disposition: "settled" }
    >)).rejects.toThrow(/authentication failed/);
  });
});

describe("authenticated filesystem wallet spend store", () => {
  async function fixture(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "dacs-wallet-spend-"));
    dirs.push(dir);
    return dir;
  }

  test("status inspection is authenticated and does not initialize state", async () => {
    const dir = await fixture();
    const store = await createFsWalletSpendStateStoreV1({ dir, integrityKey: KEY });
    const wallet = createWalletSpendAuthorityV1(policy(), {
      store,
      readBalance: async () => "1000",
      authenticateRecovery: async () => true,
      owner: "doctor",
      now: () => 1_000,
    });
    await expect(wallet.inspect()).resolves.toMatchObject({
      activeEffects: 0,
      retainedReservations: 0,
      operatorActionReservations: [],
    });
    expect(await readdir(join(dir, "records"))).toEqual([]);
    expect(await readdir(join(dir, "markers"))).toEqual([]);
  });

  test("status inspection does not repair a missing initialization marker", async () => {
    const dir = await fixture();
    const initial = createWalletSpendAuthorityV1(policy(), {
      store: await createFsWalletSpendStateStoreV1({ dir, integrityKey: KEY }),
      readBalance: async () => "1000",
      authenticateRecovery: async () => true,
      owner: "service",
      now: () => 1_000,
    });
    expect((await initial.reserve(reservation("one"))).status).toBe("reserved");
    const [marker] = await readdir(join(dir, "markers"));
    if (marker === undefined) throw new Error("expected initialization marker");
    await unlink(join(dir, "markers", marker));

    const doctor = createWalletSpendAuthorityV1(policy(), {
      store: await createFsWalletSpendStateStoreV1({ dir, integrityKey: KEY }),
      readBalance: async () => "1000",
      authenticateRecovery: async () => false,
      owner: "doctor",
      now: () => 1_000,
    });
    await expect(doctor.inspect()).resolves.toMatchObject({
      activeEffects: 1,
      retainedReservations: 1,
    });
    expect(await readdir(join(dir, "markers"))).toEqual([]);
  });

  test("survives restart and serializes separate store instances", async () => {
    const dir = await fixture();
    const firstStore = await createFsWalletSpendStateStoreV1({ dir, integrityKey: KEY });
    const secondStore = await createFsWalletSpendStateStoreV1({ dir, integrityKey: KEY });
    const first = createWalletSpendAuthorityV1(policy({ maximumConcurrentEffects: 2 }), {
      store: firstStore,
      readBalance: async () => "1000",
      authenticateRecovery: async () => true,
      owner: "process-a",
      now: () => 1_000,
    });
    const second = createWalletSpendAuthorityV1(policy({ maximumConcurrentEffects: 2 }), {
      store: secondStore,
      readBalance: async () => "1000",
      authenticateRecovery: async () => true,
      owner: "process-b",
      now: () => 1_000,
    });
    const claims = await Promise.all([
      first.reserve(reservation("one")),
      second.reserve(reservation("two")),
      second.reserve(reservation("three")),
    ]);
    expect(claims.filter(({ status }) => status === "reserved")).toHaveLength(2);
    expect(claims.filter(({ status }) => status === "denied")).toEqual([
      { status: "denied", reason: "concurrency-limit" },
    ]);

    const restarted = createWalletSpendAuthorityV1(policy({ maximumConcurrentEffects: 2 }), {
      store: await createFsWalletSpendStateStoreV1({ dir, integrityKey: KEY }),
      readBalance: async () => "1000",
      authenticateRecovery: async () => true,
      owner: "process-c",
      now: () => 2_000,
    });
    expect((await restarted.inspect()).activeEffects).toBe(2);
  });

  test("retains cumulative and counterparty budgets across restart", async () => {
    const dir = await fixture();
    const selectedPolicy = policy({
      assets: [{
        ...policy().assets[0]!,
        maximumRollingDebit: "1000",
        maximumCumulativeDebit: "210",
        maximumCounterpartyDebit: "1000",
      }],
    });
    const first = createWalletSpendAuthorityV1(selectedPolicy, {
      store: await createFsWalletSpendStateStoreV1({ dir, integrityKey: KEY }),
      readBalance: async () => "1000",
      authenticateRecovery: async () => true,
      owner: "process-a",
      now: () => 1_000,
    });
    const claim = await first.reserve(reservation("first"));
    if (claim.status !== "reserved") throw new Error("expected reservation");
    await claim.permit.beginEffect();
    await claim.permit.settle(settled() as Extract<
      WalletSpendRecoveryObservationV1,
      { disposition: "settled" }
    >);

    const restarted = createWalletSpendAuthorityV1(selectedPolicy, {
      store: await createFsWalletSpendStateStoreV1({ dir, integrityKey: KEY }),
      readBalance: async () => "893",
      authenticateRecovery: async () => true,
      owner: "process-b",
      now: () => 2_000,
    });
    expect(await restarted.reserve(reservation("different-job"))).toEqual({
      status: "denied",
      reason: "cumulative-limit",
    });
    expect((await restarted.inspect()).assets[0]?.cumulativeSettledDebit).toBe("107");
  });

  /** Runs one step on the same wallet in each of these processes at the same moment. */
  async function atOnceInProcesses<T = { status: string; reason?: string }>(steps: readonly Readonly<Record<string, string>>[]) {
    const dir = await fixture();
    const start = join(dir, "start");
    const key = Buffer.from(KEY).toString("hex");
    const children = steps.map((step, index) => {
      const ready = join(dir, `ready-${index}`);
      const output = join(dir, `output-${index}`);
      const child = spawn(process.execPath, [
        "./node_modules/vitest/vitest.mjs",
        "run",
        "test/fixtures/wallet-spend-child.test.ts",
        "--pool=forks",
        "--maxWorkers=1",
        "--testTimeout=60000",
        "--reporter=dot",
      ], {
        cwd: process.cwd(),
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          DACS_WALLET_SPEND_CHILD: "1",
          DACS_WALLET_SPEND_DIR: dir,
          DACS_WALLET_SPEND_READY: ready,
          DACS_WALLET_SPEND_START: start,
          DACS_WALLET_SPEND_OUTPUT: output,
          DACS_WALLET_SPEND_KEY: key,
          ...step,
        },
      });
      const diagnostics: Buffer[] = [];
      child.stdout.on("data", (chunk) => diagnostics.push(Buffer.from(chunk)));
      child.stderr.on("data", (chunk) => diagnostics.push(Buffer.from(chunk)));
      return { child, ready, output, diagnostics };
    });
    try {
      // These are real, separately bootstrapped Vitest processes. A busy CI
      // runner can spend well over ten seconds compiling unrelated workers;
      // that scheduling delay is not a wallet-lock failure.
      const deadline = Date.now() + 30_000;
      for (const { ready } of children) {
        while (true) {
          try {
            await readFile(ready, "utf8");
            break;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            if (Date.now() >= deadline) throw new Error("wallet spend child was not ready");
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        }
      }
      await writeFile(start, "go", { mode: 0o600 });
      await Promise.all(children.map(({ child, diagnostics }) => new Promise<void>((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", (code) => code === 0
          ? resolve()
          : reject(new Error(
              `wallet spend child exited ${String(code)}\n` +
                Buffer.concat(diagnostics).toString("utf8"),
            )));
      })));
      return await Promise.all(children.map(async ({ output }) =>
        JSON.parse(await readFile(output, "utf8")) as T));
    } finally {
      for (const { child } of children) child.kill("SIGKILL");
    }
  }

  test("serializes the same wallet across real independent processes", async () => {
    const outcomes = await atOnceInProcesses(["a", "b"].map((id) => ({ DACS_WALLET_SPEND_RESERVATION: id })));
    expect(outcomes.map(({ status }) => status).sort()).toEqual(["denied", "reserved"]);
    expect(outcomes.find(({ status }) => status === "denied")).toEqual({
      status: "denied",
      reason: "concurrency-limit",
    });
  }, 90_000);

  test("lets one of two real processes hold a DEM order or end it unpaid, never both", async () => {
    const order = { DACS_WALLET_SPEND_RESERVATION: "one-order" };
    const outcomes = await atOnceInProcesses([order, { ...order, DACS_WALLET_SPEND_END_UNPAID: "1" }]);
    expect([["reserved", "refused"], ["released", "released"]]).toContainEqual(outcomes.map(({ status }) => status));
  }, 90_000);

  test("lets a DEM payment begin or its order end unpaid when two real processes ask at the same moment, never both", async () => {
    const rounds = 20;
    const sides = await atOnceInProcesses<{ outcomes: string[]; stored: string[] }>(["begin", "end"].map((side) => ({
      DACS_WALLET_SPEND_SIDE: side, DACS_WALLET_SPEND_ROUNDS: String(rounds),
    })));
    const [begin, end] = sides;
    if (begin === undefined || end === undefined) throw new Error("expected two processes");
    expect(end.stored).toEqual(begin.stored);
    expect(begin.outcomes).toHaveLength(rounds);
    for (const [round, outcome] of begin.outcomes.entries()) {
      expect([
        ["begun", "wallet spend effect-pending ambiguity requires terminal absence proof", "effect-pending"],
        ["wallet spend reservation cannot begin an effect", "released", "released"],
      ]).toContainEqual([outcome, end.outcomes[round], begin.stored[round]]);
    }
  }, 90_000);

  test("detects wrong keys, tampering, state deletion, and unsafe permissions", async () => {
    const dir = await fixture();
    const store = await createFsWalletSpendStateStoreV1({ dir, integrityKey: KEY });
    const wallet = createWalletSpendAuthorityV1(policy(), {
      store,
      readBalance: async () => "1000",
      authenticateRecovery: async () => true,
      owner: "process-a",
      now: () => 1_000,
    });
    expect((await wallet.reserve(reservation("one"))).status).toBe("reserved");
    const recordName = (await readdir(join(dir, "records")))[0]!;
    const recordPath = join(dir, "records", recordName);
    const original = await readFile(recordPath, "utf8");

    const wrongKey = createWalletSpendAuthorityV1(policy(), {
      store: await createFsWalletSpendStateStoreV1({
        dir,
        integrityKey: Uint8Array.from({ length: 32 }, () => 9),
      }),
      readBalance: async () => "1000",
      authenticateRecovery: async () => true,
      owner: "process-b",
      now: () => 1_000,
    });
    await expect(wrongKey.inspect()).rejects.toThrow(/unauthenticated/);

    const parsed = JSON.parse(original) as { state: { generation: number } };
    parsed.state.generation += 1;
    await writeFile(recordPath, JSON.stringify(parsed), { mode: 0o600 });
    await expect(wallet.inspect()).rejects.toThrow(/unauthenticated/);
    await writeFile(recordPath, original, { mode: 0o600 });

    await unlink(recordPath);
    await expect(wallet.inspect()).rejects.toThrow(/missing after initialization/);
  });

  test("rejects a pre-existing world-readable directory", async () => {
    if (process.platform === "win32") return;
    const dir = await fixture();
    await chmod(dir, 0o755);
    await expect(createFsWalletSpendStateStoreV1({
      dir,
      integrityKey: KEY,
    })).rejects.toThrow(/not private/);
  });
});

describe("canonical wallet identity", () => {
  const BARE = WALLET.slice(2);
  const MIXED_CASE = `0x${"1A".repeat(10)}${"1a".repeat(10)}`;

  async function filesystemAuthority(dir: string, wallet: string) {
    const store = await createFsWalletSpendStateStoreV1({ dir, integrityKey: KEY });
    return createWalletSpendAuthorityV1(policy({ wallet }), {
      store,
      readBalance: async () => "1000",
      authenticateRecovery: async () => true,
      now: () => 1_000,
      leaseDurationMs: 100,
    });
  }

  async function expectOneBudget(first: string, second: string): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), "dacs-wallet-spend-"));
    dirs.push(dir);
    const early = await filesystemAuthority(dir, first);
    const late = await filesystemAuthority(dir, second);
    const claim = await early.reserve(reservation("one", { wallet: first }));
    expect(claim.status).toBe("reserved");
    expect(await late.reserve(reservation("two", { wallet: second }))).toMatchObject({
      status: "denied",
      reason: "concurrency-limit",
    });
    expect(await late.inspect()).toMatchObject({ activeEffects: 1 });
    expect(late.policyHash).toBe(early.policyHash);
  }

  test("0x and bare spellings of one wallet share one budget in the filesystem store", async () => {
    await expectOneBudget(WALLET, BARE);
  });

  test("mixed letter case of one wallet shares one budget in the filesystem store", async () => {
    await expectOneBudget(MIXED_CASE, WALLET);
  });

  test("capture writes the policy wallet in canonical form", () => {
    const captured = captureWalletSpendPolicyV1(policy({ wallet: BARE.toUpperCase() }));
    expect(captured.wallet).toBe(WALLET);
    expect(canonicalWalletSpendWalletV1(`0X${BARE.toUpperCase()}`)).toBe(WALLET);
  });

  test("a 32-byte hex wallet is canonical too", () => {
    const demosWallet = `0x${"3c".repeat(32)}`;
    expect(canonicalWalletSpendWalletV1(demosWallet.slice(2).toUpperCase())).toBe(demosWallet);
  });

  test.each([
    ["a label", "wallet-1"],
    ["an empty string", ""],
    ["a bare prefix", "0x"],
    ["a 30-byte hex string", `0x${"1a".repeat(30)}`],
    ["non-hex digits", `0x${"zz".repeat(20)}`],
    ["surrounding space", ` ${WALLET}`],
  ])("a wallet with no canonical form is refused at capture: %s", (_label, wallet) => {
    expect(canonicalWalletSpendWalletV1(wallet)).toBeNull();
    expect(() => createWalletSpendAuthorityV1(policy({ wallet }), {
      store: createInMemoryWalletSpendStateStore(),
      readBalance: async () => "1000",
      authenticateRecovery: async () => true,
    })).toThrow(/20-byte or 32-byte hex address/);
  });

  test("a reservation may use any spelling of the policy wallet and keeps it", async () => {
    const retained = createInMemoryWalletSpendStateStore();
    let storedScope = "";
    const wallet = authority({ store: {
      async transact(scope, operation) {
        storedScope = scope;
        return retained.transact(scope, operation);
      },
    } });
    const claim = await wallet.reserve(reservation("one", { wallet: BARE }));
    expect(claim.status).toBe("reserved");
    const stored = await retained.transact(storedScope, (state) => {
      if (!state) throw new Error("missing state");
      return { state, value: state };
    });
    expect(stored?.reservations.map((entry) => entry.reservation.wallet)).toEqual([BARE]);
    await expect(wallet.reserve(reservation("two", { wallet: `0x${"4d".repeat(20)}` })))
      .rejects.toThrow(/invalid shape or scope/);
  });

  test("a retry of one reservation id in another spelling of the wallet finds the held claim", async () => {
    const wallet = authority({});
    const first = await wallet.reserve(reservation("one", { wallet: WALLET }));
    expect(first.status).toBe("reserved");
    for (const spelling of [BARE, BARE.toUpperCase(), MIXED_CASE, `0X${BARE.toUpperCase()}`]) {
      expect(await wallet.reserve(reservation("one", { wallet: spelling }))).toMatchObject({
        status: "held",
        stage: "reserved",
        bindingHash: first.status === "reserved" ? first.permit.bindingHash : "",
      });
    }
    expect(await wallet.inspect()).toMatchObject({ activeEffects: 1 });

    await expect(wallet.reserve(reservation("one", { wallet: `0x${"4d".repeat(20)}` })))
      .rejects.toThrow(/invalid shape or scope/);
    expect(await wallet.reserve(reservation("one", { wallet: BARE, payee: "seller-2" })))
      .toMatchObject({ status: "conflict" });
  });
});


test("binds the authorization validBefore once when a hold is reserved", async () => {
  const retained = createInMemoryWalletSpendStateStore();
  const selected = policy();
  let storedScope = "";
  const store: WalletSpendStateStore = {
    async transact(scope, operation) {
      storedScope = scope;
      return retained.transact(scope, operation);
    },
  };
  let now = 1_000;
  let value: unknown = 1_900_000_000;
  const calls: unknown[] = [];
  const dependencies = { store, readBalance: async () => "1000",
    authenticateRecovery: async () => true, now: () => now,
    leaseDurationMs: 100, owner: "binding-worker" };
  const wallet = createWalletSpendAuthorityV1(selected, { ...dependencies,
    bindAuthorizationValidBefore: async (input) => {
      calls.push(input);
      if (value instanceof Error) throw value;
      return value as number;
    } });
  const item = retryableReservation("authorization");
  const claim = await wallet.reserve(item, { authorizationWindowSeconds: 120 });
  if (claim.status !== "reserved") throw new Error("expected reservation");
  expect(calls).toEqual([{ reservation: item, authorizationWindowSeconds: 120 }]);
  expect(claim.permit.authorizationValidBefore).toBe(value);
  const snapshot = () => retained.transact(storedScope, (state) => {
    if (!state) throw new Error("missing state");
    return { state, value: state };
  });
  const original = await snapshot();
  expect(original?.reservations[0]).toMatchObject({ authorizationValidBefore: value });
  expect((await wallet.reserve(item)).status).toBe("held");
  expect(calls).toHaveLength(1);
  expect(await snapshot()).toEqual(original);
  const permit = {
    reservationId: claim.permit.reservationId, bindingHash: claim.permit.bindingHash,
    settlementBindingHash: claim.permit.settlementBindingHash, reservation: item,
    owner: claim.permit.owner, generation: claim.permit.generation,
    authorizationValidBefore: claim.permit.authorizationValidBefore,
  };
  await expect(resumeWalletSpendAuthorityOperationV1(wallet, {
    operation: "begin", permit: { ...permit, authorizationValidBefore: 1_900_000_001 },
  })).rejects.toThrow("wallet spend claimed operation replay is stale");
  expect((await snapshot())?.reservations[0]?.stage).toBe("reserved");
  await resumeWalletSpendAuthorityOperationV1(wallet, { operation: "begin", permit });
  expect((await snapshot())?.reservations[0]?.stage).toBe("effect-pending");
  now = 1_101;
  await wallet.reconcile(item, { disposition: "terminal-absent", evidenceHash: HASH_C });
  expect((await snapshot())?.reservations[0]).toMatchObject({
    stage: "released", authorizationValidBefore: value,
  });
  value = 1_900_000_100;
  const next = await wallet.reserve(item);
  expect(calls).toHaveLength(2);
  expect(next.status === "reserved" && next.permit.authorizationValidBefore).toBe(value);
  expect((await snapshot())?.reservations[0]?.authorizationValidBefore).toBe(value);
  for (const invalid of [new Error("chain read failed"), 0, -1, 1.5, "1", 2 ** 53]) {
    const cleanStore = createInMemoryWalletSpendStateStore();
    const broken = createWalletSpendAuthorityV1(selected, { ...dependencies, store: cleanStore,
      bindAuthorizationValidBefore: async () => {
        if (invalid instanceof Error) throw invalid;
        return invalid as number;
      } });
    if (!original) throw new Error("missing state");
    await cleanStore.transact(storedScope, () => ({
      state: { ...original, reservations: [] }, value: undefined,
    }));
    const readState = () => cleanStore.transact(storedScope, (state) => {
      if (!state) throw new Error("missing state");
      return { state, value: canonicalize(state) };
    });
    const before = await readState();
    await expect(broken.reserve(item)).rejects.toThrow("wallet spend authorization validBefore is unavailable");
    expect(await readState()).toEqual(before);
  }
  for (const invalid of [0, "120"]) {
    await expect(wallet.reserve(item, { authorizationWindowSeconds: invalid as number }))
      .rejects.toThrow();
    expect(calls).toHaveLength(2);
  }
  const plainStore = createInMemoryWalletSpendStateStore();
  const unbound = createWalletSpendAuthorityV1(selected, { ...dependencies, store: plainStore });
  const plain = await unbound.reserve(item);
  expect(plain.status === "reserved" && plain.permit).not.toHaveProperty("authorizationValidBefore");
  await plainStore.transact(storedScope, (state) => {
    if (!state) throw new Error("missing state");
    expect(state.reservations[0]).not.toHaveProperty("authorizationValidBefore");
    return { state, value: undefined };
  });
  await retained.transact(storedScope, (state) => {
    if (!state) throw new Error("missing state");
    return { state: { ...state, reservations: state.reservations.map((row) => ({
      ...row, authorizationValidBefore: "1" as never,
    })) }, value: undefined };
  });
  await expect(wallet.inspect()).rejects.toThrow("wallet spend state has an invalid reservation shape");
});

test("an authorization window without an expiry binder is denied before any hold is taken", async () => {
  const wallet = authority({});
  expect(await wallet.reserve(reservation("windowed"), { authorizationWindowSeconds: 120 }))
    .toEqual({ status: "denied", reason: "authorization-window-unsupported" });
  expect(await wallet.inspect()).toMatchObject({ activeEffects: 0 });
  // The one concurrency slot is still free, and the same id can still be reserved without a window.
  expect((await wallet.reserve(reservation("windowed"))).status).toBe("reserved");
  // A window request for an id that already holds a row reports that row, not the missing binder.
  expect((await wallet.reserve(reservation("windowed"), { authorizationWindowSeconds: 120 })).status).toBe("held");
});

describe("an absence claim is released only against the hold it was checked on", () => {
  const absence = { disposition: "terminal-absent" as const, evidenceHash: HASH_C };
  const notInvoked = { disposition: "not-invoked" as const, evidenceHash: HASH_C };
  type Hold = Parameters<WalletSpendAuthorityDependenciesV1["authenticateRecovery"]>[2];

  function recording(authenticate: (
    observation: Readonly<WalletSpendRecoveryObservationV1>,
    hold: Hold,
  ) => Promise<boolean> | boolean = () => true) {
    const clock = { value: 1_000 };
    const seen: { disposition: string; hold: Hold }[] = [];
    const wallet = createWalletSpendAuthorityV1(policy(), {
      store: createInMemoryWalletSpendStateStore(),
      readBalance: async () => "1000",
      authenticateRecovery: async (_reservation, observation, hold) => {
        seen.push({ disposition: observation.disposition, hold });
        return authenticate(observation, hold);
      },
      bindAuthorizationValidBefore: async () => 1_900_000_000 + clock.value,
      now: () => clock.value,
      owner: "worker-1",
      leaseDurationMs: 100,
    });
    return { wallet, clock, seen };
  }

  test("hands the authenticator the current hold's generation and expiry, and none for a settlement", async () => {
    const { wallet, clock, seen } = recording();
    const item = retryableReservation("one");
    const claim = await wallet.reserve(item, { authorizationWindowSeconds: 120 });
    if (claim.status !== "reserved") throw new Error("expected reservation");
    await claim.permit.beginEffect();
    clock.value = 1_101;
    expect(await wallet.reconcile(item, absence)).toBe("released");
    expect(seen).toEqual([{
      disposition: "terminal-absent",
      hold: { generation: claim.permit.generation, authorizationValidBefore: 1_900_001_000 },
    }]);
    const again = await wallet.reserve(item);
    if (again.status !== "reserved") throw new Error("expected reservation");
    await again.permit.beginEffect();
    await again.permit.settle(settled() as Extract<WalletSpendRecoveryObservationV1, { disposition: "settled" }>);
    expect(seen[1]).toEqual({ disposition: "settled", hold: undefined });
  });

  test("a hold without a bound expiry is passed on with its generation alone", async () => {
    const seen: Hold[] = [];
    const clock = { value: 1_000 };
    const wallet = createWalletSpendAuthorityV1(policy(), {
      store: createInMemoryWalletSpendStateStore(),
      readBalance: async () => "1000",
      authenticateRecovery: async (_reservation, _observation, hold) => {
        seen.push(hold);
        return true;
      },
      now: () => clock.value,
      owner: "worker-1",
      leaseDurationMs: 100,
    });
    const item = reservation("one");
    const claim = await wallet.reserve(item);
    if (claim.status !== "reserved") throw new Error("expected reservation");
    clock.value = 1_101;
    await wallet.reconcile(item, notInvoked);
    expect(seen).toEqual([{ generation: claim.permit.generation }]);
  });

  test("refuses an absence for a missing or different reservation before the authenticator runs", async () => {
    const { wallet, seen } = recording();
    await expect(wallet.reconcile(reservation("none"), absence))
      .rejects.toThrow("wallet spend absence does not match a reservation");
    const claim = await wallet.reserve(reservation("one"));
    if (claim.status !== "reserved") throw new Error("expected reservation");
    await expect(wallet.reconcile(reservation("one", { payee: "seller-2" }), absence))
      .rejects.toThrow("wallet spend absence does not match a reservation");
    expect(seen).toEqual([]);
  });

  for (const [name, effect, observation] of [
    ["a hold released and reserved again during the check", false, absence],
    ["an effect-pending hold reserved again during the check", true, absence],
    ["a hold released and reserved again during a not-invoked check", false, notInvoked],
  ] as const) {
    test(`refuses the release for ${name}`, async () => {
      let nested = false;
      let again: Awaited<ReturnType<ReturnType<typeof recording>["wallet"]["reserve"]>> | undefined;
      const harness = recording(async () => {
        if (nested) return true;
        nested = true;
        await harness.wallet.reconcile(item, absence);
        again = await harness.wallet.reserve(item);
        if (again.status !== "reserved") throw new Error("expected reservation");
        if (effect) await again.permit.beginEffect();
        harness.clock.value += 1_000;
        return true;
      });
      const item = retryableReservation("one");
      const first = await harness.wallet.reserve(item);
      if (first.status !== "reserved") throw new Error("expected reservation");
      harness.clock.value = 1_101;
      await expect(harness.wallet.reconcile(item, observation))
        .rejects.toThrow("wallet spend absence was checked against another hold");
      if (again?.status !== "reserved") throw new Error("expected a second hold");
      expect((await harness.wallet.inspect()).activeEffects).toBe(1);
      harness.clock.value += 1_000;
      expect(await harness.wallet.reconcile(item, observation)).toBe("released");
    });
  }

  test("refuses the release when the hold's expiry changed during the check under the same generation", async () => {
    const lineage = "expiry-lineage";
    const memory = createInMemoryWalletSpendStateStore();
    const clock = { value: 1_000 };
    const wallet = createWalletSpendAuthorityV1(policy(), {
      store: { ...memory, lineageScope: () => lineage },
      readBalance: async () => "1000",
      authenticateRecovery: async () => {
        await memory.transact(lineage, (current) => {
          if (current === null) throw new Error("expected state");
          return {
            state: {
              ...current,
              reservations: current.reservations.map((row) => ({
                ...row, authorizationValidBefore: (row.authorizationValidBefore ?? 0) + 60,
              })),
            },
            value: undefined,
          };
        });
        return true;
      },
      bindAuthorizationValidBefore: async () => 1_900_001_000,
      now: () => clock.value,
      owner: "worker-1",
      leaseDurationMs: 100,
    });
    const item = reservation("one");
    const claim = await wallet.reserve(item, { authorizationWindowSeconds: 120 });
    if (claim.status !== "reserved") throw new Error("expected reservation");
    clock.value = 1_101;

    await expect(wallet.reconcile(item, absence))
      .rejects.toThrow("wallet spend absence was checked against another hold");
    expect((await wallet.inspect()).activeEffects).toBe(1);
  });

  test("a check that finds the hold already released by the same evidence still answers existing", async () => {
    const { wallet, clock } = recording();
    const item = reservation("one");
    await wallet.reserve(item);
    clock.value = 1_101;
    expect(await wallet.reconcile(item, absence)).toBe("released");
    expect(await wallet.reconcile(item, absence)).toBe("existing");
  });
});
