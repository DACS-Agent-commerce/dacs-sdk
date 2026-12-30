import { expect, it, vi } from "vitest";

import * as reader from "@kynesyslabs/dacs/listing/read-only";
import { listingDraftRefusal } from "../src/listingDraftRefusal.js";

it("checks the draft shape before measuring an oversized value", () => {
  const measure = vi.spyOn(reader, "oversizedListingOctets");
  try {
    const damaged = { seller: { identity: { presentedBy: "seller" } }, text: "x".repeat(17_000) };
    expect(listingDraftRefusal(damaged)).toEqual({ status: "fail", reasonCode: "listing-candidate-schema-invalid" });
    expect(measure).not.toHaveBeenCalled();
  } finally {
    measure.mockRestore();
  }
});
