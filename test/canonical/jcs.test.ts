import { describe, expect, it } from "vitest";
import { runInNewContext } from "node:vm";

import {
  canonicalize,
  canonicalSignedScope,
  contentHash,
  DacsError,
  ed25519Sign,
  privateKeyFromSeed,
  publicKeyFromSeed,
  sha256Hex,
  signArtifact,
  signedBytes,
  verifyArtifact,
} from "../../src/index.js";

// §7.1 / §7.2 canonicalize vectors (DACS-Standard §14).
describe("canonicalize (§7.1)", () => {
  it("canon-key-order: object members ordered by UTF-16 code unit of key", () => {
    expect(canonicalize({ b: 1, a: 2, A: 3 })).toBe('{"A":3,"a":2,"b":1}');
  });

  it("canon-nested: nested objects sorted; array order preserved", () => {
    expect(canonicalize({ z: [3, 1, 2], a: { y: 1, x: 2 } })).toBe(
      '{"a":{"x":2,"y":1},"z":[3,1,2]}',
    );
  });

  it("canon-escaping: only JCS-required escapes are applied", () => {
    expect(canonicalize("a\"b\\c\n\t")).toBe('"a\\"b\\\\c\\n\\t"');
  });

  it("canon-no-escape-slash: forward slash and non-ASCII are not escaped", () => {
    expect(canonicalize("a/bé")).toBe('"a/bé"');
  });

  it("canon-int: safe integers serialise as plain decimals", () => {
    expect(canonicalize(9007199254740991)).toBe("9007199254740991");
  });

  it("canon-number: safe fractional numbers use RFC 8785 serialization", () => {
    expect(canonicalize(1.5)).toBe("1.5");
    expect(canonicalize(1e-7)).toBe("1e-7");
    expect(canonicalize(-0)).toBe("0");
    expect(() => canonicalize(9007199254740993)).toThrow(DacsError); // beyond safe-integer
  });

  it("preserves canonically equivalent member names as distinct signed data", () => {
    const value = { "café": 2, "cafe\u0301": 1 };
    const expected = '{"cafe\u0301":1,"café":2}';
    expect(canonicalize(value)).toBe(expected);
    expect(canonicalSignedScope(value)).toBe(expected);
    expect(contentHash(value)).toBe(
      "bae9df80a31aff1ecbb9820c3f65bdaa30b3889cc36d80448d602281e6c6546a",
    );
  });

  it("normalizes string values but never member names", () => {
    expect(canonicalize({ "cafe\u0301": "cafe\u0301" })).toBe(
      '{"cafe\u0301":"café"}',
    );
  });

  it("rejects signatures made with the historical member-name rewrite", () => {
    const seed = Uint8Array.from({ length: 32 }, (_, index) => index);
    const document = { "cafe\u0301": 1 };
    const separator = "dacs-rating:v1:" as const;
    const historicalHash = sha256Hex('{"café":1}');
    const historicalSignature = ed25519Sign(
      signedBytes(separator, historicalHash),
      privateKeyFromSeed(seed),
    );

    expect(verifyArtifact(
      separator,
      document,
      historicalSignature,
      publicKeyFromSeed(seed),
    )).toBe(false);
    expect(verifyArtifact(
      separator,
      document,
      signArtifact(separator, document, seed),
      publicKeyFromSeed(seed),
    )).toBe(true);
  });

  it("sorts unmodified member names by UTF-16 code units", () => {
    expect(canonicalize({ "\ue000": 1, "\ud800\udc00": 2 })).toBe(
      '{"𐀀":2,"":1}',
    );
  });

  it("rejects lone UTF-16 surrogates with a typed error", () => {
    expect(() => canonicalize("\ud800")).toThrow(DacsError);
    expect(() => canonicalize("\ud800")).toThrow(/lone high surrogate/);
    expect(() => canonicalize("\udc00")).toThrow(/lone low surrogate/);
  });

  it("rejects sparse arrays without dispatching through input-controlled map", () => {
    const sparse = Array(1) as unknown[];
    expect(() => canonicalize(sparse)).toThrow(/sparse array/);

    const value = [1, 2] as number[] & { map: () => never };
    value.map = () => {
      throw new Error("must not run");
    };
    expect(() => canonicalize(value)).toThrow(/extra properties/);
  });

  it("rejects non-plain objects and cycles with typed bounded errors", () => {
    expect(() => canonicalize(new Date("2020-01-01T00:00:00Z"))).toThrow(DacsError);

    const cycle: Record<string, unknown> = {};
    cycle["self"] = cycle;
    expect(() => canonicalize(cycle)).toThrow(DacsError);
    expect(() => canonicalize(cycle)).toThrow(/cyclic/);
  });

  it("accepts plain JSON objects created in another realm", () => {
    const crossRealm = runInNewContext(`JSON.parse('{"a":1}')`) as unknown;
    expect(canonicalize(crossRealm)).toBe('{"a":1}');
  });

  it("rejects objects with a custom null-rooted prototype", () => {
    const customPrototype = Object.assign(Object.create(null) as object, {
      constructor: Object,
    });
    const value = Object.assign(Object.create(customPrototype) as object, { a: 1 });
    expect(() => canonicalize(value)).toThrow(/plain JSON objects/);
  });

  it("admits CORE CF-5 depth 128 and rejects depth 129", () => {
    for (const depth of [0, 1, 64, 65, 127, 128]) {
      expect(() => canonicalize(nestedArrays(depth))).not.toThrow();
      let mixed: unknown = null;
      for (let index = 0; index < depth; index += 1) {
        mixed = index % 2 === 0 ? { value: mixed } : [mixed];
      }
      expect(() => canonicalize(mixed)).not.toThrow();
    }
    expect(canonicalize(nestedArrays(128))).toBe("[".repeat(128) + "null" + "]".repeat(128));
    let mixedTooDeep: unknown = null;
    for (let index = 0; index < 129; index += 1) {
      mixedTooDeep = index % 2 === 0 ? [mixedTooDeep] : { value: mixedTooDeep };
    }
    expect(() => canonicalize(mixedTooDeep)).toThrow(DacsError);
    expect(() => canonicalize(nestedArrays(129))).toThrow(DacsError);
    expect(() => canonicalize(nestedArrays(200_000))).toThrow(/nesting depth exceeds 128/);
    let objects: unknown = null;
    for (let index = 0; index < 129; index += 1) objects = { value: objects };
    expect(() => canonicalize(objects)).toThrow(/nesting depth exceeds 128/);
  });

  it("canon-without-signature: the signed scope excludes the signature field", () => {
    expect(canonicalSignedScope({ a: 1, signature: "deadbeef" })).toBe('{"a":1}');
  });

  it("rejects unpaired UTF-16 surrogates instead of hashing replacement bytes", () => {
    expect(() => canonicalize("\ud800")).toThrow(/unpaired UTF-16 surrogate/);
    expect(() => canonicalize("\udc00")).toThrow(/unpaired UTF-16 surrogate/);
    expect(() =>
      canonicalize(Object.fromEntries([["\ud800", "invalid key"]])),
    ).toThrow(/unpaired UTF-16 surrogate/);
    expect(canonicalize("\ud83d\ude00")).toBe('"😀"');
  });

  it("rejects non-JSON objects, sparse arrays, and array extensions", () => {
    const sparse = new Array(1);
    const extended: unknown[] & { extra?: string } = [];
    extended.extra = "unsigned";
    const accessor = new Array(1);
    Object.defineProperty(accessor, "0", {
      enumerable: true,
      get: () => "unsigned",
    });

    expect(() => canonicalize(sparse)).toThrow(/arrays must be dense/);
    expect(() => canonicalize(extended)).toThrow(/extra properties/);
    expect(() => canonicalize(accessor)).toThrow(/enumerable data properties/);
    expect(() => canonicalize(new Map())).toThrow(/plain JSON object/);
    expect(() => canonicalize(new Date(0))).toThrow(/plain JSON object/);
    expect(canonicalize({ omittedByJson: undefined, kept: true })).toBe(
      '{"kept":true}',
    );
  });

});

