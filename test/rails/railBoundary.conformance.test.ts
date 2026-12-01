import { describe, expect, test, vi } from "vitest";

import { assertNever } from "../../src/assertNever.js";
import { hasDefinitiveDemosFailure } from "../../src/agent/settlementFailure.js";
import { assertPositiveAmount } from "../../src/canonical/index.js";
import type {
  SettleResult,
  VerificationDecision,
  VerifyResult,
} from "../../src/index.js";
import {
  advanceAp2Settlement,
  createInMemoryAp2BindingStore,
  type AdvanceAp2SettlementInput,
  type Ap2MandateVerifier,
  type Ap2ProviderAdapter,
} from "../../src/rails/ap2.js";
import {
  evmErc20SettleCore,
  type EvmTransferClient,
} from "../../src/rails/evmErc20.js";
import {
  verifyEvmTransferFinality,
  type EvmTransferFinalityClient,
} from "../../src/rails/evmTransferFinality.js";
import {
  payD402SettleCore,
  termsMatchD402,
  type D402ClientLike,
} from "../../src/rails/payD402.js";
import {
  payDemSettleCore,
  type DemosNativeClient,
} from "../../src/rails/payDem.js";
import { createSolanaSplSettlementIntent } from "../../src/rails/solanaSpl.js";
import {
  termsMatch,
  x402SettleCore,
  type X402ClientLike,
  type X402SettleCoreDeps,
} from "../../src/rails/x402.js";

const EVM = "0x1111111111111111111111111111111111111111";
const OTHER_EVM = "0x2222222222222222222222222222222222222222";
const TOKEN = "0x3333333333333333333333333333333333333333";
const PAYER = "ab".repeat(32);
const PAYEE = "cd".repeat(32);
const TX = "ef".repeat(32);

type FailureHasNoFinality =
  Extract<SettleResult, { ok: false }>["finality"] extends never | undefined
    ? true
    : false;
type SuccessHasNoErrorClass =
  Extract<SettleResult, { ok: true }>["errorClass"] extends never | undefined
    ? true
    : false;
type DecisionsCovered =
  Exclude<VerificationDecision, VerifyResult["decision"]> extends never
    ? true
    : false;

function settleArm(result: SettleResult): "settled" | "unsettled" {
  switch (result.ok) {
    case true:
      return "settled";
    case false:
      return "unsettled";
    default:
      return assertNever(result, "settle result");
  }
}

function verifyArm(result: VerifyResult): VerificationDecision {
  switch (result.decision) {
    case "pass":
    case "fail":
    case "indeterminate":
    case "error":
      return result.decision;
    default:
      return assertNever(result, "verify result");
  }
}

describe("settlement and verification discriminants", () => {
  test("success and failure arms stay closed", () => {
    const failureFinality: FailureHasNoFinality = true;
    const successError: SuccessHasNoErrorClass = true;
    const decisions: DecisionsCovered = true;
    expect(failureFinality && successError && decisions).toBe(true);

    const settled: SettleResult = {
      ok: true,
      txHash: `0x${TX}`,
      chainId: "eip155:1",
      payer: EVM,
      payee: OTHER_EVM,
    };
    const unsettled: SettleResult = {
      ok: false,
      txHash: "",
      chainId: "eip155:1",
      payer: EVM,
      payee: OTHER_EVM,
    };
    expect(settleArm(settled)).toBe("settled");
    expect(settleArm(unsettled)).toBe("unsettled");
    expect(settled.ok ? settled.finality : unsettled.failureProof).toBeUndefined();
    expect(unsettled.ok ? undefined : unsettled.errorClass).toBeUndefined();

    const verified = {
      resultVersion: "1",
      scheme: "key",
      identifier: "a".repeat(64),
      recipeVersion: 1,
      method: "self-signed",
      decision: "pass",
      reason: "ok",
      attestation: {
        anchor: { kind: "storage-program", locator: "stor" },
        contentHash: "b".repeat(64),
      },
      fetchedAt: 1,
      verifiedAt: 2,
      signature: {
        algorithm: "ed25519",
        signer: `key:${"c".repeat(64)}`,
        value: "aa",
      },
    } as const satisfies VerifyResult;
    expect(verifyArm(verified)).toBe("pass");
  });
});

