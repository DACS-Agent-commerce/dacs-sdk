import { expect, it, vi } from "vitest";
import { DemosAdapter } from "../../src/substrate/DemosAdapter.js";
import { createInMemoryDemosWriteJournal, type DemosWriteJournal } from "../../src/substrate/demosWriteJournal.js";

vi.mock("@kynesyslabs/demosdk/websdk", () => ({
  Demos: class {
    tx = {};
    storagePrograms = {};
    async _doPost() { throw new Error("offline"); }
  },
}));

const key = { wallet: "ab".repeat(32), chainIdentity: "cd".repeat(32) };
let sequence = 0;
async function setup(journal: DemosWriteJournal) {
  const adapter = new DemosAdapter({ rpc: `https://test-${++sequence}.invalid/`, writeJournal: journal });
  await adapter.initialize();
  const proxy = vi.fn(async () => ({ body: "ok" }));
  const wallet = { address: key.wallet };
  Object.assign(adapter.raw, {
    connect: async () => true, getAddress: () => wallet.address,
    web2: { createDahr: async () => ({ startProxy: proxy }) },
  });
  await adapter.connect();
  Object.assign(adapter, { getChainIdentityDetails: async () => ({ genesisHash: key.chainIdentity }) });
  return { adapter, proxy, wallet };
}

it.each(["wallet", "lease"] as const)("does not start a proxy when the %s changes during its setup", async change => {
  const journal = createInMemoryDemosWriteJournal();
  let lease: Awaited<ReturnType<typeof journal.acquire>> | undefined;
  const { adapter, proxy, wallet } = await setup({
    acquire: async (...args) => lease = await journal.acquire(...args),
  });
  const createDahr = vi.fn(async () => {
    await new Promise(resolve => setTimeout(resolve, 5));
    if (change === "wallet") wallet.address = "11".repeat(32);
    else vi.spyOn(lease!, "assertCurrent").mockRejectedValue(new Error("lost lease"));
    return { startProxy: proxy };
  });
  Object.assign(adapter.raw, { web2: { createDahr } });
  await expect(adapter.proxyFetch({ url: "https://service.invalid" }))
    .rejects.toMatchObject({ code: "prepare-failed" });
  expect(createDahr).toHaveBeenCalledOnce();
  expect(proxy).not.toHaveBeenCalled();
});

const request = { url: "https://service.invalid" };

it("keeps an unresolved storage write ahead of a proxy transaction on the same wallet", async () => {
  const journal = createInMemoryDemosWriteJournal();
  const first = await journal.acquire(key);
  const held = {
    writeId: "pending", generation: first.generation, kind: "immutable", operation: "create",
    stage: "prepared", logicalName: "entry", programName: "entry", owner: key.wallet,
    nativeAddress: "stor-entry", valueHash: "value", nonce: 3, updatedAt: 1,
  } as const;
  await first.put(held);
  await first.release();
  const { adapter, proxy } = await setup(journal);
  await expect(adapter.proxyFetch(request)).rejects.toMatchObject({ code: "demos-write-unresolved" });
  expect(proxy).not.toHaveBeenCalled();
  const next = await journal.acquire(key);
  try { expect(next.snapshot.records).toEqual([held]); }
  finally { await next.release(); }
});

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function timedProxies(firstSetupMs = 0, {
  journal = createInMemoryDemosWriteJournal(), firstSendMs = 0, inclusionMs = 65_000,
} = {}) {
  const { adapter, proxy, wallet } = await setup(journal);
  let block = 0;
  proxy.mockImplementation(async () => {
    if (!block && firstSendMs) await delay(firstSendMs);
    return { body: "ok", status: 200, responseHash: "digest", txHash: "tx-" + ++block };
  });
  Object.assign(adapter.raw, {
    web2: { createDahr: async () => {
      if (!block && firstSetupMs) await delay(firstSetupMs);
      return { startProxy: proxy };
    } },
    nodeCall: async () => ({ state: "included", blockNumber: block }),
    getTxByHash: async (hash: string) => {
      await delay(inclusionMs);
      return { hash, status: "confirmed", blockNumber: block };
    },
    getBlockByNumber: async (number: number) => ({
      number, status: "confirmed", validation_data: {},
      content: { ordered_transactions: ["tx-" + number] },
    }),
  });
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  return { adapter, proxy, wallet };
}

it("gives the third proxy its own turn after two 65-second inclusions", async () => {
  const { adapter, proxy } = await timedProxies();
  try {
    const calls = [1, 2, 3].map(id => adapter.proxyFetch({ url: request.url + "/" + id }));
    const done = expect(Promise.all(calls)).resolves.toMatchObject([
      { anchorTxRef: "tx-1" }, { anchorTxRef: "tx-2" }, { anchorTxRef: "tx-3" },
    ]);
    await vi.advanceTimersByTimeAsync(129_999);
    expect(proxy).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(proxy).toHaveBeenNthCalledWith(3, expect.objectContaining({ url: request.url + "/3" }));
    await vi.advanceTimersByTimeAsync(65_000);
    await done;
    expect(proxy).toHaveBeenCalledTimes(3);
  } finally { vi.useRealTimers(); }
});

