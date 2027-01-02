import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AnchorWaitError,
  DemosAdapter,
  createInMemoryDemosWriteJournal,
  demosSignedTransactionProofHash,
  demosWriteEvidenceToAnchorReceipt,
  NonFinalDemosEvidenceError,
  type AnchorAttemptReceipt,
  type DemosWriteJournalRecord,
} from "../../src/substrate/index.js";
import {
  canonicalize,
  contentHash,
  logicalToStorageProgramName,
  sha256Hex,
} from "../../src/canonical/index.js";

import { proveWriteFailure } from "../../src/substrate/demosWriteFailure.js";
import { createTestEd25519Signer, type TestEd25519Signer } from "../helpers/ed25519-test-signer.js";
import { fundDemosWallet } from "../helpers/funded-demos-wallet.js";
import { nodeBroadcastAnswer, nodeTransactionAnswer, unprovedReferenceBlocks } from "../helpers/node-transaction-answer.mjs";
// @ts-expect-error plain JavaScript without declarations
import { rc35NetworkInfo } from "../helpers/rc35-node-answer.mjs";

const walletSigners = new Map<string, TestEd25519Signer>();
function nextWallet(): string {
  const signer = createTestEd25519Signer();
  walletSigners.set(signer.address, signer);
  return signer.address;
}
let fixtureId = 0;
const writeJournal = createInMemoryDemosWriteJournal();

interface RecordedRead { getTransactionStatus: unknown; getTxByHash: unknown }

// Recorded testnet answers (node2, demosdk 4.0.16), as the SDK returned them.
function recordedWriteLifecycle<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(
    `./fixtures/demos-node-replies/write-lifecycle/${name}.json`,
    import.meta.url,
  ), "utf8")) as T;
}
const pendingWrite = recordedWriteLifecycle<{
  broadcast: unknown;
  rounds: { B1: RecordedRead };
}>("pending");
const lateWrite = recordedWriteLifecycle<{
  confirmL: { callReturned: unknown; sdkThrew: string };
  rounds: {
    B1: { L: RecordedRead; getAddressNonce: number; getLastBlockNumber: number };
  };
}>("same-nonce-late");
/** `getTxByHash` while a write is pending: the node has no row yet. */
const NO_ROW_YET = pendingWrite.rounds.B1.getTxByHash;

function notFound(): Error {
  return Object.assign(new Error("not found"), { response: { status: 404 } });
}

