import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readEvidence, stampEvidence, withRigProfile } from '@kynesyslabs/dacs/rig';
import { openDurableWalletJournal } from '../../packages/dacs-client/src/wallet/durable-journal.mjs';
import { parsePolicyLedger, SELLER_LEDGER_HEADER_FORMAT, SELLER_ISSUANCE_JOURNALS } from '../../packages/dacs-seller/src/devnet-demo/operator-approval.mjs';
import { createRunRecord } from '../../scripts/testnet-buy/steps.mjs';
import { writeResultRecord } from '../../scripts/testnet-buy/result-record.mjs';
import { fakeNode } from './fake-node.mjs';

const quiet = { write() {} };
test('wallet journal refuses cross-network opens and reopens only for its rig', async t => {
  const { dir, options } = await fakeNode(t);
  const path = join(dir, 'wallet.sqlite');
  const open = mode => openDurableWalletJournal({ path, mode });
  await withRigProfile(options.out, async () => {
    const store = open('create');
    try { await store.put('receipt', { received: true }); } finally { store.close(); }
  }, quiet);
  assert.throws(() => open('open'), { code: 'journal-integrity' });
  const other = await fakeNode(t);
  await withRigProfile(other.options.out, () => assert.throws(() => open('open'), { code: 'journal-integrity' }), quiet);
  await withRigProfile(options.out, async () => {
    const store = open('open');
    try { assert.deepEqual(await store.get('receipt'), { received: true }); } finally { store.close(); }
  }, quiet);
});

test('result bytes stay unchanged without a selector and rig approvals cannot be counted on TP-1', async t => {
  const { options, hash } = await fakeNode(t);
  const stamp = { kind: 'rig', hash };
  const record = { ...createRunRecord(new Date(0).toISOString()), endedAt: new Date(1).toISOString(), stop: { reason: 'none' } };
  const output = async () => {
    let line;
    await writeResultRecord({ writeFile: value => { line = value; }, sync() {} }, record);
    return line;
  };
  const original = await output();
  assert.equal(original, '{"format":"dacs-testnet-buy-result/v1","startedAt":"1970-01-01T00:00:00.000Z","endedAt":"1970-01-01T00:00:00.001Z","purchaseId":null,"steps":[],"transactions":[],"readback":[],"stop":{"reason":"none"},"seller":{"exitCode":null}}\n');
  const header = { format: SELLER_LEDGER_HEADER_FORMAT, journals: Object.fromEntries(SELLER_ISSUANCE_JOURNALS.map(name => [name, 'd'.repeat(32)])), recordedAt: 1 };
  const plain = JSON.stringify(header);
  assert.doesNotThrow(() => parsePolicyLedger(plain));
  const evidence = await withRigProfile(options.out, async () => {
    const result = JSON.parse(await output());
    assert.deepEqual(result.networkProfile, stamp);
    assert.deepEqual(readEvidence(result), JSON.parse(original));
    const stamped = JSON.stringify(stampEvidence(header));
    assert.doesNotThrow(() => parsePolicyLedger(stamped));
    assert.throws(() => parsePolicyLedger(plain));
    return { stamped, result };
  }, quiet);
  assert.throws(() => readEvidence(evidence.result));
  assert.throws(() => parsePolicyLedger(evidence.stamped));
  assert.equal(await output(), original);
  assert.equal(JSON.stringify(stampEvidence(header)), plain);
});

test('the seller data marker and buyer enrollment cannot be reused without their rig', async t => {
  const { assertKitDataFormat } = await import('../../packages/dacs-seller/src/dacs/kit-data-format.mjs');
  const { makeEnrollment } = await import('../../scripts/rig/make-enrollment.mjs');
  const { readSellerEnrollment } = await import('../../scripts/testnet-buy/buyer.mjs');
  const { dir, options, hash } = await fakeNode(t);
  const out = join(dir, 'enrollment.json'), claim = 'did:demos:agent:' + '3'.repeat(64);
  await makeEnrollment({ file: options.out, claim, out }, quiet);
  await withRigProfile(options.out, async () => {
    await assertKitDataFormat(dir);
    await assertKitDataFormat(dir);
    assert.equal((await readSellerEnrollment({ file: out })).entriesFor(claim)[0].profile.pinVersion, 'rig/' + hash);
  }, quiet);
  await assert.rejects(assertKitDataFormat(dir), { code: 'kit_store_format_unsupported' });
  await assert.rejects(readSellerEnrollment({ file: out }), { code: 'seller_enrollment_invalid' });
});

