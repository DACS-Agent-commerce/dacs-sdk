import assert from 'node:assert/strict';
import test from 'node:test';
import { EXPORT_CLASSIFICATION } from './helpers/kit-guard-classification.mjs';
import { bindSellerReplies, createSellerReplies } from '../src/dacs/seller-replies.mjs';
import { sellerNetworkRelease } from '../src/dacs/two-sided-release.mjs';

test('binding replies and looking up the seller release are classified without signing or sending', () => {
  const reads = [];
  const internals = new Proxy({}, { get: (_, key) => { reads.push(key); } });
  for (let i = 0; i < 2; i++) {
    const replies = createSellerReplies();
    assert.equal(bindSellerReplies(replies.handler, { internals }), replies);
    assert.throws(() => bindSellerReplies(replies.handler, { internals }), /already bound/);
    assert.throws(() => sellerNetworkRelease('unknown'), { code: 'two_sided_release_missing' });
  }
  assert.deepEqual(reads, []);
  const entries = [
    ['src/dacs/seller-replies.mjs', 'bindSellerReplies'],
    ['src/dacs/two-sided-release.mjs', 'sellerNetworkRelease'],
  ];
  assert.deepEqual(entries.filter(([file, name]) => !EXPORT_CLASSIFICATION[file]?.pure.includes(name)), []);
});
