import * as wireValidate from "../../src/wire/validate.js";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canonicalize } from "../../src/canonical/jcs.js";
import { RawJsonAdmissionError } from "../../src/canonical/rawJson.js";
import { ed25519Sign, privateKeyFromSeed, publicKeyFromSeed, rawPublicKey } from "../../src/crypto/ed25519.js";
import { DacsError, faultCategory } from "../../src/errors.js";
import * as wire from "../../src/wire/index.js";

// The build switch: off is an ordinary build, on is a two-sided one.
const build = vi.hoisted(() => ({ twoSided: false }));
vi.mock("../../src/wire/revision.js", () => ({ get phaseOneWire() { return build.twoSided; } }));
afterEach(() => { build.twoSided = false; });

interface RawVector {
  name: string;
  rawUtf8Text?: string;
  rawHex?: string;
  expected: "accept" | "reject";
  expectedErrorCode?: string;
  canonicalUtf8Hex?: string;
}
const { vectors } = JSON.parse(readFileSync(new URL(
  "../fixtures/standard-next/raw-json-profile-v0.1.json", import.meta.url,
), "utf8")) as { vectors: RawVector[] };
const admit = (bytes: Uint8Array, maxBytes = 65_536) => wire.admitWireJson(bytes, maxBytes, "bad_json");

function refusal(action: () => unknown): wire.WireError {
  try { action(); } catch (error) {
    expect(error).toBeInstanceOf(wire.WireError);
    return error as wire.WireError;
  }
  throw new Error("expected a wire refusal");
}

describe("wire CF-5 admission", () => {
  // Byte-exact Standard corpus, including CF-1 normalization after admission.
  for (const vector of vectors) {
    it(vector.name, () => {
      const bytes = vector.rawHex === undefined
        ? Buffer.from(vector.rawUtf8Text ?? "", "utf8") : Buffer.from(vector.rawHex, "hex");
      if (vector.expected === "reject") {
        expect(refusal(() => admit(bytes))).toMatchObject({
          code: "bad_json", status: 400, detail: vector.expectedErrorCode,
          cause: { name: "RawJsonAdmissionError", code: vector.expectedErrorCode },
        });
        build.twoSided = true;
        expect(refusal(() => admit(bytes))).toMatchObject({
          code: "bad_json", status: 400, detail: vector.expectedErrorCode,
          cause: { code: vector.expectedErrorCode, cause: "invalid", effect: "none", next: "stop" },
        });
      } else {
        expect(Buffer.from(canonicalize(admit(bytes))).toString("hex")).toBe(vector.canonicalUtf8Hex);
      }
    });
  }

  it("enforces the byte budget on the exact received view", () => {
    const wrapped = Buffer.from("xnullx");
    expect(admit(wrapped.subarray(1, 5), 4)).toBeNull();
    expect(refusal(() => admit(wrapped.subarray(1, 5), 3))).toMatchObject({ detail: "BYTE-LIMIT-EXCEEDED" });
  });

  it("preserves the admission stage and original error", () => {
    const error = refusal(() => admit(Buffer.from('{"x":1,"x":2}')));
    expect(error.cause).toBeInstanceOf(RawJsonAdmissionError);
    expect(error.cause).toMatchObject({ stage: "profile", code: "DUPLICATE-MEMBER" });
  });

  it("limits combining marks and the byte budget only in a two-sided build", () => {
    const text = Buffer.from(JSON.stringify({ ["a" + "\u0315".repeat(31)]: "a" + "\u0315".repeat(31) }));
    expect(admit(text, 2_000_000)).toEqual(JSON.parse(text.toString()));
    build.twoSided = true;
    expect(refusal(() => admit(text))).toMatchObject({ cause: { code: "canonical.combining_mark_limit" } });
    expect(() => admit(text, 2_000_000)).toThrow(TypeError);
  });

  describe("in a two-sided build", () => {
  beforeEach(() => { build.twoSided = true; });
  it.each([
    ["wire_json_rejected", 401], ["explicit_resume_invalid", 401], ["bad_json", 400], ["response_json_rejected", 502],
    ["discovery_json_rejected", 502], ["wire_artifact_rejected", 500], ["peer_delegation_invalid", 401],
  ] as const)("refuses 31 combining marks in a row as %s with status %i", (code, status) => {
    const text = (count: number) => Buffer.from(JSON.stringify({ list: [{ note: "a" + "\u0315".repeat(count) }] }));
    expect(refusal(() => wire.admitWireJson(text(31), 65_536, code, status)))
      .toMatchObject({ code, status, cause: { code: "canonical.combining_mark_limit" } });
    expect(wire.admitWireJson(text(30), 65_536, code, status)).toEqual(JSON.parse(text(30).toString()));
  });

  it("applies the combining mark limit to member names at every level", () => {
    const named = (count: number) => Buffer.from(JSON.stringify({ list: [{ ["a" + "\u0315".repeat(count)]: "ok" }] }));
    expect(refusal(() => admit(named(31)))).toMatchObject({ code: "bad_json", status: 400, cause: { code: "canonical.combining_mark_limit" } });
    expect(admit(named(30))).toEqual(JSON.parse(named(30).toString()));
  });
  });

  it("only byte admission can grant the recursively frozen admission marker", () => {
    const value = admit(Buffer.from('{"child":[{"x":1}]}')) as { child: { x: number }[] };
    for (const item of [value, value.child, value.child[0]]) {
      expect(wireValidate.isAdmittedValue(item)).toBe(true);
      expect(Object.isFrozen(item)).toBe(true);
    }
    expect(wireValidate.isAdmittedValue({ child: [{ x: 1 }] })).toBe(false);
    expect(wireValidate.isAdmittedValue(JSON.parse(JSON.stringify(value)))).toBe(false);
    expect(wireValidate.isAdmittedValue(Object.freeze({ x: 1 }))).toBe(false);
    expect(wireValidate.isAdmittedValue(null)).toBe(false);
    expect("sealAdmitted" in wire).toBe(false);
  });
});