test('both driver verbs accept a single explicit selector and reject foreign origins before opening state', async t => {
  const { runTestnetBuy } = await import('../../scripts/testnet-buy.mjs');
  const { dir, options, hash } = await fakeNode(t);
  const messages = [];
  const io = { stdin: { isTTY: true }, stdout: { isTTY: true }, stderr: { write: v => messages.push(v) } };
  const flags = ['--network-profile', options.out, '--state-dir', join(dir, 'absent'), '--rpc', 'https://example.org/',
    '--transport-authority', 'buyer', '--purchase-policy', join(dir, 'policy'), '--seller-enrollment-file', join(dir, 'enrollment'),
    '--result', join(dir, 'result'), '--buyer-address', 'buyer', '--keystore', join(dir, 'wallet')];
  for (const command of ['buy', 'readback']) {
    const buy = command === 'buy' ? ['--seller-data-dir', dir, '--directory-origin', 'https://directory.example.com',
      '--listing-id', 'example', '--listing-version', '1', '--seller-claim', 'did:demos:agent:' + '3'.repeat(64), '--fee-ceiling-os', '1'] : [];
    messages.length = 0;
    assert.equal(await runTestnetBuy({ argv: [command, ...flags, ...buy], io }), 2);
    const warning = `WARNING rig mode profile sha256=${hash} — not testnet evidence\n`;
    assert.deepEqual(messages, [warning, 'rig_profile_invalid\n']);
    const expired = Date.now() + 31 * 86400000;
    const clock = t.mock.method(Date, 'now', () => expired);
    messages.length = 0;
    assert.equal(await runTestnetBuy({ argv: [command, ...flags, ...buy], io }), 2);
    assert.deepEqual(messages, command === 'buy' ? ['rig_profile_invalid\n'] : [warning, 'rig_profile_invalid\n']);
    clock.mock.restore();
  }
});

test('file receipt store preserves the permit on rig and rejects it under TP-1', async t => {
  const { readFile } = await import('node:fs/promises');
  const { canonicalize, sha256Hex, createFsSellerReceiptStore } = await import('@kynesyslabs/dacs');
  const { dir, options, hash } = await fakeNode(t);
  const receipts = join(dir, 'receipts');
  const txHash = sha256Hex('rig tx'), jobId = 'job-rig', observedAt = 5000, settlementId = 'demos:' + txHash;
  const evidenceInput = { evidenceVersion: '1', jobId, phase: 'pay-dem', outcome: 'success',
    paymentTxRefs: [{ kind: 'demos', txHash, blockNumber: 1 }], paymentAmount: { amount: '1', currency: 'DEM' },
    settlementFinality: { model: 'bft-final', finalityObservedAt: observedAt }, observedAt };
  const evidenceHash = sha256Hex(canonicalize(evidenceInput));
  const authorization = { jobId, phaseIndex: 1, agreementHash: sha256Hex('agreement'),
    listingRef: { listingId: 'listing-rig', version: 1, contentHash: sha256Hex('listing') },
    railId: 'demos-native:DEM', railRegistryVersion: 1,
    commitment: { ref: 'dacs3:commitment:' + jobId, contentHash: sha256Hex('commitment'), finalizedAt: 0, signer: 'did:demos:agent:commitment-authority' },
    settlementIdentity: { kind: 'demos', txHash, blockNumber: 1, includedAt: observedAt }, settlementId, evidenceHash, evidenceInput, payoutBindingTier: 1 };
  const open = () => createFsSellerReceiptStore({ dir: receipts });
  const permit = await withRigProfile(options.out, async () => {
    const result = await (await open()).claim({ settlementId, jobId, phaseIndex: 1, observedAt, evidenceHash, authorization });
    assert.equal(result.status, 'claimed');
    const data = JSON.parse(await readFile(join(receipts, 'seller-receipts.json'), 'utf8'));
    assert.deepEqual(data.networkProfile, { kind: 'rig', hash });
    assert.equal((await (await open()).inspectPermit(result.permitId)).status, 'available');
    return result.permitId;
  }, quiet);
  await assert.rejects(async () => (await open()).inspectPermit(permit), /network_profile_mismatch/);
});
