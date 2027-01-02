// The commitment of an agreed price through the real talk host, wallet session, anchor, journals and manual approver over a
// simulated node. Every test starts from a price talk that both sides signed.
import assert from 'node:assert/strict';
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { contentHash, finalityCommitmentAddress } from '@kynesyslabs/dacs';
import { jobId, talkCommitmentWorld } from './helpers/talk-commitment-world.mjs';
import { jsonResponse, privateDataDirectory, spyTransactionSignatures } from './helpers/seller-node-wallet-world.mjs';

const { isProvenUnsignedAbsence } = await import('../src/dacs/native-dem-delivery-consumer.mjs');

const KIND = 'FinalityCommitmentRecord';
const commitmentSignatures = w => w.signed.filter(domain => domain === 'dacs-finality-commitment').length;

test('an agreed price is committed once, after one approval, and answers only commitment, receipt and seller receipt', async t => {
  const w = await talkCommitmentWorld(t);
  await w.open();
  const done = await w.commit();
  assert.equal(done.ok, true, JSON.stringify(done));
  const { commitment, receipt, sellerReceipt } = done.value;
  assert.deepEqual(Object.keys(done.value).sort(), ['commitment', 'receipt', 'sellerReceipt']);
  assert.equal(commitment.logicalAddress, finalityCommitmentAddress(jobId));
  assert.equal(commitment.record.agreementHash, w.agreementHash);
  assert.equal(commitment.record.pattern, 'rfq');
  assert.equal(receipt.contentHash, contentHash(commitment.record));
  assert.deepEqual(sellerReceipt, { agreementHash: w.agreementHash, reservedMaximumOs: '12000000000' });
  assert.deepEqual([w.asks.filter(kind => kind === KIND).length, commitmentSignatures(w), w.creates()], [1, 1, 1]);
  assert.equal(contentHash(w.sessions.get(jobId).agreement), w.agreementHash);

  // A repeat reads the chain again, on a later clock and without the talk permission, and asks, signs and sends nothing.
  w.advance(5000);
  w.live = { ...w.live, stop: true, purchaseStop: true };
  assert.deepEqual(await w.commit(), done);
  assert.deepEqual([w.asks.filter(kind => kind === KIND).length, commitmentSignatures(w), w.creates()], [1, 1, 1]);
});

test('a restart after the commitment gives the same answer and writes nothing', async t => {
  const w = await talkCommitmentWorld(t);
  await w.open();
  const done = await w.commit();
  assert.equal(done.ok, true, JSON.stringify(done));
  w.advance(5000);
  await w.restart();
  w.live = null;
  assert.deepEqual(await w.commit(), done);
  assert.equal(await w.approve.ready(jobId, w.agreementHash), true, 'the approver still finds the committed purchase');
  assert.deepEqual([w.asks.filter(kind => kind === KIND).length, commitmentSignatures(w), w.creates()], [1, 1, 1]);
});

test('a restart after the CREATE, before the session was saved, takes the commitment from the chain', async t => {
  const w = await talkCommitmentWorld(t);
  await w.open();
  w.sessionSaves = false;
  assert.deepEqual(await w.commit(), { ok: false, code: 'store' });
  assert.deepEqual([w.creates(), w.sessions.get(jobId).commitment, (await w.row()).commitmentIntent.finalized], [1, undefined, undefined]);
  w.sessionSaves = true;
  w.advance(5000);
  await w.restart();
  const done = await w.commit();
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(done.value.commitment.record.agreementHash, w.agreementHash);
  assert.deepEqual(w.sessions.get(jobId).commitment, done.value.commitment);
  assert.deepEqual(await w.commit(), done);
  assert.deepEqual([w.asks.filter(kind => kind === KIND).length, commitmentSignatures(w), w.creates()], [1, 1, 1]);
});

test('a declined approval sends nothing and later requests stay held, also after a restart', async t => {
  const w = await talkCommitmentWorld(t);
  w.operator = request => request.content?.artifactKind !== KIND;
  await w.open();
  assert.equal((await w.commit()).ok, false);
  assert.equal(w.creates(), 0);
  w.operator = () => true;
  assert.equal((await w.commit()).ok, false);
  await w.restart();
  assert.deepEqual(await w.commit(), { ok: false, code: 'commitment' });
  assert.deepEqual([w.asks.filter(kind => kind === KIND).length, commitmentSignatures(w), w.creates()], [1, 1, 0]);
});

