import { describe, expect, it } from "vitest";
import { canReclose, closingVersion, knownNode, savedNodeVersion, savedWindowBuild } from "../../src/substrate/knownNodes.js";

const rc33 = "1.0.0-rc.33";
const rc35 = {
  version: "1.0.0-rc.35",
  commit: "6efbaae1d337adc89009955b59585dc25bee568a",
  dirty: false,
};
const saved = rc35.version + "@" + rc35.commit;

describe("known closing builds", () => {
  it("shares the room rules without sharing unanswered payment eligibility", () => {
    expect(knownNode(rc33)?.heights).toBe(knownNode(rc35)?.heights);
    expect(canReclose(rc33, saved)).toBe(true);
    expect(canReclose(saved, rc33)).toBe(true);
    expect(canReclose(saved, saved)).toBe(false);
    expect(canReclose("0.9.8", saved)).toBe(false);
    expect(knownNode(savedNodeVersion(rc33))?.paymentCountsFromSignedHeight).toBe(true);
    expect(knownNode(savedNodeVersion(saved))?.paymentCountsFromSignedHeight).toBe(false);
    expect(knownNode("0.9.8")?.paymentCountsFromSignedHeight).toBe(false);
  });

  it("requires the full clean commit and decodes the saved label only as a saved build", () => {
    const forks = { referenceBlockRoom10: { activated: true } };
    expect(closingVersion({ nodeVersion: rc35, forks })).toBe(saved);
    expect(savedNodeVersion(saved)).toEqual(rc35);
    expect(knownNode(saved)).toBeUndefined();
    expect(savedWindowBuild(saved)).toBe(true);
    expect(savedWindowBuild(rc35.version)).toBe(false);
    expect(savedWindowBuild(saved + "@extra")).toBe(false);
    for (const bad of [{ dirty: true }, { dirty: undefined }, { commit: rc35.commit.slice(0, 8) }, { commit: "0".repeat(40) }]) {
      expect(() => closingVersion({ nodeVersion: { ...rc35, ...bad }, forks })).toThrow();
    }
  });
});
