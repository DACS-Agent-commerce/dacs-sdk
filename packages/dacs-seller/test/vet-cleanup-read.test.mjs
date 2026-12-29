// The Vet cleanup reader over the running host's own artifact anchor and stored admission rows: it answers only for the two addresses of
// a row in cleanup and for this seller's records, reads without signing or sending, and leaves every other read's refusal as it is.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compositeVerificationAddress, finalityCommitmentAddress, sha256Hex } from '@kynesyslabs/dacs';
import { maySignAddress } from '../src/dacs/vet-signed-history.mjs';
import { JOB, NEXT_JOB, contextCleanupWorld, failNonceAfter, failNonceOnceApproved, nextBuyer, refuseBroadcast } from './helpers/context-cleanup-world.mjs';
import { signedHistory, signedTransaction } from './helpers/signed-history.mjs';

const { keepVetCleanupReads, keptVetCleanupReads, vetCleanupReader } = await import('../src/devnet-demo/vet-cleanup-read.mjs');
const { isProvenUnsignedAbsence } = await import('../src/dacs/native-dem-delivery-consumer.mjs');
const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');

const VET = 'CompositeVerificationRecord', KEPT = ['compensating', null, 'live'];
const OTHER_STATES = ['intent', 'admitted', 'running', 'settled', 'aborted'];
const BUYER_REFUSAL = { code: 'buyer_access_closed', message: 'the seller job has no retained authorized buyer' };
const ROW_REFUSAL = { code: 'context_admission_closed' };

test('a signed Vet at a different address needs the digest of its stored bytes', () => {
  const address = compositeVerificationAddress(JOB, nextBuyer.claim);
  const encode = logicalAddress => Buffer.from(JSON.stringify({
    content: { type: 'storageProgram', data: ['CREATE', { metadata: { logicalAddress } }] },
  }));
  const own = encode(address), other = encode(compositeVerificationAddress(NEXT_JOB, nextBuyer.claim));
  const scope = { address, bytes: own.toString('base64'), artifactHash: sha256Hex(own), lane: 'wallet', intents: [] };
  const check = artifactHash => maySignAddress('eb/wallet/' + artifactHash + '/p/signed', {
    lane: 'wallet', passId: 'p', state: 'signed', bytes: other.toString('base64'), artifactHash,
  }, scope);
  assert.equal(check(scope.artifactHash), true);
  assert.equal(check(sha256Hex(other)), false);
});

test('Vet cleanup checks the saved bytes even when another job has a valid signature of its own', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'vet-history-')), path = join(dir, 'wallet.sqlite');
  const signed = job => {
    const logicalAddress = compositeVerificationAddress(job, nextBuyer.claim);
    const tx = signedTransaction({ type: 'storageProgram', from: nextBuyer.address, nonce: 1,
      data: ['CREATE', { metadata: { logicalAddress, artifactKind: VET } }] }, nextBuyer);
    return signedHistory(tx, { lane: 'wallet', operationId: job, states: ['signed'] })[0];
  };
  const [key, own] = signed(JOB), [otherKey, other] = signed(NEXT_JOB);
  const scope = { ...own, address: compositeVerificationAddress(JOB, nextBuyer.claim), intents: [] };
  const writer = openDurableWalletJournal({ path, mode: 'create' });
  try {
    await writer.put(key, { ...own, bytes: other.bytes });
    await writer.put(otherKey, other);
  } finally { writer.close(); }
  const journal = openDurableWalletJournal({ path, mode: 'open' });
  t.after(() => { journal.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.equal(maySignAddress(otherKey, await journal.get(otherKey), scope), false);
  assert.equal(maySignAddress(key, await journal.get(key), scope), true);
});