describe("x402 boundary", () => {
  const expected = {
    network: "eip155:84532",
    recipientEvm: EVM,
    amount: "1000000",
    asset: TOKEN,
  };

  test.each([
    ["zero", "0"],
    ["negative", "-1"],
    ["non-integer", "1.5"],
  ])("rejects a %s offered amount", (_label, amount) => {
    expect(termsMatch(expected, {
      network: expected.network,
      payTo: EVM,
      amount,
      asset: TOKEN,
    })).toMatchObject({ ok: false, reason: expect.stringMatching(/positive base-unit/) });
  });

  test("rejects a zero amount that both sides share", () => {
    expect(termsMatch(
      { ...expected, amount: "0" },
      { network: expected.network, payTo: EVM, amount: "0", asset: TOKEN },
    ).ok).toBe(false);
  });

  test.each([
    ["chain", { network: "eip155:1" }],
    ["recipient", { payTo: OTHER_EVM }],
    ["currency asset", { asset: OTHER_EVM }],
  ])("rejects a mismatched %s", (_label, override) => {
    expect(termsMatch(expected, {
      network: expected.network,
      payTo: EVM,
      amount: expected.amount,
      asset: TOKEN,
      ...override,
    }).ok).toBe(false);
  });

  test("rejects a non-positive negotiated amount before any payment client call", async () => {
    const createPaymentPayload = vi.fn();
    const deps: X402SettleCoreDeps = {
      client: {
        getPaymentRequiredResponse: () => ({ accepts: [] }),
        createPaymentPayload,
        encodePaymentSignatureHeader: () => ({}),
        getPaymentSettleResponse: () => undefined,
      } satisfies X402ClientLike,
      payerAddress: OTHER_EVM,
      assertFinalityContext: async () => undefined,
      authenticateTransfer: async () => {
        throw new Error("finality");
      },
    };
    await expect(x402SettleCore({
      paywallUrl: "https://seller.example/item",
      network: "eip155:84532",
      recipientEvm: EVM,
      amount: "0",
      finalityBlocks: 1,
      asset: TOKEN,
    }, deps)).rejects.toThrow(/amount must be positive/);
    expect(createPaymentPayload).not.toHaveBeenCalled();
  });
});

describe("pay-d402 boundary", () => {
  const expected = { recipient: "demos1recipient", amount: "1500000000" };

  test.each(["0", "-5"])("rejects offered amount %s", (amount) => {
    expect(termsMatchD402(expected, { recipient: expected.recipient, amount }).ok).toBe(false);
  });

  test("rejects a recipient mismatch", () => {
    expect(termsMatchD402(expected, {
      recipient: "demos1other",
      amount: expected.amount,
    })).toMatchObject({ ok: false, reason: expect.stringMatching(/recipient mismatch/) });
  });

  test("reports success without a transaction hash as not settled", async () => {
    const settle = vi.fn(async () => ({ success: true, hash: "   " }));
    const client: D402ClientLike = {
      createPayment: async () => ({ built: true }),
      settle,
    };
    const fetchImpl = (async () => ({
      status: 402,
      json: async () => ({
        recipient: expected.recipient,
        amount: expected.amount,
        resourceId: "resource-1",
      }),
    })) as unknown as typeof fetch;
    const result = await payD402SettleCore({
      paywallUrl: "https://seller.example/d402",
      recipient: expected.recipient,
      amount: expected.amount,
      network: "demos",
    }, { client, fetchImpl, payerAddress: "demos1payer" });
    expect(result.ok).toBe(false);
    expect(result.txHash).toBe("");
    expect(settleArm(result)).toBe("unsettled");
  });
});

describe("evm-erc20 boundary", () => {
  const client = (chainId = 84532): EvmTransferClient => ({
    address: OTHER_EVM,
    transfer: vi.fn(async () => `0x${"ab".repeat(32)}`),
    finalityClient: {
      getChainId: async () => chainId,
      waitForTransactionReceipt: async () => ({}),
      getTransactionReceipt: async () => ({}),
      getBlock: async () => ({}),
    },
  });

  test.each(["0", "-1"])("rejects amount %s before transfer", async (amount) => {
    const rail = client();
    await expect(evmErc20SettleCore({
      network: "eip155:84532",
      tokenAddress: TOKEN,
      recipientEvm: EVM,
      amount,
      finalityBlocks: 1,
    }, rail)).rejects.toThrow(/amount must be > 0/);
    expect(rail.transfer).not.toHaveBeenCalled();
  });

  test("rejects an RPC chain that does not match the negotiated network", async () => {
    const rail = client(1);
    await expect(evmErc20SettleCore({
      network: "eip155:84532",
      tokenAddress: TOKEN,
      recipientEvm: EVM,
      amount: "1",
      finalityBlocks: 1,
    }, rail)).rejects.toThrow(/chain id does not match/);
    expect(rail.transfer).not.toHaveBeenCalled();
  });
});

