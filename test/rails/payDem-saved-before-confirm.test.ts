/** The pay-dem rail hands a signed transfer to its journal before the node gets it. */
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  createIdempotencyStore,
  createInMemorySettlementLog,
} from "../../src/rails/idempotency.js";
import {
  createPayDemRail,
  payDemSettle,
  type PayDemPreparedTransfer,
} from "../../src/rails/payDem.js";
import { nativeSendEdits } from "../support/payDemEdits.js";

const PAYER = `0x${"ab".repeat(32)}`;
const PAYEE = `0x${"cd".repeat(32)}`;
const TX_HASH = "12".repeat(32);
const NONCE = 7;
const AMOUNT_OS = "1000000000";
const MAX_TOTAL_DEBIT_OS = 2_000_000_000n;
const BLOCK = 42;

interface SignedTransfer {
  hash: string;
  content: Record<string, unknown>;
}

const sdk = vi.hoisted(() => ({
  transfer: vi.fn(),
  confirm: vi.fn(),
  broadcast: vi.fn(),
  getNetworkInfo: vi.fn(),
  nodeCall: vi.fn(),
  order: [] as string[],
}));

vi.mock("@kynesyslabs/demosdk/websdk", () => ({
  Demos: class MockDemos {
    _doPost = vi.fn();
    readonly tx = { confirm: sdk.confirm };
    readonly broadcast = sdk.broadcast;
    readonly connect = async () => undefined;
    readonly connectWallet = async () => undefined;
    readonly getNetworkInfo = sdk.getNetworkInfo;
    readonly nodeCall = sdk.nodeCall;
    readonly transfer = sdk.transfer;
    readonly waitForNonce = async () => undefined;

    getAddress(): string {
      return PAYER;
    }
  },
}));

function signedTransfer(to = PAYEE): SignedTransfer {
  return {
    hash: TX_HASH,
    content: {
      type: "native",
      from: PAYER,
      to,
      amount: AMOUNT_OS,
      nonce: NONCE,
      data: ["native", { nativeOperation: "send", args: [to, AMOUNT_OS] }],
      gcr_edits: nativeSendEdits({ payer: PAYER, payee: to, amount: AMOUNT_OS, gas: "1000000000" }),
    },
  };
}

/** The transfer as the node records it, with a 1 DEM gas burn. */
function recorded(gas = "1000000000"): SignedTransfer {
  const signed = signedTransfer();
  return {
    ...signed,
    content: {
      ...signed.content,
      transaction_fee: { network_fee: gas, rpc_fee: "0", additional_fee: "0" },
      gcr_edits: nativeSendEdits({ payer: PAYER, payee: PAYEE, amount: AMOUNT_OS, gas }),
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  sdk.order.length = 0;
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({
    result: 200,
    response: { ...recorded(), status: "confirmed", blockNumber: BLOCK },
  })));
  sdk.getNetworkInfo.mockResolvedValue({ forks: { osDenomination: { activated: true } } });
  sdk.nodeCall.mockResolvedValue({ state: "included", blockNumber: BLOCK });
  sdk.transfer.mockImplementation(async () => {
    sdk.order.push("sign");
    return signedTransfer();
  });
  sdk.confirm.mockImplementation(async () => {
    sdk.order.push("confirm");
    return { response: { data: { valid: true, transaction: recorded() } } };
  });
  sdk.broadcast.mockImplementation(async () => {
    sdk.order.push("broadcast");
    return { response: { hash: TX_HASH } };
  });
});

const rail = (
  journalPreparedTransfer?: (transfer: Readonly<PayDemPreparedTransfer>) => Promise<void>,
  rpc = "https://node.test",
) =>
  createPayDemRail({
    rpc,
    secret: "test-secret",
    maxTotalDebitOs: MAX_TOTAL_DEBIT_OS,
    transactionRecordTimeoutMs: 500,
    ...(journalPreparedTransfer === undefined ? {} : { journalPreparedTransfer }),
  });

