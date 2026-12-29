import { describe, expect, it } from "vitest";

import { parseCanonicalClaimReference } from "../../src/identity/claimReference.js";
import { ascendingParameters, entriesSearched } from "../helpers/countReads.js";

describe("ClaimReference parameter names", () => {
  it("looks each parameter name up in a set", () => {
    const count = 500;
    const reference = `x-test:id?${ascendingParameters(count)}`;
    let parsed: unknown;
    const searched = entriesSearched(() => {
      parsed = parseCanonicalClaimReference(reference);
    });
    expect(parsed).toMatchObject({ reference, identity: { scheme: "x-test", identifier: "id" } });
    expect(searched).toBeLessThan(count);
  });

  it("refuses a parameter name that is given twice", () => {
    const parameters = ascendingParameters(3);
    expect(parseCanonicalClaimReference(`x-test:id?${parameters}`)).not.toBeNull();
    expect(parseCanonicalClaimReference(`x-test:id?${parameters}&p00002=w`)).toBeNull();
    expect(parseCanonicalClaimReference(`x-test:id?${parameters}&p00000=w`)).toBeNull();
    expect(parseCanonicalClaimReference("x-test:id?%3A=v&%3A=w")).toBeNull();
  });
});
