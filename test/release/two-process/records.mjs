// The fixture run's case list. Each test file registers its cases here, so the runner can tell a missing case from a passing run.
import { test } from "node:test";

export const CASE_DEADLINE_MS = 120_000;
export const FULL_CASES = Object.freeze({
  "effect-history": "each effect is compared on its own, so a repeated or missing write of any kind fails the history check",
  "write-fees": "every recorded write has a readable total, and a seller total over its ceiling fails",
  "listing-read": "the release tools' Listing reader finds the creating transaction in the seller's history, and a node that names it in the storage read is refused",
  "completed-purchase": "a purchase between an installed seller process and the installed buyer driver reaches a verified delivery with every effect once, over the recorded node's first blocks and reply shapes",
});

/** Registers one case of the list under its title. Refuses a name outside the list. */
export function caseTest(name, work, { timeout = CASE_DEADLINE_MS } = {}) {
  if (!Object.hasOwn(FULL_CASES, name)) throw Error("case_unknown:" + name);
  return test(FULL_CASES[name], { timeout }, work);
}
