/** Native DEM settlement signs only when the node reports OS text denomination active. */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DacsError } from "../../src/errors.js";
import * as coreOsDenom from "../../src/internal/osDenomination.js";
import {
  createIdempotencyStore,
  createInMemorySettlementLog,
} from "../../src/rails/idempotency.js";
import {
  createPayDemRail,
  payDemSettle,
  type PayDemPreparedTransfer,
} from "../../src/rails/payDem.js";
import { createTestEd25519Signer } from "../helpers/ed25519-test-signer.js";
import { nodeBroadcastAnswer } from "../helpers/node-transaction-answer.mjs";
import { nativeSendEdits } from "../support/payDemEdits.js";

const SIGNER = createTestEd25519Signer();
const PAYER = SIGNER.address;
const PAYEE = `0x${"cd".repeat(32)}`;
const PAYEE_CLAIM = `did:demos:agent:${"cd".repeat(32)}`;
const TX_HASH = "12".repeat(32);
const NONCE = 7;
const AMOUNT_OS = "1000000000";
const MAX_TOTAL_DEBIT_OS = 2_000_000_000n;
const BLOCK = 42;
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

interface SignedTransfer {
  hash: string;
  content: Record<string, unknown>;
  signature: { type: "ed25519"; data: string };
}

const sdk = vi.hoisted(() => ({
  post: vi.fn(),
  transfer: vi.fn(),
  confirm: vi.fn(),
  broadcast: vi.fn(),
  networkInfo: vi.fn(),
  nodeCall: vi.fn(),
}));

const KNOWN_FORKS = ["osDenomination", "signatureDomain"] as const;
const NETWORK_INFO_PENDING_FORK_TTL_MS = 30_000;
const NETWORK_INFO_FAILURE_TTL_MS = 5_000;

vi.mock("@kynesyslabs/demosdk/websdk", () => ({
  Demos: class MockDemos {
    _doPost = sdk.post;
    rpc_url: string | null = null;
    private _cachedNetworkInfo: Record<string, unknown> | null = null;
    private _cachedNetworkInfoRpcUrl: string | null = null;
    private _cachedNetworkInfoAt = 0;
    private _cachedNetworkInfoFailed = false;
    private _cachedNetworkInfoFailedAt = 0;
    readonly tx = { confirm: sdk.confirm };
    readonly broadcast = sdk.broadcast;
    readonly connect = async (url: string) => { this.rpc_url = url; };
    readonly connectWallet = async () => undefined;
    readonly nodeCall = sdk.nodeCall;
    readonly transfer = sdk.transfer;
    readonly waitForNonce = async () => undefined;

    getAddress(): string {
      return PAYER;
    }

    private _cachedAnswerStillHolds(): boolean {
      const forks = this._cachedNetworkInfo?.forks as Record<string, { activated?: unknown } | undefined> | undefined;
      if (!forks) return false;
      const knownPending = KNOWN_FORKS.some((name) => forks[name]?.activated !== true);
      const reportedPending = Object.values(forks).some((fork) => fork && fork.activated === false);
      if (!knownPending && !reportedPending) return true;
      return Date.now() - this._cachedNetworkInfoAt < NETWORK_INFO_PENDING_FORK_TTL_MS;
    }

    async getNetworkInfo(): Promise<Record<string, unknown> | null> {
      if (
        this._cachedNetworkInfo &&
        this._cachedNetworkInfoRpcUrl === this.rpc_url &&
        this._cachedAnswerStillHolds()
      ) {
        return this._cachedNetworkInfo;
      }
      if (this._cachedNetworkInfo && this._cachedNetworkInfoRpcUrl !== this.rpc_url) {
        this._cachedNetworkInfo = null;
        this._cachedNetworkInfoRpcUrl = null;
        this._cachedNetworkInfoFailed = false;
        this._cachedNetworkInfoFailedAt = 0;
        this._cachedNetworkInfoAt = 0;
      }
      if (
        this._cachedNetworkInfoFailed &&
        this._cachedNetworkInfoRpcUrl === this.rpc_url &&
        Date.now() - this._cachedNetworkInfoFailedAt < NETWORK_INFO_FAILURE_TTL_MS
      ) {
        return this._cachedNetworkInfo;
      }
      let fresh: unknown = null;
      try {
        fresh = await this.nodeCall("getNetworkInfo", {});
      } catch {
        fresh = null;
      }
      const forks = (fresh as { forks?: { osDenomination?: { activated?: unknown } } } | null)?.forks;
      if (
        fresh &&
        typeof fresh === "object" &&
        forks?.osDenomination &&
        typeof forks.osDenomination.activated === "boolean"
      ) {
        this._cachedNetworkInfo = fresh as Record<string, unknown>;
        this._cachedNetworkInfoRpcUrl = this.rpc_url;
        this._cachedNetworkInfoAt = Date.now();
        this._cachedNetworkInfoFailed = false;
        this._cachedNetworkInfoFailedAt = 0;
        return this._cachedNetworkInfo;
      }
      this._cachedNetworkInfoFailed = true;
      this._cachedNetworkInfoFailedAt = Date.now();
      this._cachedNetworkInfoRpcUrl = this.rpc_url;
      return this._cachedNetworkInfo ?? null;
    }
  },
}));

