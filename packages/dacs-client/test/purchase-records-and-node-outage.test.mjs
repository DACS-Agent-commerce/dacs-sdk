// What a wallet has sent stays on record and stops the next payment when that record is damaged, only the exact planned bytes are
// written to the chain, a balance that can't be read exactly starts no purchase, and a node that is down when the buyer is about to
// approve changes nothing. The wallet, its journal, the purchase service and the readers are the real ones; the rest are stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/wire-client-fixture.mjs'; // first: it installs the purchase-admission hook before any source module loads
import { existsSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { canonicalize } from '@kynesyslabs/dacs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld, NOW } = await import('./helpers/retained-native-lane-world.mjs');
const { buyerWallet, buyerWithBalance, holdBroadcast, listedOnNode, payment, paymentRecord, sellerWallet, signedAgreement } = await import('./helpers/purchase-records-and-node-outage-world.mjs');
const { openDurableWalletJournal } = await import('../src/wallet/durable-journal.mjs');

const ONE_PAYMENT = { approvals: 1, signatures: 1, broadcasts: 1 };

test('closing the wallet while a payment goes out waits for the answer and keeps the exact bytes, and the payment is never sent again', async (t) => {
  const { w } = await buyerWallet(t), hold = holdBroadcast(w.node), sending = w.send(payment(w));
  await hold.reached;
  let closed = false;
  const closing = w.session.close().then(() => { closed = true; });
  for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => { setImmediate(resolve); });
  assert.equal(closed, false, 'the close waits for the payment');
  hold.release();
  assert.equal((await sending).data.status, 'broadcast_accepted');
  await closing;
  const reopened = await w.restart();
  const [, lane] = (await reopened.journal.entries()).find(([key]) => key.startsWith('devnet/native-wallet/'));
  assert.equal(lane.stage, 'broadcast-accepted');
  assert.deepEqual(lane.signedTransaction, w.node.broadcasts[0]);
  assert.equal((await reopened.send(payment(reopened))).error.code, 'outcome_unknown');
  assert.equal(w.node.broadcasts.length, 1);
});

for (const [damage, sql] of Object.entries({
  'whose record is gone from the journal': "DELETE FROM records WHERE key LIKE 'devnet/native-wallet/%'",
  'whose journal got another identity': `UPDATE meta SET value = '${'0'.repeat(32)}' WHERE key = 'journal_id'`,
})) {
  test(`after a payment ${damage} the open wallet refuses the next one before its approval and signature`, async (t) => {
    const { w, marks } = await buyerWallet(t);
    assert.equal((await w.send(payment(w))).success, true);
    w.node.nonce = 0; // the payment is not in a block yet, so its number alone would not stop another one
    const db = new DatabaseSync(w.path);
    db.exec(sql);
    db.close();
    const next = await w.send(payment(w, { amountOs: '1500000000' }));
    assert.deepEqual(marks(), ONE_PAYMENT);
    assert.equal(w.session.internalCauseOf(next)?.code, 'journal-integrity');
  });
}

for (const [damage, change, code] of [
  ['moved away', (path) => renameSync(path, `${path}.moved`), 'journal-absent'],
  ['deleted', (path) => rmSync(path), 'journal-absent'],
  ['made unreadable', (path) => writeFileSync(path, Buffer.alloc(8192, 0x5a)), 'journal-integrity'],
  ['replaced by another wallet journal', (path) => {
    rmSync(path);
    openDurableWalletJournal({ path, mode: 'create' }).close();
  }, 'journal-integrity'],
]) {
  test(`a wallet whose journal file was ${damage} after a payment does not open under its known identity, and nothing more is sent`, async (t) => {
    const { w, marks } = await buyerWallet(t);
    assert.equal((await w.send(payment(w))).success, true);
    await w.close();
    change(w.path);
    await assert.rejects(w.restart({ journalOptions: { expectedJournalId: w.journal.journalId } }), { code });
    assert.equal(existsSync(w.path), code !== 'journal-absent', 'an absent journal is not created anew');
    assert.deepEqual(marks(), ONE_PAYMENT);
  });
}

const BYTE_LIMIT = 24 * 1024;
// Both kinds the bridge writes: whose wallet writes it, and the artifact with `text` added to one of its fields before it is signed.
const KINDS = {
  'an Agreement': [buyerWallet, (w, text = '') => signedAgreement(w, (terms) => { terms.parties[0].vetRecordRef.anchor.locator += text; })],
  'a payment record': [sellerWallet, (w, text = '') => paymentRecord(w, { change: (record) => { record.paymentAmount.amount += text; } })],
};
async function ofBytes(w, build, bytes) {
  const plain = await build(w), input = await build(w, '0'.repeat(bytes - Buffer.byteLength(canonicalize(plain.artifact))));
  assert.equal(Buffer.byteLength(canonicalize(input.artifact)), bytes);
  return input;
}

