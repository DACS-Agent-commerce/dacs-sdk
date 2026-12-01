import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test, vi } from "vitest";

vi.mock("../../src/rails/payDemExecutionAuthority.js", async () =>
  import("../support/payDemExecutionAuthority.js"));

import { createIdempotencyStore, settlementKey } from "../../src/rails/idempotency.js";
import {
  acquireCrossProcessSettlementClaim,
  holdingSettlementClaim,
} from "../../src/rails/settlementClaimFs.js";
import {
  payDemSettle,
  payDemSettleCore,
  type DemosNativeClient,
  type PayDemRail,
} from "../../src/rails/payDem.js";

const PAYER = "c3".repeat(32);
const SELLER = "a1".repeat(32);
const PAYEE = `did:demos:agent:${SELLER}`;
const TX_HASH = "12".repeat(32);
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixture(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dacs-paydem-claim-"));
  dirs.push(dir);
  return dir;
}

function client(): DemosNativeClient {
  return {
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
}

function request() {
  return {
    rail: "pay-dem",
    phase: "pay-dem" as const,
    amount: "5",
    asset: "DEM" as const,
    payee: PAYEE,
    expectedPayee: SELLER,
    jobId: "job-cross-process",
    phaseIndex: 0,
  };
}

describe("pay-DEM cross-process settlement claim", () => {
  test("two bridges and two in-memory logs let only one transfer reach the rail", async () => {
    const directory = await fixture();
    let entered = 0;
    let rejected = 0;
    let release!: () => void;
    let railNote: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const observed = new Promise<void>((resolve) => {
      railNote = () => {
        if (entered + rejected >= 2) resolve();
      };
    });
    const rail: PayDemRail = {
      address: PAYER,
      settle: async (params) => {
        entered += 1;
        railNote();
        await gate;
        return payDemSettleCore(params, client());
      },
    };
    const first = payDemSettle(rail, { network: "demos" }, {
      claimDirectory: directory,
      store: createIdempotencyStore(),
    });
    const second = payDemSettle(rail, { network: "demos" }, {
      claimDirectory: directory,
      store: createIdempotencyStore(),
    });
    const runs = [first, second].map(async (settle) => {
      try {
        return await settle(request());
      } catch (error) {
        rejected += 1;
        railNote();
        throw error;
      }
    });
    await observed;
    expect(entered).toBe(1);
    expect(rejected).toBe(1);
    release();
    const settled = await Promise.allSettled(runs);
    expect(settled.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const failure = settled.find((result) => result.status === "rejected");
    expect(failure?.status).toBe("rejected");
    if (failure?.status === "rejected") {
      expect(String(failure.reason)).toMatch(/claim is held/);
      expect(String(failure.reason)).toMatch(/refusing to send/);
    }
    expect(entered).toBe(1);
  });

  test("the process that already holds the claim may still sign", async () => {
    const directory = await fixture();
    const held = await acquireCrossProcessSettlementClaim({
      directory,
      key: settlementKey("pay-dem", "job-cross-process", 0),
      owner: "session:1",
    });
    let entered = 0;
    const rail: PayDemRail = {
      address: PAYER,
      settle: async (params) => {
        entered += 1;
        return payDemSettleCore(params, client());
      },
    };
    const result = await holdingSettlementClaim(held.token, () => payDemSettle(
      rail,
      { network: "demos" },
      { claimDirectory: directory, store: createIdempotencyStore() },
    )(request()));
    expect(result.txHash).toBe(TX_HASH);
    expect(entered).toBe(1);
    await expect(payDemSettle(rail, { network: "demos" }, {
      claimDirectory: directory,
      store: createIdempotencyStore(),
    })(request())).rejects.toThrow(/claim is held by session:1/);
    expect(entered).toBe(1);
  });

  test("no shared claim store lets neither bridge sign", async () => {
    let entered = 0;
    const rail: PayDemRail = {
      address: PAYER,
      settle: async (params) => {
        entered += 1;
        return payDemSettleCore(params, client());
      },
    };
    const settle = (jobId: string) => payDemSettle(rail, { network: "demos" }, {
      claimDirectory: null,
      store: createIdempotencyStore(),
    })({ ...request(), jobId });
    await expect(settle("job-none-a")).rejects.toThrow(
      /no shared settlement claim store; refusing to send/,
    );
    await expect(settle("job-none-b")).rejects.toThrow(
      /no shared settlement claim store; refusing to send/,
    );
    expect(entered).toBe(0);
  });

  test("two OS processes sign one transfer and the loser observes the claim", async () => {
    const directory = await fixture();
    const signs = join(directory, "signs");
    await mkdir(signs, { mode: 0o700 });
    const start = join(directory, "start");
    const children = ["a", "b"].map((id) => {
      const ready = join(directory, `ready-${id}`);
      const output = join(directory, `output-${id}`);
      const child = spawn(process.execPath, [
        "./node_modules/vitest/vitest.mjs",
        "run",
        "test/fixtures/settlement-claim-child.test.ts",
        "--pool=forks",
        "--maxWorkers=1",
        "--testTimeout=60000",
        "--reporter=dot",
      ], {
        cwd: process.cwd(),
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          DACS_SETTLEMENT_CLAIM_CHILD: "1",
          DACS_SETTLEMENT_CLAIM_DIR: directory,
          DACS_SETTLEMENT_CLAIM_READY: ready,
          DACS_SETTLEMENT_CLAIM_START: start,
          DACS_SETTLEMENT_CLAIM_OUTPUT: output,
          DACS_SETTLEMENT_CLAIM_SIGNS: signs,
          DACS_SETTLEMENT_CLAIM_MODE: "shared",
        },
      });
      const diagnostics: Buffer[] = [];
      child.stdout.on("data", (chunk) => diagnostics.push(Buffer.from(chunk)));
      child.stderr.on("data", (chunk) => diagnostics.push(Buffer.from(chunk)));
      return { child, ready, output, diagnostics };
    });
    try {
      await waitUntilReady(children.map(({ ready }) => ready));
      await writeFile(start, "go", { mode: 0o600 });
      await Promise.all(children.map(({ child, diagnostics }) => waitForExit(child, diagnostics)));
      const outcomes = await Promise.all(children.map(async ({ output }) =>
        JSON.parse(await readFile(output, "utf8")) as {
          ok: boolean;
          signed: boolean;
          message?: string;
        }));
      const signedNames = await readdir(signs);
      expect(signedNames).toHaveLength(1);
      expect(outcomes.filter((outcome) => outcome.ok && outcome.signed)).toHaveLength(1);
      const loser = outcomes.find((outcome) => !outcome.ok);
      expect(loser?.signed).toBe(false);
      expect(loser?.message).toMatch(/claim is held/);
      expect(loser?.message).toMatch(/refusing to send/);
    } finally {
      for (const { child } of children) child.kill("SIGKILL");
    }
  }, 90_000);

  test("two OS processes with no shared store both refuse before signing", async () => {
    const directory = await fixture();
    const signs = join(directory, "signs");
    await mkdir(signs, { mode: 0o700 });
    const start = join(directory, "start");
    const children = ["a", "b"].map((id) => {
      const ready = join(directory, `ready-${id}`);
      const output = join(directory, `output-${id}`);
      const child = spawn(process.execPath, [
        "./node_modules/vitest/vitest.mjs",
        "run",
        "test/fixtures/settlement-claim-child.test.ts",
        "--pool=forks",
        "--maxWorkers=1",
        "--testTimeout=60000",
        "--reporter=dot",
      ], {
        cwd: process.cwd(),
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          DACS_SETTLEMENT_CLAIM_CHILD: "1",
          DACS_SETTLEMENT_CLAIM_DIR: directory,
          DACS_SETTLEMENT_CLAIM_READY: ready,
          DACS_SETTLEMENT_CLAIM_START: start,
          DACS_SETTLEMENT_CLAIM_OUTPUT: output,
          DACS_SETTLEMENT_CLAIM_SIGNS: signs,
          DACS_SETTLEMENT_CLAIM_MODE: "unavailable",
        },
      });
      const diagnostics: Buffer[] = [];
      child.stdout.on("data", (chunk) => diagnostics.push(Buffer.from(chunk)));
      child.stderr.on("data", (chunk) => diagnostics.push(Buffer.from(chunk)));
      return { child, ready, output, diagnostics };
    });
    try {
      await waitUntilReady(children.map(({ ready }) => ready));
      await writeFile(start, "go", { mode: 0o600 });
      await Promise.all(children.map(({ child, diagnostics }) => waitForExit(child, diagnostics)));
      const outcomes = await Promise.all(children.map(async ({ output }) =>
        JSON.parse(await readFile(output, "utf8")) as {
          ok: boolean;
          signed: boolean;
          message?: string;
        }));
      expect(await readdir(signs)).toEqual([]);
      expect(outcomes).toHaveLength(2);
      for (const outcome of outcomes) {
        expect(outcome.ok).toBe(false);
        expect(outcome.signed).toBe(false);
        expect(outcome.message).toMatch(/no shared settlement claim store; refusing to send/);
      }
    } finally {
      for (const { child } of children) child.kill("SIGKILL");
    }
  }, 90_000);
});

async function waitUntilReady(paths: readonly string[]): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (const path of paths) {
    while (true) {
      try {
        await readFile(path, "utf8");
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        if (Date.now() >= deadline) throw new Error("settlement claim child was not ready");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
  }
}

function waitForExit(
  child: ReturnType<typeof spawn>,
  diagnostics: Buffer[],
): Promise<void> {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => code === 0
      ? resolve()
      : reject(new Error(
          `settlement claim child exited ${String(code)}\n` +
            Buffer.concat(diagnostics).toString("utf8"),
        )));
  });
}
