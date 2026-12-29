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
