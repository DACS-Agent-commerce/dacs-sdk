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
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function timedProxies(firstSetupMs = 0) {
  const { adapter, proxy, wallet } = await setup(createInMemoryDemosWriteJournal());
  let block = 0;
  proxy.mockImplementation(async () => ({ body: "ok", txHash: "tx-" + ++block }));
  Object.assign(adapter.raw, {
    web2: { createDahr: async () => {
      if (!block && firstSetupMs) await delay(firstSetupMs);
      return { startProxy: proxy };
    } },
    nodeCall: async () => ({ state: "included", blockNumber: block }),
    getTxByHash: async (hash: string) => {
      await delay(65_000);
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

it("charges setup and inclusion to one deadline but holds the wallet through inclusion", async () => {
  const { adapter, proxy } = await timedProxies(60_000);
  try {
    const expired = expect(adapter.proxyFetch(request)).rejects.toMatchObject({
      code: "timeout", receipt: { txRef: "tx-1" },
    });
    const next = adapter.proxyFetch(request);
    await vi.advanceTimersByTimeAsync(120_000);
    await expired;
    await vi.advanceTimersByTimeAsync(4_999);
    expect(proxy).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(proxy).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(65_000);
    await next;
  } finally { vi.useRealTimers(); }
});
