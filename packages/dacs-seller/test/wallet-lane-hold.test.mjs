// Pure read-only wallet-hold classification: matches the rules in artifact-anchor.mjs and sdk-provider.mjs,
// keeping chain-proven failed writes free and holding withheld broadcasts and unrecorded wallet rows.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blockingSourceRows, findHeldWrite, isBlockingWalletLaneRow, isFreeTransportRow, isProvenOnChainFailure, isWithheldTransportRow } from '../src/devnet-demo/wallet-lane-hold.mjs';

const OWNER = `0x${'1'.repeat(64)}`;
const LANE_KEY = `devnet/native-wallet/${JSON.stringify(['TEST-network', 'cd'.repeat(32), OWNER])}`;
const HASH_A = 'aa'.repeat(32);
const HASH_B = 'bb'.repeat(32);
const COMPETING_HASH = 'cc'.repeat(32);
const isLane = (key) => key === LANE_KEY;

const signedTx = (hash, { kind = 'Listing', own = true, nonce = 7, logicalAddress = 'dacs1:listing:test:1', from = OWNER } = {}) => ({
  hash,
  content: {
    from,
    nonce,
    data: ['storageProgram', { metadata: { logicalAddress, artifactKind: kind, ...(own ? { artifactBinding: { version: '1' } } : {}) } }],
  },
});

const transportRow = (stage, { hash = HASH_A, kind = 'Listing', own = true, nonce = 7, logicalAddress = 'dacs1:listing:test:1', ...extra } = {}) => ({
  stage,
  hash,
  nonce,
  signedTransaction: signedTx(hash, { kind, own, nonce, logicalAddress }),
  ...extra,
});

test('a withheld broadcast holds the wallet with reason withheld_before_send', () => {
  const row = transportRow('failed', { failure: { withheld: true }, storageWriteTries: { count: 0, lastAt: 1000 } });
  assert.equal(isWithheldTransportRow(row), true);
  assert.equal(isProvenOnChainFailure(row), false);
  assert.equal(isFreeTransportRow(row), false);
  assert.deepEqual(findHeldWrite({
    sourceRows: [[LANE_KEY, row], [`devnet/native-transfer/${HASH_A}`, row]],
    artifactRows: [[`demo/wallet/lane`, { stage: 'broadcast-started', hash: HASH_A, nonce: 7, signedTransaction: row.signedTransaction }]],
    isNativeWalletLaneKey: isLane,
  }), {
    state: 'held',
    write: { hash: HASH_A, kind: 'Listing', nonce: 7, tries: 0, lastTryAt: 1000, reason: 'withheld_before_send' },
  });
  // Even without a demo/wallet row (e.g. transport lane alone), the withheld lane holds the wallet.
  assert.equal(findHeldWrite({ sourceRows: [[LANE_KEY, row]], artifactRows: [], isNativeWalletLaneKey: isLane }).state, 'held');
  // The shared rule matches reconcilePriorSourceLane for the owner.
  assert.equal(blockingSourceRows([[LANE_KEY, row]], [], { owner: OWNER, includeProvenOnChainFailure: true }).length, 1);
});

test('a wallet row at broadcast-started with no transport lane row holds the wallet with reason stopped_before_send', () => {
  const walletRow = { stage: 'broadcast-started', hash: HASH_A, nonce: 1, signedTransaction: signedTx(HASH_A, { nonce: 1 }) };
  assert.equal(isBlockingWalletLaneRow('demo/wallet/lane', walletRow), true);
  assert.deepEqual(findHeldWrite({
    sourceRows: [],
    artifactRows: [['demo/wallet/lane', walletRow]],
    isNativeWalletLaneKey: isLane,
  }), {
    state: 'held',
    write: { hash: HASH_A, kind: 'Listing', nonce: 1, tries: undefined, lastTryAt: undefined, reason: 'stopped_before_send' },
  });
  // Also held when the transport lane holds an earlier observed write while demo/wallet has the new started write.
  const earlierObserved = transportRow('observed', { hash: HASH_B, nonce: 0 });
  assert.deepEqual(findHeldWrite({
    sourceRows: [[LANE_KEY, earlierObserved]],
    artifactRows: [['demo/wallet/lane', walletRow]],
    isNativeWalletLaneKey: isLane,
  }), {
    state: 'held',
    write: { hash: HASH_A, kind: 'Listing', nonce: 1, tries: undefined, lastTryAt: undefined, reason: 'stopped_before_send' },
  });
  // Once demo/wallet reaches broadcast-accepted and transport is observed, the wallet is free.
  assert.deepEqual(findHeldWrite({
    sourceRows: [[LANE_KEY, earlierObserved]],
    artifactRows: [['demo/wallet/lane', { ...walletRow, stage: 'broadcast-accepted' }]],
    isNativeWalletLaneKey: isLane,
  }), { state: 'free' });
});

test('a failed write whose execution on the chain is proven stays free, while an unproven failed write stays held', () => {
  const provenNonceFence = transportRow('failed', { failure: { blockNumber: 42, nonceFence: 6 } });
  const provenSuperseded = transportRow('failed', { failure: { blockNumber: 42, supersededByHash: COMPETING_HASH } });
  for (const row of [provenNonceFence, provenSuperseded]) {
    assert.equal(isProvenOnChainFailure(row), true);
    assert.equal(isFreeTransportRow(row), true);
    assert.deepEqual(findHeldWrite({ sourceRows: [[LANE_KEY, row]], artifactRows: [], isNativeWalletLaneKey: isLane }), { state: 'free' });
  }
  const unproven = [
    transportRow('failed'),
    transportRow('failed', { failure: { blockNumber: 42 } }),
    transportRow('failed', { failure: { blockNumber: -1, nonceFence: 6 } }),
    transportRow('failed', { failure: { blockNumber: 42, nonceFence: -1 } }),
    transportRow('failed', { failure: { blockNumber: 42, supersededByHash: 'not-a-hash' } }),
    transportRow('failed', { failure: { blockNumber: 42, nonceFence: 6, withheld: true } }),
  ];
  for (const row of unproven) {
    assert.equal(isProvenOnChainFailure(row), false, JSON.stringify(row.failure));
    const report = findHeldWrite({ sourceRows: [[LANE_KEY, row]], artifactRows: [], isNativeWalletLaneKey: isLane });
    assert.equal(report.state, 'held', JSON.stringify(row.failure));
    assert.equal(report.write.reason, row.failure?.withheld === true ? 'withheld_before_send' : 'not_sent_again');
  }
});

