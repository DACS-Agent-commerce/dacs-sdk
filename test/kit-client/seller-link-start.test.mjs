import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import './test-loader.mjs';
import { twoSidedTest } from '../../packages/dacs-seller/test/helpers/two-sided-cases.mjs';

register('./whole-purchase-mode.mjs', import.meta.url);
register('./seller-release-fixture.mjs', import.meta.url, { data: { omit: 'complete' } });
const { installFactoryStandIns } = await import('../../packages/dacs-seller/test/helpers/cli-start-factory-stand-ins.mjs');
installFactoryStandIns();
const { createPaidWorld } = await import('./paid-world.mjs');
const { paidNetwork } = await import('./whole-purchase-network.mjs');

test('counterparty start refreshes empty links only for the published seller', async t => {
  const network = await paidNetwork(t);
  Object.assign(network.config, { clockUncertaintyMs: 17, maxFutureSkewMs: 21 });
  const world = await createPaidWorld(t, { seams: {}, network });
  assert.ok(world.started.host.sessions);
  assert.deepEqual(JSON.parse(readFileSync(join(world.dataDirectory, 'domain-links.json'), 'utf8')), []);
  const { node, signer } = world;
  assert.deepEqual(node.broadcasts.map(tx => tx.content.data[1].metadata.artifactKind), ['Listing']);
  const read = async (...params) => (await node.fetch(network.endpoint, {
    method: 'POST', body: JSON.stringify({ method: 'gcr_routine', params: [{ method: 'getIdentities', params }] }),
  })).json();
  const address = '0x' + signer.claim.slice('did:demos:agent:'.length);
  for (let i = 0; i < 2; i++) {
    const reply = await read(address);
    assert.equal(reply.result, 200);
    assert.deepEqual(reply.response, { account: address, web2: { domain: [] } });
  }
  assert.equal((await read(world.options.buyerAddress)).result, 400);
  assert.equal((await read(address, address)).result, 400);
  assert.equal(node.broadcasts.length, 1);
});

// Only the two-sided build takes `ownCredentials` in seller.json.
twoSidedTest(import.meta.url)('publication can read the seller identity before choosing a credential, including after restart', async t => {
  const { newDataDirectory, purchaseWorld } = await import('../../packages/dacs-seller/test/helpers/cli-start-purchase-world.mjs');
  const { writeConfig } = await import('../../packages/dacs-seller/test/helpers/listing-publish-world.mjs');
  const { dataDirectory, config } = await newDataDirectory(t, value => ({ ...value, ownCredentials: ['domain:a.example.com'] }));
  const publish = async () => purchaseWorld(t, { dataDirectory, network: await paidNetwork(t) });
  // This seller exists but has no domain links. Distinguish that from an unreadable account.
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(publish(), { code: 'own_credential_not_found' });
  }
  writeConfig(dataDirectory, { ...config, ownCredentials: [] });
  const { node, signer, listing } = await publish();
  assert.equal(listing.seller.identity.presentedBy, signer.claim);
  assert.deepEqual(node.broadcasts.map(tx => tx.content.data[1].metadata.artifactKind), ['Listing']);
});