it("ownership takes an independent normalized snapshot", () => {
  const input = { child: { text: "e\u0301" }, absent: undefined };
  const copy = wireValidate.ownedConfig(input, "invalid");
  input.child.text = "changed";
  expect(copy).toEqual({ child: { text: "é" } });
  expect(wireValidate.ownedArtifact(Object.freeze({ value: 1 }), "invalid")).toEqual({ value: 1 });
});

it.each([
  [() => wireValidate.ownedConfig({ value: () => 0 }, "invalid"), 500],
  [() => wireValidate.ownedArtifact({ value: undefined }, "invalid"), 401],
] as const)("ownership refusals preserve their snapshot cause (%#)", (action, status) => {
  const error = refusal(action);
  expect(error).toMatchObject({ code: "invalid", status });
  expect(error.cause).toBeInstanceOf(DacsError);
  expect((error.cause as Error).cause).toBeInstanceOf(TypeError);
});

it("refuses revoked Proxies as permanent local input faults", () => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  const error = refusal(() => wireValidate.ownedFields(proxy, ["field"]));
  expect(error).toMatchObject({ code: "wire_input_invalid", status: 500 });
  expect(faultCategory(error)).toBe("permanent");
});

it("rejects hostile options without invoking getters or Proxy traps", () => {
  const trap = () => { throw new Error("must not execute"); };
  for (const input of [new Proxy({}, { getPrototypeOf: trap }), { get field() { return trap(); } }, new Date(), []]) {
    expect(refusal(() => wireValidate.ownedFields(input, ["field"]))).toMatchObject({ code: "wire_input_invalid" });
    if (!Array.isArray(input)) expect(wireValidate.ownedOrNothing(input)).toBeUndefined();
  }
  expect(wireValidate.ownedFields({ field: 1 }, ["field", "absent"])).toEqual({ field: 1, absent: undefined });
});

