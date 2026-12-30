import test from 'node:test';
import assert from 'node:assert/strict';
import { fixtureListing } from './fixtures/listings.mjs';
import { anchorFixture, recordCommitmentApprovals, signSdkCreate } from './helpers/anchor-isolated-fixture.mjs';
import { seller } from './helpers/protocol-fixture.mjs';
import { testRunCreate } from './helpers/agent-signing.mjs';
import { createDevnetDemoListingPublisher } from '../src/devnet-demo/listing.mjs';
import { requestStop, stopRequested } from '../src/devnet-demo/stop-request.mjs';

// Its own file: the stop flag is process-wide and cannot be cleared.
const NOW = 1_800_000_000_000;
const railAuthority = () => ({ trustPhase: 'PA-1', trustPolicyAcceptsPA1: true, registry: { state: 'not-used', entries: [], definitions: [] },
  inCodeDefinitions: [{ railId: 'demos-native:DEM', railVersion: 1, phaseHandler: 'pay-dem', governanceAnchoring: 'in-code', signatureValid: true }] });

test('a stop requested as the Listing\'s retained recovery resend opens its pass sends nothing, and the publisher rejects with the readback\'s reason', async () => {
  const w = await anchorFixture({ artifactKinds: ['Listing'], signRpc: async () => 'TEST rpc authentication', now: () => NOW });
  recordCommitmentApprovals(w);
  const resends = [];
  w.source.observeBinding = async () => {};
  w.source.binding = async () => ({ disposition: 'pending' });
  w.source.recoverStorageWrite = async ({ signedTransaction }) => { resends.push(signedTransaction); };
  // The first publication's CREATE is signed and kept by the wallet, and its answer is lost, so it stays issued and pending.
  w.controls.request = async (request) => {
    const signedTransaction = await signSdkCreate(request.transaction, { referenceBlock: 1 });
    await w.journal.put('demo/wallet/lane', { stage: 'broadcast-started', hash: signedTransaction.hash, signedTransaction });
    return { success: false, error: { code: 'outcome_unknown', message: 'TEST answer lost' } };
  };
  // As the kit pass: the stop arrives as the recovery resend's pass opens, and the pass asks the publication's own check.
  let recovering = false;
  w.controls.runCreate = async (operation, work) => {
    if (recovering) { requestStop(); operation.currentAuthorization(); }
    return work({ guardedSigner: (sign) => sign });
  };
  const publish = createDevnetDemoListingPublisher({ anchor: w.open(), sign: (bytes) => seller.signBytes(bytes), scanOwnListings: async () => ({ status: 'ok', anchors: [] }),
    loadRailResolution: railAuthority, runCreate: testRunCreate().runCreate });
  const draft = () => { const value = fixtureListing(seller, { now: NOW }); delete value.signature; return value; };
  await assert.rejects(publish(draft()));
  recovering = true;
  const refused = await publish(draft()).then(() => assert.fail('the publication resolved'), (error) => error);
  assert.equal(stopRequested(), true);
  assert.deepEqual(resends, [], 'the stop sent nothing');
  assert.match(refused.cause?.message ?? refused.message, /^the original demo CREATE has no authenticated inclusion readback \(pending/, `the readback's reason, not the stop: ${refused.message}`);
});