describe("a pay-dem transfer is saved before the node confirms it", () => {
  it("journals hash, nonce, parties, amount and maximum before confirm, and checks both fences", async () => {
    const journal = vi.fn(async () => {
      sdk.order.push("journal");
    });
    const settled = (await rail()).settle({
      recipient: PAYEE,
      amount: AMOUNT_OS,
      journalPreparedTransfer: journal,
      assertCurrentBeforeBroadcast: async () => {
        sdk.order.push("before-broadcast");
      },
    }, {
      owner: "payment-worker",
      generation: 1,
      settlementKey: "pay-dem:job:0",
      bindingHash: "ab".repeat(32),
      assertCurrent: async () => {
        sdk.order.push("fence");
      },
    });

    await expect(settled).resolves.toMatchObject({ ok: true, txHash: TX_HASH });
    expect(sdk.order).toEqual([
      "fence", "sign", "journal", "fence", "confirm", "before-broadcast", "fence", "broadcast",
    ]);
    // The fee is known only once the node has confirmed the transfer.
    expect(journal.mock.calls).toEqual([[{
      txHash: TX_HASH,
      nonce: NONCE,
      payer: PAYER.slice(2),
      payee: PAYEE.slice(2),
      amountOs: AMOUNT_OS,
      denomination: "os",
      network: "demos",
      maxTotalDebitOs: MAX_TOTAL_DEBIT_OS.toString(),
    }]]);
  });

  it("gives the node nothing when the journal fails", async () => {
    const payment = await rail(async () => {
      throw new Error("journal-fsync-failed");
    });
    await expect(payment.settle({ recipient: PAYEE, amount: AMOUNT_OS })).rejects.toThrow(/journal-fsync-failed/);
    expect(sdk.order).toEqual(["sign"]);
  });

  it("gives the node nothing when the settlement is taken over after the save", async () => {
    let assertions = 0;
    const payment = await rail(async () => undefined);
    await expect(payment.settle({ recipient: PAYEE, amount: AMOUNT_OS }, {
      owner: "payment-worker",
      generation: 1,
      settlementKey: "pay-dem:job:0",
      bindingHash: "ab".repeat(32),
      assertCurrent: async () => {
        assertions += 1;
        if (assertions === 2) throw new Error("generation superseded");
      },
    })).rejects.toThrow(/generation superseded/);
    expect(sdk.order).toEqual(["sign"]);
  });

  it.each([
    { fault: "a body for another payee", arrange: () => sdk.transfer.mockResolvedValue(signedTransfer(`0x${"ef".repeat(32)}`)), refusal: /do not bind the requested native transfer/ },
    { fault: "a signed debit over the maximum", arrange: () => sdk.transfer.mockResolvedValue(recorded("1000000001")), refusal: /signed transaction exceeds maxTotalDebitOs/ },
    { fault: "a signed debit it cannot read", arrange: () => sdk.transfer.mockImplementation(async () => {
      const { gcr_edits: edits, ...content } = signedTransfer().content;
      void edits;
      return { hash: TX_HASH, content };
    }), refusal: /shows no readable debit/ },
    { fault: "an unknown denomination fork state", arrange: () => sdk.getNetworkInfo.mockResolvedValue({}), refusal: /fork state is unavailable/ },
    { fault: "an unavailable fork read", arrange: () => sdk.getNetworkInfo.mockRejectedValue(new Error("network read failed")), refusal: /network read failed/ },
  ])("refuses $fault before the save and before confirm", async ({ arrange, refusal }) => {
    arrange();
    const journal = vi.fn(async () => undefined);
    await expect((await rail(journal)).settle({ recipient: PAYEE, amount: AMOUNT_OS })).rejects.toThrow(refusal);
    expect(journal).not.toHaveBeenCalled();
    expect(sdk.confirm).not.toHaveBeenCalled();
  });

  it.each([
    { answer: "throws", confirm: async () => { throw new Error("connection reset"); }, reason: /connection reset/ },
    { answer: "says no", confirm: async () => ({ response: { data: { valid: false } } }), reason: /no stable transaction body/ },
    {
      answer: "confirms a debit over the maximum",
      confirm: async () => ({ response: { data: { valid: true, transaction: recorded("1000000001") } } }),
      reason: /exceeds maxTotalDebitOs/,
    },
  ])("names the saved transfer when confirm $answer, and does not broadcast", async ({ confirm, reason }) => {
    sdk.confirm.mockImplementation(confirm);
    const journal = vi.fn(async () => undefined);
    const error = await (await rail(journal)).settle({ recipient: PAYEE, amount: AMOUNT_OS })
      .then(() => undefined, (caught: unknown) => caught) as Error;
    expect(error.message).toMatch(reason);
    expect(error.message).toMatch(new RegExp(`${TX_HASH} \\(nonce ${NONCE}\\) may have been sent`));
    expect(journal).toHaveBeenCalledTimes(1);
    expect(sdk.broadcast).not.toHaveBeenCalled();
  });

  it.each<{ lost: string; arrange: () => unknown; stop?: () => Promise<void> }>([
    { lost: "the confirmation's answer", arrange: () => sdk.confirm.mockRejectedValueOnce(new Error("connection reset")) },
    { lost: "the check before the broadcast", arrange: () => undefined, stop: async () => { throw new Error("stopped") } },
  ])("signs nothing new for the payer after $lost failed, until the node shows the transfer", async ({ lost, arrange, stop }) => {
    const rpc = `https://node.test/${encodeURIComponent(lost)}`;
    const journal = vi.fn(async () => undefined);
    const answer = globalThis.fetch;
    let silent = false;
    vi.stubGlobal("fetch", async (...request: Parameters<typeof fetch>) => {
      if (silent) throw new Error("no answer");
      return answer(...request);
    });
    arrange();
    await expect((await rail(journal, rpc)).settle({
      recipient: PAYEE, amount: AMOUNT_OS, ...(stop === undefined ? {} : { assertCurrentBeforeBroadcast: stop }),
    })).rejects.toThrow();
    expect(sdk.transfer).toHaveBeenCalledTimes(1);

    silent = true;
    // Another rail for the same payer, as after a new `createPayDemRail`.
    const second = await rail(journal, rpc);
    await expect(second.settle({ recipient: PAYEE, amount: AMOUNT_OS }))
      .rejects.toThrow(new RegExp(`earlier transfer ${TX_HASH}.*nothing was signed or broadcast`));
    expect(sdk.transfer).toHaveBeenCalledTimes(1);
    expect(journal).toHaveBeenCalledTimes(1);

    silent = false;
    await expect(second.settle({ recipient: PAYEE, amount: AMOUNT_OS })).resolves.toMatchObject({ ok: true });
    expect(sdk.transfer).toHaveBeenCalledTimes(2);
  });

  it.each([
    { shown: "a failed status and a failed record of the transfer", record: { status: "failed" }, signsAgain: true },
    { shown: "a failed status and a confirmed record", record: { status: "confirmed" }, signsAgain: false },
    { shown: "a failed status and a failed record at another block", record: { status: "failed", blockNumber: BLOCK + 1 }, signsAgain: false },
    { shown: "a failed status and no record", record: null, signsAgain: false },
  ])("after a lost answer and $shown, signs the payer's next transfer: $signsAgain", async ({ shown, record, signsAgain }) => {
    const rpc = `https://node.test/${encodeURIComponent(shown)}`;
    const journal = vi.fn(async () => undefined);
    sdk.confirm.mockRejectedValueOnce(new Error("connection reset"));
    await expect((await rail(journal, rpc)).settle({ recipient: PAYEE, amount: AMOUNT_OS })).rejects.toThrow(/connection reset/);

    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({
      result: 200, response: record === null ? null : { ...recorded(), blockNumber: BLOCK, ...record },
    })));
    sdk.nodeCall.mockResolvedValueOnce({ state: "failed", blockNumber: BLOCK });
    const next = (await rail(journal, rpc)).settle({ recipient: PAYEE, amount: AMOUNT_OS });
    if (!signsAgain) {
      await expect(next).rejects.toThrow(new RegExp(`earlier transfer ${TX_HASH}.*nothing was signed or broadcast`));
      expect(sdk.transfer).toHaveBeenCalledTimes(1);
      return;
    }
    await next;
    expect(sdk.transfer).toHaveBeenCalledTimes(2);
  });

  it("refuses a payment that nothing saves, before it is signed", async () => {
    await expect((await rail()).settle({ recipient: PAYEE, amount: AMOUNT_OS }))
      .rejects.toMatchObject({ code: "settlement.unjournaled_rail" });
    expect(sdk.order).toEqual([]);
  });

  it("does not sign the same payment again after confirm failed, also after a restart", async () => {
    sdk.confirm.mockRejectedValue(new Error("connection reset"));
    const log = createInMemorySettlementLog();
    const request = {
      rail: "pay-dem", phase: "pay-dem", amount: "1", asset: "DEM",
      payee: `did:demos:agent:${PAYEE.slice(2)}`, expectedPayee: PAYEE,
      jobId: "confirm-failed", phaseIndex: 0,
    } as const;
    const settle = async () => payDemSettle(
      await rail(async () => undefined), {}, { store: createIdempotencyStore(log) },
    )(request);

    await expect(settle()).rejects.toThrow(/connection reset/);
    await expect(settle()).rejects.toThrow();
    expect(sdk.transfer).toHaveBeenCalledTimes(1);
    expect(sdk.broadcast).not.toHaveBeenCalled();
  });
});
