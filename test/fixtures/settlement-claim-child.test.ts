import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { it, vi } from "vitest";

vi.mock("../../src/rails/payDemExecutionAuthority.js", async () =>
  import("../support/payDemExecutionAuthority.js"));

import { payDemSettle, payDemSettleCore, type DemosNativeClient } from "../../src/rails/payDem.js";
import { createIdempotencyStore } from "../../src/rails/idempotency.js";

const PAYER = "c3".repeat(32);
const SELLER = "a1".repeat(32);
const PAYEE = `did:demos:agent:${SELLER}`;
const TX_HASH = "12".repeat(32);

it.skipIf(process.env.DACS_SETTLEMENT_CLAIM_CHILD !== "1")(
  "submits one pay-DEM transfer under a shared cross-process claim",
  async () => {
    const directory = process.env.DACS_SETTLEMENT_CLAIM_DIR;
    const ready = process.env.DACS_SETTLEMENT_CLAIM_READY;
    const start = process.env.DACS_SETTLEMENT_CLAIM_START;
    const output = process.env.DACS_SETTLEMENT_CLAIM_OUTPUT;
    const signs = process.env.DACS_SETTLEMENT_CLAIM_SIGNS;
    const mode = process.env.DACS_SETTLEMENT_CLAIM_MODE;
    if (!directory || !ready || !start || !output || !signs ||
        (mode !== "shared" && mode !== "unavailable")) {
      throw new Error("settlement claim child configuration is missing");
    }
    const client: DemosNativeClient = {
      address: PAYER,
      async transfer() {
        return {
          ok: true,
          state: "included",
          execution: "executed",
          hash: TX_HASH,
          blockNumber: 7,
        };
      },
    };
    let signed = false;
    const rail = {
      address: PAYER,
      settle: async (params: Parameters<typeof payDemSettleCore>[0]) => {
        signed = true;
        await writeFile(join(signs, `${process.pid}-${randomUUID()}`), "signed", {
          mode: 0o600,
        });
        return payDemSettleCore(params, client);
      },
    };
    await writeFile(ready, String(process.pid), { mode: 0o600 });
    const deadline = Date.now() + 20_000;
    while (true) {
      try {
        await readFile(start, "utf8");
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        if (Date.now() >= deadline) throw new Error("settlement claim child was not started");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    const claimDirectory = mode === "unavailable" ? null : directory;
    let payload: { ok: boolean; signed: boolean; message?: string; txHash?: string };
    try {
      const result = await payDemSettle(rail, { network: "demos" }, {
        claimDirectory,
        store: createIdempotencyStore(),
      })({
        rail: "pay-dem",
        phase: "pay-dem",
        amount: "5",
        asset: "DEM",
        payee: PAYEE,
        expectedPayee: SELLER,
        jobId: "job-cross-process",
        phaseIndex: 0,
      });
      payload = { ok: true, signed, txHash: result.txHash };
    } catch (error) {
      payload = {
        ok: false,
        signed,
        message: error instanceof Error ? error.message : String(error),
      };
    }
    await writeFile(output, JSON.stringify(payload), { mode: 0o600 });
  },
);
