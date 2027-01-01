import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  attestationAddress, decodeAddressSegment, encodeAddressSegment, listingAddress, paymentEvidenceAddress, ratingAddress,
} from "../../../src/canonical/addressing.js";
import { sha256Hex } from "../../../src/canonical/hash.js";
import { canonicalizeNativeDomainHostname } from "../../../src/identity/domainHost.js";
import { capture, MAX_INPUT_BYTES, type Captured } from "../../../src/ingress/v1/bytes/capture.js";
import { checkAddress, checkAmount, checkClaim, checkJobId, isAccount } from "../../../src/ingress/v1/bytes/values.js";
import type { Result } from "../../../src/ingress/v1/contract/types.js";

const JOB = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
const nodeHash = (input: string | NodeJS.ArrayBufferView): string => createHash("sha256").update(input).digest("hex");
const refused = (code: string) => ({ ok: false, error: { code, cause: "invalid", effect: "none", next: "stop" } });

function accepted(result: Result<Captured>): Captured {
  if (!result.ok) throw new Error(`refused: ${result.error.code}`);
  return result.value;
}

describe("incoming bytes", () => {
  it("keeps the exact bytes, their hash and the canonical form", () => {
    const input = utf8('{ "b": 1, "a": "\\u00e9", "x": {"y": [1]} }');
    const result = capture(input);
    const captured = accepted(result);
    const canonical = '{"a":"é","b":1,"x":{"y":[1]}}';
    expect(captured.size).toBe(input.length);
    expect(captured.originalHash).toBe(nodeHash(input));
    expect(captured.original()).toEqual(input);
    expect(text(captured.canonical())).toBe(canonical);
    expect(captured.canonicalHash).toBe(nodeHash(canonical));
    const value = captured.value as { x: { y: number[] } };
    for (const part of [result, captured, value, value.x, value.x.y]) expect(Object.isFrozen(part)).toBe(true);
  });

  it("later changes to the caller's array or a handed-out copy have no effect", () => {
    const input = utf8('{"a":1}');
    const captured = accepted(capture(input));
    for (const bytes of [input, captured.original(), captured.canonical()]) bytes.fill(0x20);
    expect(text(captured.original())).toBe('{"a":1}');
    expect(text(captured.canonical())).toBe('{"a":1}');
  });

  it("parses its own copy even if the caller's array changes right after copying", () => {
    const input = utf8('{"a":1}');
    const expected = nodeHash('{"a":1}');
    const apply = Reflect.apply;
    const spy = vi.spyOn(Reflect, "apply").mockImplementation((target, thisArg, args) => {
      const value = apply(target, thisArg, args);
      if (target === Uint8Array.prototype.set && args[0] === input) {
        input.set(utf8('{"a":2}'));
      }
      return value;
    });
    try {
      const captured = accepted(capture(input));
      expect(captured.value).toEqual({ a: 1 });
      expect(captured.originalHash).toBe(expected);
      expect(captured.canonicalHash).toBe(expected);
      expect(text(captured.original())).toBe('{"a":1}');
    } finally {
      spy.mockRestore();
    }
  });

  it("rethrows errors that are not admission errors", () => {
    const unexpected = new Error("unexpected freeze failure");
    const spy = vi.spyOn(Object, "freeze").mockImplementationOnce(() => {
      throw unexpected;
    });
    try {
      expect(() => capture(utf8("{}"))).toThrow(unexpected);
    } finally {
      spy.mockRestore();
    }
  });

  it("refuses bytes that differ from the recorded ones before parsing them", () => {
    const first = utf8('{"amount":"1"}');
    const expectedHash = accepted(capture(first)).originalHash;
    expect(capture(first, { expectedHash }).ok).toBe(true);
    expect(capture(utf8('{"amount":"2"}'), { expectedHash })).toStrictEqual(refused("INPUT-CHANGED"));
    expect(capture(utf8('{"amount":'), { expectedHash })).toStrictEqual(refused("INPUT-CHANGED"));
    for (const wrong of ["", expectedHash.toUpperCase()]) {
      expect(() => capture(first, { expectedHash: wrong })).toThrow(new TypeError("expectedHash must be 64 lower-case hex characters"));
    }
    expect(capture(first, { expectedHash: undefined }).ok).toBe(true);
  });

  it("accepts the largest input and refuses one more byte without decoding it", () => {
    const largest = new Uint8Array(1_048_576).fill(0x20);
    largest.set(utf8("{}"));
    expect(MAX_INPUT_BYTES).toBe(largest.length);
    expect(accepted(capture(largest)).size).toBe(largest.length);
    expect(capture(new Uint8Array(1_048_577).fill(0xff))).toStrictEqual(refused("BYTE-LIMIT-EXCEEDED"));
  });

  it("a caller can lower the limit but not raise it", () => {
    expect(capture(utf8('{"a":1234}'), { maxBytes: 10 }).ok).toBe(true);
    expect(capture(utf8('{"a":12345}'), { maxBytes: 10 })).toStrictEqual(refused("BYTE-LIMIT-EXCEEDED"));
    const limit = new TypeError("maxBytes must be a whole number from 1 to 1048576");
    expect(() => capture(utf8("{}"), { maxBytes: 1_048_577 })).toThrow(limit);
    expect(() => capture("{}" as never, { maxBytes: 0 })).toThrow(limit);
    expect(() => capture(utf8("{}"), { maxBytes: 0, expectedHash: "x" })).toThrow(limit);
    for (const options of [null, [], "abc", 42]) {
      expect(() => capture(utf8("{}"), options as never)).toThrow(new TypeError("options must be an object"));
    }
    expect(capture(utf8("{}"), undefined).ok).toBe(true);
  });

  it("takes only a real byte array", () => {
    const inputs = ["{}", new Uint16Array(2), new Proxy(utf8("{}"), {}), Object.create(Uint8Array.prototype), null];
    for (const input of inputs) expect(capture(input as never)).toStrictEqual(refused("BYTE-INPUT-REQUIRED"));
  });

  it("refuses a repeated name, also when it is escaped or nested", () => {
    for (const input of ['{"a":1,"a":1}', '{"a":1,"\\u0061":1}', '{"x":{"b":1,"b":2}}']) {
      expect(capture(utf8(input)), input).toStrictEqual(refused("DUPLICATE-MEMBER"));
    }
  });

  it("refuses damaged UTF-8", () => {
    for (const bytes of [[0x22, 0xff, 0x22], [0x22, 0xc0, 0x80, 0x22]]) {
      expect(capture(Uint8Array.from(bytes))).toStrictEqual(refused("INVALID-UTF8"));
    }
  });

  it("refuses half of a surrogate pair in a value and in a name", () => {
    for (const input of ['"\\ud800"', '{"\\udc00":1}']) {
      expect(capture(utf8(input)), input).toStrictEqual(refused("INVALID-UNICODE"));
    }
  });

  it("refuses a byte order mark", () => {
    expect(capture(Uint8Array.of(0xef, 0xbb, 0xbf, 0x7b, 0x7d))).toStrictEqual(refused("BOM"));
  });

  it("refuses text after the value, bad JSON, deep nesting and unsafe numbers", () => {
    const nested = (depth: number) => utf8("[".repeat(depth) + "]".repeat(depth));
    expect(capture(nested(128)).ok).toBe(true);
    expect(capture(nested(129))).toStrictEqual(refused("JSON-NESTING-TOO-DEEP"));
    expect(capture(utf8("{} {}"))).toStrictEqual(refused("TRAILING-DATA"));
    expect(capture(utf8("{'a':1}"))).toStrictEqual(refused("INVALID-JSON"));
    expect(capture(utf8(""))).toStrictEqual(refused("INVALID-JSON"));
    expect(capture(utf8("9007199254740993"))).toStrictEqual(refused("NUMBER-OUTSIDE-DACS-MAGNITUDE"));
  });

  it("keeps members it does not know", () => {
    const unknown = accepted(capture(utf8('{"unknown":1,"__proto__":{"a":1}}')));
    expect(Object.keys(unknown.value as object)).toEqual(["unknown", "__proto__"]);
    const accents = accepted(capture(utf8('{"e\\u0301":1,"\\u00e9":2}')));
    expect(Object.keys(accents.value as object)).toEqual(["e\u0301", "\u00e9"]);
    expect(text(accents.canonical())).toBe('{"e\u0301":1,"\u00e9":2}');
  });

  it("no refusal repeats any part of its input", () => {
    const marker = "f00dfeed".repeat(8);
    const results = [
      capture(utf8(`{"${marker}":`)),
      capture(utf8(`{"${marker}":1,"${marker}":2}`)),
      capture(utf8(`{"a":"${marker}"}`), { expectedHash: "0".repeat(64) }),
      checkJobId(marker),
      checkClaim(`X:${marker}`),
      checkAmount(marker),
      checkAddress(marker, () => { throw new Error(marker); }),
    ];
    for (const result of results) {
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain("f00d");
    }
  });
});

