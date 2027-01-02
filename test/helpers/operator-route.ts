// @ts-expect-error plain JavaScript without declarations
import { makeRigFixture, withOperator } from "../rig/client-profile.mjs";
import { withRigProfile, type RigProfile } from "../../src/wire/rig.js";

export const endpoint = "https://127.0.0.1:53570/";
export const other = "https://127.0.0.1:53571/";
export const version = "1.0.0-rc.33";

// Use the same profile loader as the code under test (package exports for the buyer).
export async function signedProfile(genesisHash: string | undefined, run: (rig: RigProfile) => Promise<void>, select = withRigProfile,
  build: { commit?: string; reportedVersion?: string } = {}) {
  let cleanup!: () => Promise<void>;
  const rpc = new URL(endpoint).origin;
  const fixture = await makeRigFixture({ after(fn: typeof cleanup) { cleanup = fn; } }, {
    rpc, genesisHash, rpcOrigins: [rpc, new URL(other).origin], reportedVersion: version, ...build,
  });
  try {
    await withOperator(fixture.operatorKey, () => select(fixture.path, run, { write() {} }));
  } finally { await cleanup(); }
}
