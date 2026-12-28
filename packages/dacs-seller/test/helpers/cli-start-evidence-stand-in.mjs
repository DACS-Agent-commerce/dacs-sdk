// Unshipped test stand-in for the composition module as `start` imports it, reached only through the test-only import redirect that
// cli-start-run.mjs registers. It is the real module with one export replaced: readPackagedListingEvidence answers a fixture-signed
// rail record and the reviewed build's evidence for the CLI fixture node's endpoint on the fixture clock. The packaged records are
// signed for a public testnet node and a later clock than the fixture chain, so a start over the fixture node cannot use them.
// Nothing imports this module but that redirect: it loads the composition, which must load after a test's own hooks.
// It also records each capability factory start builds, its lease and its result, and, unless startEvidence.keepConfiguredPort is
// set, hands the host that result with a free port of the host's own choosing (listeningOnFreePort) in place of seller.json's.
import { createSellerCapabilityFactory as realFactory } from '../../src/cli/seller-composition.mjs';
import { listeningOnFreePort } from './cli-start-hooks.mjs';
import { ENDPOINT, T0 } from './seller-node-wallet-world.mjs';
import { shippedEvidenceReader } from './shipped-build-evidence.mjs';

export * from '../../src/cli/seller-composition.mjs';

/**
 * The control of the two stand-ins: `loads` lists each packaged evidence load's `{ signal }`, `builds` each factory run's
 * `{ lease, result }` (`result` once the factory resolved); setting `refuseLoad` to an error makes the next loads reject with it,
 * and setting `holdBuild` to a promise makes the next factory runs await it, ignoring the start's cancellation, before they resolve.
 * With `keepConfiguredPort`, the next starts listen on the port seller.json names. With `deployment` (asked-line-deployment.mjs
 * `windowDeployment(t)`, whose endpoint seller.json names), the next starts read that evidence, of a node with a last block for a signed
 * write. That reader has no expiry, so new orders end after the period of the purchase world's own starts.
 */
export const startEvidence = { loads: [], builds: [], refuseLoad: null, holdBuild: null, keepConfiguredPort: false, deployment: null };

/** The fixture evidence: `{ railAuthority, readDeploymentEvidence }`, as the packaged loader resolves it. */
export async function readPackagedListingEvidence({ signal } = {}) {
  startEvidence.loads.push({ signal });
  if (startEvidence.refuseLoad !== null) throw startEvidence.refuseLoad;
  signal?.throwIfAborted();
  const { railSteward } = await import('./rail-authority-fixture.mjs');
  return { railAuthority: railSteward().railAuthority(),
    readDeploymentEvidence: startEvidence.deployment?.readDeploymentEvidence ?? shippedEvidenceReader({ endpoint: ENDPOINT, clock: { now: () => T0 } }) };
}

/** The real factory, each run recorded in startEvidence.builds. */
export function createSellerCapabilityFactory(config, options) {
  const build = realFactory(config, options);
  return async (lease) => {
    const run = { lease };
    startEvidence.builds.push(run);
    run.result = await build(lease);
    if (startEvidence.deployment !== null) run.result = { ...run.result, newOrdersUntil: T0 + 7 * 86_400_000 };
    await startEvidence.holdBuild;
    return startEvidence.keepConfiguredPort ? run.result : listeningOnFreePort(run.result);
  };
}