describe("single values", () => {
  it("accepts only the canonical job id", () => {
    expect(checkJobId(JOB)).toStrictEqual({ ok: true, value: JOB });
    const lower = JOB.toLowerCase();
    for (const value of [lower, lower, `8${"Z".repeat(25)}`, ` ${JOB}`, JOB.replace("Z", "I"), null]) {
      expect(checkJobId(value), String(value)).toStrictEqual(refused("job.id_noncanonical"));
    }
  });

  it("accepts only canonical claim references", () => {
    const contract = `erc8004:8453:0x${"ab".repeat(20)}`;
    for (const value of [`did:demos:agent:${"1".repeat(64)}`, "domain:alice.example", "newscheme:any-value", `${contract}:7`]) {
      expect(checkClaim(value)).toStrictEqual({ ok: true, value });
    }
    for (const value of [
      "domain:Alice.example", "domain:bücher.example", " domain:alice.example", "DOMAIN:ALICE.EXAMPLE", "", 5,
      `erc8004:8453:0x${"AB".repeat(20)}:7`, `${contract}:07`, contract,
    ]) {
      expect(checkClaim(value), String(value)).toStrictEqual(refused("identity.claim_reference_noncanonical"));
    }
  });

  it("refuses a repeated claim parameter and lower-case percent hex", () => {
    for (const parameters of ["a=1", "a=1&b=2", "a=x%3Ay"]) {
      expect(checkClaim(`did:example:alice?${parameters}`).ok, parameters).toBe(true);
    }
    for (const parameters of ["a=1&a=1", "a=1&a=2", "a=x%3ay", "b=2&a=1"]) {
      expect(checkClaim(`did:example:alice?${parameters}`), parameters).toStrictEqual(refused("identity.claim_reference_noncanonical"));
    }
  });

  it("accepts a host name of 253 characters and no more", () => {
    const host = (...lengths: number[]) => lengths.map((length) => "a".repeat(length)).join(".");
    expect(checkClaim(`domain:${host(63, 63, 63, 61)}`).ok).toBe(true);
    for (const name of [host(63, 63, 63, 62), "alice-.example", "-alice.example"]) {
      expect(checkClaim(`domain:${name}`), name).toStrictEqual(refused("identity.claim_reference_noncanonical"));
    }
  });

  it("compares an address as received and never decodes it", () => {
    const seller = "did:example:alice?x=%3A";
    const listing = "dacs1:did%3Aexample%3Aalice%3Fx%3D%253A:one:v1";
    const builders = [
      () => listingAddress(seller, "one", 1),
      () => paymentEvidenceAddress(JOB, "x402:base", 0),
      () => ratingAddress(JOB, seller),
      () => attestationAddress(JOB, "did", seller, 1),
    ];
    expect(builders[0]!()).toBe(listing);
    for (const build of builders) {
      const address = build();
      expect(checkAddress(address, build)).toStrictEqual({ ok: true, value: address });
      for (const other of [address.replace("%253A", "%3A").replace("402%3A", "402:"), decodeAddressSegment(address), encodeAddressSegment(address), address.toUpperCase()]) {
        expect(checkAddress(other, build), other).toStrictEqual(refused("binding.logical_address_invalid"));
      }
    }
    expect(checkAddress(listing, () => { throw new Error("no address"); })).toStrictEqual(refused("binding.logical_address_invalid"));
  });

  it("accepts one spelling of an amount and never corrects another", () => {
    for (const value of ["1.5", "95", "0.000000001", "9007199.254740991"]) {
      expect(checkAmount(value)).toStrictEqual({ ok: true, value });
    }
    const others: Record<string, unknown[]> = {
      "AMOUNT-NONCANONICAL": ["1.50", "95.00", "01", ".5", "1."],
      "payment.amount_nonpositive": ["0", "0.0", "00"],
      "canonical.decimal_invalid": ["+1", "-1", "1e3", " 1", "", ".", "1,5", "１", 1.5, null],
    };
    for (const [code, values] of Object.entries(others)) {
      for (const value of values) expect(checkAmount(value), String(value)).toStrictEqual(refused(code));
    }
  });

  it("accepts 78 digits and refuses 79 before reading them", () => {
    const largest = String(2n ** 256n - 1n);
    expect(largest).toHaveLength(78);
    expect(checkAmount(largest)).toStrictEqual({ ok: true, value: largest });
    for (const character of ["9", "x"]) {
      expect(checkAmount(character.repeat(79))).toStrictEqual(refused("AMOUNT-LIMIT-EXCEEDED"));
    }
  });

  it("refuses more decimals than the asset has, and invalid decimals", () => {
    expect(checkAmount("0.000000001", 9).ok).toBe(true);
    expect(checkAmount("0.0000000001", 9)).toStrictEqual(refused("payment.amount_precision_exceeded"));
    for (const decimals of [-1, 1.5, null, "9"]) {
      expect(checkAmount("1", decimals as never), String(decimals)).toStrictEqual(refused("canonical.token_decimals_invalid"));
    }
    expect(() => checkAmount("1", 1_000_000_000)).toThrow(RangeError);
  });

  it("accepts only a lower-case hex account with 0x", () => {
    const digits = "0123456789abcdef".repeat(4);
    expect(isAccount(`0x${digits}`)).toBe(true);
    for (const value of [
      digits, `0x${digits.toUpperCase()}`, `0X${digits}`, `0x${digits.slice(1)}`, `0x${digits}0`, `did:demos:agent:${"a".repeat(64)}`,
      ` 0x${digits}`, `0x${digits} `, null, 42, [`0x${digits}`],
    ]) {
      expect(isAccount(value), String(value)).toBe(false);
    }
  });
});

