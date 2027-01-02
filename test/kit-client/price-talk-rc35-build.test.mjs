// The simulated node and seller evidence of the whole talked purchase, without a seller program: what Phase 1's own rules say of them.
import assert from 'node:assert/strict';
import test from 'node:test';
import './price-talk-release.mjs';

const { closingForks, closingVersion } = await import('@kynesyslabs/dacs/substrate');
const { referenceBlockWindow } = await import('../../packages/dacs-client/src/wallet/reference-block-window.mjs');
const { QUALIFIED_NODE_BUILDS } = await import('../../packages/dacs-seller/src/devnet-demo/deployment-qualification.mjs');
const { deploymentEvidenceProblem } = await import('../../packages/dacs-seller/src/devnet-demo/deployment-record-verifier.mjs');
const { orderWindowOf } = await import('../../packages/dacs-seller/src/dacs/order-window.mjs');
const { recordedNetworkInfo } = await import('../../packages/dacs-seller/test/helpers/recorded-testnet-node.mjs');
const { RECORDED_REVIEWED_BUILD } = await import('../../packages/dacs-seller/test/helpers/shipped-build-evidence.mjs');
const { rc35Answer, simulatedBuild, simulatedEvidenceReader } = await import('./price-talk-rc35-build.mjs');

test('the simulated node answers with the settlement rule and the block rule of rc.35', () => {
  const before = { result: 200, response: recordedNetworkInfo() };
  const { response } = rc35Answer(before, 120);
  assert.equal(closingForks(before.response, 100), null);
  assert.deepEqual(closingForks(response, 100), { l2psSettlement: 0, referenceBlockRoom10: true });
  assert.equal(closingVersion(response), `${simulatedBuild.reportedVersion}@${simulatedBuild.commit}`);
  assert.equal(referenceBlockWindow(response).rule, 'room-10');
  assert.equal(response.chainId, before.response.chainId);
  assert.equal(response.forks.signatureDomain.activated, before.response.forks.signatureDomain.activated);
});

test('the seller evidence names that build, which is reviewed in this process only, and it has a proven order window', () => {
  const evidence = simulatedEvidenceReader({ endpoint: 'https://node.example.com', clock: { now: () => 5 } })({});
  assert.equal(deploymentEvidenceProblem(evidence), null);
  for (const build of [evidence, RECORDED_REVIEWED_BUILD]) {
    assert.equal(QUALIFIED_NODE_BUILDS.filter(row => ['chainIdentity', 'commit', 'artifactSha256', 'reportedVersion', 'dirty'].every(key => row[key] === build[key])).length, 1);
  }
  assert.ok(orderWindowOf(simulatedBuild));
  assert.ok(!orderWindowOf(RECORDED_REVIEWED_BUILD));
});
