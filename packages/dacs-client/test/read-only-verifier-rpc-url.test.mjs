// The read-only Listing verifier refuses, at construction, an rpcUrl that
// carries credentials, a query or a fragment, before any request is made.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createReadOnlyListingVerifier, ReadOnlyListingError } from '../src/listing/read-only-verifier.mjs';

const DIRECTORY = 'https://directory.invalid';
const PIN = 'ab'.repeat(32);

// Fetch doubles that count every request; none is expected at construction.
function doubles() {
  const counts = { directory: 0, chain: 0 };
  const directoryFetchImpl = async () => {
    counts.directory += 1;
    throw new Error('no Directory request is expected');
  };
  const chainFetchImpl = async () => {
    counts.chain += 1;
    throw new Error('no chain request is expected');
  };
  const options = { directoryOrigin: DIRECTORY, network: 'testnet', pinnedIdentity: PIN, directoryFetchImpl, chainFetchImpl, now: () => 0 };
  return { counts, options };
}

test('an rpcUrl with credentials, a query or a fragment is refused as listing_input_invalid before any request', () => {
  const { counts, options } = doubles();
  const withUserPass = Object.assign(new URL('https://rpc.invalid'), { username: 'alice', password: 'pw' }).href;
  const withUserOnly = Object.assign(new URL('https://rpc.invalid'), { username: 'alice' }).href;
  const withPassOnly = Object.assign(new URL('https://rpc.invalid'), { password: 'pw' }).href;
  for (const rpcUrl of [
    withUserPass,
    withUserOnly,
    withPassOnly,
    'https://@rpc.invalid',
    'https://:@rpc.invalid',
    'https://rpc.invalid:8545?token=abc',
    'https://rpc.invalid?',
    'https://rpc.invalid#section',
    'https://rpc.invalid#',
  ]) {
    assert.throws(() => createReadOnlyListingVerifier({ ...options, rpcUrl }), (error) => {
      assert.ok(error instanceof ReadOnlyListingError, String(error?.stack ?? error));
      assert.equal(error.code, 'listing_read_unavailable');
      assert.equal(error.reason, 'listing_input_invalid');
      assert.equal(error.message, 'listing_input_invalid');
      return true;
    }, rpcUrl);
  }
  assert.deepEqual(counts, { directory: 0, chain: 0 });
});

test('a plain http or https rpcUrl, with or without a path, constructs a verifier', () => {
  const { counts, options } = doubles();
  for (const rpcUrl of ['https://rpc.invalid', 'https://rpc.invalid/rpc', 'http://rpc.invalid:8545/rpc']) {
    const verifier = createReadOnlyListingVerifier({ ...options, rpcUrl });
    assert.equal(typeof verifier.verify, 'function', rpcUrl);
    assert.ok(Object.isFrozen(verifier), rpcUrl);
  }
  assert.deepEqual(counts, { directory: 0, chain: 0 });
});
