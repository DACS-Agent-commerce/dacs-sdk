import { describe, expect, it, vi } from "vitest";
import { sdkTest } from "./vitest.js";
import { prepareSdk } from "./sdk.mjs";
import * as jcs from "../../../src/canonical/jcs.js";
import { peerCode, peerRefusalText } from "../../../src/ingress/v1/index.js";
import { WireError, admitWireJson, isAdmittedValue } from "../../../src/wire/validate.js";

// The shared refusal and the byte bound belong to the Phase 1 revision. test/wire/ordinaryAdmission.test.ts covers an ordinary order.
vi.mock("../../../src/wire/revision.js", () => ({ phaseOneWire: true }));

const NONCE = "ab".repeat(32);
const LONGEST_CODE = "seller_native_evidence_projection_readback_mismatch";
const HASH_ONE = "cd".repeat(32);
const HASH_TWO = "ef".repeat(32);
const LETTER_NONCE = "a".repeat(52);

const SPELLINGS = [
  NONCE,
  NONCE.toUpperCase(),
  Buffer.from(NONCE, "hex").toString("base64"),
  Buffer.from(NONCE, "hex").toString("base64url"),
  NONCE.match(/.{1,8}/g)!.join(" "),
  NONCE.match(/.{1,8}/g)!.join("_"),
  HASH_ONE,
  HASH_TWO,
  LETTER_NONCE,
];

describe("wire ingress consumer", () => {
  it("a refused wire input carries the shared refusal and none of the received text", () => {
    const input = Buffer.from(`{"nonce":"${NONCE}","nonce":"${NONCE}"}`, "utf8");
    let caught: unknown;
    try {
      admitWireJson(input, 65_536, "bad_json");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(WireError);
    const wireError = caught as WireError;
    expect(wireError.code).toBe("bad_json");
    expect(wireError.status).toBe(400);
    expect(wireError.detail).toBe("DUPLICATE-MEMBER");
    expect(wireError.cause).toEqual({
      code: "DUPLICATE-MEMBER",
      cause: "invalid",
      effect: "none",
      next: "stop",
    });
    expect(wireError.message).not.toContain(NONCE);
    expect(wireError.detail).not.toContain(NONCE);
    expect(JSON.stringify(wireError.cause)).not.toContain(NONCE);
  });

  it("admits wire JSON without writing canonical text", () => {
    const spy = vi.spyOn(jcs, "canonicalize");
    try {
      const value = admitWireJson(
        Buffer.from('{"text":"a\\u0301\\u0316","count":2}', "utf8"),
        65_536,
        "bad_json",
      );
      expect(value).toEqual({ text: "a\u0301\u0316", count: 2 });
      expect(Object.isFrozen(value)).toBe(true);
      expect(isAdmittedValue(value)).toBe(true);
      expect(() => admitWireJson(Buffer.from('{"a":1,"a":2}', "utf8"), 65_536, "bad_json")).toThrow(WireError);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    expect(() => admitWireJson(Buffer.from("{}", "utf8"), 0, "bad_json")).toThrow(TypeError);
    expect(() => admitWireJson(Buffer.from("{}", "utf8"), 1_048_577, "bad_json")).toThrow(TypeError);
  });

  describe("a refusal another party wrote", () => {
    it("shows a code of plain words as it is", () => {
      for (const code of ["job_closed", "conflict", "tp1_profile_mismatch", LONGEST_CODE]) {
        expect(peerCode(code)).toBe(code);
      }
      expect(peerCode("a".repeat(51))).toBe("a".repeat(51));
    });

    it("shows one fixed code for anything that could hold a session code or a hash", () => {
      const hostile: unknown[] = [
        ...SPELLINGS,
        ...SPELLINGS.map((value) => `job_closed_${value}`),
        "a".repeat(52),
        "a".repeat(10_000),
        "tp2_profile_mismatch",
        "Job_closed",
        "job__closed",
        "job_closed\n",
        "job_closed\u0000",
        "job_closed\r\n",
        "job_\u001b[31mclosed",
        "job_\ud800closed",
        "\udc00",
        "j\u043eb_closed", // Cyrillic look-alike letter
        "jоb_closed",
        "\u03b1_closed", // Greek look-alike letter
        "",
        "tp1_",
        "_job_closed",
        "job_closed_",
        42,
        null,
        undefined,
        ["job_closed"],
        { get toString() { throw new Error("getter invoked"); } },
        new Proxy({}, { get() { throw new Error("proxy trap invoked"); } }),
      ];
      for (const candidate of hostile) {
        expect(peerCode(candidate)).toBe("seller_refusal_invalid");
      }
    });

    it("shows one fixed sentence with the code", () => {
      expect(peerRefusalText("job_closed")).toBe("the seller refused this request: job_closed");
      expect(peerRefusalText("tp1_profile_mismatch")).toBe("the seller refused this request: tp1_profile_mismatch");
      for (const hostile of [
        NONCE,
        "a".repeat(10_000),
        "job_closed\n",
        "job_\ud800",
        "j\u043eb_closed",
        { toString() { throw new Error("getter invoked"); } } as unknown as string,
      ]) {
        expect(peerRefusalText(hostile)).toBe("the seller refused this request: seller_refusal_invalid");
      }
    });
  });
});

sdkTest("answers the shared wire examples", await prepareSdk("sdk-wire", true));