test('the reader answers only for the two addresses of a row in cleanup and this seller, and stores and sends nothing', async (t) => {
  const w = await contextCleanupWorld(t), refused = refuseBroadcast(w);
  const answer = await w.request();
  assert.equal(answer.status, 503, answer.text);
  const running = ['running', null, 'live'], rev = w.allocationRev(), effects = w.effects();
  assert.deepEqual(w.ended(), running);
  const liveReader = vetCleanupReader(w.anchor, w.row);
  for (const logicalAddress of Object.values(w.row().vetAddresses)) await assert.rejects(liveReader.readRetained({ logicalAddress }), ROW_REFUSAL);
  await w.sweep();
  assert.deepEqual(w.ended(), running);
  await w.restart();
  const row = w.row(), { buyer: buyerVet, seller: sellerVet } = row.vetAddresses, reader = vetCleanupReader(w.anchor, w.row);
  assert.deepEqual(w.ended(), KEPT);

  // Its own two addresses, passively, also when the caller's options ask for a resend.
  const state = () => [w.journalRecords(), w.node.broadcasts.length, w.node.confirms.length], before = state();
  assert.equal((await reader.readRetained({ logicalAddress: sellerVet }, { resend: true, authorizeResend: () => true })).status, 'indeterminate');
  assert.equal((await reader.readRetained({ logicalAddress: buyerVet })).status, 'absent');
  assert.deepEqual(state(), before);

  // Another writer, another party of the job, another kind of address and another job.
  assert.equal((await reader.readRetained({ logicalAddress: sellerVet, writer: nextBuyer.claim })).status, 'rejected');
  for (const logicalAddress of [compositeVerificationAddress(JOB, nextBuyer.claim), finalityCommitmentAddress(JOB), compositeVerificationAddress(NEXT_JOB, nextBuyer.claim)]) {
    await assert.rejects(reader.readRetained({ logicalAddress }), ROW_REFUSAL, logicalAddress);
  }
  for (const other of OTHER_STATES) {
    w.editRow({ state: other });
    for (const logicalAddress of [buyerVet, sellerVet]) await assert.rejects(reader.readRetained({ logicalAddress }), ROW_REFUSAL, other);
  }

  // A row of another seller and a row that names another job's address: the reader refuses and the host's sweep ends neither.
  const foreign = compositeVerificationAddress(NEXT_JOB, row.vetPresenters.buyer);
  for (const [members, logicalAddress] of [[{ seller: nextBuyer.claim }, sellerVet], [{ vetAddresses: { buyer: foreign, seller: sellerVet } }, foreign]]) {
    w.editRow({ ...row, ...members });
    await assert.rejects(reader.readRetained({ logicalAddress }), ROW_REFUSAL);
    await w.sweep();
    assert.deepEqual(w.ended(), KEPT);
  }
  w.editRow(row);

  // The anchor's own reads still ask for the job's retained buyer.
  await assert.rejects(w.anchor.readRetained({ logicalAddress: sellerVet, artifactKind: VET, fresh: true, proofOfNoIntent: true }), BUYER_REFUSAL);
  assert.equal(await w.anchor.retainedSignedCreate({ logicalAddress: sellerVet, artifactKind: VET }), null);

  assert.equal(w.allocationRev(), rev);
  assert.deepEqual(w.effects(), effects);
  refused.include();
  await w.sweep();
  assert.deepEqual(w.ended(), ['settled', 'none', 'released']);
  assert.equal(w.allocationRev(), rev + 1);
  const settled = w.row();
  await w.sweep();
  assert.deepEqual(w.row(), settled);
  assert.deepEqual(w.ended(), ['settled', 'none', 'released']);
  assert.equal(w.allocationRev(), rev + 1);
  assert.deepEqual(w.effects(), effects);
});

test('the reader\'s unsigned proof asks the row before the address\'s lock and under it, and an approved open intent is proven by the readback alone, which ends nothing', async (t) => {
  const w = await contextCleanupWorld(t), mend = failNonceOnceApproved(w);
  const answer = await w.request();
  assert.equal(answer.status, 503, answer.text);
  mend();
  const row = w.row(), { buyer: buyerVet, seller: sellerVet } = row.vetAddresses, reader = vetCleanupReader(w.anchor, w.row), before = [w.journalRecords(), w.effects()];

  // The buyer's record was never asked for; the seller's was approved, and its intent is still open.
  assert.equal(isProvenUnsignedAbsence(await reader.unsignedProof({ logicalAddress: buyerVet })), true);
  assert.equal(await reader.unsignedProof({ logicalAddress: sellerVet }), null);
  assert.equal(isProvenUnsignedAbsence(await reader.readRetained({ logicalAddress: sellerVet })), true);
  await w.sweep();
  assert.deepEqual(w.ended(), KEPT);

  // A row that leaves cleanup while the proof waits for the lock is refused under it.
  const locksHeld = [], leaving = vetCleanupReader(w.anchor, (jobId) => ({ ...w.row(jobId), state: locksHeld.push(w.journalLocks()) === 1 ? 'compensating' : 'aborted' }));
  await assert.rejects(leaving.unsignedProof({ logicalAddress: buyerVet }), ROW_REFUSAL);
  assert.deepEqual(locksHeld, [0, 1]);

  for (const logicalAddress of [compositeVerificationAddress(JOB, nextBuyer.claim), finalityCommitmentAddress(JOB), compositeVerificationAddress(NEXT_JOB, nextBuyer.claim)]) {
    await assert.rejects(reader.unsignedProof({ logicalAddress }), ROW_REFUSAL, logicalAddress);
  }
  for (const members of [...OTHER_STATES.map((state) => ({ state })), { seller: nextBuyer.claim }]) {
    w.editRow({ ...row, ...members });
    for (const logicalAddress of [buyerVet, sellerVet]) await assert.rejects(reader.unsignedProof({ logicalAddress }), ROW_REFUSAL, JSON.stringify(members));
  }

  // The anchor's own proof asks no row.
  assert.equal(isProvenUnsignedAbsence(await w.anchor.unsignedProof({ logicalAddress: buyerVet, artifactKind: VET })), true);
  assert.equal(await w.anchor.unsignedProof({ logicalAddress: sellerVet, artifactKind: VET }), null);
  w.editRow(row);
  assert.deepEqual([w.journalRecords(), w.effects()], before, 'nothing is stored, signed or sent');
});