const signedCommitments = async t => {
  const signed = [];
  await spyTransactionSignatures(t.mock, tx => { if (tx.content.data[1]?.metadata?.artifactKind === KIND) signed.push(tx.content.nonce); });
  return signed;
};
const journalSaysUnsigned = async w => isProvenUnsignedAbsence(await w.world.port.artifactAnchor.unsignedProof({ logicalAddress: finalityCommitmentAddress(jobId), artifactKind: KIND }));

/** The next write `send` sends is taken by the node and is in no block until the returned function puts it in one. */
async function leftPending(w, send) {
  let sent, waiting = false;
  w.reply = row => {
    const { extra, message, data } = row.body?.params[0] ?? {};
    // One unreadable status ends the transport's own wait for the block.
    if (waiting && message === 'getTransactionStatus') { waiting = false; return new Response('{}', { status: 503 }); }
    if (extra !== 'broadcastTx') return undefined;
    sent = structuredClone(data.response.data.transaction);
    waiting = true;
    return jsonResponse({ result: 200, response: null, require_reply: false, extra: { confirmationBlock: 2, lastBlockNumber: 1, published: true, hash: sent.hash, disposition: 'mempool' } });
  };
  await send();
  w.reply = null;
  assert.ok(sent, 'the write was sent');
  return () => { w.node.applied.set(sent.hash, sent); w.node.nonce = sent.content.nonce; };
}
/** Another write of the same seller: its Listing. */
const pendingListing = w => leftPending(w, () => w.world.port.artifactAnchor.publish({ logicalAddress: `dacs1:listing:${w.listing.listingId}:${w.listing.listingVersion}`,
  artifact: w.listing, artifactKind: 'Listing', authorize: () => true, authorizeSigning: () => true, operationClass: 'job-create', currentAuthorization: () => true }));

/** The first commitment request of an order whose seller still has that other write pending: it waits inside the anchor. */
async function waitingCommitment(t) {
  const signed = await signedCommitments(t), w = await talkCommitmentWorld(t);
  await w.open();
  const land = await pendingListing(w);
  assert.deepEqual(await w.commit(), { ok: false, code: 'commitment' });
  assert.match(w.errors.at(-1)?.message ?? '', /requires readback \(pending\)/);
  const { commitmentIntent: intent } = await w.row();
  assert.deepEqual([intent.signingStarted, intent.publishAsked, intent.finalized], [true, true, undefined]);
  assert.deepEqual([signed.length, w.creates()], [0, 0]);
  return { w, signed, land, intent };
}

for (const restarted of [false, true]) {
  test(`a commitment that waited for another write of the seller goes on with its saved time${restarted ? ' after a restart' : ''}`, async t => {
    const { w, signed, land, intent } = await waitingCommitment(t);
    assert.equal(await journalSaysUnsigned(w), true, 'the real journal and approval ledger prove that nothing was signed');
    w.advance(5000);
    if (restarted) await w.restart();
    // While the other write is still pending, a repeat waits again and signs nothing.
    assert.deepEqual(await w.commit(), { ok: false, code: 'commitment' });
    assert.deepEqual([signed.length, w.creates()], [0, 0]);
    land();
    const done = await w.commit();
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal(done.value.commitment.record.createdAt, intent.createdAt);
    assert.equal((await w.row()).commitmentIntent.createdAt, intent.createdAt);
    assert.deepEqual(await w.commit(), done);
    assert.deepEqual([signed.length, w.creates(), w.asks.filter(kind => kind === KIND).length], [1, 1, 1]);
    // With the saved time the record's own text stays the same, so its kept signature is used again: the key signed it once.
    assert.equal(commitmentSignatures(w), 1);
  });
}

test('the same wait with an unreadable approval ledger holds, and goes on once it can be read', async t => {
  const { w, signed, land, intent } = await waitingCommitment(t), ledger = join(w.world.directory, 'seller-approvals.jsonl'), saved = readFileSync(ledger);
  land();
  appendFileSync(ledger, 'unreadable\n');
  await assert.rejects(journalSaysUnsigned(w));
  assert.deepEqual(await w.commit(), { ok: false, code: 'commitment' });
  assert.deepEqual([signed.length, w.creates()], [0, 0]);
  writeFileSync(ledger, saved);
  const done = await w.commit();
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.deepEqual([done.value.commitment.record.createdAt, signed.length, w.creates()], [intent.createdAt, 1, 1]);
});

