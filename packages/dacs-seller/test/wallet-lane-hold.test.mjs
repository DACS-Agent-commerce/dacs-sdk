// Pure read-only wallet-hold classification: matches the rules in artifact-anchor.mjs and sdk-provider.mjs,
// keeping chain-proven failed writes free and holding withheld broadcasts and unrecorded wallet rows.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blockingSourceRows, findHeldWrite, isBlockingWalletLaneRow, isFreeTransportRow, isProvenOnChainFailure, isReleasedRow, isWithheldTransportRow } from '../src/devnet-demo/wallet-lane-hold.mjs';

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
  const legacy = transportRow('failed', { failure: { blockNumber: 42, supersededByHash: COMPETING_HASH } });
  for (const row of [provenNonceFence]) {
    assert.equal(isProvenOnChainFailure(row), true);
    assert.equal(isFreeTransportRow(row), true);
    assert.deepEqual(findHeldWrite({ sourceRows: [[LANE_KEY, row]], artifactRows: [], isNativeWalletLaneKey: isLane }), { state: 'free' });
  }
  const unproven = [
    legacy,
    transportRow('failed'),
    transportRow('failed', { failure: { blockNumber: 42 } }),
    transportRow('failed', { failure: { blockNumber: -1, nonceFence: 6 } }),
    transportRow('failed', { failure: { blockNumber: 42, nonceFence: -1 } }),
    transportRow('failed', { failure: { blockNumber: 42, supersededByHash: 'not-a-hash' } }),
    transportRow('failed', { failure: { blockNumber: 42, nonceFence: 6, withheld: true } }),
  ];
  for (const row of unproven) {
    assert.equal(isProvenOnChainFailure(row), false, JSON.stringify(row.failure));
    assert.equal(isFreeTransportRow(row), false, JSON.stringify(row.failure));
    const report = findHeldWrite({ sourceRows: [[LANE_KEY, row]], artifactRows: [], isNativeWalletLaneKey: isLane });
    assert.equal(report.state, 'held', JSON.stringify(row.failure));
    assert.equal(report.write.reason, row === legacy ? 'awaiting_chain_proof' : row.failure?.withheld === true ? 'withheld_before_send' : 'not_sent_again');
  }
});

test('a retained transaction needs its own proof to free the wallet', () => {
  const closing = { build: '1.0.0-rc.33', block: { number: 42, hash: 'dd'.repeat(32) } }, tries = { storageWriteTries: { count: 0, lastAt: 1000 }, closing };
  const ended = (failure) => {
    const row = transportRow('failed', { failure: { blockNumber: 42, ...failure }, ...tries });
    row.signedTransaction.content.type = 'storageProgram';
    return row;
  };
  const freed = ended({ supersededByHash: COMPETING_HASH }), proven = ended({ nonceFence: 6 });
  assert.deepEqual([freed, proven].map((row) => [isProvenOnChainFailure(row), isReleasedRow(row), isFreeTransportRow(row)]), [[false, false, false], [true, true, true]]);
  assert.deepEqual([isProvenOnChainFailure, isReleasedRow].map((reads) => reads(ended({ supersededByHash: COMPETING_HASH, nonceFence: 6 }))), [false, false], 'a row that names both proves nothing');
  for (const key of [LANE_KEY, `devnet/native-transfer/${HASH_A}`]) {
    assert.deepEqual(blockingSourceRows([[key, freed]], [], { owner: OWNER, isNativeWalletLaneKey: isLane }), [[key, freed]]);
    assert.deepEqual(blockingSourceRows([[key, freed]], [], { owner: OWNER, isNativeWalletLaneKey: isLane, includeProvenOnChainFailure: true }), [[key, freed]]);
    assert.deepEqual(findHeldWrite({ sourceRows: [[key, freed]], artifactRows: [], isNativeWalletLaneKey: isLane }), {
      state: 'held', write: { hash: HASH_A, kind: 'Listing', nonce: 7, tries: 0, lastTryAt: 1000, reason: 'awaiting_chain_proof' },
    });
  }
});

