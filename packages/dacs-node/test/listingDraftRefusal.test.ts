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

it("returns schema-invalid for an oversized draft when TWO_SIDED_BUILD is false", () => {
  const shape = vi.spyOn(reader, "hasListingDraftShape").mockReturnValue(true);
  const measure = vi.spyOn(reader, "oversizedListingOctets").mockReturnValue(16_385);
  try {
    expect(listingDraftRefusal({ listingId: "x" })).toEqual({
      status: "fail",
      reasonCode: "listing-candidate-schema-invalid",
    });
  } finally {
    measure.mockRestore();
    shape.mockRestore();
  }
});
