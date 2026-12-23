// The two operator fields `start` needs from seller.json, called directly: the parser's checks of the enrollment attestation
// key and the receipt fee ceilings, and the producers that turn a parsed config into the enrollment trust pin and the host's
// ceiling pair. Also the start world's fixture node handoff.
import test from 'node:test';
import assert from 'node:assert/strict';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { replayNode } from './helpers/seller-node-wallet-world.mjs';
import { startCliFixtureNode } from './helpers/cli-fixture-node.mjs';
import { FIXTURE_RECEIPT_FEE_CEILINGS, TEST_ENROLLMENT_KEY, startWorld } from './helpers/cli-start-world.mjs';

const { parseSellerConfig, sellerEnrollmentTrustPin, sellerReceiptFeeCeilings, SELLER_APPROVAL_LEDGER_FILE, SellerConfigError } = await import('../src/cli/config.mjs');
const { readListingPublication } = await import('../src/cli/listing-publication-record.mjs');

const TEST_KEY = TEST_ENROLLMENT_KEY.trustedNode.publicKey;
const bytes = (value) => Buffer.from(JSON.stringify(value));
const config = (changes = {}) => ({
  format: 'dacs-seller-config/v1', dataDirectory: '/TEST-seller', keyPath: '/TEST-seller/seller-key.json',
  rpcUrl: 'https://rpc.example.invalid/', publicOrigin: 'https://seller.example.invalid',
  listener: { mode: 'proxy', host: '127.0.0.1', port: 8080 }, directoryOrigin: null,
  listing: { listingId: 'TEST-listing', displayName: 'TEST seller', title: 'TEST text', description: 'TEST description',
    category: 'test.text', tags: ['test'], priceDem: '1.00', deadlineSecAfterCommit: 3600 },
  service: { kind: 'fixed-text', text: 'TEST response' }, sellerApproval: { mode: 'policy' }, ...changes,
});
const refusal = (code, field) => (error) => {
  assert.ok(error instanceof SellerConfigError, String(error));
  assert.deepEqual({ code: error.code, field: error.field }, { code, field });
  return true;
};

test('the parser refuses malformed enrollment attestation keys; the direct config producer refuses an absent key and returns the frozen exact pin for a valid key', () => {
  for (const [label, key] of [['null', null], ['42 characters', TEST_KEY.slice(0, 42)], ['44 characters', `${TEST_KEY}A`], ['padded', `${TEST_KEY}=`],
    ['a non-base64url character', `${TEST_KEY.slice(0, 42)}+`], ['a number', 32], ['noncanonical trailing bits', `${TEST_KEY.slice(0, 42)}B`]]) {
    assert.throws(() => parseSellerConfig(bytes(config({ enrollmentAttestationKey: key }))), refusal('seller_config_invalid', 'enrollmentAttestationKey'), label);
  }
  const withoutKey = parseSellerConfig(bytes(config()));
  assert.equal(Object.hasOwn(withoutKey, 'enrollmentAttestationKey'), false, 'the field stays optional at parse');
  assert.throws(() => sellerEnrollmentTrustPin(withoutKey), refusal('seller_config_incomplete', 'enrollmentAttestationKey'));
  const pin = sellerEnrollmentTrustPin(parseSellerConfig(bytes(config({ enrollmentAttestationKey: TEST_KEY }))));
  assert.ok(Object.isFrozen(pin));
  assert.deepEqual(pin, { chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, publicKey: TEST_KEY });
  assert.deepEqual(pin, TEST_ENROLLMENT_KEY.trustedNode, 'the pin is the published test-only key on the approved chain');
  assert.equal(SELLER_APPROVAL_LEDGER_FILE, 'seller-approvals.jsonl');
});