test('a commitment sent and in no block yet is held, and is neither signed nor sent again', async t => {
  const signed = await signedCommitments(t), w = await talkCommitmentWorld(t);
  await w.open();
  const land = await leftPending(w, async () => assert.deepEqual(await w.commit(), { ok: false, code: 'commitment' }));
  assert.equal(await journalSaysUnsigned(w), false);
  const { createdAt } = (await w.row()).commitmentIntent;
  for (const restarted of [false, true]) {
    if (restarted) await w.restart();
    assert.deepEqual(await w.commit(), { ok: false, code: 'commitment' });
    assert.deepEqual([signed.length, w.creates()], [1, 1]);
  }
  land();
  const done = await w.commit();
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.deepEqual([done.value.commitment.record.createdAt, signed.length, w.creates()], [createdAt, 1, 1]);
});

test('a crash between the signature and the sending holds the commitment: nothing is signed or sent again', async t => {
  const signed = await signedCommitments(t), w = await talkCommitmentWorld(t);
  await w.open();
  // The files as the process left them at its first request with the signed bytes. Nothing it wrote later counts.
  const directory = w.world.directory, image = join(privateDataDirectory(t), 'image'), own = name => name !== 'seller-state.lock' && name !== 'holders' && !name.endsWith('-shm');
  w.reply = row => {
    if (row.body?.params[0].extra !== 'confirmTx') return undefined;
    mkdirSync(image, { mode: 0o700 });
    for (const name of readdirSync(directory).filter(own)) cpSync(join(directory, name), join(image, name), { recursive: true });
    throw new Error('the process ends here');
  };
  assert.equal((await w.commit()).ok, false);
  assert.deepEqual([signed.length, w.creates(), existsSync(image)], [1, 0, true]);
  w.reply = null;
  await w.end();
  await w.world.stages.close();
  for (const name of readdirSync(directory).filter(name => own(name) || name.endsWith('-shm'))) rmSync(join(directory, name), { recursive: true });
  for (const name of readdirSync(image)) cpSync(join(image, name), join(directory, name), { recursive: true });
  // The next start takes over the lanes of a process that has exited. Here that process is this one, so its lock rows go by hand.
  for (const name of readdirSync(image).filter(name => name.endsWith('.sqlite'))) {
    const db = new DatabaseSync(join(directory, name));
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'locks'").get()) db.exec('DELETE FROM locks');
    db.close();
  }
  await w.restart();
  const { commitmentIntent: intent } = await w.row();
  assert.deepEqual([intent.signingStarted, intent.publishAsked, intent.finalized], [true, true, undefined]);
  assert.equal(await journalSaysUnsigned(w), false, 'the real journal names the signature');
  for (let repeat = 0; repeat < 2; repeat++) {
    assert.deepEqual(await w.commit(), { ok: false, code: 'commitment' });
    assert.deepEqual([signed.length, w.creates()], [1, 0]);
  }
});

const refusals = {
  'after a Stop of the purchase': ['stopped', w => { w.live = { ...w.live, purchaseStop: true }; }],
  'without the talk permission': ['denied', w => { w.live = { ...w.live, otherExecution: true }; }],
  'without the command\'s own end': ['changed', w => { w.capability = false; }],
  'with too little balance': ['budget', w => { w.balance = '1000000000'; }],
  'with an unreadable name index': ['commitment', w => { w.reply = row => (row.body?.params[0].message === 'searchStoragePrograms' ? new Response('{}', { status: 503 }) : undefined); }],
};
for (const [name, [code, change]] of Object.entries(refusals)) {
  test(`${name} nothing is asked, signed or sent`, async t => {
    const w = await talkCommitmentWorld(t);
    await w.open();
    change(w);
    assert.deepEqual(await w.commit(), { ok: false, code });
    assert.deepEqual([w.asks.filter(kind => kind === KIND).length, commitmentSignatures(w), w.creates()], [0, 0, 0]);
  });
}

test('without the approver, or for another purchase, the commitment is refused', async t => {
  const w = await talkCommitmentWorld(t);
  await w.open({ bindApprover: false });
  assert.deepEqual(await w.commit(), { ok: false, code: 'runtime' });
  assert.equal(await w.approve.ready(jobId, w.agreementHash), false, 'the approver holds an agreed price until its readers are bound');
  await w.restart();
  assert.equal(await w.approve.ready(jobId, 'e'.repeat(64)), false);
  assert.equal((await w.commit({ agreementHash: 'e'.repeat(64) })).ok, false);
  assert.deepEqual([w.asks.filter(kind => kind === KIND).length, commitmentSignatures(w), w.creates()], [0, 0, 0]);
  assert.equal((await w.commit()).ok, true, 'the same purchase goes on once the approver is there');
});
