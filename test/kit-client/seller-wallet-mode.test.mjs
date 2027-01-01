import assert from 'node:assert/strict';
import test from 'node:test';
import { installFactoryStandIns, sellerAgentCalls, sessionBuilds } from '../../packages/dacs-seller/test/helpers/cli-start-factory-stand-ins.mjs';

installFactoryStandIns();
const { contentHash, signedBytes } = await import('@kynesyslabs/dacs');
const { purchaseWorld } = await import('../../packages/dacs-seller/test/helpers/cli-start-purchase-world.mjs');
const { paidNetwork } = await import('./whole-purchase-network.mjs');
const { KIT_TP1_VET_MODE } = await import('../../packages/dacs-seller/src/host.mjs');
const { BARE_HASH_DOMAIN } = await import('../../packages/dacs-seller/src/dacs/signature-domain.mjs');
const { verifyTransactionSignature } = await import('../../packages/dacs-seller/src/dacs/transaction-signature.mjs');
const { verifyComponent } = await import('../../packages/dacs-seller/src/dacs/listing.mjs');
const { createDevnetDemoAgreementContextProvider } = await import('../../packages/dacs-seller/src/devnet-demo/agreement-context.mjs');

test('ordinary seller startup keeps the wallet anchor, node calls and Listing signature domain', async t => {
  const world = await purchaseWorld(t, { network: await paidNetwork(t) });
  const { node } = world;
  const before = node.calls.length;
  let anchor;
  const { walletSession } = await world.start({ afterFactory(capabilities) {
    anchor = capabilities.artifactAnchor;
    assert.equal(anchor, capabilities.walletSession.artifactAnchor);
  } });
  assert.equal(KIT_TP1_VET_MODE, 'tp1-g3-orchestrator');
  assert.equal(anchor.vetMode, KIT_TP1_VET_MODE);
  assert.equal(anchor.source, 'dacs-devnet-demo-native-artifacts/v1');
  assert.equal(anchor.writer, world.signer.claim);
  assert.equal(walletSession.artifactAnchor, anchor);
  const inputs = sessionBuilds.at(-1).args[0];
  assert.equal(inputs.walletSession.artifactAnchor, anchor);
  assert.equal(Object.hasOwn(inputs.session, 'evidenceFetch'), false);
  const agent = sellerAgentCalls().at(-1).args[0];
  assert.equal(agent.nativeArtifactAnchor.vetMode, anchor.vetMode);
  assert.equal(agent.vetMode, anchor.vetMode);
  assert.deepEqual(node.calls.slice(before).map(({ body, url }) => body?.params?.[0]?.message ?? new URL(url).pathname.split('/')[1]), [
    'getBlockByNumber', 'storage-program', 'getTxByHash', 'getTransactionStatus',
    'getNetworkInfo', 'getBlockByNumber', 'getTransactionStatus', 'searchStoragePrograms',
    'getBlockByNumber', 'getBlockByNumber', 'getBlockByNumber', 'getBlockByNumber',
  ]);
  assert.deepEqual(world.signatures, []);
  assert.equal(node.broadcasts.length, 1);
  const { signature, ...draft } = world.listing;
  assert.ok(verifyComponent({ signedBytes: Buffer.from(signedBytes('dacs-listing:v1:', contentHash(draft))), signature }));
  const [listing] = node.broadcasts;
  assert.equal(listing.content.data[1].metadata.artifactKind, 'Listing');
  assert.ok(verifyTransactionSignature({ address: world.signer.address, hash: listing.hash, signature: listing.signature.data, domain: BARE_HASH_DOMAIN }));
});

test('a counterparty provider refuses the ordinary wallet anchor before using it', async t => {
  const { createSellerWalletSession, walletSessionWorld } = await import('../../packages/dacs-seller/test/helpers/seller-wallet-session-world.mjs');
  const world = await walletSessionWorld(t);
  const { artifactAnchor: anchor, runCreate } = world.port;
  const before = world.node.calls.length;
  assert.throws(() => createSellerWalletSession({ ...world.options, vetMode: 'counterparty' }),
    /unknown createSellerWalletSession option: vetMode/);
  assert.throws(() => createDevnetDemoAgreementContextProvider({ anchor, runCreate, vetMode: 'counterparty' }),
    { name: 'TypeError', message: /composed in different Vet modes/ });
  assert.equal(anchor.vetMode, 'tp1-g3-orchestrator');
  assert.equal(world.node.calls.length, before);
  assert.equal(world.keyLoads, 0);
  assert.deepEqual(world.issuanceJournals(), []);
});
