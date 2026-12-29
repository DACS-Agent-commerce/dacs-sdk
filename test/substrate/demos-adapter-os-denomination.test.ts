/** DemosAdapter signs storage writes only when the node reports OS text denomination active. */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { logicalToStorageProgramName } from "../../src/canonical/index.js";
import {
  AnchorWaitError,
  DemosAdapter,
  createInMemoryDemosWriteJournal,
  type DemosWriteJournalRecord,
} from "../../src/substrate/index.js";

import { createTestEd25519Signer } from "../helpers/ed25519-test-signer.js";
import { nodeBroadcastAnswer } from "../helpers/node-transaction-answer.mjs";

const SIGNER = createTestEd25519Signer();
const WALLET = SIGNER.address;
const PAYEE = "cd".repeat(32);
const KEY = { chainIdentity: "test-chain", wallet: WALLET };
const BLOCK = 42;
const OS_PER_DEM = 1_000_000_000n;
const WAIT = { timeoutMs: 1_000, pollMs: 1 };
const ACTIVE_INFO = {
  forks: {
    osDenomination: { activationHeight: 0, activated: true, currentHeight: 198175 },
    signatureDomain: { activationHeight: null, activated: false, currentHeight: 198175 },
  },
  chainId: 1,
};
const ALL_ACTIVE_INFO = {
  forks: {
    osDenomination: { activationHeight: 0, activated: true, currentHeight: 198175 },
    signatureDomain: { activationHeight: 0, activated: true, currentHeight: 198175 },
  },
  chainId: 1,
};
const INACTIVE_INFO = {
  forks: {
    osDenomination: { activationHeight: null, activated: false, currentHeight: 198175 },
    signatureDomain: { activationHeight: null, activated: false, currentHeight: 198175 },
  },
  chainId: 1,
};

interface SignedWrite {
  hash: string;
  content: Record<string, unknown>;
  signature: { type: "ed25519"; data: string };
}

let rpcSeq = 0;

