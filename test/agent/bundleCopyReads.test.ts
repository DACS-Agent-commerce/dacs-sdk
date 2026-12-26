import { describe, expect, it } from "vitest";

import { verifyBundleCopy } from "../../src/agent/bundleCopyValidity.js";
import { ascendingParameters, charactersNormalizedUntilSettled } from "../helpers/countReads.js";

const COUNT = 300;
const HASH = "ab".repeat(32);
const LONG = `x:long?${ascendingParameters(COUNT)}`;
const party = (role: string, primaryClaim: string) => ({ role, bundleHash: HASH, primaryClaim });
const orchestrators = (claim: (index: number) => string) =>
  Array.from({ length: COUNT }, (_, index) => party("orchestrator", claim(index)));
const distinct = (index: number) => `x:o${String(index).padStart(5, "0")}`;

/** A bundle copy of the buyer, signed by `signers`; the value of the last signature is `last`. */
function copy(parties: Array<ReturnType<typeof party>>, signers: string[], last = "A".repeat(86)) {
  return {
    bundleVersion: "1",
    jobId: "job-1",
    outcome: "completed",
    anchoredByRole: "buyer",
    listingRef: { listingId: "svc", version: 1, contentHash: HASH },
    parties,
    phaseSummary: [],
    vetRecords: [],
    settlementEvidence: [],
    recipeRegistryVersion: 1,
    railRegistryVersion: 1,
    finalisedAt: 1,
    signatures: signers.map((signer, index) => ({
      party: signer,
      algorithm: "ed25519",
      value: index === signers.length - 1 ? last : "A".repeat(86),
    })),
  };
}

/** The verdict, and how often the text of the copy is read through `normalize`. */
async function check(bundle: Record<string, unknown>) {
  let verdict: Awaited<ReturnType<typeof verifyBundleCopy>> | undefined;
  const read = await charactersNormalizedUntilSettled(async () => {
    verdict = await verifyBundleCopy(bundle, "buyer", {
      resolvePublicKey: async () => new Uint8Array(32),
      verify: (_message, signature) => signature[0] === 0,
    });
  });
  return { verdict, reads: read / JSON.stringify(bundle).length };
}

describe("claims read by the bundle copy check", () => {
  it("reads the buyer's and the seller's claim once for all orchestrators", async () => {
    const { verdict, reads } = await check(copy(
      [party("buyer", LONG), party("seller", "x:s"), ...orchestrators(() => "x:a")], ["x:b"],
    ));
    expect(verdict).toEqual({ valid: false, reason: 'signature party "x:b" is not a bundle party' });
    expect(reads).toBeLessThan(5);
  });

  it("reads a signature's party once for all bundle parties", async () => {
    const { verdict, reads } = await check(copy(
      [party("buyer", "x:b"), party("seller", "x:s"), ...orchestrators(() => "x:a")], [LONG],
    ));
    expect(verdict).toEqual({ valid: false, reason: `signature party "${LONG}" is not a bundle party` });
    expect(reads).toBeLessThan(5);
  });

  it("rejects a noncanonical signer even when the party has the same noncanonical claim", async () => {
    const { verdict } = await check(copy(
      [party("buyer", "X:b"), party("seller", "x:s")], ["X:b", "x:s"],
    ));
    expect(verdict).toEqual({ valid: false, reason: 'signature party "X:b" is not a bundle party' });
  });

  it("lists a signer once when two signatures name the same identity", async () => {
    const { verdict } = await check(copy(
      [party("buyer", "x:b"), party("seller", "x:s")], ["x:b", "x:s", "x:b?jurisdiction=GB"],
    ));
    expect(verdict).toMatchObject({ valid: true, signers: ["x:b", "x:s"] });
  });

  it("reads each signature's party once for all earlier signers", async () => {
    const parties = [party("buyer", "x:b"), party("seller", "x:s"), ...orchestrators(distinct)];
    const signers = [...parties.map(({ primaryClaim }) => primaryClaim), "x:b"];
    const { verdict, reads } = await check(copy(parties, signers, "_".repeat(85) + "w"));
    expect(verdict).toEqual({ valid: false, reason: "signature by x:b failed verification" });
    expect(reads).toBeLessThan(5);
  });

  it("reads each signer once for all required signers", async () => {
    const parties = [party("buyer", "x:b"), party("seller", "x:s"), ...orchestrators(distinct)];
    const signers = parties.map(({ primaryClaim }) => primaryClaim);
    const { verdict, reads } = await check(copy(parties, signers));
    expect(verdict).toEqual({ valid: true, signers, fullySigned: true, abortStanding: false });
    expect(reads).toBeLessThan(5);
  });
});