it("copies the intrinsic byte view and charges before copying", () => {
  class HostileBytes extends Uint8Array {
    override [Symbol.iterator](): ArrayIterator<number> { throw new Error("must not iterate"); }
  }
  const bytes = new HostileBytes([1, 2, 3]);
  Object.defineProperty(bytes, "byteLength", { value: 0 });
  const copy = wireValidate.ownedBytes(bytes);
  bytes[0] = 9;
  expect([...copy]).toEqual([1, 2, 3]);
  expect(refusal(() => wireValidate.ownedBytes(bytes, "invalid", 500, { maxBytes: 2, code: "too_large", status: 413 })))
    .toMatchObject({ code: "too_large", status: 413, detail: "BYTE-LIMIT-EXCEEDED" });
  expect([...wireValidate.ownedBytes(runInNewContext("new Uint8Array([4])"))]).toEqual([4]);
  for (const value of [new Uint16Array([1]), new Proxy(bytes, {}), {}]) {
    expect(refusal(() => wireValidate.ownedBytes(value))).toMatchObject({ code: "wire_input_invalid" });
  }
});

it("decodes only exact canonical envelope signatures and wallet encodings", () => {
  const bytes = Buffer.alloc(64, 7);
  for (const value of [bytes, bytes.toString("base64url"), bytes.toString("hex"), `0x${bytes.toString("hex")}`]) {
    expect(wireValidate.envelopeSignatureBytes(value)).toEqual(bytes);
  }
  const encoded = bytes.toString("base64url");
  for (const value of [bytes.subarray(1), `${encoded}=`, `${encoded.slice(0, -1)}x`, "a".repeat(127), {}]) {
    expect(refusal(() => wireValidate.envelopeSignatureBytes(value))).toMatchObject({ code: "peer_signature_invalid" });
  }
  expect(wireValidate.walletSignatureBytes(` 0x0x${bytes.toString("hex")} `)).toEqual(bytes);
  expect(wireValidate.walletSignatureBytes(encoded)).toEqual(bytes);
  expect(refusal(() => wireValidate.walletSignatureBytes(bytes))).toMatchObject({ code: "peer_delegation_signature_invalid" });
});


it("snapshots __proto__ as an own data property without changing the prototype", () => {
  const input: unknown = JSON.parse('{"__proto__":{"extra":1}}');
  const fields = wireValidate.ownedFields(input, ["__proto__"]);
  expect(Object.getPrototypeOf(fields)).toBe(Object.prototype);
  expect(Object.getOwnPropertyDescriptor(fields, "__proto__")).toMatchObject({ value: { extra: 1 } });
  expect(Object.hasOwn(fields, "extra")).toBe(false);
  expect("extra" in fields).toBe(false);
});

it("counts non-enumerable and symbol own keys in exact-key predicates", () => {
  const pin = { listingId: "listing", version: 1, contentHash: "a".repeat(64) };
  expect(wireValidate.hasKeys(pin, ["listingId", "version", "contentHash"])).toBe(true);
  for (const key of ["extra", Symbol("extra")]) {
    const extra = Object.defineProperty({ ...pin }, key, { value: true });
    expect(wireValidate.hasKeys(extra, ["listingId", "version", "contentHash"])).toBe(false);
    expect(wireValidate.isListingPin(extra)).toBe(false);
  }
  expect(wireValidate.hasKeys(Object.create({ field: 1 }), ["field"])).toBe(false);
});

describe("ListingPin boundaries", () => {
  const pin = { listingId: "Aaz09._~-", version: 1, contentHash: "a".repeat(64) };
  it.each([
    pin,
    { ...pin, listingId: "x".repeat(128), version: Number.MAX_SAFE_INTEGER },
  ])("accepts supported tuple %#", (value) => {
    expect(wireValidate.isListingPin(value)).toBe(true);
  });
  it.each([
    null, [], {}, { ...pin, extra: 1 }, { ...pin, contentHash: undefined },
    { ...pin, listingId: "" }, { ...pin, listingId: "x".repeat(129) },
    { ...pin, listingId: "a/b" }, { ...pin, listingId: "é" }, { ...pin, listingId: 1 },
    ...[0, -0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, "1"].map((version) => ({ ...pin, version })),
    ...["a".repeat(63), "a".repeat(65), "A".repeat(64), "g".repeat(64), null].map((contentHash) => ({ ...pin, contentHash })),
  ])("refuses malformed tuple %#", (value) => {
    expect(wireValidate.isListingPin(value)).toBe(false);
  });
});