async function makeWorld(options: {
  maximumFeeOs?: bigint;
  networkInfo?: () => Promise<unknown>;
  mutateSigned?: (signed: SignedWrite) => void;
  onSign?: () => void;
  onConfirm?: () => void;
} = {}) {
  const journal = createInMemoryDemosWriteJournal();
  const signed: SignedWrite[] = [];
  const chain = new Map<string, Record<string, unknown>>();
  let confirms = 0;
  let broadcasts = 0;
  let networkInfoFn = options.networkInfo ?? (async () => ACTIVE_INFO);

  rpcSeq += 1;
  const adapter = new DemosAdapter({
    rpc: `https://node-${rpcSeq}.test`,
    chainIdentity: KEY.chainIdentity,
    writeJournal: journal,
    ...(options.maximumFeeOs === undefined ? {} : { maximumFeeOs: options.maximumFeeOs }),
  });
  vi.spyOn(adapter, "getChainIdentityDetails").mockResolvedValue({
    chainId: null,
    genesisHash: KEY.chainIdentity,
    genesisDataHash: null,
    source: "genesis-read",
  });
  await adapter.initialize();

  const raw = adapter.raw as unknown as Record<string, any>;
  raw.connect = async (url: string) => { raw.rpc_url = url; return true; };
  raw.getAddress = () => WALLET;
  raw.getAddressNonce = async () => chain.size;
  raw.getAddressInfo = async () => ({ balance: 1_000n * OS_PER_DEM, nonce: chain.size });
  raw.nodeCall = async (message: string, data?: { hash?: string }) => {
    if (message === "getNetworkInfo") return networkInfoFn();
    if (message === "getTransactionStatus") {
      return chain.has(data?.hash ?? "") ? { state: "included", blockNumber: BLOCK } : { state: "unknown" };
    }
    if (message === "getAddressNonce") return chain.size;
    if (message === "getNetworkParameters") return { networkFee: 1, rpcFee: 1 };
    return BLOCK;
  };
  raw.getTxByHash = async (hash: string) =>
    chain.has(hash) ? { hash, status: "confirmed", blockNumber: BLOCK, content: chain.get(hash) } : null;
  raw.getBlockByNumber = async (number: number) => ({
    number,
    hash: `block-${number}`,
    status: "confirmed",
    content: { timestamp: 120, ordered_transactions: [...chain.keys()] },
    validation_data: { signatures: ["validator-test-signature"] },
  });
  raw.storagePrograms.read = async (address: string) => {
    const found = [...chain].reverse().find(([, content]) => content.to === address);
    if (!found) throw Object.assign(new Error("not found"), { response: { status: 404 } });
    const [hash, content] = found;
    const payload = (content.data as [string, Record<string, unknown>])[1];
    return {
      success: true,
      storageAddress: address,
      owner: WALLET,
      programName: payload.programName,
      data: payload.data,
      metadata: payload.metadata,
      createdByTx: hash,
      lastModifiedByTx: hash,
      interactionTxs: [hash],
    };
  };
  raw.storagePrograms.sign = async (payload: Record<string, unknown>, opts: { nonce: number }) => {
    options.onSign?.();
    const hash = `tx-${signed.length + 1}`;
    const networkInfo = await networkInfoFn().catch(() => ACTIVE_INFO);
    const write: SignedWrite = {
      hash,
      content: {
        type: "storageProgram",
        from: WALLET,
        to: payload.storageAddress,
        amount: "0",
        nonce: opts.nonce,
        data: ["storageProgram", payload],
        transaction_fee: { network_fee: "1000000000", rpc_fee: "1000000000", additional_fee: "0" },
        gcr_edits: [
          { type: "balance", operation: "remove", isRollback: false, account: WALLET, txhash: "", amount: "1000000000" },
          { type: "nonce", operation: "add", isRollback: false, account: WALLET, txhash: "", amount: 1 },
        ],
      },
      signature: SIGNER.signHash(hash, networkInfo),
    };
    options.mutateSigned?.(write);
    signed.push(write);
    return write;
  };
  raw.tx.confirm = async (tx: SignedWrite) => {
    confirms += 1;
    options.onConfirm?.();
    return {
      response: {
        data: {
          valid: true,
          transaction: { hash: tx.hash, content: tx.content },
          gas_operation: { fees: { network_fee: "1000000000", rpc_fee: "1000000000", additional_fee: "0" } },
        },
      },
    };
  };
  raw.tx.broadcast = async (validity: { response: { data: { transaction: { hash: string } } } }) => {
    broadcasts += 1;
    const hash = validity.response.data.transaction.hash;
    const tx = signed.find((entry) => entry.hash === hash)!;
    chain.set(hash, tx.content);
    return nodeBroadcastAnswer(hash);
  };
  vi.spyOn(adapter, "resolveAnchorByName").mockResolvedValue({ status: "absent" });
  await adapter.connect();

  return {
    adapter,
    journal,
    chain,
    signed,
    counts: () => ({ signed: signed.length, confirms, broadcasts }),
    setNetworkInfo(fn: () => Promise<unknown>) {
      networkInfoFn = fn;
    },
    async rows(): Promise<readonly DemosWriteJournalRecord[]> {
      const lease = await journal.acquire(KEY);
      await lease.release();
      return lease.snapshot.records;
    },
    async putRow(record: Omit<DemosWriteJournalRecord, "generation" | "updatedAt">) {
      const lease = await journal.acquire(KEY);
      await lease.put({ ...record, generation: lease.generation, updatedAt: 1 });
      await lease.release();
    },
  };
}

const WRITE_PATHS = [
  {
    kind: "anchorAndWait",
    run: (adapter: DemosAdapter, name: string) =>
      adapter.anchorAndWait(name, { value: 1 }, { completion: "included", ...WAIT }),
  },
  {
    kind: "anchorWriteOnce",
    run: (adapter: DemosAdapter, name: string) =>
      adapter.anchorWriteOnce(name, { value: 1 }, WAIT),
  },
] as const;