function signedTransfer(
  overrides: Partial<Record<string, unknown>> = {},
  networkInfo: unknown = ACTIVE_INFO,
): SignedTransfer {
  return {
    hash: TX_HASH,
    content: {
      type: "native",
      from: PAYER,
      to: PAYEE,
      amount: AMOUNT_OS,
      nonce: NONCE,
      data: ["native", { nativeOperation: "send", args: [PAYEE, AMOUNT_OS] }],
      transaction_fee: { network_fee: "1000000000", rpc_fee: "0", additional_fee: "0" },
      gcr_edits: nativeSendEdits({ payer: PAYER, payee: PAYEE, amount: AMOUNT_OS, gas: "1000000000" }),
      ...overrides,
    },
    signature: SIGNER.signHash(TX_HASH, networkInfo),
  };
}

let rpcCount = 0;
function nextRpc(): string {
  rpcCount += 1;
  return `https://node-${rpcCount}.test`;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({
    result: 200,
    response: { ...signedTransfer(), status: "confirmed", blockNumber: BLOCK },
  })));
  sdk.networkInfo.mockResolvedValue(ACTIVE_INFO);
  sdk.nodeCall.mockImplementation(async (message: string) => {
    if (message === "getNetworkInfo") return sdk.networkInfo();
    return { state: "included", blockNumber: BLOCK };
  });
  sdk.transfer.mockImplementation(async () => signedTransfer({}, await sdk.networkInfo()));
  sdk.confirm.mockImplementation(async (tx: SignedTransfer) => ({
    response: { data: { valid: true, transaction: tx } },
  }));
  sdk.broadcast.mockResolvedValue(nodeBroadcastAnswer(TX_HASH));
});

function makeRail(
  journalPreparedTransfer: (transfer: Readonly<PayDemPreparedTransfer>) => Promise<void>,
  rpc = nextRpc(),
) {
  return createPayDemRail({
    rpc,
    secret: "test-secret",
    maxTotalDebitOs: MAX_TOTAL_DEBIT_OS,
    transactionRecordTimeoutMs: 500,
    inclusionTimeoutMs: 500,
    inclusionPollIntervalMs: 1,
    journalPreparedTransfer,
  });
}

function makeSettleRequest(jobId: string, extra: Record<string, unknown> = {}) {
  return {
    phase: "pay-dem" as const,
    rail: "demos-native:DEM",
    phaseIndex: 0,
    jobId,
    asset: "DEM",
    amount: "1",
    payee: PAYEE_CLAIM,
    expectedPayee: PAYEE_CLAIM,
    ...extra,
  };
}