for (const [kind, [wallet, build]] of Object.entries(KINDS)) {
  test(`${kind} of exactly 24 KiB is approved once and written once, byte for byte as signed`, async (t) => {
    const { w, approvals, marks, write } = await wallet(t), input = await ofBytes(w, build, BYTE_LIMIT), before = marks();
    assert.equal((await write(input)).status, 'native-read-visible');
    assert.equal(canonicalize(w.node.broadcasts[0].content.data[1].data), canonicalize(input.artifact));
    const { artifactKind, logicalAddress } = approvals.at(-1).content;
    assert.deepEqual([artifactKind, logicalAddress], [input.artifactKind, input.logicalAddress]);
    assert.deepEqual(marks(), { approvals: before.approvals + 1, signatures: 1, broadcasts: 1 });
  });

  test(`changed content for ${kind} that was already written is refused before any approval, signature or send`, async (t) => {
    const { w, marks, write } = await wallet(t), input = await build(w), changed = await build(w, '0');
    assert.equal((await write(input)).status, 'native-read-visible');
    const before = marks();
    await assert.rejects(write(changed), { code: 'conflict' });
    assert.deepEqual(marks(), before);
    assert.equal(before.broadcasts, 1);
  });
}

test('a payment record whose transaction number was used by another send after it was planned is refused before any approval, signature or send', async (t) => {
  const { w, marks, write } = await sellerWallet(t), input = await paymentRecord(w), before = marks();
  let reads = 0;
  w.node.intercept = ({ body }) => {
    if (body?.params?.[0]?.message !== 'getAddressNonce') return;
    reads += 1;
    if (reads === 2) w.node.nonce += 1; // the plan took the number of the first read
  };
  await assert.rejects(write(input), { code: 'stale-plan' });
  assert.deepEqual(marks(), before);
});

for (const [name, wallet, build, code] of [
  ...Object.entries(KINDS).flatMap(([kind, [wallet, build]]) => [
    [`${kind} one byte over 24 KiB`, wallet, (w) => ofBytes(w, build, BYTE_LIMIT + 1), 'artifact-bound'],
    [`${kind} with text that is not ASCII`, wallet, kind === 'a payment record'
      ? (w) => paymentRecord(w, { change: (record) => { record.paymentAmount.currency += 'é'; } })
      : (w) => build(w, 'é'), 'non-ascii-held'],
  ]),
  ...Object.entries({
    'of another phase': { change: (record) => { record.phase = 'pay-x402'; } },
    'at the address of another rail': { rail: 'x402:base-sepolia:USDC' },
    'at the address of another purchase': { addressJob: '01M5YKPJG0248H248H248H249A' },
    'that names another signer': { signer: `did:demos:agent:${'d'.repeat(64)}` },
    'signed with another key': { otherKey: true },
    'with an extra field': { change: (record) => { record.note = 'TEST'; } },
    'with a malformed payment amount': { change: (record) => { record.paymentAmount.amount += 'é'; } },
  }).map(([difference, options]) => [`a payment record ${difference}`, sellerWallet, (w) => paymentRecord(w, options), 'invalid']),
]) {
  test(`${name} is refused before any approval, signature or send`, async (t) => {
    const { w, marks, write } = await wallet(t), input = await build(w), before = marks();
    await assert.rejects(write(input), { code });
    assert.deepEqual(marks(), before);
  });
}

for (const [encoding, { unreadable, oneShort, enough }] of Object.entries({
  'os-string': { unreadable: [undefined, '11500000000.5', 11500000000.5, '011500000000'], oneShort: '11499999999', enough: '11500000000' },
  'dem-number': { unreadable: [undefined, '11.5000000001', 11.5, '1.15e1'], oneShort: '11.499999999', enough: '11.5' },
})) {
  test(`a purchase does not start on a balance without an exact ${encoding} amount, and each next try reads it again until it is enough`, async (t) => {
    const { node, start, balanceReads, effects } = await buyerWithBalance(t, encoding), before = effects();
    const refusal = async (balance) => {
      const reads = balanceReads();
      node.balance = balance;
      const error = await start().then(() => assert.fail(`started on ${balance}`), (thrown) => thrown);
      assert.equal(balanceReads(), reads + 1);
      assert.deepEqual(effects(), before, 'nothing saved, sent or asked of a seller');
      return error;
    };
    for (const balance of unreadable) {
      const { code, details, buyerFunding } = await refusal(balance);
      assert.deepEqual([code, details, buyerFunding.balance], ['buyer_balance_unavailable', undefined, 'unknown'], String(balance));
      assert.deepEqual(['balanceDem', 'buyerFeesDem', 'requiredDem', 'shortfallDem'].filter((amount) => amount in buyerFunding), [], 'no made-up amount');
    }
    const short = await refusal(oneShort);
    assert.deepEqual([short.code, short.details?.balanceOs, short.details?.requiredOs], ['buyer_balance_insufficient', '11499999999', '11500000000']);
    node.balance = enough;
    assert.equal((await start()).created, true);
  });
}

test('a node that is down when the buyer is about to approve changes nothing, and the next try asks for the approval', async (t) => {
  const w = await retainedLaneWorld(t, standIns), listed = listedOnNode(w.seller, NOW), purchase = await w.seedCommitted('TEST-outage');
  w.db.prepare("UPDATE operations SET terms = json_set(terms, '$.listing.contentHash', ?) WHERE id = ?").run(listed.contentHash, purchase.operationId);
  w.verifier.verify = listed.verify;
  const ask = () => w.service.issueApprovalChallenge({ operationId: purchase.operationId, token: purchase.token, address: w.wallet.address });
  const before = w.rows();
  listed.node.answer = () => { throw new TypeError('TEST node is down'); };
  await assert.rejects(ask(), { code: 'listing_recheck_unavailable' });
  assert.equal(w.rows(), before);
  listed.node.answer = null;
  assert.ok((await ask()).challengeId);
  assert.equal(w.operation(purchase).status, 'awaiting_approval');
  assert.equal(w.sends(), 0);
});
