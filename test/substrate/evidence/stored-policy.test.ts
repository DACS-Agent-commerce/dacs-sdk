import { expect, it, vi } from "vitest";
import { logicalToStorageProgramName } from "../../../src/canonical/addressing.js";
import { expectedOwnWrite, readStoredWrite } from "../../../src/substrate/evidence/index.js";
import type { StorageReader } from "../../../src/substrate/evidence/index.js";

const chain = { genesisHash: "11".repeat(32), chainId: 7 };
const logicalName = "dacs2:composite:job:subject";
const hash = "22".repeat(32);
const expected = expectedOwnWrite({
  kind: "immutable", stage: "broadcast-intent", generation: 1, writeId: "local", operation: "create",
  logicalName, owner: "0x" + "33".repeat(32), nativeAddress: "stor-" + "44".repeat(20),
  programName: logicalToStorageProgramName(logicalName), valueHash: "55".repeat(32),
  nonce: 3, txRef: hash, signedTransactionHash: "66".repeat(32), updatedAt: 1,
}, { chain, kind: "vet-receipt" })!;

function reader() {
  const fetch = vi.fn(async (): Promise<never> => { throw new Error("unexpected state request"); });
  const readTransaction = vi.fn(async () => ({
    row: { hash, status: "confirmed", blockNumber: 104 }, status: { state: "included", blockNumber: 104 },
  }));
  return {
    start: { chain, checkpoint: { height: 100, hash: "77".repeat(32) },
      signing: { shardSize: 4, commitLock: true, widePoolFrom: null } },
    finalResultFrom: 104, source: { fetch }, readTransaction,
    clock: () => ({ evaluatedAtMs: 1, clockUncertaintyMs: 0 }), maxFutureSkewMs: 0,
  } satisfies StorageReader;
}

it("refuses a different local chain before asking about the transaction", async () => {
  const input = reader();
  for (const other of [{ ...chain, chainId: 8 }, { ...chain, genesisHash: hash }]) {
    expect(await readStoredWrite({ ...input, expected: { ...expected, chain: other } }))
      .toEqual({ state: "unknown", reason: "wrong-chain", next: "new-check" });
  }
  expect(input.readTransaction).not.toHaveBeenCalled();
  expect(input.source.fetch).not.toHaveBeenCalled();
});

it("distinguishes a new final-result check from a temporary unreadable or contradictory answer", async () => {
  const input = reader();
  expect(await readStoredWrite({ ...input, expected }))
    .toEqual({ state: "unknown", reason: "receipt-not-final", next: "new-check" });
  for (const [state, reason] of [["bad", "input-malformed"], ["failed", "evidence-contradictory"]] as const) {
    const readTransaction = async () => ({ ...await input.readTransaction(), status: { state, blockNumber: 104 } });
    expect(await readStoredWrite({ ...input, expected, readTransaction }))
      .toEqual({ state: "unknown", reason, next: "read-again" });
  }
  expect(input.source.fetch).not.toHaveBeenCalled();
});