describe("pay-dem requires active OS text denomination before signing", () => {
  it("settles when osDenomination is active and records os denomination", async () => {
    const saved: PayDemPreparedTransfer[] = [];
    const rail = await makeRail(async (entry) => { saved.push(entry); });
    const result = await rail.settle({ recipient: PAYEE, amount: AMOUNT_OS });
    expect(result.ok).toBe(true);
    expect(saved).toHaveLength(1);
    expect(saved[0]!.denomination).toBe("os");
    expect(sdk.transfer).toHaveBeenCalledTimes(1);
    expect(sdk.confirm).toHaveBeenCalledTimes(1);
    expect(sdk.broadcast).toHaveBeenCalledTimes(1);
  });

  it.each([
    { label: "not active", arrange: () => sdk.networkInfo.mockResolvedValue(INACTIVE_INFO) },
    { label: "missing", arrange: () => sdk.networkInfo.mockResolvedValue({}) },
    { label: "unreadable", arrange: () => sdk.networkInfo.mockResolvedValue({ forks: { osDenomination: { activated: "true" } } }) },
    { label: "error answer", arrange: () => sdk.networkInfo.mockResolvedValue({ result: 500, response: { error: "INTERNAL_ERROR" } }) },
    { label: "node error", arrange: () => sdk.networkInfo.mockRejectedValue(new Error("node unreachable")) },
    { label: "timeout", arrange: () => sdk.networkInfo.mockImplementation(() => new Promise(() => undefined)) },
  ])("refuses $label with os_denomination_required, 0 signatures, 0 sends and leaves the wallet free", async ({ arrange }) => {
    arrange();
    const saved: PayDemPreparedTransfer[] = [];
    const rail = await createPayDemRail({
      rpc: nextRpc(),
      secret: "test-secret",
      maxTotalDebitOs: MAX_TOTAL_DEBIT_OS,
      statusRequestTimeoutMs: 25,
      transactionRecordTimeoutMs: 500,
      inclusionTimeoutMs: 500,
      inclusionPollIntervalMs: 1,
      journalPreparedTransfer: async (entry) => { saved.push(entry); },
    });

    const error = await rail.settle({ recipient: PAYEE, amount: AMOUNT_OS })
      .then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(DacsError);
    expect((error as DacsError).code).toBe("os_denomination_required");
    expect((error as DacsError).message).toMatch(/nothing was signed/i);
    expect(sdk.transfer).not.toHaveBeenCalled();
    expect(saved).toHaveLength(0);
    expect(sdk.confirm).not.toHaveBeenCalled();
    expect(sdk.broadcast).not.toHaveBeenCalled();

    // Once active, the same wallet settles cleanly with no lingering hold.
    sdk.networkInfo.mockResolvedValue(ACTIVE_INFO);
    const retried = await rail.settle({ recipient: PAYEE, amount: AMOUNT_OS });
    expect(retried.ok).toBe(true);
    expect(sdk.transfer).toHaveBeenCalledTimes(1);
    expect(sdk.broadcast).toHaveBeenCalledTimes(1);
  });

  it("queries nodeCall(getNetworkInfo) fresh on each payment instead of relying on Demos.getNetworkInfo cache", async () => {
    sdk.networkInfo.mockResolvedValue(ALL_ACTIVE_INFO);
    const saved: PayDemPreparedTransfer[] = [];
    const rail = await makeRail(async (entry) => { saved.push(entry); });

    // First payment succeeds while active (warms any SDK cache).
    const first = await rail.settle({ recipient: PAYEE, amount: AMOUNT_OS });
    expect(first.ok).toBe(true);
    expect(saved).toHaveLength(1);
    expect(sdk.transfer).toHaveBeenCalledTimes(1);
    expect(sdk.broadcast).toHaveBeenCalledTimes(1);

    // Subsequent replies on the same Demos instance must be read live via nodeCall.
    const refusals: Array<{ label: string; arrange: () => void }> = [
      { label: "not active", arrange: () => sdk.networkInfo.mockResolvedValue(INACTIVE_INFO) },
      { label: "missing member", arrange: () => sdk.networkInfo.mockResolvedValue({ forks: {}, chainId: 1 }) },
      { label: "error answer", arrange: () => sdk.networkInfo.mockResolvedValue({ result: 500, response: { error: "INTERNAL_ERROR" } }) },
      { label: "node error", arrange: () => sdk.networkInfo.mockRejectedValue(new Error("node unreachable")) },
    ];
    for (const { label, arrange } of refusals) {
      arrange();
      const error = await rail.settle({ recipient: PAYEE, amount: AMOUNT_OS })
        .then(() => undefined, (caught: unknown) => caught);
      expect(error, label).toBeInstanceOf(DacsError);
      expect((error as DacsError).code, label).toBe("os_denomination_required");
      expect(sdk.transfer, label).toHaveBeenCalledTimes(1);
      expect(saved, label).toHaveLength(1);
      expect(sdk.confirm, label).toHaveBeenCalledTimes(1);
      expect(sdk.broadcast, label).toHaveBeenCalledTimes(1);
    }
  });

  it("propagates os_denomination_required to payDemSettle callers with 0 signatures", async () => {
    sdk.networkInfo.mockResolvedValue(INACTIVE_INFO);
    const saved: PayDemPreparedTransfer[] = [];
    const rail = await makeRail(async (entry) => { saved.push(entry); });
    const store = createIdempotencyStore(createInMemorySettlementLog());
    const bridge = payDemSettle(rail, {}, {
      store,
      readPreparedTransfers: async () => saved,
      reconcile: async () => null,
    });

    const error = await bridge(makeSettleRequest("job-refuse"))
      .then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(DacsError);
    expect((error as DacsError).code).toBe("os_denomination_required");
    expect(sdk.transfer).not.toHaveBeenCalled();
    expect(sdk.confirm).not.toHaveBeenCalled();
    expect(sdk.broadcast).not.toHaveBeenCalled();
  });

  it("refuses before sending when getNetworkInfo flips to inactive between check and signature", async () => {
    let info: unknown = ACTIVE_INFO;
    sdk.networkInfo.mockImplementation(async () => info);
    sdk.transfer.mockImplementation(async () => {
      info = INACTIVE_INFO;
      return signedTransfer();
    });
    const saved: PayDemPreparedTransfer[] = [];
    const rail = await makeRail(async (entry) => { saved.push(entry); });

    const error = await rail.settle({ recipient: PAYEE, amount: AMOUNT_OS })
      .then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(DacsError);
    expect((error as DacsError).code).toBe("os_denomination_required");
    expect((error as DacsError).message).toMatch(/a transaction was signed and nothing was saved or sent/i);
    expect((error as DacsError).message).not.toMatch(/nothing was signed/i);
    expect(sdk.transfer).toHaveBeenCalledTimes(1);
    expect(saved).toHaveLength(0);
    expect(sdk.confirm).not.toHaveBeenCalled();
    expect(sdk.broadcast).not.toHaveBeenCalled();

    // Wallet stays free once active again.
    info = ACTIVE_INFO;
    sdk.transfer.mockImplementation(async () => signedTransfer({}, await sdk.networkInfo()));
    const retried = await rail.settle({ recipient: PAYEE, amount: AMOUNT_OS });
    expect(retried.ok).toBe(true);
  });

  it("refuses numeric DEM signed amounts, fees or balance edits before sending", async () => {
    const cases: Array<Partial<Record<string, unknown>>> = [
      {
        amount: 1,
        data: ["native", { nativeOperation: "send", args: [PAYEE, 1] }],
        gcr_edits: nativeSendEdits({ payer: PAYER, payee: PAYEE, amount: 1 }),
      },
      {
        transaction_fee: { network_fee: 1, rpc_fee: 0, additional_fee: 0 },
      },
      {
        gcr_edits: nativeSendEdits({ payer: PAYER, payee: PAYEE, amount: 1 }),
      },
    ];
    for (const badFields of cases) {
      vi.clearAllMocks();
      sdk.networkInfo.mockResolvedValue(ACTIVE_INFO);
      sdk.nodeCall.mockImplementation(async (message: string) => {
        if (message === "getNetworkInfo") return sdk.networkInfo();
        return { state: "included", blockNumber: BLOCK };
      });
      sdk.transfer.mockResolvedValue(signedTransfer(badFields));
      const saved: PayDemPreparedTransfer[] = [];
      const rail = await makeRail(async (entry) => { saved.push(entry); });
      const error = await rail.settle({ recipient: PAYEE, amount: AMOUNT_OS })
        .then(() => undefined, (caught: unknown) => caught);
      expect(error).toBeInstanceOf(DacsError);
      expect((error as DacsError).code).toBe("os_denomination_required");
      expect((error as DacsError).message).toMatch(/a transaction was signed and nothing was saved or sent/i);
      expect((error as DacsError).message).not.toMatch(/nothing was signed/i);
      expect(sdk.transfer).toHaveBeenCalledTimes(1);
      expect(saved).toHaveLength(0);
      expect(sdk.confirm).not.toHaveBeenCalled();
      expect(sdk.broadcast).not.toHaveBeenCalled();
    }
  });

  it("continues already signed, already sent and already paid orders by readback with 0 new signatures when inactive", async () => {
    const rpc = nextRpc();
    const saved: PayDemPreparedTransfer[] = [];
    const rail = await makeRail(async (entry) => { saved.push(entry); }, rpc);
    const store = createIdempotencyStore(createInMemorySettlementLog());

    // 1. Already paid: settle while active, then repeat while inactive.
    const bridge = payDemSettle(rail, {}, {
      store,
      readPreparedTransfers: async () => saved,
      reconcile: async () => ({
        ok: true,
        txHash: TX_HASH,
        chainId: "demos",
        payer: PAYER.slice(2),
        payee: PAYEE.slice(2),
        amountOs: AMOUNT_OS,
        blockNumber: BLOCK,
        txRefKind: "demos" as const,
        execution: "executed" as const,
        finality: { model: "bft-final" as const },
      }),
    });
    const paid = await bridge(makeSettleRequest("job-paid"));
    expect(paid.ok).toBe(true);
    expect(sdk.transfer).toHaveBeenCalledTimes(1);

    sdk.networkInfo.mockResolvedValue(INACTIVE_INFO);
    const paidReadback = await bridge(makeSettleRequest("job-paid"));
    expect(paidReadback.ok).toBe(true);
    expect(paidReadback.txHash).toBe(TX_HASH);
    expect(sdk.transfer).toHaveBeenCalledTimes(1);

    // 2. Already signed / already sent: recover a retained prepared transfer on an inactive network with 0 new signatures.
    const retainedContext = {
      railId: "demos-native:DEM",
      jobId: "job-signed-or-sent",
      phaseIndex: 0,
      settlementKey: "demos-native:DEM:job-signed-or-sent:0",
      network: "demos",
      payer: PAYER.slice(2),
      payee: PAYEE.slice(2),
      amountOs: AMOUNT_OS,
    };
    const retainedPrepared: PayDemPreparedTransfer = {
      txHash: TX_HASH,
      nonce: NONCE,
      payer: PAYER.slice(2),
      payee: PAYEE.slice(2),
      amountOs: AMOUNT_OS,
      denomination: "os",
      network: "demos",
      maxTotalDebitOs: MAX_TOTAL_DEBIT_OS.toString(),
      recovery: retainedContext,
    };
    const recoveryBridge = payDemSettle(rail, {}, {
      store: createIdempotencyStore(createInMemorySettlementLog()),
      readPreparedTransfers: async () => [retainedPrepared],
      reconcile: async () => ({
        ok: true,
        txHash: TX_HASH,
        chainId: "demos",
        payer: PAYER.slice(2),
        payee: PAYEE.slice(2),
        amountOs: AMOUNT_OS,
        blockNumber: BLOCK,
        txRefKind: "demos" as const,
        execution: "executed" as const,
        finality: { model: "bft-final" as const },
      }),
    });
    const signedReadback = await recoveryBridge(makeSettleRequest("job-signed-or-sent", {
      recoveryOnly: true,
      priorAttempts: [{ txHash: TX_HASH, chainId: "demos", ok: false }],
    }));
    expect(signedReadback.ok).toBe(true);
    expect(signedReadback.txHash).toBe(TX_HASH);
    expect(sdk.transfer).toHaveBeenCalledTimes(1);

    // 3. Already sent with lost broadcast answer: recovery resolves by readback with 0 new signatures on an inactive network.
    const sentBridge = payDemSettle(rail, {}, {
      store: createIdempotencyStore(createInMemorySettlementLog()),
      readPreparedTransfers: async () => [{
        ...retainedPrepared,
        recovery: { ...retainedContext, jobId: "job-sent", settlementKey: "demos-native:DEM:job-sent:0" },
      }],
      reconcile: async () => ({
        ok: true,
        txHash: TX_HASH,
        chainId: "demos",
        payer: PAYER.slice(2),
        payee: PAYEE.slice(2),
        amountOs: AMOUNT_OS,
        blockNumber: BLOCK,
        txRefKind: "demos" as const,
        execution: "executed" as const,
        finality: { model: "bft-final" as const },
      }),
    });
    const sentReadback = await sentBridge(makeSettleRequest("job-sent", {
      priorAttempts: [{ txHash: TX_HASH, chainId: "demos", ok: false }],
    }));
    expect(sentReadback.ok).toBe(true);
    expect(sentReadback.txHash).toBe(TX_HASH);
    expect(sdk.transfer).toHaveBeenCalledTimes(1);
  });

  it("matches the client os-denomination module on active, refusal and signed-content rules", async () => {
    const clientModuleUrl = new URL("../../packages/dacs-client/src/dacs/os-denomination.mjs", import.meta.url).href;
    const clientOsDenom = await import(clientModuleUrl) as typeof coreOsDenom & {
      requireOsDenominationActive: (readNetworkInfo: () => Promise<unknown>) => Promise<unknown>;
    };
    expect(coreOsDenom.OS_DENOMINATION_REQUIRED).toBe(clientOsDenom.OS_DENOMINATION_REQUIRED);
    expect(coreOsDenom.OS_AMOUNT_TEXT.source).toBe(clientOsDenom.OS_AMOUNT_TEXT.source);

    const textSamples: unknown[] = ["0", "1", "1000000000", "01", "-1", "", " 1", 0, 1, 1n, null, undefined];
    for (const sample of textSamples) {
      expect(coreOsDenom.isCanonicalOsText(sample)).toBe(clientOsDenom.isCanonicalOsText(sample));
    }

    const infoSamples: unknown[] = [
      ACTIVE_INFO,
      INACTIVE_INFO,
      null,
      undefined,
      {},
      { forks: {} },
      { forks: { osDenomination: {} } },
      { forks: { osDenomination: { activated: "true" } } },
      { forks: { osDenomination: { activated: 1 } } },
    ];
    for (const info of infoSamples) {
      expect(coreOsDenom.isOsDenominationActive(info)).toBe(clientOsDenom.isOsDenominationActive(info));
      if (coreOsDenom.isOsDenominationActive(info)) {
        expect(coreOsDenom.assertOsDenominationActive(info)).toBe(info);
        expect(clientOsDenom.assertOsDenominationActive(info)).toBe(info);
      } else {
        let coreErr: unknown;
        let clientErr: unknown;
        try { coreOsDenom.assertOsDenominationActive(info); } catch (e) { coreErr = e; }
        try { clientOsDenom.assertOsDenominationActive(info); } catch (e) { clientErr = e; }
        expect((coreErr as { code?: string })?.code).toBe(clientOsDenom.OS_DENOMINATION_REQUIRED);
        expect((clientErr as { code?: string })?.code).toBe(coreOsDenom.OS_DENOMINATION_REQUIRED);
      }
    }

    const cause = new Error("node error");
    const coreRej = await coreOsDenom.readOsActiveNetworkInfo(async () => { throw cause; })
      .then(() => undefined, (e: unknown) => e) as Error & { code?: string; cause?: unknown };
    const clientRej = await clientOsDenom.requireOsDenominationActive(async () => { throw cause; })
      .then(() => undefined, (e: unknown) => e) as Error & { code?: string; cause?: unknown };
    expect(coreRej.code).toBe(clientRej.code);
    expect(coreRej.cause).toBe(cause);
    expect(clientRej.cause).toBe(cause);

    const goodContent = {
      amount: "1000000000",
      transaction_fee: { network_fee: "1000000000", rpc_fee: "0", additional_fee: "0", rpc_address: null },
      gcr_edits: [
        { type: "balance", operation: "remove", amount: "1000000000" },
        { type: "nonce", operation: "add", amount: 1 },
      ],
    };
    const contentSamples: unknown[] = [
      goodContent,
      null,
      { ...goodContent, amount: 1 },
      { ...goodContent, amount: "01" },
      { ...goodContent, transaction_fee: { ...goodContent.transaction_fee, network_fee: 1 } },
      { ...goodContent, transaction_fee: { ...goodContent.transaction_fee, rpc_fee: 0 } },
      { ...goodContent, transaction_fee: { ...goodContent.transaction_fee, additional_fee: 0 } },
      { ...goodContent, gcr_edits: [{ type: "balance", operation: "remove", amount: 1 }] },
      { ...goodContent, gcr_edits: null },
    ];
    for (const content of contentSamples) {
      expect(coreOsDenom.hasCanonicalOsSignedContent(content))
        .toBe(clientOsDenom.hasCanonicalOsSignedContent(content));
    }
  });
});
