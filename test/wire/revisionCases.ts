import { fileURLToPath } from "node:url";
import { PHASE1_PROFILE_REVISION } from "../../src/ingress/v1/profile/policy.js";
import { phaseOneWire } from "../../src/wire/revision.js";

export { phaseOneWire };
export const expectedRevision = phaseOneWire ? PHASE1_PROFILE_REVISION : "TP-1";
export const vectorPath = fileURLToPath(new URL(phaseOneWire
  ? "./private/dacs-seller-http-v1.json"
  : "../../vectors/dacs-seller-http-v1.json", import.meta.url));
export const capturePath = new URL(phaseOneWire
  ? "./private/plugin-wire-82bf8c4.tp1-revision-adapted.json"
  : "./fixtures/plugin-wire-82bf8c4.tp1-revision-adapted.json", import.meta.url);
// The two signed captures pin different bytes at the same historical generator path.
export const adapterPath = new URL(phaseOneWire
  ? "../../scripts/wire/adapt-phase1-revision-fixture.mjs"
  : "./phase0/adapt-tp1-revision-fixture.mjs", import.meta.url);
