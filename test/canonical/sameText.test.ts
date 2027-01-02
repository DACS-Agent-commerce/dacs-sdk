import { createHash } from "node:crypto";

import { expect, test } from "vitest";

import * as combining from "../../src/canonical/combining.js";
import * as jcs from "../../src/canonical/jcs.js";
import * as snapshot from "../../src/canonical/snapshot.js";
import { answers, buildValue, KIND_NAMES, SEED } from "./sameTextValues.mjs";

// Baseline canonicalization outputs, errors, and read order for this seed.
const PHASE_ONE = "c67db2c6c34eb01c263f2e7ff374cf8fd3e3ba3df83fb663948841b4d08e6378";

test("2,000 values of every kind preserve baseline text, errors, and read order", () => {
  const hash = createHash("sha256");
  const library = { ...jcs, ...snapshot, ...combining };
  for (let index = 0; index < 2_000; index++) {
    for (const answer of answers(library, () => buildValue(SEED, index))) hash.update(JSON.stringify(answer));
  }
  expect(KIND_NAMES).toHaveLength(19);
  expect(hash.digest("hex")).toBe(PHASE_ONE);
}, 60_000);
