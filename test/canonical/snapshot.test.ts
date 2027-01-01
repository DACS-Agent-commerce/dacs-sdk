import { describe, expect, it } from "vitest";

import { assertNewText } from "../../src/canonical/combining.js";
import {
  snapshotCanonicalJson,
  snapshotCanonicalJsonObject,
  snapshotWireJsonRead,
} from "../../src/canonical/snapshot.js";
import { DacsError, isDacsErrorCode } from "../../src/errors.js";

function thrownBy(action: () => unknown): DacsError {
  try {
    action();
  } catch (error) {
    if (error instanceof DacsError) return error;
    throw error;
  }
  throw new Error("expected the action to throw");
}

function expectCatalogCode(error: DacsError, code: string): void {
  expect(error.code).toBe(code);
  expect(isDacsErrorCode(error.code ?? "")).toBe(true);
  expect(error.category).toBe("permanent");
}

describe("snapshotWireJsonRead", () => {
  it("owns frozen wire JSON without sorting keys or normalising strings", () => {
    const child = Object.freeze({
      operation: "subtract",
      account: "ab",
      label: "e\u0301",
    });
    const input = Object.freeze({
      content: Object.freeze({
        type: "native",
        gcr_edits: Object.freeze([child]),
      }),
      signature: Object.freeze({ type: "ed25519", data: "00" }),
      hash: "12",
    });

    const snapshot = snapshotWireJsonRead(input, "signed transaction");

    expect(snapshot).not.toBe(input);
    expect(JSON.stringify(snapshot)).toBe(JSON.stringify(input));
    expect(snapshot.content).not.toBe(input.content);
    expect(snapshot.content.gcr_edits).not.toBe(input.content.gcr_edits);
    expect(snapshot.content.gcr_edits[0]).not.toBe(child);
    expect(Object.keys(snapshot)).toEqual(["content", "signature", "hash"]);
    expect(Object.keys(snapshot.content)).toEqual(["type", "gcr_edits"]);
    expect(Object.keys(snapshot.content.gcr_edits[0]!)).toEqual([
      "operation",
      "account",
      "label",
    ]);
    expect(snapshot.content.gcr_edits[0]!.label).toBe("e\u0301");
  });

  it.each([
    ["proxy", new Proxy({ value: 1 }, {})],
    ["accessor", Object.defineProperty({}, "value", {
      enumerable: true,
      get: () => 1,
    })],
    ["undefined", { value: undefined }],
    ["exotic prototype", Object.create({ inherited: true })],
    ["sparse array", new Array(1)],
  ])("rejects %s input", (_label, value) => {
    expect(() => snapshotWireJsonRead(value, "signed transaction"))
      .toThrow(/signed transaction is not stable wire JSON/);
    const error = thrownBy(() =>
      snapshotWireJsonRead(value, "signed transaction"),
    );
    expectCatalogCode(error, "canonical.wire_json_unstable");
  });
});

describe("snapshotCanonicalJson", () => {
  it("rejects a nested proxy left to shape validation by the Node text check", () => {
    let reads = 0;
    const input = { nested: new Proxy({}, { ownKeys() { reads++; return []; } }) };
    assertNewText(input);
    expectCatalogCode(thrownBy(() => snapshotCanonicalJson(input, "artifact")), "canonical.json_unstable");
    expect(reads).toBe(0);
  });

  it.each([
    ["undefined", undefined],
    ["accessor", Object.defineProperty({}, "value", {
      enumerable: true,
      get: () => 1,
    })],
    ["proxy", new Proxy({ value: 1 }, {})],
  ])("rejects %s input with a catalog code", (_label, value) => {
    const error = thrownBy(() => snapshotCanonicalJson(value, "artifact"));
    expect(error.message).toMatch(/artifact is not stable canonical JSON/);
    expectCatalogCode(error, "canonical.json_unstable");
  });
});

describe("snapshotCanonicalJsonObject", () => {
  it.each([
    ["array", []],
    ["null", null],
    ["number", 1],
    ["string", "text"],
  ])("rejects %s input as a non-object document", (_label, value) => {
    const error = thrownBy(() =>
      snapshotCanonicalJsonObject(
        value as unknown as Record<string, unknown>,
        "document",
      ),
    );
    expect(error.message).toMatch(
      /document must be a JSON object in canonical form/,
    );
    expectCatalogCode(error, "canonical.object_required");
  });

  it("rejects undefined input as unstable canonical JSON", () => {
    const error = thrownBy(() =>
      snapshotCanonicalJsonObject(
        undefined as unknown as Record<string, unknown>,
        "document",
      ),
    );
    expect(error.message).toMatch(/document is not stable canonical JSON/);
    expectCatalogCode(error, "canonical.json_unstable");
  });
});