it("checks scalar and claim boundaries", () => {
  for (const value of [0, 1, Number.MAX_SAFE_INTEGER]) expect(wireValidate.isUint(value)).toBe(true);
  for (const value of [-0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, "1", null]) expect(wireValidate.isUint(value)).toBe(false);
  const hex = "ab".repeat(32);
  expect(wireValidate.isHash(hex)).toBe(true);
  expect(wireValidate.isClaim(`did:demos:agent:${hex}`)).toBe(true);
  for (const value of [null, 1, hex.slice(1), `${hex}a`, hex.toUpperCase(), "g".repeat(64)]) {
    expect(wireValidate.isHash(value)).toBe(false);
    expect(wireValidate.isClaim(typeof value === "string" ? `did:demos:agent:${value}` : value)).toBe(false);
  }
  expect(wireValidate.isClaim(hex)).toBe(false);
  expect(wireValidate.isClaim(`did:demos:agent:${hex}?network=testnet`)).toBe(false);
  expect(wireValidate.claimKey(`did:demos:agent:${hex}`)).toBe(hex);
  expect(wireValidate.claimKey(hex)).toBe(hex);
});

it("verifies Ed25519 against the exact message, signature and key", () => {
  const message = Buffer.from("wire validation regression");
  const seed = Buffer.alloc(32, 11);
  const publicHex = Buffer.from(rawPublicKey(publicKeyFromSeed(seed))).toString("hex");
  const signature = ed25519Sign(message, privateKeyFromSeed(seed));
  expect(wireValidate.verifyEd25519(message, signature, publicHex)).toBe(true);
  expect(wireValidate.verifyEd25519(Buffer.from("changed message"), signature, publicHex)).toBe(false);
  const otherHex = Buffer.from(rawPublicKey(publicKeyFromSeed(Buffer.alloc(32, 12)))).toString("hex");
  expect(wireValidate.verifyEd25519(message, signature, otherHex)).toBe(false);
  const changedSignature = Buffer.from(signature);
  changedSignature[0] = (changedSignature[0] ?? 0) ^ 1;
  expect(wireValidate.verifyEd25519(message, changedSignature, publicHex)).toBe(false);
  for (const value of [signature.subarray(1), Buffer.alloc(65)]) expect(wireValidate.verifyEd25519(message, value, publicHex)).toBe(false);
  for (const value of ["", "g".repeat(64), publicHex.slice(2), publicHex.toUpperCase()]) expect(wireValidate.verifyEd25519(message, signature, value)).toBe(false);
});


it("preserves received string values until canonicalization, including array values", () => {
  const value = admit(Buffer.from('{"text":"e\u0301","items":["e\u0301"]}'));
  expect(value).toEqual({ text: "e\u0301", items: ["e\u0301"] });
  expect(canonicalize(value)).toBe('{"items":["é"],"text":"é"}');
});

it("refuses detached byte views with the requested wire code and copy cause", () => {
  const bytes = new Uint8Array([1]);
  structuredClone(bytes.buffer, { transfer: [bytes.buffer] });
  expect(refusal(() => wireValidate.ownedBytes(bytes, "detached_input", 400)))
    .toMatchObject({ code: "detached_input", status: 400, cause: expect.any(TypeError) });
});

it("rejects hostile predicate inputs without executing traps or accessors", () => {
  let reads = 0;
  const trap = () => { reads++; throw new Error("must not execute"); };
  const { proxy: revoked, revoke } = Proxy.revocable({}, {});
  revoke();
  for (const value of [
    new Proxy({}, { ownKeys: trap, get: trap }), revoked,
    { listingId: "listing", version: 1, get contentHash() { return trap(); } },
  ]) {
    expect(wireValidate.hasKeys(value, ["listingId", "version", "contentHash"])).toBe(false);
    expect(wireValidate.isListingPin(value)).toBe(false);
  }
  expect(reads).toBe(0);
});
