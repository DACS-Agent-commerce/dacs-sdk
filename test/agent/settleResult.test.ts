import { describe, expect, expectTypeOf, it } from "vitest";

import {
  hasDefinitiveDemosFailure,
  type DemosFailedRecordProof,
} from "../../src/agent/settlementFailure.js";
import type { DemosFailedRecordProof, SettleResult } from "../../src/index.js";

const TX = "ab".repeat(32);
const PAYER = "c0a58599ceaeba18f9c450133631cce4c45f4dc7a59c8026331504da3a913c2a";
const PAYEE = "706b89f5e2d56498a90bc3a209842b0bd0e22ce06bb4df7c27805e655614e5f1";

const proof = {
  kind: "demos-failed-record" as const,
  txHash: TX,
  nonce: 1,
  blockNumber: 2,
  payer: PAYER,
  payee: PAYEE,
  amountOs: "1000000000",
};

function failure(): Extract<SettleResult, { ok: false }> {
  return {
    ok: false,
    errorClass: "permanent",
    failureProof: proof,
    txHash: TX,
    chainId: "demos",
    payer: PAYER,
    payee: PAYEE,
    blockNumber: 2,
    txRefKind: "demos",
  };
}

describe("SettleResult discriminant", () => {
  it("requires txHash on success and pairs recordFeeOs with networkFeeOs", () => {
    const bare = {
      ok: true as const,
      txHash: TX,
      chainId: "demos",
      payer: PAYER,
      payee: PAYEE,
    } satisfies SettleResult;
    const networkFee = { ...bare, networkFeeOs: "0" } satisfies SettleResult;
    const paired = { ...networkFee, recordFeeOs: "1" } satisfies SettleResult;
    expectTypeOf(bare.txHash).toEqualTypeOf<string>();
    expectTypeOf(networkFee.networkFeeOs).toEqualTypeOf<string>();
    expectTypeOf(paired.recordFeeOs).toEqualTypeOf<string>();
    expect(paired).toMatchObject({ ok: true, networkFeeOs: "0", recordFeeOs: "1" });

    // @ts-expect-error recordFeeOs is sent only with networkFeeOs
    const recordFeeOnly: SettleResult = { ...bare, recordFeeOs: "1" };
    // @ts-expect-error success does not carry failure fields
    const successProof: SettleResult = { ...bare, errorClass: "permanent" };
    void recordFeeOnly;
    void successProof;
  });

  it("keeps failure fields off the success fee pair", () => {
    const failed = failure();
    expectTypeOf(failed.ok).toEqualTypeOf<false>();
    expectTypeOf(failed.errorClass).toEqualTypeOf<"permanent" | undefined>();
    expectTypeOf(failed.failureProof).toEqualTypeOf<DemosFailedRecordProof | undefined>();
    expect(failed.failureProof?.kind).toBe("demos-failed-record");

    // @ts-expect-error networkFeeOs belongs to the ok:true fee pair
    const withFee: SettleResult = {
      ok: false,
      txHash: TX,
      chainId: "demos",
      payer: PAYER,
      payee: PAYEE,
      networkFeeOs: "0",
    };
    void withFee;
  });

  it("narrows the union", () => {
    const read = (result: SettleResult): string => {
      if (result.ok) {
        expectTypeOf(result.txHash).toEqualTypeOf<string>();
        expectTypeOf(result.networkFeeOs).toEqualTypeOf<string | undefined>();
        expectTypeOf(result.errorClass).toEqualTypeOf<undefined>();
        return result.txHash;
      }
      expectTypeOf(result.failureProof).toEqualTypeOf<DemosFailedRecordProof | undefined>();
      expectTypeOf(result.networkFeeOs).toEqualTypeOf<undefined>();
      return result.txHash;
    };
    expect(read(failure())).toBe(TX);
  });
});

describe("hasDefinitiveDemosFailure allowlist", () => {
  it("accepts the failure arm and refuses success-only keys", () => {
    expect(hasDefinitiveDemosFailure(failure(), proof.amountOs, "demos")).toBe(true);
    for (const extra of [
      { finality: { model: "bft-final" } },
      { txRef: TX },
      { finalityObservedAt: 1 },
      { x402Receipt: {} },
      { networkFeeOs: "0" },
      { recordFeeOs: "0" },
      { networkFeeOs: "0", recordFeeOs: "1" },
    ]) {
      expect(hasDefinitiveDemosFailure(
        { ...failure(), ...extra },
        proof.amountOs,
        "demos",
      )).toBe(false);
    }
  });
});