describe("evm finality boundary", () => {
  const request = {
    chainId: 84532,
    transactionHash: `0x${"ab".repeat(32)}`,
    tokenAddress: TOKEN,
    payerAddress: OTHER_EVM,
    payeeAddress: EVM,
    amount: 1n,
    minimumConfirmations: 1,
  };
  const reader = (
    over: Partial<EvmTransferFinalityClient> = {},
  ): EvmTransferFinalityClient => ({
    getChainId: async () => 84532,
    waitForTransactionReceipt: async () => ({}),
    getTransactionReceipt: async () => ({ status: "not-a-receipt" }),
    getBlock: async () => ({}),
    ...over,
  });

  test("rejects a non-positive amount", async () => {
    await expect(verifyEvmTransferFinality({ ...request, amount: 0n }, reader()))
      .rejects.toThrow(/amount must be positive/);
    await expect(verifyEvmTransferFinality({ ...request, amount: -1n }, reader()))
      .rejects.toThrow(/amount must be positive/);
  });

  test("rejects a missing transaction hash", async () => {
    await expect(verifyEvmTransferFinality({ ...request, transactionHash: "" }, reader()))
      .rejects.toThrow(/transaction hash/);
  });

  test("rejects a mismatched chain before reading a receipt", async () => {
    const getTransactionReceipt = vi.fn();
    await expect(verifyEvmTransferFinality(request, reader({
      getChainId: async () => 1,
      getTransactionReceipt,
    }))).rejects.toThrow(/chain id does not match/);
    expect(getTransactionReceipt).not.toHaveBeenCalled();
  });

  test("rejects a malformed receipt", async () => {
    await expect(verifyEvmTransferFinality(request, reader()))
      .rejects.toThrow(/receipt is malformed/);
  });
});

describe("pay-dem boundary", () => {
  const client = (
    transfer: DemosNativeClient["transfer"],
  ): DemosNativeClient => ({
    address: PAYER,
    transfer,
  });

  test.each(["0", "-1"])("rejects amount %s before transfer", async (amount) => {
    const transfer = vi.fn();
    await expect(payDemSettleCore({
      recipient: PAYEE,
      amount,
      network: "demos",
    }, client(transfer))).rejects.toThrow(/amount/);
    expect(transfer).not.toHaveBeenCalled();
  });

  test("refuses a hashless transfer that lacks an SDK record verdict", async () => {
    await expect(payDemSettleCore({
      recipient: PAYEE,
      amount: "1",
      network: "demos",
    }, client(async () => ({
      ok: true,
      hash: "",
      state: "included",
      execution: "executed",
    })))).rejects.toThrow(/SDK-owned record-verifying/);
  });
});

describe("pay-dem failure proof boundary", () => {
  const proof = {
    kind: "demos-failed-record" as const,
    txHash: TX,
    nonce: 1,
    blockNumber: 4,
    payer: PAYER,
    payee: PAYEE,
    amountOs: "10",
  };
  const failure = {
    ok: false as const,
    txHash: TX,
    chainId: "demos",
    payer: PAYER,
    payee: PAYEE,
    errorClass: "permanent" as const,
    failureProof: proof,
    blockNumber: 4,
    txRefKind: "demos" as const,
  };

  test("accepts only a bound proof", () => {
    expect(hasDefinitiveDemosFailure(failure, "10", "demos")).toBe(true);
  });

  test.each([
    ["missing hash", { txHash: "" }],
    ["mismatched chain", { chainId: "eip155:1" }],
    ["mismatched recipient", { payee: "11".repeat(32) }],
    ["malformed proof", { failureProof: { ...proof, kind: "not-a-proof" } }],
  ])("rejects a %s", (_label, override) => {
    expect(hasDefinitiveDemosFailure({ ...failure, ...override }, "10", "demos")).toBe(false);
  });

  test("rejects a zero or mismatched proof amount", () => {
    expect(hasDefinitiveDemosFailure({
      ...failure,
      failureProof: { ...proof, amountOs: "0" },
    }, "0", "demos")).toBe(false);
    expect(hasDefinitiveDemosFailure(failure, "11", "demos")).toBe(false);
  });
});

