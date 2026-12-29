import { expect, it, vi } from "vitest";
import { DemosAdapter } from "../../src/substrate/DemosAdapter.js";
import type { DemosWriteJournalLease, DemosWriteJournalRecord } from "../../src/substrate/demosWriteJournal.js";

vi.mock("@kynesyslabs/demosdk/websdk", () => ({
  Demos: class {
    tx = {};
    storagePrograms = {};
    async _doPost() { throw new Error("offline"); }
  },
}));
// Runs after the last wait of a write-once call and before its signature.
const program = vi.hoisted(() => ({ onDerive: () => {} }));
vi.mock("@kynesyslabs/demosdk/storage", () => ({
  StorageProgram: { deriveStorageAddress: () => { program.onDerive(); return "stor-1"; }, createStorageProgram: () => ({}), publicACL: () => ({}) },
}));


const key = { wallet: "12".repeat(32), chainIdentity: "cd".repeat(32) };
let serial = 0;

async function fixture() {
  const adapter = new DemosAdapter({ rpc: `https://test-${++serial}.invalid` });
  await adapter.initialize();
  const controller = new AbortController();
  const release = vi.fn(async () => {});
  const state = { lost: false, wallet: key.wallet, onBalance: () => {} };
  let saved: DemosWriteJournalRecord | undefined;
  const lease: DemosWriteJournalLease = {
    key, generation: 1, release,
    get snapshot() {
      return { ...key, generation: 1, version: 1 as const, records: saved ? [saved] : [] };
    },
    async assertCurrent() {
      if (state.lost) throw new Error("lost lease");
    },
    async put(row) { saved = structuredClone(row); },
  };
  const sign = vi.fn(), confirm = vi.fn(), broadcast = vi.fn();
  Object.assign(adapter.raw, { connect: async () => true, getAddress: () => state.wallet });
  Object.assign(adapter.raw.tx, { confirm, broadcast });
  Object.assign(adapter.raw.storagePrograms, { sign });
  await adapter.connect();
  Object.assign(adapter, {
    acquireWriteLease: async () => lease,
    getChainIdentityDetails: async () => ({ genesisHash: key.chainIdentity }),
    prepareAnchorPayload: async () => ({ address: "stor-1", programName: "entry", operation: "update", nonce: 3, payload: {} }),
    assertBalanceCoversRecord: async () => { state.onBalance(); },
    resolveExistingImmutable: async () => null,
    nextAnchorNonce: async () => 3,
  });
  function write(mode: "accepted" | "once", timeoutMs: number) {
    const opts = { timeoutMs, pollMs: 2, signal: controller.signal };
    return mode === "once" ? adapter.anchorWriteOnce("entry", {}, opts)
      : adapter.anchorAndWait("entry", {}, { ...opts, completion: mode });
  }
  return { write, sign, confirm, broadcast, release, state, controller, row: () => saved };
}

for (const mode of ["accepted", "once"] as const) {
  it.each(["cancel", "deadline", "wallet", "lease"] as const)("never calls the " + mode + " signer after a late change (%s)", async change => {
    const f = await fixture();
    const alter = () => {
      if (change === "cancel") f.controller.abort();
      if (change === "wallet") f.state.wallet = "56".repeat(32);
      if (change === "lease") f.state.lost = true;
      if (change === "deadline") {
        const until = performance.now() + 220;
        while (performance.now() < until) { /* spend the whole budget in one step */ }
      }
    };
    // The change arrives in the last step before the signer is reached.
    if (mode === "once") program.onDerive = alter;
    else f.state.onBalance = alter;
    try {
      await expect(f.write(mode, 200)).rejects.toMatchObject({
        code: change === "cancel" ? "cancelled" : change === "deadline" ? "timeout" : "prepare-failed",
      });
    } finally {
      program.onDerive = () => {};
    }
    expect(f.sign).not.toHaveBeenCalled();
    expect(f.confirm).not.toHaveBeenCalled();
    expect(f.broadcast).not.toHaveBeenCalled();
    expect(f.row()).toBeUndefined();
    await vi.waitFor(() => expect(f.release).toHaveBeenCalledOnce(), { interval: 5 });
  });
}
