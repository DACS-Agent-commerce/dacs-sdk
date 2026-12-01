import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "vitest";

import {
  acquireCrossProcessSettlementClaim,
  assertCrossProcessSettlementClaim,
  crossProcessSettlementClaimPath,
  holdingSettlementClaim,
} from "../../src/rails/settlementClaimFs.js";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixture(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dacs-settlement-claim-"));
  dirs.push(dir);
  return dir;
}

describe("cross-process settlement claim", () => {
  test("one create-once claim is held by every later caller", async () => {
    const directory = await fixture();
    const key = "pay-dem:job-1:0";
    const first = await acquireCrossProcessSettlementClaim({
      directory,
      key,
      owner: "process-a",
    });
    const second = await acquireCrossProcessSettlementClaim({
      directory,
      key,
      owner: "process-b",
    });
    expect(first.status).toBe("claimed");
    expect(second).toMatchObject({
      status: "held",
      key,
      owner: "process-a",
      pid: process.pid,
      token: first.token,
    });
  });

  test("concurrent handles produce one claim and one held observation", async () => {
    const directory = await fixture();
    const key = "pay-dem:job-race:0";
    const results = await Promise.all([
      acquireCrossProcessSettlementClaim({ directory, key, owner: "handle-a" }),
      acquireCrossProcessSettlementClaim({ directory, key, owner: "handle-b" }),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual(["claimed", "held"]);
    const winner = results.find((result) => result.status === "claimed");
    const loser = results.find((result) => result.status === "held");
    expect(loser).toMatchObject({
      owner: winner?.owner,
      token: winner?.token,
      pid: winner?.pid,
    });
  });

  test("the holding context may re-enter and an outside caller stays held", async () => {
    const directory = await fixture();
    const key = "pay-dem:job-reenter:0";
    const first = await acquireCrossProcessSettlementClaim({
      directory,
      key,
      owner: "session:1",
    });
    const reentered = await holdingSettlementClaim(first.token, () =>
      acquireCrossProcessSettlementClaim({ directory, key, owner: "pay-dem:1" }));
    expect(reentered).toMatchObject({ status: "claimed", token: first.token, owner: "session:1" });
    const outside = await acquireCrossProcessSettlementClaim({
      directory,
      key,
      owner: "pay-dem:2",
    });
    expect(outside.status).toBe("held");
    expect(outside.owner).toBe("session:1");
  });

  test("a corrupt claim fails closed and does not become a fresh claim", async () => {
    const directory = await fixture();
    const key = "pay-dem:job-corrupt:0";
    await acquireCrossProcessSettlementClaim({ directory, key, owner: "process-a" });
    await writeFile(crossProcessSettlementClaimPath(directory, key), "not-json\n", {
      mode: 0o600,
    });
    await expect(acquireCrossProcessSettlementClaim({
      directory,
      key,
      owner: "process-b",
    })).rejects.toThrow(/cannot be verified; refusing to send/);
    await expect(assertCrossProcessSettlementClaim({
      directory,
      key,
      owner: "process-b",
    })).rejects.toThrow(/refusing to send/);
  });

  test("null refuses to send and an omitted directory does not fence", async () => {
    await expect(assertCrossProcessSettlementClaim({
      directory: null,
      key: "pay-dem:job-none:0",
      owner: "pay-dem:1",
    })).rejects.toThrow(/no shared settlement claim store; refusing to send/);
    await expect(assertCrossProcessSettlementClaim({
      directory: undefined,
      key: "pay-dem:job-none:0",
      owner: "pay-dem:1",
    })).resolves.toBeUndefined();
  });
});