beforeAll(async () => {
  await import("@kynesyslabs/demosdk/websdk");
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("DemosAdapter requires active OS text denomination before signing storage writes", () => {
  it.each(WRITE_PATHS)("$kind succeeds when osDenomination is active", async ({ run }) => {
    const w = await makeWorld();
    const res = await run(w.adapter, "active-record");
    expect(res.txRef).toBe("tx-1");
    expect(w.counts()).toEqual({ signed: 1, confirms: 1, broadcasts: 1 });
  });

  for (const { kind, run } of WRITE_PATHS) {
    it.each([
      { label: "not active", networkInfo: async () => INACTIVE_INFO },
      { label: "missing", networkInfo: async () => ({}) },
      { label: "unreadable", networkInfo: async () => ({ forks: { osDenomination: { activated: "true" } } }) },
      { label: "error answer", networkInfo: async () => ({ result: 500, response: { error: "INTERNAL_ERROR" } }) },
      { label: "node error", networkInfo: async () => { throw new Error("node unavailable"); } },
      { label: "timeout", networkInfo: () => new Promise<never>(() => undefined) },
    ])(`${kind} refuses $label with os_denomination_required, 0 signatures, 0 sends and frees the wallet`, async ({ label, networkInfo }) => {
      const w = await makeWorld({ networkInfo });
      const fastWait = label === "timeout" ? { timeoutMs: 25, pollMs: 1 } : WAIT;
      const runWithWait = kind === "anchorAndWait"
        ? (name: string) => w.adapter.anchorAndWait(name, { value: 1 }, { completion: "included", ...fastWait })
        : (name: string) => w.adapter.anchorWriteOnce(name, { value: 1 }, fastWait);
      const error = await runWithWait("refused-record")
        .then(() => undefined, (caught: unknown) => caught);
      expect(error).toBeInstanceOf(AnchorWaitError);
      expect((error as AnchorWaitError).code).toBe("os_denomination_required");
      expect((error as AnchorWaitError).message).toMatch(/nothing was signed/i);
      expect(w.counts()).toEqual({ signed: 0, confirms: 0, broadcasts: 0 });
      expect(await w.rows()).toEqual([]);

      // Wallet is free once the node reports active.
      w.setNetworkInfo(async () => ACTIVE_INFO);
      const retried = await run(w.adapter, "refused-record");
      expect(retried.txRef).toBe("tx-1");
      expect(w.counts()).toEqual({ signed: 1, confirms: 1, broadcasts: 1 });
    });

    it(`${kind} queries nodeCall(getNetworkInfo) fresh on each write instead of relying on Demos.getNetworkInfo cache`, async () => {
      const w = await makeWorld({ networkInfo: async () => ALL_ACTIVE_INFO });
      const first = await run(w.adapter, "first-cached-record");
      expect(first.txRef).toBe("tx-1");
      expect(w.counts()).toEqual({ signed: 1, confirms: 1, broadcasts: 1 });
      const rowsAfterFirst = (await w.rows()).length;

      // Subsequent replies on the same real Demos instance must be read live via nodeCall.
      const refusals: Array<{ label: string; reply: () => Promise<unknown> }> = [
        { label: "not active", reply: async () => INACTIVE_INFO },
        { label: "missing member", reply: async () => ({ forks: {}, chainId: 1 }) },
        { label: "error answer", reply: async () => ({ result: 500, response: { error: "INTERNAL_ERROR" } }) },
        { label: "node error", reply: async () => { throw new Error("node unavailable"); } },
      ];
      for (const { label, reply } of refusals) {
        w.setNetworkInfo(reply);
        const error = await run(w.adapter, `refused-after-cache-${label}`)
          .then(() => undefined, (caught: unknown) => caught);
        expect(error, label).toBeInstanceOf(AnchorWaitError);
        expect((error as AnchorWaitError).code, label).toBe("os_denomination_required");
        expect(w.counts(), label).toEqual({ signed: 1, confirms: 1, broadcasts: 1 });
        expect((await w.rows()).length, label).toBe(rowsAfterFirst);
      }
    });
  }

  it("propagates os_denomination_required from anchor() as well", async () => {
    const w = await makeWorld({ networkInfo: async () => INACTIVE_INFO });
    const error = await w.adapter.anchor("anchor-refused", { value: 1 })
      .then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(AnchorWaitError);
    expect((error as AnchorWaitError).code).toBe("os_denomination_required");
    expect(w.counts()).toEqual({ signed: 0, confirms: 0, broadcasts: 0 });
  });

  it.each(WRITE_PATHS)("$kind refuses before sending when getNetworkInfo flips to inactive between check and signature", async ({ run }) => {
    let info: unknown = ACTIVE_INFO;
    let flipped = false;
    const w = await makeWorld({
      networkInfo: async () => info,
      onSign: () => {
        if (!flipped) {
          flipped = true;
          info = INACTIVE_INFO;
        }
      },
    });
    const error = await run(w.adapter, "flipped-record")
      .then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(AnchorWaitError);
    expect((error as AnchorWaitError).code).toBe("os_denomination_required");
    expect((error as AnchorWaitError).message).toMatch(/a transaction was signed and nothing was saved or sent/i);
    expect((error as AnchorWaitError).message).not.toMatch(/nothing was signed/i);
    expect(w.counts()).toEqual({ signed: 1, confirms: 0, broadcasts: 0 });
    expect(await w.rows()).toEqual([]);

    // Wallet stays free once active again.
    info = ACTIVE_INFO;
    const retried = await run(w.adapter, "flipped-record");
    expect(retried.txRef).toBe("tx-2");
    expect(w.counts().broadcasts).toBe(1);
  });

  it.each([
    { label: "numeric amount", mutate: (s: SignedWrite) => { s.content.amount = 0; } },
    { label: "numeric transaction_fee", mutate: (s: SignedWrite) => { s.content.transaction_fee = { network_fee: 1, rpc_fee: 0, additional_fee: 0 }; } },
    { label: "numeric balance edit", mutate: (s: SignedWrite) => { (s.content.gcr_edits as Array<Record<string, unknown>>)[0]!.amount = 1; } },
  ])("refuses $label on signed storage write before saving or sending", async ({ mutate }) => {
    const w = await makeWorld({ mutateSigned: mutate });
    const error = await w.adapter.anchorWriteOnce("numeric-signed", { value: 1 }, WAIT)
      .then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(AnchorWaitError);
    expect((error as AnchorWaitError).code).toBe("os_denomination_required");
    expect((error as AnchorWaitError).message).toMatch(/a transaction was signed and nothing was saved or sent/i);
    expect((error as AnchorWaitError).message).not.toMatch(/nothing was signed/i);
    expect(w.counts()).toEqual({ signed: 1, confirms: 0, broadcasts: 0 });
    expect(await w.rows()).toEqual([]);
  });

  it.each(WRITE_PATHS)("$kind refuses after confirm with prepare-failed, truthful text and kept journal entry when osDenomination flips", async ({ run }) => {
    let info: unknown = ACTIVE_INFO;
    const w = await makeWorld({
      maximumFeeOs: 5n * OS_PER_DEM,
      networkInfo: async () => info,
      onConfirm: () => { info = INACTIVE_INFO; },
    });
    const error = await run(w.adapter, "flipped-after-confirm")
      .then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(AnchorWaitError);
    expect((error as AnchorWaitError).code).toBe("prepare-failed");
    expect((error as AnchorWaitError).message).toMatch(/may have been sent/i);
    expect((error as AnchorWaitError).message).toMatch(/journal entry is kept/i);
    expect((error as AnchorWaitError).message).not.toMatch(/nothing was signed/i);
    expect(w.counts()).toEqual({ signed: 1, confirms: 1, broadcasts: 0 });
    const rows = await w.rows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.stage).toBe("signed");
  });

  it("continues already signed, already sent and already confirmed writes by readback with 0 new signatures when inactive", async () => {
    // 1. Already confirmed (paid): anchorWriteOnce returns by readback on an inactive network with 0 new signatures.
    const confirmedWorld = await makeWorld();
    const first = await confirmedWorld.adapter.anchorWriteOnce("already-confirmed", { value: 1 }, WAIT);
    expect(confirmedWorld.counts()).toEqual({ signed: 1, confirms: 1, broadcasts: 1 });
    confirmedWorld.setNetworkInfo(async () => INACTIVE_INFO);
    const repeat = await confirmedWorld.adapter.anchorWriteOnce("already-confirmed", { value: 1 }, WAIT);
    expect(repeat.txRef).toBe(first.txRef);
    expect(repeat.address).toBe(first.address);
    expect(confirmedWorld.counts()).toEqual({ signed: 1, confirms: 1, broadcasts: 1 });

    // 2. Already signed and 3. already sent (broadcast-intent): readback finishes both with 0 new signatures when inactive.
    for (const stage of ["signed", "broadcast-intent"] as const) {
      const w = await makeWorld();
      const firstWrite = await w.adapter.anchorWriteOnce("reconciled-write", { value: 1 }, WAIT);
      const originalRow = (await w.rows())[0]!;
      const txHash = firstWrite.txRef!;
      const txContent = w.chain.get(txHash)!;

      // Reopen a fresh world whose journal holds the write at `signed` or `broadcast-intent` and whose node reports inactive.
      const resumed = await makeWorld({ networkInfo: async () => INACTIVE_INFO });
      resumed.chain.set(txHash, txContent);
      await resumed.putRow({
        writeId: originalRow.writeId,
        kind: "immutable",
        operation: "create",
        stage,
        logicalName: originalRow.logicalName,
        programName: originalRow.programName,
        owner: WALLET,
        nativeAddress: originalRow.nativeAddress,
        valueHash: originalRow.valueHash,
        nonce: originalRow.nonce,
        txRef: txHash,
        signedTransaction: originalRow.signedTransaction!,
        signedTransactionHash: originalRow.signedTransactionHash!,
      });

      const readback = await resumed.adapter.anchorWriteOnce("reconciled-write", { value: 1 }, WAIT);
      expect(readback.txRef).toBe(txHash);
      expect(readback.address).toBe(originalRow.nativeAddress);
      expect(resumed.counts()).toEqual({ signed: 0, confirms: 0, broadcasts: 0 });
    }
  });

  it("keeps readback of a retained pre-fork DEM native transfer working on an inactive network", async () => {
    const w = await makeWorld({ networkInfo: async () => INACTIVE_INFO });
    const txHash = "34".repeat(32);
    const payer = WALLET.slice(2);
    w.chain.set(txHash, {
      type: "native",
      from: WALLET,
      from_ed25519_address: WALLET,
      to: `0x${PAYEE}`,
      amount: 1,
      nonce: 1,
      data: ["native", { nativeOperation: "send", args: [`0x${PAYEE}`, 1] }],
    });
    await w.putRow({
      writeId: "native-1",
      kind: "native-transfer",
      operation: "transfer",
      stage: "broadcast-intent",
      logicalName: "native-transfer:1",
      programName: logicalToStorageProgramName("native-transfer:1"),
      owner: WALLET,
      nativeAddress: `0x${PAYEE}`,
      valueHash: "00".repeat(32),
      nonce: 1,
      txRef: txHash,
      transfer: {
        payer,
        payee: PAYEE,
        amountOs: OS_PER_DEM.toString(),
        denomination: "dem",
        network: "demos",
      },
    });
    // Reconcile the retained DEM transfer on an inactive network; then the new write itself is refused with 0 signatures.
    const error = await w.adapter.anchorWriteOnce("after-legacy-transfer", { value: 1 }, WAIT)
      .then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(AnchorWaitError);
    expect((error as AnchorWaitError).code).toBe("os_denomination_required");
    expect(w.counts()).toEqual({ signed: 0, confirms: 0, broadcasts: 0 });
    const rows = await w.rows();
    expect(rows[0]!.stage).toBe("canonical-confirmed");
  });
});