test('a landed record and its receipt are answered only while the row is in cleanup', async (t) => {
  const w = await contextCleanupWorld(t), mend = failNonceAfter(w, 1);
  const answer = await w.request();
  assert.equal(answer.status, 503, answer.text);
  mend();
  assert.deepEqual(w.ended(), ['settled', 'none', 'released']);
  const row = w.row(), logicalAddress = row.vetAddresses.seller, reader = vetCleanupReader(w.anchor, w.row);
  w.editRow({ state: 'compensating' });
  const { status, artifact, receipt } = await reader.readRetained({ logicalAddress });
  assert.equal(status, 'present');
  assert.equal(await reader.verifyReceipt({ logicalAddress, artifact, receipt }), 'valid');
  assert.equal(await reader.verifyReceipt({ logicalAddress, artifact, receipt, writer: nextBuyer.claim }), 'invalid');
  await assert.rejects(reader.verifyReceipt({ logicalAddress: compositeVerificationAddress(NEXT_JOB, row.seller), artifact, receipt }), ROW_REFUSAL);
  await assert.rejects(w.anchor.verifyReceipt({ logicalAddress, artifact, artifactKind: VET, receipt, fresh: true }), BUYER_REFUSAL);
  for (const other of OTHER_STATES) {
    w.editRow({ state: other });
    await assert.rejects(reader.verifyReceipt({ logicalAddress, artifact, receipt }), ROW_REFUSAL, other);
  }
  w.editRow(row);
});

test('a bound anchor that keeps no reads is refused by name, and its row stays held until the reads are there', async (t) => {
  const w = await contextCleanupWorld(t), reads = keptVetCleanupReads(w.anchor), mend = failNonceAfter(w, 1);
  // The session's handle asks the anchor it is bound to at each read; here that is a copy, which keeps none.
  keepVetCleanupReads(w.anchor, () => keptVetCleanupReads({ ...w.anchor }));
  const answer = await w.request();
  assert.equal(answer.status, 503, answer.text);
  mend();
  const { vetAddresses, seller } = w.row(), logicalAddress = vetAddresses.seller, reader = vetCleanupReader(w.anchor, w.row), before = w.effects();
  for (const read of [() => reader.unsignedProof({ logicalAddress }), () => reader.readRetained({ logicalAddress }), () => reader.verifyReceipt({ logicalAddress, artifact: {}, receipt: {}, writer: seller })]) {
    await assert.rejects(read, { code: 'vet_cleanup_reads_missing' });
  }
  await w.sweep();
  assert.deepEqual([w.ended(), w.effects()], [KEPT, before]);
  keepVetCleanupReads(w.anchor, () => reads);
  await w.sweep();
  assert.deepEqual([w.ended(), w.effects()], [['settled', 'none', 'released'], before], 'with its reads the same row ends');
});

test('no anchor member and no package export carries the reader', async (t) => {
  const w = await contextCleanupWorld(t);
  assert.equal(vetCleanupReader({ ...w.anchor }, w.row), null, 'a copy of the anchor keeps no reads');
  const entry = await import('../src/index.mjs');
  for (const name of ['vetCleanupReader', 'keepVetCleanupReads', 'keptVetCleanupReads', 'admissionVetRowReader']) assert.equal(Object.hasOwn(entry, name), false, name);
  const { exports } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(Object.keys(exports), ['.', './package.json', './PROFILE.json'], 'the package lets no other path in');
});