test('a superseded refused transport intent does not hold the wallet once its replacement is observed', () => {
  const refusedOld = transportRow('broadcast-answered', { hash: HASH_A, nonce: 7, logicalAddress: 'dacs1:listing:test:1' });
  const observedNew = transportRow('observed', { hash: HASH_B, nonce: 8, logicalAddress: 'dacs1:listing:test:1' });
  const replacementArtifact = {
    stage: 'verified',
    hash: HASH_B,
    supersedes: { hash: HASH_A, transaction: refusedOld.signedTransaction },
  };
  assert.deepEqual(findHeldWrite({
    sourceRows: [[LANE_KEY, observedNew], [`devnet/native-transfer/${HASH_A}`, refusedOld], [`devnet/native-transfer/${HASH_B}`, observedNew]],
    artifactRows: [['demo/artifact/a', replacementArtifact], ['demo/wallet/lane', { stage: 'broadcast-accepted', hash: HASH_B, nonce: 8, signedTransaction: observedNew.signedTransaction }]],
    isNativeWalletLaneKey: isLane,
  }), { state: 'free' });
});

test('a wallet row at broadcast-started stays held even when its transport row is released, and is free at broadcast-accepted', () => {
  const released = transportRow('failed', {
    failure: { blockNumber: 42, supersededByHash: COMPETING_HASH },
    storageWriteTries: { count: 0, lastAt: 1000 },
  });
  const walletRow = { stage: 'broadcast-started', hash: HASH_A, nonce: 7, signedTransaction: released.signedTransaction };
  assert.deepEqual(findHeldWrite({
    sourceRows: [[LANE_KEY, released], [`devnet/native-transfer/${HASH_A}`, released]],
    artifactRows: [['demo/wallet/lane', walletRow]],
    isNativeWalletLaneKey: isLane,
  }), {
    state: 'held',
    write: { hash: HASH_A, kind: 'Listing', nonce: 7, tries: 0, lastTryAt: 1000, reason: 'none' },
  });
  assert.deepEqual(findHeldWrite({
    sourceRows: [[LANE_KEY, released], [`devnet/native-transfer/${HASH_A}`, released]],
    artifactRows: [['demo/wallet/lane', walletRow], [`demo/recovery/${HASH_A}`, { stage: 'held', reason: 'number_used_proof_refused' }]],
    isNativeWalletLaneKey: isLane,
  }), {
    state: 'held',
    write: { hash: HASH_A, kind: 'Listing', nonce: 7, tries: 0, lastTryAt: 1000, reason: 'number_used_proof_refused' },
  });
  assert.deepEqual(findHeldWrite({
    sourceRows: [[LANE_KEY, released], [`devnet/native-transfer/${HASH_A}`, released]],
    artifactRows: [['demo/wallet/lane', { ...walletRow, stage: 'broadcast-accepted' }]],
    isNativeWalletLaneKey: isLane,
  }), { state: 'free' });
});

test('a write recorded as failed in a block stays held with reason failed_in_block', () => {
  const rowWithTries = transportRow('broadcast-accepted', { storageWriteTries: { count: 1, lastAt: 2000 } });
  const rowWithoutTries = transportRow('broadcast-accepted');
  const recovery = [`demo/recovery/${HASH_A}`, { stage: 'held', reason: 'failed_in_block' }];
  assert.deepEqual(findHeldWrite({
    sourceRows: [[LANE_KEY, rowWithTries]],
    artifactRows: [recovery],
    isNativeWalletLaneKey: isLane,
  }), {
    state: 'held',
    write: { hash: HASH_A, kind: 'Listing', nonce: 7, tries: 1, lastTryAt: 2000, reason: 'failed_in_block' },
  });
  assert.deepEqual(findHeldWrite({
    sourceRows: [[LANE_KEY, rowWithoutTries]],
    artifactRows: [recovery],
    isNativeWalletLaneKey: isLane,
  }), {
    state: 'held',
    write: { hash: HASH_A, kind: 'Listing', nonce: 7, tries: undefined, lastTryAt: undefined, reason: 'failed_in_block' },
  });
});

for (const [sent, status] of [
  [false, 'Never sent. Closed to sends.'],
  [true, 'Sent with unknown outcome. Closed to further sends.'],
  [undefined, 'Send history not yet classified. Closed to sends.'],
]) {
  test(`a closed commitment reports its send history and pending proof. ${status}`, () => {
    const commitmentClose = { hash: HASH_A, nonce: 7, reason: 'waiting for closing block' };
    if (sent !== undefined) commitmentClose.sent = sent;
    const row = { input: { artifactKind: 'FinalityCommitmentRecord' }, commitmentClose };
    const held = findHeldWrite({ sourceRows: [], artifactRows: [['demo/artifact/order', row]], isNativeWalletLaneKey: isLane });
    assert.equal(held.state, 'held');
    assert.equal(held.write.reason, `Commitment deadline reached. ${status} Number held for proof of non-execution. waiting for closing block.`);
  });
}
