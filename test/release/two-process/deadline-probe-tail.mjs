// The second file of the deadline probe. A run that stopped at its deadline never starts it.
import { createCaseRegistry } from "./records.mjs";
import { PROBE_CASES } from "./case-files.mjs";

createCaseRegistry(PROBE_CASES)("tail", async () => {});