test('a proven end frees the wallet only when its closing block names a node build with an execution window', () => {
  const block = { number: 42, hash: 'dd'.repeat(32) };
  const ended = closing => {
    const row = transportRow('failed', { failure: { blockNumber: 42, nonceFence: 6 }, storageWriteTries: { count: 0, lastAt: 1000 }, closing });
    row.signedTransaction.content.type = 'storageProgram';
    return row;
  };
  const report = row => findHeldWrite({ sourceRows: [[LANE_KEY, row], [`devnet/native-transfer/${HASH_A}`, row]], artifactRows: [], isNativeWalletLaneKey: isLane });
  const proven = ended({ build: '1.0.0-rc.33', block });
  assert.deepEqual([isReleasedRow(proven), isFreeTransportRow(proven), report(proven)], [true, true, { state: 'free' }]);
  for (const build of [undefined, null, 33, '', '0.9.8', '1.0.0-rc.34']) {
    const row = ended({ block, ...(build === undefined ? {} : { build }) });
    assert.deepEqual([isReleasedRow(row), isFreeTransportRow(row)], [false, false], String(build));
    assert.deepEqual(report(row), { state: 'held', write: { hash: HASH_A, kind: 'Listing', nonce: 7, tries: 0, lastTryAt: 1000, reason: 'closing_without_build' } }, String(build));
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
    failure: { blockNumber: 42, nonceFence: 6 },
    closing: { build: '1.0.0-rc.33', block: { number: 42, hash: HASH_B } },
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

test('a proven commitment is free only when its closing block names a known node build', () => {
  const report = closingBlock => {
    const commitmentClose = { hash: HASH_A, nonce: 7, resolved: true, neverRuns: true, proven: true, sent: false, reason: 'proof recorded', ...(closingBlock ? { closingBlock } : {}) };
    const row = { input: { artifactKind: 'FinalityCommitmentRecord' }, commitmentClose };
    return findHeldWrite({ sourceRows: [], artifactRows: [['demo/artifact/order', row]], isNativeWalletLaneKey: isLane });
  };
  const block = { number: 100, hash: 'dd'.repeat(32) }, states = '[[true,null],[null,null]]';
  assert.deepEqual(report({ ...block, build: `1.0.0-rc.33 ${states}` }), { state: 'free' });
  assert.equal(report().write.hash, HASH_A);
  for (const build of [undefined, null, '', `0.9.8 ${states}`, `1.0.0-rc.34 ${states}`]) {
    const { state, write } = report({ ...block, build });
    assert.deepEqual([state, write.hash, write.nonce], ['held', HASH_A, 7], String(build));
    assert.match(write.reason, /closing block 100 names no known node build.*Only a person can close it\.$/);
  }
});

test('a fresh index reads the archived Vet signature domain and retains disagreements', async () => {
  const { indexKeptSignatureDomains } = await import('../src/devnet-demo/artifact-projection-check.mjs');
  const saved = { activated: true, chainId: 42 };
  const archived = signatureDomain => ['demo/wallet/old', { stage: 'retired', withheldVet: { hash: HASH_A, signatureDomain } }];
  const transfer = [`devnet/native-transfer/${HASH_A}`, { stage: 'failed', withheldVet: { hash: HASH_A, signatureDomain: saved } }];
  const reopen = (source, wallet) => indexKeptSignatureDomains(...JSON.parse(JSON.stringify([source, wallet])));
  assert.equal(reopen([], [archived(saved)]).get(HASH_A)?.chainId, 42);
  assert.equal(reopen([transfer], []).get(HASH_A)?.chainId, 42);
  assert.equal(reopen([transfer], [archived({ activated: false, chainId: null })]).get(HASH_A), null);
  assert.equal(reopen([transfer], [archived(null)]).get(HASH_A), null);
  assert.equal(reopen([], [archived(undefined)]).has(HASH_A), false);
});

test('wallet status waits for the final Vet publication save', () => {
  const artifactKind = 'CompositeVerificationRecord';
  const vetClose = { operationId: 'demo/artifact/vet', hash: HASH_A, artifactHash: HASH_B, nonce: 7 };
  const transaction = signedTx(HASH_A, { kind: artifactKind });
  const marked = { stage: 'issued', hash: HASH_A, input: { artifactKind }, transaction, vetClose };
  const intent = { stage: 'failed', closing: { block: null }, vetClose, withheldVet: { hash: HASH_A, signedTransaction: transaction } };
  const status = (row, sourceRows) => findHeldWrite({ artifactRows: [[vetClose.operationId, row]], sourceRows, isNativeWalletLaneKey: isLane });
  const saved = [[`devnet/native-transfer/${HASH_A}`, intent]];
  for (const source of [[], saved]) {
    const report = status(marked, source);
    assert.equal(report.state, 'held');
    assert.deepEqual([report.write.hash, report.write.nonce, report.write.kind], [HASH_A, 7, artifactKind]);
  }
  assert.equal(status({ ...marked, stage: 'retired' }, saved).state, 'free');
  assert.equal(isFreeTransportRow(intent), true);
  assert.equal(isFreeTransportRow({ ...intent, closing: undefined }), false);
  assert.equal(isFreeTransportRow({ ...intent, withheldVet: { ...intent.withheldVet, included: true } }), false);
  assert.equal(isBlockingWalletLaneRow('demo/wallet/lane', intent), true);
});

for (const state of ['dispatch-started', 'dispatch-withheld']) test(`status holds a signed commitment awaiting chain proof with only a ${state} history entry`, async () => {
  const { heldConfirmation } = await import('../src/devnet-demo/job-create-continuation.mjs');
  const { confirmedLine } = await import('./helpers/commitment-close-world.mjs');
  const { tx, key, rows } = confirmedLine();
  const [name, record] = rows.at(-1);
  const history = [rows[0], [name.replace(/confirm-unknown$/, state), { ...record, state }]];
  const input = { artifactKind: 'FinalityCommitmentRecord' };
  const artifacts = [[key, { input, transaction: { content: tx.content }, stage: 'issued' }]];
  const expected = { state: 'held', write: { kind: input.artifactKind, hash: tx.hash, nonce: tx.content.nonce, reason: 'awaiting_chain_proof' } };
  assert.deepEqual(await heldConfirmation(history, artifacts, async () => []), expected);
  assert.equal(await heldConfirmation([...history, [`devnet/native-transfer/${tx.hash}`, { hash: tx.hash, stage: 'observed' }]], artifacts, async () => []), null);
});

test('a saved approval with a number-use decision waits for its own proof or observation', () => {
  const commitmentClose = { hash: HASH_A, nonce: 7, resolved: true, proven: true, neverRuns: true, numberUsedBy: HASH_B };
  const row = { input: { artifactKind: 'FinalityCommitmentRecord' }, commitmentClose };
  const read = () => findHeldWrite({ sourceRows: [], artifactRows: [['demo/artifact/order', row]], isNativeWalletLaneKey: isLane });
  assert.equal(read().state, 'held');
  commitmentClose.observed = true;
  assert.equal(read().state, 'free');
});

test('explicit and automatic resumes share the saved confirmation interval', async () => {
  const { reserveConfirmation, confirmationDue } = await import('../src/devnet-demo/job-create-continuation.mjs');
  const input = { logicalAddress: 'delivery', artifactKind: 'Deliverable' };
  const writes = [];
  let at = 599_999;
  const anchor = { now: () => at, keyFor: key => key, journal: { put: async (key, row) => writes.push([key, row]) } };
  const state = { retained: { input, confirmationTries: { lastAt: 0, count: 0 } } };
  assert.equal(confirmationDue(state.retained, at), false);
  await assert.rejects(reserveConfirmation(anchor, state), /not due/);
  assert.equal(writes.length, 0);
  at++;
  await reserveConfirmation(anchor, state);
  assert.deepEqual(writes, [['delivery', { input, confirmationTries: { lastAt: at, count: 1 } }]]);
  anchor.continuation = {};
  at += 1_199_999;
  await assert.rejects(reserveConfirmation(anchor, state), /not due/);
  assert.equal(writes.length, 1);
  at++;
  await reserveConfirmation(anchor, state);
  assert.equal(writes.length, 2);
  assert.deepEqual(anchor.continuation.retained.confirmationTries, { lastAt: at, count: 2 });
});