it("starts the proxy clock after another holder releases the wallet lease", async () => {
  const journal = createInMemoryDemosWriteJournal();
  const held = await journal.acquire(key);
  const { adapter, proxy } = await timedProxies(0, { journal });
  try {
    const done = expect(adapter.proxyFetch(request)).resolves.toMatchObject({ body: "ok", anchorTxRef: "tx-1" });
    await vi.advanceTimersByTimeAsync(125_000);
    expect(proxy).not.toHaveBeenCalled();
    await held.release();
    await vi.advanceTimersByTimeAsync(65_000);
    await done;
    expect(proxy).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});

it("cancels the caller while waiting for the lease and never starts its proxy", async () => {
  const journal = createInMemoryDemosWriteJournal();
  const held = await journal.acquire(key);
  const { adapter, proxy } = await timedProxies(0, { journal });
  try {
    const controller = new AbortController();
    const cancelled = expect(adapter.proxyFetch({ ...request, signal: controller.signal }))
      .rejects.toMatchObject({ code: "cancelled" });
    await vi.advanceTimersByTimeAsync(1);
    controller.abort();
    await cancelled;
    await held.release();
    await vi.advanceTimersByTimeAsync(1);
    expect(proxy).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it("times out during setup and never signs when setup eventually finishes", async () => {
  const { adapter, proxy } = await timedProxies(120_001);
  try {
    const expired = expect(adapter.proxyFetch(request)).rejects.toMatchObject({ code: "timeout" });
    await vi.advanceTimersByTimeAsync(120_000);
    await expired;
    await vi.advanceTimersByTimeAsync(1);
    expect(proxy).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it("includes the signing fence in the setup deadline", async () => {
  const journal = createInMemoryDemosWriteJournal();
  const { adapter, proxy } = await timedProxies(60_000, {
    journal: { acquire: async input => {
      const lease = await journal.acquire(input);
      vi.spyOn(lease, "assertCurrent").mockImplementationOnce(() => delay(60_001));
      return lease;
    } },
  });
  try {
    const expired = expect(adapter.proxyFetch(request)).rejects.toMatchObject({
      code: "timeout", receipt: { state: "not-broadcast", timings: { elapsedMs: 120_000 } },
    });
    await vi.advanceTimersByTimeAsync(120_000);
    await expired;
    await vi.advanceTimersByTimeAsync(1);
    expect(proxy).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it.each(["cancelled", "wallet changed"])("never signs a queued proxy if %s", async change => {
  const { adapter, proxy, wallet } = await timedProxies();
  try {
    const first = adapter.proxyFetch(request);
    const controller = new AbortController();
    const queued = expect(adapter.proxyFetch({ ...request, signal: controller.signal }))
      .rejects.toMatchObject({ code: change === "cancelled" ? "cancelled" : "prepare-failed" });
    await vi.advanceTimersByTimeAsync(1);
    if (change === "cancelled") controller.abort();
    else wallet.address = "11".repeat(32);
    await vi.advanceTimersByTimeAsync(65_000);
    await Promise.all([first, queued]);
    expect(proxy).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});

it("returns the included answer after 60 seconds of setup and 65 seconds of inclusion", async () => {
  const { adapter, proxy } = await timedProxies(60_000);
  try {
    const settled = vi.fn();
    const first = adapter.proxyFetch(request);
    void first.then(settled, settled);
    const next = adapter.proxyFetch(request);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(proxy).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await expect(first).resolves.toMatchObject({
      body: "ok", status: 200, responseHash: "digest", anchorTxRef: "tx-1",
    });
    expect(proxy).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(65_000);
    await expect(next).resolves.toMatchObject({ anchorTxRef: "tx-2" });
  } finally { vi.useRealTimers(); }
});

it("gives the send its own time after the signing fence", async () => {
  const { adapter, proxy } = await timedProxies(60_000, { firstSendMs: 65_000 });
  try {
    const done = expect(adapter.proxyFetch(request)).resolves.toMatchObject({ body: "ok", anchorTxRef: "tx-1" });
    await vi.advanceTimersByTimeAsync(190_000);
    await done;
    expect(proxy).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});

it("bounds the wait for a hash but holds the lease and queue through late inclusion", async () => {
  const journal = createInMemoryDemosWriteJournal();
  const acquire = vi.spyOn(journal, "acquire");
  const { adapter, proxy } = await timedProxies(60_000, { journal, firstSendMs: 120_001 });
  try {
    const expired = expect(adapter.proxyFetch(request)).rejects.toMatchObject({
      code: "timeout", receipt: { state: "broadcast-unknown", timings: { elapsedMs: 180_000 } },
    });
    const next = adapter.proxyFetch(request);
    await vi.advanceTimersByTimeAsync(180_000);
    await expired;
    const acquired = vi.fn();
    const other = journal.acquire(key).then(async lease => {
      acquired();
      await lease.release();
    });
    await vi.advanceTimersByTimeAsync(65_000);
    expect(proxy).toHaveBeenCalledOnce();
    expect(acquire).toHaveBeenCalledTimes(2);
    expect(acquired).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await other;
    expect(proxy).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(65_000);
    await expect(next).resolves.toMatchObject({ anchorTxRef: "tx-2" });
  } finally { vi.useRealTimers(); }
});

it("cancels the caller after the hash but keeps the wallet until inclusion", async () => {
  const { adapter, proxy } = await timedProxies();
  try {
    const controller = new AbortController();
    const cancelled = expect(adapter.proxyFetch({ ...request, signal: controller.signal }))
      .rejects.toMatchObject({ code: "cancelled", receipt: { txRef: "tx-1" } });
    const next = adapter.proxyFetch(request);
    await vi.advanceTimersByTimeAsync(1);
    controller.abort();
    await cancelled;
    await vi.advanceTimersByTimeAsync(64_998);
    expect(proxy).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(proxy).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(65_000);
    await expect(next).resolves.toMatchObject({ anchorTxRef: "tx-2" });
  } finally { vi.useRealTimers(); }
});

it("times out with the hash after the full 120 seconds for inclusion", async () => {
  const { adapter, proxy } = await timedProxies(60_000, { inclusionMs: 120_001 });
  try {
    const expired = expect(adapter.proxyFetch(request)).rejects.toMatchObject({
      code: "timeout", receipt: { txRef: "tx-1", timings: { elapsedMs: 180_000 } },
    });
    await vi.advanceTimersByTimeAsync(180_000);
    await expired;
    await vi.advanceTimersByTimeAsync(1);
    expect(proxy).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});

async function cleaningProxies() {
  const journal = createInMemoryDemosWriteJournal();
  const acquire = vi.spyOn(journal, "acquire");
  const { adapter, proxy } = await timedProxies(0, { journal, inclusionMs: 1_000 });
  let finish!: () => void;
  const cleanup = new Promise<void>(resolve => { finish = resolve; });
  const stopProxy = vi.fn(() => cleanup);
  Object.assign(adapter.raw, { web2: { createDahr: async () => ({ startProxy: proxy, stopProxy }) } });
  return { adapter, proxy, stopProxy, finish, journal, acquire };
}

it("returns the included answer after five seconds of cleanup but holds the lease and queue", async () => {
  const { adapter, proxy, stopProxy, finish, journal, acquire } = await cleaningProxies();
  try {
    const settled = vi.fn();
    const first = adapter.proxyFetch(request).then(settled);
    const next = adapter.proxyFetch(request);
    await vi.advanceTimersByTimeAsync(5_999);
    expect(stopProxy).toHaveBeenCalledOnce();
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ body: "ok", anchorTxRef: "tx-1" }));
    await first;
    const acquired = vi.fn();
    const other = journal.acquire(key).then(async lease => {
      acquired();
      await lease.release();
    });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(acquired).not.toHaveBeenCalled();
    expect(acquire).toHaveBeenCalledTimes(2);
    expect(proxy).toHaveBeenCalledOnce();
    finish();
    await vi.advanceTimersByTimeAsync(1_000);
    await other;
    await expect(next).resolves.toMatchObject({ anchorTxRef: "tx-2" });
    expect(proxy).toHaveBeenCalledTimes(2);
    expect(stopProxy).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); }
});

it.each(["pending", "rejected", "throws"])("keeps the original block read error when cleanup is %s", async mode => {
  const { adapter, proxy, stopProxy, finish } = await cleaningProxies();
  try {
    const original = new Error("block read failed");
    Object.assign(adapter.raw, { getBlockByNumber: async () => { throw original; } });
    if (mode === "rejected") stopProxy.mockRejectedValueOnce(new Error("cleanup failed"));
    if (mode === "throws") stopProxy.mockImplementationOnce(() => { throw new Error("cleanup failed"); });
    const failed = vi.fn();
    const first = adapter.proxyFetch(request).catch(failed);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(failed.mock.calls[0]?.[0]).toBe(original);
    expect(proxy).toHaveBeenCalledOnce();
    expect(stopProxy).toHaveBeenCalledOnce();
    finish();
    await first;
  } finally { vi.useRealTimers(); }
});

it("waits for normal proxy cleanup and returns as soon as it finishes", async () => {
  const { adapter, stopProxy, finish } = await cleaningProxies();
  try {
    const settled = vi.fn();
    const first = adapter.proxyFetch(request).then(settled);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(stopProxy).toHaveBeenCalledOnce();
    expect(settled).not.toHaveBeenCalled();
    finish();
    await first;
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ anchorTxRef: "tx-1" }));
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it("cancels the caller during cleanup but keeps the next proxy waiting", async () => {
  const { adapter, proxy, stopProxy, finish } = await cleaningProxies();
  try {
    const controller = new AbortController();
    const cancelled = expect(adapter.proxyFetch({ ...request, signal: controller.signal }))
      .rejects.toMatchObject({ code: "cancelled" });
    const next = adapter.proxyFetch(request);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(stopProxy).toHaveBeenCalledOnce();
    controller.abort();
    await cancelled;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(proxy).toHaveBeenCalledOnce();
    finish();
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(next).resolves.toMatchObject({ anchorTxRef: "tx-2" });
  } finally { vi.useRealTimers(); }
});
