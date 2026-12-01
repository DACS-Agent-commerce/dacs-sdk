import { describe, expect, test, vi } from "vitest";

vi.mock("../../src/rails/payDemExecutionAuthority.js", async () =>
  import("../support/payDemExecutionAuthority.js"));

import type { SettleRequest } from "../../src/agent/runSessionCore.js";
import {
  payDemSettle,
  payDemSettleCore,
  type DemosNativeClient,
  type DemosTransferResult,
  type PayDemRail,
} from "../../src/rails/payDem.js";
import { evmErc20Settle, type EvmErc20Rail } from "../../src/rails/evmErc20.js";
import { durableSettlementLog } from "../support/durableSettlementLog.js";
import type { SettlementLog } from "../../src/rails/idempotency.js";

const PAYER = "c3".repeat(32);
const PAYEE = "d4".repeat(32);
const CLAIM = `did:demos:agent:${PAYEE}`;
const TX_HASH = "12".repeat(32);

function demosClient(): DemosNativeClient & { transfers: number } {
  const client = {
    transfers: 0,
    address: PAYER,
    async transfer(): Promise<DemosTransferResult> {
      client.transfers += 1;
      return {
        ok: true,
        state: "included",
        execution: "executed",
        hash: TX_HASH,
        blockNumber: 4242,
      };
    },
  };
  return client;
}

function demRequest(): SettleRequest {
  return {
    rail: "pay-dem",
    phase: "pay-dem",
    phaseIndex: 0,
    jobId: "job-restart",
    amount: "1",
    asset: "DEM",
    payee: CLAIM,
    expectedPayee: CLAIM,
  };
}

function demRail(client: DemosNativeClient): PayDemRail {
  return {
    address: PAYER,
    settle: (params) => payDemSettleCore(params, client),
  };
}

function ercRail(): EvmErc20Rail & { transfers: number } {
  const rail = {
    transfers: 0,
    address: "0xme",
    finalityBlocks: 12,
    async settle() {
      rail.transfers += 1;
      return {
        ok: true as const,
        txHash: "0x1",
        chainId: "eip155:84532",
        payer: rail.address,
        payee: "0xpayee",
        finality: { model: "block-depth" as const, finalityBlocks: 12 },
      };
    },
  };
  return rail;
}

const ercRequest: SettleRequest = {
  rail: "evm-erc20-usdc",
  phase: "pay-evm-erc20",
  amount: "1000000",
  asset: "USDC",
  payee: "0xpayee",
  expectedPayee: "0xpayee",
  jobId: "job-restart",
  phaseIndex: 0,
};
const ercCfg = {
  tokenAddress: "0xtoken",
  network: "eip155:84532",
  recipientEvm: "0xpayee",
};

function unreadableLog(): SettlementLog {
  const log = durableSettlementLog();
  log.readOutcome = async () => {
    throw new Error("settlement log disk unreadable");
  };
  return log;
}

describe("F-01 durable settlement log", () => {
  test("pay-DEM without a durable log fails closed before signing", () => {
    const client = demosClient();
    expect(() => payDemSettle(demRail(client), { network: "demos" }))
      .toThrow(/durable SettlementLog/);
    expect(client.transfers).toBe(0);
  });

  test("pay-DEM with an unreadable log fails closed before signing", async () => {
    const client = demosClient();
    const settle = payDemSettle(demRail(client), { network: "demos" }, {
      settlementLog: unreadableLog(),
    });
    await expect(settle(demRequest())).rejects.toThrow(/unreadable/);
    expect(client.transfers).toBe(0);
  });

  test("a restarted pay-DEM bridge does not broadcast a persisted job again", async () => {
    const client = demosClient();
    const settlementLog = durableSettlementLog();
    const rail = demRail(client);
    const first = payDemSettle(rail, { network: "demos" }, { settlementLog });
    await first(demRequest());
    expect(client.transfers).toBe(1);

    const restarted = payDemSettle(rail, { network: "demos" }, { settlementLog });
    await expect(restarted(demRequest())).rejects.toThrow(/rebroadcast|reuse/);
    expect(client.transfers).toBe(1);
  });

  test("ERC-20 without a durable log fails closed before transfer", () => {
    const rail = ercRail();
    expect(() => evmErc20Settle(rail, ercCfg)).toThrow(/durable SettlementLog/);
    expect(rail.transfers).toBe(0);
  });

  test("ERC-20 with an unreadable log fails closed before transfer", async () => {
    const rail = ercRail();
    const settle = evmErc20Settle(rail, ercCfg, { settlementLog: unreadableLog() });
    await expect(settle(ercRequest)).rejects.toThrow(/unreadable/);
    expect(rail.transfers).toBe(0);
  });

  test("a restarted ERC-20 bridge does not broadcast a persisted job again", async () => {
    const rail = ercRail();
    const settlementLog = durableSettlementLog();
    await evmErc20Settle(rail, ercCfg, { settlementLog })(ercRequest);
    const again = await evmErc20Settle(rail, ercCfg, { settlementLog })(ercRequest);
    expect(rail.transfers).toBe(1);
    expect(again.txHash).toBe("0x1");
  });

  test("an in-memory log is not accepted as the production pay-DEM default", () => {
    const client = demosClient();
    const sign = vi.fn();
    expect(() => payDemSettle({
      address: PAYER,
      settle: async () => {
        sign();
        throw new Error("must not sign");
      },
    })).toThrow(/durable SettlementLog/);
    expect(sign).not.toHaveBeenCalled();
    expect(client.transfers).toBe(0);
  });
});