test('direct config parsing and `sellerReceiptFeeCeilings` reject an absent, partial, malformed, nonpositive or excessive ceiling pair and return the frozen exact valid pair', () => {
  const excessive = '9'.repeat(78);
  for (const [label, ceilings] of [['null', null], ['a list', ['1', '1']], ['a partial pair', { payFeeCeilingOs: '1' }],
    ['an extra key', { ...FIXTURE_RECEIPT_FEE_CEILINGS, extraFeeCeilingOs: '1' }], ['zero', { ...FIXTURE_RECEIPT_FEE_CEILINGS, payFeeCeilingOs: '0' }],
    ['a negative ceiling', { ...FIXTURE_RECEIPT_FEE_CEILINGS, anchorFeeCeilingOs: '-1' }], ['a leading zero', { ...FIXTURE_RECEIPT_FEE_CEILINGS, payFeeCeilingOs: '01' }],
    ['a decimal point', { ...FIXTURE_RECEIPT_FEE_CEILINGS, payFeeCeilingOs: '1.5' }], ['a number', { ...FIXTURE_RECEIPT_FEE_CEILINGS, payFeeCeilingOs: 1 }],
    ['an excessive combined bound', { payFeeCeilingOs: excessive, anchorFeeCeilingOs: '1' }]]) {
    assert.throws(() => parseSellerConfig(bytes(config({ receiptFeeCeilings: ceilings }))), refusal('seller_config_invalid', 'receiptFeeCeilings'), label);
  }
  const withoutCeilings = parseSellerConfig(bytes(config()));
  assert.equal(Object.hasOwn(withoutCeilings, 'receiptFeeCeilings'), false, 'the field stays optional at parse');
  assert.throws(() => sellerReceiptFeeCeilings(withoutCeilings),
    refusal('seller_config_incomplete', 'receiptFeeCeilings.payFeeCeilingOs,receiptFeeCeilings.anchorFeeCeilingOs'));
  assert.throws(() => sellerReceiptFeeCeilings({ ...withoutCeilings, receiptFeeCeilings: { payFeeCeilingOs: '1' } }),
    refusal('seller_config_incomplete', 'receiptFeeCeilings.anchorFeeCeilingOs'));
  const pair = sellerReceiptFeeCeilings(parseSellerConfig(bytes(config({ receiptFeeCeilings: { ...FIXTURE_RECEIPT_FEE_CEILINGS } }))));
  assert.ok(Object.isFrozen(pair));
  assert.deepEqual(pair, FIXTURE_RECEIPT_FEE_CEILINGS);
  assert.deepEqual(Object.keys(pair).sort(), ['anchorFeeCeilingOs', 'payFeeCeilingOs']);
});

test('startWorld returns as `node` the same `replayNode()` instance that `startCliFixtureNode` returned, with callable `fetch` and an `applied` Map that holds the retained Listing CREATE under its transaction hash; replacing `node` with a copy, a wrapper or a fresh node fails the identity check', async (t) => {
  const returned = [];
  const world = await startWorld(t, { node: { observe: (fixture) => returned.push(fixture.node) } });
  assert.equal(returned.length, 1, 'startWorld starts one CLI fixture node');
  const sameNode = (candidate) => candidate === returned[0];
  assert.ok(sameNode(world.node), 'the world hands back the fixture node instance itself');
  assert.equal(typeof world.node.fetch, 'function');
  assert.ok(world.node.applied instanceof Map);
  assert.deepEqual(world.node.applied.get(world.published.projection.hash), world.published.projection);
  assert.deepEqual(world.node.applied.get(world.published.projection.hash).content.data[1].data, world.listing);
  for (const [label, substitute] of [['a copy', { ...world.node }], ['a wrapper', Object.create(world.node)], ['a fresh node', replayNode()],
    ['another fixture node', startCliFixtureNode(t).node]]) assert.equal(sameNode(substitute), false, label);
  const stages = await readListingPublication(world.dataDirectory, world.config.listing.listingId);
  assert.deepEqual(stages.at(-1).listing, world.listing, 'stage 5 holds the Listing the node serves');
  assert.deepEqual(parseSellerConfig(bytes(world.config)).enrollmentAttestationKey, TEST_KEY);
});
