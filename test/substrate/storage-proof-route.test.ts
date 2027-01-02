import { afterEach, expect, it, vi } from "vitest";
import { canonicalize } from "../../src/canonical/index.js";
import { readDemosChainCall } from "../../src/substrate/demosChainIdentity.js";
import { demosSignedTransactionProofHash } from "../../src/substrate/demosWriteEvidence.js";
import { proveWriteFailure } from "../../src/substrate/demosWriteFailure.js";
import { createInMemoryDemosWriteJournal } from "../../src/substrate/demosWriteJournal.js";
import { proveNeverExecuted } from "../../src/substrate/storageWriteFate.js";

const hash = "ab".repeat(32);
const other = "ef".repeat(32);
const id = (n: number) => n.toString(16).padStart(64, "0");
const pins = { network: "demos-testnet", chainIdentity: "cd".repeat(32) };
const key = { wallet: "12".repeat(32), chainIdentity: pins.chainIdentity };
const ok = (response: unknown) => ({ result: 200, response, require_reply: false, extra: null });
const info = (activationHeight: number) => ({
  nodeVersion: { version: "1.0.0-rc.35", commit: "6efbaae1d337adc89009955b59585dc25bee568a", dirty: false },
  forks: { l2psSettlement: { activated: true, activationHeight: 0 }, referenceBlockRoom10: { activated: true }, nonceIntegrity: { activated: true, activationHeight } },
});

function replies(options: { legacy?: boolean; drift?: boolean; list?: string[]; closing?: boolean }) {
  let observations = 0;
  return async (message: string, data: Record<string, unknown>) => {
    const n = Number(data.blockNumber);
    if (message === "getNetworkInfo") return ok(options.legacy ? { ...info(0), nodeVersion: { version: "1.0.0-rc.33" } } : info(options.drift ? observations++ : 0));
    if (message === "getLastBlockNumber") return ok(options.closing ? 111 : 127);
    if (message === "getBlockByNumber") return ok({ number: n, status: "confirmed", hash: id(n),
      content: { previousHash: id(n - 1), ordered_transactions: n === 105 ? options.list ?? [] : [] } });
    if (message === "getTransactionStatus") return { ...ok({ state: "unknown", checkedThroughBlock: 127 }),
      result: 404, extra: { reason: "not_found" } };
    if (message === "getTxByHash") return { ...ok(null), result: 404, extra: { reason: "not_found", checkedThroughBlock: 127 } };
    if (message === "getAddressNonce") return ok(2);
    if (message === "getTransactionHistory") return ok([]);
    throw new Error(message);
  };
}

function check(options: Parameters<typeof replies>[0], connection: unknown = {}) {
  return proveNeverExecuted({
    hash, nonce: 3, signedReference: 100, closingBlock: { number: 111, hash: id(111) },
    address: key.wallet, pins, signal: new AbortController().signal, fresh: true,
    reads: { connection: async () => connection, call: replies(options), failedMatches: () => false },
  });
}

it("checks the same nonceIntegrity activation height through the last observation", async () => {
  await expect(check({})).resolves.toMatchObject({ numberUsedBy: null });
  await expect(check({ legacy: true })).rejects.toThrow();
  await expect(check({ drift: true })).rejects.toThrow();
});

it("does not accept two missing connection identities as one connection", async () => {
  await expect(check({}, null)).rejects.toThrow();
});

it.each([
  { name: "duplicate", list: [other, other] },
  { name: "aliased duplicate", list: [other, "0x" + other.toUpperCase()] },
  { name: "oversized", list: Array.from({ length: 10_001 }, (_, i) => id(i)) },
])("rejects a $name list even when the target is absent", async ({ list }) => {
  await expect(check({ list })).rejects.toThrow();
});

it.each([true, false])("holds a drifting recovery read before publishing a closing block or disposition (closing %s)", async closing => {
  const lease = await createInMemoryDemosWriteJournal().acquire(key);
  const signed = { hash, content: { type: "storageProgram", from: key.wallet, nonce: 3, reference_block: 100 } };
  const row = {
    writeId: hash, generation: lease.generation, stage: "broadcast-intent", kind: "mutable", operation: "update",
    owner: key.wallet, logicalName: "entry", programName: "entry", nativeAddress: "stor-entry",
    valueHash: "value", nonce: 3, txRef: hash, signedTransaction: canonicalize(signed),
    signedTransactionHash: demosSignedTransactionProofHash(signed), updatedAt: 1,
    ...(!closing && { closingBlock: { number: 111, hash: id(111) }, closingBuild: "1.0.0-rc.33" }),
  } as const;
  await lease.put(row);
  const read = replies({ closing, drift: true });
  await expect(proveWriteFailure(lease, row, async init => {
    const { message, data } = JSON.parse(String(init.body)).params[0];
    return read(message, data);
  }, async () => pins.chainIdentity, { endpoint: "https://node.invalid", connectionId: "test", chainIdentity: pins.chainIdentity },
    () => expect(lease.key.chainIdentity).toBe(pins.chainIdentity))).rejects.toThrow(/build changed/);
  expect(lease.snapshot.records[0]?.closingBlock).toEqual(row.closingBlock);
  expect(lease.snapshot.records[0]?.failureProof).toBeUndefined();
  await lease.release();
});

afterEach(() => { vi.unstubAllGlobals(); });
it.each(["redirected", "url"])("rejects a successful identity reply from a different URL (%s)", async field => {
  const reply = Response.json(ok({ genesisHash: pins.chainIdentity }));
  Object.defineProperty(reply, field, { value: field === "url" ? "https://other.invalid/" : true });
  const fetch = vi.fn(async () => reply);
  vi.stubGlobal("fetch", fetch);
  await expect(readDemosChainCall("https://node.invalid/", "getChainIdentity")).rejects.toThrow();
  expect(fetch).toHaveBeenCalledWith("https://node.invalid/", expect.objectContaining({ redirect: "error" }));
});