describe("canonical form errors", () => {
  const accessorAtIndexZero = new Array(1);
  Object.defineProperty(accessorAtIndexZero, "0", {
    enumerable: true,
    get: () => "unsigned",
  });
  const extraProperty: unknown[] & { extra?: string } = [];
  extraProperty.extra = "unsigned";
  const accessorProperty = {};
  Object.defineProperty(accessorProperty, "a", {
    enumerable: true,
    get: () => 1,
  });
  const cycle: unknown[] = [];
  cycle.push(cycle);

  const plain = "canonical.container_not_plain";
  const unsupported = "canonical.type_unsupported";
  const unicode = "canonical.unicode_invalid";
  const surrogate = "canonical form: unpaired UTF-16 surrogate: lone ";

  it.each([
    ["NaN", () => NaN, "canonical.number_non_finite", "canonical form: non-finite number (NaN)"],
    [
      "unsafe integer",
      () => 2 ** 53,
      "canonical.number_out_of_range",
      "canonical form: number outside IEEE-754 safe-integer range (9007199254740992); carry as a string",
    ],
    [
      "bigint",
      () => 1n,
      unsupported,
      "canonical form: bigint not allowed; carry large integers as decimal or 0x-hex strings",
    ],
    ["undefined", () => undefined, unsupported, "canonical form: unsupported value type (undefined)"],
    ["function", () => () => 1, unsupported, "canonical form: unsupported value type (function)"],
    [
      "array without the standard prototype",
      () => Object.setPrototypeOf([], null),
      plain,
      "canonical form: array must use the standard Array prototype",
    ],
    [
      "array from another realm",
      () => runInNewContext("[]"),
      plain,
      "canonical form: array must use the standard Array prototype",
    ],
    [
      "sparse array",
      () => new Array(1),
      plain,
      "canonical form: sparse array; arrays must be dense (missing entry at index 0)",
    ],
    [
      "array accessor",
      () => accessorAtIndexZero,
      plain,
      "canonical form: arrays must be dense enumerable data properties",
    ],
    [
      "array with an extra property",
      () => extraProperty,
      plain,
      "canonical form: arrays must be dense and contain no extra properties",
    ],
    ["date", () => new Date(0), plain, "canonical form: only plain JSON objects are supported"],
    [
      "symbol key",
      () => ({ [Symbol("s")]: 1 }),
      plain,
      "canonical form: symbol-keyed properties are not valid JSON",
    ],
    [
      "object accessor",
      () => accessorProperty,
      plain,
      "canonical form: object properties must be enumerable data properties",
    ],
    ["lone high surrogate", () => "\ud800", unicode, `${surrogate}high surrogate`],
    ["lone low surrogate", () => "\udc00", unicode, `${surrogate}low surrogate`],
    ["lone surrogate key", () => ({ "\ud800": 1 }), unicode, `${surrogate}high surrogate`],
    [
      "nesting too deep",
      () => nestedArrays(129),
      "canonical.nesting_too_deep",
      "canonical form: nesting depth exceeds 128",
    ],
    ["cycle", () => cycle, "canonical.structure_cyclic", "canonical form: cyclic structure"],
  ])("%s carries its catalog code", (_name, value, code, message) => {
    let thrown: unknown;
    try {
      canonicalize(value());
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(DacsError);
    expect(thrown).toMatchObject({ code, category: "permanent", message });
  });

  it("handles ASCII fast-path boundaries, single-key objects, and key validation order", () => {
    expect(canonicalize("")).toBe('""');
    expect(canonicalize(" ~!#$%&'()*+,-./09:;=?@AZ[]^_`az{|}")).toBe('" ~!#$%&\'()*+,-./09:;=?@AZ[]^_`az{|}"');
    expect(canonicalize("\x1f\x7f")).toBe('"\\u001f\x7f"');
    expect(canonicalize({ z: 1, skip: undefined })).toBe('{"z":1}');
    expect(canonicalize({ "\x7f": "\x20", "a": "b" })).toBe('{"a":"b","\x7f":" "}');
    expect(canonicalize({ "\x22": "\x5c" })).toBe('{"\\"":"\\\\"}');
    expect(() => canonicalize({ "\ud800": 1, a: 1n })).toThrow(/high surrogate/);
    expect(() => canonicalize(Object.defineProperty({ a: 1 }, "hidden", { value: 2, enumerable: false }))).toThrow(DacsError);
  });

  it("checks all own keys and descriptors before lone-surrogate key errors", () => {
    const withSymbol = { "\ud800": 1, [Symbol("s")]: 2 };
    const withHidden = Object.defineProperty({ "\udfff": 1 }, "z", { value: 2, enumerable: false });
    let getterReads = 0;
    const withAccessor = Object.defineProperty({ "\ud800": 1 }, "z", {
      enumerable: true,
      get() {
        getterReads += 1;
        return 2;
      },
    });
    expect(() => canonicalize(withSymbol)).toThrow(
      expect.objectContaining({
        code: "canonical.container_not_plain",
        message: "canonical form: symbol-keyed properties are not valid JSON",
      }),
    );
    expect(() => canonicalize(withHidden)).toThrow(
      expect.objectContaining({
        code: "canonical.container_not_plain",
        message: "canonical form: object properties must be enumerable data properties",
      }),
    );
    expect(() => canonicalize(withAccessor)).toThrow(
      expect.objectContaining({
        code: "canonical.container_not_plain",
        message: "canonical form: object properties must be enumerable data properties",
      }),
    );
    expect(getterReads).toBe(0);
  });

  it("collects canonical object entries through Object.entries as before", () => {
    const counts = { keys: 0, desc: 0, get: 0 };
    const forwarding = new Proxy(
      { x: 1 },
      {
        ownKeys(target) {
          counts.keys += 1;
          return Reflect.ownKeys(target);
        },
        getOwnPropertyDescriptor(target, key) {
          counts.desc += 1;
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
        get(target, key, receiver) {
          counts.get += 1;
          return Reflect.get(target, key, receiver);
        },
      },
    );
    expect(canonicalize(forwarding)).toBe('{"x":1}');
    expect(counts).toEqual({ keys: 2, desc: 2, get: 1 });

    const changed = new Proxy({ x: 1 }, { get: () => 2 });
    expect(canonicalize(changed)).toBe('{"x":2}');

    const omitted = new Proxy({ x: 1 }, { get: () => undefined });
    expect(canonicalize(omitted)).toBe("{}");

    const bigint = new Proxy({ x: 1 }, { get: () => 1n });
    expect(() => canonicalize(bigint)).toThrow(
      expect.objectContaining({
        code: "canonical.type_unsupported",
        message: "canonical form: bigint not allowed; carry large integers as decimal or 0x-hex strings",
      }),
    );

    const throwingGet = new Proxy(
      { x: 1 },
      {
        get() {
          throw new Error("get failed");
        },
      },
    );
    expect(() => canonicalize(throwingGet)).toThrow("get failed");

    let descCalls = 0;
    const throwingSecondDesc = new Proxy(
      { x: 1 },
      {
        getOwnPropertyDescriptor(target, key) {
          descCalls += 1;
          if (descCalls === 2) throw new Error("second descriptor");
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
      },
    );
    expect(() => canonicalize(throwingSecondDesc)).toThrow("second descriptor");
  });
});

function nestedArrays(depth: number): unknown {
  let value: unknown = null;
  for (let index = 0; index < depth; index += 1) value = [value];
  return value;
}