function rpcFailure(): Error {
  return Object.assign(new Error("service unavailable"), {
    response: { status: 503 },
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const RECORD_FEE = { network_fee: "1", rpc_fee: "0", additional_fee: "0" };

function signedStorageTransaction(
  wallet: string,
  hash: string,
  payload: Record<string, unknown>,
  nonce: number,
) {
  const signer = walletSigners.get(wallet);
  return {
    hash,
    content: {
      type: "storageProgram",
      from: wallet,
      to: payload.storageAddress,
      nonce,
      data: ["storageProgram", payload],
      transaction_fee: RECORD_FEE,
    },
    ...(signer === undefined ? {} : { signature: signer.signHash(hash) }),
  };
}

function pendingNativeTransfer(
  generation: number,
  payer: string,
  payee: string,
  txRef: string,
  nonce: number,
): DemosWriteJournalRecord {
  return {
    writeId: `pay-dem-${txRef}`,
    generation,
    kind: "native-transfer",
    operation: "transfer",
    stage: "broadcast-intent",
    logicalName: "pay-dem:pay-dem:job:0",
    programName: "native-dem-transfer",
    owner: payer,
    nativeAddress: payee,
    valueHash: "34".repeat(32),
    nonce,
    txRef,
    transfer: {
      payer,
      payee,
      amountOs: "1000000000",
      denomination: "os",
      network: "demos",
      maxTotalDebitOs: "2000000000",
      settlementKey: "pay-dem:job:0",
    },
    updatedAt: Date.now(),
  };
}

function pendingAnchorWrite(
  generation: number,
  wallet: string,
  txRef: string,
  nonce: number,
  logicalName: string,
  nativeAddress: string,
  data: Record<string, unknown>,
): { record: DemosWriteJournalRecord; payload: Record<string, unknown> } {
  const programName = logicalToStorageProgramName(logicalName);
  const payload = {
    operation: "CREATE_STORAGE_PROGRAM",
    programName,
    storageAddress: nativeAddress,
    encoding: "json",
    data,
  };
  const signed = signedStorageTransaction(wallet, txRef, payload, nonce);
  const signedTransaction = canonicalize(signed);
  return {
    payload,
    record: {
      writeId: `write-${txRef}`,
      generation,
      kind: "mutable",
      operation: "create",
      stage: "broadcast-intent",
      logicalName,
      programName,
      owner: wallet,
      nativeAddress,
      valueHash: sha256Hex(canonicalize(data)),
      nonce,
      txRef,
      signedTransaction,
      signedTransactionHash: demosSignedTransactionProofHash(signed),
      updatedAt: Date.now(),
    },
  };
}

async function makeAdapter(options?: {
  rpc?: string;
  wallet?: string;
  maximumFeeOs?: bigint;
  /** The fee each write is signed with; a write under a ceiling must show one. */
  signedFee?: Record<string, unknown>;
}) {
  fixtureId += 1;
  const id = fixtureId;
  const rpc = options?.rpc ?? `https://node-${id}.test`;
  const wallet = options?.wallet ?? nextWallet();
  const adapter = new DemosAdapter({
    rpc,
    chainIdentity: "test-chain",
    writeJournal,
    ...(options?.maximumFeeOs === undefined
      ? {} : { maximumFeeOs: options.maximumFeeOs }),
  });
  vi.spyOn(adapter, "getChainIdentityDetails").mockResolvedValue({
    chainId: null, genesisHash: "test-chain", genesisDataHash: null, source: "genesis-read",
  });
  await adapter.initialize();
  const raw = adapter.raw as any;
  const signedFee = { transaction_fee: options?.signedFee ?? RECORD_FEE };
  let signedCount = 0;
  const signedPayloads = new Map<
    string,
    { payload: Record<string, unknown>; nonce?: number; signature?: unknown }
  >();
  let lastObservedTxRef = "";

  raw.connect = vi.fn().mockResolvedValue(undefined);
  raw.getAddress = vi.fn(() => wallet);
  vi.spyOn(adapter, "resolveAnchorByName").mockResolvedValue({
    status: "absent",
  });
  raw.getAddressNonce = vi.fn(async () => signedCount);
  raw.storagePrograms.read = vi.fn(async (address: string) => {
    const entry = [...signedPayloads.entries()]
      .reverse()
      .find(([, item]) => item.payload.storageAddress === address);
    if (!entry) throw notFound();
    const [, { payload }] = entry;
    return {
      success: true,
      storageAddress: address,
      owner: wallet,
      programName: payload.programName,
      data: payload.data,
      metadata: payload.metadata,
    };
  });
  raw.storagePrograms.sign = vi.fn(
    async (payload: Record<string, unknown>, options?: { nonce?: number }) => {
      const nonce =
        options?.nonce ?? (await raw.getAddressNonce(wallet)) + 1;
      signedCount += 1;
      const hash = `tx-${id}-${signedCount}`;
      const signed = signedStorageTransaction(wallet, hash, payload, nonce);
      signedPayloads.set(hash, { payload, nonce, signature: signed.signature });
      return { ...signed, content: { ...signed.content, ...signedFee } };
    },
  );
  raw.tx.confirm = vi.fn(async (signed: { hash: string }) => ({
    response: { data: { transaction: { hash: signed.hash } } },
  }));
  raw.tx.broadcast = vi.fn(async (validity: any) =>
    nodeBroadcastAnswer(validity.response.data.transaction.hash));
  raw.nodeCall = vi
    .fn()
    .mockResolvedValue({ state: "included", blockNumber: 42 });
  raw.getTxByHash = vi.fn(async (txRef: string) => {
    lastObservedTxRef = txRef;
    const signed = signedPayloads.get(txRef);
    return {
      hash: txRef,
      status: "confirmed",
      blockNumber: 42,
      ...(signed?.nonce === undefined
        ? {}
        : {
            content: {
              type: "storageProgram",
              from: wallet,
              to: signed.payload.storageAddress,
              nonce: signed.nonce,
              data: ["storageProgram", signed.payload],
              ...signedFee,
            },
            ...(signed.signature === undefined ? {} : { signature: signed.signature }),
          }),
    };
  });
  raw.getBlockByNumber = vi.fn(async (blockNumber: number) => ({
    number: blockNumber,
    hash: `block-${blockNumber}`,
    status: "confirmed",
    content: {
      timestamp: 120,
      ordered_transactions: [
        (adapter as unknown as {
          activeWriteRecord?: { txRef?: string };
        }).activeWriteRecord?.txRef ?? lastObservedTxRef,
      ],
    },
    validation_data: { signatures: ["validator-test-signature"] },
  }));
  fundDemosWallet(raw);
  await adapter.connect();

  return {
    adapter,
    raw,
    rpc,
    wallet,
    recordSignedPayload: (
      txRef: string,
      payload: Record<string, unknown>,
      nonce?: number,
    ) => signedPayloads.set(txRef, { payload, nonce }),
  };
}

function asAnchorError(error: unknown): AnchorWaitError {
  expect(error).toBeInstanceOf(AnchorWaitError);
  return error as AnchorWaitError;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("DemosAdapter.anchorAndWait", () => {
  it("refuses an over-ceiling mutable anchor fee before broadcast", async () => {
    const { adapter, raw } = await makeAdapter({ maximumFeeOs: 2n });
    raw.getNetworkInfo = vi.fn(async () => ({
      forks: {
        osDenomination: { activationHeight: 0, activated: true, currentHeight: 198175 },
        signatureDomain: { activationHeight: null, activated: false, currentHeight: 198175 },
      },
      chainId: 1,
    }));
    raw.tx.confirm.mockImplementation(async (signed: { hash: string }) => ({
      response: {
        data: {
          transaction: { hash: signed.hash },
          gas_operation: {
            fees: {
              network_fee: "3",
              rpc_fee: "0",
              additional_fee: "0",
            },
          },
        },
      },
    }));

    const error = await adapter.anchorAndWait(
      "mutable-over-fee-ceiling",
      { value: 1 },
      { completion: "included", timeoutMs: 1_000, pollMs: 1 },
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AnchorWaitError);
    expect((error as Error & { cause?: unknown }).cause).toMatchObject({
      message: expect.stringMatching(/exceeds maximumFeeOs/),
    });
    expect(raw.tx.broadcast).not.toHaveBeenCalled();
  });

  it("authenticates a pending native transfer and advances the next anchor nonce", async () => {
    const { adapter, raw, wallet } = await makeAdapter();
    const payer = wallet.replace(/^0x/, "").toLowerCase();
    const payee = "cd".repeat(32);
    const txRef = "12".repeat(32);
    const lease = await writeJournal.acquire({
      chainIdentity: "test-chain",
      wallet: wallet.toLowerCase(),
    });
    await lease.put(pendingNativeTransfer(
      lease.generation,
      payer,
      payee,
      txRef,
      9,
    ));
    raw.nodeCall.mockResolvedValue({ state: "included", blockNumber: 44 });
    raw.getTxByHash.mockResolvedValue({
      hash: txRef,
      status: "confirmed",
      blockNumber: 44,
      content: {
        type: "native",
        from: payer,
        from_ed25519_address: `0x${payer}`,
        to: payee,
        nonce: 9,
        amount: "1000000000",
        data: [
          "native",
          { nativeOperation: "send", args: [payee, "1000000000"] },
        ],
      },
    });
    raw.getBlockByNumber.mockResolvedValue({
      number: 44,
      hash: "block-44",
      status: "confirmed",
      content: { timestamp: 120, ordered_transactions: [txRef] },
      validation_data: { signatures: ["validator-test-signature"] },
    });
    raw.getAddressNonce.mockResolvedValue(9);

    await adapter.reconcileNativeTransferJournal(lease, 1_000);
    expect(lease.snapshot.records).toMatchObject([
      {
        txRef,
        stage: "canonical-confirmed",
        blockNumber: 44,
        blockHash: "block-44",
        finalityProofHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
    ]);
    await lease.release();

    raw.getAddressNonce.mockResolvedValue(0);
    raw.nodeCall.mockResolvedValue({ state: "failed" });
    await adapter.anchorAndWait(
      "after-native-transfer",
      { value: 1 },
      { completion: "included", timeoutMs: 1_000, pollMs: 1 },
    ).catch(() => undefined);
    expect(raw.storagePrograms.sign).toHaveBeenCalledWith(
      expect.anything(),
      { nonce: 10 },
    );
  });

  it("authenticates a pending anchor before a native transfer can reuse its nonce", async () => {
    const { adapter, raw, wallet, recordSignedPayload } = await makeAdapter();
    const txRef = "78".repeat(32);
    const logicalName = "dacs4:payment-evidence:nonce-fence";
    const nativeAddress = "storage:pending-anchor";
    const data = { evidenceVersion: "1", value: "pending" };
    const lease = await writeJournal.acquire({
      chainIdentity: "test-chain",
      wallet: wallet.toLowerCase(),
    });
    const pending = pendingAnchorWrite(
      lease.generation,
      wallet,
      txRef,
      8,
      logicalName,
      nativeAddress,
      data,
    );
    await lease.put(pending.record);
    recordSignedPayload(txRef, pending.payload, 8);
    raw.nodeCall.mockResolvedValue({ state: "included", blockNumber: 46 });
    raw.getTxByHash.mockResolvedValue({
      ...signedStorageTransaction(wallet, txRef, pending.payload, 8),
      status: "confirmed",
      blockNumber: 46,
    });
    raw.getBlockByNumber.mockResolvedValue({
      number: 46,
      hash: "block-46",
      status: "confirmed",
      content: { timestamp: 120, ordered_transactions: [txRef] },
      validation_data: { signatures: ["validator-test-signature"] },
    });
    raw.getAddressNonce
      .mockResolvedValueOnce(7)
      .mockResolvedValue(8);

    await adapter.reconcileWalletJournal(lease, 1_000);

    expect(lease.snapshot.records).toMatchObject([{
      txRef,
      nonce: 8,
      stage: "native-visible",
      blockNumber: 46,
      blockHash: "block-46",
      nativeRead: {
        owner: wallet,
        programName: pending.record.programName,
        valueHash: pending.record.valueHash,
      },
    }]);
    expect(raw.getAddressNonce).toHaveBeenCalledTimes(2);
    await lease.release();
  });

  it("refuses to close a native transfer whose canonical amount changed", async () => {
    const { adapter, raw, wallet } = await makeAdapter();
    const payer = wallet.replace(/^0x/, "").toLowerCase();
    const payee = "cd".repeat(32);
    const txRef = "56".repeat(32);
    const lease = await writeJournal.acquire({
      chainIdentity: "test-chain",
      wallet: wallet.toLowerCase(),
    });
    await lease.put(pendingNativeTransfer(
      lease.generation,
      payer,
      payee,
      txRef,
      4,
    ));
    raw.nodeCall.mockResolvedValue({ state: "included", blockNumber: 45 });
    raw.getTxByHash.mockResolvedValue({
      hash: txRef,
      status: "confirmed",
      blockNumber: 45,
      content: {
        type: "native",
        from: payer,
        to: payee,
        nonce: 4,
        amount: "2",
        data: ["native", { nativeOperation: "send", args: [payee, "2"] }],
      },
    });
    raw.getBlockByNumber.mockResolvedValue({
      number: 45,
      hash: "block-45",
      status: "confirmed",
      content: { timestamp: 120, ordered_transactions: [txRef] },
      validation_data: { signatures: ["validator-test-signature"] },
    });
    await expect(adapter.reconcileNativeTransferJournal(lease, 1_000))
      .rejects.toMatchObject({ code: "inclusion-failed" });
    expect(lease.snapshot.records[0]?.stage).toBe("broadcast-intent");
    await lease.release();
  });

  it.each([
    ["unused", 8],
    ["used", 9],
  ])("sends no later write while a DEM transfer is recorded as failed with its nonce %s", async (_use, accountNonce) => {
    const { adapter, raw, wallet } = await makeAdapter();
    const txRef = "9a".repeat(32);
    const acquire = () => writeJournal.acquire({ chainIdentity: "test-chain", wallet: wallet.toLowerCase() });
    const first = await acquire();
    await first.put(pendingNativeTransfer(
      first.generation, wallet.replace(/^0x/, ""), "cd".repeat(32), txRef, 9,
    ));
    await first.release();
    raw.nodeCall.mockResolvedValue({ state: "failed" });
    raw.getTxByHash.mockResolvedValue({ hash: txRef, status: "failed", blockNumber: 44 });
    raw.getAddressNonce.mockResolvedValue(accountNonce);

    const agreement = asAnchorError(await adapter.anchorWriteOnce(
      "dacs4:agreement:after-failed-transfer", { value: 1 }, { timeoutMs: 1_000, pollMs: 1 },
    ).catch((error: unknown) => error));
    expect(raw.storagePrograms.sign).not.toHaveBeenCalled();
    expect(agreement.code).toBe("demos-write-unresolved");
    expect(agreement.message).toMatch(/refusing a potentially conflicting nonce/);

    // The next transfer reconciles the journal under its own lease before it signs.
    const second = await acquire();
    const transfer = asAnchorError(await adapter.reconcileWalletJournal(second, 1_000, { pollMs: 1 })
      .catch((error: unknown) => error));
    expect(transfer.code).toBe("demos-write-unresolved");
    expect(transfer.message).toContain(txRef);
    expect(transfer.message).toContain("recorded as failed");
    expect(transfer.message).toContain("the wallet stays blocked; nothing is resent");
    expect(second.snapshot.records).toMatchObject([{ txRef, stage: "broadcast-intent" }]);
    await second.release();
    expect(raw.tx.broadcast).not.toHaveBeenCalled();
  });

  it("binds a mutable create to the nonce used to derive its address", async () => {
    const { adapter, raw } = await makeAdapter();

    await expect(
      adapter.anchorAndWait(
        "nonce-bound",
        { value: 1 },
        { completion: "included", timeoutMs: 1_000, pollMs: 1 },
      ),
    ).resolves.toMatchObject({ state: "included" });

    expect(raw.storagePrograms.sign).toHaveBeenCalledWith(
      expect.anything(),
      { nonce: 1 },
    );
  });

  it("accepts canonical confirmed execution while the status index still lags", async () => {
    const { adapter, raw } = await makeAdapter();
    raw.nodeCall.mockResolvedValue({ state: "pending" });
    raw.getTxByHash.mockResolvedValue({
      status: "confirmed",
      blockNumber: 43,
    });

    await expect(
      adapter.anchorAndWait(
        "canonical-confirmed-before-index",
        { value: 1 },
        { completion: "included", timeoutMs: 1_000, pollMs: 1 },
      ),
    ).resolves.toMatchObject({
      state: "included",
      blockNumber: 43,
      attempts: { inclusionPolls: 1 },
    });
    expect(raw.nodeCall).toHaveBeenCalledTimes(1);
    expect(raw.getTxByHash).toHaveBeenCalledTimes(1);
  });

  it.each(["empty", "transaction"])("accepts canonical integer wire fields with %s edit hashes", async (hashKind) => {
    const { adapter, raw } = await makeAdapter();
    const sign = raw.storagePrograms.sign.getMockImplementation()!;
    raw.storagePrograms.sign.mockImplementation(async (...args: any[]) => {
      const signed = await sign(...args);
      Object.assign(signed.content, {
        nonce: 1,
        timestamp: 123,
        amount: "0",
        transaction_fee: {
          network_fee: "1000",
          rpc_fee: "1000",
          additional_fee: "0",
          rpc_address: null,
        },
        gcr_edits: [
          { type: "balance", amount: "1000", txhash: "" },
          { type: "nonce", amount: 1, txhash: "" },
        ],
      });
      return signed;
    });
    const canonical = raw.getTxByHash.getMockImplementation()!;
    raw.getTxByHash.mockImplementation(async (txRef: string) => {
      const transaction = await canonical(txRef);
      const storedTxHash = hashKind === "empty" ? "" : txRef;
      return {
        ...transaction,
        content: {
          ...transaction.content,
          nonce: "1",
          timestamp: "123",
          amount: 0,
          transaction_fee: {
            network_fee: 1000,
            rpc_fee: 1000,
            additional_fee: 0,
            rpc_address: null,
          },
          gcr_edits: [
            { type: "balance", amount: 1000, txhash: storedTxHash },
            { type: "nonce", amount: "1", txhash: storedTxHash },
          ],
        },
      };
    });

    const receipt = await adapter.anchorAndWait(
      "live-wire-integer-projection",
      { value: 1 },
      { completion: "read-visible", timeoutMs: 1_000, pollMs: 1 },
    );
    expect(receipt).toMatchObject({ state: "read-visible" });
    await expect(adapter.verifyDemosWriteEvidence(receipt.demosEvidence!))
      .resolves.toBe(true);
  });

  it("authenticates a write and its evidence when the node returns the reference block in attrs, and refuses each answer that does not prove it", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const wallet = `0x${publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("hex")}`;
    const { adapter, raw, recordSignedPayload } = await makeAdapter({ wallet });
    raw.getNetworkInfo = vi.fn(async () => ({ chainId: 1, forks: {
      osDenomination: { activated: true }, signatureDomain: { activated: false, activationHeight: null } } }));
    const signed = { hash: "", content: {} as Record<string, unknown>, signature: {} as unknown };
    raw.storagePrograms.sign.mockImplementation(async (payload: Record<string, unknown>, options: { nonce: number }) => {
      const content = {
        type: "storageProgram", from: wallet, to: payload.storageAddress, amount: "0", data: ["storageProgram", payload], nonce: options.nonce, timestamp: 123,
        transaction_fee: { network_fee: "1000", rpc_fee: "0", additional_fee: "0", rpc_address: null },
        from_ed25519_address: wallet, gcr_edits: [{ type: "nonce", amount: 1, txhash: "" }], reference_block: 40,
      };
      const hash = sha256Hex(JSON.stringify(content));
      Object.assign(signed, { hash, content, signature: { type: "ed25519", data: `0x${sign(null, Buffer.from(hash), privateKey).toString("hex")}` } });
      recordSignedPayload(hash, payload, options.nonce);
      return structuredClone(signed);
    });
    let change: Record<string, unknown> = {};
    raw.getTxByHash.mockImplementation(async () => ({ ...nodeTransactionAnswer(signed, { blockNumber: 42 }), ...change }));
    raw.getBlockByNumber.mockImplementation(async (number: number) => ({ number, hash: `block-${number}`, status: "confirmed",
      content: { timestamp: 120, ordered_transactions: [signed.hash] }, validation_data: { signatures: ["validator-test-signature"] } }));
    const write = (name: string) => adapter.anchorAndWait(name, { value: 1 }, { completion: "read-visible", timeoutMs: 1_000, pollMs: 1 });

    const { demosEvidence } = await write("reference-block-in-attrs");
    const receipt = demosWriteEvidenceToAnchorReceipt({ logicalAddress: "reference-block-in-attrs", contentHash: contentHash({ value: 1 }), writer: wallet, evidence: demosEvidence! });
    await expect(adapter.verifyDemosWriteEvidence(demosEvidence!)).resolves.toBe(true);
    await expect(adapter.verifyDemosAnchorReceipt(receipt)).resolves.toBe(true);

    const refused = { ...unprovedReferenceBlocks(nodeTransactionAnswer(signed, { blockNumber: 42 }), 40),
      "another signature": { signature: { type: "ed25519", data: `0x${"11".repeat(64)}` } } };
    for (const [name, answer] of Object.entries(refused)) {
      change = answer;
      expect(await adapter.verifyDemosWriteEvidence(demosEvidence!), name).toBe(false);
      expect(await adapter.verifyDemosAnchorReceipt(receipt).catch(() => false), name).toBe(false);
    }
    // An answer that just does not prove the block leaves the write unresolved: the wallet signs and sends nothing else until it is
    // proved. Only an answer that changes another signed member is called changed.
    const contradicted = ["another timestamp", "another nonce", "another amount", "another fee", "another edit"];
    const answers = () => unprovedReferenceBlocks(nodeTransactionAnswer(signed, { blockNumber: 42 }), 40) as Record<string, Record<string, unknown>>;
    const sent = raw.tx.broadcast.mock.calls.length;
    for (const name of Object.keys(answers())) {
      // The first name changes only `attrs`; from then on `signed` is the write under test.
      change = answers()[name]!;
      const error = asAnchorError(await write("reference-block-not-proved").catch((caught: unknown) => caught));
      expect(error.code, name).toBe(contradicted.includes(name) ? "inclusion-failed" : "demos-write-unresolved");
      // From the second write on, the adapter names the unresolved previous write and keeps the reason as the cause.
      expect((error.cause as Error | undefined)?.message ?? error.message, name).toMatch(contradicted.includes(name) ? /changed its signed content/ : /does not prove the signed reference block/);
      expect(raw.tx.broadcast.mock.calls.length, name).toBe(sent + 1);
    }
    change = {};
    await expect(write("reference-block-proved-later")).resolves.toMatchObject({ state: "read-visible" });
    expect(raw.tx.broadcast.mock.calls.length).toBe(sent + 2);
  });

  it("authenticates a write and its evidence in the form the node names now, not in the form of the client's kept answer", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const wallet = `0x${publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("hex")}`;
    const { adapter, raw, recordSignedPayload } = await makeAdapter({ wallet });
    const networkInfo = (signatureDomain: Record<string, unknown>) =>
      ({ chainId: 7, forks: { osDenomination: { activated: true }, signatureDomain } });
    // The client keeps the answer from before the activation; the node answers a direct read with the active form.
    raw.getNetworkInfo = vi.fn(async () => networkInfo({ activated: false, activationHeight: null }));
    const answers = raw.nodeCall;
    let direct = 0;
    raw.nodeCall = vi.fn(async (message: string, ...rest: unknown[]) => {
      if (message !== "getNetworkInfo") return answers.call(raw, message, ...rest);
      direct += 1;
      return networkInfo({ activated: true, activationHeight: 40 });
    });
    const signed = { hash: "", content: {} as Record<string, unknown>, signature: {} as unknown };
    raw.storagePrograms.sign.mockImplementation(async (payload: Record<string, unknown>, options: { nonce: number }) => {
      const content = { type: "storageProgram", from: wallet, to: payload.storageAddress, amount: "0", data: ["storageProgram", payload], nonce: options.nonce, timestamp: 123,
        transaction_fee: { network_fee: "1000", rpc_fee: "0", additional_fee: "0", rpc_address: null },
        from_ed25519_address: wallet, gcr_edits: [{ type: "nonce", amount: 1, txhash: "" }], reference_block: 40 };
      const hash = sha256Hex(JSON.stringify(content));
      Object.assign(signed, { hash, content, signature: { type: "ed25519", data: `0x${sign(null, Buffer.from(`demos-tx:v1:7:${hash}`), privateKey).toString("hex")}` } });
      recordSignedPayload(hash, payload, options.nonce);
      return structuredClone(signed);
    });
    raw.getTxByHash.mockImplementation(async () => nodeTransactionAnswer(signed, { blockNumber: 42 }));
    raw.getBlockByNumber.mockImplementation(async (number: number) => ({ number, hash: `block-${number}`, status: "confirmed",
      content: { timestamp: 120, ordered_transactions: [signed.hash] }, validation_data: { signatures: ["validator-test-signature"] } }));

    const { demosEvidence, state } = await adapter.anchorAndWait("form-named-now", { value: 1 }, { completion: "read-visible", timeoutMs: 1_000, pollMs: 1 });
    expect(state).toBe("read-visible");
    const receipt = demosWriteEvidenceToAnchorReceipt({ logicalAddress: "form-named-now", contentHash: contentHash({ value: 1 }), writer: wallet, evidence: demosEvidence! });
    for (const verified of [() => adapter.verifyDemosWriteEvidence(demosEvidence!), () => adapter.verifyDemosAnchorReceipt(receipt)]) {
      const before = direct;
      await expect(verified()).resolves.toBe(true);
      expect(direct).toBeGreaterThan(before);
    }
    expect(raw.getNetworkInfo).not.toHaveBeenCalled();
    expect(raw.storagePrograms.sign).toHaveBeenCalledTimes(1);
    expect(raw.tx.broadcast).toHaveBeenCalledTimes(1);
  });

  it("refuses a mutable create signed with a different nonce", async () => {
    const { adapter, raw } = await makeAdapter();
    raw.storagePrograms.sign.mockResolvedValue({
      hash: "tx-wrong-nonce",
      content: { nonce: 2 },
    });

    const error = asAnchorError(
      await adapter
        .anchorAndWait(
          "wrong-nonce",
          { value: 1 },
          { completion: "included", timeoutMs: 1_000, pollMs: 1 },
        )
        .catch((caught: unknown) => caught),
    );

    expect(error).toMatchObject({
      code: "prepare-failed",
      receipt: { state: "not-broadcast" },
    });
    expect(error.message).toMatch(/used nonce 2; expected 1/);
    expect(raw.tx.broadcast).not.toHaveBeenCalled();
  });

  it("fails closed when an accepted response changes the signed transaction hash", async () => {
    const { adapter, raw } = await makeAdapter();
    raw.tx.broadcast.mockResolvedValue({
      result: 200,
      response: { hash: "tx-conflicting-response" },
    });

    const error = asAnchorError(
      await adapter.anchor("hash-bound", { value: 1 }).catch(
        (caught: unknown) => caught,
      ),
    );

    expect(error).toMatchObject({
      code: "broadcast-failed",
      receipt: { state: "broadcast-unknown" },
    });
    expect(error.receipt.txRef).toMatch(/^tx-/);
    expect(error.receipt.txRef).not.toBe("tx-conflicting-response");
    await vi.waitFor(() =>
      expect(raw.nodeCall).toHaveBeenCalledWith(
        "getTransactionStatus",
        expect.objectContaining({ hash: error.receipt.txRef }),
      ),
    );
  });

  it("refuses confirmation for a different transaction before broadcast", async () => {
    const { adapter, raw } = await makeAdapter();
    raw.tx.confirm.mockResolvedValue({
      response: { data: { transaction: { hash: "tx-confirmed-other" } } },
    });

    await expect(
      adapter.anchorAndWait(
        "confirmation-hash-bound",
        { value: 1 },
        { completion: "included", timeoutMs: 1_000, pollMs: 1 },
      ),
    ).rejects.toThrow(/confirmation returned transaction hash|confirmed anchor.*returned transaction hash/);
    expect(raw.tx.broadcast).not.toHaveBeenCalled();
  });

  it("rejects canonical transaction content that differs from the signed write", async () => {
    const { adapter, raw } = await makeAdapter();
    const canonical = raw.getTxByHash.getMockImplementation()!;
    raw.getTxByHash.mockImplementation(async (txRef: string) => {
      const transaction = await canonical(txRef);
      return {
        ...transaction,
        content: {
          ...transaction.content,
          to: "stor-attacker",
        },
      };
    });

    await expect(
      adapter.anchorAndWait(
        "canonical-content-bound",
        { value: 1 },
        { completion: "included", timeoutMs: 1_000, pollMs: 1 },
      ),
    ).rejects.toThrow(/changed its signed content/);
  });

  it("rejects invalid completion and timing options before any write", async () => {
    const { adapter, raw } = await makeAdapter();

    await expect(
      adapter.anchorAndWait("bad-timeout", {}, { timeoutMs: 0 }),
    ).rejects.toThrow(/timeoutMs/);
    await expect(
      adapter.anchorAndWait("bad-poll", {}, { pollMs: Number.NaN }),
    ).rejects.toThrow(/pollMs/);
    await expect(
      adapter.anchorAndWait(
        "bad-completion",
        {},
        {
          // @ts-expect-error runtime guard for JS callers
          completion: "finalized",
        },
      ),
    ).rejects.toThrow(/completion/);
    expect(raw.storagePrograms.sign).not.toHaveBeenCalled();
  });

  it("does not turn an indeterminate owner-bound lookup into a create", async () => {
    const { adapter, raw } = await makeAdapter();
    vi.mocked(adapter.resolveAnchorByName).mockResolvedValue({
      status: "indeterminate",
      reason: "HTTP 503",
    });

    const error = await adapter
      .anchorAndWait(
        "probe",
        { value: 1 },
        { completion: "included", pollMs: 1 },
      )
      .catch((caught: unknown) => caught);

    const anchorError = asAnchorError(error);
    expect(anchorError.code).toBe("read-failed");
    expect(anchorError.receipt).toMatchObject({
      state: "not-broadcast",
      name: "probe",
    });
    expect(anchorError.receipt.address).toBeUndefined();
    expect(raw.storagePrograms.sign).not.toHaveBeenCalled();
    expect(raw.tx.broadcast).not.toHaveBeenCalled();
  });

  it("refuses to broadcast a transaction that cannot be hash-reconciled", async () => {
    const { adapter, raw } = await makeAdapter();
    raw.storagePrograms.sign.mockResolvedValue({ content: { nonce: 1 } });
    raw.tx.confirm.mockResolvedValue({
      response: { data: { transaction: {} } },
    });

    const error = asAnchorError(
      await adapter
        .anchorAndWait(
          "missing-hash",
          { value: 1 },
          { completion: "included", timeoutMs: 1_000, pollMs: 1 },
        )
        .catch((caught: unknown) => caught),
    );
    expect(error).toMatchObject({
      code: "prepare-failed",
      receipt: { state: "not-broadcast" },
    });
    expect(error.receipt.txRef).toBeUndefined();
    expect(raw.tx.broadcast).not.toHaveBeenCalled();
  });

  it("distinguishes genuine 404 absence from transient read failures", async () => {
    const { adapter, raw } = await makeAdapter();

    await expect(adapter.readAnchor("missing")).resolves.toBeNull();
    raw.storagePrograms.read.mockRejectedValue(rpcFailure());
    await expect(adapter.readAnchor("uncertain")).rejects.toThrow(
      /read anchor uncertain failed/,
    );
  });

  it("waits through stale content and returns exact-canonical progress evidence", async () => {
    const { adapter, raw } = await makeAdapter();
    const expected = {
      payload: "same",
      signatures: [{ signer: "seller", value: "new" }],
    };
    const stale = {
      payload: "same",
      signatures: [{ signer: "seller", value: "old" }],
    };
    raw.storagePrograms.read
      .mockResolvedValueOnce({ success: true, data: stale })
      .mockRejectedValueOnce(rpcFailure())
      .mockResolvedValueOnce({ success: true, data: expected });
    const progress: AnchorAttemptReceipt[] = [];

    const receipt = await adapter.anchorAndWait("visible", expected, {
      completion: "read-visible",
      pollMs: 1,
      onProgress: (event) => progress.push(event),
    });

    expect(receipt).toMatchObject({
      name: "visible",
      state: "read-visible",
      completion: "read-visible",
      blockNumber: 42,
      attempts: { inclusionPolls: 1, visibilityReads: 3 },
    });
    expect(receipt.address).toMatch(/^stor-[0-9a-f]{40}$/);
    expect(receipt.txRef).toMatch(/^tx-/);
    expect(receipt.timings.acceptedAt).toBeTypeOf("number");
    expect(receipt.timings.includedAt).toBeTypeOf("number");
    expect(receipt.timings.readVisibleAt).toBeTypeOf("number");
    expect(progress.map((event) => event.state)).toEqual(
      expect.arrayContaining([
        "broadcast-unknown",
        "accepted",
        "included",
        "read-visible",
      ]),
    );
    expect(raw.tx.broadcast).toHaveBeenCalledTimes(1);
  });

  it("holds the nonce queue until authenticated native readback", async () => {
    const { adapter, raw, wallet } = await makeAdapter();
    const firstValue = { value: "first" };
    const secondValue = { value: "second" };
    const firstAddress = await adapter.anchorAddress("first");
    const secondAddress = await adapter.anchorAddress("second");
    let firstVisible = false;

    raw.storagePrograms.read.mockImplementation(async (address: string) => {
      if (address === firstAddress) {
        return {
          success: true,
          storageAddress: firstAddress,
          owner: wallet,
          programName: "first",
          data: firstVisible ? firstValue : { value: "stale" },
        };
      }
      if (address === secondAddress) {
        return {
          success: true,
          storageAddress: secondAddress,
          owner: wallet,
          programName: "second",
          data: secondValue,
        };
      }
      throw new Error(`unexpected address ${address}`);
    });

    const first = adapter.anchorAndWait("first", firstValue, {
      completion: "read-visible",
      timeoutMs: 1_000,
      pollMs: 1,
    });
    await vi.waitFor(() => {
      expect(raw.storagePrograms.read).toHaveBeenCalledWith(firstAddress);
      expect(raw.nodeCall).toHaveBeenCalled();
    });

    const second = adapter.anchorAndWait("second", secondValue, {
      completion: "included",
      timeoutMs: 1_000,
      pollMs: 1,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(raw.storagePrograms.sign).toHaveBeenCalledTimes(1);

    firstVisible = true;
    await expect(first).resolves.toMatchObject({ state: "read-visible" });
    await expect(second).resolves.toMatchObject({ state: "included" });
    expect(raw.tx.broadcast).toHaveBeenCalledTimes(2);
  });

  it("continues from canonical confirmed nonce while the account index lags", async () => {
    fixtureId += 1;
    const rpc = `https://nonce-lag-${fixtureId}.test`;
    const wallet = nextWallet();
    const first = await makeAdapter({ rpc, wallet });
    const second = await makeAdapter({ rpc, wallet });
    let accountNonce = 0;
    const signedNonces: number[] = [];

    for (const fixture of [first, second]) {
      fixture.raw.getAddressNonce.mockImplementation(async () => accountNonce);
      fixture.raw.storagePrograms.sign.mockImplementation(
        async (payload: Record<string, unknown>, options?: { nonce?: number }) => {
          const nonce =
            options?.nonce ??
            (await fixture.raw.getAddressNonce(wallet)) + 1;
          signedNonces.push(nonce);
          const hash = `tx-nonce-lag-${signedNonces.length}`;
          fixture.recordSignedPayload(hash, payload, nonce);
          return signedStorageTransaction(wallet, hash, payload, nonce);
        },
      );
    }

    await expect(
      first.adapter.anchorAndWait(
        "one",
        { value: 1 },
        { completion: "included", timeoutMs: 1_000, pollMs: 1 },
      ),
    ).resolves.toMatchObject({ state: "included" });

    const queued = second.adapter.anchorAndWait(
      "two",
      { value: 2 },
      { completion: "included", timeoutMs: 1_000, pollMs: 1 },
    );
    await expect(queued).resolves.toMatchObject({ state: "included" });
    expect(signedNonces).toEqual([1, 2]);
    accountNonce = 2;
  });

  it("updates the durable native slot when the name index is unavailable", async () => {
    fixtureId += 1;
    const wallet = nextWallet();
    const first = await makeAdapter({
      rpc: `https://binding-first-${fixtureId}.test`,
      wallet,
    });
    const restarted = await makeAdapter({
      rpc: `https://binding-restarted-${fixtureId}.test`,
      wallet,
    });
    const name = "durable-mutable-binding";
    const initial = await first.adapter.anchorAndWait(
      name,
      { value: 1 },
      { completion: "read-visible", timeoutMs: 1_000, pollMs: 1 },
    );
    restarted.raw.storagePrograms.read.mockResolvedValue({
      success: true,
      storageAddress: initial.address,
      owner: wallet,
      programName: name,
      data: { value: 2 },
    });
    vi.mocked(restarted.adapter.resolveAnchorByName).mockResolvedValue({
      status: "indeterminate",
      reason: "secondary index unavailable",
    });

    const updated = await restarted.adapter.anchorAndWait(
      name,
      { value: 2 },
      { completion: "read-visible", timeoutMs: 1_000, pollMs: 1 },
    );
    expect(updated.address).toBe(initial.address);
    expect(restarted.raw.storagePrograms.sign).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "WRITE_STORAGE",
        storageAddress: initial.address,
      }),
      { nonce: 2 },
    );

    const conflicting = await makeAdapter({
      rpc: `https://binding-conflict-${fixtureId}.test`,
      wallet,
    });
    vi.mocked(conflicting.adapter.resolveAnchorByName).mockResolvedValue({
      status: "present",
      address: "different-native-address",
    });
    const conflict = await conflicting.adapter.anchorAndWait(
      name,
      { value: 3 },
      { completion: "included", timeoutMs: 1_000, pollMs: 1 },
    ).catch((error: unknown) => error) as Error & { cause?: Error };
    expect(conflict.message).toMatch(/anchor lookup failed/);
    expect(conflict.cause?.message).toMatch(
      /index conflicts with its durable native binding/,
    );
    expect(conflicting.raw.storagePrograms.sign).not.toHaveBeenCalled();
  });

  it("does not release the wallet lane from secondary included status alone", async () => {
    fixtureId += 1;
    const rpc = `https://secondary-included-${fixtureId}.test`;
    const wallet = nextWallet();
    const first = await makeAdapter({ rpc, wallet });
    const second = await makeAdapter({ rpc, wallet });
    let canonicalConfirmed = false;

    for (const fixture of [first, second]) {
      fixture.raw.getAddressNonce.mockResolvedValue(0);
    }
    first.raw.nodeCall.mockResolvedValue({
      state: "included",
      blockNumber: 9,
    });
    first.raw.getTxByHash.mockImplementation(async () =>
      canonicalConfirmed
        ? { status: "confirmed", blockNumber: 9 }
        : NO_ROW_YET,
    );

    const timedOut = asAnchorError(
      await first.adapter
        .anchorAndWait(
          "secondary-included",
          { value: 1 },
          { completion: "included", timeoutMs: 20, pollMs: 1 },
        )
        .catch((caught: unknown) => caught),
    );
    expect(timedOut).toMatchObject({
      code: "timeout",
      receipt: {
        state: "included",
        lastObservedState: "included-execution-pending",
      },
    });

    const queued = second.adapter.anchorAndWait(
      "after-secondary-included",
      { value: 2 },
      { completion: "included", timeoutMs: 1_000, pollMs: 1 },
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(second.raw.storagePrograms.sign).not.toHaveBeenCalled();

    canonicalConfirmed = true;
    await expect(queued).resolves.toMatchObject({ state: "included" });
    expect(second.raw.storagePrograms.sign).toHaveBeenCalledWith(
      expect.anything(),
      { nonce: 2 },
    );
  });

  it("coordinates accepted writes across adapter instances sharing a wallet", async () => {
    fixtureId += 1;
    const rpc = `https://shared-${fixtureId}.test`;
    const wallet = nextWallet();
    const first = await makeAdapter({ rpc, wallet });
    const second = await makeAdapter({ rpc, wallet });
    let firstIncluded = false;
    first.raw.nodeCall.mockImplementation(async () =>
      firstIncluded
        ? { state: "included", blockNumber: 1 }
        : { state: "pending" },
    );
    first.raw.getTxByHash.mockImplementation(async () =>
      firstIncluded
        ? { status: "confirmed", blockNumber: 1 }
        : NO_ROW_YET,
    );

    await expect(
      first.adapter.anchorAndWait(
        "one",
        { value: 1 },
        { completion: "accepted", timeoutMs: 1_000, pollMs: 1 },
      ),
    ).resolves.toMatchObject({ state: "accepted" });

    const queued = second.adapter.anchorAndWait(
      "two",
      { value: 2 },
      { completion: "included", timeoutMs: 1_000, pollMs: 1 },
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(second.raw.storagePrograms.sign).not.toHaveBeenCalled();

    firstIncluded = true;
    await expect(queued).resolves.toMatchObject({ state: "included" });
    expect(second.raw.storagePrograms.sign).toHaveBeenCalledTimes(1);
  });

  it("coordinates equivalent spellings of the same RPC endpoint", async () => {
    fixtureId += 1;
    const endpointId = fixtureId;
    const wallet = nextWallet();
    const first = await makeAdapter({
      rpc: `HTTPS://EQUIVALENT-${endpointId}.TEST:443/`,
      wallet,
    });
    const second = await makeAdapter({
      rpc: `https://equivalent-${endpointId}.test`,
      wallet,
    });
    let firstIncluded = false;
    first.raw.nodeCall.mockImplementation(async () =>
      firstIncluded
        ? { state: "included", blockNumber: 1 }
        : { state: "pending" },
    );
    first.raw.getTxByHash.mockImplementation(async () =>
      firstIncluded
        ? { status: "confirmed", blockNumber: 1 }
        : NO_ROW_YET,
    );

    await first.adapter.anchorAndWait(
      "one",
      { value: 1 },
      { completion: "accepted", timeoutMs: 1_000, pollMs: 1 },
    );
    const queued = second.adapter.anchorAndWait(
      "two",
      { value: 2 },
      { completion: "included", timeoutMs: 1_000, pollMs: 1 },
    );

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(second.raw.storagePrograms.sign).not.toHaveBeenCalled();
    firstIncluded = true;
    await expect(queued).resolves.toMatchObject({ state: "included" });
  });

  it("coordinates distinct RPC endpoints for the same chain and wallet", async () => {
    fixtureId += 1;
    const wallet = nextWallet();
    const first = await makeAdapter({
      rpc: `https://primary-${fixtureId}.test`,
      wallet,
    });
    const second = await makeAdapter({
      rpc: `https://secondary-${fixtureId}.test`,
      wallet,
    });
    let firstConfirmed = false;
    first.raw.nodeCall.mockResolvedValue({ state: "included", blockNumber: 5 });
    first.raw.getTxByHash.mockImplementation(async () =>
      firstConfirmed
        ? { status: "confirmed", blockNumber: 5 }
        : NO_ROW_YET,
    );

    await first.adapter.anchorAndWait(
      "primary-write",
      { value: 1 },
      { completion: "accepted", timeoutMs: 1_000, pollMs: 1 },
    );
    const queued = second.adapter.anchorAndWait(
      "secondary-write",
      { value: 2 },
      { completion: "included", timeoutMs: 1_000, pollMs: 1 },
    );

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(second.raw.storagePrograms.sign).not.toHaveBeenCalled();
    firstConfirmed = true;
    await expect(queued).resolves.toMatchObject({ state: "included" });
    expect(second.raw.storagePrograms.sign).toHaveBeenCalledTimes(1);
  });

  it("keeps anchorWriteOnce and anchorAndWait serialized through nonce advancement", async () => {
    fixtureId += 1;
    const rpc = `https://cross-surface-${fixtureId}.test`;
    const wallet = nextWallet();
    const immutable = await makeAdapter({ rpc, wallet });
    const mutable = await makeAdapter({ rpc, wallet });
    const name = "immutable";
    const value = { value: 1 };
    const address = await immutable.adapter.anchorAddress(name);
    let accountNonce = 0;
    const signedNonces: number[] = [];

    for (const fixture of [immutable, mutable]) {
      fixture.raw.getAddressNonce.mockImplementation(async () => accountNonce);
      fixture.raw.storagePrograms.sign.mockImplementation(
        async (payload: Record<string, unknown>, options?: { nonce?: number }) => {
          const nonce =
            options?.nonce ??
            (await fixture.raw.getAddressNonce(wallet)) + 1;
          signedNonces.push(nonce);
          const hash = `tx-cross-surface-${signedNonces.length}`;
          fixture.recordSignedPayload(hash, payload, nonce);
          return signedStorageTransaction(wallet, hash, payload, nonce);
        },
      );
    }
    vi.mocked(immutable.adapter.resolveAnchorByName)
      .mockResolvedValueOnce({ status: "absent" })
      .mockResolvedValueOnce({ status: "present", address });
    immutable.raw.storagePrograms.read.mockResolvedValue({
      success: true,
      storageAddress: address,
      owner: wallet,
      programName: name,
      data: value,
    });
    immutable.raw.broadcastAndWait = vi.fn(async () => ({
      broadcast: nodeBroadcastAnswer("tx-cross-surface-1"),
      status: { state: "included" },
    }));

    await expect(
      immutable.adapter.anchorWriteOnce(name, value, {
        timeoutMs: 1_000,
        pollMs: 1,
      }),
    ).resolves.toMatchObject({ address });

    const queued = mutable.adapter.anchorAndWait(
      "mutable",
      { value: 2 },
      { completion: "included", timeoutMs: 1_000, pollMs: 1 },
    );
    await expect(queued).resolves.toMatchObject({ state: "included" });
    expect(signedNonces).toEqual([1, 2]);
    accountNonce = 2;
  });

  it("checks a saved write and its portable receipt against successive block answers", async () => {
    const { adapter, raw, wallet } = await makeAdapter();
    const name = "late-signatures";
    const value = { value: 1 };
    const address = await adapter.anchorAddress(name);
    vi.mocked(adapter.resolveAnchorByName)
      .mockResolvedValueOnce({ status: "absent" })
      .mockResolvedValue({ status: "present", address });
    raw.storagePrograms.read.mockResolvedValue({
      success: true, storageAddress: address, owner: wallet, programName: name, data: value,
    });
    const initial = { round: 2, signatures: { a: "one", b: "two" }, flags: { final: true } };
    const grown = { ...initial, signatures: { ...initial.signatures, c: "three" } };
    const block = raw.getBlockByNumber.getMockImplementation()!;
    let change: Record<string, unknown> = { validation_data: initial };
    raw.getBlockByNumber.mockImplementation(async (height: number) => ({
      ...await block(height), ...structuredClone(change),
    }));
    const { demosEvidence: evidence } = await adapter.anchorWriteOnce(name, value, {
      timeoutMs: 1_000, pollMs: 1,
    });
    const receipt = demosWriteEvidenceToAnchorReceipt({
      logicalAddress: name, contentHash: contentHash(value), writer: wallet, evidence: evidence!,
    });
    const saved = JSON.stringify({ evidence, receipt });
    const full = () => adapter.verifyDemosWriteEvidence(evidence!);
    const portable = () => adapter.verifyDemosAnchorReceipt(receipt);
    expect(await full()).toBe(true);
    expect(await portable()).toBe(true);
    const restarted = await makeAdapter({ wallet });
    restarted.raw.getTxByHash = raw.getTxByHash;
    restarted.raw.getBlockByNumber = raw.getBlockByNumber;
    restarted.raw.storagePrograms.read = raw.storagePrograms.read;
    const twice = { ...grown, signatures: { ...grown.signatures, d: "four" } };
    for (const validation_data of [grown, twice]) {
      change = { validation_data };
      expect(await full()).toBe(true);
      expect(await portable()).toBe(true);
      const restored = JSON.parse(saved);
      expect(await restarted.adapter.verifyDemosWriteEvidence(restored.evidence)).toBe(true);
      expect(await restarted.adapter.verifyDemosAnchorReceipt(restored.receipt)).toBe(true);
      expect(JSON.stringify(restored)).toBe(saved);
    }
    const withProof = (finalityProof: string) => ({
      ...evidence!, finalityProof, finalityProofHash: sha256Hex(finalityProof),
    });
    for (const signatures of [{}, { a: "one", b: "absent" }]) {
      const other = withProof(canonicalize({ ...initial, signatures }));
      const stale = demosWriteEvidenceToAnchorReceipt({
        logicalAddress: name, contentHash: contentHash(value), writer: wallet, evidence: other,
      });
      expect(await adapter.verifyDemosWriteEvidence(other)).toBe(false);
      await expect(adapter.verifyDemosAnchorReceipt(stale)).rejects.toThrow("invalid proof hash (finality)");
    }
    await expect(adapter.verifyDemosWriteEvidence({
      ...evidence!, finalityProof: canonicalize(grown),
    })).rejects.toThrow("invalid proof hash (finality)");
    const extra = Object.fromEntries(Array.from({ length: 63 }, (_, i) => ["key" + i, "extra"]));
    for (const [label, answer] of Object.entries({
      removed: { validation_data: { ...grown, signatures: { a: "one", c: "three" } } },
      changed: { validation_data: { ...grown, signatures: { ...grown.signatures, b: "other" } } },
      renamed: { validation_data: { ...grown, signatures: { a: "one", other: "two", c: "three" } } },
      unknown: { validation_data: { ...grown, extra: true } },
      none: { validation_data: { ...initial, signatures: {} } },
      excess: { validation_data: { ...initial, signatures: { ...initial.signatures, ...extra } } },
      missing: { validation_data: { round: 2, flags: initial.flags } },
      round: { validation_data: { ...grown, round: 3 } },
      flags: { validation_data: { ...grown, flags: { final: false } } },
      empty: { validation_data: {} },
      absent: { validation_data: undefined },
      unreadable: { validation_data: null },
      hash: { validation_data: initial, hash: "different" },
      height: { validation_data: initial, number: 43 },
      changedBlock: { validation_data: grown, hash: "different" },
      changedHeight: { validation_data: grown, number: 43 },
    })) {
      change = answer;
      expect(await full(), label).toBe(false);
      expect(await portable().catch(() => false), label).toBe(false);
    }
    const foreign = { ...evidence!, chainIdentity: "other" };
    change = { validation_data: grown };
    expect(await adapter.verifyDemosWriteEvidence(foreign)).toBe(false);
    expect(await adapter.verifyDemosAnchorReceipt(demosWriteEvidenceToAnchorReceipt({
      logicalAddress: name, contentHash: contentHash(value), writer: wallet, evidence: foreign,
    }))).toBe(false);
    change = { validation_data: initial };
    expect(await adapter.verifyDemosWriteEvidence({ ...evidence!, chainIdentity: "other" })).toBe(false);
    for (const finalityProof of ["", "{"]) {
      await expect(adapter.verifyDemosWriteEvidence({ ...evidence!, finalityProof })).rejects.toThrow();
    }
    expect(await full()).toBe(true);
    expect(await portable()).toBe(true);
    expect(JSON.stringify({ evidence, receipt })).toBe(saved);
  });

  it("binds an immutable create to the nonce used to derive its address", async () => {
    const { adapter, raw, wallet } = await makeAdapter();
    const name = "immutable-nonce-bound";
    const value = { value: 1 };
    const address = await adapter.anchorAddress(name);
    vi.mocked(adapter.resolveAnchorByName)
      .mockResolvedValueOnce({ status: "absent" })
      .mockResolvedValue({ status: "present", address });
    raw.storagePrograms.read.mockResolvedValue({
      success: true,
      storageAddress: address,
      owner: wallet,
      programName: name,
      data: value,
    });

    const anchored = await adapter.anchorWriteOnce(name, value, {
      timeoutMs: 1_000,
      pollMs: 1,
    });
    expect(anchored).toMatchObject({
      address,
      txRef: expect.stringMatching(/^tx-/),
      demosEvidence: {
        transactionRef: expect.stringMatching(/^tx-/),
        nativeAddress: address,
        operation: "create",
        nonce: 1,
      },
    });
    await expect(
      adapter.verifyDemosWriteEvidence(anchored.demosEvidence!),
    ).resolves.toBe(true);
    const portableReceipt = demosWriteEvidenceToAnchorReceipt({
      logicalAddress: name,
      contentHash: contentHash(value),
      writer: `did:demos:agent:${wallet.replace(/^0x/, "")}`,
      evidence: anchored.demosEvidence!,
    });
    await expect(
      adapter.verifyDemosAnchorReceipt(portableReceipt),
    ).resolves.toBe(true);
    raw.storagePrograms.read.mockResolvedValue({
      success: true,
      storageAddress: address,
      owner: wallet,
      programName: name,
      data: value,
      createdByTx: anchored.txRef,
      lastModifiedByTx: anchored.txRef,
      interactionTxs: [anchored.txRef],
    });
    await expect(adapter.resolveDemosAnchorReceipt({
      logicalAddress: name,
      nativeAddress: anchored.address,
      contentHash: contentHash(value),
      writer: `did:demos:agent:${wallet.replace(/^0x/, "")}`,
    })).resolves.toMatchObject({
      logicalAddress: name,
      nativeAddress: anchored.address,
      transactionRef: { value: anchored.txRef },
      state: "finalized",
      observationDisposition: "established",
    });
    const historyTransaction = await raw.getTxByHash(anchored.txRef);
    raw.storagePrograms.read.mockResolvedValue({
      success: true,
      storageAddress: address,
      owner: wallet,
      programName: name,
      data: value,
    });
    raw.getTransactionHistory = vi.fn(async (
      _owner: string,
      _type: string,
      options: { start: number; limit: number },
    ) => options.start === 0 ? [historyTransaction] : []);
    await expect(adapter.resolveDemosAnchorReceipt({
      logicalAddress: name,
      nativeAddress: anchored.address,
      contentHash: contentHash(value),
      writer: `did:demos:agent:${wallet.replace(/^0x/, "")}`,
    })).resolves.toMatchObject({
      logicalAddress: name,
      nativeAddress: anchored.address,
      transactionRef: { value: anchored.txRef },
      state: "finalized",
    });
    expect(raw.getTransactionHistory).toHaveBeenCalledWith(
      wallet,
      "storageProgram",
      { start: 0, limit: 100 },
    );
    raw.getTxByHash.mockClear();
    raw.storagePrograms.read.mockResolvedValue({
      success: true,
      storageAddress: address,
      owner: wallet,
      programName: name,
      data: value,
      createdByTx: anchored.txRef,
      lastModifiedByTx: "tx-untrusted-latest",
      interactionTxs: [anchored.txRef, "tx-untrusted-latest"],
    });
    await expect(adapter.resolveDemosAnchorReceipt({
      logicalAddress: name,
      nativeAddress: anchored.address,
      contentHash: contentHash(value),
      writer: `did:demos:agent:${wallet.replace(/^0x/, "")}`,
    })).rejects.toThrow(/provenance could not be authenticated/);
    expect(raw.getTxByHash).toHaveBeenCalledTimes(1);
    expect(raw.getTxByHash).toHaveBeenCalledWith("tx-untrusted-latest");
    await expect(
      adapter.verifyDemosAnchorReceipt({
        ...portableReceipt,
        blockRef: {
          ...portableReceipt.blockRef,
          id: "tampered-block",
        },
      }),
    ).resolves.toBe(false);
    await expect(
      adapter.verifyDemosWriteEvidence({
        ...anchored.demosEvidence!,
        blockHash: "tampered-block",
      }),
    ).resolves.toBe(false);
    await expect(
      adapter.verifyDemosWriteEvidence({
        ...anchored.demosEvidence!,
        state: "included",
        finalityProfile: "simulated-fixture-inclusion-only",
      }),
    ).rejects.toBeInstanceOf(NonFinalDemosEvidenceError);

    expect(raw.storagePrograms.sign).toHaveBeenCalledWith(
      expect.anything(),
      { nonce: 1 },
    );
  });

  it("re-authenticates a metadata-bound normative content hash", async () => {
    const { adapter, wallet } = await makeAdapter();
    const name = "immutable-normative-hash";
    const value = { signedScope: { value: 1 }, signatures: ["sig"] };
    const envelopeHash = sha256Hex(canonicalize(value));
    const normativeHash = "56".repeat(32);
    const anchored = await adapter.anchorWriteOnce(name, value, {
      timeoutMs: 1_000,
      pollMs: 1,
      metadata: {
        logicalAddress: name,
        contentHash: normativeHash,
        envelopeHash,
      },
    });
    const receipt = demosWriteEvidenceToAnchorReceipt({
      logicalAddress: name,
      contentHash: normativeHash,
      writer: `did:demos:agent:${wallet.replace(/^0x/, "")}`,
      evidence: anchored.demosEvidence!,
    });

    await expect(adapter.verifyDemosAnchorReceipt(receipt)).resolves.toBe(true);
    await expect(adapter.verifyDemosAnchorReceipt({
      ...receipt,
      contentHash: "78".repeat(32),
    })).resolves.toBe(false);
  });

  it("retains a signed logical address behind its encoded native program name", async () => {
    const { adapter, wallet } = await makeAdapter();
    const logicalAddress = "dacs1:did%3Ademos%3Aagent%3Aseller:listing:v1";
    const storageName = logicalToStorageProgramName(logicalAddress);
    const value = { listingId: "listing", listingVersion: 1 };
    const anchored = await adapter.anchorWriteOnce(storageName, value, {
      timeoutMs: 1_000,
      pollMs: 1,
      metadata: { logicalAddress },
    });

    expect(anchored.demosEvidence?.logicalName).toBe(logicalAddress);
    expect(() => demosWriteEvidenceToAnchorReceipt({
      logicalAddress,
      contentHash: contentHash(value),
      writer: `did:demos:agent:${wallet.replace(/^0x/, "")}`,
      evidence: anchored.demosEvidence!,
    })).not.toThrow();
  });

  it("refuses an over-ceiling confirmed Storage Program fee before broadcast", async () => {
    const { adapter, raw } = await makeAdapter({ maximumFeeOs: 2n });
    raw.getNetworkInfo = vi.fn(async () => ({
      forks: {
        osDenomination: { activationHeight: 0, activated: true, currentHeight: 198175 },
        signatureDomain: { activationHeight: null, activated: false, currentHeight: 198175 },
      },
      chainId: 1,
    }));
    raw.tx.confirm.mockImplementation(async (signed: { hash: string }) => ({
      response: {
        data: {
          transaction: { hash: signed.hash },
          gas_operation: {
            fees: {
              network_fee: "1",
              rpc_fee: "1",
              additional_fee: "1",
            },
          },
        },
      },
    }));

    await expect(adapter.anchorWriteOnce(
      "immutable-over-fee-ceiling",
      { value: 1 },
      { timeoutMs: 1_000, pollMs: 1 },
    )).rejects.toThrow(/exceeds maximumFeeOs/);
    expect(raw.tx.broadcast).not.toHaveBeenCalled();
  });

  it("refuses a capped Storage Program write when confirmed fees are absent", async () => {
    const { adapter, raw } = await makeAdapter({ maximumFeeOs: 2n });
    raw.getNetworkInfo = vi.fn(async () => ({
      forks: {
        osDenomination: { activationHeight: 0, activated: true, currentHeight: 198175 },
        signatureDomain: { activationHeight: null, activated: false, currentHeight: 198175 },
      },
      chainId: 1,
    }));

    await expect(adapter.anchorWriteOnce(
      "immutable-missing-confirmed-fee",
      { value: 1 },
      { timeoutMs: 1_000, pollMs: 1 },
    )).rejects.toThrow(/requires authoritative confirmed transaction fees/);
    expect(raw.tx.broadcast).not.toHaveBeenCalled();
  });

  it("broadcasts a Storage Program write at the exact confirmed fee ceiling", async () => {
    const { adapter, raw } = await makeAdapter({ maximumFeeOs: 3n });
    raw.getNetworkInfo = vi.fn(async () => ({
      forks: {
        osDenomination: { activationHeight: 0, activated: true, currentHeight: 198175 },
        signatureDomain: { activationHeight: null, activated: false, currentHeight: 198175 },
      },
      chainId: 1,
    }));
    raw.tx.confirm.mockImplementation(async (signed: { hash: string }) => ({
      response: {
        data: {
          transaction: { hash: signed.hash },
          gas_operation: {
            fees: {
              network_fee: "1",
              rpc_fee: "1",
              additional_fee: "1",
            },
          },
        },
      },
    }));

    await expect(adapter.anchorWriteOnce(
      "immutable-at-fee-ceiling",
      { value: 1 },
      { timeoutMs: 1_000, pollMs: 1 },
    )).resolves.toMatchObject({ txRef: expect.stringMatching(/^tx-/) });
    expect(raw.tx.broadcast).toHaveBeenCalledTimes(1);
  });

  it("refuses signing when osDenomination is not active", async () => {
    const { adapter, raw } = await makeAdapter({
      maximumFeeOs: 3_000_000_000n, signedFee: { network_fee: 1, rpc_fee: 0, additional_fee: 0 },
    });
    raw.getNetworkInfo = vi.fn(async () => ({
      forks: { osDenomination: { activated: false } },
    }));

    await expect(adapter.anchorWriteOnce(
      "immutable-when-os-denomination-inactive",
      { value: 1 },
      { timeoutMs: 1_000, pollMs: 1 },
    )).rejects.toMatchObject({ code: "os_denomination_required" });
    expect(raw.storagePrograms.sign).not.toHaveBeenCalled();
    expect(raw.tx.confirm).not.toHaveBeenCalled();
    expect(raw.tx.broadcast).not.toHaveBeenCalled();
  });

  it("retains failed-attempt fees and blocks aggregate-budget overspend before rebroadcast", async () => {
    const { adapter, raw, wallet } = await makeAdapter({ maximumFeeOs: 3n });
    raw.getNetworkInfo = vi.fn(async () => ({
      forks: {
        osDenomination: { activationHeight: 0, activated: true, currentHeight: 198175 },
        signatureDomain: { activationHeight: null, activated: false, currentHeight: 198175 },
      },
      chainId: 1,
    }));
    raw.tx.confirm.mockImplementation(async (signed: { hash: string }) => ({
      response: {
        data: {
          transaction: { hash: signed.hash },
          gas_operation: {
            fees: { network_fee: "1", rpc_fee: "1", additional_fee: "1" },
          },
        },
      },
    }));
    const confirmedRow = raw.getTxByHash.getMockImplementation()!;
    raw.nodeCall.mockResolvedValue({ state: "failed" });
    raw.getTxByHash.mockImplementation(async (txRef: string) => ({
      ...(await confirmedRow(txRef)),
      status: "failed",
    }));
    const feeBudget = {
      budgetId: "fixed-price:test-job:buyer",
      maximumPerWriteFeeOs: 3n,
      maximumTotalFeeOs: 3n,
    };

    await expect(adapter.anchorWriteOnce(
      "budgeted-failed-immutable",
      { value: 1 },
      { timeoutMs: 20, pollMs: 1, feeBudget },
    )).rejects.toThrow(/terminal state failed/);
    await expect(adapter.anchorWriteOnce(
      "budgeted-failed-immutable",
      { value: 1 },
      { timeoutMs: 1_000, pollMs: 1, feeBudget },
    )).rejects.toMatchObject({ code: "demos-write-unresolved" });
    // Why: the first writer keeps its lease while its write is unresolved, so a second lease needs the end of that process.
    const owner = adapter["activeWriteLease"]!;
    await owner.assertCurrent();
    await owner.release();
    const { adapter: next } = await makeAdapter({ wallet, maximumFeeOs: 3n });
    const lease = await writeJournal.acquire({ chainIdentity: "test-chain", wallet: wallet.toLowerCase() });
    try {
      expect(lease.snapshot.records).toMatchObject([{
        stage: "broadcast-intent",
        feeBudget: {
          budgetId: feeBudget.budgetId, maximumPerWriteFeeOs: "3", maximumTotalFeeOs: "3", reservedFeeOs: "3",
        },
      }]);
      next["activeWriteLease"] = lease;
      expect(() => next["reserveAggregateFeeBudget"](feeBudget, 1n))
        .toThrow(/aggregate confirmed fee exceeds purchase budget/);
    } finally {
      next["activeWriteLease"] = undefined;
      await lease.release();
    }
    expect(raw.storagePrograms.sign).toHaveBeenCalledTimes(1);
    expect(raw.tx.broadcast).toHaveBeenCalledTimes(1);
  });

  it("rejects malformed aggregate fee budgets before confirmation or broadcast", async () => {
    const { adapter, raw } = await makeAdapter({ maximumFeeOs: 3n });
    await expect(adapter.anchorWriteOnce(
      "invalid-aggregate-budget",
      { value: 1 },
      { feeBudget: {
        budgetId: "bad budget",
        maximumPerWriteFeeOs: 1n,
        maximumTotalFeeOs: -1n,
      } },
    )).rejects.toThrow(/aggregate fee budget is invalid/);
    expect(raw.tx.confirm).not.toHaveBeenCalled();
    expect(raw.tx.broadcast).not.toHaveBeenCalled();
  });

  it("enforces the retained per-write budget when the adapter ceiling is higher", async () => {
    const { adapter, raw } = await makeAdapter({ maximumFeeOs: 10n });
    raw.getNetworkInfo = vi.fn(async () => ({
      forks: {
        osDenomination: { activationHeight: 0, activated: true, currentHeight: 198175 },
        signatureDomain: { activationHeight: null, activated: false, currentHeight: 198175 },
      },
      chainId: 1,
    }));
    raw.tx.confirm.mockImplementation(async (signed: { hash: string }) => ({
      response: {
        data: {
          transaction: { hash: signed.hash },
          gas_operation: {
            fees: { network_fee: "2", rpc_fee: "2", additional_fee: "2" },
          },
        },
      },
    }));
    await expect(adapter.anchorWriteOnce(
      "per-write-budgeted-immutable",
      { value: 1 },
      { feeBudget: {
        budgetId: "fixed-price:test-job:buyer",
        maximumPerWriteFeeOs: 5n,
        maximumTotalFeeOs: 20n,
      } },
    )).rejects.toThrow(/confirmed fee exceeds per-write purchase budget/);
    expect(raw.tx.broadcast).not.toHaveBeenCalled();
  });

  it("uses the confirmed transaction fee only when gas-operation fees are absent", async () => {
    const { adapter, raw } = await makeAdapter({ maximumFeeOs: 3n });
    raw.getNetworkInfo = vi.fn(async () => ({
      forks: {
        osDenomination: { activationHeight: 0, activated: true, currentHeight: 198175 },
        signatureDomain: { activationHeight: null, activated: false, currentHeight: 198175 },
      },
      chainId: 1,
    }));
    raw.tx.confirm.mockImplementation(async (signed: { hash: string }) => ({
      response: {
        data: {
          transaction: {
            hash: signed.hash,
            content: {
              transaction_fee: {
                network_fee: "1",
                rpc_fee: "1",
                additional_fee: "1",
              },
            },
          },
        },
      },
    }));

    await expect(adapter.anchorWriteOnce(
      "immutable-at-fallback-fee-ceiling",
      { value: 1 },
      { timeoutMs: 1_000, pollMs: 1 },
    )).resolves.toMatchObject({ txRef: expect.stringMatching(/^tx-/) });
    expect(raw.tx.broadcast).toHaveBeenCalledTimes(1);
  });

  it("does not fall back from a malformed gas-operation fee to transaction content", async () => {
    const { adapter, raw } = await makeAdapter({ maximumFeeOs: 3n });
    raw.getNetworkInfo = vi.fn(async () => ({
      forks: {
        osDenomination: { activationHeight: 0, activated: true, currentHeight: 198175 },
        signatureDomain: { activationHeight: null, activated: false, currentHeight: 198175 },
      },
      chainId: 1,
    }));
    raw.tx.confirm.mockImplementation(async (signed: { hash: string }) => ({
      response: {
        data: {
          transaction: {
            hash: signed.hash,
            content: {
              transaction_fee: {
                network_fee: "1",
                rpc_fee: "1",
                additional_fee: "1",
              },
            },
          },
          gas_operation: { fees: { network_fee: "1" } },
        },
      },
    }));

    await expect(adapter.anchorWriteOnce(
      "immutable-malformed-authoritative-fee",
      { value: 1 },
      { timeoutMs: 1_000, pollMs: 1 },
    )).rejects.toThrow(/requires authoritative confirmed transaction fees/);
    expect(raw.tx.broadcast).not.toHaveBeenCalled();
  });

  it("refuses an immutable create signed with a different nonce", async () => {
    const { adapter, raw } = await makeAdapter();
    raw.storagePrograms.sign.mockResolvedValue({
      hash: "tx-wrong-immutable-nonce",
      content: { nonce: 2 },
    });

    await expect(
      adapter.anchorWriteOnce(
        "immutable-wrong-nonce",
        { value: 1 },
        { timeoutMs: 1_000, pollMs: 1 },
      ),
    ).rejects.toThrow(/signed with nonce 2; expected 1/);
    expect(raw.tx.broadcast).not.toHaveBeenCalled();
  });

  it("completes an immutable write by hash while its broadcast response hangs", async () => {
    const { adapter, raw, wallet } = await makeAdapter();
    const name = "hung-immutable";
    const value = { value: 1 };
    const address = await adapter.anchorAddress(name);
    vi.mocked(adapter.resolveAnchorByName)
      .mockResolvedValueOnce({ status: "absent" })
      .mockResolvedValueOnce({ status: "present", address });
    raw.storagePrograms.read.mockResolvedValue({
      success: true,
      storageAddress: address,
      owner: wallet,
      programName: name,
      data: value,
    });
    raw.tx.broadcast.mockImplementation(() => deferred<never>().promise);

    await expect(
      adapter.anchorWriteOnce(name, value, {
        timeoutMs: 1_000,
        pollMs: 1,
      }),
    ).resolves.toMatchObject({
      address,
      txRef: expect.stringMatching(/^tx-/),
      demosEvidence: { nativeAddress: address },
    });
    expect(raw.nodeCall).toHaveBeenCalledWith(
      "getTransactionStatus",
      expect.objectContaining({ hash: expect.stringMatching(/^tx-/) }),
    );
  });

  it("preserves immutable terminal-failure evidence after winner reconciliation", async () => {
    const { adapter, raw } = await makeAdapter();
    const confirmedRow = raw.getTxByHash.getMockImplementation()!;
    raw.nodeCall.mockResolvedValue({ state: "failed" });
    raw.getTxByHash.mockImplementation(async (txRef: string) => ({
      ...(await confirmedRow(txRef)),
      status: "failed",
    }));

    const error = asAnchorError(
      await adapter
        .anchorWriteOnce(
          "failed-immutable",
          { value: 1 },
          { timeoutMs: 20, pollMs: 1 },
        )
        .catch((caught: unknown) => caught),
    );

    expect(error).toMatchObject({
      code: "inclusion-failed",
      receipt: {
        name: "failed-immutable",
        state: "failed",
        lastObservedState: "failed",
        txRef: expect.stringMatching(/^tx-/),
      },
    });
    expect(error.message).toMatch(/terminal state failed/);
    const preservedCause = (error as Error & { cause?: unknown }).cause;
    expect(preservedCause).toMatchObject({
      code: "inclusion-failed",
      receipt: {
        state: "failed",
        lastObservedState: "failed",
        txRef: error.receipt.txRef,
      },
    });
    expect((preservedCause as Error & { cause?: unknown }).cause).toMatchObject(
      { message: "terminal state=failed" },
    );
    expect(raw.tx.broadcast).toHaveBeenCalledTimes(1);
  });

  it("does not promote included status to success when execution failed", async () => {
    const { adapter, raw } = await makeAdapter();
    const confirmedRow = raw.getTxByHash.getMockImplementation()!;
    raw.getTxByHash.mockImplementation(async (txRef: string) => ({
      ...(await confirmedRow(txRef)),
      status: "failed",
      blockNumber: 42,
    }));

    const error = asAnchorError(
      await adapter
        .anchorWriteOnce(
          "failed-after-inclusion",
          { value: 1 },
          { timeoutMs: 20, pollMs: 1 },
        )
        .catch((caught: unknown) => caught),
    );

    expect(error).toMatchObject({
      code: "inclusion-failed",
      receipt: {
        name: "failed-after-inclusion",
        state: "failed",
        lastObservedState: "failed",
        txRef: expect.stringMatching(/^tx-/),
        blockNumber: 42,
      },
    });
    expect(raw.getTxByHash).toHaveBeenCalledWith(error.receipt.txRef);
    expect(error.message).toMatch(/terminal state failed/);
  });

  // demosdk's getTxByHash returns the node's row itself (or null), never a
  // `{result: 200, response: row}` wrapper, so a wrapped row is unrecognised.
  it("fails closed on a result 200 transaction answer instead of reading the row inside it", async () => {
    const { adapter, raw } = await makeAdapter();
    raw.nodeCall.mockResolvedValue({ state: "pending" });
    raw.getTxByHash.mockResolvedValue({
      result: 200,
      response: { status: "failed", blockNumber: 42 },
    });

    const error = asAnchorError(
      await adapter
        .anchorWriteOnce(
          "wrapped-200-failed",
          { value: 1 },
          { timeoutMs: 20, pollMs: 1 },
        )
        .catch((caught: unknown) => caught),
    );

    expect(error.code).toBe("demos-write-unresolved");
    expect(error.message).toContain("transaction row");
    expect(error.receipt.state).not.toBe("failed");
    expect(error.receipt.state).not.toBe("included");
    expect(error.receipt.blockNumber).toBeUndefined();
  });

  it.each([
    ["failed", 400, 42],
    ["confirmed", 404, 43],
  ])(
    "does not read a %s row inside a result %i answer as the transaction",
    async (status, result, blockNumber) => {
      const { adapter, raw } = await makeAdapter();
      raw.nodeCall.mockResolvedValue({ state: "pending" });
      raw.getTxByHash.mockResolvedValue({
        result,
        response: { status, blockNumber },
      });

      const error = asAnchorError(
        await adapter
          .anchorWriteOnce(
            "wrapped-non-200-row",
            { value: 1 },
            { timeoutMs: 20, pollMs: 1 },
          )
          .catch((caught: unknown) => caught),
      );

      expect(error.code).toBe("timeout");
      expect(error.receipt.state).not.toBe("failed");
      expect(error.receipt.state).not.toBe("included");
      expect(error.receipt.blockNumber).toBeUndefined();
    },
  );

  it.each([
    [{ result: 400, response: "error" }],
    [{ result: 404, response: null }],
  ])(
    "treats the node error answer %j as no transaction yet",
    async (answer) => {
      const { adapter, raw } = await makeAdapter();
      raw.nodeCall.mockResolvedValue({ state: "pending" });
      raw.getTxByHash.mockResolvedValue(answer);

      const error = asAnchorError(
        await adapter
          .anchorWriteOnce(
            "node-error-answer",
            { value: 1 },
            { timeoutMs: 20, pollMs: 1 },
          )
          .catch((caught: unknown) => caught),
      );

      expect(error.code).toBe("timeout");
      expect(error.receipt.state).not.toBe("failed");
      expect(error.receipt.state).not.toBe("included");
    },
  );

  it("preserves immutable inclusion-timeout evidence at the shared completion deadline", async () => {
    const { adapter, raw } = await makeAdapter();
    raw.getTxByHash.mockResolvedValue(NO_ROW_YET);
    raw.nodeCall
      .mockResolvedValueOnce({ state: "pending" })
      .mockImplementation(() => deferred<never>().promise);

    const error = asAnchorError(
      await adapter
        .anchorWriteOnce(
          "pending-immutable",
          { value: 1 },
          { timeoutMs: 20, pollMs: 1 },
        )
        .catch((caught: unknown) => caught),
    );

    expect(error).toMatchObject({
      code: "timeout",
      receipt: {
        name: "pending-immutable",
        state: "accepted",
        lastObservedState: "pending",
        txRef: expect.stringMatching(/^tx-/),
      },
    });
    expect(error.message).toMatch(/timed out during inclusion/);
    expect(error.message).not.toMatch(/immutable completion/);
    const inclusionCause = (error as Error & { cause?: unknown }).cause;
    if (inclusionCause !== undefined) {
      expect(inclusionCause).toMatchObject({
        code: "timeout",
        receipt: {
          state: "accepted",
          lastObservedState: "pending",
          txRef: error.receipt.txRef,
        },
      });
    }
    expect(raw.tx.broadcast).toHaveBeenCalledTimes(1);
  });

  it("preserves immutable visibility-timeout evidence at the shared completion deadline", async () => {
    const { adapter, raw } = await makeAdapter();
    raw.storagePrograms.read.mockImplementation(
      () => deferred<never>().promise,
    );

    const error = asAnchorError(
      await adapter
        .anchorWriteOnce(
          "invisible-immutable",
          { value: 1 },
          // Leave enough wall-clock budget for the synchronous mocked finality
          // stages even when Vitest is running the full suite under load. The
          // deliberately unresolved native read remains the timeout subject.
          { timeoutMs: 100, pollMs: 1 },
        )
        .catch((caught: unknown) => caught),
    );

    expect(error).toMatchObject({
      code: "timeout",
      receipt: {
        name: "invisible-immutable",
        state: "included",
        completion: "included",
        lastObservedState: "included",
        blockNumber: 42,
        txRef: expect.stringMatching(/^tx-/),
      },
    });
    expect(error.message).toMatch(
      /authenticated native readback did not complete/,
    );
    expect(error.message).not.toMatch(/immutable completion/);
    expect((error as Error & { cause?: unknown }).cause).toBeUndefined();
    expect(raw.storagePrograms.read).toHaveBeenCalledTimes(2);
    expect(raw.tx.broadcast).toHaveBeenCalledTimes(1);
  });

  it("never recreates a canonically confirmed immutable slot while its name index lags", async () => {
    const { adapter, raw, wallet } = await makeAdapter();
    const first = await adapter.anchorWriteOnce(
      "confirmed-before-name-index",
      { value: 1 },
      { timeoutMs: 1_000, pollMs: 1 },
    );
    expect(first).toMatchObject({
      address: expect.any(String),
      txRef: expect.any(String),
      demosEvidence: {
        nativeRead: { valueHash: expect.any(String) },
      },
    });
    vi.mocked(adapter.resolveAnchorByName).mockRestore();
    await expect(
      adapter.resolveAnchorByName("confirmed-before-name-index", wallet),
    ).resolves.toEqual({ status: "present", address: first.address });

    await expect(
      adapter.anchorWriteOnce(
        "confirmed-before-name-index",
        { value: 1 },
        { timeoutMs: 20, pollMs: 1 },
      ),
    ).resolves.toMatchObject({
      address: first.address,
      txRef: first.txRef,
    });
    await expect(
      adapter.anchorWriteOnce(
        "confirmed-before-name-index",
        { value: 2 },
        { timeoutMs: 20, pollMs: 1 },
      ),
    ).rejects.toThrow(/different exact content or metadata/);
    expect(raw.storagePrograms.sign).toHaveBeenCalledTimes(1);
    expect(raw.tx.broadcast).toHaveBeenCalledTimes(1);

    await expect(
      adapter.anchorWriteOnce(
        "confirmed-before-name-index",
        { value: 1 },
        { timeoutMs: 1_000, pollMs: 1 },
      ),
    ).resolves.toMatchObject({
      address: first.address,
      txRef: first.txRef,
      demosEvidence: {
        transactionRef: first.txRef,
        nativeAddress: first.address,
      },
    });
    expect(raw.storagePrograms.sign).toHaveBeenCalledTimes(1);
    expect(raw.tx.broadcast).toHaveBeenCalledTimes(1);
  });

  it("bounds hung anchorWriteOnce preparation without poisoning the shared queue", async () => {
    fixtureId += 1;
    const rpc = `https://hung-immutable-sign-${fixtureId}.test`;
    const wallet = nextWallet();
    const immutable = await makeAdapter({ rpc, wallet });
    const mutable = await makeAdapter({ rpc, wallet });
    immutable.raw.storagePrograms.sign.mockImplementation(
      () => deferred<never>().promise,
    );

    const first = immutable.adapter.anchorWriteOnce(
      "hung-immutable-sign",
      { value: 1 },
      { timeoutMs: 20, pollMs: 1 },
    );
    const queued = mutable.adapter.anchorAndWait(
      "after-hung-immutable-sign",
      { value: 2 },
      { completion: "included", timeoutMs: 1_000, pollMs: 1 },
    );

    await expect(first).rejects.toMatchObject({
      code: "timeout",
      receipt: { state: "not-broadcast" },
    });
    await expect(queued).resolves.toMatchObject({ state: "included" });
    expect(mutable.raw.storagePrograms.sign).toHaveBeenCalledTimes(1);
  });

  it("includes queueing in the total timeout and never signs a timed-out write", async () => {
    fixtureId += 1;
    const rpc = `https://queue-timeout-${fixtureId}.test`;
    const wallet = nextWallet();
    const first = await makeAdapter({ rpc, wallet });
    const second = await makeAdapter({ rpc, wallet });
    let recover = false;
    first.raw.nodeCall.mockImplementation(async () =>
      recover ? { state: "included", blockNumber: 1 } : { state: "pending" },
    );
    first.raw.getTxByHash.mockImplementation(async () =>
      recover
        ? { status: "confirmed", blockNumber: 1 }
        : NO_ROW_YET,
    );
    await first.adapter.anchorAndWait(
      "one",
      { value: 1 },
      { completion: "accepted", timeoutMs: 1_000, pollMs: 1 },
    );

    const error = await second.adapter
      .anchorAndWait(
        "two",
        { value: 2 },
        { completion: "included", timeoutMs: 20, pollMs: 1 },
      )
      .catch((caught: unknown) => caught);
    expect(asAnchorError(error)).toMatchObject({
      code: "timeout",
      receipt: { state: "not-broadcast" },
    });
    expect(second.raw.storagePrograms.sign).not.toHaveBeenCalled();

    recover = true;
    await vi.waitFor(() =>
      expect(first.raw.nodeCall).toHaveBeenCalledWith(
        "getTransactionStatus",
        expect.anything(),
      ),
    );
  });

  it("waits for the failed write’s proof before a retry can proceed", async () => {
    const { adapter, raw } = await makeAdapter();
    const confirmedRow = raw.getTxByHash.getMockImplementation()!;
    raw.nodeCall
      .mockResolvedValueOnce({ state: "failed" })
      .mockResolvedValue({ state: "included", blockNumber: 7 });
    raw.getTxByHash.mockImplementation(async (txRef: string) => ({
      ...(await confirmedRow(txRef)),
      status: txRef.endsWith("-1") ? "failed" : "confirmed",
      blockNumber: txRef.endsWith("-1") ? 6 : 7,
    }));

    const failed = await adapter
      .anchorAndWait(
        "retry",
        { attempt: 1 },
        { completion: "included", timeoutMs: 1_000, pollMs: 1 },
      )
      .catch((caught: unknown) => caught);
    expect(asAnchorError(failed)).toMatchObject({
      code: "inclusion-failed",
      receipt: { state: "failed", name: "retry" },
    });

    await expect(
      adapter.anchorAndWait(
        "retry",
        { attempt: 2 },
        { completion: "included", timeoutMs: 1_000, pollMs: 1 },
      ),
    ).rejects.toMatchObject({ code: "demos-write-unresolved" });
    expect(raw.storagePrograms.sign).toHaveBeenCalledTimes(1);
    expect(raw.tx.broadcast).toHaveBeenCalledTimes(1);
  });

  it("signs and sends once at the same nonce after a saved never-executed proof", async () => {
    const { adapter, raw, wallet } = await makeAdapter();
    const lease = await writeJournal.acquire({ chainIdentity: "test-chain", wallet: wallet.toLowerCase() });
    const nonce = 7;
    const { record } = pendingAnchorWrite(lease.generation, wallet, "ab".repeat(32), nonce, "prior", "stor-prior", {});
    const signed = JSON.parse(record.signedTransaction!);
    signed.content.reference_block = 100;
    record.signedTransaction = canonicalize(signed);
    record.signedTransactionHash = demosSignedTransactionProofHash(signed);
    await lease.put(record);
    let head = 111;
    const blockHash = (n: number) => n.toString(16).padStart(64, "0");
    const ok = (response: unknown) => ({ result: 200, response, extra: null, require_reply: false });
    const read = async (init: RequestInit) => {
      const { message, data } = JSON.parse(String(init.body)).params[0];
      if (message === "getLastBlockNumber") return ok(head);
      if (message === "getNetworkInfo") return ok(rc35NetworkInfo({ currentHeight: head }));
      if (message === "getAddressNonce") return ok(nonce - 1);
      if (message === "getTransactionHistory") return { ...ok(null), result: 503 };
      if (message === "getTransactionStatus") return {
        result: 404, response: { state: "unknown", checkedThroughBlock: head }, extra: { reason: "not_found" }, require_reply: false,
      };
      if (message === "getTxByHash") return {
        result: 404, response: null, extra: { reason: "not_found", checkedThroughBlock: head }, require_reply: false,
      };
      if (message !== "getBlockByNumber") throw new Error(message);
      const number = data.blockNumber;
      return ok({ number, status: "confirmed", hash: blockHash(number), content: {
        previousHash: blockHash(number - 1), ordered_transactions: [],
      } });
    };
    const prove = () => proveWriteFailure(lease, lease.snapshot.records[0]!, read, async () => "test-chain",
      { endpoint: "https://node.invalid", connectionId: "scripted", chainIdentity: "test-chain" }, () => expect(lease.key.chainIdentity).toBe("test-chain"));
    await expect(prove()).rejects.toThrow(/after closing block 111/);
    head = 127;
    await prove();
    expect(lease.snapshot.records[0]).toMatchObject({
      stage: "canonical-failed", nonce, failureProof: { kind: "never-executed" },
    });
    await lease.release();

    raw.getAddressNonce.mockResolvedValue(nonce - 1);
    await adapter.anchorAndWait("next", { attempt: 2 }, { completion: "included", timeoutMs: 1_000, pollMs: 1 });
    expect(raw.storagePrograms.sign).toHaveBeenCalledTimes(1);
    expect(raw.storagePrograms.sign).toHaveBeenCalledWith(expect.anything(), { nonce });
    expect(raw.tx.broadcast).toHaveBeenCalledTimes(1);
  });

  it("holds the next write after a reported failure without a saved proof", async () => {
    const { adapter, raw, recordSignedPayload } = await makeAdapter();
    const confirmedRow = raw.getTxByHash.getMockImplementation()!;
    const signedNonces: number[] = [];
    let signedCount = 0;
    raw.getAddressNonce.mockResolvedValue(0);
    raw.storagePrograms.sign.mockImplementation(
      async (payload: Record<string, unknown>, options?: { nonce?: number }) => {
        signedCount += 1;
        const nonce = options?.nonce as number;
        signedNonces.push(nonce);
        const hash = `failed-nonce-floor-${signedCount}`;
        recordSignedPayload(hash, payload, nonce);
        return signedStorageTransaction(
          (adapter.raw as any).getAddress(),
          hash,
          payload,
          nonce,
        );
      },
    );
    raw.nodeCall.mockImplementation(
      async (_method: string, params: { hash: string }) =>
        params.hash.endsWith("-1")
          ? { state: "failed", blockNumber: 6 }
          : { state: "included", blockNumber: 7 },
    );
    raw.getTxByHash.mockImplementation(async (txRef: string) => ({
      ...(await confirmedRow(txRef)),
      status: txRef.endsWith("-1") ? "failed" : "confirmed",
      blockNumber: txRef.endsWith("-1") ? 6 : 7,
    }));

    await expect(
      adapter.anchorAndWait(
        "failed-nonce-floor",
        { attempt: 1 },
        { completion: "included", timeoutMs: 1_000, pollMs: 1 },
      ),
    ).rejects.toMatchObject({
      code: "inclusion-failed",
      receipt: { state: "failed" },
    });
    await expect(
      adapter.anchorAndWait(
        "failed-nonce-floor",
        { attempt: 2 },
        { completion: "included", timeoutMs: 1_000, pollMs: 1 },
      ),
    ).rejects.toMatchObject({ code: "demos-write-unresolved" });

    expect(signedNonces).toEqual([1]);
    expect(raw.tx.broadcast).toHaveBeenCalledTimes(1);
  });

  it("preserves accepted state and tx hash on total-operation timeout", async () => {
    const { adapter, raw } = await makeAdapter();
    let recover = false;
    raw.nodeCall.mockImplementation(async () =>
      recover ? { state: "included", blockNumber: 9 } : { state: "pending" },
    );
    raw.getTxByHash.mockImplementation(async () =>
      recover
        ? { status: "confirmed", blockNumber: 9 }
        : NO_ROW_YET,
    );

    const timedOut = await adapter
      .anchorAndWait(
        "timeout",
        { value: 1 },
        { completion: "included", timeoutMs: 20, pollMs: 1 },
      )
      .catch((caught: unknown) => caught);
    const error = asAnchorError(timedOut);
    expect(error).toMatchObject({
      code: "timeout",
      receipt: { state: "accepted" },
    });
    expect(error.receipt.txRef).toMatch(/^tx-/);
    expect(error.receipt.attempts.inclusionPolls).toBeGreaterThan(0);

    recover = true;
    await vi.waitFor(() => {
      expect(raw.nodeCall.mock.calls.length).toBeGreaterThan(
        error.receipt.attempts.inclusionPolls,
      );
    });
    expect(raw.tx.broadcast).toHaveBeenCalledTimes(1);
  });

  it("returns included when the hash lands while the broadcast response hangs", async () => {
    const { adapter, raw } = await makeAdapter();
    const broadcast = deferred<unknown>();
    raw.tx.broadcast.mockImplementation(() => broadcast.promise);

    const operation = adapter.anchorAndWait(
      "broadcast-cancel",
      { value: 1 },
      {
        completion: "included",
        timeoutMs: 1_000,
        pollMs: 1,
      },
    );
    await vi.waitFor(() => expect(raw.tx.broadcast).toHaveBeenCalled());

    await expect(operation).resolves.toMatchObject({
      state: "included",
      completion: "included",
    });
    broadcast.resolve({ result: 200, response: { hash: "late-response" } });
    expect(raw.nodeCall).toHaveBeenCalled();
    expect(raw.tx.broadcast).toHaveBeenCalledTimes(1);
  });

  it("uses hash inclusion despite a never-settling broadcast response", async () => {
    fixtureId += 1;
    const rpc = `https://hung-broadcast-${fixtureId}.test`;
    const wallet = nextWallet();
    const first = await makeAdapter({ rpc, wallet });
    const second = await makeAdapter({ rpc, wallet });
    first.raw.tx.broadcast.mockImplementation(() => deferred<unknown>().promise);

    await expect(
      first.adapter.anchorAndWait(
        "hung",
        { value: 1 },
        { completion: "included", timeoutMs: 20, pollMs: 1 },
      ),
    ).resolves.toMatchObject({
      state: "included",
      completion: "included",
    });

    await expect(
      second.adapter.anchorAndWait(
        "after-hung",
        { value: 2 },
        { completion: "included", timeoutMs: 1_000, pollMs: 1 },
      ),
    ).resolves.toMatchObject({ state: "included" });
    expect(second.raw.storagePrograms.sign).toHaveBeenCalledTimes(1);
  });

  it.each([500, 503])(
    "accepts authoritative inclusion despite an ambiguous result-%i response",
    async (result) => {
      const { adapter, raw } = await makeAdapter();
      raw.tx.broadcast.mockImplementation(async (validity: any) => ({
        result,
        response: { hash: validity.response.data.transaction.hash },
      }));

      await expect(
        adapter.anchorAndWait(
          `ambiguous-${result}`,
          { value: 1 },
          { completion: "included", timeoutMs: 1_000, pollMs: 1 },
        ),
      ).resolves.toMatchObject({
        state: "included",
        completion: "included",
      });
      expect(raw.nodeCall).toHaveBeenCalled();
    },
  );

  it("fails promptly when broadcast is definitively rejected and the hash is absent", async () => {
    const { adapter, raw } = await makeAdapter();
    raw.tx.broadcast.mockResolvedValue({ result: 400, response: "invalid tx" });
    raw.nodeCall.mockResolvedValue({ state: "unknown" });
    raw.getTxByHash.mockResolvedValue(NO_ROW_YET);

    const error = asAnchorError(
      await adapter
        .anchorAndWait(
          "definitive-rejection",
          { value: 1 },
          { completion: "included", timeoutMs: 1_000, pollMs: 1 },
        )
        .catch((caught: unknown) => caught),
    );
    expect(error).toMatchObject({
      code: "broadcast-failed",
      receipt: { state: "failed" },
    });
    expect(error.receipt.attempts.inclusionPolls).toBeGreaterThan(0);
  });

  it("keeps polling an unknown write until the node has accepted its broadcast", async () => {
    const { adapter, raw } = await makeAdapter();
    const broadcast = deferred<unknown>();
    let sentHash = "";
    const { L, getAddressNonce, getLastBlockNumber } = lateWrite.rounds.B1;
    raw.tx.broadcast.mockImplementation((validity: any) => {
      sentHash = validity.response.data.transaction.hash;
      return broadcast.promise;
    });
    raw.nodeCall.mockImplementation(async (message: string) =>
      message === "getAddressNonce" ? getAddressNonce
        : message === "getLastBlockNumber" ? getLastBlockNumber
          : L.getTransactionStatus);
    raw.getTxByHash.mockResolvedValue(L.getTxByHash);
    let settled = false;
    const operation = adapter.anchorAndWait(
      "unknown-until-accepted",
      { value: 1 },
      { completion: "included", timeoutMs: 1_000, pollMs: 1 },
    ).catch((caught: unknown) => caught).finally(() => {
      settled = true;
    });

    await vi.waitFor(() =>
      expect(raw.getTxByHash.mock.calls.length).toBeGreaterThan(3));
    expect(settled).toBe(false);
    broadcast.resolve(nodeBroadcastAnswer(sentHash));

    const error = asAnchorError(await operation);
    expect(error.code).toBe("demos-write-unresolved");
    expect(error.receipt).toMatchObject({ state: "accepted", lastObservedState: "unknown" });
    expect(raw.tx.broadcast).toHaveBeenCalledTimes(1);
  });

  it("keeps an unknown write open when the node's broadcast answer does not name it", async () => {
    const { adapter, raw } = await makeAdapter();
    const rowOf = raw.getTxByHash.getMockImplementation()!;
    const { L, getAddressNonce, getLastBlockNumber } = lateWrite.rounds.B1;
    let included = false;
    // The recorded answer has `result` 200 and no `extra`, so it proves no acceptance.
    raw.tx.broadcast.mockResolvedValue(pendingWrite.broadcast);
    raw.nodeCall.mockImplementation(async (message: string) =>
      message === "getAddressNonce" ? getAddressNonce
        : message === "getLastBlockNumber" ? getLastBlockNumber
          : included ? { state: "included", blockNumber: 42 } : L.getTransactionStatus);
    raw.getTxByHash.mockImplementation(async (hash: string) =>
      included ? rowOf(hash) : L.getTxByHash);
    const failureOf = async (name: string, value: number) => asAnchorError(
      await adapter
        .anchorAndWait(name, { value }, { completion: "included", timeoutMs: 60, pollMs: 2 })
        .catch((caught: unknown) => caught),
    );

    try {
      const error = await failureOf("unknown-unnamed", 1);
      expect(error.code).toBe("timeout");
      expect(error.receipt).toMatchObject({
        state: "broadcast-unknown",
        lastObservedState: "unknown",
        txRef: expect.any(String),
      });
      expect(error.receipt.timings.acceptedAt).toBeUndefined();

      // The write may still land, so the wallet signs and sends nothing else.
      expect((await failureOf("after-unknown-unnamed", 2)).code).toBe("timeout");
      expect(raw.storagePrograms.sign).toHaveBeenCalledTimes(1);
      expect(raw.tx.broadcast).toHaveBeenCalledTimes(1);
    } finally {
      included = true;
    }
  });

  it("refuses a late same-nonce write at confirm and keeps the wallet blocked", async () => {
    const { adapter, raw, wallet } = await makeAdapter();
    const signedConfirm = raw.tx.confirm.getMockImplementation();
    const { L, getAddressNonce, getLastBlockNumber } = lateWrite.rounds.B1;
    raw.nodeCall.mockImplementation(async (message: string) =>
      message === "getAddressNonce" ? getAddressNonce
        : message === "getLastBlockNumber" ? getLastBlockNumber
          : L.getTransactionStatus);
    raw.getTxByHash.mockResolvedValue(L.getTxByHash);
    // demosdk's own confirm reads the recorded answer and throws on valid:false.
    raw.tx.confirm = raw.DemosTransactions.confirm;
    raw.call = vi.fn(async () => lateWrite.confirmL.callReturned);

    const refused = asAnchorError(
      await adapter
        .anchorAndWait(
          "late-same-nonce",
          { value: 1 },
          { completion: "included", timeoutMs: 1_000, pollMs: 1 },
        )
        .catch((caught: unknown) => caught),
    );
    expect(refused.code).toBe("prepare-failed");
    expect(refused.cause).toMatchObject({ message: lateWrite.confirmL.sdkThrew });
    expect(raw.tx.broadcast).not.toHaveBeenCalled();
    const lease = await writeJournal.acquire({
      chainIdentity: "test-chain",
      wallet: wallet.toLowerCase(),
    });
    expect(lease.snapshot.records).toMatchObject([
      { stage: "signed", txRef: refused.receipt.txRef },
    ]);
    await lease.release();

    raw.tx.confirm = vi.fn(signedConfirm);
    await expect(
      adapter.anchorAndWait(
        "after-late-same-nonce",
        { value: 2 },
        { completion: "included", timeoutMs: 1_000, pollMs: 1 },
      ),
    ).rejects.toMatchObject({ code: "demos-write-unresolved" });
    expect(raw.storagePrograms.sign).toHaveBeenCalledTimes(1);
    expect(raw.tx.broadcast).not.toHaveBeenCalled();
  });

  it("treats a thrown transport timeout as ambiguous until hash reconciliation", async () => {
    fixtureId += 1;
    const rpc = `https://transport-timeout-${fixtureId}.test`;
    const wallet = nextWallet();
    const first = await makeAdapter({ rpc, wallet });
    const second = await makeAdapter({ rpc, wallet });
    let firstIncluded = false;
    first.raw.tx.broadcast.mockRejectedValue(
      Object.assign(new Error("socket timed out"), { code: "ETIMEDOUT" }),
    );
    first.raw.nodeCall.mockImplementation(async () =>
      firstIncluded
        ? { state: "included", blockNumber: 1 }
        : { state: "pending" },
    );
    first.raw.getTxByHash.mockImplementation(async () =>
      firstIncluded
        ? { status: "confirmed", blockNumber: 1 }
        : NO_ROW_YET,
    );

    const error = asAnchorError(
      await first.adapter
        .anchorAndWait(
          "transport-timeout",
          { value: 1 },
          { completion: "included", timeoutMs: 1_000, pollMs: 1 },
        )
        .catch((caught: unknown) => caught),
    );
    expect(error).toMatchObject({
      code: "timeout",
      receipt: { state: "broadcast-unknown" },
    });

    const queued = second.adapter.anchorAndWait(
      "after-transport-timeout",
      { value: 2 },
      { completion: "included", timeoutMs: 1_000, pollMs: 1 },
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(second.raw.storagePrograms.sign).not.toHaveBeenCalled();

    firstIncluded = true;
    await expect(queued).resolves.toMatchObject({ state: "included" });
    expect(second.raw.storagePrograms.sign).toHaveBeenCalledTimes(1);
  });

  it("cancels during inclusion with a receipt and reconciles safely", async () => {
    const { adapter, raw } = await makeAdapter();
    const controller = new AbortController();
    let recover = false;
    raw.nodeCall.mockImplementation(async () =>
      recover ? { state: "included", blockNumber: 10 } : { state: "pending" },
    );
    raw.getTxByHash.mockImplementation(async () =>
      recover
        ? { status: "confirmed", blockNumber: 10 }
        : NO_ROW_YET,
    );

    const operation = adapter.anchorAndWait(
      "cancel",
      { value: 1 },
      {
        completion: "included",
        timeoutMs: 1_000,
        pollMs: 2,
        signal: controller.signal,
      },
    );
    await vi.waitFor(() => expect(raw.nodeCall).toHaveBeenCalled());
    controller.abort();

    const error = asAnchorError(
      await operation.catch((caught: unknown) => caught),
    );
    expect(error).toMatchObject({
      code: "cancelled",
      receipt: { state: "accepted" },
    });
    expect(error.receipt.txRef).toMatch(/^tx-/);

    recover = true;
    await vi.waitFor(() => {
      expect(raw.nodeCall.mock.calls.length).toBeGreaterThan(
        error.receipt.attempts.inclusionPolls,
      );
    });
    expect(raw.tx.broadcast).toHaveBeenCalledTimes(1);
  });
});

for (const jump of [-60_000, 60_000]) {
  for (const stage of ["inclusion", "visibility", "immutable-winner"] as const) {
    it(`${stage} wait and receipt duration ignore a ${jump} ms wall jump`, async () => {
      vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
      vi.setSystemTime(1_000_000);
      const { adapter, raw } = await makeAdapter();
      if (stage !== "visibility") {
        raw.getTxByHash.mockResolvedValue(NO_ROW_YET);
        raw.nodeCall.mockResolvedValue({ state: "pending" });
      } else raw.storagePrograms.read.mockRejectedValue(notFound());
      let outcome: unknown;
      const pending = (stage === "immutable-winner"
        ? adapter.anchorWriteOnce("clock-immutable", { value: 1 }, { timeoutMs: 20, pollMs: 2 })
        : adapter.anchorAndWait("clock-anchor", { value: 1 }, { completion: "read-visible", timeoutMs: 20, pollMs: 2 }))
        .catch((error: unknown) => { outcome = error; });
      await vi.advanceTimersByTimeAsync(1);
      vi.setSystemTime(1_000_001 + jump);
      await vi.advanceTimersByTimeAsync(18);
      expect(outcome).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      const error = asAnchorError(outcome);
      expect(error.code).toMatch(/timeout/);
      expect(error.receipt.timings.elapsedMs).toBe(20);
      expect(error.receipt.timings.startedAt).toBe(1_000_000);
      expect(error.receipt.timings.finishedAt).toBe(1_000_020 + jump);
      await pending;
      vi.useRealTimers();
    });
  }
}

for (const jump of [-60_000, 60_000]) {
  for (const kind of ["native-transfer", "storage-write", "nonce-visibility"] as const) {
    it(`${kind} journal reconciliation ignores a ${jump} ms wall jump`, async () => {
      vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
      vi.setSystemTime(1_000_000);
      const { adapter, raw, wallet } = await makeAdapter();
      const lease = await writeJournal.acquire({ chainIdentity: "test-chain", wallet: wallet.toLowerCase() });
      const retained = kind !== "storage-write"
        ? pendingNativeTransfer(lease.generation, wallet.replace(/^0x/, ""), "cd".repeat(32), "12".repeat(32), 9)
        : pendingAnchorWrite(lease.generation, wallet, "tx-clock", 9, "clock-prior", "stor-clock", { value: 1 }).record;
      await lease.put({ ...retained, stage: kind === "nonce-visibility" ? "canonical-confirmed" : retained.stage });
      if (kind === "nonce-visibility") raw.getAddressNonce.mockResolvedValue(0);
      raw.getTxByHash.mockResolvedValue(NO_ROW_YET);
      raw.nodeCall.mockResolvedValue({ state: "pending" });
      let outcome: unknown;
      const pending = adapter.reconcileWalletJournal(lease, 20, { pollMs: 2 })
        .catch((error: unknown) => { outcome = error; });
      try {
        await vi.advanceTimersByTimeAsync(1);
        vi.setSystemTime(1_000_001 + jump);
        await vi.advanceTimersByTimeAsync(18);
        expect(outcome).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1);
        expect(outcome).toBeInstanceOf(Error);
        await pending;
      } finally { await lease.release(); vi.useRealTimers(); }
    });
  }
}

describe("DemosAdapter storage write failed row verification", () => {
  async function keptBroadcastIntent() {
    const { adapter, raw, wallet, recordSignedPayload } = await makeAdapter();
    const txRef = "42".repeat(32);
    const logicalName = "dacs4:agreement:failed-row-check";
    const nativeAddress = "storage:failed-row-check";
    const data = { value: "kept" };
    const lease = await writeJournal.acquire({
      chainIdentity: "test-chain",
      wallet: wallet.toLowerCase(),
    });
    const pending = pendingAnchorWrite(
      lease.generation,
      wallet,
      txRef,
      8,
      logicalName,
      nativeAddress,
      data,
    );
    await lease.put(pending.record);
    recordSignedPayload(txRef, pending.payload, 8);
    const matchingRow = {
      ...signedStorageTransaction(wallet, txRef, pending.payload, 8),
      status: "failed",
      blockNumber: 46,
    };
    return { adapter, raw, wallet, lease, txRef, pending, matchingRow };
  }

  it("leaves a kept broadcast-intent write unresolved on a bare failed status and keeps its bytes without signing anew", async () => {
    const { adapter, raw, lease, txRef, pending, matchingRow } = await keptBroadcastIntent();
    try {
      raw.nodeCall.mockResolvedValue({ state: "failed", blockNumber: 46 });
      raw.getTxByHash.mockResolvedValue(NO_ROW_YET);

      const error = asAnchorError(
        await adapter.reconcileWalletJournal(lease, 1_000, { pollMs: 1 })
          .catch((caught: unknown) => caught),
      );
      expect(error.code).toBe("demos-write-unresolved");
      expect(error.receipt.state).not.toBe("failed");
      expect(lease.snapshot.records).toMatchObject([{
        txRef,
        stage: "broadcast-intent",
        signedTransaction: pending.record.signedTransaction,
        signedTransactionHash: pending.record.signedTransactionHash,
      }]);
      expect(raw.storagePrograms.sign).not.toHaveBeenCalled();
      expect(raw.tx.broadcast).not.toHaveBeenCalled();

      // A matching row still needs the signed reference block and its window.
      raw.getTxByHash.mockResolvedValue(matchingRow);
      raw.getAddressNonce.mockResolvedValue(7);
      await expect(adapter.reconcileWalletJournal(lease, 1_000, { pollMs: 1, requireNonceVisibility: false }))
        .rejects.toMatchObject({ code: "demos-write-unresolved" });
      expect(lease.snapshot.records).toMatchObject([{ txRef, stage: "broadcast-intent" }]);
      expect(raw.storagePrograms.sign).not.toHaveBeenCalled();
      expect(raw.tx.broadcast).not.toHaveBeenCalled();
    } finally {
      await lease.release();
    }
  });

  it.each([
    ["failed", { state: "failed", blockNumber: 42 }, "broadcast-intent"],
    ["confirmed", { state: "included", blockNumber: 42 }, "native-visible"],
  ])("keeps a sent write open on a bare failed status until a later recheck finds its %s row, without a new write", async (rowStatus, laterStatus, stage) => {
    const { adapter, raw, wallet } = await makeAdapter();
    const rowOf = raw.getTxByHash.getMockImplementation()!;
    raw.nodeCall.mockResolvedValue({ state: "failed", blockNumber: 42 });
    raw.getTxByHash.mockResolvedValue(NO_ROW_YET);
    const attempt = async (name: string) => asAnchorError(
      await adapter
        .anchorAndWait(name, { value: name }, { completion: "included", timeoutMs: 1_000, pollMs: 1 })
        .catch((caught: unknown) => caught),
    );

    const first = await attempt("sent-once");
    expect(first.code).toBe("demos-write-unresolved");
    expect(first.receipt.state).not.toBe("failed");
    const txRef = first.receipt.txRef;
    expect(txRef).toMatch(/^tx-\d+-1$/);

    // While the row is missing, the wallet's next write asks about the first one again and signs nothing.
    const next = await attempt("next-write");
    expect(next.code).toBe("demos-write-unresolved");
    expect(next.receipt.state).not.toBe("failed");
    expect(raw.storagePrograms.sign).toHaveBeenCalledTimes(1);

    // Why: the writer keeps its lease and its own rechecks, so this recheck needs the end of that process before the row appears.
    const owner = adapter["activeWriteLease"]!;
    await owner.assertCurrent();
    await owner.release();
    const lease = await writeJournal.acquire({ chainIdentity: "test-chain", wallet: wallet.toLowerCase() });
    try {
      expect(lease.snapshot.records).toMatchObject([{ txRef, stage: "broadcast-intent" }]);
      raw.nodeCall.mockResolvedValue(laterStatus);
      raw.getTxByHash.mockImplementation(async (hash: string) => ({ ...(await rowOf(hash)), status: rowStatus }));
      const recovery = adapter.reconcileWalletJournal(lease, 1_000, { pollMs: 1, requireNonceVisibility: false });
      if (rowStatus === "failed") await expect(recovery).rejects.toMatchObject({ code: "demos-write-unresolved" });
      else await recovery;
      expect(lease.snapshot.records).toMatchObject([{ txRef, stage }]);
    } finally {
      await lease.release();
    }
    expect(raw.storagePrograms.sign).toHaveBeenCalledTimes(1);
    expect(raw.tx.broadcast).toHaveBeenCalledTimes(1);
  });

  it("keeps a broadcast intent while the status reports inclusion and the row reports failure", async () => {
    const { adapter, raw, lease, txRef, matchingRow } = await keptBroadcastIntent();
    try {
      raw.nodeCall.mockResolvedValue({ state: "included", blockNumber: 46 });
      raw.getTxByHash.mockResolvedValue(matchingRow);

      await expect(adapter.reconcileWalletJournal(lease, 1_000, { pollMs: 1, requireNonceVisibility: false }))
        .rejects.toMatchObject({ code: "demos-write-unresolved" });
      expect(lease.snapshot.records).toMatchObject([{ txRef, stage: "broadcast-intent" }]);
      expect(raw.storagePrograms.sign).not.toHaveBeenCalled();
      expect(raw.tx.broadcast).not.toHaveBeenCalled();
    } finally {
      await lease.release();
    }
  });

  it.each([
    ["another content", (row: Record<string, unknown>) => ({
      ...row,
      content: {
        ...(row.content as Record<string, unknown>),
        data: ["storageProgram", { ...((row.content as Record<string, unknown>).data as unknown[])[1] as Record<string, unknown>, data: { value: "tampered" } }],
      },
    })],
    ["another sender", (row: Record<string, unknown>) => ({
      ...row,
      content: {
        ...(row.content as Record<string, unknown>),
        from: `0x${"cd".repeat(32)}`,
      },
    })],
    ["another nonce", (row: Record<string, unknown>) => ({
      ...row,
      content: {
        ...(row.content as Record<string, unknown>),
        nonce: 9,
      },
    })],
    ["another hash", (row: Record<string, unknown>) => ({
      ...row,
      hash: "99".repeat(32),
    })],
    ["missing content", (row: Record<string, unknown>) => ({
      hash: row.hash,
      status: "failed",
      blockNumber: 46,
    })],
  ])("leaves a kept broadcast-intent write unresolved when a failed row has %s", async (_label, mutate) => {
    const { adapter, raw, lease, txRef, pending, matchingRow } = await keptBroadcastIntent();
    try {
      raw.nodeCall.mockResolvedValue({ state: "failed", blockNumber: 46 });
      raw.getTxByHash.mockResolvedValue(mutate(structuredClone(matchingRow)));

      const error = asAnchorError(
        await adapter.reconcileWalletJournal(lease, 1_000, { pollMs: 1 })
          .catch((caught: unknown) => caught),
      );
      expect(error.code).toBe("demos-write-unresolved");
      expect(error.receipt.state).not.toBe("failed");
      expect(lease.snapshot.records).toMatchObject([{
        txRef,
        stage: "broadcast-intent",
        signedTransaction: pending.record.signedTransaction,
        signedTransactionHash: pending.record.signedTransactionHash,
      }]);
      expect(raw.storagePrograms.sign).not.toHaveBeenCalled();
      expect(raw.tx.broadcast).not.toHaveBeenCalled();
    } finally {
      await lease.release();
    }
  });

  it.each([
    ["inactive signature domain", { activated: false, activationHeight: null }, (hash: string) => hash],
    ["active signature domain", { activated: true, activationHeight: 40 }, (hash: string) => `demos-tx:v1:7:${hash}`],
  ] as const)(
    "waits for the proven window after checking the failed row’s signed reference block in attrs (%s)",
    async (_label, signatureDomain, messageFor) => {
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      const wallet = `0x${publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("hex")}`;
      const { adapter, raw } = await makeAdapter({ wallet });
      raw.getNetworkInfo = vi.fn(async () => ({
        chainId: 7,
        forks: {
          osDenomination: { activationHeight: 0, activated: true, currentHeight: 198175 },
          signatureDomain,
        },
      }));

      const logicalName = "dacs4:agreement:failed-row-attrs-ref";
      const nativeAddress = "storage:failed-row-attrs-ref";
      const data = { value: "kept-with-ref-block" };
      const payload = {
        operation: "CREATE_STORAGE_PROGRAM",
        programName: logicalName,
        storageAddress: nativeAddress,
        encoding: "json",
        data,
      };
      const content = {
        type: "storageProgram",
        from: wallet,
        to: nativeAddress,
        amount: "0",
        data: ["storageProgram", payload],
        nonce: 8,
        timestamp: 123,
        transaction_fee: { network_fee: "1000", rpc_fee: "0", additional_fee: "0", rpc_address: null },
        from_ed25519_address: wallet,
        gcr_edits: [{ type: "nonce", amount: 1, txhash: "" }],
        reference_block: 40,
      };
      const txRef = sha256Hex(JSON.stringify(content));
      const signed = {
        hash: txRef,
        content,
        signature: {
          type: "ed25519",
          data: `0x${sign(null, Buffer.from(messageFor(txRef)), privateKey).toString("hex")}`,
        },
      };
      const failedRow = nodeTransactionAnswer(signed, { status: "failed", blockNumber: 46 });
      expect(Object.hasOwn(failedRow.content, "reference_block")).toBe(false);
      expect(failedRow.attrs).toEqual({ reference_block: 40 });

      const lease = await writeJournal.acquire({
        chainIdentity: "test-chain",
        wallet: wallet.toLowerCase(),
      });
      const keptRecord: DemosWriteJournalRecord = {
        writeId: `write-${txRef}`,
        generation: lease.generation,
        kind: "mutable",
        operation: "create",
        stage: "broadcast-intent",
        logicalName,
        programName: logicalName,
        owner: wallet,
        nativeAddress,
        valueHash: sha256Hex(canonicalize(data)),
        nonce: 8,
        txRef,
        signedTransaction: canonicalize(signed),
        signedTransactionHash: demosSignedTransactionProofHash(signed),
        updatedAt: Date.now(),
      };
      try {
        await lease.put(keptRecord);
        raw.nodeCall.mockResolvedValue({ state: "failed", blockNumber: 46 });

        const unproved = {
          ...unprovedReferenceBlocks(failedRow, 40),
          "another signature": { signature: { type: "ed25519", data: `0x${"11".repeat(64)}` } },
        };
        for (const [caseName, mutation] of Object.entries(unproved)) {
          raw.getTxByHash.mockResolvedValue({ ...failedRow, ...mutation });
          const error = asAnchorError(
            await adapter
              .reconcileWalletJournal(lease, 1_000, { pollMs: 1, requireNonceVisibility: false })
              .catch((caught: unknown) => caught),
          );
          expect(error.code, caseName).toBe("demos-write-unresolved");
          expect(error.receipt.state, caseName).not.toBe("failed");
          expect(lease.snapshot.records, caseName).toMatchObject([{
            txRef,
            stage: "broadcast-intent",
            signedTransaction: keptRecord.signedTransaction,
            signedTransactionHash: keptRecord.signedTransactionHash,
          }]);
        }

        raw.getTxByHash.mockResolvedValue(failedRow);
        vi.stubGlobal("fetch", async () => { throw new Error("chain unavailable"); });
        await expect(adapter.reconcileWalletJournal(lease, 1_000, { pollMs: 1, requireNonceVisibility: false }))
          .rejects.toMatchObject({ code: "demos-write-unresolved", receipt: { state: "failed" } });
        expect(lease.snapshot.records).toMatchObject([{ txRef, stage: "broadcast-intent" }]);
        expect(raw.storagePrograms.sign).not.toHaveBeenCalled();
        expect(raw.tx.broadcast).not.toHaveBeenCalled();
      } finally {
        await lease.release();
      }
    },
  );

  it("checks a live failed row’s signed reference block in attrs and keeps the write until proven", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const wallet = `0x${publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("hex")}`;
    const { adapter, raw, recordSignedPayload } = await makeAdapter({ wallet });
    const signedByHash = new Map<string, { hash: string; content: Record<string, unknown>; signature: unknown }>();
    raw.storagePrograms.sign.mockImplementation(
      async (payload: Record<string, unknown>, options: { nonce: number }) => {
        const content = {
          type: "storageProgram",
          from: wallet,
          to: payload.storageAddress,
          amount: "0",
          data: ["storageProgram", payload],
          nonce: options.nonce,
          timestamp: 123,
          transaction_fee: { network_fee: "1000", rpc_fee: "0", additional_fee: "0", rpc_address: null },
          from_ed25519_address: wallet,
          gcr_edits: [{ type: "nonce", amount: 1, txhash: "" }],
          reference_block: 40,
        };
        const hash = sha256Hex(JSON.stringify(content));
        const signed = {
          hash,
          content,
          signature: {
            type: "ed25519",
            data: `0x${sign(null, Buffer.from(hash), privateKey).toString("hex")}`,
          },
        };
        signedByHash.set(hash, structuredClone(signed));
        recordSignedPayload(hash, payload, options.nonce);
        return signed;
      },
    );
    let attrsOverride: Record<string, unknown> | undefined = {};
    raw.nodeCall.mockResolvedValue({ state: "included", blockNumber: 46 });
    raw.getTxByHash.mockImplementation(async (hash: string) => {
      const signed = signedByHash.get(hash);
      if (!signed) return NO_ROW_YET;
      return {
        ...nodeTransactionAnswer(signed, { status: "failed", blockNumber: 46 }),
        ...(attrsOverride === undefined ? {} : { attrs: attrsOverride }),
      };
    });

    try {
      const unresolved = asAnchorError(
        await adapter
          .anchorAndWait("live-failed-attrs-ref", { value: 1 }, { completion: "included", timeoutMs: 1_000, pollMs: 1 })
          .catch((caught: unknown) => caught),
      );
      expect(unresolved.code).toBe("demos-write-unresolved");
      expect(unresolved.receipt.state).not.toBe("failed");
      expect(raw.storagePrograms.sign).toHaveBeenCalledTimes(1);
      expect(raw.tx.broadcast).toHaveBeenCalledTimes(1);

      attrsOverride = undefined;
      vi.stubGlobal("fetch", async () => { throw new Error("chain unavailable"); });
      const settled = asAnchorError(
        await adapter
          .anchorAndWait("live-failed-attrs-ref-after", { value: 2 }, { completion: "included", timeoutMs: 1_000, pollMs: 1 })
          .catch((caught: unknown) => caught),
      );
      expect(settled.code).toBe("demos-write-unresolved");
      expect(settled.receipt.state).toBe("failed");
      expect(raw.storagePrograms.sign).toHaveBeenCalledTimes(1);
      expect(raw.tx.broadcast).toHaveBeenCalledTimes(1);
    } finally {
      attrsOverride = undefined;
    }
  });
});

describe("DemosAdapter broadcast acceptance", () => {
  const OTHER_HASH = "f".repeat(64);
  type BroadcastAnswerFactory = (hash: string) => unknown;

  const TAKEN_ANSWERS: readonly (readonly [string, BroadcastAnswerFactory])[] = [
    ["standard mempool answer", (hash) => nodeBroadcastAnswer(hash)],
    ["handler message in response", (hash) => ({
      ...nodeBroadcastAnswer(hash),
      response: { message: "Transaction applied, waiting for confirmation" },
    })],
    ["matching hash in response and extra.txHash", (hash) => ({
      ...nodeBroadcastAnswer(hash),
      response: { hash, txHash: hash },
      extra: { ...nodeBroadcastAnswer(hash).extra, txHash: hash },
    })],
    ["unpublished mempool answer without confirmationBlock", (hash) => ({
      ...nodeBroadcastAnswer(hash),
      extra: { ...nodeBroadcastAnswer(hash).extra, published: false, confirmationBlock: null },
    })],
  ];

  const UNKNOWN_RESULT_200_ANSWERS: readonly (readonly [string, BroadcastAnswerFactory])[] = [
    ["result 200 without extra and null response", () => ({ result: 200, response: null })],
    ["result 200 without extra and hash in response", (hash) => ({ result: 200, response: { hash } })],
    ["another hash in extra.hash", (hash) => ({
      ...nodeBroadcastAnswer(hash),
      extra: { ...nodeBroadcastAnswer(hash).extra, hash: OTHER_HASH },
    })],
    ["another hash in extra.txHash", (hash) => ({
      ...nodeBroadcastAnswer(hash),
      extra: { ...nodeBroadcastAnswer(hash).extra, txHash: OTHER_HASH },
    })],
    ["another hash in response.hash beside valid extra", (hash) => ({
      ...nodeBroadcastAnswer(hash),
      response: { hash: OTHER_HASH },
    })],
    ["another hash in response.txHash beside valid extra", (hash) => ({
      ...nodeBroadcastAnswer(hash),
      response: { txHash: OTHER_HASH },
    })],
    ["another disposition in extra", (hash) => ({
      ...nodeBroadcastAnswer(hash),
      extra: { ...nodeBroadcastAnswer(hash).extra, disposition: "relay" },
    })],
    ["missing disposition in extra", (hash) => {
      const taken = nodeBroadcastAnswer(hash);
      return {
        ...taken,
        extra: Object.fromEntries(
          Object.entries(taken.extra).filter(([key]) => key !== "disposition"),
        ),
      };
    }],
    ["error on the envelope beside result 200", (hash) => ({
      ...nodeBroadcastAnswer(hash),
      error: "TEST envelope failure",
    })],
    ["error in response beside result 200", (hash) => ({
      ...nodeBroadcastAnswer(hash),
      response: { hash, error: "TEST response failure" },
    })],
    ["error in extra beside result 200", (hash) => ({
      ...nodeBroadcastAnswer(hash),
      extra: { ...nodeBroadcastAnswer(hash).extra, error: "TEST extra failure" },
    })],
    ["success false on the envelope beside result 200", (hash) => ({
      ...nodeBroadcastAnswer(hash),
      success: false,
    })],
    ["success false in response beside result 200", (hash) => ({
      ...nodeBroadcastAnswer(hash),
      response: { success: false },
    })],
    ["success false in extra beside result 200", (hash) => ({
      ...nodeBroadcastAnswer(hash),
      extra: { ...nodeBroadcastAnswer(hash).extra, success: false },
    })],
  ];

  it.each(TAKEN_ANSWERS)(
    "accepts an accepted-completion write on a taken broadcast answer (%s)",
    async (_label, buildAnswer) => {
      const { adapter, raw } = await makeAdapter();
      raw.tx.broadcast.mockImplementation(async (validity: any) =>
        buildAnswer(validity.response.data.transaction.hash));

      const receipt = await adapter.anchorAndWait(
        "taken-accepted",
        { value: 1 },
        { completion: "accepted", timeoutMs: 1_000, pollMs: 1 },
      );

      expect(receipt).toMatchObject({
        state: "accepted",
        completion: "accepted",
        txRef: expect.stringMatching(/^tx-/),
      });
      expect(receipt.timings.acceptedAt).toEqual(expect.any(Number));
      expect(raw.storagePrograms.sign).toHaveBeenCalledTimes(1);
      expect(raw.tx.broadcast).toHaveBeenCalledTimes(1);
    },
  );

  it.each(UNKNOWN_RESULT_200_ANSWERS)(
    "keeps an accepted-completion write in broadcast-unknown and holds the wallet on %s",
    async (_label, buildAnswer) => {
      const { adapter, raw } = await makeAdapter();
      const rowOf = raw.getTxByHash.getMockImplementation()!;
      let included = false;
      raw.nodeCall.mockImplementation(async () =>
        included ? { state: "included", blockNumber: 42 } : { state: "pending" });
      raw.getTxByHash.mockImplementation(async (hash: string) =>
        included ? rowOf(hash) : NO_ROW_YET);
      raw.tx.broadcast.mockImplementation(async (validity: any) =>
        buildAnswer(validity.response.data.transaction.hash));

      try {
        const error = asAnchorError(
          await adapter
            .anchorAndWait(
              "unknown-accepted",
              { value: 1 },
              { completion: "accepted", timeoutMs: 1_000, pollMs: 1 },
            )
            .catch((caught: unknown) => caught),
        );

        expect(error).toMatchObject({
          code: "broadcast-failed",
          receipt: { state: "broadcast-unknown" },
        });
        expect(error.receipt.timings.acceptedAt).toBeUndefined();
        expect(raw.storagePrograms.sign).toHaveBeenCalledTimes(1);
        expect(raw.tx.broadcast).toHaveBeenCalledTimes(1);

        // The wallet remains held while the outcome is unknown, so a later write signs and sends nothing.
        const blocked = asAnchorError(
          await adapter
            .anchorAndWait(
              "blocked-after-unknown-accepted",
              { value: 2 },
              { completion: "accepted", timeoutMs: 25, pollMs: 1 },
            )
            .catch((caught: unknown) => caught),
        );
        expect(blocked.code).toBe("timeout");
        expect(raw.storagePrograms.sign).toHaveBeenCalledTimes(1);
        expect(raw.tx.broadcast).toHaveBeenCalledTimes(1);
      } finally {
        included = true;
      }
    },
  );

  it.each(TAKEN_ANSWERS)(
    "marks an inclusion wait accepted on a taken broadcast answer while pending (%s)",
    async (_label, buildAnswer) => {
      const { adapter, raw } = await makeAdapter();
      const rowOf = raw.getTxByHash.getMockImplementation()!;
      let included = false;
      raw.nodeCall.mockImplementation(async () =>
        included ? { state: "included", blockNumber: 42 } : { state: "pending" });
      raw.getTxByHash.mockImplementation(async (hash: string) =>
        included ? rowOf(hash) : NO_ROW_YET);
      raw.tx.broadcast.mockImplementation(async (validity: any) =>
        buildAnswer(validity.response.data.transaction.hash));

      try {
        const error = asAnchorError(
          await adapter
            .anchorAndWait(
              "taken-included-pending",
              { value: 1 },
              { completion: "included", timeoutMs: 60, pollMs: 2 },
            )
            .catch((caught: unknown) => caught),
        );

        expect(error).toMatchObject({
          code: "timeout",
          receipt: { state: "accepted", completion: "accepted" },
        });
        expect(error.receipt.timings.acceptedAt).toEqual(expect.any(Number));
        expect(raw.storagePrograms.sign).toHaveBeenCalledTimes(1);
        expect(raw.tx.broadcast).toHaveBeenCalledTimes(1);
      } finally {
        included = true;
      }
    },
  );

  it.each(UNKNOWN_RESULT_200_ANSWERS)(
    "keeps an inclusion wait in broadcast-unknown and holds the wallet on %s",
    async (_label, buildAnswer) => {
      const { adapter, raw } = await makeAdapter();
      const rowOf = raw.getTxByHash.getMockImplementation()!;
      let included = false;
      raw.nodeCall.mockImplementation(async () =>
        included ? { state: "included", blockNumber: 42 } : { state: "pending" });
      raw.getTxByHash.mockImplementation(async (hash: string) =>
        included ? rowOf(hash) : NO_ROW_YET);
      raw.tx.broadcast.mockImplementation(async (validity: any) =>
        buildAnswer(validity.response.data.transaction.hash));

      try {
        const error = asAnchorError(
          await adapter
            .anchorAndWait(
              "unknown-included-pending",
              { value: 1 },
              { completion: "included", timeoutMs: 60, pollMs: 2 },
            )
            .catch((caught: unknown) => caught),
        );

        expect(error).toMatchObject({
          code: "timeout",
          receipt: { state: "broadcast-unknown" },
        });
        expect(error.receipt.timings.acceptedAt).toBeUndefined();
        expect(raw.storagePrograms.sign).toHaveBeenCalledTimes(1);
        expect(raw.tx.broadcast).toHaveBeenCalledTimes(1);

        const blocked = asAnchorError(
          await adapter
            .anchorAndWait(
              "blocked-after-unknown-included",
              { value: 2 },
              { completion: "included", timeoutMs: 25, pollMs: 1 },
            )
            .catch((caught: unknown) => caught),
        );
        expect(blocked.code).toBe("timeout");
        expect(raw.storagePrograms.sign).toHaveBeenCalledTimes(1);
        expect(raw.tx.broadcast).toHaveBeenCalledTimes(1);
      } finally {
        included = true;
      }
    },
  );

  it.each([
    ["taken answer control", (hash: string) => nodeBroadcastAnswer(hash), true],
    ["result 200 without extra", () => ({ result: 200, response: null }), false],
    ["another hash in extra", (hash: string) => ({
      ...nodeBroadcastAnswer(hash),
      extra: { ...nodeBroadcastAnswer(hash).extra, hash: OTHER_HASH },
    }), false],
    ["another disposition in extra", (hash: string) => ({
      ...nodeBroadcastAnswer(hash),
      extra: { ...nodeBroadcastAnswer(hash).extra, disposition: "relay" },
    }), false],
    ["failure reported beside result 200", (hash: string) => ({
      ...nodeBroadcastAnswer(hash),
      response: { hash, error: "TEST failure" },
    }), false],
  ] as const)(
    "anchorWriteOnce transitions to accepted only on a taken broadcast answer (%s)",
    async (_label, buildAnswer, expectsAccepted) => {
      const { adapter, raw } = await makeAdapter();
      const rowOf = raw.getTxByHash.getMockImplementation()!;
      let included = false;
      raw.nodeCall.mockImplementation(async () =>
        included ? { state: "included", blockNumber: 42 } : { state: "pending" });
      raw.getTxByHash.mockImplementation(async (hash: string) =>
        included ? rowOf(hash) : NO_ROW_YET);
      raw.tx.broadcast.mockImplementation(async (validity: any) =>
        buildAnswer(validity.response.data.transaction.hash));
      const states: string[] = [];

      try {
        const error = asAnchorError(
          await adapter
            .anchorWriteOnce(
              "write-once-broadcast-acceptance",
              { value: 1 },
              {
                timeoutMs: 60,
                pollMs: 2,
                onProgress: (receipt) => {
                  states.push(receipt.state);
                },
              },
            )
            .catch((caught: unknown) => caught),
        );

        expect(error.code).toBe("timeout");
        expect(states.includes("accepted")).toBe(expectsAccepted);
        expect(states).not.toContain("failed");
        expect(states).not.toContain("not-broadcast");
        expect(raw.storagePrograms.sign).toHaveBeenCalledTimes(1);
        expect(raw.tx.broadcast).toHaveBeenCalledTimes(1);

        if (!expectsAccepted) {
          const blocked = asAnchorError(
            await adapter
              .anchorAndWait(
                "blocked-after-write-once-unknown",
                { value: 2 },
                { completion: "accepted", timeoutMs: 25, pollMs: 1 },
              )
              .catch((caught: unknown) => caught),
          );
          expect(blocked.code).toBe("timeout");
          expect(raw.storagePrograms.sign).toHaveBeenCalledTimes(1);
          expect(raw.tx.broadcast).toHaveBeenCalledTimes(1);
        }
      } finally {
        included = true;
      }
    },
  );

  it.each(UNKNOWN_RESULT_200_ANSWERS.slice(0, 5))(
    "still settles on canonical inclusion after an unknown result-200 broadcast answer (%s)",
    async (_label, buildAnswer) => {
      const { adapter, raw } = await makeAdapter();
      raw.tx.broadcast.mockImplementation(async (validity: any) =>
        buildAnswer(validity.response.data.transaction.hash));

      const receipt = await adapter.anchorAndWait(
        "included-after-unknown-200",
        { value: 1 },
        { completion: "included", timeoutMs: 1_000, pollMs: 1 },
      );

      expect(receipt).toMatchObject({ state: "included", completion: "included" });
      expect(raw.storagePrograms.sign).toHaveBeenCalledTimes(1);
      expect(raw.tx.broadcast).toHaveBeenCalledTimes(1);
    },
  );
});
