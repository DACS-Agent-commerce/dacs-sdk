import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { it } from "vitest";

import { payDemUnbegunHoldEvidenceHash } from "../../src/rails/payDemUnbegunHold.js";
import {
  createWalletSpendAuthorityV1,
  type WalletSpendPolicyV1,
  type WalletSpendReservationV1,
} from "../../src/rails/walletSpendAuthority.js";
import { createFsWalletSpendStateStoreV1 } from "../../src/rails/walletSpendAuthorityFs.js";

const CHILD_WALLET = `0x${"2b".repeat(20)}`;
const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until the parent has seen every process ready and starts them together. */
async function untilStarted(start: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (true) {
    try {
      await readFile(start, "utf8");
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (Date.now() >= deadline) throw new Error("wallet spend child start timed out");
      await wait(5);
    }
  }
}

const SIDE = process.env.DACS_WALLET_SPEND_SIDE;

it.skipIf(process.env.DACS_WALLET_SPEND_CHILD !== "1" || SIDE !== undefined)(
  "reserves through a real independent wallet-spend process",
  async () => {
    const dir = process.env.DACS_WALLET_SPEND_DIR;
    const ready = process.env.DACS_WALLET_SPEND_READY;
    const start = process.env.DACS_WALLET_SPEND_START;
    const output = process.env.DACS_WALLET_SPEND_OUTPUT;
    const reservationId = process.env.DACS_WALLET_SPEND_RESERVATION;
    if (!dir || !ready || !start || !output || !reservationId) {
      throw new Error("wallet spend child configuration is missing");
    }
    const key = Buffer.from(process.env.DACS_WALLET_SPEND_KEY ?? "", "hex");
    const policy: WalletSpendPolicyV1 = {
      policyVersion: "1",
      policyId: "child-policy",
      wallet: CHILD_WALLET,
      chainId: "demos:testnet",
      maximumConcurrentEffects: 1,
      maximumRetainedReservations: 10,
      assets: [{
        asset: "DEM-OS",
        maximumPerOrderDebit: "100",
        maximumNetworkFeeDebit: "10",
        minimumReserve: "100",
        rollingWindowMs: 86_400_000,
        maximumRollingEffects: 10,
        maximumRollingDebit: "1000",
        maximumCumulativeDebit: "1000",
        maximumCounterpartyDebit: "1000",
      }],
    };
    const store = await createFsWalletSpendStateStoreV1({ dir, integrityKey: key });
    const authority = createWalletSpendAuthorityV1(policy, {
      store,
      readBalance: async () => "1000",
      authenticateRecovery: async () => true,
      owner: `child-${process.pid}`,
      now: () => 1_000,
    });
    const reservation: WalletSpendReservationV1 = {
      reservationVersion: "1",
      reservationId,
      jobId: `job-${reservationId}`,
      phaseIndex: 0,
      phase: "pay-dem",
      agreementHash: "a".repeat(64),
      settlementBindingHash: "c".repeat(64),
      railId: "pay-dem",
      railDefinitionHash: "b".repeat(64),
      wallet: CHILD_WALLET,
      chainId: "demos:testnet",
      payee: "seller",
      finality: { model: "bft-final" },
      debits: [{
        asset: "DEM-OS",
        purpose: "service",
        expectedAmount: "90",
        maximumAmount: "90",
      }],
    };
    await writeFile(ready, String(process.pid), { mode: 0o600 });
    await untilStarted(start);
    const save = (outcome: unknown) => writeFile(output, JSON.stringify(outcome), { mode: 0o600 });
    if (process.env.DACS_WALLET_SPEND_END_UNPAID === "1") {
      await save({ status: await authority.reconcile(reservation, {
        disposition: "not-invoked", evidenceHash: payDemUnbegunHoldEvidenceHash(reservationId, "unpaid"),
      }).catch(() => "refused") });
      return;
    }
    const claim = await authority.reserve(reservation);
    await save({ status: claim.status, ...(claim.status === "denied" ? { reason: claim.reason } : {}) });
  },
  15_000,
);

/**
 * One of two processes on the same wallet files. The "begin" one holds an order per round and records that
 * its sending begins; the "end" one, whose clock says that the lease is over, ends the same order unpaid.
 */
