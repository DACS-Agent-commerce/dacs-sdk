import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  FIXED_PRICE_X402_COMMERCE_PROFILE,
  FIXED_PRICE_X402_COORDINATOR_STORE_VERSION,
  FIXED_PRICE_X402_REGISTRY_INDEX_REF,
  FIXED_PRICE_X402_STANDARD_REVISION,
  type FixedPriceX402EffectFence,
  type FixedPriceX402OrderRecord,
  type FixedPriceX402TrackOperationResult,
  type FixedPriceX402TrackOperationInput,
} from "@kynesyslabs/dacs/commerce";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DACS_NODE_LIVE_PROFILE,
  createDacsLiveEffectTrackV1,
  DacsLiveEffectInputControlError,
  type DacsLiveEffectAdapterV1,
} from "../src/index.js";
import {
  openDacsNodeSqliteDatabase,
  type DacsNodeSqliteDatabase,
} from "../src/sqlite.js";

const JOB_ID = "01J8ME0SXKQ4T9V2RC5HJ6WX7D";
const BUYER = `did:demos:agent:${"11".repeat(32)}`;
const SELLER = `did:demos:agent:${"22".repeat(32)}`;
const BINDING_HASH = "a".repeat(64);
const LOCAL_BINDING_HASH = "b".repeat(64);
const EFFECT_ID = "dacs-fixed-price-x402:v1:buyer:payment:test-effect";

interface EffectInput {
  jobId: string;
  amount: string;
}

interface EffectResult {
  reference: string;
  authenticationHash: string;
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
        registryIndexHash: "c".repeat(64),
        railDefinitionRef: "dacs4:rail:x402%3Adefault:1",
        railDefinitionHash: "d".repeat(64),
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
    idempotencyKey: EFFECT_ID,
    assertCurrent: async () => undefined,
  };
  return { order: order(), fence };
}