describe("without Node modules", () => {
  it("the hash gives the same answer as Node for every length", () => {
    const bytes = Uint8Array.from({ length: 1_048_576 }, (_, index) => (index * 31) & 0xff);
    const inputs: (string | NodeJS.ArrayBufferView)[] = [
      ...Array.from({ length: 200 }, (_, length) => bytes.slice(0, length)), "abc", "é", bytes,
      Uint16Array.of(0x1234, 0xabcd), new DataView(Uint8Array.of(1, 2, 3, 4).buffer, 1, 2),
    ];
    for (const input of inputs) expect(sha256Hex(input as Uint8Array)).toBe(nodeHash(input));
    expect(() => sha256Hex({} as never)).toThrow(TypeError);
  });

  it("the hash reads the bytes a view covers, whatever its own properties say", () => {
    const bytes = Uint8Array.of(1, 2, 3, 4);
    Object.defineProperties(bytes, { buffer: { value: new ArrayBuffer(4) }, byteOffset: { value: 1 }, byteLength: { value: 2 } });
    expect(sha256Hex(bytes)).toBe(nodeHash(Uint8Array.of(1, 2, 3, 4)));
    const moved = [new Uint8Array(4), new DataView(new ArrayBuffer(4))];
    for (const view of moved) {
      structuredClone(view.buffer, { transfer: [view.buffer as ArrayBuffer] });
      expect(sha256Hex(view as Uint8Array)).toBe(nodeHash(""));
    }
  });

  it("host names give the same answers as before", () => {
    const names: Record<string, string | null> = {
      "bücher.example": "xn--bcher-kva.example",
      "例え.テスト": "xn--r8jz45g.xn--zckzah",
      "faß.example": "xn--fa-hia.example",
      "𐐨.example": "xn--hj8c.example",
      "256.1.1.1": "256.1.1.1",
    };
    for (const name of [
      "1.2.3.4", "1.2.3", "0x7f.1", "１２７.0.0.1", "ａlice.example", "☃.example",
      "xn--a.example", "xn--.example", "xn--99999.example", "xn---.example",
    ]) names[name] = null;
    for (const [name, answer] of Object.entries(names)) expect(canonicalizeNativeDomainHostname(name), name).toBe(answer);
  });

  it("loads nothing from Node", () => {
    const seen = new Set<string>();
    const outside: string[] = [];
    const visit = (url: URL): void => {
      if (seen.has(url.href)) return;
      seen.add(url.href);
      const code = readFileSync(url, "utf8").replace(/\/\*[^]*?\*\/|(?<=^|\s)\/\/.*$/gm, "");
      expect(code, url.href).not.toMatch(/\bBuffer\b|\brequire\(|\bimport\(/);
      for (const [, typeOnly, spec] of code.matchAll(/^(?:import|export)\s+(type\s)?(?:[^"';]*?from\s+)?["']([^"']+)["']/gm)) {
        if (typeOnly) continue;
        if (spec!.startsWith(".")) visit(new URL(spec!.replace(/\.js$/, ".ts"), url));
        else outside.push(`${url.href}: ${spec!}`);
      }
    };
    for (const file of ["capture.ts", "values.ts"]) visit(new URL(`../../../src/ingress/v1/bytes/${file}`, import.meta.url));
    expect(outside).toEqual([]);
    for (const file of ["combining.ts", "combiningData.ts", "retainedNfc.ts"]) {
      expect(seen.delete(new URL("../../../src/canonical/" + file, import.meta.url).href)).toBe(true);
    }
    expect(seen.delete(new URL("../../../src/wire/revision.ts", import.meta.url).href)).toBe(true);
    expect(seen.size).toBe(15);
  });
});
