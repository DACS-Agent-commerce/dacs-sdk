// The payment rail a listing verdict may use, and the readbacks it may reuse, on each selected network. All wallets are synthetic.
import assert from 'node:assert/strict';
import test from 'node:test';
import { activeRig, withRigProfile } from '@kynesyslabs/dacs/rig';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { createEphemeralWallet } from '../../packages/dacs-client/test/fixtures/wallet.mjs';
import { fixtureListing, fixtureLocator, summaryFor } from '../../packages/dacs-client/test/fixtures/listings.mjs';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from '../../packages/dacs-client/test/helpers/purchase-admission-hook.mjs';
import { fakeNode } from './fake-node.mjs';

installPurchaseAdmissionHook();
(await loadAdmissionDouble()).setPurchaseAdmission('testnet-tp1');
const { createListingVerifier } = await import('../../packages/dacs-client/src/dacs/verification.mjs');

const quiet = { write() {} };
const CHECKED_AT = Date.UTC(2026, 2, 1);
const PUBLIC_GENESIS = TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
const seller = createEphemeralWallet();
const locator = fixtureLocator('TEST-rig-rail');
const publicListing = fixtureListing(seller, { now: CHECKED_AT });
// Under a profile a Listing names one of the profile's own seller origins (fake-node.mjs).
const rigListing = fixtureListing(seller, { now: CHECKED_AT, publicEndpoint: 'http://127.0.0.1:8787' });
const currentListing = () => (activeRig() ? rigListing : publicListing);
const selection = { listingId: publicListing.listingId, version: publicListing.listingVersion, seller: seller.claim };
const directory = {
  origin: 'https://directory.invalid', evidenceMode: 'public-directory-read',
  findSummary: async () => summaryFor(currentListing(), locator, { observedAt: CHECKED_AT - 1000 }),
  getListingDetail: async () => currentListing(),
};

// A chain reader pinned to `pinned` whose node reports `reported()`; it counts its storage reads.
function chainReader({ pinned, reported = async () => ({ identity: pinned }) }) {
  const reader = {
    reads: 0, rpcOrigin: 'https://rpc.invalid', network: 'testnet', evidenceMode: 'public-chain-read', pinnedIdentity: pinned, networkIdentity: reported,
    readStorageProgram: async () => { reader.reads += 1; return { status: 'found', owner: seller.address, data: currentListing() }; },
  };
  return reader;
}
const verdict = (chain) => createListingVerifier({ directory, chain, now: () => CHECKED_AT }).verify(selection);
const failures = ({ checks }) => checks.filter(({ ok }) => !ok).map(({ name, detail }) => `${name}: ${detail}`);
const NO_RAIL = ['standard-reader-verified: indeterminate at step 8: malformed-rail-authority'];

test('a selected profile releases its own rail only for a node that reports the profile\'s genesis', async (t) => {
  const node = await fakeNode(t), genesis = node.chain.genesisHash;
  await withRigProfile(node.options.out, async (rig) => {
    const passed = await verdict(chainReader({ pinned: genesis }));
    assert.deepEqual(failures(passed), []);
    assert.equal(passed.transactable, true);
    assert.deepEqual(passed.evidence.networkProfile, rig.stamp);

    const refused = {
      'a reader pinned to the public testnet': { pinned: PUBLIC_GENESIS },
      'a node that reports the public testnet': { pinned: genesis, reported: async () => ({ identity: PUBLIC_GENESIS }) },
      'a node that reports another chain': { pinned: genesis, reported: async () => ({ identity: '9'.repeat(64) }) },
      'a node that reports no chain': { pinned: genesis, reported: async () => ({}) },
      'a failed chain read': { pinned: genesis, reported: async () => { throw new Error('TEST chain read failed'); } },
      'a reader without a pin': { pinned: undefined, reported: async () => ({ identity: genesis }) },
    };
    for (const [name, parts] of Object.entries(refused)) {
      const result = await verdict(chainReader(parts));
      assert.deepEqual(failures(result), NO_RAIL, name);
      assert.deepEqual([result.transactable, result.listing], [false, undefined], name);
    }
  }, quiet);
});

test('without a profile the rail stays with the public testnet, also after a profile was used', async (t) => {
  const node = await fakeNode(t);
  const publicResult = await verdict(chainReader({ pinned: PUBLIC_GENESIS }));
  assert.deepEqual(failures(publicResult), []);
  assert.equal('networkProfile' in publicResult.evidence, false);
  await withRigProfile(node.options.out, async () => {
    assert.equal((await verdict(chainReader({ pinned: node.chain.genesisHash }))).transactable, true);
  }, quiet);
  assert.deepEqual(failures(await verdict(chainReader({ pinned: node.chain.genesisHash }))), NO_RAIL);
  assert.deepEqual(await verdict(chainReader({ pinned: PUBLIC_GENESIS })), publicResult);
});

test('one verifier never reuses a readback of another network for the same purchase', async (t) => {
  // Both profiles name the same genesis and differ only in their node address.
  const first = await fakeNode(t), second = await fakeNode(t);
  assert.equal(first.chain.genesisHash, second.chain.genesisHash);
  assert.notEqual(first.hash, second.hash);
  const chain = chainReader({ pinned: PUBLIC_GENESIS });
  const genesis = () => activeRig()?.chain.genesisHash ?? PUBLIC_GENESIS;
  Object.defineProperty(chain, 'pinnedIdentity', { get: genesis });
  chain.networkIdentity = async () => ({ identity: genesis() });
  const verifier = createListingVerifier({ directory, chain, now: () => CHECKED_AT, cacheImmutable: true });
  const readsOf = async (options = {}) => {
    const before = chain.reads, result = await verifier.verify({ ...selection, purchaseId: 'TEST-purchase', ...options });
    assert.deepEqual(failures(result), []);
    return chain.reads - before;
  };
  const under = (node, options) => withRigProfile(node.options.out, () => readsOf(options), quiet);

  assert.deepEqual([await readsOf(), await readsOf()], [1, 0], 'the public testnet reuses its own readback');
  assert.deepEqual([await under(first), await under(first)], [1, 0], 'the first profile reads once for itself');
  assert.deepEqual([await under(second), await under(second)], [1, 0], 'the second profile reads once for itself');
  assert.deepEqual([await readsOf(), await under(first), await under(second)], [0, 0, 0], 'every network keeps its own readback');
  assert.equal(await under(first, { fresh: true }), 1, 'a fresh read always asks the chain');
});