describe("durable live irreversible-effect track", () => {
  const roots: string[] = [];
  const databases: DacsNodeSqliteDatabase[] = [];

  async function database(): Promise<DacsNodeSqliteDatabase> {
    const directory = mkdtempSync(join(tmpdir(), "dacs-live-effect-"));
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

  function track(
    opened: DacsNodeSqliteDatabase,
    adapter: DacsLiveEffectAdapterV1<EffectInput, EffectResult>,
  ) {
    return createDacsLiveEffectTrackV1({
      database: opened,
      kind: "payment",
      role: "buyer",
      track: "payment",
      workerId: "effect-worker",
      retryDelayMs: 1,
      buildInput: ({ order: retained }) => ({
        jobId: retained.jobId,
        amount: "1",
      }),
      adapter,
      projectResult: (result) => result,
    });
  }

  afterEach(() => {
    for (const opened of databases.splice(0).reverse()) opened.close();
    for (const directory of roots.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("retries read-only preparation without admitting an irreversible intent", async () => {
    const opened = await database();
    const buildInput = vi.fn()
      .mockRejectedValueOnce(new DacsLiveEffectInputControlError(
        "pending-retry",
        "x402-challenge-unavailable",
      ))
      .mockResolvedValueOnce({ jobId: JOB_ID, amount: "1" });
    const execute = vi.fn(async () => ({
      reference: "evm:payment:prepared",
      authenticationHash: "9".repeat(64),
    }));
    const operation = createDacsLiveEffectTrackV1({
      database: opened,
      kind: "payment",
      role: "buyer",
      track: "payment",
      workerId: "effect-worker",
      retryDelayMs: 1,
      buildInput,
      adapter: { execute, reconcile: vi.fn() },
      projectResult: (result) => result,
    });

    await expect(operation(operationInput())).resolves.toMatchObject({
      status: "pending-retry",
      reasonCode: "x402-challenge-unavailable",
    });
    expect(opened.loadEffect("payment", EFFECT_ID)).toBeUndefined();
    expect(execute).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 3));
    await expect(operation(operationInput())).resolves.toMatchObject({ status: "final" });
    expect(execute).toHaveBeenCalledOnce();
  });

  it("performs once and re-reads the retained completion before replaying it without executing again", async () => {
    const opened = await database();
    const buildInput = vi.fn(async () => ({ jobId: JOB_ID, amount: "1" }));
    const execute = vi.fn(async ({ fence }) => {
      await fence.assertCurrent();
      return {
        reference: "evm:payment:1",
        authenticationHash: "e".repeat(64),
      };
    });
    const reconcile = vi.fn();
    const reauthenticate = vi.fn(async () => ({
      status: "completed" as const,
      result: {
        reference: "evm:payment:1",
        authenticationHash: "e".repeat(64),
      },
    }));
    const operation = createDacsLiveEffectTrackV1({
      database: opened,
      kind: "payment",
      role: "buyer",
      track: "payment",
      workerId: "effect-worker",
      retryDelayMs: 1,
      buildInput,
      adapter: { execute, reconcile, reauthenticate },
      projectResult: (result) => result,
    });

    await expect(operation(operationInput())).resolves.toEqual({
      status: "final",
      outcome: "success",
      reference: "evm:payment:1",
      authenticationHash: "e".repeat(64),
    });
    expect(reauthenticate).not.toHaveBeenCalled();
    await expect(operation(operationInput())).resolves.toMatchObject({
      status: "final",
      reference: "evm:payment:1",
    });
    expect(reauthenticate).toHaveBeenCalledTimes(1);
    expect(reauthenticate).toHaveBeenCalledWith(expect.objectContaining({
      input: { jobId: JOB_ID, amount: "1" },
    }));
    expect(execute).toHaveBeenCalledTimes(1);
    expect(reconcile).not.toHaveBeenCalled();
    expect(buildInput).toHaveBeenCalledTimes(1);
    expect(opened.loadEffect("payment", EFFECT_ID)).toMatchObject({
      state: "completed",
      idempotencyKey: EFFECT_ID,
    });
  });

  it("replays the retained completion as before when the adapter has no re-read", async () => {
    const opened = await database();
    const execute = vi.fn(async () => ({
      reference: "evm:payment:plain",
      authenticationHash: "4".repeat(64),
    }));
    const operation = track(opened, { execute, reconcile: vi.fn() });

    await operation(operationInput());
    await expect(operation(operationInput())).resolves.toMatchObject({
      status: "final",
      reference: "evm:payment:plain",
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  describe("replaying a completed effect", () => {
    const COMPLETED: EffectResult = {
      reference: "evm:payment:completed",
      authenticationHash: "5".repeat(64),
    };

    async function completedTrack(
      reauthenticate: DacsLiveEffectAdapterV1<EffectInput, EffectResult>["reauthenticate"],
    ) {
      const opened = await database();
      const execute = vi.fn(async () => COMPLETED);
      const operation = track(opened, {
        execute,
        reconcile: vi.fn(),
        reauthenticate,
      });
      await expect(operation(operationInput())).resolves.toMatchObject({
        status: "final",
      });
      return { opened, execute, operation };
    }

    it("replays matching projected evidence as final without changing the completed record", async () => {
      const { opened, execute, operation } = await completedTrack(async () => ({
        status: "completed" as const,
        result: COMPLETED,
      }));
      const stored = opened.loadEffect("payment", EFFECT_ID);
      execute.mockClear();

      const outcome: FixedPriceX402TrackOperationResult =
        await operation(operationInput());

      expect(outcome).toEqual({
        status: "final",
        outcome: "success",
        reference: COMPLETED.reference,
        authenticationHash: COMPLETED.authenticationHash,
      });
      expect(execute).not.toHaveBeenCalled();
      expect(opened.loadEffect("payment", EFFECT_ID)).toEqual(stored);
    });

    it("retries reauthentication when a fresh completed observation cannot be projected", async () => {
      const reauthenticate = vi.fn()
        .mockResolvedValueOnce({
          status: "completed" as const,
          result: { ...COMPLETED, reference: "" },
        })
        .mockResolvedValueOnce({
          status: "completed" as const,
          result: COMPLETED,
        });
      const { opened, execute, operation } = await completedTrack(reauthenticate);
      const stored = opened.loadEffect("payment", EFFECT_ID);
      execute.mockClear();

      const outcome: FixedPriceX402TrackOperationResult =
        await operation(operationInput());

      expect(outcome).toEqual({
        status: "indeterminate",
        reasonCode: "effect-reauthentication-unavailable",
        retryAt: expect.any(Number),
      });
      expect(execute).not.toHaveBeenCalled();
      expect(opened.loadEffect("payment", EFFECT_ID)).toEqual(stored);

      const retriedOutcome: FixedPriceX402TrackOperationResult =
        await operation(operationInput());

      expect(retriedOutcome).toEqual({
        status: "final",
        outcome: "success",
        reference: COMPLETED.reference,
        authenticationHash: COMPLETED.authenticationHash,
      });
      expect(reauthenticate).toHaveBeenCalledTimes(2);
      expect(execute).not.toHaveBeenCalled();
      expect(opened.loadEffect("payment", EFFECT_ID)).toEqual(stored);
    });

    it("does not report completion when the re-read finds a different transaction", async () => {
      const { opened, execute, operation } = await completedTrack(async () => ({
        status: "completed" as const,
        result: { ...COMPLETED, reference: "evm:payment:other" },
      }));
      const stored = opened.loadEffect("payment", EFFECT_ID);
      execute.mockClear();

      await expect(operation(operationInput())).resolves.toEqual({
        status: "operator-action",
        reasonCode: "effect-replay-result-mismatch",
      });
      expect(execute).not.toHaveBeenCalled();
      expect(opened.loadEffect("payment", EFFECT_ID)).toEqual(stored);
      expect(opened.loadEffect("payment", EFFECT_ID)).toMatchObject({
        state: "completed",
      });
    });

    it("does not report completion when the re-read finds the payment absent", async () => {
      const { execute, operation } = await completedTrack(async () => ({
        status: "absent" as const,
        absenceProofHash: "6".repeat(64),
      }));

      await expect(operation(operationInput())).resolves.toEqual({
        status: "operator-action",
        reasonCode: "effect-replay-record-absent",
      });
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it("does not report completion when the re-read is unavailable and reports it once the read works", async () => {
      const reauthenticate = vi.fn()
        .mockRejectedValueOnce(new Error("node unreachable"))
        .mockResolvedValueOnce({ status: "completed", result: COMPLETED });
      const { execute, operation } = await completedTrack(reauthenticate);

      await expect(operation(operationInput())).resolves.toMatchObject({
        status: "indeterminate",
        reasonCode: "effect-reauthentication-unavailable",
      });
      await expect(operation(operationInput())).resolves.toMatchObject({
        status: "final",
        reference: COMPLETED.reference,
      });
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it("keeps the cause and retry time of an indeterminate re-read", async () => {
      const { opened, operation } = await completedTrack(async () => ({
        status: "indeterminate" as const,
        reasonCode: "chain-read-timeout",
      }));

      await expect(operation(operationInput())).resolves.toMatchObject({
        status: "indeterminate",
        reasonCode: "chain-read-timeout",
        retryAt: expect.any(Number),
      });
      expect(opened.loadEffect("payment", EFFECT_ID)).toMatchObject({
        state: "completed",
      });
    });

    it("keeps the reason of a re-read that needs an operator", async () => {
      const { operation } = await completedTrack(async () => ({
        status: "operator-action" as const,
        reasonCode: "chain-record-failed",
      }));

      await expect(operation(operationInput())).resolves.toEqual({
        status: "operator-action",
        reasonCode: "chain-record-failed",
      });
    });

    it("gives the re-read a read-only fence", async () => {
      let checkpointError: unknown;
      const { operation } = await completedTrack(async ({ fence }) => {
        await fence.assertCurrent();
        checkpointError = await fence.checkpoint("late", { v: 1 }).catch((error: unknown) => error);
        return { status: "completed" as const, result: COMPLETED };
      });

      await expect(operation(operationInput())).resolves.toMatchObject({
        status: "final",
      });
      expect(checkpointError).toMatchObject({ reasonCode: "effect-replay-read-only" });
    });
  });

  describe("taking up an effect with beforeFirstClaim", () => {
    const INPUT: EffectInput = { jobId: JOB_ID, amount: "1" };
    const DONE: EffectResult = { reference: "evm:payment:taken-up", authenticationHash: "6".repeat(64) };

    /** A track over an effect whose input is stored, or not, as an earlier worker left it. */
    async function takingUp(
      stored: boolean, adapter: Partial<DacsLiveEffectAdapterV1<EffectInput, EffectResult>> = {},
      bindingHash = LOCAL_BINDING_HASH,
    ) {
      const opened = await database();
      if (stored) {
        opened.putEffectIntent({
          kind: "payment", effectId: EFFECT_ID, bindingHash, input: INPUT,
          idempotencyKey: EFFECT_ID, jobId: JOB_ID,
        });
      }
      const calls = {
        buildInput: vi.fn(async () => INPUT),
        beforeFirstClaim: vi.fn(async () => undefined),
        execute: vi.fn(async () => DONE),
      };
      const operation = createDacsLiveEffectTrackV1<EffectInput, EffectResult>({
        database: opened, kind: "payment", role: "buyer", track: "payment", workerId: "effect-worker", retryDelayMs: 1,
        buildInput: calls.buildInput, beforeFirstClaim: calls.beforeFirstClaim,
        adapter: { execute: calls.execute, reconcile: vi.fn(), ...adapter },
        projectResult: (result) => result,
      });
      return { opened, calls, run: () => operation(operationInput()) };
    }
    const claimedBefore = (opened: DacsNodeSqliteDatabase) => opened.claimEffect({
      kind: "payment", effectId: EFFECT_ID, bindingHash: LOCAL_BINDING_HASH, owner: "stopped-worker", leaseDurationMs: 1,
    });
    const afterLease = () => new Promise((resolve) => setTimeout(resolve, 5));

    it("asks before a stored input is claimed for the first time, and leaves it unclaimed when refused", async () => {
      const { opened, calls, run } = await takingUp(true);
      calls.beforeFirstClaim.mockRejectedValueOnce(new DacsLiveEffectInputControlError("pending-retry", "hold-still-runs"));
      await expect(run()).resolves.toMatchObject({ status: "pending-retry", reasonCode: "hold-still-runs" });
      expect(opened.loadEffect("payment", EFFECT_ID)).toMatchObject({ state: "intent", generation: 0 });
      expect(calls.execute).not.toHaveBeenCalled();

      await expect(run()).resolves.toMatchObject({ status: "final", reference: DONE.reference });
      expect(calls.beforeFirstClaim).toHaveBeenCalledTimes(2);
      expect(calls.beforeFirstClaim).toHaveBeenLastCalledWith(INPUT, expect.objectContaining({ order: order() }));
      expect(calls.buildInput).not.toHaveBeenCalled();
      expect(calls.execute).toHaveBeenCalledTimes(1);
    });

    it("does not ask for an effect that is stored under another binding", async () => {
      const { opened, calls, run } = await takingUp(true, {}, "3".repeat(64));
      await expect(run()).resolves.toMatchObject({ status: "operator-action", reasonCode: "effect-intent-conflict" });
      expect(calls.beforeFirstClaim).not.toHaveBeenCalled();
      expect(calls.execute).not.toHaveBeenCalled();
      expect(opened.loadEffect("payment", EFFECT_ID)).toMatchObject({ state: "intent", generation: 0 });
    });

    it("does not ask for an input that this worker has just built", async () => {
      const { calls, run } = await takingUp(false);
      await expect(run()).resolves.toMatchObject({ status: "final" });
      expect(calls.buildInput).toHaveBeenCalledTimes(1);
      expect(calls.beforeFirstClaim).not.toHaveBeenCalled();
    });

    it("does not ask once a worker claimed the effect, also when its absence is proven later", async () => {
      const { opened, calls, run } = await takingUp(true, {
        reconcile: async () => ({ status: "absent", absenceProofHash: "2".repeat(64) }),
      });
      claimedBefore(opened);
      await afterLease();
      await expect(run()).resolves.toMatchObject({ reasonCode: "effect-authoritatively-absent" });
      expect(calls.execute).not.toHaveBeenCalled();
      await afterLease();
      await expect(run()).resolves.toMatchObject({ status: "final" });
      expect(calls.beforeFirstClaim).not.toHaveBeenCalled();
    });
  });

  it("reconciles an ambiguous execute and never repeats it", async () => {
    const opened = await database();
    const execute = vi.fn(async () => {
      throw new Error("response lost after provider accepted the effect");
    });
    const reconcile = vi.fn(async () => ({
      status: "completed" as const,
      result: {
        reference: "evm:payment:reconciled",
        authenticationHash: "f".repeat(64),
      },
    }));
    const operation = track(opened, { execute, reconcile });

    await expect(operation(operationInput())).resolves.toMatchObject({
      status: "indeterminate",
      reasonCode: "effect-outcome-ambiguous",
    });
    await new Promise((resolve) => setTimeout(resolve, 3));
    await expect(operation(operationInput())).resolves.toMatchObject({
      status: "final",
      reference: "evm:payment:reconciled",
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(reconcile).toHaveBeenCalledTimes(1);
  });

  it("requires authoritative absence before the same effect may execute again", async () => {
    const opened = await database();
    const execute = vi.fn()
      .mockRejectedValueOnce(new Error("ambiguous"))
      .mockResolvedValueOnce({
        reference: "evm:payment:after-absence",
        authenticationHash: "1".repeat(64),
      });
    const reconcile = vi.fn(async () => ({
      status: "absent" as const,
      absenceProofHash: "2".repeat(64),
    }));
    const operation = track(opened, { execute, reconcile });

    await operation(operationInput());
    await new Promise((resolve) => setTimeout(resolve, 3));
    await expect(operation(operationInput())).resolves.toMatchObject({
      status: "pending-retry",
      reasonCode: "effect-authoritatively-absent",
    });
    expect(execute).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setTimeout(resolve, 3));
    await expect(operation(operationInput())).resolves.toMatchObject({
      status: "final",
      reference: "evm:payment:after-absence",
    });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(reconcile).toHaveBeenCalledTimes(1);
  });

  it("retains indeterminate reconciliation and does not authorize a repeat", async () => {
    const opened = await database();
    const execute = vi.fn(async () => {
      throw new Error("ambiguous");
    });
    const retryAt = opened.readTime() + 30_000;
    const reconcile = vi.fn(async () => ({
      status: "indeterminate" as const,
      reasonCode: "chain-read-indeterminate",
      retryAt,
    }));
    const operation = track(opened, { execute, reconcile });

    await operation(operationInput());
    await new Promise((resolve) => setTimeout(resolve, 3));
    await expect(operation(operationInput())).resolves.toMatchObject({
      status: "indeterminate",
      reasonCode: "chain-read-indeterminate",
      retryAt,
    });
    await expect(operation(operationInput())).resolves.toMatchObject({
      status: "indeterminate",
      reasonCode: "chain-read-indeterminate",
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(reconcile).toHaveBeenCalledTimes(1);
  });

  it("never repeats an effect whose durable result has an invalid projection", async () => {
    const opened = await database();
    const execute = vi.fn(async () => ({
      reference: "evm:payment:performed",
      authenticationHash: "3".repeat(64),
    }));
    const reconcile = vi.fn();
    const operation = createDacsLiveEffectTrackV1({
      database: opened,
      kind: "payment",
      role: "buyer",
      track: "payment",
      workerId: "effect-worker",
      retryDelayMs: 1,
      buildInput: () => ({ jobId: JOB_ID, amount: "1" }),
      adapter: { execute, reconcile },
      projectResult: () => ({ reference: "" }),
    });

    await expect(operation(operationInput())).resolves.toEqual({
      status: "operator-action",
      reasonCode: "effect-result-invalid",
    });
    await expect(operation(operationInput())).resolves.toEqual({
      status: "operator-action",
      reasonCode: "effect-result-invalid",
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(reconcile).not.toHaveBeenCalled();
    expect(opened.loadEffect("payment", EFFECT_ID)).toMatchObject({
      state: "completed",
    });
  });
});
