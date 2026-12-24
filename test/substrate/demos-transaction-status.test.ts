import { describe, expect, it } from "vitest";

import * as root from "../../src/index.js";
import * as substrate from "../../src/substrate/index.js";
import { decodeDemosCommittedInclusion, decodeDemosUnknownTransactionStatus } from "../../src/substrate/demosTransactionStatus.js";
import { nodeInclusionAnswer, nodeInclusionForms, unreadableInclusions } from "../helpers/node-transaction-answer.mjs";

const CURRENT_UNKNOWN = (checkedThroughBlock: unknown) => ({
  result: 404,
  response: { state: "unknown", checkedThroughBlock },
  extra: { reason: "not_found" },
  require_reply: false,
});

describe("decodeDemosCommittedInclusion", () => {
  const BLOCK = 7;
  const forms = nodeInclusionForms(BLOCK);

  it("is exported from both the root and substrate entrypoints", () => {
    expect(root.decodeDemosCommittedInclusion).toBe(decodeDemosCommittedInclusion);
    expect(substrate.decodeDemosCommittedInclusion).toBe(decodeDemosCommittedInclusion);
  });

  it("is pending until the next block has recorded the result, then committed", () => {
    expect(decodeDemosCommittedInclusion(forms.pending)).toEqual({ state: "pending", blockNumber: BLOCK });
    expect(decodeDemosCommittedInclusion(forms.committed)).toEqual({ state: "committed", blockNumber: BLOCK });
    expect(decodeDemosCommittedInclusion({ ...forms.committed, checkedThroughBlock: BLOCK + 90 }))
      .toEqual({ state: "committed", blockNumber: BLOCK });
  });

  it.each([...forms.withoutResult, { state: "included", blockNumber: 0 }])(
    "takes %j, without the recorded result, at its inclusion",
    (status) => {
      expect(decodeDemosCommittedInclusion(status)).toEqual({ state: "committed", blockNumber: status.blockNumber });
    },
  );

  it.each<[string, unknown]>([
    ...Object.entries(unreadableInclusions(BLOCK)),
    ["another state", nodeInclusionAnswer({ blockNumber: BLOCK }, { state: "failed" })],
    ["an unknown member", nodeInclusionAnswer({ blockNumber: BLOCK }, { finality: "TEST" })],
    ["a block number as text", { state: "included", blockNumber: String(BLOCK) }],
    ["a negative block number", { state: "included", blockNumber: -1 }],
    ["a missing block number", { state: "included" }],
    ["a checked block as text", { state: "included", blockNumber: BLOCK, checkedThroughBlock: String(BLOCK) }],
    ["a recorded result as text", nodeInclusionAnswer({ blockNumber: BLOCK }, { resultCommittedInBlock: String(BLOCK + 1) })],
    ["a recorded result without the checked block", { state: "included", blockNumber: BLOCK, resultCommittedInBlock: BLOCK + 1 }],
    ["a recorded result for the first block", nodeInclusionAnswer({ blockNumber: 0 })],
    ["no object", null],
    ["a list", [forms.committed]],
  ])("cannot read %s", (_label, status) => {
    expect(decodeDemosCommittedInclusion(status)).toBeNull();
  });
});