it.skipIf(process.env.DACS_WALLET_SPEND_CHILD !== "1" || SIDE === undefined)(
  "begins or ends DEM orders at the same moment as another process",
  async () => {
    const env = (name: string): string => {
      const value = process.env[`DACS_WALLET_SPEND_${name}`];
      if (!value) throw new Error("wallet spend child configuration is missing");
      return value;
    };
    const dir = env("DIR");
    const rounds = Number(env("ROUNDS"));
    const total = String(rounds * 1_000);
    const begins = SIDE === "begin";
    const leaseDurationMs = 60_000;
    const authority = createWalletSpendAuthorityV1({
      policyVersion: "1", policyId: "round-policy", wallet: CHILD_WALLET, chainId: "demos:testnet",
      maximumConcurrentEffects: rounds, maximumRetainedReservations: rounds,
      assets: [{
        asset: "DEM-OS", maximumPerOrderDebit: "100", maximumNetworkFeeDebit: "10", minimumReserve: "0",
        rollingWindowMs: 86_400_000, maximumRollingEffects: rounds, maximumRollingDebit: total,
        maximumCumulativeDebit: total, maximumCounterpartyDebit: total,
      }],
    }, {
      store: await createFsWalletSpendStateStoreV1({ dir, integrityKey: Buffer.from(env("KEY"), "hex") }),
      readBalance: async () => total,
      authenticateRecovery: async () => true,
      owner: `child-${process.pid}`,
      leaseDurationMs,
      now: () => begins ? 1_000 : 1_001 + leaseDurationMs,
    });
    const orders = Array.from({ length: rounds }, (_, round): WalletSpendReservationV1 => ({
      reservationVersion: "1", reservationId: `round-${round}`, jobId: `job-${round}`, phaseIndex: 0, phase: "pay-dem",
      agreementHash: "a".repeat(64), settlementBindingHash: "c".repeat(64), railId: "pay-dem",
      railDefinitionHash: "b".repeat(64), wallet: CHILD_WALLET, chainId: "demos:testnet", payee: "seller",
      finality: { model: "bft-final" },
      debits: [{ asset: "DEM-OS", purpose: "service", expectedAmount: "90", maximumAmount: "90" }],
    }));
    const actions: (() => Promise<string>)[] = [];
    for (const order of orders) {
      if (begins) {
        const claim = await authority.reserve(order);
        if (claim.status !== "reserved") throw new Error(`expected a hold, got ${claim.status}`);
        actions.push(() => claim.permit.beginEffect().then(() => "begun"));
      } else {
        actions.push(() => authority.reconcile(order, {
          disposition: "not-invoked", evidenceHash: payDemUnbegunHoldEvidenceHash(order.reservationId, "unpaid"),
        }));
      }
    }
    await writeFile(env("READY"), String(process.pid), { mode: 0o600 });
    await untilStarted(env("START"));

    const deadline = Date.now() + 45_000;
    /** Goes on once both processes are here. */
    const meet = async (name: string): Promise<void> => {
      await writeFile(join(dir, `${name}-${SIDE}`), "", { mode: 0o600 });
      const other = join(dir, `${name}-${begins ? "end" : "begin"}`);
      while (!existsSync(other)) {
        if (Date.now() >= deadline) throw new Error("the other wallet spend child did not come");
        await new Promise((resolve) => { setImmediate(resolve); });
      }
    };
    const outcomes: string[] = [];
    for (const [round, action] of actions.entries()) {
      await meet(`round-${round}`);
      // The process that arrived last sees the other one first, so each side gets its head starts.
      if (round % 3 === (begins ? 1 : 2)) await wait(round % 5);
      outcomes.push(await action().catch((error: unknown) => (error as Error).message));
    }
    await meet("done");
    const stored: string[] = [];
    for (const order of orders) {
      const claim = await authority.reserve(order);
      stored.push(claim.status === "held" ? claim.stage : claim.status);
    }
    await writeFile(env("OUTPUT"), JSON.stringify({ outcomes, stored }), { mode: 0o600 });
  },
  60_000,
);
