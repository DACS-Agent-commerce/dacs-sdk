// For every listed pair, runs the package's own signer or check of that record and compares the bytes it hands to its
// wallet or signature check with the bytes signingBytes gives for the same record.
import { describe, expect, it } from "vitest";
import { capture } from "../../../src/ingress/v1/bytes/capture.js";
import { SIGNING_PAIRS, signingBytes } from "../../../src/ingress/v1/signing/signing-bytes.js";
import { RUNS, text } from "./signer-runs.js";

describe("signing bytes and the existing signers", () => {
  for (const { recordType, domain } of SIGNING_PAIRS) {
    it(`gives the bytes the existing code signs or checks for a ${recordType}`, async () => {
      const used = await RUNS[recordType]();
      const captured = capture(new TextEncoder().encode(JSON.stringify(used.record)));
      if (!captured.ok) throw new Error(captured.error.code);
      const result = signingBytes(captured.value, domain, recordType);
      if (!result.ok) throw new Error(result.error.code);
      expect(used.bytes.length).toBeGreaterThan(0);
      for (const bytes of used.bytes) expect(bytes).toBe(text(result.value.bytes));
    });
  }
});
