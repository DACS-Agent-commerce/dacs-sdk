// What `dacs-seller listing publish` keeps when it adopts a Listing, read again by every later reader of it: doctor's check 11,
// a repeat of the command, and the testnet admission `dacs-seller start` makes before a seller write. The node answers in the
// recorded form, in which a program names no transaction, and nothing is signed or sent.
// The wallet world is built by seller-node-wallet-world.mjs, so the file that imports it comes first.
import { productionObserveIdentity, registeredSource, sellerWalletWorld } from './helpers/sr2-live-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { seller } = await import('./helpers/protocol-fixture.mjs');
const { identityDouble } = await import('./helpers/init-identity-fixture.mjs');
const { LISTING_ID, SELLER_SEED, installNodeFetch, publishedCreate, scriptedNode, sellerDataDirectory, signedListing, sink } = await import('./helpers/listing-publish-world.mjs');
const { checkPublishedListing } = await import('../src/cli/doctor-listing-check.mjs');
const { runListingPublish } = await import('../src/cli/listing-publish.mjs');
const { readListingPublication } = await import('../src/cli/listing-publication-record.mjs');
const { listingPin } = await import('../src/dacs/purchase-protocol.mjs');
const { readTestnetListingAdmission } = await import('../src/devnet-demo/testnet-listing-admission.mjs');

const JOB_ID = '01J8N4YV7YVYQ4DB7M8T4C7W0A', HISTORY = 'getTransactionHistory';

/** The seller's Listing on a scripted node, its CREATE recording the transport `binding`, and an empty seller data directory. */
async function adoptionWorld(t, binding) {
  const directory = await sellerDataDirectory(t), { listing } = signedListing(directory.config);
  const published = publishedCreate(listing, { alter: (content) => { content.data[1].metadata.networkBinding = structuredClone(binding); } });
  const node = scriptedNode(published);
  installNodeFetch(t, node);
  const publish = async () => {
    const stdout = sink();
    node.calls.length = 0;
    await runListingPublish({ dataDirectory: directory.dataDirectory, stdout, identity: identityDouble(SELLER_SEED) });
    return stdout.text;
  };
  return { ...directory, listing, published, node, publish };
}

test('an adopted Listing keeps its signed CREATE, with which doctor check 11, a repeat publish and the testnet admission of start read it again without the history', async (t) => {
  const wallet = await sellerWalletWorld(t), w = await adoptionWorld(t, wallet.wallet.sourceCapability.transportBinding);
  const { node, published } = w;
  const adopted = await w.publish();
  assert.match(adopted, /^listing: .+\nversion: 1\n$/);
  assert.ok(node.calls.includes(HISTORY), 'the CREATE was found in the history');
  const stage5 = (await readListingPublication(w.dataDirectory, LISTING_ID)).at(-1);
  assert.deepEqual([stage5.origin, stage5.reference.transactionRef.value], ['adopted', published.projection.hash]);
  assert.deepEqual(stage5.signedProjection, published.projection);
  assert.equal(JSON.stringify(stage5.signedProjection.content), JSON.stringify(published.projection.content), 'the stored bytes hash to the transaction hash');

  node.calls.length = 0;
  const { result, authenticatedListing } = await checkPublishedListing({ dataDirectory: w.dataDirectory, config: w.config, sellerClaim: seller.claim, fetchImpl: node.fetch });
  assert.equal(result.status, 'PASS', JSON.stringify(result));
  assert.deepEqual(authenticatedListing, w.listing);
  assert.ok(!node.calls.includes(HISTORY));

  assert.equal(await w.publish(), adopted);
  assert.ok(node.calls.includes('getTxByHash') && !node.calls.includes(HISTORY));

  const admissions = [], transport = registeredSource(wallet, { fixture: { fetchImpl: node.fetch } });
  const admit = (record) => readTestnetListingAdmission({ jobId: JOB_ID, listingPin: listingPin(w.listing), approvalHash: 'a'.repeat(64), phase: 'sign-refusal', stage5: record,
    session: { transport }, binding: wallet.admission.binding, observeIdentity: productionObserveIdentity(wallet), signal: new AbortController().signal,
    admissionLog: { append: async (admission) => { admissions.push(admission); } } });
  node.calls.length = 0;
  assert.equal((await admit(stage5)).disposition, 'admitted');
  assert.equal(admissions.length, 1);
  assert.ok(!node.calls.includes(HISTORY));
  await assert.rejects(admit({ ...stage5, signedProjection: null }), { code: 'invalid' }, 'without the signed CREATE nothing proves the Listing');
  assert.equal(admissions.length, 1, 'a refused read records no admission');
});

test('an adopted Listing whose stored CREATE no longer matches the chain fails doctor check 11 and a repeat publish', async (t) => {
  const wallet = await sellerWalletWorld(t), binding = wallet.wallet.sourceCapability.transportBinding, w = await adoptionWorld(t, binding);
  await w.publish();
  const changes = {
    'another Listing under the same address': (node) => { node.published = publishedCreate(signedListing(w.config, { listing: { title: 'TEST other title' } }).listing); },
    'another signature': ({ published }) => { published.tx.signature = { type: 'ed25519', data: `0x${seller.signBytes(Buffer.from('TEST other bytes')).toString('hex')}` }; },
    'a transaction outside its block': ({ published }) => { published.block.content.ordered_transactions = ['b'.repeat(64)]; },
  };
  for (const [name, change] of Object.entries(changes)) {
    w.node.published = structuredClone(w.published);
    change(w.node);
    const { result, authenticatedListing } = await checkPublishedListing({ dataDirectory: w.dataDirectory, config: w.config, sellerClaim: seller.claim, fetchImpl: w.node.fetch });
    assert.deepEqual([result.status, result.code, result.detail, result.evidence?.readCause, authenticatedListing], ['FAIL', 'listing_publication_unconfirmed', 'read-failed', 'invalid', null], name);
    await assert.rejects(w.publish(), { code: 'listing_publication_unconfirmed', detail: 'read-failed' }, name);
  }
});
