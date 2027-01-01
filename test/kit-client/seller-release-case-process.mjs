import assert from 'node:assert/strict';
import { mock } from 'node:test';

const signing = { shardSize: 4, commitLock: true, widePoolFrom: null };
const release = {
  genesisHash: (process.argv[2] === 'lower' ? 'ab' : 'Ab').repeat(32),
  height: 7, hash: 'c'.repeat(64), signing,
  approvedPolicyDigest: 'd'.repeat(64), finalResultFrom: 'not-active',
};
const next = { ...release, genesisHash: 'e'.repeat(64), height: 9 };
const table = new URL('./releaseBlocks.js', import.meta.resolve('@kynesyslabs/dacs/evidence'));
mock.module(table, { namedExports: { RELEASE_BLOCKS: [release, next] } });
const { startFor } = await import('@kynesyslabs/dacs/evidence');
const { sellerNetworkRelease } = await import('../../packages/dacs-seller/src/dacs/two-sided-release.mjs');

for (const genesisHash of ['aB'.repeat(32), 'AB'.repeat(32), 'ab'.repeat(32)]) {
  const { checkpoint } = startFor({ genesisHash }, signing, null);
  assert.deepEqual(checkpoint, { height: release.height, hash: release.hash });
  assert.equal(sellerNetworkRelease(genesisHash), release);
}
for (const unknown of [null, 42, 'f'.repeat(64), ' ' + release.genesisHash]) {
  assert.throws(() => sellerNetworkRelease(unknown), { code: 'two_sided_release_missing' });
}
assert.equal(sellerNetworkRelease(next.genesisHash), next);