describe("solana-spl boundary", () => {
  const authority = {
    jobId: "job-solana-boundary",
    phaseIndex: 0,
    railId: "solana-devnet-usdc",
    railDescriptorHash: "a".repeat(64),
    agreementHash: "b".repeat(64),
    assetKind: "spl" as const,
    cluster: "devnet" as const,
    payer: "1".repeat(32),
    payee: `${"1".repeat(31)}2`,
    mint: `${"1".repeat(31)}3`,
    assetSymbol: "USDC",
    amount: "1.25",
    currency: "USDC",
    tokenDecimals: 6,
  };

  test("rejects a zero amount", () => {
    expect(() => createSolanaSplSettlementIntent({ ...authority, amount: "0" }))
      .toThrow(/amount/);
  });

  test("rejects a negative amount before base-unit conversion", () => {
    expect(() => createSolanaSplSettlementIntent({ ...authority, amount: "-1" }))
      .toThrow(/invalid decimal/);
  });

  test("rejects a currency that does not match the rail asset", () => {
    expect(() => createSolanaSplSettlementIntent({ ...authority, currency: "SOL" }))
      .toThrow(/currency/);
  });

  test("rejects a cluster outside the closed set", () => {
    expect(() => createSolanaSplSettlementIntent({
      ...authority,
      cluster: "localnet" as "devnet",
    })).toThrow(/cluster/);
  });
});

describe("pay-ap2 boundary", () => {
  const checkoutJws =
    "eyJhbGciOiJFUzI1NiIsInR5cCI6IkpXVCJ9." +
    "eyJjaGVja291dF9pZCI6ImNoZWNrb3V0LTEyMyIsImN1cnJlbmN5IjoiVVNEIiwidG90YWwiOiIxMC4wMCJ9." +
    "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyAhIiMkJSYnKCkqKywtLi8wMTIzNDU2Nzg5Ojs8PT4_QA";
  const transactionId = "rtXpY7wp4o7vknuw0ZaOpynbfydEGvpoFkFUiRFpYJU";

  function verifier(
    payment: Partial<{ payee: string; amount: string; currency: string }> = {},
  ): Ap2MandateVerifier<object, object> {
    return {
      async verifyCheckoutMandate() {
        return {
          disposition: "verified",
          mandate: {
            checkoutJws,
            algorithm: "ES256",
            signatureGeneration: "non-deterministic",
          },
        };
      },
      async verifyPaymentMandate() {
        return {
          disposition: "verified",
          mandate: {
            transactionId,
            mandateId: "mandate-1",
            payee: "merchant-1",
            amount: "10.00",
            currency: "USD",
            paymentInstrumentId: "pm_card_visa",
            ...payment,
          },
        };
      },
    };
  }

  function input(
    expected: { payee: string; amount: string; currency: string },
    payment?: Partial<{ payee: string; amount: string; currency: string }>,
  ): AdvanceAp2SettlementInput<object, object> & { provider: Ap2ProviderAdapter } {
    const submit = vi.fn(async () => ({ disposition: "accepted" as const, providerRef: "p" }));
    return {
      jobId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      phaseIndex: 1,
      agreementHash: "a".repeat(64),
      protocolVersion: "0.2",
      expected,
      checkoutMandate: { kind: "CheckoutMandate" },
      paymentMandate: { kind: "PaymentMandate" },
      owner: "worker-a",
      verifier: verifier(payment),
      provider: {
        capabilities: {
          createCredential: true,
          statusOnlyCredential: true,
          credentialsDistinct: true,
          createCredentialRelayed: false,
          providerMetadataWritable: true,
          providerMetadataReadable: true,
          providerIdempotencyKeys: true,
        },
        submit,
        async readAttestedStatus() {
          throw new Error("status");
        },
      },
      store: createInMemoryAp2BindingStore(),
      now: () => 1_000,
      leaseDurationMs: 100,
    };
  }

  test.each(["0", "-1"])("rejects expected amount %s before provider submit", async (amount) => {
    const request = input({ payee: "merchant-1", amount, currency: "USD" });
    await expect(advanceAp2Settlement(request)).resolves.toMatchObject({
      status: "failed",
    });
    expect(request.provider.submit).not.toHaveBeenCalled();
  });

  test.each([
    ["recipient", { payee: "merchant-2" }, { payee: "merchant-1", amount: "10", currency: "USD" }],
    ["currency", { currency: "EUR" }, { payee: "merchant-1", amount: "10", currency: "USD" }],
  ] as const)("rejects a mismatched %s before provider submit", async (_label, payment, expected) => {
    const request = input(expected, payment);
    await expect(advanceAp2Settlement(request)).resolves.toMatchObject({
      status: "failed",
      reason: "ap2-payment-mandate-terms-mismatch",
    });
    expect(request.provider.submit).not.toHaveBeenCalled();
  });

  test("assertPositiveAmount rejects zero and signed amounts", () => {
    expect(() => assertPositiveAmount("0")).toThrow(/MUST be > 0/);
    expect(() => assertPositiveAmount("-1")).toThrow(/invalid decimal/);
  });
});