describe("decodeDemosUnknownTransactionStatus", () => {
  it("is exported from both the root and substrate entrypoints", () => {
    expect(root.decodeDemosUnknownTransactionStatus).toBe(decodeDemosUnknownTransactionStatus);
    expect(substrate.decodeDemosUnknownTransactionStatus).toBe(decodeDemosUnknownTransactionStatus);
  });

  it.each([
    ["extra empty string", { result: 200, response: { state: "unknown" }, extra: "" }],
    ["extra empty string with require_reply false", { result: 200, response: { state: "unknown" }, extra: "", require_reply: false }],
    ["extra null", { result: 200, response: { state: "unknown" }, extra: null }],
    ["extra null with require_reply false", { result: 200, response: { state: "unknown" }, extra: null, require_reply: false }],
  ])("decodes the older unknown status envelope (%s)", (_label, envelope) => {
    expect(decodeDemosUnknownTransactionStatus(envelope)).toEqual({
      known: false,
      checkedThroughBlock: null,
    });
  });

  it.each([0, 1, 42, Number.MAX_SAFE_INTEGER])(
    "decodes the current 404 unknown status envelope at height %s",
    (height) => {
      expect(decodeDemosUnknownTransactionStatus(CURRENT_UNKNOWN(height))).toEqual({
        known: false,
        checkedThroughBlock: height,
      });
    },
  );

  it.each([
    ["null", null],
    ["undefined", undefined],
    ["primitive", "unknown"],
    ["array", []],
    ["unwrapped unknown object", { state: "unknown" }],
    ["result 200 without extra", { result: 200, response: { state: "unknown" } }],
    ["result 200 with checkedThroughBlock", { result: 200, response: { state: "unknown", checkedThroughBlock: 10 }, extra: "", require_reply: false }],
    ["result 200 with extra member on envelope", { result: 200, response: { state: "unknown" }, extra: "", require_reply: false, unexpected: true }],
    ["result 200 with extra member on response", { result: 200, response: { state: "unknown", blockNumber: 1 }, extra: "", require_reply: false }],
    ["result 200 with require_reply true", { result: 200, response: { state: "unknown" }, extra: "", require_reply: true }],
    ["result 200 with object extra", { result: 200, response: { state: "unknown" }, extra: { reason: "not_found" }, require_reply: false }],
    ["result 200 with pending state", { result: 200, response: { state: "pending" }, extra: "", require_reply: false }],
    ["result 404 with null response (4 keys)", { result: 404, response: null, extra: { reason: "not_found" }, require_reply: false }],
    ["result 404 with null response (2 keys)", { result: 404, response: null }],
    ["result 404 with checkedThroughBlock as text", CURRENT_UNKNOWN("10")],
    ["result 404 with negative checkedThroughBlock", CURRENT_UNKNOWN(-1)],
    ["result 404 with fractional checkedThroughBlock", CURRENT_UNKNOWN(1.5)],
    ["result 404 with unsafe checkedThroughBlock", CURRENT_UNKNOWN(Number.MAX_SAFE_INTEGER + 1)],
    ["result 404 with NaN checkedThroughBlock", CURRENT_UNKNOWN(Number.NaN)],
    ["result 404 with negative zero checkedThroughBlock", CURRENT_UNKNOWN(-0)],
    ["result 404 with null checkedThroughBlock", CURRENT_UNKNOWN(null)],
    ["result 404 without checkedThroughBlock", { result: 404, response: { state: "unknown" }, extra: { reason: "not_found" }, require_reply: false }],
    ["result 404 with another reason", { result: 404, response: { state: "unknown", checkedThroughBlock: 10 }, extra: { reason: "missing" }, require_reply: false }],
    ["result 404 with extra member on envelope", { ...CURRENT_UNKNOWN(10), unexpected: true }],
    ["result 404 with extra member on response", { result: 404, response: { state: "unknown", checkedThroughBlock: 10, extra: 1 }, extra: { reason: "not_found" }, require_reply: false }],
    ["result 404 with extra member on extra", { result: 404, response: { state: "unknown", checkedThroughBlock: 10 }, extra: { reason: "not_found", detail: "x" }, require_reply: false }],
    ["result 404 without require_reply", { result: 404, response: { state: "unknown", checkedThroughBlock: 10 }, extra: { reason: "not_found" } }],
    ["result 404 with require_reply true", { ...CURRENT_UNKNOWN(10), require_reply: true }],
    ["result 404 with non-unknown state", { result: 404, response: { state: "pending", checkedThroughBlock: 10 }, extra: { reason: "not_found" }, require_reply: false }],
    ["result 500 with current unknown shape", { ...CURRENT_UNKNOWN(10), result: 500 }],
  ])("returns null for %s", (_label, envelope) => {
    expect(decodeDemosUnknownTransactionStatus(envelope)).toBeNull();
  });
});
