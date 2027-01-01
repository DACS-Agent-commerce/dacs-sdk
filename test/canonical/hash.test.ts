import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";

import { contentHash, sha256Hex, stripSignature } from "../../src/canonical/index.js";

describe("signed-scope hashing", () => {
  test("preserves an own __proto__ field as signed data without changing the prototype", () => {
    const record = JSON.parse(
      '{"value":"bound","__proto__":{"value":"unsigned"},"signature":"00"}',
    ) as Record<string, unknown>;

    const scope = stripSignature(record) as Record<string, unknown>;

    expect(Object.getPrototypeOf(scope)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(scope, "__proto__")).toBe(true);
    expect(scope["__proto__"]).toEqual({ value: "unsigned" });
    expect(scope["signature"]).toBeUndefined();
    expect(contentHash(record)).not.toBe(contentHash({ value: "bound" }));
  });

  test("rejects the lone-surrogate collision that UTF-8 replacement would create", () => {
    expect(() => contentHash({ value: "\ud800" })).toThrow(
      /not stable canonical JSON/,
    );
    expect(() => contentHash({ value: "\ufffd" })).not.toThrow();
  });

  test("does not invoke or erase non-JSON properties while stripping signatures", () => {
    let getterInvoked = false;
    const accessor = { value: "bound", signature: "00" };
    Object.defineProperty(accessor, "extension", {
      enumerable: true,
      get: () => {
        getterInvoked = true;
        return "unsigned";
      },
    });
    expect(() => contentHash(accessor)).toThrow(/not stable canonical JSON/);
    expect(getterInvoked).toBe(false);

    const hidden = { value: "bound", signature: "00" };
    Object.defineProperty(hidden, "extension", { value: "unsigned" });
    expect(() => contentHash(hidden)).toThrow(/not stable canonical JSON/);
  });

  test("never returns the empty-input digest for non-empty bytes near the stack limit", () => {
    const emptyHash = createHash("sha256").update("").digest("hex");
    const sample = Uint8Array.from({ length: 200 }, (_, index) => (index * 17 + 3) & 0xff);
    const expected = createHash("sha256").update(sample).digest("hex");
    const views: (Uint8Array | DataView)[] = [sample, new DataView(sample.buffer, sample.byteOffset, sample.byteLength)];
    const hash = sha256Hex;

    for (const view of views) {
      let threw = 0;
      const digests: string[] = [];
      const unwind = (): void => {
        try {
          unwind();
        } catch (error) {
          if (!(error instanceof RangeError)) throw error;
          try {
            digests.push(hash(view as Uint8Array));
          } catch (inner) {
            if (!(inner instanceof RangeError)) throw inner;
            threw += 1;
            throw inner;
          }
        }
      };
      unwind();
      expect(threw).toBeGreaterThan(0);
      expect(digests).toEqual([expected]);
      expect(digests).not.toContain(emptyHash);
    }
  });

  test("answers as node:crypto does for a detached view and for a value that is no text", () => {
    const answer = (hash: (input: Uint8Array) => string, input: unknown) => {
      try { return hash(input as Uint8Array); } catch (error) {
        const { name, code, message } = error as Error & { code?: string };
        return { name, code, message };
      }
    };
    const node = (input: Uint8Array) => createHash("sha256").update(input).digest("hex");
    const detached = new Uint8Array(8);
    structuredClone(detached.buffer, { transfer: [detached.buffer] });
    for (const input of [detached, undefined, null, 3, [1, 2], {}, new String("a"), new ArrayBuffer(2)]) {
      expect(answer(sha256Hex, input)).toEqual(answer(node, input));
    }
  });

  test("matches node:crypto SHA-256 above 512 MiB", () => {
    const bytes = new Uint8Array(0x2000_0000 + 3);
    bytes[bytes.length - 1] = 1;
    expect(sha256Hex(bytes)).toBe(createHash("sha256").update(bytes).digest("hex"));
  }, 30_000);
});
